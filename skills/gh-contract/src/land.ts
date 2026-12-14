import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getIssue, getPr, type IssueData, type PrChecks, type PrData, prChecks, type PrState, prState, squashMerge } from "./github.ts";
import {
  checkoutAt,
  checkoutBranch,
  checkoutDetached,
  cloneRepo,
  currentBranch,
  fetchRefs,
  headOf,
  isClean,
  localAncestor,
  pushWithLease,
  unmergedFiles,
} from "./git.ts";
import { formatDiagnostic } from "./lint.ts";
import { prMergeReady, treeMergeReady, treeStatus } from "./merge.ts";
import type { Diagnostic } from "./model.ts";
import { type CommandStatus, type JsonEnvelope, writeJson } from "./output.ts";
import { localPatchId, localPatchIds, type PatchId } from "./patch.ts";
import { run, runOk, UsageError } from "./proc.ts";
import { type Ref, refKey, type Repo, repoKey, sameRepo } from "./ref.ts";

const short = (sha: string): string => sha.slice(0, 7);

const stage = (name: string, detail: string): void => {
  process.stdout.write(`${name}\t${detail}\n`);
};

function reportStage(name: string, problems: readonly Diagnostic[], write: (line: string) => void = (line) => process.stdout.write(line)): boolean {
  const errors = problems.filter((p) => p.severity === "error");
  if (errors.length === 0) {
    write(`${name}\t通过\n`);
    return true;
  }
  write(`${name}\t${errors.length} 项问题\n`);
  for (const p of problems) write(`${formatDiagnostic(p)}\n`);
  return false;
}

export type RebaseOutcome =
  | { readonly kind: "up-to-date"; readonly head: string }
  | {
      readonly kind: "rebased";
      readonly oldHead: string;
      readonly newHead: string;
      readonly oldPatch: PatchId;
      readonly newPatch: PatchId;
      readonly oldPatchU0?: PatchId;
      readonly newPatchU0?: PatchId;
    }
  | { readonly kind: "conflict"; readonly files: readonly string[] };

export type LandOutcome =
  | { readonly kind: "merged"; readonly head: string; readonly rebased: boolean; readonly patchId: PatchId }
  | { readonly kind: "conflict"; readonly files: readonly string[] }
  | { readonly kind: "patch_changed"; readonly oldPatch: PatchId; readonly newPatch: PatchId; readonly newHead: string }
  | { readonly kind: "checks_failed"; readonly detail: string }
  | { readonly kind: "not_merge_ready"; readonly diagnostics: readonly Diagnostic[] }
  | { readonly kind: "merge_refused"; readonly detail: string }
  | { readonly kind: "readback_failed"; readonly detail: string };

export async function rebaseOnto(path: string, baseRef: string): Promise<RebaseOutcome> {
  const oldHead = await headOf(path);
  if (await localAncestor(path, baseRef, oldHead)) return { kind: "up-to-date", head: oldHead };
  const oldIds = await localPatchIds(path, baseRef, oldHead);
  const r = await run(["git", "-C", path, "rebase", baseRef]);
  if (r.code !== 0) {
    const files = await unmergedFiles(path);
    await runOk(["git", "-C", path, "rebase", "--abort"]);
    return { kind: "conflict", files };
  }
  const newHead = await headOf(path);
  const newIds = await localPatchIds(path, baseRef, newHead);
  return {
    kind: "rebased",
    oldHead,
    newHead,
    oldPatch: oldIds.patchId,
    newPatch: newIds.patchId,
    oldPatchU0: oldIds.patchIdU0,
    newPatchU0: newIds.patchIdU0,
  };
}

export type Workspace = { readonly path: string; readonly close: () => Promise<void> };

