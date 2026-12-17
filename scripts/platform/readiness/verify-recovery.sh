#!/usr/bin/env bash
# Quiesced source -> independently booted target. Fixture only, never production.
set -Eeuo pipefail
[[ ${READINESS_RECOVERY_CONFIRM:-} == isolated-local-fixture ]] || { echo 'Disposable recovery confirmation required' >&2; exit 2; }
[[ $# == 1 && $1 == /tmp/vibress-stage-* && -d $1 ]] || { echo 'Expected private /tmp/vibress-stage-* bundle' >&2; exit 2; }
dir=$1
source_env=$dir/stage.env
target_env=$dir/recovery.env
lookup() { awk -F= -v k="$2" '$1 == k { print substr($0, length(k) + 2) }' "$1"; }
source=$(lookup "$source_env" COMPOSE_PROJECT_NAME)
target=$(lookup "$target_env" COMPOSE_PROJECT_NAME)
[[ $source =~ ^vibress-readiness-[a-z0-9-]+$ && $target == "$source-dr" ]] || exit 2
source_cmd=(docker compose -p "$source" --env-file "$source_env" -f compose.prod.yml -f scripts/platform/readiness/compose.yml)
if [[ -r $dir/images.yml ]]; then source_cmd+=(-f "$dir/images.yml"); fi
target_cmd=(docker compose -p "$target" --env-file "$target_env" -f compose.prod.yml -f scripts/platform/readiness/compose.yml -f "$dir/recovery-images.yml")
# Optional isolated-fixture IPAM overlays, never use project discovery or global cleanup.
if [[ -r $dir/network-ipam.yml ]]; then source_cmd+=(-f "$dir/network-ipam.yml"); fi
if [[ -r $dir/dr/network-ipam.yml ]]; then target_cmd+=(-f "$dir/dr/network-ipam.yml"); fi
pg() { docker exec -i "$1-postgres-1" psql -X -v ON_ERROR_STOP=1 -qAt -U vibress -d vibress "${@:2}"; }
assert_project() {
  [[ $(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$1-$2-1") == "$1" ]]
}
for project in "$source" "$target"; do
  for service in postgres redis s3; do assert_project "$project" "$service"; done
  for ((i=0; i<30; i++)); do
    if docker exec "$project-postgres-1" pg_isready -U vibress -d vibress >/dev/null; then break; fi
    sleep 1
  done
  docker exec "$project-postgres-1" pg_isready -U vibress -d vibress >/dev/null
done
[[ $(pg "$source" -c "select count(*) from posts where slug like 'readiness-article-%';") == 800 ]]
[[ $(pg "$target" -c "select to_regclass('public.posts') is null;") == t ]]
[[ -s "$dir/s3-runtime-password" && -r "$dir/queue-probe.mjs" && -r "$dir/legacy-routed.json" ]]
source_origin=$(lookup "$source_env" SITE_URL)
target_origin=$(lookup "$target_env" SITE_URL)
[[ $source_origin =~ ^https://localhost:[0-9]{4,5}$ && $target_origin =~ ^https://localhost:[0-9]{4,5}$ && $source_origin != "$target_origin" ]]
legacy_path=$(jq -er '.media.url' "$dir/legacy-routed.json")
[[ $legacy_path =~ ^/content/media/[a-z0-9-]+/legacy-routed\.pdf$ ]]
tls=(curl --noproxy '*' --max-time 3 --cacert "$dir/tls/cert.pem" -fsS)
assert_ready() {
  local origin=$1 service port attempt id all_ready
  shift
  for ((attempt=1; attempt<=30; attempt++)); do
    all_ready=1
    for service in api worker; do
      port=7780; [[ $service == api ]] || port=7782
      local -a ids=()
      while IFS= read -r id; do [[ -z $id ]] || ids+=("$id"); done < <("$@" ps --status running -q "$service")
      if [[ ${#ids[@]} != 2 ]]; then all_ready=0; continue; fi
      for id in "${ids[@]}"; do
        if ! docker exec "$id" wget -T 2 -qO /dev/null "http://127.0.0.1:$port/health/ready"; then all_ready=0; fi
      done
    done
    if [[ $all_ready == 1 ]] && "${tls[@]}" "$origin/api/setup/v1/status" 2>/dev/null | jq -e '.installed == true' >/dev/null; then
      printf 'all_replicas_and_tls_ready attempt=%s\n' "$attempt"
      return 0
    fi
    sleep 1
  done
  echo 'Both API and Worker replicas and verified TLS did not become ready' >&2
  return 1
}
umask 077
out=$(mktemp -d "$dir/recovery.XXXXXX")
assert_ready "$source_origin" "${source_cmd[@]}"
"${tls[@]}" --max-time 15 "$source_origin$legacy_path" > "$out/legacy-local.bin"
test -s "$out/legacy-local.bin"
run="r$(date +%s)"
printf 'quiesced recovery budget: RTO <= 120 s, acknowledged fixture rows/media/jobs preserved, post-checkpoint edit absent; no zero-loss claim\n'

# Provision the target role before restore, without starting the target API/worker.
"${target_cmd[@]}" up --no-build -d migrate
"${target_cmd[@]}" wait migrate
pg "$target" -c 'SELECT count(*) FROM posts;'

# Shutdown producers and consumers before taking related storage checkpoints.
# Resume the disposable source only after restoring and checking the target.
resume_source() { "${source_cmd[@]}" up --no-build -d --scale api=2 --scale worker=2; }
trap 'status=$?; resume_source || true; exit "$status"' EXIT
"${source_cmd[@]}" stop api worker
probe() {
  local side=$1; shift
  local -a compose=("${source_cmd[@]}")
  if [[ $side == "$target" ]]; then compose=("${target_cmd[@]}"); fi
  "${compose[@]}" run --rm -T --no-deps -e READINESS_QUEUE_CONFIRM=isolated-local-fixture \
    -v "$dir/queue-probe.mjs:/tmp/queue-probe.mjs:ro" --entrypoint node worker /tmp/queue-probe.mjs "$@"
}
probe "$source" enqueue "$run" 100 > "$out/queue-before.json"
[[ $(jq -r .counts.waiting "$out/queue-before.json") == 100 ]]

# These are dormant persistence fixtures. All restricted endpoints stay disabled.
pg "$source" <<'SQL'
UPDATE posts SET excerpt='Synthetic article fixture' WHERE publication_id='pub_default' AND slug='readiness-article-1';
INSERT INTO platform_applications (id,name) VALUES ('app-a','Restore fixture A'),('app-b','Restore fixture B') ON CONFLICT DO NOTHING;
INSERT INTO platform_installations (id,application_id,environment) VALUES ('restore-fixture','app-a','test'),('restore-fixture-b','app-b','test') ON CONFLICT DO NOTHING;
INSERT INTO platform_tenants (id,application_id,name) VALUES ('tenant-a','app-a','Tenant A'),('tenant-b','app-b','Tenant B') ON CONFLICT DO NOTHING;
INSERT INTO platform_crm_customers (id,application_id,tenant_id,name) VALUES ('customer-a','app-a','tenant-a','Customer A'),('customer-b','app-b','tenant-b','Customer B') ON CONFLICT DO NOTHING;
INSERT INTO platform_visual_app_irs (installation_id,application_id,tenant_id,app_id,epoch,ir_json,updated_by)
SELECT 'restore-fixture','app-'||t, 'tenant-'||t,'app-'||t,2,jsonb_build_object('irVersion',1,'studioDocumentVersion',1,'appId','app-'||t,'forms','[]'::jsonb,'pages','[]'::jsonb),'fixture-operator'
FROM (VALUES ('a'),('b')) s(t) ON CONFLICT DO NOTHING;
INSERT INTO platform_cloud_usage_events (installation_id,application_id,tenant_id,event_id,units,provider_mode)
SELECT 'restore-fixture','app-'||t,'tenant-'||t,'event-'||t,17,'fixture-only' FROM (VALUES ('a'),('b')) s(t) ON CONFLICT DO NOTHING;
SQL
checkpoint=$(date +%s)
pg "$source" -c 'SELECT clock_timestamp();' > "$out/checkpoint.txt"
docker exec "$source-postgres-1" pg_dump -U vibress -d vibress --format=custom > "$out/site.pgdump"
media_key=$(docker exec "$source-s3-1" mc find local/readiness-media --name readiness-fixture.pdf | awk '/^local\/readiness-media\/media\/[a-z0-9-]+\/readiness-fixture\.pdf$/{sub(/^local\/readiness-media\//, ""); print; exit}')
[[ $media_key =~ ^media/[a-z0-9-]+/readiness-fixture\.pdf$ ]]
docker exec "$source-s3-1" mc cat "local/readiness-media/$media_key" > "$out/media.pdf"
docker run --rm --network none -v "${source}_vibress_content:/content:ro" postgres:16-alpine tar -C /content -cf - . > "$out/content.tar"
docker exec "$source-redis-1" redis-cli SAVE | grep -Fx OK
docker cp "$source-redis-1:/data/dump.rdb" "$out/dump.rdb"
(cd "$out" && shasum -a 256 site.pgdump media.pdf content.tar dump.rdb legacy-local.bin > SHA256SUMS)
pg "$source" -c "update posts set excerpt='post-checkpoint synthetic change' where publication_id='pub_default' and slug='readiness-article-1';"
outage=$(date +%s)
(cd "$out" && shasum -a 256 -c SHA256SUMS)
echo "simulated checkpoint age at outage: $((outage - checkpoint)) s"

# Restore an independent DB, S3 bucket, Redis RDB, and content/configuration.
docker exec -i "$target-postgres-1" pg_restore -U vibress -d vibress --if-exists --clean --no-owner --exit-on-error --single-transaction < "$out/site.pgdump"
docker exec "$target-s3-1" sh -c 'mc alias set local http://127.0.0.1:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null; mc mb local/readiness-media --ignore-existing'
if docker exec "$source-s3-1" test -r /tmp/readiness-media-policy.json; then
  docker exec "$source-s3-1" sh -c 'cat /tmp/readiness-media-policy.json' | docker exec -i "$target-s3-1" sh -c 'tee /tmp/readiness-media-policy.json >/dev/null'
else
  docker exec -i "$target-s3-1" sh -c 'tee /tmp/readiness-media-policy.json >/dev/null' <<'JSON'
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:GetBucketLocation","s3:ListBucket"],"Resource":["arn:aws:s3:::readiness-media"]},{"Effect":"Allow","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject"],"Resource":["arn:aws:s3:::readiness-media/*"]}]}
JSON
fi
docker exec -i "$target-s3-1" sh -c 'read -r pass; mc admin user add local readiness-media-app "$pass" >/dev/null' < "$dir/s3-runtime-password"
docker exec "$target-s3-1" mc admin policy create local readiness-media /tmp/readiness-media-policy.json
docker exec "$target-s3-1" mc admin policy attach local readiness-media --user readiness-media-app
docker exec -i "$target-s3-1" mc pipe "local/readiness-media/$media_key" < "$out/media.pdf"
# Empty target only: remove its empty AOF, then boot once from RDB and write a
# new AOF before starting the real Redis service with its production flags.
"${target_cmd[@]}" stop redis
docker exec "$target-s3-1" mc cat "local/readiness-media/$media_key" | cmp "$out/media.pdf" -
docker run --rm -i --network none -v "${target}_redis_data:/data" --entrypoint sh redis:7-alpine -ec '
  test -d /data; rm -rf /data/appendonlydir; tee /data/dump.rdb >/dev/null; chown redis:redis /data/dump.rdb;
  redis-server --bind 127.0.0.1 --dir /data --appendonly no --daemonize yes;
  for i in $(seq 1 10); do if redis-cli PING 2>/dev/null | grep -Fx PONG >/dev/null; then break; fi; sleep 1; done;
  redis-cli PING | grep -Fx PONG; redis-cli CONFIG SET appendonly yes | grep -Fx OK;
  for i in $(seq 1 10); do if redis-cli INFO persistence | grep -q "aof_rewrite_in_progress:0"; then break; fi; sleep 1; done;
  redis-cli INFO persistence | grep "aof_rewrite_in_progress:0";
  redis-cli INFO persistence | grep "aof_last_bgrewrite_status:ok"; redis-cli SHUTDOWN SAVE' < "$out/dump.rdb"
docker volume create --label "com.docker.compose.project=$target" --label com.docker.compose.volume=vibress_content "${target}_vibress_content" >/dev/null
docker run --rm -i --network none -v "${target}_vibress_content:/content" postgres:16-alpine tar -C /content -xf - < "$out/content.tar"
"${target_cmd[@]}" up --no-build -d redis
probe "$target" check "$run" 100 > "$out/queue-restored-pending.json"
[[ $(jq -r .counts.waiting "$out/queue-restored-pending.json") == 100 ]]

"${target_cmd[@]}" up --no-build -d --scale api=2 --scale worker=2
assert_ready "$target_origin" "${target_cmd[@]}"
"${tls[@]}" --max-time 15 "$target_origin$legacy_path" | cmp "$out/legacy-local.bin" -
printf 'restored legacy bytes match through verified target TLS\n'
for ((i=0; i<30; i++)); do
  probe "$target" check "$run" 100 > "$out/queue-processed.json"
  if [[ $(jq -r .counts.completed "$out/queue-processed.json") == 100 ]]; then break; fi
  sleep 1
done
[[ $(jq -r .counts.completed "$out/queue-processed.json") == 100 ]]
probe "$target" enqueue "$run" 100 > "$out/queue-replayed.json"
[[ $(jq -r .counts.completed "$out/queue-replayed.json") == 100 ]]
for table in publications platform_applications platform_installations platform_tenants platform_crm_customers platform_visual_app_irs platform_cloud_usage_events storage_configurations; do
  sql="select count(*),md5(coalesce(string_agg(row_to_json(t)::text, '' order by row_to_json(t)::text),'')) from $table t;"
  left=$(pg "$source" -c "$sql"); right=$(pg "$target" -c "$sql"); [[ $left == "$right" ]]
  printf '%s rows|checksum %s\n' "$table" "$right"
done
for pub in pub_default pub_stage_b; do
  sql="select count(*),md5(string_agg(content::text, '' order by id)) from posts where publication_id='$pub';"
  left=$(pg "$source" -c "$sql"); right=$(pg "$target" -c "$sql"); [[ $left == "$right" ]]
  printf '%s Studio posts rows|checksum %s\n' "$pub" "$right"
done
[[ $(pg "$target" -c "select count(*) from posts where excerpt='post-checkpoint synthetic change';") == 0 ]]
[[ $(pg "$target" -c "select NOT rolsuper AND NOT rolbypassrls from pg_roles where rolname='vibress_app';") == t ]]
pg "$target" <<'SQL'
BEGIN;
SET LOCAL ROLE vibress_app;
DO $$BEGIN
  IF (SELECT count(*) FROM platform_visual_app_irs) <> 0 OR (SELECT count(*) FROM platform_cloud_usage_events) <> 0 THEN RAISE EXCEPTION 'unscoped access'; END IF;
  PERFORM set_config('vibress.application_id', 'app-a', true), set_config('vibress.tenant_id','tenant-a',true);
  PERFORM set_config('vibress.installation_id','wrong-installation',true);
  IF (SELECT count(*) FROM platform_visual_app_irs) <> 0 OR (SELECT count(*) FROM platform_cloud_usage_events) <> 0 THEN RAISE EXCEPTION 'cross-installation access'; END IF;
  PERFORM set_config('vibress.installation_id','restore-fixture',true);
  IF (SELECT count(*) FROM platform_visual_app_irs) <> 1 OR (SELECT count(*) FROM platform_cloud_usage_events) <> 1 THEN RAISE EXCEPTION 'incorrect effective tenant scope'; END IF;
END$$;
ROLLBACK;
SQL
if lookup "$target_env" POSTGRES_APP_PASSWORD | docker exec -i "$target-postgres-1" sh -ec '
  read -r PGPASSWORD; export PGPASSWORD;
  pg_dump -h 127.0.0.1 -U vibress_app -d vibress --data-only -t platform_visual_app_irs >/dev/null' 2>"$out/runtime-backup-denial.log"; then
  echo 'Expected serving role to be denied complete installation backup' >&2; exit 1
fi
grep -q 'row-level security policy' "$out/runtime-backup-denial.log"
echo 'serving-role complete SQL export: denied by RLS'
printf 'RTO through checks: %s s\n' "$(( $(date +%s) - outage ))"
[[ $(( $(date +%s) - outage )) -le 120 ]]
resume_source
assert_ready "$source_origin" "${source_cmd[@]}"
"${tls[@]}" --max-time 15 "$source_origin$legacy_path" | cmp "$out/legacy-local.bin" -
trap - EXIT
printf 'resumed source legacy bytes match through verified TLS\n'
printf 'recovery evidence: %s\nbackup erasure: NOT_CLAIMED\n' "$out"
