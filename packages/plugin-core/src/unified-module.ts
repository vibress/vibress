import { z } from "zod";

export type ModuleSolveErrorCode =
  | "INVALID_MANIFEST"
  | "MISSING_DEPENDENCY"
  | "VERSION_MISMATCH"
  | "DUPLICATE_MODULE"
  | "CYCLE"
  | "ABI_MISMATCH"
  | "HOST_MISMATCH"
  | "SDK_MISMATCH"
  | "SCHEMA_MISMATCH"
  | "MISSING_COMPATIBILITY"
  | "MISSING_CAPABILITY"
  | "MISSING_EVENT"
  | "CONFLICT";

export class ModuleSolveError extends Error {
  readonly code: ModuleSolveErrorCode;
  readonly moduleId?: string;

  constructor(code: ModuleSolveErrorCode, message: string, moduleId?: string) {
    super(message);
    this.name = "ModuleSolveError";
    this.code = code;
    if (moduleId !== undefined) this.moduleId = moduleId;
  }
}

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const RANGE_RE = /^(\^|~)?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const MODULE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function parseSemver(v: string): [number, number, number] | null {
  const m = SEMVER_RE.exec(v);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  return [major, minor, patch].every(Number.isSafeInteger)
    ? [major, minor, patch]
    : null;
}

const SemverVersionSchema = z.string().regex(SEMVER_RE).refine(
  (version) => parseSemver(version) !== null,
  "invalid or unsafe semver version",
);
const SemverRangeSchema = z.string().regex(RANGE_RE).refine((range) => {
  const match = RANGE_RE.exec(range);
  return match !== null && parseSemver(`${match[2]}.${match[3]}.${match[4]}`) !== null;
}, "invalid or unsafe semver range");

function compareSemver(
  left: readonly [number, number, number],
  right: readonly [number, number, number],
): number {
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return left[index]! < right[index]! ? -1 : 1;
  }
  return 0;
}

export function satisfiesSemverRange(version: string, range: string): boolean {
  const v = parseSemver(version);
  const m = RANGE_RE.exec(range);
  if (!v || !m) return false;
  const [, op, rMajS, rMinS, rPatS] = m;
  const r = parseSemver(`${rMajS}.${rMinS}.${rPatS}`);
  if (!r) return false;
  const [rMaj, rMin, rPat] = r;
  const [vMaj, vMin, vPat] = v;
  const cmp = compareSemver(v, r);

  if (cmp < 0) return false;
  if (!op) return cmp === 0;
  if (op === "~") return vMaj === rMaj && vMin === rMin;
  if (rMaj !== 0) return vMaj === rMaj;
  if (rMin !== 0) return vMaj === 0 && vMin === rMin;
  return vMaj === 0 && vMin === 0 && vPat === rPat;
}

function isSafeRelativeEntrypoint(p: string): boolean {
  if (!p || p.startsWith("/") || p.startsWith("\\") || /^[a-zA-Z]:/.test(p)) {
    return false;
  }
  const segments = p.split(/[\\/]+/);
  return !segments.some((s) => s === "..");
}

function hasUniqueItems(items: readonly string[]): boolean {
  return new Set(items).size === items.length;
}

const DependencySchema = z
  .object({
    id: z.string().regex(MODULE_ID_RE, "invalid dependency id"),
    version: SemverRangeSchema,
    optional: z.boolean().optional(),
  })
  .strict();

const ProvidesSchema = z
  .object({
    capabilities: z.array(z.string().min(1)).refine(hasUniqueItems, "duplicate capabilities"),
    resources: z.array(z.string().min(1)).refine(hasUniqueItems, "duplicate resources"),
    apis: z.array(z.string().min(1)).refine(hasUniqueItems, "duplicate apis"),
    events: z.array(z.string().min(1)).refine(hasUniqueItems, "duplicate events"),
  })
  .strict();

const RequiresSchema = z
  .object({
    capabilities: z.array(z.string().min(1)).refine(hasUniqueItems, "duplicate required capabilities"),
    events: z.array(z.string().min(1)).refine(hasUniqueItems, "duplicate required events"),
  })
  .strict();

const UnifiedModuleManifestFields = z
  .object({
    id: z.string().regex(MODULE_ID_RE, "invalid module id"),
    name: z.string().min(1),
    version: SemverVersionSchema,
    apiVersion: SemverRangeSchema,
    entrypoint: z.string().min(1).refine(isSafeRelativeEntrypoint, "unsafe entrypoint path"),
    dependencies: z
      .array(DependencySchema)
      .refine(
        (deps) => new Set(deps.map((d) => d.id)).size === deps.length,
        "duplicate dependency id",
      ),
    conflictsWith: z.array(z.string().regex(MODULE_ID_RE)).optional(),
    provides: ProvidesSchema,
    requires: RequiresSchema,
    permissions: z.array(z.string().min(1)),
    jobs: z.array(z.string().min(1)),
    admin: z.array(z.unknown()),
    migrations: z.array(z.string().min(1)),
    trustTier: z.enum(["core", "trusted", "sandboxed"]),
  })
  .strict();