async function workspaceFor(pr: PrData, checkout: string | null): Promise<Workspace> {
  if (checkout !== null) {
    const co = await checkoutAt(checkout);
    if (!sameRepo(co.repo, pr.ref.repo)) throw new UsageError(`--checkout 指向 ${repoKey(co.repo)}，PR 属于 ${repoKey(pr.ref.repo)}`);
    if (!(await isClean(co.path))) throw new UsageError(`--checkout ${co.path} 有未提交的改动：先提交或清理，ghc land 只在干净检出上 rebase`);
    const branch = await currentBranch(co.path);
    const head = await headOf(co.path);
    return {
      path: co.path,
      close: async () => {
        if (branch === null) await checkoutDetached(co.path, head);
        else await checkoutBranch(co.path, branch);
      },
    };
  }
  const dir = await mkdtemp(join(tmpdir(), "ghc-land-"));
  const path = join(dir, pr.ref.repo.name);
  await cloneRepo(pr.ref.repo, path);
  return { path, close: async () => { await rm(dir, { recursive: true, force: true }); } };
}

export type WaitDecision =
  | { readonly kind: "wait" }
  | { readonly kind: "success"; readonly detail: string }
  | { readonly kind: "failure"; readonly detail: string };

export type WaitInput = {
  /** The HEAD being landed; a rollup still reporting another HEAD has nothing to read yet. */
  readonly head: string;
  readonly snapshot: PrChecks;
  readonly now: number;
  readonly startedAt: number;
  readonly noChecksAt: number;
  readonly deadline: number;
  readonly timeoutSeconds: number;
};

/** One poll of the PR's checks: keep waiting, merge on, or stop with a failure. `evidence/` statuses never count. */
export function checkWaitDecision(w: WaitInput): WaitDecision {
  if (w.snapshot.head === w.head) {
    const active = w.snapshot.checks.filter((c) => !c.name.startsWith("evidence/"));
    const failed = active.filter((c) => c.state === "failure");
    if (failed.length > 0) return { kind: "failure", detail: failed.map((c) => `${c.name}=${c.state}`).join("、") };
    if (active.length > 0 && active.every((c) => c.state === "success")) return { kind: "success", detail: `${active.length} 个检查 success` };
    if (active.length === 0 && w.now >= w.noChecksAt) {
      return { kind: "success", detail: `无检查（GitHub 在 ${Math.round((w.now - w.startedAt) / 1000)}s 内未登记）` };
    }
  }
  if (w.now >= w.deadline) {
    if (w.snapshot.head !== w.head) {
      return {
        kind: "failure",
        detail: `${w.timeoutSeconds}s 内未全部 success（期望 HEAD ${short(w.head)}，GitHub 当前 HEAD ${w.snapshot.head === "" ? "无" : short(w.snapshot.head)}）`,
      };
    }
    const active = w.snapshot.checks.filter((c) => !c.name.startsWith("evidence/"));
    const pending = active.filter((c) => c.state === "pending").map((c) => c.name);
    return {
      kind: "failure",
      detail:
        pending.length > 0
          ? `${w.timeoutSeconds}s 内未全部 success（仍在等待：${pending.join("、")}；HEAD ${short(w.head)}）`
          : `${w.timeoutSeconds}s 内未全部 success（HEAD ${short(w.head)} 尚无检查结果）`,
    };
  }
  return { kind: "wait" };
}

async function waitChecks(
  ref: Ref,
  head: string,
  pollSeconds: number,
  timeoutSeconds: number,
  log: (name: string, detail: string) => void = stage,
): Promise<number> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutSeconds * 1000;
  const noChecksAt = startedAt + 60_000;
  let reported = false;
  for (;;) {
    const snapshot = await prChecks(ref);
    const d = checkWaitDecision({ head, snapshot, now: Date.now(), startedAt, noChecksAt, deadline, timeoutSeconds });
    if (d.kind === "success") {
      log("checks", d.detail);
      return 0;
    }
    if (d.kind === "failure") {
      log("checks", d.detail);
      return 1;
    }
    if (!reported) {
      if (snapshot.head !== head) {
        log("checks", `等待 GitHub 为 HEAD ${short(head)} 登记检查（当前 ${snapshot.head === "" ? "无" : short(snapshot.head)}，最多 ${timeoutSeconds}s）`);
      } else {
        const pending = snapshot.checks.filter((c) => !c.name.startsWith("evidence/") && c.state === "pending").map((c) => c.name);
        log("checks", `等待检查完成：${pending.join("、") || "检查登记中"}（最多 ${timeoutSeconds}s）`);
      }
      reported = true;
    }
    await Bun.sleep(pollSeconds * 1000);
  }
}

