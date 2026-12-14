// `ghc merge-ready`: the preconditions for merging a PR that delivers one issue, or for merging an issue tree into the default branch.

import { type CheckResult, describe } from "./evidence/check.ts";
import { bufferMerge, integrationMerges, resolve, runCheck } from "./evidence/publish.ts";
import { packComplete, parsePack } from "./evidence/render.ts";
import { gateEntries, latestValid, verdictText } from "./gate.ts";
import { branchHead, compareDiff, getIssue, getPr, type IssueData, type MergedPr, type PrData, prsFrom, repoDefaultBranch } from "./github.ts";
import { outcomesDigest, parseIssue } from "./issue.ts";
import { formatDiagnostic } from "./lint.ts";
import { type Diagnostic, err } from "./model.ts";
import { type CommandStatus, type JsonEnvelope, writeJson } from "./output.ts";
import { type PatchId, patchIdsOfDiff, prPatchIds } from "./patch.ts";
import { checkBody, checkIdentity, checkNoCode, checkPlacement, checkTreePr } from "./pr.ts";
import { type Ref, type Repo, refKey, repoKey, sameRef, sameRepo, treeBranch } from "./ref.ts";

export type MergeDeps = {
  readonly patch: PatchId;
  readonly patchU0?: PatchId | null;
  readonly evidence: CheckResult | null;
};

function assessPrMergeReady(
  pr: PrData,
  issue: IssueData,
  o: { readonly issue: Ref; readonly head: string | null },
  deps: MergeDeps,
  skipMissingEvidence: boolean,
): { readonly diagnostics: Diagnostic[]; readonly checked: readonly string[] } {
  const d: Diagnostic[] = [];
  if (pr.state !== "OPEN") d.push(err("pr", `PR 状态是 ${pr.state}（必须为 OPEN）`));
  if (pr.mergeable === "CONFLICTING") d.push(err("pr", `mergeable = CONFLICTING（存在合并冲突，先 rebase ${pr.baseRefName} 解决冲突）`));
  else if (pr.mergeable !== "MERGEABLE") d.push(err("pr", `mergeable = ${pr.mergeable}（GitHub 正在计算可合并性，稍后重试）`));
  if (o.head !== null && pr.headRefOid !== o.head) d.push(err("pr", `HEAD 是 ${pr.headRefOid}，授权的是 ${o.head}`));
  d.push(...checkIdentity(pr, o.issue).diagnostics, ...checkPlacement(pr, issue));
  const nonEvChecks = pr.checks.filter((c) => !c.name.startsWith("evidence/"));
  for (const c of nonEvChecks) {
    if (c.state === "pending") d.push(err("checks", `${c.name}：pending（检查仍在运行，等待完成）`));
    else if (c.state !== "success") d.push(err("checks", `${c.name}：${c.state}（先修复失败检查）`));
  }
  const entries = gateEntries(pr, issue, deps.patch, deps.patchU0);
  const review = latestValid(entries);
  if (review === null) {
    if (entries.length === 0) {
      d.push(err("review", `PR 上没有任何 review Gate 结论（当前 patch ${deps.patch.slice(0, 7)}）：先按 review-pr 审查并用 ghc gate header 发布`));
    } else {
      const latest = entries.at(-1)!;
      d.push(
        err(
          "review",
          `没有对当前输入有效的 review 结论（共 ${entries.length} 条均已失效，最新 ${latest.comment.url}：${latest.stale.join("；")}）`,
        ),
      );
    }
  } else if (review.header.verdict.kind !== "pass") {
    d.push(err("review", `当前有效的 review 结论是 ${verdictText(review.header.verdict)} 而非 PASS：${review.comment.url}`));
  }
  const body = parseIssue(issue.body, { repo: issue.ref.repo, hasParent: issue.parent !== null }).value;
  if (body !== null && body.kind === "no-code") d.push(...checkBody(pr, body));
  else if (deps.evidence === null) {
    if (!skipMissingEvidence) d.push(err("evidence", "没有计算证据完备性：先 ghc ev check"));
  } else if (!deps.evidence.complete) {
    d.push(err("evidence", `证据不齐全：\n${describe(deps.evidence)}`));
  }
  const checked = [
    `PR 状态=${pr.state}, mergeable=${pr.mergeable}`,
    `目标分支=${pr.baseRefName}, Closes=${refKey(o.issue)}`,
    nonEvChecks.length === 0 ? "非 evidence/* 检查=无" : `非 evidence/* 检查=${nonEvChecks.length} 个`,
    review ? `Review=${verdictText(review.header.verdict)} (patch ${deps.patch.slice(0, 7)}, ${review.comment.url})` : `Review=缺失/失效 (patch ${deps.patch.slice(0, 7)})`,
    body?.kind === "no-code" ? "交付类型=no-code（正文与范围链接）" : "交付类型=证据完备性",
  ];
  return { diagnostics: d, checked };
}

