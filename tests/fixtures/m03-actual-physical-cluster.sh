#!/usr/bin/env bash
set -euo pipefail
if [[ "${M03_LOCAL_FIXTURE:-}" == I_CONFIRM_ISOLATED_LINUX_CONTAINER ]]; then
 mode=local
 # The local runner must have its own loopback namespace, no Docker socket,
 # and no privileges to bring up a network interface or mount a host path.
 [[ "${GITHUB_ACTIONS:-}" != true && -f /.dockerenv && "$(uname -s)" == Linux && "$(id -un)" == postgres ]]
 [[ ! -S /var/run/docker.sock && ! -S /run/docker.sock ]]
 awk '/^CapBnd:/ {if ($2 ~ /^0+$/) ok=1} END {exit !ok}' /proc/self/status
 # Source and PostgreSQL scratch must not be shared with the caller.
 awk '$5 ~ "^/(candidate|tmp)(/|$)" {exit 1}' /proc/self/mountinfo
 global_addresses="$(ip -o addr show scope global)"
 ipv4_routes="$(ip route show)"
 ipv6_routes="$(ip -6 route show default)"
 [[ -z "$global_addresses" && -z "$ipv4_routes" && -z "$ipv6_routes" ]]
else
 mode=ci
 [[ "${GITHUB_ACTIONS:-}" == true && "${M03_PHYSICAL_CONTAINER:-}" == vibress-m03-physical-ci && "${M03_PHYSICAL_COMPONENT:-}" == 1 ]]
 name="$M03_PHYSICAL_CONTAINER"
fi
image=postgres@sha256:81e77a4833487b8132fe4b00bedd39dc3f74b8641e387f19312a48f7de218c2e
owned_ci_container() {
 [[ "$(docker inspect -f '{{index .Config.Labels "vibress.m03.physical"}}' "$name")" == ci ]]
}
fixture_exec() {
 if [[ "$mode" == local ]]; then
   "$@"
 else
   owned_ci_container || return 1
   docker exec -i -u postgres "$name" "$@"
 fi
}
assert_cluster() {
 local data tcp
 data="$(fixture_exec psql -X -p 5433 -h /tmp/m03-physical -U vibress -d vibress -Atqc 'SHOW data_directory')"
 tcp="$(fixture_exec env PGPASSWORD=vibress PGCONNECT_TIMEOUT=4 psql -X -p 5433 -h 127.0.0.1 -U vibress -d vibress -Atqc 'SHOW data_directory')"
 [[ "$data" == "$tcp" ]]
 case "$data" in
 /tmp/m03-physical/primary|/tmp/m03-physical/restored) fixture_exec pg_ctl -D "$data" status >/dev/null ;;
 *) echo 'refusing database outside the owned M03 fixture' >&2; exit 1 ;;
 esac
}
case "$1" in
start)
 if [[ "$mode" == ci ]]; then
   docker pull "$image"
   docker image inspect --format '{{json .RepoDigests}}' "$image"
   docker run -d --name "$name" --label vibress.m03.physical=ci --network host --entrypoint sleep "$image" infinity >/dev/null
 fi
 fixture_exec bash -s <<'PG'
set -euo pipefail
umask 077
[[ "$(pg_config --version)" == 'PostgreSQL 16.16' ]]
mkdir /tmp/m03-physical /tmp/m03-physical/archive
printf '%s\n' vibress > /tmp/m03-physical/pw
initdb -D /tmp/m03-physical/primary --username=vibress --pwfile=/tmp/m03-physical/pw --auth-local=trust --auth-host=scram-sha-256 >/dev/null
rm /tmp/m03-physical/pw
cat >> /tmp/m03-physical/primary/postgresql.conf <<'CONF'
listen_addresses = '127.0.0.1'
port = 5433
unix_socket_directories = '/tmp/m03-physical'
wal_level = replica
archive_mode = on
archive_command = 'test ! -f /tmp/m03-physical/archive/%f && cp %p /tmp/m03-physical/archive/%f'
fsync = on
full_page_writes = on
synchronous_commit = on
track_commit_timestamp = on
CONF
pg_ctl -D /tmp/m03-physical/primary -l /tmp/m03-physical/primary.log -w start
createdb -p 5433 -h /tmp/m03-physical -U vibress vibress
[[ "$(psql -p 5433 -h /tmp/m03-physical -U vibress -d vibress -Atqc 'SHOW server_version_num')" == 160016 ]]
PG
 ;;
assert-owned)
 assert_cluster
 ;;
dump|load)
 [[ "$mode" == local ]]
 [[ "$2" =~ ^(vibress_s03_[a-z0-9]+|vibress_c01)_[0-9a-f]{8}$ || ( "$1" == load && "$2" =~ ^vibress_c01_[0-9a-f]{8}_restore$ ) ]]
 assert_cluster
 if [[ "$1" == dump ]]; then
   pg_dump -p 5433 -h /tmp/m03-physical -U vibress --format=custom --dbname "$2"
 else
   pg_restore -p 5433 -h /tmp/m03-physical -U vibress --exit-on-error --single-transaction --dbname "$2"
 fi
 ;;
backup)
 assert_cluster
 fixture_exec bash -euc '
 r=/tmp/m03-physical
 start=$(cut -d " " -f1 /proc/uptime)
 pg_basebackup -p 5433 -h "$r" -U vibress -D "$r/backup" -X stream -c fast --manifest-checksums=SHA256
 pg_verifybackup "$r/backup"
 end=$(cut -d " " -f1 /proc/uptime)
 echo "BACKUP_KIB=$(du -sk "$r/backup" | cut -f1)"; awk -v s="$start" -v e="$end" "BEGIN{print \"BACKUP_SECONDS=\" e-s}"
 '
 ;;
