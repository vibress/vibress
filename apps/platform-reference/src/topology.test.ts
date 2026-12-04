import { describe, expect, it } from "vitest";
import { assertPlatformAuthenticationMode, UnsupportedAuthenticationModeError } from "./topology";

describe("platform authentication activation boundary", () => {
  it("permits OIDC only outside production-shaped environments", () => {
    expect(assertPlatformAuthenticationMode({ PLATFORM_AUTH_MODE: "oidc", PLATFORM_ENVIRONMENT: "staging" })).toBe("oidc");
    for (const env of [
      { PLATFORM_AUTH_MODE: "oidc", NODE_ENV: "production" },
      { PLATFORM_AUTH_MODE: "oidc", PLATFORM_ENVIRONMENT: "prod" },
      { PLATFORM_AUTH_MODE: "reference", PLATFORM_ENVIRONMENT: "production" },
    ]) {
      expect(() => assertPlatformAuthenticationMode(env)).toThrow(UnsupportedAuthenticationModeError);
    }
  });

  it("keeps reference mode as the nonproduction default and refuses unknown modes", () => {
    expect(assertPlatformAuthenticationMode({})).toBe("reference");
    expect(() => assertPlatformAuthenticationMode({ PLATFORM_AUTH_MODE: "test-bypass" }))
      .toThrow(UnsupportedAuthenticationModeError);
  });
});
