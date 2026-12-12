import {
  migrateDocument,
} from "@vibress/studio-core";
import { STUDIO_CARD_DEFINITIONS } from "@vibress/studio-cards";
import {
  escapeHtml,
  sanitizeUrl,
  sanitizeStudioHtml,
} from "@vibress/studio-utils";

export interface RenderOptions {
  target?: "web" | "email";
}

/** Allocates one unique slug stream across *all* heading levels and TOC entries. */
class HeadingSlugAllocator {
  private used = new Set<string>();
  private next = new Map<string, number>();

  allocate(text: string): string {
    const raw = text.trim();
    const base = slugifyHeading(raw) || (raw ? "heading" : "");
    if (!base) return "";
    let number = this.next.get(base) ?? 0;
    let slug = number ? `${base}-${number}` : base;
    while (this.used.has(slug)) {
      number++;
      slug = `${base}-${number}`;
    }
    this.next.set(base, number + 1);
    this.used.add(slug);
    return slug;
  }
}

export function renderStudioDocumentToHtml(
  docInput: unknown,
  options: RenderOptions = {},
): string {
  // migrateDocument applies the canonical normalization layer
  // (react-studio-card → studio-card) plus legacy migration.
  const doc = migrateDocument(docInput);
  if (!doc.root || !Array.isArray(doc.root.children)) {
    return "";
  }

  const slugs = new HeadingSlugAllocator();
  const raw = doc.root.children
    .map((node) => renderNodeToHtml(node, options, slugs))
    .join("");

  // FINAL security boundary: every Studio card's rendered markup passes
  // through the shared allowlist sanitizer before leaving the server.
  // CSP remains a second, independent defense layer.
  return sanitizeStudioHtml(raw, { preservePresentationStyles: true });
}

function mergeOrderedListItems(children: unknown[]): unknown[] {
  const items: unknown[] = [];
  let previous: { children: unknown[] } | undefined;
  for (const child of children) {
    // Lexical stores nested lists in a separate listitem wrapper. Attach it
    // to its parent item so the browser does not count the wrapper as a step.
    if (isListItem(child) && previous && child.children.length > 0 &&
        child.children.every((node) => typeof node === "object" && node !== null &&
          "type" in node && node.type === "list")) {
      previous.children.push(...child.children);
      continue;
    }
    previous = isListItem(child) ? { ...child, children: [...child.children] } : undefined;
    items.push(previous ?? child);
  }
  return items;
}

function isListItem(node: unknown): node is { type: "listitem"; children: unknown[] } {
  return typeof node === "object" && node !== null && "type" in node &&
    node.type === "listitem" && "children" in node && Array.isArray(node.children);
}

