// `ghc ev run` and `ghc ev attach`: observe one command (or files) and store the record.

import { createWriteStream } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { getIssue, type IssueData } from "../github.ts";
import { issueManaged } from "../managed.ts";
import { type Checkout, checkoutAt, fetchRefs, hasRef, headOf, isClean, treeOf } from "../git.ts";
import { type Acceptance, codeRepo, type IssueBody, parseIssue, type TypedOutcome } from "../issue.ts";
import { type Face, IMAGE_TYPES, isFace, isKind, KINDS, type Kind } from "../model.ts";
import { writeJson } from "../output.ts";
import { localPatchIds, type PatchId } from "../patch.ts";
import { UsageError } from "../proc.ts";
import { type Ref, type Repo, refKey, repoKey, sameRepo } from "../ref.ts";
import { defaultStep, isStep, requirementFor, type Step } from "../requirements.ts";
import { uploadAttachment } from "../upload.ts";
import { baseRefFor, reportUnlabeledEvidenceSkip } from "./publish.ts";
import {
  type AcceptRecord,
  type Attachment,
  type CheckoutState,
  type Completion,
  type EvidenceRecord,
  isAcceptRecord,
  missingQuotes,
  moveToFailedDir,
  newRecordDir,
  recordStep,
  recordSubject,
  type ResultRecord,
  saveRecord,
} from "./record.ts";
import { scanSecrets } from "./secrets.ts";

export type CaptureOptions = {
  readonly issue: Ref;
  readonly results: readonly number[];
  readonly accept?: number | null;
  readonly face: string | null;
  readonly kind: string | null;
  readonly step: string | null;
  readonly shows: string | null;
  readonly operated: string | null;
  readonly quotes: readonly string[];
  readonly checkouts: readonly string[];
};

type Subject =
  | { readonly of: "results"; readonly outcomes: readonly TypedOutcome[]; readonly face: Face; readonly kind: Kind; readonly step: Step }
  | { readonly of: "acceptance"; readonly acceptance: Acceptance };

type Target = {
  readonly body: IssueBody & { kind: "standard" | "integration" };
  readonly subject: Subject;
  readonly shows: string;
  readonly operated: string;
  /** The transit root whose transit branch is the target base; null for an independent or integration issue. */
  readonly root: Ref | null;
  readonly expectedRepo: Repo | null;
};

const recordFields = (s: Subject): Pick<ResultRecord, "results" | "face" | "kind" | "step"> | Pick<AcceptRecord, "acceptance"> =>
  s.of === "acceptance"
    ? { acceptance: { id: s.acceptance.id, digest: s.acceptance.digest } }
    : { results: s.outcomes.map((x) => ({ id: x.id, digest: x.digest })), face: s.face, kind: s.kind, step: s.step };

const targetFields = (issue: Ref, s: Subject) => ({
  kind: "issue" as const,
  ref: refKey(issue),
  ...(s.of === "acceptance"
    ? { accept: s.acceptance.id, service: s.acceptance.service }
    : { results: s.outcomes.map((x) => x.id), face: s.face, evidenceKind: s.kind, step: s.step }),
});

const stepsText = (face: Face): string => requirementFor(face).steps.map((s) => s.step).join(" → ");

export type CaptureDeps = {
  readonly getIssue: (ref: Ref) => Promise<IssueData>;
};

const LIVE_CAPTURE: CaptureDeps = { getIssue };

