import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  HeadBucketCommand,
  GetBucketVersioningCommand,
  GetObjectLockConfigurationCommand,
  GetObjectRetentionCommand,
  ListObjectVersionsCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from "@aws-sdk/client-s3";
import { Readable } from "node:stream";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  StorageProvider,
  StorageCapabilities,
  PutObjectInput,
  StoredObject,
  SignedUrlOptions,
  CreateSignedUploadInput,
  SignedUploadUrlResult,
  CreateMultipartInput,
  MultipartSessionResult,
  SignPartInput,
  SignedPartUrlResult,
  CompleteMultipartInput,
  AbortMultipartInput,
  ObjectHeadResult,
  VerifiedObject,
  ConditionalObjectRead,
  VersionedConditionalObjectRead,
  verifyObjectStream,
  StorageError,
} from "@vibress/storage-core";
import { S3StorageConfig } from "./types";
import { resolveS3ConfigWithPreset } from "./presets";

export class S3StorageProvider implements StorageProvider {
  public readonly name: string;
  private readonly client: S3Client;
  private readonly config: S3StorageConfig;
  private readonly resolvedConfig: S3StorageConfig;

  constructor(config: S3StorageConfig) {
    if (!config.bucket || !config.bucket.trim()) {
      throw new StorageError(
        "S3 bucket name is required",
        "STORAGE_CONFIGURATION_INVALID",
      );
    }
    if (!config.accessKeyId || !config.secretAccessKey) {
      throw new StorageError(
        "S3 access credentials (accessKeyId and secretAccessKey) are required",
        "STORAGE_CREDENTIALS_INVALID",
      );
    }

    this.config = config;
    this.resolvedConfig = resolveS3ConfigWithPreset(config);
    this.name = config.id || `s3:${config.providerType}:${config.bucket}`;

    this.client = new S3Client({
      maxAttempts: 2,
      requestHandler: { connectionTimeout: 3_000, requestTimeout: 20_000, throwOnRequestTimeout: true },
      region: this.resolvedConfig.region,
      ...(this.resolvedConfig.endpoint
        ? { endpoint: this.resolvedConfig.endpoint }
        : {}),
      ...(this.resolvedConfig.forcePathStyle !== undefined
        ? { forcePathStyle: this.resolvedConfig.forcePathStyle }
        : {}),
      credentials: {
        accessKeyId: this.resolvedConfig.accessKeyId,
        secretAccessKey: this.resolvedConfig.secretAccessKey,
      },
    });
  }

  getCapabilities(): StorageCapabilities {
    return {
      signedUrls: true,
      directUpload: true,
      multipartUpload: true,
      privateObjects: true,
      publicObjects: true,
    };
  }

