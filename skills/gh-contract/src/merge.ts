// `ghc merge-ready`: the preconditions for merging a PR that delivers one issue, or for merging an issue tree into the default branch.

import { type CheckResult, describe } from "./evidence/check.ts";
import { integrationMerges, runCheck, type Target, transitMerge, transitPrs } from "./evidence/publish.ts";
import { latestPack, type PackHead, packComplete } from "./evidence/render.ts";
import { evidenceReview, evidenceReviewProblem, type GateEntry, gateEntries, latestValid, verdictText } from "./gate.ts";
import {
  branchHead,
  compareDiff,
  getIssue,
  getPr,
  type IssueData,
  type MergeQueueMode,
  type MergedPr,
  prBehindBy,
  type PrData,
  prsFrom,
  repoDefaultBranch,
  repoMergeQueueMode,
} from "./github.ts";
import { codeRepo, type IssueBody, isRootText, issueKindOf, owedDigest, parseIssue, shapeOf } from "./issue.ts";
import { formatDiagnostic, isDynamicFindingChild, plannedReposOfTree } from "./lint.ts";
import { issueManaged, prManaged } from "./managed.ts";
import { parseDoc } from "./markdown.ts";
import { type Diagnostic, err } from "./model.ts";
import { type CommandStatus, type JsonEnvelope, writeJson } from "./output.ts";
import { mergedPrPatchIds, type PatchId, type PatchIds, patchIdsOfDiff, prPatchIds } from "./patch.ts";
import { checkBody, checkIdentity, checkNoCode, checkPlacement, checkTreePr, firstLine } from "./pr.ts";
import { UsageError } from "./proc.ts";
import { type QueuePlace, readPlace } from "./queue-entry.ts";
import { type Ref, type Repo, refKey, repoKey, sameRef, sameRepo, treeBranch } from "./ref.ts";

export type MergeDeps = {
  readonly patch: PatchId;
  readonly patchU0?: PatchId | null;
};

function assessReview(pr: PrData, issue: IssueData, deps: MergeDeps): { readonly review: GateEntry | null; readonly problem: string | null } {
  const entries = gateEntries(pr, issue, deps.patch, deps.patchU0);
  const review = latestValid(entries);
  if (review !== null) {
    const problem =
      review.header.verdict.kind === "pass" ? null : `当前有效的 review 结论是 ${verdictText(review.header.verdict)} 而非 PASS：${review.comment.url}`;
    return { review, problem };
  }
  const latest = entries.at(-1);
  return {
    review,
    problem:
      latest === undefined
        ? `PR 上没有任何 review Gate 结论（当前 patch ${deps.patch.slice(0, 7)}）：先按 review-pr 审查并用 ghc gate header 发布`
        : `没有对当前输入有效的 review 结论（共 ${entries.length} 条均已失效，最新 ${latest.comment.url}：${latest.stale.join("；")}）`,
  };
}

function assessPrMergeReady(
  pr: PrData,
  issue: IssueData,
  o: { readonly issue: Ref; readonly head: string | null },
  deps: MergeDeps,
): { readonly diagnostics: Diagnostic[]; readonly checked: readonly string[] } {
  const d: Diagnostic[] = [];
  if (pr.state !== "OPEN") d.push(err("pr", `PR 状态是 ${pr.state}（必须为 OPEN）`));
  if (pr.mergeable === "CONFLICTING") d.push(err("pr", `mergeable = CONFLICTING（存在合并冲突，先 rebase ${pr.baseRefName} 解决冲突）`));
  else if (pr.mergeable !== "MERGEABLE") d.push(err("pr", `mergeable = ${pr.mergeable}（GitHub 正在计算可合并性，稍后重试）`));
  if (o.head !== null && pr.headRefOid !== o.head) d.push(err("pr", `HEAD 是 ${pr.headRefOid}，授权的是 ${o.head}`));
  d.push(...checkIdentity(pr, o.issue).diagnostics, ...checkPlacement(pr, issue));
  const { review, problem } = assessReview(pr, issue, deps);
  if (problem !== null) d.push(err("review", problem));
  const body = parseIssue(issue.body, { repo: issue.ref.repo, hasParent: issue.parent !== null }).value;
  if (body !== null && body.kind === "no-code") d.push(...checkBody(pr, body));
  const checked = [
    `PR 状态=${pr.state}, mergeable=${pr.mergeable}`,
    `目标分支=${pr.baseRefName}, Closes=${refKey(o.issue)}`,
    review ? `Review=${verdictText(review.header.verdict)} (patch ${deps.patch.slice(0, 7)}, ${review.comment.url})` : `Review=缺失/失效 (patch ${deps.patch.slice(0, 7)})`,
    ...(body?.kind === "no-code" ? ["交付类型=no-code（正文与范围链接）"] : []),
  ];
  return { diagnostics: d, checked };
}

