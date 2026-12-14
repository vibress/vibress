interface ForensicDocNode {
  text?: unknown;
  children?: unknown;
}

interface ForensicDocumentLike {
  root?: ForensicDocNode | null;
}

export function hashString(str: string): string {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function countWordsInText(text: string): number {
  if (!text) return 0;
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export function extractDocStats(doc: unknown): { childCount: number; wordCount: number; hash: string } {
  if (!doc || typeof doc !== "object") {
    return { childCount: 0, wordCount: 0, hash: "empty" };
  }
  const root = (doc as ForensicDocumentLike).root;
  if (!root || typeof root !== "object") {
    return { childCount: 0, wordCount: 0, hash: "empty" };
  }
  const children = Array.isArray(root.children) ? root.children : [];
  const childCount = children.length;

  const extractText = (node: unknown): string => {
    if (!node || typeof node !== "object") return "";
    const record = node as ForensicDocNode;
    let t = typeof record.text === "string" ? record.text : "";
    if (Array.isArray(record.children)) {
      t += " " + record.children.map(extractText).join(" ");
    }
    return t;
  };

  const text = extractText(root);
  const wordCount = countWordsInText(text);
  const jsonStr = JSON.stringify(doc);
  const hash = hashString(jsonStr);
  return { childCount, wordCount, hash };
}

export function logForensicEvent(stage: string, data: Record<string, unknown>) {
  const timestamp = new Date().toISOString();
  console.log(`[FORENSIC] ${timestamp} ${stage}`, JSON.stringify({
    timestamp,
    stage,
    ...data,
  }));
}