archive)
 [[ "$2" =~ ^[0-9A-F]{24}$ ]]
 assert_cluster
 fixture_exec bash -euc '
 start=$(cut -d " " -f1 /proc/uptime)
 for ((i=0;i<120;i++)); do [[ -s /tmp/m03-physical/archive/$1 ]] && break; sleep 1; done
 [[ -s /tmp/m03-physical/archive/$1 ]]
 end=$(cut -d " " -f1 /proc/uptime); awk -v s="$start" -v e="$end" "BEGIN{print \"ARCHIVE_WAIT_SECONDS=\" e-s}"
 ' -- "$2"
 ;;
invalid-backup)
 assert_cluster
 fixture_exec bash -euc '
 r=/tmp/m03-physical
 cp -a "$r/backup" "$r/invalid"
 printf x >> "$r/invalid/PG_VERSION"
 if pg_verifybackup "$r/invalid" >"$r/invalid.log" 2>&1; then exit 1; fi
 grep -E "size|checksum|PG_VERSION" "$r/invalid.log"
 echo INVALID_PHYSICAL_BACKUP_REFUSED=PASS
 '
 ;;
restore)
 [[ -z "$2" || "$2" =~ ^[0-9A-F]{24}$ ]]
 assert_cluster
 fixture_exec bash -euc '
 r=/tmp/m03-physical
 pg_ctl -D "$r/primary" -m fast -w stop
 ! pg_ctl -D "$r/primary" status
 if [[ -n "$1" ]]; then
   # The needed target segment must not be part of the streamed base backup.
   [[ ! -f "$r/backup/pg_wal/$1" ]] || { echo "target WAL was included in base backup; negative scenario cannot prove absence" >&2; exit 1; }
   cp -a "$r/backup" "$r/missing"
   mkdir "$r/incomplete-archive"
   # Exclude the target segment and its predecessor. pg_create_restore_point
   # returns the end-of-record LSN, so when the record ends at a segment
   # boundary pg_walfile_name names the NEXT segment while the record lies
   # in the previous one; excluding only $1 then lets recovery reach the
   # target. Excluding every segment from prev($1) onward guarantees the
   # missing cluster cannot reach the target.
   target_timeline=${1:0:8}
   target_index=$((16#${1:8}))
   prev_index=$((target_index - 1))
   for f in "$r/archive/"*; do
     b=$(basename "$f")
     if [[ "$b" =~ ^[0-9A-F]{24}$ && "${b:0:8}" == "$target_timeline" ]]; then
       if (( 16#${b:8} < prev_index )); then cp "$f" "$r/incomplete-archive/"; fi
     else
       cp "$f" "$r/incomplete-archive/"
     fi
   done
   cat >> "$r/missing/postgresql.auto.conf" <<BAD
archive_mode = off
hot_standby = off
restore_command = '\''cp /tmp/m03-physical/incomplete-archive/%f %p'\''
recovery_target_name = '\''vibress_component_target'\''
recovery_target_action = promote
BAD
   touch "$r/missing/recovery.signal"
   if pg_ctl -D "$r/missing" -l "$r/missing.log" -w -t 30 start; then
     pg_ctl -D "$r/missing" -m fast -w stop
     exit 1
   fi
   ! pg_ctl -D "$r/missing" status
   grep -E "recovery ended before configured recovery target was reached|could not locate required checkpoint record" "$r/missing.log"
   echo MISSING_TARGET_WAL_REFUSED=PASS
 fi
 start=$(cut -d " " -f1 /proc/uptime)
 cp -a "$r/backup" "$r/restored"
 cat >> "$r/restored/postgresql.auto.conf" <<CONF
archive_mode = off
restore_command = '\''cp /tmp/m03-physical/archive/%f %p'\''
recovery_target_name = '\''vibress_component_target'\''
recovery_target_action = promote
CONF
 touch "$r/restored/recovery.signal"
 pg_ctl -D "$r/restored" -l "$r/restored.log" -w start || { tail -80 "$r/restored.log"; exit 1; }
 for ((i=0;i<120;i++)); do
   [[ "$(psql -p 5433 -h "$r" -U vibress -d vibress -Atqc "SELECT pg_is_in_recovery()" 2>/dev/null || true)" == f ]] && break
   sleep 1
 done
 [[ "$(psql -p 5433 -h "$r" -U vibress -d vibress -Atqc "SELECT pg_is_in_recovery()")" == f ]]
 end=$(cut -d " " -f1 /proc/uptime); awk -v s="$start" -v e="$end" "BEGIN{print \"RESTORE_DATABASE_AVAILABLE_SECONDS=\" e-s}"
 pg_controldata "$r/restored" | grep -E "Database system identifier|TimeLineID"
 grep -E "recovery stopping|redo done|selected new timeline|archive recovery complete" "$r/restored.log"
 ' -- "$2"
 ;;
cleanup)
 # Dispose of the entire local container from the host; never delete a
 # path on the caller's filesystem or stop a nonfixture PostgreSQL server.
 [[ "$mode" == ci ]]
 if owned_ci_container 2>/dev/null; then docker rm -f "$name" >/dev/null; fi
 ! docker inspect "$name" >/dev/null 2>&1
 ;;
*) exit 2 ;;
esac
