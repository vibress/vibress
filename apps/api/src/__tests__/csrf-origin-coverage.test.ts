import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROUTES_DIR = path.resolve(__dirname, "../routes");
const MUTATING = /^(post|put|patch|delete)$/i;
const ROUTE_PATTERN =
  /\b(?:fastify|app|instance)\.(get|post|put|patch|delete)\s*(?:<[\s\S]*?>)?\s*\(\s*"([^"]+)"/g;
const ROUTE_OBJ_PATTERN =
  /\b(?:fastify|app|instance)\.route\(\s*\{[\s\S]*?method\s*:\s*([^,\n]+)[\s\S]*?url\s*:\s*([^,\n]+)/g;

type CookieMutation = {
  file: string;
  method: string;
  url: string;
  guard: "validateOrigin" | "validateMemberOrigin";
  block: string;
};

function collectCookieMutations(): CookieMutation[] {
  const mutations: CookieMutation[] = [];

  for (const file of fs.readdirSync(ROUTES_DIR)) {
    if (!file.endsWith(".ts")) continue;
    const source = fs.readFileSync(path.join(ROUTES_DIR, file), "utf8");

    const matches: Array<{ idx: number; endIdx: number; method: string; url: string }> = [];
    ROUTE_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ROUTE_PATTERN.exec(source)) !== null) {
      matches.push({
        idx: match.index,
        endIdx: ROUTE_PATTERN.lastIndex,
        method: (match[1] ?? "").toUpperCase(),
        url: match[2] ?? "",
      });
    }
    ROUTE_OBJ_PATTERN.lastIndex = 0;
    while ((match = ROUTE_OBJ_PATTERN.exec(source)) !== null) {
      const methodRaw = match[1] ?? "";
      if (/(POST|PUT|PATCH|DELETE)/i.test(methodRaw)) {
        matches.push({
          idx: match.index,
          endIdx: ROUTE_OBJ_PATTERN.lastIndex,
          method: methodRaw.trim(),
          url: (match[2] ?? "").trim(),
        });
      }
    }
    matches.sort((a, b) => a.idx - b.idx);

    for (let i = 0; i < matches.length; i++) {
      const entry = matches[i]!;
      const isObjMut = !MUTATING.test(entry.method) && /(POST|PUT|PATCH|DELETE)/i.test(entry.method);
      if (!MUTATING.test(entry.method) && !isObjMut) continue;

      const next = i + 1 < matches.length ? matches[i + 1]!.idx : source.length;
      const block = source.slice(entry.idx, next);

      const guard = /requireMemberSession/.test(block)
        ? "validateMemberOrigin"
        : /requireStaffSession/.test(block)
          ? "validateOrigin"
          : null;
      if (!guard) continue;

      mutations.push({ file, method: entry.method, url: entry.url, guard, block });
    }
  }

  return mutations;
}

describe("Cookie-authenticated mutations enforce Origin validation", () => {
  const mutations = collectCookieMutations();

  it("finds the mutated route surface (scanner sanity check)", () => {
    expect(mutations.length).toBeGreaterThan(20);
    expect(mutations.some((route) => route.guard === "validateOrigin")).toBe(true);
    expect(mutations.some((route) => route.guard === "validateMemberOrigin")).toBe(
      true,
    );
  });

  it("requires the matching Origin guard on every cookie-authenticated mutation", () => {
    const missing = mutations
      .filter((route) => !route.block.includes(route.guard))
      .map((route) => `${route.file}: ${route.method} ${route.url}`);

    expect(missing).toEqual([]);
  });
});
