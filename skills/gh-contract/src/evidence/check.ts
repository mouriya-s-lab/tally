// Evidence completeness: for every expected result and every step it owes, is there a record valid for the current inputs?

import { type Changes, type Check, type IssueData, mergeBaseRemote, type PrData } from "../github.ts";
import { type Checkout, changedFiles, checkoutAt, commitSubjectsFromDefault, headOf, isAncestor, mergeBase, treeOf } from "../git.ts";
import { codeRepo, type IssueBody, type TypedOutcome } from "../issue.ts";
import { type Diagnostic, type Face, IMAGE_TYPES, type Kind, proofOf } from "../model.ts";
import { localPatchIds, type PatchId, prPatchIds } from "../patch.ts";
import { EnvError } from "../proc.ts";
import { parseRef, parseRepo, type Repo, refKey, repoKey, sameRef, sameRepo } from "../ref.ts";
import { requirementFor, type Step, type StepRule } from "../requirements.ts";
import type { EvidenceRecord } from "./record.ts";

export type Mode =
  | { readonly kind: "pr"; readonly pr: PrData }
  /** `baseRef`: the remote branch the issue's PR will merge into (a tree child's transit branch, else the default branch). */
  | { readonly kind: "local"; readonly checkout: Checkout; readonly baseRef: string }
  | { readonly kind: "integration"; readonly merges: readonly ChildMerge[] };

export type TreeLanding = { readonly tip: string; readonly mergeCommit: string };

export type ChildMerge = {
  readonly child: string;
  readonly repo: Repo;
  readonly commit: string;
  readonly mergedAt: string;
  readonly landings: readonly TreeLanding[];
  readonly prNumber?: number;
};

export function hasReplayedPrSubject(subjects: readonly string[], prNumber: number): boolean {
  const suffix = `(#${prNumber})`;
  return subjects.some((s) => s.trimEnd().endsWith(suffix));
}

async function containsMergedPr(co: Checkout | null, m: ChildMerge, head: string): Promise<boolean> {
  if (await isAncestor(co, m.repo, m.commit, head)) return true;
  for (const l of m.landings) {
    if ((await isAncestor(co, m.repo, l.mergeCommit, head)) && (await isAncestor(co, m.repo, m.commit, l.tip))) return true;
  }
  if (m.prNumber === undefined) return false;
  return hasReplayedPrSubject(await commitSubjectsFromDefault(co, m.repo, head), m.prNumber);
}

export type NearMiss = {
  readonly recordId: string;
  readonly face: Face;
  readonly kind: Kind;
  readonly step: Step;
  readonly digestMatch: boolean;
  readonly mismatch: string;
};

export type StaleReason =
  | { readonly kind: "outcome_reworded"; readonly expectedDigest: string; readonly recordedDigest: string | null }
  | { readonly kind: "repo_mismatch"; readonly expectedRepo: string; readonly recordedRepos: readonly string[] }
  | { readonly kind: "unpushed_local_head"; readonly localHead: string; readonly prHead: string }
  | { readonly kind: "code_changed_replayable"; readonly fromHead: string; readonly toHead: string; readonly changedFiles: readonly string[] }
  | { readonly kind: "code_changed_manual"; readonly fromHead: string; readonly toHead: string; readonly changedFiles: readonly string[] }
  | { readonly kind: "integration_missing_repo"; readonly repo: string; readonly child: string }
  | { readonly kind: "integration_missing_merge"; readonly repo: string; readonly child: string; readonly head: string }
  | { readonly kind: "integration_before_merge"; readonly child: string; readonly startedAt: string; readonly mergedAt: string };

export type StepStatus =
  | { readonly kind: "linked"; readonly record: EvidenceRecord }
  | { readonly kind: "stale"; readonly reason: string; readonly staleReason?: StaleReason; readonly record: EvidenceRecord; readonly otherFailures?: readonly string[] }
  | { readonly kind: "invalid"; readonly reason: string; readonly record: EvidenceRecord; readonly otherFailures?: readonly string[] }
  | { readonly kind: "missing"; readonly nearMisses?: readonly NearMiss[] };

export type SkippedOutcome = {
  readonly id: number;
  readonly text: string;
  readonly reason: string;
};

/** The state of the PR's `test` check, the proof testable faces fall back to; a local check defers it to the PR. */
export type TestState = "success" | "pending" | "failure" | "absent" | "deferred";

export type Proof =
  | {
      readonly kind: "records";
      readonly steps: readonly { readonly rule: StepRule; readonly status: StepStatus }[];
      readonly orderProblem: string | null;
    }
  | { readonly kind: "test"; readonly state: "success" | "pending" | "failure" | "deferred" };

