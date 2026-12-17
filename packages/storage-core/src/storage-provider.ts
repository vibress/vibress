export interface PutObjectInput {
  key: string;
  body: Buffer | Uint8Array;
  contentType?: string;
  contentLength?: number;
  metadata?: Record<string, string>;
  /** Refuse to replace an object that already exists. */
  ifAbsent?: boolean;
}

export interface ConditionalObjectRead {
  body: Buffer;
  etag: string;
}

export interface VersionedConditionalObjectRead extends ConditionalObjectRead {
  versionId: string;
  isLatest: boolean;
  retainUntil: Date;
  retentionMode: "GOVERNANCE" | "COMPLIANCE";
}

export interface VerifiedObject {
  size: number;
  sha256: string;
  sample: Buffer;
  contentType?: string | undefined;
  etag?: string | undefined;
  metadata?: Record<string, string> | undefined;
}

export interface StoredObject {
  key: string;
  url: string;
  size: number;
  contentType?: string | undefined;
  etag?: string | undefined;
}

export interface SignedUrlOptions {
  expiresInSeconds?: number;
  operation?: "get" | "put";
}

export interface StorageCapabilities {
  signedUrls: boolean;
  directUpload: boolean;
  multipartUpload: boolean;
  privateObjects: boolean;
  publicObjects: boolean;
}

export interface CreateSignedUploadInput {
  key: string;
  contentType: string;
  contentLength?: number;
  expiresInSeconds?: number;
  ifAbsent?: boolean;
}

export interface SignedUploadUrlResult {
  uploadUrl: string;
  key: string;
  headers?: Record<string, string>;
  expiresAt: Date;
}

export interface CreateMultipartInput {
  key: string;
  contentType: string;
  metadata?: Record<string, string>;
}

export interface MultipartSessionResult {
  uploadId: string;
  key: string;
}

export interface SignPartInput {
  key: string;
  uploadId: string;
  partNumber: number;
  contentLength?: number;
  expiresInSeconds?: number;
}

export interface SignedPartUrlResult {
  partNumber: number;
  url: string;
  headers?: Record<string, string>;
}

export interface CompleteMultipartInput {
  key: string;
  uploadId: string;
  parts: Array<{ partNumber: number; etag: string }>;
}

export interface AbortMultipartInput {
  key: string;
  uploadId: string;
}

export interface ObjectHeadResult {
  size: number;
  contentType?: string;
  etag?: string;
  lastModified?: Date;
}

export interface StorageProvider {
  readonly name: string;
  getCapabilities(): StorageCapabilities;
  put(input: PutObjectInput): Promise<StoredObject>;
  delete(key: string): Promise<void>;
  deleteIfMatch?(key: string, etag: string): Promise<void>;
  exists(key: string): Promise<boolean>;
  getUrl(key: string): Promise<string>;
  getSignedUrl?(key: string, options?: SignedUrlOptions): Promise<string>;
  headObject?(key: string): Promise<ObjectHeadResult | null>;
  /** Bounded full-byte read; null means confirmed absence, not an I/O error. */
  verifyObject?(key: string, maxBytes: number, sampleBytes?: number): Promise<VerifiedObject | null>;
  getObjectBuffer?(key: string): Promise<Buffer | null>;
  getObjectPrefix?(key: string, maxBytes: number): Promise<Buffer>;
  /** Bounded conditional-authority read. Implementations must distinguish missing from unavailable. */
  readConditionalObject?(key: string, maxBytes: number): Promise<ConditionalObjectRead | null>;
  /** Atomic object-store CAS. `expectedEtag === null` means create-if-absent. */
  putConditionalObject?(input: PutObjectInput, expectedEtag: string | null): Promise<StoredObject>;
  /** Retained version history for rollback detection; missing capability is fail-closed for recovery authority. */
  readVersionedObjectHistory?(key: string, maxBytes: number, maxVersions: number): Promise<VersionedConditionalObjectRead[]>;
  /** Lists versioned keys and rejects delete markers; used to detect orphaned/forked authority events. */
  listVersionedObjectKeys?(prefix: string, maxKeys: number): Promise<string[]>;
  copyUploadSnapshot?(sourceKey: string, destinationKey: string, etag: string): Promise<void>;
  /** Write-once publication of the exact validated source bytes. */
  publishVerifiedUpload?(input: {
    sourceKey: string; key: string; etag: string; sha256: string; size: number;
    contentType: string; uploadId: string;
  }): Promise<void>;
  createSignedUploadUrl?(
    input: CreateSignedUploadInput,
  ): Promise<SignedUploadUrlResult>;
  createMultipartUpload?(
    input: CreateMultipartInput,
  ): Promise<MultipartSessionResult>;
  getSignedPartUrl?(input: SignPartInput): Promise<SignedPartUrlResult>;
  completeMultipartUpload?(
    input: CompleteMultipartInput,
  ): Promise<StoredObject>;
  abortMultipartUpload?(input: AbortMultipartInput): Promise<void>;
}

export function hasObjectBufferSupport(
  provider: StorageProvider,
): provider is StorageProvider & {
  getObjectBuffer(key: string): Promise<Buffer | null>;
} {
  return (
    typeof (provider as Partial<{ getObjectBuffer: unknown }>).getObjectBuffer ===
    "function"
  );
}
