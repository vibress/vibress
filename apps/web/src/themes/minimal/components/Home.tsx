import { PreviewAnchor } from "../../../components/preview/PreviewAnchor";
import React from "react";
import { ThemeHomeProps, themeSetting } from "../../types";
import { ThemeLayout } from "./Layout";
import { t } from "../../../lib/i18n";

export async function Home(props: ThemeHomeProps) {
  const showPublicationDate = themeSetting(
    props.settings,
    "showPublicationDate",
    true,
  ) as boolean;
  const showAuthor = themeSetting(
    props.settings,
    "showAuthor",
    true,
  ) as boolean;
  const dateLocale = props.site.locale || "en";
  const isRtl = dateLocale.toLowerCase().startsWith("ar");

  return (
    <ThemeLayout settings={props.settings} site={props.site}>
      <main className="vb-main">
        <section className="vb-container vb-outer">
          <div className="vb-container-inner vb-inner">
            <h2 className="vb-container-title">{t("home.latestWriting", undefined, dateLocale)}</h2>

            {props.posts.length === 0 ? (
              <p style={{ opacity: 0.6, padding: "3rem 0" }}>
                {t("home.emptyShort", undefined, dateLocale)}
              </p>
            ) : (
              <div className="vb-feed">
                {props.posts.map((post) => (
                  <article key={post.id} className="vb-card">
                    <PreviewAnchor className="vb-card-link" href={`/posts/${post.slug}`}>
                      {post.featureImage && (
                        <figure className="vb-card-image">
                          <img
                            src={post.featureImage.url}
                            alt={post.featureImage.alt || post.title}
                            loading="lazy"
                          />
                        </figure>
                      )}
                      <div className="vb-card-wrapper">
                        {post.tags?.[0] && (
                          <span
                            className="vb-article-tag"
                            style={{ marginBottom: "0.4rem" }}
                          >
                            {post.tags[0].name}
                          </span>
                        )}
                        <h2 className="vb-card-title">{post.title}</h2>
                        {post.excerpt && (
                          <p className="vb-card-excerpt">{post.excerpt}</p>
                        )}
                        <footer className="vb-card-meta">
                          {showAuthor && post.primaryAuthor && (
                            <span style={{ marginInlineEnd: "0.75rem" }}>
                              {post.primaryAuthor.name}
                            </span>
                          )}
                          {showPublicationDate && (
                            <time dateTime={post.publishedAt}>
                              {new Date(post.publishedAt).toLocaleDateString(
                                dateLocale,
                                {
                                  year: "numeric",
                                  month: "short",
                                  day: "numeric",
                                  timeZone: props.site.timezone || "UTC",
                                },
                              )}
                            </time>
                          )}
                          {props.site.commentsEnabled !== false && typeof (post as any).commentCount === "number" && (
                            <span style={{ marginInlineStart: "0.75rem", opacity: 0.7 }}>
                              {(post as any).commentCount} {dateLocale.startsWith("ar") ? "تعليقات" : "comments"}
                            </span>
                          )}
                        </footer>
                      </div>
                    </PreviewAnchor>
                  </article>
                ))}
              </div>
            )}

            {props.pagination.pages > 1 && (
              <div className="vb-more">
                {props.pagination.page < props.pagination.pages ? (
                  <PreviewAnchor href={`/?page=${props.pagination.page + 1}`}>
                    {t("home.olderArticles", undefined, dateLocale)} {isRtl ? "\u2190" : "\u2192"}
                  </PreviewAnchor>
                ) : (
                  <PreviewAnchor href={`/?page=${props.pagination.page - 1}`}>
                    {isRtl ? "\u2192" : "\u2190"} {t("home.newerArticles", undefined, dateLocale)}
                  </PreviewAnchor>
                )}
              </div>
            )}
          </div>
        </section>
      </main>
    </ThemeLayout>
  );
}
