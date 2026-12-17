#!/usr/bin/env node
/** Bounded, read-only workload for an isolated local readiness stack. */
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";

const origin = new URL(process.env.READINESS_ORIGIN ?? "https://localhost:18443");
const loopback = (url) => ["http:", "https:"].includes(url.protocol) &&
  ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && url.origin === url.href.slice(0, -1) && !url.username && !url.password;
if (!loopback(origin) || origin.protocol !== "https:") throw new Error("Use an isolated HTTPS loopback origin and trust its local CA");
const scenarios = [
  { name: "content-api", url: new URL("/api/content/v1/posts?limit=15", origin), p95Ms: 250, p99Ms: 500 },
  { name: "cms-page", url: new URL("/", origin), p95Ms: 750, p99Ms: 1500 },
];
if (process.env.READINESS_CRM_ORIGIN || process.env.READINESS_CRM_TOKEN) {
  const crm = new URL(process.env.READINESS_CRM_ORIGIN ?? "");
  const tenant = process.env.READINESS_CRM_TENANT;
  if (!loopback(crm) || !process.env.READINESS_CRM_TOKEN || !tenant) throw new Error("CRM workload requires a loopback fixture, synthetic bearer token and tenant");
  if (process.env.READINESS_REQUIRE_SAME_STACK === "1" && crm.origin !== origin.origin) throw new Error("CRM and CMS must share the staging TLS origin");
  scenarios.push({ name: "crm-customers", url: new URL("/crm/customers", crm), p95Ms: 250, p99Ms: 500,
    headers: { Authorization: `Bearer ${process.env.READINESS_CRM_TOKEN}`, "x-tenant-id": tenant } });
}
const profile = process.env.READINESS_PROFILE ?? "short";
if (!["short", "extended"].includes(profile)) throw new Error("Unknown readiness profile");
// The extended local profile sustains the previous fixture rate for 10 minutes
// and triples the diagnostic burst window; it does not raise the load ceiling.
const extended = profile === "extended";
const phases = [
  { name: "load", seconds: extended ? 60 : 15, concurrency: 4, capRps: 12, minRps: 8, maxErrorRate: 0 },
  { name: "stress", seconds: extended ? 60 : 20, concurrency: 16, capRps: 48 },
  { name: extended ? "extended-local-soak" : "short-soak", seconds: extended ? 600 : 120, concurrency: 6, capRps: 18, minRps: 12, maxErrorRate: 0 },
];
// This intentionally measures a small single-host workload, not regional
// latency or a capacity claim. Separate status accounting exposes throttling.
const selected = process.env.READINESS_SCENARIO ? scenarios.filter(({ name }) => name === process.env.READINESS_SCENARIO) : scenarios;
if (selected.length === 0) throw new Error("Unknown readiness workload");
console.log(JSON.stringify({ profile: `local-readiness-v1-${profile}`, budgets: selected.map(({ name, p95Ms, p99Ms }) => ({ name, p95Ms, p99Ms })), phases }));
const percentile = (values, p) => values.length ? Number(values[Math.ceil(p * values.length) - 1].toFixed(2)) : null;
let failed = false;
for (const scenario of selected) {
  const send = async () => {
    const t0 = performance.now();
    try {
      const response = await fetch(scenario.url, { redirect: "manual", signal: AbortSignal.timeout(5000), headers: scenario.headers });
      const body = await response.arrayBuffer();
      return { latency: performance.now() - t0, status: response.status, bytes: body.byteLength };
    } catch (error) {
      return { latency: performance.now() - t0, status: error.name === "TimeoutError" ? "timeout" : "transport-error", bytes: 0 };
    }
  };
  const probe = await send();
  if (probe.status !== 200 || !probe.bytes) throw new Error(`${scenario.name} failed preflight: ${probe.status}`);
  for (const phase of phases) {
    const started = performance.now();
    const end = started + phase.seconds * 1000;
    const observations = [];
    const spacing = 1000 / phase.capRps;
    await Promise.all(Array.from({ length: phase.concurrency }, async (_, lane) => {
      let slot = started + lane * spacing;
      while (slot < end) {
        const delay = slot - performance.now();
        if (delay > 0) await sleep(delay);
        if (performance.now() >= end) break;
        observations.push(await send());
        // Never burst to make up missed slots after a response stalls.
        slot += spacing * phase.concurrency;
        if (slot < performance.now()) slot += Math.ceil((performance.now() - slot) / (spacing * phase.concurrency)) * spacing * phase.concurrency;
      }
    }));
    const duration = (performance.now() - started) / 1000;
    const successes = observations.filter((result) => result.status === 200 && result.bytes > 0);
    const latencies = successes.map(({ latency }) => latency).sort((a, b) => a - b);
    const counts = Object.create(null);
    for (const result of observations) counts[result.status] = (counts[result.status] ?? 0) + 1;
    const rps = Number((successes.length / duration).toFixed(2));
    const errorRate = 1 - successes.length / Math.max(1, observations.length);
    const p50Ms = percentile(latencies, 0.5), p95Ms = percentile(latencies, 0.95), p99Ms = percentile(latencies, 0.99);
    const status = phase.minRps === undefined ? "OBSERVED" : rps >= phase.minRps && errorRate <= phase.maxErrorRate && p95Ms <= scenario.p95Ms && p99Ms <= scenario.p99Ms ? "PASS" : "FAIL";
    failed ||= status === "FAIL";
    console.log(JSON.stringify({ scenario: scenario.name, phase: phase.name, status, duration, requests: observations.length,
      rps, errorRate, counts, p50Ms, p95Ms, p99Ms, responseBytes: successes[0]?.bytes ?? null }));
  }
}
if (failed) process.exitCode = 1;
