export type StarterTemplateKind = "minimal" | "crm";

export interface ScaffoldedFile {
  readonly path: string;
  readonly content: string;
}

export interface ScaffoldedApplication {
  readonly id: string;
  readonly name: string;
  readonly template: StarterTemplateKind;
  readonly files: readonly ScaffoldedFile[];
}

const APP_ID_RE = /^[a-z][a-z0-9-]{1,48}$/;

export function scaffoldApplicationTemplate(
  template: StarterTemplateKind,
  options: { readonly id: string; readonly name: string; readonly abiVersion?: string },
): ScaffoldedApplication {
  if (!APP_ID_RE.test(options.id)) {
    throw new Error(`invalid application id: ${options.id}`);
  }
  const abi = options.abiVersion ?? "^1.0.0";
  const resources =
    template === "crm"
      ? [
          {
            id: "contacts",
            ownership: "tenant",
            fields: [
              { id: "full_name", type: "text", required: true },
              { id: "email", type: "text", required: false },
              { id: "deal_value", type: "money", precision: 12, scale: 2, required: false },
            ],
          },
          {
            id: "deals",
            ownership: "tenant",
            fields: [
              { id: "title", type: "text", required: true },
              { id: "stage", type: "enum", values: ["lead", "qualified", "won", "lost"], required: true },
            ],
          },
        ]
      : [
          {
            id: "items",
            ownership: "tenant",
            fields: [{ id: "title", type: "text", required: true }],
          },
        ];

  const manifestJson = JSON.stringify(
    {
      manifestVersion: 1,
      id: options.id,
      name: options.name,
      version: "1.0.0",
      apiVersion: abi,
      entrypoint: "dist/index.js",
      publicImportsOnly: true,
      resources,
    },
    null,
    2,
  );

  const packageJson = JSON.stringify(
    {
      name: options.id,
      version: "1.0.0",
      private: true,
      type: "module",
      main: "dist/index.js",
      types: "dist/index.d.ts",
      scripts: {
        build: "tsc",
        typecheck: "tsc --noEmit",
        test: "vitest run",
      },
      dependencies: {
        "@vibress/platform-kernel": abi,
        "@vibress/plugin-sdk": abi,
      },
      devDependencies: {
        typescript: "^5.5.3",
        vitest: "^4.1.10",
      },
    },
    null,
    2,
  );

  const tsconfigJson = JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        outDir: "dist",
        rootDir: "src",
        declaration: true,
        strict: true,
        noUncheckedIndexedAccess: true,
        exactOptionalPropertyTypes: true,
        esModuleInterop: true,
        skipLibCheck: true,
      },
      include: ["src/**/*.ts"],
      exclude: ["dist", "node_modules"],
    },
    null,
    2,
  );

  const sampleActionName = template === "crm" ? "listContacts" : "listItems";
  const samplePermission =
    template === "crm" ? "crm.contacts.read" : "app.items.read";
  const sampleRoutePath = template === "crm" ? "/crm/contacts" : "/items";
  const sampleCollectionKey = template === "crm" ? "contacts" : "items";

  const entryTs = [
    `import {`,
    `  defineAction,`,
    `  defineApplication,`,
    `  type ApplicationDefinition,`,
    `} from "@vibress/platform-kernel";`,
    `import type { PluginDefinition } from "@vibress/plugin-sdk";`,
    ``,
    `export const appEntry = {`,
    `  id: ${JSON.stringify(options.id)},`,
    `  name: ${JSON.stringify(options.name)},`,
    `  template: ${JSON.stringify(template)},`,
    `  abiVersion: ${JSON.stringify(abi)},`,
    `} as const;`,
    ``,
    `export type AppPluginContract = PluginDefinition;`,
    ``,
    `const noInput = (): null => null;`,
    ``,
    `export function createApplication(): ApplicationDefinition {`,
    `  return defineApplication({`,
    `    id: appEntry.id,`,
    `    name: appEntry.name,`,
    `    version: "1.0.0",`,
    `    actions: {`,
    `      health: defineAction({`,
    `        name: "health",`,
    `        permission: "platform.health",`,
    `        input: noInput,`,
    `        handler: async () => ({`,
    `          status: "ok" as const,`,
    `          application: appEntry.id,`,
    `        }),`,
    `      }),`,
    `      ${sampleActionName}: defineAction({`,
    `        name: ${JSON.stringify(sampleActionName)},`,
    `        permission: ${JSON.stringify(samplePermission)},`,
    `        input: noInput,`,
    `        handler: async ({ context }) => ({`,
    `          application: context.applicationId,`,
    `          tenantId: context.tenantId,`,
    `          ${sampleCollectionKey}: [] as const,`,
    `        }),`,
    `      }),`,
    `    },`,
    `    http: [`,
    `      { method: "GET", path: "/health", action: "health", auth: "public" },`,
    `      {`,
    `        method: "GET",`,
    `        path: ${JSON.stringify(sampleRoutePath)},`,
    `        action: ${JSON.stringify(sampleActionName)},`,
    `        auth: "member",`,
    `      },`,
    `    ],`,
    `  });`,
    `}`,
    ``,
    `export default createApplication();`,
    ``,
  ].join("\n");

  const entryTestTs = [
    `import { describe, expect, it } from "vitest";`,
    `import {`,
    `  asApplicationId,`,
    `  asInstallationId,`,
    `} from "@vibress/platform-kernel";`,
    `import { appEntry, createApplication } from "./index.js";`,
    ``,
    `describe(${JSON.stringify(`${options.name} application definition`)}, () => {`,
    `  it("defines valid application metadata and HTTP routes", () => {`,
    `    const app = createApplication();`,
    `    expect(app.id).toBe(appEntry.id);`,
    `    expect(app.name).toBe(${JSON.stringify(options.name)});`,
    `    expect(app.version).toBe("1.0.0");`,
    `    expect(app.http).toEqual([`,
    `      { method: "GET", path: "/health", action: "health", auth: "public" },`,
    `      {`,
    `        method: "GET",`,
    `        path: ${JSON.stringify(sampleRoutePath)},`,
    `        action: ${JSON.stringify(sampleActionName)},`,
    `        auth: "member",`,
    `      },`,
    `    ]);`,
    `  });`,
    ``,
    `  it("executes the health action handler", async () => {`,
    `    const app = createApplication();`,
    `    const health = app.actions.health;`,
    `    expect(health).toBeDefined();`,
    `    const result = await health!.handler({`,
    `      context: {`,
    `        requestId: "test-req-1",`,
    `        applicationId: asApplicationId(appEntry.id),`,
    `        installationId: asInstallationId("test-install"),`,
    `        tenantId: null,`,
    `        principal: null,`,
    `        surface: "http",`,
    `      },`,
    `      input: health!.input(null),`,
    `      transaction: {`,
    `        query: async () => ({ rows: [], rowCount: 0 }),`,
    `      },`,
    `      pathParameters: {},`,
    `    });`,
    `    expect(result).toEqual({ status: "ok", application: appEntry.id });`,
    `  });`,
    `});`,
    ``,
  ].join("\n");

  return Object.freeze({
    id: options.id,
    name: options.name,
    template,
    files: Object.freeze([
      Object.freeze({ path: "vibress.app.json", content: manifestJson }),
      Object.freeze({ path: "package.json", content: packageJson }),
      Object.freeze({ path: "tsconfig.json", content: tsconfigJson }),
      Object.freeze({ path: "src/index.ts", content: entryTs }),
      Object.freeze({ path: "src/index.test.ts", content: entryTestTs }),
    ]),
  });
}

