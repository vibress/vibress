import React, {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  useId,
} from "react";
import { createPortal } from "react-dom";
import {
  RefreshCw,
  Info,
  ChevronDown,
  ChevronUp,
  Trash2,
  Minimize2,
  Maximize2,
  Move,
} from "lucide-react";
import { UnsplashIcon } from "../icons/UnsplashIcon";

export interface StudioMediaFloatingToolbarProps {
  /** Change media callback (opens library picker) */
  onChange?: (() => void | Promise<void>) | undefined;
  changeLabel?: string | undefined;
  changeTitle?: string | undefined;
  changeDisabled?: boolean | undefined;

  /** Unsplash selection callback (only for images) */
  onUnsplash?: (() => void | Promise<void>) | undefined;
  unsplashDisabled?: boolean | undefined;

  /** Metadata toggle & content */
  metadataLabel?: string | undefined;
  metadataTitle?: string | undefined;
  metadataContent?: React.ReactNode | undefined;

  /** Width layout controls */
  width?: ("regular" | "wide" | "full") | undefined;
  onWidthChange?: ((width: "regular" | "wide" | "full") => void) | undefined;

  /** Delete / remove media callback */
  onDelete?: (() => void) | undefined;
  deleteTitle?: string | undefined;
  deleteDisabled?: boolean | undefined;

  /** Selection / focus state from card */
  isSelected?: boolean | undefined;
  disabled?: boolean | undefined;
  /** Contextual accessible name for this card's control group. */
  groupLabel?: string | undefined;
  /** Render outside Lexical's contenteditable textbox so controls remain exposed. */
  portal?: boolean | undefined;
  className?: string | undefined;
  children?: React.ReactNode | undefined;
}

export const StudioMediaFloatingToolbar: React.FC<
  StudioMediaFloatingToolbarProps
