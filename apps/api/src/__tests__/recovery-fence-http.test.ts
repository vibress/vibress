import { describe, expect, it } from "vitest";
import { buildApp } from "../main";
import { createStaticRecoveryFence } from "@vibress/security";

describe("API recovery fence enforcement", () => {
  it("returns 503 on readiness and blocks mutating requests when fenced, while keeping /health/live 200", async () => {
    const app = buildApp({
      recoveryFence: createStaticRecoveryFence(
        false,
        "PROTOCOL_RECOVERY_PENDING",
        "RECOVERY_PENDING",
      ),
    });

    try {
      const liveRes = await app.inject({ method: "GET", url: "/health/live" });
      expect(liveRes.statusCode).toBe(200);

      const readyRes = await app.inject({ method: "GET", url: "/health/ready" });
      expect(readyRes.statusCode).toBe(503);
      expect(readyRes.json()).toMatchObject({
        status: "not_ready",
        checks: {
          recoveryFence: "PROTOCOL_RECOVERY_PENDING",
        },
      });

      const writeRes = await app.inject({
        method: "POST",
        url: "/api/public/v1/analytics/events",
        payload: { event: "post.view" },
      });
      expect(writeRes.statusCode).toBe(503);
      expect(writeRes.json()).toMatchObject({
        errors: [{ code: "RECOVERY_FENCED" }],
      });
    } finally {
      await app.close();
    }
  });
});
