import { PreviewAnchor } from "../../../components/preview/PreviewAnchor";
import React from "react";
import { isValidHexColor, type ThemeSiteSettings } from "@vibress/theme-core";
import { HeaderNav } from "./HeaderNav";
import { SocialLinks } from "../../../components/SocialLinks";
import { t } from "../../../lib/i18n";

interface ThemeLayoutProps {
  children: React.ReactNode;
  site: ThemeSiteSettings & {
    primaryNav?: Array<{ label: string; url: string }> | undefined;
  };
  settings: Record<string, unknown>;
  bodyClass?: string;
}

export function ThemeLayout({
  children,
  site,
  settings,
  bodyClass = "",
}: ThemeLayoutProps) {
  const accentColor =
    isValidHexColor(settings.accentColor) ? settings.accentColor.trim() : "#f05230";

  const navLayout =
    settings.navigationLayout === "Logo on the left"
      ? "left-logo"
      : settings.navigationLayout === "Logo in the middle"
        ? "middle-logo"
        : "stacked";

  const titleFont =
    settings.titleFont === "Elegant serif" ? "has-serif-title" : "";
  const bodyFont =
    settings.bodyFont === "Elegant serif" ? "has-serif-body" : "";

  return (
    <div
      data-theme="vibress-molten"
      data-accent={accentColor}
      className={`is-head-${navLayout} ${titleFont} ${bodyFont} ${bodyClass}`}
    >
      <link
        rel="stylesheet"
        href="/theme-assets/vibress-molten/1.0.0/screen.css"
      />
      <style
        dangerouslySetInnerHTML={{
          __html: `
        :root {
          --vb-accent-color: ${accentColor};
          --accent-color: ${accentColor};
          --brand-pink: ${accentColor};
        }
      `,
        }}
      />

      <div className="vb-site">
        <HeaderNav
          siteTitle={site.title}
          siteLogo={site.logoUrl}
          settings={settings}
          primaryNav={site.primaryNav}
          locale={site.locale}
        />

        <div className="site-content">{children}</div>

        <footer className="vb-foot vb-outer">
          <div className="vb-foot-inner vb-inner">
            <div className="vb-copyright">
              {site.title} © {new Date().getFullYear()}
            </div>
            <div className="vb-foot-center">
              <SocialLinks links={site.socialLinks} locale={site.locale} className="vb-social-links" />
            </div>
            <div className="vb-powered-by">
              <PreviewAnchor
                href="https://vibress.com/"
                target="_blank"
                rel="noopener noreferrer"
              >
                {t("footer.poweredBy", undefined, site.locale)}
              </PreviewAnchor>
            </div>
          </div>
        </footer>
      </div>

      <script src="/theme-assets/vibress-molten/1.0.0/main.min.js"></script>
    </div>
  );
}
