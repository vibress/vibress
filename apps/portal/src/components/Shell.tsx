import React from "react";
import { useSite } from "../lib/site";
import { usePortalLocale } from "../lib/i18n";

interface ShellProps {
  children: React.ReactNode;
  /** Vertically center the content (auth screens). */
  center?: boolean;
  /** Extra nav links (e.g. Plans / Account). */
  nav?: React.ReactNode;
}

/** Publication logo for auth cards. Renders nothing if no logo is configured. */
export function BrandLogo() {
  const site = useSite();
  if (!site?.logoUrl) return null;
  return (
    <img
      className="ap-logo"
      src={site.logoUrl}
      alt={site.title}
      decoding="async"
    />
  );
}

/** Shared portal chrome: translucent global nav + content container. */
export function Shell({ children, center = false, nav }: ShellProps) {
  const site = useSite();
  const { locale, setLocale, tp } = usePortalLocale();

  return (
    <>
      <a className="ap-skip-link" href="#portal-main">
        {tp("Skip to main content")}
      </a>
      <header className="ap-nav">
        <a className="ap-brand" href="/" aria-label={tp("Back to site")} dir="auto">
          {site?.title ?? "\u00A0"}
        </a>
        <nav className="ap-nav-links" aria-label={tp("Portal")}>
          {nav}
          <button
            type="button"
            className="ap-nav-link"
            data-testid="portal-locale-toggle"
            aria-label={tp("Switch language")}
            onClick={() => setLocale(locale === "ar" ? "en" : "ar")}
          >
            {locale === "ar" ? "English" : "العربية"}
          </button>
          <a className="ap-nav-link" href="/">
            {tp("Back to site")}
          </a>
        </nav>
      </header>
      <main id="portal-main" tabIndex={-1} className={center ? "ap-main ap-center" : "ap-main"}>
        {children}
      </main>
    </>
  );
}
