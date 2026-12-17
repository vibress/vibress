#!/usr/bin/env node
/** Offline internal handoff. No registry, tag, upload, rebuild, or deployment code. */
import { constants, copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateCheckout } from "./evaluate-release-gates.mjs";
import { COMPLETE_SCOPE, fileDigest, RELEASE_SCOPES } from "./lib/release-authority.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

const inside = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

export function stageAuthorizedRelease({ root, inbox, outbox, selectedScope, expectedSha, expectedTree, trustFile, trustSha256 }) {
  if (!Object.hasOwn(RELEASE_SCOPES, selectedScope) || ![expectedSha, expectedTree].every((id) => /^[0-9a-f]{40}$/.test(id ?? ""))) {
    throw new Error("EXPLICIT_SCOPE_AND_CANDIDATE_REQUIRED");
  }
  const [candidate, evidence, destination, trust] = [root, inbox, outbox, trustFile].map((dir) => {
    if (!dir || !path.isAbsolute(dir)) throw new Error("PROTECTED_ABSOLUTE_PATH_REQUIRED");
    return realpathSync(dir);
  });
  // Require a pre-provisioned owner-only directory. The operator must also
  // control its ancestors, verifier installation, checkout, trust and inbox.
  const dir = statSync(destination);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0 ||
    [candidate, evidence, trust].some((other) => inside(other, destination) || inside(destination, other))) {
    throw new Error("PRIVATE_DETACHED_OUTBOX_REQUIRED");
  }
  const evaluate = () => {
    const result = evaluateCheckout({ root: candidate, selectedScope, trustFile: trust, trustSha256, bundleDir: evidence });
    if (result.candidate.sha !== expectedSha || result.candidate.tree !== expectedTree || result.candidate.dirty) {
      throw new Error("UNEXPECTED_RELEASE_CANDIDATE");
    }
    if (result.finalPosture !== "GO") throw new Error("PROMOTION_REQUIRES_SCOPED_GO");
    return result.scopes;
  };
  const scopes = evaluate();
  const approved = scopes[selectedScope];
  const requiredScopes = selectedScope === COMPLETE_SCOPE ? Object.keys(RELEASE_SCOPES) : [selectedScope];
  const target = path.join(destination, `${selectedScope}-${approved.manifestHash}`);
  if (existsSync(target)) throw new Error("PROMOTION_ALREADY_STAGED");
  const temporary = mkdtempSync(path.join(destination, ".incoming-"));
  try {
    const digests = { ...approved.artifacts, configuration: approved.configurationSha256, "build-provenance": approved.build.provenance,
      ...Object.fromEntries(Object.entries(approved.build.sboms).map(([name, sha]) => [`${name}.spdx.json`, sha])),
      ...Object.fromEntries(requiredScopes.flatMap((scope) => Object.entries(scopes[scope].evidence).map(([name, hash]) => [`${scope}-${name}`, hash]))) };
    const blobs = realpathSync(path.join(evidence, "blobs"));
    if (!inside(evidence, blobs)) throw new Error("INVALID_PROMOTION_INBOX");
    for (const [name, sha] of Object.entries(digests)) {
      const source = realpathSync(path.join(blobs, sha));
      if (!inside(blobs, source) || !statSync(source).isFile()) throw new Error("INVALID_PROMOTION_INPUT");
      const copy = path.join(temporary, name);
      copyFileSync(source, copy, constants.COPYFILE_EXCL);
      if (fileDigest(copy) !== sha) throw new Error("PROMOTION_BYTE_MISMATCH");
    }
    for (const scope of requiredScopes) {
      const name = `${scope}.json`;
      const file = realpathSync(path.join(evidence, name));
      const stat = statSync(file);
      if (!inside(evidence, file) || !stat.isFile() || stat.size > 1024 * 1024) throw new Error("INVALID_PROMOTION_INPUT");
      const bytes = readFileSync(file);
      const canonical = bytes.at(-1) === 10 ? bytes.subarray(0, -1) : bytes;
      if (sha256(canonical) !== scopes[scope].bundleHash) throw new Error("PROMOTION_AUTHORITY_CHANGED");
      writeFileSync(path.join(temporary, name), canonical, { mode: 0o600, flag: "wx" });
      digests[name] = scopes[scope].bundleHash;
    }
    writeFileSync(path.join(temporary, "receipt.json"), `${JSON.stringify({ scope: selectedScope, sha: expectedSha, tree: expectedTree,
      manifestHash: approved.manifestHash, trustSha256, digests, effect: "LOCAL_HANDOFF_ONLY" }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    // Detect changes to pins, authority, source or input bytes during the copy.
    const rechecked = evaluate();
    if (requiredScopes.some((scope) => rechecked[scope].bundleHash !== scopes[scope].bundleHash)) throw new Error("PROMOTION_AUTHORITY_CHANGED");
    renameSync(temporary, target);
    return target;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [root, selectedScope, expectedSha, expectedTree, outbox, ...rest] = process.argv.slice(2);
  if (rest.length) throw new Error("UNEXPECTED_PROMOTION_ARGUMENTS");
  console.log(stageAuthorizedRelease({ root, selectedScope, expectedSha, expectedTree, outbox,
    inbox: process.env.VIBRESS_RELEASE_EVIDENCE_DIR, trustFile: process.env.VIBRESS_RELEASE_TRUST_FILE,
    trustSha256: process.env.VIBRESS_RELEASE_TRUST_SHA256 }));
}
