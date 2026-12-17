import { createHash } from "node:crypto";
import { addAbortSignal, type Readable } from "node:stream";
import { StorageError } from "./errors";
import type { VerifiedObject } from "./storage-provider";

/** Hash the actual bytes while retaining only the requested bounded sample. */
export async function verifyObjectStream(
  stream: Readable,
  maxBytes: number,
  sampleBytes: number,
  signal: AbortSignal,
): Promise<VerifiedObject> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
      !Number.isSafeInteger(sampleBytes) || sampleBytes < 0 || sampleBytes > 20 * 1024 * 1024) {
    stream.destroy();
    throw new StorageError("Invalid object verification budget", "STORAGE_ERROR");
  }
  const hash = createHash("sha256");
  const chunks: Buffer[] = [];
  let size = 0;
  let remaining = sampleBytes;
  for await (const value of addAbortSignal(signal, stream)) {
    if (!Buffer.isBuffer(value)) throw new StorageError("Unexpected object stream data", "STORAGE_ERROR");
    size += value.byteLength;
    if (size > maxBytes) throw new StorageError("Stored object exceeded its bound", "STORAGE_OBJECT_TOO_LARGE");
    hash.update(value);
    if (remaining > 0) {
      const slice = value.subarray(0, remaining);
      chunks.push(Buffer.from(slice));
      remaining -= slice.length;
    }
  }
  return { size, sha256: hash.digest("hex"), sample: Buffer.concat(chunks) };
}
