# M08-E03 Performance Budgets — v1

**Status: `PRE-REGISTERED — NOT MEASURED / NOT ACCEPTANCE EVIDENCE`**  
**Scope:** bounded self-hosted Vibress CMS + independent CRM profile for M08-E03.  
**Budget author:** Agent 01 — Architecture / Integration. The Project Owner has authorized Agents 01/04/11 to establish and pre-register engineering budgets. This record does not claim independent Agent 04/11 review, test execution, Epic closure, release approval, or production authorization.  
**Prepared:** 2026-12-10  
**Authoring checkout:** `readiness/production-go` at `ba23ad0802001b7e0e773810ce6beb2705582d3a` (documentation baseline only; not the benchmark candidate).

## 1. Acceptance intent and boundary

The original M08-E03 criterion requires repeatable p50/p95/p99 results for startup, memory, migrations, and job latency under disclosed workloads. The Wave 3 execution criterion additionally requires reproducible load/latency/error budgets under real CRM workloads and measured SLI/SLO under capacity and failure-injection fixtures. This file pre-registers the bounded workload and targets below; it supplies none of the required observations.

This is a single-host, recommended-hardware self-hosting profile, not a universal throughput claim or a hosted-service SLA. It does not replace M08-E04: backup/restore correctness, RPO and RTO remain separately owned by E04. E03 may record restart readiness and migration duration, but must not present either as DR recovery evidence.

## 2. Workload topology and hardware

| Component          | Pre-registered profile                                                                                                                                                                                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Target             | One dedicated Linux host; **4 vCPU, 8 GiB RAM, at least 20 GB SSD/NVMe**. This uses the documented self-hosting guide's recommended CPU/RAM and minimum disk profile; the 2-vCPU/4-GB minimum is not the E03 target.                                                        |
| Runtime            | Docker Engine 24+ and Docker Compose v2; Node.js 24; PostgreSQL 16 (record exact patched minor and image digest; repository security evidence requires PG 16.16+); Redis 7 (record exact patch and image digest).                                                           |
| Services           | One production-shaped Compose stack: gateway, Web SSR, Admin/Portal, API, Worker, migration service, PostgreSQL and Redis. Use the documented private backend network and persistent volumes. Pin all image/artifact digests for each run.                                  |
| Storage and edge   | `STORAGE_PROVIDER=local` on the persistent content volume; requests enter through the shipped gateway. No CDN, external object store, SMTP, or hosted control plane in this profile. Media-transfer throughput is out of scope.                                             |
| CRM/CMS separation | Existing CMS compatibility fixture remains the CMS identity; CRM is a separately installed application/installation with its own tenant-scoped records. Do not merge publication and CRM identities or claim that this profile proves two-install infrastructure isolation. |
| Load generator     | Separate Linux host, at least 2 vCPU/4 GiB, same region/LAN; p95 client-to-target RTT ≤5 ms and generator CPU <70%. Record exact hardware, OS, RTT and generator version. A saturated generator or dropped scheduled starts invalidates the run.                            |

Use disposable data and non-production credentials only. Keep images pre-pulled for startup measurements. The benchmark must traverse the gateway and real API/Web/Worker/database path; in-process injection, mocks, cached fixture objects, or a synthetic route are not substitutes.

## 3. Dataset floors

The seed is a repeatable, integrity-checked dataset built through the actual supported schema and migration path. Report exact row counts by table and tenant, database size, index size, seed version and seed/input digest. Do not use production/customer data.

| Dataset         | Minimum before measurement                                                                                                                                                                                                                                                                                                                                                                                         | Rationale                                                                                                                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CMS             | **20,000 persisted post records**, split evenly across two publications: one includes `pub_default`, the other is a distinct publication. Use real persisted records spanning published, draft and scheduled states; preserve each publication's ownership and indexes. Record state and body-size distributions.                                                                                                  | Exercises indexed lookup, pagination and tenant/publication scoping beyond the small compatibility/health fixtures while remaining bounded for the documented 4-vCPU/8-GiB self-hosting host. |
| Independent CRM | **10 CRM tenants** in one independent CRM application/installation, with actual relational rows and valid foreign keys: six small tenants × (100 customers, 200 deals, 500 activities); three medium × (500, 1,000, 2,500); one large × (2,000, 4,000, 10,000). Add one organization and 20 staff per tenant. Total floor: **33,010 CRM rows** (32,800 customers/deals/activities + 10 organizations + 200 staff). | This gives a declared 60/30/10 tenant-size mix and enough uneven data to expose list/query and tenant-skew effects without pretending to model every customer installation.                   |

