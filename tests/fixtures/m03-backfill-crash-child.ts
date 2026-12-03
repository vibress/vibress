// Real process-death fixture; no runtime endpoint or production fault hook.
import { createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DisposableDurableRecoveryAuthority } from "../../packages/database/src/schema-operator-experimental-durable-authority";
import { FileExperimentalRecoveryAnchor } from "../../packages/database/src/schema-operator-experimental-anchor";
import { runExperimentalBackfillChunk } from "../../packages/database/src/schema-operator-experimental-installer";
import { m03PhysicalCommand } from "./m03-recovery-fixture";

async function main() {
  const [dir, window] = process.argv.slice(2);
  if (process.env.NODE_ENV !== "test" || !dir ||
    !["AFTER_BACKFILL_ADMISSION", "BEFORE_BACKFILL_COMMIT", "BEFORE_BACKFILL_OUTCOME_WRITE", "AFTER_BACKFILL_OUTCOME_FSYNC"].includes(window ?? "")) {
    throw new Error("owned BACKFILL process-death fixture required");
  }
  m03PhysicalCommand("assert-owned");
  const key = createPrivateKey(readFileSync(join(dir, "ledger-key.pem")));
  const admin = createPublicKey(readFileSync(join(dir, "admin-key.pem")));
  const anchor = new FileExperimentalRecoveryAnchor(join(dir, "anchor"), createPrivateKey(readFileSync(join(dir, "anchor-key.pem"))));
  const input: unknown = JSON.parse(readFileSync(join(dir, "backfill-crash-input.json"), "utf8"));
  if (!input || typeof input !== "object" || !("url" in input) || !("message" in input) || !("signature" in input) ||
    typeof input.url !== "string" || typeof input.message !== "string" || typeof input.signature !== "string") throw new Error("invalid fixture input");
  const authority = DisposableDurableRecoveryAuthority.open(dir, key, anchor, admin, phase => {
    if (phase === window) process.kill(process.pid, "SIGKILL");
  });
  try {
    await runExperimentalBackfillChunk(input.url, input.message, input.signature, authority);
    throw new Error("fixture did not reach the requested process-death boundary");
  } finally {
    authority.close();
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
