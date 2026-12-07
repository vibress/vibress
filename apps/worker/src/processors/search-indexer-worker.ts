import {
  Worker,
  Job,
  QUEUE_NAMES,
  getBullMqRedisConnection,
  getQueueIsolationOptions,
  assertJobScope,
} from "@vibress/queue";
import {
  SearchService,
  DrizzleSearchRepository,
  SearchDocumentInput,
} from "@vibress/search";
import { DrizzlePostRepository } from "@vibress/posts";
import { DrizzlePageRepository } from "@vibress/pages";
import { renderStudioDocumentToPlainText } from "@vibress/studio-renderer";
import { tracedProcessor } from "./trace-helper";

import { getDb, contentTranslations, eq, and } from "@vibress/database";
import {
  PublicationLocaleService,
  DrizzlePublicationLocaleRepository,
  DrizzleSettingRepository,
  canonicalPublicationLocale,
} from "@vibress/settings";

export interface SearchIndexJob {
  scope?: "publication" | "system";
  publicationId?: string;
  op: "upsert" | "remove";
  doc?: SearchDocumentInput;
  entityType?: string;
  entityId?: string;
  locale?: string;
  traceparent?: string;
}

export interface SearchRebuildJob {
  scope?: "publication" | "system";
  publicationId?: string;
  op: "rebuild";
  traceparent?: string;
}

export interface IndexableContentProvider {
  listIndexableContent(publicationId?: string): Promise<SearchDocumentInput[]>;
}

const SEARCH_QUEUE_NAME = QUEUE_NAMES.SEARCH;

/**
 * Event-driven indexer: publish → upsert, unpublish/delete → remove,
 * full rebuild on demand. Jobs are idempotent (upsert/remove are upserts).
 * Defense in depth: every upsert re-verifies the entity is published AND
 * public before indexing — restricted content is never searchable.
 */
export class SearchIndexerWorker {
  private worker: Worker<SearchIndexJob | SearchRebuildJob> | null = null;
  private ready = false;
  private searchService = new SearchService(new DrizzleSearchRepository());
  private postRepo = new DrizzlePostRepository();
  private pageRepo = new DrizzlePageRepository();
  private localeService = new PublicationLocaleService(
    new DrizzlePublicationLocaleRepository(),
    new DrizzleSettingRepository(),
  );
  private contentProvider: IndexableContentProvider;

  constructor(contentProvider: IndexableContentProvider) {
    this.contentProvider = contentProvider;
  }

  async start(): Promise<void> {
    this.worker = new Worker<SearchIndexJob | SearchRebuildJob>(
      SEARCH_QUEUE_NAME,
      tracedProcessor("worker.job.search", (job) => this.process(job)),
      { connection: getBullMqRedisConnection(),
        ...getQueueIsolationOptions(), concurrency: 1 },
    );
    this.worker.on("failed", (job, err) => {
      console.error(`[SearchIndexer] Job ${job?.id} failed:`, err.message);
    });
    this.worker.on("ready", () => {
      this.ready = true;
    });
    this.worker.on("error", () => {
      this.ready = false;
    });
    await this.worker.waitUntilReady();
    this.ready = true;
  }

  isReady(): boolean {
    return this.ready;
  }

  private async process(
    job: Job<SearchIndexJob | SearchRebuildJob>,
  ): Promise<void> {
    const scope = assertJobScope(job.data);
    const pubId = scope.scope === "publication" ? scope.publicationId : undefined;

    if (job.data.op === "rebuild") {
      const count = await this.searchService.rebuild(this.contentProvider, pubId);
      console.log(
        `[SearchIndexer] Rebuild complete: ${count} documents indexed${pubId ? ` (pub: ${pubId})` : ""}`,
      );
      return;
    }
    if (job.data.op === "upsert" && job.data.doc) {
      const docPubId = pubId || job.data.doc.publicationId || "pub_default";
      // Verify the entity is published + public before indexing
      const verified = await this.resolveVerifiedDoc({
        ...job.data.doc,
        publicationId: docPubId,
      });
      if (verified) {
        await this.searchService.indexDocument(verified, docPubId);
      } else {
        // Not indexable — ensure any stale entry is removed
        await this.searchService.removeDocument(
          job.data.doc.entityType,
          job.data.doc.entityId,
          docPubId,
          job.data.doc.locale,
        );
      }
      return;
    }
    if (job.data.op === "remove" && job.data.entityType && job.data.entityId) {
      await this.searchService.removeDocument(
        job.data.entityType,
        job.data.entityId,
        pubId,
        job.data.locale,
      );
    }
  }

