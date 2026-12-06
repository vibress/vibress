# M03 disposable PostgreSQL 16.16 recovery fixture

The CI mode remains restricted to the workflow-owned `vibress-m03-physical-ci` container. Do not set `GITHUB_ACTIONS` locally. Local mode runs PostgreSQL and Vitest as the unprivileged `postgres` user inside a throwaway Linux container, with no shared Docker daemon socket, bind mounts, published ports, or network access at test time. It does not touch development or production databases.

Build the runner once per dependency/build-input change from the repository root. Use a clean, frozen candidate. The examples use Linux arm64 image inputs from the local evidence; use the matching supported architecture inputs if running on a different architecture.

```bash
candidate=$(git rev-parse HEAD)
git rev-parse "$candidate" "$candidate^{tree}"
scratch=$(mktemp -d)
git archive --format=tar "$candidate" > "$scratch/candidate.tar"

docker build -t m03-local:"$candidate" -f - "$scratch" <<'DOCKER'
FROM node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS node
FROM redis@sha256:7f7d30b7fdd09467bac58198a1f166dd69789d348d4fe859cccb20e0cf287fbe AS redis
FROM postgres@sha256:81e77a4833487b8132fe4b00bedd39dc3f74b8641e387f19312a48f7de218c2e
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=redis /usr/local/bin/redis-server /usr/local/bin/redis-server
RUN ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack \
    && corepack enable pnpm && mkdir /candidate && chown postgres:postgres /candidate
USER postgres
ENV HOME=/var/lib/postgresql
WORKDIR /candidate
ADD --chown=postgres:postgres candidate.tar /candidate
RUN test "$(node -v)" = v24.22.3 && test "$(pnpm -v)" = 11.22.0 \
    && pnpm install --frozen-lockfile && pnpm audit --prod --audit-level high
DOCKER

run_m03() {
  docker run --rm --network none --cap-drop ALL --security-opt no-new-privileges \
    --entrypoint bash -e M03_LOCAL_FIXTURE=I_CONFIRM_ISOLATED_LINUX_CONTAINER \
    -e DATABASE_URL=postgresql://vibress:vibress@127.0.0.1:5433/vibress \
    -e M03_FAULT_UPSTREAM_PORT=5433 \
    -e REDIS_URL=redis://127.0.0.1:6380 "$@"
}
```

Each invocation creates a new primary. Never select multiple physical scenarios in one invocation: physical restore replaces that primary. Archive and restore logs retain the named target, promotion timeline, and fixture timings. Nonselected Vitest cases appear as skips; run the functional suite separately.

```bash
(
set -e
for scenario in PHY-M03-01 PHY-M03-02 PHY-M03-03 PHY-M03-07; do
  run_m03 -e M03_PHYSICAL_COMPONENT=1 m03-local:"$candidate" -ec '
    bash tests/fixtures/m03-actual-physical-cluster.sh start
    pnpm exec vitest run --no-file-parallelism --passWithNoTests=false \
      tests/integration/platform-schema-migration-operator.test.ts -t "$1"
  ' -- "$scenario"
done

for scenario in retained rewound target-drift; do
  run_m03 -e M03_PHYSICAL_COMPONENT=1 -e M03_NORMATIVE_BACKFILL_PHYSICAL="$scenario" \
    m03-local:"$candidate" -ec '
      bash tests/fixtures/m03-actual-physical-cluster.sh start
      pnpm exec vitest run --no-file-parallelism --passWithNoTests=false \
        tests/integration/m03-normative-infrastructure.test.ts -t NORM-PHY-BACKFILL
    '
done
)
```

For normative provisioning and business physical recovery, run that same integration file with `-t 'NORM-PHY:'` instead, and replace `M03_NORMATIVE_BACKFILL_PHYSICAL` with `M03_NORMATIVE_PHYSICAL=1` (provisioning) or `M03_NORMATIVE_BUSINESS_PHYSICAL=1` (business). Run each once with `M03_NORMATIVE_REWIND=0` and once with `M03_NORMATIVE_REWIND=1`.

To add the real BACKFILL operator process-death matrix, run the entire normative integration file in a fresh container with `M03_BACKFILL_PROCESS_DEATH=1` (do not combine with PITR flags). The fixture reaps a real `SIGKILL` immediately after externally anchored admission, after the PostgreSQL writes but before COMMIT, after the original COMMIT acknowledgment but before the external outcome write, and after external outcome fsync but before the anchor advances. For the first three it requires matched, signed offline takeover and leaves the authority pending after outcome observation. The last must classify `LEDGER_AHEAD` and refuse open and matched takeover. The ordinary B04 lost-ACK case separately drops the PostgreSQL wire response.

For the functional suite, leave all physical environment flags unset. Start the PostgreSQL fixture and loopback Redis before invoking Vitest. `P06-E2E-18/47/50` and C01 use `pg_dump`/`pg_restore` in this mode and are **logical**, not WAL/PITR tests.

```bash
run_m03 -e M03_C01_LOGICAL_RESTORE=1 m03-local:"$candidate" -ec '
  bash tests/fixtures/m03-actual-physical-cluster.sh start
  redis-server --port 6380 --bind 127.0.0.1 --save "" --appendonly no --daemonize yes
  pnpm exec vitest run --no-file-parallelism --passWithNoTests=false \
    tests/integration/platform-schema-migration-operator.test.ts \
    tests/integration/platform-schema-migration-fault-injection.test.ts \
    tests/integration/m03-normative-infrastructure.test.ts \
    tests/integration/c01-legacy-cms-publication-identity.test.ts
'
```

Once evidence is collected, remove only the runner image and scratch directory created for this candidate. No local result authorizes production recovery, a role grant, or normal admission after historical reattestation.
