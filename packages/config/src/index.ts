import { z } from "zod";

export type NodeEnvironment = "development" | "test" | "production";
export type EventDeliveryMode = "outbox" | "direct";

export class ConfigError extends Error {
  public issues: string[];

  constructor(message: string, issues: string[] = []) {
    super(message);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

export type EnvSource = Record<string, string | undefined>;

declare const process: { env: EnvSource };

export interface AppConfig {
  env: NodeEnvironment;
  isProduction: boolean;
  isTest: boolean;
  logLevel: string;
  ports: {
    api: number;
    web: number;
    admin: number;
    portal: number;
    workerHealth: number;
  };
  database: { url: string };
  redis: { url: string };
  site: {
    url: string;
    portalUrl: string;
    apiUrl: string | null;
    name: string;
    description: string;
    locale: string;
  };
  cors: {
    origin: true | string[];
    origins: string[];
    staffAllowedOrigins: string[];
    memberAllowedOrigins: string[];
  };
  cookies: {
    staffSessionName: string;
    memberSessionName: string;
    secure: boolean;
  };
  smtp: {
    host: string;
    port: number;
    secure: boolean;
    user: string | null;
    pass: string | null;
    from: string;
  };
  email: { webhookSecret: string | null };
  newsletters: { unsubscribeSecret: string | null };
  members: { signupEnabled: boolean };
  billing: {
    enabled: boolean;
    stripeSecretKey: string | null;
    stripeWebhookSecret: string | null;
    portalUrl: string;
  };
  secrets: { encryptionKey: string | null };
  /** Exact operator-approved release IDs enabled for read-only Native Admin UI. */
  nativeAdminUiReleases: readonly string[];
  /** Independent opt-in for Host-approved Native storage writes. */
  nativeAdminActionReleases: readonly string[];
  setup: { token: string | null };
  unsplash: { accessKey: string | null };
  outbox: {
    deliveryMode: EventDeliveryMode;
    publishedRetentionDays: number;
    failedRetentionDays: number;
  };
  system: {
    version: string;
    storageProvider: string;
    storageLocalRoot?: string | undefined;
  };
  observability: {
    metricsEnabled: boolean;
    tracingEnabled: boolean;
    tracing: {
      otlpEndpoint: string;
      otlpHeaders: Record<string, string>;
      serviceName: string;
      samplingRatio: number;
      resourceAttributes: Record<string, string>;
    };
  };
  trustProxy: TrustProxyConfig;
  trustProxyRaw?: string | undefined;
  bodyLimitBytes: number;
}

export type TrustProxyConfig =
  | boolean
  | string[]
  | ((address: string, hop: number) => boolean);

export function parseTrustProxy(value?: string | null): TrustProxyConfig {
  if (value === undefined || value === null || value.trim() === "") {
    // Default safe value for shipped compose topology (gateway -> api): 1 hop
    return (_address: string, hop: number) => hop < 1;
  }
  const trimmed = value.trim();
  if (trimmed.toLowerCase() === "true") return true;
  if (trimmed.toLowerCase() === "false") return false;
  if (/^\d+$/.test(trimmed)) {
    const hops = Number.parseInt(trimmed, 10);
    return (_address: string, hop: number) => hop < hops;
  }
  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}


const emptyToUndefined = (value: unknown): unknown => {
  if (typeof value === "string" && value.trim() === "") return undefined;
  return value;
};

const nonEmptyString = z.preprocess(emptyToUndefined, z.string().min(1));
const optionalNonEmptyString = z.preprocess(
  emptyToUndefined,
  z.string().min(1).optional(),
);
const urlString = z.preprocess(emptyToUndefined, z.string().url());
const optionalUrlString = z.preprocess(
  emptyToUndefined,
  z.string().url().optional(),
);
const csvString = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .refine(
      (value) => value.split(",").every((origin) => isUrl(origin.trim())),
      "must be a comma-separated URL list",
    ),
);
const optionalCsvString = z.preprocess(emptyToUndefined, csvString.optional());
const intString = z.preprocess((value) => {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number") return value;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : value;
}, z.number().int().positive());
const boolString = z.preprocess((value) => {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "boolean") return value;
  return String(value).toLowerCase() === "true";
}, z.boolean());

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  LOG_LEVEL: nonEmptyString.default("info"),
  VIBRESS_VERSION: nonEmptyString.default("1.2.0"),

  API_PORT: intString.default(7780),
  WEB_PORT: intString.default(7778),
  ADMIN_PORT: intString.default(7779),
  PORTAL_PORT: intString.default(7781),
  WORKER_HEALTH_PORT: intString.default(7782),

  DATABASE_URL: nonEmptyString.default(
    "postgresql://vibress:vibress@127.0.0.1:5433/vibress",
  ),
  REDIS_URL: nonEmptyString.default("redis://127.0.0.1:6380"),

  SITE_URL: urlString.default("http://localhost:7777"),
  PORTAL_URL: optionalUrlString,
  API_URL: optionalUrlString,
  SITE_NAME: nonEmptyString.default("Vibress"),
  SITE_DESCRIPTION: nonEmptyString.default("Publishing Platform"),
  SITE_LOCALE: nonEmptyString.default("en"),
  ADMIN_ORIGIN: optionalUrlString,
  PORTAL_ORIGIN: optionalUrlString,
  CORS_ORIGINS: optionalCsvString,

  SESSION_COOKIE_NAME: nonEmptyString.default("vibress_session"),
  MEMBER_SESSION_COOKIE_NAME: nonEmptyString.default("vibress_member_session"),

  SMTP_HOST: nonEmptyString.default("127.0.0.1"),
  SMTP_PORT: intString.default(1025),
  SMTP_SECURE: boolString.default(false),
  SMTP_USER: optionalNonEmptyString,
  SMTP_PASS: optionalNonEmptyString,
  SMTP_PASSWORD: optionalNonEmptyString,
  SMTP_FROM: nonEmptyString.default("Vibress <no-reply@vibress.local>"),
  EMAIL_WEBHOOK_SECRET: optionalNonEmptyString,

  MEMBERS_SIGNUP_ENABLED: boolString.default(true),
  NEWSLETTER_UNSUBSCRIBE_SECRET: optionalNonEmptyString,

  STRIPE_SECRET_KEY: optionalNonEmptyString,
  STRIPE_WEBHOOK_SECRET: optionalNonEmptyString,

  VIBRESS_ENCRYPTION_KEY: optionalNonEmptyString,
  VIBRESS_SETUP_TOKEN: optionalNonEmptyString,
  VIBRESS_NATIVE_ADMIN_UI_RELEASES: z.string().max(8192).regex(
    /^[a-z0-9][a-z0-9-]{0,99}@[a-f0-9]{64}(?:,[a-z0-9][a-z0-9-]{0,99}@[a-f0-9]{64})*$/,
  ).optional(),
  VIBRESS_NATIVE_ADMIN_ACTION_RELEASES: z.string().max(8192).regex(
    /^[a-z0-9][a-z0-9-]{0,99}@[a-f0-9]{64}(?:,[a-z0-9][a-z0-9-]{0,99}@[a-f0-9]{64})*$/,
  ).optional(),
  STORAGE_PROVIDER: nonEmptyString.default("local"),
  STORAGE_LOCAL_ROOT: optionalNonEmptyString,
  UNSPLASH_ACCESS_KEY: optionalNonEmptyString,
  TRUST_PROXY: optionalNonEmptyString,
  API_BODY_LIMIT_BYTES: intString.default(1048576),

  EVENT_DELIVERY_MODE: z.enum(["outbox", "direct"]).default("outbox"),
  OUTBOX_PUBLISHED_RETENTION_DAYS: intString.default(7),
  OUTBOX_FAILED_RETENTION_DAYS: intString.default(30),

  METRICS_ENABLED: boolString.default(true),
  TRACING_ENABLED: boolString.default(true),

  OTEL_EXPORTER_OTLP_ENDPOINT: optionalUrlString,
  OTEL_EXPORTER_OTLP_HEADERS: optionalNonEmptyString,
  OTEL_SERVICE_NAME: optionalNonEmptyString,
  OTEL_SAMPLING_RATIO: z.preprocess((value) => {
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value === "number") return value;
    const parsed = Number.parseFloat(String(value));
    return Number.isFinite(parsed) ? parsed : value;
  }, z.number().min(0).max(1).default(1)),
  OTEL_RESOURCE_ATTRIBUTES: optionalNonEmptyString,
});

