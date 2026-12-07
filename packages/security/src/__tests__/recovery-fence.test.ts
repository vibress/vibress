import { createHash, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ObjectStoreRecoveryAuthority,
  ObjectStoreRecoveryFence,
  RecoveryFenceError,
  createRecoveryFenceFromEnv,
  recoveryTimelineAncestryDigest,
  type RecoveryAuthorityObjectStore,
} from "../index";

class MemoryCasStore implements RecoveryAuthorityObjectStore {
  private readonly objects = new Map<string, { body: Buffer; etag: string }>();
  private nextEtag = 1;
  failReads = false;

  async readConditionalObject(key: string) {
    if (this.failReads) throw new Error("S3 unreachable");
    const entry = this.objects.get(key);
    return entry ? { body: Buffer.from(entry.body), etag: entry.etag } : null;
  }

  async putConditionalObject(
    input: { key: string; body: Buffer },
    expectedEtag: string | null,
  ) {
    const current = this.objects.get(input.key);
    if (expectedEtag === null && current) {
      throw new Error("PreconditionFailed");
    }
    if (expectedEtag !== null && current?.etag !== expectedEtag) {
      throw new Error("PreconditionFailed");
    }
    const etag = `etag-${this.nextEtag++}`;
    this.objects.set(input.key, { body: Buffer.from(input.body), etag });
    return { etag };
  }

  async readVersionedObjectHistory(key: string) {
    const entry = this.objects.get(key);
    if (!entry) return [];
    return [
      {
        body: Buffer.from(entry.body),
        etag: entry.etag,
        versionId: entry.etag,
        isLatest: true,
        retainUntil: new Date(Date.now() + 86_400_000),
        retentionMode: "COMPLIANCE" as const,
      },
    ];
  }

