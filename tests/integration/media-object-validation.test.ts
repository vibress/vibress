import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, getDb, mediaAssets, storageConfigurations, uploadSessions, users } from "@vibress/database";
import { buildApp } from "../../apps/api/src/main";
import { storageService } from "../../apps/api/src/services";

const endpoint = process.env.VIBRESS_TEST_STORAGE_ENDPOINT;
const bucket = process.env.VIBRESS_TEST_STORAGE_BUCKET_A;
const accessKeyId = process.env.VIBRESS_TEST_STORAGE_ACCESS_KEY;
const secretAccessKey = process.env.VIBRESS_TEST_STORAGE_SECRET_KEY;

const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const VALID_PDF = Buffer.from("%PDF-1.7\nVibress object validation fixture\n");

describe.skipIf(!endpoint)("Media object validation & session binding (real PostgreSQL and S3)", () => {
  let app: ReturnType<typeof buildApp>;
  let ownerCookie = "";
  let editorCookie = "";
  let ownerId = "";
  let s3ConfigId = "";
  const createdSessionIds: string[] = [];
  const createdAssetIds: string[] = [];

  beforeAll(async () => {
    if (!bucket || !accessKeyId || !secretAccessKey) throw new Error("Incomplete disposable storage fixture");
    app = buildApp({ logger: false });
    await app.ready();

    const login = async (email: string, password: string) => {
      const res = await app.inject({ method: "POST", url: "/api/admin/v1/auth/login", payload: { email, password } });
      expect(res.statusCode).toBe(200);
      const cookie = ((res.headers["set-cookie"] as unknown as string) || "").split(";")[0] ?? "";
      return { cookie, userId: res.json().user.id as string };
    };
    const owner = await login("owner@example.com", "OwnerPass123!");
    ownerCookie = owner.cookie;
    ownerId = owner.userId;

    const [editorRow] = await getDb().select({ id: users.id }).from(users).where(eq(users.email, "editor@example.com"));
    if (editorRow) {
      editorCookie = (await login("editor@example.com", "EditorPass123!")).cookie;
    }

    const s3 = await storageService.createConfiguration({
      name: `validation-${randomUUID()}`,
      providerType: "minio",
      bucket,
      endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
    }, ownerId);
    s3ConfigId = s3.id;
    await storageService.activateConfiguration(s3ConfigId, ownerId);
  });

  afterAll(async () => {
    const db = getDb();
    await storageService.activateLocal(ownerId).catch(() => {});
    const provider = s3ConfigId ? await storageService.resolveAssetProvider(s3ConfigId).catch(() => null) : null;
    for (const id of createdAssetIds) {
      const [asset] = await db.select().from(mediaAssets).where(eq(mediaAssets.id, id));
      if (asset && provider) await provider.delete(asset.storageKey).catch(() => {});
      await db.delete(mediaAssets).where(eq(mediaAssets.id, id));
    }
    for (const id of createdSessionIds) {
      const [session] = await db.select().from(uploadSessions).where(eq(uploadSessions.id, id));
      if (session && provider) await provider.delete(session.storageKey).catch(() => {});
      await db.delete(uploadSessions).where(eq(uploadSessions.id, id));
    }
    if (s3ConfigId) await db.delete(storageConfigurations).where(eq(storageConfigurations.id, s3ConfigId));
    await app.close();
  });

  const headers = (cookie: string) => ({
    cookie,
    origin: "http://localhost:7777",
  });

  async function initiateDirect(body: Record<string, unknown>, cookie = ownerCookie, pubHeader?: string) {
    const res = await app.inject({
      method: "POST",
      url: "/api/admin/v1/media/uploads/direct/initiate",
      headers: { ...headers(cookie), ...(pubHeader ? { "x-publication-id": pubHeader } : {}) },
      payload: body,
    });
    if (res.statusCode === 201) createdSessionIds.push(res.json().uploadSessionId);
    return res;
  }

  it("rejects missing, size-mismatched, spoofed-MIME, expired, cross-owner, and cross-publication direct uploads", async () => {
    // 1. Missing object in storage -> 400
    const missingInit = await initiateDirect({
      originalFilename: "missing.png",
      declaredMime: "image/png",
      expectedSize: VALID_PNG.length,
      assetType: "image",
    });
    expect(missingInit.statusCode).toBe(201);
    const missingRes = await app.inject({
      method: "POST",
      url: "/api/admin/v1/media/uploads/direct/complete",
      headers: headers(ownerCookie),
      payload: { uploadSessionId: missingInit.json().uploadSessionId },
    });
    expect(missingRes.statusCode).toBe(400);

    // 2. Wrong actual size (smaller than expectedSize) -> 400
    const smallInit = await initiateDirect({
      originalFilename: "small.png",
      declaredMime: "image/png",
      expectedSize: VALID_PNG.length,
      assetType: "image",
    });
    expect(smallInit.statusCode).toBe(201);
    await fetch(smallInit.json().uploadUrl, {
      method: "PUT",
      body: VALID_PNG.subarray(0, 10),
      headers: smallInit.json().headers,
    });
    const smallRes = await app.inject({
      method: "POST",
      url: "/api/admin/v1/media/uploads/direct/complete",
      headers: headers(ownerCookie),
      payload: { uploadSessionId: smallInit.json().uploadSessionId },
    });
    expect(smallRes.statusCode).toBe(400);

    // 3. Spoofed MIME / unsafe content (HTML bytes claiming image/png) -> 400 MEDIA_MIME_MISMATCH or MEDIA_INVALID_FILE
    const spoofBytes = Buffer.from("<html><script>alert(1)</script></html>");
    const spoofInit = await initiateDirect({
      originalFilename: "spoof.png",
      declaredMime: "image/png",
      expectedSize: spoofBytes.length,
      assetType: "image",
    });
    expect(spoofInit.statusCode).toBe(201);
    await fetch(spoofInit.json().uploadUrl, {
      method: "PUT",
      body: spoofBytes,
      headers: spoofInit.json().headers,
    });
    const spoofRes = await app.inject({
      method: "POST",
      url: "/api/admin/v1/media/uploads/direct/complete",
      headers: headers(ownerCookie),
      payload: { uploadSessionId: spoofInit.json().uploadSessionId },
    });
    expect(spoofRes.statusCode).toBe(400);

    // 4. Cross-owner completion -> 403 FORBIDDEN
    if (editorCookie) {
      const crossOwnerRes = await app.inject({
        method: "POST",
        url: "/api/admin/v1/media/uploads/direct/complete",
        headers: headers(editorCookie),
        payload: { uploadSessionId: missingInit.json().uploadSessionId },
      });
      expect(crossOwnerRes.statusCode).toBe(403);
    }

    // 5. Cross-publication completion -> 403/409 rejected without publishing
    const crossPubId = missingInit.json().uploadSessionId as string;
    await getDb().update(uploadSessions).set({ publicationId: "pub_alpha" }).where(eq(uploadSessions.id, crossPubId));
    const crossPubRes = await app.inject({
      method: "POST",
      url: "/api/admin/v1/media/uploads/direct/complete",
      headers: headers(ownerCookie),
      payload: { uploadSessionId: crossPubId },
    });
    expect(crossPubRes.statusCode).toBe(409);
    await getDb().update(uploadSessions).set({ publicationId: "pub_default" }).where(eq(uploadSessions.id, crossPubId));

    // 6. Expired session -> 400 STORAGE_UPLOAD_EXPIRED
    await getDb().update(uploadSessions).set({ expiresAt: new Date(0) })
      .where(eq(uploadSessions.id, missingInit.json().uploadSessionId));
    const expiredRes = await app.inject({
      method: "POST",
      url: "/api/admin/v1/media/uploads/direct/complete",
      headers: headers(ownerCookie),
      payload: { uploadSessionId: missingInit.json().uploadSessionId },
    });
    expect(expiredRes.statusCode).toBe(400);
    expect(expiredRes.json().errors[0].code).toBe("STORAGE_UPLOAD_EXPIRED");
  });

  it("verifies real SHA-256 checksum, deduplicates concurrent completion, and rejects tampered multipart manifests", async () => {
    // 1. Valid direct upload + concurrent duplicate completion
    const init = await initiateDirect({
      originalFilename: "valid.pdf",
      declaredMime: "application/pdf",
      expectedSize: VALID_PDF.length,
      assetType: "file",
    });
    expect(init.statusCode).toBe(201);
    const putRes = await fetch(init.json().uploadUrl, {
      method: "PUT",
      body: VALID_PDF,
      headers: init.json().headers,
    });
    expect(putRes.ok).toBe(true);

    const [c1, c2] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/api/admin/v1/media/uploads/direct/complete",
        headers: headers(ownerCookie),
        payload: { uploadSessionId: init.json().uploadSessionId },
      }),
      app.inject({
        method: "POST",
        url: "/api/admin/v1/media/uploads/direct/complete",
        headers: headers(ownerCookie),
        payload: { uploadSessionId: init.json().uploadSessionId },
      }),
    ]);
    const codes = [c1.statusCode, c2.statusCode].sort();
    expect(codes).toEqual([200, 201]);
    expect(c1.json().media.id).toBe(c2.json().media.id);
    expect(c1.json().media.checksum).toBe(createHash("sha256").update(VALID_PDF).digest("hex"));
    createdAssetIds.push(c1.json().media.id);

    // 2. Multipart: reject non-contiguous parts & wrong part count without completing
    const mpInit = await app.inject({
      method: "POST",
      url: "/api/admin/v1/media/uploads/multipart/initiate",
      headers: headers(ownerCookie),
      payload: {
        originalFilename: "multi.pdf",
        declaredMime: "application/pdf",
        expectedSize: VALID_PDF.length,
        assetType: "file",
      },
    });
    expect(mpInit.statusCode).toBe(201);
    const mpId = mpInit.json().uploadSessionId as string;
    createdSessionIds.push(mpId);

    const badOrder = await app.inject({
      method: "POST",
      url: "/api/admin/v1/media/uploads/multipart/complete",
      headers: headers(ownerCookie),
      payload: { uploadSessionId: mpId, parts: [{ partNumber: 2, etag: "abc" }] },
    });
    expect(badOrder.statusCode).toBe(400);
    expect(badOrder.json().errors[0].code).toBe("STORAGE_MULTIPART_INVALID");

    const badCount = await app.inject({
      method: "POST",
      url: "/api/admin/v1/media/uploads/multipart/complete",
      headers: headers(ownerCookie),
      payload: { uploadSessionId: mpId, parts: [{ partNumber: 1, etag: "a" }, { partNumber: 2, etag: "b" }] },
    });
    expect(badCount.statusCode).toBe(400);
    expect(badCount.json().errors[0].code).toBe("STORAGE_MULTIPART_INVALID");

    // 3. Valid multipart part upload + completion + differing manifest conflict
    const partUrlRes = await app.inject({
      method: "POST",
      url: "/api/admin/v1/media/uploads/multipart/part-url",
      headers: headers(ownerCookie),
      payload: { uploadSessionId: mpId, partNumber: 1 },
    });
    expect(partUrlRes.statusCode).toBe(200);
    const partPut = await fetch(partUrlRes.json().url, { method: "PUT", body: VALID_PDF });
    expect(partPut.ok).toBe(true);
    const etag = partPut.headers.get("etag")!.replace(/"/g, "");

    const [mp1, mp2] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/api/admin/v1/media/uploads/multipart/complete",
        headers: headers(ownerCookie),
        payload: { uploadSessionId: mpId, parts: [{ partNumber: 1, etag }] },
      }),
      app.inject({
        method: "POST",
        url: "/api/admin/v1/media/uploads/multipart/complete",
        headers: headers(ownerCookie),
        payload: { uploadSessionId: mpId, parts: [{ partNumber: 1, etag }] },
      }),
    ]);
    expect([mp1.statusCode, mp2.statusCode].sort()).toEqual([200, 201]);
    expect(mp1.json().media.id).toBe(mp2.json().media.id);
    expect(mp1.json().media.checksum).toBe(createHash("sha256").update(VALID_PDF).digest("hex"));
    createdAssetIds.push(mp1.json().media.id);

    // Differing manifest on already-reserved session -> 409 STORAGE_MULTIPART_INVALID
    const conflictManifest = await app.inject({
      method: "POST",
      url: "/api/admin/v1/media/uploads/multipart/complete",
      headers: headers(ownerCookie),
      payload: { uploadSessionId: mpId, parts: [{ partNumber: 1, etag: "tampered-etag" }] },
    });
    expect(conflictManifest.statusCode).toBe(409);
    expect(conflictManifest.json().errors[0].code).toBe("STORAGE_MULTIPART_INVALID");

    // Existing valid media from earlier test remains intact in DB
    const rows = await getDb().select().from(mediaAssets).where(and(eq(mediaAssets.id, c1.json().media.id)));
    expect(rows).toHaveLength(1);
  });
});
