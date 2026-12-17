import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { WebSocketCollaborationProvider } from "../collaboration/websocket-collaboration-provider";

class TestSocket {
  static readonly OPEN = 1;
  static readonly CONNECTING = 0;
  static latest: TestSocket;
  readyState = TestSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: Array<string | Uint8Array> = [];

  constructor(readonly url: string) { TestSocket.latest = this; }
  open() { this.readyState = TestSocket.OPEN; this.onopen?.(); }
  receive(data: string | ArrayBuffer) { this.onmessage?.(new MessageEvent("message", { data })); }
  send(data: string | Uint8Array) { this.sent.push(data); }
  close() { this.readyState = 3; this.onclose?.({ code: 1006, reason: "fixture disconnect" }); }
}

const control = (type: string, generationId = "room-one") => JSON.stringify({
  type, epoch: 1, generationId, challengeNonce: "fixture-nonce",
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Studio collaboration authoritative initial sync", () => {
  it("does not bootstrap on a timer or from a stale generation", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", TestSocket);
    const local = new Y.Doc();
    const provider = new WebSocketCollaborationProvider(local, {
      url: "ws://127.0.0.1/test", docId: "room", user: { id: "a", name: "A", color: "blue" },
    });
    const synced = vi.fn();
    provider.on("sync", synced);
    try {
      provider.connect();
      const socket = TestSocket.latest;
      socket.open();
      vi.advanceTimersByTime(3000);
      socket.receive(control("sync-done"));
      socket.receive(control("sync-init"));
      socket.receive(control("sync-done", "stale-room"));
      expect(synced).not.toHaveBeenCalled();
      expect(socket.sent.filter((frame) => typeof frame === "string" && frame.includes("ack-sync"))).toHaveLength(0);
      socket.receive(control("sync-done"));
      socket.receive(control("sync-done"));
      socket.receive(control("sync-confirmed", "stale-room"));
      expect(synced).not.toHaveBeenCalled();
      socket.receive(control("sync-confirmed"));
      socket.receive(control("sync-confirmed"));
      expect(synced.mock.calls).toEqual([[true]]);
      expect(socket.sent.filter((frame) => typeof frame === "string" && frame.includes("ack-sync"))).toHaveLength(1);
    } finally { provider.destroy(); local.destroy(); }
  });

  it("retains local text through reconnect and merges it with a peer edit", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", TestSocket);
    const local = new Y.Doc();
    const peer = new Y.Doc();
    const provider = new WebSocketCollaborationProvider(local, {
      url: "ws://127.0.0.1/test", docId: "room", reconnectIntervalMs: 100,
      user: { id: "a", name: "A", color: "blue" },
    });
    try {
      provider.connect();
      const first = TestSocket.latest;
      first.open();
      first.receive(control("sync-init"));
      first.receive(control("sync-done"));
      first.receive(control("sync-confirmed"));
      first.close();
      const localText = "المحرر الأول · local unsaved text";
      const peerText = "المحرر الثاني · remote text";
      local.getText("body").insert(0, localText);
      peer.getText("body").insert(0, peerText);
      vi.advanceTimersByTime(100);
      const resumed = TestSocket.latest;
      expect(resumed).not.toBe(first);
      resumed.open();
      resumed.receive(control("sync-init"));
      resumed.receive(Uint8Array.from(Y.encodeStateAsUpdate(peer)).buffer);
      resumed.receive(control("sync-done"));
      resumed.receive(control("sync-confirmed"));
      for (const frame of resumed.sent) if (typeof frame !== "string") Y.applyUpdate(peer, frame);
      expect(peer.getText("body").toString()).toBe(local.getText("body").toString());
      expect(local.getText("body").toString()).toContain(localText);
      expect(local.getText("body").toString()).toContain(peerText);
    } finally { provider.destroy(); local.destroy(); peer.destroy(); }
  });

  it("emits connection-failed and stops retrying when initial WS connection fails before opening", () => {
    vi.useFakeTimers();
    let createdCount = 0;
    class FailingSocket extends TestSocket {
      constructor(url: string) {
        super(url);
        createdCount++;
      }
    }
    vi.stubGlobal("WebSocket", FailingSocket);
    const local = new Y.Doc();
    const provider = new WebSocketCollaborationProvider(local, {
      url: "ws://127.0.0.1/missing-404",
      docId: "room",
      maxInitialConnectAttempts: 1,
      reconnectIntervalMs: 50,
      user: { id: "a", name: "A", color: "blue" },
    });
    const failed = vi.fn();
    provider.on("connection-failed", failed);
    try {
      provider.connect();
      expect(createdCount).toBe(1);
      // Simulate 404 / upgrade failure (close before open)
      TestSocket.latest.onerror?.();
      expect(failed).toHaveBeenCalledTimes(1);
      // Advancing timers must not trigger reconnect storms
      vi.advanceTimersByTime(60_000);
      expect(createdCount).toBe(1);
    } finally {
      provider.destroy();
      local.destroy();
    }
  });
});
