/** @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultStudioDocument } from "@vibress/studio-core";
import { PostEditor } from "../PostEditor";
import { apiRequest } from "../../lib/api";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("../../lib/api", () => ({
  apiRequest: vi.fn(),
  ApiError: class ApiError extends Error {
    constructor(
      public code: string,
      message: string,
      public statusCode: number,
      public path?: string[],
    ) {
      super(message);
    }
  },
  uploadMediaApi: vi.fn(),
  fetchAiStatus: vi.fn().mockResolvedValue({ enabled: false }),
  generateAiCompletion: vi.fn(),
  getActivePublicationId: vi.fn().mockReturnValue("pub_default"),
}));

vi.mock("../../lib/admin-locale", () => ({
  useAdminLocale: () => ({
    tr: (value: string) => value,
    locale: "en" as const,
    formatDate: (d: string) => d,
    formatNumber: (n: number) => String(n),
    formatRelativeTime: (d: string) => d,
  }),
}));

vi.mock("../translations/TranslationSidebarSection", () => ({
  TranslationSidebarSection: () => null,
}));

vi.mock("../../lib/recovery/indexed-db-draft-store", () => ({
  indexedDbDraftStore: {
    getDraft: vi.fn().mockResolvedValue(null),
    saveDraft: vi.fn().mockResolvedValue({ status: "durable", durable: true, record: {} }),
    deleteDraft: vi.fn().mockResolvedValue(undefined),
    deleteDraftIfSynced: vi.fn().mockResolvedValue(undefined),
    notifyServerSynced: vi.fn(),
    subscribeToDraftEvents: vi.fn().mockReturnValue(() => {}),
  },
}));

describe("PostEditor scheduling from Post Settings drawer", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("transitions draft to scheduled via Post Settings drawer and updates editor-save-status", async () => {
    const savedDoc = createDefaultStudioDocument("Scheduled post body");
    vi.mocked(apiRequest).mockImplementation(async (endpoint: string, options?: RequestInit) => {
      if (endpoint === "/tags") return { tags: [] };
      if (endpoint === "/posts/post-1/revisions") return { revisions: [] };
      if (endpoint === "/posts/post-1" && (!options?.method || options.method === "GET")) {
        return {
          post: {
            id: "post-1",
            publicationId: "pub_default",
            title: "My Draft Post",
            slug: "my-draft-post",
            excerpt: null,
            metaTitle: null,
            metaDescription: null,
            canonicalUrl: null,
            status: "draft",
            featured: false,
            scheduledAt: null,
            version: 1,
            content: savedDoc,
            contentJson: savedDoc,
            tags: [],
          },
        };
      }
      if (endpoint === "/posts/post-1/schedule" && options?.method === "POST") {
        const body = JSON.parse(String(options.body)) as { scheduledAt: string };
        return {
          post: {
            id: "post-1",
            status: "scheduled",
            scheduledAt: body.scheduledAt,
            version: 2,
          },
        };
      }
      return {};
    });

    await act(async () => {
      root.render(
        <PostEditor
          postId="post-1"
          currentUserId="user-1"
          canPublish={true}
          enableCollaboration={false}
          onNavigate={vi.fn()}
        />,
      );
    });

    const statusBadge = container.querySelector('[data-testid="editor-save-status"]');
    expect(statusBadge?.textContent).toContain("Draft");

    // Open Post Settings drawer
    const settingsBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Post settings"]');
    expect(settingsBtn).not.toBeNull();
    await act(async () => {
      settingsBtn!.click();
    });

    // Set future datetime-local value
    const dateInput = container.querySelector<HTMLInputElement>('input[type="datetime-local"]');
    expect(dateInput).not.toBeNull();
    const nativeValueSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      "value",
    )?.set;
    await act(async () => {
      nativeValueSetter?.call(dateInput, "2027-06-15T12:00");
      dateInput!.dispatchEvent(new Event("input", { bubbles: true }));
      dateInput!.dispatchEvent(new Event("change", { bubbles: true }));
    });

    // Click Schedule button
    const scheduleBtn = Array.from(container.querySelectorAll("button")).find(
      (btn) => btn.textContent?.trim() === "Schedule",
    );
    expect(scheduleBtn).not.toBeNull();
    await act(async () => {
      scheduleBtn!.click();
    });

    const expectedIso = new Date("2027-06-15T12:00").toISOString();
    expect(apiRequest).toHaveBeenCalledWith(
      "/posts/post-1/schedule",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ scheduledAt: expectedIso }),
      }),
    );

    expect(container.querySelector('[data-testid="editor-save-status"]')?.textContent).toContain("Scheduled");
  });
});
