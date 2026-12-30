import { existsSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { getIssue, getPr, objectKind } from "../github.ts";
import { writeJson } from "../output.ts";
import { type Ref, refKey } from "../ref.ts";
import { evRun } from "./capture.ts";
import { type CheckResult, progressText, type StaleReason, type StepStatus } from "./check.ts";
import { checkGhcManagedTarget, reportUnlabeledEvidenceSkip, type ResolveDeps, resolve, runCheck } from "./publish.ts";
import { type EvidenceRecord, isAcceptRecord } from "./record.ts";

export type ReplayManualItem = {
  readonly item: string;
  readonly recordId: string | null;
  readonly reason: string;
};

export type ReplaySelection = {
  readonly runnable: readonly EvidenceRecord[];
  readonly manual: readonly ReplayManualItem[];
  readonly unpushed: readonly { readonly localHead: string; readonly prHead: string }[];
};

const isAutoReplayableStale = (reason: StaleReason | undefined): boolean => {
  if (reason === undefined) return true;
  switch (reason.kind) {
    case "code_changed_replayable":
    case "accepted_before_apply":
    case "integration_missing_merge":
    case "integration_before_merge":
      return true;
    case "outcome_reworded":
    case "repo_mismatch":
    case "unpushed_local_head":
    case "code_changed_manual":
    case "integration_missing_repo":
      return false;
  }
};

export function selectReplayCandidates(check: CheckResult, opts: { readonly staleOnly: boolean }): ReplaySelection {
  const seen = new Map<string, EvidenceRecord>();
  const manual: ReplayManualItem[] = [];
  const unpushed: { readonly localHead: string; readonly prHead: string }[] = [];

  const owed: { readonly item: string; readonly status: StepStatus }[] = [
    ...check.outcomes.flatMap((x) => x.proof.steps.map((s) => ({ item: `结果 ${x.outcome.id} ${s.rule.step}`, status: s.status }))),
    ...check.acceptances.map((x) => ({ item: `验收 ${x.acceptance.id}`, status: x.status })),
  ];
  for (const { item, status: st } of owed) {
    if (st.kind === "linked") continue;
    if (st.kind === "missing") {
      if (!opts.staleOnly) manual.push({ item, recordId: null, reason: "缺少历史记录，无法回放" });
      continue;
    }
    if (st.kind === "invalid" && opts.staleOnly) continue;
    if (st.kind === "stale" && st.staleReason?.kind === "unpushed_local_head") {
      unpushed.push({ localHead: st.staleReason.localHead, prHead: st.staleReason.prHead });
      continue;
    }
    if (st.record.operated === null) {
      manual.push({ item, recordId: st.record.id, reason: "记录没有真实操作自证，需真实操作后重新采集" });
      continue;
    }
    if (st.record.capture.kind !== "run") {
      manual.push({ item, recordId: st.record.id, reason: "attach 截图记录需重新采集" });
      continue;
    }
    if (st.kind === "stale" && !isAutoReplayableStale(st.staleReason)) {
      manual.push({ item, recordId: st.record.id, reason: st.reason });
      continue;
    }
    if (!seen.has(st.record.id)) seen.set(st.record.id, st.record);
  }

  const runnable = [...seen.values()].sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
  return { runnable, manual, unpushed };
}

export type ReplayEntry =
  | { readonly sourceRecordId: string; readonly ok: true; readonly exitCode: number; readonly command: string }
  | { readonly sourceRecordId: string; readonly ok: false; readonly error: string; readonly command: string };

export type ReplayOptions = {
  readonly staleOnly?: boolean;
  readonly checkout?: string | null;
  readonly checkouts?: readonly string[];
  readonly timeoutSeconds?: number | null;
  readonly env?: Readonly<Record<string, string>>;
  readonly json?: boolean;
};

export type ReplayReport = {
  readonly targetRef: string;
  readonly issueRef: string;
  readonly replayed: readonly ReplayEntry[];
  readonly manual: readonly ReplayManualItem[];
  readonly unpushed: readonly { readonly localHead: string; readonly prHead: string }[];
  readonly check: CheckResult;
};

export type ReplayDeps = {
  readonly resolve: typeof resolve;
  readonly runCheck: typeof runCheck;
  readonly evRun: typeof evRun;
};

const LIVE_REPLAY: ReplayDeps = { resolve, runCheck, evRun };

export async function replayEvidence(
  ref: Ref,
  opts: ReplayOptions = {},
  deps: ReplayDeps = LIVE_REPLAY,
): Promise<ReplayReport> {
  const t = await deps.resolve(ref);
  const explicitCheckouts =
    opts.checkouts !== undefined && opts.checkouts.length > 0
      ? opts.checkouts.map((p) => resolvePath(p))
      : opts.checkout !== undefined && opts.checkout !== null
        ? [resolvePath(opts.checkout)]
        : null;
  const checkCheckout = explicitCheckouts !== null ? explicitCheckouts[0] : opts.checkout;
  const initial = await deps.runCheck(t, { checkout: checkCheckout });
  const selection = selectReplayCandidates(initial.check, { staleOnly: opts.staleOnly ?? true });
  const replayed: ReplayEntry[] = [];

  for (const record of selection.runnable) {
    if (record.capture.kind !== "run") continue;
    const checkouts =
      explicitCheckouts !== null
        ? explicitCheckouts
        : record.checkouts.map((c) => c.path).filter((p) => existsSync(p));
    const cwd =
      explicitCheckouts !== null
        ? explicitCheckouts[0]!
        : existsSync(record.capture.cwd)
          ? record.capture.cwd
          : (checkouts[0] ?? process.cwd());
    try {
      const code = await deps.evRun({
        issue: t.issue.ref,
        ...(isAcceptRecord(record)
          ? { results: [], accept: record.acceptance.id, face: null, kind: null, step: null }
          : { results: record.results.map((r) => r.id), face: record.face, kind: record.kind, step: record.step }),
        shows: record.shows,
        operated: record.operated,
        quotes: record.capture.quotes,
        checkouts,
        artifacts: null,
        timeoutSeconds: opts.timeoutSeconds ?? null,
        cwd,
        ...(opts.env !== undefined ? { env: opts.env } : {}),
        argv: [record.capture.command],
        json: false,
      });
      if (code === 0) {
        replayed.push({ sourceRecordId: record.id, ok: true, exitCode: code, command: record.capture.command });
      } else {
        replayed.push({ sourceRecordId: record.id, ok: false, error: `命令退出码 ${code}`, command: record.capture.command });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      replayed.push({ sourceRecordId: record.id, ok: false, error: msg, command: record.capture.command });
    }
  }

  const after = replayed.length > 0 ? await deps.runCheck(t, { checkout: checkCheckout }) : initial;
  const targetRef = t.kind === "pr" ? refKey(t.pr.ref) : refKey(t.issue.ref);
  return {
    targetRef,
    issueRef: refKey(t.issue.ref),
    replayed,
    manual: selection.manual,
    unpushed: selection.unpushed,
    check: after.check,
  };
}

export async function evReplay(
  ref: Ref,
  opts: ReplayOptions = {},
  deps: ResolveDeps = { objectKind, getPr, getIssue },
): Promise<number> {
  const checked = await checkGhcManagedTarget(ref, deps);
  if (!checked.managed) return reportUnlabeledEvidenceSkip("ev replay", ref, checked.kind, opts.json === true);
  const report = await replayEvidence(ref, opts);
  const failed = report.replayed.filter((x) => !x.ok);
  const ok = report.check.complete && failed.length === 0 && report.unpushed.length === 0;
  const summary = `${report.targetRef}：回放 ${report.replayed.length} 条（失败 ${failed.length} 条），人工项 ${report.manual.length} 条，当前 ${progressText(report.check)}`;
  const reasons = [
    ...report.unpushed.map((u) => `本地提交 ${u.localHead.slice(0, 7)} 尚未推送到 PR（当前 ${u.prHead.slice(0, 7)}）`),
    ...failed.map((f) => `回放 ${f.sourceRecordId} 失败：${f.error}`),
    ...report.manual.map((m) => `${m.item} 需人工重采：${m.reason}`),
  ];
  const nextSteps = [
    ...(report.unpushed.length > 0 ? ["先执行 git push 推送本地提交，再重跑 ghc ev check"] : []),
    ...report.check.nextActions,
  ];
  if (opts.json) {
    writeJson({
      ok,
      command: "ev replay",
      status: ok ? (report.replayed.length === 0 ? "noop" : "pass") : "fail",
      target: { kind: "issue", ref: report.targetRef, issue: report.issueRef },
      summary,
      reasons,
      warnings: report.check.warnings,
      nextSteps: [...new Set(nextSteps)],
      data: {
        replayed: report.replayed,
        manual: report.manual,
        unpushed: report.unpushed,
        complete: report.check.complete,
        outcomes: report.check.outcomes,
        acceptances: report.check.acceptances,
      },
    });
    return ok ? 0 : 1;
  }
  process.stdout.write(`${summary}\n`);
  for (const r of report.replayed) {
    process.stdout.write(`  ${r.ok ? "✓" : "✗"} ${r.sourceRecordId}: ${r.command}${r.ok ? "" : ` (${r.error})`}\n`);
  }
  for (const r of reasons) process.stdout.write(`  - ${r}\n`);
  return ok ? 0 : 1;
}
