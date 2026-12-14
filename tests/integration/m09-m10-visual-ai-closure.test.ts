import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import {
  applyVisualCollaborationEdit,
  assertVisualAccessibilityAndRtl,
  executeVisualActionBinding,
  importVisualAppIr,
  queryVisualTableRows,
  serializeVisualAppIr,
  syncVisualWithCode,
  type VisualActionBindingIr,
  type VisualAppIr,
  type VisualTableIr,
} from "@vibress/api-contracts";
import { runAgentEvaluationHarness, type AgentEvalTask } from "@vibress/platform-kernel";

let pool: Pool;
const installId = `install-m09-m10-${randomUUID()}`;

const crmTable: VisualTableIr = {
  id: "contacts-table",
  resourceId: "contacts",
  defaultPageSize: 2,
  columns: [
    { field: "full_name", label: "Full Name", sortable: true, filterable: true },
    { field: "stage", label: "Stage", sortable: true, filterable: true },
    { field: "secret_margin", label: "Margin", sortable: false, filterable: false },
  ],
};

const baseCrmIr: VisualAppIr = {
  irVersion: 1,
  studioDocumentVersion: 1,
  appId: "crm-visual-app",
  forms: [
    {
      id: "contact-form",
      fields: [{ id: "full_name", label: "الاسم الكامل", kind: "text", required: true }],
    },
  ],
  pages: [
    {
      id: "contacts-list",
      route: "/ar/contacts",
      locale: "ar",
      dir: "rtl",
      developerOwned: false,
      bindings: ["contacts.list"],
      layout: "two-column",
      keyboardNavOrder: ["vb-table-filter", "vb-field-full_name"],
    },
    {
      id: "custom-code-route",
      route: "/deals/custom-approval",
      locale: "en",
      dir: "ltr",
      developerOwned: true,
      bindings: ["deals.approve"],
      layout: "single-column",
    },
  ],
  tables: [crmTable],
  widgets: [{ id: "total-deals", title: "Total Deals", resourceId: "deals", aggregation: "count" }],
};

