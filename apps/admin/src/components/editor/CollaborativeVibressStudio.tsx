import React, { useCallback, useEffect, useRef, useState } from "react";
import type { LexicalEditor } from "lexical";
import { $getRoot } from "lexical";
import {
  createBinding,
  initLocalState,
  syncCursorPositions,
  syncLexicalUpdateToYjs,
  syncYjsChangesToLexical,
} from "@lexical/yjs";
import type { AbstractType, Doc as YDoc, Text as YText, Transaction, YEvent } from "yjs";
import { VibressStudio, type VibressStudioProps } from "@vibress/studio-react";
import {
  assertStudioDocumentEditable,
  createEmptyStudioDocument,
  migrateDocument,
  type StudioDocument,
} from "@vibress/studio-core";
import type { CollaborationConfig } from "../../lib/collaboration/types";
import { WebSocketCollaborationProvider } from "../../lib/collaboration/websocket-collaboration-provider";

const COLLABORATION_UPDATE_TAG = "collaboration";

export interface CollaborativeVibressStudioProps
  extends Omit<VibressStudioProps, "onChange"> {
  collaboration?: CollaborationConfig | undefined;
  onChange?: ((doc: StudioDocument, origin?: "local" | "remote") => void) | undefined;
}

/**
 * Host-owned CRDT collaboration wrapper around the standalone `@vibress/studio-react`
 * editor. Connects Vibress's WebSocket/Yjs editorial collaboration protocol to the
 * underlying LexicalEditor instance via `onEditorReady`, preserving room-hydration
 * fencing, restore/epoch-conflict handling, and local vs. remote origin tracking.
 */
export const CollaborativeVibressStudio: React.FC<
  CollaborativeVibressStudioProps