async function resolveTarget(o: CaptureOptions, issueData: IssueData): Promise<Target> {
  const parsed = parseIssue(issueData.body, { repo: o.issue.repo, hasParent: issueData.parent !== null });
  const body = parsed.value;
  if (body === null) {
    throw new UsageError(`${refKey(o.issue)} 的正文不合契约`, {
      diagnostics: parsed.diagnostics.map((d) => `${d.severity === "error" ? "ERROR" : "WARN"} ${d.where}: ${d.message}`),
      nextSteps: [`修复 issue 正文后运行 ghc lint ${refKey(o.issue)}`],
    });
  }
  if (body.kind === "no-code") throw new UsageError(`${refKey(o.issue)} 是无代码变更 issue，不采集运行证据`);
  const shows = o.shows?.trim() ?? "";
  if (shows === "") throw new UsageError("缺少 --shows：用一句话写明 reviewer 能从这条证据里看出什么");
  const operated = o.operated?.trim() ?? "";
  if (operated === "") {
    throw new UsageError("缺少 --operated：提出者自证这是真实操作，写明谁在哪个真实入口亲手做了什么、看到什么，以及这条记录里哪一处能证明");
  }
  const accept = o.accept ?? null;
  const subject = accept === null ? resultSubject(o, body) : acceptanceSubject(o, body, accept);
  const root = body.kind === "integration" ? null : issueData.parent;
  const expectedRepo = body.kind === "integration" ? null : codeRepo(issueData.body, o.issue.repo);
  return { body, subject, shows, operated, root, expectedRepo };
}

function acceptanceSubject(o: CaptureOptions, body: Target["body"], accept: number): Subject {
  if (o.results.length > 0 || o.face !== null || o.kind !== null || o.step !== null) {
    throw new UsageError("--accept 单独采一项服务验收，不与 --result、--face、--kind、--step 同用");
  }
  const acceptance = body.acceptances.find((x) => x.id === accept);
  if (acceptance === undefined) {
    const known = body.acceptances.map((x) => `验收 ${x.id}（${x.service}）`).join("、");
    throw new UsageError(`${refKey(o.issue)} 没有验收 ${accept}；${known === "" ? "它的正文没有「## 服务验收」条目" : `现有：${known}`}`);
  }
  return { of: "acceptance", acceptance };
}

function resultSubject(o: CaptureOptions, body: Target["body"]): Subject {
  if (o.results.length === 0) throw new UsageError("--result 至少给一个结果编号");
  const outcomes = o.results.map((n) => {
    const r = body.outcomes.find((x) => x.id === n);
    if (r === undefined) throw new UsageError(`${refKey(o.issue)} 没有结果 ${n}`);
    return r;
  });
  if (body.scope.faces.length === 0) {
    throw new UsageError(`${refKey(o.issue)} 的「## 影响范围」没有声明任何有效面`, {
      nextSteps: [`修复 issue 正文后运行 ghc lint ${refKey(o.issue)}`],
    });
  }
  let face: Face;
  if (o.face === null) {
    const only = body.scope.faces[0];
    if (body.scope.faces.length !== 1 || only === undefined) throw new UsageError(`这个 issue 声明了多个面，需要指定 --face：${body.scope.faces.join("、")}`);
    face = only;
  } else {
    if (!isFace(o.face) || !body.scope.faces.includes(o.face)) throw new UsageError(`--face ${o.face} 不在 issue 的影响范围里：${body.scope.faces.join("、")}`);
    face = o.face;
  }
  let kind: Kind;
  if (o.kind === null) {
    const tagged = [...new Set(outcomes.map((x) => x.kind))];
    const only = tagged[0];
    if (tagged.length !== 1 || only === undefined) {
      throw new UsageError(`这些结果在 issue 里标的类型不同（${outcomes.map((x) => `结果 ${x.id} [${x.kind}]`).join("、")}）：分开采集，或用 --kind 指定`);
    }
    kind = only;
  } else {
    if (!isKind(o.kind)) throw new UsageError(`未知的 --kind ${o.kind}，可选：${KINDS.join("、")}`);
    kind = o.kind;
  }
  let step: Step;
  if (o.step === null) {
    const only = defaultStep(face);
    if (only === null) throw new UsageError(`${face} 面的 [${kind}] 结果需要指定 --step：${stepsText(face)}`);
    step = only;
  } else {
    if (!isStep(o.step)) throw new UsageError(`未知的 --step ${o.step}`);
    step = o.step;
  }
  if (!requirementFor(face).steps.some((s) => s.step === step)) {
    throw new UsageError(`${face} 面的 [${kind}] 结果不需要步骤 ${step}；需要：${stepsText(face)}`);
  }
  return { of: "results", outcomes, face, kind, step };
}

