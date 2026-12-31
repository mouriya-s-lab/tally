import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addLabel,
  BUG_LABEL,
  type Comment,
  enqueueNativeMergeQueue,
  ensureLabel,
  getIssue,
  getPr,
  hasBugLabel,
  hasGhcLabel,
  type IssueData,
  KEEPALIVE_MARKER,
  MERGE_QUEUE_LABELS,
  type MergeQueueMode,
  postQueueKeepalive,
  type PrChecks,
  type PrData,
  prChecks,
  prMergeable,
  type PrQueueSnapshot,
  prQueueSnapshot,
  type PrState,
  prState,
  removeLabel,
  repoMergeQueueMode,
  squashMerge,
} from "./github.ts";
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
import { clearClosedClaim } from "./claim.ts";
import { codeRepo } from "./issue.ts";
import { formatDiagnostic } from "./lint.ts";
import { assessUnlabeledPrMergeReady, prMergeReady, TREE_DEPS, type TreeDeps, treeStatus } from "./merge.ts";
import { type Diagnostic, err } from "./model.ts";
import { type CommandStatus, type JsonEnvelope, writeJson } from "./output.ts";
import { localPatchId, localPatchIds, type PatchId } from "./patch.ts";
import { checkTreePr } from "./pr.ts";
import { run, runOk, UsageError } from "./proc.ts";
import { type Ref, refKey, type Repo, repoKey, sameRepo, treeBranch } from "./ref.ts";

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
  | { readonly kind: "queued"; readonly head: string; readonly mode: "native" | "label" }
  | { readonly kind: "queue_evicted"; readonly detail: string }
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
  readonly checks: "await" | "skip";
  readonly enforcePatchConservation?: boolean;
  readonly verify: (head: string, mergeable?: PrData["mergeable"]) => Promise<readonly Diagnostic[]>;
  readonly readback: (state: PrState) => Promise<{ readonly ok: boolean; readonly detail: string }>;
};

export type LandDeps = {
  readonly getPr?: (ref: Ref) => Promise<PrData>;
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
  readonly queueMode?: (repo: Repo, pr: PrData) => Promise<MergeQueueMode>;
  readonly enqueueNative?: (prNodeId: string, expectedHeadOid: string) => Promise<{ readonly ok: boolean; readonly output: string }>;
  readonly ensureLabel?: (repo: Repo, name: string, color?: string, description?: string) => Promise<void>;
  readonly addLabel?: (ref: Ref, label: string) => Promise<void>;
  readonly removeLabel?: (ref: Ref, label: string) => Promise<void>;
  readonly prQueueSnapshot?: (ref: Ref) => Promise<PrQueueSnapshot>;
  readonly prMergeable?: (ref: Ref) => Promise<PrData["mergeable"]>;
  readonly postQueueKeepalive?: (ref: Ref) => Promise<void>;
};

const LAND_DEPS: LandDeps = {
  getPr,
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
  queueMode: repoMergeQueueMode,
  enqueueNative: enqueueNativeMergeQueue,
  ensureLabel,
  addLabel,
  removeLabel,
  prQueueSnapshot,
  prMergeable,
  postQueueKeepalive,
};

