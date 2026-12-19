export type NewsletterStatus = "active" | "archived";

export interface Newsletter {
  id: string;
  publicationId: string;
  key: string;
  name: string;
  description: string | null;
  senderName: string;
  senderEmail: string;
  replyTo: string | null;
  status: NewsletterStatus;
  createdAt: Date;
  updatedAt: Date;
  archivedAt: Date | null;
}

export interface CreateNewsletterData {
  id?: string | undefined;
  publicationId?: string | undefined;
  key: string;
  name: string;
  description?: string | null | undefined;
  senderName: string;
  senderEmail: string;
  replyTo?: string | null | undefined;
  status?: NewsletterStatus | undefined;
}

export interface UpdateNewsletterData {
  name?: string | undefined;
  description?: string | null | undefined;
  senderName?: string | undefined;
  senderEmail?: string | undefined;
  replyTo?: string | null | undefined;
}

export interface NewsletterPreference {
  id: string;
  memberId: string;
  newsletterId: string;
  subscribed: boolean;
  subscribedAt: Date | null;
  unsubscribedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export class NewsletterPreferenceError extends Error {
  code: "NEWSLETTER_NOT_FOUND";

  constructor(message: string) {
    super(message);
    this.name = "NewsletterPreferenceError";
    this.code = "NEWSLETTER_NOT_FOUND";
  }
}

export interface NewsletterPreferenceRepository {
  setSubscription(
    memberId: string,
    newsletterId: string,
    subscribed: boolean,
    publicationId: string,
  ): Promise<NewsletterPreference>;
  get(
    memberId: string,
    newsletterId: string,
    publicationId: string,
  ): Promise<NewsletterPreference | null>;
  listForMember(
    memberId: string,
    publicationId: string,
  ): Promise<NewsletterPreference[]>;
}