type Opened = { readonly co: Checkout; readonly head: string };

/** Every checkout must be clean: evidence only means something for a committed HEAD. */
async function openCheckouts(paths: readonly string[]): Promise<Opened[]> {
  const list = paths.length === 0 ? [process.cwd()] : paths;
  const out: Opened[] = [];
  for (const p of list) {
    const co = await checkoutAt(resolve(p));
    if (!(await isClean(co.path))) {
      throw new UsageError(`${co.path} 有未提交的 tracked 改动：证据只对提交过的 HEAD 有意义，先提交再采集`, {
        nextSteps: [`在 ${co.path} 提交或清理未提交改动后重新采集`],
      });
    }
    out.push({ co, head: await headOf(co.path) });
  }
  return out;
}

function repoWarnings(opened: readonly Opened[], expectedRepo: Repo | null): string[] {
  if (expectedRepo === null || opened.some((x) => sameRepo(x.co.repo, expectedRepo))) return [];
  return [
    `检出仓库（${opened.map((x) => repoKey(x.co.repo)).join(", ")}）与 issue 期望代码仓库 ${repoKey(expectedRepo)} 不一致（可用 --checkout <path> 指定）`,
  ];
}

export async function checkoutPatch(
  path: string,
  root: Ref | null,
): Promise<{ patchId: PatchId | null; patchIdU0: PatchId | null; warning: string | null }> {
  try {
    const baseRef = await baseRefFor(path, root);
    let fetchWarning: string | null = null;
    if (baseRef.startsWith("origin/")) {
      const branch = baseRef.slice("origin/".length);
      try {
        await fetchRefs(path, "origin", [branch]);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        fetchWarning = `刷新远端基准分支 ${baseRef} 失败（${msg}），继续使用本地已有引用计算 patch-id`;
      }
    }
    if (!(await hasRef(path, baseRef))) {
      return {
        patchId: null,
        patchIdU0: null,
        warning: `缺少远端基准分支 ${baseRef}，请先在 ${path} 执行 git fetch origin；rebase 后的补丁等价判定将不可用`,
      };
    }
    const ids = await localPatchIds(path, baseRef);
    return { patchId: ids.patchId, patchIdU0: ids.patchIdU0, warning: fetchWarning };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { patchId: null, patchIdU0: null, warning: `无法计算 ${path} 的 patch-id：${msg}；rebase 后的补丁等价判定将不可用` };
  }
}

async function stateAfter(opened: readonly Opened[], root: Ref | null): Promise<{ checkouts: CheckoutState[]; warnings: string[] }> {
  const checkouts: CheckoutState[] = [];
  const warnings: string[] = [];
  for (const { co, head } of opened) {
    const { patchId, patchIdU0, warning } = await checkoutPatch(co.path, root);
    if (warning !== null) warnings.push(warning);
    const treeOid = await treeOf(co.path, head).catch(() => null);
    const cleanAfter = (await isClean(co.path)) && (await headOf(co.path)) === head;
    if (!cleanAfter) {
      warnings.push(`运行后工作区 ${co.path} 有未提交改动或 HEAD 已变化（cleanAfter=false）`);
    }
    checkouts.push({
      repo: repoKey(co.repo),
      path: co.path,
      head,
      ...(treeOid !== null ? { treeOid } : {}),
      patchId,
      ...(patchIdU0 !== null ? { patchIdU0 } : {}),
      cleanBefore: true,
      cleanAfter,
    });
  }
  return { checkouts, warnings };
}

/** Upload target: the integration issue's repo, else the first checkout's repo (where the PR lives). */
function uploadRepo(t: Target, opened: readonly Opened[], issue: Ref): Repo {
  if (t.body.kind === "integration") return issue.repo;
  const first = opened[0];
  if (first === undefined) throw new UsageError("没有可用的 checkout");
  return first.co.repo;
}

async function uploadAll(repo: Repo, files: readonly string[]): Promise<Attachment[]> {
  const out: Attachment[] = [];
  for (const f of files) out.push(await uploadAttachment(repo, f));
  return out;
}