export async function waitMergeable(
  ref: Ref,
  pollSeconds: number,
  deps: Pick<LandDeps, "now" | "sleep" | "log"> & { readonly prMergeable: (ref: Ref) => Promise<PrData["mergeable"]> },
  maxWaitSeconds = 60,
): Promise<PrData["mergeable"]> {
  const deadline = deps.now() + maxWaitSeconds * 1000;
  let reported = false;
  let stagnant = 0;
  for (;;) {
    const state = await deps.prMergeable(ref);
    if (state !== "UNKNOWN") return state;
    const before = deps.now();
    if (before >= deadline || stagnant >= 60) return "UNKNOWN";
    if (!reported) {
      deps.log(`mergeable\t等待 GitHub 计算 ${refKey(ref)} 可合并性（最多 ${maxWaitSeconds}s）\n`);
      reported = true;
    }
    await deps.sleep(pollSeconds * 1000);
    stagnant = deps.now() <= before ? stagnant + 1 : 0;
  }
}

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
      if (p.enforcePatchConservation !== false) {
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
      }
    } else step("patch-id", patch);
    switch (p.checks) {
      case "await": {
        const checks = await deps.waitChecks(p.ref, current, p.pollSeconds, p.timeoutSeconds);
        if (checks !== 0) return { kind: "checks_failed", detail: `HEAD ${short(current)} 的检查未通过` };
        break;
      }
      case "skip":
        step(
          "checks",
          p.enforcePatchConservation === false
            ? "不等待：未打 ghc 标签的非默认分支 PR，直接托管合并"
            : "不等待：交付 PR 只经 diff 审查合入中转分支，检查由中转 PR 负责",
        );
        break;
    }
    const settledMergeable =
      deps.prMergeable === undefined
        ? undefined
        : await waitMergeable(p.ref, p.pollSeconds, {
            now: deps.now,
            sleep: deps.sleep,
            log: deps.log,
            prMergeable: deps.prMergeable,
          });
    const problems = await p.verify(current, settledMergeable);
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
  readonly issue: Ref | null;
  readonly checkout: string | null;
  readonly pollSeconds: number;
  readonly timeoutSeconds: number;
};

async function verifyUnlabeledPr(
  prRef: Ref,
  expectedHead: string,
  settled: PrData["mergeable"] | undefined,
  getPrFn: (ref: Ref) => Promise<PrData>,
): Promise<readonly Diagnostic[]> {
  const fresh = await getPrFn(prRef);
  const mergeable = fresh.mergeable === "UNKNOWN" && settled !== undefined ? settled : fresh.mergeable;
  return assessUnlabeledPrMergeReady({ ...fresh, mergeable }, { head: expectedHead }).diagnostics;
}

async function landUnlabeledPr(
  pr: PrData,
  o: {
    readonly checkout: string | null;
    readonly pollSeconds: number;
    readonly timeoutSeconds: number;
    readonly enqueueOnly?: boolean;
  },
  deps: LandDeps,
  getPrFn: (ref: Ref) => Promise<PrData>,
): Promise<LandOutcome> {
  if (pr.state !== "OPEN") {
    const detail = `${refKey(pr.ref)} 状态是 ${pr.state}（必须为 OPEN 才能落盘）`;
    deps.log(`pr\t${detail}\n`);
    return { kind: "merge_refused", detail };
  }
  const onDefaultBranch = pr.defaultBranch !== "" && pr.baseRefName === pr.defaultBranch;
  if (onDefaultBranch) {
    const mode: MergeQueueMode = deps.queueMode ? await deps.queueMode(pr.ref.repo, pr) : "direct";
    switch (mode) {
      case "native": {
        if (!pr.isInMergeQueue) {
          const enqueue = deps.enqueueNative ?? enqueueNativeMergeQueue;
          const res = await enqueue(pr.nodeId ?? "", pr.headRefOid);
          if (!res.ok) {
            deps.log(`merge-queue\t${refKey(pr.ref)} 入队失败：${res.output}\n`);
            return { kind: "merge_refused", detail: res.output };
          }
          deps.log(`merge-queue\t${refKey(pr.ref)} 已加入原生 merge queue（${res.output}）\n`);
        } else {
          deps.log(`merge-queue\t${refKey(pr.ref)} 已在原生 merge queue 中（${pr.mergeQueueEntryState ?? "QUEUED"}）\n`);
        }
        if (o.enqueueOnly) return { kind: "queued", head: pr.headRefOid, mode: "native" };
        const waited = await pollMergeQueue(pr.ref, "native", { pollSeconds: o.pollSeconds, timeoutSeconds: o.timeoutSeconds }, deps);
        if (waited.kind === "blocked") return waited.outcome;
        return { kind: "merged", head: pr.headRefOid, rebased: false, patchId: "" };
      }
      case "label": {
        const labels = pr.labels ?? [];
        if (labels.includes(MERGE_QUEUE_LABELS.actionRequired)) {
          await (deps.removeLabel ?? removeLabel)(pr.ref, MERGE_QUEUE_LABELS.actionRequired);
        }
        if (!labels.includes(MERGE_QUEUE_LABELS.ready) && !labels.includes(MERGE_QUEUE_LABELS.processing)) {
          await (deps.addLabel ?? addLabel)(pr.ref, MERGE_QUEUE_LABELS.ready);
          deps.log(`merge-queue\t${refKey(pr.ref)} 已打标 ${MERGE_QUEUE_LABELS.ready} 进入标签 merge queue\n`);
        } else {
          deps.log(`merge-queue\t${refKey(pr.ref)} 已在标签 merge queue 中\n`);
        }
        if (o.enqueueOnly) return { kind: "queued", head: pr.headRefOid, mode: "label" };
        const waited = await pollMergeQueue(pr.ref, "label", { pollSeconds: o.pollSeconds, timeoutSeconds: o.timeoutSeconds }, deps);
        if (waited.kind === "blocked") return waited.outcome;
        return { kind: "merged", head: pr.headRefOid, rebased: false, patchId: "" };
      }
      case "direct":
        break;
    }
  }
  if (pr.headRepo !== null && !sameRepo(pr.headRepo, pr.ref.repo)) {
    const detail = `${refKey(pr.ref)} 的 head 在 fork ${repoKey(pr.headRepo)}：无法推送，拒绝落盘`;
    deps.log(`pr\t${detail}\n`);
    return { kind: "merge_refused", detail };
  }
  return landPipelineDetailed(
    {
      ref: pr.ref,
      pr,
      base: pr.baseRefName,
      headRef: pr.headRefName,
      checkout: o.checkout,
      pollSeconds: o.pollSeconds,
      timeoutSeconds: o.timeoutSeconds,
      checks: onDefaultBranch ? "await" : "skip",
      enforcePatchConservation: false,
      verify: (head, settled) => verifyUnlabeledPr(pr.ref, head, settled, getPrFn),
      readback: async () => ({ ok: true, detail: "MERGED" }),
    },
    deps,
  );
}

