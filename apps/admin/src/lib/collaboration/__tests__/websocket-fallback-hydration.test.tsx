/** @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createDefaultStudioDocument, type StudioDocument } from "@vibress/studio-core";
import { CollaborativeVibressStudio as VibressStudio } from "../../../components/editor/CollaborativeVibressStudio";
import { WebSocketCollaborationProvider } from "../websocket-collaboration-provider";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FailingWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FailingWebSocket[] = [];
  readyState = FailingWebSocket.CONNECTING;
  binaryType = "arraybuffer";
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(readonly url: string) {
    FailingWebSocket.instances.push(this);
  }

  send() {}

  close(code = 1006, reason = "404 Not Found") {
    if (this.readyState === FailingWebSocket.CLOSED) return;
    this.readyState = FailingWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }
}

describe("VibressStudio collaboration WS fallback hydration", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    FailingWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FailingWebSocket);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("hydrates saved document and never emits empty content when collaboration WS fails", async () => {
    const savedDoc = createDefaultStudioDocument("Saved article body that must survive reload");
    const emittedDocs: StudioDocument[] = [];

    const collaboration = {
      id: "post-1-k0",
      user: { id: "u1", name: "Owner", color: "#3b82f6" },
      providerFactory: (id: string, docMap: Map<string, Y.Doc>) => {
        const doc = docMap.get(id) || new Y.Doc();
        docMap.set(id, doc);
        return new WebSocketCollaborationProvider(doc, {
          url: "ws://localhost:8899/api/admin/v1/posts/post-1/collaboration/ws",
          docId: id,
          maxInitialConnectAttempts: 1,
          user: { id: "u1", name: "Owner", color: "#3b82f6" },
        });
      },
    };

    await act(async () => {
      root.render(
        <VibressStudio
          value={savedDoc}
          collaboration={collaboration}
          onChange={(doc) => emittedDocs.push(doc)}
        />,
      );
    });

    // While collaboration is pending before failure, onChange must not emit empty content
    expect(emittedDocs).toHaveLength(0);
    expect(FailingWebSocket.instances).toHaveLength(1);

    // Simulate WS 404 / upgrade failure
    await act(async () => {
      FailingWebSocket.instances[0]?.onerror?.();
    });

    // Editor must degrade gracefully to local editing and hydrate the saved body
    const editable = container.querySelector('[aria-label="Editor content"]');
    expect(editable).not.toBeNull();
    expect(editable?.getAttribute("contenteditable")).toBe("true");
    expect(editable?.textContent).toContain("Saved article body that must survive reload");

    // Saved content must never have been overwritten by an empty unhydrated WS snapshot
    expect(emittedDocs).toHaveLength(0);
    expect(FailingWebSocket.instances).toHaveLength(1);
  });
});
