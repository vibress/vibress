import { FastifyInstance } from "fastify";
import {
  ForgotPasswordRequestSchema,
  LoginRequestSchema,
  ResetPasswordRequestSchema,
} from "@vibress/api-contracts";
import { authService, usersService } from "../services";
import {
  requireStaffSession,
  validateOrigin,
  COOKIE_NAME,
} from "../middleware/auth";
import { getConfig } from "@vibress/config";
import { AuthDomainError } from "@vibress/auth";
import {
  getDb,
  publicationMemberships,
  publications,
  runInTransaction,
  userInvitations,
  passwordResetTokens,
  users,
} from "@vibress/database";
import { and, eq, isNull } from "drizzle-orm";
import crypto from "node:crypto";
import { hashToken, hashPassword, dummyVerifyPassword } from "@vibress/security";
import { normalizeEmail } from "@vibress/users";
import { staffAuthMailer } from "../mailer/staff-auth-mailer";
import { rateLimitConfig } from "../constants/rate-limits";
import {
  checkAccountThrottle,
  recordAccountFailure,
  resetAccountThrottle,
  AccountThrottleUnavailableError,
} from "../helpers/account-throttle";

class InvitationAcceptanceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "InvitationAcceptanceError";
  }
}

class PasswordResetError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PasswordResetError";
  }
}