export async function landPrDetailed(ref: Ref, o: LandOptions, deps: LandDeps = LAND_DEPS): Promise<LandOutcome> {
  const getPrFn = deps.getPr ?? getPr;
  const pr = await getPrFn(ref);
  if (!hasGhcLabel(pr.labels)) {
    deps.log("mode\t未打 ghc 标签：跳过全部契约检查，仅托管合并\n");
    return landUnlabeledPr(
      pr,
      { checkout: o.checkout, pollSeconds: o.pollSeconds, timeoutSeconds: o.timeoutSeconds },
      deps,
      getPrFn,
    );
  }
  if (o.issue === null) {
    throw new UsageError("带 ghc 标签的交付 PR 需要 --issue <ref>；中转根请使用 --tree");
  }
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
  const issueRef = o.issue;
  return landPipelineDetailed({
    ref,
    pr,
    base: pr.baseRefName,
    headRef: pr.headRefName,
    checkout: o.checkout,
    pollSeconds: o.pollSeconds,
    timeoutSeconds: o.timeoutSeconds,
    checks: "skip",
    verify: (head) => prMergeReady(ref, { issue: issueRef, head }),
    readback: async () => ({ ok: true, detail: "MERGED" }),
  }, deps);
}

export async function landPr(ref: Ref, o: LandOptions, deps: LandDeps = LAND_DEPS): Promise<number> {
  return (await landPrDetailed(ref, o, deps)).kind === "merged" ? 0 : 1;
}

export type TreeLandOptions = {
  readonly pollSeconds: number;
  readonly timeoutSeconds: number;
  readonly enqueueOnly?: boolean;
};

export function landOrder<T extends { readonly repo: Repo }>(steps: readonly T[], root: Repo): readonly T[] {
  return [...steps.filter((s) => !sameRepo(s.repo, root)), ...steps.filter((s) => sameRepo(s.repo, root))];
}

export type TreeLandOutcome =
  | { readonly kind: "merged"; readonly landedPrs: readonly Ref[] }
  | {
      readonly kind: "queued";
      readonly queuedPrs: readonly { readonly pr: Ref; readonly mode: "native" | "label" }[];
      readonly landedPrs: readonly Ref[];
    }
  | { readonly kind: "not_merge_ready"; readonly diagnostics: readonly Diagnostic[] }
  | { readonly kind: "pr_blocked"; readonly pr: Ref; readonly outcome: Exclude<LandOutcome, { readonly kind: "merged" }> }
  | { readonly kind: "readback_failed"; readonly detail: string };

