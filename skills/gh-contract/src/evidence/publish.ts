// `ghc ev check` and `ghc ev publish`: compute completeness for a target, render, post.

import { resolve as resolvePath } from "node:path";
import { getIssue, getPr, type IssueData, type MergedPr, mergedPrsFrom, mergedPrsInto, objectKind, type PrData, postComment } from "../github.ts";
import { checkoutAt, defaultBranchRef } from "../git.ts";
import { codeRepo, type IssueBody, parseIssue } from "../issue.ts";
import { type Diagnostic, err } from "../model.ts";
import { writeJson } from "../output.ts";
import { checkBody, checkIdentity, checkNoCode, checkPlacement, firstLine, type NoCodeReport } from "../pr.ts";
import { UsageError } from "../proc.ts";
import { type Ref, type Repo, refKey, repoKey, sameRef, treeBranch } from "../ref.ts";
import { type CheckResult, type ChildMerge, checkEvidence, describe, type Mode, outcomeVerdict } from "./check.ts";
import { type EvidenceRecord, loadRecordsDetailed, tail } from "./record.ts";
import { type RecordDetail, renderPack, toPack } from "./render.ts";
import { scanSecrets } from "./secrets.ts";

const TAIL_LINES = 40;
/** Characters of log tails one pack may carry: GitHub rejects comments over 65536 characters, and the table, commands
 * and images take the rest. Each stream of each record gets an equal share. */
const PACK_LOG_CHARS = 40000;

type Runnable = Extract<IssueBody, { kind: "standard" | "integration" }>;

export type Target =
  | { readonly kind: "pr"; readonly pr: PrData; readonly issue: IssueData; readonly body: IssueBody }
  | { readonly kind: "issue"; readonly issue: IssueData; readonly body: IssueBody };

function parsedBody(issue: IssueData): IssueBody {
  const p = parseIssue(issue.body, { repo: issue.ref.repo, hasParent: issue.parent !== null });
  if (p.value === null) {
    throw new UsageError(`${refKey(issue.ref)} 的正文不合契约`, {
      diagnostics: p.diagnostics.map((d) => `${d.severity === "error" ? "ERROR" : "WARN"} ${d.where}: ${d.message}`),
      nextSteps: [`修复 issue 正文后运行 ghc lint ${refKey(issue.ref)}`],
    });
  }
  return p.value;
}

export async function resolve(ref: Ref): Promise<Target> {
  if ((await objectKind(ref)) === "PullRequest") {
    const pr = await getPr(ref);
    const target = checkIdentity(pr, null).target;
    if (target === null) {
      throw new UsageError(`${refKey(ref)} 正文第一行没有 Closes：先修正 PR 身份`, {
        nextSteps: [`在 PR 正文第一行添加 Closes owner/repo#N 后运行 ghc lint ${refKey(ref)}`],
      });
    }
    if (target.kind === "tree") {
      throw new UsageError(`${refKey(ref)} 是 tree PR：证据在总体验收 issue 上发布`, {
        nextSteps: [`在 ${refKey(target.root)} 下的总体验收 issue 上运行 ghc ev check / ghc ev publish`],
      });
    }
    const issue = await getIssue(target.issue);
    return { kind: "pr", pr, issue, body: parsedBody(issue) };
  }
  const issue = await getIssue(ref);
  return { kind: "issue", issue, body: parsedBody(issue) };
}

/** The newest PR merged into the tree's buffer branch of the child's code repo that delivers `child`, if any. */
export async function bufferMerge(child: IssueData, cache: Map<string, MergedPr[]>): Promise<MergedPr | null> {
  if (child.parent === null) return null;
  const branch = treeBranch(child.parent);
  const repo = codeRepo(child.body, child.ref.repo);
  const key = `${repoKey(repo)} ${branch}`;
  let prs = cache.get(key);
  if (prs === undefined) {
    prs = await mergedPrsInto(repo, branch);
    cache.set(key, prs);
  }
  const mine = prs.filter((p) => {
    const t = firstLine(p.body, p.ref);
    return t?.kind === "issue" && sameRef(t.issue, child.ref);
  });
  return mine.sort((a, b) => (a.mergedAt < b.mergedAt ? 1 : -1))[0] ?? null;
}