export function getConfig(): AppConfig {
  return loadConfig(process.env);
}

export function loadConfig(env: EnvSource): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join(".")}: ${issue.message}`,
    );
    throw new ConfigError(
      `Invalid environment configuration: ${issues.join("; ")}`,
      issues,
    );
  }

  const raw = parsed.data;
  const isProduction = raw.NODE_ENV === "production";
  const siteUrl = stripTrailingSlash(raw.SITE_URL);
  const portalUrl = stripTrailingSlash(raw.PORTAL_URL || raw.SITE_URL);
  const apiUrl = raw.API_URL ? stripTrailingSlash(raw.API_URL) : null;
  const configuredCorsOrigins = parseOrigins(raw.CORS_ORIGINS || "");
  const adminOrigin = raw.ADMIN_ORIGIN
    ? stripTrailingSlash(raw.ADMIN_ORIGIN)
    : null;
  const portalOrigin = raw.PORTAL_ORIGIN
    ? stripTrailingSlash(raw.PORTAL_ORIGIN)
    : null;
  const productionCorsOrigins = uniqueStrings([
    ...configuredCorsOrigins,
    adminOrigin,
    portalOrigin,
  ]);
  const staffAllowedOrigins = allowedOrigins(
    isProduction,
    [
      "http://localhost:7777",
      "http://localhost:7779",
      "http://localhost:7780",
      "http://127.0.0.1:7777",
      "http://127.0.0.1:7779",
      "http://127.0.0.1:7780",
      `http://localhost:${raw.ADMIN_PORT}`,
      `http://127.0.0.1:${raw.ADMIN_PORT}`,
      `http://localhost:${raw.API_PORT}`,
      `http://127.0.0.1:${raw.API_PORT}`,
    ],
    [adminOrigin, ...configuredCorsOrigins],
  );
  const memberAllowedOrigins = allowedOrigins(
    isProduction,
    [
      "http://localhost:7777",
      "http://localhost:7781",
      "http://127.0.0.1:7777",
      "http://127.0.0.1:7781",
      `http://localhost:${raw.PORTAL_PORT}`,
      `http://127.0.0.1:${raw.PORTAL_PORT}`,
    ],
    [portalOrigin, ...configuredCorsOrigins],
  );
  const nonProductionCorsOrigins = uniqueStrings([
    ...staffAllowedOrigins,
    ...memberAllowedOrigins,
    siteUrl,
    portalUrl,
    apiUrl,
    `http://localhost:${raw.WEB_PORT}`,
    `http://127.0.0.1:${raw.WEB_PORT}`,
  ]);

  const stripeSecretKey = raw.STRIPE_SECRET_KEY
    ? raw.STRIPE_SECRET_KEY.trim()
    : null;
  const stripeWebhookSecret = raw.STRIPE_WEBHOOK_SECRET
    ? raw.STRIPE_WEBHOOK_SECRET.trim()
    : null;

  const config: AppConfig = {
    env: raw.NODE_ENV,
    isProduction,
    isTest: raw.NODE_ENV === "test",
    logLevel: raw.LOG_LEVEL,
    ports: {
      api: raw.API_PORT,
      web: raw.WEB_PORT,
      admin: raw.ADMIN_PORT,
      portal: raw.PORTAL_PORT,
      workerHealth: raw.WORKER_HEALTH_PORT,
    },
    database: { url: raw.DATABASE_URL },
    redis: { url: raw.REDIS_URL },
    site: {
      url: siteUrl,
      portalUrl,
      apiUrl,
      name: raw.SITE_NAME,
      description: raw.SITE_DESCRIPTION,
      locale: raw.SITE_LOCALE,
    },
    cors: {
      origin: isProduction ? productionCorsOrigins : nonProductionCorsOrigins,
      origins: productionCorsOrigins,
      staffAllowedOrigins,
      memberAllowedOrigins,
    },
    cookies: {
      staffSessionName: raw.SESSION_COOKIE_NAME,
      memberSessionName: raw.MEMBER_SESSION_COOKIE_NAME,
      secure: isProduction,
    },
    smtp: {
      host: raw.SMTP_HOST,
      port: raw.SMTP_PORT,
      secure: raw.SMTP_SECURE,
      user: raw.SMTP_USER || null,
      pass: raw.SMTP_PASS || raw.SMTP_PASSWORD || null,
      from: raw.SMTP_FROM,
    },
    email: {
      webhookSecret:
        raw.EMAIL_WEBHOOK_SECRET || (isProduction ? null : "whsec_email_e2e"),
    },
    newsletters: {
      unsubscribeSecret: raw.NEWSLETTER_UNSUBSCRIBE_SECRET || null,
    },
    members: { signupEnabled: raw.MEMBERS_SIGNUP_ENABLED },
    billing: {
      enabled: Boolean(stripeSecretKey && stripeWebhookSecret),
      stripeSecretKey,
      stripeWebhookSecret,
      portalUrl,
    },
    secrets: { encryptionKey: raw.VIBRESS_ENCRYPTION_KEY || null },
    nativeAdminUiReleases: raw.VIBRESS_NATIVE_ADMIN_UI_RELEASES?.split(",") ?? [],
    nativeAdminActionReleases: raw.VIBRESS_NATIVE_ADMIN_ACTION_RELEASES?.split(",") ?? [],
    setup: { token: raw.VIBRESS_SETUP_TOKEN || null },
    outbox: {
      deliveryMode: raw.EVENT_DELIVERY_MODE,
      publishedRetentionDays: raw.OUTBOX_PUBLISHED_RETENTION_DAYS,
      failedRetentionDays: raw.OUTBOX_FAILED_RETENTION_DAYS,
    },
    system: {
      version: raw.VIBRESS_VERSION,
      storageProvider: raw.STORAGE_PROVIDER,
      storageLocalRoot: raw.STORAGE_LOCAL_ROOT,
    },
    unsplash: {
      accessKey: raw.UNSPLASH_ACCESS_KEY || null,
    },
    observability: {
      metricsEnabled: raw.METRICS_ENABLED,
      tracingEnabled: raw.TRACING_ENABLED,
      tracing: {
        otlpEndpoint:
          raw.OTEL_EXPORTER_OTLP_ENDPOINT || "http://127.0.0.1:4318",
        otlpHeaders: parseKeyValuePairs(raw.OTEL_EXPORTER_OTLP_HEADERS),
        serviceName: raw.OTEL_SERVICE_NAME || "vibress",
        samplingRatio: raw.OTEL_SAMPLING_RATIO,
        resourceAttributes: parseKeyValuePairs(raw.OTEL_RESOURCE_ATTRIBUTES),
      },
    },
    trustProxy: parseTrustProxy(raw.TRUST_PROXY),
    trustProxyRaw: raw.TRUST_PROXY,
    bodyLimitBytes: raw.API_BODY_LIMIT_BYTES,
  };

  enforceProductionGuards(config);
  return config;
}

