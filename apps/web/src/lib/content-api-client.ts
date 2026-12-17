import {
  PublicPostSummaryDto,
  PublicPostDetailDto,
  PublicPageDetailDto,
  PublicTagDto,
  PublicAuthorDto,
} from "@vibress/api-contracts";

function getApiBaseUrl(): string {
  if (process.env.API_URL) {
    return process.env.API_URL.replace(/\/+$/, "");
  }
  if (process.env.API_PORT) {
    return `http://127.0.0.1:${process.env.API_PORT}`;
  }
  console.warn(
    "[ContentApiClient] No API_URL or API_PORT set — falling back to http://127.0.0.1:7780 (may not work inside containers)",
  );
  return "http://127.0.0.1:7780";
}

export interface PaginationInfo {
  page: number;
  limit: number;
  total: number;
  pages: number;
}

async function fetchContentApi<T>(
  path: string,
  params?: Record<string, string | number | boolean | undefined>,
): Promise<T | null> {
  const baseUrl = getApiBaseUrl();
  const url = new URL(`${baseUrl}/api/content/v1${path}`);

  if (params) {
    Object.entries(params).forEach(([key, val]) => {
      if (val !== undefined && val !== null && val !== "") {
        url.searchParams.append(key, String(val));
      }
    });
  }

  let hostHeader: string | undefined;
  let cookieHeader: string | undefined;
  try {
    const { headers } = await import("next/headers");
    const h = await headers();
    hostHeader = h.get("x-forwarded-host") || h.get("host") || undefined;
    cookieHeader = h.get("cookie") || undefined;
  } catch {
    // Outside server component request context
  }

  let res: Response;
  try {
    res = await fetch(url.toString(), {
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(hostHeader ? { "x-forwarded-host": hostHeader } : {}),
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
      },
    });
  } catch (error) {
    console.error(
      `[ContentApiClient Error] Network failure fetching ${path}:`,
      error,
    );
    return null;
  }

  if (res.status === 404) {
    return null;
  }

  if (!res.ok) {
    console.error(`[ContentApiClient Error] ${res.status} from ${path}`);
    return null;
  }

  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export interface PaginatedPostsResult {
  posts: PublicPostSummaryDto[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    pages: number;
  };
}

export interface PublicLocaleAlternates {
  primaryLocale: string;
  enabledLocales: string[];
  alternates: Record<string, string>;
}

function decodeSlugInput(slug: string): string {
  try {
    return decodeURIComponent(slug).normalize("NFC");
  } catch {
    return slug.normalize("NFC");
  }
}

function encodeSlugSegment(slug: string): string {
  return encodeURIComponent(decodeSlugInput(slug));
}

