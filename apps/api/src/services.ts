import { DrizzleUserRepository, UsersService } from "@vibress/users";
import { DrizzleRoleRepository, RolesService } from "@vibress/roles";
import {
  DrizzlePermissionRepository,
  PermissionsService,
} from "@vibress/permissions";
import { DrizzleAuditRepository, AuditService } from "@vibress/audit";
import { DrizzleSessionRepository, AuthService } from "@vibress/auth";
import { DrizzleTagRepository, TagsService } from "@vibress/tags";
import { DrizzleAuthorRepository, AuthorsService } from "@vibress/authors";
import {
  DrizzleRevisionRepository,
  RevisionsService,
} from "@vibress/revisions";
import {
  DrizzlePostRepository,
  PostsService,
  EditorialCollaborationService,
} from "@vibress/posts";
import { DrizzlePageRepository, PagesService } from "@vibress/pages";
import {
  LocalStorageProvider,
  defaultStorageRegistry,
  resolveCanonicalStorageRoot,
} from "@vibress/storage-core";
import { DrizzleMediaRepository, MediaService, MediaUploadJournal } from "@vibress/media";
import { getConfig } from "@vibress/config";
import { SetupService, DrizzleInstallationRepository } from "@vibress/setup";
import { ContentModelerService } from "@vibress/content-modeler";

import {
  DrizzleStorageRepository,
  StorageService,
} from "@vibress/storage-domain";
import {
  DrizzleThemeConfigurationRepository,
  DrizzleInstalledThemeRepository,
  FileSystemThemeStorageAdapter,
  ThemeInstaller,
  ThemeService,
} from "@vibress/themes";
import { listThemeMetadata } from "@vibress/themes-registry";
import {
  validateThemeManifest,
  validateThemeCompatibility,
} from "@vibress/theme-core";
import {
  DrizzleMemberRepository,
  DrizzleMemberAuthTokenRepository,
  DrizzleMemberSessionRepository,
  MembersService,
  MemberAuthService,
} from "@vibress/members";
import { SmtpMemberAuthMailer } from "./mailer/member-auth-mailer";
import { DrizzleProductRepository, ProductsService } from "@vibress/products";
import { DrizzlePlanRepository, PlansService } from "@vibress/plans";
import { DrizzleOfferRepository, OffersService } from "@vibress/offers";
import {
  DrizzleSubscriptionRepository,
  SubscriptionsService,
} from "@vibress/subscriptions";
import {
  DrizzleBillingCustomerRepository,
  DrizzleBillingPlanMappingRepository,
  DrizzleBillingWebhookEventRepository,
  DrizzleBillingEventRepository,
  BillingService,
  BillingProvider,
  StripeBillingProvider,
  UnconfiguredBillingProvider,
} from "@vibress/billing";
import {
  DrizzleNewsletterRepository,
  DrizzleNewsletterPreferenceRepository,
  DrizzleSendRepository,
  NewslettersService,
  BillingAwareMemberAudienceRepository,
} from "@vibress/newsletters";
import {
  DrizzleEmailRecipientRepository,
  DrizzleEmailEventRepository,
  DrizzleEmailSuppressionRepository,
  DrizzleProviderEventRepository,
  EmailService,
  SmtpEmailProvider,
} from "@vibress/email";

import { NewsletterSendEnqueuer } from "./newsletter-send-enqueuer";

