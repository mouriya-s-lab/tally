import { type CheckResult, outcomeVerdict } from "../evidence/check.ts";
import { resolvePublishTarget, runCheck, transitMerge } from "../evidence/publish.ts";
import { type EvidenceRecord, loadRecordsDetailed, tail } from "../evidence/record.ts";
import {
  latestPack,
  linkedRecordIds,
  type PackHead,
  packComplete,
  parsePack,
  type RecordDetail,
  recordsDigest,
  renderPack,
  toPack,
} from "../evidence/render.ts";
import { type ReplayOptions, type ReplayReport, replayEvidence, selectReplayCandidates } from "../evidence/replay.ts";
import { scanSecrets } from "../evidence/secrets.ts";
import {
  type EvidenceVerdict,
  evidenceHeaderFor,
  evidenceReview,
  gateEntries,
  headerFor,
  latestValid,
  type Verdict,
  verdictText,
} from "../gate.ts";
import {
  addLabel,
  addLabels,
  attachSubIssueOnGitHub,
  BUG_LABEL,
  type Check,
  type Comment,
  createManagedIssueOnGitHub,
  createOrUpdatePrOnGitHub,
  ensureLabel,
  GHC_LABEL,
  getIssue,
  getPr,
  hasBugLabel,
  hasGhcLabel,
  type IssueData,
  MERGE_QUEUE_LABELS,
  type MergeQueueMode,
  type MergedPr,
  type PrData,
  type PrLightChecks,
  type PrLightSnapshot,
  type PrProbeEtags,
  type PrQueueSnapshot,
  type RateLimitState,
  type RateLimitStatus,
  postComment,
  prLightProbeRest,
  prQueueSnapshot,
  prsFrom,
  removeLabel,
} from "../github.ts";
import { codeRepo, type IssueBody, isRootText, outcomesDigest, parseIssue, parseRoot, shapeOf } from "../issue.ts";
import { type LandOutcome, landPrDetailed, type TreeLandOutcome, landTreeDetailed } from "../land.ts";
import { checkTree, isDynamicFindingChild, plannedReposOfTree } from "../lint.ts";
import { packCoverage, packCoverageProblem, TREE_DEPS, type TreeDeps, type TreeStatus, transitPackProblems, treeStatus } from "../merge.ts";
import { missingTreePrCloses, type OpenedTreePr, openTreePrs, type SyncedTreePrCloses, syncTreePrCloses } from "../tree-pr.ts";
import { type Diagnostic, err, proofOf } from "../model.ts";
import { type PatchId, type PatchIds, prPatchIds } from "../patch.ts";
import { checkBody, checkIdentity, checkNoCode, checkPlacement, firstLine } from "../pr.ts";
import { ghJson, UsageError } from "../proc.ts";
import { arr, field, num, obj, str } from "../json.ts";
import { type Ref, type Repo, refKey, repoKey, sameRef, sameRepo, treeBranch } from "../ref.ts";
import type {
  ChecksSummary,
  ItemAssessment,
  PostedEvidenceVerdict,
  PostedVerdict,
  PrMergeQueueState,
  PrSnapshot,
  PublishEvidenceResult,
  QueueEvictReason,
  ReviewAssessment,
  TallyGraph,
  TallyNodeKind,
  TallyNodeSpec,
  TransitAssessment,
  TransitConflict,
} from "./protocol.ts";

export function classifyChecks(checks: readonly Check[]): {
  readonly nonEvChecksState: ChecksSummary;
  readonly pendingChecks: readonly string[];
  readonly failedChecks: readonly string[];
  readonly hasTestCheck: boolean;
} {
  const active = checks.filter((c) => !c.name.startsWith("evidence/"));
  const failedChecks = active.filter((c) => c.state === "failure").map((c) => c.name);
  const pendingChecks = active.filter((c) => c.state === "pending").map((c) => c.name);
  const hasTestCheck = active.some((c) => c.name === "test");
  const nonEvChecksState: ChecksSummary =
    active.length === 0
      ? "none"
      : failedChecks.length > 0
        ? "failure"
        : pendingChecks.length > 0
          ? "pending"
          : "success";
  return { nonEvChecksState, pendingChecks, failedChecks, hasTestCheck };
}

export function classifyReview(pr: PrData, issue: IssueData, patchId: PatchId, patchIdU0: PatchId): ReviewAssessment {
  const entries = gateEntries(pr, issue, patchId, patchIdU0);
  const active = latestValid(entries);
  if (active !== null) {
    if (active.header.verdict.kind === "pass") {
      return { kind: "passed", verdictUrl: active.comment.url, patch: active.header.patch };
    }
    return {
      kind: "failed",
      verdictText: verdictText(active.header.verdict),
      verdictUrl: active.comment.url,
      gate: active.header.verdict.gate,
      verdict: active.header.verdict,
    };
  }
  const latest = entries.at(-1);
  if (latest === undefined) {
    return { kind: "missing", reason: `PR 尚无 review 结论（当前 patch ${patchId.slice(0, 7)}）` };
  }
  return {
    kind: "stale",
    previousVerdict: verdictText(latest.header.verdict),
    previousUrl: latest.comment.url,
    staleReasons: latest.stale,
    mode: "incremental",
  };
}

export function classifyItem(input: {
  readonly issueState: "OPEN" | "CLOSED";
  readonly transitMerged: { readonly mergeCommit: string; readonly prNumber: number; readonly mergedAt: string } | null;
  readonly pr: PrSnapshot | null;
  readonly review: ReviewAssessment | null;
}): ItemAssessment {
  if (input.issueState === "CLOSED") return { kind: "closed" };
  if (input.transitMerged !== null) {
    return {
      kind: "merged_to_transit",
      mergeCommit: input.transitMerged.mergeCommit,
      prNumber: input.transitMerged.prNumber,
      mergedAt: input.transitMerged.mergedAt,
    };
  }
  if (input.pr === null) {
    return { kind: "needs_implementation", pr: null, reason: "尚未创建对应 PR" };
  }
  if (input.pr.state !== "OPEN") {
    return { kind: "needs_implementation", pr: null, reason: `PR ${input.pr.key} 状态为 ${input.pr.state}` };
  }
  if (input.pr.isDraft) {
    return { kind: "needs_publish", pr: input.pr, reasons: ["PR 处于 draft 状态，禁止 draft PR"] };
  }
  if (input.pr.mergeable === "CONFLICTING") {
    return { kind: "needs_implementation", pr: input.pr, reason: `PR ${input.pr.key} 与 ${input.pr.baseRefName} 存在合并冲突` };
  }
  if (input.pr.lintErrors.length > 0) {
    return { kind: "needs_publish", pr: input.pr, reasons: input.pr.lintErrors };
  }
  const rev = input.review;
  if (rev === null || rev.kind === "missing") {
    return {
      kind: "needs_review",
      pr: input.pr,
      review: rev ?? { kind: "missing", reason: "尚未 review" },
      mode: "full",
    };
  }
  if (rev.kind === "stale") {
    return { kind: "needs_review", pr: input.pr, review: rev, mode: rev.mode };
  }
  if (rev.kind === "failed") {
    return { kind: "review_failed", pr: input.pr, review: rev };
  }
  if (input.pr.mergeable !== "MERGEABLE") {
    return { kind: "waiting_mergeable", pr: input.pr };
  }
  return { kind: "ready_to_land", pr: input.pr };
}

function nodeSpecOf(issue: IssueData): TallyNodeSpec {
  const parsed = parseIssue(issue.body, { repo: issue.ref.repo, hasParent: issue.parent !== null });
  const body = parsed.value;
  const repo = codeRepo(issue.body, issue.ref.repo);
  const kind: TallyNodeKind =
    body?.kind === "no-code" ? "no_code" : body?.kind === "integration" ? "integration" : "standard";
  const faces = body !== null && "scope" in body ? body.scope.faces : [];
  const dependsOn = body?.deps.dependsOn ?? [];
  const composed = body?.kind === "integration" ? body.composed : [];
  return {
    ref: issue.ref,
    key: refKey(issue.ref),
    title: issue.title,
    state: issue.state,
    kind,
    parent: issue.parent,
    codeRepo: repo,
    targetBase: treeBranch(issue.parent ?? issue.ref),
    dependsOn,
    composed,
    faces,
    hasExternalFace: faces.some((f) => proofOf(f) === "external"),
    bodyRev: issue.bodyRev,
    body: issue.body,
    comments: issue.comments,
    url: issue.url,
  };
}

export type GraphDeps = { readonly getIssue: (ref: Ref) => Promise<IssueData> };

export type TickCache = {
  readonly issues: Map<string, IssueData>;
  readonly mergedPrs: Map<string, MergedPr[]>;
};

export function createTickCache(): TickCache {
  return { issues: new Map<string, IssueData>(), mergedPrs: new Map<string, MergedPr[]>() };
}

const GRAPH_DEPS: GraphDeps = { getIssue };

function reposOf(first: Repo, specs: readonly TallyNodeSpec[]): Repo[] {
  const repos: Repo[] = [first];
  for (const spec of specs) {
    if (!repos.some((r) => sameRepo(r, spec.codeRepo))) repos.push(spec.codeRepo);
  }
  return repos;
}