export interface UpgradePlanResult {
  readonly compatible: boolean;
  readonly fromAbi: string;
  readonly toAbi: string;
  readonly steps: readonly string[];
  readonly breakingReasons: readonly string[];
}

export function planPlatformUpgrade(input: {
  readonly fromAbi: string;
  readonly toAbi: string;
  readonly requiresMigration: boolean;
}): UpgradePlanResult {
  const fromMajor = Number(input.fromAbi.split(".")[0]);
  const toMajor = Number(input.toAbi.split(".")[0]);
  const breakingReasons: string[] = [];
  if (Number.isNaN(fromMajor) || Number.isNaN(toMajor)) {
    breakingReasons.push("invalid ABI version format");
  } else if (toMajor < fromMajor) {
    breakingReasons.push(`downgrade from v${fromMajor} to v${toMajor} is not supported`);
  } else if (toMajor > fromMajor) {
    breakingReasons.push(`major ABI bump v${fromMajor} -> v${toMajor} requires explicit migration`);
  }

  const steps = ["verify-manifest", "check-compatibility"];
  if (input.requiresMigration) steps.push("expand-schema", "backfill-if-authorized");
  steps.push("smoke-test");

  return Object.freeze({
    compatible: breakingReasons.length === 0,
    fromAbi: input.fromAbi,
    toAbi: input.toAbi,
    steps: Object.freeze(steps),
    breakingReasons: Object.freeze(breakingReasons),
  });
}

