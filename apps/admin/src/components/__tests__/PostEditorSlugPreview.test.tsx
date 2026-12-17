/** @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { slugify } from "@vibress/utils";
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

function setNativeInputValue(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  const prototype =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
  descriptor?.set?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("PostEditor Arabic & Unicode client-side slug preview", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
    vi.mocked(apiRequest).mockImplementation(async (endpoint: string) => {
      if (endpoint === "/tags") return { tags: [] };
      return {};
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("matches @vibress/utils slugify for Arabic and Unicode titles while preserving auto-slug-tracking", async () => {
    await act(async () => {
      root.render(
        <PostEditor
          currentUserId="user-1"
          canPublish={true}
          enableCollaboration={false}
          onNavigate={vi.fn()}
        />,
      );
    });

    const settingsBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Post settings"]',
    );
    expect(settingsBtn).not.toBeNull();
    await act(async () => {
      settingsBtn!.click();
    });

    const titleInput = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Post Title"]',
    );
    const slugInput = container.querySelector<HTMLInputElement>(
      'input[placeholder="post-url-slug"]',
    );
    expect(titleInput).not.toBeNull();
    expect(slugInput).not.toBeNull();

    // Arabic title -> matches server slugify identically
    const arabicTitle = "مقال تجريبي باللغة العربية";
    await act(async () => {
      setNativeInputValue(titleInput!, arabicTitle);
    });
    expect(slugInput!.value).toBe("مقال-تجريبي-باللغة-العربية");
    expect(slugInput!.value).toBe(slugify(arabicTitle));

    // Updating title while slug still matches previous generated slug continues tracking
    const unicodeTitle = "أهلاً بالعالم! 2026";
    await act(async () => {
      setNativeInputValue(titleInput!, unicodeTitle);
    });
    expect(slugInput!.value).toBe(slugify(unicodeTitle));
    expect(slugInput!.value).toBe("أهلا-بالعالم-2026");

    // Manual slug edit stops auto-tracking on subsequent title changes
    await act(async () => {
      setNativeInputValue(slugInput!, "custom-arabic-slug");
    });
    await act(async () => {
      setNativeInputValue(titleInput!, "عنوان جديد");
    });
    expect(slugInput!.value).toBe("custom-arabic-slug");
  });
});
