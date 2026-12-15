import {
  hasConfiguredPublicSiteUrl,
  resolvePublicSiteUrl,
} from "../../lib/seo-helpers";
import { getThemeSiteSettings } from "../../lib/site-settings";

export const dynamic = "force-dynamic";

export async function GET(request?: Request) {
  const site = await getThemeSiteSettings().catch(() => null);
  const authoritativeSiteUrl = site?.publicationId ? site.url : undefined;
  const isAuthoritative = hasConfiguredPublicSiteUrl(authoritativeSiteUrl);
  const siteUrl = resolvePublicSiteUrl({ siteUrl: authoritativeSiteUrl, request });
  const isIndexingEnabled =
    process.env.PUBLIC_INDEXING_ENABLED !== "false" &&
    process.env.NODE_ENV !== "test";

  const body = isIndexingEnabled
    ? `User-agent: *
Disallow: /admin
Disallow: /admin/
Disallow: /portal
Disallow: /portal/
Disallow: /api/admin/
Allow: /

Sitemap: ${siteUrl}/sitemap.xml
`
    : `User-agent: *
Disallow: /

Sitemap: ${siteUrl}/sitemap.xml
`;

  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": isAuthoritative ? "public, max-age=3600" : "no-store",
    },
  });
}
