import { PreviewAnchor } from "../../../components/preview/PreviewAnchor";
import React from "react";
import { ThemeHomeProps, themeSetting } from "../../types";
import { ThemeLayout } from "./Layout";
import { InlineSubscribeForm } from "./InlineSubscribeForm";
import { t } from "../../../lib/i18n";

export async function Home(props: ThemeHomeProps) {
  const showPublicationCover = themeSetting(
    props.settings,
    "showPublicationCover",
    true,
  ) as boolean;
  const posts = props.posts || [];

  const dateLocale = props.site.locale || "en";
  const isRtl = dateLocale.toLowerCase().startsWith("ar");
  const heroHeadline = props.site.description || t("home.heroFallback", undefined, dateLocale);

  return (
    <ThemeLayout settings={props.settings} site={props.site}>
      {/* Full-Bleed Hero Gradient Banner */}
      {showPublicationCover && (
        <section className="site-header-gradient outer">
          <div className="inner">
            <h1 className="site-header-gradient-title" dir="auto">{heroHeadline}</h1>
            <InlineSubscribeForm variant="hero" locale={dateLocale} />
          </div>
        </section>
      )}

      {/* Main Content Feed (Horizontal Cards) */}
      <main id="site-main" className="site-main outer">
        <div className="inner">
          <div className="feed-section-header">{t("home.latest", undefined, dateLocale)}</div>

          {posts.length === 0 ? (
            <div style={{ padding: "4rem 0", opacity: 0.7 }}>
              <p>{t("home.empty", undefined, dateLocale)}</p>
            </div>
          ) : (
            <div className="post-feed-horizontal">
              {posts.map((post) => (
                <PreviewAnchor
                  key={post.id}
                  href={`/posts/${post.slug}`}
                  className="post-card-horizontal"
                >
                  {post.featureImage ? (
                    <div className="post-card-horizontal-image-link">
                      <img
                        className="post-card-horizontal-image"
                        src={post.featureImage.url}
                        alt={post.title}
                        loading="lazy"
                      />
                    </div>
                  ) : (
                    <div
                      className="post-card-horizontal-image-link"
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        color: "#475569",
                        fontSize: "1.5rem",
                        fontWeight: 800,
                      }}
                    >
                      {post.title.charAt(0)}
                    </div>
                  )}

                  <div className="post-card-horizontal-content">
                    <h2 className="post-card-horizontal-title" dir="auto">{post.title}</h2>
                    {post.excerpt && (
                      <p className="post-card-horizontal-excerpt" dir="auto">
                        {post.excerpt}
                      </p>
                    )}
                    <div className="post-card-horizontal-meta">
                      {t("home.by", undefined, dateLocale)}{" "}
                      {post.primaryAuthor?.name || props.site.title} &mdash;{" "}
                      <time dateTime={post.publishedAt}>
                        {new Date(post.publishedAt).toLocaleDateString(
                          dateLocale,
                          {
                            day: "2-digit",
                            month: "short",
                            year: "numeric",
                            timeZone: props.site.timezone || "UTC",
                          },
                        )}
                      </time>
                      {props.site.commentsEnabled !== false && typeof (post as any).commentCount === "number" && (
                        <>
                          {" "}&bull;{" "}
                          <span>
                            💬 {(post as any).commentCount}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                </PreviewAnchor>
              ))}
            </div>
          )}

          {props.pagination.pages > 1 && (
            <nav
              style={{
                marginTop: "3.5rem",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              {props.pagination.page > 1 ? (
                <PreviewAnchor
                  href={`/?page=${props.pagination.page - 1}`}
                  style={{ fontWeight: 700, color: "var(--text-primary)", textDecoration: "underline" }}
                >
                  {isRtl ? "\u2192" : "\u2190"} {t("home.newer", undefined, dateLocale)}
                </PreviewAnchor>
              ) : (
                <span />
              )}
              <span style={{ fontSize: "0.85rem", color: "var(--text-muted)" }}>
                {t("home.pageInfo", {
                  page: props.pagination.page,
                  pages: props.pagination.pages,
                }, dateLocale)}
              </span>
              {props.pagination.page < props.pagination.pages ? (
                <PreviewAnchor
                  href={`/?page=${props.pagination.page + 1}`}
                  style={{ fontWeight: 700, color: "var(--text-primary)", textDecoration: "underline" }}
                >
                  {t("home.older", undefined, dateLocale)} {isRtl ? "\u2190" : "\u2192"}
                </PreviewAnchor>
              ) : (
                <span />
              )}
            </nav>
          )}
        </div>
      </main>

      {/* Footer Newsletter & Social Section */}
      <section className="site-footer-newsletter outer">
        <div className="inner">
          <h2 className="footer-newsletter-title">{props.site.title}</h2>
          <p className="footer-newsletter-subtitle">{heroHeadline}</p>

          <InlineSubscribeForm variant="footer" locale={dateLocale} />
        </div>
      </section>
    </ThemeLayout>
  );
}