function enforceProductionGuards(config: AppConfig): void {
  if (!config.isProduction) return;
  const issues: string[] = [];
  if (
    !config.secrets.encryptionKey ||
    config.secrets.encryptionKey.includes("change-me")
  ) {
    issues.push("VIBRESS_ENCRYPTION_KEY must be set to a real production key");
  }
  if (
    !config.newsletters.unsubscribeSecret ||
    config.newsletters.unsubscribeSecret === "dev-unsub-secret"
  ) {
    issues.push("NEWSLETTER_UNSUBSCRIBE_SECRET must be set in production");
  }
  // Billing / Stripe is optional in production so standard CMS and
  // free-membership sites operate without payment credentials. When EITHER
  // Stripe variable is set, billing is considered configured and MUST fail
  // closed unless BOTH are valid live-mode credentials (never test-mode keys
  // or placeholders).
  const hasStripeSecretKey = config.billing.stripeSecretKey !== null;
  const hasStripeWebhookSecret = config.billing.stripeWebhookSecret !== null;
  if (hasStripeSecretKey || hasStripeWebhookSecret) {
    if (
      !config.billing.stripeSecretKey ||
      !isValidProductionStripeSecretKey(config.billing.stripeSecretKey)
    ) {
      issues.push(
        "STRIPE_SECRET_KEY must be a live-mode key (sk_live_ or rk_live_) in production when Stripe billing is configured",
      );
    }
    if (
      !config.billing.stripeWebhookSecret ||
      !isValidProductionStripeWebhookSecret(config.billing.stripeWebhookSecret)
    ) {
      issues.push(
        "STRIPE_WEBHOOK_SECRET must be a Stripe webhook signing secret (whsec_...) in production when Stripe billing is configured",
      );
    }
  }
  if (config.cors.origins.length === 0) {
    issues.push(
      "CORS_ORIGINS, ADMIN_ORIGIN, or PORTAL_ORIGIN must define at least one production origin",
    );
  }
  // Public traffic must be HTTPS-only. Allowing an http:// origin in
  // production silently downgrades transport security and defeats HSTS.
  // Loopback origins are exempt: they are only reachable from the host
  // itself, so they cannot downgrade a public connection. The first-run
  // setup E2E stack relies on this by running in production mode on
  // localhost to keep production seeding and locking behavior.
  const insecureOrigins = uniqueStrings([
    config.site.url,
    config.site.portalUrl,
    config.site.apiUrl,
    ...config.cors.origins,
  ]).filter((origin) => !isHttpsUrl(origin) && !isLoopbackHttpUrl(origin));
  if (insecureOrigins.length > 0) {
    issues.push(
      `All production origins must use https: (offending: ${insecureOrigins.join(", ")})`,
    );
  }
  // First-run setup bootstrap secret: production must fail closed. A missing
  // or placeholder token would leave the setup endpoint unprotected on a
  // fresh instance. (After installation the endpoint is permanently locked,
  // but the variable must still be present at boot for a production stack.)
  if (isSetupTokenInsecure(config.setup.token)) {
    issues.push(
      "VIBRESS_SETUP_TOKEN must be set to a secure value in production (at least 16 characters, not a placeholder)",
    );
  }
  if (issues.length > 0) {
    throw new ConfigError(
      `Invalid production configuration: ${issues.join("; ")}`,
      issues,
    );
  }
}

