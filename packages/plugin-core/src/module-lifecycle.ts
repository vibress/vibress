import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { satisfiesSemverRange, type UnifiedModuleManifest } from "./unified-module";

export type ModuleLifecycleState =
  | "INSTALLED"
  | "ACTIVE"
  | "DEACTIVATED"
  | "UPGRADING"
  | "FAILED";

export class ModuleAdmissionError extends Error {
  readonly code:
    | "UNTRUSTED_SIGNATURE"
    | "DIGEST_MISMATCH"
    | "PRIVILEGED_HOST_DENIED"
    | "INVALID_TRANSITION"
    | "CAPABILITY_DENIED"
    | "EVENT_INCOMPATIBLE"
    | "DB_PRIVILEGE_DENIED";

  constructor(code: ModuleAdmissionError["code"], message: string) {
    super(message);
    this.name = "ModuleAdmissionError";
    this.code = code;
  }
}

export interface SignedModuleArtifact {
  readonly manifest: UnifiedModuleManifest;
  readonly artifactSha256: string;
  readonly keyId: string;
  readonly signature: string;
}

function artifactSignaturePayload(
  manifest: UnifiedModuleManifest,
  artifactSha256: string,
  keyId: string,
): string {
  const identity = {
    id: manifest.id,
    version: manifest.version,
    apiVersion: manifest.apiVersion,
    trustTier: manifest.trustTier,
    artifactSha256,
    keyId,
  };
  return JSON.stringify(manifest.manifestVersion === 2
    ? { ...identity, manifest }
    : identity);
}

export function signModuleArtifact(
  manifest: UnifiedModuleManifest,
  artifactSha256: string,
  keyId: string,
  secret: string,
): SignedModuleArtifact {
  const payload = artifactSignaturePayload(manifest, artifactSha256, keyId);
  const signature = createHmac("sha256", secret).update(payload).digest("hex");
  return Object.freeze({ manifest, artifactSha256, keyId, signature });
}

export function verifyModuleAdmission(
  artifact: SignedModuleArtifact,
  options: {
    readonly trustedKeys: Readonly<Record<string, string>>;
    readonly actualArtifactSha256: string;
    readonly executionMode: "host_process" | "isolated_sandbox";
  },
): void {
  const secret = options.trustedKeys[artifact.keyId];
  if (!secret) {
    throw new ModuleAdmissionError("UNTRUSTED_SIGNATURE", `unknown signing key ${artifact.keyId}`);
  }
  if (artifact.artifactSha256 !== options.actualArtifactSha256) {
    throw new ModuleAdmissionError("DIGEST_MISMATCH", "artifact SHA-256 mismatch");
  }
  const expectedPayload = artifactSignaturePayload(
    artifact.manifest,
    artifact.artifactSha256,
    artifact.keyId,
  );
  const expectedSig = createHmac("sha256", secret).update(expectedPayload).digest("hex");
  const actualBuf = Buffer.from(artifact.signature, "hex");
  const expectedBuf = Buffer.from(expectedSig, "hex");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new ModuleAdmissionError("UNTRUSTED_SIGNATURE", "invalid module signature");
  }
  // Never execute non-core/sandboxed modules inside privileged host processes.
  if (options.executionMode === "host_process" && artifact.manifest.trustTier === "sandboxed") {
    throw new ModuleAdmissionError(
      "PRIVILEGED_HOST_DENIED",
      `sandboxed module ${artifact.manifest.id} cannot execute in host_process`,
    );
  }
}

const ALLOWED_TRANSITIONS: Record<ModuleLifecycleState, readonly ModuleLifecycleState[]> = {
  INSTALLED: ["ACTIVE", "UPGRADING", "FAILED"],
  ACTIVE: ["DEACTIVATED", "UPGRADING", "FAILED"],
  DEACTIVATED: ["ACTIVE", "UPGRADING", "FAILED"],
  UPGRADING: ["ACTIVE", "DEACTIVATED", "FAILED"],
  FAILED: ["DEACTIVATED", "INSTALLED"],
};

export function transitionModuleState(
  current: ModuleLifecycleState,
  next: ModuleLifecycleState,
): ModuleLifecycleState {
  if (!ALLOWED_TRANSITIONS[current].includes(next)) {
    throw new ModuleAdmissionError(
      "INVALID_TRANSITION",
      `cannot transition module from ${current} to ${next}`,
    );
  }
  return next;
}