All CRM records must be queried through the real authenticated CRM route/action and actual PostgreSQL schema. Each tenant must be exercised; run separate expected-denial cross-tenant controls and report them separately from availability errors. Do not count a queue enqueue without a real Worker consuming the resulting job.

## 4. Nominal offered load and latency/error budgets

Use a **constant-arrival/open-loop** schedule so slower responses do not reduce offered load. Run a 10-minute warm-up, then a 30-minute measured mixed-load interval. Cap nominal concurrent in-flight requests at the per-scenario values below; inability to issue a scheduled request at the cap is a missed arrival and counts against the error budget. Keep at least 1,000 scheduled observations per HTTP scenario and per job-latency scenario; otherwise mark that scenario `INSUFFICIENT SAMPLE`.

| Scenario (real path)                                                                        |               Offered rate / concurrency |     p50 |       p95 |       p99 |                                                           Nominal error budget |
| ------------------------------------------------------------------------------------------- | ---------------------------------------: | ------: | --------: | --------: | -----------------------------------------------------------------------------: |
| CMS public published-post render/read through gateway and Web/API                           |              15 requests/s; 30 in flight | ≤200 ms |   ≤500 ms | ≤1,000 ms |                                        ≤0.1% 5xx, timeouts, or missed arrivals |
| CRM authenticated read mix: paginated list, detail and search                               |               8 requests/s; 16 in flight | ≤250 ms |   ≤650 ms | ≤1,250 ms |                                        ≤0.1% 5xx, timeouts, or missed arrivals |
| CRM authenticated mutation/custom deal-approval action, including committed DB/outbox write |                2 requests/s; 4 in flight | ≤400 ms | ≤1,000 ms | ≤2,000 ms | ≤0.1% 5xx, timeouts, or missed arrivals; zero incorrect or cross-tenant writes |
| Resulting durable Worker job, enqueue timestamp to successful handler completion            | 2 jobs/s (one per successful CRM action) |    ≤1 s |      ≤5 s |     ≤15 s |          ≤0.1% terminal failures; zero lost jobs or duplicate business effects |

The combined nominal HTTP offer is **25 requests/s** plus **2 resulting jobs/s**. This is an intentionally modest capacity floor for the documented recommended host, not a maximum-capacity claim or a copied diagnostic default. At the p95 targets, Little's-Law in-flight estimates are about 8 CMS, 6 CRM reads and 2 CRM writes; the per-scenario ceilings leave execution headroom while bounding clients. A 30-minute interval offers at least 3,600 observations for each 2 requests/s-or-jobs/s path. Use a 10-second HTTP timeout and record timed-out requests at that timeout; report offered, started, completed, timed-out and failed counts separately. Compute nearest-rank percentiles over started attempts, and count missed scheduled arrivals in the error-budget denominator even though they have no response latency. Expected 4xx responses in explicit authorization-denial controls are not availability errors; unexpected 4xx responses are.

These are deliberately service-level budgets for a full gateway-to-runtime path on the documented recommended host. They are looser than in-process unit thresholds because those exclude network, database, queue and SSR work. The nominal 0.1% error ceiling provides 10× headroom against the production manual's 1% high-error-rate alert threshold. The latency limits are initial, conservative engineering objectives rather than values inferred from local health or synthetic tests; they remain unmeasured until this profile is run.

## 5. Stress, saturation and soak

1. **Saturation curve:** apply the same request/job mix at 50%, 75%, 100%, 125%, 150%, 175% and 200% of nominal, holding each step for 5 minutes (35 minutes total). Record the first budget breach, actual completed throughput, queue growth and resources. Do not claim that 200% meets nominal SLOs; this phase identifies the knee and must stop on OOM, data-integrity/isolation failure, or loss of service.
2. **Sustained stress:** hold 150% of nominal for 20 minutes. Budget: ≤1% 5xx/timeouts/missed arrivals; p95 ≤2× and p99 ≤3× the corresponding nominal target; no process restart/OOM, lost work, duplicate side effect, or tenant-isolation failure. Return to nominal and require the nominal latency/error budgets and queue bounds to recover within 5 minutes.
3. **Soak:** after warm-up, hold 100% nominal for **2 hours**, reporting 15-minute windows. Require no increasing queue trend, no OOM/restart, no unbounded memory growth (last-hour RSS/working-set increase ≤10% from the first-hour median), and the nominal latency/error budgets in every window.