async function imageFiles(paths: readonly string[]): Promise<{ files: string[]; skippedNonImages: string[] }> {
  const out: string[] = [];
  const skippedNonImages: string[] = [];
  for (const p of paths) {
    const abs = resolve(p);
    const s = await stat(abs).catch(() => null);
    if (s === null) throw new UsageError(`${p} 不存在`);
    if (s.isDirectory()) {
      for (const name of (await readdir(abs)).sort()) {
        if (IMAGE_TYPES[extname(name).toLowerCase()] !== undefined) out.push(join(abs, name));
        else skippedNonImages.push(join(abs, name));
      }
    } else if (IMAGE_TYPES[extname(abs).toLowerCase()] !== undefined) out.push(abs);
    else throw new UsageError(`${p} 不是图片（支持：png、jpg、jpeg、gif、webp）`);
  }
  return { files: out, skippedNonImages };
}

async function snapshot(dir: string | null): Promise<{ files: Map<string, number>; warning: string | null }> {
  const m = new Map<string, number>();
  if (dir === null) return { files: m, warning: null };
  const dirStat = await stat(dir).catch(() => null);
  if (dirStat === null || !dirStat.isDirectory()) {
    return { files: m, warning: `--artifacts 目录不存在或不是目录：${dir}` };
  }
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { files: m, warning: `无法读取 --artifacts 目录 ${dir}：${msg}` };
  }
  for (const n of names) {
    if (IMAGE_TYPES[extname(n).toLowerCase()] === undefined) continue;
    const s = await stat(join(dir, n)).catch(() => null);
    if (s !== null) m.set(join(dir, n), s.mtimeMs);
  }
  return { files: m, warning: null };
}

const label = (r: EvidenceRecord): string =>
  isAcceptRecord(r) ? `${recordSubject(r)} ${recordStep(r)}` : `${recordSubject(r)} [${r.kind}] ${r.face} ${r.step}`;
const checkoutSummary = (cs: readonly CheckoutState[]): string =>
  cs.map((c) => `${c.repo}@${c.head.slice(0, 7)}${c.patchId === null ? "" : ` (patch ${c.patchId.slice(0, 7)})`}`).join(", ");

const MAX_FAILURE_TAIL_LINES = 80;
const MAX_TAIL_LINE_CHARS = 1000;

type StreamTail = {
  readonly text: string;
  readonly total: number;
  readonly shown: number;
};

type OutputTailSummary = {
  readonly stdout: StreamTail;
  readonly stderr: StreamTail;
  readonly lines: readonly string[];
};

type RunFailure =
  | { readonly kind: "nonzero"; readonly code: number }
  | { readonly kind: "timeout"; readonly seconds: number }
  | { readonly kind: "signal"; readonly signal: string };

function splitLines(text: string): readonly string[] {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\n$/, "");
  return normalized === "" ? [] : normalized.split("\n");
}

function clampLine(line: string): string {
  return line.length > MAX_TAIL_LINE_CHARS
    ? `${line.slice(0, MAX_TAIL_LINE_CHARS)}…(${line.length - MAX_TAIL_LINE_CHARS} chars truncated)`
    : line;
}

function sliceTail(all: readonly string[], budget: number): StreamTail {
  if (all.length === 0 || budget <= 0) return { text: "", total: all.length, shown: 0 };
  const kept = all.slice(-budget).map(clampLine);
  return { text: kept.join("\n"), total: all.length, shown: kept.length };
}

