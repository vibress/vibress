// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const { getDbMock } = vi.hoisted(() => ({ getDbMock: vi.fn() }));

vi.mock("@vibress/database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@vibress/database")>();
  return { ...actual, getDb: getDbMock };
});

import { getDb } from "@vibress/database";
import { DrizzlePostRepository } from "../infrastructure/drizzle-post-repository";
import { PostDomainError } from "../domain/post";

const existingRow = {
  id: "post-1",
  publicationId: "pub-1",
  title: "Existing",
  slug: "existing-slug",
  excerpt: null,
  content: "body",
  contentVersion: 1,
  status: "draft",
  visibility: "public",
  featured: false,
  featureImageId: null,
  featureImageAlt: null,
  featureImageCaption: null,
  primaryAuthorId: "author-1",
  createdBy: "author-1",
  updatedBy: "author-1",
  publishedBy: null,
  publishedAt: null,
  scheduledAt: null,
  metaTitle: null,
  metaDescription: null,
  canonicalUrl: null,
  version: 1,
  createdAt: new Date(),
  updatedAt: new Date(),
  deletedAt: null,
};

function slugViolation() {
  const cause = Object.assign(
    new Error("duplicate key value violates unique constraint"),
    {
      code: "23505",
      constraint: "posts_publication_slug_active_idx",
    },
  );
  return new Error("Failed query: update posts ...", { cause });
}

function fakeDb(behavior: { updateError?: unknown; insertError?: unknown }) {
  const selectChain = {
    from: () => selectChain,
    where: () => selectChain,
    limit: async () => [existingRow],
  };
  return {
    select: () => selectChain,
    update: () => ({
      set: () => ({
        where: () => ({
          returning: async () => {
            if (behavior.updateError) throw behavior.updateError;
            return [{ ...existingRow, slug: "new-slug", version: 2 }];
          },
        }),
      }),
    }),
    insert: () => ({
      values: () => ({
        returning: async () => {
          if (behavior.insertError) throw behavior.insertError;
          return [existingRow];
        },
      }),
    }),
  };
}

describe("DrizzlePostRepository slug unique violations", () => {
  beforeEach(() => {
    vi.mocked(getDb).mockImplementation(() => fakeDb({}) as never);
  });

  it("maps a slug unique violation on update to CONTENT_CONFLICT", async () => {
    vi.mocked(getDb).mockImplementation(
      () => fakeDb({ updateError: slugViolation() }) as never,
    );
    const repo = new DrizzlePostRepository();
    await expect(
      repo.update("post-1", { slug: "claimed-slug", version: 1 }, "pub-1"),
    ).rejects.toMatchObject({ code: "CONTENT_CONFLICT" });
    await expect(
      repo.update("post-1", { slug: "claimed-slug", version: 1 }, "pub-1"),
    ).rejects.toBeInstanceOf(PostDomainError);
  });

  it("maps a slug unique violation on create to CONTENT_CONFLICT", async () => {
    vi.mocked(getDb).mockImplementation(
      () => fakeDb({ insertError: slugViolation() }) as never,
    );
    const repo = new DrizzlePostRepository();
    await expect(
      repo.create({
        publicationId: "pub-1",
        title: "New",
        slug: "claimed-slug",
        primaryAuthorId: "author-1",
      } as never),
    ).rejects.toMatchObject({ code: "CONTENT_CONFLICT" });
  });

  it("rethrows unique violations for other constraints unchanged", async () => {
    const other = new Error("Failed query: insert posts ...", {
      cause: Object.assign(new Error("duplicate key"), {
        code: "23505",
        constraint: "posts_id_publication_unique",
      }),
    });
    vi.mocked(getDb).mockImplementation(
      () => fakeDb({ insertError: other }) as never,
    );
    const repo = new DrizzlePostRepository();
    await expect(
      repo.create({
        publicationId: "pub-1",
        title: "New",
        slug: "claimed-slug",
        primaryAuthorId: "author-1",
      } as never),
    ).rejects.toBe(other);
  });
});
