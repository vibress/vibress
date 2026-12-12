import { PreviewAnchor } from "../../../components/preview/PreviewAnchor";
import React from "react";
import { isValidHexColor, type ThemeSiteSettings } from "@vibress/theme-core";
import { HeaderNav } from "./HeaderNav";
import { getPreviewNavigation } from "../../../lib/preview-link-server";
import { SocialLinks } from "../../../components/SocialLinks";
import { t } from "../../../lib/i18n";

interface ThemeLayoutProps {
  children: React.ReactNode;
  site: ThemeSiteSettings;
  settings: Record<string, unknown>;
}

export async function ThemeLayout({
  children,
  site,
  settings,
}: ThemeLayoutProps) {
  const extendedSite = site as unknown as Record<string, unknown>;
  const accentColor = isValidHexColor(settings.accentColor)
    ? settings.accentColor.trim()
    : "#f05230";
  // Subscribe controls need an opaque background to make contrast independent
  // of the surrounding surface. Keep the configured accent elsewhere.
  const hex = accentColor.slice(1);
  const buttonHex = hex.length <= 4 ? Array.from(hex.slice(0, 3), (digit) => digit.repeat(2)).join("") : hex.slice(0, 6);
  const linearChannel = (start: number) => {
    const channel = Number.parseInt(buttonHex.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  };
  const buttonLuminance = 0.2126 * linearChannel(0) + 0.7152 * linearChannel(2) + 0.0722 * linearChannel(4);
  const buttonText = buttonLuminance >= Math.sqrt(0.05 * 1.05) - 0.05 ? "#000000" : "#ffffff";
  const siteIcon = (extendedSite.iconUrl || extendedSite.icon) as
    string | undefined;
  const siteLogo = extendedSite.logoUrl as string | undefined;
  const primaryNav = extendedSite.primaryNav as
    Array<{ label: string; url: string }> | undefined;
  const secondaryNav = extendedSite.secondaryNav as
    Array<{ label: string; url: string }> | undefined;

  const previewNavigation = await getPreviewNavigation();

  return (
    <div data-theme="vibress-default" data-accent={accentColor}>
      <link
        rel="stylesheet"
        href="/theme-assets/vibress-default/1.0.0/casper.css?v=3"
      />
      <style
        dangerouslySetInnerHTML={{
          __html: `
        :root {
          --vb-accent-color: ${accentColor};
          --vb-subscribe-bg: #${buttonHex};
          --vb-subscribe-text: ${buttonText};
          --accent-color: ${accentColor};
          --brand-pink: ${accentColor};
          --brand-pink-hover: ${accentColor};
          --brand-pink-light: color-mix(in srgb, var(--vb-accent-color) 8%, transparent);
        }
      `,
        }}
      />

      <div className="viewport">
        <HeaderNav
          siteTitle={site.title}
          previewNavigation={previewNavigation}
          siteIcon={siteIcon}
          siteLogo={siteLogo}
          primaryNav={primaryNav}
          locale={site.locale}
        />

        <div className="site-content">{children}</div>

        <footer className="site-footer-bottom outer">
          <div className="site-footer-bottom-inner inner">
            <div className="site-footer-brand">{site.title}</div>
            {secondaryNav && secondaryNav.length > 0 ? (
              <div
                className="site-footer-nav"
                style={{ display: "flex", gap: "16px" }}
              >
                {secondaryNav.map((item, idx) => (
                  <PreviewAnchor key={idx} href={item.url}>
                    {item.label}
                  </PreviewAnchor>
                ))}
              </div>
            ) : null}
            <SocialLinks links={site.socialLinks} locale={site.locale} />
            <div>
              <PreviewAnchor href="/portal/#/sign-in">{t("nav.signup", undefined, site.locale)}</PreviewAnchor>
            </div>
            <div>
              <PreviewAnchor
                href="https://vibress.com"
                target="_blank"
                rel="noopener noreferrer"
              >
                {t("footer.poweredBy", undefined, site.locale)}
              </PreviewAnchor>
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}
