import React, { useEffect } from "react";
import { useAdminLocale } from "../../lib/admin-locale";
import { useSettingsHub } from "./hooks/useSettingsHub";
import { useSettingsSearch } from "./hooks/useSettingsSearch";
import { useScrollSpy } from "./hooks/useScrollSpy";
import { SETTINGS_REGISTRY } from "./settings.registry";
import { SettingsSection } from "./SettingsSection";
import { SettingsCard } from "./SettingsCard";
import { SettingsCardRow } from "./SettingsCardRow";
import { SettingsSaveBar } from "./SettingsSaveBar";
import { SettingsPermissionGate } from "./SettingsPermissionGate";
import { AdminPageHeader } from "../common/AdminPageHeader";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

// General Pillar Compact Cards
import { PublicationInfoCard } from "./general/PublicationInfoCard";
import { LocalizationCard } from "./general/LocalizationCard";
import { MetadataSocialCard } from "./general/MetadataSocialCard";
import { SitePrivacyCard } from "./general/SitePrivacyCard";
import { StaffOverviewCard } from "./general/StaffOverviewCard";

// Site Pillar Compact Cards
import { SiteIdentityCard } from "./site/SiteIdentityCard";
import { NavigationManagerCard } from "./site/NavigationManagerCard";
import { SocialLinksCard } from "./site/SocialLinksCard";
import { ThemesManagerCard } from "./site/ThemesManagerCard";
import { AnnouncementBarCard } from "./site/AnnouncementBarCard";

// Membership Pillar Compact Cards
import { PortalAccessCard } from "./membership/PortalAccessCard";
import { SubscriptionTiersCard } from "./membership/SubscriptionTiersCard";
import { OffersPromotionsCard } from "./membership/OffersPromotionsCard";

// Growth Pillar Compact Cards
import { NewslettersConfigCard } from "./growth/NewslettersConfigCard";
import { AnalyticsTrackingCard } from "./growth/AnalyticsTrackingCard";
import { CommunityDiscussionsCard } from "./growth/CommunityDiscussionsCard";
import { RecommendationsCard } from "./growth/RecommendationsCard";

// Advanced Pillar Compact Cards
import { CodeInjectionCard } from "./advanced/CodeInjectionCard";
import { IntegrationsPlatformCard } from "./advanced/IntegrationsPlatformCard";
import { SystemDiagnosticsCard } from "./advanced/SystemDiagnosticsCard";
import { ImportExportCard } from "./advanced/ImportExportCard";
import { AuditLogsCard } from "./advanced/AuditLogsCard";
import { DangerZoneCard } from "./advanced/DangerZoneCard";

import {
  Sliders,
  Layout,
  CreditCard,
  Sparkles,
  Cpu,
  Search,
  ArrowUp,
  X,
  Database,
} from "lucide-react";

interface SettingsHubProps {
  initialSection?: string | undefined;
  can?: ((perm: string) => boolean) | undefined;
  onNavigate?: ((path: string) => void) | undefined;
}

const SECTION_IDS = SETTINGS_REGISTRY.map((p) => p.id);

const CARD_PERMISSIONS: Record<string, string> = {
  "publication-info": "settings.manage",
  "localization": "settings.manage",
  "metadata-social": "settings.manage",
  "site-privacy": "settings.manage",
  "staff-overview": "users.read",
  "design-branding": "settings.manage",
  "navigation-manager": "settings.manage",
  "social-links": "settings.manage",
  "themes-manager": "themes.manage",
  "announcement-bar": "settings.manage",
  "portal-access": "members.manage",
  "subscription-tiers": "billing.manage",
  "offers-promotions": "offers.manage",
  "newsletters-config": "email.manage",
  "analytics-tracking": "analytics.read",
  "community-discussions": "comments.manage",
  "recommendations-card": "recommendations.manage",
  "content-models": "posts.read",
  "code-injection": "settings.manage",
  "integrations-platform": "integrations.manage",
  "system-diagnostics": "system.read",
  "import-export": "imports.manage",
  "audit-logs": "audit.read",
  "danger-zone": "system.manage",
};


