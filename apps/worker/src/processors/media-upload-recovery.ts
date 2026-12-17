import { DrizzleAuditRepository } from "@vibress/audit";
import { DrizzleMediaRepository, MediaUploadJournal } from "@vibress/media";
import { LocalStorageProvider, StorageRegistry, resolveCanonicalStorageRoot } from "@vibress/storage-core";
import { DrizzleStorageRepository, StorageService } from "@vibress/storage-domain";

export function startMediaUploadRecovery(
  storageLocalRoot: string | undefined,
  logger: { warn(message: string): void },
): { stop(): Promise<void> } {
  const registry = new StorageRegistry();
  registry.register(new LocalStorageProvider({ storageRoot: resolveCanonicalStorageRoot(storageLocalRoot) }));
  const audit = new DrizzleAuditRepository();
  const storage = new StorageService(new DrizzleStorageRepository(), audit, registry);
  const journal = new MediaUploadJournal(new DrizzleMediaRepository(), storage, audit);
  let running: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    if (running) return;
    running = journal.recoverOne().catch(() => {
      // Credentials, keys, and the provider's raw error do not belong in logs.
      logger.warn("Failed to reconcile one media upload; it will be retried");
    }).finally(() => { running = undefined; });
  }, 5_000);
  timer.unref();
  return { async stop() { clearInterval(timer); await running; } };
}
