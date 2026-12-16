// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { sendNewsletterNowApi } from "../lib/api";
import { NewslettersSettings } from "./NewslettersSettings";

vi.mock("../lib/api", () => ({
  listNewslettersApi: async () => ({ newsletters: [] }),
  listSuppressionsApi: async () => ({ suppressions: [] }),
  listNewsletterSendsApi: async () => ({
    sends: [
      { id: "first", subject: "First", status: vi.mocked(sendNewsletterNowApi).mock.calls.length ? "sent" : "draft" },
      { id: "second", subject: "Second", status: "draft" },
    ],
  }),
  sendNewsletterNowApi: vi.fn(),
}));

it.each(["ltr", "rtl"])("replaces dispatch success on failure and recovers on retry (%s)", async (dir) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  host.dir = dir;
  const root = createRoot(host);
  const dispatch = vi.mocked(sendNewsletterNowApi).mockReset();
  const result = { recipientCount: 2, batchCount: 1 };
  dispatch
    .mockResolvedValueOnce(result)
    .mockRejectedValueOnce(new Error("Dispatch denied"))
    .mockResolvedValueOnce(result);
  const click = async (label: string) => {
    const button = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes(label));
    if (!button) throw new Error(`Missing ${label}`);
    await act(async () => button.click());
  };
  try {
    await act(async () => root.render(<NewslettersSettings />));
    await click("Broadcasts");
    await click("Dispatch Now");
    expect(dispatch).toHaveBeenLastCalledWith("first");
    expect(host.textContent).toContain("Newsletter dispatch initiated");
    await click("Dispatch Now");
    expect(dispatch).toHaveBeenLastCalledWith("second");
    expect(host.textContent).toContain("Dispatch denied");
    expect(host.textContent).not.toContain("Newsletter dispatch initiated");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Dispatch denied");
    await click("Dispatch Now");
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Newsletter dispatch initiated");
    expect(host.textContent).not.toContain("Dispatch denied");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
