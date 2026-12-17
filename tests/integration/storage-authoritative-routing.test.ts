import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DrizzleAuditRepository } from "@vibress/audit";
import { getDb, getDbPool, eq, storageConfigurations, uploadSessions, users } from "@vibress/database";
import { DrizzleStorageRepository, StorageService } from "../../packages/domains/storage/src";
import { LocalStorageProvider, StorageRegistry, storageInstallationId } from "../../packages/storage-core/src";

const endpoint = process.env.VIBRESS_TEST_STORAGE_ENDPOINT;
const bucketA = process.env.VIBRESS_TEST_STORAGE_BUCKET_A;
const bucketB = process.env.VIBRESS_TEST_STORAGE_BUCKET_B;
const accessKeyId = process.env.VIBRESS_TEST_STORAGE_ACCESS_KEY;
const secretAccessKey = process.env.VIBRESS_TEST_STORAGE_SECRET_KEY;
const fixtureSupplied = [endpoint, bucketA, bucketB, accessKeyId, secretAccessKey].some(Boolean);
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// Use a disposable DB with no active storage configuration and two empty test
// buckets. Each service has its own registry and cache, sharing only the DB.
describe.skipIf(!fixtureSupplied)("PostgreSQL + S3 authoritative storage routing", () => {
  it("routes after commit, binds presigned/multipart uploads, and rolls back without relocating data", async () => {
    if (!endpoint || !bucketA || !bucketB || bucketA === bucketB || !accessKeyId || !secretAccessKey) {
      throw new Error("Supply the complete disposable two-bucket storage fixture");
    }
    const home = await mkdtemp(join(tmpdir(), "vibress-storage-routing-"));
    const fixture = randomUUID();
    const bytes = Buffer.from("Vibress byte-identity fixture\n");
    const publicationId = "pub_default";
    const repo = new DrizzleStorageRepository();
    const db = getDb();
    const [owner] = await db.select({ id: users.id }).from(users).where(eq(users.email, "owner@example.com"));
    if (!owner) throw new Error("Disposable fixture must seed an owner");
    const actor = owner.id;
    const makeService = () => {
      const registry = new StorageRegistry();
      registry.register(new LocalStorageProvider({ storageRoot: join(home, "media"), tempDir: join(home, "temp") }));
      return new StorageService(new DrizzleStorageRepository(), new DrizzleAuditRepository(), registry);
    };
    const first = makeService();
    const second = makeService();
    const ids: string[] = [];
    const sessionIds: string[] = [];
    const objects: Array<{ id: string; key: string }> = [];
    const addS3 = async (bucket: string, secret = secretAccessKey) => {
      const c = await first.createConfiguration({ name: `${fixture}-${ids.length}`, providerType: "minio", endpoint,
        bucket, forcePathStyle: true, credentials: { accessKeyId, secretAccessKey: secret } }, actor);
      ids.push(c.id);
      return c;
    };
    const write = (service: StorageService) => service.withActiveProvider(async (provider, id) => {
      const key = `media/${fixture}/${randomUUID()}.txt`;
      const object = await provider.put({ key, body: bytes, contentType: "text/plain" });
      if (id) objects.push({ id, key: object.key });
      return { id, name: provider.name, key: object.key };
    });
    try {
      expect(await first.getActiveConfiguration()).toBeNull();
      const old = await write(second);
      expect(old.name).toBe("local");
      const a = await addS3(bucketA);
      const b = await addS3(bucketB);
      const invalid = await addS3(bucketA, "invalid-fixture-credential");
      await first.activateConfiguration(a.id, actor);
      // No registry update or restart on `second`.
      const routed = await Promise.all([write(first), write(second)]);
      expect(routed.map((entry) => entry.id)).toEqual([a.id, a.id]);
      await expect(first.activateConfiguration(invalid.id, actor)).rejects.toThrow();
      expect((await second.getActiveConfiguration())?.id).toBe(a.id);
      const uploads = await second.withActiveProvider(async (provider, id, revision) => {
        if (!id || !revision || !provider.createSignedUploadUrl || !provider.createMultipartUpload) throw new Error("S3 capabilities missing");
        const common = { actorId: actor, publicationId, storageConfigurationId: id, configurationRevision: revision,
          installationId: storageInstallationId(), originalFilename: "object.txt",
          declaredMime: "text/plain", expectedSize: bytes.length, assetType: "file" as const };
        const directKey = `media/.upload-staging/${fixture}/direct.txt`;
        const partKey = `media/${fixture}/multipart.txt`;
        const direct = await provider.createSignedUploadUrl({
          key: directKey, contentType: "text/plain", contentLength: bytes.length, expiresInSeconds: 180, ifAbsent: true,
        });
        const multipart = await provider.createMultipartUpload({ key: partKey, contentType: "text/plain" });
        const directSession = await repo.createUploadSession({ ...common, storageKey: directKey, expiresAt: direct.expiresAt });
        const partSession = await repo.createUploadSession({ ...common, storageKey: partKey, expiresAt: direct.expiresAt,
          multipartUploadId: multipart.uploadId });
        sessionIds.push(directSession.id, partSession.id);
        objects.push({ id, key: directKey }, { id, key: partKey });
        return { direct, directSession, partSession, multipart };
      });
      // Hold an in-flight write at its publication point. Prove the
      // exclusive activation really queued behind it using PG's lock table.
      let enter: () => void = () => {};
      let finish: () => void = () => {};
      const entered = new Promise<void>((resolve) => { enter = resolve; });
      const release = new Promise<void>((resolve) => { finish = resolve; });
      const inflight = second.withActiveProvider(async (provider, id) => {
        enter();
        await release;
        expect(id).toBe(a.id);
        const key = `media/${fixture}/inflight.txt`;
        await provider.put({ key, body: bytes, contentType: "text/plain" });
        objects.push({ id: a.id, key });
      });
      void inflight.catch(() => enter());
      await entered;
      const activation = first.activateConfiguration(b.id, actor);
      // Attach rejection handling before polling, and await the original
      // promises both on success and assertion failure.
      void activation.catch(() => {});
      try {
        await expect.poll(async () => {
          const { rows: [lock] } = await getDbPool().query<{ waiting: boolean }>(`
            SELECT EXISTS (SELECT FROM pg_locks WHERE locktype = 'advisory'
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
              AND classid = 1929389 AND objid = 1 AND NOT granted) AS waiting
          `);
          return lock?.waiting;
        }).toBe(true);
      } finally {
        finish();
        await Promise.all([inflight, activation]);
      }
      const next = await write(second);
      expect(next.id).toBe(b.id);
      await expect(second.updateConfiguration(a.id, { bucket: bucketB }, actor)).rejects.toMatchObject({ code: "STORAGE_PROVIDER_IN_USE" });
      await expect(second.deleteConfiguration(a.id, actor)).rejects.toMatchObject({ code: "STORAGE_PROVIDER_IN_USE" });
      const bound = await first.resolveSessionProvider(uploads.partSession, publicationId);
      expect(bound?.name).toBe(a.id);
      expect(await first.resolveSessionProvider(uploads.partSession, "different_publication")).toBeNull();
      expect(await first.resolveSessionProvider({ ...uploads.directSession, storageConfigurationId: null }, publicationId)).toBeNull();
      const directResponse = await fetch(uploads.direct.uploadUrl, { method: "PUT", body: bytes, headers: uploads.direct.headers });
      expect(directResponse.ok).toBe(true);
      const secondPut = await fetch(uploads.direct.uploadUrl, { method: "PUT", body: bytes, headers: uploads.direct.headers });
      expect(secondPut.status).toBe(412);
      if (!bound?.publishVerifiedUpload || !bound.verifyObject) throw new Error("No bound verified publication provider");
      const immutableKey = `media/${fixture}/direct.txt`;
      const staged = await bound.verifyObject(uploads.directSession.storageKey, bytes.length, 5);
      if (!staged?.etag) throw new Error("Staged object ETag missing");
      expect(staged.sample).toEqual(bytes.subarray(0, 5));
      const publish = { sourceKey: uploads.directSession.storageKey, key: immutableKey,
        etag: staged.etag, size: staged.size, sha256: staged.sha256, contentType: "application/octet-stream", uploadId: fixture };
      await bound.publishVerifiedUpload(publish);
      objects.push({ id: a.id, key: immutableKey });
      await expect(bound.publishVerifiedUpload(publish)).rejects.toThrow();
      expect(await bound.verifyObject(immutableKey, bytes.length, 5)).toMatchObject({
        sha256: hash(bytes), sample: bytes.subarray(0, 5), contentType: "application/octet-stream",
        metadata: { "vibress-upload-id": fixture },
      });
      if (!bound.getSignedPartUrl || !bound.completeMultipartUpload) throw new Error("No bound multipart provider");
      const part = await bound.getSignedPartUrl({ key: uploads.partSession.storageKey,
        uploadId: uploads.multipart.uploadId, partNumber: 1, expiresInSeconds: 180 });
      const uploadedPart = await fetch(part.url, { method: "PUT", body: bytes });
      expect(uploadedPart.ok).toBe(true);
      const etag = uploadedPart.headers.get("etag");
      if (!etag) throw new Error("Part ETag missing");
      await bound.completeMultipartUpload({ key: uploads.partSession.storageKey,
        uploadId: uploads.multipart.uploadId, parts: [{ partNumber: 1, etag }] });
      const activeB = await first.resolveAssetProvider(b.id);
      for (const { key } of objects.filter((object) => object.id === a.id)) {
        expect(await activeB?.headObject?.(key)).toBeNull();
        const stored = await bound.getObjectBuffer?.(key);
        expect(stored && hash(stored)).toBe(hash(bytes));
      }
      await first.activateLocal(actor);
      expect(await second.getActiveConfiguration()).toBeNull();
      expect((await write(second)).name).toBe("local");
      expect(hash(await readFile(join(home, "media", old.key)))).toBe(hash(bytes));
      expect(await bound.headObject?.(uploads.directSession.storageKey)).toMatchObject({ size: bytes.length });
    } finally {
      for (const object of objects) await (await first.resolveAssetProvider(object.id))?.delete(object.key);
      for (const id of sessionIds) await db.delete(uploadSessions).where(eq(uploadSessions.id, id));
      for (const id of ids) await db.delete(storageConfigurations).where(eq(storageConfigurations.id, id));
      await rm(home, { recursive: true, force: true });
    }
  }, 30000);
});
