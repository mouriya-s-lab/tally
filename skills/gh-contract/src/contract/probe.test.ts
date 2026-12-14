import { describe, expect, test } from "bun:test";
import type { CheckResult } from "../evidence/check.ts";
import type { EvidenceRecord } from "../evidence/record.ts";
import { renderPack, toPack } from "../evidence/render.ts";
import { renderHeader } from "../gate.ts";
import type { Comment, IssueData, PrData } from "../github.ts";
import { parseIssue } from "../issue.ts";
import { classifyChecks, classifyEvidence, classifyItem, classifyReview, prPackStatus } from "./probe.ts";
import type { PrSnapshot, TallyNodeSpec } from "./protocol.ts";

const repo = { owner: "acme", name: "app" };
const ref = { repo, number: 7 };
const P1 = "1".repeat(40);
const P2 = "2".repeat(40);
const U1 = "9".repeat(40);
const H1 = "a".repeat(40);
const H2 = "b".repeat(40);

const node: TallyNodeSpec = {
  ref,
  key: "acme/app#7",
  title: "demo",
  state: "OPEN",
  kind: "standard",
  parent: null,
  codeRepo: repo,
  targetBase: "main",
  dependsOn: [],
  composed: [],
  faces: ["cli"],
  hasExternalFace: false,
  bodyRev: "2026-11-02T00:00:00Z",
  url: "https://github.com/acme/app/issues/7",
};

const prSnap = (over: Partial<PrSnapshot> = {}): PrSnapshot => ({
  ref: { repo, number: 12 },
  key: "acme/app#12",
  url: "https://github.com/acme/app/pull/12",
  state: "OPEN",
  isDraft: false,
  headRefName: "issue-7",
  headRefOid: H1,
  headTreeOid: "c".repeat(40),
  baseRefName: "main",
  mergeable: "MERGEABLE",
  checks: [{ name: "test", state: "success" }],
  nonEvChecksState: "success",
  pendingChecks: [],
  failedChecks: [],
  hasTestCheck: true,
  fingerprint: { head: H1, treeOid: "c".repeat(40), patchId: P1, patchIdU0: U1, base: "main", issueRev: node.bodyRev },
  lintErrors: [],
  ...over,
});

const dummyIssue = (): IssueData => ({
  ref,
  nodeId: "I_1",
  title: "demo",
  state: "OPEN",
  stateReason: null,
  body: "",
  createdAt: "2026-11-01T00:00:00Z",
  bodyRev: node.bodyRev,
  url: node.url,
  parent: null,
  subIssues: [],
  comments: [],
});

const dummyPr = (comments: readonly Comment[]): PrData => ({
  ref: { repo, number: 12 },
  title: "fix",
  state: "OPEN",
  isDraft: false,
  body: "Closes acme/app#7",
  url: "https://github.com/acme/app/pull/12",
  headRefOid: H1,
  headRefName: "issue-7",
  headRepo: repo,
  baseRefName: "main",
  baseRefOid: "d".repeat(40),
  mergeable: "MERGEABLE",
  defaultBranch: "main",
  checks: [],
  closingIssues: [ref],
  files: [],
  commits: [],
  comments,
});

const comment = (id: number, body: string): Comment => ({
  id,
  author: "reviewer",
  body,
  createdAt: "2026-11-03T00:00:00Z",
  url: `https://github.com/acme/app/pull/12#issuecomment-${id}`,
});