export type IntegrationMergeDeps = {
  readonly getIssue: (ref: Ref) => Promise<IssueData>;
  readonly bufferMerge: (child: IssueData, cache: Map<string, MergedPr[]>) => Promise<MergedPr | null>;
  readonly treePrs: (repo: Repo, buffer: string) => Promise<readonly MergedPr[]>;
};

export async function integrationMerges(
  body: Extract<IssueBody, { kind: "integration" }>,
  deps: IntegrationMergeDeps = { getIssue, bufferMerge, treePrs: mergedPrsFrom },
): Promise<{ merges: ChildMerge[]; problems: Diagnostic[] }> {
  const merges: ChildMerge[] = [];
  const problems: Diagnostic[] = [];
  const cache = new Map<string, MergedPr[]>();
  const treePrCache = new Map<string, readonly MergedPr[]>();
  for (const c of body.composed) {
    const issue = await deps.getIssue(c);
    const m = await deps.bufferMerge(issue, cache);
    if (m === null || issue.parent === null) {
      if (issue.state === "CLOSED") continue;
      problems.push(err(refKey(c), "组合对象还没有合入缓冲分支的 PR：总体验收要在全部 child 合入缓冲分支后进行"));
      continue;
    }
    const buffer = treeBranch(issue.parent);
    const key = `${repoKey(m.ref.repo)} ${buffer}`;
    let treePrs = treePrCache.get(key);
    if (treePrs === undefined) {
      treePrs = await deps.treePrs(m.ref.repo, buffer);
      treePrCache.set(key, treePrs);
    }
    const landings = treePrs.map((t) => ({ tip: t.headRefOid, mergeCommit: t.mergeCommit }));
    merges.push({ child: refKey(c), prNumber: m.ref.number, repo: m.ref.repo, commit: m.mergeCommit, mergedAt: m.mergedAt, landings });
  }
  return { merges, problems };
}

async function modeFor(t: Target, body: Runnable, checkoutPath?: string | null): Promise<{ mode: Mode; problems: Diagnostic[] }> {
  if (t.kind === "pr") {
    if (body.kind === "integration") throw new UsageError("总体验收 issue 不经 PR 关闭");
    return { mode: { kind: "pr", pr: t.pr }, problems: [] };
  }
  if (body.kind === "integration") {
    const { merges, problems } = await integrationMerges(body);
    return { mode: { kind: "integration", merges }, problems };
  }
  const checkout = await checkoutAt(checkoutPath === undefined || checkoutPath === null ? process.cwd() : resolvePath(checkoutPath));
  const baseRef = await baseRefFor(checkout.path, t.issue.parent);
  return { mode: { kind: "local", checkout, baseRef }, problems: [] };
}

/** The remote branch an issue's PR will merge into: a tree child's buffer branch, else the checkout's origin default branch. */
export async function baseRefFor(path: string, root: Ref | null): Promise<string> {
  return root === null ? defaultBranchRef(path) : `origin/${treeBranch(root)}`;
}

export async function runCheck(t: Target, opts: { readonly checkout?: string | null } = {}): Promise<{ check: CheckResult; problems: Diagnostic[] }> {
  const body = t.body;
  if (body.kind === "no-code") {
    const prHint = t.kind === "pr" ? refKey(t.pr.ref) : "<PR>";
    throw new UsageError(`${refKey(t.issue.ref)} 是无代码变更 issue：用 ghc lint ${prHint} 检查`, {
      nextSteps: [`运行 ghc lint ${prHint} 或 ghc ev publish ${prHint}`],
    });
  }
  const { mode, problems } = await modeFor(t, body, opts.checkout);
  const loaded = await loadRecordsDetailed(t.issue.ref);
  const records = loaded.records.map((x) => x.record);
  const check = await checkEvidence(t.issue, body, records, mode, undefined, { extraWarnings: loaded.warnings });
  return { check, problems };
}