export function assessUnlabeledPrMergeReady(
  pr: PrData,
  o: { readonly head: string | null },
): { readonly diagnostics: Diagnostic[]; readonly checked: readonly string[] } {
  const d: Diagnostic[] = [];
  if (pr.state !== "OPEN") d.push(err("pr", `PR 状态是 ${pr.state}（必须为 OPEN）`));
  if (pr.mergeable === "CONFLICTING") d.push(err("pr", `mergeable = CONFLICTING（存在合并冲突，先 rebase ${pr.baseRefName} 解决冲突）`));
  else if (pr.mergeable !== "MERGEABLE") d.push(err("pr", `mergeable = ${pr.mergeable}（GitHub 正在计算可合并性，稍后重试）`));
  if (o.head !== null && pr.headRefOid !== o.head) d.push(err("pr", `HEAD 是 ${pr.headRefOid}，授权的是 ${o.head}`));
  const checked = [
    "模式=树顶未打 ghc 标签（跳过契约检查，仅托管合并）",
    `PR 状态=${pr.state}, mergeable=${pr.mergeable}`,
    `目标分支=${pr.baseRefName}`,
  ];
  return { diagnostics: d, checked };
}

export async function checkPrMergeReady(pr: PrData, issue: IssueData, o: { readonly issue: Ref; readonly head: string | null }, deps: MergeDeps): Promise<Diagnostic[]> {
  return assessPrMergeReady(pr, issue, o, deps).diagnostics;
}

export type PrMergeReadyDeps = {
  readonly getPr: (ref: Ref) => Promise<PrData>;
  readonly getIssue: (ref: Ref) => Promise<IssueData>;
  readonly prPatchIds: (ref: Ref) => Promise<PatchIds>;
  readonly checkNoCode: typeof checkNoCode;
};

const LIVE_PR_MERGE_READY: PrMergeReadyDeps = { getPr, getIssue, prPatchIds, checkNoCode };

export type PrMergeReadyDetail =
  | {
      readonly managed: false;
      readonly diagnostics: readonly Diagnostic[];
      readonly checked: readonly string[];
      readonly head: string;
    }
  | {
      readonly managed: true;
      readonly issue: Ref;
      readonly diagnostics: readonly Diagnostic[];
      readonly checked: readonly string[];
      readonly patch: PatchId;
      readonly patchU0: PatchId;
      readonly head: string;
    };

export async function prMergeReady(
  ref: Ref,
  o: { readonly issue: Ref | null; readonly head: string | null },
  deps: PrMergeReadyDeps = LIVE_PR_MERGE_READY,
): Promise<Diagnostic[]> {
  return [...(await prMergeReadyDetail(ref, o, deps)).diagnostics];
}

export async function prMergeReadyDetail(
  ref: Ref,
  o: { readonly issue: Ref | null; readonly head: string | null },
  deps: PrMergeReadyDeps = LIVE_PR_MERGE_READY,
): Promise<PrMergeReadyDetail> {
  const pr = await deps.getPr(ref);
  if (!(await prManaged(pr, deps.getIssue))) {
    const assessed = assessUnlabeledPrMergeReady(pr, { head: o.head });
    return {
      managed: false,
      diagnostics: assessed.diagnostics,
      checked: assessed.checked,
      head: pr.headRefOid,
    };
  }
  if (o.issue === null) {
    throw new UsageError("受管交付 PR 需要 --issue <ref>；中转根请使用 --tree");
  }
  const issue = await deps.getIssue(o.issue);
  const { patchId: patch, patchIdU0: patchU0 } = await deps.prPatchIds(ref);
  const body = parseIssue(issue.body, { repo: issue.ref.repo, hasParent: issue.parent !== null }).value;
  const extra = body !== null && body.kind === "no-code" ? (await deps.checkNoCode(pr, body)).diagnostics : [];
  const assessed = assessPrMergeReady(pr, issue, { issue: o.issue, head: o.head }, { patch, patchU0 });
  return {
    managed: true,
    issue: o.issue,
    diagnostics: [...extra, ...assessed.diagnostics],
    checked: assessed.checked,
    patch,
    patchU0,
    head: pr.headRefOid,
  };
}

