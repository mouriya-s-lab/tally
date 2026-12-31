import {
	type ItemAssessment,
	parseRef,
	type Ref,
	refKey,
	type TallyGraph,
	type TallyNodeSpec,
	type TransitAssessment,
} from "../../../skills/gh-contract/src/contract/index.ts";
import { harnessOf } from "../harness/index.ts";
import { parseResourceSpec } from "./resources.ts";
import { addStuck, clearStuck, leadTakesOver, STUCK_BEFORE_TAKEOVER, stepOf, stuckCount, takeoverFailed } from "./takeover.ts";
import {
	type ActiveSeat,
	AGENDA_STATE_VERSION,
	type AgendaLaunch,
	type AgendaState,
	type AgendaStatus,
	type ConductorEffect,
	type ConductorPolicy,
	type EffectResult,
	EMPTY_LAUNCH,
	type EnvironmentRecord,
	type ItemRecord,
	type ItemStage,
	type LeadRecord,
	type Millis,
	type RunMark,
	type SeatConversation,
	type SeatRole,
	type StuckSteps,
	type TransitRecord,
	type TransitStage,
} from "./types.ts";

export type InflightEffects = ReadonlyMap<string, ConductorEffect["kind"]>;

export function stageMark(stage: ItemStage | TransitStage, head: string | null): string {
	if (stage.kind === "replaying_evidence") {
		return `${head ?? "-"}|replaying_evidence:${stage.target}`;
	}
	return `${head ?? "-"}|${JSON.stringify(stage)}`;
}

function runsAt(runs: RunMark | null, mark: string): number {
	return runs !== null && runs.mark === mark ? runs.count : 0;
}

function bumpRuns(runs: RunMark | null, mark: string): RunMark {
	return { mark, count: runsAt(runs, mark) + 1 };
}