export type CheckOptions = {
  readonly json?: boolean;
  readonly checkout?: string | null;
};

function checkSummaryFields(t: Target, check: CheckResult, problems: readonly Diagnostic[]) {
  const problemErrors = problems.filter((p) => p.severity === "error");
  const problemWarnings = problems.filter((p) => p.severity === "warn");
  const reasons = [...check.reasons, ...problemErrors.map((p) => `${p.where}: ${p.message}`)];
  const warnings = [...new Set([...check.warnings, ...problemWarnings.map((p) => `${p.where}: ${p.message}`)])];
  const nextSteps = [
    ...new Set([
      ...check.nextActions,
      ...(problemErrors.length > 0 ? [`等待全部组合 child 合入缓冲分支后再运行 ghc ev check ${refKey(t.issue.ref)}`] : []),
    ]),
  ];
  const ok = check.complete && problemErrors.length === 0;
  const linkedCount = check.outcomes.filter((x) => outcomeVerdict(x) === "linked").length;
  const targetRef = t.kind === "pr" ? refKey(t.pr.ref) : refKey(t.issue.ref);
  const summary = `${targetRef}：${ok ? "通过" : "未通过"}（${linkedCount}/${check.expectedOutcomeCount} 条结果齐全）`;
  return { ok, targetRef, summary, reasons, warnings, nextSteps };
}

export async function evCheck(ref: Ref, opts: CheckOptions = {}): Promise<number> {
  const t = await resolve(ref);
  const { check, problems } = await runCheck(t, { checkout: opts.checkout });
  const { ok, targetRef, summary, reasons, warnings, nextSteps } = checkSummaryFields(t, check, problems);
  if (opts.json) {
    writeJson({
      ok,
      command: "ev check",
      status: ok ? (warnings.length > 0 ? "warn" : "pass") : "fail",
      target: { kind: t.kind, ref: targetRef, issue: refKey(t.issue.ref) },
      summary,
      reasons,
      warnings,
      nextSteps,
      data: {
        complete: check.complete,
        mode: check.modeKind,
        testState: check.testState,
        recordsLoaded: check.recordsLoaded,
        declaredFaces: check.declaredFaces,
        expectedOutcomeCount: check.expectedOutcomeCount,
        skippedOutcomes: check.skippedOutcomes,
        patch: check.patch,
        base: check.base,
        heads: check.heads,
        outcomes: check.outcomes,
        unseenFaces: check.unseenFaces,
        problems,
      },
    });
    return ok ? 0 : 1;
  }
  const extraNextSteps = problems.some((p) => p.severity === "error")
    ? [`等待全部组合 child 合入缓冲分支后再运行 ghc ev check ${refKey(t.issue.ref)}`]
    : [];
  process.stdout.write(`${describe(check, { problems, extraNextSteps })}\n`);
  return ok ? 0 : 1;
}

async function details(t: Target, check: CheckResult): Promise<RecordDetail[]> {
  const dirs = new Map((await loadRecordsDetailed(t.issue.ref)).records.map((x) => [x.record.id, x.dir]));
  const linked = new Map<string, { record: EvidenceRecord; dir: string }>();
  for (const r of check.outcomes) {
    if (r.proof.kind !== "records") continue;
    for (const s of r.proof.steps) {
      if (s.status.kind !== "linked") continue;
      const dir = dirs.get(s.status.record.id);
      if (dir !== undefined) linked.set(s.status.record.id, { record: s.status.record, dir });
    }
  }
  const share = Math.floor(PACK_LOG_CHARS / Math.max(1, 2 * linked.size));
  const out: RecordDetail[] = [];
  for (const { record, dir } of linked.values()) {
    out.push({ record, stdout: await tail(dir, "stdout", TAIL_LINES, share), stderr: await tail(dir, "stderr", TAIL_LINES, share) });
  }
  return out.sort((a, b) => (a.record.startedAt < b.record.startedAt ? -1 : 1));
}