export type TreeStatus = {
  readonly root: IssueData;
  readonly repos: readonly Repo[];
  readonly treePrs: readonly { readonly repo: Repo; readonly pr: Ref }[];
  readonly treePrHeads?: Readonly<Record<string, string>>;
  readonly transitTips: readonly { readonly repo: Repo; readonly head: string }[];
  readonly unreviewed: readonly Diagnostic[];
  readonly problems: readonly Diagnostic[];
  readonly missingTreePrRepos: readonly Repo[];
  readonly waiting: readonly Diagnostic[];
  readonly blocking: readonly Diagnostic[];
};

export type TreeDeps = {
  readonly getIssue: (ref: Ref) => Promise<IssueData>;
  readonly getPr: (ref: Ref) => Promise<PrData>;
  readonly prsFrom: (repo: Repo, head: string, state: "open" | "merged") => Promise<Ref[]>;
  readonly branchHead: (repo: Repo, branch: string) => Promise<string | null>;
  readonly branchPatchIds: (repo: Repo, head: string) => Promise<PatchIds>;
  readonly transitMerge: (child: IssueData, cache: Map<string, MergedPr[]>) => Promise<MergedPr | null>;
  readonly transitPrs: (repo: Repo, branch: string, cache: Map<string, MergedPr[]>) => Promise<readonly MergedPr[]>;
  readonly mergedPrPatchIds: (ref: Ref) => Promise<PatchIds>;
  readonly integrationMerges: (body: Extract<IssueBody, { kind: "integration" }>) => Promise<{ readonly problems: readonly Diagnostic[] }>;
  readonly runCheck: (t: Target) => Promise<{ readonly check: CheckResult; readonly problems: readonly Diagnostic[] }>;
  readonly queueMode?: (repo: Repo, pr: PrData) => Promise<MergeQueueMode>;
  readonly prBehindBy?: (ref: Ref, base: string, head: string) => Promise<number | null>;
  readonly queuePlace?: (root: Ref, pr: Ref, base: string) => Promise<QueuePlace>;
};

export const TREE_DEPS: TreeDeps = {
  getIssue,
  getPr,
  prsFrom,
  branchHead,
  branchPatchIds: async (repo, head) => patchIdsOfDiff(await compareDiff(repo, await repoDefaultBranch(repo), head)),
  transitMerge,
  transitPrs,
  mergedPrPatchIds,
  integrationMerges: (body) => integrationMerges(body),
  runCheck: (t) => runCheck(t),
  queueMode: repoMergeQueueMode,
  prBehindBy,
  queuePlace: readPlace,
};

type StandardBody = Extract<IssueBody, { kind: "standard" }>;

const shortPatch = (p: PatchId | null | undefined): string => (p == null ? "无" : p.slice(0, 7));

export type PackCoverage =
  | { readonly kind: "covered" }
  | { readonly kind: "no_checkout"; readonly repo: Repo }
  | { readonly kind: "patch_differs"; readonly repo: Repo; readonly packed: PatchId | null; readonly current: PatchId };

export async function packCoverage(heads: readonly PackHead[], repo: Repo, tip: string, branchPatchIds: TreeDeps["branchPatchIds"]): Promise<PackCoverage> {
  const matched = heads.filter((h) => sameRepo(h.repo, repo));
  if (matched.length === 0) return { kind: "no_checkout", repo };
  if (matched.some((h) => h.head === tip)) return { kind: "covered" };
  const current = await branchPatchIds(repo, tip);
  const patchMatches = matched.some(
    (h) => (h.patchId !== null && h.patchId === current.patchId) || (h.patchIdU0 != null && h.patchIdU0 === current.patchIdU0),
  );
  return patchMatches ? { kind: "covered" } : { kind: "patch_differs", repo, packed: matched.at(-1)!.patchId, current: current.patchId };
}

