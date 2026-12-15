// @vitest-environment jsdom
import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { InlineSubscribeForm } from "../InlineSubscribeForm";
import { SubscribeModal } from "../SubscribeModal";

describe("Public Subscribe Forms — API Integration & Accurate Copy", () => {
  let container: HTMLDivElement;
  let root: Root;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("InlineSubscribeForm posts to /api/members/v1/auth/request and asks user to check email", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          message: "If this email can receive a sign-in link, we have sent one.",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    globalThis.fetch = fetchMock;

    await act(async () => {
      root.render(<InlineSubscribeForm locale="en" />);
    });

    const input = container.querySelector('input[type="email"]') as HTMLInputElement;
    const form = container.querySelector("form") as HTMLFormElement;

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(input, "reader@vibress.local");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/members/v1/auth/request",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        body: JSON.stringify({ email: "reader@vibress.local" }),
      }),
    );

    const button = container.querySelector('button[type="submit"]');
    expect(button?.textContent).toBe("Check your email");
    expect(button?.textContent).not.toBe("Subscribed!");

    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toContain("Check your email inbox");
  });

  it("InlineSubscribeForm displays error alert and never claims success when API fails", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          errors: [{ code: "TOO_MANY_REQUESTS", message: "Too many requests." }],
        }),
        { status: 429, headers: { "Content-Type": "application/json" } },
      ),
    );
    globalThis.fetch = fetchMock;

    await act(async () => {
      root.render(<InlineSubscribeForm locale="en" />);
    });

    const input = container.querySelector('input[type="email"]') as HTMLInputElement;
    const form = container.querySelector("form") as HTMLFormElement;

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(input, "reader@vibress.local");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("Too many requests.");

    const button = container.querySelector('button[type="submit"]');
    expect(button?.textContent).toBe("Subscribe");
  });

  it("InlineSubscribeForm uses Arabic check-email copy in ar locale", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ message: "ok" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await act(async () => {
      root.render(<InlineSubscribeForm locale="ar" />);
    });

    const input = container.querySelector('input[type="email"]') as HTMLInputElement;
    const form = container.querySelector("form") as HTMLFormElement;

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(input, "reader@vibress.local");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    const button = container.querySelector('button[type="submit"]');
    expect(button?.textContent).toBe("تحقق من بريدك");
  });

  it("SubscribeModal posts to /api/members/v1/auth/request and surfaces errors on failure", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("network down"));
    globalThis.fetch = fetchMock;

    await act(async () => {
      root.render(
        <SubscribeModal
          isOpen={true}
          onClose={() => {}}
          siteTitle="Vibress"
          locale="en"
        />,
      );
    });

    const input = container.querySelector('input[type="email"]') as HTMLInputElement;
    const form = container.querySelector("form") as HTMLFormElement;

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      setter?.call(input, "reader@vibress.local");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/members/v1/auth/request",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
      }),
    );

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Unable to subscribe");
    expect(container.querySelector(".subscribe-modal-success")).toBeNull();
  });
});