export function validateSdkPackagingGate(pkg: {
  readonly name: string;
  readonly private?: boolean;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly publishAuthorized?: boolean;
}): { readonly publishable: boolean; readonly reasons: readonly string[] } {
  const reasons: string[] = [];
  if (!pkg.publishAuthorized) {
    reasons.push("A2/G6 publish authorization is required before package publication");
  }
  if (pkg.private !== false && !pkg.publishAuthorized) {
    reasons.push("package is marked private");
  }
  for (const [dep, ver] of Object.entries(pkg.dependencies ?? {})) {
    if (ver.startsWith("workspace:")) {
      reasons.push(`unresolved workspace protocol for dependency ${dep}`);
    }
  }
  return Object.freeze({
    publishable: reasons.length === 0,
    reasons: Object.freeze(reasons),
  });
}

export interface UpgradeOwnershipReport {
  readonly compatible: boolean;
  readonly fromAbi: string;
  readonly toAbi: string;
  readonly generatedFilesUpdated: readonly string[];
  readonly handwrittenFilesPreserved: readonly string[];
  readonly codemodsApplied: readonly string[];
  readonly breakingReasons: readonly string[];
  readonly restoreGuidance: readonly string[];
}

/**
 * M07-E05: Plans an application upgrade while strictly preserving
 * developer-owned handwritten files and providing forward-fix/restore guidance.
 */
export function planUpgradeWithOwnership(input: {
  readonly fromAbi: string;
  readonly toAbi: string;
  readonly files: readonly string[];
  readonly requiresMigration?: boolean;
}): UpgradeOwnershipReport {
  const basePlan = planPlatformUpgrade({
    fromAbi: input.fromAbi,
    toAbi: input.toAbi,
    requiresMigration: Boolean(input.requiresMigration),
  });
  const generatedFilesUpdated: string[] = [];
  const handwrittenFilesPreserved: string[] = [];
  for (const file of input.files) {
    if (file === "vibress.app.json" || file.startsWith(".vibress/generated/")) {
      generatedFilesUpdated.push(file);
    } else {
      handwrittenFilesPreserved.push(file);
    }
  }
  const codemodsApplied = basePlan.compatible
    ? ["update-manifest-api-version", "verify-public-sdk-imports-only"]
    : [];
  const restoreGuidance = [
    "1. Snapshot vibress.app.json and database before applying forward-fix.",
    "2. Never run destructive CONTRACT migrations during an upgrade window.",
    "3. If ABI check fails, restore vibress.app.json from snapshot and pin previous @vibress/plugin-sdk tarball.",
  ];
  return Object.freeze({
    compatible: basePlan.compatible,
    fromAbi: basePlan.fromAbi,
    toAbi: basePlan.toAbi,
    generatedFilesUpdated: Object.freeze(generatedFilesUpdated),
    handwrittenFilesPreserved: Object.freeze(handwrittenFilesPreserved),
    codemodsApplied: Object.freeze(codemodsApplied),
    breakingReasons: basePlan.breakingReasons,
    restoreGuidance: Object.freeze(restoreGuidance),
  });
}