export type Pipeline = {
  readonly ref: Ref;
  readonly pr: PrData;
  readonly base: string;
  readonly headRef: string;
  readonly checkout: string | null;
  readonly pollSeconds: number;
  readonly timeoutSeconds: number;
  readonly verify: (head: string) => Promise<readonly Diagnostic[]>;
  readonly readback: (state: PrState) => Promise<{ readonly ok: boolean; readonly detail: string }>;
};

/** Every effect `landPipeline` has outside its decisions, so the decisions run without a network or a checkout. */
export type LandDeps = {
  readonly workspace: (pr: PrData, checkout: string | null) => Promise<Workspace>;
  readonly fetchRefs: (path: string, remote: string, refs: readonly string[]) => Promise<void>;
  readonly revParse: (path: string, rev: string) => Promise<string>;
  readonly checkoutDetached: (path: string, rev: string) => Promise<void>;
  readonly rebaseOnto: (path: string, baseRef: string) => Promise<RebaseOutcome>;
  readonly localPatchId: (path: string, baseRef: string, head?: string) => Promise<PatchId>;
  readonly pushWithLease: (path: string, headRef: string, expected: string) => Promise<void>;
  readonly waitChecks: (ref: Ref, head: string, pollSeconds: number, timeoutSeconds: number) => Promise<number>;
  readonly squashMerge: (ref: Ref, head: string) => Promise<{ readonly ok: boolean; readonly output: string }>;
  readonly prState: (ref: Ref) => Promise<PrState>;
  readonly issueState: (ref: Ref) => Promise<IssueData["state"]>;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log: (line: string) => void;
};

const LAND_DEPS: LandDeps = {
  workspace: workspaceFor,
  fetchRefs,
  revParse: async (path, rev) => (await runOk(["git", "-C", path, "rev-parse", rev])).trim(),
  checkoutDetached,
  rebaseOnto,
  localPatchId,
  pushWithLease,
  waitChecks,
  squashMerge,
  prState,
  issueState: async (ref) => (await getIssue(ref)).state,
  now: () => Date.now(),
  sleep: (ms) => Bun.sleep(ms),
  log: (line) => void process.stdout.write(line),
};

/** The issue reads and clock a readback needs, so it runs without a network. */
export type ReadbackDeps = Pick<LandDeps, "issueState" | "now" | "sleep" | "log">;

export type Readback = { readonly ok: boolean; readonly detail: string };

/** Poll the tree's issues until every one reads CLOSED, or `timeoutSeconds` passes. */
export async function readbackTree(issues: readonly Ref[], pollSeconds: number, timeoutSeconds: number, deps: ReadbackDeps): Promise<Readback> {
  const deadline = deps.now() + timeoutSeconds * 1000;
  let reported = false;
  for (;;) {
    const open: string[] = [];
    for (const r of issues) if ((await deps.issueState(r)) !== "CLOSED") open.push(refKey(r));
    if (open.length === 0) return { ok: true, detail: `${issues.length} 个树 issue 全部 CLOSED` };
    if (deps.now() >= deadline) return { ok: false, detail: `仍未 CLOSED：${open.join(", ")}` };
    if (!reported) {
      deps.log(`readback\t等待 ${open.join(", ")} CLOSED（最多 ${timeoutSeconds}s）\n`);
      reported = true;
    }
    await deps.sleep(pollSeconds * 1000);
  }
}

/** Poll the issue the landed PR closes until it reads CLOSED, or `timeoutSeconds` passes. */
export async function readbackIssue(issue: Ref, pollSeconds: number, timeoutSeconds: number, deps: ReadbackDeps): Promise<Readback> {
  const deadline = deps.now() + timeoutSeconds * 1000;
  let reported = false;
  for (;;) {
    const state = await deps.issueState(issue);
    if (state === "CLOSED") return { ok: true, detail: `MERGED; ${refKey(issue)} CLOSED` };
    if (deps.now() >= deadline) return { ok: false, detail: `PR 已 MERGED，但 ${refKey(issue)} 是 ${state}` };
    if (!reported) {
      deps.log(`readback\t等待 ${refKey(issue)} CLOSED（${state}，最多 ${timeoutSeconds}s）\n`);
      reported = true;
    }
    await deps.sleep(pollSeconds * 1000);
  }
}