function sameJson(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

export function newItem(key: string, now: Millis): ItemRecord {
	return {
		key,
		stage: { kind: "pending_deps", waitingOn: [] },
		prRef: null,
		prUrl: null,
		prHead: null,
		prBranch: null,
		revision: 1,
		reviewCycles: 0,
		lastFailVerdict: null,
		stuck: {},
		attempt: null,
		runs: null,
		lastError: null,
		conversations: {},
		updatedAt: now,
	};
}

export function transitKey(rootKey: string): string {
	return `transit:${rootKey}`;
}

export function newTransit(rootKey: string, now: Millis): TransitRecord {
	return {
		key: transitKey(rootKey),
		stage: { kind: "waiting_items", unmerged: [] },
		revision: 1,
		ciFixCycles: 0,
		lastFailedHead: null,
		conflictFixCycles: 0,
		conflictHeadsByPr: {},
		openPrHeads: null,
		acceptanceCycles: 0,
		evidenceReviewCycles: 0,
		lastEvidenceFailVerdict: null,
		dynamicFindings: 0,
		dynamicFindingsByRepo: {},
		upstreamIssuesFiled: 0,
		resourceHeldSince: null,
		heldResources: [],
		stuck: {},
		attempt: null,
		runs: null,
		lastError: null,
		conversations: {},
		updatedAt: now,
	};
}

export function leadKey(rootKey: string): string {
	return `lead:${rootKey}`;
}

export function graphKey(rootKey: string): string {
	return `graph:${rootKey}`;
}

export function newLead(rootKey: string): LeadRecord {
	return {
		key: leadKey(rootKey),
		conversations: {},
		revision: 1,
		rounds: 0,
		roundMark: null,
		retryAt: null,
		lastError: null,
		decisions: [],
		acceptedWaits: [],
	};
}

export function itemNodes(graph: TallyGraph): readonly TallyNodeSpec[] {
	return graph.nodes.filter((n) => n.kind !== "integration");
}

export function initPendingAgenda(
	agendaId: string,
	rootKey: string,
	now: Millis,
	launch: AgendaLaunch = EMPTY_LAUNCH,
	resources: readonly string[] = [],
	cliLaunch?: AgendaLaunch,
): AgendaState {
	return {
		version: AGENDA_STATE_VERSION,
		agendaId,
		rootKey,
		status: "running",
		launch,
		...(cliLaunch !== undefined ? { cliLaunch } : {}),
		resources,
		pausedAt: null,
		pausedForResource: null,
		graphErrors: [],
		waitingOn: [],
		items: {},
		transit: newTransit(rootKey, now),
		lead: newLead(rootKey),
		activeSeats: {},
		createdAt: now,
		updatedAt: now,
	};
}

export function initAgenda(
	agendaId: string,
	graph: TallyGraph,
	now: Millis,
	launch: AgendaLaunch = EMPTY_LAUNCH,
	resources: readonly string[] = [],
	cliLaunch?: AgendaLaunch,
): AgendaState {
	return syncGraph(initPendingAgenda(agendaId, graph.rootKey, now, launch, resources, cliLaunch), graph, now);
}

function transitWideHoldings(state: AgendaState): readonly string[] {
	const names = new Set(
		state.resources.flatMap((raw) => {
			const spec = parseResourceSpec(raw);
			return spec.ok && spec.value.mode === "transit" ? [spec.value.name] : [];
		}),
	);
	return state.transit.heldResources.filter((name) => names.has(name));
}

export function pauseAgenda(state: AgendaState, now: Millis, pausedForResource: string | null = null): AgendaState {
	const resetRuns = pausedForResource !== null;
	const items = resetRuns
		? Object.fromEntries(Object.entries(state.items).map(([key, item]) => [key, item.runs !== null ? { ...item, runs: null } : item]))
		: state.items;
	const transit =
		state.transit.resourceHeldSince !== null || state.transit.heldResources.length > 0 || (resetRuns && state.transit.runs !== null)
			? {
					...state.transit,
					resourceHeldSince: null,
					heldResources: resetRuns ? transitWideHoldings(state) : [],
					...(resetRuns ? { runs: null } : {}),
				}
			: state.transit;
	return {
		...state,
		status: "paused",
		pausedAt: state.pausedAt ?? now,
		pausedForResource,
		items,
		transit,
		activeSeats: {},
		updatedAt: now,
	};
}

export function stopAgenda(state: AgendaState, now: Millis): AgendaState {
	return {
		...state,
		status: "stopped",
		pausedForResource: null,
		transit: { ...state.transit, resourceHeldSince: null, heldResources: [] },
		activeSeats: {},
		updatedAt: now,
	};
}

export function forgetConversations(state: AgendaState): AgendaState {
	return {
		...state,
		items: Object.fromEntries(Object.entries(state.items).map(([key, item]) => [key, { ...item, conversations: {} }])),
		transit: { ...state.transit, conversations: {} },
		lead: { ...state.lead, conversations: {} },
	};
}

export type DynamicFindingRecordResult = {
	readonly state: AgendaState;
	readonly repoCount: number;
	readonly acceptanceCycles: number;
	readonly isRepeatedRepoRework: boolean;
};

export function recordDynamicFinding(
	state: AgendaState,
	repo: string,
	fromAcceptance: boolean,
	now: Millis = state.updatedAt,
): DynamicFindingRecordResult {
	const normalizedRepo = repo.trim().toLowerCase();
	const repoCount = (state.transit.dynamicFindingsByRepo[normalizedRepo] ?? 0) + 1;
	const dynamicFindings = state.transit.dynamicFindings + 1;
	const acceptanceCycles = fromAcceptance ? state.transit.acceptanceCycles + 1 : state.transit.acceptanceCycles;
	const nextState: AgendaState = {
		...state,
		transit: {
			...state.transit,
			acceptanceCycles,
			dynamicFindings,
			dynamicFindingsByRepo: {
				...state.transit.dynamicFindingsByRepo,
				[normalizedRepo]: repoCount,
			},
		},
		updatedAt: now,
	};
	return {
		state: nextState,
		repoCount,
		acceptanceCycles,
		isRepeatedRepoRework: repoCount >= 2,
	};
}

export function recordUpstreamFiled(state: AgendaState, now: Millis = state.updatedAt): AgendaState {
	return {
		...state,
		transit: {
			...state.transit,
			upstreamIssuesFiled: state.transit.upstreamIssuesFiled + 1,
		},
		updatedAt: now,
	};
}

export function syncGraph(state: AgendaState, graph: TallyGraph, now: Millis): AgendaState {
	const items: Record<string, ItemRecord> = {};
	for (const node of itemNodes(graph)) items[node.key] = state.items[node.key] ?? newItem(node.key, now);
	return { ...state, rootKey: graph.rootKey, graphErrors: graph.lintErrors, items };
}

function isSettled(item: ItemRecord): boolean {
	return item.stage.kind === "done" || item.stage.kind === "merged_to_transit";
}

export function unsettledItems(state: AgendaState): readonly string[] {
	return Object.values(state.items)
		.filter((i) => !isSettled(i))
		.map((i) => i.key);
}

export type DependencySplit = {
	readonly inTree: readonly string[];
	readonly external: readonly string[];
};

export function partitionDependencies(
	spec: TallyNodeSpec,
	items: Readonly<Record<string, ItemRecord>>,
	inTreeKeys: ReadonlySet<string>,
	closedExternalKeys: ReadonlySet<string> = new Set(),
): DependencySplit {
	const inTree: string[] = [];
	const external: string[] = [];
	const seen = new Set<string>();
	for (const dep of spec.dependsOn) {
		const key = refKey(dep);
		if (seen.has(key)) continue;
		seen.add(key);
		if (inTreeKeys.has(key)) {
			const target = items[key];
			if (target !== undefined && !isSettled(target)) inTree.push(key);
		} else if (!closedExternalKeys.has(key)) {
			external.push(key);
		}
	}
	return { inTree, external };
}

export function unsatisfiedDependencies(
	spec: TallyNodeSpec,
	items: Readonly<Record<string, ItemRecord>>,
	closedExternalKeys: ReadonlySet<string> = new Set(),
	inTreeKeys?: ReadonlySet<string>,
): readonly string[] {
	const split = partitionDependencies(spec, items, inTreeKeys ?? new Set(Object.keys(items)), closedExternalKeys);
	return [...split.inTree, ...split.external];
}

function isItemAction(stage: ItemStage): boolean {
	switch (stage.kind) {
		case "implementing":
		case "publishing":
		case "reviewing":
		case "landing":
			return true;
		case "pending_deps":
		case "waiting_mergeable":
		case "waiting_external_deps":
		case "merged_to_transit":
		case "done":
		case "blocked":
			return false;
	}
}

function isTransitAction(stage: TransitStage): boolean {
	switch (stage.kind) {
		case "opening_transit_prs":
		case "syncing_transit_prs":
		case "beginning_queue_transaction":
		case "releasing_queue_transaction":
		case "resolving_conflicts":
		case "fixing_ci":
		case "preparing_environment":
		case "collecting_evidence":
		case "publishing_evidence":
		case "reviewing_evidence":
		case "landing":
			return true;
		case "waiting_items":
		case "waiting_ci":
		case "waiting_merge_queue":
		case "waiting_external_deps":
		case "replaying_evidence":
		case "done":
		case "blocked":
			return false;
	}
}

function noProgressReason(kind: string, runs: number, head: string | null, lastError: string | null): string {
	return `${kind} 已执行 ${runs} 次仍无进展（PR head ${head === null ? "无" : head.slice(0, 7)}）${lastError === null ? "" : `：${lastError}`}`;
}

type StepProgress = Pick<ItemRecord, "stuck" | "attempt"> & { readonly failed: string | null };

function trackStep(
	record: ItemRecord | TransitRecord,
	next: ItemStage | TransitStage,
	completed: readonly SeatRole[],
	rejection: string | null,
): StepProgress {
	const step = stepOf(next);
	const { attempt } = record;
	const stuck = clearStuck(record.stuck, completed);
	if (step !== null && rejection !== null) return { stuck: addStuck(stuck, step.role, rejection), attempt: null, failed: rejection };
	if (attempt === null || completed.includes(attempt.role)) return { stuck, attempt: null, failed: null };
	if (step === null) return { stuck, attempt, failed: null };
	if (step.role !== attempt.role || step.subject !== attempt.subject) return { stuck, attempt: null, failed: null };
	const failed = `席位交接后该步骤仍未完成${"reason" in next ? `：${next.reason}` : record.lastError === null ? "" : `：${record.lastError}`}`;
	return { stuck: addStuck(stuck, step.role, failed), attempt: null, failed };
}

function gateStep<S extends ItemStage | TransitStage>(
	record: ItemRecord | TransitRecord,
	progress: StepProgress,
	next: S,
	capped: S | null,
): S | { readonly kind: "blocked"; readonly reason: string } {
	const role = stepOf(next)?.role;
	if (role === undefined || !leadTakesOver({ ...record, stuck: progress.stuck }, role)) return capped ?? next;
	return progress.failed !== null && stuckCount(progress.stuck, role) > STUCK_BEFORE_TAKEOVER
		? { kind: "blocked", reason: takeoverFailed(progress.stuck, role, progress.failed) }
		: next;
}

function withItemStage(item: ItemRecord, stage: ItemStage, now: Millis): ItemRecord {
	return sameJson(item.stage, stage) ? item : { ...item, stage, revision: item.revision + 1, updatedAt: now };
}

export type ItemInput =
	{ readonly kind: "waiting"; readonly waitingOn: readonly string[] } | { readonly kind: "assessed"; readonly assessment: ItemAssessment };

export function reconcileItem(item: ItemRecord, input: ItemInput, policy: ConductorPolicy, now: Millis): ItemRecord {
	if (input.kind === "waiting") {
		return item.stage.kind === "blocked" || item.stage.kind === "waiting_external_deps"
			? item
			: withItemStage(item, { kind: "pending_deps", waitingOn: input.waitingOn }, now);
	}
	const assessment = input.assessment;
	if (assessment.kind === "closed") return withItemStage(item, { kind: "done" }, now);
	if (assessment.kind === "merged_to_transit") {
		return withItemStage(item, { kind: "merged_to_transit", mergeCommit: assessment.mergeCommit, prNumber: assessment.prNumber }, now);
	}
	if (item.stage.kind === "blocked" || item.stage.kind === "waiting_external_deps") return item;

	const pr = assessment.pr;
	const head = pr?.headRefOid ?? null;
	let { reviewCycles, lastFailVerdict } = item;
	let next: ItemStage;
	let capped: ItemStage | null = null;
	let rejection: string | null = null;
	let completed: readonly SeatRole[] = [];
	switch (assessment.kind) {
		case "needs_implementation":
			next = { kind: "implementing", prKey: pr?.key ?? null, reason: assessment.reason };
			break;
		case "needs_publish":
			next = { kind: "publishing", prKey: assessment.pr.key, reasons: assessment.reasons };
			break;
		case "needs_review":
			next = { kind: "reviewing", prKey: assessment.pr.key, mode: assessment.mode, cycle: reviewCycles + 1 };
			break;
		case "review_failed":
			if (assessment.review.verdictUrl !== lastFailVerdict) {
				reviewCycles += 1;
				lastFailVerdict = assessment.review.verdictUrl;
				rejection = `审查退回：${assessment.review.verdictText}（${assessment.review.verdictUrl}）`;
			}
			completed = ["review"];
			next = {
				kind: "implementing",
				prKey: assessment.pr.key,
				reason: `按 review 结论 ${assessment.review.verdictText} 修复问题：${assessment.review.verdictUrl}`,
			};
			if (reviewCycles > policy.maxReviewCycles) {
				capped = {
					kind: "blocked",
					reason: `Review FAIL ${reviewCycles} 轮，超过上限 ${policy.maxReviewCycles}：${assessment.review.verdictText} (${assessment.review.verdictUrl})`,
				};
			}
			break;
		case "waiting_mergeable":
			completed = ["deliver", "review"];
			next = { kind: "waiting_mergeable", prKey: assessment.pr.key };
			break;
		case "ready_to_land":
			completed = ["deliver", "review"];
			next = { kind: "landing", prKey: assessment.pr.key };
			break;
	}
	if (item.unpublished !== undefined) {
		capped = null;
		next = {
			kind: "implementing",
			prKey: pr?.key ?? null,
			reason: "工作目录中有未能提交或推送的改动，先修正原因，再经 tally 工具提交并推送",
		};
	}

	if (isItemAction(next)) {
		const runs = runsAt(item.runs, stageMark(next, head));
		if (runs >= policy.maxRunsWithoutProgress) {
			capped ??= { kind: "blocked", reason: noProgressReason(next.kind, runs, head, item.lastError) };
		}
	}
	const progress = trackStep(item, next, completed, rejection);
	next = gateStep<ItemStage>(item, progress, next, capped);

	const prRef = pr?.ref ?? item.prRef;
	const changed = !sameJson(item.stage, next) || prRef?.number !== item.prRef?.number;
	return {
		...item,
		stage: next,
		prRef,
		prUrl: pr?.url ?? item.prUrl,
		prHead: head,
		prBranch: pr?.headRefName ?? item.prBranch,
		reviewCycles,
		lastFailVerdict,
		stuck: progress.stuck,
		attempt: progress.attempt,
		revision: changed ? item.revision + 1 : item.revision,
		updatedAt: changed ? now : item.updatedAt,
	};
}

export function markItemConflict(item: ItemRecord, conflictFiles: readonly string[], policy: ConductorPolicy, now: Millis): ItemRecord {
	if (
		item.stage.kind === "blocked" ||
		item.stage.kind === "waiting_external_deps" ||
		item.stage.kind === "done" ||
		item.stage.kind === "merged_to_transit"
	) {
		return item;
	}
	const prKey = item.prRef !== null ? refKey(item.prRef) : null;
	const detail = conflictFiles.length > 0 ? conflictFiles.join(", ") : "未列出冲突文件";
	let next: ItemStage = {
		kind: "implementing",
		prKey,
		reason: `PR ${prKey ?? item.key} rebase 冲突（${detail}），需 rebase 到目标分支解决冲突`,
	};
	const runs = runsAt(item.runs, stageMark(next, item.prHead));
	if (runs >= policy.maxRunsWithoutProgress && !leadTakesOver(item, "deliver")) {
		next = { kind: "blocked", reason: noProgressReason(next.kind, runs, item.prHead, item.lastError) };
	}
	const changed = !sameJson(item.stage, next);
	return {
		...item,
		stage: next,
		revision: changed ? item.revision + 1 : item.revision,
		updatedAt: changed ? now : item.updatedAt,
	};
}

function withTransitStage(rec: TransitRecord, stage: TransitStage, now: Millis): TransitRecord {
	return sameJson(rec.stage, stage) ? rec : { ...rec, stage, revision: rec.revision + 1, updatedAt: now };
}

function transitHeadFingerprint(assessment: TransitAssessment, prev: string | null): string | null {
	if ("openPrHeads" in assessment && assessment.openPrHeads !== undefined) return assessment.openPrHeads;
	if (assessment.kind === "ci_failed" || assessment.kind === "needs_conflict_resolution") return assessment.head;
	if (assessment.kind === "waiting_items" || assessment.kind === "needs_transit_prs" || assessment.kind === "closed") return null;
	return prev;
}

export type ReconcileTransitOptions = {
	readonly isStandaloneBug?: boolean;
	readonly releaseQueuePrs?: readonly Ref[];
};

export function acceptanceCircuitBreakReason(
	rec: TransitRecord,
	policy: ConductorPolicy,
	options?: Pick<ReconcileTransitOptions, "isStandaloneBug">,
): string | null {
	const limit = options?.isStandaloneBug === true ? policy.maxBugAcceptanceCycles : policy.maxAcceptanceCycles;
	const reasons: string[] = [];
	if (rec.acceptanceCycles >= limit) {
		const kindLabel = options?.isStandaloneBug === true ? "独立 bug 根" : "计划树";
		reasons.push(`验收返工已达 ${rec.acceptanceCycles} 轮（${kindLabel}上限 ${limit}）`);
	}
	const exceededRepos = Object.entries(rec.dynamicFindingsByRepo)
		.filter(([, count]) => count >= policy.maxDynamicFindingsPerRepo)
		.sort(([a], [b]) => a.localeCompare(b));
	if (exceededRepos.length > 0) {
		const detail = exceededRepos.map(([r, c]) => `${r}=${c}`).join(", ");
		reasons.push(`同仓动态发现返工达到上限 ${policy.maxDynamicFindingsPerRepo}（${detail}）`);
	}
	if (reasons.length === 0) return null;
	return `${reasons.join("；")}，触发熔断`;
}

function environmentAt(rec: TransitRecord, head: string | null): EnvironmentRecord {
	return rec.environment !== undefined && rec.environment.head === head ? rec.environment : { head, ready: false };
}

function environmentPrepared(rec: TransitRecord, mark: string): TransitRecord {
	const head = rec.openPrHeads ?? null;
	if (rec.stage.kind !== "preparing_environment" || stageMark(rec.stage, head) !== mark) return rec;
	return { ...rec, environment: { head, ready: true } };
}

const CI_PASSED: readonly TransitAssessment["kind"][] = [
	"evidence_replayable",
	"needs_evidence",
	"needs_evidence_publish",
	"needs_evidence_review",
	"evidence_review_failed",
	"ready_to_land",
];

function completedTransitSteps(kind: TransitAssessment["kind"]): readonly SeatRole[] {
	if (kind === "waiting_ci" || kind === "ci_failed") return ["conflict_fix"];
	if (kind === "ready_to_land") return ["conflict_fix", "ci_fix", "env_prep", "acceptance", "review"];
	if (kind === "evidence_review_failed") return ["conflict_fix", "ci_fix", "review"];
	return CI_PASSED.includes(kind) ? ["conflict_fix", "ci_fix"] : [];
}

export function reconcileTransit(
	rec: TransitRecord,
	assessment: TransitAssessment,
	policy: ConductorPolicy,
	now: Millis,
	options?: ReconcileTransitOptions,
): TransitRecord {
	if (assessment.kind === "closed") return withTransitStage(rec, { kind: "done" }, now);
	if (rec.stage.kind === "blocked" || rec.stage.kind === "waiting_external_deps") return rec;

	let { ciFixCycles, lastFailedHead, evidenceReviewCycles, lastEvidenceFailVerdict } = rec;
	let conflictHeadsByPr = rec.conflictHeadsByPr ?? {};
	let conflictFixCycles = rec.conflictFixCycles ?? 0;
	const openPrHeads = transitHeadFingerprint(assessment, rec.openPrHeads ?? null);
	let next: TransitStage;
	let capped: TransitStage | null = null;
	let rejection: string | null = null;
	switch (assessment.kind) {
		case "waiting_items":
			next = { kind: "waiting_items", unmerged: assessment.unmerged };
			break;
		case "needs_transit_prs":
			next = { kind: "opening_transit_prs", missingRepos: assessment.missingRepos };
			break;
		case "needs_transit_pr_sync":
			next = {
				kind: "syncing_transit_prs",
				prs: assessment.prs.map((p) => p.pr),
				missing: assessment.prs.flatMap((p) => p.missing.map(refKey)),
			};
			break;
		case "needs_conflict_resolution": {
			const target = assessment.conflicts[0]!;
			const targetPrKey = refKey(target.pr);
			const seenHeads = conflictHeadsByPr[targetPrKey] ?? [];
			const heads = seenHeads.includes(target.headRefOid) ? seenHeads : [...seenHeads, target.headRefOid];
			conflictHeadsByPr = { ...conflictHeadsByPr, [targetPrKey]: heads };
			conflictFixCycles = heads.length;
			next = {
				kind: "resolving_conflicts",
				pr: target.pr,
				repo: target.repo,
				baseBranch: target.baseBranch,
				headRefName: target.headRefName,
				head: target.headRefOid,
				detail: target.detail,
				remainingCount: assessment.conflicts.length,
				cycle: conflictFixCycles,
			};
			if (conflictFixCycles > policy.maxConflictFixCycles) {
				capped = {
					kind: "blocked",
					reason: `中转 PR ${targetPrKey} 在 ${conflictFixCycles} 个不同 HEAD 上仍存在合并冲突，超过上限 ${policy.maxConflictFixCycles}：${target.detail}`,
				};
			}
			break;
		}
		case "needs_queue_release":
			next = { kind: "releasing_queue_transaction", prs: assessment.prs, reason: assessment.reason };
			break;
		case "needs_queue_begin":
			next = { kind: "beginning_queue_transaction", prs: assessment.prs };
			break;
		case "waiting_ci":
			next = { kind: "waiting_ci", reasons: assessment.reasons };
			break;
		case "waiting_merge_queue":
			next = { kind: "waiting_merge_queue", prs: assessment.prs.map((p) => `${refKey(p.pr)} (${p.mode}:${p.state})`) };
			break;
		case "ci_failed":
			if (assessment.head !== lastFailedHead) {
				ciFixCycles += 1;
				lastFailedHead = assessment.head;
			}
			next = {
				kind: "fixing_ci",
				head: assessment.head,
				failedChecks: assessment.failedChecks,
				prs: assessment.prs.map(refKey),
				cycle: ciFixCycles,
			};
			if (ciFixCycles >= policy.maxCiFixCycles) {
				capped = {
					kind: "blocked",
					reason: `中转分支在 ${ciFixCycles} 个不同 HEAD 上 CI 仍失败，达到上限 ${policy.maxCiFixCycles}：${assessment.failedChecks.join(", ")}（HEAD ${assessment.head}）`,
				};
			}
			break;
		case "evidence_replayable": {
			const breakReason = rec.stage.kind === "done" ? null : acceptanceCircuitBreakReason(rec, policy, options);
			if (breakReason !== null) {
				next =
					options?.releaseQueuePrs !== undefined && options.releaseQueuePrs.length > 0
						? { kind: "releasing_queue_transaction", prs: options.releaseQueuePrs, reason: breakReason }
						: { kind: "blocked", reason: breakReason };
				break;
			}
			const target = refKey(assessment.target);
			const replay: TransitStage = { kind: "replaying_evidence", target, runnableCount: assessment.runnableCount };
			next =
				policy.autoReplayEvidence && runsAt(rec.runs, stageMark(replay, openPrHeads)) < policy.maxReplayAttempts
					? replay
					: { kind: "collecting_evidence", target, reasons: assessment.check.reasons, nextActions: assessment.check.nextActions };
			break;
		}
		case "needs_evidence": {
			const breakReason = rec.stage.kind === "done" ? null : acceptanceCircuitBreakReason(rec, policy, options);
			if (breakReason !== null) {
				next =
					options?.releaseQueuePrs !== undefined && options.releaseQueuePrs.length > 0
						? { kind: "releasing_queue_transaction", prs: options.releaseQueuePrs, reason: breakReason }
						: { kind: "blocked", reason: breakReason };
				break;
			}
			next = {
				kind: "collecting_evidence",
				target: refKey(assessment.target),
				reasons: assessment.reasons,
				nextActions: assessment.nextActions,
			};
			break;
		}
		case "needs_evidence_publish": {
			const awaitsLeadTakeover = rec.stage.kind === "collecting_evidence" && rec.attempt === null && leadTakesOver(rec, "acceptance");
			next = awaitsLeadTakeover ? rec.stage : { kind: "publishing_evidence", target: refKey(assessment.target), reason: assessment.reason };
			break;
		}
		case "needs_evidence_review":
			next = {
				kind: "reviewing_evidence",
				target: refKey(assessment.target),
				packUrl: assessment.packUrl,
				cycle: evidenceReviewCycles + 1,
			};
			break;
		case "evidence_review_failed": {
			if (assessment.verdictUrl !== lastEvidenceFailVerdict) {
				evidenceReviewCycles += 1;
				lastEvidenceFailVerdict = assessment.verdictUrl;
				rejection = `证据审查退回（${assessment.verdictUrl}）：${assessment.findings}`;
			}
			if (evidenceReviewCycles > policy.maxReviewCycles) {
				const reason = `证据审查 FAIL ${evidenceReviewCycles} 轮，超过上限 ${policy.maxReviewCycles}：${assessment.verdictUrl}`;
				capped =
					options?.releaseQueuePrs !== undefined && options.releaseQueuePrs.length > 0
						? { kind: "releasing_queue_transaction", prs: options.releaseQueuePrs, reason }
						: { kind: "blocked", reason };
			}
			next = {
				kind: "collecting_evidence",
				target: refKey(assessment.target),
				reasons: [`证据审查 FAIL（${assessment.verdictUrl}）：${assessment.findings}`],
				nextActions: [`按证据审查结论重采 ${refKey(assessment.target)} 上被指出的结果；结果本身不成立时按缺陷开 issue`],
			};
			break;
		}
		case "blocked": {
			const reason = assessment.problems.map((p) => `${p.where}: ${p.message}`).join("；");
			next =
				assessment.releaseQueuePrs !== undefined && assessment.releaseQueuePrs.length > 0
					? { kind: "releasing_queue_transaction", prs: assessment.releaseQueuePrs, reason }
					: { kind: "blocked", reason };
			break;
		}
		case "ready_to_land":
			next =
				rec.unpublished === undefined
					? { kind: "landing", treePrs: assessment.treePrs.map((t) => refKey(t.pr)) }
					: { kind: "blocked", reason: rec.unpublished };
			break;
	}

	const completed = completedTransitSteps(assessment.kind);
	const evidenceStep = next;
	if ((next.kind === "replaying_evidence" || next.kind === "collecting_evidence") && !environmentAt(rec, openPrHeads).ready) {
		next = { kind: "preparing_environment", target: next.target };
	}

	if (isTransitAction(next)) {
		const runs = runsAt(rec.runs, stageMark(next, openPrHeads));
		if (runs >= policy.maxRunsWithoutProgress) {
			capped ??= { kind: "blocked", reason: noProgressReason(next.kind, runs, openPrHeads, rec.lastError) };
		}
	}
	const progress = trackStep(rec, rejection === null ? next : evidenceStep, completed, rejection);
	next = gateStep<TransitStage>(rec, progress, next, capped);

	const changed = !sameJson(rec.stage, next);
	const queued = next.kind === "waiting_merge_queue";
	return {
		...rec,
		stage: next,
		ciFixCycles,
		lastFailedHead,
		conflictFixCycles,
		conflictHeadsByPr,
		evidenceReviewCycles,
		lastEvidenceFailVerdict,
		openPrHeads,
		stuck: progress.stuck,
		attempt: progress.attempt,
		runs: rec.runs,
		lastError: queued ? null : rec.lastError,
		revision: changed ? rec.revision + 1 : rec.revision,
		updatedAt: changed ? now : rec.updatedAt,
	};
}

type TargetUpdate = {
	readonly item: (item: ItemRecord) => ItemRecord;
	readonly transit: (rec: TransitRecord) => TransitRecord;
};

function updateTarget(state: AgendaState, targetKey: string, update: TargetUpdate): AgendaState {
	const item = state.items[targetKey];
	if (item !== undefined) return { ...state, items: { ...state.items, [targetKey]: update.item(item) } };
	if (state.transit.key === targetKey) return { ...state, transit: update.transit(state.transit) };
	return state;
}

export function seatConversation(seat: ActiveSeat, sessionId: string | null = seat.sessionId): SeatConversation | null {
	if (sessionId === null || seat.takeover === true || harnessOf(seat.harness).seatFolder !== "kept") return null;
	return { harness: seat.harness, sessionId, repo: seat.repo, folder: seat.folder, worktree: seat.worktree };
}

function recordConversation(state: AgendaState, targetKey: string, role: SeatRole, conversation: SeatConversation | null): AgendaState {
	if (conversation === null) return state;
	if (targetKey === state.lead.key) {
		return { ...state, lead: { ...state.lead, conversations: { ...state.lead.conversations, [role]: conversation } } };
	}
	return updateTarget(state, targetKey, {
		item: (i) => ({ ...i, conversations: { ...i.conversations, [role]: conversation } }),
		transit: (t) => ({ ...t, conversations: { ...t.conversations, [role]: conversation } }),
	});
}

export function withActiveSeats(state: AgendaState, seats: ReadonlyMap<string, ActiveSeat>, now: Millis): AgendaState {
	let next: AgendaState = { ...state, activeSeats: Object.fromEntries(seats), updatedAt: now };
	for (const seat of seats.values()) next = recordConversation(next, seat.targetKey, seat.role, seatConversation(seat));
	return next;
}

function recordRun(state: AgendaState, targetKey: string, mark: string, note: string | null, now: Millis): AgendaState {
	return updateTarget(state, targetKey, {
		item: (i) => ({ ...i, runs: bumpRuns(i.runs, mark), lastError: note, updatedAt: now }),
		transit: (t) => ({ ...t, runs: bumpRuns(t.runs, mark), lastError: note, updatedAt: now }),
	});
}

function recordStuck(state: AgendaState, targetKey: string, role: SeatRole, reason: string): AgendaState {
	return updateTarget(state, targetKey, {
		item: (i) => ({ ...i, stuck: addStuck(i.stuck, role, reason), attempt: null }),
		transit: (t) => ({ ...t, stuck: addStuck(t.stuck, role, reason), attempt: null }),
	});
}

function stuckOf(state: AgendaState, targetKey: string): StuckSteps {
	return (state.items[targetKey] ?? state.transit).stuck;
}

function blockFailedTakeover(state: AgendaState, targetKey: string, role: SeatRole, reason: string, now: Millis): AgendaState {
	const stuck = stuckOf(state, targetKey);
	return stuckCount(stuck, role) > STUCK_BEFORE_TAKEOVER ? blockTarget(state, targetKey, takeoverFailed(stuck, role, reason), now) : state;
}

export type Problem = { readonly targetKey: string; readonly reason: string };

export function openProblems(state: AgendaState): readonly Problem[] {
	const out: Problem[] = [];
	const { key, stage, unpublished } = state.transit;
	if (state.graphErrors.length > 0 && stage.kind !== "done") {
		out.push({ targetKey: graphKey(state.rootKey), reason: state.graphErrors.join("；") });
	}
	for (const item of Object.values(state.items)) {
		if (item.stage.kind === "blocked") out.push({ targetKey: item.key, reason: item.stage.reason });
	}
	if (stage.kind === "blocked") out.push({ targetKey: key, reason: stage.reason });
	else if (stage.kind === "done" && unpublished !== undefined) out.push({ targetKey: key, reason: unpublished });
	return out;
}

const LEAD_BACKOFF_BASE_MS = 60_000;
const LEAD_BACKOFF_MAX_MS = 1_800_000;
const LEAD_DECISIONS_KEPT = 40;

function leadRoundMark(state: AgendaState, problems: readonly Problem[]): string {
	const heads = Object.values(state.items).map((item) => `${item.key}@${isSettled(item) ? "settled" : (item.prHead ?? "-")}`);
	return [heads.join(","), state.transit.openPrHeads ?? "-", problems.map((p) => p.targetKey).join(",")].join("|");
}

function endLeadRound(state: AgendaState, mark: string, error: string | null, now: Millis): AgendaState {
	const rounds = state.lead.roundMark === mark ? state.lead.rounds + 1 : 1;
	return {
		...state,
		lead: {
			...state.lead,
			revision: state.lead.revision + 1,
			rounds,
			roundMark: mark,
			retryAt: rounds < 2 ? null : now + Math.min(LEAD_BACKOFF_MAX_MS, LEAD_BACKOFF_BASE_MS * 2 ** (rounds - 2)),
			lastError: error,
		},
		updatedAt: now,
	};
}

export type LeadDirection = {
	readonly targetKey: string;
	readonly instruction: string;
	readonly waitingOn: readonly string[] | null;
	readonly acceptedWaits?: readonly string[] | null;
	readonly supersededWaits?: readonly string[] | null;
};

export function applyDirection(state: AgendaState, direction: LeadDirection, now: Millis): AgendaState {
	const { targetKey, instruction, waitingOn } = direction;
	const acceptedKeys = direction.acceptedWaits ?? waitingOn;
	const problem = openProblems(state).find((p) => p.targetKey === targetKey)?.reason ?? "";
	const lead: LeadRecord = {
		...state.lead,
		decisions: [...state.lead.decisions, { at: now, targetKey, problem, instruction }].slice(-LEAD_DECISIONS_KEPT),
		acceptedWaits: acceptedKeys === null ? state.lead.acceptedWaits : mergeWaitingOn(state.lead.acceptedWaits, acceptedKeys),
	};
	const decided: AgendaState = { ...state, lead, updatedAt: now };
	if (targetKey === graphKey(state.rootKey)) return { ...decided, graphErrors: [] };
	if (waitingOn !== null) {
		const supersededLower = new Set((direction.supersededWaits ?? []).map((k) => k.toLowerCase()));
		const baseWaitingOn =
			supersededLower.size === 0 ? state.waitingOn : state.waitingOn.filter((k) => !supersededLower.has(k.toLowerCase()));
		const stage = { kind: "waiting_external_deps" as const, waitingOn, reason: instruction };
		return updateTarget({ ...decided, waitingOn: mergeWaitingOn(baseWaitingOn, waitingOn) }, targetKey, {
			item: (i) => ({ ...resetItem(i, now), stage, guidance: instruction, revision: i.revision + 1 }),
			transit: (t) => ({ ...resetTransit(t, now), stage, guidance: instruction, revision: t.revision + 1 }),
		});
	}
	return updateTarget(decided, targetKey, {
		item: (i) => ({ ...resetItem(i, now), guidance: instruction, revision: i.revision + 1 }),
		transit: ({ unpublished: _, ...t }) =>
			t.stage.kind === "done" ? t : { ...resetTransit(t, now), guidance: instruction, revision: t.revision + 1 },
	});
}

export function blockTarget(state: AgendaState, targetKey: string, reason: string, now: Millis): AgendaState {
	return updateTarget(state, targetKey, {
		item: (i) => ({ ...i, stage: { kind: "blocked", reason }, lastError: reason, revision: i.revision + 1, updatedAt: now }),
		transit: (t) => ({ ...t, stage: { kind: "blocked", reason }, lastError: reason, revision: t.revision + 1, updatedAt: now }),
	});
}

export function markUnpublished(state: AgendaState, targetKey: string, reason: string | null): AgendaState {
	const mark = <R extends ItemRecord | TransitRecord>({ unpublished: _, ...rest }: R) =>
		reason === null ? rest : { ...rest, unpublished: reason };
	return updateTarget(state, targetKey, { item: (i) => mark(i), transit: (t) => mark(t) });
}

function blockUnpublished(state: AgendaState, targetKey: string, reason: string, now: Millis): AgendaState {
	return markUnpublished(blockTarget(state, targetKey, reason, now), targetKey, reason);
}

export type UnpublishedFolder = { readonly targetKey: string; readonly folder: string; readonly reason: string };

export function continuesIn(state: AgendaState, targetKey: string, folder: string): boolean {
	const target = state.items[targetKey] ?? state.transit;
	return [target.conversations.deliver, target.conversations.conflict_fix].some((conversation) => conversation?.folder === folder);
}

export function applyUnpublishedFolders(
	state: AgendaState,
	left: readonly UnpublishedFolder[],
	now: Millis,
): { readonly state: AgendaState; readonly blocked: readonly UnpublishedFolder[] } {
	const retried = (key: string): boolean => {
		const target = state.items[key] ?? state.transit;
		return target.unpublished !== undefined && target.stage.kind !== "blocked";
	};
	const blocked = left.filter(({ targetKey, folder }) => !(retried(targetKey) && continuesIn(state, targetKey, folder)));
	let next = state;
	for (const key of [...Object.keys(state.items), state.transit.key]) {
		if (!left.some(({ targetKey }) => targetKey === key)) next = markUnpublished(next, key, null);
	}
	for (const { targetKey, reason } of blocked) next = blockUnpublished(next, targetKey, reason, now);
	return { state: next, blocked };
}

function mergeWaitingOn(a: readonly string[], b: readonly string[]): readonly string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const key of [...a, ...b]) {
		if (key === "" || seen.has(key)) continue;
		seen.add(key);
		out.push(key);
	}
	return out;
}

