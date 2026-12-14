import { getPreviewNavigation } from "../../../lib/preview-link-server";
import { rewritePreviewHtml } from "../../../lib/preview-links";
import { PreviewAnchor } from "../../../components/preview/PreviewAnchor";
import React from "react";
import { ThemePostProps, themeSetting } from "../../types";
import { ThemeLayout } from "./Layout";
import { ReadingProgressBar } from "../../../components/reader/ReadingProgressBar";
import { TableOfContents } from "../../../components/reader/TableOfContents";
import { CodeCopyHandler } from "../../../components/reader/CodeCopyHandler";
import { ImageLightbox } from "../../../components/reader/ImageLightbox";
import { CommentSection } from "../../../components/comments/CommentSection";
import { t } from "../../../lib/i18n";
import { buildPostJsonLd, safeJsonLdScript } from "../../../lib/seo-helpers";
import { sanitizeStudioHtml } from "@vibress/studio-utils";

export async function Post(props: ThemePostProps) {
  const post = props.post;
  const showAuthor = themeSetting(
    props.settings,
    "showAuthor",
    true,
  ) as boolean;
  const showPublicationDate = themeSetting(
    props.settings,
    "showPublicationDate",
    true,
  ) as boolean;
  const showTags = themeSetting(props.settings, "showTags", true) as boolean;

  const primaryTag = post.tags?.[0];
  const dateLocale = props.site.locale || "en";

  const jsonLd = buildPostJsonLd(post, props.site.locale, {
    primaryLocale: props.site.primaryLocale,
    enabledLocales: props.site.enabledLocales,
  });

  const readTimeMins =
    post.readingTimeMins ||
    Math.ceil(
      (post.html || post.excerpt || "")
        .replace(/<[^>]*>?/gm, "")
        .trim()
        .split(/\s+/)
        .filter(Boolean).length / 200,
    ) ||
    1;

  const previewNavigation = await getPreviewNavigation();

  return (
    <ThemeLayout settings={props.settings} site={props.site}>
      <ReadingProgressBar />
      <CodeCopyHandler />
      <ImageLightbox />

      <main id="site-main" className="site-main outer">
        <article className="article inner">
          <script
            type="application/ld+json"
            dangerouslySetInnerHTML={{
              __html: safeJsonLdScript(jsonLd),
            }}
          />

          <header className="article-header">
            {showTags && primaryTag && (
              <div className="article-tag post-card-tags">
                <span className="post-card-primary-tag">
                  <PreviewAnchor href={`/tags/${primaryTag.slug}`}>{primaryTag.name}</PreviewAnchor>
                </span>
              </div>
            )}

            <h1 className="article-title">{post.title}</h1>

            {post.excerpt && <p className="article-excerpt">{post.excerpt}</p>}

            <div className="article-byline">
              <section className="article-byline-content">
                {showAuthor && post.primaryAuthor && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "0.6rem",
                    }}
                  >
                    <span
                      className="author-avatar"
                      style={{ width: 36, height: 36, fontSize: "0.9rem" }}
                    >
                      {post.primaryAuthor.name.charAt(0).toUpperCase()}
                    </span>
                    <h4 className="author-name">
                      <PreviewAnchor href={`/authors/${post.primaryAuthor.slug}`}>
                        {post.primaryAuthor.name}
                      </PreviewAnchor>
                    </h4>
                  </div>
                )}
                <div
                  className="byline-meta-content"
                  style={{
                    display: "flex",
                    gap: "0.75rem",
                    alignItems: "center",
                  }}
                >
                  {showPublicationDate && (
                    <time
                      className="byline-meta-date"
                      dateTime={post.publishedAt}
                    >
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
                  <span style={{ opacity: 0.4 }}>&bull;</span>
                  <span className="byline-meta-date">
                    {t("post.readTime", { minutes: readTimeMins }, dateLocale)}
                  </span>
                  {props.site.commentsEnabled !== false && (
                    <>
                      <span style={{ opacity: 0.4 }}>&bull;</span>
                      <PreviewAnchor
                        href="#comments-container"
                        className="byline-meta-date"
                        style={{ textDecoration: "none", color: "inherit" }}
                      >
                        💬 {post.commentCount ?? 0} {t("comments.title", undefined, dateLocale) || "Comments"}
                      </PreviewAnchor>
                    </>
                  )}
                </div>
              </section>
            </div>
          </header>

          {post.featureImage?.url && (
            <figure className="article-image">
              <img
                src={post.featureImage.url}
                alt={post.featureImage.alt || post.title}
                loading="eager"
              />
              {post.featureImage.caption && (
                <figcaption>
                  {post.featureImage.caption.includes("<") ? (
                    <span
                      dangerouslySetInnerHTML={{
                        __html: sanitizeStudioHtml(post.featureImage.caption),
                      }}
                    />
                  ) : (
                    post.featureImage.caption
                  )}
                </figcaption>
              )}
            </figure>
          )}

          {post.toc && post.toc.length > 1 && (
            <TableOfContents items={post.toc} />
          )}

          <section className="vb-content studio-html-content">
            <div dangerouslySetInnerHTML={{ __html: rewritePreviewHtml(post.html || "", previewNavigation) }} />
          </section>

          <CommentSection
            postId={post.id}
            postSlug={post.slug}
            initialCount={post.commentCount}
            commentsEnabled={props.site.commentsEnabled !== false}
            commentAccess={(props.site.comments?.commentAccess || props.site.commentAccess || "public") as any}
            locale={dateLocale}
          />
        </article>
      </main>
    </ThemeLayout>
  );
}