export async function landPipelineDetailed(p: Pipeline, deps: LandDeps = LAND_DEPS): Promise<LandOutcome> {
  const step = (name: string, detail: string): void => deps.log(`${name}\t${detail}\n`);
  const ws = await deps.workspace(p.pr, p.checkout);
  try {
    await deps.fetchRefs(ws.path, "origin", [p.base, p.headRef]);
    const head = await deps.revParse(ws.path, `origin/${p.headRef}`);
    step("fetch", `origin/${p.base} origin/${p.headRef}@${short(head)}`);
    await deps.checkoutDetached(ws.path, head);
    const baseRef = `origin/${p.base}`;
    const rebase = await deps.rebaseOnto(ws.path, baseRef);
    if (rebase.kind === "conflict") {
      step("rebase", `${rebase.files.length} 个文件冲突，已 abort，远端分支不变`);
      for (const f of rebase.files) deps.log(`冲突\t${f}\n`);
      return { kind: "conflict", files: rebase.files };
    }
    let current = head;
    if (rebase.kind === "up-to-date") step("rebase", `分支已是最新（已包含 ${baseRef}，HEAD ${short(head)}），无需 rebase`);
    else {
      current = rebase.newHead;
      step("rebase", `${short(rebase.oldHead)} → ${short(rebase.newHead)}`);
    }
    const patch = rebase.kind === "rebased" ? rebase.newPatch : await deps.localPatchId(ws.path, baseRef);
    if (rebase.kind === "rebased") {
      step("patch-id", `${short(rebase.oldPatch)} → ${short(patch)}`);
      await deps.pushWithLease(ws.path, p.headRef, rebase.oldHead);
      const u0Matches =
        rebase.oldPatchU0 !== undefined && rebase.newPatchU0 !== undefined && rebase.oldPatchU0 === rebase.newPatchU0;
      if (rebase.oldPatch !== patch && !u0Matches) {
        step(
          "patch-changed",
          `已将新 HEAD ${short(current)} 推送到 origin/${p.headRef}；patch 已从 ${short(rebase.oldPatch)} 变为 ${short(patch)}，需要复核（复核后运行 ghc gate header ${refKey(p.ref)} --result PASS 并重跑 ghc land）`,
        );
        return { kind: "patch_changed", oldPatch: rebase.oldPatch, newPatch: patch, newHead: current };
      }
      if (rebase.oldPatch !== patch && u0Matches) {
        step("patch-u0", `仅上下文变化（u0 ${short(rebase.newPatchU0!)} 不变），补丁等价`);
      }
    } else step("patch-id", patch);
    const checks = await deps.waitChecks(p.ref, current, p.pollSeconds, p.timeoutSeconds);
    if (checks !== 0) return { kind: "checks_failed", detail: `HEAD ${short(current)} 的检查未通过` };
    const problems = await p.verify(current);
    if (!reportStage("merge-ready", problems, deps.log)) return { kind: "not_merge_ready", diagnostics: problems };
    const merge = await deps.squashMerge(p.ref, current);
    if (!merge.ok) {
      step("merge", merge.output);
      return { kind: "merge_refused", detail: merge.output };
    }
    step("merge", `squash --delete-branch --match-head-commit ${short(current)}`);
    const state = await deps.prState(p.ref);
    if (state.state !== "MERGED") {
      const detail = `PR 状态是 ${state.state}（期望 MERGED）`;
      step("readback", detail);
      return { kind: "readback_failed", detail };
    }
    const readback = await p.readback(state);
    step("readback", readback.detail);
    return readback.ok
      ? { kind: "merged", head: current, rebased: rebase.kind === "rebased", patchId: patch }
      : { kind: "readback_failed", detail: readback.detail };
  } finally {
    try {
      await ws.close();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      deps.log(`WARN  cleanup  工作区清理失败：${msg}\n`);
    }
  }
}