export function packCoverageProblem(coverage: PackCoverage, transit: string): Diagnostic | null {
  switch (coverage.kind) {
    case "covered":
      return null;
    case "no_checkout":
      return err(repoKey(coverage.repo), `总体验收证据包里没有 ${repoKey(coverage.repo)} 的检出：在 ${transit} 上重采再发布`);
    case "patch_differs":
      return err(
        repoKey(coverage.repo),
        `总体验收证据与 ${transit} 当前补丁不等（证据包 patch ${shortPatch(coverage.packed)}，当前 ${shortPatch(coverage.current)}）：在 ${transit} 上重采再发布`,
      );
  }
}

export function transitPackProblems(pr: PrData, body: StandardBody, check: CheckResult): Diagnostic[] {
  const where = refKey(pr.ref);
  const latest = latestPack(pr.comments);
  if (latest === null) return [err(where, `中转 PR 上没有证据包：先 ghc ev publish ${where}`)];
  const d: Diagnostic[] = [];
  if (!packComplete(latest.pack)) d.push(err(where, `最新证据包不齐全：${latest.url}`));
  if (latest.pack.outcomesRev !== owedDigest(body)) d.push(err(where, `最新证据包采集之后预期结果或服务验收的文字改过：${latest.url}`));
  const current = check.heads[0];
  const matched = current === undefined ? [] : latest.pack.heads.filter((h) => sameRepo(h.repo, current.repo));
  const covers =
    current !== undefined &&
    matched.some(
      (h) =>
        h.head === current.head ||
        (h.patchId !== null && h.patchId === current.patchId) ||
        (h.patchIdU0 != null && h.patchIdU0 === current.patchIdU0),
    );
  if (!covers) {
    d.push(
      err(
        where,
        `最新证据包与中转 PR 当前补丁不等（证据包 patch ${shortPatch(matched.at(-1)?.patchId)}，当前 ${shortPatch(current?.patchId)}）：在中转分支 HEAD 的检出上重采再 ghc ev publish ${where}`,
      ),
    );
  }
  return d;
}

async function transitAcceptanceProblems(pr: PrData, root: IssueData, body: StandardBody, deps: TreeDeps): Promise<Diagnostic[]> {
  const where = refKey(pr.ref);
  const { check, problems } = await deps.runCheck({ kind: "pr", pr, issue: root, body });
  const d: Diagnostic[] = problems.map((x) => ({ ...x, where: `${where} ${x.where}` }));
  if (!check.complete) {
    d.push(err(where, `${refKey(root.ref)} 的证据在中转 PR 上不齐全：\n${describe(check)}`));
    return d;
  }
  const packProblems = transitPackProblems(pr, body, check);
  d.push(...packProblems);
  const latest = latestPack(pr.comments);
  if (packProblems.length === 0 && latest !== null) {
    const review = evidenceReviewProblem(evidenceReview(pr.comments, latest.url), latest.url, where);
    if (review !== null) d.push(err(where, review));
  }
  return d;
}

async function unreviewedDeliveries(repo: Repo, transit: string, deps: TreeDeps, cache: Map<string, MergedPr[]>): Promise<Diagnostic[]> {
  const merged = await deps.transitPrs(repo, transit, cache);
  const found = await Promise.all(
    merged.map(async (m): Promise<Diagnostic[]> => {
      const where = refKey(m.ref);
      const target = firstLine(m.body, m.ref);
      if (target?.kind !== "issue") return [err(where, `已合入 ${transit}，但正文第一行没有 \`Closes owner/repo#N\`：无法核对 review 结论`)];
      const [pr, issue, { patchId: patch, patchIdU0: patchU0 }] = await Promise.all([
        deps.getPr(m.ref),
        deps.getIssue(target.issue),
        deps.mergedPrPatchIds(m.ref),
      ]);
      const { problem } = assessReview(pr, issue, { patch, patchU0 });
      return problem === null ? [] : [err(where, `已合入 ${transit}，但${problem}`)];
    }),
  );
  return found.flat();
}

export type TreeStatusOptions = {
  readonly deferEvidence?: boolean;
};