> = ({
  onChange,
  changeLabel = "Change",
  changeTitle = "Change image from library",
  changeDisabled = false,
  onUnsplash,
  unsplashDisabled = false,
  metadataLabel = "Alt / Caption",
  metadataTitle = "Edit alt text and caption",
  metadataContent,
  width,
  onWidthChange,
  onDelete,
  deleteTitle = "Remove media",
  deleteDisabled = false,
  isSelected = false,
  disabled = false,
  groupLabel = "Media controls",
  portal = false,
  className = "",
  children,
}) => {
  const [isPopoverOpen, setIsPopoverOpen] = useState(false);
  const [isAnchorHovered, setIsAnchorHovered] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  const metadataBtnRef = useRef<HTMLButtonElement>(null);
  const metadataDialogRef = useRef<HTMLDivElement>(null);
  const editorSelectionRef = useRef<Range | null>(null);
  const metadataId = useId();
  const metadataTriggerId = `${metadataId}-trigger`;
  const metadataDialogId = `${metadataId}-dialog`;
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  const [portalAnchor, setPortalAnchor] = useState<HTMLElement | null>(null);
  const [portalPosition, setPortalPosition] = useState<{
    top: number;
    left: number;
  } | null>(null);
  const [metadataDialogPosition, setMetadataDialogPosition] = useState<{
    top: number;
    left: number;
  } | null>(null);

  const captureEditorSelection = useCallback(() => {
    const selection = window.getSelection();
    editorSelectionRef.current = selection?.rangeCount
      ? selection.getRangeAt(0).cloneRange()
      : null;
  }, []);

  const restoreEditorSelection = useCallback(() => {
    const range = editorSelectionRef.current;
    if (
      !range ||
      !range.startContainer.isConnected ||
      !range.endContainer.isConnected
    ) {
      return;
    }
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }, []);

  const focusWithEditorSelection = useCallback(
    (element: HTMLElement | null) => {
      element?.focus();
      restoreEditorSelection();
      // addRange focuses the editable root in Chromium; restore control focus
      // without dropping the editor selection.
      if (element && document.activeElement !== element) element.focus();
    },
    [restoreEditorSelection],
  );

  const closeMetadataDialog = useCallback(() => {
    setIsPopoverOpen(false);
    focusWithEditorSelection(metadataBtnRef.current);
    editorSelectionRef.current = null;
  }, [focusWithEditorSelection]);

  const handleContainerRef = useCallback((node: HTMLDivElement | null) => {
    containerRef.current = node;
    if (node?.parentElement) {
      anchorRef.current = node.parentElement;
    }
  }, []);

  useEffect(() => {
    if (!portal) return;
    const anchor = anchorRef.current;
    if (!anchor) return;
    setPortalAnchor(anchor);
    setPortalTarget(anchor);
    return () => {
      setPortalAnchor(null);
      setPortalTarget(null);
      setPortalPosition(null);
    };
  }, [portal]);

  useEffect(() => {
    if (!portalAnchor) return;
    const handlePointerEnter = () => setIsAnchorHovered(true);
    const handlePointerLeave = (event: PointerEvent) => {
      if (
        event.relatedTarget instanceof Node &&
        containerRef.current?.contains(event.relatedTarget)
      ) {
        return;
      }
      setIsAnchorHovered(false);
    };
    portalAnchor.addEventListener("pointerenter", handlePointerEnter);
    portalAnchor.addEventListener("pointerleave", handlePointerLeave);
    return () => {
      portalAnchor.removeEventListener("pointerenter", handlePointerEnter);
      portalAnchor.removeEventListener("pointerleave", handlePointerLeave);
    };
  }, [portalAnchor]);

  const updatePortalPosition = useCallback(() => {
    if (!portalAnchor) return;
    const rect = portalAnchor.getBoundingClientRect();
    const toolbarRect = containerRef.current?.getBoundingClientRect();
    const toolbarWidth = toolbarRect?.width ?? 0;
    const toolbarHeight = toolbarRect?.height ?? 0;
    const preferredLeft =
      getComputedStyle(portalAnchor).direction === "rtl"
        ? rect.left + 12
        : rect.right - toolbarWidth - 12;
    const position = {
      top: Math.min(
        Math.max(8, rect.top + 12),
        Math.max(8, window.innerHeight - toolbarHeight - 8),
      ),
      left: Math.min(
        Math.max(8, preferredLeft),
        Math.max(8, window.innerWidth - toolbarWidth - 8),
      ),
    };
    setPortalPosition((current) =>
      current?.top === position.top && current.left === position.left
        ? current
        : position,
    );
  }, [portalAnchor]);

  const updateMetadataDialogPosition = useCallback(() => {
    const toolbar = containerRef.current;
    const dialog = metadataDialogRef.current;
    if (!portal || !portalPosition || !portalAnchor || !toolbar || !dialog) {
      return;
    }

    const toolbarRect = toolbar.getBoundingClientRect();
    const dialogRect = dialog.getBoundingClientRect();
    if (!dialogRect.width || !dialogRect.height) return;

    const direction = getComputedStyle(portalAnchor).direction;
    const preferredLeft =
      direction === "rtl"
        ? portalPosition.left
        : portalPosition.left + toolbarRect.width - dialogRect.width;
    const left = Math.min(
      Math.max(8, preferredLeft),
      Math.max(8, window.innerWidth - dialogRect.width - 8),
    );
    const spaceBelow =
      window.innerHeight - (portalPosition.top + toolbarRect.height) - 8;
    const top =
      dialogRect.height <= spaceBelow ||
      spaceBelow >= portalPosition.top - 8
        ? portalPosition.top + toolbarRect.height + 8
        : portalPosition.top - dialogRect.height - 8;
    const clampedTop = Math.min(
      Math.max(8, top),
      Math.max(8, window.innerHeight - dialogRect.height - 8),
    );
    const position = {
      top: clampedTop - portalPosition.top,
      left: left - portalPosition.left,
    };
    setMetadataDialogPosition((current) =>
      current?.top === position.top && current.left === position.left
        ? current
        : position,
    );
  }, [portal, portalAnchor, portalPosition]);

  useEffect(() => {
    if (!portal || !portalAnchor) return;
    updatePortalPosition();
    window.addEventListener("scroll", updatePortalPosition, true);
    window.addEventListener("resize", updatePortalPosition);
    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(updatePortalPosition);
    resizeObserver?.observe(portalAnchor);
    const editorRoot = portalAnchor.closest('[contenteditable="true"]');
    const mutationObserver = new MutationObserver(updatePortalPosition);
    if (editorRoot) {
      mutationObserver.observe(editorRoot, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      // Resource events do not bubble; capture them before media shifts the card.
      editorRoot.addEventListener("load", updatePortalPosition, true);
      editorRoot.addEventListener(
        "loadedmetadata",
        updatePortalPosition,
        true,
      );
    }
    return () => {
      window.removeEventListener("scroll", updatePortalPosition, true);
      window.removeEventListener("resize", updatePortalPosition);
      resizeObserver?.disconnect();
      mutationObserver.disconnect();
      editorRoot?.removeEventListener("load", updatePortalPosition, true);
      editorRoot?.removeEventListener(
        "loadedmetadata",
        updatePortalPosition,
        true,
      );
    };
  }, [portal, portalAnchor, updatePortalPosition]);

  useLayoutEffect(() => {
    if (!portal || !isPopoverOpen) return;
    updateMetadataDialogPosition();
    const dialog = metadataDialogRef.current;
    if (!dialog || typeof ResizeObserver === "undefined") return;
    const resizeObserver = new ResizeObserver(updateMetadataDialogPosition);
    resizeObserver.observe(dialog);
    return () => resizeObserver.disconnect();
  }, [isPopoverOpen, portal, updateMetadataDialogPosition]);

  // Close popover on outside click
  useEffect(() => {
    if (!isPopoverOpen) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        editorSelectionRef.current = null;
        setIsPopoverOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside, true);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside, true);
    };
  }, [isPopoverOpen]);

  // Keep toolbar key events from reaching Lexical's contenteditable root
  // handlers (which would intercept Enter/Space on buttons and dialog inputs).
  useEffect(() => {
    const toolbar = containerRef.current;
    if (!toolbar) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      event.stopPropagation();
      if (event.key === "Escape" && isPopoverOpen) {
        event.preventDefault();
        closeMetadataDialog();
      }
    };
    toolbar.addEventListener("keydown", handleKeyDown);
    return () => toolbar.removeEventListener("keydown", handleKeyDown);
  }, [closeMetadataDialog, isPopoverOpen]);

  useEffect(() => {
    if (!isPopoverOpen) return;
    const dialog = metadataDialogRef.current;
    const firstFocusable = dialog?.querySelector<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    focusWithEditorSelection(firstFocusable ?? dialog);
  }, [focusWithEditorSelection, isPopoverOpen]);

  const isForcedVisible = Boolean(isSelected || isPopoverOpen || isAnchorHovered);

  const toolbar = (
    <div
      ref={handleContainerRef}
      role="group"
      aria-label={groupLabel}
      dir={
        portal && portalAnchor
          ? getComputedStyle(portalAnchor).direction
          : undefined
      }
      data-studio-toolbar="true"
      data-visible={isForcedVisible ? "true" : "false"}
      onClick={(event) => event.stopPropagation()}
      onPointerEnter={() => setIsAnchorHovered(true)}
      onPointerLeave={(event) => {
        if (
          event.relatedTarget instanceof Node &&
          portalAnchor?.contains(event.relatedTarget)
        ) {
          return;
        }
        setIsAnchorHovered(false);
      }}
      style={
        portal && portalPosition
          ? {
              position: "fixed",
              top: `${portalPosition.top}px`,
              left: `${portalPosition.left}px`,
            }
          : undefined
      }
      className={`studio-glassy-menu ${portal ? "" : "absolute top-3 end-3"} flex items-center gap-1.5 p-1.5 rounded-xl bg-background/85 dark:bg-card/90 backdrop-blur-md border border-border/80 shadow-lg select-none z-40 transition-opacity duration-200 ${
        isForcedVisible
          ? "opacity-100 pointer-events-auto"
          : "opacity-0 pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto focus-within:opacity-100 focus-within:pointer-events-auto"
      } ${className}`}
    >
      {/* 1. Change Button */}
      {onChange && (
        <button
          type="button"
          disabled={disabled || changeDisabled}
          onClick={onChange}
          className="h-7 px-2.5 text-xs font-medium gap-1.5 rounded-md hover:bg-muted text-foreground transition-colors inline-flex items-center justify-center cursor-pointer disabled:opacity-50 disabled:pointer-events-none"
          title={changeTitle}
          aria-label={changeTitle}
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">{changeLabel}</span>
        </button>
      )}

      {/* 2. Unsplash Button (images only) */}
      {onUnsplash && (
        <button
          type="button"
          disabled={disabled || unsplashDisabled}
          onClick={onUnsplash}
          className="h-7 px-2.5 text-xs font-medium gap-1.5 rounded-md hover:bg-muted text-foreground/80 hover:text-foreground transition-colors inline-flex items-center justify-center cursor-pointer disabled:opacity-50 disabled:pointer-events-none"
          title="Replace from Unsplash"
          aria-label="Replace from Unsplash"
        >
          <UnsplashIcon className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">Unsplash</span>
        </button>
      )}

      {/* 3. Metadata / Popover Toggle Button */}
      {metadataContent && (
        <button
          ref={metadataBtnRef}
          type="button"
          disabled={disabled}
          className={`h-7 px-2 text-xs font-medium gap-1 rounded-md hover:bg-muted text-foreground transition-colors inline-flex items-center justify-center cursor-pointer ${
            isPopoverOpen ? "bg-muted text-foreground" : ""
          }`}
          title={metadataTitle}
          aria-label={metadataTitle}
          id={metadataTriggerId}
          aria-controls={isPopoverOpen ? metadataDialogId : undefined}
          aria-expanded={isPopoverOpen}
          aria-haspopup="dialog"
          onMouseDown={() => {
            if (!isPopoverOpen) captureEditorSelection();
          }}
          onClick={(event) => {
            if (isPopoverOpen) {
              closeMetadataDialog();
            } else {
              if (event.detail === 0) captureEditorSelection();
              setIsPopoverOpen(true);
            }
          }}
        >
          <Info className="w-3.5 h-3.5" />
          <span className="hidden sm:inline">{metadataLabel}</span>
          {isPopoverOpen ? (
            <ChevronUp className="w-3 h-3 opacity-70" />
          ) : (
            <ChevronDown className="w-3 h-3 opacity-70" />
          )}
        </button>
      )}

      {/* 4. Width Controls (regular | wide | full) */}
      {onWidthChange && (
        <>
          <div className="w-px h-4 bg-border/60 mx-0.5" />
          <button
            type="button"
            disabled={disabled}
            onClick={() => onWidthChange("regular")}
            className={`h-7 px-1.5 text-xs rounded-md inline-flex items-center justify-center transition-colors ${
              width === "regular" || !width
                ? "bg-muted text-primary font-semibold"
                : "text-muted-foreground hover:bg-muted/60"
            }`}
            title="Regular width"
            aria-label="Regular layout width"
          >
            <Minimize2 className="w-3 h-3" />
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onWidthChange("wide")}
            className={`h-7 px-1.5 text-xs rounded-md inline-flex items-center justify-center transition-colors ${
              width === "wide"
                ? "bg-muted text-primary font-semibold"
                : "text-muted-foreground hover:bg-muted/60"
            }`}
            title="Wide width"
            aria-label="Wide layout width"
          >
            <Move className="w-3 h-3" />
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onWidthChange("full")}
            className={`h-7 px-1.5 text-xs rounded-md inline-flex items-center justify-center transition-colors ${
              width === "full"
                ? "bg-muted text-primary font-semibold"
                : "text-muted-foreground hover:bg-muted/60"
            }`}
            title="Full screen width"
            aria-label="Full layout width"
          >
            <Maximize2 className="w-3 h-3" />
          </button>
        </>
      )}

      {/* Optional Custom Actions */}
      {children}

      {/* 5. Delete Action */}
      {onDelete && (
        <>
          <div className="w-px h-4 bg-border/60 mx-0.5" />
          <button
            type="button"
            disabled={disabled || deleteDisabled}
            onClick={onDelete}
            className="h-7 px-2 text-xs font-medium text-destructive hover:bg-destructive/10 hover:text-destructive rounded-md transition-colors inline-flex items-center justify-center cursor-pointer disabled:opacity-50 disabled:pointer-events-none"
            title={deleteTitle}
            aria-label={deleteTitle}
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </>
      )}

      {/* 6. Contextual Metadata Popover */}
      {isPopoverOpen && metadataContent && (
        <div
          ref={metadataDialogRef}
          role="dialog"
          id={metadataDialogId}
          aria-labelledby={metadataTriggerId}
          tabIndex={-1}
          className="absolute top-full mt-2 end-0 z-50 w-80 sm:w-96 max-w-[calc(100vw-2rem)] rounded-xl bg-background/95 dark:bg-card/95 backdrop-blur-md border border-border/80 shadow-2xl p-4 text-xs animate-in fade-in zoom-in-95 duration-150 text-foreground"
          style={
            portal
              ? {
                  ...(metadataDialogPosition
                    ? {
                        top: `${metadataDialogPosition.top}px`,
                        left: `${metadataDialogPosition.left}px`,
                        right: "auto",
                        marginTop: 0,
                      }
                    : {}),
                  maxHeight: "calc(100vh - 16px)",
                  overflowY: "auto",
                }
              : undefined
          }
        >
          {React.cloneElement(metadataContent as React.ReactElement, {
            onClose: closeMetadataDialog,
          })}
        </div>
      )}
    </div>
  );

  return portal && portalTarget && portalPosition
    ? createPortal(toolbar, portalTarget)
    : toolbar;
};