Stress and soak outcomes are not interchangeable: report each duration and workload independently. Any load-generator saturation, service restart, changed configuration, or unplanned retry policy must be disclosed and the affected run cannot be marked a pass.

## 6. Resource and dependency bounds at nominal load

Measure host CPU and container cgroup memory at 1-second resolution, retaining raw samples. Use Node process RSS for API/Web/Worker; use container working set/cgroup memory for PostgreSQL and Redis to avoid summing shared PostgreSQL pages multiple times.

| Resource                                     | Budget                                                                                                                                                                                                                                                                       |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host CPU                                     | Average ≤3.0 cores over every 5-minute nominal window; no >3.6 cores for 5 consecutive minutes. This retains at least 25% average CPU headroom on the 4-vCPU target.                                                                                                         |
| Aggregate service memory                     | All running Vibress containers p95 ≤6.5 GiB and peak ≤7.0 GiB on the 8-GiB host, leaving host/OS headroom. No OOM kill or sustained swap-in/out.                                                                                                                             |
| API process RSS                              | p95 ≤768 MiB; peak ≤1,024 MiB.                                                                                                                                                                                                                                               |
| Web SSR process RSS                          | p95 ≤1,024 MiB; peak ≤1,280 MiB.                                                                                                                                                                                                                                             |
| Worker process RSS                           | p95 ≤512 MiB; peak ≤768 MiB.                                                                                                                                                                                                                                                 |
| PostgreSQL container working set             | Peak ≤2,048 MiB. Report `max_connections`, active/idle counts, pool wait and lock waits; total connections ≤80% of configured `max_connections`, pool-acquisition p95 ≤50 ms, zero connection errors/deadlocks and no unexplained lock wait >1 s.                            |
| Redis container working set                  | Peak ≤384 MiB; record `maxmemory` and persistence configuration. Zero evicted keys, blocked clients or connection errors during nominal load.                                                                                                                                |
| Gateway + Admin + Portal                     | Combined peak ≤512 MiB.                                                                                                                                                                                                                                                      |
| Migration service (separate migration phase) | Peak working set ≤1,024 MiB; aggregate container peak during the migration phase ≤7 GiB.                                                                                                                                                                                     |
| BullMQ / Worker                              | At nominal load, queue age p95 ≤5 s and p99 ≤15 s; waiting backlog <100 jobs; zero stalled jobs after recovery and backlog drains within 5 minutes after stress returns to nominal. Record worker count/concurrency and retries without tuning them after observing results. |

Container limits/configuration are not assumed from this budget. Record whether each bound is enforced by cgroups or only observed; an unenforced bound that is exceeded is still a failure, not a reason to silently change the threshold.

## 7. Startup, migration and recovery measurements

### Startup

Run **10** full-stack cold starts with images already present and the populated persistent dataset retained. Measure from `docker compose up -d` to successful readiness for API, Worker, Web and gateway-routed public/admin endpoints. Record every duration and p50/p95/p99. Target: **p95 ≤180 seconds**. This uses the production operations manual's stated `<3 minute` full-production orchestration target as the ceiling; the smaller local API health timing is not a substitute. Startup excludes image pulls and schema migration, which are separately recorded.

### Populated migration

The acceptance matrix still requires staging migration evidence. The production manual says migrations are run as a separate schema-owner operation with writers quiesced and does not support simultaneous old/new replicas in that runbook. Therefore:

- benchmark the supported previous schema → candidate migration on the populated floors above, with the exact migration journal and DB version recorded;
- measure elapsed time from migration command start through successful API/Worker readiness, plus lock-wait duration, exit status, row counts/checksums and post-migration query health;
- run from at least three independently restored disposable copies and report every observation (do not imply a statistically meaningful p99 from three runs);
- **numeric migration-duration ceiling is an unresolved blocking gate.** No accepted maintenance-window limit or populated-upgrade timing baseline was found in the reviewed canonical sources. Agent 02/04 must set and pre-register that ceiling from the supported migration/operations contract before the migration run. Do not infer it from the startup budget or invent a pass threshold.

### Recovery and E04 separation