export type OutcomeStatus = {
  readonly outcome: TypedOutcome;
  /** The face and template the evidence follows: those of the newest record for this wording, else the issue's own. */
  readonly face: Face;
  readonly kind: Kind;
  readonly proof: Proof;
};

export type CheckResult = {
  readonly issue: IssueData;
  readonly modeKind: Mode["kind"];
  readonly testState: TestState;
  readonly declaredFaces: readonly Face[];
  readonly expectedOutcomeCount: number;
  readonly skippedOutcomes: readonly SkippedOutcome[];
  readonly recordsLoaded: number;
  readonly outcomes: readonly OutcomeStatus[];
  /** Declared faces no result was observed through. */
  readonly unseenFaces: readonly Face[];
  readonly complete: boolean;
  readonly reasons: readonly string[];
  readonly warnings: readonly string[];
  readonly nextActions: readonly string[];
  readonly patch: PatchId | null;
  readonly patchU0?: PatchId | null;
  readonly heads: readonly { readonly repo: Repo; readonly head: string; readonly patchId: PatchId | null; readonly patchIdU0?: PatchId | null }[];
  readonly base: string | null;
};

type Facts = {
  head: { repo: Repo; sha: string } | null;
  treeOid: string | null;
  base: string | null;
  local: Checkout | null;
  patch: PatchId | null;
  patchU0: PatchId | null;
  warnings: string[];
};

export type TargetFacts = { readonly patch: PatchId; readonly patchU0?: PatchId | null; readonly treeOid?: string | null; readonly base: string | null };

async function factsFor(mode: Mode, target: TargetFacts | undefined, expectedRepo: Repo | null): Promise<Facts> {
  switch (mode.kind) {
    case "pr": {
      const repo = mode.pr.headRepo ?? mode.pr.ref.repo;
      const ids = target === undefined ? await prPatchIds(mode.pr.ref) : { patchId: target.patch, patchIdU0: target.patchU0 ?? null };
      return {
        head: { repo, sha: mode.pr.headRefOid },
        treeOid: target?.treeOid ?? mode.pr.headTreeOid ?? null,
        base: target === undefined ? await mergeBaseRemote(mode.pr.ref.repo, mode.pr.baseRefOid, mode.pr.headRefOid) : target.base,
        local: null,
        patch: ids.patchId,
        patchU0: ids.patchIdU0,
        warnings: [],
      };
    }
    case "local": {
      const warnings: string[] = [];
      if (expectedRepo !== null && !sameRepo(mode.checkout.repo, expectedRepo)) {
        warnings.push(
          `当前检出仓库为 ${repoKey(mode.checkout.repo)}，与 issue 期望代码仓库 ${repoKey(expectedRepo)} 不一致（可用 --checkout <path> 指定）`,
        );
      }
      const sha = await headOf(mode.checkout.path);
      const treeOid = await treeOf(mode.checkout.path, sha).catch(() => null);
      let patch: PatchId | null;
      let patchU0: PatchId | null;
      try {
        const ids = await localPatchIds(mode.checkout.path, mode.baseRef);
        patch = ids.patchId;
        patchU0 = ids.patchIdU0;
      } catch (e) {
        patch = null;
        patchU0 = null;
        const msg = e instanceof Error ? e.message : String(e);
        warnings.push(`无法计算相对 ${mode.baseRef} 的本地 patch-id：${msg}；rebase 后的 patch 等价判定将降级为 SHA 比较`);
      }
      let base: string;
      try {
        base = await mergeBase(mode.checkout.path, sha, mode.baseRef);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new EnvError(`无法计算 ${sha.slice(0, 7)} 与 ${mode.baseRef} 的 merge-base：${msg}`, {
          nextSteps: [`在 ${mode.checkout.path} 执行 git fetch origin 更新远端基准分支`],
        });
      }
      return {
        head: { repo: mode.checkout.repo, sha },
        treeOid,
        base,
        local: mode.checkout,
        patch,
        patchU0,
        warnings,
      };
    }
    case "integration":
      return { head: null, treeOid: null, base: null, local: null, patch: null, patchU0: null, warnings: [] };
  }
}

async function localCheckout(path: string): Promise<Checkout | null> {
  return checkoutAt(path).catch(() => null);
}

/** How the target HEAD relates to the HEAD a record was taken on. */
type Drift =
  | { readonly kind: "diverged" }
  | { readonly kind: "docs-only" }
  | { readonly kind: "code"; readonly changes: Changes };

const NON_RUNTIME_BASENAMES = new Set([".gitignore", ".gitattributes", ".editorconfig", "license", "authors", "notice"]);