const ModuleCompatibilitySchema = z.object({
  host: SemverRangeSchema,
  sdk: SemverRangeSchema,
  schema: z.object({
    minimum: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    maximum: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  }).strict().refine((range) => range.minimum <= range.maximum, "invalid schema version range"),
}).strict();

const UnifiedModuleManifestV1Schema = UnifiedModuleManifestFields.extend({
  manifestVersion: z.literal(1),
});
const UnifiedModuleManifestV2Schema = UnifiedModuleManifestFields.extend({
  manifestVersion: z.literal(2),
  compatibility: ModuleCompatibilitySchema,
});
const UnifiedModuleManifestSchema = z.discriminatedUnion("manifestVersion", [
  UnifiedModuleManifestV1Schema,
  UnifiedModuleManifestV2Schema,
]);

export type UnifiedModuleManifest = z.infer<typeof UnifiedModuleManifestSchema>;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

export function parseUnifiedModuleManifest(input: unknown): UnifiedModuleManifest {
  const parsed = UnifiedModuleManifestSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const msg = issue ? `${issue.path.join(".") || "manifest"}: ${issue.message}` : "invalid manifest";
    throw new ModuleSolveError("INVALID_MANIFEST", msg);
  }
  return deepFreeze(structuredClone(parsed.data));
}

export interface ModuleRuntimeCompatibility {
  readonly hostVersion: string;
  readonly sdkVersion: string;
  readonly platformAbi: string;
  readonly schemaVersion: number;
}

export interface SolveModuleGraphInput {
  /** Legacy v1 solver input. Trusted callers should use runtimeCompatibility. */
  readonly platformAbi?: string;
  readonly runtimeCompatibility?: ModuleRuntimeCompatibility;
  readonly platformCapabilities?: readonly string[];
  readonly platformEvents?: readonly string[];
  readonly modules: readonly unknown[];
}

export interface SolvedModuleGraph {
  readonly order: readonly string[];
  readonly optionalSkipped: readonly string[];
  readonly runtime: "DISABLED";
}