export async function landPipeline(p: Pipeline, deps: LandDeps = LAND_DEPS): Promise<number> {
  const outcome = await landPipelineDetailed(p, deps);
  return outcome.kind === "merged" ? 0 : 1;
}

export type LandOptions = {
  readonly issue: Ref;
  readonly checkout: string | null;
  readonly pollSeconds: number;
  readonly timeoutSeconds: number;
};

export async function landPrDetailed(ref: Ref, o: LandOptions, deps: LandDeps = LAND_DEPS): Promise<LandOutcome> {
  const pr = await getPr(ref);
  if (pr.state !== "OPEN") {
    const detail = `${refKey(ref)} 状态是 ${pr.state}（必须为 OPEN 才能落盘）`;
    deps.log(`pr\t${detail}\n`);
    return { kind: "merge_refused", detail };
  }
  if (pr.headRepo !== null && !sameRepo(pr.headRepo, pr.ref.repo)) {
    const detail = `${refKey(ref)} 的 head 在 fork ${repoKey(pr.headRepo)}：无法推送，拒绝落盘`;
    deps.log(`pr\t${detail}\n`);
    return { kind: "merge_refused", detail };
  }
  return landPipelineDetailed({
    ref,
    pr,
    base: pr.baseRefName,
    headRef: pr.headRefName,
    checkout: o.checkout,
    pollSeconds: o.pollSeconds,
    timeoutSeconds: o.timeoutSeconds,
    verify: (head) => prMergeReady(ref, { issue: o.issue, head }),
    readback: async (state) => {
      if (pr.baseRefName !== state.defaultBranch) return { ok: true, detail: "MERGED" };
      return readbackIssue(o.issue, o.pollSeconds, o.timeoutSeconds, deps);
    },
  }, deps);
}

export async function landPr(ref: Ref, o: LandOptions, deps: LandDeps = LAND_DEPS): Promise<number> {
  return (await landPrDetailed(ref, o, deps)).kind === "merged" ? 0 : 1;
}

export type TreeLandOptions = { readonly pollSeconds: number; readonly timeoutSeconds: number };

/** The order tree PRs are landed in: every other repo first, the root repo last. */
export function landOrder<T extends { readonly repo: Repo }>(steps: readonly T[], root: Repo): readonly T[] {
  return [...steps.filter((s) => !sameRepo(s.repo, root)), ...steps.filter((s) => sameRepo(s.repo, root))];
}

export type TreeLandOutcome =
  | { readonly kind: "merged"; readonly landedPrs: readonly Ref[] }
  | { readonly kind: "not_merge_ready"; readonly diagnostics: readonly Diagnostic[] }
  | { readonly kind: "pr_blocked"; readonly pr: Ref; readonly outcome: Exclude<LandOutcome, { readonly kind: "merged" }> }
  | { readonly kind: "readback_failed"; readonly detail: string };

