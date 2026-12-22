#!/usr/bin/env node
// Fail-closed verifier for immutable OCI recovery runs (Option A, v0.2.0).
// Never trusts user-supplied run IDs or mutable tags alone.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SHA_RE = /^[0-9a-f]{40}$/;
const RUN_ID_RE = /^[1-9][0-9]*$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const SEMVER_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const COMPONENTS = ['api', 'worker', 'web', 'admin', 'portal', 'gateway'];
const ARCHITECTURES = ['amd64', 'arm64'];
const EXPECTED_REPO = 'vibress/vibress';
const EXPECTED_WORKFLOW_PATH = '.github/workflows/ghcr-publish.yml';

function req(cond, msg) {
  if (!cond) throw new Error(`OCI recovery verification failed: ${msg}`);
}

export function validateRecoveryInputs({ reuseOciRunId, productSha, releaseTag, releaseChannel, repository }) {
  req(repository === EXPECTED_REPO, `unexpected repository: ${repository}`);
  req(RUN_ID_RE.test(String(reuseOciRunId ?? '')), `invalid reuse_oci_run_id: ${reuseOciRunId}`);
  req(SHA_RE.test(String(productSha ?? '')), `invalid product_sha: ${productSha}`);
  req(SEMVER_TAG_RE.test(String(releaseTag ?? '')), `invalid release_tag: ${releaseTag}`);
  req(releaseChannel === 'core-rc' || releaseChannel === 'ga', `invalid release_channel: ${releaseChannel}`);
  return {
    reuseOciRunId: String(reuseOciRunId),
    productSha: String(productSha),
    releaseTag: String(releaseTag),
    releaseChannel,
    repository,
  };
}

export function verifyRecoveryRunMetadata({ run, jobs, artifacts, expected }) {
  validateRecoveryInputs(expected);
  req(run && typeof run === 'object', 'missing run metadata');
  req(String(run.id) === expected.reuseOciRunId, `run id mismatch: ${run.id} != ${expected.reuseOciRunId}`);
  req(run.repository?.full_name === EXPECTED_REPO, `unexpected run repository: ${run.repository?.full_name}`);
  req(run.path === EXPECTED_WORKFLOW_PATH, `unexpected workflow path: ${run.path}`);
  const allowedBranches = expected.releaseChannel === 'core-rc' ? ['main', 'readiness/production-go'] : ['main'];
  req(allowedBranches.includes(run.head_branch), `unauthorized source branch: ${run.head_branch}`);
  req(run.head_sha === expected.productSha, `head_sha mismatch: ${run.head_sha} != ${expected.productSha}`);
  req(run.status === 'completed', `original run not completed: ${run.status}`);

  req(Array.isArray(jobs) && jobs.length > 0, 'missing run jobs');
  const admission = jobs.find((j) => j.name === 'admission');
  req(admission && admission.conclusion === 'success', 'original admission job did not succeed');

  const requiredValidationJobs = [
    'validate-oci-and-sboms / dependency-audit',
    'validate-oci-and-sboms / promotion-rehearsal',
    ...COMPONENTS.flatMap((c) => ARCHITECTURES.map((a) => `validate-oci-and-sboms / ${c} / ${a}`)),
  ];
  for (const name of requiredValidationJobs) {
    const job = jobs.find((j) => j.name === name);
    req(job && job.conclusion === 'success', `required validation job did not succeed: ${name}`);
  }

  req(Array.isArray(artifacts) && artifacts.length > 0, 'missing run artifacts');
  const maxAttempt = Number(run.run_attempt ?? 1);
  const planPrefix = `promotion-plan-${expected.productSha}-`;
  const matchingAttempts = artifacts
    .filter((a) => a && a.expired === false && typeof a.name === 'string' && a.name.startsWith(planPrefix))
    .map((a) => a.name.slice(planPrefix.length))
    .filter((s) => /^[1-9][0-9]*$/.test(s) && Number(s) <= maxAttempt)
    .sort((a, b) => Number(b) - Number(a));
  const attempt = matchingAttempts[0];
  req(Boolean(attempt), `missing or expired required artifact: promotion-plan-${expected.productSha}-${maxAttempt}`);
  const requiredArtifacts = [
    `promotion-plan-${expected.productSha}-${attempt}`,
    ...COMPONENTS.flatMap((c) => ARCHITECTURES.map((a) => `sbom-${c}-${a}-${expected.productSha}-${attempt}`)),
  ];
  for (const name of requiredArtifacts) {
    const art = artifacts.find((a) => a.name === name);
    req(art && art.expired === false, `missing or expired required artifact: ${name}`);
  }

  return {
    verified: true,
    reuseOciRunId: expected.reuseOciRunId,
    productSha: expected.productSha,
    attempt,
    promotionPlanArtifact: `promotion-plan-${expected.productSha}-${attempt}`,
  };
}

export function verifyLiveDigestsMatchPlan({ plan, liveDigests }) {
  req(plan && Array.isArray(plan.images) && plan.images.length === COMPONENTS.length, 'incomplete promotion plan');
  const readBack = {};
  for (const comp of COMPONENTS) {
    const img = plan.images.find((i) => i.component === comp);
    req(img, `missing component in plan: ${comp}`);
    req(img.proposedRepository === `ghcr.io/vibress/${comp}`, `unexpected repository for ${comp}`);
    req(DIGEST_RE.test(img.index ?? ''), `invalid index digest for ${comp}`);
    const actual = liveDigests?.[comp];
    req(DIGEST_RE.test(actual ?? ''), `missing/invalid live digest for ${comp}`);
    req(actual === img.index, `live digest mismatch for ${comp}: ${actual} != ${img.index}`);
    readBack[comp] = actual;
  }
  return readBack;
}

function ghJson(endpoint) {
  return JSON.parse(execFileSync('gh', ['api', endpoint], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}

function main() {
  const cmd = process.argv[2];
  if (cmd === 'verify-run') {
    const expected = validateRecoveryInputs({
      reuseOciRunId: process.env.REUSE_OCI_RUN_ID,
      productSha: process.env.PRODUCT_SHA,
      releaseTag: process.env.RELEASE_TAG,
      releaseChannel: process.env.RELEASE_CHANNEL,
      repository: process.env.GITHUB_REPOSITORY,
    });
    const run = ghJson(`repos/${expected.repository}/actions/runs/${expected.reuseOciRunId}`);
    const jobs = ghJson(`repos/${expected.repository}/actions/runs/${expected.reuseOciRunId}/jobs?per_page=100`).jobs ?? [];
    const artifacts = ghJson(`repos/${expected.repository}/actions/runs/${expected.reuseOciRunId}/artifacts?per_page=100`).artifacts ?? [];
    const res = verifyRecoveryRunMetadata({ run, jobs, artifacts, expected });
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  if (cmd === 'check-digests') {
    const planPath = process.argv[3];
    const livePath = process.argv[4];
    const outPath = process.argv[5];
    req(planPath && livePath && outPath, 'usage: check-digests <plan.json> <live.json> <out.json>');
    const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
    const liveDigests = JSON.parse(fs.readFileSync(livePath, 'utf8'));
    const readBack = verifyLiveDigestsMatchPlan({ plan, liveDigests });
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(readBack));
    console.log(JSON.stringify({ verified: true, count: Object.keys(readBack).length }));
    return;
  }
  throw new Error(`Unknown command: ${cmd}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