  async put(input: PutObjectInput): Promise<StoredObject> {
    const key = this.normalizeKey(input.key);
    try {
      const command = new PutObjectCommand({
        Bucket: this.resolvedConfig.bucket,
        Key: key,
        Body: input.body,
        ContentType: input.contentType || "application/octet-stream",
        Metadata: input.metadata,
        ...(input.ifAbsent ? { IfNoneMatch: "*" } : {}),
      });

      const response = await this.client.send(command, { abortSignal: AbortSignal.timeout(30_000) });
      const url = await this.getUrl(key);

      return {
        key,
        url,
        size: input.contentLength || input.body.length,
        contentType: input.contentType,
        etag: response.ETag ? response.ETag.replace(/"/g, "") : undefined,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StorageError(
        `S3 PutObject failed for key '${key}': ${msg}`,
        "STORAGE_UPLOAD_FAILED",
      );
    }
  }

  private async assertRecoveryBucketReady(): Promise<void> {
    try {
      const [versioning, lock] = await Promise.all([
        this.client.send(new GetBucketVersioningCommand({ Bucket: this.resolvedConfig.bucket })),
        this.client.send(new GetObjectLockConfigurationCommand({ Bucket: this.resolvedConfig.bucket })),
      ]);
      const retention = lock.ObjectLockConfiguration?.Rule?.DefaultRetention;
      const longEnough = (retention?.Days ?? 0) >= 3650 || (retention?.Years ?? 0) >= 10;
      if (versioning.Status !== "Enabled" || lock.ObjectLockConfiguration?.ObjectLockEnabled !== "Enabled" ||
          retention?.Mode !== "COMPLIANCE" || !longEnough) {
        throw new StorageError("Recovery authority bucket requires versioning and at least ten years of default COMPLIANCE retention", "STORAGE_CONFIGURATION_INVALID");
      }
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw new StorageError("Recovery authority bucket protections could not be verified", "STORAGE_CONFIGURATION_INVALID");
    }
  }

  private async assertRecoveryVersionRetention(key: string, versionId: string): Promise<{ retainUntil: Date; retentionMode: "GOVERNANCE" | "COMPLIANCE" }> {
    try {
      const result = await this.client.send(new GetObjectRetentionCommand({ Bucket: this.resolvedConfig.bucket, Key: key, VersionId: versionId }));
      const mode = result.Retention?.Mode;
      const retainUntil = result.Retention?.RetainUntilDate;
      if ((mode !== "COMPLIANCE" && mode !== "GOVERNANCE") || !retainUntil || retainUntil.getTime() <= Date.now() + 60_000 || mode !== "COMPLIANCE") {
        throw new StorageError("Recovery authority object version is not protected by active COMPLIANCE retention", "STORAGE_CONFIGURATION_INVALID");
      }
      return { retainUntil, retentionMode: mode };
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw new StorageError("Recovery authority object retention could not be verified", "STORAGE_CONFIGURATION_INVALID");
    }
  }

  async readConditionalObject(key: string, maxBytes: number): Promise<ConditionalObjectRead | null> {
    await this.assertRecoveryBucketReady();
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new StorageError("Invalid authority object size bound", "STORAGE_CONFIGURATION_INVALID");
    try {
      const response = await this.client.send(new GetObjectCommand({ Bucket: this.resolvedConfig.bucket, Key: this.normalizeKey(key) }),
        { abortSignal: AbortSignal.timeout(20_000) });
      if (!response.Body || !response.ETag || !response.VersionId || typeof response.ContentLength !== "number" || response.ContentLength > maxBytes) {
        throw new StorageError("Authority object is unavailable or exceeds its bound", "STORAGE_READ_UNAVAILABLE");
      }
      const body = Buffer.from(await response.Body.transformToByteArray());
      if (body.length !== response.ContentLength || body.length > maxBytes) throw new StorageError("Authority object length mismatch", "STORAGE_READ_UNAVAILABLE");
      await this.assertRecoveryVersionRetention(this.normalizeKey(key), response.VersionId);
      return { body, etag: response.ETag.replace(/"/g, "") };
    } catch (error) {
      if (error instanceof StorageError) throw error;
      if (error instanceof Error && ["NoSuchKey", "NotFound"].includes((error as { name?: string }).name ?? "")) return null;
      throw new StorageError("Authority object could not be read", "STORAGE_READ_UNAVAILABLE");
    }
  }

  async listVersionedObjectKeys(prefix: string, maxKeys: number): Promise<string[]> {
    await this.assertRecoveryBucketReady();
    if (!Number.isSafeInteger(maxKeys) || maxKeys < 1 || maxKeys > 10_000) {
      throw new StorageError("Invalid recovery key listing bound", "STORAGE_CONFIGURATION_INVALID");
    }
    const normalizedPrefix = this.normalizeKey(prefix);
    const keys = new Set<string>();
    let keyMarker: string | undefined;
    let versionIdMarker: string | undefined;
    try {
      do {
        const page = await this.client.send(new ListObjectVersionsCommand({ Bucket: this.resolvedConfig.bucket,
          Prefix: normalizedPrefix, KeyMarker: keyMarker, VersionIdMarker: versionIdMarker, MaxKeys: 1000 }));
        if ((page.DeleteMarkers ?? []).some(marker => marker.Key?.startsWith(normalizedPrefix))) {
          throw new StorageError("Recovery authority prefix contains a delete marker", "STORAGE_READ_UNAVAILABLE");
        }
        for (const version of page.Versions ?? []) {
          if (!version.Key?.startsWith(normalizedPrefix)) continue;
          keys.add(version.Key);
          if (keys.size > maxKeys) throw new StorageError("Recovery authority key listing exceeds its bound", "STORAGE_READ_UNAVAILABLE");
        }
        if (!page.IsTruncated) break;
        if (!page.NextKeyMarker) throw new StorageError("Recovery authority key listing pagination is ambiguous", "STORAGE_READ_UNAVAILABLE");
        keyMarker = page.NextKeyMarker;
        versionIdMarker = page.NextVersionIdMarker;
      } while (keys.size <= maxKeys);
      return [...keys].sort();
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw new StorageError("Recovery authority keys could not be listed", "STORAGE_READ_UNAVAILABLE");
    }
  }

  async readVersionedObjectHistory(key: string, maxBytes: number, maxVersions: number): Promise<VersionedConditionalObjectRead[]> {
    await this.assertRecoveryBucketReady();
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxVersions) || maxVersions < 1 || maxVersions > 100_000) {
      throw new StorageError("Invalid recovery object history bounds", "STORAGE_CONFIGURATION_INVALID");
    }
    const normalizedKey = this.normalizeKey(key);
    const history: VersionedConditionalObjectRead[] = [];
    let keyMarker: string | undefined;
    let versionIdMarker: string | undefined;
    try {
      do {
        const page = await this.client.send(new ListObjectVersionsCommand({ Bucket: this.resolvedConfig.bucket,
          Prefix: normalizedKey, KeyMarker: keyMarker, VersionIdMarker: versionIdMarker, MaxKeys: 1000 }));
        if ((page.DeleteMarkers ?? []).some(marker => marker.Key === normalizedKey)) {
          throw new StorageError("Recovery authority head has a delete marker", "STORAGE_READ_UNAVAILABLE");
        }
        for (const version of page.Versions ?? []) {
          if (version.Key !== normalizedKey) continue;
          if (!version.VersionId || history.length >= maxVersions) throw new StorageError("Recovery authority object history exceeds its bound", "STORAGE_READ_UNAVAILABLE");
          const response = await this.client.send(new GetObjectCommand({ Bucket: this.resolvedConfig.bucket, Key: normalizedKey, VersionId: version.VersionId }),
            { abortSignal: AbortSignal.timeout(20_000) });
          if (!response.Body || !response.ETag || !response.VersionId || typeof response.ContentLength !== "number" || response.ContentLength > maxBytes) {
            throw new StorageError("Recovery authority version is unavailable or exceeds its bound", "STORAGE_READ_UNAVAILABLE");
          }
          const body = Buffer.from(await response.Body.transformToByteArray());
          if (body.length !== response.ContentLength || body.length > maxBytes) throw new StorageError("Recovery authority version length mismatch", "STORAGE_READ_UNAVAILABLE");
          const retention = await this.assertRecoveryVersionRetention(normalizedKey, version.VersionId);
          history.push({ body, etag: response.ETag.replace(/"/g, ""), versionId: version.VersionId,
            isLatest: version.IsLatest === true, ...retention });
        }
        if (!page.IsTruncated) break;
        if (!page.NextKeyMarker) throw new StorageError("Recovery authority history pagination is ambiguous", "STORAGE_READ_UNAVAILABLE");
        keyMarker = page.NextKeyMarker;
        versionIdMarker = page.NextVersionIdMarker;
      } while (history.length <= maxVersions);
      if (history.length === 0) return history;
      if (history.length > maxVersions || history.filter(item => item.isLatest).length !== 1) {
        throw new StorageError("Recovery authority history is incomplete or ambiguous", "STORAGE_READ_UNAVAILABLE");
      }
      return history;
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw new StorageError("Recovery authority object history could not be verified", "STORAGE_READ_UNAVAILABLE");
    }
  }

  async putConditionalObject(input: PutObjectInput, expectedEtag: string | null): Promise<StoredObject> {
    await this.assertRecoveryBucketReady();
    const key = this.normalizeKey(input.key);
    if (expectedEtag !== null && (typeof expectedEtag !== "string" || !expectedEtag || expectedEtag.includes('"'))) {
      throw new StorageError("Invalid authority CAS ETag", "STORAGE_CONFIGURATION_INVALID");
    }
    try {
      const response = await this.client.send(new PutObjectCommand({
        Bucket: this.resolvedConfig.bucket, Key: key, Body: input.body,
        ContentType: input.contentType || "application/octet-stream", Metadata: input.metadata,
        ...(expectedEtag === null ? { IfNoneMatch: "*" } : { IfMatch: `"${expectedEtag}"` }),
      }), { abortSignal: AbortSignal.timeout(30_000) });
      if (!response.ETag || !response.VersionId) throw new StorageError("Authority CAS returned no versioned ETag", "STORAGE_WRITE_UNCONFIRMED");
      await this.assertRecoveryVersionRetention(key, response.VersionId);
      return { key: input.key, url: await this.getUrl(key), size: input.contentLength ?? input.body.length,
        contentType: input.contentType, etag: response.ETag.replace(/"/g, "") };
    } catch (error) {
      if (error instanceof StorageError) throw error;
      if (error instanceof Error && ["PreconditionFailed", "ConditionalRequestConflict"].includes((error as { name?: string }).name ?? "")) {
        throw new StorageError("Authority CAS precondition failed", "STORAGE_CONFLICT");
      }
      throw new StorageError("Authority CAS write outcome is unavailable", "STORAGE_WRITE_UNCONFIRMED");
    }
  }

  async delete(key: string): Promise<void> {
    const normalizedKey = this.normalizeKey(key);
    try {
      const command = new DeleteObjectCommand({
        Bucket: this.resolvedConfig.bucket,
        Key: normalizedKey,
      });
      await this.client.send(command);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StorageError(
        `S3 DeleteObject failed for key '${normalizedKey}': ${msg}`,
        "STORAGE_ERROR",
      );
    }
  }

  async deleteIfMatch(key: string, etag: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({
      Bucket: this.resolvedConfig.bucket,
      Key: this.normalizeKey(key),
      IfMatch: `"${etag}"`,
    }), { abortSignal: AbortSignal.timeout(20_000) });
  }

  async exists(key: string): Promise<boolean> {
    const head = await this.headObject(key);
    return head !== null;
  }

  async headObject(key: string): Promise<ObjectHeadResult | null> {
    const normalizedKey = this.normalizeKey(key);
    try {
      const command = new HeadObjectCommand({
        Bucket: this.resolvedConfig.bucket,
        Key: normalizedKey,
      });
      const res = await this.client.send(command);
      const result: ObjectHeadResult = {
        size: Number(res.ContentLength || 0),
      };
      if (res.ContentType) result.contentType = res.ContentType;
      if (res.ETag) result.etag = res.ETag.replace(/"/g, "");
      if (res.LastModified) result.lastModified = res.LastModified;

      return result;
    } catch (err) {
      if (
        err instanceof Error &&
        (err as { name?: string }).name === "NotFound"
      ) {
        return null;
      }
      throw new StorageError("Object metadata could not be read", "STORAGE_READ_UNAVAILABLE");
    }
  }

  async verifyObject(key: string, maxBytes: number, sampleBytes = 0): Promise<VerifiedObject | null> {
    const signal = AbortSignal.timeout(60_000);
    try {
      const result = await this.client.send(new GetObjectCommand({
        Bucket: this.resolvedConfig.bucket,
        Key: this.normalizeKey(key),
      }), { abortSignal: signal });
      if (!(result.Body instanceof Readable)) {
        throw new StorageError("Storage returned no object stream", "STORAGE_READ_UNAVAILABLE");
      }
      const verified = await verifyObjectStream(result.Body, maxBytes, sampleBytes, signal);
      if (result.ContentLength !== verified.size) {
        throw new StorageError("Object length did not match the received bytes", "STORAGE_READ_UNAVAILABLE");
      }
      return { ...verified, contentType: result.ContentType, etag: result.ETag?.replace(/"/g, ""), metadata: result.Metadata };
    } catch (error) {
      if (error instanceof Error && (error.name === "NoSuchKey" || error.name === "NotFound")) return null;
      if (error instanceof StorageError) throw error;
      throw new StorageError("Object bytes could not be verified", "STORAGE_READ_UNAVAILABLE");
    }
  }

  async getObjectBuffer(key: string): Promise<Buffer | null> {
    const normalizedKey = this.normalizeKey(key);
    try {
      const command = new GetObjectCommand({
        Bucket: this.resolvedConfig.bucket,
        Key: normalizedKey,
      });
      const response = await this.client.send(command);
      if (!response.Body) {
        return null;
      }
      const bytes = await response.Body.transformToByteArray();
      return Buffer.from(bytes);
    } catch (err: unknown) {
      if (
        err instanceof Error &&
        ((err as { name?: string }).name === "NoSuchKey" ||
          (err as { name?: string }).name === "NotFound")
      ) {
        return null;
      }
      return null;
    }
  }

  async getUrl(key: string): Promise<string> {
    const normalizedKey = this.normalizeKey(key);

    if (
      this.resolvedConfig.publicBaseUrl &&
      this.resolvedConfig.publicBaseUrl.trim()
    ) {
      const baseUrl = this.resolvedConfig.publicBaseUrl
        .trim()
        .replace(/\/+$/, "");
      return `${baseUrl}/${normalizedKey}`;
    }

    if (this.resolvedConfig.endpoint) {
      const endpoint = this.resolvedConfig.endpoint.trim().replace(/\/+$/, "");
      if (this.resolvedConfig.forcePathStyle) {
        return `${endpoint}/${this.resolvedConfig.bucket}/${normalizedKey}`;
      } else {
        const urlObj = new URL(endpoint);
        urlObj.hostname = `${this.resolvedConfig.bucket}.${urlObj.hostname}`;
        return `${urlObj.origin}/${normalizedKey}`;
      }
    }

    return `https://${this.resolvedConfig.bucket}.s3.${this.resolvedConfig.region}.amazonaws.com/${normalizedKey}`;
  }

  async copyUploadSnapshot(sourceKey: string, destinationKey: string, etag: string): Promise<void> {
    const bucket = this.resolvedConfig.bucket;
    const source = this.normalizeKey(sourceKey).split("/").map(encodeURIComponent).join("/");
    await this.client.send(new CopyObjectCommand({
      Bucket: bucket,
      Key: this.normalizeKey(destinationKey),
      CopySource: `${encodeURIComponent(bucket)}/${source}`,
      CopySourceIfMatch: `"${etag}"`,
    }), { abortSignal: AbortSignal.timeout(20_000) });
  }

  async publishVerifiedUpload(input: {
    sourceKey: string; key: string; etag: string; sha256: string; size: number;
    contentType: string; uploadId: string;
  }): Promise<void> {
    const signal = AbortSignal.timeout(120_000);
    const result = await this.client.send(new GetObjectCommand({
      Bucket: this.resolvedConfig.bucket,
      Key: this.normalizeKey(input.sourceKey),
      IfMatch: `"${input.etag}"`,
    }), { abortSignal: signal });
    if (!(result.Body instanceof Readable) || result.ContentLength !== input.size) {
      if (result.Body instanceof Readable) result.Body.destroy();
      throw new StorageError("Validated source is no longer available", "STORAGE_READ_UNAVAILABLE");
    }
    try {
      await this.client.send(new PutObjectCommand({
        Bucket: this.resolvedConfig.bucket,
        Key: this.normalizeKey(input.key),
        Body: result.Body,
        ContentLength: input.size,
        ContentType: input.contentType,
        ChecksumSHA256: Buffer.from(input.sha256, "hex").toString("base64"),
        IfNoneMatch: "*",
        Metadata: { "vibress-upload-id": input.uploadId },
      }), { abortSignal: signal });
    } finally {
      result.Body.destroy();
    }
  }

  async getObjectPrefix(key: string, maxBytes: number): Promise<Buffer> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 4096) {
      throw new StorageError("Invalid storage prefix read budget", "STORAGE_ERROR");
    }
    const result = await this.client.send(new GetObjectCommand({
      Bucket: this.resolvedConfig.bucket,
      Key: this.normalizeKey(key),
      Range: `bytes=0-${maxBytes - 1}`,
    }), { abortSignal: AbortSignal.timeout(10_000) });
    const stream = result.Body as AsyncIterable<Uint8Array> | undefined;
    if (!stream) throw new StorageError("Storage returned no upload bytes", "STORAGE_ERROR");
    const chunks: Buffer[] = [];
    let remaining = maxBytes;
    for await (const chunk of stream) {
      remaining -= chunk.length;
      if (remaining < 0) {
        throw new StorageError("Storage exceeded the prefix read budget", "STORAGE_ERROR");
      }
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }

  async getSignedUrl(
    key: string,
    options: SignedUrlOptions = {},
  ): Promise<string> {
    const normalizedKey = this.normalizeKey(key);
    const ttl =
      options.expiresInSeconds ||
      this.resolvedConfig.signedUrlTtlSeconds ||
      900;
    const op = options.operation || "get";

    try {
      const command =
        op === "put"
          ? new PutObjectCommand({
              Bucket: this.resolvedConfig.bucket,
              Key: normalizedKey,
            })
          : new GetObjectCommand({
              Bucket: this.resolvedConfig.bucket,
              Key: normalizedKey,
            });

      return await getSignedUrl(this.client, command, { expiresIn: ttl });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StorageError(
        `Failed to generate signed URL for '${normalizedKey}': ${msg}`,
        "STORAGE_ERROR",
      );
    }
  }

  async createSignedUploadUrl(
    input: CreateSignedUploadInput,
  ): Promise<SignedUploadUrlResult> {
    const key = this.normalizeKey(input.key);
    const ttl =
      input.expiresInSeconds || this.resolvedConfig.signedUrlTtlSeconds || 900;

    try {
      const command = new PutObjectCommand({
        Bucket: this.resolvedConfig.bucket,
        Key: key,
        ContentType: input.contentType,
        ...(input.contentLength === undefined ? {} : { ContentLength: input.contentLength }),
        ...(input.ifAbsent ? { IfNoneMatch: "*" } : {}),
      });

      const uploadUrl = await getSignedUrl(this.client, command, {
        expiresIn: ttl,
        signableHeaders: new Set(["content-type", "content-length", "if-none-match"]),
      });
      const expiresAt = new Date(Date.now() + ttl * 1000);

      return {
        uploadUrl,
        key,
        headers: {
          "Content-Type": input.contentType,
          ...(input.ifAbsent ? { "If-None-Match": "*" } : {}),
        },
        expiresAt,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StorageError(
        `Failed to create signed upload URL: ${msg}`,
        "STORAGE_UPLOAD_INIT_FAILED",
      );
    }
  }

  async createMultipartUpload(
    input: CreateMultipartInput,
  ): Promise<MultipartSessionResult> {
    const key = this.normalizeKey(input.key);
    try {
      const command = new CreateMultipartUploadCommand({
        Bucket: this.resolvedConfig.bucket,
        Key: key,
        ContentType: input.contentType,
        Metadata: input.metadata,
      });

      const res = await this.client.send(command);
      if (!res.UploadId) {
        throw new StorageError(
          "S3 CreateMultipartUpload returned empty UploadId",
          "STORAGE_MULTIPART_INVALID",
        );
      }

      return {
        uploadId: res.UploadId,
        key,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StorageError(
        `Failed to initiate S3 multipart upload: ${msg}`,
        "STORAGE_UPLOAD_INIT_FAILED",
      );
    }
  }

  async getSignedPartUrl(input: SignPartInput): Promise<SignedPartUrlResult> {
    const key = this.normalizeKey(input.key);
    const ttl =
      input.expiresInSeconds || this.resolvedConfig.signedUrlTtlSeconds || 900;

    try {
      const command = new UploadPartCommand({
        Bucket: this.resolvedConfig.bucket,
        Key: key,
        UploadId: input.uploadId,
        PartNumber: input.partNumber,
        ...(input.contentLength === undefined ? {} : { ContentLength: input.contentLength }),
      });

      const url = await getSignedUrl(this.client, command, { expiresIn: ttl, signableHeaders: new Set(["content-length"]) });
      return {
        partNumber: input.partNumber,
        url,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StorageError(
        `Failed to generate signed part URL: ${msg}`,
        "STORAGE_MULTIPART_INVALID",
      );
    }
  }

  async completeMultipartUpload(
    input: CompleteMultipartInput,
  ): Promise<StoredObject> {
    const key = this.normalizeKey(input.key);
    try {
      const command = new CompleteMultipartUploadCommand({
        Bucket: this.resolvedConfig.bucket,
        Key: key,
        UploadId: input.uploadId,
        MultipartUpload: {
          Parts: input.parts.map((p) => ({
            PartNumber: p.partNumber,
            ETag: p.etag.startsWith('"') ? p.etag : `"${p.etag}"`,
          })),
        },
      });

      const res = await this.client.send(command, { abortSignal: AbortSignal.timeout(30_000) });
      const head = await this.headObject(key);
      const url = await this.getUrl(key);

      return {
        key,
        url,
        size: head?.size || 0,
        contentType: head?.contentType,
        etag: res.ETag ? res.ETag.replace(/"/g, "") : undefined,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StorageError(
        `Failed to complete S3 multipart upload: ${msg}`,
        "STORAGE_MULTIPART_COMPLETE_FAILED",
      );
    }
  }

  async abortMultipartUpload(input: AbortMultipartInput): Promise<void> {
    const key = this.normalizeKey(input.key);
    try {
      const command = new AbortMultipartUploadCommand({
        Bucket: this.resolvedConfig.bucket,
        Key: key,
        UploadId: input.uploadId,
      });
      await this.client.send(command);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StorageError(
        `Failed to abort S3 multipart upload: ${msg}`,
        "STORAGE_MULTIPART_INVALID",
      );
    }
  }

  async testConnection(): Promise<{
    connected: boolean;
    bucket: string;
    providerType: string;
  }> {
    try {
      const command = new HeadBucketCommand({
        Bucket: this.resolvedConfig.bucket,
      });
      await this.client.send(command);
      return {
        connected: true,
        bucket: this.resolvedConfig.bucket,
        providerType: this.resolvedConfig.providerType,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new StorageError(
        `S3 Connection Test failed for bucket '${this.resolvedConfig.bucket}': ${msg}`,
        "STORAGE_CONNECTION_FAILED",
      );
    }
  }

  private normalizeKey(key: string): string {
    return key.replace(/^\/+/, "");
  }
}