function renderNoCode(issue: IssueData, pr: PrData, report: NoCodeReport, d: readonly Diagnostic[], generatedAt: string): string {
  const ok = d.every((x) => x.severity !== "error");
  const badLinks = report.links.filter((l) => !l.ok);
  const resultDiags = d.filter((x) => x.where === "pr-body" && x.message.startsWith("结果 "));
  const lines = [
    "## 无代码变更检查",
    "",
    `> 由 \`ghc\` 生成 · issue ${refKey(issue.ref)} · HEAD \`${pr.headRefOid}\` · ${ok ? "通过" : "未通过"} · 生成于 ${generatedAt}`,
    "",
    "| 检查 | 结果 |",
    "|---|---|",
    `| diff 文件 | ${report.outside.length === 0 ? `${pr.files.length} 个文件，全部在 issue 范围内` : `超出范围：${report.outside.join("、")}`} |`,
    `| 范围内未改动 | ${report.untouched.length === 0 ? "无" : report.untouched.join("、")} |`,
    `| 链接与锚点 | ${badLinks.length === 0 ? `${report.links.length} 个，全部可解析` : `${badLinks.length}/${report.links.length} 个无法解析`} |`,
    `| 预期结果对应 | ${resultDiags.length === 0 ? "每条结果都有要点" : resultDiags.map((x) => x.message).join("；")} |`,
  ];
  const errors = d.filter((x) => x.severity === "error");
  if (errors.length > 0) lines.push("", ...errors.map((e) => `- ${e.where}：${e.message}`));
  return `${lines.join("\n")}\n`;
}

export type PublishOptions = {
  readonly json?: boolean;
};

