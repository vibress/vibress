// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { VerifiedDeploymentIdentity } from "@vibress/database";
import {
  RollingUpgradeCompatibilityError,
  RollingUpgradeCompatibilityGuard,
} from "../rolling-upgrade-guard";

function makeIdentity(rollout?: {
  state: "rolling" | "completed" | "aborted";
  expiresAt: string;
}): VerifiedDeploymentIdentity {
  const appId = "vibress-core" as VerifiedDeploymentIdentity["registration"]["applicationId"];
  const installId = "inst-1" as VerifiedDeploymentIdentity["installation"]["id"];
  return {
    registration: {
      applicationId: appId,
      version: "1.2.0",
      manifest: {} as VerifiedDeploymentIdentity["registration"]["manifest"],
      manifestDigest: "a".repeat(64),
      registeredAt: new Date("2026-12-12T00:00:00.000Z"),
      updatedAt: new Date("2026-12-12T00:00:00.000Z"),
    },
    installation: {
      id: installId,
      applicationId: appId,
      environment: "production",
      artifactDigest: "b".repeat(64),
      createdAt: new Date("2026-12-12T00:00:00.000Z"),
    },
    ...(rollout
      ? {
          rolloutWindow: {
            id: "rollout-1",
            installationId: "inst-1",
            applicationId: "vibress-core",
            environment: "production",
            fromArtifactDigest: "c".repeat(64),
            toArtifactDigest: "b".repeat(64),
            fromLockfileSha256: "1".repeat(64),
            toLockfileSha256: "2".repeat(64),
            state: rollout.state,
            startedAt: new Date("2026-12-12T00:00:00.000Z"),
            expiresAt: new Date(rollout.expiresAt),
          },
        }
      : {}),
  };
}

describe("RollingUpgradeCompatibilityGuard (M03-E11 / M08-E12)", () => {
  it("allows V1 worker to process V1 jobs and refuses V2 jobs fail-closed", () => {
    const guard = new RollingUpgradeCompatibilityGuard({ workerContractVersion: 1 });
    expect(() => guard.assertJobVersionCompatible(1)).not.toThrow();
    expect(() => guard.assertJobVersionCompatible(2)).toThrow(RollingUpgradeCompatibilityError);
    expect(() => guard.assertJobVersionCompatible(0)).toThrow(RollingUpgradeCompatibilityError);
  });

  it("allows V2 worker to process V1 and V2 jobs and refuses V3 or non-integer versions", () => {
    const guard = new RollingUpgradeCompatibilityGuard({ workerContractVersion: 2 });
    expect(() => guard.assertJobVersionCompatible(1)).not.toThrow();
    expect(() => guard.assertJobVersionCompatible(2)).not.toThrow();
    expect(() => guard.assertJobVersionCompatible(3)).toThrow(RollingUpgradeCompatibilityError);
    expect(() => guard.assertJobVersionCompatible(1.5)).toThrow(RollingUpgradeCompatibilityError);
  });

  it("caches active rollout window within TTL and fails closed immediately upon expiry or closure", async () => {
    let clock = Date.parse("2026-12-12T10:00:00.000Z");
    const verifyDeployment = vi.fn(async () =>
      makeIdentity({ state: "rolling", expiresAt: "2026-12-12T10:00:20.000Z" }),
    );
    const guard = new RollingUpgradeCompatibilityGuard({
      workerContractVersion: 1,
      verifyDeployment,
      cacheTtlMs: 15_000,
      now: () => clock,
    });

    const first = await guard.assertDeploymentWindowValid();
    expect(first?.rolloutWindow?.id).toBe("rollout-1");
    expect(verifyDeployment).toHaveBeenCalledTimes(1);

    // Within TTL and before expiry: uses cache
    clock += 10_000;
    await guard.assertDeploymentWindowValid();
    expect(verifyDeployment).toHaveBeenCalledTimes(1);

    // After rollout expiry even within TTL: fails closed immediately
    clock += 15_000;
    await expect(guard.assertDeploymentWindowValid()).rejects.toThrow(
      RollingUpgradeCompatibilityError,
    );

    // Closed rollout window from verifier fails closed
    verifyDeployment.mockResolvedValueOnce(
      makeIdentity({ state: "completed", expiresAt: "2026-12-12T11:00:00.000Z" }),
    );
    await expect(guard.assertDeploymentWindowValid()).rejects.toThrow(
      RollingUpgradeCompatibilityError,
    );
  });

  it("fails closed when underlying deployment verification throws", async () => {
    const verifyDeployment = vi.fn(async () => {
      throw new Error("artifact digest mismatch");
    });
    const guard = new RollingUpgradeCompatibilityGuard({
      workerContractVersion: 2,
      verifyDeployment,
    });
    await expect(guard.assertDeploymentWindowValid()).rejects.toThrow(
      RollingUpgradeCompatibilityError,
    );
  });
});