  async listVersionedObjectKeys(prefix: string) {
    return [...this.objects.keys()]
      .filter((key) => key.startsWith(prefix))
      .sort();
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function createScope(publicKeyDer: Buffer) {
  return {
    issuerId: "vibress-authority",
    keyId: createHash("sha256").update(publicKeyDer).digest("hex"),
    ledgerId: "11111111-1111-4111-8111-111111111111",
    initialEpoch: "22222222-2222-4222-8222-222222222222",
    identity: {
      installationId: "inst_a04_fence",
      applicationId: "app_a04",
      databaseName: "vibress_test",
      databaseOid: "16384",
      systemIdentifier: "7300000000000000001",
      postgresMajor: 16 as const,
    },
  };
}

describe("ObjectStoreRecoveryFence & createRecoveryFenceFromEnv", () => {
  it("allows writes only when ACTIVE, and fails closed across recovery/fenced/revoked/unavailable states", async () => {
    const keys = generateKeyPairSync("ed25519");
    const store = new MemoryCasStore();
    const scope = createScope(keys.publicKey.export({ type: "spki", format: "der" }));
    const authority = new ObjectStoreRecoveryAuthority(
      store,
      scope,
      keys.privateKey,
      keys.publicKey,
      "vibress/recovery/v1",
    );
    await authority.initialize();

    const fence = new ObjectStoreRecoveryFence(authority, {
      expectedEpoch: scope.initialEpoch,
    });
    const activeStatus = await fence.check();
    expect(activeStatus.writable).toBe(true);
    expect(activeStatus.protocolState).toBe("ACTIVE");
    await expect(fence.assertWritable()).resolves.toBeUndefined();

    // Epoch mismatch fails closed
    const wrongEpochFence = new ObjectStoreRecoveryFence(authority, {
      expectedEpoch: "33333333-3333-4333-8333-333333333333",
    });
    await expect(wrongEpochFence.assertWritable()).rejects.toThrow(RecoveryFenceError);

    // Reserve recovery -> RECOVERY_PENDING blocks writes
    const previousNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "test";
    try {
      const challenge = authority.createChallenge();
      const ancestry = [
        {
          timeline: 2,
          parentTimeline: 1,
          forkLsn: "0/1500000",
          historyDigest: sha256("history"),
        },
      ];
      const proof = await authority.issueProof(challenge, {
        identity: scope.identity,
        backup: {
          backupId: "66666666-6666-4666-8666-666666666666",
          sha256: sha256("backup"),
          sourceSystemIdentifier: scope.identity.systemIdentifier,
          sourceTimeline: 1,
          checkpointLsn: "0/1000000",
        },
        restore: {
          targetName: "target-01",
          targetLsn: "0/2000000",
          targetTime: "2026-12-06T20:00:00Z",
          restoredTimeline: 2,
          replayedToLsn: "0/2000000",
          ancestry,
          ancestryDigest: recoveryTimelineAncestryDigest(ancestry),
        },
        ledger: {
          ledgerId: scope.ledgerId,
          sequence: 2,
          head: sha256("ledger-head"),
        },
        operation: {
          operationId: "44444444-4444-4444-8444-444444444444",
          manifestDigest: sha256("manifest"),
          planDigest: sha256("plan"),
          tenantId: "tenant_a",
          resourceId: "res_a",
          column: "col_a",
          expectedRowsDigest: sha256("rows"),
          receiptDigest: sha256("receipt"),
          progressDigest: sha256("progress"),
          previousEpoch: scope.initialEpoch,
          freshEpoch: "55555555-5555-4555-8555-555555555555",
        },
      });

      const pendingStatus = await fence.check();
      expect(pendingStatus.writable).toBe(false);
      expect(pendingStatus.protocolState).toBe("RECOVERY_PENDING");
      await expect(fence.assertWritable()).rejects.toMatchObject({
        code: "RECOVERY_FENCED",
      });

      // Fence recovery -> FENCED blocks writes
      await authority.fenceRecovery(proof, sha256("drill-fence"));
      const fencedStatus = await fence.check();
      expect(fencedStatus.writable).toBe(false);
      expect(fencedStatus.protocolState).toBe("FENCED");
    } finally {
      process.env.NODE_ENV = previousNodeEnv;
    }

    // Revoked authority fails closed
    await authority.revoke();
    const revokedStatus = await fence.check();
    expect(revokedStatus.writable).toBe(false);
    expect(revokedStatus.reason).toBe("AUTHORITY_REVOKED");

    // Unreachable store fails closed with RECOVERY_AUTHORITY_UNAVAILABLE
    store.failReads = true;
    const unavailableStatus = await fence.check();
    expect(unavailableStatus.writable).toBe(false);
    expect(unavailableStatus.reason).toBe("AUTHORITY_UNAVAILABLE");
    await expect(fence.assertWritable()).rejects.toMatchObject({
      code: "RECOVERY_AUTHORITY_UNAVAILABLE",
    });
  });

  it("fails closed when VIBRESS_REQUIRE_RECOVERY_FENCE=1 without authority and rejects disposable overrides in production", async () => {
    const strictFence = createRecoveryFenceFromEnv({
      NODE_ENV: "production",
      VIBRESS_REQUIRE_RECOVERY_FENCE: "1",
    });
    expect((await strictFence.check()).writable).toBe(false);
    await expect(strictFence.assertWritable()).rejects.toThrow(RecoveryFenceError);

    const prodOverrideAttempt = createRecoveryFenceFromEnv({
      NODE_ENV: "production",
      VIBRESS_DISPOSABLE_RECOVERY_STATE: "ACTIVE",
    });
    expect((await prodOverrideAttempt.check()).writable).toBe(false);

    const testFenced = createRecoveryFenceFromEnv({
      NODE_ENV: "test",
      VIBRESS_DISPOSABLE_RECOVERY_STATE: "RECOVERY_PENDING",
    });
    expect((await testFenced.check()).writable).toBe(false);
  });
});
