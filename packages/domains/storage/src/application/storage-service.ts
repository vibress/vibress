import { DrizzleStorageRepository } from "../infrastructure/drizzle-storage-repository";
import {
  StorageConfiguration,
  CreateStorageConfigurationData,
  UpdateStorageConfigurationData,
  UploadSession,
} from "../domain/storage-config";
import { encryptSecret, decryptSecret } from "@vibress/security";
import { AuditRepository } from "@vibress/audit";
import {
  StorageRegistry,
  defaultStorageRegistry,
  StorageProvider,
  StorageError,
  storageInstallationId,
} from "@vibress/storage-core";
import {
  S3StorageProvider,
  S3StorageConfig,
  S3ProviderType,
} from "@vibress/storage-s3";
import { runInTransaction } from "@vibress/database";

export class StorageService {
  private readonly providers = new Map<string, { settings: string; provider: S3StorageProvider }>();

  constructor(
    private storageRepo: DrizzleStorageRepository,
    private auditRepo: AuditRepository,
    private registry: StorageRegistry = defaultStorageRegistry,
  ) {}

  async listConfigurations(): Promise<StorageConfiguration[]> {
    return this.storageRepo.listConfigurations();
  }

  async getConfigurationById(id: string): Promise<StorageConfiguration | null> {
    return this.storageRepo.findConfigurationById(id);
  }

  async getActiveConfiguration(): Promise<StorageConfiguration | null> {
    return this.storageRepo.findActiveConfiguration();
  }

  /** Hold the shared routing fence through the durable asset/session binding. */
  async withActiveProvider<T>(
    write: (provider: StorageProvider, configurationId: string | null, revision: Date | null) => Promise<T>,
  ): Promise<T> {
    return runInTransaction(async () => {
      await this.storageRepo.lockRouting("shared");
      const config = await this.storageRepo.findActiveConfiguration();
      const provider = config ? this.providerForConfig(config) : this.registry.getProvider("local");
      return write(provider, config?.id ?? null, config?.updatedAt ?? null);
    });
  }

  async resolveAssetProvider(name: string | null | undefined): Promise<StorageProvider | null> {
    if (!name || name === "local") return this.registry.getProvider("local");
    if (name === "unsplash") return null;
    const config = await this.storageRepo.findConfigurationById(name);
    return config ? this.providerForConfig(config) : null;
  }

  /** Legacy unbound sessions give no evidence of the intended bucket. */
  async resolveSessionProvider(session: UploadSession, publicationId: string | undefined): Promise<StorageProvider | null> {
    if (!session.storageConfigurationId || !session.configurationRevision || !publicationId ||
        session.installationId !== storageInstallationId() || session.publicationId !== publicationId) return null;
    const config = await this.storageRepo.findConfigurationById(session.storageConfigurationId);
    return !config || config.providerType === "local" ? null : this.providerForConfig(config);
  }

  async createConfiguration(
    data: CreateStorageConfigurationData,
    actorId: string,
  ): Promise<StorageConfiguration> {
    return runInTransaction(() => this.createConfigurationTx(data, actorId));
  }

  private async createConfigurationTx(
    data: CreateStorageConfigurationData,
    actorId: string,
  ): Promise<StorageConfiguration> {
    let encryptedCredentials: string | null = null;
    if (data.credentials && Object.keys(data.credentials).length > 0) {
      encryptedCredentials = encryptSecret(JSON.stringify(data.credentials));
    }

    const config = await this.storageRepo.createConfiguration({
      ...data,
      encryptedCredentials,
      createdBy: actorId,
    });

    await this.auditRepo.record({
      actorUserId: actorId,
      action: "storage.configuration.created",
      targetType: "storage_configuration",
      targetId: config.id,
      metadata: {
        name: config.name,
        providerType: config.providerType,
        bucket: config.bucket,
      },
    });

    return config;
  }

  async updateConfiguration(
    id: string,
    data: UpdateStorageConfigurationData,
    actorId: string,
  ): Promise<StorageConfiguration> {
    return runInTransaction(() =>
      this.updateConfigurationTx(id, data, actorId),
    );
  }

