import { describe, expect, it } from "vitest";
import {
  ModuleSolveError,
  parseUnifiedModuleManifest,
  satisfiesSemverRange,
  solveModuleGraph,
  type ModuleSolveErrorCode,
} from "../index";

const manifest = (overrides: Record<string, unknown> = {}) => ({
  manifestVersion: 1,
  id: "acme-crm",
  name: "Acme CRM",
  version: "1.2.0",
  apiVersion: "^1.0.0",
  entrypoint: "dist/index.js",
  dependencies: [],
  provides: {
    capabilities: ["crm.read"],
    resources: ["customers"],
    apis: ["customers.list"],
    events: ["crm.customer.created"],
  },
  requires: { capabilities: [], events: [] },
  permissions: ["content.read"],
  jobs: [],
  admin: [],
  migrations: [],
  trustTier: "trusted",
  ...overrides,
});

const moduleWith = (id: string, overrides: Record<string, unknown> = {}) => manifest({
  id,
  name: id,
  ...overrides,
});

const solve = (modules: unknown[], extra: Record<string, unknown> = {}) =>
  solveModuleGraph({ platformAbi: "1.4.0", platformCapabilities: [], modules, ...extra });

const assertCode = (fn: () => unknown, code: ModuleSolveErrorCode) => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ModuleSolveError);
    expect((error as ModuleSolveError).code).toBe(code);
    return;
  }
  throw new Error("expected ModuleSolveError " + code);
};

