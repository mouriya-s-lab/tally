import { describe, expect, test } from "bun:test";
import type { CheckResult, Proof, StepStatus } from "../evidence/check.ts";
import { transitMerge } from "../evidence/publish.ts";
import type { EvidenceRecord } from "../evidence/record.ts";
import { renderPack, toPack } from "../evidence/render.ts";
import { evidenceHeaderFor, renderHeader } from "../gate.ts";
import { BUG_LABEL, type Comment, GHC_LABEL, type IssueData, KEEPALIVE_MARKER, MERGE_QUEUE_LABELS, type MergeQueueMode, type MergedPr, type PrData } from "../github.ts";
import { parseIssue, type TypedOutcome } from "../issue.ts";
import type { TreeDeps } from "../merge.ts";
import type { PatchIds } from "../patch.ts";
import { type Ref, type Repo, refKey, sameRepo, treeBranch } from "../ref.ts";
import {
  assessItem,
  assessTransit,
  beginTransitTransaction,
  classifyChecks,
  classifyItem,
  classifyReview,
  collectExternalDependencies,
  createChildIssue,
  createManagedIssue,
  createPrLightProbeCache,
  createTickCache,
  type ItemDeps,
  loadTallyGraph,
  openDeliveryPr,
  landingStarted,
  openHeldTransitPrs,
  prMergeQueueState,
  renewTransitLeases,
  probePrLight,
  promoteStandaloneIssueToBug,
  releaseTransitTransaction,
  samePrLightSnapshot,
} from "./probe.ts";
import type { PrSnapshot, TallyGraph, TallyNodeSpec } from "./protocol.ts";

const repo = { owner: "acme", name: "app" };
const libRepo = { owner: "acme", name: "lib" };
const otherRepo = { owner: "acme", name: "other" };
const ref = { repo, number: 7 };
const TRANSIT = treeBranch(ref);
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
  targetBase: TRANSIT,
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
  baseRefName: TRANSIT,
  mergeable: "MERGEABLE",
  checks: [{ name: "test", state: "success" }],
  nonEvChecksState: "success",
  pendingChecks: [],
  failedChecks: [],
  hasTestCheck: true,
  fingerprint: { head: H1, treeOid: "c".repeat(40), patchId: P1, patchIdU0: U1, base: TRANSIT, issueRev: node.bodyRev },
  lintErrors: [],
  ...over,
});

const SESSION = "Session：omp 01a2426c-b9b9-732e-a936-0f577e60011f";

const issueText = (child: boolean, codeRepoKey = "acme/app"): string =>
  [
    ...(child ? ["角色：发现"] : []),
    "场景：工具行为",
    SESSION,
    "",
    ...(child ? ["## 必须先读", "- acme/app#7 原始意图与现场", ""] : ["## 原始意图", "x", ""]),
    "## 现场",
    "### 观察 1",
    "- 入口：x",
    "- 看到：`a`",
    "- 本该：b",
    "",
    "## 目标",
    "x",
    "",
    "## 上下文",
    `- **Repo**: ${codeRepoKey}`,
    "- **Anchors**: a.ts",
    "",
    "## 原因",
    "x",
    "",
    "## 预期结果",
    "- 结果 1 [新]：输出 ok",
    "",
    "## 范围边界",
    "- **不应残留**: 无",
    "- **不在范围**: 无",
    "",
    "## 影响范围",
    "- cli",
    "",
    "## 测试形态",
    child ? "集成" : "e2e",
    "",
  ].join("\n");

const issueData = (number: number, over: Partial<IssueData> = {}): IssueData => ({
  ref: { repo, number },
  nodeId: `I_${number}`,
  title: `demo ${number}`,
  state: "OPEN",
  stateReason: null,
  body: "",
  createdAt: "2026-11-01T00:00:00Z",
  bodyRev: node.bodyRev,
  url: `https://github.com/acme/app/issues/${number}`,
  parent: null,
  subIssues: [],
  comments: [],
  labels: [GHC_LABEL],
  ...over,
});

const dummyIssue = (): IssueData => issueData(7);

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
  labels: [GHC_LABEL],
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
});

describe("delivery item classification against the transit branch", () => {
  const passed = { kind: "passed", verdictUrl: "u", patch: P1 } as const;

  test("a delivery PR with red or pending CI is ready to land once reviewed and mergeable", () => {
    const red = prSnap({
      checks: [{ name: "test", state: "failure" }],
      nonEvChecksState: "failure",
      failedChecks: ["test"],
    });
    const pending = prSnap({
      checks: [{ name: "test", state: "pending" }],
      nonEvChecksState: "pending",
      pendingChecks: ["test"],
    });
    for (const pr of [red, pending]) {
      expect(classifyItem({ issueState: "OPEN", transitMerged: null, pr, review: passed })).toEqual({ kind: "ready_to_land", pr });
    }
  });

  test("mergeable still computing waits after review, but never hides a missing review or a conflict", () => {
    const unknown = prSnap({ mergeable: "UNKNOWN" });
    expect(classifyItem({ issueState: "OPEN", transitMerged: null, pr: unknown, review: passed })).toEqual({
      kind: "waiting_mergeable",
      pr: unknown,
    });
    expect(classifyItem({ issueState: "OPEN", transitMerged: null, pr: unknown, review: { kind: "missing", reason: "x" } }).kind).toBe(
      "needs_review",
    );
    expect(classifyItem({ issueState: "OPEN", transitMerged: null, pr: prSnap({ mergeable: "CONFLICTING" }), review: passed }).kind).toBe(
      "needs_implementation",
    );
  });

  test("a delivery already merged into the transit branch is terminal for the item, an open issue stays open", () => {
    const transitMerged = { mergeCommit: "e".repeat(40), prNumber: 12, mergedAt: "2026-11-05T00:00:00Z" };
    expect(classifyItem({ issueState: "OPEN", transitMerged, pr: prSnap(), review: passed })).toEqual({
      kind: "merged_to_transit",
      ...transitMerged,
    });
    expect(classifyItem({ issueState: "CLOSED", transitMerged, pr: null, review: null })).toEqual({ kind: "closed" });
  });

  test("lint errors and a failed review hold the PR back before mergeability is considered", () => {
    expect(classifyItem({ issueState: "OPEN", transitMerged: null, pr: prSnap({ lintErrors: ["pr: base"] }), review: passed })).toMatchObject({
      kind: "needs_publish",
      reasons: ["pr: base"],
    });
    const failed = { kind: "failed", verdictText: "FAIL", verdictUrl: "u", gate: 2, verdict: { kind: "fail", gate: 2 } } as const;
    expect(classifyItem({ issueState: "OPEN", transitMerged: null, pr: prSnap({ mergeable: "UNKNOWN" }), review: failed }).kind).toBe(
      "review_failed",
    );
  });
});

describe("assessItem reads a delivery against its own transit branch", () => {
  const prBody = "Closes acme/app#7\n\n## 摘要\nx\n\n## 实现说明\nx\n";
  const verdict = (issue: IssueData): Comment =>
    comment(
      9,
      renderHeader({ verdict: { kind: "pass" }, patch: P1, patchU0: U1, head: H1, base: TRANSIT, issueRev: issue.bodyRev, design: null }),
    );
  const deliveryPr = (issue: IssueData, over: Partial<PrData> = {}): PrData => ({
    ...dummyPr([verdict(issue)]),
    body: prBody,
    baseRefName: TRANSIT,
    ...over,
  });
  const depsFor = (issue: IssueData, pr: PrData | null, merged: readonly MergedPr[] = []): ItemDeps => ({
    getIssue: async () => issue,
    getPr: async () => {
      if (pr === null) throw new Error("no PR in fixture");
      return pr;
    },
    findOpenPr: async () => pr?.ref ?? null,
    transitMerge: (i, cache) => transitMerge(i, cache, async (_repo, base) => (base === TRANSIT ? [...merged] : [])),
    patchIds: async () => ({ patchId: P1, patchIdU0: U1 }),
  });

  test("a red-CI delivery PR on a top-level issue reaches ready_to_land without any evidence lookup", async () => {
    const issue = issueData(7, { body: issueText(false) });
    const pr = deliveryPr(issue, { checks: [{ name: "test", state: "failure" }] });
    const res = await assessItem(node, null, depsFor(issue, pr));
    expect(res.kind).toBe("ready_to_land");
    if (res.kind === "ready_to_land") {
      expect(res.pr.lintErrors).toEqual([]);
      expect(res.pr.failedChecks).toEqual(["test"]);
    }
  });

  test("a top-level issue whose PR merged into its own transit branch is merged_to_transit", async () => {
    const issue = issueData(7, { body: issueText(false) });
    const merged: MergedPr = {
      ref: { repo, number: 12 },
      body: prBody,
      headRefOid: H1,
      mergeCommit: "e".repeat(40),
      mergedAt: "2026-11-05T00:00:00Z",
    };
    expect(await assessItem(node, null, depsFor(issue, null, [merged]))).toEqual({
      kind: "merged_to_transit",
      mergeCommit: merged.mergeCommit,
      prNumber: 12,
      mergedAt: merged.mergedAt,
    });
  });

  test("a delivery PR based on the default branch instead of the transit branch needs publishing fixes", async () => {
    const issue = issueData(7, { body: issueText(false) });
    const res = await assessItem(node, null, depsFor(issue, deliveryPr(issue, { baseRefName: "main" })));
    expect(res.kind).toBe("needs_publish");
    if (res.kind === "needs_publish") expect(res.reasons.join("\n")).toContain(TRANSIT);
  });
});

