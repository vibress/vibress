import {
  pgTable,
  text,
  timestamp,
  boolean,
  integer,
  jsonb,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./users";
import { publications } from "./publications";

export const storageConfigurations = pgTable(
  "storage_configurations",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    providerType: text("provider_type").notNull(),
    endpoint: text("endpoint"),
    region: text("region"),
    bucket: text("bucket"),
    publicBaseUrl: text("public_base_url"),
    forcePathStyle: boolean("force_path_style").notNull().default(false),
    encryptedCredentials: text("encrypted_credentials"),
    encryptionVersion: integer("encryption_version").notNull().default(1),
    isActive: boolean("is_active").notNull().default(false),
    createdBy: text("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => {
    return {
      providerTypeIdx: index("storage_configurations_provider_type_idx").on(
        table.providerType,
      ),
      isActiveIdx: index("storage_configurations_is_active_idx").on(
        table.isActive,
      ),
      singleActiveIdx: uniqueIndex("storage_configurations_single_active_idx")
        .on(table.isActive).where(sql`${table.isActive}`),
    };
  },
);

export const uploadSessions = pgTable(
  "upload_sessions",
  {
    id: text("id").primaryKey(),
    actorId: text("actor_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    publicationId: text("publication_id").references(() => publications.id),
    installationId: text("installation_id"),
    configurationRevision: timestamp("configuration_revision", { withTimezone: true }),
    multipartParts: jsonb("multipart_parts").$type<{ partNumber: number; etag: string }[]>(),
    storageConfigurationId: text("storage_configuration_id").references(
      () => storageConfigurations.id,
      { onDelete: "set null" },
    ),
    storageKey: text("storage_key").notNull(),
    originalFilename: text("original_filename").notNull(),
    declaredMime: text("declared_mime").notNull(),
    expectedSize: integer("expected_size").notNull(),
    assetType: text("asset_type").notNull(),
    state: text("state").notNull().default("pending"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    multipartUploadId: text("multipart_upload_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => {
    return {
      actorIdIdx: index("upload_sessions_actor_id_idx").on(table.actorId),
      storageKeyIdx: index("upload_sessions_storage_key_idx").on(
        table.storageKey,
      ),
      stateIdx: index("upload_sessions_state_idx").on(table.state),
      expiresAtIdx: index("upload_sessions_expires_at_idx").on(table.expiresAt),
    };
  },
);

export const mediaUploadIntents = pgTable("media_upload_intents", {
  id: text("id").primaryKey(),
  installationId: text("installation_id").notNull(),
  publicationId: text("publication_id").notNull().references(() => publications.id),
  actorId: text("actor_id").references(() => users.id, { onDelete: "set null" }),
  requestKey: text("request_key").unique(),
  storageConfigurationId: text("storage_configuration_id").references(() => storageConfigurations.id),
  configurationRevision: timestamp("configuration_revision", { withTimezone: true }),
  storageKey: text("storage_key").notNull().unique(),
  name: text("name").notNull(),
  displayName: text("display_name").notNull(),
  mimeType: text("mime_type").notNull(),
  extension: text("extension").notNull(),
  assetType: text("asset_type").$type<"image" | "video" | "audio" | "file">().notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  sha256: text("sha256").notNull(),
  width: integer("width"),
  height: integer("height"),
  state: text("state").$type<"pending" | "published" | "expired">().notNull().default("pending"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull().default(sql`now() + interval '24 hours'`),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  recoveryIdx: index("media_upload_intents_recovery_idx")
    .on(table.installationId, table.nextAttemptAt, table.id)
    .where(sql`${table.state} IN ('pending', 'expired')`),
}));

export type StorageConfigurationRow = typeof storageConfigurations.$inferSelect;
export type NewStorageConfigurationRow =
  typeof storageConfigurations.$inferInsert;
export type UploadSessionRow = typeof uploadSessions.$inferSelect;
export type NewUploadSessionRow = typeof uploadSessions.$inferInsert;
