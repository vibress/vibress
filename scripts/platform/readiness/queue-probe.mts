/** Bundle with esbuild and run only inside the isolated readiness Worker network. */
import { createHash } from "node:crypto";
import { Queue, QUEUE_NAMES, getBullMqRedisConnection, getQueueIsolationOptions } from "@vibress/queue";

if (process.env.READINESS_QUEUE_CONFIRM !== "isolated-local-fixture") throw new Error("Disposable fixture confirmation required");
const [operation, prefix, size = "100"] = process.argv.slice(2);
const count = Number(size);
if (!["enqueue", "check"].includes(operation ?? "") || !/^[a-z0-9-]{1,32}$/.test(prefix ?? "") || !Number.isInteger(count) || count < 1 || count > 500) {
  throw new Error("Expected enqueue|check, run ID, and bounded job count");
}
const queue = new Queue(QUEUE_NAMES.SEARCH, { connection: getBullMqRedisConnection(), ...getQueueIsolationOptions() });
const jobs = Array.from({ length: count }, (_, i) => {
  const publicationId = i % 2 ? "pub_stage_b" : "pub_default";
  const n = i + 1;
  const id = createHash("md5").update(`${publicationId}:${n}`).digest("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  return { name: "index", data: { scope: "publication", publicationId, op: "upsert", doc: { entityType: "post", entityId: id, publicationId } },
    opts: { jobId: `readiness-${prefix}-${n}`, removeOnComplete: false, removeOnFail: false } };
});
const percentiles = (values: number[]) => {
  values.sort((a, b) => a - b);
  return [0.5, 0.95, 0.99].map((p) => values[Math.ceil(values.length * p) - 1] ?? null);
};
try {
  if (operation === "enqueue") await queue.addBulk(jobs);
  const rows = await Promise.all(jobs.map(async ({ opts }) => {
    const job = await queue.getJob(opts.jobId);
    return job ? { state: await job.getState(), wait: job.processedOn === undefined ? null : job.processedOn - job.timestamp,
      service: job.processedOn === undefined || job.finishedOn === undefined ? null : job.finishedOn - job.processedOn } : { state: "missing", wait: null, service: null };
  }));
  const counts: Record<string, number> = {};
  for (const { state } of rows) counts[state] = (counts[state] ?? 0) + 1;
  const report = JSON.stringify({ run: prefix, operation, jobs: count, counts,
    waitP50P95P99Ms: percentiles(rows.flatMap(({ wait }) => wait === null ? [] : [wait])),
    serviceP50P95P99Ms: percentiles(rows.flatMap(({ service }) => service === null ? [] : [service])) });
  await new Promise<void>((resolve, reject) => process.stdout.write(`${report}\n`, (error) => error ? reject(error) : resolve()));
  if (counts.failed || counts.missing) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : "Readiness queue probe failed");
  process.exitCode = 1;
} finally {
  await queue.close();
}
// Shared runtime modules own process-lifetime schedulers. No fixture work is
// pending after the Queue connection has closed and the report has flushed.
process.exit(process.exitCode ?? 0);
