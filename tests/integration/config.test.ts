import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "@vibress/config";

describe("Typed configuration", () => {
  it("loads safe development defaults with explicit non-wildcard CORS origins", () => {
    const config = loadConfig({ NODE_ENV: "development" });

    expect(config.env).toBe("development");
    expect(config.database.url).toContain("postgresql://");
    expect(config.redis.url).toContain("redis://");
    expect(Array.isArray(config.cors.origin)).toBe(true);
    expect(config.cors.origin).not.toBe(true);
    expect(config.cors.origin).toContain("http://localhost:7777");
    expect(config.cors.origin).toContain("http://localhost:7779");
    expect(config.cors.origin).toContain("http://localhost:7781");
    expect(config.cors.origin).not.toContain("https://evil.example");
    expect(config.cors.staffAllowedOrigins).toContain("http://localhost:7777");
    expect(config.cookies.secure).toBe(false);
    expect(config.outbox.deliveryMode).toBe("outbox");
  });

  it("includes configured custom ports and origins in non-production CORS allowlist without wildcarding", () => {
    const config = loadConfig({
      NODE_ENV: "development",
      SITE_URL: "http://localhost:55130",
      ADMIN_PORT: "55132",
      PORTAL_PORT: "55133",
      WEB_PORT: "55131",
      API_PORT: "55134",
    });
    expect(Array.isArray(config.cors.origin)).toBe(true);
    expect(config.cors.origin).toEqual(
      expect.arrayContaining([
        "http://localhost:55130",
        "http://localhost:55131",
        "http://localhost:55132",
        "http://localhost:55133",
        "http://localhost:55134",
      ]),
    );
    expect(config.cors.staffAllowedOrigins).toContain("http://localhost:55132");
    expect(config.cors.memberAllowedOrigins).toContain("http://localhost:55133");
    expect(config.cors.origin).not.toContain("https://evil.example");
  });

  it("defaults Native Admin UI off and validates operator-pinned release allowlist", () => {
    expect(loadConfig({ NODE_ENV: "test" }).nativeAdminUiReleases).toEqual([]);
    expect(loadConfig({ NODE_ENV: "test" }).nativeAdminActionReleases).toEqual([]);
    const digest = "a".repeat(64);
    expect(loadConfig({
      NODE_ENV: "test", VIBRESS_NATIVE_ADMIN_UI_RELEASES: `sample-plugin@${digest}`,
    }).nativeAdminUiReleases).toEqual([`sample-plugin@${digest}`]);
    expect(loadConfig({ NODE_ENV: "test", VIBRESS_NATIVE_ADMIN_ACTION_RELEASES: `sample-plugin@${digest}`,
    }).nativeAdminActionReleases).toEqual([`sample-plugin@${digest}`]);
    expect(() => loadConfig({ NODE_ENV: "test", VIBRESS_NATIVE_ADMIN_ACTION_RELEASES: "invalid" }))
      .toThrow(ConfigError);
    for (const invalid of [
      "sample-plugin", "sample-plugin@wrong",
      `sample-plugin@${"G".repeat(64)}`,
      `../admin@${digest}`,
      `sample-plugin@${digest},`,
      "",
    ]) {
      expect(() => loadConfig({
        NODE_ENV: "test", VIBRESS_NATIVE_ADMIN_UI_RELEASES: invalid,
      })).toThrow(ConfigError);
    }
  });

  it("rejects production without required secrets and origins (while keeping Stripe optional)", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(ConfigError);

    try {
      loadConfig({ NODE_ENV: "production" });
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError);
      const issues = (err as ConfigError).issues.join("\n");
      expect(issues).toContain("VIBRESS_ENCRYPTION_KEY");
      expect(issues).toContain("NEWSLETTER_UNSUBSCRIBE_SECRET");
      expect(issues).toContain("CORS_ORIGINS");
      expect(issues).toContain("VIBRESS_SETUP_TOKEN");
      expect(issues).not.toContain("STRIPE_SECRET_KEY");
      expect(issues).not.toContain("STRIPE_WEBHOOK_SECRET");
    }
  });

  it("allows production without any Stripe credentials (billing disabled)", () => {
    const config = loadConfig({
      NODE_ENV: "production",
      SITE_URL: "https://www.example.com",
      VIBRESS_ENCRYPTION_KEY:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      NEWSLETTER_UNSUBSCRIBE_SECRET: "newsletter-prod-secret",
      CORS_ORIGINS: "https://admin.example.com,https://portal.example.com",
      VIBRESS_SETUP_TOKEN: "prod-setup-token-0123456789abcdef0123456789abcdef",
    });

    expect(config.isProduction).toBe(true);
    expect(config.billing.enabled).toBe(false);
    expect(config.billing.stripeSecretKey).toBeNull();
    expect(config.billing.stripeWebhookSecret).toBeNull();

    // Empty strings are normalized to absent and also boot with billing disabled.
    const emptyStripeConfig = loadConfig({
      NODE_ENV: "production",
      SITE_URL: "https://www.example.com",
      VIBRESS_ENCRYPTION_KEY:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      NEWSLETTER_UNSUBSCRIBE_SECRET: "newsletter-prod-secret",
      CORS_ORIGINS: "https://admin.example.com,https://portal.example.com",
      VIBRESS_SETUP_TOKEN: "prod-setup-token-0123456789abcdef0123456789abcdef",
      STRIPE_SECRET_KEY: "",
      STRIPE_WEBHOOK_SECRET: "   ",
    });
    expect(emptyStripeConfig.billing.enabled).toBe(false);
  });

  it("fails closed on partial or placeholder Stripe credentials and normalizes trimmed values in production", () => {
    const baseProdEnv: Record<string, string> = {
      NODE_ENV: "production",
      SITE_URL: "https://www.example.com",
      VIBRESS_ENCRYPTION_KEY:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      NEWSLETTER_UNSUBSCRIBE_SECRET: "newsletter-prod-secret",
      CORS_ORIGINS: "https://admin.example.com,https://portal.example.com",
      VIBRESS_SETUP_TOKEN: "prod-setup-token-0123456789abcdef0123456789abcdef",
    };

    // Partial: STRIPE_SECRET_KEY without STRIPE_WEBHOOK_SECRET
    expect(() =>
      loadConfig({ ...baseProdEnv, STRIPE_SECRET_KEY: "sk_live_real" }),
    ).toThrow(/STRIPE_WEBHOOK_SECRET must be a Stripe webhook signing secret/);

    // Partial: STRIPE_WEBHOOK_SECRET without STRIPE_SECRET_KEY
    expect(() =>
      loadConfig({ ...baseProdEnv, STRIPE_WEBHOOK_SECRET: "whsec_real" }),
    ).toThrow(/STRIPE_SECRET_KEY must be a live-mode key/);

    // Placeholders or empty suffix fail closed
    for (const badKey of [
      "sk_live_",
      "sk_live_placeholder",
      "sk_live_change_me",
      "sk_live_your_key",
      "rk_live_replace_me",
    ]) {
      expect(() =>
        loadConfig({
          ...baseProdEnv,
          STRIPE_SECRET_KEY: badKey,
          STRIPE_WEBHOOK_SECRET: "whsec_real",
        }),
      ).toThrow(/STRIPE_SECRET_KEY must be a live-mode key/);
    }

    for (const badSecret of [
      "whsec_",
      "whsec_placeholder",
      "whsec_change_me",
      "whsec_your_secret",
    ]) {
      expect(() =>
        loadConfig({
          ...baseProdEnv,
          STRIPE_SECRET_KEY: "sk_live_real",
          STRIPE_WEBHOOK_SECRET: badSecret,
        }),
      ).toThrow(/STRIPE_WEBHOOK_SECRET must be a Stripe webhook signing secret/);
    }

    // Valid rk_live_ + whsec_ with surrounding whitespace succeeds and stores trimmed values
    const enabled = loadConfig({
      ...baseProdEnv,
      STRIPE_SECRET_KEY: "  rk_live_valid_key_123  ",
      STRIPE_WEBHOOK_SECRET: "  whsec_valid_secret_123  ",
    });
    expect(enabled.billing.enabled).toBe(true);
    expect(enabled.billing.stripeSecretKey).toBe("rk_live_valid_key_123");
    expect(enabled.billing.stripeWebhookSecret).toBe("whsec_valid_secret_123");
  });

  it("rejects test-mode Stripe keys, malformed webhook secrets, and non-HTTPS origins in production", () => {
    const baseEnv: Record<string, string> = {
      NODE_ENV: "production",
      SITE_URL: "https://www.example.com",
      VIBRESS_ENCRYPTION_KEY:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      NEWSLETTER_UNSUBSCRIBE_SECRET: "newsletter-prod-secret",
      STRIPE_SECRET_KEY: "sk_live_real",
      STRIPE_WEBHOOK_SECRET: "whsec_real",
      CORS_ORIGINS: "https://admin.example.com,https://portal.example.com",
      VIBRESS_SETUP_TOKEN: "prod-setup-token-0123456789abcdef0123456789abcdef",
    };
    const issuesFor = (overrides: Record<string, string>): string => {
      try {
        loadConfig({ ...baseEnv, ...overrides });
        return "";
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        return (err as ConfigError).issues.join("\n");
      }
    };

    for (const key of ["sk_test_real", "rk_test_real", "pk_test_real"]) {
      expect(issuesFor({ STRIPE_SECRET_KEY: key })).toContain(
        "STRIPE_SECRET_KEY must be a live-mode key",
      );
    }
    expect(issuesFor({ STRIPE_WEBHOOK_SECRET: "not-a-webhook-secret" })).toContain(
      "STRIPE_WEBHOOK_SECRET must be a Stripe webhook signing secret",
    );
    expect(issuesFor({ SITE_URL: "http://www.example.com" })).toContain(
      "All production origins must use https:",
    );
    expect(issuesFor({ PORTAL_URL: "http://portal.example.com" })).toContain(
      "All production origins must use https:",
    );
    expect(issuesFor({ API_URL: "http://api.example.com" })).toContain(
      "All production origins must use https:",
    );
    expect(
      issuesFor({ CORS_ORIGINS: "https://admin.example.com,http://portal.example.com" }),
    ).toContain("All production origins must use https:");

    // The same fixture boots cleanly with HTTPS-only values.
    expect(issuesFor({})).toBe("");
  });

  it("allows loopback HTTP origins in production while keeping public origins and payment keys strict", () => {
    const loopbackEnv: Record<string, string> = {
      NODE_ENV: "production",
      SITE_URL: "http://localhost:8899",
      ADMIN_ORIGIN: "http://127.0.0.1:8899",
      PORTAL_ORIGIN: "http://[::1]:8899",
      CORS_ORIGINS: "http://localhost:8899",
      VIBRESS_ENCRYPTION_KEY:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      NEWSLETTER_UNSUBSCRIBE_SECRET: "newsletter-prod-secret",
      STRIPE_SECRET_KEY: "sk_live_setup_e2e_fixture",
      STRIPE_WEBHOOK_SECRET: "whsec_real",
      VIBRESS_SETUP_TOKEN: "prod-setup-token-0123456789abcdef0123456789abcdef",
    };

    const config = loadConfig(loopbackEnv);
    expect(config.isProduction).toBe(true);
    expect(config.cookies.secure).toBe(true);

    // Public HTTP origins stay rejected even when loopback origins are present.
    expect(() =>
      loadConfig({ ...loopbackEnv, SITE_URL: "http://www.example.com" }),
    ).toThrow(/All production origins must use https:/);
    expect(() =>
      loadConfig({
        ...loopbackEnv,
        CORS_ORIGINS: "http://localhost:8899,http://portal.example.com",
      }),
    ).toThrow(/All production origins must use https:/);

    // The loopback exemption does not relax the payment-key guard.
    expect(() =>
      loadConfig({ ...loopbackEnv, STRIPE_SECRET_KEY: "sk_test_setup_e2e" }),
    ).toThrow(/STRIPE_SECRET_KEY must be a live-mode key/);
  });

  it("loads production with explicit secrets and CORS origins", () => {
    const config = loadConfig({
      NODE_ENV: "production",
      SITE_URL: "https://www.example.com",
      VIBRESS_ENCRYPTION_KEY:
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      NEWSLETTER_UNSUBSCRIBE_SECRET: "newsletter-prod-secret",
      STRIPE_SECRET_KEY: "sk_live_real",
      STRIPE_WEBHOOK_SECRET: "whsec_real",
      CORS_ORIGINS: "https://admin.example.com,https://portal.example.com",
      ADMIN_ORIGIN: "https://admin.example.com/",
      PORTAL_ORIGIN: "https://portal.example.com/",
      VIBRESS_SETUP_TOKEN: "prod-setup-token-0123456789abcdef0123456789abcdef",
    });

    expect(config.isProduction).toBe(true);
    expect(config.cookies.secure).toBe(true);
    expect(config.cors.origin).toEqual([
      "https://admin.example.com",
      "https://portal.example.com",
    ]);
    expect(config.cors.staffAllowedOrigins).not.toContain(
      "http://localhost:7777",
    );
    expect(config.cors.memberAllowedOrigins).not.toContain(
      "http://localhost:7777",
    );
  });

  it("rejects invalid URLs and invalid delivery modes", () => {
    expect(() => loadConfig({ SITE_URL: "not-a-url" })).toThrow(ConfigError);
    expect(() => loadConfig({ EVENT_DELIVERY_MODE: "sideways" })).toThrow(
      ConfigError,
    );
    expect(() =>
      loadConfig({ CORS_ORIGINS: "https://ok.example.com,not-a-url" }),
    ).toThrow(ConfigError);
  });

  it("defaults observability to enabled and respects explicit overrides", () => {
    const defaults = loadConfig({ NODE_ENV: "development" });
    expect(defaults.observability.metricsEnabled).toBe(true);
    expect(defaults.observability.tracingEnabled).toBe(true);

    const disabled = loadConfig({
      NODE_ENV: "development",
      METRICS_ENABLED: "false",
      TRACING_ENABLED: "false",
    });
    expect(disabled.observability.metricsEnabled).toBe(false);
    expect(disabled.observability.tracingEnabled).toBe(false);
  });

  it("configures trustProxy safely by default and respects hop counts and CIDRs", () => {
    const defaultConfig = loadConfig({ NODE_ENV: "development" });
    expect(typeof defaultConfig.trustProxy).toBe("function");
    const defaultTrustFn = defaultConfig.trustProxy as (
      addr: string,
      hop: number,
    ) => boolean;
    expect(defaultTrustFn("127.0.0.1", 0)).toBe(true);
    expect(defaultTrustFn("127.0.0.1", 1)).toBe(false);

    const hopConfig = loadConfig({
      NODE_ENV: "development",
      TRUST_PROXY: "2",
    });
    expect(typeof hopConfig.trustProxy).toBe("function");
    const hopTrustFn = hopConfig.trustProxy as (
      addr: string,
      hop: number,
    ) => boolean;
    expect(hopTrustFn("127.0.0.1", 1)).toBe(true);
    expect(hopTrustFn("127.0.0.1", 2)).toBe(false);

    const cidrConfig = loadConfig({
      NODE_ENV: "development",
      TRUST_PROXY: "127.0.0.1, 10.0.0.0/8, 172.16.0.0/12",
    });
    expect(cidrConfig.trustProxy).toEqual([
      "127.0.0.1",
      "10.0.0.0/8",
      "172.16.0.0/12",
    ]);

    const falseConfig = loadConfig({
      NODE_ENV: "development",
      TRUST_PROXY: "false",
    });
    expect(falseConfig.trustProxy).toBe(false);

    const trueConfig = loadConfig({
      NODE_ENV: "development",
      TRUST_PROXY: "true",
    });
    expect(trueConfig.trustProxy).toBe(true);
  });

  it("configures bodyLimitBytes to 1MB default and parses API_BODY_LIMIT_BYTES", () => {
    const defaultConfig = loadConfig({ NODE_ENV: "development" });
    expect(defaultConfig.bodyLimitBytes).toBe(1048576);

    const customConfig = loadConfig({
      NODE_ENV: "development",
      API_BODY_LIMIT_BYTES: "2097152",
    });
    expect(customConfig.bodyLimitBytes).toBe(2097152);
  });
});

