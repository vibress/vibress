import { describe, it, expect, beforeEach, beforeAll, afterEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import {
  getDb,
  publications,
  newsletters,
  newsletterSends,
  newsletterPreferences,
  members,
} from "@vibress/database";
import { inArray } from "drizzle-orm";
import {
  DrizzleNewsletterRepository,
  DrizzleNewsletterPreferenceRepository,
  DrizzleSendRepository,
} from "../infrastructure/drizzle-newsletter-repositories";
import { NewslettersService, NewsletterDomainError } from "../application/newsletters-service";
import type { MemberAudienceRepository } from "../application/newsletters-service";

describe("Newsletters Multi-Publication Isolation", () => {
  let newsletterRepo: DrizzleNewsletterRepository;
  let newslettersService: NewslettersService;

  beforeAll(async () => {
    const db = getDb();
    await db
      .insert(publications)
      .values([
        {
          id: "pub_alpha",
          workspaceId: "ws_default",
          name: "Alpha Pub",
          slug: "alpha",
          primaryLocale: "en",
        },
        {
          id: "pub_beta",
          workspaceId: "ws_default",
          name: "Beta Pub",
          slug: "beta",
          primaryLocale: "en",
        },
      ])
      .onConflictDoNothing();
  });

  beforeEach(async () => {
    const db = getDb();
    await db
      .delete(newsletterSends)
      .where(inArray(newsletterSends.publicationId, ["pub_alpha", "pub_beta"]));
    await db.delete(newsletters).where(inArray(newsletters.publicationId, ["pub_alpha", "pub_beta"]));

    newsletterRepo = new DrizzleNewsletterRepository();
    newslettersService = new NewslettersService({
      newsletterRepo,
      preferenceRepo: {} as any,
      sendRepo: {} as any,
      audienceRepo: {} as any,
      isMemberSuppressed: async () => false,
      unsubscribeSecret: "test-secret",
      portalUrl: "http://localhost:3000",
    });
  });

  it("permits identical newsletter keys across distinct publications (Same-key requirement)", async () => {
    const pubA = "pub_alpha";
    const pubB = "pub_beta";
    const commonKey = "weekly-digest";

    const nlA = await newslettersService.createNewsletter(
      {
        key: commonKey,
        name: "Weekly Digest Alpha",
        senderName: "Alpha Editor",
        senderEmail: "news@alpha.com",
      },
      "staff_1",
      pubA,
    );

    const nlB = await newslettersService.createNewsletter(
      {
        key: commonKey,
        name: "Weekly Digest Beta",
        senderName: "Beta Editor",
        senderEmail: "news@beta.com",
      },
      "staff_2",
      pubB,
    );

    expect(nlA.publicationId).toBe(pubA);
    expect(nlB.publicationId).toBe(pubB);
    expect(nlA.key).toBe(commonKey);
    expect(nlB.key).toBe(commonKey);
    expect(nlA.id).not.toBe(nlB.id);

    const foundA = await newsletterRepo.findByKey(commonKey, pubA);
    const foundB = await newsletterRepo.findByKey(commonKey, pubB);

    expect(foundA?.id).toBe(nlA.id);
    expect(foundB?.id).toBe(nlB.id);
  });

  it("denies cross-publication newsletter read and update via non-disclosing 404", async () => {
    const pubA = "pub_alpha";
    const pubB = "pub_beta";

    const nlA = await newslettersService.createNewsletter(
      {
        key: "secret-bulletin",
        name: "Secret Bulletin",
        senderName: "Alpha Editor",
        senderEmail: "secret@alpha.com",
      },
      "staff_1",
      pubA,
    );

    // Read from B
    const readFromB = await newslettersService.getNewsletter(nlA.id, pubB);
    expect(readFromB).toBeNull();

    // Update from B -> 404
    await expect(
      newslettersService.updateNewsletter(nlA.id, { name: "Tampered" }, "attacker", pubB),
    ).rejects.toThrow(NewsletterDomainError);

    // Archive from B -> 404
    await expect(
      newslettersService.archiveNewsletter(nlA.id, "attacker", pubB),
    ).rejects.toThrow(NewsletterDomainError);

    const intactA = await newslettersService.getNewsletter(nlA.id, pubA);
    expect(intactA?.name).toBe("Secret Bulletin");
  });

  it("filters newsletter listings strictly by publication", async () => {
    const pubA = "pub_alpha";
    const pubB = "pub_beta";

    await newslettersService.createNewsletter(
      { key: "list-nl-a", name: "List A", senderName: "A", senderEmail: "a@a.com" },
      "staff",
      pubA,
    );
    await newslettersService.createNewsletter(
      { key: "list-nl-b", name: "List B", senderName: "B", senderEmail: "b@b.com" },
      "staff",
      pubB,
    );

    const listA = await newslettersService.listNewsletters({ publicationId: pubA });
    const listB = await newslettersService.listNewsletters({ publicationId: pubB });

    expect(listA.every((nl) => nl.publicationId === pubA)).toBe(true);
    expect(listB.every((nl) => nl.publicationId === pubB)).toBe(true);
  });

  it("scopes newsletter sends to their publication", async () => {
    const pubA = "pub_alpha";
    const pubB = "pub_beta";

    const nlA = await newslettersService.createNewsletter(
      {
        key: "send-scope",
        name: "Send Scope A",
        senderName: "A",
        senderEmail: "a@a.com",
      },
      "staff",
      pubA,
    );
    await newslettersService.createNewsletter(
      {
        key: "send-scope",
        name: "Send Scope B",
        senderName: "B",
        senderEmail: "b@b.com",
      },
      "staff",
      pubB,
    );

    const sendService = new NewslettersService({
      newsletterRepo,
      preferenceRepo: {} as any,
      sendRepo: new DrizzleSendRepository(),
      audienceRepo: {} as any,
      isMemberSuppressed: async () => false,
      unsubscribeSecret: "test-secret",
      portalUrl: "http://localhost:3000",
    });

    const send = await sendService.createSend(
      {
        publicationId: pubA,
        newsletterId: nlA.id,
        subject: "Alpha only",
        content: {
          schema: "vibress-studio",
          version: 1,
          root: { type: "root", children: [] },
        },
        senderName: "Alpha Editor",
        senderEmail: "news@alpha.com",
        audience: { filter: "all", productId: null, planId: null },
        status: "draft",
      },
      "staff",
    );
    expect(send.publicationId).toBe(pubA);

    // Cross-publication detail, cancellation, and listing are denied.
    expect(await sendService.getSend(send.id, pubB)).toBeNull();
    await expect(sendService.cancelSend(send.id, pubB)).rejects.toThrow(
      NewsletterDomainError,
    );
    const listB = await sendService.listSends({ publicationId: pubB });
    expect(listB.sends).toHaveLength(0);

    // The owning publication still sees and can cancel it.
    expect((await sendService.getSend(send.id, pubA))?.id).toBe(send.id);
    const cancelled = await sendService.cancelSend(send.id, pubA);
    expect(cancelled.status).toBe("cancelled");

    // A send cannot be created against another publication's newsletter.
    await expect(
      sendService.createSend(
        {
          publicationId: pubB,
          newsletterId: nlA.id,
          subject: "Cross-tenant",
          content: {
            schema: "vibress-studio",
            version: 1,
            root: { type: "root", children: [] },
          },
          senderName: "Beta Editor",
          senderEmail: "news@beta.com",
          audience: { filter: "all", productId: null, planId: null },
          status: "draft",
        },
        "staff",
      ),
    ).rejects.toThrow(NewsletterDomainError);
  });
});

describe("Newsletter preference publication isolation (Drizzle)", () => {
  const pubA = "pub_alpha";
  const pubB = "pub_beta";
  let newsletterRepo: DrizzleNewsletterRepository;
  let preferenceRepo: DrizzleNewsletterPreferenceRepository;
  let sendRepo: DrizzleSendRepository;
  let service: NewslettersService;
  let memberA: string;
  let memberB: string;
  let memberC: string;

  const insertMember = async (id: string, publicationId: string) => {
    const db = getDb();
    await db.insert(members).values({
      id,
      publicationId,
      email: `${id}@example.test`,
      emailNormalized: `${id}@example.test`,
      status: "active",
    });
  };

  const audienceRepoFor = (): MemberAudienceRepository => ({
    listAudienceMembers: vi.fn(async (_filter, _productId, publicationId) => {
      if (publicationId === pubA) {
        return [
          {
            id: memberA,
            email: `${memberA}@example.test`,
            name: null,
            emailVerified: true,
            status: "active",
            hasPaidSubscription: false,
          },
          {
            id: memberC,
            email: `${memberC}@example.test`,
            name: null,
            emailVerified: true,
            status: "active",
            hasPaidSubscription: false,
          },
        ];
      }
      if (publicationId === pubB) {
        return [
          {
            id: memberB,
            email: `${memberB}@example.test`,
            name: null,
            emailVerified: true,
            status: "active",
            hasPaidSubscription: false,
          },
        ];
      }
      return [];
    }),
  });

  const createNewsletter = async (key: string, publicationId: string) =>
    newsletterRepo.create({
      key,
      name: key,
      senderName: "Newsletter",
      senderEmail: "news@example.test",
      publicationId,
    });

  beforeEach(async () => {
    memberA = randomUUID();
    memberB = randomUUID();
    memberC = randomUUID();
    await insertMember(memberA, pubA);
    await insertMember(memberB, pubB);
    await insertMember(memberC, pubA);
    newsletterRepo = new DrizzleNewsletterRepository();
    preferenceRepo = new DrizzleNewsletterPreferenceRepository();
    sendRepo = new DrizzleSendRepository();
    service = new NewslettersService({
      newsletterRepo,
      preferenceRepo,
      sendRepo,
      audienceRepo: audienceRepoFor(),
      isMemberSuppressed: async () => false,
      unsubscribeSecret: "test-secret",
      portalUrl: "http://localhost:3000",
    });
  });

  afterEach(async () => {
    const db = getDb();
    await db
      .delete(newsletterPreferences)
      .where(inArray(newsletterPreferences.memberId, [memberA, memberB, memberC]));
    await db.delete(members).where(inArray(members.id, [memberA, memberB, memberC]));
  });

  it("returns null when reading a preference for a newsletter in another publication", async () => {
    const nlA = await createNewsletter("pref-read-a", pubA);
    const nlB = await createNewsletter("pref-read-b", pubB);
    await preferenceRepo.setSubscription(memberA, nlA.id, true, pubA);

    expect(await preferenceRepo.get(memberA, nlA.id, pubB)).toBeNull();
    expect(await preferenceRepo.get(memberB, nlB.id, pubA)).toBeNull();
    expect((await preferenceRepo.get(memberA, nlA.id, pubA))?.subscribed).toBe(
      true,
    );
  });

  it("does not create or modify a preference when the newsletter belongs to another publication", async () => {
    const nlA = await createNewsletter("pref-write-a", pubA);
    const nlB = await createNewsletter("pref-write-b", pubB);

    await expect(
      preferenceRepo.setSubscription(memberA, nlA.id, true, pubB),
    ).rejects.toMatchObject({ code: "NEWSLETTER_NOT_FOUND" });
    expect(await preferenceRepo.get(memberA, nlA.id, pubA)).toBeNull();

    await preferenceRepo.setSubscription(memberA, nlA.id, true, pubA);
    await expect(
      preferenceRepo.setSubscription(memberA, nlA.id, false, pubB),
    ).rejects.toMatchObject({ code: "NEWSLETTER_NOT_FOUND" });
    expect((await preferenceRepo.get(memberA, nlA.id, pubA))?.subscribed).toBe(
      true,
    );

    await expect(
      preferenceRepo.setSubscription(memberB, nlB.id, true, pubA),
    ).rejects.toMatchObject({ code: "NEWSLETTER_NOT_FOUND" });
    expect(await preferenceRepo.get(memberB, nlB.id, pubB)).toBeNull();
  });

  it("resolves audience only for the newsletter's authoritative publication", async () => {
    const nlA = await createNewsletter("pref-audience-a", pubA);
    const nlB = await createNewsletter("pref-audience-b", pubB);
    await preferenceRepo.setSubscription(memberA, nlA.id, true, pubA);
    await preferenceRepo.setSubscription(memberB, nlB.id, true, pubB);

    await expect(
      service.resolveAudience(memberC, nlA.id, pubB),
    ).rejects.toMatchObject({ code: "NEWSLETTER_NOT_FOUND" });
    expect(await preferenceRepo.get(memberC, nlA.id, pubA)).toBeNull();

    const resolved = await service.resolveAudience(memberA, nlA.id, pubA);
    expect(resolved.memberId).toBe(memberA);
    expect(resolved.newsletterId).toBe(nlA.id);
    expect(resolved.subscribed).toBe(true);
  });

  it("computeAudience excludes cross-publication subscribers and rejects mismatched newsletters", async () => {
    const nlA = await createNewsletter("pref-compute-a", pubA);
    const nlB = await createNewsletter("pref-compute-b", pubB);
    await preferenceRepo.setSubscription(memberA, nlA.id, true, pubA);
    await preferenceRepo.setSubscription(memberB, nlB.id, true, pubB);

    await expect(
      service.computeAudience(
        nlA.id,
        { filter: "all", productId: null, planId: null },
        pubB,
      ),
    ).rejects.toMatchObject({ code: "NEWSLETTER_NOT_FOUND" });

    const audienceA = await service.computeAudience(
      nlA.id,
      { filter: "all", productId: null, planId: null },
      pubA,
    );
    expect(audienceA.map((member) => member.id)).toEqual([memberA]);
    expect(audienceA.some((member) => member.id === memberB)).toBe(false);

    const audienceB = await service.computeAudience(
      nlB.id,
      { filter: "all", productId: null, planId: null },
      pubB,
    );
    expect(audienceB.map((member) => member.id)).toEqual([memberB]);
    expect(audienceB.some((member) => member.id === memberA)).toBe(false);
  });

  it("unsubscribes only the newsletter from the send's publication", async () => {
    const nlA = await createNewsletter("pref-unsub-a", pubA);
    const nlB = await createNewsletter("pref-unsub-b", pubA);
    await preferenceRepo.setSubscription(memberA, nlA.id, true, pubA);
    await preferenceRepo.setSubscription(memberA, nlB.id, true, pubA);

    const send = await sendRepo.create({
      publicationId: pubA,
      newsletterId: nlA.id,
      subject: "Alpha only",
      content: {
        schema: "vibress-studio",
        version: 1,
        root: { type: "root", children: [] },
      },
      senderName: "Alpha",
      senderEmail: "alpha@example.test",
      audience: { filter: "all", productId: null, planId: null },
      status: "draft",
    });

    const token = service.signUnsubscribeToken(memberA, send.id);
    await service.unsubscribeWithToken(token);

    expect((await preferenceRepo.get(memberA, nlA.id, pubA))?.subscribed).toBe(
      false,
    );
    expect((await preferenceRepo.get(memberA, nlB.id, pubA))?.subscribed).toBe(
      true,
    );
  });
});