async function unlabeledTreeStatus(root: IssueData, deps: TreeDeps): Promise<TreeStatus> {
  const transit = treeBranch(root.ref);
  const repo = root.ref.repo;
  const open = await deps.prsFrom(repo, transit, "open");
  const merged = await deps.prsFrom(repo, transit, "merged");
  const d: Diagnostic[] = [];
  const waiting: Diagnostic[] = [];
  const missingTreePr: Diagnostic[] = [];
  const missingTreePrRepos: Repo[] = [];
  const treePrs: { repo: Repo; pr: Ref }[] = [];
  if (open.length === 0) {
    if (merged.length === 0) {
      const missing = err(refKey(root.ref), "未打 ghc 标签且没有找到中转分支 PR；普通 PR 请直接运行 ghc merge-ready <PR> 或 ghc land <PR>");
      d.push(missing);
      missingTreePr.push(missing);
      missingTreePrRepos.push(repo);
    }
  } else {
    for (const r of open) {
      const pr = await deps.getPr(r);
      if (pr.state !== "OPEN") d.push(err(refKey(r), `PR 状态是 ${pr.state}（必须为 OPEN）`));
      if (pr.mergeable === "CONFLICTING") d.push(err(refKey(r), "mergeable = CONFLICTING（存在合并冲突，先解决冲突）"));
      else if (pr.mergeable !== "MERGEABLE") {
        const w = err(refKey(r), `mergeable = ${pr.mergeable}（GitHub 正在计算可合并性，稍后重试）`);
        waiting.push(w);
        d.push(w);
      }
      treePrs.push({ repo, pr: r });
    }
  }
  const blocking = d.filter((x) => x.severity === "error" && !waiting.includes(x) && !missingTreePr.includes(x));
  return { root, repos: [repo], treePrs, transitTips: [], unreviewed: [], problems: d, missingTreePrRepos, waiting, blocking };
}