const isNonRuntimePath = (path: string): boolean => {
  const lower = path.toLowerCase();
  if (lower.endsWith(".md")) return true;
  const base = lower.split("/").at(-1) ?? lower;
  return NON_RUNTIME_BASENAMES.has(base) || base.startsWith("license.");
};

async function driftSince(co: Checkout | null, repo: Repo, from: string, to: string): Promise<Drift> {
  if (!(await isAncestor(co, repo, from, to))) return { kind: "diverged" };
  const changes = await changedFiles(co, repo, from, to);
  return changes.kind === "all" && changes.files.every(isNonRuntimePath) ? { kind: "docs-only" } : { kind: "code", changes };
}

function driftNote(d: Drift | null): string {
  if (d === null) return "";
  switch (d.kind) {
    case "diverged":
      return "；当前 HEAD 不是采集 HEAD 的后代";
    case "docs-only":
      return "";
    case "code": {
      const shown = d.changes.files.slice(0, 5).join(", ");
      if (d.changes.files.length === 0) return "";
      const more =
        d.changes.kind === "partial"
          ? ` …（共 ${d.changes.files.length}+ 个文件）`
          : d.changes.files.length > 5
            ? ` …（共 ${d.changes.files.length} 个文件）`
            : "";
      return `；之后改动 ${shown}${more}`;
    }
  }
}

async function judge(
  r: EvidenceRecord,
  rule: StepRule,
  outcome: TypedOutcome,
  mode: Mode,
  a: Facts,
): Promise<{ kind: "stale"; reason: string; staleReason: StaleReason } | { kind: "invalid"; reason: string } | null> {
  if (r.capture.kind === "run" && r.capture.completion.kind !== "exited") {
    return {
      kind: "invalid",
      reason: r.capture.completion.kind === "timeout" ? `命令超时（${r.capture.completion.seconds}s）` : `命令被信号 ${r.capture.completion.signal} 终止`,
    };
  }
  if (r.operated === null) {
    return { kind: "invalid", reason: "记录没有真实操作自证：真实操作后用 --operated 写明自证重新采集" };
  }
  if (r.capture.kind === "run" && r.capture.quotes.length === 0) {
    return { kind: "invalid", reason: "记录没有引文：用 --quote 引用输出里能看出结果的原文重新采集" };
  }
  if (rule.needsImage && !r.attachments.some((x) => Object.values(IMAGE_TYPES).includes(x.contentType))) {
    return { kind: "invalid", reason: "缺截图（需要 png/jpg/gif/webp 附件）" };
  }
  const dirtyBefore = r.checkouts.filter((c) => !c.cleanBefore).map((c) => c.path);
  if (dirtyBefore.length > 0) return { kind: "invalid", reason: `采集前工作区不干净：${dirtyBefore.join(", ")}` };
  if (!takenFor(r, outcome)) {
    const takenDigest = r.results.find((x) => x.id === outcome.id)?.digest;
    return {
      kind: "stale",
      reason: `结果 ${outcome.id} 的文字在采集之后改过${takenDigest === undefined ? "" : `（采集摘要 ${takenDigest}，当前 ${outcome.digest}）`}`,
      staleReason: { kind: "outcome_reworded", expectedDigest: outcome.digest, recordedDigest: takenDigest ?? null },
    };
  }
  switch (mode.kind) {
    case "integration": {
      const relevantMerges =
        outcome.via.length === 0
          ? mode.merges
          : mode.merges.filter((m) => {
              const parsed = parseRef(m.child);
              return parsed !== null && outcome.via.some((v) => sameRef(parsed, v));
            });
      for (const m of relevantMerges) {
        const co = r.checkouts.find((c) => {
          const repo = parseRepo(c.repo);
          return repo !== null && sameRepo(repo, m.repo);
        });
        if (co === undefined) {
          return {
            kind: "stale",
            reason: `没有 ${m.repo.owner}/${m.repo.name} 的检出（${m.child}）`,
            staleReason: { kind: "integration_missing_repo", repo: repoKey(m.repo), child: m.child },
          };
        }
        if (!(await containsMergedPr(await localCheckout(co.path), m, co.head))) {
          return {
            kind: "stale",
            reason: `${m.repo.owner}/${m.repo.name}@${co.head.slice(0, 7)} 不含 ${m.child} 的合并提交`,
            staleReason: { kind: "integration_missing_merge", repo: repoKey(m.repo), child: m.child, head: co.head },
          };
        }
        if (r.startedAt <= m.mergedAt) {
          return {
            kind: "stale",
            reason: `采集时间 ${r.startedAt} 早于 ${m.child} 合并时间 ${m.mergedAt}`,
            staleReason: { kind: "integration_before_merge", child: m.child, startedAt: r.startedAt, mergedAt: m.mergedAt },
          };
        }
      }
      return null;
    }
    case "pr":
    case "local": {
      const head = a.head;
      if (head === null) return { kind: "invalid", reason: "没有目标 HEAD" };
      if (r.checkouts.length === 0) return { kind: "invalid", reason: `记录 ${r.id} 没有任何检出信息` };
      if (r.checkouts.some((c) => c.head === head.sha)) return null;
      const co = r.checkouts.find((c) => {
        const repo = parseRepo(c.repo);
        return repo !== null && sameRepo(repo, head.repo);
      });
      if (co === undefined) {
        const recorded = r.checkouts.map((c) => `${c.repo}@${c.head.slice(0, 7)}`).join(", ");
        return {
          kind: "stale",
          reason: `记录采于仓库 ${recorded}，与目标仓库 ${repoKey(head.repo)}@${head.sha.slice(0, 7)} 不匹配`,
          staleReason: { kind: "repo_mismatch", expectedRepo: repoKey(head.repo), recordedRepos: r.checkouts.map((c) => c.repo) },
        };
      }
      if (co.treeOid != null && a.treeOid !== null && co.treeOid === a.treeOid) return null;
      if (co.patchId !== null && a.patch !== null && co.patchId === a.patch) return null;
      if (co.patchIdU0 != null && a.patchU0 !== null && co.patchIdU0 === a.patchU0) return null;
      const localCo = a.local ?? (await localCheckout(co.path));
      if (mode.kind === "pr" && localCo !== null && (await isAncestor(localCo, head.repo, head.sha, co.head))) {
        return {
          kind: "stale",
          reason: `本地已提交 ${co.head.slice(0, 7)} 但尚未推送到 PR（PR HEAD 仍为 ${head.sha.slice(0, 7)}）；先 git push 再检查`,
          staleReason: { kind: "unpushed_local_head", localHead: co.head, prHead: head.sha },
        };
      }
      const drift = await driftSince(localCo, head.repo, co.head, head.sha);
      if (drift.kind === "docs-only") return null;
      const changed = drift.kind === "code" ? drift.changes.files : [];
      const staleReason: StaleReason =
        r.capture.kind === "run"
          ? { kind: "code_changed_replayable", fromHead: co.head, toHead: head.sha, changedFiles: changed }
          : { kind: "code_changed_manual", fromHead: co.head, toHead: head.sha, changedFiles: changed };
      if (co.patchId !== null && a.patch !== null) {
        return { kind: "stale", reason: `patch 已从 ${co.patchId.slice(0, 7)} 变为 ${a.patch.slice(0, 7)}${driftNote(drift)}`, staleReason };
      }
      return { kind: "stale", reason: `采于 ${co.head.slice(0, 7)}，当前 HEAD ${head.sha.slice(0, 7)}${driftNote(drift)}`, staleReason };
    }
  }
}