describe("loadTallyGraph shapes a transit around its root", () => {
  const child = (number: number, codeRepoKey = "acme/app"): IssueData =>
    issueData(number, { body: issueText(true, codeRepoKey), parent: ref });
  const asSub = (issue: IssueData) => ({ ref: issue.ref, state: issue.state, title: issue.title });
  const loader = (issues: readonly IssueData[]) => async (r: Ref): Promise<IssueData> => {
    const found = issues.find((i) => i.ref.number === r.number && i.ref.repo.name === r.repo.name);
    if (found === undefined) throw new Error(`no fixture for ${r.number}`);
    return found;
  };

  test("a single-issue root with sub-issues is not a tree: nodes are the root then every sub-issue", async () => {
    const fixA = child(21);
    const fixB = child(22);
    const root = issueData(7, { body: issueText(false), subIssues: [asSub(fixA), asSub(fixB)] });
    const graph = await loadTallyGraph(ref, { getIssue: loader([root, fixA, fixB]) });
    expect(graph.isTree).toBe(false);
    expect(graph.transitBranch).toBe("tree/acme-app-7");
    expect(graph.nodes.map((n) => n.key)).toEqual(["acme/app#7", "acme/app#21", "acme/app#22"]);
    expect(graph.nodes.map((n) => n.targetBase)).toEqual(["tree/acme-app-7", "tree/acme-app-7", "tree/acme-app-7"]);
    expect(graph.integrationNode).toBeNull();
    expect(graph.repos).toEqual([repo]);
    expect(graph.plannedRepos).toEqual([repo]);
    expect(graph.lintErrors).toEqual([]);
  });

  test("loadTallyGraph rejects cross-repo sub-issues on single-issue root without expanding repos or plannedRepos", async () => {
    const crossRepoChild: IssueData = {
      ...child(22, "acme/lib"),
      ref: { repo: libRepo, number: 22 },
    };
    const mismatchBodyChild = child(23, "acme/other");
    const root = issueData(7, {
      body: issueText(false),
      subIssues: [asSub(crossRepoChild), asSub(mismatchBodyChild)],
    });
    const graph = await loadTallyGraph(ref, { getIssue: loader([root, crossRepoChild, mismatchBodyChild]) });
    expect(graph.isTree).toBe(false);
    expect(graph.repos).toEqual([repo]);
    expect(graph.plannedRepos).toEqual([repo]);
    expect(graph.lintErrors.some((e) => e.includes("acme/lib#22") && e.includes("禁止挂载跨仓 sub-issue"))).toBe(true);
    expect(graph.lintErrors.some((e) => e.includes("acme/app#23") && e.includes("禁止挂载跨仓 sub-issue"))).toBe(true);
  });

  test("loadTallyGraph computes plannedRepos for trees and refuses to expand repos for out-of-plan dynamic findings", async () => {
    const rootCauseBody = [
      "树形：根因扩散",
      SESSION,
      "",
      "## 原始意图",
      "x",
      "",
      "## 现场",
      "### 观察 1",
      "- 入口：x",
      "- 看到：`a`",
      "- 本该：b",
      "",
      "## 原因",
      "x",
      "",
      "## 契约",
      "x",
      "",
      "## 范围",
      "- app：owner",
      "- lib：跟随",
      "",
      "## 依赖图",
      "- app -> lib",
      "",
      "## 不在范围内",
      "- 无",
      "",
    ].join("\n");
    const ownerBody = [
      "角色：owner",
      "场景：工具行为",
      SESSION,
      "## 必须先读",
      "- acme/app#7",
      "## 现场",
      "### 观察 1",
      "- 入口：x",
      "- 看到：`a`",
      "- 本该：b",
      "## 目标",
      "x",
      "## 上下文",
      "- **Repo**: acme/app",
      "- **Anchors**: a.ts",
      "## 责任",
      "x",
      "## 预期结果",
      "- 结果 1 [新]：ok",
      "## 范围边界",
      "- **不应残留**: 无",
      "- **不在范围**: 无",
      "## 影响范围",
      "- cli",
      "## 测试形态",
      "集成",
      "## 依赖关系",
      "- Depends on: 无",
    ].join("\n");
    const followerBody = [
      "角色：跟随",
      "场景：工具行为",
      SESSION,
      "## 必须先读",
      "- acme/app#7",
      "## 现场",
      "### 观察 1",
      "- 入口：x",
      "- 看到：`a`",
      "- 本该：b",
      "## 目标",
      "x",
      "## 上下文",
      "- **Repo**: acme/lib",
      "- **Anchors**: b.ts",
      "## 预期结果",
      "- 结果 1 [新]：ok",
      "## 范围边界",
      "- **不应残留**: 无",
      "- **不在范围**: 无",
      "## 影响范围",
      "- cli",
      "## 测试形态",
      "集成",
      "## 依赖关系",
      "- Depends on: acme/app#21",
    ].join("\n");
    const integBody = [
      "类型：总体验收",
      SESSION,
      "## 目标",
      "x",
      "## 组合对象",
      "- acme/app#21",
      "- acme/lib#22",
      "## 影响范围",
      "- cli",
      "## 预期结果",
      "- 结果 1 [新]；经由 acme/app#21 acme/lib#22：ok",
      "## 依赖关系",
      "- Depends on: acme/app#21, acme/lib#22",
    ].join("\n");
    const ownerChild = issueData(21, { body: ownerBody, parent: ref });
    const followerChild: IssueData = { ...issueData(22, { body: followerBody, parent: ref }), ref: { repo: libRepo, number: 22 } };
    const integChild = issueData(23, { body: integBody, parent: ref });
    const inPlanFinding: IssueData = {
      ...child(24, "acme/lib"),
      ref: { repo: libRepo, number: 24 },
    };
    const outOfPlanFinding: IssueData = {
      ...child(25, "acme/other"),
      ref: { repo: otherRepo, number: 25 },
    };

    const validTree = issueData(7, {
      body: rootCauseBody,
      subIssues: [asSub(ownerChild), asSub(followerChild), asSub(integChild), asSub(inPlanFinding)],
    });
    const validGraph = await loadTallyGraph(ref, {
      getIssue: loader([validTree, ownerChild, followerChild, integChild, inPlanFinding]),
    });
    expect(validGraph.lintErrors).toEqual([]);
    expect(validGraph.plannedRepos).toEqual([repo, libRepo]);
    expect(validGraph.repos).toEqual([repo, libRepo]);

    const rogueTree = issueData(7, {
      body: rootCauseBody,
      subIssues: [asSub(ownerChild), asSub(followerChild), asSub(integChild), asSub(outOfPlanFinding)],
    });
    const rogueGraph = await loadTallyGraph(ref, {
      getIssue: loader([rogueTree, ownerChild, followerChild, integChild, outOfPlanFinding]),
    });
    expect(rogueGraph.plannedRepos).toEqual([repo, libRepo]);
    expect(rogueGraph.repos).toEqual([repo, libRepo]);
    expect(rogueGraph.lintErrors.some((e) => e.includes("acme/other#25") && e.includes("未计划仓库"))).toBe(true);
  });

  test("a single issue without sub-issues still has a transit branch of its own and itself as the only node", async () => {
    const root = issueData(7, { body: issueText(false) });
    const graph = await loadTallyGraph(ref, { getIssue: loader([root]) });
    expect(graph.transitBranch).toBe("tree/acme-app-7");
    expect(graph.nodes.map((n) => [n.key, n.targetBase])).toEqual([["acme/app#7", "tree/acme-app-7"]]);
    expect(graph.lintErrors).toEqual([]);
  });

  test("a tree root contributes its sub-issues only and is recognised by its template, not by having children", async () => {
    const fixA = child(21);
    const root = issueData(7, { body: "树形：发现成组\n", subIssues: [asSub(fixA)] });
    const graph = await loadTallyGraph(ref, { getIssue: loader([root, fixA]) });
    expect(graph.isTree).toBe(true);
    expect(graph.transitBranch).toBe("tree/acme-app-7");
    expect(graph.nodes.map((n) => [n.key, n.targetBase])).toEqual([["acme/app#21", "tree/acme-app-7"]]);
    expect(graph.repos).toEqual([repo]);
  });

  test("a root nested under another issue is not a valid transit root", async () => {
    const parent: Ref = { repo, number: 3 };
    const root = issueData(7, { body: issueText(false), parent });
    const graph = await loadTallyGraph(ref, { getIssue: loader([root]) });
    expect(graph.lintErrors.join("\n")).toContain("acme/app#7 挂在 acme/app#3 下");
  });

  test("a malformed sub-issue body of a single-issue root is reported by the graph", async () => {
    const bad = issueData(21, { body: "not a template", parent: ref });
    const root = issueData(7, { body: issueText(false), subIssues: [asSub(bad)] });
    const graph = await loadTallyGraph(ref, { getIssue: loader([root, bad]) });
    expect(graph.lintErrors.some((e) => e.startsWith("acme/app#21 "))).toBe(true);
  });

  test("loadTallyGraph enforces ghc label on root and children and exposes rootDependsOn", async () => {
    const rootWithDepsBody = [
      "树形：发现成组",
      SESSION,
      "",
      "## 原始意图",
      "x",
      "",
      "## 现场",
      "### 观察 1",
      "- 入口：x",
      "- 看到：`a`",
      "- 本该：b",
      "",
      "## 守则",
      "- 保持一致",
      "",
      "## 范围",
      "- 模块 A：发现",
      "",
      "## 不在范围内",
      "- 无",
      "",
      "## 依赖关系",
      "- Depends on: ext/core#9",
      "",
    ].join("\n");
    const childWithDeps = issueData(21, {
      body: `${issueText(true)}\n## 依赖关系\n- Depends on: ext/core#9, ext/sdk#4\n`,
      parent: ref,
    });
    const integ = issueData(22, {
      body: [
        "类型：总体验收",
        SESSION,
        "## 目标",
        "x",
        "## 组合对象",
        "- acme/app#21",
        "## 影响范围",
        "- cli",
        "## 预期结果",
        "- 结果 1 [新]；经由 acme/app#21：ok",
        "## 依赖关系",
        "- Depends on: acme/app#21, ext/deploy#3",
      ].join("\n"),
      parent: ref,
    });
    const treeRoot = issueData(7, {
      body: rootWithDepsBody,
      subIssues: [asSub(childWithDeps), asSub(integ)],
    });
    const graph = await loadTallyGraph(ref, { getIssue: loader([treeRoot, childWithDeps, integ]) });
    expect(graph.lintErrors).toEqual([]);
    expect(graph.rootDependsOn).toEqual([{ repo: { owner: "ext", name: "core" }, number: 9 }]);
    expect(collectExternalDependencies(graph).map(refKey)).toEqual(["ext/core#9", "ext/sdk#4", "ext/deploy#3"]);

    const unlabeledRoot = issueData(7, { body: issueText(false), labels: [] });
    const unlabeledGraph = await loadTallyGraph(ref, { getIssue: loader([unlabeledRoot]) });
    expect(unlabeledGraph.lintErrors).toContain("acme/app#7 缺少 ghc 标签：受管 issue 必须打 ghc 标签");

    const unlabeledChild = issueData(21, { body: issueText(true), parent: ref, labels: [] });
    const rootWithUnlabeledChild = issueData(7, { body: issueText(false), subIssues: [asSub(unlabeledChild)] });
    const childErrGraph = await loadTallyGraph(ref, { getIssue: loader([rootWithUnlabeledChild, unlabeledChild]) });
    expect(childErrGraph.lintErrors).toContain("acme/app#21 缺少 ghc 标签：受管 issue 必须打 ghc 标签");

    const singleWithDeps = issueData(7, { body: `${issueText(false)}\n## 依赖关系\n- Depends on: ext/api#11\n` });
    const singleGraph = await loadTallyGraph(ref, { getIssue: loader([singleWithDeps]) });
    expect(singleGraph.lintErrors).toEqual([]);
    expect(singleGraph.rootDependsOn).toEqual([{ repo: { owner: "ext", name: "api" }, number: 11 }]);
    expect(collectExternalDependencies(singleGraph).map(refKey)).toEqual(["ext/api#11"]);
  });

  test("collectExternalDependencies deduplicates across root, nodes, and integrationNode while excluding in-tree refs case-insensitively", () => {
    const extA: Ref = { repo: { owner: "Ext", name: "Core" }, number: 1 };
    const extADup: Ref = { repo: { owner: "ext", name: "core" }, number: 1 };
    const extB: Ref = { repo: { owner: "ext", name: "other" }, number: 2 };
    const inTreeChildRef: Ref = { repo: { owner: "Acme", name: "App" }, number: 8 };
    const inTreeRootRef: Ref = { repo: { owner: "Acme", name: "App" }, number: 7 };
    const childNode: TallyNodeSpec = { ...node, ref: { repo, number: 8 }, key: "acme/app#8", dependsOn: [inTreeRootRef, extADup] };
    const integNode: TallyNodeSpec = {
      ...node,
      ref: { repo, number: 9 },
      key: "acme/app#9",
      kind: "integration",
      dependsOn: [inTreeChildRef, extB],
    };
    const graph: TallyGraph = {
      root: ref,
      rootKey: "acme/app#7",
      rootTitle: "root",
      rootState: "OPEN",
      rootDependsOn: [extA, inTreeChildRef],
      isTree: true,
      transitBranch: TRANSIT,
      repos: [repo],
      plannedRepos: [repo],
      nodes: [childNode],
      integrationNode: integNode,
      lintErrors: [],
    };
    expect(collectExternalDependencies(graph).map(refKey)).toEqual(["Ext/Core#1", "ext/other#2"]);
  });
});

