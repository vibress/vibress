import { describe, expect, it } from "vitest";
import { assertPlatformAuthenticationMode, UnsupportedAuthenticationModeError } from "./topology";

describe("platform authentication activation boundary", () => {
  it("permits OIDC only outside production-shaped environments", () => {
    expect(assertPlatformAuthenticationMode({ PLATFORM_AUTH_MODE: "oidc", PLATFORM_ENVIRONMENT: "staging" })).toBe("oidc");
    for (const env of [
      { PLATFORM_AUTH_MODE: "oidc", NODE_ENV: "production" },
      { PLATFORM_AUTH_MODE: "oidc", PLATFORM_ENVIRONMENT: "prod" },
      { PLATFORM_AUTH_MODE: "reference", PLATFORM_ENVIRONMENT: "production" },
      {
        PLATFORM_AUTH_MODE: "oidc",
        NODE_ENV: "production",
        PLATFORM_OIDC_PRODUCTION_APPROVED: "true",
        PLATFORM_OIDC_ISSUER: "http://127.0.0.1:8080/realms/vibress",
        PLATFORM_OIDC_AUDIENCE: "vibress-api",
        PLATFORM_OIDC_CLIENT_ID: "vibress-client",
        PLATFORM_OIDC_CLIENT_SECRET: "secret",
      },
    ]) {
      expect(() => assertPlatformAuthenticationMode(env)).toThrow(UnsupportedAuthenticationModeError);
    }

    expect(
      assertPlatformAuthenticationMode({
        PLATFORM_AUTH_MODE: "oidc",
        NODE_ENV: "production",
        PLATFORM_OIDC_PRODUCTION_APPROVED: "true",
        PLATFORM_OIDC_ISSUER: "https://idp.example.com/realms/vibress",
        PLATFORM_OIDC_AUDIENCE: "vibress-api",
        PLATFORM_OIDC_CLIENT_ID: "vibress-client",
        PLATFORM_OIDC_CLIENT_SECRET: "prod-secret",
      }),
    ).toBe("oidc");
  });

  it("keeps reference mode as the nonproduction default and refuses unknown modes", () => {
    expect(assertPlatformAuthenticationMode({})).toBe("reference");
    expect(() => assertPlatformAuthenticationMode({ PLATFORM_AUTH_MODE: "test-bypass" }))
      .toThrow(UnsupportedAuthenticationModeError);
  });
});