> = ({
  collaboration,
  onChange,
  onEditorReady,
  readOnly,
  resourceLimits,
  onError,
  ...rest
}) => {
  const [editor, setEditor] = useState<LexicalEditor | null>(null);
  const [roomReady, setRoomReady] = useState<boolean>(!collaboration);
  const [bootstrapError, setBootstrapError] = useState<Error | null>(null);
  const lastUpdateWasRemoteRef = useRef(false);
  const optionsRef = useRef({ resourceLimits, onError });

  useEffect(() => {
    optionsRef.current = { resourceLimits, onError };
  }, [resourceLimits, onError]);

  const handleEditorReady = useCallback(
    (instance: LexicalEditor | null) => {
      setEditor(instance);
      onEditorReady?.(instance);
    },
    [onEditorReady],
  );

  useEffect(() => {
    if (!collaboration || !editor) {
      setRoomReady(!collaboration);
      setBootstrapError(null);
      return;
    }

    setRoomReady(false);
    setBootstrapError(null);

    const docMap = new Map<string, YDoc>();
    const provider = collaboration.providerFactory(collaboration.id, docMap);
    const doc = docMap.get(collaboration.id);
    if (!doc) {
      return;
    }

    const binding = createBinding(
      editor,
      provider,
      collaboration.id,
      doc,
      docMap,
    );

    const root = binding.root;
    const onYjsTreeChanges = (
      events: Array<YEvent<AbstractType<unknown>>>,
      transaction: Transaction,
    ) => {
      const origin = transaction.origin;
      if (origin !== binding) {
        const isFromUndoManager = origin instanceof Object && "undoStack" in origin;
        syncYjsChangesToLexical(
          binding,
          provider,
          events as Array<YEvent<YText>>,
          isFromUndoManager,
        );
      }
    };
    root.getSharedType().observeDeep(onYjsTreeChanges);

    const removeUpdateListener = editor.registerUpdateListener(
      ({
        prevEditorState,
        editorState,
        dirtyLeaves,
        dirtyElements,
        normalizedNodes,
        tags,
      }) => {
        const isRemote = tags.has(COLLABORATION_UPDATE_TAG);
        lastUpdateWasRemoteRef.current = isRemote;
        if (!isRemote) {
          syncLexicalUpdateToYjs(
            binding,
            provider,
            prevEditorState,
            editorState,
            dirtyElements,
            dirtyLeaves,
            normalizedNodes,
            tags,
          );
        }
      },
    );

    const onAwarenessUpdate = () => {
      syncCursorPositions(binding, provider);
    };
    provider.awareness.on("update", onAwarenessUpdate);

    initLocalState(
      provider,
      collaboration.user.name,
      collaboration.cursorColor || collaboration.user.color,
      true,
      {},
    );

    let bootstrapped = false;
    const onSync = (synced: boolean) => {
      if (!synced) {
        // A dropped room must not leave the editor editable against a
        // document that is no longer acknowledged by the authority.
        setRoomReady(false);
        return;
      }
      if (!bootstrapped && provider instanceof WebSocketCollaborationProvider) {
        bootstrapped = true;
        const seed = provider.takeBootstrapDocument();
        if (seed !== undefined && root.isEmpty()) {
          try {
            const seedDocument =
              seed === null
                ? createEmptyStudioDocument()
                : migrateDocument(seed, optionsRef.current.resourceLimits);
            assertStudioDocumentEditable(seedDocument, seed);
            const state = editor.parseEditorState(
              JSON.stringify({ root: { ...seedDocument.root, version: 1 } }),
            );
            // The standalone Studio initializes the editor from its `value`
            // prop, while an empty authoritative Y.Doc has never seen those
            // nodes. Clear the local root only once the room confirms sync
            // (preserving read-only preview if the WS fails), tagged as a
            // collaboration update so @lexical/yjs diffs the bootstrap against
            // an empty tree instead of throwing "splice: could not find collab
            // element node".
            editor.update(
              () => {
                $getRoot().clear();
              },
              { discrete: true, tag: COLLABORATION_UPDATE_TAG },
            );
            if (!state.isEmpty()) {
              editor.setEditorState(state, { tag: "history-merge" });
            }
          } catch (error) {
            const failure =
              error instanceof Error
                ? error
                : new Error("Unable to load authoritative room");
            setBootstrapError(failure);
            optionsRef.current.onError?.(failure);
            return;
          }
        }
      }
      setRoomReady(true);
    };
    provider.on("sync", onSync);

    const onFenced = () => {
      setRoomReady(false);
    };
    if (provider instanceof WebSocketCollaborationProvider) {
      provider.on("restore", onFenced);
      provider.on("epoch-conflict", onFenced);
    }

    provider.connect();

    return () => {
      provider.off("sync", onSync);
      if (provider instanceof WebSocketCollaborationProvider) {
        provider.off("restore", onFenced);
        provider.off("epoch-conflict", onFenced);
      }
      provider.awareness.off("update", onAwarenessUpdate);
      root.getSharedType().unobserveDeep(onYjsTreeChanges);
      removeUpdateListener();
      provider.disconnect();
    };
  }, [collaboration, editor]);

  const effectiveReadOnly =
    Boolean(readOnly) ||
    Boolean(bootstrapError) ||
    (collaboration !== undefined && !roomReady);

  const handleStudioChange = useCallback(
    (doc: StudioDocument) => {
      if (!onChange) return;
      const origin: "local" | "remote" =
        collaboration && lastUpdateWasRemoteRef.current ? "remote" : "local";
      // Never persist a local edit while the room is not authoritative or the
      // host has explicitly paused editing. Remote deltas still flow through so
      // the host snapshot cannot lag behind collaborative content.
      if (effectiveReadOnly && origin === "local") return;
      onChange(doc, origin);
    },
    [collaboration, onChange, effectiveReadOnly],
  );

  return (
    <>
      {bootstrapError && (
        <p role="alert">
          Unable to load the authoritative collaboration document. Editing is
          paused.
        </p>
      )}
      <VibressStudio
        {...rest}
        readOnly={effectiveReadOnly}
        {...(resourceLimits !== undefined ? { resourceLimits } : {})}
        {...(onError !== undefined ? { onError } : {})}
        onEditorReady={handleEditorReady}
        onChange={handleStudioChange}
      />
    </>
  );
};
