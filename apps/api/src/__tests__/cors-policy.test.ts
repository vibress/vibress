import cors from "@fastify/cors";
import { loadConfig } from "@vibress/config";
import Fastify from "fastify";
import { describe, expect, it } from "vitest";

const allowedOrigin = "https://admin.example.com";
const deniedOrigin = "https://untrusted.example.com";
const env = {
  SITE_URL: "https://www.example.com",
  ADMIN_ORIGIN: allowedOrigin,
  PORTAL_ORIGIN: "https://portal.example.com",
  CORS_ORIGINS: allowedOrigin,
  VIBRESS_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  NEWSLETTER_UNSUBSCRIBE_SECRET: "fixture-newsletter-secret-nonproduction",
  VIBRESS_SETUP_TOKEN: "fixture-setup-token-cors-policy-2026",
};

describe.each(["development", "production"] as const)(
  "configured CORS policy (%s)",
  (NODE_ENV) => {
    it("allows configured credentialed requests and does not grant cross-origin access to untrusted origins", async () => {
      const config = loadConfig({ ...env, NODE_ENV });
      const app = Fastify();

      // Match the API's CORS registration without starting unrelated services.
      app.register(cors, { origin: config.cors.origin, credentials: true });
      app.get("/probe", async () => ({ ok: true }));

      try {
        const allowedGet = await app.inject({
          method: "GET",
          url: "/probe",
          headers: { origin: allowedOrigin },
        });
        expect(allowedGet.statusCode).toBe(200);
        expect(allowedGet.headers["access-control-allow-origin"]).toBe(allowedOrigin);
        expect(allowedGet.headers["access-control-allow-credentials"]).toBe("true");

        const allowedPreflight = await app.inject({
          method: "OPTIONS",
          url: "/probe",
          headers: {
            origin: allowedOrigin,
            "access-control-request-method": "GET",
          },
        });
        expect(allowedPreflight.statusCode).toBe(204);
        expect(allowedPreflight.headers["access-control-allow-origin"]).toBe(allowedOrigin);
        expect(allowedPreflight.headers["access-control-allow-credentials"]).toBe("true");

        const deniedGet = await app.inject({
          method: "GET",
          url: "/probe",
          headers: { origin: deniedOrigin },
        });
        expect(deniedGet.headers["access-control-allow-origin"]).toBeUndefined();

        const deniedPreflight = await app.inject({
          method: "OPTIONS",
          url: "/probe",
          headers: {
            origin: deniedOrigin,
            "access-control-request-method": "GET",
          },
        });
        expect(deniedPreflight.headers["access-control-allow-origin"]).toBeUndefined();
      } finally {
        await app.close();
      }
    });

    it("rejects wildcard CORS configuration", () => {
      expect(() =>
        loadConfig({ ...env, NODE_ENV, CORS_ORIGINS: allowedOrigin + ",*" }),
      ).toThrow(/CORS_ORIGINS/);
    });
  },
);
