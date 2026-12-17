import { PreviewAnchor } from "../../../components/preview/PreviewAnchor";
import React from "react";
import { ThemeAuthorArchiveProps } from "../../types";
import { ThemeLayout } from "./Layout";
import { PostCard } from "./PostCard";
import { t } from "../../../lib/i18n";

export async function AuthorArchive(props: ThemeAuthorArchiveProps) {
  const { author, posts, settings, site, pagination } = props;
  const locale = site.locale || "en";
  const isRtl = locale.toLowerCase().startsWith("ar");

  return (
    <ThemeLayout settings={settings} site={site} bodyClass="author-template">
      <main className="site-main">
        <header className="vb-page-head">
          <div className="vb-page-head-inner vb-inner">
            {(author as { profileImage?: string }).profileImage && (
              <img
                className="vb-page-head-image"
                src={(author as { profileImage?: string }).profileImage}
                alt={author.name}
              />
            )}
            <h1 className="vb-page-head-title" dir="auto">{author.name}</h1>
            <p className="vb-page-head-description" dir="auto">
              {author.bio || t("archive.authorPosts", { count: pagination.total, name: author.name }, locale)}
            </p>
          </div>
        </header>

        <div className="vb-outer">
          <div className="post-feed vb-feed vb-inner">
            {posts?.map((post) => (
              <PostCard key={post.id} post={post} locale={locale} />
            ))}
          </div>

          {pagination.pages > 1 && (
            <nav
              className="pagination"
              style={{
                marginTop: "3.5rem",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              {pagination.page > 1 ? (
                <PreviewAnchor
                  href={`/authors/${author.slug}?page=${pagination.page - 1}`}
                  className="newer-posts"
                >
                  {isRtl ? "\u2192" : "\u2190"} {t("home.newer", undefined, locale)}
                </PreviewAnchor>
              ) : (
                <span />
              )}
              <span className="page-number">
                {t("home.pageInfo", { page: pagination.page, pages: pagination.pages }, locale)}
              </span>
              {pagination.page < pagination.pages ? (
                <PreviewAnchor
                  href={`/authors/${author.slug}?page=${pagination.page + 1}`}
                  className="older-posts"
                >
                  {t("home.older", undefined, locale)} {isRtl ? "\u2190" : "\u2192"}
                </PreviewAnchor>
              ) : (
                <span />
              )}
            </nav>
          )}
        </div>
      </main>
    </ThemeLayout>
  );
}