import {
  DrizzleCommentRepository,
  DrizzleCommentLikeRepository,
  DrizzleCommentReportRepository,
  DrizzleCommentModerationEventRepository,
  CommentsService,
} from "@vibress/comments";
import {
  DrizzleNotificationRepository,
  NotificationsService,
} from "@vibress/notifications";
import {
  DrizzleRecommendationRepository,
  DrizzleRecommendationEventRepository,
  RecommendationsService,
} from "@vibress/recommendations";
import {
  DrizzleIntegrationRepository,
  DrizzleApiKeyRepository,
  IntegrationsService,
} from "@vibress/integrations";
import { DrizzleWebhookRepository, WebhooksService } from "@vibress/webhooks";
import {
  DrizzlePluginRepository,
  DrizzlePluginSettingRepository,
  DrizzlePluginPublicationStateRepository,
  DrizzlePluginPublicationSettingRepository,
  PluginsService,
  type UnifiedModuleDeploymentConfig,
} from "@vibress/plugins";
import { BundledPluginHost } from "./plugins/plugin-host";
import { TrustedExternalPluginHost } from "./plugins/trusted-external-plugin-host";
import {
  NativeImportProcessor,
  NativeExportCollector,
} from "./import-export-processors";
import {
  DrizzleAnalyticsRepository,
  AnalyticsService,
} from "@vibress/analytics";
import { AnalyticsOverviewService } from "@vibress/analytics";
import { DrizzleSearchRepository, SearchService } from "@vibress/search";
import {
  DrizzleSettingRepository,
  SettingsService,
  PublicationLocaleService,
  DrizzlePublicationLocaleRepository,
} from "@vibress/settings";
import {
  DrizzleRedirectRepository,
  RedirectsService,
} from "@vibress/redirects";
import {
  DrizzleImportExportJobRepository,
  ImportExportService,
} from "@vibress/import-export";

const config = getConfig();

const themeDefinitionRegistry = {
  has: (id: string) => listThemeMetadata().some((t) => t.manifest.id === id),
  get: (id: string) => {
    const found = listThemeMetadata().find((t) => t.manifest.id === id);
    return found
      ? { manifest: found.manifest, settingsSchema: found.settingsSchema }
      : null;
  },
  list: () =>
    listThemeMetadata().map((t) => ({
      manifest: t.manifest,
      settingsSchema: t.settingsSchema,
    })),
  validate: (manifest: unknown) => validateThemeManifest(manifest),
  checkCompatibility: (manifest: ReturnType<typeof validateThemeManifest>) =>
    validateThemeCompatibility(manifest),
};

const userRepo = new DrizzleUserRepository();
const roleRepo = new DrizzleRoleRepository();
const permRepo = new DrizzlePermissionRepository();
const auditRepo = new DrizzleAuditRepository();
const sessionRepo = new DrizzleSessionRepository();
const tagRepo = new DrizzleTagRepository();
const authorRepo = new DrizzleAuthorRepository();
const revisionRepo = new DrizzleRevisionRepository();
const postRepo = new DrizzlePostRepository();
const pageRepo = new DrizzlePageRepository();
const storageRepo = new DrizzleStorageRepository();

const localStorageProvider = new LocalStorageProvider({
  storageRoot: config.system.storageLocalRoot || resolveCanonicalStorageRoot(),
});
defaultStorageRegistry.register(localStorageProvider);
defaultStorageRegistry.setActiveProvider("local");

const mediaRepo = new DrizzleMediaRepository();
const themeConfigRepo = new DrizzleThemeConfigurationRepository();
const memberRepo = new DrizzleMemberRepository();
const memberAuthTokenRepo = new DrizzleMemberAuthTokenRepository();
const memberSessionRepo = new DrizzleMemberSessionRepository();
const productRepo = new DrizzleProductRepository();
const planRepo = new DrizzlePlanRepository();
const offerRepo = new DrizzleOfferRepository();
const subscriptionRepo = new DrizzleSubscriptionRepository();
const billingCustomerRepo = new DrizzleBillingCustomerRepository();
const billingPlanMappingRepo = new DrizzleBillingPlanMappingRepository();
const billingWebhookEventRepo = new DrizzleBillingWebhookEventRepository();
export const billingEventRepo = new DrizzleBillingEventRepository();

import { getRedisClient } from "@vibress/cache";
import { RedisPreviewTokenStore } from "@vibress/themes";

export const themeStorageAdapter = new FileSystemThemeStorageAdapter();
export const installedThemeRepo = new DrizzleInstalledThemeRepository();
export const themeInstaller = new ThemeInstaller(
  themeStorageAdapter,
  installedThemeRepo,
);

export const themePreviewTokenStore = new RedisPreviewTokenStore(getRedisClient);

export const themeService = new ThemeService(
  themeConfigRepo,
  themeDefinitionRegistry,
  installedThemeRepo,
  themeStorageAdapter,
  themePreviewTokenStore,
);
export const membersService = new MembersService(memberRepo, memberSessionRepo);
export const memberAuthService = new MemberAuthService(
  memberRepo,
  memberAuthTokenRepo,
  memberSessionRepo,
  new SmtpMemberAuthMailer(),
  () => getConfig().members.signupEnabled,
);

