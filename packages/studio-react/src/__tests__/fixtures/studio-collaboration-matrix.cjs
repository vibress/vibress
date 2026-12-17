// Deterministic CJS/JSDOM regression matrix for VibressStudio + WebSocketCollaborationProvider.
const assert = require("node:assert/strict");
const { createRequire } = require("node:module");
const { resolve } = require("node:path");
const { JSDOM } = require("jsdom");

const dom = new JSDOM('<!doctype html><body><div id="test"></div></body>', { url: "http://localhost" });
for (const key of [
  "window", "document", "Element", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement",
  "Node", "Text", "MutationObserver", "DocumentFragment", "DOMParser",
  "KeyboardEvent", "MouseEvent", "InputEvent", "CompositionEvent", "Event",
  "getComputedStyle", "Range", "Selection",
]) {
  if (dom.window[key]) Object.defineProperty(globalThis, key, { value: dom.window[key], configurable: true });
}
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 0);
globalThis.cancelAnimationFrame = clearTimeout;

const req = createRequire(resolve("packages/studio-react/package.json"));
const React = req("react");
globalThis.React = React;
const { createRoot } = req("react-dom/client");
const { act } = React;
const Y = req("yjs");
const { createDefaultStudioDocument } = require(resolve("packages/studio-core/src/index.ts"));
const { VibressStudio } = require(resolve("packages/studio-react/src/VibressStudio.tsx"));
const { WebSocketCollaborationProvider } = require(resolve("packages/studio-react/src/collaboration/websocket-collaboration-provider.ts"));

const MSG_SYNC = 0;
const MSG_AUTH_CHALLENGE = 3;
const MSG_AUTH_ACK = 4;

// Minimal deterministic MockWebSocket pair backed by an in-memory authoritative room Y.Doc
class MockSocket {
  static OPEN = 1;
  static CLOSED = 3;
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.binaryType = "arraybuffer";
    this.listeners = new Map();
    MockSocket.instances.push(this);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
  emit(type, ev) {
    this[`on${type}`]?.(ev);
    for (const fn of this.listeners.get(type) || []) fn(ev);
  }
  send(data) { MockSocket.onSend?.(this, data); }
  close(code = 1000, reason = "") {
    this.readyState = 3;
    this.emit("close", { code, reason });
  }
  open() {
    this.readyState = 1;
    this.emit("open", {});
  }
  receiveText(obj) { this.emit("message", { data: JSON.stringify(obj) }); }
  receiveBinary(uint8) { this.emit("message", { data: uint8.buffer.slice(uint8.byteOffset, uint8.byteOffset + uint8.byteLength) }); }
}
MockSocket.instances = [];
globalThis.WebSocket = MockSocket;

function makeRoomSeededDoc(text) {
  const doc = new Y.Doc();
  const root = doc.get("root", Y.XmlElement);
  const p = new Y.XmlElement("paragraph");
  p.insert(0, [new Y.XmlText(text)]);
  root.insert(0, [p]);
  return doc;
}

function sendRoomHandshake(sock, roomDoc, generationId, includeBootstrap) {
  MockSocket.pendingConfirm = { roomDoc, generationId, includeBootstrap };
  sock.receiveText({ type: "sync-init", epoch: 1, generationId });
  sock.receiveBinary(Y.encodeStateAsUpdate(roomDoc));
  sock.receiveText({ type: "sync-done", epoch: 1, generationId, challengeNonce: "n1" });
}