export function solveModuleGraph(input: SolveModuleGraphInput): SolvedModuleGraph {
  if (!input || !Array.isArray(input.modules) || input.modules.length === 0) {
    throw new ModuleSolveError("INVALID_MANIFEST", "non-empty modules array is required");
  }

  const byId = new Map<string, UnifiedModuleManifest>();
  for (const raw of input.modules) {
    const mod = parseUnifiedModuleManifest(raw);
    if (byId.has(mod.id)) {
      throw new ModuleSolveError("DUPLICATE_MODULE", `duplicate module ${mod.id}`, mod.id);
    }
    byId.set(mod.id, mod);
  }

  const hasV2Manifest = [...byId.values()].some((mod) => mod.manifestVersion === 2);
  const runtime = input.runtimeCompatibility;
  if (hasV2Manifest && (!runtime ||
      !parseSemver(runtime.hostVersion) || !parseSemver(runtime.sdkVersion) ||
      !parseSemver(runtime.platformAbi) || !Number.isSafeInteger(runtime.schemaVersion) ||
      runtime.schemaVersion < 1)) {
    throw new ModuleSolveError("MISSING_COMPATIBILITY", "trusted host, SDK, ABI and schema compatibility evidence is required");
  }
  const platformAbi = runtime?.platformAbi ?? input.platformAbi;
  if (typeof platformAbi !== "string" || !parseSemver(platformAbi)) {
    throw new ModuleSolveError("INVALID_MANIFEST", "valid platformAbi is required");
  }

  for (const mod of byId.values()) {
    if (!satisfiesSemverRange(platformAbi, mod.apiVersion)) {
      throw new ModuleSolveError(
        "ABI_MISMATCH",
        `module ${mod.id} requires ABI ${mod.apiVersion}, platform is ${platformAbi}`,
        mod.id,
      );
    }
    if (mod.manifestVersion === 2 && runtime) {
      if (!satisfiesSemverRange(runtime.hostVersion, mod.compatibility.host)) {
        throw new ModuleSolveError("HOST_MISMATCH", `module ${mod.id} is incompatible with host ${runtime.hostVersion}`, mod.id);
      }
      if (!satisfiesSemverRange(runtime.sdkVersion, mod.compatibility.sdk)) {
        throw new ModuleSolveError("SDK_MISMATCH", `module ${mod.id} is incompatible with SDK ${runtime.sdkVersion}`, mod.id);
      }
      if (runtime.schemaVersion < mod.compatibility.schema.minimum ||
          runtime.schemaVersion > mod.compatibility.schema.maximum) {
        throw new ModuleSolveError("SCHEMA_MISMATCH", `module ${mod.id} is incompatible with schema ${runtime.schemaVersion}`, mod.id);
      }
    }
    for (const conflictId of mod.conflictsWith ?? []) {
      if (byId.has(conflictId)) {
        throw new ModuleSolveError("CONFLICT", `module ${mod.id} conflicts with ${conflictId}`, mod.id);
      }
    }
  }

  const providedCapabilities = new Set<string>(input.platformCapabilities ?? []);
  const capabilityProviders = new Map<string, string[]>();
  const providedEvents = new Set<string>(input.platformEvents ?? []);
  const eventProviders = new Map<string, string[]>();
  const resourceOwners = new Map<string, string>();
  const apiOwners = new Map<string, string>();
  for (const mod of byId.values()) {
    for (const resource of mod.provides.resources) {
      const prior = resourceOwners.get(resource);
      if (prior && prior !== mod.id) {
        throw new ModuleSolveError(
          "CONFLICT",
          `resource ${resource} is provided by both ${prior} and ${mod.id}`,
          mod.id,
        );
      }
      resourceOwners.set(resource, mod.id);
    }
    for (const api of mod.provides.apis) {
      const prior = apiOwners.get(api);
      if (prior && prior !== mod.id) {
        throw new ModuleSolveError(
          "CONFLICT",
          `api ${api} is provided by both ${prior} and ${mod.id}`,
          mod.id,
        );
      }
      apiOwners.set(api, mod.id);
    }
    for (const cap of mod.provides.capabilities) {
      providedCapabilities.add(cap);
      const list = capabilityProviders.get(cap) ?? [];
      list.push(mod.id);
      capabilityProviders.set(cap, list);
    }
    for (const evt of mod.provides.events) {
      providedEvents.add(evt);
      const list = eventProviders.get(evt) ?? [];
      list.push(mod.id);
      eventProviders.set(evt, list);
    }
  }
  for (const mod of byId.values()) {
    for (const reqCap of mod.requires.capabilities) {
      if (!providedCapabilities.has(reqCap)) {
        throw new ModuleSolveError(
          "MISSING_CAPABILITY",
          `module ${mod.id} requires missing capability ${reqCap}`,
          mod.id,
        );
      }
    }
    for (const reqEvent of mod.requires.events) {
      if (!providedEvents.has(reqEvent)) {
        throw new ModuleSolveError(
          "MISSING_EVENT",
          `module ${mod.id} requires missing event ${reqEvent}`,
          mod.id,
        );
      }
    }
  }

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, Set<string>>();
  const optionalSkipped = new Set<string>();

  for (const id of byId.keys()) {
    inDegree.set(id, 0);
    dependents.set(id, new Set());
  }

  const addEdge = (from: string, to: string) => {
    if (from === to) {
      throw new ModuleSolveError("CYCLE", `module ${from} has a self-dependency`, from);
    }
    const set = dependents.get(from)!;
    if (!set.has(to)) {
      set.add(to);
      inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
    }
  };

  for (const mod of byId.values()) {
    for (const dep of mod.dependencies) {
      const target = byId.get(dep.id);
      if (!target) {
        if (dep.optional) {
          optionalSkipped.add(dep.id);
          continue;
        }
        throw new ModuleSolveError("MISSING_DEPENDENCY", `module ${mod.id} missing ${dep.id}`, mod.id);
      }
      if (!satisfiesSemverRange(target.version, dep.version)) {
        throw new ModuleSolveError(
          "VERSION_MISMATCH",
          `module ${mod.id} requires ${dep.id}@${dep.version}, found ${target.version}`,
          mod.id,
        );
      }
      addEdge(target.id, mod.id);
    }
    for (const reqCap of mod.requires.capabilities) {
      for (const providerId of capabilityProviders.get(reqCap) ?? []) {
        if (providerId !== mod.id) addEdge(providerId, mod.id);
      }
    }
    for (const reqEvent of mod.requires.events) {
      for (const providerId of eventProviders.get(reqEvent) ?? []) {
        if (providerId !== mod.id) addEdge(providerId, mod.id);
      }
    }
  }

  const ready = [...byId.keys()].filter((id) => inDegree.get(id) === 0).sort((a, b) => a.localeCompare(b));
  const order: string[] = [];

  while (ready.length > 0) {
    const current = ready.shift()!;
    order.push(current);
    for (const next of dependents.get(current) ?? []) {
      const deg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, deg);
      if (deg === 0) {
        ready.push(next);
        ready.sort((a, b) => a.localeCompare(b));
      }
    }
  }

  if (order.length !== byId.size) {
    throw new ModuleSolveError("CYCLE", "module dependency graph contains a cycle");
  }

  return Object.freeze({
    order: Object.freeze(order),
    optionalSkipped: Object.freeze([...optionalSkipped].sort((a, b) => a.localeCompare(b))),
    runtime: "DISABLED" as const,
  });
}
