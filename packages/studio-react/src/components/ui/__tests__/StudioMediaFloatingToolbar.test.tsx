/** @vitest-environment jsdom */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioMediaFloatingToolbar } from "../StudioMediaFloatingToolbar";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("StudioMediaFloatingToolbar portal", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;

  async function mountToolbar(
    direction: "ltr" | "rtl" = "ltr",
    withPrecedingImage = false,
  ) {
    host = document.createElement("div");
    host.setAttribute("contenteditable", "true");
    host.setAttribute("role", "textbox");
    host.dir = direction;
    const selectionSource = document.createElement("p");
    selectionSource.textContent = "Selected media caption";
    const precedingImage = withPrecedingImage
      ? document.createElement("img")
      : null;
    const figure = document.createElement("figure");
    figure.style.direction = direction;
    host.appendChild(selectionSource);
    if (precedingImage) host.appendChild(precedingImage);
    host.appendChild(figure);
    document.body.appendChild(host);
    root = createRoot(figure);

    let bounds = {
      top: 40,
      left: 20,
      right: 300,
      bottom: 160,
      width: 280,
      height: 120,
      x: 20,
      y: 40,
    };
    vi.spyOn(figure, "getBoundingClientRect").mockImplementation(() => ({
      ...bounds,
      toJSON: () => ({}),
    }));
    const onChange = vi.fn();

    await act(async () => {
      root?.render(
        <>
          <StudioMediaFloatingToolbar
            portal
            onChange={onChange}
            metadataContent={<button type="button" aria-label="Save metadata">Save</button>}
          />
          <div data-card-content="true">Card media</div>
        </>,
      );
    });

    const toolbar = document.querySelector<HTMLDivElement>('[data-studio-toolbar="true"]');
    expect(toolbar).not.toBeNull();
    return {
      figure,
      selectionSource,
      toolbar: toolbar as HTMLDivElement,
      onChange,
      precedingImage,
      setBounds: (value: Partial<typeof bounds>) => {
        bounds = { ...bounds, ...value };
      },
    };
  }

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    host?.remove();
    root = undefined;
    host = undefined;
    vi.restoreAllMocks();
  });

  it("keeps controls attached to the card after its content and persists visibility across pointer moves", async () => {
    const { figure, toolbar } = await mountToolbar();

    expect(figure.contains(toolbar)).toBe(true);
    expect(figure.lastElementChild).toBe(toolbar);
    expect(toolbar.previousElementSibling?.hasAttribute("data-card-content")).toBe(
      true,
    );
    expect(toolbar.getAttribute("role")).toBe("group");
    expect(toolbar.getAttribute("aria-label")).toBe("Media controls");
    expect(
      Array.from(toolbar.querySelectorAll("button")).every(
        (button) => button.tabIndex === 0,
      ),
    ).toBe(true);
    expect(toolbar.getAttribute("data-visible")).toBe("false");

    await act(async () => {
      figure.dispatchEvent(new Event("pointerenter"));
    });
    expect(toolbar.getAttribute("data-visible")).toBe("true");

    const pointerLeave = new Event("pointerleave");
    Object.defineProperty(pointerLeave, "relatedTarget", { value: toolbar });
    await act(async () => {
      figure.dispatchEvent(pointerLeave);
    });
    expect(toolbar.getAttribute("data-visible")).toBe("true");

    const leaveToolbar = new Event("pointerout", { bubbles: true });
    Object.defineProperty(leaveToolbar, "relatedTarget", { value: document.body });
    await act(async () => {
      toolbar.dispatchEvent(leaveToolbar);
    });
    expect(toolbar.getAttribute("data-visible")).toBe("false");
  });

  it("keeps media controls keyboard-operable and restores focus when Escape dismisses metadata", async () => {
    const { selectionSource, toolbar, onChange } = await mountToolbar();
    const change = toolbar.querySelector<HTMLButtonElement>(
      'button[aria-label="Change image from library"]',
    );
    const trigger = toolbar.querySelector<HTMLButtonElement>(
      'button[aria-label="Edit alt text and caption"]',
    );
    expect(change?.tabIndex).toBe(0);
    expect(trigger?.tabIndex).toBe(0);
    expect(trigger).not.toBeNull();
    expect(trigger?.hasAttribute("aria-controls")).toBe(false);

    change?.focus();
    expect(document.activeElement).toBe(change);
    await act(async () => change?.click());
    expect(onChange).toHaveBeenCalledOnce();

    trigger?.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(selectionSource);
    selection?.removeAllRanges();
    selection?.addRange(range);
    trigger?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await act(async () => trigger?.click());
    const dialog = toolbar.querySelector<HTMLElement>('[role="dialog"]');
    const save = dialog?.querySelector<HTMLButtonElement>('[aria-label="Save metadata"]');
    expect(dialog).not.toBeNull();
    expect(save).not.toBeNull();
    expect(document.activeElement).toBe(save);
    expect(dialog?.id).not.toBe("");
    expect(dialog?.getAttribute("aria-labelledby")).toBe(trigger?.id);
    expect(trigger?.getAttribute("aria-controls")).toBe(dialog?.id);
    const openedSelection = window.getSelection();
    expect(openedSelection?.rangeCount).toBe(1);
    expect(openedSelection?.anchorNode).toBe(selectionSource);
    expect(openedSelection?.focusNode).toBe(selectionSource);

    save?.focus();
    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => save?.dispatchEvent(escape));

    expect(escape.defaultPrevented).toBe(true);
    expect(toolbar.querySelector('[role="dialog"]')).toBeNull();
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    expect(trigger?.hasAttribute("aria-controls")).toBe(false);
    expect(document.activeElement).toBe(trigger);
    const closedSelection = window.getSelection();
    expect(closedSelection?.rangeCount).toBe(1);
    expect(closedSelection?.anchorNode).toBe(selectionSource);
    expect(closedSelection?.focusNode).toBe(selectionSource);
    expect(selectionSource.textContent).toBe("Selected media caption");
  });

  it("repositions on scrolling and anchors to the left in RTL layouts", async () => {
    const { toolbar, setBounds } = await mountToolbar("rtl");

    expect(toolbar.dir).toBe("rtl");
    expect(toolbar.style.top).toBe("52px");
    expect(toolbar.style.left).toBe("32px");
    expect(toolbar.style.right).toBe("");

    setBounds({ top: 96, y: 96, bottom: 216 });
    await act(async () => {
      window.dispatchEvent(new Event("scroll"));
    });

    expect(toolbar.style.top).toBe("108px");
  });

  it("repositions when preceding media loads without a scroll or DOM mutation", async () => {
    const { toolbar, setBounds, precedingImage } = await mountToolbar(
      "ltr",
      true,
    );
    expect(precedingImage).not.toBeNull();

    setBounds({ top: 96, y: 96, bottom: 216 });
    await act(async () => {
      precedingImage?.dispatchEvent(new Event("load"));
    });

    expect(toolbar.style.top).toBe("108px");
  });

  it("clamps portal controls inside a small viewport", async () => {
    const { figure, toolbar, setBounds } = await mountToolbar();
    vi.spyOn(toolbar, "getBoundingClientRect").mockReturnValue({
      top: 0,
      left: 0,
      right: 240,
      bottom: 44,
      width: 240,
      height: 44,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    setBounds({
      top: window.innerHeight - 28,
      y: window.innerHeight - 28,
      left: 2,
      right: 80,
      bottom: window.innerHeight + 92,
    });

    await act(async () => {
      window.dispatchEvent(new Event("scroll"));
    });

    expect(toolbar.style.left).toBe("8px");
    expect(toolbar.style.right).toBe("");
    expect(Number.parseFloat(toolbar.style.top)).toBe(window.innerHeight - 52);
    expect(figure.getBoundingClientRect().left).toBe(2);
  });

  it.each(["ltr", "rtl"] as const)(
    "keeps the metadata dialog inside a narrow %s viewport and flips it above",
    async (direction) => {
      const originalWidth = window.innerWidth;
      const originalHeight = window.innerHeight;
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: 320,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: 600,
      });
      try {
        const { toolbar, setBounds } = await mountToolbar(direction);
        vi.spyOn(toolbar, "getBoundingClientRect").mockReturnValue({
          top: 0,
          left: 0,
          right: 240,
          bottom: 44,
          width: 240,
          height: 44,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        });
        setBounds({
          top: 500,
          y: 500,
          bottom: 544,
          left: 48,
          x: 48,
          right: 288,
          width: 240,
          height: 44,
        });
        await act(async () => {
          window.dispatchEvent(new Event("scroll"));
        });

        const trigger = toolbar.querySelector<HTMLButtonElement>(
          'button[aria-label="Edit alt text and caption"]',
        );
        await act(async () => trigger?.click());
        const dialog = toolbar.querySelector<HTMLDivElement>('[role="dialog"]');
        expect(dialog).not.toBeNull();
        vi.spyOn(dialog!, "getBoundingClientRect").mockReturnValue({
          top: 0,
          left: 0,
          right: 288,
          bottom: 220,
          width: 288,
          height: 220,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        });

        setBounds({
          top: 540,
          y: 540,
          bottom: 584,
          left: 48,
          x: 48,
          right: 288,
          width: 240,
          height: 44,
        });
        await act(async () => {
          window.dispatchEvent(new Event("scroll"));
        });

        const toolbarTop = Number.parseFloat(toolbar.style.top);
        const toolbarLeft = Number.parseFloat(toolbar.style.left);
        const dialogTop =
          toolbarTop + Number.parseFloat(dialog!.style.top);
        const dialogLeft =
          toolbarLeft + Number.parseFloat(dialog!.style.left);
        expect(toolbarTop).toBe(548);
        expect(dialogTop).toBeGreaterThanOrEqual(8);
        expect(dialogTop + 220).toBeLessThanOrEqual(600 - 8);
        expect(dialogLeft).toBeGreaterThanOrEqual(8);
        expect(dialogLeft + 288).toBeLessThanOrEqual(320 - 8);
        expect(dialogTop).toBeLessThan(toolbarTop);
        expect(dialog?.style.maxHeight).toBe("calc(100vh - 16px)");
        expect(dialog?.style.overflowY).toBe("auto");
      } finally {
        Object.defineProperty(window, "innerWidth", {
          configurable: true,
          value: originalWidth,
        });
        Object.defineProperty(window, "innerHeight", {
          configurable: true,
          value: originalHeight,
        });
      }
    },
  );

  it("repositions an open metadata dialog after the toolbar moves", async () => {
    const originalWidth = window.innerWidth;
    const originalHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 320,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 600,
    });
    try {
      const { toolbar, setBounds } = await mountToolbar();
      // Simulate a stale toolbar measurement from before the relocated position.
      vi.spyOn(toolbar, "getBoundingClientRect").mockReturnValue({
        top: 52,
        left: 308,
        right: 548,
        bottom: 96,
        width: 240,
        height: 44,
        x: 308,
        y: 52,
        toJSON: () => ({}),
      });
      const trigger = toolbar.querySelector<HTMLButtonElement>(
        'button[aria-label="Edit alt text and caption"]',
      );
      await act(async () => trigger?.click());
      const dialog = toolbar.querySelector<HTMLDivElement>('[role="dialog"]');
      expect(dialog).not.toBeNull();
      vi.spyOn(dialog!, "getBoundingClientRect").mockReturnValue({
        top: 0,
        left: 0,
        right: 288,
        bottom: 220,
        width: 288,
        height: 220,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });

      setBounds({
        top: 540,
        y: 540,
        bottom: 584,
        left: 48,
        x: 48,
        right: 288,
        width: 240,
        height: 44,
      });
      await act(async () => {
        window.dispatchEvent(new Event("scroll"));
      });

      const toolbarTop = Number.parseFloat(toolbar.style.top);
      const toolbarLeft = Number.parseFloat(toolbar.style.left);
      const dialogTop = toolbarTop + Number.parseFloat(dialog!.style.top);
      const dialogLeft = toolbarLeft + Number.parseFloat(dialog!.style.left);
      expect(toolbarTop).toBe(548);
      expect(dialogTop).toBeGreaterThanOrEqual(8);
      expect(dialogTop + 220).toBeLessThanOrEqual(600 - 8);
      expect(dialogLeft).toBeGreaterThanOrEqual(8);
      expect(dialogLeft + 288).toBeLessThanOrEqual(320 - 8);
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalWidth,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalHeight,
      });
    }
  });

  it("keeps each card's portal, label, and position independent", async () => {
    const editorHosts: HTMLDivElement[] = [];
    const cardRoots: Root[] = [];
    const figures: HTMLElement[] = [];
    let firstUnmounted = false;
    try {
      const cards = [
        { label: "Image controls", direction: "ltr", top: 40, left: 20 },
        { label: "Gallery controls", direction: "rtl", top: 320, left: 520 },
      ] as const;
      for (const card of cards) {
        const editorHost = document.createElement("div");
        editorHost.setAttribute("contenteditable", "true");
        editorHost.setAttribute("role", "textbox");
        editorHost.dir = card.direction;
        const decorator = document.createElement("div");
        decorator.setAttribute("contenteditable", "false");
        decorator.setAttribute("data-lexical-decorator", "true");
        const figure = document.createElement("figure");
        figure.style.direction = card.direction;
        decorator.appendChild(figure);
        editorHost.appendChild(decorator);
        document.body.appendChild(editorHost);
        editorHosts.push(editorHost);
        figures.push(figure);
        vi.spyOn(figure, "getBoundingClientRect").mockReturnValue({
          top: card.top,
          left: card.left,
          right: card.left + 280,
          bottom: card.top + 120,
          width: 280,
          height: 120,
          x: card.left,
          y: card.top,
          toJSON: () => ({}),
        });
        const cardRoot = createRoot(figure);
        cardRoots.push(cardRoot);
        await act(async () => {
          cardRoot.render(
            <>
              <StudioMediaFloatingToolbar
                portal
                groupLabel={card.label}
                onChange={vi.fn()}
              />
              <div data-card-content="true">Media {card.label}</div>
            </>,
          );
        });
      }

      const toolbars = Array.from(
        document.querySelectorAll<HTMLDivElement>(
          '[data-studio-toolbar="true"]',
        ),
      );
      expect(toolbars).toHaveLength(2);
      const toolbarA = figures[0]?.querySelector<HTMLDivElement>(
        '[data-studio-toolbar="true"]',
      );
      const toolbarB = figures[1]?.querySelector<HTMLDivElement>(
        '[data-studio-toolbar="true"]',
      );
      expect(toolbarA).not.toBeNull();
      expect(toolbarB).not.toBeNull();
      expect(figures[0]?.contains(toolbarB!)).toBe(false);
      expect(figures[1]?.contains(toolbarA!)).toBe(false);
      expect(toolbars[0]?.getAttribute("aria-label")).toBe("Image controls");
      expect(toolbars[1]?.getAttribute("aria-label")).toBe("Gallery controls");
      expect(figures[0]?.lastElementChild).toBe(toolbarA);
      expect(figures[1]?.lastElementChild).toBe(toolbarB);
      expect(toolbarA?.getAttribute("role")).toBe("group");
      expect(toolbarA?.getAttribute("aria-label")).toBe("Image controls");
      expect(toolbarB?.getAttribute("role")).toBe("group");
      expect(toolbarB?.getAttribute("aria-label")).toBe("Gallery controls");
      expect(toolbarA?.style.top).toBe("52px");
      expect(toolbarA?.style.left).toBe("288px");
      expect(toolbarB?.style.top).toBe("332px");
      expect(toolbarB?.style.left).toBe("532px");

      vi.spyOn(figures[1]!, "getBoundingClientRect").mockReturnValue({
        top: 360,
        left: 520,
        right: 800,
        bottom: 480,
        width: 280,
        height: 120,
        x: 520,
        y: 360,
        toJSON: () => ({}),
      });
      await act(async () => {
        window.dispatchEvent(new Event("scroll"));
      });
      expect(toolbarA?.style.top).toBe("52px");
      expect(toolbarA?.style.left).toBe("288px");
      expect(toolbarB?.style.top).toBe("372px");

      await act(async () => cardRoots[0]?.unmount());
      firstUnmounted = true;
      expect(figures[0]?.querySelector('[data-studio-toolbar="true"]')).toBeNull();
      expect(toolbarA?.isConnected).toBe(false);
      expect(figures[1]?.querySelector('[data-studio-toolbar="true"]')).toBe(
        toolbarB,
      );
      expect(toolbarB?.isConnected).toBe(true);
    } finally {
      for (const [index, cardRoot] of cardRoots.entries()) {
        if (index === 0 && firstUnmounted) continue;
        await act(async () => cardRoot.unmount());
      }
      for (const editorHost of editorHosts) editorHost.remove();
    }
  });
});
