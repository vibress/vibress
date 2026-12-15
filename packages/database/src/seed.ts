import { getDb, closeDbPool } from "./connection";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "./schema";
import {
  roles,
  permissions,
  rolePermissions,
  users,
  userRoles,
  products,
  plans,
  newsletters,
  publicationMemberships,
} from "./schema";
import { eq, sql } from "drizzle-orm";
import crypto from "node:crypto";
import { hashPassword } from "@vibress/security";

export const SYSTEM_ROLES = [
  {
    key: "owner",
    name: "Owner",
    description: "Site Owner with full administrative access",
    isSystem: true,
  },
  {
    key: "administrator",
    name: "Administrator",
    description: "System Administrator",
    isSystem: true,
  },
  {
    key: "editor",
    name: "Editor",
    description: "Content Editor",
    isSystem: true,
  },
  {
    key: "author",
    name: "Author",
    description: "Content Author",
    isSystem: true,
  },
  {
    key: "contributor",
    name: "Contributor",
    description: "Content Contributor",
    isSystem: true,
  },
];

export const SYSTEM_PERMISSIONS = [
  { key: "users.read", description: "Read staff users" },
  { key: "users.create", description: "Create staff users" },
  { key: "users.edit", description: "Edit staff users" },
  { key: "users.delete", description: "Delete staff users" },
  { key: "roles.read", description: "Read roles" },
  { key: "roles.create", description: "Create roles" },
  { key: "roles.edit", description: "Edit roles" },
  { key: "roles.delete", description: "Delete roles" },
  { key: "settings.read", description: "Read system settings" },
  { key: "settings.edit", description: "Edit system settings" },
  { key: "posts.read", description: "Read posts" },
  { key: "posts.create", description: "Create posts" },
  { key: "posts.edit", description: "Edit posts" },
  { key: "posts.delete", description: "Delete posts" },
  { key: "posts.publish", description: "Publish posts" },
  { key: "pages.read", description: "Read pages" },
  { key: "pages.create", description: "Create pages" },
  { key: "pages.edit", description: "Edit pages" },
  { key: "pages.delete", description: "Delete pages" },
  { key: "pages.publish", description: "Publish pages" },
  { key: "tags.read", description: "Read tags" },
  { key: "tags.create", description: "Create tags" },
  { key: "tags.edit", description: "Edit tags" },
  { key: "tags.delete", description: "Delete tags" },
  { key: "media.read", description: "Read media assets" },
  { key: "media.upload", description: "Upload media assets" },
  { key: "media.delete", description: "Delete media assets" },
  { key: "storage.read", description: "Read storage configuration" },
  { key: "storage.manage", description: "Manage storage providers" },
  { key: "themes.read", description: "Read installed themes" },
  { key: "themes.manage", description: "Manage and upload themes" },
  { key: "members.read", description: "Read reader members" },
  { key: "members.manage", description: "Manage reader members" },
  { key: "billing.read", description: "Read billing details" },
  { key: "billing.manage", description: "Manage billing configuration" },
  { key: "subscriptions.read", description: "Read subscription plans" },
  { key: "subscriptions.manage", description: "Manage subscription plans" },
  { key: "newsletters.read", description: "Read newsletter settings" },
  { key: "email.read", description: "Read email delivery logs" },
  { key: "email.manage", description: "Send broadcasts and manage templates" },
  { key: "comments.read", description: "Read comments" },
  { key: "comments.manage", description: "Manage comment settings" },
  { key: "comments.moderate", description: "Moderate comments" },
  { key: "recommendations.read", description: "Read recommended sites" },
  { key: "recommendations.manage", description: "Manage recommendations" },
  { key: "integrations.manage", description: "Manage webhooks and API keys" },
  { key: "api_keys.manage", description: "Manage staff machine keys" },
  { key: "webhooks.manage", description: "Manage webhook subscriptions" },
  { key: "plugins.read", description: "Read installed plugins" },
  { key: "plugins.manage", description: "Manage and upload plugins" },
  { key: "products.read", description: "Read product catalog" },
  { key: "plans.read", description: "Read access plans" },
  { key: "offers.read", description: "Read discounts and offers" },
  { key: "offers.manage", description: "Create and edit offers" },
  {
    key: "settings.read",
    description: "Read site and system settings (masked)",
  },
  { key: "settings.manage", description: "Update site and system settings" },
  { key: "audit.read", description: "Read audit log" },
  { key: "imports.manage", description: "Import data into Vibress" },
  { key: "exports.manage", description: "Export data from Vibress" },
  { key: "redirects.read", description: "Read redirect rules" },
  {
    key: "redirects.manage",
    description: "Create, edit, and manage redirects",
  },
  { key: "system.read", description: "Read system diagnostics" },
  { key: "analytics.read", description: "Read analytics dashboards" },
  { key: "system.manage", description: "Run maintenance operations" },
  { key: "translations.read", description: "Read translation status, matrix, and items" },
  { key: "translations.create", description: "Create translation drafts" },
  { key: "translations.edit", description: "Edit translation drafts and metadata" },
  { key: "translations.review", description: "Submit translations for review" },
  { key: "translations.approve", description: "Approve reviewed translations" },
  { key: "translations.publish", description: "Publish approved translations" },
  { key: "translations.manage", description: "Manage publication locales, AI translation, and bulk operations" },
];

