import { PreviewAnchor } from "../../../components/preview/PreviewAnchor";
import { ThemeAuthorArchiveProps, themeSetting } from "../../types";
import { ThemeLayout } from "./Layout";
import { t as translate } from "../../../lib/i18n";

export async function AuthorArchive(props: ThemeAuthorArchiveProps) {
  const { author, posts, pagination } = props;
  const showPublicationDate = themeSetting(
    props.settings,
    "showPublicationDate",
    true,
  ) as boolean;
  const showTags = themeSetting(props.settings, "showTags", true) as boolean;
  const dateLocale = props.site.locale || "en";

  return (
    <ThemeLayout settings={props.settings} site={props.site}>
      <main>
        <header className="article-header">
          <h1 className="article-title">{author.name}</h1>
          {author.bio && <p style={{ color: "#64748b" }}>{author.bio}</p>}
        </header>

        {posts.length === 0 ? (
          <div style={{ padding: "32px 0", color: "#64748b" }}>
            <p>{translate("home.authorEmpty")}</p>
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
                  {showTags &&
                    post.tags.map((t) => (
                      <PreviewAnchor
                        key={t.id}
                        href={`/tags/${t.slug}`}
                        className="tag-badge"
                      >
                        #{t.name}
                      </PreviewAnchor>
                    ))}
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
            aria-label={translate("home.pageInfo", {
              page: pagination.page,
              pages: pagination.pages,
            })}
          >
            {pagination.page > 1 ? (
              <PreviewAnchor
                href={`/authors/${author.slug}?page=${pagination.page - 1}`}
                className="pagination-btn"
              >
                ← {translate("archive.previous")}
              </PreviewAnchor>
            ) : (
              <span className="pagination-btn disabled">
                ← {translate("archive.previous")}
              </span>
            )}

            <span style={{ fontSize: "14px", color: "#64748b" }}>
              {translate("home.pageInfo", {
                page: pagination.page,
                pages: pagination.pages,
              })}
            </span>

            {pagination.page < pagination.pages ? (
              <PreviewAnchor
                href={`/authors/${author.slug}?page=${pagination.page + 1}`}
                className="pagination-btn"
              >
                {translate("archive.next")} →
              </PreviewAnchor>
            ) : (
              <span className="pagination-btn disabled">
                {translate("archive.next")} →
              </span>
            )}
          </nav>
        )}
      </main>
    </ThemeLayout>
  );
}
