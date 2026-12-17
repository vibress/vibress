// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildChangePlan, classifyChangedFiles } from "../ci-change-plan.mjs";

const pr = { eventName: "pull_request", hasBase: true };

describe("CI change plan", () => {
  it("uses the docs-only plan for README and documentation changes", () => {
    expect(buildChangePlan(["README.md"], pr)).toMatchObject({
      mode: "docs",
      runDocs: true,
      runStatic: false,
      runUnit: false,
      runIntegration: false,
      runE2e: false,
      runContainer: false,
      runPlatform: false,
    });
    expect(buildChangePlan(["docs/01-architecture/overview.md"], pr).mode).toBe(
      "docs",
    );
    expect(buildChangePlan(["docs/09-studio/editor-guide.mdx"], pr).mode).toBe(
      "docs",
    );
  });

  it("does not fast-path contractual, executable, or sensitive docs", () => {
    const fullCases = [
      // JSON contracts and evidence indexes consumed by validators/tests.
      "docs/manifest.json",
      "docs/platform-roadmap/execution/universal-platform-2026-11-21/M00-EVIDENCE-INDEX.json",
      "docs/platform-roadmap/execution/universal-platform-2026-11-21/EPIC-EXECUTION-LEDGER.json",
      // Security/governance specifications and decisions.
      "docs/06-security/REPOSITORY_PROTECTION_POLICY.md",
      "docs/14-decisions/0001-example-decision.md",
      "docs/reports/evidence/example-report.md",
      "docs/15-conventions/security-policy.md",
      "docs/vulnerability-management.md",
      "docs/vulnerabilities/register.md",
      // Non-Markdown files under docs.
      "docs/design/screenshots/preview.png",
      "docs/administration/checklist.txt",
    ];
    for (const file of fullCases) {
      expect(buildChangePlan([file], pr).mode, file).toBe("full");
      expect(buildChangePlan([file], pr).runDocs, file).toBe(false);
    }
    // SQL under docs is a database change, never documentation-only.
    expect(
      buildChangePlan(
        [
          "docs/platform-roadmap/execution/R26-ROLE-PRIVILEGE-READONLY-AUDIT.sql",
        ],
        pr,
      ),
    ).toMatchObject({ mode: "full", categories: ["database"] });
    // Sensitive docs mixed with inert docs still leave the fast path.
    expect(
      buildChangePlan(
        ["README.md", "docs/06-security/REPOSITORY_PROTECTION_POLICY.md"],
        pr,
      ).mode,
    ).toBe("full");
  });

  it("selects scoped validation for Admin/Studio-only changes", () => {
    expect(buildChangePlan(["apps/admin/src/App.tsx"], pr)).toMatchObject({
      mode: "scoped",
      categories: ["admin-studio"],
      runStatic: true,
      runUnit: true,
      runIntegration: true,
      runMigrationReplay: false,
      runLmsFixtures: true,
      runE2e: true,
      runThemeCapture: true,
      fullSuite: false,
    });
  });

  it("selects scoped validation for public-web-only changes", () => {
    expect(buildChangePlan(["apps/web/src/app/page.tsx"], pr)).toMatchObject({
      mode: "scoped",
      categories: ["public-web"],
      runIntegration: true,
      runThemeCapture: true,
      fullSuite: false,
    });
  });

  it("runs integration validation for API and domain changes", () => {
    expect(buildChangePlan(["apps/api/src/routes/posts.ts"], pr)).toMatchObject(
      {
        mode: "scoped",
        categories: ["api-domain"],
        runIntegration: true,
        runThemeCapture: false,
        fullSuite: false,
      },
    );
    expect(
      buildChangePlan(["packages/domains/posts/src/index.ts"], pr)
        .runIntegration,
    ).toBe(true);
    // Server domains stay in the API category even when consumed by Studio.
    expect(
      buildChangePlan(["packages/domains/content-modeler/src/index.ts"], pr),
    ).toMatchObject({
      mode: "scoped",
      categories: ["api-domain"],
      runIntegration: true,
      runMigrationReplay: false,
      runLmsFixtures: true,
    });
  });

  it("classifies test-tree changes conservatively", () => {
    expect(
      buildChangePlan(["tests/integration/example.test.ts"], pr),
    ).toMatchObject({
      mode: "full",
      runMigrationReplay: true,
      // PRs keep the curated E2E suite even in the full plan.
      fullSuite: false,
    });
    expect(buildChangePlan(["tests/e2e/smoke.test.ts"], pr)).toMatchObject({
      mode: "scoped",
      runE2e: true,
      runThemeCapture: true,
    });
    expect(buildChangePlan(["docs/manifest.json"], pr)).toMatchObject({
      mode: "full",
      categories: ["shared", "unknown"],
    });
    expect(buildChangePlan([".dockerignore"], pr)).toMatchObject({
      mode: "full",
      categories: ["infrastructure", "shared"],
    });
  });

  it("runs the full plan for database migrations", () => {
    expect(
      buildChangePlan(["packages/database/migrations/0080_example.sql"], pr),
    ).toMatchObject({
      mode: "full",
      categories: ["database"],
      runIntegration: true,
      runMigrationReplay: true,
      fullSuite: false,
    });
  });

  it("runs the full plan for shared dependencies and lockfiles", () => {
    expect(buildChangePlan(["pnpm-lock.yaml"], pr)).toMatchObject({
      mode: "full",
      categories: ["shared"],
      fullSuite: false,
    });
    expect(buildChangePlan(["packages/security/src/index.ts"], pr).mode).toBe(
      "full",
    );
  });

  it("runs the full plan for CI and infrastructure changes", () => {
    expect(buildChangePlan([".github/workflows/ci.yml"], pr)).toMatchObject({
      mode: "full",
      categories: ["infrastructure", "shared"],
      fullSuite: false,
    });
    expect(buildChangePlan(["compose.prod.yml"], pr).mode).toBe("full");
  });

  it("selects scoped validation for worker and plugin SDK changes", () => {
    expect(buildChangePlan(["apps/worker/src/main.ts"], pr)).toMatchObject({
      mode: "scoped",
      categories: ["worker-events"],
      runIntegration: true,
    });
    expect(
      buildChangePlan(["packages/plugin-sdk/src/index.ts"], pr),
    ).toMatchObject({
      mode: "scoped",
      categories: ["plugins-sdk"],
      runIntegration: true,
    });
  });

  it("does not treat mixed documentation and code changes as docs-only", () => {
    expect(
      buildChangePlan(["docs/README.md", "apps/admin/src/App.tsx"], pr).mode,
    ).toBe("scoped");
    // With --no-renames, a rename emits both paths; the deleted code source
    // must keep the plan out of docs-only mode.
    expect(
      buildChangePlan(
        ["apps/api/src/routes/posts.ts", "docs/routes/posts.md"],
        pr,
      ).mode,
    ).toBe("scoped");
    expect(
      buildChangePlan(["packages/config/src/index.ts", "docs/config.md"], pr)
        .mode,
    ).toBe("full");
  });

  it("falls back to full validation for unknown, empty, or unsafe paths", () => {
    expect(buildChangePlan([], pr).mode).toBe("full");
    expect(buildChangePlan(["new-area/feature.ts"], pr)).toMatchObject({
      mode: "full",
      categories: ["shared", "unknown"],
    });
    expect(classifyChangedFiles(["../outside.ts"]).categories).toContain(
      "unknown",
    );
    expect(classifyChangedFiles(["/absolute.ts"]).categories).toContain(
      "unknown",
    );
  });

  it("forces full validation outside pull requests", () => {
    expect(
      buildChangePlan(["apps/admin/src/App.tsx"], {
        eventName: "schedule",
        hasBase: true,
      }),
    ).toMatchObject({ mode: "full", fullSuite: true, runThemeCapture: true });
    expect(
      buildChangePlan(["README.md"], { eventName: "push", hasBase: true }),
    ).toMatchObject({ mode: "full", fullSuite: true });
  });
});