function summarizeFailureOutput(
  stdoutText: string,
  stderrText: string,
  maxLines = MAX_FAILURE_TAIL_LINES,
): OutputTailSummary {
  const stdoutAll = splitLines(stdoutText);
  const stderrAll = splitLines(stderrText);
  const half = Math.floor(maxLines / 2);
  const stderrNeed = stderrAll.length;
  const stdoutNeed = stdoutAll.length;
  let stderrBudget = 0;
  let stdoutBudget = 0;
  if (stderrNeed === 0) {
    stdoutBudget = Math.min(stdoutNeed, maxLines);
  } else if (stdoutNeed === 0) {
    stderrBudget = Math.min(stderrNeed, maxLines);
  } else {
    stderrBudget = Math.min(stderrNeed, half);
    stdoutBudget = Math.min(stdoutNeed, maxLines - stderrBudget);
    const remaining = maxLines - stderrBudget - stdoutBudget;
    if (remaining > 0) {
      if (stderrBudget < stderrNeed) stderrBudget = Math.min(stderrNeed, stderrBudget + remaining);
      else if (stdoutBudget < stdoutNeed) stdoutBudget = Math.min(stdoutNeed, stdoutBudget + remaining);
    }
  }
  const stderr = sliceTail(stderrAll, stderrBudget);
  const stdout = sliceTail(stdoutAll, stdoutBudget);
  const lines: string[] = [];
  if (stderr.shown > 0) {
    lines.push(`stderr 末尾（${stderr.shown}/${stderr.total} 行）：`);
    for (const l of stderr.text.split("\n")) lines.push(`  ${l}`);
  }
  if (stdout.shown > 0) {
    lines.push(`stdout 末尾（${stdout.shown}/${stdout.total} 行）：`);
    for (const l of stdout.text.split("\n")) lines.push(`  ${l}`);
  }
  if (lines.length === 0) {
    lines.push("输出为空（stdout 0 行，stderr 0 行）");
  }
  return { stdout, stderr, lines };
}

function classifyCompletion(
  completion: Completion,
): { readonly ok: true } | { readonly ok: false; readonly failure: RunFailure } {
  switch (completion.kind) {
    case "exited":
      return completion.code === 0
        ? { ok: true }
        : { ok: false, failure: { kind: "nonzero", code: completion.code } };
    case "timeout":
      return { ok: false, failure: { kind: "timeout", seconds: completion.seconds } };
    case "signal":
      return { ok: false, failure: { kind: "signal", signal: completion.signal } };
  }
}

function describeFailure(
  failure: RunFailure,
  failedDir: string,
): { readonly exitCode: number; readonly compText: string; readonly reason: string; readonly nextStep: string } {
  switch (failure.kind) {
    case "nonzero":
      return {
        exitCode: failure.code,
        compText: `exit ${failure.code}`,
        reason: `命令执行失败，退出码为 ${failure.code}`,
        nextStep: `检查诊断日志 ${failedDir}（stdout.txt / stderr.txt）并修复后重新采集`,
      };
    case "timeout":
      return {
        exitCode: 124,
        compText: `超时 ${failure.seconds}s`,
        reason: `命令执行超时（${failure.seconds}s）`,
        nextStep: `增大 --timeout 或改用耗时更短的观察命令重新采集（诊断日志：${failedDir}）`,
      };
    case "signal":
      return {
        exitCode: 128,
        compText: `信号 ${failure.signal} 终止`,
        reason: `命令被信号 ${failure.signal} 终止`,
        nextStep: `排查命令被信号终止的原因并重新采集（诊断日志：${failedDir}）`,
      };
  }
}

export type RunOptions = CaptureOptions & {
  readonly argv: readonly string[];
  readonly artifacts: string | null;
  readonly timeoutSeconds: number | null;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly json?: boolean;
};

