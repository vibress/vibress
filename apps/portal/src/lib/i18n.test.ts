import { describe, expect, it } from "vitest";
import { getPortalDirection, normalizePortalLocale, translatePortal } from "./i18n";

describe("Portal i18n", () => {
  it("normalizes supported locales and computes RTL direction for Arabic", () => {
    expect(normalizePortalLocale("ar-SA")).toBe("ar");
    expect(normalizePortalLocale(" ar_EG ")).toBe("ar");
    expect(normalizePortalLocale("en-US")).toBe("en");
    expect(normalizePortalLocale(undefined)).toBe("en");
    expect(getPortalDirection("ar_EG")).toBe("rtl");
    expect(getPortalDirection("ar")).toBe("rtl");
    expect(getPortalDirection("en")).toBe("ltr");
  });

  it("translates portal copy and interpolates parameters in EN and AR", () => {
    expect(translatePortal("Account", "en")).toBe("Account");
    expect(translatePortal("Account", "ar")).toBe("الحساب");
    expect(
      translatePortal("We sent a sign-in link to {email}", "ar", {
        email: "test@example.com",
      }),
    ).toContain("test@example.com");
  });
});
