import { type CheckResult, outcomeVerdict } from "../evidence/check.ts";
import { resolvePublishTarget, runCheck, transitMerge } from "../evidence/publish.ts";
import { type EvidenceRecord, loadRecordsDetailed, tail } from "../evidence/record.ts";
import { type Pack, type PackHead, packComplete, parsePack, type RecordDetail, renderPack, toPack } from "../evidence/render.ts";
import { type ReplayOptions, type ReplayReport, replayEvidence, selectReplayCandidates } from "../evidence/replay.ts";
import { scanSecrets } from "../evidence/secrets.ts";
import { gateEntries, headerFor, latestValid, type Verdict, verdictText } from "../gate.ts";
import {
  addLabels,
  attachSubIssueOnGitHub,
  type Check,
  type Comment,
  createManagedIssueOnGitHub,
  createOrUpdatePrOnGitHub,
  ensureLabel,
  GHC_LABEL,
  getIssue,
  getPr,
  hasGhcLabel,
  type IssueData,
  MERGE_QUEUE_LABELS,
  type MergedPr,
  type PrData,
  type PrQueueSnapshot,
  postComment,
  prQueueSnapshot,
  prsFrom,
  removeLabel,
} from "../github.ts";
import { codeRepo, type IssueBody, isRootText, outcomesDigest, parseIssue, parseRoot } from "../issue.ts";
import { type LandOutcome, landPrDetailed, type TreeLandOutcome, landTreeDetailed } from "../land.ts";
import { checkTree } from "../lint.ts";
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
  if (rootIssue.parent !== null) {
    lintErrors.push(`${rootKey} 挂在 ${refKey(rootIssue.parent)} 下：只有顶层 issue 是中转根`);
  }
  const children = await Promise.all(rootIssue.subIssues.map((s) => readIssue(s.ref)));
  const childSpecs = children.map((child) => nodeSpecOf(child));

  if (!isTree) {
    const parsed = parseIssue(rootIssue.body, { repo: rootIssue.ref.repo, hasParent: rootIssue.parent !== null });
    for (const d of parsed.diagnostics) {
      if (d.severity === "error") lintErrors.push(`${d.where}: ${d.message}`);
    }
    for (const child of children) {
      const childParsed = parseIssue(child.body, { repo: child.ref.repo, hasParent: true });
      for (const d of childParsed.diagnostics) {
        if (d.severity === "error") lintErrors.push(`${refKey(child.ref)} ${d.where}: ${d.message}`);
      }
    }
    const rootSpec = nodeSpecOf(rootIssue);
    return {
      root: rootIssue.ref,
      rootKey,
      rootTitle: rootIssue.title,
      rootState: rootIssue.state,
      rootBody: rootIssue.body,
      rootComments: rootIssue.comments,
      isTree: false,
      transitBranch: treeBranch(rootIssue.ref),
      repos: reposOf(rootSpec.codeRepo, childSpecs),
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
  return {
    root: rootIssue.ref,
    rootKey,
    rootTitle: rootIssue.title,
    rootState: rootIssue.state,
    rootBody: rootIssue.body,
    rootComments: rootIssue.comments,
    isTree: true,
    transitBranch: treeBranch(rootIssue.ref),
    repos: reposOf(rootIssue.ref.repo, childSpecs),
    nodes: childSpecs,
    integrationNode: childSpecs.find((n) => n.kind === "integration") ?? null,
    lintErrors,
  };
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
  const merges = new Map<string, Promise<MergedPr | null>>();
  const checks = new Map<string, Promise<{ readonly check: CheckResult; readonly problems: readonly Diagnostic[] }>>();
  const patches = new Map<string, Promise<PatchIds>>();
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
    transitMerge: (child, cache) =>
      once(merges, refKey(child.ref), () => deps.transitMerge(child, tickCache?.mergedPrs ?? cache)),
    branchPatchIds: (repo, head) => once(patches, `${repoKey(repo)} ${head}`, () => deps.branchPatchIds(repo, head)),
    runCheck: (t) => once(checks, t.kind === "pr" ? `pr ${refKey(t.pr.ref)}` : `issue ${refKey(t.issue.ref)}`, () => deps.runCheck(t)),
  };
}

function latestPack(comments: readonly Comment[]): { readonly pack: Pack; readonly url: string } | undefined {
  return comments
    .flatMap((c) => {
      const pack = parsePack(c.body);
      return pack === null ? [] : [{ pack, url: c.url }];
    })
    .at(-1);
}

function evidenceGap(target: Ref, check: CheckResult): TransitAssessment {
  const selection = selectReplayCandidates(check, { staleOnly: true });
  if (selection.runnable.length > 0) {
    return { kind: "evidence_replayable", target, runnableCount: selection.runnable.length, manualCount: selection.manual.length, check };
  }
  return { kind: "needs_evidence", target, reasons: check.reasons, nextActions: check.nextActions, check };
}