function withoutActiveSeat(activeSeats: Readonly<Record<string, ActiveSeat>>, seatId: string): Readonly<Record<string, ActiveSeat>> {
	if (!(seatId in activeSeats)) return activeSeats;
	const next: Record<string, ActiveSeat> = {};
	for (const [k, v] of Object.entries(activeSeats)) {
		if (k !== seatId) next[k] = v;
	}
	return next;
}

function applySeatResult(state: AgendaState, result: Extract<EffectResult, { readonly kind: "seat_finished" }>, now: Millis): AgendaState {
	const seat = result.result;
	if (result.targetKey === state.lead.key) {
		const spoken = recordConversation(state, result.targetKey, result.role, result.conversation);
		if (seat.kind === "aborted") return { ...spoken, updatedAt: now };
		return endLeadRound(spoken, result.mark, "reason" in seat ? seat.reason : null, now);
	}
	const recorded = recordConversation({ ...state, updatedAt: now }, result.targetKey, result.role, result.conversation);
	const publishes = result.role === "deliver" || result.role === "conflict_fix";
	const base = publishes ? markUnpublished(recorded, result.targetKey, null) : recorded;
	switch (seat.kind) {
		case "handed_off": {
			const nextBase: AgendaState =
				seat.filedUpstream !== undefined && seat.filedUpstream.length > 0
					? { ...base, waitingOn: mergeWaitingOn(base.waitingOn, seat.filedUpstream) }
					: base;
			return updateTarget(recordRun(nextBase, result.targetKey, result.mark, null, now), result.targetKey, {
				item: (i) => ({ ...i, prRef: seat.submittedPr ?? i.prRef, attempt: stepOf(i.stage) }),
				transit: (t) => (result.role === "env_prep" ? environmentPrepared(t, result.mark) : { ...t, attempt: stepOf(t.stage) }),
			});
		}
		case "environment_rejected": {
			const reason = `采集者退回测试环境：${seat.reason}`;
			const rejected = updateTarget(recordRun(base, result.targetKey, result.mark, reason, now), result.targetKey, {
				item: (i) => i,
				transit: (t) => (t.environment === undefined ? t : { ...t, environment: { ...t.environment, ready: false } }),
			});
			return blockFailedTakeover(recordStuck(rejected, result.targetKey, "env_prep", reason), result.targetKey, "env_prep", reason, now);
		}
		case "waiting_external_deps": {
			const waitingOn = mergeWaitingOn([], seat.waitingOn);
			const stage = { kind: "waiting_external_deps" as const, waitingOn, reason: seat.reason };
			return updateTarget(
				{
					...base,
					waitingOn: mergeWaitingOn(base.waitingOn, waitingOn),
					activeSeats: withoutActiveSeat(base.activeSeats, result.seatId),
				},
				result.targetKey,
				{
					item: (i) => ({
						...i,
						stage,
						lastError: null,
						revision: i.revision + 1,
						updatedAt: now,
					}),
					transit: (t) => ({
						...t,
						stage,
						lastError: null,
						revision: t.revision + 1,
						updatedAt: now,
					}),
				},
			);
		}
		case "escalated": {
			const reason = `席位升级：${seat.reason}`;
			const counted = recordStuck(base, result.targetKey, result.role, reason);
			const count = stuckCount(stuckOf(counted, result.targetKey), result.role);
			if (count < STUCK_BEFORE_TAKEOVER) return blockTarget(counted, result.targetKey, reason, now);
			if (count > STUCK_BEFORE_TAKEOVER) return blockFailedTakeover(counted, result.targetKey, result.role, reason, now);
			return updateTarget(counted, result.targetKey, {
				item: (i) => ({ ...i, lastError: reason, revision: i.revision + 1, updatedAt: now }),
				transit: (t) => ({ ...t, lastError: reason, revision: t.revision + 1, updatedAt: now }),
			});
		}
		case "unpublished":
			return blockUnpublished(recordStuck(base, result.targetKey, result.role, seat.reason), result.targetKey, seat.reason, now);
		case "aborted":
			return updateTarget(base, result.targetKey, {
				item: (i) => ({ ...i, lastError: seat.reason === "" ? i.lastError : seat.reason }),
				transit: (t) => ({ ...t, lastError: seat.reason === "" ? t.lastError : seat.reason }),
			});
	}
}