function commentExcerpt(comment: Comment | null): string {
  if (comment === null) return "";
  const text = comment.body.replace(/\s+/g, " ").trim();
  if (text === "") return "";
  return text.length > 200 ? `${text.slice(0, 200)}...` : text;
}

function evictionDetail(prRef: Ref, snap: PrQueueSnapshot): string {
  const excerpt = commentExcerpt(snap.latestComment);
  const base = `${refKey(prRef)} 已被移出 merge queue`;
  return excerpt === "" ? base : `${base}：${excerpt}`;
}

type QueueWaitOutcome =
  | { readonly kind: "merged" }
  | { readonly kind: "blocked"; readonly outcome: Exclude<LandOutcome, { readonly kind: "merged" }> };

async function pollMergeQueue(
  prRef: Ref,
  mode: "native" | "label",
  o: TreeLandOptions,
  deps: LandDeps,
): Promise<QueueWaitOutcome> {
  const snapshotOf = deps.prQueueSnapshot ?? prQueueSnapshot;
  const deadline = deps.now() + o.timeoutSeconds * 1000;
  let reported = false;
  let stagnant = 0;
  for (;;) {
    const snap = await snapshotOf(prRef);
    if (snap.state === "MERGED") {
      deps.log(`merge-queue\t${refKey(prRef)} 已由 ${mode} merge queue 合入\n`);
      return { kind: "merged" };
    }
    if (snap.state === "CLOSED") {
      const detail = `${refKey(prRef)} 在 merge queue 等待期间已关闭（CLOSED）`;
      deps.log(`merge-queue\t${detail}\n`);
      return { kind: "blocked", outcome: { kind: "merge_refused", detail } };
    }
    const evicted =
      mode === "native"
        ? !snap.isInMergeQueue
        : snap.labels.includes(MERGE_QUEUE_LABELS.actionRequired) ||
          (!snap.labels.includes(MERGE_QUEUE_LABELS.ready) && !snap.labels.includes(MERGE_QUEUE_LABELS.processing));
    if (evicted) {
      const detail = evictionDetail(prRef, snap);
      deps.log(`merge-queue\t${detail}\n`);
      return { kind: "blocked", outcome: { kind: "queue_evicted", detail } };
    }
    const before = deps.now();
    if (before >= deadline || stagnant >= 60) {
      const detail = `${refKey(prRef)} 在 ${mode} merge queue 中等待超时（${o.timeoutSeconds}s）`;
      deps.log(`merge-queue\t${detail}\n`);
      return { kind: "blocked", outcome: { kind: "checks_failed", detail } };
    }
    if (!reported) {
      const stateText =
        mode === "native"
          ? (snap.mergeQueueState ?? "QUEUED")
          : snap.labels.includes(MERGE_QUEUE_LABELS.processing)
            ? "processing"
            : "ready";
      deps.log(`merge-queue\t等待 ${refKey(prRef)} 经 ${mode} merge queue 合入（${stateText}，最多 ${o.timeoutSeconds}s）\n`);
      reported = true;
    }
    await deps.sleep(o.pollSeconds * 1000);
    stagnant = deps.now() <= before ? stagnant + 1 : 0;
  }
}

async function verifyDirectTransitPr(
  prRef: Ref,
  root: IssueData,
  settled: PrData["mergeable"] | undefined,
  tree: TreeDeps,
): Promise<readonly Diagnostic[]> {
  const fresh = await tree.getPr(prRef);
  const d: Diagnostic[] = [];
  if (fresh.state !== "OPEN") d.push(err(refKey(prRef), `PR 状态是 ${fresh.state}（必须为 OPEN）`));
  const mergeable = fresh.mergeable === "UNKNOWN" && settled !== undefined ? settled : fresh.mergeable;
  if (mergeable === "CONFLICTING") d.push(err(refKey(prRef), "mergeable = CONFLICTING（存在合并冲突，先解决冲突）"));
  else if (mergeable !== "MERGEABLE") d.push(err(refKey(prRef), `mergeable = ${mergeable}（GitHub 仍在计算可合并性，稍后重试）`));
  for (const c of fresh.checks) {
    if (c.name.startsWith("evidence/")) continue;
    if (c.state !== "success") d.push(err(refKey(prRef), `${c.name}：${c.state}（先修复失败检查）`));
  }
  d.push(...checkTreePr(fresh, root).map((x) => ({ ...x, where: `${refKey(prRef)} ${x.where}` })));
  return d;
}