export const productsService = new ProductsService(productRepo);
export const plansService = new PlansService(
  planRepo,
  async (id) => !!(await productRepo.findById(id)),
);
export const offersService = new OffersService(
  offerRepo,
  async (id) => !!(await productRepo.findById(id)),
  async (id) => !!(await planRepo.findById(id)),
);
export const subscriptionsService = new SubscriptionsService(subscriptionRepo);

// ---------------- Newsletters & Email ----------------
const newsletterRepo = new DrizzleNewsletterRepository();
const newsletterPrefRepo = new DrizzleNewsletterPreferenceRepository();
const newsletterSendRepo = new DrizzleSendRepository();
const emailRecipientRepo = new DrizzleEmailRecipientRepository();
const emailEventRepo = new DrizzleEmailEventRepository();
const emailSuppressionRepo = new DrizzleEmailSuppressionRepository();
const emailProviderEventRepo = new DrizzleProviderEventRepository();

export const emailProvider = new SmtpEmailProvider({
  host: config.smtp.host,
  port: config.smtp.port,
  secure: config.smtp.secure,
  user: config.smtp.user,
  pass: config.smtp.pass,
  webhookSecret: config.email.webhookSecret,
});

export let emailService = new EmailService({
  provider: emailProvider,
  recipientRepo: emailRecipientRepo,
  eventRepo: emailEventRepo,
  suppressionRepo: emailSuppressionRepo,
  providerEventRepo: emailProviderEventRepo,
});

/**
 * Test seam: allows integration tests to inject a provider with a known
 * webhook secret before building the app. Live binding — route modules see
 * the replacement at request time.
 */
export function setEmailServiceForTests(service: EmailService): void {
  emailService = service;
}

export const newslettersService = new NewslettersService({
  newsletterRepo,
  preferenceRepo: newsletterPrefRepo,
  sendRepo: newsletterSendRepo,
  audienceRepo: new BillingAwareMemberAudienceRepository(
    memberRepo,
    subscriptionRepo,
  ),
  isMemberSuppressed: (email, publicationId) =>
    emailSuppressionRepo.isSuppressed(email, publicationId),
  unsubscribeSecret: config.newsletters.unsubscribeSecret || "dev-unsub-secret",
  portalUrl: config.site.portalUrl,
});

export const newsletterSendEnqueuer = new NewsletterSendEnqueuer(
  newslettersService,
);

// ---------------- Community: Comments, Notifications, Recommendations ----------------
const notificationRepo = new DrizzleNotificationRepository();
export const notificationsService = new NotificationsService(notificationRepo);
export const commentsService = new CommentsService({
  commentRepo: new DrizzleCommentRepository(),
  likeRepo: new DrizzleCommentLikeRepository(),
  reportRepo: new DrizzleCommentReportRepository(),
  moderationEventRepo: new DrizzleCommentModerationEventRepository(),
  notificationSink: notificationsService,
});
export const recommendationsService = new RecommendationsService(
  new DrizzleRecommendationRepository(),
  new DrizzleRecommendationEventRepository(),
);

// ---------------- Platform: Integrations, API Keys, Webhooks, Plugins ----------------
export const integrationsService = new IntegrationsService(
  new DrizzleIntegrationRepository(),
  new DrizzleApiKeyRepository(),
);

// Webhook dispatcher: enqueues into the shared BullMQ queue via a lightweight
// API-side queue handle. The worker owns actual delivery.
import {
  Queue,
  QUEUE_NAMES,
  enqueueTraced,
  getBullMqRedisConnection,
  getQueueIsolationOptions,
} from "@vibress/queue";
const webhookQueueName = QUEUE_NAMES.WEBHOOK_DELIVERY;
let webhookQueue: Queue | null = null;

function getWebhookQueue(): Queue {
  if (!webhookQueue) {
    webhookQueue = new Queue(webhookQueueName, {
      connection: getBullMqRedisConnection(),
      ...getQueueIsolationOptions(),
      defaultJobOptions: { attempts: 1, removeOnComplete: 500, removeOnFail: 1000 },
    });
  }
  return webhookQueue;
}

