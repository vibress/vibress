/** @vitest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  type LexicalEditor,
} from "lexical";
import {
  createDefaultStudioDocument,
  createEmptyStudioDocument,
  type StudioDocument,
} from "@vibress/studio-core";
import { CollaborativeVibressStudio as VibressStudio } from "../../../components/editor/CollaborativeVibressStudio";
import { WebSocketCollaborationProvider } from "../websocket-collaboration-provider";

vi.mock("@lexical/yjs", () => ({
  createBinding: () => ({
    root: {
      isEmpty: () => true,
      getSharedType: () => ({
        observeDeep: () => {},
        unobserveDeep: () => {},
      }),
    },
  }),
  initLocalState: () => {},
  syncCursorPositions: () => {},
  syncLexicalUpdateToYjs: () => {},
  syncYjsChangesToLexical: () => {},
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class ScriptedWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: ScriptedWebSocket[] = [];
  readyState = ScriptedWebSocket.CONNECTING;
  binaryType = "arraybuffer";
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Array<string | ArrayBufferLike> = [];

  constructor(readonly url: string) {
    ScriptedWebSocket.instances.push(this);
  }

  send(data: string | ArrayBufferLike) {
    this.sent.push(data);
  }

  close(code = 1006, reason = "close") {
    if (this.readyState === ScriptedWebSocket.CLOSED) return;
    this.readyState = ScriptedWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  open() {
    this.readyState = ScriptedWebSocket.OPEN;
    this.onopen?.();
  }

  receive(payload: unknown) {
    this.onmessage?.({ data: payload } as MessageEvent);
  }

  receiveJson(payload: Record<string, unknown>) {
    this.receive(JSON.stringify(payload));
  }

  binarySends() {
    return this.sent.filter(
      (sent) => typeof sent !== "string",
    ).length;
  }
}

function handshake(
  socket: ScriptedWebSocket,
  bootstrap?: StudioDocument,
  epoch = 1,
  generationId = "generation-1",
  nonce = "nonce-1",
) {
  socket.open();
  socket.receiveJson({ type: "sync-init", epoch, generationId });
  socket.receiveJson({
    type: "sync-done",
    epoch,
    generationId,
    challengeNonce: nonce,
  });
  socket.receiveJson({
    type: "sync-confirmed",
    epoch,
    generationId,
    challengeNonce: nonce,
    ...(bootstrap === undefined ? {} : { bootstrapDocument: bootstrap }),
  });
}

function makeCollaboration(
  overrides: Partial<{
    maxInitialConnectAttempts: number;
    reconnectIntervalMs: number;
  }> = {},
) {
  return {
    id: "post-1-k0",
    user: { id: "u1", name: "Owner", color: "#3b82f6" },
    providerFactory: (id: string, docMap: Map<string, Y.Doc>) => {
      const doc = docMap.get(id) || new Y.Doc();
      docMap.set(id, doc);
      return new WebSocketCollaborationProvider(doc, {
        url: "ws://localhost:8899/api/admin/v1/posts/post-1/collaboration/ws",
        docId: id,
        maxInitialConnectAttempts:
          overrides.maxInitialConnectAttempts ?? 1,
        reconnectIntervalMs: overrides.reconnectIntervalMs ?? 1000,
        user: { id: "u1", name: "Owner", color: "#3b82f6" },
      });
    },
  };
}

interface Harness {
  container: HTMLDivElement;
  root: Root;
  editor: { current: LexicalEditor | null };
  emitted: StudioDocument[];
}

const activeHarnesses: Harness[] = [];

async function renderStudio(params: {
  value: StudioDocument;
  collaboration?: ReturnType<typeof makeCollaboration>;
  readOnly?: boolean;
  onError?: (error: Error) => void;
}): Promise<Harness> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const editor = { current: null as LexicalEditor | null };
  const emitted: StudioDocument[] = [];

  await act(async () => {
    root.render(
      <VibressStudio
        value={params.value}
        collaboration={params.collaboration}
        readOnly={params.readOnly ?? false}
        {...(params.onError !== undefined ? { onError: params.onError } : {})}
        onEditorReady={(instance) => {
          editor.current = instance;
        }}
        onChange={(doc) => emitted.push(doc)}
      />,
    );
  });

  const harness: Harness = { container, root, editor, emitted };
  activeHarnesses.push(harness);
  return harness;
}

function editorContent(container: HTMLElement) {
  return container.querySelector('[aria-label="Editor content"]');
}

function expectReadOnly(harness: Harness) {
  const content = editorContent(harness.container);
  expect(content).not.toBeNull();
  expect(content?.getAttribute("contenteditable")).toBe("false");
  expect(harness.editor.current?.isEditable()).toBe(false);
}

function expectEditable(harness: Harness) {
  const content = editorContent(harness.container);
  expect(content).not.toBeNull();
  expect(content?.getAttribute("contenteditable")).toBe("true");
  expect(harness.editor.current?.isEditable()).toBe(true);
}

async function editEditor(editor: LexicalEditor, text: string) {
  await act(async () => {
    editor.update(() => {
      $getRoot().clear();
      const paragraph = $createParagraphNode();
      paragraph.append($createTextNode(text));
      $getRoot().append(paragraph);
    });
  });
}

async function appendEditorText(editor: LexicalEditor, text: string) {
  await act(async () => {
    editor.update(() => {
      $getRoot().clear();
      const paragraph = $createParagraphNode();
      paragraph.append($createTextNode(text));
      $getRoot().append(paragraph);
    });
  });
}

describe("VibressStudio collaboration WS fallback hardening", () => {
  beforeEach(() => {
    ScriptedWebSocket.instances = [];
    vi.stubGlobal("WebSocket", ScriptedWebSocket);
  });

  afterEach(async () => {
    for (const harness of activeHarnesses.splice(0)) {
      await act(async () => {
        harness.root.unmount();
      });
      harness.container.remove();
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps the editor read-only and suppresses local persistence when the initial WS fails", async () => {
    const savedDoc = createDefaultStudioDocument(
      "Saved article body that must survive reload",
    );
    const onError = vi.fn();
    const harness = await renderStudio({
      value: savedDoc,
      collaboration: makeCollaboration(),
      onError,
    });

    // No room authority yet: the editor is not editable and no local edit is emitted.
    expectReadOnly(harness);
    expect(harness.emitted).toHaveLength(0);
    expect(ScriptedWebSocket.instances).toHaveLength(1);

    // Simulate the initial upgrade failure.
    await act(async () => {
      ScriptedWebSocket.instances[0]?.close(1006, "WebSocket connection failed");
    });

    expectReadOnly(harness);
    expect(editorContent(harness.container)?.textContent).toContain(
      "Saved article body that must survive reload",
    );
    expect(harness.emitted).toHaveLength(0);
    expect(ScriptedWebSocket.instances).toHaveLength(1);

    // A programmatic/local update must not be persisted or emitted while the
    // room is unauthenticated, even though the editor instance still exists.
    const emissionsBefore = harness.emitted.length;
    await editEditor(harness.editor.current!, "injected local edit");
    expect(harness.emitted).toHaveLength(emissionsBefore);
  });

  it("allows connected editing when the room is synced", async () => {
    const emptyDoc = createEmptyStudioDocument();
    const providers: WebSocketCollaborationProvider[] = [];
    const syncEvents: boolean[] = [];
    const collaboration = {
      ...makeCollaboration(),
      providerFactory: (id: string, docMap: Map<string, Y.Doc>) => {
        const provider = makeCollaboration().providerFactory(id, docMap);
        providers.push(provider);
        provider.on("sync", (synced) => syncEvents.push(synced === true));
        return provider;
      },
    };
    const onError = vi.fn();
    const harness = await renderStudio({
      value: emptyDoc,
      collaboration,
      onError,
    });

    expect(onError).not.toHaveBeenCalled();
    expect(ScriptedWebSocket.instances).toHaveLength(1);
    const socket = ScriptedWebSocket.instances.at(-1)!;

    await act(async () => {
      handshake(socket);
    });

    expect(syncEvents).toContain(true);
    expect(providers).toHaveLength(1);
    expect(providers[0]?.currentEpoch).toBe(1);
    expect(onError).not.toHaveBeenCalled();
    expect(harness.container.querySelector('[role="alert"]')).toBeNull();
    expectEditable(harness);
    expect(harness.emitted).toHaveLength(0);

    await appendEditorText(harness.editor.current!, "Collaborative edit");
    expect(harness.emitted.length).toBeGreaterThan(0);
    expect(JSON.stringify(harness.emitted.at(-1))).toContain(
      "Collaborative edit",
    );
  });

  it("honors explicit readOnly after a successful room sync", async () => {
    const emptyDoc = createEmptyStudioDocument();
    const onError = vi.fn();
    const harness = await renderStudio({
      value: emptyDoc,
      collaboration: makeCollaboration(),
      readOnly: true,
      onError,
    });

    const socket = ScriptedWebSocket.instances[0];
    expect(socket).toBeDefined();
    await act(async () => {
      handshake(socket!);
    });

    // The room is ready, but the host has explicitly paused editing.
    expect(onError).not.toHaveBeenCalled();
    expectReadOnly(harness);
    expect(harness.emitted).toHaveLength(0);
  });

  it("enters read-only and surfaces a bootstrap error for an invalid authoritative document", async () => {
    const onError = vi.fn();
    const emptyRootDocument = createEmptyStudioDocument();
    emptyRootDocument.root.children = [];
    const harness = await renderStudio({
      value: emptyRootDocument,
      collaboration: makeCollaboration(),
      onError,
    });

    const socket = ScriptedWebSocket.instances[0];
    expect(socket).toBeDefined();
    if (!socket) throw new Error("Expected WebSocket instance");
    await act(async () => {
      handshake(
        socket,
        {
          schema: "vibress-studio",
          version: 1,
          root: { type: "root", children: [{ type: "root", children: [] }] },
        } as unknown as StudioDocument,
      );
    });

    expectReadOnly(harness);
    expect(
      harness.container.querySelector('[role="alert"]'),
    ).not.toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(harness.emitted).toHaveLength(0);
  });

  it("recovers to editable after a transient failure and a successful re-sync", async () => {
    const emptyDoc = createEmptyStudioDocument();
    const harness = await renderStudio({
      value: emptyDoc,
      collaboration: makeCollaboration({
        maxInitialConnectAttempts: 3,
        reconnectIntervalMs: 10,
      }),
    });

    // Initial attempt fails before opening; the room is not authoritative.
    await act(async () => {
      ScriptedWebSocket.instances[0]?.close(1006, "transient");
    });
    expectReadOnly(harness);
    expect(harness.emitted).toHaveLength(0);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    const reconnected = ScriptedWebSocket.instances.at(-1);
    expect(reconnected).toBeDefined();
    await act(async () => {
      handshake(reconnected!);
    });
    await vi.waitFor(() => expectEditable(harness), { timeout: 2000 });

    await appendEditorText(harness.editor.current!, "Recovered edit");
    expect(JSON.stringify(harness.emitted.at(-1))).toContain(
      "Recovered edit",
    );
  });

  it("fences editing on restore and blocks local persistence", async () => {
    const emptyDoc = createEmptyStudioDocument();
    const harness = await renderStudio({
      value: emptyDoc,
      collaboration: makeCollaboration(),
    });

    const socket = ScriptedWebSocket.instances[0];
    expect(socket).toBeDefined();
    await act(async () => {
      handshake(socket!);
    });
    expectEditable(harness);
    const binarySendsBefore = socket!.binarySends();

    // The server invalidated this generation with a newer epoch/generation.
    await act(async () => {
      socket!.receiveJson({
        type: "sync-init",
        epoch: 2,
        generationId: "generation-2",
      });
    });

    expectReadOnly(harness);
    expect(harness.editor.current?.isEditable()).toBe(false);

    const emissionsBefore = harness.emitted.length;
    const binarySendsAfter = socket!.binarySends();
    expect(binarySendsAfter).toBe(binarySendsBefore);
    expect(harness.emitted).toHaveLength(emissionsBefore);
  });

  it("fences editing on 4409 epoch conflict and blocks local persistence", async () => {
    const emptyDoc = createEmptyStudioDocument();
    const harness = await renderStudio({
      value: emptyDoc,
      collaboration: makeCollaboration(),
    });

    const socket = ScriptedWebSocket.instances[0];
    expect(socket).toBeDefined();
    await act(async () => {
      handshake(socket!);
    });
    expectEditable(harness);

    await act(async () => {
      socket!.close(4409, "epoch conflict");
    });

    expectReadOnly(harness);
    expect(ScriptedWebSocket.instances).toHaveLength(1);
    expect(harness.emitted).toHaveLength(0);
  });

  it("hydrates a non-empty authoritative bootstrap over a pre-loaded value prop without collab splice errors", async () => {
    const preloadedDoc = createDefaultStudioDocument(
      "Preloaded HTTP snapshot content",
    );
    const authoritativeBootstrap = createDefaultStudioDocument(
      "Authoritative room bootstrap content",
    );
    const onError = vi.fn();
    const harness = await renderStudio({
      value: preloadedDoc,
      collaboration: makeCollaboration(),
      onError,
    });

    // Before sync completes, the editor stays read-only and displays the saved value.
    expectReadOnly(harness);
    expect(editorContent(harness.container)?.textContent).toContain(
      "Preloaded HTTP snapshot content",
    );

    const socket = ScriptedWebSocket.instances[0];
    expect(socket).toBeDefined();
    await act(async () => {
      handshake(socket!, authoritativeBootstrap);
    });

    expect(onError).not.toHaveBeenCalled();
    expect(
      harness.container.querySelector('[role="alert"]'),
    ).toBeNull();
    expectEditable(harness);
    expect(editorContent(harness.container)?.textContent).toContain(
      "Authoritative room bootstrap content",
    );
  });
});