export async function authRoutes(fastify: FastifyInstance) {
  // Login
  fastify.post("/login", {
    config: {
      rateLimit: {
        max: getConfig().isProduction ? 5 : 1000,
        timeWindow: "1 minute",
      },
    },
    preHandler: [validateOrigin],
    handler: async (req, reply) => {
      const parseResult = LoginRequestSchema.safeParse(req.body);
      if (!parseResult.success) {
        return reply.status(400).send({
          errors: [
            {
              code: "VALIDATION_ERROR",
              message:
                parseResult.error.issues[0]?.message ||
                "Invalid login request payload",
              requestId: req.id,
            },
          ],
        });
      }

      const { email, password } = parseResult.data;
      const normalizedEmail = normalizeEmail(email);
      const ipAddress = req.ip;
      const userAgent = req.headers["user-agent"] || null;

      try {
        const throttleCheck = await checkAccountThrottle(
          "staff_login",
          normalizedEmail,
          { clientIp: ipAddress, failClosed: true },
        );
        if (!throttleCheck.allowed) {
          reply.header("Retry-After", throttleCheck.retryAfterSeconds);
          return reply.status(429).send({
            errors: [
              {
                code: "TOO_MANY_REQUESTS",
                message: "Too many failed attempts. Please try again later.",
                requestId: req.id,
              },
            ],
          });
        }
      } catch (err: unknown) {
        if (err instanceof AccountThrottleUnavailableError) {
          return reply.status(503).send({
            errors: [
              {
                code: "SERVICE_UNAVAILABLE",
                message:
                  "Authentication service temporarily unavailable. Please try again later.",
                requestId: req.id,
              },
            ],
          });
        }
        throw err;
      }

      try {
        const result = await authService.loginStaff(email, password, {
          ipAddress,
          userAgent,
          requestId: req.id,
        });

        await resetAccountThrottle("staff_login", normalizedEmail, {
          clientIp: ipAddress,
        });

        const isProduction = getConfig().isProduction;
        reply.setCookie(COOKIE_NAME, result.sessionToken, {
          path: "/",
          httpOnly: true,
          secure: isProduction,
          sameSite: "lax",
          maxAge: 7 * 24 * 60 * 60, // 7 days in seconds
        });

        return reply.status(200).send({
          user: {
            id: result.user.id,
            email: result.user.email,
            name: result.user.name,
            slug: result.user.slug ?? null,
            status: result.user.status,
            roles: result.roles,
            permissions: result.permissions,
          },
        });
      } catch (err: unknown) {
        if (
          err instanceof AuthDomainError &&
          err.code === "INVALID_CREDENTIALS"
        ) {
          await recordAccountFailure("staff_login", normalizedEmail, {
            clientIp: ipAddress,
          });
          return reply.status(401).send({
            errors: [
              {
                code: "INVALID_CREDENTIALS",
                message: "Invalid credentials",
                requestId: req.id,
              },
            ],
          });
        }
        throw err;
      }
    },
  });

  // Logout
  fastify.post("/logout", {
    preHandler: [validateOrigin],
    handler: async (req, reply) => {
      const cookieToken = req.cookies[COOKIE_NAME];
      if (cookieToken) {
        await authService.logoutStaff(cookieToken, {
          ipAddress: req.ip,
          userAgent: req.headers["user-agent"] || null,
          requestId: req.id,
        });
      }

      reply.clearCookie(COOKIE_NAME, { path: "/" });
      return reply.status(200).send({ success: true });
    },
  });

  // Get current user details
  fastify.get("/me", {
    preHandler: [requireStaffSession],
    handler: async (req, reply) => {
      return reply.status(200).send({
        user: {
          id: req.user!.id,
          email: req.user!.email,
          name: req.user!.name,
          slug: req.user!.slug ?? null,
          status: req.user!.status,
          roles: req.roles || [],
          permissions: req.permissions || [],
        },
      });
    },
  });

  // Accept Staff Invitation (AUTH-01)
  fastify.post("/invitation/accept", {
    config: rateLimitConfig(5),
    preHandler: [validateOrigin],
    handler: async (req, reply) => {
      const body = req.body as
        | { token?: string; password?: string; name?: string }
        | undefined;
      if (!body || !body.token || !body.password) {
        return reply.status(400).send({
          errors: [
            {
              code: "VALIDATION_ERROR",
              message: "Token and password are required",
              requestId: req.id,
            },
          ],
        });
      }

      if (body.password.length < 8) {
        return reply.status(400).send({
          errors: [
            {
              code: "WEAK_PASSWORD",
              message: "Password must be at least 8 characters long",
              requestId: req.id,
            },
          ],
        });
      }

      const tokenHash = hashToken(body.token);
      const invitationPassword = body.password;
      const invitationName = body.name;

      try {
        await runInTransaction(async () => {
          const db = getDb();
          const invitations = await db
            .select()
            .from(userInvitations)
            .where(eq(userInvitations.tokenHash, tokenHash))
            .limit(1)
            .for("update");

          if (invitations.length === 0) {
            throw new InvitationAcceptanceError(
              "INVALID_OR_EXPIRED_TOKEN",
              "Invitation token is invalid or does not exist",
            );
          }

          const invitation = invitations[0]!;

          if (
            invitation.status === "accepted" ||
            invitation.acceptedAt !== null
          ) {
            throw new InvitationAcceptanceError(
              "TOKEN_ALREADY_USED",
              "This invitation token has already been accepted",
            );
          }

          if (invitation.status === "revoked") {
            throw new InvitationAcceptanceError(
              "INVITATION_REVOKED",
              "This invitation has been revoked by an administrator",
            );
          }

          if (new Date(invitation.expiresAt).getTime() < Date.now()) {
            throw new InvitationAcceptanceError(
              "TOKEN_EXPIRED",
              "This invitation token has expired",
            );
          }

          const targetPublications = await db
            .select({ id: publications.id })
            .from(publications)
            .where(eq(publications.id, invitation.publicationId))
            .limit(1);
          if (targetPublications.length === 0) {
            throw new InvitationAcceptanceError(
              "INVITATION_PUBLICATION_UNAVAILABLE",
              "The publication for this invitation is no longer available",
            );
          }

          const newPasswordHash = await hashPassword(invitationPassword);
          const now = new Date();

          await db
            .update(users)
            .set({
              passwordHash: newPasswordHash,
              status: "active",
              ...(invitationName ? { name: invitationName.trim() } : {}),
              updatedAt: now,
            })
            .where(eq(users.id, invitation.userId));

          await db
            .insert(publicationMemberships)
            .values({
              id: crypto.randomUUID(),
              publicationId: invitation.publicationId,
              userId: invitation.userId,
              role: invitation.publicationRole,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [
                publicationMemberships.publicationId,
                publicationMemberships.userId,
              ],
              set: {
                role: invitation.publicationRole,
                updatedAt: now,
              },
            });

          await db
            .update(userInvitations)
            .set({
              status: "accepted",
              acceptedAt: now,
              updatedAt: now,
            })
            .where(eq(userInvitations.id, invitation.id));
        });
      } catch (err: unknown) {
        if (err instanceof InvitationAcceptanceError) {
          return reply.status(400).send({
            errors: [
              {
                code: err.code,
                message: err.message,
                requestId: req.id,
              },
            ],
          });
        }
        throw err;
      }

      return reply.status(200).send({
        success: true,
        message: "Invitation accepted successfully. You can now log in.",
      });
    },
  });

  // Forgot Password Request (AUTH-02)
  fastify.post("/forgot-password", {
    config: {
      rateLimit: {
        max: getConfig().isProduction ? 5 : 1000,
        timeWindow: "1 minute",
      },
    },
    preHandler: [validateOrigin],
    handler: async (req, reply) => {
      const parsedEmail = ForgotPasswordRequestSchema.safeParse(req.body);
      if (!parsedEmail.success) {
        return reply.status(400).send({
          errors: [
            {
              code: "VALIDATION_ERROR",
              message: "Email is required",
              requestId: req.id,
            },
          ],
        });
      }

      const email = normalizeEmail(parsedEmail.data.email);
      const user = await usersService.findByEmail(email);

      // Enumeration resistance: if user doesn't exist or is disabled, execute dummy timing and return generic success
      if (!user || user.status === "disabled" || user.deletedAt) {
        await dummyVerifyPassword();
        return reply.status(200).send({
          success: true,
          message: "If that email address is registered, password reset instructions have been sent.",
        });
      }

      const rawToken = crypto.randomBytes(32).toString("hex");
      const tokenHash = hashToken(rawToken);
      const tokenId = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15m TTL

      // Coordinate issuance with redemption using the same per-account lock.
      // An issuance racing with a password reset is ordered before or after it.
      await runInTransaction(async () => {
        const tx = getDb();
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, user.id))
          .limit(1)
          .for("update");
        await tx.insert(passwordResetTokens).values({
          id: tokenId,
          userId: user.id,
          tokenHash,
          expiresAt,
          createdAt: new Date(),
        });
      });

      const config = getConfig();
      const adminOrigin =
        config.cors.staffAllowedOrigins?.[0] ||
        `http://localhost:${config.ports.admin}`;
      const resetUrl = `${adminOrigin}/reset-password?token=${rawToken}`;

      await staffAuthMailer.sendPasswordReset({
        to: email,
        name: user.name,
        resetUrl,
        expiresInMinutes: 15,
      });

      return reply.status(200).send({
        success: true,
        message: "If that email address is registered, password reset instructions have been sent.",
      });
    },
  });

  // Reset Password Execution (AUTH-02)
  // Token guessing is infeasible (256-bit tokens), but unthrottled submissions
  // still invite abuse; limit acceptance per client IP like forgot-password.
  fastify.post("/reset-password", {
    config: {
      rateLimit: {
        max: getConfig().isProduction ? 5 : 1000,
        timeWindow: "1 minute",
      },
    },
    preHandler: [validateOrigin],
    handler: async (req, reply) => {
      const candidate = req.body as
        | { token?: unknown; password?: unknown }
        | undefined;
      if (
        !candidate ||
        typeof candidate.token !== "string" ||
        !candidate.token ||
        typeof candidate.password !== "string" ||
        !candidate.password
      ) {
        return reply.status(400).send({
          errors: [
            {
              code: "VALIDATION_ERROR",
              message: "Token and new password are required",
              requestId: req.id,
            },
          ],
        });
      }

      if (candidate.password.length < 8) {
        return reply.status(400).send({
          errors: [
            {
              code: "WEAK_PASSWORD",
              message: "Password must be at least 8 characters long",
              requestId: req.id,
            },
          ],
        });
      }

      const parsedReset = ResetPasswordRequestSchema.safeParse(candidate);
      if (!parsedReset.success) {
        return reply.status(400).send({
          errors: [{
            code: "VALIDATION_ERROR",
            message: "Invalid password reset request",
            requestId: req.id,
          }],
        });
      }

      const tokenHash = hashToken(parsedReset.data.token);
      const newPassword = parsedReset.data.password;
      try {
        await runInTransaction(async () => {
          const db = getDb();
          const initial = await db
            .select({ userId: passwordResetTokens.userId })
            .from(passwordResetTokens)
            .where(eq(passwordResetTokens.tokenHash, tokenHash))
            .limit(1);

          if (!initial[0]) {
            throw new PasswordResetError(
              "INVALID_OR_EXPIRED_TOKEN",
              "Password reset token is invalid or does not exist",
            );
          }

          // Serialize resets of DIFFERENT tokens for the same user, not just
          // simultaneous uses of one token. Both locks are transaction-scoped.
          const account = await db
            .select({ id: users.id })
            .from(users)
            .where(eq(users.id, initial[0].userId))
            .limit(1)
            .for("update");
          if (!account[0]) {
            throw new PasswordResetError(
              "INVALID_OR_EXPIRED_TOKEN",
              "Password reset token is invalid or does not exist",
            );
          }

          const tokens = await db
            .select()
            .from(passwordResetTokens)
            .where(eq(passwordResetTokens.tokenHash, tokenHash))
            .limit(1)
            .for("update");
          const tokenRow = tokens[0];
          if (!tokenRow) {
            throw new PasswordResetError(
              "INVALID_OR_EXPIRED_TOKEN",
              "Password reset token is invalid or does not exist",
            );
          }
          if (tokenRow.usedAt !== null) {
            throw new PasswordResetError(
              "TOKEN_ALREADY_USED",
              "This password reset token has already been used",
            );
          }
          if (new Date(tokenRow.expiresAt).getTime() < Date.now()) {
            throw new PasswordResetError(
              "TOKEN_EXPIRED",
              "This password reset token has expired",
            );
          }

          const newPasswordHash = await hashPassword(newPassword);
          const now = new Date();
          await db
            .update(users)
            .set({ passwordHash: newPasswordHash, updatedAt: now })
            .where(eq(users.id, tokenRow.userId));

          // Invalidate all outstanding tokens, including those from earlier
          // recovery emails. Their old hashes remain for single-use auditing.
          await db
            .update(passwordResetTokens)
            .set({ usedAt: now })
            .where(
              and(
                eq(passwordResetTokens.userId, tokenRow.userId),
                isNull(passwordResetTokens.usedAt),
              ),
            );

          // Repositories use getDb() and join the SAME transaction, so session
          // revocation and audit are rolled back on any failure.
          await authService.revokeAllUserSessions(tokenRow.userId);
        });
      } catch (err: unknown) {
        if (err instanceof PasswordResetError) {
          return reply.status(400).send({
            errors: [{
              code: err.code,
              message: err.message,
              requestId: req.id,
            }],
          });
        }
        throw err;
      }

      return reply.status(200).send({
        success: true,
        message: "Password has been reset successfully. All active sessions have been invalidated.",
      });
    },
  });
}