function renderNodeToHtml(node: unknown, options: RenderOptions, slugs: HeadingSlugAllocator): string {
  if (!node || typeof node !== "object") return "";
  const n = node as {
    type?: string;
    text?: string;
    format?: number;
    children?: unknown[];
    tag?: string;
    listType?: string;
    url?: string;
    src?: string;
    alt?: string;
    cardType?: string;
    caption?: string;
    rel?: string;
    target?: string;
    cardData?: Record<string, unknown>;
  } & Record<string, unknown>;

  const type = n.type;
  const direction = n.direction === "rtl" || n.direction === "ltr"
    ? ` dir="${n.direction}"`
    : "";

  // Handle TextNode
  if (type === "text") {
    let text = escapeHtml(n.text || "");
    const format = typeof n.format === "number" ? n.format : 0;

    // Lexical format bitmask: 1=Bold, 2=Italic, 4=Strikethrough, 8=Underline, 16=Code, 32=Subscript, 64=Superscript
    if (format & 16) text = `<code>${text}</code>`;
    if (format & 1) text = `<strong>${text}</strong>`;
    if (format & 2) text = `<em>${text}</em>`;
    if (format & 4) text = `<s>${text}</s>`;
    if (format & 8) text = `<u>${text}</u>`;

    return typeof n.style === "string" && n.style
      ? `<span style="${escapeHtml(n.style)}">${text}</span>`
      : text;
  }

  // Render children helper
  const renderChildren = () => {
    if (Array.isArray(n.children)) {
      return n.children
        .map((child: unknown) => renderNodeToHtml(child, options, slugs))
        .join("");
    }
    return "";
  };

  // Handle Element Nodes
  switch (type) {
    case "paragraph": {
      const content = renderChildren();
      // Block-level cards must never be wrapped in <p> (invalid HTML that
      // the final sanitizer would split, leaving stray empty <p> nodes).
      const hasBlockCard =
        Array.isArray(n.children) &&
        n.children.some(
          (child: unknown) =>
            child &&
            typeof child === "object" &&
            (child as { type?: string }).type === "studio-card",
        );
      if (hasBlockCard) return content;
      const styleAttr = n.style
        ? ` style="${escapeHtml(String(n.style))}"`
        : "";
      return `<p${direction}${styleAttr}>${content}</p>`;
    }

    case "heading": {
      const tag = n.tag || "h2";
      const level = ["h1", "h2", "h3", "h4", "h5", "h6"].includes(
        tag.toLowerCase(),
      )
        ? tag.toLowerCase()
        : "h2";
      const styleAttr = n.style
        ? ` style="${escapeHtml(String(n.style))}"`
        : "";
      const childrenHtml = renderChildren();
      const rawText = extractNodeText(n).trim();
      const slug = slugs.allocate(rawText);
      const idAttr = slug ? ` id="${escapeHtml(slug)}"` : "";
      // Focusable links cannot be aria-hidden. Labels include the visible
      // heading (English, Arabic or mixed direction) with escaped attributes.
      const label = rawText.length > 120 ? `${rawText.slice(0, 120)}…` : rawText;
      const anchor = slug
        ? `<a href="#${escapeHtml(slug)}" class="heading-anchor" aria-label="Link to section: ${escapeHtml(label)}">#</a>`
        : "";
      return `<${level}${idAttr}${direction}${styleAttr}>${childrenHtml}${anchor}</${level}>`;
    }

    case "quote":
      return `<blockquote${direction}>${renderChildren()}</blockquote>`;

    case "list": {
      if (n.listType === "check") {
        return `<ul class="studio-checklist"${direction}>${renderChildren()}</ul>`;
      }
      const listType = n.listType === "number" ? "ol" : "ul";
      const start = listType === "ol" && Number.isSafeInteger(n.start) && n.start !== 1
        ? ` start="${n.start}"`
        : "";
      const children = Array.isArray(n.children) ? n.children : [];
      const items = listType === "ol" ? mergeOrderedListItems(children) : children;
      return `<${listType}${start}${direction}>${items.map((item) => renderNodeToHtml(item, options, slugs)).join("")}</${listType}>`;
    }

    case "listitem": {
      if (typeof n.checked === "boolean") {
        const isChecked = n.checked;
        const checkedAttr = isChecked ? ' checked="checked"' : "";
        const checkedClass = isChecked ? " is-checked" : "";
        return `<li class="studio-checklist-item${checkedClass}"><input type="checkbox"${checkedAttr} disabled /><span>${renderChildren()}</span></li>`;
      }
      return `<li>${renderChildren()}</li>`;
    }

    case "table":
      return `<div class="studio-table-container"><table class="studio-table"${direction}><tbody>${renderChildren()}</tbody></table></div>`;

    case "tablerow":
      return `<tr>${renderChildren()}</tr>`;

    case "tablecell": {
      const isHeader = n.headerState && n.headerState !== 0;
      const tag = isHeader ? "th" : "td";
      const colSpan =
        n.colSpan && Number(n.colSpan) > 1 ? ` colspan="${n.colSpan}"` : "";
      const rowSpan =
        n.rowSpan && Number(n.rowSpan) > 1 ? ` rowspan="${n.rowSpan}"` : "";
      const bg = n.backgroundColor
        ? ` style="background-color: ${escapeHtml(String(n.backgroundColor))}"`
        : "";
      return `<${tag}${colSpan}${rowSpan}${bg}>${renderChildren()}</${tag}>`;
    }

    case "link": {
      const url = sanitizeUrl(n.url || "#");
      const relAttr = n.rel ? ` rel="${escapeHtml(n.rel)}"` : "";
      const targetAttr = n.target ? ` target="${escapeHtml(n.target)}"` : "";
      return `<a href="${url}"${relAttr}${targetAttr}>${renderChildren()}</a>`;
    }

    case "code": {
      const lang =
        typeof n.language === "string" && n.language
          ? escapeHtml(n.language)
          : "";
      const langAttr = lang ? ` data-language="${lang}"` : "";
      const codeHtml = renderChildren();
      return `<div class="studio-code-block"${langAttr}><div class="studio-code-header"><span class="studio-code-lang">${lang || "code"}</span><button type="button" class="studio-code-copy-btn" aria-label="Copy code">Copy</button></div><pre dir="ltr"><code>${codeHtml}</code></pre></div>`;
    }

    // Handle Studio Card Nodes (canonical type after normalization)
    case "studio-card": {
      const cardType = n.cardType;
      const cardData = n.cardData || {};
      // A blob: URL only exists for the current browser session and can never
      // be published; skip the card rather than emit a broken/leaky reference.
      if (hasTransientMedia(cardData)) {
        return `<!-- Card skipped: ${escapeHtml(cardType || "card")} (transient media) -->`;
      }
      const def = cardType ? STUDIO_CARD_DEFINITIONS[cardType] : undefined;
      if (def) {
        try {
          const validated = def.validate(cardData);
          return def.renderHtml(validated);
        } catch {
          return `<!-- Error rendering card: ${escapeHtml(cardType || "")} -->`;
        }
      }
      return `<!-- Unknown card: ${escapeHtml(cardType || "")} -->`;
    }

    default:
      // Unknown element node fallback: render children if available
      return renderChildren();
  }
}