export async function evRun(o: RunOptions, deps: CaptureDeps = LIVE_CAPTURE): Promise<number> {
  const issueData = await deps.getIssue(o.issue);
  if (!(await issueManaged(issueData, deps.getIssue))) return reportUnlabeledEvidenceSkip("ev run", o.issue, "Issue", o.json === true);
  if (o.argv.length === 0) throw new UsageError('缺少要执行的命令：ghc ev run <issue> --result N --shows "<看点>" --operated "<真实操作自证>" --quote "<输出原文>" [--step S] -- <command>');
  if (o.quotes.length === 0) {
    throw new UsageError('缺少 --quote：从命令输出里原样引用能看出结果的那一段（可重复），ghc 会核对它确实出现在输出里', {
      nextSteps: ['用法：ghc ev run <issue> --result N --shows "<看点>" --operated "<真实操作自证>" --quote "<输出原文>" -- <command>'],
    });
  }
  const t = await resolveTarget(o, issueData);
  const cos = await openCheckouts(o.checkouts);
  const warnings = repoWarnings(cos, t.expectedRepo);
  const artifactsDir = o.artifacts === null ? null : resolve(o.artifacts);
  const pre = await snapshot(artifactsDir);
  if (pre.warning !== null) warnings.push(pre.warning);
  const { id, dir } = await newRecordDir(o.issue);
  const shell = process.env.SHELL ?? "/bin/sh";
  const cwd = o.cwd === undefined ? process.cwd() : resolve(o.cwd);
  const command = o.argv.length === 1 ? (o.argv[0] as string) : o.argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`)).join(" ");
  const startedAt = new Date().toISOString();
  const proc = Bun.spawn([shell, "-c", command], {
    cwd,
    ...(o.env !== undefined ? { env: { ...process.env, ...o.env } } : {}),
    stdin: "inherit",
    stdout: "pipe",
    stderr: "pipe",
  });
  const tee = async (stream: ReadableStream<Uint8Array>, file: string, sink: NodeJS.WriteStream | null): Promise<number> => {
    const out = createWriteStream(join(dir, file));
    let lines = 0;
    let last = 10;
    for await (const chunk of stream) {
      out.write(chunk);
      if (sink !== null) sink.write(chunk);
      for (const b of chunk) if (b === 10) lines++;
      last = chunk.at(-1) ?? last;
    }
    const done = Promise.withResolvers<void>();
    out.end(done.resolve);
    await done.promise;
    return last === 10 ? lines : lines + 1;
  };
  let timedOut = false;
  const timer =
    o.timeoutSeconds === null
      ? null
      : setTimeout(() => {
          timedOut = true;
          proc.kill("SIGTERM");
        }, o.timeoutSeconds * 1000);
  const [stdoutLines, stderrLines, code] = await Promise.all([
    tee(proc.stdout, "stdout.txt", o.json ? null : process.stdout),
    tee(proc.stderr, "stderr.txt", o.json ? null : process.stderr),
    proc.exited,
  ]);
  clearTimeout(timer ?? undefined);
  const endedAt = new Date().toISOString();
  const completion: Completion = timedOut
    ? { kind: "timeout", seconds: o.timeoutSeconds ?? 0 }
    : proc.signalCode !== null
      ? { kind: "signal", signal: String(proc.signalCode) }
      : { kind: "exited", code };
  const stdoutText = await Bun.file(join(dir, "stdout.txt")).text();
  const stderrText = await Bun.file(join(dir, "stderr.txt")).text();
  const secretHits = [
    ...scanSecrets("command", command),
    ...scanSecrets("shows", t.shows),
    ...scanSecrets("operated", t.operated),
    ...scanSecrets("quotes", o.quotes.join("\n")),
    ...scanSecrets("stdout", stdoutText),
    ...scanSecrets("stderr", stderrText),
  ];
  if (secretHits.length > 0) {
    await rm(dir, { recursive: true, force: true });
    throw new UsageError(`发现 ${secretHits.length} 处疑似凭据，没有保存这条记录`, {
      diagnostics: secretHits.map((h) => `疑似凭据（${h.kind}）在 ${h.where} 第 ${h.line} 行`),
      nextSteps: ["改用不打印凭据的命令（或脱敏输出）重新运行 ghc ev run"],
    });
  }
  const completionOutcome = classifyCompletion(completion);
  if (!completionOutcome.ok) {
    const failedDir = await moveToFailedDir(o.issue, id, dir);
    const tailSummary = summarizeFailureOutput(stdoutText, stderrText, MAX_FAILURE_TAIL_LINES);
    const info = describeFailure(completionOutcome.failure, failedDir);
    const summary = `命令失败（${refKey(o.issue)} · ${info.compText}），未保存为有效证据，日志已保留在 ${failedDir}`;
    const reasons = [info.reason, `诊断日志已保留：${failedDir}`, ...tailSummary.lines];
    const nextSteps = [info.nextStep];
    if (o.json) {
      writeJson({
        ok: false,
        command: "ev run",
        status: "fail",
        target: targetFields(o.issue, t.subject),
        summary,
        reasons,
        warnings: [...new Set(warnings)],
        nextSteps,
        data: {
          recordId: null,
          saved: false,
          recordValid: false,
          exitCode: info.exitCode,
          completion,
          failedDir,
          stdoutLines,
          stderrLines,
          stdoutTail: tailSummary.stdout.text,
          stderrTail: tailSummary.stderr.text,
        },
      });
    } else {
      process.stderr.write(`ghc: ${summary}\n`);
      process.stderr.write(`ghc: 诊断日志：${failedDir}（stdout ${stdoutLines} 行 · stderr ${stderrLines} 行）\n`);
      for (const w of new Set(warnings)) process.stderr.write(`ghc: 警告：${w}\n`);
      process.stderr.write(`ghc: 未通过原因：${info.reason}\n`);
      for (const line of tailSummary.lines) process.stderr.write(`ghc: ${line}\n`);
      for (const s of nextSteps) process.stderr.write(`ghc: 下一步：${s}\n`);
    }
    return info.exitCode;
  }
  const output = `${stdoutText}\n${stderrText}`;
  const missing = missingQuotes(output, o.quotes);
  if (missing.length > 0) {
    const failedDir = await moveToFailedDir(o.issue, id, dir);
    const tailSummary = summarizeFailureOutput(stdoutText, stderrText, MAX_FAILURE_TAIL_LINES);
    throw new UsageError("引文不在命令输出里，没有保存这条记录", {
      diagnostics: [...missing.map((q) => `找不到：${q}`), `诊断日志已保留：${failedDir}`, ...tailSummary.lines],
      nextSteps: [`查看诊断日志 ${failedDir}，对照实际输出修正 --quote 后重新采集（空白差异不计）`],
    });
  }
  const post = await snapshot(artifactsDir);
  if (post.warning !== null && pre.warning === null) warnings.push(post.warning);
  const fresh = [...post.files].filter(([p, m]) => pre.files.get(p) !== m).map(([p]) => p).sort();
  if (artifactsDir !== null && pre.warning === null && post.warning === null && fresh.length === 0) {
    warnings.push(`--artifacts 目录 ${artifactsDir} 中未发现新增或更新的图片文件（支持：png、jpg、jpeg、gif、webp）`);
  }
  const attachments = await uploadAll(uploadRepo(t, cos, o.issue), fresh);
  const after = await stateAfter(cos, t.root);
  warnings.push(...after.warnings);
  const record: EvidenceRecord = {
    id,
    issue: refKey(o.issue),
    ...recordFields(t.subject),
    shows: t.shows,
    operated: t.operated,
    capture: { kind: "run", command, shell, cwd, completion, stdoutLines, stderrLines, quotes: o.quotes },
    startedAt,
    endedAt,
    checkouts: after.checkouts,
    attachments,
  };
  await saveRecord(dir, record);
  const exitCode = 0;
  const recordValid = true;
  const compText = "exit 0";
  const reasons: string[] = [];
  const nextSteps = [`运行 ghc ev check ${refKey(o.issue)} 检查证据完备性`];
  const summary = `已记录 ${id}（${refKey(o.issue)} ${label(record)} · ${compText}${attachments.length > 0 ? ` · 截图 ${attachments.length} 张` : ""}）`;
  if (o.json) {
    writeJson({
      ok: true,
      command: "ev run",
      status: warnings.length > 0 ? "warn" : "pass",
      target: targetFields(o.issue, t.subject),
      summary,
      reasons,
      warnings: [...new Set(warnings)],
      nextSteps,
      data: {
        recordId: id,
        dir,
        recordValid,
        exitCode,
        completion,
        stdoutLines,
        stderrLines,
        attachments,
        checkouts: after.checkouts,
      },
    });
  } else {
    process.stderr.write(`ghc: ${summary}\n`);
    process.stderr.write(`ghc: 检出 ${checkoutSummary(after.checkouts)} · stdout ${stdoutLines} 行 · stderr ${stderrLines} 行 · 目录 ${dir}\n`);
    for (const w of new Set(warnings)) process.stderr.write(`ghc: 警告：${w}\n`);
  }
  return exitCode;
}

export type AttachOptions = CaptureOptions & {
  readonly files: readonly string[];
  readonly json?: boolean;
};

export async function evAttach(o: AttachOptions, deps: CaptureDeps = LIVE_CAPTURE): Promise<number> {
  const issueData = await deps.getIssue(o.issue);
  if (!(await issueManaged(issueData, deps.getIssue))) return reportUnlabeledEvidenceSkip("ev attach", o.issue, "Issue", o.json === true);
  if (o.quotes.length > 0) throw new UsageError("ghc ev attach 登记截图，不写 --quote：图里能看出什么写在 --shows");
  const t = await resolveTarget(o, issueData);
  const attachSecrets = [...scanSecrets("shows", t.shows), ...scanSecrets("operated", t.operated)];
  if (attachSecrets.length > 0) {
    throw new UsageError(`发现 ${attachSecrets.length} 处疑似凭据，已拒绝登记附件`, {
      diagnostics: attachSecrets.map((h) => `疑似凭据（${h.kind}）在 ${h.where} 第 ${h.line} 行`),
      nextSteps: ["改写 --shows 与 --operated 去除凭据后重新运行 ghc ev attach"],
    });
  }
  const cos = await openCheckouts(o.checkouts);
  const warnings = repoWarnings(cos, t.expectedRepo);
  const scanned = await imageFiles(o.files);
  if (scanned.files.length === 0) {
    const skippedNote = scanned.skippedNonImages.length > 0 ? `（跳过 ${scanned.skippedNonImages.length} 个非图片文件：${scanned.skippedNonImages.slice(0, 3).join(", ")}）` : "";
    throw new UsageError(`没有找到图片文件（支持：png、jpg、jpeg、gif、webp）${skippedNote}`);
  }
  if (scanned.skippedNonImages.length > 0) {
    warnings.push(`目录中已跳过 ${scanned.skippedNonImages.length} 个非图片文件（仅上传 png/jpg/jpeg/gif/webp）`);
  }
  const { id, dir } = await newRecordDir(o.issue);
  const startedAt = new Date().toISOString();
  const attachments = await uploadAll(uploadRepo(t, cos, o.issue), scanned.files);
  const after = await stateAfter(cos, t.root);
  warnings.push(...after.warnings);
  const record: EvidenceRecord = {
    id,
    issue: refKey(o.issue),
    ...recordFields(t.subject),
    shows: t.shows,
    operated: t.operated,
    capture: { kind: "attach" },
    startedAt,
    endedAt: new Date().toISOString(),
    checkouts: after.checkouts,
    attachments,
  };
  await saveRecord(dir, record);
  const summary = `已记录 ${id}（${refKey(o.issue)} ${label(record)}，截图 ${attachments.length} 张）`;
  const uniqueWarnings = [...new Set(warnings)];
  if (o.json) {
    writeJson({
      ok: true,
      command: "ev attach",
      status: uniqueWarnings.length > 0 ? "warn" : "pass",
      target: targetFields(o.issue, t.subject),
      summary,
      reasons: [],
      warnings: uniqueWarnings,
      nextSteps: [`运行 ghc ev check ${refKey(o.issue)} 检查证据完备性`],
      data: {
        recordId: id,
        dir,
        attachments,
        checkouts: after.checkouts,
      },
    });
  } else {
    process.stdout.write(`${summary}\n`);
    process.stdout.write(`  检出：${checkoutSummary(after.checkouts)}\n`);
    process.stdout.write(`  目录：${dir}\n`);
    for (const a of attachments) process.stdout.write(`  附件：${a.source} -> ${a.url}\n`);
    for (const w of uniqueWarnings) process.stdout.write(`  警告：${w}\n`);
  }
  return 0;
}
