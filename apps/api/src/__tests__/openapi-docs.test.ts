import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { FastifyInstance } from "fastify";
import { buildApp } from "../main";

describe("Developer Platform OpenAPI 3.1 & Documentation Routes", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it("serves valid OpenAPI 3.1 schema specification on /api/docs/openapi.json", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/docs/openapi.json",
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("application/json");
    const schema = JSON.parse(res.body);
    expect(schema.openapi).toBe("3.1.0");
    expect(schema.info.title).toBe("Vibress Platform API");
    expect(schema.paths).toHaveProperty("/content/v1/posts");
    expect(schema.paths).toHaveProperty("/admin/v1/auth/login");
  });

  it("serves Swagger UI HTML documentation on /api/docs with self-hosted CSP-compliant assets", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/docs",
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body).toContain("Vibress Developer API Docs");
    expect(res.body).toContain("swagger-ui");
    expect(res.body).not.toContain("unpkg.com");
    expect(res.body).toContain('/api/docs/docs-ui.css');
    expect(res.body).toContain('/api/docs/docs-ui.js');
    // No inline <script> blocks that violate Helmet script-src 'self'
    expect(res.body).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    const csp = res.headers["content-security-policy"];
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("connect-src 'self'");

    const cssRes = await app.inject({ method: "GET", url: "/api/docs/docs-ui.css" });
    expect(cssRes.statusCode).toBe(200);
    expect(cssRes.headers["content-type"]).toContain("text/css");

    const jsRes = await app.inject({ method: "GET", url: "/api/docs/docs-ui.js" });
    expect(jsRes.statusCode).toBe(200);
    expect(jsRes.headers["content-type"]).toContain("application/javascript");
    expect(jsRes.body).toContain("/api/docs/openapi.json");
  });
});