/** The record covers this result as it is worded now. */
const takenFor = (r: EvidenceRecord, o: TypedOutcome): boolean => r.results.some((x) => x.id === o.id && x.digest === o.digest);

const newestFirst = (x: EvidenceRecord, y: EvidenceRecord): number => (x.startedAt < y.startedAt ? 1 : x.startedAt > y.startedAt ? -1 : 0);

function collectNearMisses(o: TypedOutcome, face: Face, kind: Kind, rule: StepRule, records: readonly EvidenceRecord[]): NearMiss[] {
  const related = records.filter((r) => r.results.some((x) => x.id === o.id)).sort(newestFirst);
  const out: NearMiss[] = [];
  for (const r of related) {
    const diffs: string[] = [];
    const digestMatch = takenFor(r, o);
    if (r.face !== face) diffs.push(`面为 ${r.face}（期望 ${face}）`);
    if (r.kind !== kind) diffs.push(`类型为 [${r.kind}]（期望 [${kind}]）`);
    if (r.step !== rule.step) diffs.push(`步骤为 ${r.step}（期望 ${rule.step}）`);
    if (!digestMatch) diffs.push("结果文字在采集后已改");
    if (diffs.length > 0) {
      out.push({ recordId: r.id, face: r.face, kind: r.kind, step: r.step, digestMatch, mismatch: diffs.join("；") });
    }
  }
  return out;
}