function treePackProblem(issue: IssueData, body: IntegrationBody): string | null {
  const latest = latestPack(issue.comments);
  if (latest === undefined) return `${refKey(issue.ref)} 上没有证据包`;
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
  const published = latest === undefined ? [] : await coverageGaps(latest.pack.heads, status.transitTips, transit, deps);
  if (problem === null && published.length === 0) return null;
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

export function prMergeQueueState(pr: PrData): PrMergeQueueState {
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
      const conflictHead = latestMarkerHead(pr.comments, CONFLICT_MARKER);
      const hasConflict = pr.mergeable === "CONFLICTING" || (conflictHead !== null && conflictHead === currentHead);
      const excerpt = hasConflict ? latestCommentExcerpt(pr.comments) : "";
      const conflict = hasConflict
        ? excerpt === ""
          ? `${refKey(pr.ref)} 在 merge queue 事务中与目标分支存在合并冲突`
          : excerpt
        : null;
      return { kind: "transaction_active", mode: "label", conflict };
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
  return packProblems.length === 0 ? null : { kind: "needs_evidence_publish", target: pr.ref, reason: packProblems.map((p) => p.message).join("；") };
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

  const openPrs = await Promise.all(status.treePrs.map((t) => d.getPr(t.pr)));
  const mqStates = openPrs.map((pr) => ({ pr, mq: prMergeQueueState(pr) }));

  const heldLockPrs = (): readonly Ref[] =>
    openPrs
      .filter((pr) => {
        const labels = pr.labels ?? [];
        return QUEUE_LOCK_LABELS.some((l) => labels.includes(l));
      })
      .map((pr) => pr.ref);

  const conflicts: TransitConflict[] = mqStates.flatMap((x) => {
    const baseBranch = x.pr.baseRefName || x.pr.defaultBranch || "main";
    if (x.mq.kind === "transaction_active" && x.mq.conflict !== null) {
      return [
        {
          pr: x.pr.ref,
          repo: x.pr.ref.repo,
          baseBranch,
          headRefName: x.pr.headRefName,
          headRefOid: x.pr.headRefOid,
          detail: `merge queue 事务持有中存在合并冲突，需在中转分支解决冲突：${x.mq.conflict}`,
        },
      ];
    }
    if (x.mq.kind === "evicted" && (x.mq.reason === "conflict" || x.pr.mergeable === "CONFLICTING")) {
      return [
        {
          pr: x.pr.ref,
          repo: x.pr.ref.repo,
          baseBranch,
          headRefName: x.pr.headRefName,
          headRefOid: x.pr.headRefOid,
          detail: `merge queue 移出且存在合并冲突：${x.mq.detail}`,
        },
      ];
    }
    if (x.pr.mergeable === "CONFLICTING") {
      const excerpt = conflictCommentExcerpt(x.pr);
      const detail =
        excerpt === null
          ? "mergeable = CONFLICTING（存在合并冲突，需在中转分支解决冲突）"
          : `mergeable = CONFLICTING（存在合并冲突，需在中转分支解决冲突）：${excerpt}`;
      return [
        {
          pr: x.pr.ref,
          repo: x.pr.ref.repo,
          baseBranch,
          headRefName: x.pr.headRefName,
          headRefOid: x.pr.headRefOid,
          detail,
        },
      ];
    }
    return [];
  });
  if (conflicts.length > 0) {
    const releaseQueuePrs = heldLockPrs();
    return {
      kind: "needs_conflict_resolution",
      head: conflicts
        .map((c) => `${repoKey(c.repo)}@${c.headRefOid}`)
        .sort()
        .join(","),
      conflicts,
      ...(releaseQueuePrs.length > 0 ? { releaseQueuePrs } : {}),
    };
  }

  if (hasGhcLabel(root.labels)) {
    const missingCloses = openPrs.flatMap((pr) => {
      const missing = missingTreePrCloses(pr, root);
      return missing.length > 0 ? [{ pr: pr.ref, missing }] : [];
    });
    if (missingCloses.length > 0) return { kind: "needs_transit_pr_sync", prs: missingCloses };
  }

  const waitingQueue = mqStates.flatMap((x) => {
    if (x.mq.kind === "in_queue") return [{ pr: x.pr.ref, mode: x.mq.mode, state: x.mq.state }];
    if (x.mq.kind === "queued_for_turn") return [{ pr: x.pr.ref, mode: x.mq.mode, state: "queued_for_turn" }];
    return [];
  });
  if (waitingQueue.length > 0) return { kind: "waiting_merge_queue", prs: waitingQueue };

  const unknownMergeable = openPrs.filter((pr) => pr.mergeable === "UNKNOWN");
  if (unknownMergeable.length > 0) {
    return {
      kind: "waiting_ci",
      reasons: unknownMergeable.map((pr) => `${refKey(pr.ref)}: mergeable = UNKNOWN（GitHub 正在计算可合并性，稍后重试）`),
    };
  }

  const needsBegin: Ref[] = [];
  const unrecoveredEvicted: { readonly pr: PrData; readonly detail: string }[] = [];
  for (const x of mqStates) {
    if (x.mq.kind === "idle") {
      if (d.queueMode !== undefined && (await d.queueMode(x.pr.ref.repo, x.pr)) === "label") {
        needsBegin.push(x.pr.ref);
      }
      continue;
    }
    if (x.mq.kind === "evicted") {
      const recoverable =
        x.mq.reason !== null &&
        RECOVERABLE_EVICT_REASONS.has(x.mq.reason) &&
        x.mq.attemptsAtHead < MAX_RECOVERABLE_EVICTIONS_PER_HEAD;
      if (recoverable && d.queueMode !== undefined && (await d.queueMode(x.pr.ref.repo, x.pr)) === "label") {
        needsBegin.push(x.pr.ref);
      } else {
        const extra =
          x.mq.attemptsAtHead >= MAX_RECOVERABLE_EVICTIONS_PER_HEAD
            ? `（同 HEAD 已连续移出 ${x.mq.attemptsAtHead} 次）`
            : "";
        unrecoveredEvicted.push({ pr: x.pr, detail: `${x.mq.detail}${extra}` });
      }
    }
  }
  if (needsBegin.length > 0 && unrecoveredEvicted.length === 0) return { kind: "needs_queue_begin", prs: needsBegin };

  const checked = openPrs.map((pr) => ({ pr, ...classifyChecks(pr.checks) }));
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
    };
  }

  const pending = checked.flatMap((c) => c.pendingChecks.map((name) => `${refKey(c.pr.ref)} ${name}：pending`));
  if (pending.length > 0) return { kind: "waiting_ci", reasons: pending };

  if (unrecoveredEvicted.length > 0) {
    const releaseQueuePrs = heldLockPrs();
    return {
      kind: "blocked",
      problems: unrecoveredEvicted.map((x) => err(refKey(x.pr.ref), `merge queue 已移出：${x.detail}`)),
      ...(releaseQueuePrs.length > 0 ? { releaseQueuePrs } : {}),
    };
  }

  const acceptance = acceptances[0];
  const evidence = isTree
    ? acceptance === undefined
      ? null
      : await treeEvidence(acceptance.issue, acceptance.body, status, graph.transitBranch, d)
    : await rootEvidence(root, status.treePrs, d);
  if (evidence !== null) return evidence;

  if (status.blocking.length > 0) return { kind: "blocked", problems: status.blocking };
  if (status.waiting.length > 0) return { kind: "waiting_ci", reasons: status.waiting.map((p) => `${p.where}: ${p.message}`) };
  return { kind: "ready_to_land", treePrs: status.treePrs, repos: status.repos };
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
      if (snap.state === "OPEN" && QUEUE_LOCK_LABELS.some((l) => snap.labels.includes(l))) {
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
  const parentNodeId = input.parentNodeId ?? (await deps.getIssue(input.parent)).nodeId;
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
};

