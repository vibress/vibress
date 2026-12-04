import { z } from "zod";

export type ModuleSolveErrorCode =
  | "INVALID_MANIFEST"
  | "MISSING_DEPENDENCY"
  | "VERSION_MISMATCH"
  | "DUPLICATE_MODULE"
  | "CYCLE"
  | "ABI_MISMATCH"
  | "MISSING_CAPABILITY"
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
    version: z.string().regex(RANGE_RE, "invalid dependency version range"),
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

const UnifiedModuleManifestSchema = z
  .object({
    manifestVersion: z.literal(1),
    id: z.string().regex(MODULE_ID_RE, "invalid module id"),
    name: z.string().min(1),
    version: z.string().regex(SEMVER_RE, "invalid semver"),
    apiVersion: z.string().regex(RANGE_RE, "invalid apiVersion range"),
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

export interface SolveModuleGraphInput {
  readonly platformAbi: string;
  readonly platformCapabilities?: readonly string[];
  readonly modules: readonly unknown[];
}

export interface SolvedModuleGraph {
  readonly order: readonly string[];
  readonly optionalSkipped: readonly string[];
  readonly runtime: "DISABLED";
}

export function solveModuleGraph(input: SolveModuleGraphInput): SolvedModuleGraph {
  if (!input || !parseSemver(input.platformAbi) || !Array.isArray(input.modules) || input.modules.length === 0) {
    throw new ModuleSolveError("INVALID_MANIFEST", "valid platformAbi and non-empty modules array are required");
  }

  const byId = new Map<string, UnifiedModuleManifest>();
  for (const raw of input.modules) {
    const mod = parseUnifiedModuleManifest(raw);
    if (byId.has(mod.id)) {
      throw new ModuleSolveError("DUPLICATE_MODULE", `duplicate module ${mod.id}`, mod.id);
    }
    byId.set(mod.id, mod);
  }

  for (const mod of byId.values()) {
    if (!satisfiesSemverRange(input.platformAbi, mod.apiVersion)) {
      throw new ModuleSolveError(
        "ABI_MISMATCH",
        `module ${mod.id} requires ABI ${mod.apiVersion}, platform is ${input.platformAbi}`,
        mod.id,
      );
    }
    for (const conflictId of mod.conflictsWith ?? []) {
      if (byId.has(conflictId)) {
        throw new ModuleSolveError("CONFLICT", `module ${mod.id} conflicts with ${conflictId}`, mod.id);
      }
    }
  }

  const providedCapabilities = new Set<string>(input.platformCapabilities ?? []);
  const capabilityProviders = new Map<string, string[]>();
  for (const mod of byId.values()) {
    for (const cap of mod.provides.capabilities) {
      providedCapabilities.add(cap);
      const list = capabilityProviders.get(cap) ?? [];
      list.push(mod.id);
      capabilityProviders.set(cap, list);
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