export interface SeedOptions {
  /**
   * Skip creation of development staff users (owner@example.com etc.).
   * Defaults to true in production — development/demo accounts with known
   * credentials must NEVER be created on a production instance.
   */
  skipDevUsers?: boolean;
  /**
   * Optional Drizzle database session override (for example, testing
   * seed execution under a least-privilege non-owner runtime role).
   */
  db?: NodePgDatabase<typeof schema>;
}

async function ensureCommentModerationEventsImmutabilityTrigger(
  db: NodePgDatabase<typeof schema>,
): Promise<void> {
  // Migration 0027 installs the immutability function and trigger as the
  // migration/owner role. Non-owner runtime roles (e.g. vibress_app) lack
  // schema CREATE and table ownership privileges, so avoid DDL whenever the
  // migration-installed trigger is already present and enabled.
  const existing = await db.execute(sql`
    SELECT 1
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_proc p ON p.oid = t.tgfoid
    JOIN pg_namespace pn ON pn.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'comment_moderation_events'
      AND t.tgname = 'trg_immutable_comment_moderation_events'
      AND pn.nspname = 'public'
      AND p.proname = 'prevent_comment_moderation_events_mutation'
      AND NOT t.tgisinternal
      AND t.tgenabled IN ('O', 'A')
    LIMIT 1
  `);

  if (existing.rows.length > 0) {
    return;
  }

  await db.execute(sql`
    CREATE OR REPLACE FUNCTION prevent_comment_moderation_events_mutation()
    RETURNS TRIGGER AS $$
    BEGIN
      RAISE EXCEPTION 'comment_moderation_events is an immutable audit log. UPDATE and DELETE operations are prohibited at database engine level.';
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS trg_immutable_comment_moderation_events ON "comment_moderation_events";
    CREATE TRIGGER trg_immutable_comment_moderation_events
    BEFORE UPDATE OR DELETE ON "comment_moderation_events"
    FOR EACH ROW
    EXECUTE FUNCTION prevent_comment_moderation_events_mutation();
  `);
}

