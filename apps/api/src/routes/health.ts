import { FastifyInstance, FastifyReply } from "fastify";
import { getDbPool } from "@vibress/database";
import { getRedisClient } from "@vibress/cache";
import { getConfig } from "@vibress/config";
import {
  createRecoveryFenceFromEnv,
  type RecoveryFenceChecker,
} from "@vibress/security";

export interface HealthRoutesOptions {
  readonly recoveryFence?: RecoveryFenceChecker;
}

async function handleReadinessCheck(
  fastify: FastifyInstance,
  reply: FastifyReply,
  recoveryFence: RecoveryFenceChecker,
  logErrors: boolean,
) {
  let isDbReady = false;
  let isRedisReady = false;

  try {
    const pool = getDbPool();
    const res = await pool.query("SELECT 1");
    if (res.rowCount === 1) isDbReady = true;
  } catch (e) {
    if (logErrors) {
      fastify.log.error(e, "DB readiness check failed");
    }
  }

  try {
    const redis = getRedisClient();
    if (redis.status === "ready") isRedisReady = true;
  } catch (e) {
    if (logErrors) {
      fastify.log.error(e, "Redis readiness check failed");
    }
  }

  const fence = await recoveryFence.check();
  if (!isDbReady || !isRedisReady || !fence.writable) {
    return reply.status(503).send({
      status: "not_ready",
      checks: {
        database: isDbReady ? "up" : "down",
        redis: isRedisReady ? "up" : "down",
        recoveryFence: fence.writable ? "active" : fence.reason,
      },
    });
  }

  return {
    status: "ready",
    checks: {
      database: "up",
      redis: "up",
      recoveryFence: "active",
    },
  };
}

export async function healthRoutes(
  fastify: FastifyInstance,
  options: HealthRoutesOptions = {},
) {
  const recoveryFence = options.recoveryFence ?? createRecoveryFenceFromEnv();

  fastify.get("/health", async () => {
    const config = getConfig();
    return {
      status: "ok",
      version: config.system.version || process.env.VIBRESS_VERSION || "1.2.0",
      commit: process.env.GIT_SHA || "dev",
      environment: config.env,
    };
  });

  fastify.get("/api/health", async () => {
    const config = getConfig();
    return {
      status: "ok",
      version: config.system.version || process.env.VIBRESS_VERSION || "1.2.0",
      commit: process.env.GIT_SHA || "dev",
      environment: config.env,
    };
  });

  fastify.get("/health/live", async () => {
    return { status: "ok" };
  });

  fastify.get("/api/health/live", async () => {
    return { status: "ok" };
  });

  fastify.get("/health/ready", async (_request, reply) => {
    return handleReadinessCheck(fastify, reply, recoveryFence, true);
  });

  fastify.get("/api/health/ready", async (_request, reply) => {
    return handleReadinessCheck(fastify, reply, recoveryFence, false);
  });

  fastify.get("/api", async () => {
    const config = getConfig();
    return {
      name: "Vibress API",
      status: "ok",
      version: config.system.version || process.env.VIBRESS_VERSION || "1.2.0",
      commit: process.env.GIT_SHA || "dev",
    };
  });
}
