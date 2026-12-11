import { getPreviewNavigation } from "../../../lib/preview-link-server";
import { rewritePreviewHtml } from "../../../lib/preview-links";
import { PreviewAnchor } from "../../../components/preview/PreviewAnchor";
import React from "react";
import { ThemePostProps, themeSetting } from "../../types";
import { ThemeLayout } from "./Layout";
import { CommentSection } from "../../../components/comments/CommentSection";
import { sanitizeStudioHtml } from "@vibress/studio-utils";

export async function Post(props: ThemePostProps) {
  const post = props.post;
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

  const previewNavigation = await getPreviewNavigation();

  return (
    <ThemeLayout settings={props.settings} site={props.site}>
      <main className="vb-main vb-outer">
        <article className="vb-article vb-inner">
          <header className="vb-article-header">
            {post.tags?.[0] && (
              <span className="vb-article-tag">{post.tags[0].name}</span>
            )}

            <h1 className="vb-article-title gh-article-title">{post.title}</h1>

            {post.excerpt && (
              <p className="vb-article-excerpt">{post.excerpt}</p>
            )}

            <div className="vb-meta-share">
              {showAuthor && post.primaryAuthor && (
                <div className="vb-article-author-name">
                  {post.primaryAuthor.name}
                </div>
              )}
              {showPublicationDate && (
                <time
                  className="vb-article-meta-date"
                  dateTime={post.publishedAt}
                >
                  {new Date(post.publishedAt).toLocaleDateString(dateLocale, {
                    year: "numeric",
                    month: "long",
                    day: "numeric",
                    timeZone: props.site.timezone || "UTC",
                  })}
                </time>
              )}
              {props.site.commentsEnabled !== false && (
                <PreviewAnchor
                  href="#comments-container"
                  className="vb-article-meta-date"
                  style={{ textDecoration: "none", opacity: 0.8 }}
                >
                  {post.commentCount ?? 0} {dateLocale.startsWith("ar") ? "تعليقات" : "comments"}
                </PreviewAnchor>
              )}
            </div>
          </header>

          {post.featureImage?.url && (
            <figure className="vb-article-image">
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
