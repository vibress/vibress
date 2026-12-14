"use client";

import React, { useState } from "react";
import { PublicationBrandImage } from "../../../components/PublicationBrandImage";
import { SubscribeModal } from "./SubscribeModal";
import { ThemeToggle } from "../../../components/reader/ThemeToggle";
import { t } from "../../../lib/i18n";
import { useMember } from "../../../lib/useMember";
import type { PreviewNavigation } from "../../../lib/preview-links";
import { toPreviewHref } from "../../../lib/preview-links";

interface HeaderNavProps {
  siteTitle: string;
  previewNavigation: PreviewNavigation | null;
  siteIcon?: string | undefined;
  siteLogo?: string | undefined;
  primaryNav?: Array<{ label: string; url: string }> | undefined;
  locale?: string | undefined;
}

export function HeaderNav({
  siteTitle,
  previewNavigation,
  siteIcon,
  siteLogo,
  primaryNav,
  locale,
}: HeaderNavProps) {
  const [isModalOpen, setIsModalOpen] = useState(false);
  const member = useMember();

  return (
    <>
      <header id="vb-head" className="vb-head outer">
        <div className="vb-head-inner inner">
          <nav className="vb-head-menu-left">
            <ul className="nav">
              {primaryNav && primaryNav.length > 0 ? (
                primaryNav.map((item, idx) => (
                  <li key={idx} className="nav-item">
                    <a href={toPreviewHref(item.url, previewNavigation)}>{item.label}</a>
                  </li>
                ))
              ) : (
                <>
                  <li className="nav-home nav-current">
                    <a href={toPreviewHref("/", previewNavigation)}>{t("nav.home", undefined, locale)}</a>
                  </li>
                  <li className="nav-about">
                    <a href={toPreviewHref(previewNavigation ? "/pages/about" : "/about", previewNavigation)}>{t("nav.about", undefined, locale)}</a>
                  </li>
                </>
              )}
            </ul>
          </nav>

          <div className="vb-head-brand">
            <a className="vb-head-logo" href={toPreviewHref("/", previewNavigation)}>
              {(siteLogo || siteIcon) && (
                <PublicationBrandImage
                  url={siteLogo || siteIcon}
                  title={siteTitle}
                  showFallbackText={false}
                  className={siteLogo ? "vb-head-logo-img" : "vb-head-logo-icon"}
                />
              )}
              <span>{siteTitle}</span>
            </a>
          </div>

          <div className="vb-head-actions">
            <ThemeToggle />

            <button
              type="button"
              className="vb-search-btn"
              aria-label={t("search.label", undefined, locale)}
              title={t("search.label", undefined, locale)}
            >
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <circle cx="11" cy="11" r="8"></circle>
                <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
              </svg>
            </button>

            {member ? (
              <a
                href="/portal/#/account"
                className="vb-head-signin"
                title={member.email}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "8px",
                }}
              >
                {member.avatarUrl && (
                  <img
                    src={member.avatarUrl}
                    alt=""
                    width={26}
                    height={26}
                    style={{
                      width: 26,
                      height: 26,
                      borderRadius: "50%",
                      objectFit: "cover",
                      boxShadow: "0 1px 4px rgba(0,0,0,0.12)",
                    }}
                  />
                )}
                <span>{member.name || t("nav.account", undefined, locale)}</span>
              </a>
            ) : (
              <>
                <a href="/portal/#/sign-in" className="vb-head-signin">
                  {t("nav.signin", undefined, locale)}
                </a>

                <button
                  type="button"
                  className="vb-head-subscribe-btn"
                  onClick={() => setIsModalOpen(true)}
                >
                  {t("nav.subscribe", undefined, locale)}
                </button>
              </>
            )}
          </div>
        </div>
      </header>

      <SubscribeModal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        siteTitle={siteTitle}
        locale={locale}
      />
    </>
  );
}