function launchFailed(
	state: AgendaState,
	{ targetKey, role, mark, error }: Extract<EffectResult, { readonly kind: "launch_failed" }>,
	now: Millis,
): AgendaState {
	const reason = `席位启动失败：${error}`;
	const counted = recordStuck(recordRun(state, targetKey, mark, reason, now), targetKey, role, reason);
	return { ...blockFailedTakeover(counted, targetKey, role, reason, now), updatedAt: now };
}

export function applyResult(state: AgendaState, result: EffectResult, now: Millis): AgendaState {
	switch (result.kind) {
		case "seat_finished":
			return applySeatResult(state, result, now);
		case "launch_failed":
			if (result.targetKey === state.lead.key) return endLeadRound(state, result.mark, `席位启动失败：${result.error}`, now);
			return launchFailed(state, result, now);
		case "action_finished":
			return { ...recordRun(state, result.targetKey, result.mark, result.note, now), updatedAt: now };
		case "action_blocked":
			return { ...blockTarget(state, result.targetKey, result.reason, now), updatedAt: now };
	}
}

export function parkAgendaForExternalDeps(state: AgendaState, waitingOn: readonly string[], reason: string, now: Millis): AgendaState {
	const merged = mergeWaitingOn(state.waitingOn, waitingOn);
	const waitStage = { kind: "waiting_external_deps" as const, waitingOn: merged, reason };
	const items: Record<string, ItemRecord> = {};
	for (const item of Object.values(state.items)) {
		if (isSettled(item)) {
			items[item.key] = item;
			continue;
		}
		items[item.key] = withItemStage(item, waitStage, now);
	}
	const transit = state.transit.stage.kind === "done" ? state.transit : withTransitStage(state.transit, waitStage, now);
	return {
		...state,
		status: "waiting_external_deps",
		pausedAt: null,
		pausedForResource: null,
		waitingOn: merged,
		items,
		transit,
		activeSeats: {},
		updatedAt: now,
	};
}