describe("assessTransit judges a transit from its items to the landing", () => {
  const TIP = "f".repeat(40);
  const HL = "e".repeat(40);
  const NO_CODE = [
    "# t",
    "类型：无代码变更",
    "## 现场",
    "> 旧说法",
    "## 目标",
    "x",
    "## 范围",
    "- docs/a.md",
    "## 预期结果",
    "- 结果 1：改说法",
    "## 范围边界",
    "x",
  ].join("\n");
  const TREE_ROOT = "树形：发现成组\n";
  const ACCEPTANCE = [
    "类型：总体验收",
    SESSION,
    "## 目标",
    "x",
    "## 组合对象",
    "- acme/app#8",
    "## 影响范围",
    "- gui",
    "## 预期结果",
    "- 结果 1 [新]；经由 acme/app#8：提交后可读",
    "## 依赖关系",
    "- Depends on: acme/app#8",
  ].join("\n");
  const GREEN = { checks: [{ name: "check", state: "success" as const }] };
  const STANDARD = issueText(false);

  const sub = (number: number, over: Partial<IssueData> = {}): IssueData => issueData(number, { parent: ref, ...over });

  const outcomeOf = (text: string, hasParent = false): TypedOutcome => {
    const body = parseIssue(text, { repo, hasParent }).value;
    if (body === null || body.kind === "no-code") throw new Error("fixture body has no typed outcomes");
    const outcome = body.outcomes[0];
    if (outcome === undefined) throw new Error("fixture body has no outcome");
    return outcome;
  };

  const proofsFor = (outcome: TypedOutcome) => {
    const record: EvidenceRecord = {
      id: "r1",
      issue: "acme/app#7",
      results: [{ id: outcome.id, digest: outcome.digest }],
      face: "cli",
      kind: "新",
      step: "run",
      shows: "ok",
      operated: "在终端运行 echo，输出第一行为 ok",
      capture: { kind: "run", command: "echo ok", shell: "/bin/sh", cwd: "/tmp", completion: { kind: "exited", code: 0 }, stdoutLines: 1, stderrLines: 0, quotes: ["ok"] },
      startedAt: "2026-11-02T00:00:00Z",
      endedAt: "2026-11-02T00:00:01Z",
      checkouts: [{ repo: "acme/app", path: "/tmp", head: H2, patchId: P2, cleanBefore: true, cleanAfter: true }],
      attachments: [],
    };
    const records = (status: StepStatus): Proof => ({ kind: "records", steps: [{ rule: { step: "run", needsImage: false }, status }], orderProblem: null });
    return {
      linked: records({ kind: "linked", record }),
      retaken: records({ kind: "linked", record: { ...record, id: "r2" } }),
      missing: records({ kind: "missing" }),
      replayable: records({
        kind: "stale",
        reason: "code changed",
        staleReason: { kind: "code_changed_replayable", fromHead: H1, toHead: H2, changedFiles: ["a.ts"] },
        record,
      }),
    };
  };

  const checkOf = (outcome: TypedOutcome, proof: Proof, over: Partial<CheckResult> = {}): CheckResult => ({
    issue: issueData(7),
    modeKind: "pr",
    declaredFaces: ["cli"],
    expectedOutcomeCount: 1,
    skippedOutcomes: [],
    recordsLoaded: 1,
    outcomes: [{ outcome, face: "cli", kind: "新", proof, supplements: [] }],
    acceptances: [],
    unseenFaces: [],
    complete: true,
    reasons: [],
    warnings: [],
    nextActions: [],
    patch: P2,
    heads: [{ repo, head: H2, patchId: P2 }],
    base: "d".repeat(40),
    ...over,
  });

  const packComment = (id: number, check: CheckResult): Comment => comment(id, renderPack(toPack(check, "2026-11-04T00:00:00Z"), [], check));
  const evidenceVerdict = (id: number, pack: Comment, kind: "pass" | "fail", findings = ""): Comment =>
    comment(id, `${evidenceHeaderFor([pack], "acme/app#90", { kind }).header}\n\n${findings}`);

  const transitPr = (root: IssueData, subs: readonly IssueData[], prRepo: Repo, over: Partial<PrData> = {}): PrData => {
    const closing = [
      ...(sameRepo(root.ref.repo, prRepo) ? [root.ref] : []),
      ...subs.filter((s) => s.state === "OPEN" && sameRepo(s.ref.repo, prRepo)).map((s) => s.ref),
    ];
    return {
      ref: { repo: prRepo, number: 90 },
      title: "transit",
      state: "OPEN",
      isDraft: false,
      body: [`Tree ${refKey(root.ref)}`, "", "## 摘要", "x", "## 关闭", ...closing.map((r) => `Closes ${refKey(r)}`)].join("\n"),
      url: "https://github.com/acme/app/pull/90",
      headRefOid: H1,
      headRefName: TRANSIT,
      headRepo: prRepo,
      baseRefName: "main",
      baseRefOid: "d".repeat(40),
      mergeable: "MERGEABLE",
      defaultBranch: "main",
      checks: [],
      closingIssues: closing,
      files: [],
      commits: [],
      comments: [],
      ...over,
    };
  };

  type Scenario = {
    readonly root: IssueData;
    readonly subs?: readonly IssueData[];
    readonly merged?: readonly number[];
    readonly pr?: Partial<PrData> | null;
    readonly libPr?: Partial<PrData>;
    readonly mergedRepos?: readonly Repo[];
    readonly check?: CheckResult;
    readonly tipPatch?: PatchIds;
    readonly queueMode?: (repo: Repo, pr: PrData) => Promise<MergeQueueMode>;
    readonly prBehindBy?: (ref: Ref, base: string, head: string) => Promise<number | null>;
  };

  const setup = (s: Scenario) => {
    const subs = s.subs ?? [];
    const root: IssueData = { ...s.root, subIssues: subs.map((x) => ({ ref: x.ref, state: x.state, title: x.title })) };
    const issues = [root, ...subs];
    const prs = [
      ...(s.pr === null ? [] : [transitPr(root, subs, repo, s.pr ?? {})]),
      ...(s.libPr === undefined ? [] : [transitPr(root, subs, libRepo, { ref: { repo: libRepo, number: 91 }, headRefOid: HL, ...s.libPr })]),
    ];
    const judged: string[] = [];
    const deps: TreeDeps = {
      getIssue: async (r) => {
        const found = issues.find((i) => refKey(i.ref) === refKey(r));
        if (found === undefined) throw new Error(`no issue fixture for ${refKey(r)}`);
        return found;
      },
      getPr: async (r) => {
        const found = prs.find((p) => refKey(p.ref) === refKey(r));
        if (found === undefined) throw new Error(`no PR fixture for ${refKey(r)}`);
        return found;
      },
      prsFrom: async (r, _head, state) => {
        if (state === "open") return prs.filter((p) => sameRepo(p.ref.repo, r)).map((p) => p.ref);
        return s.mergedRepos?.some((mr) => sameRepo(mr, r)) ? [{ repo: r, number: 199 }] : [];
      },
      branchHead: async (r) => (s.mergedRepos?.some((mr) => sameRepo(mr, r)) ? null : TIP),
      branchPatchIds: async () => {
        if (s.tipPatch === undefined) throw new Error("a pack taken on the transit tip is never compared by patch");
        return s.tipPatch;
      },
      transitMerge: async (child) =>
        s.merged?.includes(child.ref.number) === true
          ? { ref: { repo: child.ref.repo, number: 200 + child.ref.number }, body: `Closes ${refKey(child.ref)}`, headRefOid: H1, mergeCommit: H2, mergedAt: "2026-11-02T00:00:00Z" }
          : null,
      integrationMerges: async () => ({ problems: [] }),
      runCheck: async (t) => {
        judged.push(t.kind === "pr" ? `pr ${refKey(t.pr.ref)}` : `issue ${refKey(t.issue.ref)}`);
        if (s.check === undefined) throw new Error("evidence must not be judged in this scenario");
        return { check: s.check, problems: [] };
      },
      ...(s.queueMode !== undefined ? { queueMode: s.queueMode } : {}),
      ...(s.prBehindBy !== undefined ? { prBehindBy: s.prBehindBy } : {}),
    };
    const graph: TallyGraph = {
      root: root.ref,
      rootKey: refKey(root.ref),
      rootTitle: root.title,
      rootState: root.state,
      isTree: root.body.startsWith("树形"),
      transitBranch: TRANSIT,
      repos: [repo],
      plannedRepos: [repo],
      nodes: [],
      integrationNode: null,
      lintErrors: [],
    };
    return { graph, deps, judged };
  };

  const assess = async (s: Scenario) => {
    const fixture = setup(s);
    return { res: await assessTransit(fixture.graph, fixture.deps), judged: fixture.judged };
  };

  const appPr: Ref = { repo, number: 90 };

  test("a root and every open sub-issue must be merged into the transit branch first; closed sub-issues and the acceptance issue are not deliveries", async () => {
    const unmergedRoot = await assess({ root: issueData(7, { body: NO_CODE }), merged: [], pr: GREEN });
    expect(unmergedRoot.res).toEqual({ kind: "waiting_items", unmerged: ["acme/app#7"] });

    const unmergedFix = await assess({
      root: issueData(7, { body: NO_CODE }),
      subs: [sub(8), sub(9, { state: "CLOSED" })],
      merged: [7],
      pr: GREEN,
    });
    expect(unmergedFix.res).toEqual({ kind: "waiting_items", unmerged: ["acme/app#8"] });

    const tree = await assess({
      root: issueData(7, { body: TREE_ROOT }),
      subs: [sub(8), sub(9, { body: ACCEPTANCE })],
      merged: [],
      pr: GREEN,
    });
    expect(tree.res).toEqual({ kind: "waiting_items", unmerged: ["acme/app#8"] });
    expect(tree.judged).toEqual([]);
  });

  test("a root whose items are all merged but have no transit PR yet needs one opened", async () => {
    const { res } = await assess({ root: issueData(7, { body: NO_CODE }), merged: [7], pr: null });
    expect(res).toEqual({ kind: "needs_transit_prs", missingRepos: [repo] });
  });

  test("a failing check on the transit PR is ci_failed with the failing head, and evidence is not judged while CI is red", async () => {
    const { res, judged } = await assess({
      root: issueData(7, { body: STANDARD }),
      merged: [7],
      check: checkOf(outcomeOf(STANDARD), proofsFor(outcomeOf(STANDARD)).linked),
      pr: {
        checks: [
          { name: "check", state: "failure" },
          { name: "lint", state: "pending" },
          { name: "evidence/pack", state: "failure" },
        ],
      },
    });
    expect(res).toEqual({
      kind: "ci_failed",
      head: `acme/app@${H1}`,
      failedChecks: ["check"],
      prs: [appPr],
      openPrHeads: `acme/app@${H1}`,
    });
    expect(judged).toEqual([]);
  });

  test("ci_failed lists every failing transit PR head sorted, whatever order the repos are visited in", async () => {
    const appSub = sub(8, { body: issueText(true) });
    const lib: IssueData = { ...issueData(22, { body: issueText(true, "acme/lib"), parent: ref }), ref: { repo: libRepo, number: 22 } };
    const multiAcceptance = [
      "类型：总体验收",
      SESSION,
      "## 目标",
      "x",
      "## 组合对象",
      "- acme/app#8",
      "- acme/lib#22",
      "## 影响范围",
      "- gui",
      "## 预期结果",
      "- 结果 1 [新]；经由 acme/app#8 acme/lib#22：提交后可读",
      "## 依赖关系",
      "- Depends on: acme/app#8, acme/lib#22",
    ].join("\n");
    const { res } = await assess({
      root: issueData(7, { body: TREE_ROOT }),
      subs: [appSub, lib, sub(9, { body: multiAcceptance })],
      merged: [8, 22],
      pr: { checks: [{ name: "test", state: "failure" }] },
      libPr: { checks: [{ name: "test", state: "failure" }, { name: "lint", state: "failure" }] },
    });
    expect(res.kind).toBe("ci_failed");
    if (res.kind !== "ci_failed") return;
    expect(res.head).toBe(`acme/app@${H1},acme/lib@${HL}`);
    expect(res.failedChecks).toEqual(["test", "lint"]);
    expect(res.prs).toHaveLength(2);
  });

  test("pending checks wait, and a pending check never hides evidence work only once CI is green", async () => {
    const { res, judged } = await assess({
      root: issueData(7, { body: NO_CODE }),
      merged: [7],
      pr: { checks: [{ name: "check", state: "pending" }, { name: "evidence/pack", state: "failure" }] },
    });
    expect(res.kind).toBe("waiting_ci");
    if (res.kind === "waiting_ci") expect(res.reasons.join("\n")).toContain("check");
    expect(judged).toEqual([]);
  });

  test("a standard root whose pack on the transit PR was taken for another patch needs it published again, judged once on the transit PR", async () => {
    const outcome = outcomeOf(STANDARD);
    const current = checkOf(outcome, proofsFor(outcome).linked);
    const taken = checkOf(outcome, proofsFor(outcome).linked, { patch: P1, heads: [{ repo, head: H1, patchId: P1 }] });
    const { res, judged } = await assess({
      root: issueData(7, { body: STANDARD }),
      merged: [7],
      check: current,
      pr: { ...GREEN, comments: [packComment(5, taken)] },
    });
    expect(res).toMatchObject({ kind: "needs_evidence_publish", target: appPr });
    expect(judged).toEqual(["pr acme/app#90"]);

    const none = await assess({ root: issueData(7, { body: STANDARD }), merged: [7], check: current, pr: GREEN });
    expect(none.res).toMatchObject({ kind: "needs_evidence_publish", target: appPr });
  });

  test("a standard root with stale or missing records needs evidence on the transit PR: replayable when a stale run can be replayed", async () => {
    const outcome = outcomeOf(STANDARD);
    const proofs = proofsFor(outcome);
    const replayable = await assess({
      root: issueData(7, { body: STANDARD }),
      merged: [7],
      check: checkOf(outcome, proofs.replayable, { complete: false, reasons: ["stale"] }),
      pr: GREEN,
    });
    expect(replayable.res).toMatchObject({ kind: "evidence_replayable", target: appPr, runnableCount: 1, manualCount: 0 });

    const missing = await assess({
      root: issueData(7, { body: STANDARD }),
      merged: [7],
      check: checkOf(outcome, proofs.missing, { complete: false, reasons: ["no record"], nextActions: ["ghc ev run"] }),
      pr: GREEN,
    });
    expect(missing.res).toMatchObject({ kind: "needs_evidence", target: appPr, reasons: ["no record"], nextActions: ["ghc ev run"] });
  });

  test("a standard root is ready once a reviewed pack covers the current patch", async () => {
    const outcome = outcomeOf(STANDARD);
    const proofs = proofsFor(outcome);
    const ready = { kind: "ready_to_land", treePrs: [{ repo, pr: appPr }], repos: [repo], openPrHeads: `acme/app@${H1}` } as const;

    const current = checkOf(outcome, proofs.linked);
    const pack = packComment(5, current);
    const covered = await assess({
      root: issueData(7, { body: STANDARD }),
      merged: [7],
      check: current,
      pr: { ...GREEN, comments: [pack, evidenceVerdict(6, pack, "pass")] },
    });
    expect(covered.res).toEqual(ready);
  });

  test("a covering pack on the transit PR lands only after an evidence review PASS bound to that very pack", async () => {
    const outcome = outcomeOf(STANDARD);
    const current = checkOf(outcome, proofsFor(outcome).linked);
    const older = packComment(5, current);
    const latest = packComment(7, current);
    const review = (comments: readonly Comment[]) =>
      assess({ root: issueData(7, { body: STANDARD }), merged: [7], check: current, pr: { ...GREEN, comments } });

    const unreviewed = await review([latest]);
    expect(unreviewed.res).toEqual({ kind: "needs_evidence_review", target: appPr, packUrl: latest.url, openPrHeads: `acme/app@${H1}` });

    const passOnOlderPack = await review([older, evidenceVerdict(6, older, "pass"), latest]);
    expect(passOnOlderPack.res).toMatchObject({ kind: "needs_evidence_review", packUrl: latest.url });

    const failThenPass = await review([latest, evidenceVerdict(8, latest, "fail", "结果 1 的输出是 echo 打印的字面量"), evidenceVerdict(9, latest, "pass")]);
    expect(failThenPass.res.kind).toBe("ready_to_land");
  });

  test("an evidence review FAIL returns to collection with its findings until the records change, then asks for a new pack", async () => {
    const outcome = outcomeOf(STANDARD);
    const proofs = proofsFor(outcome);
    const reviewed = checkOf(outcome, proofs.linked);
    const pack = packComment(5, reviewed);
    const fail = evidenceVerdict(6, pack, "fail", "结果 1：输出不是经真实入口观察的读数");
    const withFail = (check: CheckResult) =>
      assess({ root: issueData(7, { body: STANDARD }), merged: [7], check, pr: { ...GREEN, comments: [pack, fail] } });

    const unchanged = await withFail(reviewed);
    expect(unchanged.res).toMatchObject({
      kind: "evidence_review_failed",
      target: appPr,
      packUrl: pack.url,
      verdictUrl: fail.url,
      findings: "结果 1：输出不是经真实入口观察的读数",
    });

    const republish = await withFail(checkOf(outcome, proofs.retaken));
    expect(republish.res).toMatchObject({ kind: "needs_evidence_publish", target: appPr });

    const incomplete = await withFail(checkOf(outcome, proofs.missing, { complete: false, reasons: ["no record"] }));
    expect(incomplete.res).toMatchObject({ kind: "needs_evidence", target: appPr });
  });

  test("a no-code root is ready as soon as CI is green and never has evidence judged", async () => {
    const { res, judged } = await assess({ root: issueData(7, { body: NO_CODE }), merged: [7], pr: GREEN });
    expect(res).toEqual({ kind: "ready_to_land", treePrs: [{ repo, pr: appPr }], repos: [repo], openPrHeads: `acme/app@${H1}` });
    expect(judged).toEqual([]);
  });

  test("a transit PR GitHub is still computing waits, and one with a merge conflict returns needs_conflict_resolution", async () => {
    const computing = await assess({ root: issueData(7, { body: NO_CODE }), merged: [7], pr: { ...GREEN, mergeable: "UNKNOWN" } });
    expect(computing.res.kind).toBe("waiting_ci");

    const conflicting = await assess({ root: issueData(7, { body: NO_CODE }), merged: [7], pr: { ...GREEN, mergeable: "CONFLICTING" } });
    expect(conflicting.res.kind).toBe("needs_conflict_resolution");
    if (conflicting.res.kind === "needs_conflict_resolution") {
      expect(conflicting.res.conflicts).toHaveLength(1);
      expect(conflicting.res.conflicts[0]?.pr).toEqual(appPr);
      expect(conflicting.res.conflicts[0]?.baseBranch).toBe("main");
      expect(conflicting.res.conflicts[0]?.headRefName).toBe(TRANSIT);
    }
  });

  test("a root and all its sub-issues closed is closed without reading any PR", async () => {
    const { res } = await assess({ root: issueData(7, { body: NO_CODE, state: "CLOSED" }), subs: [sub(8, { state: "CLOSED" })], pr: null });
    expect(res).toEqual({ kind: "closed" });
  });

  test("a tree takes its evidence on the acceptance issue, and a current published pack there needs no judgement", async () => {
    const outcome = outcomeOf(ACCEPTANCE, true);
    const proofs = proofsFor(outcome);
    const treeRoot = issueData(7, { body: TREE_ROOT });
    const acceptance = (comments: readonly Comment[] = []) => sub(9, { body: ACCEPTANCE, comments });
    const target: Ref = { repo, number: 9 };

    const unpublished = await assess({
      root: treeRoot,
      subs: [sub(8), acceptance()],
      merged: [8],
      check: checkOf(outcome, proofs.linked, { modeKind: "integration", heads: [{ repo, head: TIP, patchId: P2 }] }),
      pr: GREEN,
    });
    expect(unpublished.res).toMatchObject({ kind: "needs_evidence_publish", target });
    expect(unpublished.judged).toEqual(["issue acme/app#9"]);

    const incomplete = await assess({
      root: treeRoot,
      subs: [sub(8), acceptance()],
      merged: [8],
      check: checkOf(outcome, proofs.missing, { modeKind: "integration", complete: false, reasons: ["no record"] }),
      pr: GREEN,
    });
    expect(incomplete.res).toMatchObject({ kind: "needs_evidence", target });

    const taken = checkOf(outcome, proofs.linked, { modeKind: "integration", heads: [{ repo, head: TIP, patchId: P2 }] });
    const pack = packComment(3, taken);
    const unreviewed = await assess({ root: treeRoot, subs: [sub(8), acceptance([pack])], merged: [8], pr: GREEN });
    expect(unreviewed.res).toEqual({ kind: "needs_evidence_review", target, packUrl: pack.url, openPrHeads: `acme/app@${H1}` });
    expect(unreviewed.judged).toEqual([]);

    const published = await assess({
      root: treeRoot,
      subs: [sub(8), acceptance([pack, evidenceVerdict(4, pack, "pass")])],
      merged: [8],
      pr: GREEN,
    });
    expect(published.res).toEqual({
      kind: "ready_to_land",
      treePrs: [{ repo, pr: appPr }],
      repos: [repo],
      openPrHeads: `acme/app@${H1}`,
    });
    expect(published.judged).toEqual([]);
  });

  test("a tree whose published pack predates a fix merged later returns to evidence collection on the acceptance issue instead of blocking", async () => {
    const outcome = outcomeOf(ACCEPTANCE, true);
    const proofs = proofsFor(outcome);
    const target: Ref = { repo, number: 9 };
    const tipPatch: PatchIds = { patchId: P1, patchIdU0: U1 };
    const oldPack = packComment(3, checkOf(outcome, proofs.linked, { modeKind: "integration", heads: [{ repo, head: H2, patchId: P2 }] }));
    const afterFix = (check: CheckResult) =>
      assess({
        root: issueData(7, { body: TREE_ROOT }),
        subs: [sub(8), sub(10), sub(9, { body: ACCEPTANCE, comments: [oldPack] })],
        merged: [8, 10],
        check,
        tipPatch,
        pr: GREEN,
      });

    const oldRecords = await afterFix(checkOf(outcome, proofs.linked, { modeKind: "integration", heads: [{ repo, head: H2, patchId: P2 }] }));
    expect(oldRecords.res).toMatchObject({ kind: "needs_evidence", target });
    if (oldRecords.res.kind === "needs_evidence") {
      expect(oldRecords.res.reasons.join("\n")).toContain("当前补丁不等");
      expect(oldRecords.res.nextActions.join("\n")).toContain("ghc ev publish acme/app#9");
    }
    expect(oldRecords.judged).toEqual(["issue acme/app#9"]);

    const retaken = await afterFix(checkOf(outcome, proofs.linked, { modeKind: "integration", heads: [{ repo, head: TIP, patchId: P1 }] }));
    expect(retaken.res).toMatchObject({ kind: "needs_evidence_publish", target });

    const stale = await afterFix(checkOf(outcome, proofs.replayable, { modeKind: "integration", complete: false, reasons: ["stale"] }));
    expect(stale.res).toMatchObject({ kind: "evidence_replayable", target, runnableCount: 1 });
  });

  test("a published pack taken on another head of the transit branch still covers it when the patch is the same", async () => {
    const outcome = outcomeOf(ACCEPTANCE, true);
    const proofs = proofsFor(outcome);
    const taken = checkOf(outcome, proofs.linked, { modeKind: "integration", heads: [{ repo, head: H2, patchId: P1 }] });
    const pack = packComment(3, taken);
    const { res, judged } = await assess({
      root: issueData(7, { body: TREE_ROOT }),
      subs: [sub(8), sub(9, { body: ACCEPTANCE, comments: [pack, evidenceVerdict(4, pack, "pass")] })],
      merged: [8],
      tipPatch: { patchId: P1, patchIdU0: U1 },
      pr: GREEN,
    });
    expect(res).toEqual({
      kind: "ready_to_land",
      treePrs: [{ repo, pr: appPr }],
      repos: [repo],
      openPrHeads: `acme/app@${H1}`,
    });
    expect(judged).toEqual([]);
  });

  test("prMergeQueueState classifies native queue, label queue, evicted, and idle states", () => {
    expect(prMergeQueueState(dummyPr([]))).toEqual({ kind: "idle" });
    expect(prMergeQueueState({ ...dummyPr([]), isInMergeQueue: true, mergeQueueEntryState: "AWAITING_CHECKS" })).toEqual({
      kind: "in_queue",
      mode: "native",
      state: "AWAITING_CHECKS",
    });
    expect(prMergeQueueState({ ...dummyPr([]), labels: [MERGE_QUEUE_LABELS.ready] })).toEqual({
      kind: "in_queue",
      mode: "label",
      state: "ready",
    });
    expect(prMergeQueueState({ ...dummyPr([]), labels: [MERGE_QUEUE_LABELS.ready, MERGE_QUEUE_LABELS.processing] })).toEqual({
      kind: "in_queue",
      mode: "label",
      state: "processing",
    });
    expect(
      prMergeQueueState({
        ...dummyPr([comment(1, "Rebase conflict on main")]),
        labels: [MERGE_QUEUE_LABELS.actionRequired],
      }),
    ).toEqual({
      kind: "evicted",
      detail: "Rebase conflict on main",
      reason: null,
      attemptsAtHead: 1,
    });
  });

  test("an open transit PR in native or label merge queue returns waiting_merge_queue immediately before CI or evidence checks", async () => {
    const native = await assess({
      root: issueData(7, { body: STANDARD }),
      merged: [7],
      pr: {
        isInMergeQueue: true,
        mergeQueueEntryState: "QUEUED",
        checks: [{ name: "test", state: "failure" }],
      },
    });
    expect(native.res).toEqual({
      kind: "waiting_merge_queue",
      prs: [{ pr: appPr, mode: "native", state: "QUEUED" }],
      openPrHeads: `acme/app@${H1}`,
    });
    expect(native.judged).toEqual([]);

    const labelReady = await assess({
      root: issueData(7, { body: STANDARD }),
      merged: [7],
      pr: {
        labels: [MERGE_QUEUE_LABELS.ready],
        checks: [{ name: "test", state: "pending" }],
      },
    });
    expect(labelReady.res).toEqual({
      kind: "waiting_merge_queue",
      prs: [{ pr: appPr, mode: "label", state: "ready" }],
      openPrHeads: `acme/app@${H1}`,
    });
    expect(labelReady.judged).toEqual([]);

    const labelProcessing = await assess({
      root: issueData(7, { body: STANDARD }),
      merged: [7],
      pr: {
        labels: [MERGE_QUEUE_LABELS.processing],
        ...GREEN,
      },
    });
    expect(labelProcessing.res).toEqual({
      kind: "waiting_merge_queue",
      prs: [{ pr: appPr, mode: "label", state: "processing" }],
      openPrHeads: `acme/app@${H1}`,
    });
    expect(labelProcessing.judged).toEqual([]);
  });

  test("an evicted transit PR hits the top-priority unrecoverable fuse or re-acquires the lock on recoverable eviction", async () => {
    const labelQueue = async () => "label" as const;

    const evictedUnknownReason = await assess({
      root: issueData(7, { body: NO_CODE }),
      merged: [7],
      queueMode: labelQueue,
      pr: {
        labels: [MERGE_QUEUE_LABELS.actionRequired],
        checks: [{ name: "test", state: "failure" }],
        comments: [comment(1, "CI failed after queue rebase")],
      },
    });
    expect(evictedUnknownReason.res.kind).toBe("blocked");
    if (evictedUnknownReason.res.kind === "blocked") {
      expect(evictedUnknownReason.res.problems[0]?.message).toContain("CI failed after queue rebase");
    }

    const evictedConflictLabel = await assess({
      root: issueData(7, { body: NO_CODE }),
      merged: [7],
      queueMode: labelQueue,
      pr: {
        labels: [MERGE_QUEUE_LABELS.actionRequired],
        mergeable: "CONFLICTING",
        ...GREEN,
        comments: [comment(2, `<!-- merge-queue:evicted head=${H1} reason=conflict -->\nConflict with main`)],
      },
    });
    expect(evictedConflictLabel.res).toEqual({
      kind: "needs_queue_begin",
      prs: [appPr],
      openPrHeads: `acme/app@${H1}`,
    });

    const evictedGreen = await assess({
      root: issueData(7, { body: NO_CODE }),
      merged: [7],
      pr: {
        labels: [MERGE_QUEUE_LABELS.actionRequired],
        ...GREEN,
        comments: [comment(3, "Required status check missing")],
      },
    });
    expect(evictedGreen.res.kind).toBe("blocked");
    if (evictedGreen.res.kind === "blocked") {
      expect(evictedGreen.res.problems[0]?.message).toContain("Required status check missing");
    }
  });

  test("eviction and conflict markers match current HEAD, while a new HEAD supersedes stale action-required into idle", async () => {
    const markerForH1 = `<!-- merge-queue:evicted head=${H1} reason=checks_failed -->\nCI failed after rebase`;
    expect(
      prMergeQueueState({
        ...dummyPr([comment(1, markerForH1)]),
        headRefOid: H1,
        labels: [MERGE_QUEUE_LABELS.actionRequired],
      }),
    ).toEqual({
      kind: "evicted",
      detail: "CI failed after rebase",
      reason: "checks_failed",
      attemptsAtHead: 1,
    });

    expect(
      prMergeQueueState({
        ...dummyPr([comment(1, markerForH1)]),
        headRefOid: H2,
        labels: [MERGE_QUEUE_LABELS.actionRequired],
      }),
    ).toEqual({ kind: "idle" });

    const conflictMarkerH1 = `<!-- merge-queue:conflict head=${H1} -->\nRebase onto main conflicted`;
    expect(
      prMergeQueueState({
        ...dummyPr([comment(1, conflictMarkerH1)]),
        headRefOid: H1,
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.actionRequired],
      }),
    ).toEqual({
      kind: "evicted",
      detail: "Rebase onto main conflicted",
      reason: "conflict",
      attemptsAtHead: 1,
    });

    expect(
      prMergeQueueState({
        ...dummyPr([comment(1, conflictMarkerH1)]),
        headRefOid: H2,
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.actionRequired],
      }),
    ).toEqual({ kind: "idle" });

    expect(
      prMergeQueueState({
        ...dummyPr([
          comment(1, `<!-- merge-queue:evicted head=${H1} reason=checks_failed -->\nold`),
          comment(2, `<!-- merge-queue:evicted head=${H2} reason=conflict -->\nnew conflict`),
        ]),
        headRefOid: H2,
        labels: [MERGE_QUEUE_LABELS.actionRequired],
      }),
    ).toEqual({
      kind: "evicted",
      detail: "new conflict",
      reason: "conflict",
      attemptsAtHead: 1,
    });

    const sameHeadBlocked = await assess({
      root: issueData(7, { body: NO_CODE }),
      merged: [7],
      pr: {
        headRefOid: H1,
        labels: [MERGE_QUEUE_LABELS.actionRequired],
        ...GREEN,
        comments: [comment(1, markerForH1)],
      },
    });
    expect(sameHeadBlocked.res.kind).toBe("blocked");

    const supersededReady = await assess({
      root: issueData(7, { body: NO_CODE }),
      merged: [7],
      pr: {
        headRefOid: H2,
        labels: [MERGE_QUEUE_LABELS.actionRequired],
        ...GREEN,
        comments: [comment(1, markerForH1)],
      },
    });
    expect(supersededReady.res).toEqual({
      kind: "ready_to_land",
      treePrs: [{ repo, pr: appPr }],
      repos: [repo],
      openPrHeads: `acme/app@${H2}`,
    });
  });

  test("recoverable label-queue evictions re-enter via needs_queue_begin up to the per-HEAD limit, while non-recoverable or repeated evictions block", async () => {
    const labelQueue = async () => "label" as const;

    for (const reason of ["conflict", "stale-transaction", "checks_failed", "patch_changed", "checks_cancelled"] as const) {
      const recovered = await assess({
        root: issueData(7, { body: NO_CODE }),
        merged: [7],
        queueMode: labelQueue,
        pr: {
          headRefOid: H1,
          labels: [GHC_LABEL, MERGE_QUEUE_LABELS.actionRequired],
          ...GREEN,
          comments: [comment(1, `<!-- merge-queue:evicted head=${H1} reason=${reason} -->\nevicted: ${reason}`)],
        },
      });
      expect(recovered.res).toEqual({ kind: "needs_queue_begin", prs: [appPr], openPrHeads: `acme/app@${H1}` });
    }

    const repeated = await assess({
      root: issueData(7, { body: NO_CODE }),
      merged: [7],
      queueMode: labelQueue,
      pr: {
        headRefOid: H1,
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.actionRequired],
        ...GREEN,
        comments: [
          comment(1, `<!-- merge-queue:evicted head=${H1} reason=stale-transaction -->\nfirst`),
          comment(2, `<!-- merge-queue:evicted head=${H1} reason=stale-transaction -->\nsecond`),
          comment(3, `<!-- merge-queue:evicted head=${H1} reason=stale-transaction -->\nthird`),
        ],
      },
    });
    expect(repeated.res.kind).toBe("blocked");
    if (repeated.res.kind === "blocked") {
      expect(repeated.res.problems[0]?.message).toContain("同 HEAD 已连续移出 3 次");
    }

    const forkEvicted = await assess({
      root: issueData(7, { body: NO_CODE }),
      merged: [7],
      queueMode: labelQueue,
      pr: {
        headRefOid: H1,
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.actionRequired],
        ...GREEN,
        comments: [comment(1, `<!-- merge-queue:evicted head=${H1} reason=fork_pr -->\nfork PR`)],
      },
    });
    expect(forkEvicted.res.kind).toBe("blocked");
  });

  test("prMergeQueueState classifies preparing transaction states: queued_for_turn, transaction_active clean and conflicting, and conflict marker head superseding", () => {
    expect(
      prMergeQueueState({
        ...dummyPr([]),
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready],
      }),
    ).toEqual({ kind: "queued_for_turn", mode: "label" });

    expect(
      prMergeQueueState({
        ...dummyPr([]),
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing],
      }),
    ).toEqual({ kind: "idle" });

    expect(
      prMergeQueueState({
        ...dummyPr([]),
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
        mergeable: "MERGEABLE",
      }),
    ).toEqual({ kind: "transaction_active", mode: "label", conflict: null, rebasing: false, unsettledCache: false });

    expect(
      prMergeQueueState({
        ...dummyPr([]),
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
        mergeable: "CONFLICTING",
      }),
    ).toEqual({
      kind: "transaction_active",
      mode: "label",
      conflict: "acme/app#12 在 merge queue 事务中与目标分支存在合并冲突",
      rebasing: false,
      unsettledCache: false,
    });

    expect(
      prMergeQueueState(
        {
          ...dummyPr([]),
          labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
          mergeable: "CONFLICTING",
          mergeStateStatus: "DIRTY",
        },
        0,
      ),
    ).toEqual({
      kind: "transaction_active",
      mode: "label",
      conflict: null,
      rebasing: false,
      unsettledCache: true,
    });

    expect(
      prMergeQueueState(
        {
          ...dummyPr([]),
          labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
          mergeable: "MERGEABLE",
          mergeStateStatus: "BEHIND",
        },
        2,
      ),
    ).toEqual({
      kind: "transaction_active",
      mode: "label",
      conflict: null,
      rebasing: true,
      unsettledCache: false,
    });

    const conflictMarkerH1 = `<!-- merge-queue:conflict head=${H1} -->\nAuto-rebase conflict on src/a.ts`;
    expect(
      prMergeQueueState(
        {
          ...dummyPr([comment(1, conflictMarkerH1)]),
          headRefOid: H1,
          labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
          mergeable: "MERGEABLE",
        },
        1,
      ),
    ).toEqual({
      kind: "transaction_active",
      mode: "label",
      conflict: "Auto-rebase conflict on src/a.ts",
      rebasing: false,
      unsettledCache: false,
    });

    expect(
      prMergeQueueState(
        {
          ...dummyPr([comment(1, conflictMarkerH1)]),
          headRefOid: H2,
          labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
          mergeable: "MERGEABLE",
        },
        0,
      ),
    ).toEqual({
      kind: "transaction_active",
      mode: "label",
      conflict: null,
      rebasing: false,
      unsettledCache: false,
    });

    expect(
      prMergeQueueState({
        ...dummyPr([comment(1, `<!-- merge-queue:evicted head=${H1} reason=checks_failed -->\nold`)]),
        headRefOid: H2,
        labels: [MERGE_QUEUE_LABELS.actionRequired, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
        mergeable: "MERGEABLE",
      }),
    ).toEqual({
      kind: "transaction_active",
      mode: "label",
      conflict: null,
      rebasing: false,
      unsettledCache: false,
    });
  });

  test("assessTransit handles transactional label queue: queued_for_turn waits, idle triggers needs_queue_begin, active conflict fixes inside lock, and clean active runs CI/evidence/ready_to_land", async () => {
    const labelQueue = async () => "label" as const;

    const queued = await assess({
      root: issueData(7, { body: STANDARD }),
      merged: [7],
      queueMode: labelQueue,
      pr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready],
        checks: [{ name: "test", state: "failure" }],
      },
    });
    expect(queued.res).toEqual({
      kind: "waiting_merge_queue",
      prs: [{ pr: appPr, mode: "label", state: "queued_for_turn" }],
      openPrHeads: `acme/app@${H1}`,
    });
    expect(queued.judged).toEqual([]);

    const idleNeedsBegin = await assess({
      root: issueData(7, { body: NO_CODE }),
      merged: [7],
      queueMode: labelQueue,
      pr: { labels: [GHC_LABEL], ...GREEN },
    });
    expect(idleNeedsBegin.res).toEqual({
      kind: "needs_queue_begin",
      prs: [appPr],
      openPrHeads: `acme/app@${H1}`,
    });

    const directIdleReady = await assess({
      root: issueData(7, { body: NO_CODE }),
      merged: [7],
      queueMode: async () => "direct",
      pr: { labels: [GHC_LABEL], ...GREEN },
    });
    expect(directIdleReady.res).toEqual({
      kind: "ready_to_land",
      treePrs: [{ repo, pr: appPr }],
      repos: [repo],
      openPrHeads: `acme/app@${H1}`,
    });

    const activeConflict = await assess({
      root: issueData(7, { body: STANDARD }),
      merged: [7],
      queueMode: labelQueue,
      prBehindBy: async () => 1,
      pr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
        mergeable: "CONFLICTING",
        checks: [{ name: "test", state: "failure" }],
        comments: [comment(1, `<!-- merge-queue:conflict head=${H1} -->\nConflict in src/app.ts`)],
      },
    });
    expect(activeConflict.res.kind).toBe("needs_conflict_resolution");
    if (activeConflict.res.kind === "needs_conflict_resolution") {
      expect(activeConflict.res.conflicts[0]?.detail).toContain("Conflict in src/app.ts");
      expect("releaseQueuePrs" in activeConflict.res).toBe(false);
    }
    expect(activeConflict.judged).toEqual([]);

    const activeCiFail = await assess({
      root: issueData(7, { body: STANDARD }),
      merged: [7],
      queueMode: labelQueue,
      prBehindBy: async () => 0,
      pr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
        checks: [{ name: "test", state: "failure" }],
      },
    });
    expect(activeCiFail.res).toEqual({
      kind: "ci_failed",
      head: `acme/app@${H1}`,
      failedChecks: ["test"],
      prs: [appPr],
      openPrHeads: `acme/app@${H1}`,
    });

    const outcome = outcomeOf(STANDARD);
    const activeNeedsEvidence = await assess({
      root: issueData(7, { body: STANDARD }),
      merged: [7],
      queueMode: labelQueue,
      prBehindBy: async () => 0,
      check: checkOf(outcome, proofsFor(outcome).missing, { complete: false, reasons: ["no record"], nextActions: ["ghc ev run"] }),
      pr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
        ...GREEN,
      },
    });
    expect(activeNeedsEvidence.res).toMatchObject({ kind: "needs_evidence", target: appPr });

    const activeReady = await assess({
      root: issueData(7, { body: NO_CODE }),
      merged: [7],
      queueMode: labelQueue,
      prBehindBy: async () => 0,
      pr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
        ...GREEN,
      },
    });
    expect(activeReady.res).toEqual({
      kind: "ready_to_land",
      treePrs: [{ repo, pr: appPr }],
      repos: [repo],
      openPrHeads: `acme/app@${H1}`,
    });
  });

  test("beginTransitTransaction ensures preparing once per repo, clears action-required, and atomically applies preparing and ready", async () => {
    const ensured: { repo: Repo; name: string }[] = [];
    const removed: { ref: Ref; label: string }[] = [];
    const added: { ref: Ref; labels: readonly string[] }[] = [];
    await beginTransitTransaction(
      [
        { repo, number: 90 },
        { repo, number: 91 },
        { repo: libRepo, number: 12 },
      ],
      {
        ensureLabel: async (r, name) => {
          ensured.push({ repo: r, name });
        },
        removeLabel: async (r, label) => {
          removed.push({ ref: r, label });
        },
        addLabels: async (r, labels) => {
          added.push({ ref: r, labels });
        },
      },
    );
    expect(ensured).toEqual([
      { repo, name: MERGE_QUEUE_LABELS.preparing },
      { repo: libRepo, name: MERGE_QUEUE_LABELS.preparing },
    ]);
    expect(removed).toEqual([
      { ref: { repo, number: 90 }, label: MERGE_QUEUE_LABELS.actionRequired },
      { ref: { repo, number: 91 }, label: MERGE_QUEUE_LABELS.actionRequired },
      { ref: { repo: libRepo, number: 12 }, label: MERGE_QUEUE_LABELS.actionRequired },
    ]);
    expect(added).toEqual([
      { ref: { repo, number: 90 }, labels: [MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready] },
      { ref: { repo, number: 91 }, labels: [MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready] },
      { ref: { repo: libRepo, number: 12 }, labels: [MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready] },
    ]);
  });

  test("assessTransit enforces strict Ordered 2PL, lock-held conflict fix, behind/settling waits, dynamic rank-inversion release, and commit-phase completion", async () => {
    const labelQueue = async () => "label" as const;
    const libPr: Ref = { repo: libRepo, number: 91 };
    const appSub = sub(8, { body: issueText(true) });
    const lib: IssueData = { ...issueData(22, { body: issueText(true, "acme/lib"), parent: ref }), ref: { repo: libRepo, number: 22 } };
    const multiAcceptanceBody = [
      "类型：总体验收",
      SESSION,
      "## 目标",
      "x",
      "## 组合对象",
      "- acme/app#8",
      "- acme/lib#22",
      "## 影响范围",
      "- cli",
      "## 预期结果",
      "- 结果 1 [新]；经由 acme/app#8 acme/lib#22：提交后可读",
      "## 依赖关系",
      "- Depends on: acme/app#8, acme/lib#22",
    ].join("\n");
    const multiOutcome = outcomeOf(multiAcceptanceBody, true);
    const multiPack = packComment(
      3,
      checkOf(multiOutcome, proofsFor(multiOutcome).linked, {
        modeKind: "integration",
        heads: [
          { repo, head: TIP, patchId: P2 },
          { repo: libRepo, head: TIP, patchId: P2 },
        ],
      }),
    );
    const multiAcceptance = sub(9, { body: multiAcceptanceBody, comments: [multiPack, evidenceVerdict(4, multiPack, "pass")] });
    const multiTree = {
      root: issueData(7, { body: TREE_ROOT }),
      subs: [appSub, lib, multiAcceptance],
      merged: [8, 22],
    };
    const behindCalls: string[] = [];
    const trackBehind =
      (byRepo: Readonly<Record<string, number>>) =>
      async (r: Ref): Promise<number> => {
        behindCalls.push(refKey(r));
        return byRepo[refKey(r)] ?? 0;
      };

    const bothIdle = await assess({
      ...multiTree,
      queueMode: labelQueue,
      prBehindBy: trackBehind({}),
      pr: { labels: [GHC_LABEL], mergeable: "CONFLICTING" },
      libPr: { labels: [GHC_LABEL], mergeable: "CONFLICTING" },
    });
    expect(bothIdle.res).toEqual({
      kind: "needs_queue_begin",
      prs: [appPr],
      openPrHeads: `acme/app@${H1},acme/lib@${HL}`,
    });
    expect(behindCalls).toEqual([]);

    const appQueuedLibIdle = await assess({
      ...multiTree,
      queueMode: labelQueue,
      prBehindBy: trackBehind({}),
      pr: { labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready], mergeable: "CONFLICTING" },
      libPr: { labels: [GHC_LABEL], ...GREEN },
    });
    expect(appQueuedLibIdle.res).toEqual({
      kind: "waiting_merge_queue",
      prs: [{ pr: appPr, mode: "label", state: "queued_for_turn" }],
      openPrHeads: `acme/app@${H1},acme/lib@${HL}`,
    });
    expect(behindCalls).toEqual([]);

    const appBehindRebasing = await assess({
      ...multiTree,
      queueMode: labelQueue,
      prBehindBy: trackBehind({ "acme/app#90": 2 }),
      pr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
        mergeable: "MERGEABLE",
        mergeStateStatus: "BEHIND",
      },
      libPr: { labels: [GHC_LABEL], ...GREEN },
    });
    expect(appBehindRebasing.res).toEqual({
      kind: "waiting_merge_queue",
      prs: [{ pr: appPr, mode: "label", state: "rebasing" }],
      openPrHeads: `acme/app@${H1},acme/lib@${HL}`,
    });
    expect(behindCalls).toEqual(["acme/app#90"]);

    const appStaleDirty = await assess({
      ...multiTree,
      queueMode: labelQueue,
      prBehindBy: trackBehind({ "acme/app#90": 0 }),
      pr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
        mergeable: "CONFLICTING",
        mergeStateStatus: "DIRTY",
      },
      libPr: { labels: [GHC_LABEL], ...GREEN },
    });
    expect(appStaleDirty.res).toEqual({
      kind: "waiting_merge_queue",
      prs: [{ pr: appPr, mode: "label", state: "settling" }],
      openPrHeads: `acme/app@${H1},acme/lib@${HL}`,
    });

    const appActiveConflict = await assess({
      ...multiTree,
      queueMode: labelQueue,
      prBehindBy: trackBehind({ "acme/app#90": 1 }),
      pr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
        mergeable: "MERGEABLE",
        comments: [comment(1, `<!-- merge-queue:conflict head=${H1} -->\nConflict in src/index.ts`)],
      },
      libPr: { labels: [GHC_LABEL], ...GREEN },
    });
    expect(appActiveConflict.res.kind).toBe("needs_conflict_resolution");
    if (appActiveConflict.res.kind === "needs_conflict_resolution") {
      expect(appActiveConflict.res.conflicts).toHaveLength(1);
      expect(refKey(appActiveConflict.res.conflicts[0]!.pr)).toBe("acme/app#90");
      expect(appActiveConflict.res.conflicts[0]?.detail).toContain("Conflict in src/index.ts");
    }

    const rankInversion = await assess({
      ...multiTree,
      queueMode: labelQueue,
      prBehindBy: trackBehind({ "acme/lib#91": 0 }),
      pr: { labels: [GHC_LABEL], ...GREEN },
      libPr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
        mergeable: "MERGEABLE",
        ...GREEN,
      },
    });
    expect(rankInversion.res.kind).toBe("needs_queue_release");
    if (rankInversion.res.kind === "needs_queue_release") {
      expect(rankInversion.res.prs).toEqual([libPr]);
    }

    const lowPreemptedQueuedKeepHigh = await assess({
      ...multiTree,
      queueMode: labelQueue,
      prBehindBy: trackBehind({ "acme/lib#91": 0 }),
      pr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready],
        ...GREEN,
      },
      libPr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
        mergeable: "MERGEABLE",
        ...GREEN,
      },
    });
    expect(lowPreemptedQueuedKeepHigh.res).toEqual({
      kind: "waiting_merge_queue",
      prs: [{ pr: appPr, mode: "label", state: "queued_for_turn" }],
      openPrHeads: `acme/app@${H1},acme/lib@${HL}`,
    });

    const appAlignedLibBegin = await assess({
      ...multiTree,
      queueMode: labelQueue,
      prBehindBy: trackBehind({ "acme/app#90": 0 }),
      pr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        ...GREEN,
      },
      libPr: { labels: [GHC_LABEL], ...GREEN },
    });
    expect(appAlignedLibBegin.res).toEqual({
      kind: "needs_queue_begin",
      prs: [libPr],
      openPrHeads: `acme/app@${H1},acme/lib@${HL}`,
    });

    const commitPhaseRemainingPrep = await assess({
      ...multiTree,
      queueMode: labelQueue,
      prBehindBy: trackBehind({ "acme/lib#91": 0 }),
      pr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.processing],
        mergeable: "MERGEABLE",
        ...GREEN,
      },
      libPr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
        mergeable: "MERGEABLE",
        ...GREEN,
      },
    });
    expect(commitPhaseRemainingPrep.res.kind).toBe("ready_to_land");

    const commitPhaseHighHeldWait = await assess({
      ...multiTree,
      queueMode: labelQueue,
      pr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.actionRequired],
        comments: [comment(2, `<!-- merge-queue:evicted head=${H1} reason=conflict -->\nevicted`)],
      },
      libPr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.processing],
        ...GREEN,
      },
    });
    expect(commitPhaseHighHeldWait.res).toEqual({
      kind: "waiting_merge_queue",
      prs: [{ pr: libPr, mode: "label", state: "processing" }],
      openPrHeads: `acme/app@${H1},acme/lib@${HL}`,
    });

    const commitPhaseAfterHighMerged = await assess({
      ...multiTree,
      mergedRepos: [libRepo],
      queueMode: labelQueue,
      pr: {
        labels: [GHC_LABEL, MERGE_QUEUE_LABELS.actionRequired],
        comments: [comment(2, `<!-- merge-queue:evicted head=${H1} reason=conflict -->\nevicted`)],
      },
    });
    expect(commitPhaseAfterHighMerged.res).toEqual({
      kind: "needs_queue_begin",
      prs: [appPr],
      openPrHeads: `acme/app@${H1}`,
    });
  });

  test("assessTransit runs single-repo bug roots lock-free on label queues, self-heals stale preparing, and routes conflict/patch_changed evictions", async () => {
    const labelQueue = async (): Promise<MergeQueueMode> => "label";
    const outcome = outcomeOf(STANDARD);
    const proofs = proofsFor(outcome);
    const bugRoot = issueData(7, { body: STANDARD, labels: [GHC_LABEL, BUG_LABEL] });

    const needsEvidence = await assess({
      root: bugRoot,
      merged: [7],
      queueMode: labelQueue,
      pr: { labels: [GHC_LABEL, BUG_LABEL], ...GREEN },
      check: checkOf(outcome, proofs.missing, { complete: false, reasons: ["缺少记录"], nextActions: ["ghc ev run"] }),
    });
    expect(needsEvidence.res.kind).toBe("needs_evidence");

    const readyCheck = checkOf(outcome, proofs.linked);
    const readyPack = packComment(5, readyCheck);
    const readyToLand = await assess({
      root: bugRoot,
      merged: [7],
      queueMode: labelQueue,
      pr: { labels: [GHC_LABEL, BUG_LABEL], ...GREEN, comments: [readyPack, evidenceVerdict(6, readyPack, "pass")] },
      check: readyCheck,
    });
    expect(readyToLand.res).toEqual({
      kind: "ready_to_land",
      treePrs: [{ repo, pr: appPr }],
      repos: [repo],
      openPrHeads: `acme/app@${H1}`,
    });

    const submittedInQueue = await assess({
      root: bugRoot,
      merged: [7],
      queueMode: labelQueue,
      pr: { labels: [GHC_LABEL, BUG_LABEL, MERGE_QUEUE_LABELS.ready], ...GREEN },
    });
    expect(submittedInQueue.res).toEqual({
      kind: "waiting_merge_queue",
      prs: [{ pr: appPr, mode: "label", state: "ready" }],
      openPrHeads: `acme/app@${H1}`,
    });

    const stalePreparing = await assess({
      root: bugRoot,
      merged: [7],
      queueMode: labelQueue,
      pr: { labels: [GHC_LABEL, BUG_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready], ...GREEN },
    });
    expect(stalePreparing.res).toEqual({
      kind: "needs_queue_release",
      prs: [appPr],
      reason: "bug 快速通道无需持有 preparing 事务锁，释放残留 preparing 锁后直通验证与快速合入",
      openPrHeads: `acme/app@${H1}`,
    });

    const evictedConflict = await assess({
      root: bugRoot,
      merged: [7],
      queueMode: labelQueue,
      pr: {
        labels: [GHC_LABEL, BUG_LABEL, MERGE_QUEUE_LABELS.actionRequired],
        comments: [comment(1, `<!-- merge-queue:evicted head=${H1} reason=conflict -->\nrebase conflict`)],
        ...GREEN,
      },
    });
    expect(evictedConflict.res.kind).toBe("needs_conflict_resolution");

    const evictedPatchChanged = await assess({
      root: bugRoot,
      merged: [7],
      queueMode: labelQueue,
      pr: {
        labels: [GHC_LABEL, BUG_LABEL, MERGE_QUEUE_LABELS.actionRequired],
        comments: [comment(2, `<!-- merge-queue:evicted head=${H1} reason=patch_changed -->\npatch-id changed`)],
        ...GREEN,
      },
    });
    expect(evictedPatchChanged.res.kind).toBe("needs_conflict_resolution");
    if (evictedPatchChanged.res.kind === "needs_conflict_resolution") {
      expect(evictedPatchChanged.res.conflicts[0]?.detail).toContain("patch_changed");
    }

    const evictedUnrecoverable = await assess({
      root: bugRoot,
      merged: [7],
      queueMode: labelQueue,
      pr: {
        labels: [GHC_LABEL, BUG_LABEL, MERGE_QUEUE_LABELS.actionRequired],
        comments: [comment(3, `<!-- merge-queue:evicted head=${H1} reason=fork_pr -->\nfork pr`)],
        ...GREEN,
      },
    });
    expect(evictedUnrecoverable.res.kind).toBe("blocked");
  });

  test("releaseTransitTransaction removes ready, processing, and preparing labels in safe order for each PR", async () => {
    const removed: { ref: Ref; label: string }[] = [];
    await releaseTransitTransaction(
      [
        { repo, number: 90 },
        { repo: libRepo, number: 91 },
      ],
      {
        removeLabel: async (r, label) => {
          removed.push({ ref: r, label });
        },
      },
    );
    expect(removed).toEqual([
      { ref: { repo, number: 90 }, label: MERGE_QUEUE_LABELS.ready },
      { ref: { repo, number: 90 }, label: MERGE_QUEUE_LABELS.processing },
      { ref: { repo, number: 90 }, label: MERGE_QUEUE_LABELS.preparing },
      { ref: { repo: libRepo, number: 91 }, label: MERGE_QUEUE_LABELS.ready },
      { ref: { repo: libRepo, number: 91 }, label: MERGE_QUEUE_LABELS.processing },
      { ref: { repo: libRepo, number: 91 }, label: MERGE_QUEUE_LABELS.preparing },
    ]);
  });

  test("landingStarted is true only when a repo has a merged transit PR and no open one", async () => {
    const g: TallyGraph = {
      root: ref,
      rootKey: refKey(ref),
      rootTitle: "root",
      rootState: "OPEN",
      isTree: true,
      transitBranch: TRANSIT,
      repos: [repo, libRepo],
      plannedRepos: [repo, libRepo],
      nodes: [],
      integrationNode: null,
      lintErrors: [],
    };
    const started = (app: { open: number; merged: number }, lib: { open: number; merged: number }) =>
      landingStarted(g, {
        prsFrom: async (r, head, state) => {
          expect(head).toBe(TRANSIT);
          return Array.from({ length: (sameRepo(r, repo) ? app : lib)[state] }, (_, i): Ref => ({ repo: r, number: 90 + i }));
        },
      });
    expect(await started({ open: 1, merged: 0 }, { open: 1, merged: 0 })).toBe(false);
    expect(await started({ open: 1, merged: 0 }, { open: 0, merged: 1 })).toBe(true);
    expect(await started({ open: 1, merged: 1 }, { open: 1, merged: 0 })).toBe(false);
    expect(await started({ open: 0, merged: 0 }, { open: 0, merged: 0 })).toBe(false);
  });

  test("renewTransitLeases posts a keepalive only on held PRs that have been quiet for 75 minutes", async () => {
    const g: TallyGraph = {
      root: ref,
      rootKey: refKey(ref),
      rootTitle: "root",
      rootState: "OPEN",
      isTree: true,
      transitBranch: TRANSIT,
      repos: [repo],
      plannedRepos: [repo],
      nodes: [],
      integrationNode: null,
      lintErrors: [],
    };
    const held = [MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing];
    const minutesAgo = (minutes: number): string => new Date(Date.parse("2026-12-16T12:00:00Z") - minutes * 60_000).toISOString();
    const keepalive = (minutes: number): Comment => ({
      id: 1,
      author: "bot",
      body: KEEPALIVE_MARKER,
      createdAt: minutesAgo(minutes),
      url: "https://github.com/acme/app/pull/1#issuecomment-1",
    });
    const cases: Readonly<Record<number, Partial<PrData>>> = {
      1: { labels: held, headCommittedAt: minutesAgo(75), comments: [] },
      2: { labels: held, headCommittedAt: minutesAgo(74), comments: [] },
      3: { labels: held, headCommittedAt: minutesAgo(200), comments: [keepalive(10)] },
      4: { labels: held, headCommittedAt: minutesAgo(200), comments: [keepalive(80)] },
      5: { labels: [MERGE_QUEUE_LABELS.processing], headCommittedAt: minutesAgo(200), comments: [] },
      6: { labels: [MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready], headCommittedAt: minutesAgo(200), comments: [] },
    };
    const posted: number[] = [];
    const renewed = await renewTransitLeases(g, {
      prsFrom: async () => Object.keys(cases).map((number): Ref => ({ repo, number: Number(number) })),
      getPr: async (prRef) => ({ ...cases[prRef.number], ref: prRef }) as PrData,
      now: () => Date.parse("2026-12-16T12:00:00Z"),
      postQueueKeepalive: async (prRef) => {
        posted.push(prRef.number);
      },
    });
    expect(posted).toEqual([1, 4]);
    expect(renewed.map((r) => r.number)).toEqual([1, 4]);
  });

  test("openHeldTransitPrs returns only open transit PRs carrying uncommitted preparing label across graph repos", async () => {
    const libPrCommitted: Ref = { repo: libRepo, number: 91 };
    const libPrQueuedPrep: Ref = { repo: libRepo, number: 95 };
    const appPrIdle: Ref = { repo, number: 92 };
    const appPrMerged: Ref = { repo, number: 93 };
    const appPrActionOnly: Ref = { repo, number: 94 };
    const g: TallyGraph = {
      root: ref,
      rootKey: refKey(ref),
      rootTitle: "root",
      rootState: "OPEN",
      isTree: true,
      transitBranch: TRANSIT,
      repos: [repo, libRepo],
      plannedRepos: [repo, libRepo],
      nodes: [],
      integrationNode: null,
      lintErrors: [],
    };
    const snapshots = new Map<string, { state: "OPEN" | "CLOSED" | "MERGED"; labels: readonly string[] }>([
      [refKey(appPr), { state: "OPEN", labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing] }],
      [refKey(appPrIdle), { state: "OPEN", labels: [GHC_LABEL] }],
      [refKey(appPrMerged), { state: "MERGED", labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing] }],
      [refKey(appPrActionOnly), { state: "OPEN", labels: [GHC_LABEL, MERGE_QUEUE_LABELS.actionRequired] }],
      [refKey(libPrCommitted), { state: "OPEN", labels: [GHC_LABEL, MERGE_QUEUE_LABELS.processing] }],
      [refKey(libPrQueuedPrep), { state: "OPEN", labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready] }],
    ]);
    const queriedStates: string[] = [];
    const held = await openHeldTransitPrs(g, {
      prsFrom: async (r, head, state) => {
        expect(head).toBe(TRANSIT);
        queriedStates.push(state);
        return sameRepo(r, repo) ? [appPr, appPrIdle, appPrMerged, appPrActionOnly, appPr] : [libPrCommitted, libPrQueuedPrep];
      },
      prQueueSnapshot: async (prRef) => {
        const snap = snapshots.get(refKey(prRef));
        if (snap === undefined) throw new Error(`unexpected pr ${refKey(prRef)}`);
        return {
          state: snap.state,
          headRefOid: H1,
          mergeable: "MERGEABLE",
          isInMergeQueue: false,
          mergeQueueState: null,
          labels: snap.labels,
          latestComment: null,
        };
      },
    });
    expect(queriedStates).toEqual(["open", "open"]);
    expect(held).toEqual([appPr, libPrQueuedPrep]);
  });

  test("assessTransit returns needs_transit_pr_sync when an open transit PR is missing a newly attached sub-issue Closes line", async () => {
    const sub21 = sub(21);
    const staleBody = ["Tree acme/app#7", "", "## 摘要", "x", "", "## 关闭", "", "Closes acme/app#7"].join("\n");
    const missing = await assess({
      root: issueData(7, { body: NO_CODE }),
      subs: [sub21],
      merged: [7, 21],
      pr: {
        ...GREEN,
        body: staleBody,
        closingIssues: [ref],
      },
    });
    expect(missing.res).toEqual({
      kind: "needs_transit_pr_sync",
      prs: [{ pr: appPr, missing: [sub21.ref] }],
      openPrHeads: `acme/app@${H1}`,
    });
    expect(missing.judged).toEqual([]);

    const syncedBody = `${staleBody}\nCloses acme/app#21\n`;
    const synced = await assess({
      root: issueData(7, { body: NO_CODE }),
      subs: [sub21],
      merged: [7, 21],
      pr: {
        ...GREEN,
        body: syncedBody,
        closingIssues: [ref, sub21.ref],
      },
    });
    expect(synced.res).toEqual({
      kind: "ready_to_land",
      treePrs: [{ repo, pr: appPr }],
      repos: [repo],
      openPrHeads: `acme/app@${H1}`,
    });
  });

  test("createChildIssue rejects invalid draft offline without calling GitHub, then creates and attaches valid child", async () => {
    let ghCalled = false;
    await expect(
      createChildIssue(
        { parent: ref, repo, title: "Bad child", body: "not a valid ghc child" },
        {
          getIssue: async () => {
            ghCalled = true;
            throw new Error("should not fetch");
          },
          ensureLabel: async () => {
            ghCalled = true;
          },
          createIssue: async () => {
            ghCalled = true;
            throw new Error("should not create");
          },
          attachSubIssue: async () => {
            ghCalled = true;
          },
        },
      ),
    ).rejects.toThrow("child issue 契约检查失败");
    expect(ghCalled).toBe(false);

    const calls: string[] = [];
    const validBody = issueText(true);
    const created = await createChildIssue(
      { parent: ref, repo, title: "Fix lint failure", body: validBody },
      {
        getIssue: async (r) => {
          calls.push(`getIssue:${refKey(r)}`);
          return issueData(r.number, { nodeId: "I_PARENT_7" });
        },
        ensureLabel: async (_r, label) => {
          calls.push(`ensureLabel:${label}`);
        },
        createIssue: async (_r, title, _body, labels) => {
          calls.push(`createIssue:${title}:${labels.join(",")}`);
          return { ref: { repo, number: 91 }, nodeId: "I_CHILD_91", url: "https://github.com/acme/app/issues/91" };
        },
        attachSubIssue: async (parentId, childId) => {
          calls.push(`attachSubIssue:${parentId}->${childId}`);
        },
      },
    );
    expect(calls).toEqual([
      "getIssue:acme/app#7",
      "ensureLabel:ghc",
      "createIssue:Fix lint failure:ghc",
      "attachSubIssue:I_PARENT_7->I_CHILD_91",
    ]);
    expect(created.issue.ref).toEqual({ repo, number: 91 });
    expect(created.issue.parent).toEqual(ref);
    expect(created.issue.labels).toEqual([GHC_LABEL]);
    expect(created.node.key).toBe("acme/app#91");
    expect(created.node.parent).toEqual(ref);
    expect(created.node.targetBase).toBe(TRANSIT);
    expect(created.node.body).toBe(validBody);
  });

  test("createChildIssue enforces repo boundary for single-issue root, body Repo mismatch, dynamic findings, and allows build-time multi-repo tree creation", async () => {
    const rootSingle = issueData(7, { body: issueText(false), nodeId: "I_SINGLE_7" });
    let mutated = false;
    const rejectDeps = (issues: readonly IssueData[]) => ({
      getIssue: async (r: Ref) => {
        const found = issues.find((i) => refKey(i.ref) === refKey(r));
        if (found === undefined) throw new Error(`missing fixture ${refKey(r)}`);
        return found;
      },
      ensureLabel: async () => {
        mutated = true;
      },
      createIssue: async () => {
        mutated = true;
        throw new Error("createIssue must not be called");
      },
      attachSubIssue: async () => {
        mutated = true;
      },
    });

    await expect(
      createChildIssue(
        { parent: ref, repo, title: "Mismatched body repo", body: issueText(true, "acme/lib") },
        rejectDeps([rootSingle]),
      ),
    ).rejects.toThrow("必须与目标仓库");
    expect(mutated).toBe(false);

    await expect(
      createChildIssue(
        {
          parent: ref,
          parentNodeId: "I_SINGLE_7",
          repo: libRepo,
          title: "Cross-repo under single root",
          body: issueText(true, "acme/lib"),
        },
        rejectDeps([rootSingle]),
      ),
    ).rejects.toThrow("单 issue 根");
    expect(mutated).toBe(false);

    const plannedOwnerBody = [
      "角色：owner",
      "场景：工具行为",
      SESSION,
      "## 必须先读",
      "- acme/app#7",
      "## 现场",
      "### 观察 1",
      "- 入口：x",
      "- 看到：`a`",
      "- 本该：b",
      "## 目标",
      "x",
      "## 上下文",
      "- **Repo**: acme/lib",
      "- **Anchors**: lib.ts",
      "## 责任",
      "x",
      "## 预期结果",
      "- 结果 1 [新]：ok",
      "## 范围边界",
      "- **不应残留**: 无",
      "- **不在范围**: 无",
      "## 影响范围",
      "- cli",
      "## 测试形态",
      "集成",
      "## 依赖关系",
      "- Depends on: 无",
    ].join("\n");
    const plannedFollowerBody = [
      "角色：跟随",
      "场景：工具行为",
      SESSION,
      "## 必须先读",
      "- acme/app#7",
      "## 现场",
      "### 观察 1",
      "- 入口：x",
      "- 看到：`a`",
      "- 本该：b",
      "## 目标",
      "x",
      "## 上下文",
      "- **Repo**: acme/other",
      "- **Anchors**: other.ts",
      "## 预期结果",
      "- 结果 1 [新]：ok",
      "## 范围边界",
      "- **不应残留**: 无",
      "- **不在范围**: 无",
      "## 影响范围",
      "- cli",
      "## 测试形态",
      "集成",
      "## 依赖关系",
      "- Depends on: acme/lib#21",
    ].join("\n");
    const plannedMigrationBody = [
      "角色：迁移",
      "场景：工具行为",
      SESSION,
      "## 必须先读",
      "- acme/app#7",
      "## 现场",
      "### 观察 1",
      "- 入口：x",
      "- 看到：`a`",
      "- 本该：b",
      "## 目标",
      "x",
      "## 上下文",
      "- **Repo**: acme/lib",
      "- **Anchors**: mig.ts",
      "## 预期结果",
      "- 结果 1 [新]：ok",
      "## 范围边界",
      "- **不应残留**: 无",
      "- **不在范围**: 无",
      "## 影响范围",
      "- cli",
      "## 测试形态",
      "集成",
    ].join("\n");
    const integBody = [
      "类型：总体验收",
      SESSION,
      "## 目标",
      "x",
      "## 组合对象",
      "- acme/lib#21",
      "## 影响范围",
      "- cli",
      "## 预期结果",
      "- 结果 1 [新]；经由 acme/lib#21：ok",
      "## 依赖关系",
      "- Depends on: acme/lib#21",
    ].join("\n");

    const ownerInLib: IssueData = {
      ...issueData(21, { body: plannedOwnerBody, parent: ref }),
      ref: { repo: libRepo, number: 21 },
    };
    const rootCauseTree = issueData(7, {
      body: "树形：根因扩散\n",
      nodeId: "I_TREE_7",
      subIssues: [{ ref: ownerInLib.ref, state: "OPEN", title: ownerInLib.title }],
    });

    await expect(
      createChildIssue(
        {
          parent: ref,
          parentNodeId: "I_TREE_7",
          repo: otherRepo,
          title: "Out-of-plan dynamic finding",
          body: issueText(true, "acme/other"),
        },
        rejectDeps([rootCauseTree, ownerInLib]),
      ),
    ).rejects.toThrow("禁止挂入本树");
    expect(mutated).toBe(false);

    const allowDeps = (issues: readonly IssueData[]) => {
      const created: string[] = [];
      let nextNum = 50;
      return {
        created,
        deps: {
          getIssue: async (r: Ref) => {
            const found = issues.find((i) => refKey(i.ref) === refKey(r));
            if (found === undefined) throw new Error(`missing fixture ${refKey(r)}`);
            return found;
          },
          ensureLabel: async () => {},
          createIssue: async (r: Repo, title: string) => {
            nextNum += 1;
            created.push(`${r.owner}/${r.name}:${title}`);
            return { ref: { repo: r, number: nextNum }, nodeId: `I_${nextNum}`, url: `https://github.com/${r.owner}/${r.name}/issues/${nextNum}` };
          },
          attachSubIssue: async () => {},
        },
      };
    };

    const inPlanRun = allowDeps([rootCauseTree, ownerInLib]);
    await createChildIssue(
      { parent: ref, repo: libRepo, title: "In-plan dynamic finding", body: issueText(true, "acme/lib") },
      inPlanRun.deps,
    );
    expect(inPlanRun.created).toEqual(["acme/lib:In-plan dynamic finding"]);

    const emptyRootCauseTree = issueData(7, { body: "树形：根因扩散\n", nodeId: "I_TREE_7" });
    const extChangeTree = issueData(7, { body: "树形：外部变更\n", nodeId: "I_TREE_7" });
    const groupedFindingTree = issueData(7, { body: "树形：发现成组\n", nodeId: "I_TREE_7" });

    const buildRun = allowDeps([emptyRootCauseTree]);
    await createChildIssue({ parent: ref, repo: libRepo, title: "Owner in lib", body: plannedOwnerBody }, buildRun.deps);
    await createChildIssue({ parent: ref, repo: otherRepo, title: "Follower in other", body: plannedFollowerBody }, buildRun.deps);
    await createChildIssue({ parent: ref, repo: libRepo, title: "Acceptance in lib", body: integBody }, buildRun.deps);
    expect(buildRun.created).toEqual([
      "acme/lib:Owner in lib",
      "acme/other:Follower in other",
      "acme/lib:Acceptance in lib",
    ]);

    const migrationRun = allowDeps([extChangeTree]);
    await createChildIssue({ parent: ref, repo: libRepo, title: "Migration in lib", body: plannedMigrationBody }, migrationRun.deps);
    expect(migrationRun.created).toEqual(["acme/lib:Migration in lib"]);

    const groupedRun = allowDeps([groupedFindingTree]);
    await createChildIssue({ parent: ref, repo: libRepo, title: "Grouped finding in lib", body: issueText(true, "acme/lib") }, groupedRun.deps);
    expect(groupedRun.created).toEqual(["acme/lib:Grouped finding in lib"]);
  });

  test("createManagedIssue rejects standalone Repo mismatch and forbidDependsOn cycles offline, while creating valid standalone issues", async () => {
    let ghCalled = false;
    const rejectDeps = {
      getIssue: async () => {
        ghCalled = true;
        throw new Error("should not call getIssue");
      },
      ensureLabel: async () => {
        ghCalled = true;
      },
      createIssue: async () => {
        ghCalled = true;
        throw new Error("should not call createIssue");
      },
      attachSubIssue: async () => {
        ghCalled = true;
      },
    };

    await expect(
      createManagedIssue(
        { repo: libRepo, title: "Mismatch standalone", body: issueText(false, "acme/app"), parent: null },
        rejectDeps,
      ),
    ).rejects.toThrow("必须与目标仓库");
    expect(ghCalled).toBe(false);

    const cyclicBody = `${issueText(false, "acme/lib")}\n## 依赖关系\n- Depends on: Acme/App#7\n`;
    await expect(
      createManagedIssue(
        {
          repo: libRepo,
          title: "Cyclic upstream bug",
          body: cyclicBody,
          parent: null,
          forbidDependsOn: new Set(["acme/app#7", "acme/app#21"]),
        },
        rejectDeps,
      ),
    ).rejects.toThrow("禁止反向依赖");
    expect(ghCalled).toBe(false);

    const calls: string[] = [];
    const validBody = `${issueText(false, "acme/lib")}\n## 依赖关系\n- Depends on: ext/core#3\n`;
    const created = await createManagedIssue(
      {
        repo: libRepo,
        title: "Upstream bug",
        body: validBody,
        parent: null,
        forbidDependsOn: new Set(["acme/app#7"]),
      },
      {
        getIssue: async () => {
          throw new Error("should not call getIssue");
        },
        ensureLabel: async (r, label) => {
          calls.push(`ensureLabel:${r.owner}/${r.name}:${label}`);
        },
        createIssue: async (r, title, _body, labels) => {
          calls.push(`createIssue:${r.owner}/${r.name}:${title}:${labels.join(",")}`);
          return { ref: { repo: r, number: 42 }, nodeId: "I_42", url: "https://github.com/acme/lib/issues/42" };
        },
        attachSubIssue: async () => {
          throw new Error("should not call attachSubIssue for standalone");
        },
      },
    );
    expect(calls).toEqual(["ensureLabel:acme/lib:ghc", "createIssue:acme/lib:Upstream bug:ghc"]);
    expect(created.issue.ref).toEqual({ repo: libRepo, number: 42 });
    expect(created.issue.parent).toBeNull();
    expect(created.node?.codeRepo).toEqual(libRepo);

    let bugGhCalled = false;
    await expect(
      createManagedIssue(
        {
          repo: libRepo,
          title: "Invalid child bug",
          body: issueText(true, "acme/lib"),
          parent: ref,
          bug: true,
        },
        {
          getIssue: async () => {
            bugGhCalled = true;
            throw new Error("should not call");
          },
          ensureLabel: async () => {
            bugGhCalled = true;
          },
          createIssue: async () => {
            bugGhCalled = true;
            throw new Error("should not call");
          },
          attachSubIssue: async () => {
            bugGhCalled = true;
          },
        },
      ),
    ).rejects.toThrow("--parent");

    await expect(
      createManagedIssue(
        {
          repo: libRepo,
          title: "Invalid root bug",
          body: "树形：发现成组\nSession：omp 01a2426c-b9b9-732e-a936-0f577e60011f\n\n## 目标\nx\n",
          parent: null,
          bug: true,
        },
        {
          getIssue: async () => {
            bugGhCalled = true;
            throw new Error("should not call");
          },
          ensureLabel: async () => {
            bugGhCalled = true;
          },
          createIssue: async () => {
            bugGhCalled = true;
            throw new Error("should not call");
          },
          attachSubIssue: async () => {
            bugGhCalled = true;
          },
        },
      ),
    ).rejects.toThrow("树根模板");
    expect(bugGhCalled).toBe(false);

    const bugCalls: string[] = [];
    const createdBug = await createManagedIssue(
      {
        repo: libRepo,
        title: "Standalone bug",
        body: validBody,
        parent: null,
        bug: true,
      },
      {
        getIssue: async () => {
          throw new Error("should not call getIssue");
        },
        ensureLabel: async (r, label, color) => {
          bugCalls.push(`ensureLabel:${r.owner}/${r.name}:${label}:${color ?? ""}`);
        },
        createIssue: async (r, title, _body, labels) => {
          bugCalls.push(`createIssue:${r.owner}/${r.name}:${title}:${labels.join(",")}`);
          return { ref: { repo: r, number: 43 }, nodeId: "I_43", url: "https://github.com/acme/lib/issues/43" };
        },
        attachSubIssue: async () => {
          throw new Error("should not call attachSubIssue");
        },
      },
    );
    expect(bugCalls).toEqual([
      "ensureLabel:acme/lib:ghc:",
      "ensureLabel:acme/lib:bug:d73a4a",
      "createIssue:acme/lib:Standalone bug:ghc,bug",
    ]);
    expect(createdBug.issue.labels).toEqual([GHC_LABEL, BUG_LABEL]);
  });

  test("promoteStandaloneIssueToBug labels eligible standalone issues and syncs bug label to existing open transit PRs", async () => {
    const ops: string[] = [];
    const standalone = issueData(7, { labels: [GHC_LABEL] });
    const transitPrRef: Ref = { repo, number: 90 };
    const openTransit = transitPr(standalone, [], repo, { labels: [GHC_LABEL] });

    const promotedBoth = await promoteStandaloneIssueToBug(ref, {
      getIssue: async () => standalone,
      prsFrom: async () => [transitPrRef],
      getPr: async () => openTransit,
      ensureLabel: async (r, name, color) => {
        ops.push(`ensure:${r.owner}/${r.name}:${name}:${color ?? ""}`);
      },
      addLabel: async (r, label) => {
        ops.push(`add:${refKey(r)}:${label}`);
      },
    });
    expect(promotedBoth).toBe(true);
    expect(ops).toEqual([
      "ensure:acme/app:bug:d73a4a",
      "add:acme/app#7:bug",
      "add:acme/app#90:bug",
    ]);

    const prOnlyOps: string[] = [];
    const promotedPrOnly = await promoteStandaloneIssueToBug(ref, {
      getIssue: async () => ({ ...standalone, labels: [GHC_LABEL, BUG_LABEL] }),
      prsFrom: async () => [transitPrRef],
      getPr: async () => openTransit,
      ensureLabel: async (r, name) => {
        prOnlyOps.push(`ensure:${r.owner}/${r.name}:${name}`);
      },
      addLabel: async (r, label) => {
        prOnlyOps.push(`add:${refKey(r)}:${label}`);
      },
    });
    expect(promotedPrOnly).toBe(true);
    expect(prOnlyOps).toEqual(["ensure:acme/app:bug", "add:acme/app#90:bug"]);

    const noopOps: string[] = [];
    const alreadyLabeled = await promoteStandaloneIssueToBug(ref, {
      getIssue: async () => ({ ...standalone, labels: [GHC_LABEL, BUG_LABEL] }),
      prsFrom: async () => [transitPrRef],
      getPr: async () => ({ ...openTransit, labels: [GHC_LABEL, BUG_LABEL] }),
      ensureLabel: async () => {
        noopOps.push("ensure");
      },
      addLabel: async () => {
        noopOps.push("add");
      },
    });
    expect(alreadyLabeled).toBe(false);
    expect(noopOps).toEqual([]);

    for (const ineligible of [
      issueData(8, { parent: ref, body: issueText(true), labels: [GHC_LABEL] }),
      issueData(9, { body: "树形：发现成组\n\n## 目标\nx\n", labels: [GHC_LABEL] }),
      issueData(10, { labels: [] }),
      issueData(11, { state: "CLOSED", labels: [GHC_LABEL] }),
    ]) {
      let wrote = false;
      const changed = await promoteStandaloneIssueToBug(ineligible.ref, {
        getIssue: async () => ineligible,
        prsFrom: async () => [transitPrRef],
        getPr: async () => openTransit,
        ensureLabel: async () => {
          wrote = true;
        },
        addLabel: async () => {
          wrote = true;
        },
      });
      expect(changed).toBe(false);
      expect(wrote).toBe(false);
    }
  });

  test("openDeliveryPr validates Closes and body sections before calling GitHub, then creates or updates PR with ghc label", async () => {
    let ghCalled = false;
    await expect(
      openDeliveryPr(
        {
          issue: ref,
          repo,
          head: "tally/acme-app-7",
          base: TRANSIT,
          title: "Bad PR",
          body: "## 摘要\n\nmissing closes and impl",
          issueBody: issueText(false),
          issueParent: null,
        },
        {
          getIssue: async () => {
            ghCalled = true;
            throw new Error("should not fetch");
          },
          ensureLabel: async () => {
            ghCalled = true;
          },
          createOrUpdatePr: async () => {
            ghCalled = true;
            throw new Error("should not create");
          },
        },
      ),
    ).rejects.toThrow("交付 PR 正文契约检查失败");
    expect(ghCalled).toBe(false);

    const calls: string[] = [];
    const opened = await openDeliveryPr(
      {
        issue: ref,
        repo,
        head: "tally/acme-app-7",
        base: TRANSIT,
        title: "Deliver #7",
        body: "Closes acme/app#7\n\n## 摘要\n\nFix behavior\n\n## 实现说明\n\nUpdated handler",
        existingPr: { repo, number: 12 },
        issueBody: issueText(false),
        issueParent: null,
      },
      {
        getIssue: async () => {
          throw new Error("should not fetch when issueBody provided");
        },
        ensureLabel: async (_r, label) => {
          calls.push(`ensureLabel:${label}`);
        },
        createOrUpdatePr: async (args) => {
          calls.push(`createOrUpdate:${args.head}->${args.base}:${args.labels.join(",")}:${args.existingPr?.number ?? "new"}`);
          return { ref: { repo, number: 12 }, url: "https://github.com/acme/app/pull/12" };
        },
      },
    );
    expect(calls).toEqual(["ensureLabel:ghc", `createOrUpdate:tally/acme-app-7->${TRANSIT}:ghc:12`]);
    expect(opened).toEqual({ ref: { repo, number: 12 }, url: "https://github.com/acme/app/pull/12" });
  });

  test("TickCache shares issue and mergedPrs reads across loadTallyGraph, assessItem, and assessTransit", async () => {
    const sub2 = issueData(2, { parent: ref, body: issueText(true) });
    const sub3 = issueData(3, { parent: ref, body: issueText(true) });
    const rootIssue = issueData(7, {
      body: NO_CODE,
      subIssues: [
        { ref: sub2.ref, state: "OPEN", title: sub2.title },
        { ref: sub3.ref, state: "OPEN", title: sub3.title },
      ],
    });
    const byNum = new Map<number, IssueData>([
      [7, rootIssue],
      [2, sub2],
      [3, sub3],
    ]);
    const issueGets: number[] = [];
    let mergedListCalls = 0;
    const mergedInto = async (): Promise<MergedPr[]> => {
      mergedListCalls += 1;
      return [
        { ref: { repo, number: 20 }, body: "Closes acme/app#2", headRefOid: H1, mergeCommit: "m".repeat(40), mergedAt: "2026-12-01T00:00:00Z" },
        { ref: { repo, number: 21 }, body: "Closes acme/app#3", headRefOid: H2, mergeCommit: "n".repeat(40), mergedAt: "2026-12-01T00:01:00Z" },
        { ref: { repo, number: 22 }, body: "Closes acme/app#7", headRefOid: H1, mergeCommit: "o".repeat(40), mergedAt: "2026-12-01T00:02:00Z" },
      ];
    };
    const getIssueMock = async (r: Ref): Promise<IssueData> => {
      issueGets.push(r.number);
      const found = byNum.get(r.number);
      if (found === undefined) throw new Error(`missing ${r.number}`);
      return found;
    };
    const cache = createTickCache();
    const g = await loadTallyGraph(ref, { getIssue: getIssueMock }, cache);
    const itemDeps: ItemDeps = {
      getIssue: getIssueMock,
      getPr: async () => {
        throw new Error("unused");
      },
      findOpenPr: async () => null,
      transitMerge: (issue, mCache) => transitMerge(issue, mCache, mergedInto),
      patchIds: async () => ({ patchId: P1, patchIdU0: U1 }),
    };
    for (const n of g.nodes) {
      const assessed = await assessItem(n, null, itemDeps, cache);
      expect(assessed.kind).toBe("merged_to_transit");
    }
    const transit = await assessTransit(
      g,
      {
        getIssue: getIssueMock,
        getPr: async () => ({
          ref: appPr,
          title: "Tree acme/app#7",
          state: "OPEN",
          isDraft: false,
          body: "Tree acme/app#7\n\n## 摘要\nx\n\n## 关闭\n\nCloses acme/app#7\nCloses acme/app#2\nCloses acme/app#3\n",
          url: "https://github.com/acme/app/pull/30",
          headRefOid: H1,
          headRefName: TRANSIT,
          headRepo: repo,
          baseRefName: "main",
          baseRefOid: "b".repeat(40),
          mergeable: "MERGEABLE",
          defaultBranch: "main",
          checks: [{ name: "test", state: "success" }],
          closingIssues: [ref, sub2.ref, sub3.ref],
          files: ["a.ts"],
          commits: [H1],
          comments: [],
          labels: [GHC_LABEL],
        }),
        prsFrom: async (_r, _h, state) => (state === "open" ? [appPr] : []),
        branchHead: async () => H1,
        branchPatchIds: async () => ({ patchId: P1, patchIdU0: U1 }),
        transitMerge: (issue, mCache) => transitMerge(issue, mCache, mergedInto),
        integrationMerges: async () => ({ problems: [] }),
        runCheck: async () => {
          throw new Error("unused");
        },
      },
      cache,
    );
    expect(transit.kind).toBe("ready_to_land");
    expect(issueGets).toEqual([7, 2, 3]);
    expect(mergedListCalls).toBe(1);
  });

  test("loadTallyGraph populates rootComments and node.comments from fetched IssueData with 0 extra getIssue calls", async () => {
    const rootComment = comment(10, "root note");
    const childComment = comment(20, "child note");
    const sub2 = issueData(2, { parent: ref, body: NO_CODE, comments: [childComment] });
    const root = issueData(7, {
      body: "树形：顺序\n\n## 目标\nTest\n",
      subIssues: [{ ref: sub2.ref, state: "OPEN", title: "sub2" }],
      comments: [rootComment],
    });
    const issues = new Map<number, IssueData>([
      [7, root],
      [2, sub2],
    ]);
    let calls = 0;
    const g = await loadTallyGraph(ref, {
      getIssue: async (r) => {
        calls += 1;
        const found = issues.get(r.number);
        if (!found) throw new Error(`missing ${r.number}`);
        return found;
      },
    });
    expect(calls).toBe(2);
    expect(g.rootComments).toEqual([rootComment]);
    expect(g.nodes[0]?.comments).toEqual([childComment]);
  });

  test("probePrLight caches ETags and snapshots, reporting unchanged on 304 or equivalent 200 and changed on check/label transitions", async () => {
    const cache = createPrLightProbeCache();
    const rl = {
      limit: 5000,
      remaining: 4500,
      used: 500,
      resetEpochSeconds: 1800003600,
      resetAtMs: 1_800_003_600_000,
      resource: "core",
      observedAt: 1_800_000_000_000,
    };
    const snap1 = {
      ref: appPr,
      state: "OPEN" as const,
      isDraft: false,
      headSha: H1,
      headRefName: "tree/acme-app-7",
      baseRefName: "main",
      baseSha: "0".repeat(40),
      labels: [GHC_LABEL, "merge-queue: preparing"],
      mergeable: "MERGEABLE" as const,
      mergeableState: "clean",
      checks: {
        headSha: H1,
        checks: [{ name: "test", state: "pending" as const }],
        totalCount: 1,
        summary: "pending" as const,
        pendingChecks: ["test"],
        failedChecks: [],
        hasTestCheck: true,
      },
    };
    const seenEtags: (string | null | undefined)[] = [];
    let step = 0;
    const fakeProbe = async (_r: Ref, opts?: { readonly etags?: { readonly pr?: string | null; readonly checks?: string | null; readonly checksHeadSha?: string | null } }) => {
      step += 1;
      seenEtags.push(opts?.etags?.pr);
      if (step === 1) {
        return {
          kind: "snapshot" as const,
          snapshot: snap1,
          etags: { pr: '"e1"', checks: '"c1"', checksHeadSha: H1 },
          prNotModified: false,
          checksNotModified: false,
          rateLimit: rl,
          rateLimitState: { kind: "ok" as const, status: rl },
        };
      }
      if (step === 2) {
        return {
          kind: "not_modified" as const,
          etags: { pr: '"e1"', checks: '"c1"', checksHeadSha: H1 },
          rateLimit: rl,
          rateLimitState: { kind: "ok" as const, status: rl },
        };
      }
      if (step === 3) {
        return {
          kind: "snapshot" as const,
          snapshot: { ...snap1, labels: ["merge-queue: preparing", GHC_LABEL] },
          etags: { pr: '"e2"', checks: '"c1"', checksHeadSha: H1 },
          prNotModified: false,
          checksNotModified: true,
          rateLimit: rl,
          rateLimitState: { kind: "ok" as const, status: rl },
        };
      }
      return {
        kind: "snapshot" as const,
        snapshot: {
          ...snap1,
          checks: {
            headSha: H1,
            checks: [{ name: "test", state: "success" as const }],
            totalCount: 1,
            summary: "success" as const,
            pendingChecks: [],
            failedChecks: [],
            hasTestCheck: true,
          },
        },
        etags: { pr: '"e2"', checks: '"c2"', checksHeadSha: H1 },
        prNotModified: true,
        checksNotModified: false,
        rateLimit: rl,
        rateLimitState: { kind: "ok" as const, status: rl },
      };
    };

    const r1 = await probePrLight(appPr, { cache }, { prLightProbeRest: fakeProbe });
    expect(r1.kind).toBe("changed");
    expect(r1.kind === "changed" ? r1.previous : undefined).toBeNull();

    const r2 = await probePrLight(appPr, { cache }, { prLightProbeRest: fakeProbe });
    expect(r2.kind).toBe("unchanged");
    expect(r2.snapshot).toEqual(snap1);

    const r3 = await probePrLight(appPr, { cache }, { prLightProbeRest: fakeProbe });
    expect(r3.kind).toBe("unchanged");
    expect(samePrLightSnapshot(snap1, { ...snap1, labels: ["merge-queue: preparing", GHC_LABEL] })).toBe(true);

    const r4 = await probePrLight(appPr, { cache }, { prLightProbeRest: fakeProbe });
    expect(r4.kind).toBe("changed");
    if (r4.kind !== "changed") throw new Error("expected changed");
    expect(r4.snapshot.checks?.summary).toBe("success");
    expect(r4.previous?.checks?.summary).toBe("pending");
    expect(seenEtags).toEqual([undefined, '"e1"', '"e1"', '"e2"']);
  });
});