export async function loadTallyGraph(rootRef: Ref, deps: GraphDeps = GRAPH_DEPS, cache?: TickCache): Promise<TallyGraph> {
  const readIssue = async (ref: Ref): Promise<IssueData> => {
    const key = refKey(ref);
    const hit = cache?.issues.get(key);
    if (hit !== undefined) return hit;
    const loaded = await deps.getIssue(ref);
    cache?.issues.set(key, loaded);
    return loaded;
  };
  const rootIssue = await readIssue(rootRef);
  const rootKey = refKey(rootIssue.ref);
  const isTree = isRootText(rootIssue.body);
  const lintErrors: string[] = [];
  if (rootIssue.labels !== undefined && !hasGhcLabel(rootIssue.labels)) {
    lintErrors.push(`${rootKey} 缺少 ghc 标签：受管 issue 必须打 ghc 标签`);
  }
  if (rootIssue.parent !== null) {
    lintErrors.push(`${rootKey} 挂在 ${refKey(rootIssue.parent)} 下：只有顶层 issue 是中转根`);
  }
  const children = await Promise.all(rootIssue.subIssues.map((s) => readIssue(s.ref)));
  for (const child of children) {
    if (child.labels !== undefined && !hasGhcLabel(child.labels)) {
      lintErrors.push(`${refKey(child.ref)} 缺少 ghc 标签：受管 issue 必须打 ghc 标签`);
    }
  }
  const childSpecs = children.map((child) => nodeSpecOf(child));

  if (!isTree) {
    const parsed = parseIssue(rootIssue.body, { repo: rootIssue.ref.repo, hasParent: rootIssue.parent !== null });
    for (const d of parsed.diagnostics) {
      if (d.severity === "error") lintErrors.push(`${d.where}: ${d.message}`);
    }
    const rootSpec = nodeSpecOf(rootIssue);
    for (const [i, child] of children.entries()) {
      const childParsed = parseIssue(child.body, { repo: child.ref.repo, hasParent: true });
      for (const d of childParsed.diagnostics) {
        if (d.severity === "error") lintErrors.push(`${refKey(child.ref)} ${d.where}: ${d.message}`);
      }
      const childSpec = childSpecs[i]!;
      if (!sameRepo(child.ref.repo, rootSpec.codeRepo) || !sameRepo(childSpec.codeRepo, rootSpec.codeRepo)) {
        lintErrors.push(
          `${refKey(child.ref)}: 单 issue 根（${rootKey}，代码仓 ${repoKey(rootSpec.codeRepo)}）禁止挂载跨仓 sub-issue（所在仓 ${repoKey(child.ref.repo)}，代码仓 ${repoKey(childSpec.codeRepo)}）`,
        );
      }
    }
    const plannedRepos: readonly Repo[] = [rootSpec.codeRepo];
    return {
      root: rootIssue.ref,
      rootKey,
      rootTitle: rootIssue.title,
      rootState: rootIssue.state,
      ...(rootIssue.labels !== undefined ? { rootLabels: rootIssue.labels } : {}),
      rootBody: rootIssue.body,
      rootComments: rootIssue.comments,
      rootDependsOn: rootSpec.dependsOn,
      isTree: false,
      transitBranch: treeBranch(rootIssue.ref),
      repos: plannedRepos,
      plannedRepos,
      nodes: [rootSpec, ...childSpecs],
      integrationNode: null,
      lintErrors,
    };
  }

  const rootParsed = parseRoot(rootIssue.body, rootIssue.ref.repo);
  for (const d of rootParsed.diagnostics) {
    if (d.severity === "error") lintErrors.push(`${rootKey} ${d.where}: ${d.message}`);
  }
  const toTreeNode = (issue: IssueData) => ({ ref: issue.ref, repo: issue.ref.repo, label: refKey(issue.ref), text: issue.body });
  const treeChecked = checkTree(toTreeNode(rootIssue), children.map(toTreeNode), refKey);
  for (const d of treeChecked.diagnostics) {
    if (d.severity === "error") lintErrors.push(`${d.where}: ${d.message}`);
  }
  const shape = rootParsed.value?.shape ?? null;
  const plannedRepos = plannedReposOfTree(
    rootIssue.ref.repo,
    shape,
    children.map((child) => ({ repo: child.ref.repo, text: child.body })),
  );
  const legalChildSpecs = childSpecs.filter((spec, i) => {
    const child = children[i]!;
    const kind = spec.kind === "no_code" ? "no-code" : spec.kind;
    if (!isDynamicFindingChild(shape, kind, child.body)) return true;
    return sameRepo(child.ref.repo, spec.codeRepo) && plannedRepos.some((r) => sameRepo(r, spec.codeRepo));
  });
  return {
    root: rootIssue.ref,
    rootKey,
    rootTitle: rootIssue.title,
    rootState: rootIssue.state,
    ...(rootIssue.labels !== undefined ? { rootLabels: rootIssue.labels } : {}),
    rootBody: rootIssue.body,
    rootComments: rootIssue.comments,
    rootDependsOn: rootParsed.value?.deps.dependsOn ?? [],
    isTree: true,
    transitBranch: treeBranch(rootIssue.ref),
    repos: reposOf(rootIssue.ref.repo, legalChildSpecs),
    plannedRepos,
    nodes: childSpecs,
    integrationNode: childSpecs.find((n) => n.kind === "integration") ?? null,
    lintErrors,
  };
}

export function collectExternalDependencies(graph: TallyGraph): readonly Ref[] {
  const inTreeKeys = new Set<string>([
    graph.rootKey.toLowerCase(),
    ...graph.nodes.map((n) => n.key.toLowerCase()),
    ...(graph.integrationNode !== null ? [graph.integrationNode.key.toLowerCase()] : []),
  ]);
  const seen = new Set<string>();
  const out: Ref[] = [];
  const add = (refs: readonly Ref[]): void => {
    for (const ref of refs) {
      const key = refKey(ref).toLowerCase();
      if (inTreeKeys.has(key) || seen.has(key)) continue;
      seen.add(key);
      out.push(ref);
    }
  };
  add(graph.rootDependsOn ?? []);
  for (const node of graph.nodes) add(node.dependsOn);
  if (graph.integrationNode !== null) add(graph.integrationNode.dependsOn);
  return out;
}

export async function findOpenPrForIssue(node: TallyNodeSpec): Promise<Ref | null> {
  const rows = arr(
    await ghJson([
      "pr",
      "list",
      "--repo",
      repoKey(node.codeRepo),
      "--state",
      "open",
      "--limit",
      "200",
      "--json",
      "number,body,baseRefName",
    ]),
    "prs",
  );
  for (const raw of rows) {
    const o = obj(raw, "pr");
    const number = num(field(o, "number"), "pr.number");
    const body = str(field(o, "body"), "pr.body");
    const prRef: Ref = { repo: node.codeRepo, number };
    const target = firstLine(body, prRef);
    if (target?.kind === "issue" && sameRef(target.issue, node.ref)) {
      return prRef;
    }
  }
  return null;
}

export type ItemDeps = {
  readonly getIssue: (ref: Ref) => Promise<IssueData>;
  readonly getPr: (ref: Ref) => Promise<PrData>;
  readonly findOpenPr: (node: TallyNodeSpec) => Promise<Ref | null>;
  readonly transitMerge: (issue: IssueData, cache: Map<string, MergedPr[]>) => Promise<MergedPr | null>;
  readonly patchIds: (ref: Ref) => Promise<PatchIds>;
};

const ITEM_DEPS: ItemDeps = { getIssue, getPr, findOpenPr: findOpenPrForIssue, transitMerge, patchIds: prPatchIds };

export async function assessItem(
  node: TallyNodeSpec,
  knownPr?: Ref | null,
  deps: ItemDeps = ITEM_DEPS,
  cache?: TickCache,
): Promise<ItemAssessment> {
  const cachedIssue = cache?.issues.get(refKey(node.ref));
  const issue = cachedIssue ?? (await deps.getIssue(node.ref));
  if (cachedIssue === undefined) cache?.issues.set(refKey(node.ref), issue);
  if (issue.state === "CLOSED") return { kind: "closed" };
  const merged = await deps.transitMerge(issue, cache?.mergedPrs ?? new Map<string, MergedPr[]>());
  if (merged !== null) {
    return classifyItem({
      issueState: issue.state,
      transitMerged: { mergeCommit: merged.mergeCommit, prNumber: merged.ref.number, mergedAt: merged.mergedAt },
      pr: null,
      review: null,
    });
  }
  let prRef = knownPr ?? (await deps.findOpenPr(node));
  if (prRef === null) {
    return classifyItem({ issueState: issue.state, transitMerged: null, pr: null, review: null });
  }
  let pr = await deps.getPr(prRef);
  if (pr.state !== "OPEN" && knownPr != null) {
    const open = await deps.findOpenPr(node);
    if (open !== null && !sameRef(open, prRef)) {
      prRef = open;
      pr = await deps.getPr(open);
    }
  }
  const { patchId, patchIdU0 } = await deps.patchIds(prRef);
  const checksSummary = classifyChecks(pr.checks);
  const parsedBody = parseIssue(issue.body, { repo: issue.ref.repo, hasParent: issue.parent !== null }).value;
  const lintDiags = [...checkIdentity(pr, node.ref).diagnostics, ...checkPlacement(pr, issue)];
  if (parsedBody !== null) {
    lintDiags.push(...checkBody(pr, parsedBody));
    if (parsedBody.kind === "no-code") {
      lintDiags.push(...(await checkNoCode(pr, parsedBody)).diagnostics);
    }
  }
  const lintErrors = lintDiags.filter((d) => d.severity === "error").map((d) => `${d.where}: ${d.message}`);
  const snapshot: PrSnapshot = {
    ref: pr.ref,
    key: refKey(pr.ref),
    url: pr.url,
    state: pr.state,
    isDraft: pr.isDraft,
    headRefName: pr.headRefName,
    headRefOid: pr.headRefOid,
    headTreeOid: pr.headTreeOid ?? null,
    baseRefName: pr.baseRefName,
    mergeable: pr.mergeable,
    checks: pr.checks,
    nonEvChecksState: checksSummary.nonEvChecksState,
    pendingChecks: checksSummary.pendingChecks,
    failedChecks: checksSummary.failedChecks,
    hasTestCheck: checksSummary.hasTestCheck,
    fingerprint: {
      head: pr.headRefOid,
      treeOid: pr.headTreeOid ?? null,
      patchId,
      patchIdU0,
      base: pr.baseRefName,
      issueRev: issue.bodyRev,
    },
    lintErrors,
  };

  const review = classifyReview(pr, issue, patchId, patchIdU0);
  return classifyItem({ issueState: issue.state, transitMerged: null, pr: snapshot, review });
}

type IntegrationBody = Extract<IssueBody, { kind: "integration" }>;

function memoized(deps: TreeDeps, tickCache?: TickCache): TreeDeps {
  const issues = new Map<string, Promise<IssueData>>();
  const prs = new Map<string, Promise<PrData>>();
  const prsLists = new Map<string, Promise<Ref[]>>();
  const merges = new Map<string, Promise<MergedPr | null>>();
  const checks = new Map<string, Promise<{ readonly check: CheckResult; readonly problems: readonly Diagnostic[] }>>();
  const patches = new Map<string, Promise<PatchIds>>();
  const modes = new Map<string, Promise<MergeQueueMode>>();
  const behinds = new Map<string, Promise<number | null>>();
  const once = <V>(store: Map<string, Promise<V>>, key: string, load: () => Promise<V>): Promise<V> => {
    const hit = store.get(key);
    if (hit !== undefined) return hit;
    const pending = load();
    store.set(key, pending);
    return pending;
  };
  return {
    ...deps,
    getIssue: (ref) => {
      const key = refKey(ref);
      const cached = tickCache?.issues.get(key);
      if (cached !== undefined) return Promise.resolve(cached);
      return once(issues, key, async () => {
        const loaded = await deps.getIssue(ref);
        tickCache?.issues.set(key, loaded);
        return loaded;
      });
    },
    getPr: (ref) => once(prs, refKey(ref), () => deps.getPr(ref)),
    prsFrom: (repo, head, state) => once(prsLists, `${repoKey(repo)}\0${head}\0${state}`, () => deps.prsFrom(repo, head, state)),
    transitMerge: (child, cache) =>
      once(merges, refKey(child.ref), () => deps.transitMerge(child, tickCache?.mergedPrs ?? cache)),
    branchPatchIds: (repo, head) => once(patches, `${repoKey(repo)} ${head}`, () => deps.branchPatchIds(repo, head)),
    runCheck: (t) => once(checks, t.kind === "pr" ? `pr ${refKey(t.pr.ref)}` : `issue ${refKey(t.issue.ref)}`, () => deps.runCheck(t)),
    ...(deps.queueMode !== undefined
      ? { queueMode: (repo, pr) => once(modes, `${repoKey(repo)}\0${refKey(pr.ref)}`, () => deps.queueMode!(repo, pr)) }
      : {}),
    ...(deps.prBehindBy !== undefined
      ? {
          prBehindBy: (ref, base, head) =>
            once(behinds, `${refKey(ref)}\0${base}\0${head}`, () => deps.prBehindBy!(ref, base, head)),
        }
      : {}),
  };
}