export function healResolvedExternalWaits(state: AgendaState, closedExternalKeys: ReadonlySet<string>, now: Millis): AgendaState {
	if (closedExternalKeys.size === 0) return state;
	const closedLower = new Set<string>([...closedExternalKeys].map((k) => k.toLowerCase()));
	const isOpen = (key: string): boolean => !closedLower.has(key.toLowerCase());
	let changed = false;

	const nextWaitingOn = state.waitingOn.filter(isOpen);
	if (nextWaitingOn.length !== state.waitingOn.length) changed = true;

	const items: Record<string, ItemRecord> = {};
	for (const item of Object.values(state.items)) {
		if (item.stage.kind !== "waiting_external_deps") {
			items[item.key] = item;
			continue;
		}
		const remaining = item.stage.waitingOn.filter(isOpen);
		if (remaining.length === 0) {
			changed = true;
			items[item.key] = {
				...item,
				stage: { kind: "pending_deps", waitingOn: [] },
				runs: null,
				lastError: null,
				revision: item.revision + 1,
				updatedAt: now,
			};
		} else if (remaining.length !== item.stage.waitingOn.length) {
			changed = true;
			items[item.key] = {
				...item,
				stage: { ...item.stage, waitingOn: remaining },
				revision: item.revision + 1,
				updatedAt: now,
			};
		} else {
			items[item.key] = item;
		}
	}

	let transit = state.transit;
	if (transit.stage.kind === "waiting_external_deps") {
		const remaining = transit.stage.waitingOn.filter(isOpen);
		if (remaining.length === 0) {
			changed = true;
			const unmerged = Object.values(items)
				.filter((i) => !isSettled(i))
				.map((i) => i.key);
			transit = {
				...transit,
				stage: { kind: "waiting_items", unmerged },
				runs: null,
				lastError: null,
				revision: transit.revision + 1,
				updatedAt: now,
			};
		} else if (remaining.length !== transit.stage.waitingOn.length) {
			changed = true;
			transit = {
				...transit,
				stage: { ...transit.stage, waitingOn: remaining },
				revision: transit.revision + 1,
				updatedAt: now,
			};
		}
	}

	if (!changed) return state;
	return {
		...state,
		waitingOn: nextWaitingOn,
		items,
		transit,
		updatedAt: now,
	};
}