export function renderStudioDocumentToPlainText(docInput: unknown): string {
  const doc = migrateDocument(docInput);
  if (!doc.root || !Array.isArray(doc.root.children)) {
    return "";
  }

  return doc.root.children
    .map((node) => renderNodeToPlainText(node))
    .filter(Boolean)
    .join("\n\n");
}

function hasTransientMedia(cardData: Record<string, unknown>): boolean {
  const candidates: Array<unknown> = [
    cardData.src,
    cardData.poster,
    cardData.thumbnail,
  ];
  if (Array.isArray(cardData.images)) {
    for (const img of cardData.images) {
      if (img && typeof img === "object") {
        candidates.push((img as Record<string, unknown>).src);
      }
    }
  }
  return candidates.some(
    (v) =>
      typeof v === "string" && (v as string).toLowerCase().startsWith("blob:"),
  );
}

function renderNodeToPlainText(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const n = node as {
    type?: string;
    text?: string;
    format?: number;
    children?: unknown[];
    tag?: string;
    listType?: string;
    url?: string;
    src?: string;
    alt?: string;
    cardType?: string;
    caption?: string;
    rel?: string;
    target?: string;
    cardData?: Record<string, unknown>;
  } & Record<string, unknown>;

  if (n.type === "text") {
    return n.text || "";
  }

  if (n.type === "studio-card") {
    const cardType = n.cardType;
    const cardData = n.cardData || {};
    // Transient blob: media must never surface in excerpts/search text.
    if (hasTransientMedia(cardData)) {
      return "";
    }
    const def = cardType ? STUDIO_CARD_DEFINITIONS[cardType] : undefined;
    if (def) {
      try {
        const validated = def.validate(cardData);
        return def.renderPlainText(validated);
      } catch {
        return "";
      }
    }
    return "";
  }

  if (Array.isArray(n.children)) {
    return n.children
      .map((child: unknown) => renderNodeToPlainText(child))
      .join("");
  }

  return "";
}

export function extractNodeText(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const n = node as { type?: string; text?: string; children?: unknown[] };
  if (n.type === "text") return n.text || "";
  if (Array.isArray(n.children)) {
    return n.children.map(extractNodeText).join("");
  }
  return "";
}

export function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/<[^>]*>?/gm, "")
    .replace(/[^\w\s\u0600-\u06FF-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

export interface TableOfContentsItem {
  id: string;
  text: string;
  level: number;
}

export function extractTableOfContentsFromDocument(
  docInput: unknown,
): TableOfContentsItem[] {
  const doc = migrateDocument(docInput);
  if (!doc.root || !Array.isArray(doc.root.children)) {
    return [];
  }

  const items: TableOfContentsItem[] = [];
  const slugs = new HeadingSlugAllocator();

  for (const node of doc.root.children) {
    if (!node || typeof node !== "object") continue;
    const n = node as { type?: string; tag?: string; children?: unknown[] };
    if (n.type !== "heading") continue;
    const tag = typeof n.tag === "string" ? n.tag.toLowerCase() : "h2";
    const text = extractNodeText(n).trim();
    // H1/H4/H5/H6 reserve their slugs even though the TOC exposes only H2/H3.
    const slug = slugs.allocate(text);
    if (text && slug && (tag === "h2" || tag === "h3")) {
      items.push({ id: slug, text, level: tag === "h2" ? 2 : 3 });
    }
  }

  return items;
}
