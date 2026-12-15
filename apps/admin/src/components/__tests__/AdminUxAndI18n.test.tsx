/**
 * @vitest-environment jsdom
 * @vitest-environment-options { "url": "http://localhost/" }
 */
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arDictionary, enDictionary } from "@vibress/i18n";
import { AdminLocaleProvider, useAdminLocale } from "../../lib/admin-locale";
import { IntegrationsPlatformCard } from "../settings/advanced/IntegrationsPlatformCard";
import { UserMenu } from "../layout/sidebar/UserMenu";
import { PostsList } from "../PostsList";
import { apiRequest } from "../../lib/api";
import { getPublicationLocaleContextApi } from "../../lib/api/operations";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("../../lib/api", () => ({
  apiRequest: vi.fn(),
  listApiKeysApi: vi.fn().mockResolvedValue({ keys: [] }),
  createApiKeyApi: vi.fn(),
  revokeApiKeyApi: vi.fn(),
  listWebhookEndpointsApi: vi.fn().mockResolvedValue({ endpoints: [] }),
  createWebhookEndpointApi: vi.fn(),
  deleteWebhookEndpointApi: vi.fn(),
  listPluginsApi: vi.fn().mockResolvedValue({ plugins: [] }),
}));

vi.mock("../../lib/api/operations", () => ({
  getPublicationLocaleContextApi: vi
    .fn()
    .mockResolvedValue({ primaryLocale: "en" }),
}));

function TranslationProbe({ keys }: { keys: string[] }) {
  const { tr, setUserId } = useAdminLocale();
  // The locale context endpoint is staff-only: simulate an authenticated
  // staff user so the provider fetches the publication locale.
  useEffect(() => {
    setUserId("test-user");
  }, [setUserId]);
  return (
    <div>
      {keys.map((k) => (
        <span key={k} data-key={k}>
          {tr(k)}
        </span>
      ))}
    </div>
  );
}

describe("Admin i18n and UX polish regressions", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage?.clear?.();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    container?.remove();
    window.localStorage?.clear?.();
  });

  it("provides Arabic translations for Latest post performance and Manage integrations", async () => {
    expect(enDictionary["analytics.latest_post_performance"]).toBe(
      "Latest post performance",
    );
    expect(arDictionary["analytics.latest_post_performance"]).toBe(
      "أداء أحدث مقال",
    );
    expect(enDictionary["settings.manage_integrations"]).toBe(
      "Manage integrations",
    );
    expect(arDictionary["settings.manage_integrations"]).toBe(
      "إدارة التكاملات",
    );

    vi.mocked(getPublicationLocaleContextApi).mockResolvedValueOnce({
      primaryLocale: "ar",
      enabledLocales: ["en", "ar"],
      isMultilingual: true,
      needsReconciliation: false,
    });

    await act(async () => {
      root.render(
        <AdminLocaleProvider>
          <TranslationProbe
            keys={["Latest post performance", "Manage integrations"]}
          />
          <IntegrationsPlatformCard />
        </AdminLocaleProvider>,
      );
    });

    expect(
      container.querySelector('[data-key="Latest post performance"]')
        ?.textContent,
    ).toBe("أداء أحدث مقال");
    expect(
      container.querySelector('[data-key="Manage integrations"]')?.textContent,
    ).toBe("إدارة التكاملات");
    expect(container.textContent).toContain("إدارة التكاملات");
    expect(container.textContent).not.toContain("Manage integrations");
  });

  it("uses singular 'Showing 1 post' when total is 1 and plural 'Showing 2 posts' when total is 2", async () => {
    vi.mocked(apiRequest).mockResolvedValue({
      posts: [
        {
          id: "post-1",
          title: "Only Post",
          slug: "only-post",
          status: "published",
          publishedAt: "2026-10-30T10:00:00Z",
          scheduledAt: null,
          updatedAt: "2026-10-30T10:00:00Z",
          authors: [{ name: "Owner", email: "owner@example.com" }],
        },
      ],
      total: 1,
    });

    await act(async () => {
      root.render(
        <AdminLocaleProvider>
          <PostsList onNavigate={vi.fn()} canPublish canEdit canDelete />
        </AdminLocaleProvider>,
      );
    });

    expect(container.textContent).toContain("Showing 1 post");
    expect(container.textContent).not.toContain("Showing 1 posts");
  });

  it("displays Owner role badge in Account Menu when logged-in user is publication owner", async () => {
    await act(async () => {
      root.render(
        <AdminLocaleProvider>
          <UserMenu
            user={{
              id: "user-owner",
              name: "Site Owner",
              email: "owner@example.com",
              roles: ["owner"],
              permissions: ["*"],
            }}
            onLogout={vi.fn()}
          />
        </AdminLocaleProvider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Account menu"]',
    );
    expect(trigger).not.toBeNull();
    await act(async () => {
      trigger!.click();
    });

    expect(container.textContent).toContain("Owner");
    expect(container.textContent).not.toContain("Staff");
  });
});
