import fs from "node:fs";
import path from "node:path";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  invalidateMemberSession,
  MEMBER_AUTH_CHANGED_EVENT,
  useMember,
  type HeaderMember,
} from "../useMember";

function collectSourceFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    } else if (
      /\.(css|ts|tsx|js|jsx)$/.test(entry.name) &&
      !/\.test\./.test(entry.name)
    ) {
      files.push(fullPath);
    }
  }
  return files;
}

function MemberProbe({ testId }: { testId: string }) {
  const member = useMember();
  return (
    <div data-testid={testId}>
      {member ? member.email : "anonymous"}
    </div>
  );
}

function deferred<T>() {
  let resolve: (value: T | PromiseLike<T>) => void = () => undefined;
  let reject: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function sessionResponse(member: HeaderMember | null): Response {
  return new Response(
    JSON.stringify({ authenticated: member !== null, member }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("Public web fonts & useMember session deduplication", () => {
  const originalFetch = global.fetch;
  let container: HTMLDivElement;

  beforeEach(() => {
    invalidateMemberSession();
    container = document.createElement("div");
    document.body.appendChild(container);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    container.remove();
    invalidateMemberSession();
    vi.restoreAllMocks();
  });

  it("contains zero external fonts.googleapis.com references in apps/web/src", () => {
    const webSrcDir = path.resolve(__dirname, "../..");
    const files = collectSourceFiles(webSrcDir);
    const matches: string[] = [];
    for (const file of files) {
      if (file.endsWith("useMember.test.tsx")) continue;
      const content = fs.readFileSync(file, "utf8");
      if (content.includes("fonts.googleapis.com")) {
        matches.push(path.relative(webSrcDir, file));
      }
    }
    expect(matches).toEqual([]);
  });

  it("calls /api/members/v1/session and deduplicates concurrent useMember mounts", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ authenticated: false, member: null }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <>
          <MemberProbe testId="header" />
          <MemberProbe testId="comments" />
        </>,
      );
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("/api/members/v1/session", {
      credentials: "include",
    });
    expect(container.querySelector('[data-testid="header"]')?.textContent).toBe(
      "anonymous",
    );
    expect(
      container.querySelector('[data-testid="comments"]')?.textContent,
    ).toBe("anonymous");

    await act(async () => {
      root.unmount();
    });
  });

  it("shares authenticated member across subscribers and refreshes on auth change", async () => {
    const signedInMember: HeaderMember = {
      id: "mem_1",
      email: "reader@example.com",
      name: "Reader",
    };

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ authenticated: false, member: null }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ authenticated: true, member: signedInMember }),
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <>
          <MemberProbe testId="header" />
          <MemberProbe testId="comments" />
        </>,
      );
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="header"]')?.textContent).toBe(
      "anonymous",
    );

    await act(async () => {
      window.dispatchEvent(new CustomEvent(MEMBER_AUTH_CHANGED_EVENT));
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="header"]')?.textContent).toBe(
      "reader@example.com",
    );
    expect(
      container.querySelector('[data-testid="comments"]')?.textContent,
    ).toBe("reader@example.com");

    await act(async () => {
      root.unmount();
    });
  });

  it("ignores a stale in-flight response that resolves after invalidation", async () => {
    const staleMember: HeaderMember = { id: "mem_old", email: "old@example.com", name: null };
    const freshMember: HeaderMember = { id: "mem_new", email: "new@example.com", name: null };
    let resolveStale: (v: unknown) => void = () => undefined;
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        () => new Promise((resolve) => { resolveStale = resolve; }),
      )
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ authenticated: true, member: freshMember }),
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    const root = createRoot(container);
    await act(async () => {
      root.render(<MemberProbe testId="header" />);
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent(MEMBER_AUTH_CHANGED_EVENT));
    });
    expect(container.querySelector('[data-testid="header"]')?.textContent).toBe(
      "new@example.com",
    );

    await act(async () => {
      resolveStale({
        ok: true,
        json: async () => ({ authenticated: true, member: staleMember }),
      });
    });
    expect(container.querySelector('[data-testid="header"]')?.textContent).toBe(
      "new@example.com",
    );

    // The stale (pre-invalidation) response must not replace the fresh cache.
    const remount = document.createElement("div");
    document.body.appendChild(remount);
    const root2 = createRoot(remount);
    await act(async () => {
      root2.render(<MemberProbe testId="again" />);
    });
    expect(remount.querySelector('[data-testid="again"]')?.textContent).toBe(
      "new@example.com",
    );

    await act(async () => {
      root2.unmount();
      root.unmount();
    });
    remount.remove();
  });

  it("does not notify subscribers from an outdated consecutive invalidation", async () => {
    const initial = deferred<Response>();
    const outdatedRefresh = deferred<Response>();
    const latestRefresh = deferred<Response>();
    const staleMember: HeaderMember = {
      id: "mem_old",
      email: "old@example.com",
      name: null,
    };
    const intermediateMember: HeaderMember = {
      id: "mem_middle",
      email: "middle@example.com",
      name: null,
    };
    const latestMember: HeaderMember = {
      id: "mem_new",
      email: "new@example.com",
      name: null,
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => initial.promise)
      .mockImplementationOnce(() => outdatedRefresh.promise)
      .mockImplementationOnce(() => latestRefresh.promise);
    global.fetch = fetchMock;

    const root = createRoot(container);
    await act(async () => {
      root.render(
        <>
          <MemberProbe testId="header" />
          <MemberProbe testId="comments" />
        </>,
      );
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent(MEMBER_AUTH_CHANGED_EVENT));
      window.dispatchEvent(new CustomEvent(MEMBER_AUTH_CHANGED_EVENT));
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);

    await act(async () => {
      latestRefresh.resolve(sessionResponse(latestMember));
    });
    for (const request of [outdatedRefresh, initial]) {
      await act(async () => {
        request.resolve(
          sessionResponse(request === initial ? staleMember : intermediateMember),
        );
      });
    }

    for (const testId of ["header", "comments"]) {
      expect(container.querySelector(`[data-testid="${testId}"]`)?.textContent).toBe(
        "new@example.com",
      );
    }

    const remount = document.createElement("div");
    document.body.appendChild(remount);
    const root2 = createRoot(remount);
    await act(async () => {
      root2.render(<MemberProbe testId="again" />);
    });
    expect(remount.querySelector('[data-testid="again"]')?.textContent).toBe(
      "new@example.com",
    );

    await act(async () => {
      root2.unmount();
      root.unmount();
    });
    remount.remove();
  });

  it("does not let a stale failed request clear a newer successful session", async () => {
    const staleRequest = deferred<Response>();
    const latestMember: HeaderMember = {
      id: "mem_new",
      email: "new@example.com",
      name: null,
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => staleRequest.promise)
      .mockResolvedValueOnce(sessionResponse(latestMember));
    global.fetch = fetchMock;

    const root = createRoot(container);
    await act(async () => {
      root.render(<MemberProbe testId="header" />);
    });
    await act(async () => {
      window.dispatchEvent(new CustomEvent(MEMBER_AUTH_CHANGED_EVENT));
    });
    expect(container.querySelector('[data-testid="header"]')?.textContent).toBe(
      "new@example.com",
    );

    await act(async () => {
      staleRequest.reject(new Error("stale request failed"));
    });
    expect(container.querySelector('[data-testid="header"]')?.textContent).toBe(
      "new@example.com",
    );

    const remount = document.createElement("div");
    document.body.appendChild(remount);
    const root2 = createRoot(remount);
    await act(async () => {
      root2.render(<MemberProbe testId="again" />);
    });
    expect(remount.querySelector('[data-testid="again"]')?.textContent).toBe(
      "new@example.com",
    );

    await act(async () => {
      root2.unmount();
      root.unmount();
    });
    remount.remove();
  });
});