/**
 * Insecure bootstrap setup token detection (duplicated intentionally: config
 * is a leaf package and cannot import from @vibress/security, which itself
 * depends on config — this tiny check is mirrored in @vibress/setup).
 */
function isSetupTokenInsecure(token: string | null | undefined): boolean {
  if (!token || typeof token !== "string") return true;
  const trimmed = token.trim();
  if (trimmed.length < 16) return true;
  const lower = trimmed.toLowerCase();
  return (
    lower.includes("change-me") ||
    lower.includes("changeme") ||
    lower === "dev" ||
    lower === "development"
  );
}

const STRIPE_PLACEHOLDER_PATTERN =
  /change[-_]?me|placeholder|replace[-_]?me|your[_-]/i;

function isValidProductionStripeSecretKey(key: string): boolean {
  const trimmed = key.trim();
  if (!/^(sk|rk)_live_[A-Za-z0-9_]+$/i.test(trimmed)) return false;
  return !STRIPE_PLACEHOLDER_PATTERN.test(trimmed);
}

function isValidProductionStripeWebhookSecret(secret: string): boolean {
  const trimmed = secret.trim();
  if (!/^whsec_[A-Za-z0-9_]+$/.test(trimmed)) return false;
  return !STRIPE_PLACEHOLDER_PATTERN.test(trimmed);
}

function allowedOrigins(
  isProduction: boolean,
  localDefaults: string[],
  configured: Array<string | null>,
): string[] {
  return uniqueStrings([...(isProduction ? [] : localDefaults), ...configured]);
}

function parseOrigins(value: string): string[] {
  return value
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean)
    .map(stripTrailingSlash);
}

function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  return Array.from(
    new Set(
      values.filter(
        (value): value is string => !!value && value.trim().length > 0,
      ),
    ),
  );
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isLoopbackHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "http:" &&
      LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

function parseKeyValuePairs(value: string | undefined): Record<string, string> {
  if (!value) return {};
  const result: Record<string, string> = {};
  for (const pair of value.split(",")) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const equalsIndex = trimmed.indexOf("=");
    if (equalsIndex <= 0) continue;
    const key = trimmed.slice(0, equalsIndex).trim();
    const val = trimmed.slice(equalsIndex + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

function isUrl(value: string): boolean {
  if (!value) return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}
