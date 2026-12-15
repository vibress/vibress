/** @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminLocaleProvider, useAdminLocale } from "../../lib/admin-locale";
import { getPublicationLocaleContextApi } from "../../lib/api/operations";
import { fetchSetupStatus } from "../../features/setup/lib";
import { apiRequest } from "../../lib/api";
import { App } from "../../app/App";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

vi.mock("../../lib/api/operations", () => ({
  getPublicationLocaleContextApi: vi.fn().mockResolvedValue({
    primaryLocale: "en",
    enabledLocales: ["en"],
  }),
}));

vi.mock("../../features/setup/lib", () => ({
  fetchSetupStatus: vi.fn(),
  fetchSetupPreflight: vi.fn(),
  completeSetup: vi.fn(),
}));

vi.mock("../../lib/api", () => ({
  apiRequest: vi.fn(),
  ApiError: class ApiError extends Error {
    constructor(
      public code: string,
      message: string,
      public statusCode: number,
    ) {
      super(message);
    }
  },
}));

vi.mock("../../features/setup/SetupWizard", () => ({
  SetupWizard: () => <div data-testid="setup-wizard">Setup</div>,
}));

vi.mock("../LoginPage", () => ({
  LoginPage: () => <div data-testid="login-page">Login</div>,
}));

vi.mock("../AdminShell", () => ({
  AdminShell: () => <div data-testid="admin-shell">Admin</div>,
}));

describe("Unauthenticated /admin/login and /admin/setup avoid 401 console noise", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    if (typeof window.localStorage?.clear === "function") {
      window.localStorage.clear();
    }
    vi.clearAllMocks();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ site: { locale: "en" } }),
      }),
    );
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
  });

  it("skips /locales/context when unauthenticated or on /admin/login and /admin/setup, then fetches once authenticated", async () => {
    let setUserIdFn: ((id: string | null) => void) | undefined;
    function Capture() {
      const { setUserId } = useAdminLocale();
      setUserIdFn = setUserId;
      return null;
    }

    window.history.replaceState({}, "", "/admin/login");
    await act(async () => {
      root.render(
        <AdminLocaleProvider>
          <Capture />
        </AdminLocaleProvider>,
      );
    });
    expect(getPublicationLocaleContextApi).not.toHaveBeenCalled();

    window.history.replaceState({}, "", "/admin/setup");
    await act(async () => {
      root.render(
        <AdminLocaleProvider>
          <Capture />
        </AdminLocaleProvider>,
      );
    });
    expect(getPublicationLocaleContextApi).not.toHaveBeenCalled();

    // Once authenticated on /admin, /locales/context is fetched
    window.history.replaceState({}, "", "/admin");
    await act(async () => {
      setUserIdFn?.("user-1");
    });
    expect(getPublicationLocaleContextApi).toHaveBeenCalledTimes(1);
  });

  it("fetches locale context when authentication resolves while still on /admin/login", async () => {
    let setUserIdFn: ((id: string | null) => void) | undefined;
    function Capture() {
      const { setUserId } = useAdminLocale();
      setUserIdFn = setUserId;
      return null;
    }

    window.history.replaceState({}, "", "/admin/login");
    await act(async () => {
      root.render(
        <AdminLocaleProvider>
          <Capture />
        </AdminLocaleProvider>,
      );
    });
    expect(getPublicationLocaleContextApi).not.toHaveBeenCalled();

    // Production order: the session resolves (setUserId) before navigation
    // away from /admin/login. The context must still be fetched, exactly once.
    await act(async () => {
      setUserIdFn?.("user-1");
    });
    expect(getPublicationLocaleContextApi).toHaveBeenCalledTimes(1);

    window.history.replaceState({}, "", "/admin");
    await act(async () => {});
    expect(getPublicationLocaleContextApi).toHaveBeenCalledTimes(1);
  });

  it("does not call /auth/me or /locales/context when setup is incomplete (/admin/setup)", async () => {
    window.history.replaceState({}, "", "/admin/setup");
    vi.mocked(fetchSetupStatus).mockResolvedValue({ installed: false });

    await act(async () => {
      root.render(<App />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      container.querySelector('[data-testid="setup-wizard"]'),
    ).not.toBeNull();
    expect(apiRequest).not.toHaveBeenCalledWith("/auth/me");
    expect(getPublicationLocaleContextApi).not.toHaveBeenCalled();
  });

  it("does not call /locales/context on /admin/login when /auth/me is unauthenticated", async () => {
    window.history.replaceState({}, "", "/admin/login");
    vi.mocked(fetchSetupStatus).mockResolvedValue({ installed: true });
    vi.mocked(apiRequest).mockRejectedValue(new Error("Unauthorized"));

    await act(async () => {
      root.render(<App />);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(
      container.querySelector('[data-testid="login-page"]'),
    ).not.toBeNull();
    expect(getPublicationLocaleContextApi).not.toHaveBeenCalled();
  });
});