function evidenceGap(target: Ref, check: CheckResult): TransitAssessment {
  const selection = selectReplayCandidates(check, { staleOnly: true });
  if (selection.runnable.length > 0) {
    return { kind: "evidence_replayable", target, runnableCount: selection.runnable.length, manualCount: selection.manual.length, check };
  }
  return { kind: "needs_evidence", target, reasons: check.reasons, nextActions: check.nextActions, check };
}

async function evidenceReviewGap(
  target: Ref,
  comments: readonly Comment[],
  packUrl: string,
  current: () => Promise<CheckResult>,
): Promise<TransitAssessment | null> {
  const review = evidenceReview(comments, packUrl);
  switch (review.kind) {
    case "passed":
      return null;
    case "missing":
      return { kind: "needs_evidence_review", target, packUrl };
    case "failed": {
      const check = await current();
      if (!check.complete) return evidenceGap(target, check);
      if (recordsDigest(linkedRecordIds(check)) !== review.records) {
        return {
          kind: "needs_evidence_publish",
          target,
          reason: `证据审查 FAIL（${review.verdictUrl}）之后记录已重采：重新发布证据包供重审`,
        };
      }
      return { kind: "evidence_review_failed", target, packUrl, verdictUrl: review.verdictUrl, findings: review.findings };
    }
  }
}

function treePackProblem(issue: IssueData, body: IntegrationBody): string | null {
  const latest = latestPack(issue.comments);
  if (latest === null) return `${refKey(issue.ref)} 上没有证据包`;
  if (!packComplete(latest.pack)) return `最新证据包不齐全：${latest.url}`;
  if (latest.pack.outcomesRev !== outcomesDigest(body.outcomes)) return `最新证据包采集之后预期结果的文字改过：${latest.url}`;
  return null;
}

async function coverageGaps(heads: readonly PackHead[], tips: TreeStatus["transitTips"], transit: string, deps: TreeDeps): Promise<string[]> {
  const gaps: string[] = [];
  for (const tip of tips) {
    const problem = packCoverageProblem(await packCoverage(heads, tip.repo, tip.head, deps.branchPatchIds), transit);
    if (problem !== null) gaps.push(problem.message);
  }
  return gaps;
}

async function treeEvidence(issue: IssueData, body: IntegrationBody, status: TreeStatus, transit: string, deps: TreeDeps): Promise<TransitAssessment | null> {
  const key = refKey(issue.ref);
  const problem = treePackProblem(issue, body);
  const latest = latestPack(issue.comments);
  const published = latest === null ? [] : await coverageGaps(latest.pack.heads, status.transitTips, transit, deps);
  if (problem === null && published.length === 0 && latest !== null) {
    return evidenceReviewGap(issue.ref, issue.comments, latest.url, async () => (await deps.runCheck({ kind: "issue", issue, body })).check);
  }
  const { check } = await deps.runCheck({ kind: "issue", issue, body });
  if (!check.complete) return evidenceGap(issue.ref, check);
  const taken = await coverageGaps(toPack(check, new Date().toISOString()).heads, status.transitTips, transit, deps);
  if (taken.length > 0) {
    return {
      kind: "needs_evidence",
      target: issue.ref,
      reasons: taken.map((gap) => `现有记录生成的证据包仍对应旧的中转补丁：${gap}`),
      nextActions: [`在 ${transit} 当前 HEAD 的检出上重采 ${key} 的全部结果（ghc ev plan ${key} 列出步骤），再 ghc ev publish ${key}`],
      check,
    };
  }
  return {
    kind: "needs_evidence_publish",
    target: issue.ref,
    reason: problem ?? `最新证据包对应的补丁与当前中转补丁不同，记录已在当前补丁上重采：${published.join("；")}`,
  };
}

const EVICTED_MARKER = /<!--\s*merge-queue:evicted\s+head=([0-9a-f]{40})(?:\s+reason=([a-z0-9_-]+))?\b/i;
const CONFLICT_MARKER = /<!--\s*merge-queue:conflict\s+head=([0-9a-f]{40})\b/i;

const KNOWN_EVICT_REASONS: ReadonlySet<QueueEvictReason> = new Set([
  "conflict",
  "patch_changed",
  "checks_failed",
  "checks_cancelled",
  "stale",
  "stale-transaction",
  "fork_pr",
  "review_blocked",
  "update_failed",
]);

const RECOVERABLE_EVICT_REASONS: ReadonlySet<QueueEvictReason> = new Set([
  "conflict",
  "stale-transaction",
  "stale",
  "checks_failed",
  "checks_cancelled",
  "patch_changed",
  "update_failed",
]);

const MAX_RECOVERABLE_EVICTIONS_PER_HEAD = 3;

function parseEvictReason(raw: string | undefined): QueueEvictReason | null {
  if (raw === undefined) return null;
  const lower = raw.toLowerCase();
  return KNOWN_EVICT_REASONS.has(lower as QueueEvictReason) ? (lower as QueueEvictReason) : null;
}

type QueueMarkerMatch =
  | { readonly kind: "evicted"; readonly head: string; readonly reason: QueueEvictReason | null; readonly comment: Comment }
  | { readonly kind: "conflict"; readonly head: string; readonly comment: Comment };

function latestQueueMarker(comments: readonly Comment[]): QueueMarkerMatch | null {
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const c = comments[i]!;
    const evMatch = EVICTED_MARKER.exec(c.body);
    if (evMatch?.[1] !== undefined) {
      return { kind: "evicted", head: evMatch[1].toLowerCase(), reason: parseEvictReason(evMatch[2]), comment: c };
    }
    const cfMatch = CONFLICT_MARKER.exec(c.body);
    if (cfMatch?.[1] !== undefined) {
      return { kind: "conflict", head: cfMatch[1].toLowerCase(), comment: c };
    }
  }
  return null;
}

function queueMarkerCountAtHead(comments: readonly Comment[], head: string): number {
  let count = 0;
  for (const c of comments) {
    const evMatch = EVICTED_MARKER.exec(c.body);
    if (evMatch?.[1]?.toLowerCase() === head) {
      count += 1;
      continue;
    }
    const cfMatch = CONFLICT_MARKER.exec(c.body);
    if (cfMatch?.[1]?.toLowerCase() === head) {
      count += 1;
    }
  }
  return count;
}

function latestMarkerHead(comments: readonly Comment[], marker: RegExp): string | null {
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const match = marker.exec(comments[i]!.body);
    if (match?.[1] !== undefined) return match[1].toLowerCase();
  }
  return null;
}

function commentExcerpt(comment: Comment): string {
  const stripped = comment.body.replace(/<!--[\s\S]*?-->/g, "").replace(/\s+/g, " ").trim();
  const text = stripped === "" ? comment.body.replace(/\s+/g, " ").trim() : stripped;
  if (text === "") return "";
  return text.length > 200 ? `${text.slice(0, 200)}...` : text;
}

function latestCommentExcerpt(comments: readonly Comment[]): string {
  const last = comments.at(-1);
  return last === undefined ? "" : commentExcerpt(last);
}

function conflictCommentExcerpt(pr: PrData): string | null {
  const currentHead = pr.headRefOid.toLowerCase();
  for (let i = pr.comments.length - 1; i >= 0; i -= 1) {
    const c = pr.comments[i]!;
    const match = CONFLICT_MARKER.exec(c.body);
    if (match?.[1] !== undefined) {
      if (match[1].toLowerCase() !== currentHead) return null;
      const excerpt = commentExcerpt(c);
      return excerpt === "" ? null : excerpt;
    }
  }
  return null;
}

export function prMergeQueueState(pr: PrData, behindBy?: number | null): PrMergeQueueState {
  if (pr.isInMergeQueue === true) {
    return { kind: "in_queue", mode: "native", state: pr.mergeQueueEntryState ?? "QUEUED" };
  }
  const labels = pr.labels ?? [];
  const currentHead = pr.headRefOid.toLowerCase();
  if (labels.includes(MERGE_QUEUE_LABELS.actionRequired)) {
    const marker = latestQueueMarker(pr.comments);
    if (marker === null) {
      const excerpt = latestCommentExcerpt(pr.comments);
      const detail = excerpt === "" ? `${refKey(pr.ref)} 带有 ${MERGE_QUEUE_LABELS.actionRequired} 标签` : excerpt;
      return {
        kind: "evicted",
        detail,
        reason: pr.mergeable === "CONFLICTING" ? "conflict" : null,
        attemptsAtHead: 1,
      };
    }
    if (marker.head === currentHead) {
      const excerpt = commentExcerpt(marker.comment);
      const attemptsAtHead = Math.max(1, queueMarkerCountAtHead(pr.comments, currentHead));
      if (marker.kind === "conflict") {
        const detail = excerpt === "" ? `${refKey(pr.ref)} 在 merge queue 事务中与目标分支存在合并冲突` : excerpt;
        return { kind: "evicted", detail, reason: "conflict", attemptsAtHead };
      }
      const detail = excerpt === "" ? `${refKey(pr.ref)} 带有 ${MERGE_QUEUE_LABELS.actionRequired} 标签` : excerpt;
      return {
        kind: "evicted",
        detail,
        reason: marker.reason ?? (pr.mergeable === "CONFLICTING" ? "conflict" : null),
        attemptsAtHead,
      };
    }
  }
  const hasProcessing = labels.includes(MERGE_QUEUE_LABELS.processing);
  const hasReady = labels.includes(MERGE_QUEUE_LABELS.ready);
  if (labels.includes(MERGE_QUEUE_LABELS.preparing)) {
    if (hasProcessing) {
      const behind =
        behindBy !== undefined && behindBy !== null
          ? behindBy > 0
          : pr.mergeStateStatus === "BEHIND" || pr.mergeStateStatus === "DIRTY" || pr.mergeable === "CONFLICTING";
      const cacheDirty = pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY";
      const cacheUnknown = pr.mergeable === "UNKNOWN" || pr.mergeStateStatus === "UNKNOWN";
      if (!behind) {
        return {
          kind: "transaction_active",
          mode: "label",
          conflict: null,
          rebasing: false,
          unsettledCache: cacheDirty || cacheUnknown,
        };
      }
      const conflictHead = latestMarkerHead(pr.comments, CONFLICT_MARKER);
      if (conflictHead === currentHead || cacheDirty) {
        const excerpt = conflictCommentExcerpt(pr) ?? latestCommentExcerpt(pr.comments);
        const conflict = excerpt === "" ? `${refKey(pr.ref)} 在 merge queue 事务中与目标分支存在合并冲突` : excerpt;
        return { kind: "transaction_active", mode: "label", conflict, rebasing: false, unsettledCache: false };
      }
      return { kind: "transaction_active", mode: "label", conflict: null, rebasing: true, unsettledCache: false };
    }
    if (hasReady) {
      return { kind: "queued_for_turn", mode: "label" };
    }
    return { kind: "idle" };
  }
  if (hasProcessing || hasReady) {
    return { kind: "in_queue", mode: "label", state: hasProcessing ? "processing" : "ready" };
  }
  return { kind: "idle" };
}