  private async updateConfigurationTx(
    id: string,
    data: UpdateStorageConfigurationData,
    actorId: string,
  ): Promise<StorageConfiguration> {
    await this.storageRepo.lockRouting("exclusive");
    const existing = await this.storageRepo.findConfigurationById(id);
    if (!existing) {
      throw new StorageError(
        `Storage configuration not found: ${id}`,
        "STORAGE_CONFIGURATION_NOT_FOUND",
      );
    }

    const location = ["providerType", "bucket", "endpoint", "region", "forcePathStyle"] as const;
    const relocated = location.some((field) => data[field] !== undefined && data[field] !== existing[field]);
    if (relocated && (existing.isActive || await this.storageRepo.configurationInUse(id))) {
      throw new StorageError(
        "Create a separate configuration to relocate an active or referenced destination",
        "STORAGE_PROVIDER_IN_USE",
      );
    }

    let encryptedCredentials = existing.encryptedCredentials;
    if (data.credentials && Object.keys(data.credentials).length > 0) {
      encryptedCredentials = encryptSecret(JSON.stringify(data.credentials));
    }

    const updatePayload: UpdateStorageConfigurationData & {
      encryptedCredentials?: string | null;
    } = {
      ...data,
    };
    if (encryptedCredentials !== undefined) {
      updatePayload.encryptedCredentials = encryptedCredentials;
    }

    const updated = await this.storageRepo.updateConfiguration(
      id,
      updatePayload,
    );

    if (updated.isActive && data.credentials) await this.verifyProvider(updated);

    await this.auditRepo.record({
      actorUserId: actorId,
      action: "storage.configuration.updated",
      targetType: "storage_configuration",
      targetId: updated.id,
      metadata: {
        name: updated.name,
        providerType: updated.providerType,
        credentialsChanged: !!data.credentials,
      },
    });

    return updated;
  }

  async activateConfiguration(
    id: string,
    actorId: string,
  ): Promise<StorageConfiguration> {
    return runInTransaction(() => this.activateConfigurationTx(id, actorId));
  }

  private async activateConfigurationTx(
    id: string,
    actorId: string,
  ): Promise<StorageConfiguration> {
    await this.storageRepo.lockRouting("exclusive");
    const config = await this.storageRepo.findConfigurationById(id);
    if (!config) {
      throw new StorageError(
        `Storage configuration not found: ${id}`,
        "STORAGE_CONFIGURATION_NOT_FOUND",
      );
    }

    const provider = await this.verifyProvider(config);
    const activated = await this.storageRepo.activateConfiguration(id);

    await this.auditRepo.record({
      actorUserId: actorId,
      action: "storage.provider.activated",
      targetType: "storage_configuration",
      targetId: activated.id,
      metadata: {
        name: activated.name,
        providerType: activated.providerType,
        providerName: provider.name,
        routingRevision: activated.updatedAt.toISOString(),
      },
    });

    return activated;
  }

  /** Restore the built-in local default without relocating any data. */
  async activateLocal(actorId: string): Promise<void> {
    await runInTransaction(async () => {
      await this.storageRepo.lockRouting("exclusive");
      this.registry.getProvider("local"); // Never commit a rollback to an unavailable backend.
      const previous = await this.storageRepo.findActiveConfiguration();
      await this.storageRepo.deactivateConfigurations();
      await this.auditRepo.record({
        actorUserId: actorId,
        action: "storage.provider.activated",
        targetType: "storage_configuration",
        targetId: "local",
        metadata: { providerType: "local", previousConfigurationId: previous?.id ?? null },
      });
    });
  }

  async deleteConfiguration(id: string, actorId: string): Promise<void> {
    return runInTransaction(() => this.deleteConfigurationTx(id, actorId));
  }

  private async deleteConfigurationTx(
    id: string,
    actorId: string,
  ): Promise<void> {
    await this.storageRepo.lockRouting("exclusive");
    const existing = await this.storageRepo.findConfigurationById(id);
    if (!existing) {
      throw new StorageError(
        `Storage configuration not found: ${id}`,
        "STORAGE_CONFIGURATION_NOT_FOUND",
      );
    }
    if (existing.isActive || await this.storageRepo.configurationInUse(id)) {
      throw new StorageError(
        "Cannot delete a storage configuration that is active or referenced by media or an upload session.",
        "STORAGE_PROVIDER_IN_USE",
      );
    }

    await this.storageRepo.deleteConfiguration(id);

    await this.auditRepo.record({
      actorUserId: actorId,
      action: "storage.configuration.deleted",
      targetType: "storage_configuration",
      targetId: id,
      metadata: { name: existing.name },
    });
  }