describe("direct-import tally contract classifiers", () => {
  test("classifyChecks ignores evidence/* statuses and tracks test check presence", () => {
    const res = classifyChecks([
      { name: "evidence/pack", state: "failure" },
      { name: "test", state: "pending" },
      { name: "lint", state: "success" },
    ]);
    expect(res).toEqual({
      nonEvChecksState: "pending",
      pendingChecks: ["test"],
      failedChecks: [],
      hasTestCheck: true,
    });
  });

  test("classifyReview distinguishes passed, failed, missing, and stale incremental", () => {
    const issue = dummyIssue();
    const passHeader = renderHeader({
      verdict: { kind: "pass" },
      patch: P1,
      patchU0: U1,
      head: H1,
      base: "main",
      issueRev: issue.bodyRev,
      design: null,
    });
    expect(classifyReview(dummyPr([]), issue, P1, U1).kind).toBe("missing");
    expect(classifyReview(dummyPr([comment(1, passHeader)]), issue, P2, U1).kind).toBe("passed");
    const stale = classifyReview(dummyPr([comment(1, passHeader)]), issue, P2, "8".repeat(40));
    expect(stale.kind).toBe("stale");
    if (stale.kind === "stale") expect(stale.mode).toBe("incremental");
    const failHeader = renderHeader({
      verdict: { kind: "fail", gate: 2 },
      patch: P1,
      patchU0: U1,
      head: H1,
      base: "main",
      issueRev: issue.bodyRev,
      design: null,
    });
    const failed = classifyReview(dummyPr([comment(2, failHeader)]), issue, P1, U1);
    expect(failed.kind).toBe("failed");
    if (failed.kind === "failed") expect(failed.gate).toBe(2);
  });

  test("classifyEvidence routes replayable run records vs unpushed local HEAD vs satisfied test proof", () => {
    const issue = dummyIssue();
    const body = parseIssue(
      "场景：工具行为\nSession：omp 01a2426c-b9b9-732e-a936-0f577e60011f\n\n## 原始意图\nx\n\n## 现场\n### 观察 1\n- 入口：x\n- 看到：`a`\n- 本该：b\n\n## 目标\nx\n\n## 上下文\n- **Repo**: acme/app\n- **Anchors**: a.ts\n\n## 原因\nx\n\n## 预期结果\n- 结果 1 [新]：输出 ok\n\n## 范围边界\n- **不应残留**: 无\n- **不在范围**: 无\n\n## 影响范围\n- cli\n\n## 测试形态\ne2e\n",
      { repo, hasParent: false },
    ).value!;
    if (body.kind !== "standard") throw new Error("expected standard");
    const outcome = body.outcomes[0]!;
    const runRecord: EvidenceRecord = {
      id: "r1",
      issue: "acme/app#7",
      results: [{ id: 1, digest: outcome.digest }],
      face: "cli",
      kind: "新",
      step: "run",
      shows: "ok",
      capture: { kind: "run", command: "echo ok", shell: "/bin/sh", cwd: "/tmp", completion: { kind: "exited", code: 0 }, stdoutLines: 1, stderrLines: 0, quotes: ["ok"] },
      startedAt: "2026-11-02T00:00:00Z",
      endedAt: "2026-11-02T00:00:01Z",
      checkouts: [{ repo: "acme/app", path: "/tmp", head: H1, patchId: P1, cleanBefore: true, cleanAfter: true }],
      attachments: [],
    };
    const replayCheck: CheckResult = {
      issue,
      modeKind: "pr",
      testState: "absent",
      declaredFaces: ["cli"],
      expectedOutcomeCount: 1,
      skippedOutcomes: [],
      recordsLoaded: 1,
      outcomes: [
        {
          outcome,
          face: "cli",
          kind: "新",
          proof: {
            kind: "records",
            steps: [
              {
                rule: { step: "run", needsImage: false },
                status: {
                  kind: "stale",
                  reason: "code changed",
                  staleReason: { kind: "code_changed_replayable", fromHead: H1, toHead: H2, changedFiles: ["a.ts"] },
                  record: runRecord,
                },
              },
            ],
            orderProblem: null,
          },
        },
      ],
      unseenFaces: [],
      complete: false,
      reasons: ["stale"],
      warnings: [],
      nextActions: [],
      patch: P2,
      heads: [{ repo, head: H2, patchId: P2 }],
      base: "d".repeat(40),
    };
    const ev = classifyEvidence(replayCheck);
    expect(ev.kind).toBe("replayable");

    const item = classifyItem({
      node,
      issueState: "OPEN",
      bufferMerged: null,
      pr: prSnap(),
      evidence: { kind: "satisfied", viaTestOnly: true, check: { ...replayCheck, complete: true } },
      pack: { kind: "missing" },
      review: { kind: "passed", verdictUrl: "u", patch: P1 },
    });
    expect(item.kind).toBe("ready_to_land");

    const linkedCheck: CheckResult = {
      ...replayCheck,
      complete: true,
      reasons: [],
      outcomes: [
        {
          outcome,
          face: "cli",
          kind: "新",
          proof: {
            kind: "records",
            steps: [{ rule: { step: "run", needsImage: false }, status: { kind: "linked", record: runRecord } }],
            orderProblem: null,
          },
        },
      ],
    };
    const packBody = renderPack(toPack(linkedCheck, "2026-11-04T00:00:00Z"), [], linkedCheck);
    expect(prPackStatus([], linkedCheck, P2, U1)).toEqual({ kind: "missing" });
    expect(prPackStatus([comment(3, packBody)], linkedCheck, P2, U1).kind).toBe("current");
    expect(prPackStatus([comment(3, packBody)], linkedCheck, P1, U1).kind).toBe("outdated");
    const u0Check: CheckResult = { ...linkedCheck, heads: [{ repo, head: H2, patchId: P2, patchIdU0: U1 }] };
    const u0Body = renderPack(toPack(u0Check, "2026-11-04T00:00:00Z"), [], u0Check);
    expect(prPackStatus([comment(4, u0Body)], u0Check, P1, U1).kind).toBe("current");

    const unpublished = classifyItem({
      node,
      issueState: "OPEN",
      bufferMerged: null,
      pr: prSnap(),
      evidence: { kind: "satisfied", viaTestOnly: false, check: linkedCheck },
      pack: prPackStatus([], linkedCheck, P2, U1),
      review: { kind: "passed", verdictUrl: "u", patch: P1 },
    });
    expect(unpublished.kind).toBe("needs_evidence_publish");
    const published = classifyItem({
      node,
      issueState: "OPEN",
      bufferMerged: null,
      pr: prSnap(),
      evidence: { kind: "satisfied", viaTestOnly: false, check: linkedCheck },
      pack: prPackStatus([comment(3, packBody)], linkedCheck, P2, U1),
      review: { kind: "missing", reason: "尚未 review" },
    });
    expect(published.kind).toBe("needs_review");
  });
});
