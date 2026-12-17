import { spawn } from "node:child_process";
import { createServer, type Socket } from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { assertDisposableTestDatabaseEndpoint } from "../disposable-database-preflight";

const workflowDatabaseUrl =
  "postgresql://vibress:vibress@127.0.0.1:5433/vibress";
const hostedLinux = {
  DATABASE_URL: workflowDatabaseUrl,
  GITHUB_ACTIONS: "true",
  CI: "true",
  RUNNER_OS: "Linux",
  RUNNER_ENVIRONMENT: "github-hosted",
};

function clearLocalAndRunnerOverrides(env: NodeJS.ProcessEnv): void {
  for (const key of [
    "VIBRESS_TEST_DATABASE_URL",
    "VIBRESS_TEST_LOCAL_DISPOSABLE_CONFIRMATION",
    "VIBRESS_DISPOSABLE_ONLY",
    "STUDIO_ISOLATED_TESTS",
    "M03_LOCAL_FIXTURE",
    "M03_PHYSICAL_COMPONENT",
    "GITHUB_ACTIONS",
    "CI",
    "RUNNER_OS",
    "RUNNER_ENVIRONMENT",
  ])
    delete env[key];
}

describe("disposable test database preflight", () => {
  it("accepts only the explicitly configured GitHub-hosted Linux fixture", () => {
    expect(assertDisposableTestDatabaseEndpoint(hostedLinux).toString()).toBe(
      workflowDatabaseUrl,
    );
  });

  it("rejects a developer default even when DATABASE_URL is present", () => {
    expect(() =>
      assertDisposableTestDatabaseEndpoint({
        DATABASE_URL: workflowDatabaseUrl,
        VIBRESS_TEST_DATABASE_URL: workflowDatabaseUrl,
      }),
    ).toThrow("TEST_DATABASE_PREFLIGHT");
  });

  it("requires an explicit local disposable endpoint and confirmation", () => {
    const url = "postgresql://vibress:vibress@127.0.0.1:5434/vibress";
    const env = {
      DATABASE_URL: url,
      VIBRESS_TEST_DATABASE_URL: url,
      VIBRESS_TEST_LOCAL_DISPOSABLE_CONFIRMATION:
        "I_CONFIRM_DISPOSABLE_LOCAL_DATABASE",
    };
    expect(assertDisposableTestDatabaseEndpoint(env).toString()).toBe(url);
    expect(() =>
      assertDisposableTestDatabaseEndpoint({
        ...env,
        DATABASE_URL: workflowDatabaseUrl,
      }),
    ).toThrow("TEST_DATABASE_PREFLIGHT");
  });

  it("rejects an unsafe endpoint before any database connection is attempted", async () => {
    let connectionAttempts = 0;
    const sockets = new Set<Socket>();
    const sentinel = createServer((socket) => {
      connectionAttempts += 1;
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.destroy();
    });
    const port = await new Promise<number>((resolve, reject) => {
      sentinel.once("error", reject);
      sentinel.listen(0, "127.0.0.1", () => {
        const address = sentinel.address();
        if (!address || typeof address === "string") {
          reject(new Error("The loopback sentinel did not bind a TCP port"));
          return;
        }
        resolve(address.port);
      });
    });

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      DATABASE_URL: `postgresql://probe:probe@127.0.0.1:${port}/vibress`,
      VIBRESS_PREFLIGHT_CHILD_PROBE: "1",
    };
    clearLocalAndRunnerOverrides(childEnv);
    const vitestCli = path.resolve(
      process.cwd(),
      "node_modules/vitest/vitest.mjs",
    );
    let output = "";

    try {
      const child = spawn(
        process.execPath,
        [
          vitestCli,
          "run",
          "--config",
          path.resolve(process.cwd(), "vitest.config.ts"),
          path.resolve(
            process.cwd(),
            "tests/unit/disposable-database-preflight.test.ts",
          ),
          "-t",
          "preflight probe must never execute",
        ],
        {
          cwd: process.cwd(),
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      child.stdout?.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        output += chunk.toString();
      });

      const result = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve, reject) => {
        const timeout = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("The isolated preflight subprocess timed out"));
        }, 30_000);
        child.once("error", (error) => {
          clearTimeout(timeout);
          reject(error);
        });
        child.once("close", (code, signal) => {
          clearTimeout(timeout);
          resolve({ code, signal });
        });
      });

      expect(result.code).not.toBe(0);
      expect(output).toContain("TEST_DATABASE_PREFLIGHT");
      expect(output).not.toContain("preflight probe must never execute");
      expect(connectionAttempts).toBe(0);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        sentinel.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }, 40_000);

  it("exposes a child-only probe that the rejected configuration cannot reach", () => {
    if (process.env.VIBRESS_PREFLIGHT_CHILD_PROBE === "1") {
      throw new Error("preflight probe must never execute");
    }
  });
});