export function clearAgendaExternalWait(state: AgendaState, now: Millis): AgendaState {
	const items: Record<string, ItemRecord> = {};
	for (const item of Object.values(state.items)) {
		if (item.stage.kind !== "waiting_external_deps") {
			items[item.key] = item;
			continue;
		}
		const nextStage: ItemStage = { kind: "pending_deps", waitingOn: [] };
		items[item.key] = {
			...item,
			stage: nextStage,
			runs: null,
			lastError: null,
			revision: sameJson(item.stage, nextStage) ? item.revision : item.revision + 1,
			updatedAt: now,
		};
	}
	const unmerged = Object.values(items)
		.filter((i) => !isSettled(i))
		.map((i) => i.key);
	const waiting = state.transit.stage.kind === "waiting_external_deps";
	const nextTransitStage: TransitStage = waiting ? { kind: "waiting_items", unmerged } : state.transit.stage;
	const transit: TransitRecord = waiting
		? {
				...state.transit,
				stage: nextTransitStage,
				runs: null,
				lastError: null,
				revision: sameJson(state.transit.stage, nextTransitStage) ? state.transit.revision : state.transit.revision + 1,
				updatedAt: now,
			}
		: state.transit;
	return {
		...state,
		status: "running",
		pausedAt: null,
		pausedForResource: null,
		waitingOn: [],
		items,
		transit,
		updatedAt: now,
	};
}