async function stepStatus(o: TypedOutcome, face: Face, kind: Kind, rule: StepRule, records: readonly EvidenceRecord[], mode: Mode, a: Facts): Promise<StepStatus> {
  const candidates = records.filter((r) => r.results.some((x) => x.id === o.id) && r.step === rule.step && r.face === face && r.kind === kind).sort(newestFirst);
  const stale: { record: EvidenceRecord; reason: string; staleReason: StaleReason }[] = [];
  const invalid: { record: EvidenceRecord; reason: string }[] = [];
  for (const r of candidates) {
    const v = await judge(r, rule, o, mode, a);
    if (v === null) return { kind: "linked", record: r };
    if (v.kind === "stale") stale.push({ record: r, reason: v.reason, staleReason: v.staleReason });
    else invalid.push({ record: r, reason: v.reason });
  }
  const primaryStale = stale[0];
  if (primaryStale !== undefined) {
    const others = [...stale.slice(1), ...invalid].map((x) => `${x.record.id}: ${x.reason}`);
    return {
      kind: "stale",
      reason: primaryStale.reason,
      staleReason: primaryStale.staleReason,
      record: primaryStale.record,
      ...(others.length > 0 ? { otherFailures: others } : {}),
    };
  }
  const primaryInvalid = invalid[0];
  if (primaryInvalid !== undefined) {
    const others = invalid.slice(1).map((x) => `${x.record.id}: ${x.reason}`);
    return {
      kind: "invalid",
      reason: primaryInvalid.reason,
      record: primaryInvalid.record,
      ...(others.length > 0 ? { otherFailures: others } : {}),
    };
  }
  const nearMisses = collectNearMisses(o, face, kind, rule, records);
  return nearMisses.length > 0 ? { kind: "missing", nearMisses } : { kind: "missing" };
}

const RANK: Record<StepStatus["kind"], number> = { missing: 3, invalid: 2, stale: 1, linked: 0 };

/** The face the `test` check proves a result through: testable faces when its state can satisfy them. */
type TestProof = "success" | "pending" | "failure" | "deferred" | "records";

function testProofOf(face: Face, test: TestState, integration: boolean): TestProof {
  if (integration) return "records";
  switch (proofOf(face)) {
    case "external":
      return "records";
    case "testable":
      switch (test) {
        case "success":
          return "success";
        case "deferred":
          return "deferred";
        case "pending":
          return "pending";
        case "failure":
          return "failure";
        case "absent":
          return "records";
      }
  }
}

function testStateOf(checks: readonly Check[]): TestState {
  const named = checks.filter((c) => c.name === "test");
  if (named.length === 0) return "absent";
  if (named.some((c) => c.state === "failure")) return "failure";
  if (named.some((c) => c.state === "pending")) return "pending";
  return "success";
}

function captureHint(issueRef: string, outcomeId: number, face: Face, kind: Kind, rule: StepRule, totalFaces: number, totalSteps: number): string {
  const faceFlag = totalFaces > 1 ? ` --face ${face}` : "";
  const stepFlag = totalSteps > 1 ? ` --step ${rule.step}` : "";
  const flags = `--result ${outcomeId}${faceFlag} --kind ${kind}${stepFlag} --shows "<reviewer 能看出什么>" --operated "<谁在哪个真实入口亲手做了什么、看到什么，记录里哪处能证明>"`;
  return rule.needsImage
    ? `ghc ev attach ${issueRef} ${flags} <真实会话截图>`
    : `ghc ev run ${issueRef} ${flags} --quote "<输出里能看出结果的原文>" -- <经真实入口的观察>`;
}