M08-E03 does not set or accept RPO/RTO. M08-E04 owns database/object/queue backup, restore, migration recovery and measured RPO/RTO. Existing small local drill or `/health` timings do not prove full-stack, populated-data recovery performance. The current M08 staging-closure test does not execute a physical recovery, and this task runs no recovery drill. E03 may report service restart readiness only under “Startup”; full restore/failover timing remains an explicit E04 gate.

## 8. Current measurement gaps (not pass evidence)

- `apps/api/src/__tests__/performance-baseline.test.ts` uses serial `app.inject` samples (50 public reads, 50 searches and 20 mutations); its p95 thresholds and percentile helper do not establish offered capacity, concurrent load, p99 confidence, or resource limits.
- `tests/integration/m08-production-staging-closure.test.ts` creates a local Fastify `inject` route that runs `SELECT COUNT(*) FROM plugins`, then issues 50 calls in five batches. It does not exercise the real CRM route, generated CRUD, actual deal action/Worker consumer, sustained throughput, startup, populated migrations, or host/container resource sampling.
- The execution ledger records the above local/limited evidence and explicitly notes no capacity/soak claim. The acceptance matrix still lists staging CRM load, memory, migration and job-latency SLO evidence as missing.
- The earlier Agent 01/11 review summary referenced in the task was not present in the visible subagent conversation, and no matching M08-E03 summary was found in the reviewed execution package. It is not represented here as reviewed evidence. No benchmark, Docker command, database access, fixture modification, or external/production/Ruxbase access was performed for this record.

Before E03 can be accepted, a runner must collect the real external request path, open-loop offered/actual rate, raw latency samples, error and missed-arrival counts, cgroup/RSS/PG/Redis/queue samples, and the startup/migration observations above on the disclosed profile. A test contract, synthetic diagnostic, health probe, or this budget document alone is not acceptance evidence.

## 9. Version, digest and non-retrospective change control

- This is immutable **budget version v1**. Before every benchmark, compute this exact file's SHA-256 and record it with the benchmark manifest and report. Also pin source commit and Git tree, image/artifact digests, lockfile, migration journal, dataset/seed digest, load-generator version/config, hardware and runtime versions.
- Keep raw samples and failures with that manifest. The report must identify which targets were applied; never change a target after seeing results and then assess those same results against the revised target.
- Any changed budget requires a new versioned record (v2 or later) or dated addendum created **before** its affected benchmark, with each change, rationale, source/owner authorization and superseded version/hash stated. Retain v1 and all prior evidence; do not rewrite history.
- Creating this record changes no roadmap status, acceptance ledger, release gate, runtime script, fixture, or threshold elsewhere. Existing `PRODUCTION_NO_GO`, `RISK_ACCEPTANCE_NONE`, `RELEASE_AUTHORIZATION_PENDING`, and M08 closure/release states remain unchanged.

## 10. Source records

- [Original M08-E03 acceptance and completion proof](../../milestones/M08-v1-release.md) (M08-E03; E04 DR criteria are separate in the same source).
- [Wave 3 M08-E03 acceptance and end-gate](WAVE-03-M07-M08.md).
- [M08-E03 ledger entry and recorded implementation/test scope](EPIC-EXECUTION-LEDGER.json) (`M08-E03`; current record says `IMPLEMENTED_PENDING_TESTS`, not formally closed).
- [Final Epic Acceptance Matrix](FINAL-EPIC-ACCEPTANCE-MATRIX.md) (M08-E03 row and missing staging verification).
- [Self-hosting system requirements](https://github.com/vibress/docs/blob/main/guides/deployment/SELF_HOSTING.md#1-system-requirements) (2 vCPU/4 GB minimum; 4 vCPU/8 GB recommended; 20 GB SSD/NVMe minimum).
- [Production topology, PostgreSQL/Redis versions, migration operation and recovery boundaries](https://github.com/vibress/docs/blob/main/guides/deployment/PRODUCTION.md#1-production-architecture-overview).
- [Repository PostgreSQL security-version finding](../WAVE-01-DATABASE-SECURITY-CERTIFICATION.md) (PG 16.16+ requirement).
- [Golden CMS and independent CRM requirements](../../GOLDEN-APPLICATIONS.md) (distinct CMS/CRM identities; customers/deals/activities, generated CRUD, action, UI and Worker).
- [Current API performance baseline test](../../../../apps/api/src/__tests__/performance-baseline.test.ts).
- [Current M08 staging-closure test](../../../../tests/integration/m08-production-staging-closure.test.ts).