function resetItem(item: ItemRecord, now: Millis): ItemRecord {
	const stuck = item.stage.kind === "blocked" || item.stage.kind === "waiting_external_deps";
	return {
		...item,
		stage: stuck ? { kind: "pending_deps", waitingOn: [] } : item.stage,
		reviewCycles: 0,
		lastFailVerdict: null,
		attempt: null,
		runs: null,
		lastError: null,
		updatedAt: now,
	};
}

function resetTransit({ environment: _, ...transit }: TransitRecord, now: Millis): TransitRecord {
	const stuck = transit.stage.kind === "blocked" || transit.stage.kind === "waiting_external_deps";
	return {
		...transit,
		stage: stuck ? { kind: "waiting_items", unmerged: [] } : transit.stage,
		ciFixCycles: 0,
		lastFailedHead: null,
		conflictFixCycles: 0,
		conflictHeadsByPr: {},
		openPrHeads: null,
		acceptanceCycles: 0,
		evidenceReviewCycles: 0,
		lastEvidenceFailVerdict: null,
		dynamicFindings: 0,
		dynamicFindingsByRepo: {},
		upstreamIssuesFiled: 0,
		resourceHeldSince: null,
		heldResources: [],
		attempt: null,
		runs: null,
		lastError: null,
		updatedAt: now,
	};
}

export function retryAgenda(state: AgendaState, now: Millis): AgendaState {
	return {
		...state,
		status: "running",
		pausedAt: null,
		pausedForResource: null,
		waitingOn: [],
		items: Object.fromEntries(Object.entries(state.items).map(([key, item]) => [key, { ...resetItem(item, now), stuck: {} }])),
		transit: { ...resetTransit(state.transit, now), stuck: {} },
		lead: { ...state.lead, rounds: 0, roundMark: null, retryAt: null, lastError: null, acceptedWaits: [] },
		updatedAt: now,
	};
}

export function planEffects(
	state: AgendaState,
	graph: TallyGraph,
	policy: ConductorPolicy,
	inflight: InflightEffects,
): readonly ConductorEffect[] {
	const effects: ConductorEffect[] = [];
	const executor = (record: ItemRecord | TransitRecord, role: SeatRole): { readonly takeover?: true } =>
		leadTakesOver(record, role) ? { takeover: true } : {};
	const problems = openProblems(state);
	if (problems.length > 0 && state.lead.retryAt === null && !inflight.has(state.lead.key)) {
		effects.push({
			kind: "launch_seat",
			targetKey: state.lead.key,
			role: "lead",
			revision: state.lead.revision,
			reason: problems.map((p) => `${p.targetKey}：${p.reason}`).join("\n"),
			mark: leadRoundMark(state, problems),
		});
	}
	if (state.graphErrors.length > 0) return effects;
	const nodes = new Map(graph.nodes.map((n) => [n.key, n]));
	const busy = new Set(inflight.keys());
	const kinds = [...inflight.values()];
	const seatsInUse = kinds.filter((k) => k === "launch_seat").length - (inflight.has(state.lead.key) ? 1 : 0);
	let landBusy = kinds.some((k) => k === "land_pr" || k === "land_transit");
	let seatSlots = Math.max(0, policy.maxConcurrentSeats - seatsInUse);

	for (const item of Object.values(state.items)) {
		const spec = nodes.get(item.key);
		if (spec === undefined || busy.has(item.key) || item.prRef === null || item.stage.kind !== "landing" || landBusy) continue;
		landBusy = true;
		effects.push({
			kind: "land_pr",
			targetKey: item.key,
			prRef: item.prRef,
			issueRef: spec.ref,
			mark: stageMark(item.stage, item.prHead),
		});
	}

	const transit = state.transit;
	const transitIdle = !busy.has(transit.key);
	const transitHead = transit.openPrHeads ?? null;
	if (transitIdle) {
		const mark = stageMark(transit.stage, transitHead);
		switch (transit.stage.kind) {
			case "opening_transit_prs":
				effects.push({
					kind: "open_transit_prs",
					targetKey: transit.key,
					rootRef: graph.root,
					repos: transit.stage.missingRepos,
					mark,
				});
				break;
			case "syncing_transit_prs":
				effects.push({
					kind: "sync_transit_prs",
					targetKey: transit.key,
					rootRef: graph.root,
					prs: transit.stage.prs,
					mark,
				});
				break;
			case "beginning_queue_transaction":
				effects.push({
					kind: "begin_queue_transaction",
					targetKey: transit.key,
					prs: transit.stage.prs,
					mark,
				});
				break;
			case "releasing_queue_transaction":
				effects.push({
					kind: "release_queue_transaction",
					targetKey: transit.key,
					prs: transit.stage.prs,
					mark,
				});
				break;
			case "replaying_evidence": {
				const ref = parseRef(transit.stage.target);
				if (ref !== null) effects.push({ kind: "replay_evidence", targetKey: transit.key, ref, mark });
				break;
			}
			case "publishing_evidence": {
				const ref = parseRef(transit.stage.target);
				if (ref !== null) effects.push({ kind: "publish_evidence", targetKey: transit.key, ref, mark });
				break;
			}
			case "landing":
				if (!landBusy && seatsInUse === 0) {
					landBusy = true;
					effects.push({ kind: "land_transit", targetKey: transit.key, rootRef: graph.root, mark });
				}
				break;
			case "waiting_items":
			case "waiting_ci":
			case "waiting_merge_queue":
			case "waiting_external_deps":
			case "resolving_conflicts":
			case "fixing_ci":
			case "preparing_environment":
			case "collecting_evidence":
			case "reviewing_evidence":
			case "done":
			case "blocked":
				break;
		}
	}

	for (const item of Object.values(state.items)) {
		if (seatSlots <= 0) break;
		if (busy.has(item.key) || !nodes.has(item.key)) continue;
		const mark = stageMark(item.stage, item.prHead);
		switch (item.stage.kind) {
			case "implementing":
				effects.push({
					kind: "launch_seat",
					targetKey: item.key,
					role: "deliver",
					revision: item.revision,
					reason: item.stage.reason,
					mark,
					...executor(item, "deliver"),
				});
				seatSlots -= 1;
				break;
			case "publishing":
				effects.push({
					kind: "launch_seat",
					targetKey: item.key,
					role: "deliver",
					revision: item.revision,
					reason: item.stage.reasons.join("；"),
					mark,
					...executor(item, "deliver"),
				});
				seatSlots -= 1;
				break;
			case "reviewing":
				effects.push({
					kind: "launch_seat",
					targetKey: item.key,
					role: "review",
					revision: item.revision,
					reason: `${item.stage.mode} review (cycle ${item.stage.cycle})`,
					mark,
					...executor(item, "review"),
				});
				seatSlots -= 1;
				break;
			case "pending_deps":
			case "waiting_mergeable":
			case "waiting_external_deps":
			case "landing":
			case "merged_to_transit":
			case "done":
			case "blocked":
				break;
		}
	}

	if (seatSlots > 0 && transitIdle) {
		const mark = stageMark(transit.stage, transitHead);
		switch (transit.stage.kind) {
			case "resolving_conflicts":
				effects.push({
					kind: "launch_seat",
					targetKey: transit.key,
					role: "conflict_fix",
					revision: transit.revision,
					reason: `中转 PR ${refKey(transit.stage.pr)} 与 ${transit.stage.baseBranch} 存在合并冲突（剩余 ${transit.stage.remainingCount} 个冲突 PR）：${transit.stage.detail}`,
					mark,
					...executor(transit, "conflict_fix"),
				});
				break;
			case "fixing_ci":
				effects.push({
					kind: "launch_seat",
					targetKey: transit.key,
					role: "ci_fix",
					revision: transit.revision,
					reason: `CI 失败（${transit.stage.head}）：${transit.stage.failedChecks.join(", ")}`,
					mark,
					...executor(transit, "ci_fix"),
				});
				break;
			case "preparing_environment":
				effects.push({
					kind: "launch_seat",
					targetKey: transit.key,
					role: "env_prep",
					revision: transit.revision,
					reason: `为 ${transit.stage.target} 采证前疏通测试环境`,
					mark,
					...executor(transit, "env_prep"),
				});
				break;
			case "collecting_evidence":
				effects.push({
					kind: "launch_seat",
					targetKey: transit.key,
					role: "acceptance",
					revision: transit.revision,
					reason: transit.stage.reasons.join("；"),
					mark,
					...executor(transit, "acceptance"),
				});
				break;
			case "reviewing_evidence":
				effects.push({
					kind: "launch_seat",
					targetKey: transit.key,
					role: "review",
					revision: transit.revision,
					reason: `evidence review (cycle ${transit.stage.cycle})：${transit.stage.packUrl}`,
					mark,
					...executor(transit, "review"),
				});
				break;
			case "waiting_items":
			case "opening_transit_prs":
			case "syncing_transit_prs":
			case "beginning_queue_transaction":
			case "releasing_queue_transaction":
			case "waiting_ci":
			case "waiting_merge_queue":
			case "waiting_external_deps":
			case "replaying_evidence":
			case "publishing_evidence":
			case "landing":
			case "done":
			case "blocked":
				break;
		}
	}

	return effects;
}