export async function checkEvidence(
  issue: IssueData,
  body: Extract<IssueBody, { kind: "standard" | "integration" }>,
  records: readonly EvidenceRecord[],
  mode: Mode,
  target?: TargetFacts,
  extra?: { readonly extraWarnings?: readonly string[] },
): Promise<CheckResult> {
  const expectedRepo = mode.kind === "integration" ? null : codeRepo(issue.body, issue.ref.repo);
  const a = await factsFor(mode, target, expectedRepo);
  const integration = mode.kind === "integration";
  const test: TestState = integration ? "absent" : mode.kind === "pr" ? testStateOf(mode.pr.checks) : "deferred";
  const fallbackFace = body.scope.faces.find((f) => proofOf(f) === "testable") ?? body.scope.faces[0];
  const outcomes: OutcomeStatus[] = [];
  const skippedOutcomes: SkippedOutcome[] = [];
  const reasons: string[] = [];
  const warnings: string[] = [...(extra?.extraWarnings ?? []), ...a.warnings];
  const nextActions: string[] = [];
  const issueRef = refKey(issue.ref);

  if (test === "deferred" && body.scope.faces.some((f) => proofOf(f) === "testable")) {
    warnings.push("当前为本地检查模式：可测试面结果暂按延后到 PR 的 test 检查计；若仓库未接入 test 检查，PR 阶段需补采运行证据");
  }
  if (mode.kind === "pr" && test === "absent" && body.scope.faces.some((f) => proofOf(f) === "testable")) {
    warnings.push("PR 上未发现名为 test 的检查，可测试面回退为要求 ghc ev 记录");
  }

  async function evaluateOutcome(o: TypedOutcome, face: Face, kind: Kind): Promise<OutcomeStatus> {
    const testProof = testProofOf(face, test, integration);
    switch (testProof) {
      case "success":
      case "deferred":
      case "pending":
      case "failure":
        return { outcome: o, face, kind, proof: { kind: "test", state: testProof } };
      case "records": {
        const req = requirementFor(face);
        const steps: { rule: StepRule; status: StepStatus }[] = [];
        for (const rule of req.steps) steps.push({ rule, status: await stepStatus(o, face, kind, rule, records, mode, a) });
        let orderProblem: string | null = null;
        if (req.ordered) {
          const linked = steps.flatMap((s) => (s.status.kind === "linked" ? [{ step: s.rule.step, at: s.status.record.startedAt, id: s.status.record.id }] : []));
          for (let i = 1; i < linked.length; i++) {
            const prev = linked[i - 1] as { step: string; at: string; id: string };
            const cur = linked[i] as { step: string; at: string; id: string };
            if (cur.at < prev.at) {
              orderProblem ??= `${cur.step}（${cur.id} @ ${cur.at}）早于 ${prev.step}（${prev.id} @ ${prev.at}）`;
            }
          }
        }
        return { outcome: o, face, kind, proof: { kind: "records", steps, orderProblem } };
      }
    }
  }

  for (const o of body.outcomes) {
    const lead = records.filter((r) => takenFor(r, o) && body.scope.faces.includes(r.face)).sort(newestFirst)[0];
    const face = lead?.face ?? fallbackFace;
    if (face === undefined) {
      skippedOutcomes.push({ id: o.id, text: o.text, reason: "issue 的「## 影响范围」未声明任何有效面，无法确定观察步骤" });
      continue;
    }
    const kind = lead?.kind ?? o.kind;
    outcomes.push(await evaluateOutcome(o, face, kind));
  }

  const coveredExtraFaces = new Set<Face>();
  for (const f of body.scope.faces) {
    if (!(proofOf(f) === "external" || test === "absent")) continue;
    if (outcomes.some((x) => x.face === f)) continue;
    let reassigned = false;
    for (let i = 0; i < outcomes.length; i++) {
      const current = outcomes[i] as OutcomeStatus;
      const candidateLead = records.filter((r) => takenFor(r, current.outcome) && r.face === f).sort(newestFirst)[0];
      if (candidateLead === undefined) continue;
      const alt = await evaluateOutcome(current.outcome, f, candidateLead.kind);
      if (outcomeVerdict(alt) !== "linked") continue;
      const faceAppearsElsewhere = outcomes.some((other, j) => j !== i && other.face === current.face);
      if (faceAppearsElsewhere) {
        outcomes[i] = alt;
        reassigned = true;
        break;
      }
      coveredExtraFaces.add(f);
    }
    if (reassigned) coveredExtraFaces.delete(f);
  }

  const unseenFaces = body.scope.faces.filter(
    (f) => (proofOf(f) === "external" || test === "absent") && !outcomes.some((x) => x.face === f) && !coveredExtraFaces.has(f),
  );

  if (body.outcomes.length === 0) {
    reasons.push(`${issueRef} 的「## 预期结果」为空或没有合法的结果条目`);
    nextActions.push(`修复 ${issueRef} 的「## 预期结果」后运行 ghc lint ${issueRef}`);
  }
  for (const sk of skippedOutcomes) {
    reasons.push(`结果 ${sk.id} 无法检查：${sk.reason}`);
  }
  if (skippedOutcomes.length > 0) {
    nextActions.push(`在 ${issueRef} 的「## 影响范围」补全有效面后运行 ghc lint ${issueRef}`);
  }

  for (const x of outcomes) {
    switch (x.proof.kind) {
      case "test":
        if (x.proof.state === "pending") {
          reasons.push(`结果 ${x.outcome.id}（${x.face}）：PR 的 test 检查仍在 pending，尚未证明`);
          nextActions.push("等待 PR 的 test 检查完成");
        } else if (x.proof.state === "failure") {
          reasons.push(`结果 ${x.outcome.id}（${x.face}）：PR 的 test 检查失败（failure），未证明`);
          nextActions.push("修复失败的测试并重新推送 PR");
        }
        break;
      case "records": {
        const totalSteps = x.proof.steps.length;
        for (const s of x.proof.steps) {
          const st = s.status;
          if (st.kind === "linked") {
            if (st.record.checkouts.some((c) => !c.cleanAfter)) {
              warnings.push(`结果 ${x.outcome.id} ${s.rule.step}（记录 ${st.record.id}）：命令运行后工作区有残留改动或 HEAD 发生变化（cleanAfter=false）`);
            }
            continue;
          }
          if (st.kind === "missing") {
            const missNote =
              st.nearMisses !== undefined && st.nearMisses.length > 0
                ? `（找到 ${st.nearMisses.length} 条不匹配记录：${st.nearMisses.map((m) => `${m.recordId}: ${m.mismatch}`).join("；")}）`
                : "（没有任何候选记录）";
            reasons.push(`结果 ${x.outcome.id}（${x.face} ${s.rule.step}）：缺失有效记录${missNote}`);
            nextActions.push(captureHint(issueRef, x.outcome.id, x.face, x.kind, s.rule, body.scope.faces.length, totalSteps));
          } else {
            reasons.push(`结果 ${x.outcome.id}（${x.face} ${s.rule.step}）：记录 ${st.record.id} ${st.kind}（${st.reason}）`);
            if (st.kind === "stale" && st.staleReason?.kind === "unpushed_local_head") {
              nextActions.push("先执行 git push 推送本地最新提交，再重跑 ghc ev check");
            } else if (st.kind === "stale" && st.staleReason?.kind === "code_changed_replayable") {
              nextActions.push(`ghc ev replay ${issueRef} --stale-only`);
            } else {
              nextActions.push(captureHint(issueRef, x.outcome.id, x.face, x.kind, s.rule, body.scope.faces.length, totalSteps));
            }
          }
        }
        if (x.proof.orderProblem !== null) {
          reasons.push(`结果 ${x.outcome.id}（${x.face}）步骤顺序错误：${x.proof.orderProblem}`);
          nextActions.push(`按 ${requirementFor(x.face).steps.map((s) => s.step).join(" → ")} 的时间顺序重新采集结果 ${x.outcome.id}`);
        }
        break;
      }
    }
  }

  for (const f of unseenFaces) {
    reasons.push(`声明的面 ${f} 没有任何结果经它观察`);
    const firstStep = requirementFor(f).steps[0];
    const example =
      firstStep === undefined
        ? `用 --face ${f} 采集证据（参见 ghc ev plan ${issueRef}）`
        : captureHint(issueRef, body.outcomes[0]?.id ?? 1, f, body.outcomes[0]?.kind ?? "新", firstStep, body.scope.faces.length, requirementFor(f).steps.length);
    nextActions.push(example);
  }

  const dedupedNext = [...new Set(nextActions)];
  const complete =
    outcomes.length > 0 && outcomes.length === body.outcomes.length && outcomes.every((x) => outcomeVerdict(x) === "linked") && unseenFaces.length === 0;

  return {
    issue,
    modeKind: mode.kind,
    testState: test,
    declaredFaces: body.scope.faces,
    expectedOutcomeCount: body.outcomes.length,
    skippedOutcomes,
    recordsLoaded: records.length,
    outcomes,
    unseenFaces,
    complete,
    reasons,
    warnings: [...new Set(warnings)],
    nextActions: dedupedNext,
    patch: a.patch,
    ...(a.patchU0 !== null ? { patchU0: a.patchU0 } : {}),
    heads:
      a.head === null
        ? []
        : [{ repo: a.head.repo, head: a.head.sha, patchId: a.patch, ...(a.patchU0 !== null ? { patchIdU0: a.patchU0 } : {}) }],
    base: a.base,
  };
}