const LEASE_RENEW_THRESHOLD_MS = 4500 * 1000;

function latestQueueActivityMs(pr: PrData): number | null {
  let latest: number | null = null;
  if (pr.headCommittedAt !== undefined) {
    const parsed = Date.parse(pr.headCommittedAt);
    if (Number.isFinite(parsed)) latest = parsed;
  }
  for (const c of pr.comments) {
    if (!c.body.includes(KEEPALIVE_MARKER)) continue;
    const parsed = Date.parse(c.createdAt);
    if (Number.isFinite(parsed) && (latest === null || parsed > latest)) {
      latest = parsed;
    }
  }
  return latest;
}

export async function renewQueueLease(
  pr: PrData,
  nowMs: number,
  post: (ref: Ref) => Promise<void> = postQueueKeepalive,
): Promise<boolean> {
  const labels = pr.labels ?? [];
  if (!labels.includes(MERGE_QUEUE_LABELS.preparing) || !labels.includes(MERGE_QUEUE_LABELS.processing)) return false;
  const latestActivityMs = latestQueueActivityMs(pr);
  if (latestActivityMs === null || nowMs - latestActivityMs < LEASE_RENEW_THRESHOLD_MS) return false;
  await post(pr.ref);
  return true;
}

export async function landTreeDetailed(root: Ref, o: TreeLandOptions, deps: LandDeps = LAND_DEPS, tree: TreeDeps = TREE_DEPS): Promise<TreeLandOutcome> {
  const rootIssue = await tree.getIssue(root);
  if (!hasGhcLabel(rootIssue.labels)) {
    deps.log("mode\t未打 ghc 标签：跳过全部契约检查，仅托管合并\n");
    const openPrs = await tree.prsFrom(rootIssue.ref.repo, treeBranch(rootIssue.ref), "open");
    if (openPrs.length === 0) {
      const diagnostics = [
        err(refKey(rootIssue.ref), "未打 ghc 标签且没有找到中转分支 PR；普通 PR 请直接运行 ghc land <PR>"),
      ];
      reportStage("merge-ready", diagnostics, deps.log);
      return { kind: "not_merge_ready", diagnostics };
    }
    const landedPrs: Ref[] = [];
    for (const prRef of openPrs) {
      const pr = await tree.getPr(prRef);
      const outcome = await landUnlabeledPr(
        pr,
        {
          checkout: null,
          pollSeconds: o.pollSeconds,
          timeoutSeconds: o.timeoutSeconds,
          ...(o.enqueueOnly !== undefined ? { enqueueOnly: o.enqueueOnly } : {}),
        },
        deps,
        tree.getPr,
      );
      if (outcome.kind === "queued") {
        return { kind: "queued", queuedPrs: [{ pr: prRef, mode: outcome.mode }], landedPrs };
      }
      if (outcome.kind !== "merged") return { kind: "pr_blocked", pr: prRef, outcome };
      landedPrs.push(prRef);
    }
    const issues = [rootIssue.ref, ...rootIssue.subIssues.map((s) => s.ref)];
    const readback = await readbackTree(issues, o.pollSeconds, o.timeoutSeconds, deps);
    deps.log(`readback\t${readback.detail}\n`);
    return readback.ok ? { kind: "merged", landedPrs } : { kind: "readback_failed", detail: readback.detail };
  }
  let status = await treeStatus(root, tree);
  if (
    deps.prMergeable !== undefined &&
    status.problems.some((p) => p.severity === "error") &&
    status.blocking.length === 0 &&
    status.missingTreePrRepos.length === 0 &&
    status.waiting.length > 0 &&
    status.waiting.every((p) => p.message.startsWith("mergeable = UNKNOWN"))
  ) {
    for (const step of status.treePrs) {
      await waitMergeable(step.pr, o.pollSeconds, {
        now: deps.now,
        sleep: deps.sleep,
        log: deps.log,
        prMergeable: deps.prMergeable,
      });
    }
    status = await treeStatus(root, tree);
  }
  if (!reportStage("merge-ready", status.problems, deps.log)) {
    return { kind: "not_merge_ready", diagnostics: status.problems };
  }
  const ordered = landOrder(status.treePrs, codeRepo(status.root.body, root.repo));
  if (ordered.length === 0) {
    deps.log("tree-prs\t所有 repo 的中转 PR 已合并，跳过合并阶段，直接等待中转根与全部 sub-issue CLOSED\n");
  }
  const prepared: { readonly step: (typeof ordered)[number]; readonly pr: PrData; readonly mode: MergeQueueMode }[] = [];
  for (const step of ordered) {
    const pr = await tree.getPr(step.pr);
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
    const mode: MergeQueueMode = deps.queueMode ? await deps.queueMode(step.repo, pr) : "direct";
    prepared.push({ step, pr, mode });
  }
  const directSteps = prepared.filter((p) => p.mode === "direct");
  const nativeSteps = prepared.filter((p) => p.mode === "native");
  const labelSteps = prepared.filter((p) => p.mode === "label");
  const landedPrs: Ref[] = [];
  for (const { step, pr } of directSteps) {
    const outcome = await landPipelineDetailed(
      {
        ref: step.pr,
        pr,
        base: pr.defaultBranch,
        headRef: pr.headRefName,
        checkout: null,
        pollSeconds: o.pollSeconds,
        timeoutSeconds: o.timeoutSeconds,
        checks: "await",
        verify: (_head, settled) => verifyDirectTransitPr(step.pr, status.root, settled, tree),
        readback: async () => ({ ok: true, detail: "MERGED" }),
      },
      deps,
    );
    if (outcome.kind !== "merged") return { kind: "pr_blocked", pr: step.pr, outcome };
    landedPrs.push(step.pr);
  }
  const nowMs = deps.now();
  for (const { step, pr } of labelSteps) {
    if (await renewQueueLease(pr, nowMs, deps.postQueueKeepalive)) {
      deps.log(`merge-queue\t${refKey(step.pr)} 事务租约临近过期，已发送 keepalive 续期\n`);
    }
  }
  const queuedPrs: { readonly pr: Ref; readonly mode: "native" | "label" }[] = [];
  for (const { step, pr } of nativeSteps) {
    if (!pr.isInMergeQueue) {
      const enqueue = deps.enqueueNative ?? enqueueNativeMergeQueue;
      const res = await enqueue(pr.nodeId ?? "", pr.headRefOid);
      if (!res.ok) {
        deps.log(`merge-queue\t${refKey(step.pr)} 入队失败：${res.output}\n`);
        return { kind: "pr_blocked", pr: step.pr, outcome: { kind: "merge_refused", detail: res.output } };
      }
      deps.log(`merge-queue\t${refKey(step.pr)} 已加入原生 merge queue（${res.output}）\n`);
    } else {
      deps.log(`merge-queue\t${refKey(step.pr)} 已在原生 merge queue 中（${pr.mergeQueueEntryState ?? "QUEUED"}）\n`);
    }
    if (o.enqueueOnly) {
      queuedPrs.push({ pr: step.pr, mode: "native" });
      continue;
    }
    const waited = await pollMergeQueue(step.pr, "native", o, deps);
    if (waited.kind === "blocked") return { kind: "pr_blocked", pr: step.pr, outcome: waited.outcome };
    landedPrs.push(step.pr);
  }
  const isExpressBug = hasBugLabel(status.root.labels) && status.repos.length <= 1;
  for (const { step, pr } of labelSteps) {
    if (!(pr.labels ?? []).includes(MERGE_QUEUE_LABELS.preparing)) continue;
    const verifiedHead = status.treePrHeads?.[refKey(step.pr)] ?? pr.headRefOid;
    const latest = await deps.prState(step.pr);
    if (latest.headRefOid !== verifiedHead) {
      const detail = `${refKey(step.pr)} HEAD 已由并发 rebase 从 ${short(verifiedHead)} 变为 ${short(latest.headRefOid)}，已中止移除 ${MERGE_QUEUE_LABELS.preparing}；需重评并重验 u0 证据`;
      deps.log(`merge-queue\t${detail}\n`);
      return { kind: "pr_blocked", pr: step.pr, outcome: { kind: "merge_refused", detail } };
    }
  }
  for (const { step, pr } of labelSteps) {
    const labels = pr.labels ?? [];
    if (labels.includes(MERGE_QUEUE_LABELS.actionRequired)) {
      await (deps.removeLabel ?? removeLabel)(step.pr, MERGE_QUEUE_LABELS.actionRequired);
    }
    if (isExpressBug && !hasBugLabel(labels)) {
      await (deps.ensureLabel ?? ensureLabel)(step.repo, BUG_LABEL, "d73a4a", "Something isn't working");
      await (deps.addLabel ?? addLabel)(step.pr, BUG_LABEL);
    }
    if (labels.includes(MERGE_QUEUE_LABELS.preparing)) {
      if (!labels.includes(MERGE_QUEUE_LABELS.ready) && !labels.includes(MERGE_QUEUE_LABELS.processing)) {
        await (deps.addLabel ?? addLabel)(step.pr, MERGE_QUEUE_LABELS.ready);
      }
      await (deps.removeLabel ?? removeLabel)(step.pr, MERGE_QUEUE_LABELS.preparing);
      deps.log(`merge-queue\t${refKey(step.pr)} 已提交事务（移除 ${MERGE_QUEUE_LABELS.preparing}），交由标签 merge queue 落盘\n`);
    } else if (!labels.includes(MERGE_QUEUE_LABELS.ready) && !labels.includes(MERGE_QUEUE_LABELS.processing)) {
      await (deps.addLabel ?? addLabel)(step.pr, MERGE_QUEUE_LABELS.ready);
      deps.log(`merge-queue\t${refKey(step.pr)} 已打标 ${MERGE_QUEUE_LABELS.ready} 进入标签 merge queue\n`);
    } else {
      deps.log(`merge-queue\t${refKey(step.pr)} 已在标签 merge queue 提交中\n`);
    }
    if (o.enqueueOnly) {
      queuedPrs.push({ pr: step.pr, mode: "label" });
    }
  }
  if (o.enqueueOnly && queuedPrs.length > 0) {
    return { kind: "queued", queuedPrs, landedPrs };
  }
  if (!o.enqueueOnly) {
    for (const { step } of labelSteps) {
      const waited = await pollMergeQueue(step.pr, "label", o, deps);
      if (waited.kind === "blocked") return { kind: "pr_blocked", pr: step.pr, outcome: waited.outcome };
      landedPrs.push(step.pr);
    }
  }
  const issues = [status.root.ref, ...status.root.subIssues.map((s) => s.ref)];
  const readback = await readbackTree(issues, o.pollSeconds, o.timeoutSeconds, deps);
  deps.log(`readback\t${readback.detail}\n`);
  return readback.ok ? { kind: "merged", landedPrs } : { kind: "readback_failed", detail: readback.detail };
}

