import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ThemeSiteSettings } from "@vibress/theme-core";
import { HeaderNav as DefaultHeaderNav } from "../default/components/HeaderNav";
import { ThemeLayout as DefaultLayout } from "../default/components/Layout";
import { HeaderNav as MoltenHeaderNav } from "../molten/components/HeaderNav";
import { ThemeLayout as MoltenLayout } from "../molten/components/Layout";

vi.mock("../../lib/useMember", () => ({ useMember: () => null }));
vi.mock("../../lib/preview-link-server", () => ({
  getPreviewNavigation: async () => null,
}));
vi.mock("../../components/reader/ThemeToggle", () => ({ ThemeToggle: () => null }));
vi.mock("../default/components/SubscribeModal", () => ({ SubscribeModal: () => null }));
vi.mock("../molten/components/MemberActions", () => ({ MemberActions: () => null }));
vi.mock("../../components/preview/PreviewAnchor", () => ({
  PreviewAnchor: ({
    href,
    children,
    className,
    target,
    rel,
  }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a href={href} className={className} target={target} rel={rel}>
      {children}
    </a>
  ),
}));

const DEAD_FRESH_INSTALL_PATHS = [
  'href="/posts"',
  'href="/authors"',
  'href="/about"',
  'href="/pages/about"',
  'href="/pages/privacy"',
  'href="/pages/terms"',
];

describe("Public theme default navigation (fresh install)", () => {
  it("default HeaderNav fallback renders only Home and no dead links", () => {
    const html = renderToStaticMarkup(
      <DefaultHeaderNav siteTitle="Fresh Site" previewNavigation={null} />,
    );
    expect(html).toContain('href="/"');
    for (const deadHref of DEAD_FRESH_INSTALL_PATHS) {
      expect(html).not.toContain(deadHref);
    }
  });

  it("default HeaderNav renders configured primaryNav items when provided", () => {
    const html = renderToStaticMarkup(
      <DefaultHeaderNav
        siteTitle="Configured Site"
        previewNavigation={null}
        primaryNav={[
          { label: "Home", url: "/" },
          { label: "Custom Page", url: "/pages/custom" },
        ]}
      />,
    );
    expect(html).toContain('href="/"');
    expect(html).toContain('href="/pages/custom"');
    expect(html).toContain("Custom Page");
  });

  it("default ThemeLayout has zero broken header or footer links on fresh-install defaults", async () => {
    const freshSite = {
      title: "Fresh Publication",
      description: "A brand new site",
      url: "https://example.test",
      locale: "en",
      primaryNav: [{ label: "Home", url: "/" }],
      secondaryNav: [],
    } as ThemeSiteSettings;

    const tree = await DefaultLayout({
      site: freshSite,
      settings: {},
      children: <main>Hello</main>,
    });
    const html = renderToStaticMarkup(tree);

    expect(html).toContain('href="/"');
    expect(html).not.toContain("site-footer-nav");
    for (const deadHref of DEAD_FRESH_INSTALL_PATHS) {
      expect(html).not.toContain(deadHref);
    }
  });

  it("molten HeaderNav does not render a dead /pages/about link", () => {
    const html = renderToStaticMarkup(
      <MoltenHeaderNav
        siteTitle="Molten Site"
        settings={{}}
        locale="en"
        primaryNav={[]}
      />,
    );
    expect(html).toContain('href="/"');
    for (const deadHref of DEAD_FRESH_INSTALL_PATHS) {
      expect(html).not.toContain(deadHref);
    }
  });

  it("molten HeaderNav renders configured publication navigation", () => {
    const html = renderToStaticMarkup(
      <MoltenHeaderNav
        siteTitle="Molten Site"
        settings={{}}
        locale="en"
        primaryNav={[
          { label: "Articles", url: "/posts" },
          { label: "About", url: "/pages/about" },
        ]}
      />,
    );

    expect(html).toContain("Articles");
    expect(html).toContain('href="/posts"');
    expect(html).toContain("About");
    expect(html).toContain('href="/pages/about"');
  });

  it("molten ThemeLayout passes publication navigation to its header", () => {
    const html = renderToStaticMarkup(
      <MoltenLayout
        site={{
          title: "Molten Site",
          description: "",
          url: "https://example.test",
          locale: "en",
          primaryNav: [{ label: "About", url: "/pages/about" }],
        }}
        settings={{}}
      >
        <main>Content</main>
      </MoltenLayout>,
    );

    expect(html).toContain("About");
    expect(html).toContain('href="/pages/about"');
  });
});