async function rootEvidence(root: IssueData, treePrs: TreeStatus["treePrs"], deps: TreeDeps): Promise<TransitAssessment | null> {
  const body = parseIssue(root.body, { repo: root.ref.repo, hasParent: false }).value;
  if (body?.kind !== "standard") return null;
  const rootRepo = codeRepo(root.body, root.ref.repo);
  const transit = treePrs.find((t) => sameRepo(t.repo, rootRepo));
  if (transit === undefined) return null;
  const pr = await deps.getPr(transit.pr);
  const { check, problems } = await deps.runCheck({ kind: "pr", pr, issue: root, body });
  if (!check.complete) return evidenceGap(pr.ref, check);
  const errorProblems = problems.filter((p) => p.severity === "error");
  if (errorProblems.length > 0) return { kind: "blocked", problems: errorProblems };
  if (!check.outcomes.some((x) => x.proof.kind === "records")) return null;
  const packProblems = transitPackProblems(pr, body, check);
  const latest = latestPack(pr.comments);
  if (packProblems.length > 0 || latest === null) {
    return { kind: "needs_evidence_publish", target: pr.ref, reason: packProblems.map((p) => p.message).join("；") };
  }
  return evidenceReviewGap(pr.ref, pr.comments, latest.url, async () => check);
}

type OpenPrEntry = {
  readonly pr: PrData;
  readonly mode: MergeQueueMode;
  readonly behindBy: number | null | undefined;
  readonly mq: PrMergeQueueState;
  readonly rankKey: string;
};

function hasAnyLockLabel(pr: PrData): boolean {
  const labels = pr.labels ?? [];
  return QUEUE_LOCK_LABELS.some((l) => labels.includes(l));
}

function isUnrecoverableEvicted(entry: OpenPrEntry): boolean {
  if (entry.mq.kind !== "evicted") return false;
  if (entry.mode !== "label") return true;
  return (
    entry.mq.reason === null ||
    !RECOVERABLE_EVICT_REASONS.has(entry.mq.reason) ||
    entry.mq.attemptsAtHead >= MAX_RECOVERABLE_EVICTIONS_PER_HEAD
  );
}

function evictedDiagnostic(entry: OpenPrEntry): Diagnostic {
  const ev = entry.mq as Extract<PrMergeQueueState, { readonly kind: "evicted" }>;
  const extra = ev.attemptsAtHead >= MAX_RECOVERABLE_EVICTIONS_PER_HEAD ? `（同 HEAD 已连续移出 ${ev.attemptsAtHead} 次）` : "";
  return err(refKey(entry.pr.ref), `merge queue 已移出：${ev.detail}${extra}`);
}

function isLabelReady(entry: OpenPrEntry): boolean {
  return entry.mq.kind === "transaction_active" && entry.mq.conflict === null && !entry.mq.rebasing && !entry.mq.unsettledCache;
}

function activeConflictFor(entry: OpenPrEntry, detailText: string): TransitConflict {
  return {
    pr: entry.pr.ref,
    repo: entry.pr.ref.repo,
    baseBranch: entry.pr.baseRefName || entry.pr.defaultBranch || "main",
    headRefName: entry.pr.headRefName,
    headRefOid: entry.pr.headRefOid,
    detail: detailText,
  };
}