const getPillarIcon = (iconName: string) => {
  switch (iconName) {
    case "Sliders":
      return <Sliders className="h-4 w-4" />;
    case "Layout":
      return <Layout className="h-4 w-4" />;
    case "CreditCard":
      return <CreditCard className="h-4 w-4" />;
    case "Sparkles":
      return <Sparkles className="h-4 w-4" />;
    case "Cpu":
      return <Cpu className="h-4 w-4" />;
    default:
      return <Sliders className="h-4 w-4" />;
  }
};

export const SettingsHub: React.FC<SettingsHubProps> = ({
  initialSection,
  can,
  onNavigate,
}) => {
  const { tr } = useAdminLocale();
  const {
    general,
    site,
    membership,
    growth,
    advanced,
    loading,
    saving,
    isDirty,
    dirtyCount,
    globalSuccess,
    globalError,
    saveAllDirty,
    discardAllDirty,
  } = useSettingsHub();

  const { query, setQuery, filteredPillars, highlightedCardId } =
    useSettingsSearch();

  const { activeSection, scrollToSection } = useScrollSpy(SECTION_IDS, 48, !loading, query);

  // Jump to initial anchor on load or route change
  useEffect(() => {
    if (typeof window !== "undefined" && window.location.pathname.includes("localization")) {
      setTimeout(() => {
        const el = document.getElementById("general-localization");
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
        } else if (initialSection && SECTION_IDS.includes(initialSection as any)) {
          scrollToSection(initialSection, false);
        }
      }, 100);
    } else if (initialSection && SECTION_IDS.includes(initialSection as any)) {
      setTimeout(() => scrollToSection(initialSection, false), 50);
    }
  }, [initialSection, scrollToSection]);

  const isCardVisible = (cardId: string) => {
    const permission = CARD_PERMISSIONS[cardId];
    return filteredPillars.some((p) => p.cards.some((card) => card.id === cardId))
      && (!permission || !can || can(permission));
  };

  const isPillarVisible = (pillarId: string) => {
    return filteredPillars.some((p) =>
      p.id === pillarId && p.cards.some((card) => isCardVisible(card.id)),
    );
  };

  const visibleResultCount = filteredPillars.reduce(
    (count, pillar) => count + pillar.cards.filter((card) => isCardVisible(card.id)).length,
    0,
  );

  if (loading) {
    return (
      <div className="space-y-6 animate-pulse">
        <div className="h-12 w-full bg-card/60 rounded-xl border border-border/60" />
        <div className="space-y-4">
          <div className="h-6 w-40 bg-muted rounded" />
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="h-44 bg-card/60 rounded-xl border border-border/60" />
            <div className="h-44 bg-card/60 rounded-xl border border-border/60" />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-7xl space-y-8 pb-28">
      {/* Page Header */}
      <AdminPageHeader
        title={tr("Settings")}
        description={tr("Manage publication preferences, membership, theme, and system options.")}
      />

      {/* In-flow section navigation: no sticky overlay, blur, or translucent content. */}
      <div id="settings-section-navigation" className="flex min-w-0 flex-col gap-3 border-b border-border/70 pb-3 lg:flex-row lg:items-center lg:justify-between lg:gap-6">
        <nav
          aria-label={tr("Settings sections")}
          className="flex min-w-0 flex-1 items-center gap-5 overflow-x-auto no-scrollbar"
        >
          {SETTINGS_REGISTRY.filter((pillar) => isPillarVisible(pillar.id)).map((pillar) => {
            const isActive = activeSection === pillar.id && !query.trim();
            return (
              <a
                key={pillar.id}
                href={`/admin/settings/${pillar.id}`}
                aria-current={isActive ? "location" : undefined}
                onClick={(event) => {
                  event.preventDefault();
                  scrollToSection(pillar.id, true);
                }}
                className={`inline-flex min-h-11 shrink-0 items-center gap-2 border-b-2 px-1 text-sm font-medium whitespace-nowrap transition-colors focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ${
                  isActive
                    ? "border-foreground text-foreground"
                    : "border-transparent text-muted-foreground hover:border-border hover:text-foreground"
                }`}
              >
                {getPillarIcon(pillar.iconName)}
                <span>{tr(pillar.title)}</span>
              </a>
            );
          })}
        </nav>

        <div className="relative w-full shrink-0 lg:w-64">
          <Search
            className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={tr("Filter settings...")}
            aria-label={tr("Filter settings...")}
            className="min-h-11 rounded-lg border-border bg-background ps-10 pe-11 text-sm"
          />
          {query && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              onClick={() => setQuery("")}
              aria-label={tr("Clear search")}
              className="absolute end-1 top-1/2 -translate-y-1/2 text-muted-foreground"
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>

      {[
        { label: tr("General settings"), error: general.error },
        { label: tr("Site"), error: site.error },
        { label: tr("Membership"), error: membership.error },
        { label: tr("Growth"), error: growth.error },
        { label: tr("Advanced"), error: advanced.error },
      ].some(item => item.error) && !globalSuccess && (
        <div role="alert" className="space-y-1 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm">
          <p className="font-semibold text-destructive">{tr("Some settings need attention")}</p>
          {[
            { label: tr("General settings"), error: general.error },
            { label: tr("Site"), error: site.error },
            { label: tr("Membership"), error: membership.error },
            { label: tr("Growth"), error: growth.error },
            { label: tr("Advanced"), error: advanced.error },
          ].filter(item => item.error).map(item => (
            <p key={item.label} className="text-foreground">
              <span className="font-medium">{item.label}:</span> {item.error}
            </p>
          ))}
        </div>
      )}

      {query.trim() && visibleResultCount === 0 && (
        <div role="status" className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-card px-5 py-12 text-center">
          <Search className="size-6 text-muted-foreground" aria-hidden="true" />
          <h2 className="text-base font-semibold">{tr("No settings found")}</h2>
          <p className="max-w-md text-sm text-muted-foreground">{tr("Try a different keyword or clear your search to browse all settings.")}</p>
          <Button type="button" variant="outline" onClick={() => setQuery("")}>{tr("Clear search")}</Button>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 1. GENERAL SETTINGS PILLAR                                                */}
      {/* ========================================================================= */}
      {isPillarVisible("general") && (
        <SettingsSection
          id="general"
          title={tr("General settings")}
          description={tr("Publication identity, localization, social metadata, and team permissions.")}
          icon={getPillarIcon("Sliders")}
        >
          {isCardVisible("publication-info") && (
            <SettingsPermissionGate permission="settings.manage" can={can}>
              <PublicationInfoCard
                title={general.settings.title}
                tagline={general.settings.tagline}
                description={general.settings.description}
                onChange={(key, val) => general.updateField(key, val)}
                isHighlighted={highlightedCardId === "publication-info"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("localization") && (
            <SettingsPermissionGate permission="settings.manage" can={can}>
              <LocalizationCard
                locale={general.settings.locale}
                timezone={general.settings.timezone}
                onSaved={(primaryLocale) => general.syncSavedLocale(primaryLocale)}
                onChange={(key, val) => general.updateField(key, val)}
                isHighlighted={highlightedCardId === "localization"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("metadata-social") && (
            <SettingsPermissionGate permission="settings.manage" can={can}>
              <MetadataSocialCard
                title={general.settings.title}
                description={general.settings.description}
                isHighlighted={highlightedCardId === "metadata-social"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("site-privacy") && (
            <SettingsPermissionGate permission="settings.manage" can={can}>
              <SitePrivacyCard
                isPrivate={general.settings.isPrivate}
                password={general.settings.password}
                onChange={(key, val) => general.updateField(key, val as any)}
                isHighlighted={highlightedCardId === "site-privacy"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("staff-overview") && (
            <SettingsPermissionGate permission="users.read" can={can}>
              <StaffOverviewCard
                isHighlighted={highlightedCardId === "staff-overview"}
              />
            </SettingsPermissionGate>
          )}
        </SettingsSection>
      )}

      {/* ========================================================================= */}
      {/* 2. SITE PILLAR                                                            */}
      {/* ========================================================================= */}
      {isPillarVisible("site") && (
        <SettingsSection
          id="site"
          title={tr("Site")}
          description={tr("Visual presentation, theme selection, navigation menus, and public announcement banners.")}
          icon={getPillarIcon("Layout")}
        >
          {isCardVisible("design-branding") && (
            <SettingsPermissionGate permission="settings.manage" can={can}>
              <SiteIdentityCard
                iconUrl={site.settings.iconUrl}
                logoUrl={site.settings.logoUrl}
                onChange={(key, val) => site.updateField(key, val)}
                isHighlighted={highlightedCardId === "design-branding"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("navigation-manager") && (
            <SettingsPermissionGate permission="settings.manage" can={can}>
              <NavigationManagerCard
                primaryNav={site.settings.primaryNav}
                secondaryNav={site.settings.secondaryNav}
                onChangePrimary={(items) =>
                  site.updateField("primaryNav", items)
                }
                onChangeSecondary={(items) =>
                  site.updateField("secondaryNav", items)
                }
                isHighlighted={highlightedCardId === "navigation-manager"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("social-links") && (
            <SettingsPermissionGate permission="settings.manage" can={can}>
              <SocialLinksCard
                links={site.settings.socialLinks ?? []}
                onChange={(links) => site.updateField("socialLinks", links)}
                isHighlighted={highlightedCardId === "social-links"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("themes-manager") && (
            <SettingsPermissionGate permission="themes.manage" can={can}>
              <ThemesManagerCard
                isHighlighted={highlightedCardId === "themes-manager"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("announcement-bar") && (
            <SettingsPermissionGate permission="settings.manage" can={can}>
              <AnnouncementBarCard
                enabled={site.settings.announcementEnabled}
                text={site.settings.announcementText}
                url={site.settings.announcementUrl}
                onChange={(key, val) => site.updateField(key, val as any)}
                isHighlighted={highlightedCardId === "announcement-bar"}
              />
            </SettingsPermissionGate>
          )}
        </SettingsSection>
      )}

      {/* ========================================================================= */}
      {/* 3. MEMBERSHIP PILLAR                                                      */}
      {/* ========================================================================= */}
      {isPillarVisible("membership") && (
        <SettingsSection
          id="membership"
          title={tr("Membership")}
          description={tr("Reader subscriptions, member access levels, Stripe Connect payments, and promotional offers.")}
          icon={getPillarIcon("CreditCard")}
        >
          {isCardVisible("portal-access") && (
            <SettingsPermissionGate permission="members.manage" can={can}>
              <PortalAccessCard
                signupEnabled={membership.settings.signupEnabled}
                defaultNewsletterOptIn={
                  membership.settings.defaultNewsletterOptIn
                }
                memberSessionTtlHours={
                  membership.settings.memberSessionTtlHours
                }
                onChange={(key, val) => membership.updateField(key, val as any)}
                isHighlighted={highlightedCardId === "portal-access"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("subscription-tiers") && (
            <SettingsPermissionGate permission="billing.manage" can={can}>
              <SubscriptionTiersCard
                currency={membership.settings.currency}
                stripeConnected={membership.settings.stripeConnected}
                isHighlighted={highlightedCardId === "subscription-tiers"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("offers-promotions") && (
            <SettingsPermissionGate permission="offers.manage" can={can}>
              <OffersPromotionsCard
                isHighlighted={highlightedCardId === "offers-promotions"}
              />
            </SettingsPermissionGate>
          )}
        </SettingsSection>
      )}

      {/* ========================================================================= */}
      {/* 4. GROWTH PILLAR                                                          */}
      {/* ========================================================================= */}
      {isPillarVisible("growth") && (
        <SettingsSection
          id="growth"
          title={tr("Growth")}
          description={tr("Audience acquisition, email newsletter delivery, privacy-first analytics, and member discussions.")}
          icon={getPillarIcon("Sparkles")}
        >
          {isCardVisible("newsletters-config") && (
            <SettingsPermissionGate permission="email.manage" can={can}>
              <NewslettersConfigCard
                fromName={growth.settings.fromName}
                fromEmail={growth.settings.fromEmail}
                smtpHost={growth.settings.smtpHost}
                onChange={(key, val) => growth.updateField(key, val)}
                isHighlighted={highlightedCardId === "newsletters-config"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("analytics-tracking") && (
            <SettingsPermissionGate permission="analytics.read" can={can}>
              <AnalyticsTrackingCard
                gaId={growth.settings.gaId}
                plausibleDomain={growth.settings.plausibleDomain}
                posthogKey={growth.settings.posthogKey}
                onChange={(key, val) => growth.updateField(key, val)}
                isHighlighted={highlightedCardId === "analytics-tracking"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("community-discussions") && (
            <SettingsPermissionGate permission="comments.manage" can={can}>
              <CommunityDiscussionsCard
                commentAccess={growth.settings.commentAccess}
                preModeration={growth.settings.preModeration}
                onChange={(key, val) => growth.updateField(key, val as any)}
                isHighlighted={highlightedCardId === "community-discussions"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("recommendations-card") && (
            <SettingsPermissionGate
              permission="recommendations.manage"
              can={can}
            >
              <RecommendationsCard
                isHighlighted={highlightedCardId === "recommendations-card"}
              />
            </SettingsPermissionGate>
          )}
        </SettingsSection>
      )}

      {/* ========================================================================= */}
      {/* 5. ADVANCED PILLAR                                                        */}
      {/* ========================================================================= */}
      {isPillarVisible("advanced") && (
        <SettingsSection
          id="advanced"
          title={tr("Advanced")}
          description={tr("Code injection, developer APIs & webhooks, system maintenance, data import/export, and audit logs.")}
          icon={getPillarIcon("Cpu")}
        >
          {isCardVisible("content-models") && (
            <SettingsPermissionGate permission="posts.read" can={can}>
              <SettingsCard id="advanced-content-models" isHighlighted={highlightedCardId === "content-models"}>
                <SettingsCardRow
                  icon={<Database className="h-4 w-4" />}
                  title={tr("Content Models")}
                  description={tr("Define structured content types, fields, relations and their validation rules.")}
                  actionLabel={tr("Manage models")}
                  onAction={() => onNavigate?.("/admin/settings/advanced/content-models")}
                  disabled={!onNavigate}
                />
              </SettingsCard>
            </SettingsPermissionGate>
          )}

          {isCardVisible("code-injection") && (
            <SettingsPermissionGate permission="settings.manage" can={can}>
              <CodeInjectionCard
                headerCode={advanced.settings.headerCode}
                footerCode={advanced.settings.footerCode}
                onChange={(key, val) => advanced.updateField(key, val)}
                isHighlighted={highlightedCardId === "code-injection"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("integrations-platform") && (
            <SettingsPermissionGate permission="integrations.manage" can={can}>
              <IntegrationsPlatformCard
                isHighlighted={highlightedCardId === "integrations-platform"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("system-diagnostics") && (
            <SettingsPermissionGate permission="system.read" can={can}>
              <SystemDiagnosticsCard
                isHighlighted={highlightedCardId === "system-diagnostics"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("import-export") && (
            <SettingsPermissionGate permission="imports.manage" can={can}>
              <ImportExportCard
                isHighlighted={highlightedCardId === "import-export"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("audit-logs") && (
            <SettingsPermissionGate permission="audit.read" can={can}>
              <AuditLogsCard
                isHighlighted={highlightedCardId === "audit-logs"}
              />
            </SettingsPermissionGate>
          )}

          {isCardVisible("danger-zone") && (
            <SettingsPermissionGate permission="system.manage" can={can}>
              <DangerZoneCard
                isHighlighted={highlightedCardId === "danger-zone"}
              />
            </SettingsPermissionGate>
          )}
        </SettingsSection>
      )}

      <div className="flex justify-center pb-3">
        <a href="#settings-section-navigation" className="inline-flex min-h-11 items-center gap-2 rounded-md px-4 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <ArrowUp className="size-4" aria-hidden="true" />
          {tr("Back to settings sections")}
        </a>
      </div>

      {/* Floating Save / Discard Action Bar */}
      <SettingsSaveBar
        isDirty={isDirty}
        dirtyCount={dirtyCount}
        saving={saving}
        onSave={saveAllDirty}
        onDiscard={discardAllDirty}
        successMsg={globalSuccess}
        errorMsg={globalSuccess ? null : globalError ?? general.error ?? site.error ?? membership.error ?? growth.error ?? advanced.error ?? null}
      />
    </div>
  );
};