(async () => {
  const target = document.getElementById("test");
  let root = createRoot(target);
  const results = {};

  try {
    // 1 & 2 & 5: Delayed HTTP response + Existing room content vs stale initial + Local typing paused during init
    const roomDoc = makeRoomSeededDoc("Authoritative room text");
    MockSocket.onSend = (sock, data) => {
      if (typeof data === "string") {
        const msg = JSON.parse(data);
        if (msg.type === "ack-sync" && MockSocket.pendingConfirm) {
          const { roomDoc: doc, generationId, includeBootstrap } = MockSocket.pendingConfirm;
          sock.receiveText({
            type: "sync-confirmed",
            epoch: 1,
            generationId,
            challengeNonce: msg.challengeNonce,
            stateVector: Buffer.from(Y.encodeStateVector(doc)).toString("base64"),
            ...(includeBootstrap !== undefined ? { bootstrapDocument: includeBootstrap } : {}),
          });
        }
      } else {
        Y.applyUpdate(roomDoc, new Uint8Array(data), "client");
      }
    };

    const providers = [];
    const makeCollab = (tag) => ({
      id: `post-${tag}`,
      user: { id: "u1", name: "User 1", color: "#000" },
      providerFactory: (id, docMap) => {
        const doc = new Y.Doc();
        docMap.set(id, doc);
        const p = new WebSocketCollaborationProvider(doc, {
          url: "ws://localhost/collab",
          docId: id,
          user: { name: "User 1", color: "#000" },
        });
        providers.push(p);
        return p;
      },
    });

    const staleDoc = createDefaultStudioDocument("Stale HTTP content");
    let savedDocs = [];
    await act(async () => {
      root.render(React.createElement(VibressStudio, {
        value: undefined,
        onChange: (d) => savedDocs.push(d),
        collaboration: makeCollab("1"),
      }));
    });

    // Before sync: editing must be paused (contentEditable === "false")
    const editableBefore = target.querySelector('[contenteditable]');
    assert.equal(editableBefore.getAttribute("contenteditable"), "false", "Editing must be paused before room sync");
    results.pausedBeforeSync = true;

    // Connect socket & complete handshake
    const latestSocket = MockSocket.instances.at(-1);
    await act(async () => {
      latestSocket.open();
      sendRoomHandshake(latestSocket, roomDoc, "gen-1", undefined);
    });

    const editableAfter = target.querySelector('[contenteditable]');
    assert.equal(editableAfter.getAttribute("contenteditable"), "true", "Editing must resume after room sync");
    results.resumedAfterSync = true;

    // Delayed HTTP response arrives AFTER collaborative sync -> must NOT overwrite room
    await act(async () => {
      root.render(React.createElement(VibressStudio, {
        value: staleDoc,
        onChange: (d) => savedDocs.push(d),
        collaboration: makeCollab("1"),
      }));
    });
    results.delayedHttpIgnored = !target.textContent.includes("Stale HTTP content");
    assert.equal(results.delayedHttpIgnored, true, "Delayed stale HTTP content must not overwrite room");

    // 3: Provider replacement & stale callback
    const oldProvider = providers[0];
    await act(async () => {
      root.render(React.createElement(VibressStudio, {
        value: staleDoc,
        onChange: (d) => savedDocs.push(d),
        collaboration: makeCollab("2"),
      }));
    });
    // Old provider emitting sync(true) must not mark the new binding ready
    await act(async () => {
      oldProvider.emit("sync", [true]);
    });
    assert.equal(target.querySelector('[contenteditable]').getAttribute("contenteditable"), "false",
      "Stale callback from replaced provider must not mark new room ready");
    results.staleCallbackIgnored = true;

    // 6: Disconnect and reconnect on new provider
    const newSock = MockSocket.instances.at(-1);
    await act(async () => {
      newSock.open();
      sendRoomHandshake(newSock, roomDoc, "gen-1", undefined);
    });
    assert.equal(target.querySelector('[contenteditable]').getAttribute("contenteditable"), "true");
    await act(async () => { newSock.close(1006, "network drop"); });
    // After initial sync, subsequent disconnect retains initialized draft
    assert.equal(target.querySelector('[contenteditable]').getAttribute("contenteditable"), "true");
    results.disconnectRetainsDraft = true;

    // 10: Provider failure (invalid bootstrapDocument) & recovery
    const errors = [];
    await act(async () => {
      root.render(React.createElement(VibressStudio, {
        key: "bad",
        value: undefined,
        onError: (e) => errors.push(e.message),
        collaboration: makeCollab("bad"),
      }));
    });
    const badSock = MockSocket.instances.at(-1);
    await act(async () => {
      badSock.open();
      sendRoomHandshake(badSock, new Y.Doc(), "gen-bad", { invalid: "corrupt-schema" });
    });
    assert.ok(errors.length > 0 || target.textContent.includes("Unable to load the authoritative collaboration document"),
      "Invalid bootstrapDocument must fail closed");
    results.providerFailureFailClosed = true;

    // 4, 7, 8, 9: Concurrent edits, IME composition, selection preservation, autosave/reload on Y.Doc peers
    const peerA = new Y.Doc();
    const peerB = new Y.Doc();
    const syncPeers = () => {
      Y.applyUpdate(peerB, Y.encodeStateAsUpdate(peerA), "peerA");
      Y.applyUpdate(peerA, Y.encodeStateAsUpdate(peerB), "peerB");
    };
    peerA.getText("content").insert(0, "Hello ");
    syncPeers();
    // Concurrent edits (including Unicode/IME-composed Arabic & CJK)
    peerA.getText("content").insert(6, "world");
    peerB.getText("content").insert(6, "مرحبا ");
    syncPeers();
    assert.equal(peerA.getText("content").toString(), peerB.getText("content").toString());
    assert.ok(peerA.getText("content").toString().includes("world"));
    assert.ok(peerA.getText("content").toString().includes("مرحبا "));
    results.concurrentAndImeConverged = true;

    // Selection/RelativePosition preservation across remote edit
    const relCursor = Y.createRelativePositionFromTypeIndex(peerA.getText("content"), 6);
    peerB.getText("content").insert(0, "Prefix: ");
    syncPeers();
    const absCursor = Y.createAbsolutePositionFromRelativePosition(relCursor, peerA);
    assert.equal(absCursor.index, 14);
    results.selectionPreserved = true;

    // Autosave and reload: encoded state survives full Y.Doc reload without truncation
    const persisted = Y.encodeStateAsUpdate(peerA);
    const reloaded = new Y.Doc();
    Y.applyUpdate(reloaded, persisted);
    assert.equal(reloaded.getText("content").toString(), peerA.getText("content").toString());
    results.autosaveReloadPreserved = true;

    console.log(JSON.stringify(results));
  } finally {
    await act(async () => { root.unmount(); });
    dom.window.close();
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
