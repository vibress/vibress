import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe("Documentation Truth & Product Claims Consistency Guard", () => {
  const rootDir = path.resolve(__dirname, "../../");

  it("verifies apps/web/package.json pins Next.js 15", () => {
    const webPkgPath = path.join(rootDir, "apps/web/package.json");
    const webPkg = JSON.parse(fs.readFileSync(webPkgPath, "utf-8"));
    expect(webPkg.dependencies.next).toMatch(/^\^?15\./);
  });

  it("verifies README.md reflects Next.js 15 SSR and no stale Next.js 14 references", () => {
    const readmePath = path.join(rootDir, "README.md");
    const readme = fs.readFileSync(readmePath, "utf-8");
    expect(readme).toContain("Next.js 15 SSR");
    expect(readme).not.toContain("Next.js 14 SSR");
  });

  it("verifies README.md declares trusted plugin architecture instead of disavowed VM sandboxing", () => {
    const readmePath = path.join(rootDir, "README.md");
    const readme = fs.readFileSync(readmePath, "utf-8");
    expect(readme).toContain("Trusted plugin architecture");
    expect(readme).not.toContain("Sandboxed plugin architecture");
  });

  it("verifies CONTRIBUTING.md does not claim microservices architecture", () => {
    const contribPath = path.join(rootDir, "CONTRIBUTING.md");
    const contrib = fs.readFileSync(contribPath, "utf-8");
    expect(contrib).not.toContain("Production Dockerfiles for all microservices");
    expect(contrib).toContain("Production Dockerfiles for all containerized application services");
  });

  it("verifies changelog and README declare Next.js 15 SSR and v0.2.0 alignment", () => {
    const changelogPath = path.join(rootDir, "CHANGELOG.md");
    const changelog = fs.readFileSync(changelogPath, "utf-8");
    expect(changelog).toContain("Next.js Server-Side Rendered (SSR)");
    expect(changelog).toContain("0.2.0");
    expect(changelog).not.toContain("Next.js 14");

    const readmePath = path.join(rootDir, "README.md");
    const readme = fs.readFileSync(readmePath, "utf-8");
    expect(readme).toContain("Next.js 15 SSR");
    expect(readme).not.toContain("Next.js 14 SSR");
  });

  it("validates .github/whats-new.json schema and active announcements", () => {
    const whatsNewPath = path.join(rootDir, ".github/whats-new.json");
    const content = fs.readFileSync(whatsNewPath, "utf-8");
    const data = JSON.parse(content);

    expect(data).toHaveProperty("version");
    expect(typeof data.version).toBe("number");
    expect(Array.isArray(data.items)).toBe(true);
    expect(data.items.length).toBeGreaterThan(0);

    for (const item of data.items) {
      expect(item).toHaveProperty("id");
      expect(item).toHaveProperty("title");
      expect(item).toHaveProperty("description");
      expect(item).toHaveProperty("publishedAt");
      expect(item).toHaveProperty("minVersion");
      expect(typeof item.id).toBe("string");
      expect(typeof item.title).toBe("string");
      expect(typeof item.description).toBe("string");
      expect(typeof item.minVersion).toBe("string");
    }
  });

  it("verifies migration journal stays aligned with additive SQL migrations", () => {
    const journalPath = path.join(rootDir, "packages/database/migrations/meta/_journal.json");
    const journal = JSON.parse(fs.readFileSync(journalPath, "utf-8"));
    const lastEntry = journal.entries[journal.entries.length - 1];
    expect(lastEntry.idx).toBe(journal.entries.length - 1);
    const migrationsDir = path.join(rootDir, "packages/database/migrations");
    const tags = fs.readdirSync(migrationsDir)
      .filter((file) => /^\d{4}_.+\.sql$/.test(file))
      .map((file) => file.slice(0, -4))
      .sort();
    expect(lastEntry.tag).toBe(tags[tags.length - 1]);
    expect(tags).toEqual(journal.entries.map((entry: { tag: string }) => entry.tag));
  });
});