export async function checkPrMergeReady(pr: PrData, issue: IssueData, o: { readonly issue: Ref; readonly head: string | null }, deps: MergeDeps): Promise<Diagnostic[]> {
  return assessPrMergeReady(pr, issue, o, deps, false).diagnostics;
}

export async function prMergeReady(ref: Ref, o: { readonly issue: Ref; readonly head: string | null }): Promise<Diagnostic[]> {
  return (await prMergeReadyDetail(ref, o)).diagnostics;
}

async function prMergeReadyDetail(
  ref: Ref,
  o: { readonly issue: Ref; readonly head: string | null },
): Promise<{ readonly diagnostics: Diagnostic[]; readonly checked: readonly string[]; readonly patch: PatchId; readonly patchU0: PatchId; readonly head: string }> {
  const pr = await getPr(ref);
  const issue = await getIssue(o.issue);
  const { patchId: patch, patchIdU0: patchU0 } = await prPatchIds(ref);
  const body = parseIssue(issue.body, { repo: issue.ref.repo, hasParent: issue.parent !== null }).value;
  const extra: Diagnostic[] = [];
  let evidence: CheckResult | null = null;
  let skipMissingEvidence = false;
  if (body !== null && body.kind === "no-code") extra.push(...(await checkNoCode(pr, body)).diagnostics);
  else {
    const checkedEv = await runCheck(await resolve(ref));
    evidence = checkedEv.check;
    extra.push(...checkedEv.problems);
    skipMissingEvidence = evidence === null && checkedEv.problems.length > 0;
  }
  const assessed = assessPrMergeReady(pr, issue, o, { patch, patchU0, evidence }, skipMissingEvidence);
  return {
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
  readonly problems: readonly Diagnostic[];
  readonly missingTreePrRepos: readonly Repo[];
  readonly waiting: readonly Diagnostic[];
  readonly blocking: readonly Diagnostic[];
};

export async function treeStatus(rootRef: Ref): Promise<TreeStatus> {
  const root = await getIssue(rootRef);
  const d: Diagnostic[] = [];
  if (root.subIssues.length === 0) {
    const notRoot = err(refKey(rootRef), "没有 sub-issue，不是树根");
    return { root, repos: [], treePrs: [], problems: [notRoot], missingTreePrRepos: [], waiting: [], blocking: [notRoot] };
  }
  const missingTreePrRepos: Repo[] = [];
  const missingTreePr: Diagnostic[] = [];
  const waiting: Diagnostic[] = [];
  const wait = (x: Diagnostic): void => {
    waiting.push(x);
    d.push(x);
  };
  const buffer = treeBranch(root.ref);
  const cache = new Map<string, MergedPr[]>();
  const repos: Repo[] = [root.ref.repo];
  let integration: { data: IssueData; heads: readonly { repo: Repo; head: string; patchId: PatchId | null; patchIdU0?: PatchId | null }[] | null; composed: readonly Ref[] } | null = null;
  const others: IssueData[] = [];
  for (const s of root.subIssues) {
    const data = await getIssue(s.ref);
    const p = parseIssue(data.body, { repo: data.ref.repo, hasParent: true });
    if (p.value?.kind !== "integration") {
      others.push(data);
      continue;
    }
    const { problems } = await integrationMerges(p.value);
    d.push(...problems);
    const packs = data.comments.flatMap((c) => {
      const pack = parsePack(c.body);
      return pack === null ? [] : [{ pack, url: c.url }];
    });
    const latest = packs.at(-1);
    if (latest === undefined) d.push(err(refKey(s.ref), "总体验收 issue 上没有证据包：先 ghc ev publish 该 issue"));
    else {
      if (!packComplete(latest.pack)) d.push(err(refKey(s.ref), `最新证据包不齐全：${latest.url}`));
      if (latest.pack.outcomesRev !== outcomesDigest(p.value.outcomes)) d.push(err(refKey(s.ref), `最新证据包采集之后预期结果的文字改过：${latest.url}`));
    }
    integration = { data, heads: latest?.pack.heads ?? null, composed: p.value.composed };
  }
  if (integration === null) d.push(err(refKey(rootRef), "树里没有总体验收 issue"));
  for (const data of others) {
    if (data.state === "CLOSED") continue;
    const m = await bufferMerge(data, cache);
    // Composed children without a buffer merge are already reported by the integration check.
    if (m === null) {
      if (!integration?.composed.some((r) => sameRef(r, data.ref))) d.push(err(refKey(data.ref), `还没有合入 ${buffer} 的 PR`));
    } else if (!repos.some((r) => sameRepo(r, m.ref.repo))) repos.push(m.ref.repo);
  }
  const treePrs: { repo: Repo; pr: Ref }[] = [];
  const ordered = [...repos.filter((r) => !sameRepo(r, root.ref.repo)), ...repos.filter((r) => sameRepo(r, root.ref.repo))];
  for (const repo of ordered) {
    const tip = await branchHead(repo, buffer);
    if (tip === null) {
      if ((await prsFrom(repo, buffer, "merged")).length === 0) d.push(err(repoKey(repo), `没有缓冲分支 ${buffer}`));
      continue;
    }
    const packHead = integration?.heads?.find((h) => sameRepo(h.repo, repo));
    if (integration?.heads != null && packHead?.head !== tip) {
      const current = await patchIdsOfDiff(await compareDiff(repo, await repoDefaultBranch(repo), tip));
      if (packHead === undefined) d.push(err(repoKey(repo), `总体验收证据包里没有 ${repoKey(repo)} 的检出：在 ${buffer} 上重采再发布`));
      else {
        const patchMatches =
          (packHead.patchId !== null && packHead.patchId === current.patchId) ||
          (packHead.patchIdU0 != null && packHead.patchIdU0 === current.patchIdU0);
        if (!patchMatches) {
          d.push(err(repoKey(repo), `总体验收证据与 ${buffer} 当前补丁不等（证据包 patch ${packHead.patchId === null ? "无" : packHead.patchId.slice(0, 7)}，当前 ${current.patchId.slice(0, 7)}）：在 ${buffer} 上重采再发布`));
        }
      }
    }
    const open = await prsFrom(repo, buffer, "open");
    const merged = await prsFrom(repo, buffer, "merged");
    if (open.length === 0) {
      if (merged.length === 0) {
        const missing = err(repoKey(repo), `没有从 ${buffer} 合入默认分支的 tree PR`);
        d.push(missing);
        missingTreePr.push(missing);
        missingTreePrRepos.push(repo);
      }
      continue;
    }
    if (open.length > 1) d.push(err(repoKey(repo), `${buffer} 有 ${open.length} 个 open tree PR：${open.map(refKey).join(", ")}`));
    for (const r of open) {
      const pr = await getPr(r);
      const id = checkIdentity(pr, null);
      d.push(...id.diagnostics.map((x) => ({ ...x, where: `${refKey(r)} ${x.where}` })));
      if (id.target?.kind !== "tree") d.push(err(refKey(r), `第一行必须是 \`Tree ${refKey(root.ref)}\``));
      d.push(...checkTreePr(pr, root).map((x) => ({ ...x, where: `${refKey(r)} ${x.where}` })));
      if (pr.mergeable === "CONFLICTING") d.push(err(refKey(r), `mergeable = CONFLICTING（存在合并冲突，先解决冲突）`));
      else if (pr.mergeable !== "MERGEABLE") wait(err(refKey(r), `mergeable = ${pr.mergeable}（GitHub 正在计算可合并性，稍后重试）`));
      for (const c of pr.checks) {
        if (c.name.startsWith("evidence/")) continue;
        if (c.state === "pending") wait(err(refKey(r), `${c.name}：pending（检查仍在运行，等待完成）`));
        else if (c.state !== "success") d.push(err(refKey(r), `${c.name}：${c.state}（先修复失败检查）`));
      }
      treePrs.push({ repo, pr: r });
    }
  }
  const blocking = d.filter((x) => x.severity === "error" && !waiting.includes(x) && !missingTreePr.includes(x));
  return { root, repos, treePrs, problems: d, missingTreePrRepos, waiting, blocking };
}

export async function treeMergeReady(rootRef: Ref): Promise<Diagnostic[]> {
  return [...(await treeStatus(rootRef)).problems];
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
      `树根=${refKey(ref)} (${status.root.subIssues.length} 个 sub-issue)`,
      `涉及仓库=${status.repos.map(repoKey).join(", ") || "无"}`,
      status.treePrs.length === 0 ? "待合并 tree PR=无（已合并或缺失）" : `待合并 tree PR=${status.treePrs.map((t) => `${repoKey(t.repo)} ${refKey(t.pr)}`).join(" -> ")}`,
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

  const issueRef = opts.issue as Ref;
  const detail = await prMergeReadyDetail(ref, { issue: issueRef, head: opts.head });
  const errors = detail.diagnostics.filter((p) => p.severity === "error");
  const warnings = detail.diagnostics.filter((p) => p.severity === "warn");
  const ok = errors.length === 0;
  const cmdStatus: CommandStatus = ok ? (warnings.length > 0 ? "warn" : "pass") : "fail";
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