export async function landTree(root: Ref, o: TreeLandOptions, deps: LandDeps = LAND_DEPS, tree: TreeDeps = TREE_DEPS): Promise<number> {
  return (await landTreeDetailed(root, o, deps, tree)).kind === "merged" ? 0 : 1;
}

function describeLandOutcome(outcome: Exclude<LandOutcome, { readonly kind: "merged" }>): string {
  switch (outcome.kind) {
    case "queued":
      return `已加入 ${outcome.mode} merge queue（HEAD ${short(outcome.head)}）`;
    case "queue_evicted":
      return outcome.detail;
    case "conflict":
      return `rebase 冲突（${outcome.files.join(", ")}）`;
    case "patch_changed":
      return `rebase 后 patch 从 ${short(outcome.oldPatch)} 变为 ${short(outcome.newPatch)}，需复核`;
    case "checks_failed":
      return outcome.detail;
    case "not_merge_ready":
      return outcome.diagnostics.map(formatDiagnostic)[0] ?? "不满足合并前提";
    case "merge_refused":
      return outcome.detail;
    case "readback_failed":
      return outcome.detail;
  }
}

function summarizeTreeOutcome(targetRef: string, outcome: TreeLandOutcome, lastStage: string | undefined): {
  readonly ok: boolean;
  readonly summary: string;
  readonly reasons: readonly string[];
} {
  switch (outcome.kind) {
    case "merged":
      return { ok: true, summary: `LANDED ${targetRef} (tree)：${lastStage ?? "完成"}`, reasons: [] };
    case "queued": {
      const desc = outcome.queuedPrs.map((q) => `${refKey(q.pr)} (${q.mode})`).join(", ");
      return { ok: false, summary: `QUEUED ${targetRef} (tree)：${desc}`, reasons: [`已入队等待合入：${desc}`] };
    }
    case "not_merge_ready": {
      const reasons = outcome.diagnostics.filter((d) => d.severity === "error").map(formatDiagnostic);
      return { ok: false, summary: `BLOCKED ${targetRef} (tree)：${reasons[0] ?? "不满足合并前提"}`, reasons };
    }
    case "pr_blocked": {
      const detail = describeLandOutcome(outcome.outcome);
      return { ok: false, summary: `BLOCKED ${targetRef} (tree)：${refKey(outcome.pr)} ${detail}`, reasons: [`${refKey(outcome.pr)} ${detail}`] };
    }
    case "readback_failed":
      return { ok: false, summary: `BLOCKED ${targetRef} (tree)：${outcome.detail}`, reasons: [outcome.detail] };
  }
}