export async function landTreeDetailed(root: Ref, o: TreeLandOptions, deps: LandDeps = LAND_DEPS): Promise<TreeLandOutcome> {
  const status = await treeStatus(root);
  if (!reportStage("merge-ready", status.problems, deps.log)) {
    return { kind: "not_merge_ready", diagnostics: status.problems };
  }
  const ordered = landOrder(status.treePrs, root.repo);
  if (ordered.length === 0) {
    deps.log("tree-prs\t所有 repo 的 tree PR 已合并，跳过合并阶段，直接等待 issue CLOSED\n");
  }
  const landedPrs: Ref[] = [];
  for (const step of ordered) {
    const pr = await getPr(step.pr);
    if (pr.state !== "OPEN") {
      const detail = `${refKey(step.pr)} 状态是 ${pr.state}（必须为 OPEN 才能落盘）`;
      deps.log(`pr\t${detail}\n`);
      return { kind: "pr_blocked", pr: step.pr, outcome: { kind: "merge_refused", detail } };
    }
    if (pr.defaultBranch === "") {
      const detail = `${repoKey(step.repo)} 没有默认分支`;
      deps.log(`pr\t${detail}\n`);
      return { kind: "pr_blocked", pr: step.pr, outcome: { kind: "merge_refused", detail } };
    }
    const outcome = await landPipelineDetailed({
      ref: step.pr,
      pr,
      base: pr.defaultBranch,
      headRef: pr.headRefName,
      checkout: null,
      pollSeconds: o.pollSeconds,
      timeoutSeconds: o.timeoutSeconds,
      verify: () => treeMergeReady(root),
      readback: async () => ({ ok: true, detail: "MERGED" }),
    }, deps);
    if (outcome.kind !== "merged") return { kind: "pr_blocked", pr: step.pr, outcome };
    landedPrs.push(step.pr);
  }
  const issues = [status.root.ref, ...status.root.subIssues.map((s) => s.ref)];
  const readback = await readbackTree(issues, o.pollSeconds, o.timeoutSeconds, deps);
  deps.log(`readback\t${readback.detail}\n`);
  return readback.ok ? { kind: "merged", landedPrs } : { kind: "readback_failed", detail: readback.detail };
}

export async function landTree(root: Ref, o: TreeLandOptions, deps: LandDeps = LAND_DEPS): Promise<number> {
  return (await landTreeDetailed(root, o, deps)).kind === "merged" ? 0 : 1;
}

export async function landCommand(
  ref: Ref,
  opts: {
    readonly tree: boolean;
    readonly issue: Ref | null;
    readonly checkout: string | null;
    readonly pollSeconds: number;
    readonly timeoutSeconds: number;
    readonly json: boolean;
  },
): Promise<number> {
  const events: string[] = [];
  const deps: LandDeps = {
    ...LAND_DEPS,
    waitChecks: (r, head, ps, ts) => waitChecks(r, head, ps, ts, (n, d) => deps.log(`${n}\t${d}\n`)),
    log: (line) => {
      events.push(line.trimEnd());
      if (!opts.json) process.stdout.write(line);
    },
  };
  const code = opts.tree
    ? await landTree(ref, { pollSeconds: opts.pollSeconds, timeoutSeconds: opts.timeoutSeconds }, deps)
    : await landPr(
        ref,
        {
          issue: opts.issue as Ref,
          checkout: opts.checkout,
          pollSeconds: opts.pollSeconds,
          timeoutSeconds: opts.timeoutSeconds,
        },
        deps,
      );
  const warnings = events.filter((e) => e.startsWith("WARN "));
  const errors = events.filter((e) => e.startsWith("ERROR "));
  const lastStage = [...events].reverse().find((e) => !e.startsWith("WARN ") && !e.startsWith("ERROR ") && !e.startsWith("冲突\t"));
  const ok = code === 0;
  const status: CommandStatus = ok ? (warnings.length > 0 ? "warn" : "pass") : "fail";
  const targetRef = refKey(ref);
  const summary = ok
    ? `LANDED ${targetRef}${opts.tree ? " (tree)" : ""}：${lastStage ?? "完成"}`
    : `BLOCKED ${targetRef}${opts.tree ? " (tree)" : ""}：${errors[0] ?? lastStage ?? "落盘未完成"}`;
  const reasons = ok ? [] : errors.length > 0 ? errors : lastStage !== undefined ? [lastStage] : ["落盘未完成"];
  const nextSteps = ok ? [] : ["根据上述阶段输出处理阻塞项后重跑 ghc land"];
  if (opts.json) {
    const envelope: JsonEnvelope = {
      ok,
      command: opts.tree ? "land --tree" : "land",
      status,
      target: {
        kind: opts.tree ? "tree" : "pr",
        ref: targetRef,
        ...(opts.issue ? { issue: refKey(opts.issue) } : {}),
      },
      summary,
      reasons,
      warnings,
      nextSteps,
      data: { events },
    };
    writeJson(envelope);
    return code;
  }
  process.stdout.write(`${summary}\n`);
  for (const s of nextSteps) process.stdout.write(`下一步：${s}\n`);
  return code;
}