  async testConnection(
    data: CreateStorageConfigurationData | { id: string },
    actorId: string,
  ): Promise<{ connected: boolean; bucket: string; providerType: string }> {
    let s3Config: S3StorageConfig;

    if ("id" in data && data.id) {
      const existing = await this.storageRepo.findConfigurationById(data.id);
      if (!existing) {
        throw new StorageError(
          `Storage configuration not found: ${data.id}`,
          "STORAGE_CONFIGURATION_NOT_FOUND",
        );
      }
      const creds = this.decryptConfigCredentials(existing);
      s3Config = {
        id: existing.id,
        providerType: existing.providerType as S3ProviderType,
        region: existing.region || "us-east-1",
        bucket: existing.bucket || "",
        forcePathStyle: existing.forcePathStyle,
        accessKeyId: creds.accessKeyId || "",
        secretAccessKey: creds.secretAccessKey || "",
      };
      if (existing.endpoint) s3Config.endpoint = existing.endpoint;
      if (existing.publicBaseUrl)
        s3Config.publicBaseUrl = existing.publicBaseUrl;
    } else {
      const input = data as CreateStorageConfigurationData;
      const creds = input.credentials || {};
      s3Config = {
        providerType: input.providerType as S3ProviderType,
        region: input.region || "us-east-1",
        bucket: input.bucket || "",
        forcePathStyle: input.forcePathStyle,
        accessKeyId: creds.accessKeyId || "",
        secretAccessKey: creds.secretAccessKey || "",
      };
      if (input.endpoint) s3Config.endpoint = input.endpoint;
      if (input.publicBaseUrl) s3Config.publicBaseUrl = input.publicBaseUrl;
    }

    const provider = new S3StorageProvider(s3Config);
    const result = await provider.testConnection();

    await this.auditRepo.record({
      actorUserId: actorId,
      action: "storage.connection.tested",
      targetType: "storage_configuration",
      targetId: s3Config.id || "new",
      metadata: {
        connected: result.connected,
        providerType: result.providerType,
        bucket: result.bucket,
      },
    });

    return result;
  }

  private async verifyProvider(config: StorageConfiguration): Promise<StorageProvider> {
    const provider = this.providerForConfig(config);
    if (provider instanceof S3StorageProvider) await provider.testConnection();
    return provider;
  }

  private providerForConfig(config: StorageConfiguration): StorageProvider {
    if (config.providerType === "local") return this.registry.getProvider("local");
    // Cache clients, never routing decisions. Compare the exact committed settings.
    const settings = JSON.stringify([
      config.providerType, config.bucket, config.region, config.endpoint,
      config.forcePathStyle, config.publicBaseUrl, config.encryptedCredentials,
    ]);
    const cached = this.providers.get(config.id);
    if (cached?.settings === settings) return cached.provider;

    const creds = this.decryptConfigCredentials(config);
    const s3Config: S3StorageConfig = {
      id: config.id,
      providerType: config.providerType as S3ProviderType,
      region: config.region || "us-east-1",
      bucket: config.bucket || "",
      forcePathStyle: config.forcePathStyle,
      accessKeyId: creds.accessKeyId || "",
      secretAccessKey: creds.secretAccessKey || "",
    };
    if (config.endpoint) s3Config.endpoint = config.endpoint;
    if (config.publicBaseUrl) s3Config.publicBaseUrl = config.publicBaseUrl;

    const provider = new S3StorageProvider(s3Config);

    if (this.providers.size >= 32) {
      const first = this.providers.keys().next().value;
      if (first !== undefined) this.providers.delete(first);
    }
    this.providers.set(config.id, { settings, provider });
    return provider;
  }

  private decryptConfigCredentials(
    config: StorageConfiguration,
  ): Record<string, string> {
    if (!config.encryptedCredentials) return {};
    try {
      const decrypted = decryptSecret(config.encryptedCredentials);
      return JSON.parse(decrypted);
    } catch {
      throw new StorageError(
        "Failed to decrypt storage configuration credentials. Check VIBRESS_ENCRYPTION_KEY.",
        "STORAGE_ENCRYPTION_KEY_MISSING",
      );
    }
  }
}