export async function createManagedIssue(
  input: CreateManagedIssueInput,
  deps: CreateChildIssueDeps = CREATE_CHILD_ISSUE_DEPS,
): Promise<{ readonly issue: IssueData; readonly node: TallyNodeSpec | null }> {
  if (input.parent != null) {
    return createChildIssue({ parent: input.parent, repo: input.repo, title: input.title, body: input.body }, deps);
  }
  const title = input.title.trim();
  if (title === "") throw new UsageError("issue title 不能为空");
  if (input.body.trim() === "") throw new UsageError("issue body 不能为空");
  const isRoot = isRootText(input.body);
  const diags = isRoot
    ? parseRoot(input.body, input.repo).diagnostics
    : parseIssue(input.body, { repo: input.repo, hasParent: false }).diagnostics;
  const errors = diags.filter((d) => d.severity === "error");
  if (errors.length > 0) {
    const diagnostics = errors.map((d) => `${d.where}: ${d.message}`);
    throw new UsageError(`issue 契约检查失败（${diagnostics.length} 个错误）：${diagnostics.join("；")}`, {
      diagnostics,
      nextSteps: ["按 ghc template 修正正文并通过 ghc lint --file 检查后重试"],
    });
  }
  await deps.ensureLabel(input.repo, GHC_LABEL);
  const created = await deps.createIssue(input.repo, title, input.body, [GHC_LABEL]);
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
    labels: [GHC_LABEL],
  };
  return { issue, node: isRoot ? null : nodeSpecOf(issue) };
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
