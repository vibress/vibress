// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  EXECUTION_STATUSES,
  TOTAL_EPICS,
  buildRegistry,
  loadRegistry,
  parseImmutableGitEvidenceRef,
  parseMilestoneDocs,
  parseWaveDocs,
  renderMarkdownLedger,
  repoRootFromModule,
  summarize,
  validateLedger,
  verifyEvidenceRef,
} from "../platform/execution/epic-ledger.mjs";

const repoRoot = repoRootFromModule();
const parsedWave = parseWaveDocs(repoRoot);
const parsedMilestones = parseMilestoneDocs(repoRoot);
const committed = loadRegistry(repoRoot);

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function epicById(registry, id) {
  const epic = registry.epics.find((entry) => entry.id === id);
  if (!epic) throw new Error(`missing fixture Epic ${id}`);
  return epic;
}

describe("Epic execution traceability ledger (M00-E06)", () => {
  it("tracks all 140 Epics across the five Waves in the committed ledger", () => {
    expect(committed.epics).toHaveLength(TOTAL_EPICS);
    const waveCounts = {};
    for (const epic of committed.epics) {
      waveCounts[epic.wave] = (waveCounts[epic.wave] ?? 0) + 1;
    }
    expect(waveCounts).toEqual({
      "WAVE-01-M00-M02.md": 37,
      "WAVE-02-M03-M06.md": 42,
      "WAVE-03-M07-M08.md": 23,
      "WAVE-04-M09-M10.md": 18,
      "WAVE-05-M11-M12.md": 20,
    });
    expect(new Set(committed.epics.map((epic) => epic.id)).size).toBe(TOTAL_EPICS);
  });

  it("matches the normative milestone specification Epic set exactly", () => {
    expect(parsedMilestones.issues).toEqual([]);
    expect(new Set(parsedMilestones.epics.keys())).toEqual(
      new Set(parsedWave.epics.map((epic) => epic.id)),
    );
  });

  it("validates the committed ledger with zero errors", () => {
    const { errors } = validateLedger(committed, parsedWave, parsedMilestones);
    expect(errors).toEqual([]);
  });

  it("keeps every status inside the directive vocabulary and closes nothing", () => {
    for (const epic of committed.epics) {
      expect(EXECUTION_STATUSES).toContain(epic.executionStatus);
      expect(epic.formallyClosed).toBe(false);
    }
    expect(summarize(committed).formallyClosedFraction).toBe("0/140");
  });

  it("regeneration preserves human evidence instead of resetting it", () => {
    const originalM03 = epicById(committed, "M03-E01");
    const syntheticWave = { epics: clone(committed.epics), issues: [], retiredMarkdownDocs: false };
    const syntheticMilestones = {
      epics: new Map(committed.epics.map((e) => [e.id, { id: e.id, title: e.milestoneSpecTitle ?? e.title }])),
      issues: [],
      retiredMarkdownDocs: false,
    };
    const rebuilt = buildRegistry(syntheticWave, syntheticMilestones, committed);
    const m03 = epicById(rebuilt, "M03-E01");
    expect(m03.implementation.pullRequest).toBe(213);
    expect(m03.evidence.testNames.length).toBeGreaterThan(0);
    expect(m03.independentReview.verdict).toBe(originalM03.independentReview.verdict);
  });

  it("refuses to close an Epic without pinned evidence", () => {
    const registry = clone(committed);
    const epic = epicById(registry, "M01-E01");
    epic.implementation.codeSha = null;
    epic.executionStatus = "FORMALLY_CLOSED";
    epic.formallyClosed = true;
    const { errors } = validateLedger(registry, parsedWave, parsedMilestones);
    expect(errors).toEqual(
      expect.arrayContaining([
        "M01-E01: closure requires a pinned implementation SHA",
        "M01-E01: closure requires an independent ACCEPT verdict with URL",
        "M01-E01: closure requires recorded owner authorization with URL",
      ]),
    );
  });

  it("refuses to close a RESTRICTED-scope certification as the whole Epic", () => {
    const registry = clone(committed);
    const epic = epicById(registry, "M03-E01");
    epic.executionStatus = "FORMALLY_CLOSED";
    epic.formallyClosed = true;
    epic.implementation.codeSha = "a49d0379da06749ef5f163d9e48e9a053d2a375b";
    epic.evidence.ciRunUrls = ["https://github.com/AbdullahZaher/vibress/actions/runs/1"];
    epic.independentReview = {
      verdict: "ACCEPT",
      url: "https://github.com/AbdullahZaher/vibress/issues/197",
      reviewedSha: epic.implementation.codeSha,
    };
    epic.merge = { mergeSha: "b".repeat(40), mergedTo: "main" };
    epic.ownerAuthorization = {
      status: "AUTHORIZED",
      url: "https://github.com/AbdullahZaher/vibress/pull/213",
    };
    epic.blockers = [];
    const { errors } = validateLedger(registry, parsedWave, parsedMilestones);
    expect(errors).toEqual(
      expect.arrayContaining([
        "M03-E01: a RESTRICTED scope can never close the whole Epic",
        "M03-E01: assessment CERTIFIED_RESTRICTED is restricted and cannot close the Epic",
      ]),
    );
  });

  it("rejects an illegal execution status", () => {
    const registry = clone(committed);
    epicById(registry, "M01-E01").executionStatus = "DONE";
    const { errors } = validateLedger(registry, parsedWave, parsedMilestones);
    expect(errors).toContain("M01-E01: illegal executionStatus DONE");
  });

  it("rejects assessment drift from the checklist source", () => {
    const registry = clone(committed);
    const syntheticWave = { epics: clone(committed.epics), issues: [], retiredMarkdownDocs: false };
    const syntheticMilestones = {
      epics: new Map(committed.epics.map((e) => [e.id, { id: e.id, title: e.milestoneSpecTitle ?? e.title }])),
      issues: [],
      retiredMarkdownDocs: false,
    };
    const target = epicById(registry, "M02-E01");
    const checklistAssessment = target.assessment;
    const mutated = checklistAssessment === "CERTIFIED_RESTRICTED" ? "NOT_ACCEPTED" : "CERTIFIED_RESTRICTED";
    target.assessment = mutated;
    const { errors } = validateLedger(registry, syntheticWave, syntheticMilestones);
    expect(errors).toEqual(
      expect.arrayContaining([
        `M02-E01: assessment drift (ledger ${mutated}, checklist ${checklistAssessment}); run --write`,
      ]),
    );
  });

  it("rejects duplicate and invented progress metrics", () => {
    const registry = clone(committed);
    registry.epics.push(clone(registry.epics[0]));
    registry.percentComplete = 42;
    const { errors } = validateLedger(registry, parsedWave, parsedMilestones);
    expect(errors).toEqual(
      expect.arrayContaining([
        "M00-E01: duplicate ledger entry",
        "$.percentComplete: invented progress metrics are forbidden; record evidence instead",
      ]),
    );
  });

  it("renders a ledger with exact counts and no percentages", () => {
    const markdown = renderMarkdownLedger(committed);
    expect(markdown).toContain("Formally closed: 0/140");
    expect(markdown).toContain("| [M12-E09](./WAVE-05-M11-M12.md) | M12 |");
    expect(markdown).toContain("Integration ancestry records inclusion");
    expect(markdown).not.toMatch(/\d+\s*%/);
  });

  it("parses and verifies immutable git evidence references and fails closed on invalid or missing refs", () => {
    const recoverySha = "2eb18190a7759cdd5c278e5e0ec402fe7321dffc";
    const validRef = `git:${recoverySha}:docs/platform-roadmap/execution/universal-platform-2026-11-21/COMPATIBILITY-AND-UPGRADE-REPORT.md`;
    expect(parseImmutableGitEvidenceRef(validRef)).toEqual({
      sha: recoverySha,
      path: "docs/platform-roadmap/execution/universal-platform-2026-11-21/COMPATIBILITY-AND-UPGRADE-REPORT.md",
    });
    expect(verifyEvidenceRef(validRef, repoRoot)).toMatchObject({ ok: true, kind: "git", sha: recoverySha });
    expect(verifyEvidenceRef(`git:${recoverySha}:does/not/exist.md`, repoRoot).ok).toBe(false);
    expect(parseImmutableGitEvidenceRef(`git:5144f27a~1:docs/a.md`)).toBeNull();
    expect(parseImmutableGitEvidenceRef(`git:${recoverySha}:../secret`)).toBeNull();
    expect(parseImmutableGitEvidenceRef(`git:${recoverySha}:/abs/path`)).toBeNull();
    expect(verifyEvidenceRef(`5144f27a~1:docs/a.md`, repoRoot).ok).toBe(false);
    expect(verifyEvidenceRef("package.json", repoRoot)).toMatchObject({ ok: true, kind: "local" });
    expect(verifyEvidenceRef("does-not-exist-anywhere.md", repoRoot).ok).toBe(false);
    expect(verifyEvidenceRef("../outside-repo.md", repoRoot).ok).toBe(false);
  });
});
