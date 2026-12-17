import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readTrustedPluginLockfile, readTrustedPluginLockfileWithVerification } from "../trusted-release-attestation";
import { TrustedExternalPluginHost } from "../trusted-external-plugin-host";
import { verifyTrustedPluginRelease } from "../operator-release-preflight";

const dirs: string[] = [];
async function fixture() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "vibress-attestation-"));
  dirs.push(dir);
  const lockfile = path.join(dir, "approved.json");
  const keyFile = path.join(dir, "operator.pub");
  const signatureFile = path.join(dir, "operator.sig");
  const payload = JSON.stringify({ schemaVersion: 1, plugins: [] });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  await Promise.all([
    writeFile(lockfile, payload),
    writeFile(keyFile, publicKey.export({ format: "pem", type: "spki" })),
    writeFile(signatureFile, sign(null, Buffer.from(payload), privateKey).toString("base64") + "\n"),
  ]);
  return {
    lockfile, keyFile, signatureFile, payload, privateKey,
    keyFingerprint: createHash("sha256").update(publicKey.export({
      format: "der", type: "spki",
    })).digest("hex"),
    options: { publicKeyPath: keyFile, signaturePath: signatureFile },
  };
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("EXT-404 detached operator Ed25519 lockfile attestation", () => {
  it("preserves unsigned trusted-lockfile v1 compatibility when not configured", async () => {
    const f = await fixture();
    await expect(readTrustedPluginLockfile(f.lockfile, {})).resolves.toEqual({
      schemaVersion: 1, plugins: [],
    });
  });

  it("reports verified signature metadata from the exact authenticated lockfile", async () => {
    const f = await fixture();
    await expect(readTrustedPluginLockfileWithVerification(f.lockfile, {}))
      .resolves.toEqual({ lockfile: { schemaVersion: 1, plugins: [] },
        lockfileSha256: createHash("sha256").update(f.payload).digest("hex"), signatureVerified: false });
    await expect(readTrustedPluginLockfileWithVerification(f.lockfile, f.options))
      .resolves.toEqual({ lockfile: { schemaVersion: 1, plugins: [] },
        lockfileSha256: createHash("sha256").update(f.payload).digest("hex"),
        signatureVerified: true, publicKeySha256: f.keyFingerprint });
    await writeFile(f.lockfile, f.payload + " ");
    await expect(readTrustedPluginLockfileWithVerification(f.lockfile, f.options))
      .rejects.toThrow(/signature verification failed/);
  });

  it("rejects revoked signer even with a correct signature and old operator pin", async () => {
    const f = await fixture();
    const digest = createHash("sha256").update(f.payload).digest("hex");
    vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_EXPECTED_LOCKFILE_SHA256", digest);
    vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_EXPECTED_PUBLIC_KEY_SHA256", f.keyFingerprint);
    vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_REVOKED_PUBLIC_KEYS_SHA256", f.keyFingerprint);
    const originalPublicKey = await readFile(f.keyFile);
    const originalSignature = await readFile(f.signatureFile);
    try {
      await expect(readTrustedPluginLockfileWithVerification(f.lockfile, f.options))
        .rejects.toThrow("OPERATOR_SIGNER_REVOKED");

      // A newly signed deployment needs a separately authorized new signer pin.
      const next = generateKeyPairSync("ed25519");
      const nextPem = next.publicKey.export({ format: "pem", type: "spki" });
      const nextFingerprint = createHash("sha256").update(next.publicKey.export({
        format: "der", type: "spki",
      })).digest("hex");
      await writeFile(f.keyFile, nextPem);
      await writeFile(f.signatureFile, sign(null, Buffer.from(f.payload), next.privateKey)
        .toString("base64") + "\n");
      vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_EXPECTED_PUBLIC_KEY_SHA256", nextFingerprint);
      await expect(readTrustedPluginLockfileWithVerification(f.lockfile, f.options))
        .resolves.toMatchObject({
          signatureVerified: true, publicKeySha256: nextFingerprint,
        });

      // Restoring the old key and its valid signature does not undo revocation,
      // even when the old lockfile bytes are still independently pinned.
      await writeFile(f.keyFile, originalPublicKey);
      await writeFile(f.signatureFile, originalSignature);
      vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_EXPECTED_PUBLIC_KEY_SHA256", f.keyFingerprint);
      await expect(readTrustedPluginLockfileWithVerification(f.lockfile, f.options))
        .rejects.toThrow("OPERATOR_SIGNER_REVOKED");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("fails closed for malformed revocation policies and unsigned fallback", async () => {
    const f = await fixture();
    try {
      for (const invalid of [
        "", ",", f.keyFingerprint + ",", f.keyFingerprint.toUpperCase(),
        f.keyFingerprint + "," + f.keyFingerprint,
        Array.from({ length: 33 }, (_, i) => i.toString(16).padStart(64, "0")).join(","),
      ]) {
        vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_REVOKED_PUBLIC_KEYS_SHA256", invalid);
        await expect(readTrustedPluginLockfileWithVerification(f.lockfile, f.options))
          .rejects.toThrow("INVALID_OPERATOR_SIGNER_REVOCATION_POLICY");
      }
      vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_REVOKED_PUBLIC_KEYS_SHA256", "b".repeat(64));
      await expect(readTrustedPluginLockfileWithVerification(f.lockfile, {}))
        .rejects.toThrow("OPERATOR_SIGNATURE_REQUIRED");
      await expect(readTrustedPluginLockfileWithVerification(f.lockfile, f.options))
        .resolves.toMatchObject({ publicKeySha256: f.keyFingerprint });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("pins the canonical SPKI fingerprint and rejects a different operator key", async () => {
    const f = await fixture();
    vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_EXPECTED_PUBLIC_KEY_SHA256", f.keyFingerprint);
    try {
      await expect(readTrustedPluginLockfileWithVerification(f.lockfile, f.options))
        .resolves.toMatchObject({ signatureVerified: true, publicKeySha256: f.keyFingerprint });
      vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_EXPECTED_PUBLIC_KEY_SHA256", "a".repeat(64));
      await expect(readTrustedPluginLockfileWithVerification(f.lockfile, f.options))
        .rejects.toThrow("OPERATOR_TRUST_ROOT_MISMATCH");
      await expect(readTrustedPluginLockfileWithVerification(f.lockfile, {}))
        .rejects.toThrow(/signed lockfile/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects replayed, even validly signed old lockfiles after operator pin update", async () => {
    const f = await fixture();
    vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_EXPECTED_LOCKFILE_SHA256",
      createHash("sha256").update(f.payload).digest("hex"));
    try {
      await expect(readTrustedPluginLockfile(f.lockfile, f.options)).resolves.toEqual({
        schemaVersion: 1, plugins: [],
      });
      await writeFile(f.lockfile, f.payload + " ");
      await expect(readTrustedPluginLockfile(f.lockfile, f.options))
        .rejects.toThrow("OPERATOR_RELEASE_REPLICA_MISMATCH");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("requires valid signature files when strict production policy is enabled", async () => {
    const f = await fixture();
    vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_REQUIRE_SIGNATURE", "1");
    try {
      await expect(readTrustedPluginLockfile(f.lockfile, {}))
        .rejects.toThrow(/signature is required/);
      await expect(readTrustedPluginLockfile(f.lockfile, f.options)).resolves.toEqual({
        schemaVersion: 1, plugins: [],
      });
      vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_SIGNATURE_FILE", f.signatureFile);
      await expect(verifyTrustedPluginRelease(f.lockfile))
        .rejects.toThrow(/signature is required/);
      vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_PUBLIC_KEY_FILE", f.keyFile);
      await expect(verifyTrustedPluginRelease(f.lockfile)).resolves.toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("authenticates the exact operator-approved lockfile bytes", async () => {
    const f = await fixture();
    await expect(readTrustedPluginLockfile(f.lockfile, f.options)).resolves.toEqual({
      schemaVersion: 1, plugins: [],
    });
  });

  it("enforces exactly the same signature policy in runtime and preflight", async () => {
    const f = await fixture();
    vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_PUBLIC_KEY_FILE", f.keyFile);
    vi.stubEnv("VIBRESS_TRUSTED_PLUGIN_SIGNATURE_FILE", f.signatureFile);
    try {
      const host = new TrustedExternalPluginHost(f.lockfile);
      await expect(host.listTrustedManifests()).resolves.toEqual([]);
      await expect(host.listTrustedFingerprints()).resolves.toEqual(new Map());
      await expect(verifyTrustedPluginRelease(f.lockfile)).resolves.toEqual([]);
      await writeFile(f.lockfile, f.payload + " ");
      await expect(host.listTrustedManifests()).rejects.toThrow(/signature verification failed/);
      await expect(host.listTrustedFingerprints()).rejects.toThrow(/signature verification failed/);
      await expect(verifyTrustedPluginRelease(f.lockfile)).rejects.toThrow(/signature verification failed/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("fails closed when either operator attestation path is omitted", async () => {
    const f = await fixture();
    await expect(readTrustedPluginLockfile(f.lockfile, { publicKeyPath: f.keyFile }))
      .rejects.toThrow(/Incomplete/);
    await expect(readTrustedPluginLockfile(f.lockfile, { signaturePath: f.signatureFile }))
      .rejects.toThrow(/Incomplete/);
  });

  it("rejects lockfile changes even when the resulting JSON remains valid", async () => {
    const f = await fixture();
    await writeFile(f.lockfile, f.payload + "\n");
    await expect(readTrustedPluginLockfile(f.lockfile, f.options))
      .rejects.toThrow(/signature verification failed/);
  });

  it("rejects substituted Ed25519 keys and corrupt signatures", async () => {
    const f = await fixture();
    const { publicKey } = generateKeyPairSync("ed25519");
    await writeFile(f.keyFile, publicKey.export({ format: "pem", type: "spki" }));
    await expect(readTrustedPluginLockfile(f.lockfile, f.options))
      .rejects.toThrow(/signature verification failed/);
    await writeFile(f.signatureFile, "not-a-valid-signature");
    await expect(readTrustedPluginLockfile(f.lockfile, f.options))
      .rejects.toThrow(/Invalid trusted plugin lockfile signature/);
  });

  it("rejects symlinks and relative trust-root paths", async () => {
    const f = await fixture();
    const linked = path.join(path.dirname(f.keyFile), "linked.pub");
    await symlink(f.keyFile, linked);
    await expect(readTrustedPluginLockfile(f.lockfile, {
      publicKeyPath: linked, signaturePath: f.signatureFile,
    })).rejects.toThrow(/attestation file/);
    await expect(readTrustedPluginLockfile("relative-lockfile.json", {}))
      .rejects.toThrow(/lockfile path/);
    await expect(readTrustedPluginLockfile(f.lockfile, {
      publicKeyPath: f.keyFile, signaturePath: "relative.sig",
    })).rejects.toThrow(/attestation path/);
  });

  it("rejects malformed text and oversized input before parsing or admission", async () => {
    const f = await fixture();
    await writeFile(f.lockfile, Buffer.from([0xc3, 0x28]));
    await expect(readTrustedPluginLockfile(f.lockfile, {})).rejects.toThrow();
    await writeFile(f.lockfile, "\0");
    await expect(readTrustedPluginLockfile(f.lockfile, {})).rejects.toThrow(/text/);
    await writeFile(f.lockfile, " ".repeat(129 * 1024));
    await expect(readTrustedPluginLockfile(f.lockfile, {})).rejects.toThrow(/lockfile/);
  });
});
