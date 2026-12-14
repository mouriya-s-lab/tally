import { type CheckResult, checkEvidence, outcomeVerdict } from "../evidence/check.ts";
import { bufferMerge, integrationMerges, resolve, runCheck } from "../evidence/publish.ts";
import { type EvidenceRecord, loadRecordsDetailed, tail } from "../evidence/record.ts";
import { packComplete, parsePack, type RecordDetail, renderPack, toPack } from "../evidence/render.ts";
import { type ReplayOptions, type ReplayReport, replayEvidence, selectReplayCandidates } from "../evidence/replay.ts";
import { scanSecrets } from "../evidence/secrets.ts";
import { gateEntries, headerFor, latestValid, type Verdict, verdictText } from "../gate.ts";
import {
  type Check,
  type Comment,
  getIssue,
  getPr,
  type IssueData,
  type MergedPr,
  type PrData,
  postComment,
  repoDefaultBranch,
} from "../github.ts";
import { codeRepo, isRootText, outcomesDigest, parseIssue, parseRoot } from "../issue.ts";
import { type LandOutcome, landPrDetailed, type TreeLandOutcome, landTreeDetailed } from "../land.ts";
import { checkTree } from "../lint.ts";
import { treeStatus } from "../merge.ts";
import { type OpenedTreePr, openTreePrs } from "../tree-pr.ts";
import { proofOf } from "../model.ts";
import { type PatchId, prPatchIds } from "../patch.ts";
import { checkBody, checkIdentity, checkNoCode, checkPlacement, firstLine } from "../pr.ts";
import { ghJson } from "../proc.ts";
import { arr, field, num, obj, str } from "../json.ts";
import { type Ref, type Repo, refKey, repoKey, sameRef, sameRepo, treeBranch } from "../ref.ts";
import type {
  ChecksSummary,
  EvidenceAssessment,
  IntegrationAssessment,
  ItemAssessment,
  PostedVerdict,
  PrPackStatus,
  PrSnapshot,
  PublishEvidenceResult,
  ReviewAssessment,
  TallyGraph,
  TallyNodeKind,
  TallyNodeSpec,
  TreeClosureAssessment,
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

export function classifyEvidence(check: CheckResult): EvidenceAssessment {
  if (check.complete) {
    const viaTestOnly = check.outcomes.length > 0 && check.outcomes.every((o) => o.proof.kind === "test");
    return { kind: "satisfied", viaTestOnly, check };
  }
  const hasTestPending = check.outcomes.some((o) => o.proof.kind === "test" && o.proof.state === "pending");
  const hasTestFailed = check.outcomes.some((o) => o.proof.kind === "test" && o.proof.state === "failure");
  const selection = selectReplayCandidates(check, { staleOnly: true });
  const firstUnpushed = selection.unpushed[0];
  if (firstUnpushed !== undefined) {
    return { kind: "unpushed_local_head", localHead: firstUnpushed.localHead, prHead: firstUnpushed.prHead, check };
  }
  if (hasTestFailed) {
    return { kind: "ci_failed", failedChecks: ["test"], check };
  }
  if (hasTestPending && selection.runnable.length === 0 && selection.manual.length === 0) {
    return { kind: "awaiting_ci", pendingChecks: ["test"], check };
  }
  if (selection.runnable.length > 0) {
    return { kind: "replayable", runnableCount: selection.runnable.length, manualCount: selection.manual.length, check };
  }
  return { kind: "incomplete", reasons: check.reasons, nextActions: check.nextActions, check };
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

export function prPackStatus(
  comments: readonly Comment[],
  check: CheckResult,
  patchId: PatchId,
  patchIdU0: PatchId,
): PrPackStatus {
  const latest = comments
    .flatMap((c) => {
      const pack = parsePack(c.body);
      return pack === null ? [] : [{ pack, url: c.url }];
    })
    .at(-1);
  if (latest === undefined) return { kind: "missing" };
  if (!packComplete(latest.pack)) return { kind: "outdated", url: latest.url, reason: "最新证据包不齐全" };
  if (latest.pack.outcomesRev !== outcomesDigest(check.outcomes.map((x) => x.outcome))) {
    return { kind: "outdated", url: latest.url, reason: "最新证据包采集之后预期结果的文字改过" };
  }
  const covers = latest.pack.heads.some(
    (h) => (h.patchId !== null && h.patchId === patchId) || (h.patchIdU0 != null && h.patchIdU0 === patchIdU0),
  );
  if (!covers) return { kind: "outdated", url: latest.url, reason: `最新证据包不覆盖当前补丁 ${patchId.slice(0, 7)}` };
  return { kind: "current", url: latest.url };
}

export function classifyItem(input: {
  readonly node: TallyNodeSpec;
  readonly issueState: "OPEN" | "CLOSED";
  readonly bufferMerged: { readonly mergeCommit: string; readonly prNumber: number; readonly mergedAt: string } | null;
  readonly pr: PrSnapshot | null;
  readonly evidence: EvidenceAssessment | null;
  readonly pack: PrPackStatus;
  readonly review: ReviewAssessment | null;
}): ItemAssessment {
  if (input.issueState === "CLOSED") return { kind: "closed" };
  if (input.node.parent !== null && input.bufferMerged !== null) {
    return {
      kind: "merged_to_buffer",
      mergeCommit: input.bufferMerged.mergeCommit,
      prNumber: input.bufferMerged.prNumber,
      mergedAt: input.bufferMerged.mergedAt,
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
  if (input.pr.nonEvChecksState === "failure") {
    return { kind: "ci_failed", pr: input.pr, failedChecks: input.pr.failedChecks };
  }
  if (input.pr.nonEvChecksState === "pending") {
    return { kind: "waiting_ci", pr: input.pr, pendingChecks: input.pr.pendingChecks };
  }
  if (input.node.kind !== "no_code") {
    const ev = input.evidence;
    if (ev === null) {
      return { kind: "needs_implementation", pr: input.pr, reason: "缺少证据检查结果" };
    }
    switch (ev.kind) {
      case "awaiting_ci":
        return { kind: "waiting_ci", pr: input.pr, pendingChecks: ev.pendingChecks };
      case "ci_failed":
        return { kind: "ci_failed", pr: input.pr, failedChecks: ev.failedChecks };
      case "unpushed_local_head":
        return { kind: "needs_publish", pr: input.pr, reasons: [`本地提交 ${ev.localHead.slice(0, 7)} 尚未推送到 PR`] };
      case "replayable":
        return {
          kind: "evidence_replayable",
          pr: input.pr,
          runnableCount: ev.runnableCount,
          manualCount: ev.manualCount,
          check: ev.check,
        };
      case "incomplete":
        return { kind: "needs_evidence", pr: input.pr, assessment: ev };
      case "satisfied":
        if (!ev.viaTestOnly && input.pack.kind !== "current") {
          return {
            kind: "needs_evidence_publish",
            pr: input.pr,
            reason: input.pack.kind === "missing" ? "PR 上还没有证据包" : `${input.pack.reason}：${input.pack.url}`,
          };
        }
        break;
    }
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
    return { kind: "waiting_ci", pr: input.pr, pendingChecks: [`mergeable=${input.pr.mergeable}`] };
  }
  return { kind: "ready_to_land", pr: input.pr };
}

async function nodeSpecOf(issue: IssueData, defaultBranchCache: Map<string, string>): Promise<TallyNodeSpec> {
  const parsed = parseIssue(issue.body, { repo: issue.ref.repo, hasParent: issue.parent !== null });
  const body = parsed.value;
  const repo = codeRepo(issue.body, issue.ref.repo);
  let targetBase: string;
  if (issue.parent !== null) {
    targetBase = treeBranch(issue.parent);
  } else {
    const key = repoKey(repo);
    let def = defaultBranchCache.get(key);
    if (def === undefined) {
      def = await repoDefaultBranch(repo);
      defaultBranchCache.set(key, def);
    }
    targetBase = def;
  }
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
    targetBase,
    dependsOn,
    composed,
    faces,
    hasExternalFace: faces.some((f) => proofOf(f) === "external"),
    bodyRev: issue.bodyRev,
    url: issue.url,
  };
}

export async function loadTallyGraph(rootRef: Ref): Promise<TallyGraph> {
  const rootIssue = await getIssue(rootRef);
  const defaultBranches = new Map<string, string>();
  const isTree = rootIssue.subIssues.length > 0 || isRootText(rootIssue.body);
  const lintErrors: string[] = [];

  if (!isTree) {
    const parsed = parseIssue(rootIssue.body, { repo: rootIssue.ref.repo, hasParent: rootIssue.parent !== null });
    for (const d of parsed.diagnostics) {
      if (d.severity === "error") lintErrors.push(`${d.where}: ${d.message}`);
    }
    const spec = await nodeSpecOf(rootIssue, defaultBranches);
    return {
      root: rootIssue.ref,
      rootKey: refKey(rootIssue.ref),
      rootTitle: rootIssue.title,
      rootState: rootIssue.state,
      isTree: false,
      bufferBranch: null,
      repos: [spec.codeRepo],
      nodes: [spec],
      integrationNode: null,
      lintErrors,
    };
  }

  const rootParsed = parseRoot(rootIssue.body, rootIssue.ref.repo);
  for (const d of rootParsed.diagnostics) {
    if (d.severity === "error") lintErrors.push(`${refKey(rootIssue.ref)} ${d.where}: ${d.message}`);
  }
  const children = await Promise.all(rootIssue.subIssues.map((s) => getIssue(s.ref)));
  const toTreeNode = (issue: IssueData) => ({ ref: issue.ref, repo: issue.ref.repo, label: refKey(issue.ref), text: issue.body });
  const treeChecked = checkTree(toTreeNode(rootIssue), children.map(toTreeNode), refKey);
  for (const d of treeChecked.diagnostics) {
    if (d.severity === "error") lintErrors.push(`${d.where}: ${d.message}`);
  }
  const nodes: TallyNodeSpec[] = [];
  const repos: Repo[] = [rootIssue.ref.repo];
  for (const child of children) {
    const spec = await nodeSpecOf(child, defaultBranches);
    nodes.push(spec);
    if (!repos.some((r) => sameRepo(r, spec.codeRepo))) repos.push(spec.codeRepo);
  }
  const integrationNode = nodes.find((n) => n.kind === "integration") ?? null;
  return {
    root: rootIssue.ref,
    rootKey: refKey(rootIssue.ref),
    rootTitle: rootIssue.title,
    rootState: rootIssue.state,
    isTree: true,
    bufferBranch: treeBranch(rootIssue.ref),
    repos,
    nodes,
    integrationNode,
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

export async function assessItem(node: TallyNodeSpec, knownPr?: Ref | null): Promise<ItemAssessment> {
  const issue = await getIssue(node.ref);
  if (issue.state === "CLOSED") return { kind: "closed" };
  let mergedInfo: { readonly mergeCommit: string; readonly prNumber: number; readonly mergedAt: string } | null = null;
  if (node.parent !== null) {
    const merged = await bufferMerge(issue, new Map<string, MergedPr[]>());
    if (merged !== null) {
      mergedInfo = { mergeCommit: merged.mergeCommit, prNumber: merged.ref.number, mergedAt: merged.mergedAt };
      return classifyItem({ node, issueState: issue.state, bufferMerged: mergedInfo, pr: null, evidence: null, pack: { kind: "missing" }, review: null });
    }
  }
  let prRef = knownPr ?? (await findOpenPrForIssue(node));
  if (prRef === null) {
    return classifyItem({ node, issueState: issue.state, bufferMerged: null, pr: null, evidence: null, pack: { kind: "missing" }, review: null });
  }
  let pr = await getPr(prRef);
  if (pr.state !== "OPEN" && knownPr != null) {
    const open = await findOpenPrForIssue(node);
    if (open !== null && !sameRef(open, prRef)) {
      prRef = open;
      pr = await getPr(open);
    }
  }
  const { patchId, patchIdU0 } = await prPatchIds(prRef);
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

  let evidence: EvidenceAssessment | null = null;
  let pack: PrPackStatus = { kind: "missing" };
  if (parsedBody !== null && parsedBody.kind === "standard") {
    const loaded = await loadRecordsDetailed(issue.ref);
    const check = await checkEvidence(
      issue,
      parsedBody,
      loaded.records.map((r) => r.record),
      { kind: "pr", pr },
      { patch: patchId, patchU0: patchIdU0, treeOid: pr.headTreeOid ?? null, base: pr.baseRefOid },
      { extraWarnings: loaded.warnings },
    );
    evidence = classifyEvidence(check);
    pack = prPackStatus(pr.comments, check, patchId, patchIdU0);
  }
  const review = classifyReview(pr, issue, patchId, patchIdU0);
  return classifyItem({ node, issueState: issue.state, bufferMerged: null, pr: snapshot, evidence, pack, review });
}

export async function assessIntegration(node: TallyNodeSpec): Promise<IntegrationAssessment> {
  const issue = await getIssue(node.ref);
  if (issue.state === "CLOSED") return { kind: "closed" };
  const parsed = parseIssue(issue.body, { repo: issue.ref.repo, hasParent: issue.parent !== null }).value;
  if (parsed === null || parsed.kind !== "integration") {
    return { kind: "waiting_children", unmergedChildren: ["总体验收 issue 正文解析失败"] };
  }
  const { merges, problems } = await integrationMerges(parsed);
  const unmerged = problems.filter((p) => p.severity === "error").map((p) => p.where);
  if (unmerged.length > 0) {
    return { kind: "waiting_children", unmergedChildren: unmerged };
  }
  const packs = issue.comments.flatMap((c) => {
    const pack = parsePack(c.body);
    return pack === null ? [] : [{ pack, url: c.url }];
  });
  const latest = packs.at(-1);
  if (latest !== undefined && packComplete(latest.pack) && latest.pack.outcomesRev === outcomesDigest(parsed.outcomes)) {
    return { kind: "published", packUrl: latest.url };
  }
  const loaded = await loadRecordsDetailed(issue.ref);
  const check = await checkEvidence(
    issue,
    parsed,
    loaded.records.map((r) => r.record),
    { kind: "integration", merges },
    undefined,
    { extraWarnings: loaded.warnings },
  );
  if (check.complete) {
    return { kind: "needs_evidence", reasons: ["本地证据已齐全，待发布证据包"], nextActions: [`ghc ev publish ${refKey(issue.ref)}`], check };
  }
  const sel = selectReplayCandidates(check, { staleOnly: true });
  if (sel.runnable.length > 0) {
    return { kind: "evidence_replayable", runnableCount: sel.runnable.length, manualCount: sel.manual.length, check };
  }
  return { kind: "needs_evidence", reasons: check.reasons, nextActions: check.nextActions, check };
}

export async function assessTreeClosure(rootRef: Ref): Promise<TreeClosureAssessment> {
  const status = await treeStatus(rootRef);
  if (status.root.state === "CLOSED" && status.root.subIssues.every((s) => s.state === "CLOSED")) {
    return { kind: "closed" };
  }
  if (status.missingTreePrRepos.length > 0) {
    return { kind: "needs_tree_prs", missingRepos: status.missingTreePrRepos, problems: status.blocking };
  }
  if (status.blocking.length > 0) return { kind: "blocked", problems: status.blocking };
  if (status.waiting.length > 0) return { kind: "waiting", reasons: status.waiting.map((p) => `${p.where}: ${p.message}`) };
  return { kind: "ready_to_land", treePrs: status.treePrs, repos: status.repos };
}

export async function openMissingTreePrs(rootRef: Ref, repos: readonly Repo[]): Promise<readonly OpenedTreePr[]> {
  return openTreePrs(rootRef, repos);
}

export async function replayTargetEvidence(ref: Ref, opts?: ReplayOptions): Promise<ReplayReport> {
  return replayEvidence(ref, opts);
}

export async function publishTargetEvidence(ref: Ref): Promise<PublishEvidenceResult> {
  const t = await resolve(ref);
  if (t.body.kind === "no-code") {
    return { kind: "skipped_test_only" };
  }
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
  const target = t.kind === "pr" ? t.pr.ref : t.issue.ref;
  const url = await postComment(target, renderPack(pack, det, check));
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
  opts: { readonly pollSeconds?: number; readonly timeoutSeconds?: number } = {},
): Promise<TreeLandOutcome> {
  return landTreeDetailed(rootRef, {
    pollSeconds: opts.pollSeconds ?? 20,
    timeoutSeconds: opts.timeoutSeconds ?? 1800,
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