export async function closeWebhookQueue(): Promise<void> {
  if (webhookQueue) {
    await webhookQueue.close();
    webhookQueue = null;
  }
}

export const webhooksService = new WebhooksService(
  new DrizzleWebhookRepository(),
  {
    enqueue: async (
      deliveryId: string,
      endpointId: string,
      publicationId?: string,
      attemptNumber?: number | "recovery",
    ) => {
      const pubId = publicationId || "pub_default";
      const queue = getWebhookQueue();
      const baseJobId = `delivery-${deliveryId}`;
      const jobId =
        attemptNumber === "recovery"
          ? `${baseJobId}-recovery`
          : attemptNumber === undefined
            ? baseJobId
            : `${baseJobId}-attempt-${attemptNumber}`;
      if (attemptNumber === "recovery") {
        const current = await queue.getJob(baseJobId);
        if (current && (await current.getState()) !== "failed") return;
      }
      const existing = await queue.getJob(jobId);
      if (existing) {
        if ((await existing.getState()) !== "failed") return;
        await existing.remove();
      }
      await enqueueTraced(
        queue,
        "deliver",
        {
          scope: "publication",
          publicationId: pubId,
          deliveryId,
          endpointId,
        },
        {
          jobId,
          removeOnComplete: true,
          removeOnFail: 1000,
        },
      );
    },
  },
);

export function createPluginsService(
  unifiedModuleDeployment?: UnifiedModuleDeploymentConfig,
): PluginsService {
  return new PluginsService(
    new DrizzlePluginRepository(),
    new DrizzlePluginSettingRepository(),
    new BundledPluginHost(new TrustedExternalPluginHost(undefined, unifiedModuleDeployment)),
    new DrizzlePluginPublicationStateRepository(),
    new DrizzlePluginPublicationSettingRepository(),
  );
}

export let pluginsService = createPluginsService();

export function setPluginsService(service: PluginsService): void {
  pluginsService = service;
}

// ---------------- Intelligence: Analytics and Search ----------------
export const analyticsService = new AnalyticsService(
  new DrizzleAnalyticsRepository(),
);
export const analyticsOverviewService = new AnalyticsOverviewService(
  new DrizzleAnalyticsRepository(),
);
export const searchService = new SearchService(new DrizzleSearchRepository());

export const billingProvider: BillingProvider =
  config.billing.enabled &&
  config.billing.stripeSecretKey &&
  config.billing.stripeWebhookSecret
    ? new StripeBillingProvider({
        secretKey: config.billing.stripeSecretKey,
        webhookSecret: config.billing.stripeWebhookSecret,
      })
    : new UnconfiguredBillingProvider();

export let billingService = new BillingService({
  provider: billingProvider,
  customerRepo: billingCustomerRepo,
  mappingRepo: billingPlanMappingRepo,
  webhookEventRepo: billingWebhookEventRepo,
  billingEventRepo,
  subscriptionsService,
  offersService,
  planRepository: planRepo,
  productRepository: productRepo,
  memberRepository: memberRepo,
  memberEmailProvider: (member) => member.email,
  portalUrl: config.billing.portalUrl,
  successPath: "/account",
  cancelPath: "/plans",
});

/**
 * Test seam: allows integration tests to inject a fake provider-backed
 * billing service before building the app. Live binding — route modules
 * see the replacement at request time.
 */
export function setBillingServiceForTests(service: BillingService): void {
  billingService = service;
}

export const storageService = new StorageService(
  storageRepo,
  auditRepo,
  defaultStorageRegistry,
);
export const usersService = new UsersService(userRepo);
export const rolesService = new RolesService(roleRepo);
export const permissionsService = new PermissionsService(permRepo);
export const auditService = new AuditService(auditRepo);
export const authService = new AuthService(
  sessionRepo,
  userRepo,
  roleRepo,
  permRepo,
  auditRepo,
);
export const tagsService = new TagsService(tagRepo);
export const authorsService = new AuthorsService(authorRepo);
export const revisionsService = new RevisionsService(revisionRepo);
export const mediaService = new MediaService(
  mediaRepo,
  defaultStorageRegistry,
  auditRepo,
  undefined,
  storageService,
  new MediaUploadJournal(mediaRepo, storageService, auditRepo),
);
export const postsService = new PostsService(
  postRepo,
  revisionsService,
  authorRepo,
  auditRepo,
  mediaService,
);
export const editorialCollaborationService =
  new EditorialCollaborationService();
