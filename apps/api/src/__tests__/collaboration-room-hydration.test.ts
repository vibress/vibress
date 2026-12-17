import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { CollaborationRoom } from "../collaboration/room-manager";

const emptyGeneration = {
  epoch: 1,
  generationId: "generation-one",
  revokedClientIds: [],
  snapshot: null,
  updates: [],
};

function makeRoom() {
  return new CollaborationRoom("pub_test", "post_test", emptyGeneration.epoch, emptyGeneration.generationId);
}

describe("authoritative collaboration hydration", () => {
  it("distinguishes a successfully hydrated empty room from a room with no authoritative state yet", () => {
    const room = makeRoom();
    expect(() => room.getHydratedCatchUp()).toThrow("Collaboration room is not hydrated");
    room.hydrateFromDurableState(emptyGeneration);
    const catchUp = room.getHydratedCatchUp();
    expect(Y.decodeStateVector(catchUp.stateVector).size).toBe(0);
    expect(catchUp.update).toEqual(Y.encodeStateAsUpdate(room.ydoc));
    room.ydoc.destroy();
  });

  it("never confirms or exposes a partial room if loading the durable tail fails, and can retry the load", async () => {
    const room = makeRoom();
    const durable = new Y.Doc();
    const text = durable.getText("body");
    text.insert(0, "العربية — first paragraph");
    const snapshot = Y.encodeStateAsUpdate(durable);
    const snapshotVector = Y.encodeStateVector(durable);
    text.insert(text.length, "\nSecond paragraph");
    const update = Y.encodeStateAsUpdate(durable, snapshotVector);

    const partial = { ...emptyGeneration, snapshot, updates: [update.slice(0, -1)] };
    expect(() => room.hydrateFromDurableState(partial)).toThrow("The durable collaboration state could not be loaded");
    expect(room.isHydrated()).toBe(false);
    expect(room.ydoc.getText("body").toString()).toBe("");
    expect(() => room.getHydratedCatchUp()).toThrow("Collaboration room is not hydrated");
    await expect(room.recordUpdate(update)).rejects.toMatchObject({ code: "CRDT_HYDRATION_FAILED" });

    room.hydrateFromDurableState({ ...partial, updates: [update] });
    expect(room.isHydrated()).toBe(true);
    const client = new Y.Doc();
    Y.applyUpdate(client, room.getHydratedCatchUp().update);
    expect(client.getText("body").toString()).toBe("العربية — first paragraph\nSecond paragraph");
    client.destroy();
    durable.destroy();
    room.ydoc.destroy();
  });
});