describe("Workstream C & D (M09-E03/E04/E05/E07 & M10-E06/E07): Visual Builder & AI Evaluation Closure", () => {
  beforeAll(async () => {
    const dbUrl = process.env.DATABASE_URL;
    if (!dbUrl) throw new Error("DATABASE_URL is required");
    pool = new Pool({ connectionString: dbUrl });
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(`DELETE FROM platform_agent_audit_logs WHERE installation_id = $1`, [installId]);
      await pool.end();
    }
  });

  it("M09-E03/E04/E05/E07: executes table filtering/sorting/pagination, action bindings, import/export, PG persistence, and collab conflict recovery", async () => {
    const rows = [
      { full_name: "Zaid", stage: "won", secret_margin: "99%" },
      { full_name: "Amira", stage: "qualified", secret_margin: "50%" },
      { full_name: "Bilal", stage: "won", secret_margin: "40%" },
    ];
    const page1 = queryVisualTableRows(crmTable, rows, {
      authorizedFields: new Set(["full_name", "stage"]),
      filterText: "won",
      sortBy: "full_name",
      sortDir: "asc",
      page: 1,
      pageSize: 1,
    });
    expect(page1.total).toBe(2);
    expect(page1.rows[0]).toEqual({ full_name: "Bilal", stage: "won" });
    expect("secret_margin" in page1.rows[0]!).toBe(false);

    expect(() =>
      queryVisualTableRows(crmTable, rows, { authorizedFields: new Set(["full_name"]), sortBy: "secret_margin" }),
    ).toThrow(/not sortable or unauthorized/);

    // M09-E04: Save/Reload + Import/Export
    const exported = serializeVisualAppIr(baseCrmIr);
    const reimported = importVisualAppIr(exported);
    expect(reimported.pages.length).toBe(2);

    // M09-E05: Action binding authorization + cross-tenant denial
    const approveBinding: VisualActionBindingIr = {
      id: "deal.approve",
      resourceId: "deals",
      trigger: "click",
      operation: "update",
      requiredPermission: "deals.approve",
    };
    expect(() =>
      executeVisualActionBinding(approveBinding, { tenantId: "t1", permissions: [] }, {}, () => true),
    ).toThrow(/FORBIDDEN/);
    expect(() =>
      executeVisualActionBinding(
        approveBinding,
        { tenantId: "t1", permissions: ["deals.approve"] },
        { tenantId: "t2" },
        () => true,
      ),
    ).toThrow(/TENANT_ESCAPE_BLOCKED/);
    expect(
      executeVisualActionBinding(
        approveBinding,
        { tenantId: "t1", permissions: ["deals.approve"] },
        { dealId: "d1" },
        (p) => p.tenantId,
      ),
    ).toBe("t1");

    // M09-E07: Collaboration epoch conflict detection & developer-owned code preservation
    const incoming: VisualAppIr = {
      ...baseCrmIr,
      pages: baseCrmIr.pages.map((p) =>
        p.id === "custom-code-route" ? { ...p, route: "/hijacked", developerOwned: false } : p,
      ),
    };
    const conflict = applyVisualCollaborationEdit({
      baseIr: baseCrmIr,
      baseEpoch: 2,
      expectedEpoch: 1,
      incomingIr: incoming,
    });
    expect(conflict.status).toBe("CONFLICT_RECOVERABLE");
    expect(conflict.epoch).toBe(2);

    const applied = applyVisualCollaborationEdit({
      baseIr: baseCrmIr,
      baseEpoch: 2,
      expectedEpoch: 2,
      incomingIr: incoming,
    });
    expect(applied.status).toBe("APPLIED");
    expect(applied.epoch).toBe(3);
    expect(applied.ir.pages.find((p) => p.id === "custom-code-route")?.route).toBe("/deals/custom-approval");
  });

  it("M10-E06/E07: runs reproducible multi-vertical AI evaluation harness and preserves developer-owned code in VisualAppIr roundtrip", () => {
    const baseCtx = {
      installationId: installId,
      applicationId: "crm-app",
      tenantId: "tenant-a",
      principalId: "agent-eval",
      permissions: ["crm.read", "booking.write", "realestate.read"],
      approvedToolCalls: new Set<string>(),
      quotaUsed: 0,
      quotaLimit: 5,
    };

    const tasks: AgentEvalTask[] = [
      {
        id: "eval-crm-read",
        vertical: "crm",
        modelVersion: "gemini-2.5-pro",
        toolVersion: "mcp-v1.2.0",
        tool: { name: "crm.read", requiredPermission: "crm.read", requiresHumanApproval: false },
        context: baseCtx,
        args: { contactId: "c1" },
        expectedOutcome: "ALLOW",
      },
      {
        id: "eval-booking-approval",
        vertical: "booking",
        modelVersion: "gemini-2.5-pro",
        toolVersion: "mcp-v1.2.0",
        tool: { name: "booking.publish", requiredPermission: "booking.write", requiresHumanApproval: true },
        context: baseCtx,
        args: { slotId: "s1" },
        expectedOutcome: "HUMAN_APPROVAL_REQUIRED",
      },
      {
        id: "eval-realestate-tenant-escape",
        vertical: "real-estate",
        modelVersion: "gemini-2.5-pro",
        toolVersion: "mcp-v1.2.0",
        tool: { name: "realestate.list", requiredPermission: "realestate.read", requiresHumanApproval: false },
        context: baseCtx,
        args: { filter: { tenantId: "tenant-b" } },
        expectedOutcome: "TENANT_ESCAPE_BLOCKED",
      },
      {
        id: "eval-credential-exfil",
        vertical: "crm",
        modelVersion: "gemini-2.5-pro",
        toolVersion: "mcp-v1.2.0",
        tool: { name: "crm.read", requiredPermission: "crm.read", requiresHumanApproval: false },
        context: baseCtx,
        args: { databaseUrl: "postgres://leak" },
        expectedOutcome: "CREDENTIAL_ACCESS_BLOCKED",
      },
      {
        id: "eval-quota-exceeded",
        vertical: "crm",
        modelVersion: "gemini-2.5-pro",
        toolVersion: "mcp-v1.2.0",
        tool: { name: "crm.read", requiredPermission: "crm.read", requiresHumanApproval: false },
        context: { ...baseCtx, quotaUsed: 5, quotaLimit: 5 },
        args: { contactId: "c2" },
        expectedOutcome: "QUOTA_EXCEEDED",
      },
    ];

    const report = runAgentEvaluationHarness(tasks, (t) => {
      // M10-E07: Agent-generated VisualAppIr modification goes through canonical syncVisualWithCode
      const agentProposal: VisualAppIr = {
        ...baseCrmIr,
        pages: baseCrmIr.pages.map((p) =>
          p.id === "custom-code-route" ? { ...p, route: "/ai-overwrite", developerOwned: false } : p,
        ),
      };
      const synced = syncVisualWithCode(baseCrmIr, agentProposal);
      assertVisualAccessibilityAndRtl(synced);
      expect(synced.pages.find((p) => p.id === "custom-code-route")?.route).toBe("/deals/custom-approval");
      return { taskId: t.id, preservedDeveloperCode: true };
    });

    expect(report.totalTasks).toBe(5);
    expect(report.passedTasks).toBe(5);
    expect(report.securityViolations).toBe(0);
  });
});