export const seedDatabase = async (options?: SeedOptions): Promise<void> => {
  const db = options?.db ?? getDb();
  const now = new Date();

  console.log("Seeding system roles...");
  for (const roleDef of SYSTEM_ROLES) {
    const existing = await db
      .select()
      .from(roles)
      .where(eq(roles.key, roleDef.key))
      .limit(1);
    let roleId: string;
    if (existing.length === 0) {
      roleId = crypto.randomUUID();
      await db.insert(roles).values({
        id: roleId,
        key: roleDef.key,
        name: roleDef.name,
        description: roleDef.description,
        isSystem: roleDef.isSystem,
        createdAt: now,
        updatedAt: now,
      });
    } else {
      roleId = existing[0]!.id;
      await db
        .update(roles)
        .set({
          name: roleDef.name,
          description: roleDef.description,
          isSystem: roleDef.isSystem,
          updatedAt: now,
        })
        .where(eq(roles.id, roleId));
    }
  }

  console.log("Seeding system permissions...");
  const permMap = new Map<string, string>();
  for (const permDef of SYSTEM_PERMISSIONS) {
    const existing = await db
      .select()
      .from(permissions)
      .where(eq(permissions.key, permDef.key))
      .limit(1);
    let permId: string;
    if (existing.length === 0) {
      permId = crypto.randomUUID();
      await db.insert(permissions).values({
        id: permId,
        key: permDef.key,
        description: permDef.description,
        createdAt: now,
        updatedAt: now,
      });
    } else {
      permId = existing[0]!.id;
      await db
        .update(permissions)
        .set({
          description: permDef.description,
          updatedAt: now,
        })
        .where(eq(permissions.id, permId));
    }
    permMap.set(permDef.key, permId);
  }

  // Assign permissions to system roles
  console.log("Assigning baseline permissions to system roles...");
  const ownerRoleRows = await db
    .select()
    .from(roles)
    .where(eq(roles.key, "owner"))
    .limit(1);
  const adminRoleRows = await db
    .select()
    .from(roles)
    .where(eq(roles.key, "administrator"))
    .limit(1);
  const editorRoleRows = await db
    .select()
    .from(roles)
    .where(eq(roles.key, "editor"))
    .limit(1);
  const authorRoleRows = await db
    .select()
    .from(roles)
    .where(eq(roles.key, "author"))
    .limit(1);
  const contributorRoleRows = await db
    .select()
    .from(roles)
    .where(eq(roles.key, "contributor"))
    .limit(1);

  const targetRoleIds = [
    ownerRoleRows[0]?.id,
    adminRoleRows[0]?.id,
    editorRoleRows[0]?.id,
    authorRoleRows[0]?.id,
    contributorRoleRows[0]?.id,
  ].filter(Boolean) as string[];

  // Explicit capability sets for system roles (SEC-01 Hardening)
  const AUTHOR_PERMISSIONS = new Set([
    "posts.read",
    "posts.create",
    "posts.edit",
    "posts.delete",
    "tags.read",
    "media.read",
    "media.upload",
    "comments.read",
    "translations.read",
    "translations.create",
    "translations.edit",
    "translations.review",
  ]);

  const CONTRIBUTOR_PERMISSIONS = new Set([
    "posts.read",
    "posts.create",
    "posts.edit",
    "tags.read",
    "media.read",
    "media.upload",
    "comments.read",
    "translations.read",
    "translations.create",
    "translations.edit",
  ]);

  // Permissions reserved for owner + administrator only.
  const ADMIN_ONLY_PERMISSIONS = new Set([
    "analytics.read",
    "translations.manage",
    "users.create",
    "users.edit",
    "users.delete",
    "roles.create",
    "roles.edit",
    "roles.delete",
    "settings.manage",
    "billing.manage",
    "subscriptions.manage",
    "integrations.manage",
    "api_keys.manage",
    "webhooks.manage",
    "plugins.manage",
    "themes.manage",
    "system.manage",
    "imports.manage",
    "exports.manage",
    "offers.manage",
  ]);

  for (const roleId of targetRoleIds) {
    const isEditor = roleId === editorRoleRows[0]?.id;
    const isAuthor = roleId === authorRoleRows[0]?.id;
    const isContributor = roleId === contributorRoleRows[0]?.id;

    for (const [permKey, permId] of Array.from(permMap.entries())) {
      if (isContributor && !CONTRIBUTOR_PERMISSIONS.has(permKey)) {
        continue;
      }
      if (isAuthor && !AUTHOR_PERMISSIONS.has(permKey)) {
        continue;
      }
      if (isEditor && ADMIN_ONLY_PERMISSIONS.has(permKey)) {
        continue;
      }

      await db
        .insert(rolePermissions)
        .values({
          roleId,
          permissionId: permId,
          createdAt: now,
        })
        .onConflictDoNothing();
    }
  }

  // Seed default dev users idempotently. Production must never receive
  // development/demo staff accounts with known credentials — gate the
  // default on NODE_ENV so a fresh production boot creates ZERO dev users.
  const skipDevUsers =
    options?.skipDevUsers ?? process.env.NODE_ENV === "production";
  if (!skipDevUsers) {
    console.log("Seeding default dev staff users...");
    const ownerRole = ownerRoleRows[0];
    const adminRole = adminRoleRows[0];
    const editorRole = editorRoleRows[0];
    const authorRole = authorRoleRows[0];

    if (ownerRole) {
      const devPassHash = await hashPassword("DevPassword123!");
      const ownerPassHash = await hashPassword("OwnerPass123!");

      const devUsers = [
        {
          email: "owner@vibress.local",
          name: "Owner",
          slug: "owner-local",
          roleId: ownerRole.id,
          publicationRole: "owner",
          hash: devPassHash,
        },
        {
          email: "owner@example.com",
          name: "Owner",
          slug: "owner-example",
          roleId: ownerRole.id,
          publicationRole: "owner",
          hash: ownerPassHash,
        },
        {
          email: "admin@vibress.local",
          name: "Admin",
          slug: "admin-local",
          roleId: adminRole?.id || ownerRole.id,
          publicationRole: "admin",
          hash: devPassHash,
        },
        {
          email: "admin@example.com",
          name: "Admin",
          slug: "admin-example",
          roleId: adminRole?.id || ownerRole.id,
          publicationRole: "admin",
          hash: devPassHash,
        },
        {
          email: "editor@vibress.local",
          name: "Editor",
          slug: "editor-local",
          roleId: editorRole?.id || ownerRole.id,
          publicationRole: "editor",
          hash: devPassHash,
        },
        {
          email: "author@vibress.local",
          name: "Author",
          slug: "author-local",
          roleId: authorRole?.id || ownerRole.id,
          publicationRole: "author",
          hash: devPassHash,
        },
      ];

      for (const devUser of devUsers) {
        const existingUser = await db
          .select()
          .from(users)
          .where(eq(users.email, devUser.email))
          .limit(1);
        let userId = existingUser[0]?.id;
        if (!userId) {
          userId = crypto.randomUUID();
          await db.insert(users).values({
            id: userId,
            email: devUser.email,
            name: devUser.name,
            slug: devUser.slug,
            passwordHash: devUser.hash,
            status: "active",
            createdAt: now,
            updatedAt: now,
          });
          await db
            .insert(userRoles)
            .values({
              userId,
              roleId: devUser.roleId,
              createdAt: now,
            })
            .onConflictDoNothing();
        }

        await db
          .insert(publicationMemberships)
          .values({
            id: crypto.randomUUID(),
            publicationId: "pub_default",
            userId,
            role: devUser.publicationRole,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing();
      }
    }
  }

  // 4. Seed baseline default product and plan if empty
  const existingProducts = await db.select().from(products).limit(1);
  if (existingProducts.length === 0) {
    const prodId = crypto.randomUUID();
    await db.insert(products).values({
      id: prodId,
      publicationId: "pub_default",
      key: "default-membership",
      name: "Default Membership",
      visibility: "public",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(plans).values({
      id: crypto.randomUUID(),
      publicationId: "pub_default",
      productId: prodId,
      key: "default-monthly",
      name: "Monthly Plan",
      amountMinor: 500,
      currency: "USD",
      billingInterval: "month",
      billingType: "recurring",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
  }

  // 5. Seed baseline default newsletter if empty
  const existingNewsletters = await db.select().from(newsletters).limit(1);
  if (existingNewsletters.length === 0) {
    await db.insert(newsletters).values({
      id: crypto.randomUUID(),
      publicationId: "pub_default",
      key: "default-newsletter",
      name: "Default Newsletter",
      senderName: "Vibress",
      senderEmail: "news@vibress.local",
      status: "active",
      createdAt: now,
      updatedAt: now,
    });
  }

  // 6. Ensure audit log immutability trigger exists (no DDL when migration 0027 already installed it)
  await ensureCommentModerationEventsImmutabilityTrigger(db);

  if (!skipDevUsers) {
    const { seedFixturePost } = await import("./seed-fixture-post");
    await seedFixturePost();
  }

  console.log("Database seeding complete.");
};

const isCliExecution = () => {
  // Key only on the entrypoint path. `require.main === module` is true for
  // every esbuild CJS bundle whose entry transitively imports this module
  // (the bundle itself is main), which made bundled servers auto-seed and
  // exit. Supported invocations are `tsx src/seed.ts` and `node seed.js`.
  if (process.argv[1]) {
    const script = process.argv[1];
    if (script.endsWith("seed.ts") || script.endsWith("seed.js") || script.endsWith("seed.mjs") || script.endsWith("seed.cjs")) {
      return true;
    }
  }
  return false;
};

if (isCliExecution()) {
  seedDatabase()
    .then(() => closeDbPool())
    .catch(async (err) => {
      console.error("Seeding failed:", err);
      await closeDbPool();
      process.exit(1);
    });
}