function summarizePrOutcome(targetRef: string, outcome: LandOutcome, lastStage: string | undefined): {
  readonly ok: boolean;
  readonly summary: string;
  readonly reasons: readonly string[];
} {
  if (outcome.kind === "merged") {
    return { ok: true, summary: `LANDED ${targetRef}：${lastStage ?? "完成"}`, reasons: [] };
  }
  const detail = describeLandOutcome(outcome);
  return { ok: false, summary: `BLOCKED ${targetRef}：${detail}`, reasons: [detail] };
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
  const outcome: TreeLandOutcome | LandOutcome = opts.tree
    ? await landTreeDetailed(ref, { pollSeconds: opts.pollSeconds, timeoutSeconds: opts.timeoutSeconds }, deps)
    : await landPrDetailed(
        ref,
        {
          issue: opts.issue,
          checkout: opts.checkout,
          pollSeconds: opts.pollSeconds,
          timeoutSeconds: opts.timeoutSeconds,
        },
        deps,
      );
  if (opts.tree && outcome.kind === "merged") {
    await clearClosedClaim(ref).catch((e: unknown) => {
      deps.log(`WARN  领取锁未清除（${e instanceof Error ? e.message : String(e)}）：重跑 ghc claim ${refKey(ref)} --release\n`);
    });
  }
  const warnings = events.filter((e) => e.startsWith("WARN "));
  const errors = events.filter((e) => e.startsWith("ERROR "));
  const lastStage = [...events].reverse().find((e) => !e.startsWith("WARN ") && !e.startsWith("ERROR ") && !e.startsWith("冲突\t"));
  const targetRef = refKey(ref);
  const reported = opts.tree
    ? summarizeTreeOutcome(targetRef, outcome as TreeLandOutcome, lastStage)
    : summarizePrOutcome(targetRef, outcome as LandOutcome, lastStage);
  const ok = reported.ok;
  const code = ok ? 0 : 1;
  const status: CommandStatus = ok ? (warnings.length > 0 ? "warn" : "pass") : "fail";
  const reasons = ok ? [] : errors.length > 0 ? errors : reported.reasons;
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
      summary: reported.summary,
      reasons,
      warnings,
      nextSteps,
      data: { events, outcome },
    };
    writeJson(envelope);
    return code;
  }
  process.stdout.write(`${reported.summary}\n`);
  for (const s of nextSteps) process.stdout.write(`下一步：${s}\n`);
  return code;
}