export const contentModelerService = new ContentModelerService();
export const pagesService = new PagesService(
  pageRepo,
  revisionsService,
  authorRepo,
  auditRepo,
  mediaService,
);

// ---------------- Operations: Settings, Redirects, Import/Export ----------------
export const publicationLocaleService = new PublicationLocaleService(
  new DrizzlePublicationLocaleRepository(),
  new DrizzleSettingRepository(),
);
export const settingsService = new SettingsService(
  new DrizzleSettingRepository(),
  auditService,
  publicationLocaleService,
);
export const setupService = new SetupService(
  new DrizzleInstallationRepository(),
);
export const redirectsService = new RedirectsService(
  new DrizzleRedirectRepository(),
);
export const importExportService = new ImportExportService(
  new DrizzleImportExportJobRepository(),
  new NativeImportProcessor({ settingsService, redirectsService }),
  new NativeExportCollector({ settingsService, redirectsService }),
);

// ---------------- AI Gateway Subsystem ----------------
import { AiGatewayService, AiGatewayConfig, AiProviderType } from "@vibress/ai";

export async function getAiGatewayService(
  publicationId = "pub_default",
): Promise<AiGatewayService> {
  const aiSettings = await settingsService
    .getRawSettings("ai", publicationId)
    .catch(() => ({} as Record<string, unknown>));

  const providers: AiGatewayConfig["providers"] = {};

  const openaiKey =
    (aiSettings.openaiApiKey as string) || process.env.OPENAI_API_KEY;
  if (openaiKey) providers.openai = { apiKey: openaiKey };

  const anthropicKey =
    (aiSettings.anthropicApiKey as string) || process.env.ANTHROPIC_API_KEY;
  if (anthropicKey) providers.anthropic = { apiKey: anthropicKey };

  const geminiKey =
    (aiSettings.geminiApiKey as string) || process.env.GEMINI_API_KEY;
  if (geminiKey) providers.gemini = { apiKey: geminiKey };

  const deepseekKey =
    (aiSettings.deepseekApiKey as string) || process.env.DEEPSEEK_API_KEY;
  if (deepseekKey) providers.deepseek = { apiKey: deepseekKey };

  const ollamaUrl =
    (aiSettings.ollamaBaseUrl as string) || "http://localhost:11434";
  if (ollamaUrl) providers.ollama = { baseUrl: ollamaUrl };

  const config: AiGatewayConfig = {
    enabled: Boolean(aiSettings.enabled ?? false),
    primaryProvider: (aiSettings.provider as AiProviderType) || "openai",
    defaultModel: (aiSettings.defaultModel as string) || "gpt-4o",
    rateLimitPerMinute: Number(aiSettings.rateLimitPerMinute ?? 60),
    monthlyTokenBudget: Number(aiSettings.monthlyTokenBudget ?? 1000000),
    providers,
  };

  return new AiGatewayService(config);
}

// ---------------- Translation Subsystem ----------------
import { TranslationService } from "@vibress/i18n/server";
export const translationService = new TranslationService();

// ---------------- What's New Remote Notification Subsystem ----------------
import { WhatsNewService } from "./whats-new-service";
export const settingRepo = new DrizzleSettingRepository();
export const whatsNewService = new WhatsNewService(settingRepo);

// ---------------- Workspace & Publication Isolation Subsystem ----------------
import {
  DrizzleWorkspaceRepository,
  DrizzlePublicationRepository,
  WorkspaceService,
} from "@vibress/workspaces";

export const workspaceRepo = new DrizzleWorkspaceRepository();
export const publicationRepo = new DrizzlePublicationRepository();

function getPrimarySiteHost(): string | null {
  try {
    const siteUrl = getConfig().site?.url;
    return siteUrl ? new URL(siteUrl).host : null;
  } catch {
    return null;
  }
}

export const workspaceService = new WorkspaceService(
  workspaceRepo,
  publicationRepo,
  getPrimarySiteHost(),
);