export const ContentApiClient = {
  async getLegacyTranslationRedirect(
    type: "post" | "page",
    slug: string,
  ): Promise<string | null> {
    const data = await fetchContentApi<{ path: string }>(
      "/legacy-translation/resolve", { type, slug: decodeSlugInput(slug) },
    );
    if (!data || typeof data.path !== "string" ||
        !/^\/(?!\/)[^?#]*$/.test(data.path)) return null;
    return data.path;
  },

  async getPosts(options?: {
    featured?: boolean;
    page?: number;
    limit?: number;
    tag?: string;
    author?: string;
    locale?: string;
  }): Promise<PaginatedPostsResult | null> {
    return fetchContentApi<PaginatedPostsResult>("/posts", options);
  },

  async getPublishedLocaleAlternates(
    contentType: "post" | "page",
    slug: string,
    locale: string,
  ): Promise<PublicLocaleAlternates | null> {
    const kind = contentType === "post" ? "posts" : "pages";
    return fetchContentApi<PublicLocaleAlternates>(
      `/${kind}/${encodeSlugSegment(slug)}/alternates`, { locale },
    );
  },

  async getPostBySlug(
    slug: string,
    options?: { locale?: string },
  ): Promise<PublicPostDetailDto | null> {
    const data = await fetchContentApi<{ post: PublicPostDetailDto }>(
      `/posts/${encodeSlugSegment(slug)}`,
      options,
    );
    return data?.post || null;
  },

  async getPageBySlug(
    slug: string,
    options?: { locale?: string },
  ): Promise<PublicPageDetailDto | null> {
    const data = await fetchContentApi<{ page: PublicPageDetailDto }>(
      `/pages/${encodeSlugSegment(slug)}`,
      options,
    );
    return data?.page || null;
  },

  async getPages(options?: {
    page?: number;
    limit?: number;
    locale?: string;
  }): Promise<{
    pages: PublicPageDetailDto[];
    pagination: PaginationInfo;
  } | null> {
    return fetchContentApi<{
      pages: PublicPageDetailDto[];
      pagination: PaginationInfo;
    }>("/pages", options);
  },

  async getTags(): Promise<PublicTagDto[]> {
    const data = await fetchContentApi<{ tags: PublicTagDto[] }>("/tags");
    return data?.tags || [];
  },

  async getTagBySlug(slug: string): Promise<PublicTagDto | null> {
    const data = await fetchContentApi<{ tag: PublicTagDto }>(
      `/tags/${encodeSlugSegment(slug)}`,
    );
    return data?.tag || null;
  },

  async getTagPosts(
    slug: string,
    options?: { page?: number; limit?: number },
  ): Promise<{
    tag: PublicTagDto;
    posts: PublicPostSummaryDto[];
    pagination: PaginationInfo;
  } | null> {
    return fetchContentApi(`/tags/${encodeSlugSegment(slug)}/posts`, options);
  },

  async getAuthors(): Promise<PublicAuthorDto[]> {
    const data = await fetchContentApi<{ authors: PublicAuthorDto[] }>(
      "/authors",
    );
    return data?.authors || [];
  },

  async getAuthorBySlug(slug: string): Promise<PublicAuthorDto | null> {
    const data = await fetchContentApi<{ author: PublicAuthorDto }>(
      `/authors/${encodeSlugSegment(slug)}`,
    );
    return data?.author || null;
  },

  async getAuthorPosts(
    slug: string,
    options?: { page?: number; limit?: number },
  ): Promise<{
    author: PublicAuthorDto;
    posts: PublicPostSummaryDto[];
    pagination: PaginationInfo;
  } | null> {
    return fetchContentApi(
      `/authors/${encodeSlugSegment(slug)}/posts`,
      options,
    );
  },

  async getPostComments(
    postId: string,
    options?: { limit?: number; offset?: number },
  ): Promise<{
    comments: any[];
    total: number;
  } | null> {
    return fetchContentApi(`/posts/${encodeURIComponent(postId)}/comments`, options);
  },

  async getPostCommentCount(postId: string): Promise<number> {
    const data = await fetchContentApi<{ count: number }>(
      `/posts/${encodeURIComponent(postId)}/comments/count`,
    );
    return data?.count || 0;
  },

  async getPostCommentCounts(
    postIds: string[],
  ): Promise<Record<string, number>> {
    if (postIds.length === 0) return {};
    const baseUrl = getApiBaseUrl();
    const url = `${baseUrl}/api/content/v1/posts/comments/counts`;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ postIds }),
        cache: "no-store",
      });
      if (!res.ok) return {};
      const data = await res.json();
      return data.counts || {};
    } catch {
      return {};
    }
  },

  async getCollection(
    modelSlug: string,
    options?: {
      limit?: number;
      offset?: number;
      search?: string;
      sortBy?: string;
      sortOrder?: "asc" | "desc";
      locale?: string;
    },
  ): Promise<{
    data: Array<{
      id: string;
      modelSlug: string;
      title: string;
      slug: string;
      data: Record<string, unknown>;
      publishedAt?: string | null;
      createdAt: string;
      updatedAt: string;
    }>;
    meta: {
      model: {
        id: string;
        name: string;
        slug: string;
        description?: string | null;
      };
      pagination: {
        limit: number;
        offset: number;
        count: number;
      };
    };
  } | null> {
    return fetchContentApi(`/collections/${encodeURIComponent(modelSlug)}`, options);
  },

  async getCollectionEntry(
    modelSlug: string,
    entrySlug: string,
    options?: { locale?: string },
  ): Promise<{
    data: {
      id: string;
      modelSlug: string;
      title: string;
      slug: string;
      data: Record<string, unknown>;
      publishedAt?: string | null;
      createdAt: string;
      updatedAt: string;
    };
  } | null> {
    return fetchContentApi(
      `/collections/${encodeURIComponent(modelSlug)}/${encodeURIComponent(entrySlug)}`,
      options,
    );
  },
};


