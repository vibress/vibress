import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, getDb, mediaAssets, mediaUploadIntents, runInTransaction, storageConfigurations, users } from "@vibress/database";
import { DrizzleAuditRepository } from "@vibress/audit";
import { describe, expect, it, vi } from "vitest";
import { DrizzleMediaRepository, MediaService, MediaUploadJournal, validateAndDetectFile } from "../../packages/domains/media/src";
import { DrizzleStorageRepository, StorageService } from "../../packages/domains/storage/src";
import { LocalStorageProvider, StorageRegistry } from "../../packages/storage-core/src";

const endpoint = process.env.VIBRESS_TEST_STORAGE_ENDPOINT;
const bucket = process.env.VIBRESS_TEST_STORAGE_BUCKET_A;
const accessKeyId = process.env.VIBRESS_TEST_STORAGE_ACCESS_KEY;
const secretAccessKey = process.env.VIBRESS_TEST_STORAGE_SECRET_KEY;

describe.skipIf(!endpoint)("Durable media journal (real PostgreSQL and S3)", () => {
  it("reconciles rollback, uncertain commit, concurrent retry, pinned routing and owned cleanup", async () => {
    if (!bucket || !accessKeyId || !secretAccessKey) throw new Error("Incomplete disposable storage fixture");
    const home = await mkdtemp(join(tmpdir(), "vibress-media-durability-"));
    const db = getDb();
    const [owner] = await db.select({ id: users.id }).from(users).where(eq(users.email, "owner@example.com"));
    if (!owner) throw new Error("Disposable fixture must seed an owner");
    const actor = owner.id;
    const bytes = Buffer.from("%PDF-1.7\nVibress media-intent fixture\n");
    const filename = `${randomUUID()}.pdf`;
    const validated = validateAndDetectFile({ filename, mimeType: "application/pdf", buffer: bytes });
    const assets = new DrizzleMediaRepository();
    const audit = new DrizzleAuditRepository();
    const makeRegistry = () => {
      const registry = new StorageRegistry();
      registry.register(new LocalStorageProvider({ storageRoot: join(home, "media"), tempDir: join(home, "temp") }));
      return registry;
    };
    const registry = makeRegistry();
    const one = new StorageService(new DrizzleStorageRepository(), audit, registry);
    const two = new StorageService(new DrizzleStorageRepository(), audit, makeRegistry());
    const s3 = await one.createConfiguration({ name: `journal-${filename}`, providerType: "minio", bucket, endpoint,
      forcePathStyle: true, credentials: { accessKeyId, secretAccessKey } }, actor);
    const data = { validated, bytes, publicationId: "pub_default", actorId: actor };
    const intents = () => db.select().from(mediaUploadIntents).where(eq(mediaUploadIntents.name, filename));
    const provider = await two.resolveAssetProvider(s3.id);
    if (!provider?.verifyObject) throw new Error("Verification-capable S3 provider is required");
    const recovery = new MediaUploadJournal(assets, two, audit);
    const media = new MediaService(assets, registry, audit, undefined, two, recovery);
    try {
      await one.activateConfiguration(s3.id, actor);
      const fencedAudit = new DrizzleAuditRepository();
      vi.spyOn(fencedAudit, "record").mockRejectedValueOnce(new Error("abort SQL transaction after catalog insert"));
      const beforeCommit = new MediaUploadJournal(assets, one, fencedAudit);
      const pendingInput = { ...data, idempotencyKey: randomUUID() };
      await expect(beforeCommit.upload(pendingInput)).rejects.toThrow("abort SQL transaction after catalog insert");
      const [pending] = await intents();
      expect(pending).toMatchObject({ state: "pending", storageConfigurationId: s3.id });
      expect(pending?.configurationRevision).toBeInstanceOf(Date);
      expect(await assets.findById(pending!.id)).toBeNull();
      expect(await media.canStreamLocalMedia(pending!.storageKey, data.publicationId)).toBe(false);
      expect(await provider.verifyObject(pending!.storageKey, bytes.length)).toMatchObject({ sha256: validated.checksum });

      // A restarted worker must use the persisted bucket even after rollback.
      await two.activateLocal(actor);
      const [a, b] = await Promise.all([recovery.upload(pendingInput), new MediaUploadJournal(assets, two, audit).upload(pendingInput)]);
      expect([a.id, b.id]).toEqual([pending!.id, pending!.id]);
      expect(a.storageProvider).toBe(s3.id);
      await expect(recovery.upload({ ...pendingInput, validated: { ...validated, displayName: "changed" } })).rejects
        .toMatchObject({ code: "MEDIA_IDEMPOTENCY_CONFLICT" });
      expect(await assets.findById(pending!.id, "outside_publication")).toBeNull();

      // Real commit; the caller observes a transport failure instead of its
      // successful acknowledgement. A fresh instance must not undo or duplicate it.
      await two.activateConfiguration(s3.id, actor);
      const lostResponse: typeof runInTransaction = async (work) => {
        await runInTransaction(work);
        throw new Error("simulated lost COMMIT acknowledgement");
      };
      const committedInput = { ...data, idempotencyKey: randomUUID() };
      await expect(new MediaUploadJournal(assets, one, audit, lostResponse).upload(committedInput))
        .rejects.toThrow("simulated lost COMMIT acknowledgement");
      const committed = (await intents()).find((x) => x.id !== a.id);
      expect(committed?.state).toBe("published");
      expect((await recovery.upload(committedInput)).id).toBe(committed?.id);
      expect(await provider.verifyObject(committed!.storageKey, bytes.length)).toMatchObject({ sha256: validated.checksum });

      // Failed commit plus an expired reservation is cleaned under its claim.
      // No published or in-flight pending object can enter the cleanup query.
      vi.spyOn(fencedAudit, "record").mockRejectedValueOnce(new Error("abort again"));
      await expect(beforeCommit.upload({ ...data, idempotencyKey: randomUUID() })).rejects.toThrow("abort again");
      const orphan = (await intents()).find((x) => x.state === "pending");
      expect(orphan).toBeDefined();

      // Recovery after provider outage: if the provider is unreachable, recoverOne()
      // fails without deleting bytes and defers nextAttemptAt; once restored, it publishes.
      const outageService = new StorageService(new DrizzleStorageRepository(), audit, makeRegistry());
      vi.spyOn(outageService, "resolveAssetProvider").mockRejectedValueOnce(new Error("simulated S3 outage"));
      await expect(new MediaUploadJournal(assets, outageService, audit).recoverOne()).rejects.toThrow("simulated S3 outage");
      const [deferred] = await db.select().from(mediaUploadIntents).where(eq(mediaUploadIntents.id, orphan!.id));
      expect(deferred?.state).toBe("pending");
      expect(deferred!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 30_000);
      expect(await provider.verifyObject(orphan!.storageKey, bytes.length)).toMatchObject({ sha256: validated.checksum });

      // Process termination before persistence: a brand-new worker instance with no shared memory
      // recovers the pending intent once nextAttemptAt is due.
      await db.update(mediaUploadIntents).set({ nextAttemptAt: new Date(0) }).where(eq(mediaUploadIntents.id, orphan!.id));
      const freshRecovery = new MediaUploadJournal(new DrizzleMediaRepository(), new StorageService(new DrizzleStorageRepository(), audit, makeRegistry()), audit);
      expect(await freshRecovery.recoverOne()).toBe(true);
      const [recoveredOrphan] = await db.select().from(mediaUploadIntents).where(eq(mediaUploadIntents.id, orphan!.id));
      expect(recoveredOrphan?.state).toBe("published");
      expect(await assets.findById(orphan!.id, data.publicationId)).not.toBeNull();

      // Expired unreferenced reservation is cleaned under its claim, while published objects stay intact.
      vi.spyOn(fencedAudit, "record").mockRejectedValueOnce(new Error("abort for expiry"));
      await expect(beforeCommit.upload({ ...data, idempotencyKey: randomUUID() })).rejects.toThrow("abort for expiry");
      const expiredOrphan = (await intents()).find((x) => x.state === "pending");
      expect(expiredOrphan).toBeDefined();
      await db.update(mediaUploadIntents).set({ expiresAt: new Date(0) }).where(eq(mediaUploadIntents.id, expiredOrphan!.id));
      expect(await Promise.all([recovery.recoverOne(), new MediaUploadJournal(assets, one, audit).recoverOne()])).toContain(true);
      expect(await provider.verifyObject(expiredOrphan!.storageKey, bytes.length)).toBeNull();
      expect(await media.canStreamLocalMedia(expiredOrphan!.storageKey, data.publicationId)).toBe(false);
      expect((await intents()).find((x) => x.id === expiredOrphan?.id)?.state).toBe("expired");
      expect(await provider.verifyObject(a.storageKey, bytes.length)).toMatchObject({ sha256: validated.checksum });
      expect(await provider.verifyObject(orphan!.storageKey, bytes.length)).toMatchObject({ sha256: validated.checksum });

      // Concurrent activation and upload: activating a second bucket while an upload is in flight
      // must not reroute or drop the reserved upload, and must not break reading existing media.
      const s3B = await one.createConfiguration({ name: `journal-b-${filename}`, providerType: "minio",
        bucket: process.env.VIBRESS_TEST_STORAGE_BUCKET_B!, endpoint, forcePathStyle: true,
        credentials: { accessKeyId, secretAccessKey } }, actor);
      try {
        const raceKey = randomUUID();
        vi.spyOn(fencedAudit, "record").mockRejectedValueOnce(new Error("abort before activation"));
        await expect(beforeCommit.upload({ ...data, idempotencyKey: raceKey })).rejects.toThrow("abort before activation");
        const inFlight = (await intents()).find((x) => x.state === "pending");
        expect(inFlight?.storageConfigurationId).toBe(s3.id);
        await one.activateConfiguration(s3B.id, actor);
        const completedInFlight = await recovery.upload({ ...data, idempotencyKey: raceKey });
        expect(completedInFlight.storageProvider).toBe(s3.id);
        expect(await two.resolveAssetProvider(a.storageProvider)).not.toBeNull();
        expect(await media.getMediaUrl(a)).toContain(a.storageKey);
        expect(await provider.verifyObject(a.storageKey, bytes.length)).toMatchObject({ sha256: validated.checksum });
      } finally {
        await one.activateLocal(actor);
        await db.delete(mediaUploadIntents).where(eq(mediaUploadIntents.storageConfigurationId, s3B.id));
        await db.delete(storageConfigurations).where(eq(storageConfigurations.id, s3B.id));
      }
    } finally {
      await one.activateLocal(actor);
      for (const intent of await intents()) {
        await provider.delete(intent.storageKey);
        await db.delete(mediaAssets).where(and(eq(mediaAssets.id, intent.id), eq(mediaAssets.publicationId, intent.publicationId)));
        await db.delete(mediaUploadIntents).where(eq(mediaUploadIntents.id, intent.id));
      }
      await db.delete(storageConfigurations).where(eq(storageConfigurations.id, s3.id));
      await rm(home, { recursive: true, force: true });
    }
  }, 60_000);
});