export function planModuleUpgrade(
  current: UnifiedModuleManifest,
  next: UnifiedModuleManifest,
  platformAbi: string,
): { readonly fromVersion: string; readonly toVersion: string; readonly rollbackVersion: string; readonly digest: string } {
  if (current.id !== next.id) {
    throw new ModuleAdmissionError("INVALID_TRANSITION", "upgrade module id mismatch");
  }
  if (!satisfiesSemverRange(platformAbi, next.apiVersion)) {
    throw new ModuleAdmissionError("EVENT_INCOMPATIBLE", `target version ABI ${next.apiVersion} incompatible`);
  }
  const digest = createHash("sha256")
    .update(`${current.id}:${current.version}->${next.version}`)
    .digest("hex");
  return Object.freeze({
    fromVersion: current.version,
    toVersion: next.version,
    rollbackVersion: current.version,
    digest,
  });
}

export function assertModuleCapability(
  manifest: UnifiedModuleManifest,
  capability: string,
): void {
  const allowed = new Set([...manifest.permissions, ...manifest.requires.capabilities]);
  if (!allowed.has(capability)) {
    throw new ModuleAdmissionError(
      "CAPABILITY_DENIED",
      `module ${manifest.id} is not authorized for capability ${capability}`,
    );
  }
}

export function assertModuleDbPrivilegeBoundary(
  manifest: UnifiedModuleManifest,
  requestedGrants: readonly string[],
): void {
  const forbidden = new Set(["SUPERUSER", "BYPASSRLS", "CREATE_ROLE", "ALTER_SYSTEM"]);
  for (const grant of requestedGrants) {
    if (forbidden.has(grant.toUpperCase())) {
      throw new ModuleAdmissionError(
        "DB_PRIVILEGE_DENIED",
        `module ${manifest.id} cannot request forbidden database privilege ${grant}`,
      );
    }
  }
}

export interface ModuleEventAbiEnvelope {
  readonly schemaVersion: number;
  readonly moduleId: string;
  readonly moduleVersion: string;
  readonly abiVersion: string;
  readonly eventName: string;
  readonly requiredCapability?: string | undefined;
}

/**
 * M05-E10: Enforces event/handler ABI and schema version fence before dispatching
 * or consuming module events across runtime versions. Rejects schema downgrades,
 * ABI mismatches, undeclared events, and unauthorized capabilities.
 */
export function verifyModuleEventAbiFence(
  manifest: UnifiedModuleManifest,
  envelope: ModuleEventAbiEnvelope,
  options: {
    readonly runtimePlatformAbi: string;
    readonly minSupportedSchemaVersion: number;
    readonly maxSupportedSchemaVersion: number;
  },
): void {
  if (envelope.moduleId !== manifest.id) {
    throw new ModuleAdmissionError(
      "EVENT_INCOMPATIBLE",
      `event module ${envelope.moduleId} does not match manifest ${manifest.id}`,
    );
  }
  if (envelope.moduleVersion !== manifest.version) {
    throw new ModuleAdmissionError(
      "EVENT_INCOMPATIBLE",
      `event module version ${envelope.moduleVersion} does not match installed ${manifest.version}`,
    );
  }
  if (
    !Number.isSafeInteger(envelope.schemaVersion) ||
    envelope.schemaVersion < options.minSupportedSchemaVersion ||
    envelope.schemaVersion > options.maxSupportedSchemaVersion
  ) {
    throw new ModuleAdmissionError(
      "EVENT_INCOMPATIBLE",
      `event schema version ${String(envelope.schemaVersion)} outside supported range [${options.minSupportedSchemaVersion}, ${options.maxSupportedSchemaVersion}]`,
    );
  }
  if (!satisfiesSemverRange(options.runtimePlatformAbi, manifest.apiVersion)) {
    throw new ModuleAdmissionError(
      "EVENT_INCOMPATIBLE",
      `module ${manifest.id} API ${manifest.apiVersion} is incompatible with runtime ABI ${options.runtimePlatformAbi}`,
    );
  }
  if (!satisfiesSemverRange(options.runtimePlatformAbi, envelope.abiVersion)) {
    throw new ModuleAdmissionError(
      "EVENT_INCOMPATIBLE",
      `event ABI ${envelope.abiVersion} is incompatible with runtime ABI ${options.runtimePlatformAbi}`,
    );
  }
  const declaredEvent =
    manifest.provides.events.includes(envelope.eventName) ||
    manifest.requires.events.includes(envelope.eventName);
  if (!declaredEvent) {
    throw new ModuleAdmissionError(
      "EVENT_INCOMPATIBLE",
      `event ${envelope.eventName} is not declared by module ${manifest.id}`,
    );
  }
  if (envelope.requiredCapability !== undefined) {
    assertModuleCapability(manifest, envelope.requiredCapability);
  }
}
