import { PreviewAnchor } from "../../../components/preview/PreviewAnchor";
import { ThemeTagArchiveProps, themeSetting } from "../../types";
import { ThemeLayout } from "./Layout";
import { t } from "../../../lib/i18n";

export async function TagArchive(props: ThemeTagArchiveProps) {
  const { tag, posts, pagination } = props;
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
  const dateLocale = props.site.locale || "en";
  const isRtl = dateLocale.toLowerCase().startsWith("ar");

  return (
    <ThemeLayout settings={props.settings} site={props.site}>
      <main>
        <header className="article-header">
          <h1 className="article-title">#{tag.name}</h1>
          {tag.description && (
            <p style={{ color: "#64748b" }}>{tag.description}</p>
          )}
        </header>

        {posts.length === 0 ? (
          <div style={{ padding: "32px 0", color: "#64748b" }}>
            <p>{t("home.tagEmpty", undefined, dateLocale)}</p>
          </div>
        ) : (
          <div className="posts-list">
            {posts.map((post) => (
              <article key={post.id} className="post-card">
                <h2 className="post-card-title">
                  <PreviewAnchor href={`/posts/${post.slug}`}>{post.title}</PreviewAnchor>
                </h2>
                <div className="article-meta">
                  {showPublicationDate && (
                    <span>
                      {new Date(post.publishedAt).toLocaleDateString(
                        dateLocale,
                        {
                          year: "numeric",
                          month: "long",
                          day: "numeric",
                          timeZone: props.site.timezone || "UTC",
                        },
                      )}
                    </span>
                  )}
                  {showAuthor && post.primaryAuthor && (
                    <span>
                      {t("archive.by", undefined, dateLocale)}{" "}
                      <PreviewAnchor href={`/authors/${post.primaryAuthor.slug}`}>
                        {post.primaryAuthor.name}
                      </PreviewAnchor>
                    </span>
                  )}
                  {props.site.commentsEnabled !== false && typeof (post as any).commentCount === "number" && (
                    <span>
                      💬 {(post as any).commentCount}
                    </span>
                  )}
                </div>
                {post.excerpt && (
                  <p className="post-card-excerpt">{post.excerpt}</p>
                )}
              </article>
            ))}
          </div>
        )}

        {pagination.pages > 1 && (
          <nav
            className="pagination"
            aria-label={t("home.pageInfo", {
              page: pagination.page,
              pages: pagination.pages,
            }, dateLocale)}
          >
            {pagination.page > 1 ? (
              <PreviewAnchor
                href={`/tags/${tag.slug}?page=${pagination.page - 1}`}
                className="pagination-btn"
              >
                {isRtl ? "\u2192" : "\u2190"} {t("archive.previous", undefined, dateLocale)}
              </PreviewAnchor>
            ) : (
              <span className="pagination-btn disabled">
                {isRtl ? "\u2192" : "\u2190"} {t("archive.previous", undefined, dateLocale)}
              </span>
            )}

            <span style={{ fontSize: "14px", color: "#64748b" }}>
              {t("home.pageInfo", {
                page: pagination.page,
                pages: pagination.pages,
              }, dateLocale)}
            </span>

            {pagination.page < pagination.pages ? (
              <PreviewAnchor
                href={`/tags/${tag.slug}?page=${pagination.page + 1}`}
                className="pagination-btn"
              >
                {t("archive.next", undefined, dateLocale)} {isRtl ? "\u2190" : "\u2192"}
              </PreviewAnchor>
            ) : (
              <span className="pagination-btn disabled">
                {t("archive.next", undefined, dateLocale)} {isRtl ? "\u2190" : "\u2192"}
              </span>
            )}
          </nav>
        )}
      </main>
    </ThemeLayout>
  );
}
