/** @vitest-environment jsdom */
import { act, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { $getNodeByKey, $getRoot, type LexicalEditor } from "lexical";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { StudioCardNode, type ImageCardData } from "@vibress/studio-cards";
import { ReactStudioCardNode, $createReactStudioCardNode } from "../../../nodes/ReactStudioCardNode";
import { StudioMediaContext } from "../../../media-context";
import { ImageCardEditor } from "../ImageCardEditor";
import { serializeStudioDocument } from "@vibress/studio-serializer";

vi.mock("../../ui/StudioMediaFloatingToolbar", () => ({
  StudioMediaFloatingToolbar: ({ onChange }: { onChange?: () => void }) =>
    <button aria-label="Change" onClick={onChange}>Open media library</button>,
}));
vi.mock("../../ui/media-popovers/ImageMetadataPopover", () => ({ ImageMetadataPopover: () => null }));
vi.mock("../NestedCaptionEditor", () => ({ NestedCaptionEditor: () => null }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

const source: ImageCardData = {
  src: "/media/original.jpg", alt: "Original", caption: "Original caption", width: "wide",
};

function Setup({ ready }: { ready: (editor: LexicalEditor, key: string) => void }) {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    let key = "";
    editor.update(() => {
      const card = $createReactStudioCardNode("image", source);
      $getRoot().append(card);
      key = card.getKey();
    }, { discrete: true });
    ready(editor, key);
  }, [editor, ready]);
  return null;
}

describe("ImageCardEditor media selection integrity", () => {
  const mounted: Array<{ root: Root; element: HTMLDivElement }> = [];
  afterEach(async () => {
    for (const { root, element } of mounted.splice(0)) {
      await act(async () => { root.unmount(); });
      element.remove();
    }
  });

  it("preserves concurrent metadata and extension fields when a delayed library selection resolves", async () => {
    const pending = deferred<Record<string, unknown> | null>();
    const element = document.createElement("div");
    document.body.appendChild(element);
    const root = createRoot(element);
    mounted.push({ element, root });
    let editor: LexicalEditor | null = null;
    let cardKey = "";
    const ready = (instance: LexicalEditor, key: string) => { editor = instance; cardKey = key; };
    await act(async () => {
      root.render(
        <StudioMediaContext.Provider value={{ requestMedia: () => pending.promise }}>
          <LexicalComposer initialConfig={{ namespace: "ImageIntegrity", nodes: [StudioCardNode, ReactStudioCardNode],
            onError(error: Error) { throw error; } }}>
            <Setup ready={ready} />
          </LexicalComposer>
        </StudioMediaContext.Provider>,
      );
    });
    await act(async () => {
      root.render(
        <StudioMediaContext.Provider value={{ requestMedia: () => pending.promise }}>
          <LexicalComposer initialConfig={{ namespace: "ImageIntegrity", nodes: [StudioCardNode, ReactStudioCardNode],
            onError(error: Error) { throw error; } }}>
            <Setup ready={ready} />
            <ImageCardEditor nodeKey={cardKey} cardData={source} />
          </LexicalComposer>
        </StudioMediaContext.Provider>,
      );
    });
    const activeEditor = editor as LexicalEditor | null;
    if (!activeEditor) throw new Error("Lexical editor missing");

    await act(async () => { element.querySelector<HTMLButtonElement>('button[aria-label="Change"]')?.click(); });
    await act(async () => {
      activeEditor.update(() => {
        const node = $getNodeByKey(cardKey);
        if (!(node instanceof StudioCardNode)) throw new Error("image removed");
        node.setCardData({ ...node.getCardData(), alt: "Edited while picker was open", width: "full", customField: "retain" });
      }, { discrete: true });
    });
    await act(async () => {
      pending.resolve({ src: "/media/selected.jpg", assetId: "selected" });
      await pending.promise;
    });

    const doc = serializeStudioDocument(activeEditor.getEditorState().toJSON().root);
    const card = doc.root.children.find((candidate) => candidate && typeof candidate === "object" &&
      "cardType" in candidate && candidate.cardType === "image") as { cardData?: Record<string, unknown> } | undefined;
    expect(card?.cardData).toMatchObject({
      src: "/media/selected.jpg", assetId: "selected", alt: "Edited while picker was open",
      width: "full", customField: "retain", caption: "Original caption",
    });
  });

  it("reports a rejected image upload and clears the uploading state", async () => {
    const element = document.createElement("div");
    document.body.appendChild(element);
    const root = createRoot(element);
    mounted.push({ element, root });
    let editor: LexicalEditor | null = null;
    let cardKey = "";
    const uploadMedia = vi.fn().mockRejectedValue(new Error("Image storage unavailable"));
    await act(async () => {
      root.render(
        <StudioMediaContext.Provider value={{ uploadMedia }}>
          <LexicalComposer initialConfig={{ namespace: "ImageUploadError", nodes: [StudioCardNode, ReactStudioCardNode],
            onError(error: Error) { throw error; } }}>
            <Setup ready={(instance, key) => {
              editor = instance;
              cardKey = key;
              instance.update(() => {
                const node = $getNodeByKey(key);
                if (!(node instanceof StudioCardNode)) throw new Error("image removed");
                node.setCardData({ src: "", alt: "", caption: "", width: "regular" });
              }, { discrete: true });
            }} />
            <ImageCardEditor nodeKey={cardKey} cardData={{ src: "", alt: "", caption: "", width: "regular" }} />
          </LexicalComposer>
        </StudioMediaContext.Provider>,
      );
    });
    if (!editor) throw new Error("Lexical editor missing");

    const input = element.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("Image upload input missing");
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [new File(["image"], "image.png", { type: "image/png" })],
    });
    await act(async () => {
      input.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });

    expect(uploadMedia).toHaveBeenCalledWith(expect.any(File), "image");
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(
      "Image storage unavailable",
    );
    expect(element.textContent).not.toContain("Processing file upload");
  });
});