export async function evPublish(ref: Ref, opts: PublishOptions = {}): Promise<number> {
  const t = await resolve(ref);
  const generatedAt = new Date().toISOString();
  if (t.body.kind === "no-code") {
    if (t.kind !== "pr") {
      throw new UsageError("无代码变更 issue 的检查发在它的 PR 上：ghc ev publish <PR>", {
        nextSteps: ["使用对应的 PR 引用运行 ghc ev publish <owner/repo#N>"],
      });
    }
    const identity = checkIdentity(t.pr, t.issue.ref);
    const nc = await checkNoCode(t.pr, t.body);
    const d = [...identity.diagnostics, ...checkPlacement(t.pr, t.issue), ...checkBody(t.pr, t.body), ...nc.diagnostics];
    const errors = d.filter((x) => x.severity === "error");
    const warns = d.filter((x) => x.severity === "warn");
    const ok = errors.length === 0;
    const url = await postComment(t.pr.ref, renderNoCode(t.issue, t.pr, nc.report, d, generatedAt));
    const reasons = errors.map((e) => `${e.where}: ${e.message}`);
    const warnings = warns.map((w) => `${w.where}: ${w.message}`);
    const nextSteps = ok ? [] : [`修复上述错误后重新运行 ghc ev publish ${refKey(t.pr.ref)}`];
    const summary = ok
      ? `已发布无代码变更检查结果（通过，${warns.length} 条警告）：${url}`
      : `已发布无代码变更检查结果（未通过，${errors.length} 个错误，${warns.length} 条警告）：${url}`;
    if (opts.json) {
      writeJson({
        ok,
        command: "ev publish",
        status: ok ? (warnings.length > 0 ? "warn" : "pass") : "fail",
        target: { kind: "pr", ref: refKey(t.pr.ref), issue: refKey(t.issue.ref) },
        summary,
        reasons,
        warnings,
        nextSteps,
        data: { kind: "no-code", published: true, skipped: false, url, report: nc.report, diagnostics: d },
      });
      return ok ? 0 : 1;
    }
    process.stdout.write(`${url}\n`);
    process.stderr.write(`ghc ev publish: ${summary}\n`);
    for (const w of warnings) process.stderr.write(`  WARN  ${w}\n`);
    if (!ok) {
      process.stderr.write("  未通过原因：\n");
      for (const r of reasons) process.stderr.write(`    - ${r}\n`);
      for (const s of nextSteps) process.stderr.write(`  下一步：${s}\n`);
    }
    return ok ? 0 : 1;
  }
  const { check, problems } = await runCheck(t);
  const { ok, targetRef, reasons, warnings, nextSteps } = checkSummaryFields(t, check, problems);
  if (t.kind === "pr" && ok && check.outcomes.every((x) => x.proof.kind === "test")) {
    const summary = `${refKey(t.pr.ref)}（issue ${refKey(t.issue.ref)}）：全部 ${check.outcomes.length} 条结果由 PR 的 test 检查证明（${check.testState}），无需证据包`;
    if (opts.json) {
      writeJson({
        ok: true,
        command: "ev publish",
        status: "noop",
        target: { kind: "pr", ref: targetRef, issue: refKey(t.issue.ref) },
        summary,
        reasons: [],
        warnings,
        nextSteps: [],
        data: { published: false, skipped: true, reason: "all_outcomes_proven_by_test_check", url: null, check },
      });
    } else {
      process.stdout.write(`${summary}\n`);
      for (const w of warnings) process.stderr.write(`ghc ev publish: 警告：${w}\n`);
    }
    return 0;
  }
  const det = await details(t, check);
  const hits = det.flatMap((x) => [
    ...(x.record.capture.kind === "run" ? scanSecrets(`${x.record.id} command`, x.record.capture.command) : []),
    ...scanSecrets(`${x.record.id} shows`, x.record.shows),
    ...(x.record.capture.kind === "run" ? scanSecrets(`${x.record.id} quotes`, x.record.capture.quotes.join("\n")) : []),
    ...scanSecrets(`${x.record.id} stdout`, x.stdout.text),
    ...scanSecrets(`${x.record.id} stderr`, x.stderr.text),
  ]);
  if (hits.length > 0) {
    const hitReasons = hits.map((h) => `疑似凭据（${h.kind}）在 ${h.where} 第 ${h.line} 行`);
    const hitNext = ["改用不打印凭据的命令重新采集（ghc ev run），或重新采集时改写 --shows 与 --quote，再发布"];
    if (opts.json) {
      writeJson({
        ok: false,
        command: "ev publish",
        status: "fail",
        target: { kind: t.kind, ref: targetRef, issue: refKey(t.issue.ref) },
        summary: `发现 ${hits.length} 处疑似凭据，拒绝发布证据包`,
        reasons: hitReasons,
        warnings,
        nextSteps: hitNext,
        data: { published: false, skipped: false, url: null, secretHits: hits },
      });
    } else {
      for (const r of hitReasons) process.stderr.write(`ghc: ${r}\n`);
      process.stderr.write("ghc: 拒绝发布。改用不打印凭据的命令重新采集（ghc ev run），或重新采集时改写 --shows 与 --quote，再发布。\n");
    }
    return 1;
  }
  const pack = toPack(check, generatedAt);
  const target = t.kind === "pr" ? t.pr.ref : t.issue.ref;
  const url = await postComment(target, renderPack(pack, det, check));
  const pubSummary = ok
    ? `已发布证据包（通过，${pack.linked}/${pack.total} 条结果齐全）：${url}`
    : `已发布证据包（未通过，${pack.linked}/${pack.total} 条结果齐全）：${url}`;
  if (opts.json) {
    writeJson({
      ok,
      command: "ev publish",
      status: ok ? (warnings.length > 0 ? "warn" : "pass") : "fail",
      target: { kind: t.kind, ref: targetRef, issue: refKey(t.issue.ref) },
      summary: pubSummary,
      reasons,
      warnings,
      nextSteps,
      data: { published: true, skipped: false, url, pack, problems },
    });
    return ok ? 0 : 1;
  }
  process.stdout.write(`${url}\n`);
  process.stderr.write(`ghc ev publish: ${pubSummary}\n`);
  for (const w of warnings) process.stderr.write(`  警告：${w}\n`);
  if (!ok) {
    process.stderr.write("  未通过原因：\n");
    for (const r of reasons) process.stderr.write(`    - ${r}\n`);
    if (nextSteps.length > 0) {
      process.stderr.write("  下一步：\n");
      for (const s of nextSteps) process.stderr.write(`    - ${s}\n`);
    }
  }
  return ok ? 0 : 1;
}
