import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  NonRewindableIamAuthority,
  NonRewindableIamError,
} from "../non-rewindable-iam-authority";
import {
  hashOidcTokenForApproval,
  issueOidcOperationApproval,
  verifyAndConsumeOidcOperationApproval,
} from "../oidc-operation-approval";
import { OidcProviderClient } from "../oidc/oidc-provider-client";
import type { RecoveryAuthorityObjectStore } from "../recovery-authority";

function sha256(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

class InMemoryCasStore implements RecoveryAuthorityObjectStore {
  readonly #objects = new Map<string, { body: Buffer; etag: string }>();

  async readConditionalObject(key: string, maxBytes: number) {
    const entry = this.#objects.get(key);
    if (!entry) return null;
    if (entry.body.length > maxBytes) {
      throw new Error("object exceeds maxBytes");
    }
    return { body: Buffer.from(entry.body), etag: entry.etag };
  }

  async putConditionalObject(
    input: { key: string; body: Buffer },
    expectedEtag: string | null,
  ) {
    const existing = this.#objects.get(input.key);
    if (expectedEtag === null) {
      if (existing) throw new Error("CAS_PRECONDITION_FAILED: already exists");
    } else if (!existing || existing.etag !== expectedEtag) {
      throw new Error("CAS_PRECONDITION_FAILED: etag mismatch");
    }
    const etag = sha256(input.body);
    this.#objects.set(input.key, { body: Buffer.from(input.body), etag });
    return { etag };
  }

  async readVersionedObjectHistory() {
    return [];
  }

  async listVersionedObjectKeys(prefix: string) {
    return [...this.#objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
}

describe("NonRewindableIamAuthority and OIDC-bound operation approvals", () => {
  const appId = "app-crm";
  const installId = "install-prod-1";
  const tenantId = "tenant-acme";
  const principalId = "operator_alice";
  const issuer = "https://idp.example.com/realms/vibress";
  const subject = "oidc-sub-alice-001";

  it("tracks monotonic IAM generations and refuses PITR-rewound DB snapshots", async () => {
    const store = new InMemoryCasStore();
    const iam = new NonRewindableIamAuthority({
      store,
      applicationId: appId,
      installationId: installId,
    });
    await iam.initializeIfAbsent(2);
    await iam.bindInstallationTenant({
      tenantId,
      authorizationReference: "CHG-1001",
    });
    await iam.linkOidcIdentity({
      issuer,
      subject,
      principalId,
      authorizationReference: "CHG-1002",
    });
    await iam.upsertMembership({
      tenantId,
      principalId,
      roles: ["admin"],
      permissions: ["crm.read", "crm.write"],
      membershipVersion: 1,
    });

    const activeState = await iam.readState();
    expect(activeState.authorityEpoch).toBe(2);
    expect(() =>
      iam.verifyDatabaseIamSnapshot(activeState, {
        principalId,
        tenantId,
        membershipActive: true,
        membershipVersion: 1,
        roles: ["admin"],
        permissions: ["crm.read", "crm.write"],
        oidcIssuer: issuer,
        oidcSubject: subject,
        dbAuthorityEpoch: 2,
      }),
    ).not.toThrow();

    // Downgrade membership -> version increments to 2
    await iam.upsertMembership({
      tenantId,
      principalId,
      roles: ["viewer"],
      permissions: ["crm.read"],
    });
    const downgradedState = await iam.readState();
    expect(downgradedState.memberships[`${tenantId}\n${principalId}`]?.membershipVersion).toBe(2);

    // Simulate PG PITR rewind back to version 1 with old crm.write permission
    expect(() =>
      iam.verifyDatabaseIamSnapshot(downgradedState, {
        principalId,
        tenantId,
        membershipActive: true,
        membershipVersion: 1,
        roles: ["admin"],
        permissions: ["crm.read", "crm.write"],
        oidcIssuer: issuer,
        oidcSubject: subject,
        dbAuthorityEpoch: 2,
      }),
    ).toThrowError(NonRewindableIamError);

    // Simulate PG PITR epoch rewind
    expect(() =>
      iam.verifyDatabaseIamSnapshot(downgradedState, {
        principalId,
        tenantId,
        membershipActive: true,
        membershipVersion: 2,
        roles: ["viewer"],
        permissions: ["crm.read"],
        oidcIssuer: issuer,
        oidcSubject: subject,
        dbAuthorityEpoch: 1,
      }),
    ).toThrow(/trails non-rewindable epoch/);

    // Revoke OIDC identity -> irreversible even if DB is rewound
    await iam.revokeOidcIdentity({
      issuer,
      subject,
      authorizationReference: "SEC-911",
    });
    await expect(
      iam.linkOidcIdentity({
        issuer,
        subject,
        principalId,
        authorizationReference: "RETRY",
      }),
    ).rejects.toThrow(/immutable and cannot be un-revoked/);

    const revokedOidcState = await iam.readState();
    expect(() =>
      iam.verifyDatabaseIamSnapshot(revokedOidcState, {
        principalId,
        tenantId,
        membershipActive: true,
        membershipVersion: 2,
        roles: ["viewer"],
        permissions: ["crm.read"],
        oidcIssuer: issuer,
        oidcSubject: subject,
        dbAuthorityEpoch: 2,
      }),
    ).toThrow(/OIDC identity was revoked/);

    // Revoke installation-tenant binding -> cannot be reopened
    await iam.revokeInstallationTenant({
      tenantId,
      authorizationReference: "OFFBOARD-1",
    });
    await expect(
      iam.bindInstallationTenant({
        tenantId,
        authorizationReference: "REOPEN-1",
      }),
    ).rejects.toThrow(/revoked and cannot be reopened/);
  });

  it("issues, verifies, and single-use consumes exact Ed25519 OIDC-bound operation approvals", async () => {
    const store = new InMemoryCasStore();
    let nowMs = 1_700_000_000_000;
    const now = () => new Date(nowMs);

    const iam = new NonRewindableIamAuthority({
      store,
      applicationId: appId,
      installationId: installId,
      now,
    });
    await iam.initializeIfAbsent(3);
    await iam.linkOidcIdentity({
      issuer,
      subject,
      principalId,
      authorizationReference: "OIDC-LINK-1",
    });

    const kp = generateKeyPairSync("ed25519");
    const privateKeyPem = kp.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const publicKeyPem = kp.publicKey.export({ type: "spki", format: "pem" }).toString();

    const actor = {
      issuer,
      subject,
      principalId,
      tokenDigest: hashOidcTokenForApproval("live-oidc-access-token-123"),
    };
    const binding = {
      applicationId: appId,
      installationId: installId,
      tenantId,
      operationId: randomUUID(),
      operationKind: "RECOVERY_REPAIR" as const,
      planDigest: sha256("repair-plan-v1"),
      targetDigest: sha256("repair-target-v1"),
      authorityEpoch: 3,
      ledgerHead: sha256("ledger-head-3"),
    };

    const approval = await issueOidcOperationApproval({
      authority: iam,
      actor,
      binding,
      ttlMs: 60_000,
      signingKey: { keyId: "op-key-1", privateKeyPem },
      liveVerifier: async () => ({ active: true }),
      now,
    });
    expect(approval.status).toBe("ISSUED");

    // Wrong planDigest fails before consumption
    await expect(
      verifyAndConsumeOidcOperationApproval({
        authority: iam,
        approvalId: approval.approvalId,
        expectedActor: actor,
        expectedBinding: { ...binding, planDigest: sha256("tampered-plan") },
        verificationKeys: [{ keyId: "op-key-1", publicKeyPem }],
        liveVerifier: async () => ({ active: true }),
        now,
      }),
    ).rejects.toThrow(/do not match expected operation/);

    // Wrong tokenDigest fails before consumption
    await expect(
      verifyAndConsumeOidcOperationApproval({
        authority: iam,
        approvalId: approval.approvalId,
        expectedActor: {
          ...actor,
          tokenDigest: hashOidcTokenForApproval("different-token"),
        },
        expectedBinding: binding,
        verificationKeys: [{ keyId: "op-key-1", publicKeyPem }],
        liveVerifier: async () => ({ active: true }),
        now,
      }),
    ).rejects.toThrow(/OIDC actor does not match/);

    // Revoked live OIDC token fails before consumption
    await expect(
      verifyAndConsumeOidcOperationApproval({
        authority: iam,
        approvalId: approval.approvalId,
        expectedActor: actor,
        expectedBinding: binding,
        verificationKeys: [{ keyId: "op-key-1", publicKeyPem }],
        liveVerifier: async () => ({ active: false, reason: "introspection inactive" }),
        now,
      }),
    ).rejects.toThrow(/introspection inactive/);

    // Valid consumption succeeds once
    const consumed = await verifyAndConsumeOidcOperationApproval({
      authority: iam,
      approvalId: approval.approvalId,
      expectedActor: actor,
      expectedBinding: binding,
      verificationKeys: [{ keyId: "op-key-1", publicKeyPem }],
      liveVerifier: async () => ({ active: true }),
      now,
    });
    expect(consumed.status).toBe("CONSUMED");

    // Replay is permanently rejected
    await expect(
      verifyAndConsumeOidcOperationApproval({
        authority: iam,
        approvalId: approval.approvalId,
        expectedActor: actor,
        expectedBinding: binding,
        verificationKeys: [{ keyId: "op-key-1", publicKeyPem }],
        liveVerifier: async () => ({ active: true }),
        now,
      }),
    ).rejects.toThrow(/already been consumed/);

    // Expiry check
    const expiring = await issueOidcOperationApproval({
      authority: iam,
      actor,
      binding: { ...binding, operationId: randomUUID() },
      ttlMs: 10_000,
      now,
    });
    nowMs += 15_000;
    await expect(
      verifyAndConsumeOidcOperationApproval({
        authority: iam,
        approvalId: expiring.approvalId,
        expectedActor: actor,
        expectedBinding: { ...binding, operationId: expiring.operationId },
        now,
      }),
    ).rejects.toThrow(/expired/);
  });

  it("enforces strict loopback guard on OidcProviderClient", () => {
    const prevDisposable = process.env.VIBRESS_DISPOSABLE_ONLY;
    const prevNodeEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "test";
      process.env.VIBRESS_DISPOSABLE_ONLY = "true";

      expect(
        () =>
          new OidcProviderClient({
            issuer: "http://127.0.0.1:55152/realms/vibress",
            clientId: "client",
            clientSecret: "secret",
          }),
      ).toThrow(/HTTPS/);

      expect(
        () =>
          new OidcProviderClient({
            issuer: "http://127.0.0.1:55152/realms/vibress",
            clientId: "client",
            clientSecret: "secret",
            allowInsecureLoopbackForTests: true,
          }),
      ).not.toThrow();

      process.env.NODE_ENV = "production";
      expect(
        () =>
          new OidcProviderClient({
            issuer: "http://127.0.0.1:55152/realms/vibress",
            clientId: "client",
            clientSecret: "secret",
            allowInsecureLoopbackForTests: true,
          }),
      ).toThrow(/HTTPS/);
    } finally {
      if (prevDisposable === undefined) delete process.env.VIBRESS_DISPOSABLE_ONLY;
      else process.env.VIBRESS_DISPOSABLE_ONLY = prevDisposable;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }
  });
});