export async function treeStatus(rootRef: Ref, deps: TreeDeps = TREE_DEPS, opts: TreeStatusOptions = {}): Promise<TreeStatus> {
  const root = await deps.getIssue(rootRef);
  if (!(await issueManaged(root, deps.getIssue))) return unlabeledTreeStatus(root, deps);
  const rootKey = refKey(root.ref);
  const notRoot = (message: string): TreeStatus => {
    const problem = err(rootKey, message);
    return { root, repos: [], treePrs: [], transitTips: [], unreviewed: [], problems: [problem], missingTreePrRepos: [], waiting: [], blocking: [problem] };
  };
  if (root.parent !== null) return notRoot(`挂在 ${refKey(root.parent)} 下：只有顶层 issue 是中转根`);
  const isTree = isRootText(root.body);
  if (isTree && root.subIssues.length === 0) return notRoot("树根没有 sub-issue");
  const rootBody = isTree ? null : parseIssue(root.body, { repo: root.ref.repo, hasParent: false }).value;
  if (!isTree && (rootBody === null || rootBody.kind === "integration")) return notRoot("正文不合契约：先 ghc lint 修复");
  const acceptanceBody = rootBody?.kind === "standard" ? rootBody : null;
  const d: Diagnostic[] = [];
  const missingTreePrRepos: Repo[] = [];
  const missingTreePr: Diagnostic[] = [];
  const waiting: Diagnostic[] = [];
  const wait = (x: Diagnostic): void => {
    waiting.push(x);
    d.push(x);
  };
  const transit = treeBranch(root.ref);
  const rootRepo = codeRepo(root.body, root.ref.repo);
  const cache = new Map<string, MergedPr[]>();
  const repos: Repo[] = [rootRepo];
  let integration: { data: IssueData; heads: readonly PackHead[] | null; composed: readonly Ref[] } | null = null;
  const items: IssueData[] = isTree ? [] : [root];
  const subDataList: IssueData[] = [];
  for (const s of root.subIssues) {
    subDataList.push(await deps.getIssue(s.ref));
  }
  const rootShape = isTree ? shapeOf(root.body) : null;
  const plannedRepos: readonly Repo[] = isTree
    ? plannedReposOfTree(
        rootRepo,
        rootShape,
        subDataList.map((data) => ({ repo: data.ref.repo, text: data.body })),
      )
    : [rootRepo];
  const invalidCrossRepoKeys = new Set<string>();
  for (const data of subDataList) {
    const p = isTree ? parseIssue(data.body, { repo: data.ref.repo, hasParent: true }) : null;
    if (!isTree) {
      const childCodeRepo = codeRepo(data.body, data.ref.repo);
      if (!sameRepo(data.ref.repo, rootRepo) || !sameRepo(childCodeRepo, rootRepo)) {
        invalidCrossRepoKeys.add(refKey(data.ref));
        d.push(
          err(
            refKey(data.ref),
            `单 issue 根（${rootKey}，代码仓 ${repoKey(rootRepo)}）禁止挂载跨仓 sub-issue（所在仓 ${repoKey(data.ref.repo)}，代码仓 ${repoKey(childCodeRepo)}）`,
          ),
        );
      }
      items.push(data);
      continue;
    }
    const childKind = p?.value?.kind ?? issueKindOf(parseDoc(data.body)).kind;
    if (isDynamicFindingChild(rootShape, childKind, data.body)) {
      const childCodeRepo = codeRepo(data.body, data.ref.repo);
      if (!sameRepo(data.ref.repo, childCodeRepo)) {
        invalidCrossRepoKeys.add(refKey(data.ref));
        d.push(
          err(
            refKey(data.ref),
            `运行时动态发现单的上下文 **Repo**（${repoKey(childCodeRepo)}）必须与所在仓（${repoKey(data.ref.repo)}）一致`,
          ),
        );
      }
      if (!plannedRepos.some((r) => sameRepo(r, childCodeRepo))) {
        invalidCrossRepoKeys.add(refKey(data.ref));
        d.push(
          err(
            refKey(data.ref),
            `运行时动态发现单禁止跨仓挂入未计划仓库 ${repoKey(childCodeRepo)}（本树计划仓库：${plannedRepos.map(repoKey).join("、")}）`,
          ),
        );
      }
    }
    if (p?.value?.kind !== "integration") {
      items.push(data);
      continue;
    }
    const { problems } = await deps.integrationMerges(p.value);
    d.push(...problems);
    const latest = latestPack(data.comments);
    if (!opts.deferEvidence) {
      const where = refKey(data.ref);
      if (latest === null) d.push(err(where, "总体验收 issue 上没有证据包：先 ghc ev publish 该 issue"));
      else {
        const complete = packComplete(latest.pack);
        const current = latest.pack.outcomesRev === owedDigest(p.value);
        if (!complete) d.push(err(where, `最新证据包不齐全：${latest.url}`));
        if (!current) d.push(err(where, `最新证据包采集之后预期结果或服务验收的文字改过：${latest.url}`));
        const review = complete && current ? evidenceReviewProblem(evidenceReview(data.comments, latest.url), latest.url, where) : null;
        if (review !== null) d.push(err(where, review));
      }
    }
    integration = { data, heads: latest?.pack.heads ?? null, composed: p.value.composed };
  }
  if (isTree && integration === null) d.push(err(rootKey, "树里没有总体验收 issue"));
  for (const data of items) {
    if (data.state === "CLOSED") continue;
    if (invalidCrossRepoKeys.has(refKey(data.ref))) continue;
    const m = await deps.transitMerge(data, cache);
    if (m === null) {
      if (!integration?.composed.some((r) => sameRef(r, data.ref))) d.push(err(refKey(data.ref), `还没有合入 ${transit} 的 PR`));
    } else if (plannedRepos.some((r) => sameRepo(r, m.ref.repo)) && !repos.some((r) => sameRepo(r, m.ref.repo))) {
      repos.push(m.ref.repo);
    }
  }
  const treePrs: { repo: Repo; pr: Ref }[] = [];
  const treePrHeads: Record<string, string> = {};
  const transitTips: { repo: Repo; head: string }[] = [];
  const unreviewed: Diagnostic[] = [];
  const ordered = [...repos.filter((r) => !sameRepo(r, rootRepo)), ...repos.filter((r) => sameRepo(r, rootRepo))];
  for (const repo of ordered) {
    const tip = await deps.branchHead(repo, transit);
    if (tip === null) {
      if ((await deps.prsFrom(repo, transit, "merged")).length === 0) d.push(err(repoKey(repo), `没有中转分支 ${transit}`));
      continue;
    }
    transitTips.push({ repo, head: tip });
    unreviewed.push(...(await unreviewedDeliveries(repo, transit, deps, cache)));
    if (!opts.deferEvidence && integration?.heads != null) {
      const gap = packCoverageProblem(await packCoverage(integration.heads, repo, tip, deps.branchPatchIds), transit);
      if (gap !== null) d.push(gap);
    }
    const open = await deps.prsFrom(repo, transit, "open");
    const merged = await deps.prsFrom(repo, transit, "merged");
    if (open.length === 0) {
      if (merged.length === 0) {
        const missing = err(repoKey(repo), `没有从 ${transit} 合入默认分支的中转 PR`);
        d.push(missing);
        missingTreePr.push(missing);
        missingTreePrRepos.push(repo);
      }
      continue;
    }
    if (open.length > 1) d.push(err(repoKey(repo), `${transit} 有 ${open.length} 个 open 中转 PR：${open.map(refKey).join(", ")}`));
    for (const r of open) {
      const pr = await deps.getPr(r);
      const id = checkIdentity(pr, null);
      d.push(...id.diagnostics.map((x) => ({ ...x, where: `${refKey(r)} ${x.where}` })));
      if (id.target?.kind !== "tree") d.push(err(refKey(r), `第一行必须是 \`Tree ${refKey(root.ref)}\``));
      d.push(...checkTreePr(pr, root).map((x) => ({ ...x, where: `${refKey(r)} ${x.where}` })));
      if (pr.mergeable === "CONFLICTING") d.push(err(refKey(r), `mergeable = CONFLICTING（存在合并冲突，先解决冲突）`));
      else if (pr.mergeable !== "MERGEABLE") wait(err(refKey(r), `mergeable = ${pr.mergeable}（GitHub 正在计算可合并性，稍后重试）`));
      let checksGreen = true;
      for (const c of pr.checks) {
        if (c.name.startsWith("evidence/")) continue;
        if (c.state === "pending") {
          checksGreen = false;
          wait(err(refKey(r), `${c.name}：pending（检查仍在运行，等待完成）`));
        } else if (c.state !== "success") {
          checksGreen = false;
          d.push(err(refKey(r), `${c.name}：${c.state}（先修复失败检查）`));
        }
      }
      if (!opts.deferEvidence && acceptanceBody !== null && checksGreen && sameRepo(repo, rootRepo)) {
        d.push(...(await transitAcceptanceProblems(pr, root, acceptanceBody, deps)));
      }
      treePrs.push({ repo, pr: r });
      treePrHeads[refKey(r)] = pr.headRefOid;
    }
  }
  d.push(...unreviewed);
  const blocking = d.filter((x) => x.severity === "error" && !waiting.includes(x) && !missingTreePr.includes(x));
  return { root, repos, treePrs, treePrHeads, transitTips, unreviewed, problems: d, missingTreePrRepos, waiting, blocking };
}

