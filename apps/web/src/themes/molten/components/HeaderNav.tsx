import { PreviewAnchor } from "../../../components/preview/PreviewAnchor";
import React from "react";
import { PublicationBrandImage } from "../../../components/PublicationBrandImage";
import { t } from "../../../lib/i18n";
import { MemberActions } from "./MemberActions";

interface HeaderNavProps {
  siteTitle: string;
  siteLogo?: string | undefined;
  settings: Record<string, unknown>;
  primaryNav?: Array<{ label: string; url: string }> | undefined;
  locale?: string | undefined;
}

export function HeaderNav({
  siteTitle,
  siteLogo,
  settings: _settings,
  primaryNav,
  locale,
}: HeaderNavProps) {
  return (
    <header id="vb-head" className="vb-head vb-outer">
      <div className="vb-head-inner vb-inner">
        <div className="vb-head-brand">
          <div className="vb-head-brand-wrapper">
            <PreviewAnchor className="vb-head-logo" href="/">
              <PublicationBrandImage url={siteLogo} title={siteTitle} />
            </PreviewAnchor>
          </div>
          <button
            type="button"
            className="vb-search vb-icon-btn"
            aria-label={t("search.thisSite", undefined, locale)}
            data-vb-search
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
              strokeWidth="2"
              width="20"
              height="20"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"
              />
            </svg>
          </button>
          <button
            type="button"
            className="vb-burger"
            aria-label={t("menu.toggle", undefined, locale)}
          ></button>
        </div>

        <nav className="vb-head-menu">
          <ul className="nav">
            {primaryNav && primaryNav.length > 0 ? (
              primaryNav.map((item, index) => (
                <li key={`${item.url}-${index}`} className="nav-item">
                  <PreviewAnchor href={item.url}>{item.label}</PreviewAnchor>
                </li>
              ))
            ) : (
              <li className="nav-home">
                <PreviewAnchor href="/">{t("nav.home", undefined, locale)}</PreviewAnchor>
              </li>
            )}
          </ul>
        </nav>

        <div className="vb-head-actions">
          <MemberActions locale={locale} />
        </div>
      </div>
    </header>
  );
}