export async function assessTransit(
  graph: TallyGraph,
  deps: TreeDeps = TREE_DEPS,
  tickCache?: TickCache,
): Promise<TransitAssessment> {
  const d = memoized(deps, tickCache);
  const root = await d.getIssue(graph.root);
  if (root.state === "CLOSED" && root.subIssues.every((s) => s.state === "CLOSED")) return { kind: "closed" };

  const isTree = isRootText(root.body);
  const subs = await Promise.all(root.subIssues.map((s) => d.getIssue(s.ref)));
  const acceptances = isTree
    ? subs.flatMap((issue) => {
        const body = parseIssue(issue.body, { repo: issue.ref.repo, hasParent: true }).value;
        return body?.kind === "integration" ? [{ issue, body }] : [];
      })
    : [];
  const items = [...(isTree ? [] : [root]), ...subs.filter((s) => !acceptances.some((a) => sameRef(a.issue.ref, s.ref)))];
  const cache = tickCache?.mergedPrs ?? new Map<string, MergedPr[]>();
  const unmerged: string[] = [];
  for (const item of items) {
    if (item.state === "CLOSED") continue;
    if ((await d.transitMerge(item, cache)) === null) unmerged.push(refKey(item.ref));
  }
  if (unmerged.length > 0) return { kind: "waiting_items", unmerged };

  const status = await treeStatus(graph.root, d, { deferEvidence: true });
  if (status.missingTreePrRepos.length > 0) return { kind: "needs_transit_prs", missingRepos: status.missingTreePrRepos };

  const rawOpenPrs = await Promise.all(status.treePrs.map((t) => d.getPr(t.pr)));
  const openPrs = [...rawOpenPrs].sort((a, b) => {
    const ka = repoKey(a.ref.repo).toLowerCase();
    const kb = repoKey(b.ref.repo).toLowerCase();
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const openPrHeads = openPrs.map((pr) => `${repoKey(pr.ref.repo)}@${pr.headRefOid}`).join(",");
  const headsField = openPrHeads !== "" ? { openPrHeads } : {};

  if (hasGhcLabel(root.labels)) {
    const missingCloses = openPrs.flatMap((pr) => {
      const missing = missingTreePrCloses(pr, root);
      return missing.length > 0 ? [{ pr: pr.ref, missing }] : [];
    });
    if (missingCloses.length > 0) return { kind: "needs_transit_pr_sync", prs: missingCloses, ...headsField };
  }

  const isExpressBug = hasBugLabel(root.labels) && status.repos.length <= 1;

  const openEntries: OpenPrEntry[] = [];
  for (const pr of openPrs) {
    const labels = pr.labels ?? [];
    const mode: MergeQueueMode =
      d.queueMode !== undefined
        ? await d.queueMode(pr.ref.repo, pr)
        : pr.isMergeQueueEnabled === true || pr.isInMergeQueue === true
          ? "native"
          : QUEUE_LOCK_LABELS.some((l) => labels.includes(l))
            ? "label"
            : "direct";
    const hasPreparing = labels.includes(MERGE_QUEUE_LABELS.preparing);
    const hasProcessing = labels.includes(MERGE_QUEUE_LABELS.processing);
    const baseBranch = pr.baseRefName || pr.defaultBranch || "main";
    let behindBy: number | null | undefined;
    if (d.prBehindBy !== undefined) {
      if (mode === "label" && hasPreparing && hasProcessing) {
        behindBy = await d.prBehindBy(pr.ref, baseBranch, pr.headRefOid);
      } else if (
        (mode === "direct" || (isExpressBug && mode === "label" && !hasPreparing)) &&
        (pr.mergeStateStatus === "DIRTY" ||
          pr.mergeStateStatus === "UNKNOWN" ||
          pr.mergeable === "CONFLICTING" ||
          pr.mergeable === "UNKNOWN")
      ) {
        behindBy = await d.prBehindBy(pr.ref, baseBranch, pr.headRefOid);
      }
    }
    openEntries.push({
      pr,
      mode,
      behindBy,
      mq: prMergeQueueState(pr, behindBy),
      rankKey: repoKey(pr.ref.repo).toLowerCase(),
    });
  }

  const openUncommittedPreparingPrs = openEntries
    .filter((x) => (x.pr.labels ?? []).includes(MERGE_QUEUE_LABELS.preparing))
    .map((x) => x.pr.ref);
  const openLabel = openEntries.filter((x) => x.mode === "label");
  const openDirect = openEntries.filter((x) => x.mode === "direct");
  const openNative = openEntries.filter((x) => x.mode === "native");

  const evaluateEvidence = async (): Promise<TransitAssessment | null> => {
    const acceptance = acceptances[0];
    const evidence = isTree
      ? acceptance === undefined
        ? null
        : await treeEvidence(acceptance.issue, acceptance.body, status, graph.transitBranch, d)
      : await rootEvidence(root, status.treePrs, d);
    if (evidence === null) return null;
    if (evidence.kind === "blocked") {
      return {
        ...evidence,
        ...(openUncommittedPreparingPrs.length > 0 ? { releaseQueuePrs: openUncommittedPreparingPrs } : {}),
        ...headsField,
      };
    }
    return { ...evidence, ...headsField };
  };

  const assessDirectPrs = (entries: readonly OpenPrEntry[]): TransitAssessment | null => {
    const conflicts: TransitConflict[] = [];
    const unsettledReasons: string[] = [];
    for (const x of entries) {
      const cacheDirty = x.pr.mergeable === "CONFLICTING" || x.pr.mergeStateStatus === "DIRTY";
      const cacheUnknown = x.pr.mergeable === "UNKNOWN" || x.pr.mergeStateStatus === "UNKNOWN";
      if (x.behindBy === 0 && (cacheDirty || cacheUnknown)) {
        unsettledReasons.push(`${refKey(x.pr.ref)}: mergeable = ${x.pr.mergeable}（GitHub 正在更新可合并性缓存，稍后重试）`);
        continue;
      }
      if (cacheDirty) {
        const excerpt = conflictCommentExcerpt(x.pr);
        const detail =
          excerpt === null
            ? "mergeable = CONFLICTING（存在合并冲突，需在中转分支解决冲突）"
            : `mergeable = CONFLICTING（存在合并冲突，需在中转分支解决冲突）：${excerpt}`;
        conflicts.push(activeConflictFor(x, detail));
        continue;
      }
      if (cacheUnknown) {
        unsettledReasons.push(`${refKey(x.pr.ref)}: mergeable = UNKNOWN（GitHub 正在计算可合并性，稍后重试）`);
      }
    }
    if (conflicts.length > 0) {
      return {
        kind: "needs_conflict_resolution",
        head: conflicts
          .map((c) => `${repoKey(c.repo)}@${c.headRefOid}`)
          .sort()
          .join(","),
        conflicts,
        ...headsField,
      };
    }
    if (unsettledReasons.length > 0) {
      return { kind: "waiting_ci", reasons: unsettledReasons, ...headsField };
    }
    return null;
  };

  const assessChecks = (prs: readonly PrData[]): TransitAssessment | null => {
    const checked = prs.map((pr) => ({ pr, ...classifyChecks(pr.checks) }));
    const failing = checked.filter((c) => c.failedChecks.length > 0);
    if (failing.length > 0) {
      return {
        kind: "ci_failed",
        head: failing
          .map((c) => `${repoKey(c.pr.ref.repo)}@${c.pr.headRefOid}`)
          .sort()
          .join(","),
        failedChecks: [...new Set(failing.flatMap((c) => c.failedChecks))],
        prs: failing.map((c) => c.pr.ref),
        ...headsField,
      };
    }
    const pending = checked.flatMap((c) => c.pendingChecks.map((name) => `${refKey(c.pr.ref)} ${name}：pending`));
    if (pending.length > 0) return { kind: "waiting_ci", reasons: pending, ...headsField };
    return null;
  };

  if (isExpressBug) {
    if (openUncommittedPreparingPrs.length > 0) {
      return {
        kind: "needs_queue_release",
        prs: openUncommittedPreparingPrs,
        reason: "bug 快速通道无需持有 preparing 事务锁，释放残留 preparing 锁后直通验证与快速合入",
        ...headsField,
      };
    }
    const inQueue = openEntries.filter((x) => x.mq.kind === "in_queue");
    if (inQueue.length > 0) {
      return {
        kind: "waiting_merge_queue",
        prs: inQueue.map((x) => ({
          pr: x.pr.ref,
          mode: x.mode === "native" ? ("native" as const) : ("label" as const),
          state: x.mq.kind === "in_queue" ? x.mq.state : "ready",
        })),
        ...headsField,
      };
    }
    const unrecoverable = openEntries.filter(isUnrecoverableEvicted);
    if (unrecoverable.length > 0) {
      return {
        kind: "blocked",
        problems: unrecoverable.map(evictedDiagnostic),
        ...headsField,
      };
    }
    const evictedConflicts = openLabel.filter(
      (x) => x.mq.kind === "evicted" && (x.mq.reason === "conflict" || x.mq.reason === "patch_changed"),
    );
    if (evictedConflicts.length > 0) {
      const conflicts = evictedConflicts.map((x) => {
        const ev = x.mq as Extract<PrMergeQueueState, { readonly kind: "evicted" }>;
        const detail =
          ev.reason === "patch_changed"
            ? `merge queue 移出（patch_changed），rebase 后补丁变化，需在中转分支 rebase 后重验：${ev.detail}`
            : `merge queue 移出（conflict），需在中转分支 rebase 并解决冲突：${ev.detail}`;
        return activeConflictFor(x, detail);
      });
      return {
        kind: "needs_conflict_resolution",
        head: conflicts
          .map((c) => `${repoKey(c.repo)}@${c.headRefOid}`)
          .sort()
          .join(","),
        conflicts,
        ...headsField,
      };
    }
    const directIssue = assessDirectPrs(openEntries);
    if (directIssue !== null) return directIssue;
    const ciIssue = assessChecks(openPrs);
    if (ciIssue !== null) return ciIssue;
    const evidence = await evaluateEvidence();
    if (evidence !== null) return evidence;
    if (status.blocking.length > 0) {
      return { kind: "blocked", problems: status.blocking, ...headsField };
    }
    if (status.waiting.length > 0) {
      return { kind: "waiting_ci", reasons: status.waiting.map((p) => `${p.where}: ${p.message}`), ...headsField };
    }
    return { kind: "ready_to_land", treePrs: status.treePrs, repos: status.repos, ...headsField };
  }

  const anyLabelCommitting = openLabel.some((x) => x.mq.kind === "in_queue");
  let someRepoMerged = false;
  if (!anyLabelCommitting && openPrs.length > 0 && status.repos.length > openPrs.length) {
    for (const r of status.repos) {
      if (openPrs.some((p) => sameRepo(p.ref.repo, r))) continue;
      if ((await d.prsFrom(r, graph.transitBranch, "merged")).length > 0) {
        someRepoMerged = true;
        break;
      }
    }
  }

  if (openPrs.length > 0 && (anyLabelCommitting || someRepoMerged)) {
    if (openDirect.length > 0) {
      const directIssue = assessDirectPrs(openDirect);
      if (directIssue !== null) return directIssue;
      const directCi = assessChecks(openDirect.map((x) => x.pr));
      if (directCi !== null) return directCi;
      const evidence = await evaluateEvidence();
      if (evidence !== null) return evidence;
      if (status.blocking.length > 0) {
        return {
          kind: "blocked",
          problems: status.blocking,
          ...(openUncommittedPreparingPrs.length > 0 ? { releaseQueuePrs: openUncommittedPreparingPrs } : {}),
          ...headsField,
        };
      }
      if (status.waiting.length > 0) {
        return { kind: "waiting_ci", reasons: status.waiting.map((p) => `${p.where}: ${p.message}`), ...headsField };
      }
      return { kind: "ready_to_land", treePrs: status.treePrs, repos: status.repos, ...headsField };
    }

    const stillPrepLabel = openLabel.filter((x) => x.mq.kind === "transaction_active");
    if (stillPrepLabel.length > 0) {
      const unreadyPrep = stillPrepLabel.find((x) => !isLabelReady(x));
      if (unreadyPrep !== undefined && unreadyPrep.mq.kind === "transaction_active") {
        if (unreadyPrep.mq.conflict !== null) {
          return {
            kind: "needs_conflict_resolution",
            head: `${repoKey(unreadyPrep.pr.ref.repo)}@${unreadyPrep.pr.headRefOid}`,
            conflicts: [
              activeConflictFor(
                unreadyPrep,
                `merge queue 事务持有中存在合并冲突，需在锁内于中转分支解决冲突：${unreadyPrep.mq.conflict}`,
              ),
            ],
            ...headsField,
          };
        }
        if (unreadyPrep.mq.rebasing) {
          return {
            kind: "waiting_merge_queue",
            prs: [{ pr: unreadyPrep.pr.ref, mode: "label", state: "rebasing" }],
            ...headsField,
          };
        }
        return {
          kind: "waiting_merge_queue",
          prs: [{ pr: unreadyPrep.pr.ref, mode: "label", state: "settling" }],
          ...headsField,
        };
      }
      const prepCi = assessChecks(stillPrepLabel.map((x) => x.pr));
      if (prepCi !== null) return prepCi;
      const evidence = await evaluateEvidence();
      if (evidence !== null) return evidence;
      if (status.blocking.length > 0) {
        return {
          kind: "blocked",
          problems: status.blocking,
          ...(openUncommittedPreparingPrs.length > 0 ? { releaseQueuePrs: openUncommittedPreparingPrs } : {}),
          ...headsField,
        };
      }
      if (status.waiting.length > 0) {
        return { kind: "waiting_ci", reasons: status.waiting.map((p) => `${p.where}: ${p.message}`), ...headsField };
      }
      return { kind: "ready_to_land", treePrs: status.treePrs, repos: status.repos, ...headsField };
    }

    const unlockedOpenLabel = openLabel.filter((x) => x.mq.kind !== "in_queue");
    if (unlockedOpenLabel.length > 0) {
      const ru = unlockedOpenLabel[0]!;
      const highHeld = openLabel.filter((rh) => rh.rankKey > ru.rankKey && hasAnyLockLabel(rh.pr));
      if (highHeld.length > 0) {
        return {
          kind: "waiting_merge_queue",
          prs: highHeld.map((rh) => ({
            pr: rh.pr.ref,
            mode: "label" as const,
            state: rh.mq.kind === "in_queue" ? rh.mq.state : "processing",
          })),
          ...headsField,
        };
      }
      if (isUnrecoverableEvicted(ru)) {
        return {
          kind: "blocked",
          problems: [evictedDiagnostic(ru)],
          ...(openUncommittedPreparingPrs.length > 0 ? { releaseQueuePrs: openUncommittedPreparingPrs } : {}),
          ...headsField,
        };
      }
      if (ru.mq.kind === "queued_for_turn") {
        return {
          kind: "waiting_merge_queue",
          prs: [{ pr: ru.pr.ref, mode: "label", state: "queued_for_turn" }],
          ...headsField,
        };
      }
      return { kind: "needs_queue_begin", prs: [ru.pr.ref], ...headsField };
    }

    return {
      kind: "waiting_merge_queue",
      prs: openLabel.map((x) => ({
        pr: x.pr.ref,
        mode: "label" as const,
        state: x.mq.kind === "in_queue" ? x.mq.state : "processing",
      })),
      ...headsField,
    };
  }

  const unrecoverable = openEntries.filter(isUnrecoverableEvicted);
  if (unrecoverable.length > 0) {
    return {
      kind: "blocked",
      problems: unrecoverable.map(evictedDiagnostic),
      ...(openUncommittedPreparingPrs.length > 0 ? { releaseQueuePrs: openUncommittedPreparingPrs } : {}),
      ...headsField,
    };
  }

  const firstUnreadyLabel = openLabel.find((x) => !isLabelReady(x));
  if (firstUnreadyLabel !== undefined) {
    const labels = firstUnreadyLabel.pr.labels ?? [];
    const holdsLock =
      labels.includes(MERGE_QUEUE_LABELS.processing) && labels.includes(MERGE_QUEUE_LABELS.preparing);
    if (!holdsLock && firstUnreadyLabel.mq.kind !== "queued_for_turn") {
      const highWithLocks = openLabel.filter((rh) => rh.rankKey > firstUnreadyLabel.rankKey && hasAnyLockLabel(rh.pr));
      if (highWithLocks.length > 0) {
        return {
          kind: "needs_queue_release",
          prs: highWithLocks.map((rh) => rh.pr.ref),
          reason: `释放高序仓库锁以按全序先获取 ${refKey(firstUnreadyLabel.pr.ref)} 的 merge queue 事务锁`,
          ...headsField,
        };
      }
    }
    if (firstUnreadyLabel.mq.kind === "idle" || firstUnreadyLabel.mq.kind === "evicted") {
      return { kind: "needs_queue_begin", prs: [firstUnreadyLabel.pr.ref], ...headsField };
    }
    if (firstUnreadyLabel.mq.kind === "queued_for_turn") {
      return {
        kind: "waiting_merge_queue",
        prs: [{ pr: firstUnreadyLabel.pr.ref, mode: "label", state: "queued_for_turn" }],
        ...headsField,
      };
    }
    if (firstUnreadyLabel.mq.kind === "transaction_active") {
      if (firstUnreadyLabel.mq.conflict !== null) {
        return {
          kind: "needs_conflict_resolution",
          head: `${repoKey(firstUnreadyLabel.pr.ref.repo)}@${firstUnreadyLabel.pr.headRefOid}`,
          conflicts: [
            activeConflictFor(
              firstUnreadyLabel,
              `merge queue 事务持有中存在合并冲突，需在锁内于中转分支解决冲突：${firstUnreadyLabel.mq.conflict}`,
            ),
          ],
          ...headsField,
        };
      }
      if (firstUnreadyLabel.mq.rebasing) {
        return {
          kind: "waiting_merge_queue",
          prs: [{ pr: firstUnreadyLabel.pr.ref, mode: "label", state: "rebasing" }],
          ...headsField,
        };
      }
      return {
        kind: "waiting_merge_queue",
        prs: [{ pr: firstUnreadyLabel.pr.ref, mode: "label", state: "settling" }],
        ...headsField,
      };
    }
  }

  const nativeInQueue = openNative.filter((x) => x.mq.kind === "in_queue");
  if (nativeInQueue.length > 0) {
    return {
      kind: "waiting_merge_queue",
      prs: nativeInQueue.map((x) => ({
        pr: x.pr.ref,
        mode: "native" as const,
        state: x.mq.kind === "in_queue" ? x.mq.state : "QUEUED",
      })),
      ...headsField,
    };
  }

  const nonLabelIdle = [...openDirect, ...openNative.filter((x) => x.mq.kind !== "in_queue")];
  const nonLabelIssue = assessDirectPrs(nonLabelIdle);
  if (nonLabelIssue !== null) return nonLabelIssue;

  const ciIssue = assessChecks(openPrs);
  if (ciIssue !== null) return ciIssue;

  const evidence = await evaluateEvidence();
  if (evidence !== null) return evidence;

  if (status.blocking.length > 0) {
    return {
      kind: "blocked",
      problems: status.blocking,
      ...(openUncommittedPreparingPrs.length > 0 ? { releaseQueuePrs: openUncommittedPreparingPrs } : {}),
      ...headsField,
    };
  }
  if (status.waiting.length > 0) {
    return { kind: "waiting_ci", reasons: status.waiting.map((p) => `${p.where}: ${p.message}`), ...headsField };
  }
  return { kind: "ready_to_land", treePrs: status.treePrs, repos: status.repos, ...headsField };
}

export type BeginTransactionDeps = {
  readonly ensureLabel: (repo: Repo, name: string, color?: string, description?: string) => Promise<void>;
  readonly addLabels: (ref: Ref, labels: readonly string[]) => Promise<void>;
  readonly removeLabel?: (ref: Ref, label: string) => Promise<void>;
};

const BEGIN_TRANSACTION_DEPS: BeginTransactionDeps = { ensureLabel, addLabels, removeLabel };

export async function beginTransitTransaction(
  prs: readonly Ref[],
  deps: BeginTransactionDeps = BEGIN_TRANSACTION_DEPS,
): Promise<void> {
  const ensured = new Set<string>();
  for (const pr of prs) {
    const key = repoKey(pr.repo);
    if (!ensured.has(key)) {
      await deps.ensureLabel(
        pr.repo,
        MERGE_QUEUE_LABELS.preparing,
        "fbca04",
        "Transaction open: holding merge queue slot during CI fix and acceptance",
      );
      ensured.add(key);
    }
    if (deps.removeLabel !== undefined) {
      await deps.removeLabel(pr, MERGE_QUEUE_LABELS.actionRequired);
    }
    await deps.addLabels(pr, [MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready]);
  }
}

export type ReleaseTransactionDeps = {
  readonly removeLabel: (ref: Ref, label: string) => Promise<void>;
};

const RELEASE_TRANSACTION_DEPS: ReleaseTransactionDeps = { removeLabel };

const QUEUE_LOCK_LABELS = [
  MERGE_QUEUE_LABELS.ready,
  MERGE_QUEUE_LABELS.processing,
  MERGE_QUEUE_LABELS.preparing,
] as const;

export async function releaseTransitTransaction(
  prs: readonly Ref[],
  deps: ReleaseTransactionDeps = RELEASE_TRANSACTION_DEPS,
): Promise<void> {
  for (const pr of prs) {
    for (const label of QUEUE_LOCK_LABELS) {
      await deps.removeLabel(pr, label);
    }
  }
}

export type HeldTransitPrsDeps = {
  readonly prsFrom: (repo: Repo, head: string, state: "open" | "merged") => Promise<Ref[]>;
  readonly prQueueSnapshot: (ref: Ref) => Promise<PrQueueSnapshot>;
};

const HELD_TRANSIT_PRS_DEPS: HeldTransitPrsDeps = { prsFrom, prQueueSnapshot };

export async function openHeldTransitPrs(
  graph: TallyGraph,
  deps: HeldTransitPrsDeps = HELD_TRANSIT_PRS_DEPS,
): Promise<readonly Ref[]> {
  const seen = new Set<string>();
  const held: Ref[] = [];
  for (const repo of graph.repos) {
    const open = await deps.prsFrom(repo, graph.transitBranch, "open");
    for (const prRef of open) {
      const key = refKey(prRef);
      if (seen.has(key)) continue;
      seen.add(key);
      const snap = await deps.prQueueSnapshot(prRef);
      if (snap.state === "OPEN" && snap.labels.includes(MERGE_QUEUE_LABELS.preparing)) {
        held.push(prRef);
      }
    }
  }
  return held;
}

export async function openMissingTreePrs(rootRef: Ref, repos: readonly Repo[]): Promise<readonly OpenedTreePr[]> {
  return openTreePrs(rootRef, repos);
}

export async function syncOpenTreePrCloses(rootRef: Ref, prs: readonly Ref[]): Promise<readonly SyncedTreePrCloses[]> {
  return syncTreePrCloses(rootRef, prs);
}

export async function replayTargetEvidence(target: Ref, opts?: ReplayOptions): Promise<ReplayReport> {
  return replayEvidence(target, opts);
}

export async function publishTargetEvidence(target: Ref): Promise<PublishEvidenceResult> {
  const t = await resolvePublishTarget(target);
  const { check, problems } = await runCheck(t);
  const errorProblems = problems.filter((p) => p.severity === "error");
  const ok = check.complete && errorProblems.length === 0;
  if (t.kind === "pr" && ok && check.outcomes.every((x) => x.proof.kind === "test")) {
    return { kind: "skipped_test_only" };
  }
  const loaded = await loadRecordsDetailed(t.issue.ref);
  const dirs = new Map(loaded.records.map((x) => [x.record.id, x.dir]));
  const linked = new Map<string, { record: EvidenceRecord; dir: string }>();
  for (const r of check.outcomes) {
    if (r.proof.kind !== "records") continue;
    for (const s of r.proof.steps) {
      if (s.status.kind !== "linked") continue;
      const dir = dirs.get(s.status.record.id);
      if (dir !== undefined) linked.set(s.status.record.id, { record: s.status.record, dir });
    }
  }
  const share = Math.floor(40000 / Math.max(1, 2 * linked.size));
  const det: RecordDetail[] = [];
  for (const { record, dir } of linked.values()) {
    det.push({ record, stdout: await tail(dir, "stdout", 40, share), stderr: await tail(dir, "stderr", 40, share) });
  }
  det.sort((a, b) => (a.record.startedAt < b.record.startedAt ? -1 : 1));
  const hits = det.flatMap((x) => [
    ...(x.record.capture.kind === "run" ? scanSecrets(`${x.record.id} command`, x.record.capture.command) : []),
    ...scanSecrets(`${x.record.id} shows`, x.record.shows),
    ...scanSecrets(`${x.record.id} operated`, x.record.operated ?? ""),
    ...(x.record.capture.kind === "run" ? scanSecrets(`${x.record.id} quotes`, x.record.capture.quotes.join("\n")) : []),
    ...scanSecrets(`${x.record.id} stdout`, x.stdout.text),
    ...scanSecrets(`${x.record.id} stderr`, x.stderr.text),
  ]);
  if (hits.length > 0) {
    return { kind: "blocked_secrets", reasons: hits.map((h) => `疑似凭据（${h.kind}）在 ${h.where} 第 ${h.line} 行`) };
  }
  const pack = toPack(check, new Date().toISOString());
  const destination = t.kind === "pr" ? t.pr.ref : t.issue.ref;
  const url = await postComment(destination, renderPack(pack, det, check));
  return {
    kind: "published",
    ok,
    url,
    reasons: [...check.reasons, ...errorProblems.map((p) => `${p.where}: ${p.message}`)],
  };
}

export async function postReviewVerdict(
  prRef: Ref,
  verdict: Verdict,
  body: string,
  design: string | null = null,
): Promise<PostedVerdict> {
  const pr = await getPr(prRef);
  const target = checkIdentity(pr, null).target;
  if (target === null || target.kind !== "issue") {
    throw new Error(`${refKey(prRef)} 缺少有效 Closes issue 引用`);
  }
  const issue = await getIssue(target.issue);
  const { patchId, patchIdU0 } = await prPatchIds(prRef);
  const header = headerFor(pr, issue, verdictText(verdict), design, patchId, patchIdU0);
  const commentBody = body.trim() === "" ? header : `${header}\n\n${body.trim()}`;
  const url = await postComment(prRef, commentBody);
  return { header, url, patchId, patchIdU0 };
}

export async function postEvidenceVerdict(target: Ref, verdict: EvidenceVerdict, body: string): Promise<PostedEvidenceVerdict> {
  const t = await resolvePublishTarget(target);
  const where = t.kind === "pr" ? t.pr.ref : t.issue.ref;
  const comments = t.kind === "pr" ? t.pr.comments : t.issue.comments;
  const { header, pack, records } = evidenceHeaderFor(comments, refKey(where), verdict);
  const url = await postComment(where, body.trim() === "" ? header : `${header}\n\n${body.trim()}`);
  return { header, url, pack, records };
}

export async function landItemPr(
  prRef: Ref,
  issueRef: Ref,
  opts: { readonly checkout?: string | null; readonly pollSeconds?: number; readonly timeoutSeconds?: number } = {},
): Promise<LandOutcome> {
  return landPrDetailed(prRef, {
    issue: issueRef,
    checkout: opts.checkout ?? null,
    pollSeconds: opts.pollSeconds ?? 20,
    timeoutSeconds: opts.timeoutSeconds ?? 1800,
  });
}

export async function landIssueTree(
  rootRef: Ref,
  opts: { readonly pollSeconds?: number; readonly timeoutSeconds?: number; readonly enqueueOnly?: boolean } = {},
): Promise<TreeLandOutcome> {
  return landTreeDetailed(rootRef, {
    pollSeconds: opts.pollSeconds ?? 20,
    timeoutSeconds: opts.timeoutSeconds ?? 1800,
    ...(opts.enqueueOnly !== undefined ? { enqueueOnly: opts.enqueueOnly } : {}),
  });
}

export function isPackPublishedComplete(issue: IssueData): { readonly published: boolean; readonly url: string | null } {
  const parsed = parseIssue(issue.body, { repo: issue.ref.repo, hasParent: issue.parent !== null }).value;
  if (parsed === null || parsed.kind === "no-code") return { published: false, url: null };
  const latest = issue.comments
    .flatMap((c) => {
      const pack = parsePack(c.body);
      return pack === null ? [] : [{ pack, url: c.url }];
    })
    .at(-1);
  if (latest === undefined) return { published: false, url: null };
  const ok = packComplete(latest.pack) && latest.pack.outcomesRev === outcomesDigest(parsed.outcomes);
  return { published: ok, url: latest.url };
}

export function outcomeCountSummary(check: CheckResult): { readonly linked: number; readonly total: number } {
  return {
    linked: check.outcomes.filter((x) => outcomeVerdict(x) === "linked").length,
    total: check.expectedOutcomeCount,
  };
}

export type CreateChildIssueInput = {
  readonly parent: Ref;
  readonly repo: Repo;
  readonly title: string;
  readonly body: string;
  readonly parentNodeId?: string;
};

export type CreateChildIssueDeps = {
  readonly getIssue: (ref: Ref) => Promise<IssueData>;
  readonly ensureLabel: (repo: Repo, name: string, color?: string, description?: string) => Promise<void>;
  readonly createIssue: (
    repo: Repo,
    title: string,
    body: string,
    labels: readonly string[],
  ) => Promise<{ readonly ref: Ref; readonly nodeId: string; readonly url: string }>;
  readonly attachSubIssue: (parentNodeId: string, childNodeId: string) => Promise<void>;
};

const CREATE_CHILD_ISSUE_DEPS: CreateChildIssueDeps = {
  getIssue,
  ensureLabel,
  createIssue: createManagedIssueOnGitHub,
  attachSubIssue: attachSubIssueOnGitHub,
};

export async function createChildIssue(
  input: CreateChildIssueInput,
  deps: CreateChildIssueDeps = CREATE_CHILD_ISSUE_DEPS,
): Promise<{ readonly issue: IssueData; readonly node: TallyNodeSpec }> {
  const title = input.title.trim();
  if (title === "") throw new UsageError("issue title 不能为空");
  if (input.body.trim() === "") throw new UsageError("issue body 不能为空");
  if (isRootText(input.body)) {
    throw new UsageError("子 issue 正文不能使用树根模板（树形：）");
  }
  const parsed = parseIssue(input.body, { repo: input.repo, hasParent: true });
  const errors = parsed.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0 || parsed.value === null) {
    const diagnostics =
      errors.length > 0
        ? errors.map((d) => `${d.where}: ${d.message}`)
        : ["正文未能解析为合法的 child issue 契约"];
    throw new UsageError(`child issue 契约检查失败（${diagnostics.length} 个错误）：${diagnostics.join("；")}`, {
      diagnostics,
      nextSteps: ["按 ghc template --role <角色> --scene <场景> 补齐正文后重试"],
    });
  }
  const declaredRepo = codeRepo(input.body, input.repo);
  if (!sameRepo(declaredRepo, input.repo)) {
    throw new UsageError(
      `child issue 上下文 **Repo**（${repoKey(declaredRepo)}）必须与目标仓库（${repoKey(input.repo)}）一致`,
      {
        nextSteps: [`将正文 ## 上下文 的 **Repo** 改为 ${repoKey(input.repo)}，或在目标仓创建独立顶层 issue`],
      },
    );
  }
  let parentIssue: IssueData | null = null;
  if (!sameRepo(input.repo, input.parent.repo)) {
    parentIssue = await deps.getIssue(input.parent);
    if (!isRootText(parentIssue.body)) {
      const parentCodeRepo = codeRepo(parentIssue.body, parentIssue.ref.repo);
      if (!sameRepo(input.repo, parentCodeRepo)) {
        throw new UsageError(
          `单 issue 根（${refKey(input.parent)}，代码仓 ${repoKey(parentCodeRepo)}）禁止挂载跨仓 sub-issue（目标仓 ${repoKey(input.repo)}）；请在 ${repoKey(input.repo)} 创建独立顶层 issue 并通过 Depends on 等待`,
          {
            nextSteps: [`在 ${repoKey(input.repo)} 使用独立 issue 模板创建 parent=null 的顶层受管 issue`],
          },
        );
      }
    } else {
      const parentShape = shapeOf(parentIssue.body);
      if (isDynamicFindingChild(parentShape, parsed.value.kind, input.body)) {
        const existingSubs = await Promise.all(parentIssue.subIssues.map((s) => deps.getIssue(s.ref)));
        const plannedRepos = plannedReposOfTree(
          parentIssue.ref.repo,
          parentShape,
          existingSubs.map((s) => ({ repo: s.ref.repo, text: s.body })),
        );
        if (!plannedRepos.some((r) => sameRepo(r, input.repo))) {
          throw new UsageError(
            `运行时发现的树外跨仓 bug（${repoKey(input.repo)}）禁止挂入本树 ${refKey(input.parent)}（本树计划仓库：${plannedRepos.map(repoKey).join("、")}）；请在 ${repoKey(input.repo)} 创建独立顶层 issue 并通过 Depends on 等待`,
            {
              nextSteps: [`在 ${repoKey(input.repo)} 使用独立 issue 模板创建 parent=null 的顶层受管 issue`],
            },
          );
        }
      }
    }
  }
  const parentNodeId = input.parentNodeId ?? parentIssue?.nodeId ?? (await deps.getIssue(input.parent)).nodeId;
  await deps.ensureLabel(input.repo, GHC_LABEL);
  const created = await deps.createIssue(input.repo, title, input.body, [GHC_LABEL]);
  await deps.attachSubIssue(parentNodeId, created.nodeId);
  const createdAt = new Date().toISOString();
  const issue: IssueData = {
    ref: created.ref,
    nodeId: created.nodeId,
    title,
    state: "OPEN",
    stateReason: null,
    body: input.body,
    createdAt,
    bodyRev: createdAt,
    url: created.url,
    parent: input.parent,
    subIssues: [],
    comments: [],
    labels: [GHC_LABEL],
  };
  return { issue, node: nodeSpecOf(issue) };
}

export type CreateManagedIssueInput = {
  readonly repo: Repo;
  readonly title: string;
  readonly body: string;
  readonly parent?: Ref | null;
  readonly forbidDependsOn?: ReadonlySet<string>;
  readonly bug?: boolean;
};

export async function createManagedIssue(
  input: CreateManagedIssueInput,
  deps: CreateChildIssueDeps = CREATE_CHILD_ISSUE_DEPS,
): Promise<{ readonly issue: IssueData; readonly node: TallyNodeSpec | null }> {
  if (input.bug === true && input.parent != null) {
    throw new UsageError("bug 标签仅用于独立单仓 issue，不能与 --parent 同时使用");
  }
  if (input.parent != null) {
    return createChildIssue({ parent: input.parent, repo: input.repo, title: input.title, body: input.body }, deps);
  }
  const title = input.title.trim();
  if (title === "") throw new UsageError("issue title 不能为空");
  if (input.body.trim() === "") throw new UsageError("issue body 不能为空");
  const isRoot = isRootText(input.body);
  if (input.bug === true && isRoot) {
    throw new UsageError("bug 标签仅用于独立单仓 issue，不能用于树根模板（树形：）");
  }
  const parsedRoot = isRoot ? parseRoot(input.body, input.repo) : null;
  const parsedIssue = isRoot ? null : parseIssue(input.body, { repo: input.repo, hasParent: false });
  const diags = parsedRoot !== null ? parsedRoot.diagnostics : (parsedIssue?.diagnostics ?? []);
  const errors = diags.filter((d) => d.severity === "error");
  if (errors.length > 0) {
    const diagnostics = errors.map((d) => `${d.where}: ${d.message}`);
    throw new UsageError(`issue 契约检查失败（${diagnostics.length} 个错误）：${diagnostics.join("；")}`, {
      diagnostics,
      nextSteps: ["按 ghc template 修正正文并通过 ghc lint --file 检查后重试"],
    });
  }
  if (!isRoot) {
    const declaredRepo = codeRepo(input.body, input.repo);
    if (!sameRepo(declaredRepo, input.repo)) {
      throw new UsageError(
        `issue 上下文 **Repo**（${repoKey(declaredRepo)}）必须与目标仓库（${repoKey(input.repo)}）一致`,
        {
          nextSteps: [`将正文 ## 上下文 的 **Repo** 改为 ${repoKey(input.repo)}`],
        },
      );
    }
  }
  if (input.forbidDependsOn !== undefined && input.forbidDependsOn.size > 0) {
    const forbidden = new Set<string>([...input.forbidDependsOn].map((k) => k.trim().toLowerCase()));
    const dependsOn = parsedRoot !== null ? (parsedRoot.value?.deps.dependsOn ?? []) : (parsedIssue?.value?.deps.dependsOn ?? []);
    const cyclic = dependsOn.filter((dep) => forbidden.has(refKey(dep).toLowerCase()));
    if (cyclic.length > 0) {
      throw new UsageError(
        `禁止反向依赖当前发现任务或同树节点（Depends on 命中禁止列表：${cyclic.map(refKey).join("、")}），避免形成依赖环`,
        {
          nextSteps: ["从 ## 依赖关系 移除指向发现方任务的 Depends on；如需溯源，在 ## 原始意图 或 ## 现场 以散文提及"],
        },
      );
    }
  }
  await deps.ensureLabel(input.repo, GHC_LABEL);
  const labels = input.bug === true ? [GHC_LABEL, BUG_LABEL] : [GHC_LABEL];
  if (input.bug === true) {
    await deps.ensureLabel(input.repo, BUG_LABEL, "d73a4a", "Something isn't working");
  }
  const created = await deps.createIssue(input.repo, title, input.body, labels);
  const createdAt = new Date().toISOString();
  const issue: IssueData = {
    ref: created.ref,
    nodeId: created.nodeId,
    title,
    state: "OPEN",
    stateReason: null,
    body: input.body,
    createdAt,
    bodyRev: createdAt,
    url: created.url,
    parent: null,
    subIssues: [],
    comments: [],
    labels,
  };
  return { issue, node: isRoot ? null : nodeSpecOf(issue) };
}

export type PromoteStandaloneBugDeps = {
  readonly getIssue: (ref: Ref) => Promise<IssueData>;
  readonly prsFrom: (repo: Repo, head: string, state: "open" | "merged") => Promise<Ref[]>;
  readonly getPr: (ref: Ref) => Promise<PrData>;
  readonly ensureLabel: (repo: Repo, name: string, color?: string, description?: string) => Promise<void>;
  readonly addLabel: (ref: Ref, label: string) => Promise<void>;
};

const PROMOTE_STANDALONE_BUG_DEPS: PromoteStandaloneBugDeps = {
  getIssue,
  prsFrom,
  getPr,
  ensureLabel,
  addLabel,
};

export async function promoteStandaloneIssueToBug(
  ref: Ref,
  deps: PromoteStandaloneBugDeps = PROMOTE_STANDALONE_BUG_DEPS,
): Promise<boolean> {
  const issue = await deps.getIssue(ref);
  if (issue.state !== "OPEN" || issue.parent !== null || isRootText(issue.body) || !hasGhcLabel(issue.labels)) {
    return false;
  }
  let changed = false;
  const ensuredRepos = new Set<string>();
  const ensureBug = async (repo: Repo): Promise<void> => {
    const key = repoKey(repo);
    if (ensuredRepos.has(key)) return;
    await deps.ensureLabel(repo, BUG_LABEL, "d73a4a", "Something isn't working");
    ensuredRepos.add(key);
  };
  if (!hasBugLabel(issue.labels)) {
    await ensureBug(issue.ref.repo);
    await deps.addLabel(issue.ref, BUG_LABEL);
    changed = true;
  }
  const targetRepo = codeRepo(issue.body, issue.ref.repo);
  const transit = treeBranch(issue.ref);
  const openPrRefs = await deps.prsFrom(targetRepo, transit, "open");
  for (const prRef of openPrRefs) {
    const pr = await deps.getPr(prRef);
    if (pr.state !== "OPEN" || pr.headRefName !== transit) continue;
    if (!hasBugLabel(pr.labels)) {
      await ensureBug(pr.ref.repo);
      await deps.addLabel(pr.ref, BUG_LABEL);
      changed = true;
    }
  }
  return changed;
}

export type OpenDeliveryPrInput = {
  readonly issue: Ref;
  readonly repo: Repo;
  readonly head: string;
  readonly base: string;
  readonly title: string;
  readonly body: string;
  readonly existingPr?: Ref | null;
  readonly issueBody?: string | null;
  readonly issueParent?: Ref | null;
};

export type OpenDeliveryPrDeps = {
  readonly getIssue: (ref: Ref) => Promise<IssueData>;
  readonly ensureLabel: (repo: Repo, name: string, color?: string, description?: string) => Promise<void>;
  readonly createOrUpdatePr: (args: {
    readonly repo: Repo;
    readonly head: string;
    readonly base: string;
    readonly title: string;
    readonly body: string;
    readonly labels: readonly string[];
    readonly existingPr?: Ref | null;
  }) => Promise<{ readonly ref: Ref; readonly url: string }>;
};

const OPEN_DELIVERY_PR_DEPS: OpenDeliveryPrDeps = {
  getIssue,
  ensureLabel,
  createOrUpdatePr: createOrUpdatePrOnGitHub,
};

export async function openDeliveryPr(
  input: OpenDeliveryPrInput,
  deps: OpenDeliveryPrDeps = OPEN_DELIVERY_PR_DEPS,
): Promise<{ readonly ref: Ref; readonly url: string }> {
  const title = input.title.trim();
  const head = input.head.trim();
  const base = input.base.trim();
  if (title === "") throw new UsageError("PR title 不能为空");
  if (head === "" || base === "") throw new UsageError("PR head 与 base 分支不能为空");
  if (head === base) throw new UsageError(`PR head 与 base 不能相同（${head}）`);
  if (input.body.trim() === "") throw new UsageError("PR body 不能为空");
  const syntheticPr: PrData = {
    ref: input.existingPr ?? { repo: input.repo, number: 0 },
    title,
    state: "OPEN",
    isDraft: false,
    body: input.body,
    url: "",
    headRefOid: "",
    headRefName: head,
    headRepo: input.repo,
    baseRefName: base,
    baseRefOid: "",
    mergeable: "UNKNOWN",
    defaultBranch: "",
    checks: [],
    closingIssues: [input.issue],
    files: [],
    commits: [],
    comments: [],
    labels: [GHC_LABEL],
  };
  const diags: Diagnostic[] = [...checkIdentity(syntheticPr, input.issue).diagnostics];
  let parsedBody: IssueBody | null = null;
  if (input.issueBody != null) {
    parsedBody = parseIssue(input.issueBody, { repo: input.issue.repo, hasParent: input.issueParent != null }).value;
  } else {
    const loaded = await deps.getIssue(input.issue);
    parsedBody = parseIssue(loaded.body, { repo: loaded.ref.repo, hasParent: loaded.parent !== null }).value;
  }
  const bodyRule: IssueBody = parsedBody ?? {
    kind: "standard",
    outcomes: [],
    scope: { faces: [], packReason: null },
    form: "e2e",
    contractRefs: [],
    deps: { dependsOn: [] },
  };
  diags.push(...checkBody(syntheticPr, bodyRule));
  const errors = diags.filter((d) => d.severity === "error");
  if (errors.length > 0) {
    const diagnostics = errors.map((d) => `${d.where}: ${d.message}`);
    throw new UsageError(`交付 PR 正文契约检查失败（${diagnostics.length} 个错误）：${diagnostics.join("；")}`, {
      diagnostics,
      nextSteps: [`第一行写 Closes ${refKey(input.issue)}，正文包含必需段落后重试`],
    });
  }
  await deps.ensureLabel(input.repo, GHC_LABEL);
  return deps.createOrUpdatePr({
    repo: input.repo,
    head,
    base,
    title,
    body: input.body,
    labels: [GHC_LABEL],
    existingPr: input.existingPr ?? null,
  });
}

export type PrLightProbeCacheEntry = {
  readonly etags: PrProbeEtags;
  readonly snapshot: PrLightSnapshot;
};

export type PrLightProbeCache = Map<string, PrLightProbeCacheEntry>;

export function createPrLightProbeCache(): PrLightProbeCache {
  return new Map();
}

export type PrLightProbeDelta =
  | {
      readonly kind: "unchanged";
      readonly snapshot: PrLightSnapshot | null;
      readonly rateLimit: RateLimitStatus | null;
      readonly rateLimitState: RateLimitState;
    }
  | {
      readonly kind: "changed";
      readonly snapshot: PrLightSnapshot;
      readonly previous: PrLightSnapshot | null;
      readonly rateLimit: RateLimitStatus | null;
      readonly rateLimitState: RateLimitState;
    };

function sameSortedStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

function sameLightChecks(a: PrLightChecks | null, b: PrLightChecks | null): boolean {
  if (a === null || b === null) return a === b;
  if (
    a.headSha !== b.headSha ||
    a.totalCount !== b.totalCount ||
    a.summary !== b.summary ||
    a.hasTestCheck !== b.hasTestCheck
  ) {
    return false;
  }
  if (!sameSortedStrings(a.failedChecks, b.failedChecks) || !sameSortedStrings(a.pendingChecks, b.pendingChecks)) {
    return false;
  }
  return sameSortedStrings(
    a.checks.map((c) => `${c.name}\0${c.state}`),
    b.checks.map((c) => `${c.name}\0${c.state}`),
  );
}

export function samePrLightSnapshot(a: PrLightSnapshot, b: PrLightSnapshot): boolean {
  return (
    a.state === b.state &&
    a.isDraft === b.isDraft &&
    a.headSha === b.headSha &&
    a.headRefName === b.headRefName &&
    a.baseRefName === b.baseRefName &&
    a.baseSha === b.baseSha &&
    a.mergeable === b.mergeable &&
    a.mergeableState === b.mergeableState &&
    sameSortedStrings(a.labels, b.labels) &&
    sameLightChecks(a.checks, b.checks)
  );
}

export async function probePrLight(
  ref: Ref,
  opts?: {
    readonly cache?: PrLightProbeCache;
    readonly includeChecks?: boolean;
    readonly lowThreshold?: number;
  },
  deps?: { readonly prLightProbeRest?: typeof prLightProbeRest },
): Promise<PrLightProbeDelta> {
  const key = refKey(ref);
  const cached = opts?.cache?.get(key);
  const probe = deps?.prLightProbeRest ?? prLightProbeRest;
  const res = await probe(ref, {
    etags: cached?.etags,
    previous: cached?.snapshot,
    includeChecks: opts?.includeChecks,
    lowThreshold: opts?.lowThreshold,
  });
  switch (res.kind) {
    case "not_modified":
      if (opts?.cache !== undefined && cached !== undefined) {
        opts.cache.set(key, { etags: res.etags, snapshot: cached.snapshot });
      }
      return {
        kind: "unchanged",
        snapshot: cached?.snapshot ?? null,
        rateLimit: res.rateLimit,
        rateLimitState: res.rateLimitState,
      };
    case "snapshot": {
      const previous = cached?.snapshot ?? null;
      opts?.cache?.set(key, { etags: res.etags, snapshot: res.snapshot });
      if (previous !== null && samePrLightSnapshot(previous, res.snapshot)) {
        return {
          kind: "unchanged",
          snapshot: res.snapshot,
          rateLimit: res.rateLimit,
          rateLimitState: res.rateLimitState,
        };
      }
      return {
        kind: "changed",
        snapshot: res.snapshot,
        previous,
        rateLimit: res.rateLimit,
        rateLimitState: res.rateLimitState,
      };
    }
  }
}