export async function treeMergeReady(rootRef: Ref, deps: TreeDeps = TREE_DEPS): Promise<Diagnostic[]> {
  return [...(await treeStatus(rootRef, deps)).problems];
}

export async function mergeReadyCommand(
  ref: Ref,
  opts: { readonly tree: boolean; readonly issue: Ref | null; readonly head: string | null; readonly json: boolean },
): Promise<number> {
  if (opts.tree) {
    const status = await treeStatus(ref);
    const errors = status.problems.filter((p) => p.severity === "error");
    const warnings = status.problems.filter((p) => p.severity === "warn");
    const checked = [
      `中转根=${refKey(ref)} (${status.root.subIssues.length} 个 sub-issue)`,
      `涉及仓库=${status.repos.map(repoKey).join(", ") || "无"}`,
      status.treePrs.length === 0 ? "待合并中转 PR=无（已合并或缺失）" : `待合并中转 PR=${status.treePrs.map((t) => `${repoKey(t.repo)} ${refKey(t.pr)}`).join(" -> ")}`,
    ];
    const ok = errors.length === 0;
    const cmdStatus: CommandStatus = ok ? (warnings.length > 0 ? "warn" : "pass") : "fail";
    const summary = ok
      ? `READY ${refKey(ref)} (tree)：满足全部合并前提（${warnings.length} 条警告）`
      : `NOT READY ${refKey(ref)} (tree)：${errors.length} 个错误，${warnings.length} 条警告`;
    const nextSteps = ok
      ? [`可运行 ghc land ${refKey(ref)} --tree 落盘`]
      : [`解决上述阻塞项后重跑 ghc merge-ready ${refKey(ref)} --tree`];
    if (opts.json) {
      const envelope: JsonEnvelope = {
        ok,
        command: "merge-ready --tree",
        status: cmdStatus,
        target: { kind: "tree", ref: refKey(ref) },
        summary,
        reasons: errors.map(formatDiagnostic),
        warnings: warnings.map(formatDiagnostic),
        nextSteps,
        data: {
          checked,
          repos: status.repos.map(repoKey),
          treePrs: status.treePrs.map((t) => ({ repo: repoKey(t.repo), pr: refKey(t.pr) })),
          diagnostics: status.problems,
        },
      };
      writeJson(envelope);
      return ok ? 0 : 1;
    }
    for (const p of status.problems) process.stdout.write(`${formatDiagnostic(p)}\n`);
    if (ok) for (const c of checked) process.stdout.write(`✓ ${c}\n`);
    process.stdout.write(`${summary}\n`);
    for (const s of nextSteps) process.stdout.write(`下一步：${s}\n`);
    return ok ? 0 : 1;
  }

  const detail = await prMergeReadyDetail(ref, { issue: opts.issue, head: opts.head });
  const errors = detail.diagnostics.filter((p) => p.severity === "error");
  const warnings = detail.diagnostics.filter((p) => p.severity === "warn");
  const ok = errors.length === 0;
  const cmdStatus: CommandStatus = ok ? (warnings.length > 0 ? "warn" : "pass") : "fail";
  if (!detail.managed) {
    const summary = ok
      ? `READY ${refKey(ref)} (树顶未打 ghc 标签：跳过契约检查，仅托管合并)`
      : `NOT READY ${refKey(ref)} (树顶未打 ghc 标签：跳过契约检查，仅托管合并)：${errors.length} 个错误，${warnings.length} 条警告`;
    const nextSteps = ok
      ? [`运行 ghc land ${refKey(ref)} 托管合并`, "普通 PR 模板：ghc template --pr"]
      : [`解决上述阻塞项后重跑 ghc merge-ready ${refKey(ref)}`, "普通 PR 模板：ghc template --pr"];
    if (opts.json) {
      const envelope: JsonEnvelope = {
        ok,
        command: "merge-ready",
        status: cmdStatus,
        target: { kind: "pr", ref: refKey(ref), head: detail.head, managed: false },
        summary,
        reasons: errors.map(formatDiagnostic),
        warnings: warnings.map(formatDiagnostic),
        nextSteps,
        data: {
          managed: false,
          checked: detail.checked,
          head: detail.head,
          diagnostics: detail.diagnostics,
        },
      };
      writeJson(envelope);
      return ok ? 0 : 1;
    }
    for (const p of detail.diagnostics) process.stdout.write(`${formatDiagnostic(p)}\n`);
    if (ok) for (const c of detail.checked) process.stdout.write(`✓ ${c}\n`);
    process.stdout.write(`${summary}\n`);
    for (const s of nextSteps) process.stdout.write(`下一步：${s}\n`);
    return ok ? 0 : 1;
  }
  const issueRef = detail.issue;
  const summary = ok
    ? `READY ${refKey(ref)} (PR for ${refKey(issueRef)})：满足全部合并前提（patch ${detail.patch.slice(0, 7)}，${warnings.length} 条警告）`
    : `NOT READY ${refKey(ref)} (PR for ${refKey(issueRef)})：${errors.length} 个错误，${warnings.length} 条警告`;
  const nextSteps = ok
    ? [`可运行 ghc land ${refKey(ref)} --issue ${refKey(issueRef)} 落盘`]
    : [`解决上述阻塞项后重跑 ghc merge-ready ${refKey(ref)} --issue ${refKey(issueRef)}`];
  if (opts.json) {
    const envelope: JsonEnvelope = {
      ok,
      command: "merge-ready",
      status: cmdStatus,
      target: { kind: "pr", ref: refKey(ref), issue: refKey(issueRef), head: detail.head, patch: detail.patch },
      summary,
      reasons: errors.map(formatDiagnostic),
      warnings: warnings.map(formatDiagnostic),
      nextSteps,
      data: {
        checked: detail.checked,
        patch: detail.patch,
        head: detail.head,
        diagnostics: detail.diagnostics,
      },
    };
    writeJson(envelope);
    return ok ? 0 : 1;
  }
  for (const p of detail.diagnostics) process.stdout.write(`${formatDiagnostic(p)}\n`);
  if (ok) for (const c of detail.checked) process.stdout.write(`✓ ${c}\n`);
  process.stdout.write(`${summary}\n`);
  for (const s of nextSteps) process.stdout.write(`下一步：${s}\n`);
  return ok ? 0 : 1;
}