  private async resolveVerifiedDoc(
    doc: SearchDocumentInput,
  ): Promise<SearchDocumentInput | null> {
    const pubId = doc.publicationId || "pub_default";
    const db = getDb();

    // Authoritative publication locale configuration (fail-closed: do not swallow errors)
    const config = await this.localeService.getConfiguration(pubId);
    const primaryLocale = config.primaryLocale;

    // Check if a target locale was requested; if so, canonicalize and verify it is enabled
    if (doc.locale) {
      const canonicalTarget = canonicalPublicationLocale(doc.locale);
      if (!config.enabledLocales.includes(canonicalTarget)) {
        // Disabled locale — must not be indexed
        return null;
      }
    }

    if (doc.entityType === "post") {
      const post = await this.postRepo.findById(doc.entityId, pubId);
      if (!post || post.status !== "published" || post.visibility !== "public")
        return null;

      const isTranslation = Boolean(doc.locale && doc.locale !== primaryLocale);
      if (isTranslation) {
        const canonicalLocale = canonicalPublicationLocale(doc.locale!);
        if (!config.enabledLocales.includes(canonicalLocale)) {
          return null;
        }
        const [translation] = await db
          .select()
          .from(contentTranslations)
          .where(
            and(
              eq(contentTranslations.contentType, "post"),
              eq(contentTranslations.contentId, post.id),
              eq(contentTranslations.targetLocale, doc.locale!),
              eq(contentTranslations.status, "published"),
              eq(contentTranslations.publicationId, pubId),
            ),
          );
        if (!translation) return null;
        return {
          entityType: "post",
          entityId: post.id,
          locale: canonicalLocale,
          title: translation.title,
          bodyText: renderStudioDocumentToPlainText(
            translation.content as unknown as Parameters<typeof renderStudioDocumentToPlainText>[0],
          ).slice(0, 2000),
          slug: translation.slug,
          url: doc.url || `/${canonicalLocale}/posts/${translation.slug}`,
          publicationId: post.publicationId,
        };
      }

      return {
        entityType: "post",
        entityId: post.id,
        locale: primaryLocale,
        title: post.title,
        bodyText: renderStudioDocumentToPlainText(post.content).slice(0, 2000),
        slug: post.slug,
        url: doc.url || `/posts/${post.slug}`,
        publicationId: post.publicationId,
      };
    }
    if (doc.entityType === "page") {
      const page = await this.pageRepo.findById(doc.entityId, pubId);
      if (!page || page.status !== "published" || page.visibility !== "public")
        return null;

      const isTranslation = Boolean(doc.locale && doc.locale !== primaryLocale);
      if (isTranslation) {
        const canonicalLocale = canonicalPublicationLocale(doc.locale!);
        if (!config.enabledLocales.includes(canonicalLocale)) {
          return null;
        }
        const [translation] = await db
          .select()
          .from(contentTranslations)
          .where(
            and(
              eq(contentTranslations.contentType, "page"),
              eq(contentTranslations.contentId, page.id),
              eq(contentTranslations.targetLocale, doc.locale!),
              eq(contentTranslations.status, "published"),
              eq(contentTranslations.publicationId, pubId),
            ),
          );
        if (!translation) return null;
        return {
          entityType: "page",
          entityId: page.id,
          locale: canonicalLocale,
          title: translation.title,
          bodyText: renderStudioDocumentToPlainText(
            translation.content as unknown as Parameters<typeof renderStudioDocumentToPlainText>[0],
          ).slice(0, 2000),
          slug: translation.slug,
          url: doc.url || `/${canonicalLocale}/pages/${translation.slug}`,
          publicationId: page.publicationId,
        };
      }

      return {
        entityType: "page",
        entityId: page.id,
        locale: primaryLocale,
        title: page.title,
        bodyText: renderStudioDocumentToPlainText(page.content).slice(0, 2000),
        slug: page.slug,
        url: doc.url || `/${page.slug}`,
        publicationId: page.publicationId,
      };
    }
    // Tags and authors: trusted metadata, no restriction concept
    const docLocale = doc.locale ? canonicalPublicationLocale(doc.locale) : primaryLocale;
    if (!config.enabledLocales.includes(docLocale)) {
      return null;
    }
    return {
      ...doc,
      locale: docLocale,
    };
  }

  async stop(): Promise<void> {
    this.ready = false;
    if (this.worker) {
      await this.worker.close();
      this.worker = null;
    }
  }
}

export { SEARCH_QUEUE_NAME };