/** Whether the `test` check's state proves a testable result. */
export function proves(state: "success" | "deferred" | "pending" | "failure"): boolean {
  switch (state) {
    case "success":
    case "deferred":
      return true;
    case "pending":
    case "failure":
      return false;
  }
}

/** The verdict for one result: linked when records or the test check prove it. */
export function outcomeVerdict(x: OutcomeStatus): StepStatus["kind"] {
  switch (x.proof.kind) {
    case "test":
      return proves(x.proof.state) ? "linked" : "invalid";
    case "records": {
      const worst = x.proof.steps.reduce<StepStatus["kind"]>((acc, s) => (RANK[s.status.kind] > RANK[acc] ? s.status.kind : acc), "linked");
      return x.proof.orderProblem !== null && worst === "linked" ? "invalid" : worst;
    }
  }
}

/** How a result's evidence deviates from the issue's tag, for display. */
export const kindNote = (x: OutcomeStatus): string => (x.kind === x.outcome.kind ? `[${x.kind}]` : `[${x.kind}]（issue 标 [${x.outcome.kind}]）`);

export type DescribeOptions = {
  readonly problems?: readonly Diagnostic[];
  readonly extraNextSteps?: readonly string[];
};

export function describe(r: CheckResult, opts?: DescribeOptions): string {
  const problemErrors = (opts?.problems ?? []).filter((p) => p.severity === "error");
  const problemWarnings = (opts?.problems ?? []).filter((p) => p.severity === "warn");
  const ok = r.complete && problemErrors.length === 0;
  const linkedCount = r.outcomes.filter((x) => outcomeVerdict(x) === "linked").length;
  const expectedCount = r.expectedOutcomeCount ?? r.outcomes.length;
  const verdict = ok ? "通过" : "未通过";
  const headsText = r.heads.length === 0 ? "无" : r.heads.map((h) => `${repoKey(h.repo)}@${h.head.slice(0, 7)}`).join(", ");
  const patchText = r.patch === null ? "无" : r.patch.slice(0, 7);
  const baseText = r.base === null ? "无" : r.base.slice(0, 7);
  const allWarnings = [...new Set([...(r.warnings ?? []), ...problemWarnings.map((p) => `${p.where}: ${p.message}`)])];
  const lines = [
    `${refKey(r.issue.ref)}：${verdict}（${linkedCount}/${expectedCount} 条结果齐全）`,
    `  目标：mode=${r.modeKind ?? "unknown"} · 检出 ${headsText} · patch ${patchText} · base ${baseText} · 已加载记录 ${r.recordsLoaded ?? 0} 条 · test=${r.testState ?? "absent"}`,
  ];
  for (const w of allWarnings) lines.push(`  警告：${w}`);
  for (const x of r.outcomes) {
    switch (x.proof.kind) {
      case "test":
        switch (x.proof.state) {
          case "success":
            lines.push(`  结果 ${x.outcome.id} ${kindNote(x)} ${x.face}: 由 PR 的 test 检查证明（success）`);
            break;
          case "deferred":
            lines.push(`  结果 ${x.outcome.id} ${kindNote(x)} ${x.face}: 可测试面，延后到 PR 的 test 检查证明（deferred）`);
            break;
          case "pending":
          case "failure":
            lines.push(`  结果 ${x.outcome.id} ${kindNote(x)} ${x.face}: test 检查 ${x.proof.state}，未证明`);
            break;
        }
        break;
      case "records": {
        for (const s of x.proof.steps) {
          const st = s.status;
          let detail: string;
          if (st.kind === "linked") {
            detail = `记录 ${st.record.id}`;
          } else if (st.kind === "missing") {
            detail =
              st.nearMisses !== undefined && st.nearMisses.length > 0
                ? `没有匹配记录；候选不匹配：${st.nearMisses.map((m) => `${m.recordId}(${m.mismatch})`).join("；")}`
                : "没有记录";
          } else {
            const extra = st.otherFailures !== undefined && st.otherFailures.length > 0 ? `；另有失败：${st.otherFailures.join("；")}` : "";
            detail = `记录 ${st.record.id}：${st.reason}${extra}`;
          }
          lines.push(`  结果 ${x.outcome.id} ${kindNote(x)} ${x.face} ${s.rule.step}: ${st.kind}（${detail}）`);
        }
        if (x.proof.orderProblem !== null) lines.push(`  结果 ${x.outcome.id} 顺序错误：${x.proof.orderProblem}`);
        break;
      }
    }
  }
  for (const sk of r.skippedOutcomes ?? []) lines.push(`  结果 ${sk.id}：未检查（${sk.reason}）`);
  for (const f of r.unseenFaces) lines.push(`  面 ${f}：没有任何结果经它观察（采集时用 --face ${f}）`);
  for (const p of problemErrors) lines.push(`  ERROR ${p.where}: ${p.message}`);
  if (!ok) {
    const allReasons = [...(r.reasons ?? []), ...problemErrors.map((p) => `${p.where}: ${p.message}`)];
    const allNext = [...new Set([...(r.nextActions ?? []), ...(opts?.extraNextSteps ?? [])])];
    if (allReasons.length > 0) {
      lines.push("  未通过原因：");
      for (const reason of allReasons) lines.push(`    - ${reason}`);
    }
    if (allNext.length > 0) {
      lines.push("  下一步：");
      for (const act of allNext) lines.push(`    - ${act}`);
    }
  }
  return lines.join("\n");
}
