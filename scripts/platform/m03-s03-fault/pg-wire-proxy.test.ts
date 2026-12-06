import { afterEach, describe, expect, it } from "vitest";
import { startStatementAckFaultProxy } from "./pg-wire-proxy";

const originalDatabaseUrl = process.env.DATABASE_URL;
const originalUpstreamPort = process.env.M03_FAULT_UPSTREAM_PORT;

afterEach(() => {
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  if (originalUpstreamPort === undefined)
    delete process.env.M03_FAULT_UPSTREAM_PORT;
  else process.env.M03_FAULT_UPSTREAM_PORT = originalUpstreamPort;
});

describe("PostgreSQL fault proxy target validation", () => {
  it("requires an explicit upstream port before opening a listener", async () => {
    process.env.DATABASE_URL =
      "postgresql://vibress:vibress@127.0.0.1:5434/vibress";
    delete process.env.M03_FAULT_UPSTREAM_PORT;

    await expect(startStatementAckFaultProxy("COMMIT", "DROP")).rejects.toThrow(
      "PG_PROXY_UPSTREAM",
    );
  });

  it("rejects a proxy port that differs from the loopback database URL", async () => {
    process.env.DATABASE_URL =
      "postgresql://vibress:vibress@127.0.0.1:5434/vibress";
    process.env.M03_FAULT_UPSTREAM_PORT = "5433";

    await expect(startStatementAckFaultProxy("COMMIT", "DROP")).rejects.toThrow(
      "PG_PROXY_UPSTREAM",
    );
  });

  it("rejects non-loopback database targets before opening a listener", async () => {
    process.env.DATABASE_URL = "postgresql://vibress:vibress@db:5434/vibress";
    process.env.M03_FAULT_UPSTREAM_PORT = "5434";

    await expect(startStatementAckFaultProxy("COMMIT", "DROP")).rejects.toThrow(
      "PG_PROXY_UPSTREAM",
    );
  });

  it("opens a loopback proxy for an explicit matching disposable target", async () => {
    process.env.DATABASE_URL =
      "postgresql://vibress:vibress@127.0.0.1:5434/vibress";
    process.env.M03_FAULT_UPSTREAM_PORT = "5434";
    const proxy = await startStatementAckFaultProxy("COMMIT", "DROP");

    try {
      expect(proxy.port).toBeGreaterThan(0);
    } finally {
      await proxy.close();
    }
  });
});
