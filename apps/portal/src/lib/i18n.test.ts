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

  it("preserves literal replacement text in English and Arabic", () => {
    const title = "R&D $& $$";
    expect(translatePortal("Sign in to {title}", "en", { title })).toBe(
      "Sign in to R&D $& $$",
    );
    expect(translatePortal("Sign in to {title}", "ar", { title })).toBe(
      "تسجيل الدخول إلى R&D $& $$",
    );
  });

  it("substitutes once and preserves repeated or unknown placeholders", () => {
    expect(
      translatePortal("{first} / {second} / {first} / {missing}", "en", {
        first: "{second}",
        second: "done",
      }),
    ).toBe("{second} / done / {second} / {missing}");
    expect(translatePortal("{seconds}", "en", { seconds: 0 })).toBe("0");
  });

  it("matches parameter names literally without inherited properties", () => {
    expect(
      translatePortal("{a.b} {axb} {toString}", "en", { "a.b": "value" }),
    ).toBe("value {axb} {toString}");
  });
});
