import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { buildApp } from "../main";
import { FastifyInstance } from "fastify";
import {
  DrizzleMemberRepository,
  DrizzleMemberAuthTokenRepository,
  DrizzleMemberSessionRepository,
  MemberAuthService,
} from "@vibress/members";
import { normalizeMemberEmail } from "@vibress/members";
import type { PluginApiRoute, PluginApiScope } from "@vibress/plugin-sdk";
import { MEMBER_COOKIE_NAME } from "../middleware/member-auth";
import { pluginsService, workspaceService } from "../services";
import { getDb, plugins, pluginPublicationStates } from "@vibress/database";
import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";

class CaptureMailer {
  sent: Array<{ to: string; magicLinkUrl: string }> = [];
  async sendMagicLink(input: any): Promise<void> {
    this.sent.push({ to: input.to, magicLinkUrl: input.magicLinkUrl });
  }
}

describe("Batch 8 — Member API Integration & Security", () => {
  let app: FastifyInstance;
  let mailer: CaptureMailer;
  let authService: MemberAuthService;
  let memberRepo: DrizzleMemberRepository;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();

    memberRepo = new DrizzleMemberRepository();
    mailer = new CaptureMailer();
    authService = new MemberAuthService(
      memberRepo,
      new DrizzleMemberAuthTokenRepository(),
      new DrizzleMemberSessionRepository(),
      mailer,
      () => true,
    );
  });

  afterAll(async () => {
    await app.close();
  });

  it("member auth request returns generic enumeration-safe response", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/members/v1/auth/request",
      payload: { email: `enum-${Date.now()}@example.com` },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.message).toContain("sign-in link");
  });

  it("does not reveal member existence via response shape", async () => {
    const unknown = await app.inject({
      method: "POST",
      url: "/api/members/v1/auth/request",
      payload: { email: `nobody-${Date.now()}@example.com` },
    });
    const knownEmail = `known-${Date.now()}@example.com`;
    await authService.requestAuthLink(knownEmail);
    const known = await app.inject({
      method: "POST",
      url: "/api/members/v1/auth/request",
      payload: { email: knownEmail },
    });
    expect(unknown.body).toBe(known.body);
  });

  it("raw auth token never stored in database (hash only)", async () => {
    const email = `hash-${Date.now()}@example.com`;
    await authService.requestAuthLink(email);
    const rawToken =
      mailer.sent[mailer.sent.length - 1]!.magicLinkUrl.split("token=")[1]!;
    const { getDbPool } = await import("@vibress/database");
    const pool = getDbPool();
    const res = await pool.query(
      "select count(*)::int as c from member_auth_tokens where token_hash = $1",
      [rawToken],
    );
    expect(res.rows[0].c).toBe(0); // raw token never matches the hash column
  });

  it("member endpoint requires member session (staff cookie rejected)", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/members/v1/me",
      headers: { cookie: "vibress_session=fake-staff-token" },
    });
    expect(res.statusCode).toBe(401);
    expect(JSON.parse(res.body).errors[0].code).toBe("MEMBER_AUTH_REQUIRED");
  });

  it("keeps session probes private and isolated to each member cookie", async () => {
    const createSession = async (email: string) => {
      await authService.requestAuthLink(email);
      const rawToken = new URL(
        mailer.sent[mailer.sent.length - 1]!.magicLinkUrl,
      ).searchParams.get("token")!;
      return authService.verifyAndCreateSession(rawToken);
    };
    const first = await createSession(`session-a-${Date.now()}@example.com`);
    const second = await createSession(`session-b-${Date.now()}@example.com`);
    const url = "/api/members/v1/session";
    const firstCookie = `${MEMBER_COOKIE_NAME}=${first.sessionToken}`;
    const secondCookie = `${MEMBER_COOKIE_NAME}=${second.sessionToken}`;

    const firstResponse = await app.inject({
      method: "GET",
      url,
      headers: { cookie: firstCookie },
    });
    const secondResponse = await app.inject({
      method: "GET",
      url,
      headers: { cookie: secondCookie },
    });
    const anonymousResponse = await app.inject({ method: "GET", url });
    const repeatedFirstResponse = await app.inject({
      method: "GET",
      url,
      headers: { cookie: firstCookie },
    });

    for (const response of [
      firstResponse,
      secondResponse,
      anonymousResponse,
      repeatedFirstResponse,
    ]) {
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("private, no-store");
    }
    expect(firstResponse.json()).toMatchObject({
      authenticated: true,
      member: { id: first.member.id },
    });
    expect(secondResponse.json()).toMatchObject({
      authenticated: true,
      member: { id: second.member.id },
    });
    expect(anonymousResponse.json()).toEqual({
      authenticated: false,
      member: null,
    });
    expect(repeatedFirstResponse.json()).toMatchObject({
      authenticated: true,
      member: { id: first.member.id },
    });
  });

  it("admin member endpoint requires staff session (member cookie rejected)", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/admin/v1/members",
      headers: { cookie: "vibress_member_session=fake-member-token" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("creates member and verifies magic link end-to-end", async () => {
    const email = `it-${Date.now()}@example.com`;
    await authService.requestAuthLink(email);
    const rawToken =
      mailer.sent[mailer.sent.length - 1]!.magicLinkUrl.split("token=")[1]!;
    const { member, sessionToken } =
      await authService.verifyAndCreateSession(rawToken);
    expect(member.emailNormalized).toBe(normalizeMemberEmail(email));
    expect(member.emailVerifiedAt).not.toBeNull();

    // Session resolves
    const resolved = await authService.resolveSession(sessionToken);
    expect(resolved?.id).toBe(member.id);

    // Token single-use
    await expect(
      authService.verifyAndCreateSession(rawToken),
    ).rejects.toThrow();
  });

  it("does not create a session from a cross-site GET to the verify endpoint", async () => {
    const email = `get-csrf-${Date.now()}@example.com`;
    await authService.requestAuthLink(email);
    const rawToken = new URL(
      mailer.sent[mailer.sent.length - 1]!.magicLinkUrl,
    ).searchParams.get("token")!;

    const getRes = await app.inject({
      method: "GET",
      url: `/api/members/v1/auth/verify?token=${encodeURIComponent(rawToken)}`,
      headers: { origin: "https://evil.example" },
    });
    expect(getRes.statusCode).toBe(404);
    expect(getRes.headers["set-cookie"]).toBeUndefined();

    // The token was not consumed by the rejected GET.
    const postRes = await app.inject({
      method: "POST",
      url: "/api/members/v1/auth/verify",
      payload: { token: rawToken },
    });
    expect(postRes.statusCode).toBe(200);
    expect(postRes.headers["set-cookie"]).toBeDefined();
  });

  it("extension member API rejects a member from another publication before plugin execution", async () => {
    const email = `ext-member-${Date.now()}@example.com`;
    await authService.requestAuthLink(email);
    const token = mailer.sent[mailer.sent.length - 1]!.magicLinkUrl.split("token=")[1]!;
    const { member, sessionToken } = await authService.verifyAndCreateSession(token);
    expect(member.publicationId).toBe("pub_default");
    const cookie = `${MEMBER_COOKIE_NAME}=${sessionToken}`;

    const handle = vi.fn(async (_input: unknown, scope: PluginApiScope) => ({
      publication: scope.publicationId,
      principal: scope.principal.kind,
      storageExposed: Boolean(scope.storage),
    }));
    const route: PluginApiRoute = {
      id: "courses", audience: "member", method: "GET",
      response: { fields: { publication: "string", principal: "string", storageExposed: "boolean" } },
      handle,
    };
    const resolvePlugin = vi.spyOn(pluginsService, "resolveExtensionApiModule")
      .mockResolvedValue({ activate: async () => undefined, routes: [route] });
    const prepared = vi.spyOn(pluginsService, "prepareExtensionApiExecution")
      .mockResolvedValue(true);
    const resolvePublication = vi.spyOn(workspaceService, "resolvePublicPublicationContext");
    const url = "/api/members/v1/extensions/independent-courses/v1/courses";
    try {
      // Simulate a legitimate second publication selected by the host;
      // the authenticated member belongs to pub_default, not pub-other.
      resolvePublication.mockResolvedValue({
        publicationId: "pub-other", workspaceId: "ws-other",
        actorType: "public", isSystemOperation: false,
      });
      const wrongPublication = await app.inject({
        method: "GET", url, headers: { cookie },
      });
      expect(wrongPublication.statusCode).toBe(404);
      expect(resolvePlugin).not.toHaveBeenCalled();
      expect(handle).not.toHaveBeenCalled();

      resolvePublication.mockResolvedValue({
        publicationId: "pub_default", workspaceId: "ws_default",
        actorType: "public", isSystemOperation: false,
      });
      const valid = await app.inject({
        method: "GET", url, headers: { cookie },
      });
      expect(valid.statusCode).toBe(200);
      expect(valid.json()).toEqual({
        publication: "pub_default", principal: "member", storageExposed: false,
      });
      expect(resolvePlugin).toHaveBeenCalledWith(
        "independent-courses", "pub_default", "extension.routes.member",
      );
      expect(handle).toHaveBeenCalledTimes(1);
      expect(prepared).toHaveBeenCalledTimes(1);
    } finally {
      prepared.mockRestore();
      resolvePublication.mockRestore();
      resolvePlugin.mockRestore();
    }
  });

  it("supplies self-only member bridge to a verified member on an enabled publication", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const manifestId = "ext204-" + suffix;
    const pluginId = "plugin-ext204-" + suffix;
    const email = "member-bridge-" + suffix + "@example.test";
    await authService.requestAuthLink(email);
    const token = mailer.sent[mailer.sent.length - 1]!.magicLinkUrl.split("token=")[1]!;
    const { member, sessionToken } = await authService.verifyAndCreateSession(token);
    const db = getDb();
    await db.insert(plugins).values({
      id: pluginId, manifestId, name: "Member Bridge", version: "1.0.0",
      vibressApiVersion: "1.0.0", entrypoint: "index.mjs", status: "active",
      capabilities: ["extension.members.self.read", "extension.entitlements.plan.read"],
    });
    await db.insert(pluginPublicationStates).values({
      pluginId, publicationId: "pub_default", enabled: true,
    });
    const route: PluginApiRoute = {
      id: "membership", audience: "member", method: "GET",
      response: { fields: {
        bound: "boolean", own: "boolean", paid: "boolean",
      } },
      handle: async (_input, scope) => ({
        bound: Boolean(scope.memberAccess),
        own: (await scope.memberAccess?.getSelf())?.id === member.id,
        paid: await scope.memberAccess?.hasActivePlan("nonexistent-plan") ?? false,
      }),
    };
    const resolvePlugin = vi.spyOn(pluginsService, "resolveExtensionApiModule")
      .mockResolvedValue({ activate: async () => undefined, routes: [route] });
    const prepared = vi.spyOn(pluginsService, "prepareExtensionApiExecution")
      .mockResolvedValue(true);
    const admission = vi.spyOn(pluginsService, "resolveExtensionMemberBinding")
      .mockResolvedValue({ pluginId, publicationId: "pub_default" });
    const resolvePublication = vi.spyOn(workspaceService, "resolvePublicPublicationContext")
      .mockResolvedValue({
        publicationId: "pub_default", workspaceId: "ws_default",
        actorType: "public", isSystemOperation: false,
      });
    const url = "/api/members/v1/extensions/" + manifestId + "/v1/membership";
    try {
      const unauthenticated = await app.inject({ method: "GET", url });
      expect(unauthenticated.statusCode).toBe(401);
      expect(admission).not.toHaveBeenCalled();
      const authorized = await app.inject({
        method: "GET", url, headers: {
          cookie: `${MEMBER_COOKIE_NAME}=${sessionToken}`,
        },
      });
      expect(authorized.statusCode).toBe(200);
      expect(authorized.json()).toEqual({
        bound: true, own: true, paid: false,
      });
      expect(admission).toHaveBeenCalledWith(manifestId, "pub_default");
      await db.update(pluginPublicationStates).set({ enabled: false })
        .where(eq(pluginPublicationStates.pluginId, pluginId));
      const unavailable = await app.inject({
        method: "GET", url, headers: {
          cookie: `${MEMBER_COOKIE_NAME}=${sessionToken}`,
        },
      });
      expect(unavailable.statusCode).toBe(503);
      expect(JSON.stringify(unavailable.json())).not.toContain(email);
    } finally {
      resolvePublication.mockRestore();
      admission.mockRestore();
      prepared.mockRestore();
      resolvePlugin.mockRestore();
      await db.delete(pluginPublicationStates).where(eq(pluginPublicationStates.pluginId, pluginId));
      await db.delete(plugins).where(eq(plugins.id, pluginId));
    }
  });

  it("unique normalized email enforced at database level", async () => {
    const email = `uniq-${Date.now()}@example.com`;
    await authService.requestAuthLink(email);
    // Direct DB insert of duplicate normalized email must fail
    const { getDbPool } = await import("@vibress/database");
    const pool = getDbPool();
    await expect(
      pool.query(
        `insert into members (id, email, email_normalized, status) values ($1, $2, $3, 'active')`,
        [`dup-${Date.now()}`, email.toUpperCase(), normalizeMemberEmail(email)],
      ),
    ).rejects.toThrow();
  });
});