describe("M05 unified module manifest and dependency solver", () => {
  it("applies SemVer caret, exact and tilde ranges without unsafe numeric coercion", () => {
    expect(satisfiesSemverRange("0.0.3", "^0.0.3")).toBe(true);
    expect(satisfiesSemverRange("0.0.4", "^0.0.3")).toBe(false);
    expect(satisfiesSemverRange("0.0.0", "^0.0.0")).toBe(true);
    expect(satisfiesSemverRange("0.0.1", "^0.0.0")).toBe(false);
    expect(satisfiesSemverRange("0.2.9", "^0.2.3")).toBe(true);
    expect(satisfiesSemverRange("0.3.0", "^0.2.3")).toBe(false);
    expect(satisfiesSemverRange("1.9.0", "^1.2.3")).toBe(true);
    expect(satisfiesSemverRange("2.0.0", "^1.2.3")).toBe(false);
    expect(satisfiesSemverRange("1.2.3", "1.2.3")).toBe(true);
    expect(satisfiesSemverRange("1.2.4", "1.2.3")).toBe(false);
    expect(satisfiesSemverRange("1.2.9", "~1.2.3")).toBe(true);
    expect(satisfiesSemverRange("1.3.0", "~1.2.3")).toBe(false);
    expect(satisfiesSemverRange("9007199254740992.0.0", "^1.0.0")).toBe(false);
    expect(satisfiesSemverRange("1.0.0", "^9007199254740992.0.0")).toBe(false);
    expect(satisfiesSemverRange("1.0.x", "^1.0.0")).toBe(false);
  });

  it("parses a strict manifest and freezes the returned contract", () => {
    const parsed = parseUnifiedModuleManifest(manifest());
    expect(parsed).toMatchObject({ id: "acme-crm", manifestVersion: 1, version: "1.2.0", apiVersion: "^1.0.0" });
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed.dependencies)).toBe(true);
    expect(Object.isFrozen(parsed.provides.capabilities)).toBe(true);
  });

  it.each([
    ["unknown top-level key", manifest({ extra: true })],
    ["invalid id", manifest({ id: "Acme_CRM" })],
    ["invalid version", manifest({ version: "1.2" })],
    ["invalid api range", manifest({ apiVersion: "not-a-range" })],
    ["absolute entrypoint", manifest({ entrypoint: "/etc/passwd" })],
    ["traversal entrypoint", manifest({ entrypoint: "../outside.js" })],
    ["unknown trust tier", manifest({ trustTier: "untrusted" })],
    ["duplicate dependency", manifest({ dependencies: [
      { id: "core", version: "^1.0.0" }, { id: "core", version: "^2.0.0" },
    ] })],
    ["unknown dependency key", manifest({ dependencies: [{ id: "core", version: "^1.0.0", extra: true }] })],
    ["duplicate capability", manifest({ provides: {
      capabilities: ["crm.read", "crm.read"], resources: [], apis: [], events: [],
    } })],
  ])("rejects %s", (_label, input) => {
    assertCode(() => parseUnifiedModuleManifest(input), "INVALID_MANIFEST");
  });

  it("orders dependencies before dependents deterministically regardless of input order", () => {
    const core = moduleWith("core", { provides: { capabilities: ["core.read"], resources: [], apis: [], events: [] } });
    const crm = moduleWith("acme-crm", { dependencies: [{ id: "core", version: "^1.0.0" }] });
    const audit = moduleWith("audit", {
      provides: { capabilities: ["audit.write"], resources: [], apis: [], events: [] },
      dependencies: [{ id: "acme-crm", version: "^1.0.0" }, { id: "core", version: "^1.0.0" }],
    });
    const first = solve([audit, crm, core]);
    const second = solve([core, audit, crm]);
    expect(first.order).toEqual(["core", "acme-crm", "audit"]);
    expect(second.order).toEqual(first.order);
    expect(first.runtime).toBe("DISABLED");
    expect(Object.isFrozen(first.order)).toBe(true);
  });

  it("fails closed on missing required dependencies and version mismatches", () => {
    const missing = moduleWith("acme-crm", { dependencies: [{ id: "core", version: "^1.0.0" }] });
    assertCode(() => solve([missing]), "MISSING_DEPENDENCY");
    const wrong = moduleWith("core", { version: "2.0.0", provides: { capabilities: ["core.read"], resources: [], apis: [], events: [] } });
    const crm = moduleWith("acme-crm", { dependencies: [{ id: "core", version: "^1.0.0" }] });
    assertCode(() => solve([crm, wrong]), "VERSION_MISMATCH");
  });

  it("skips absent optional dependencies but includes them when present", () => {
    const optional = moduleWith("acme-crm", { dependencies: [{ id: "analytics", version: "^1.0.0", optional: true }] });
    const absent = solve([optional]);
    expect(absent.order).toEqual(["acme-crm"]);
    expect(absent.optionalSkipped).toEqual(["analytics"]);
    const analytics = moduleWith("analytics", { provides: { capabilities: ["analytics.read"], resources: [], apis: [], events: [] } });
    const present = solve([optional, analytics]);
    expect(present.order).toEqual(["analytics", "acme-crm"]);
    expect(present.optionalSkipped).toEqual([]);
  });

  it("detects duplicate ids and dependency cycles", () => {
    assertCode(() => solve([manifest(), manifest()]), "DUPLICATE_MODULE");
    const a = moduleWith("a", { dependencies: [{ id: "b", version: "^1.0.0" }] });
    const b = moduleWith("b", { dependencies: [{ id: "a", version: "^1.0.0" }] });
    assertCode(() => solve([a, b]), "CYCLE");
    const self = moduleWith("self", { dependencies: [{ id: "self", version: "^1.0.0" }] });
    assertCode(() => solve([self]), "CYCLE");
  });

  it("rejects incompatible platform ABI versions", () => {
    assertCode(() => solve([manifest({ apiVersion: "^2.0.0" })]), "ABI_MISMATCH");
  });

  it("requires declared capabilities from selected modules or the platform", () => {
    const crm = moduleWith("acme-crm", { requires: { capabilities: ["events.publish"], events: [] } });
    assertCode(() => solve([crm]), "MISSING_CAPABILITY");
    expect(solve([crm], { platformCapabilities: ["events.publish"] }).order).toEqual(["acme-crm"]);
    const provider = moduleWith("events", { provides: { capabilities: ["events.publish"], resources: [], apis: [], events: [] } });
    expect(solve([crm, provider]).order).toEqual(["events", "acme-crm"]);
  });

  it("fails closed on declared module conflicts", () => {
    const a = moduleWith("a", { conflictsWith: ["b"] });
    const b = moduleWith("b");
    assertCode(() => solve([a, b]), "CONFLICT");
    expect(solve([a]).order).toEqual(["a"]);
  });

  it("rejects malformed solver input and reports the offending module", () => {
    assertCode(() => solveModuleGraph({ platformAbi: "1.0.0", modules: [manifest({ version: "x" })] }), "INVALID_MANIFEST");
    assertCode(() => solveModuleGraph({ platformAbi: "1.0.0", modules: [manifest(), null] }), "INVALID_MANIFEST");
    assertCode(() => solveModuleGraph({ platformAbi: "1.0.0", modules: [] }), "INVALID_MANIFEST");
  });
});