export function deriveAgendaStatus(
	state: AgendaState,
	graph: TallyGraph,
	policy: ConductorPolicy,
	inflight: InflightEffects,
): AgendaStatus | "idle" {
	if (state.status === "stopped" || state.status === "paused") return state.status;
	if (openProblems(state).length > 0) return "running";
	if (Object.values(state.items).every(isSettled) && state.transit.stage.kind === "done") return "completed";
	if (inflight.size > 0 || Object.keys(state.activeSeats).length > 0) return "running";
	if (planEffects(state, graph, policy, inflight).length > 0) return "running";
	const waiting =
		Object.values(state.items).some((i) => i.stage.kind === "waiting_mergeable") ||
		state.transit.stage.kind === "waiting_ci" ||
		state.transit.stage.kind === "waiting_merge_queue";
	if (waiting) return "running";
	const waitingExternal =
		state.waitingOn.length > 0 ||
		Object.values(state.items).some((i) => i.stage.kind === "waiting_external_deps") ||
		state.transit.stage.kind === "waiting_external_deps";
	return waitingExternal ? "waiting_external_deps" : "idle";
}

export function lastProgressAt(state: AgendaState): Millis {
	let latest = state.createdAt;
	for (const item of Object.values(state.items)) {
		if (item.updatedAt > latest) latest = item.updatedAt;
	}
	if (state.transit.updatedAt > latest) latest = state.transit.updatedAt;
	for (const seat of Object.values(state.activeSeats)) {
		if (seat.startedAt > latest) latest = seat.startedAt;
	}
	return latest;
}

export function resumeWaitTimestamps(state: AgendaState, now: Millis): AgendaState {
	const items: Record<string, ItemRecord> = {};
	for (const item of Object.values(state.items)) {
		items[item.key] = item.stage.kind === "waiting_mergeable" ? { ...item, updatedAt: now } : item;
	}
	const transitWaiting = state.transit.stage.kind === "waiting_ci" || state.transit.stage.kind === "waiting_merge_queue";
	return {
		...state,
		items,
		transit: transitWaiting ? { ...state.transit, updatedAt: now } : state.transit,
	};
}

export type WaitStallInfo = {
	readonly targetKey: string;
	readonly stage: "waiting_merge_queue" | "waiting_ci" | "waiting_mergeable";
	readonly prs: readonly string[];
	readonly reasons: readonly string[];
	readonly lastProgressAt: Millis;
	readonly stalledSeconds: number;
	readonly thresholdSeconds: number;
	readonly reason: string;
};

const LEADING_PR_REF = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+)\b/;

export function detectWaitStall(
	state: AgendaState,
	graph: TallyGraph,
	policy: ConductorPolicy,
	inflight: InflightEffects,
	now: Millis,
): WaitStallInfo | null {
	if (state.status === "stopped" || state.status === "paused" || state.status === "waiting_external_deps") return null;
	if (state.graphErrors.length > 0) return null;
	if (inflight.size > 0 || Object.keys(state.activeSeats).length > 0) return null;
	if (planEffects(state, graph, policy, inflight).length > 0) return null;

	let targetKey: string;
	let stage: WaitStallInfo["stage"];
	let prs: readonly string[];
	let reasons: readonly string[];

	if (state.transit.stage.kind === "waiting_merge_queue") {
		targetKey = state.transit.key;
		stage = "waiting_merge_queue";
		prs = state.transit.stage.prs;
		reasons = state.transit.stage.prs;
	} else if (state.transit.stage.kind === "waiting_ci") {
		targetKey = state.transit.key;
		stage = "waiting_ci";
		reasons = state.transit.stage.reasons;
		prs = [
			...new Set(
				reasons.flatMap((r) => {
					const m = LEADING_PR_REF.exec(r);
					return m?.[1] !== undefined ? [m[1]] : [];
				}),
			),
		];
	} else {
		const waitingItems = Object.values(state.items).filter((i) => i.stage.kind === "waiting_mergeable");
		if (waitingItems.length === 0) return null;
		targetKey = waitingItems[0]!.key;
		stage = "waiting_mergeable";
		prs = waitingItems.map((i) => (i.stage.kind === "waiting_mergeable" ? i.stage.prKey : i.key));
		reasons = prs.map((p) => `${p} mergeable=UNKNOWN`);
	}

	const progressAt = lastProgressAt(state);
	const stalledMs = Math.max(0, now - progressAt);
	const thresholdSeconds = stage === "waiting_merge_queue" ? (policy.queueWaitStallTimeoutSeconds ?? 7200) : policy.waitStallTimeoutSeconds;
	const thresholdMs = thresholdSeconds * 1000;
	if (stalledMs < thresholdMs) return null;

	const stalledSeconds = Math.floor(stalledMs / 1000);
	const detail = reasons.length > 0 ? reasons.join("；") : prs.join(", ");
	const reason = `等待态 ${stage} 无进展已达 ${stalledSeconds}s（阈值 ${thresholdSeconds}s）${detail === "" ? "" : `：${detail}`}`;
	return {
		targetKey,
		stage,
		prs,
		reasons,
		lastProgressAt: progressAt,
		stalledSeconds,
		thresholdSeconds,
		reason,
	};
}

export function escalateWaitStall(state: AgendaState, stall: WaitStallInfo, now: Millis): AgendaState {
	if (stall.targetKey === state.transit.key) return { ...blockTarget(state, stall.targetKey, stall.reason, now), updatedAt: now };
	const items: Record<string, ItemRecord> = {};
	for (const item of Object.values(state.items)) {
		items[item.key] =
			item.stage.kind === "waiting_mergeable"
				? {
						...item,
						stage: { kind: "blocked", reason: stall.reason },
						lastError: stall.reason,
						revision: item.revision + 1,
						updatedAt: now,
					}
				: item;
	}
	return { ...state, items, updatedAt: now };
}
