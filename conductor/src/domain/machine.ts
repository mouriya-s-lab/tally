import {
	type IntegrationAssessment,
	type ItemAssessment,
	refKey,
	type TallyGraph,
	type TallyNodeSpec,
	type TreeClosureAssessment,
} from "../../../skills/gh-contract/src/contract/index.ts";
import type {
	AgendaState,
	AgendaStatus,
	ClosureRecord,
	ClosureStage,
	ConductorEffect,
	ConductorPolicy,
	EffectResult,
	IntegrationRecord,
	IntegrationStage,
	ItemRecord,
	ItemStage,
	Millis,
	RunMark,
} from "./types.ts";

export type InflightEffects = ReadonlyMap<string, ConductorEffect["kind"]>;

export function stageMark(stage: ItemStage | IntegrationStage | ClosureStage, head: string | null): string {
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
		ciFixCycles: 0,
		lastFailedHead: null,
		runs: null,
		lastError: null,
		lastSessionId: null,
		updatedAt: now,
	};
}

function newIntegration(key: string, now: Millis): IntegrationRecord {
	return {
		key,
		stage: { kind: "waiting_children", unmergedChildren: [] },
		revision: 1,
		runs: null,
		lastError: null,
		lastSessionId: null,
		updatedAt: now,
	};
}

export function itemNodes(graph: TallyGraph): readonly TallyNodeSpec[] {
	return graph.nodes.filter((n) => n.kind !== "integration");
}

export function initAgenda(agendaId: string, graph: TallyGraph, now: Millis): AgendaState {
	return syncGraph(
		{
			version: 2,
			agendaId,
			rootKey: graph.rootKey,
			status: "running",
			graphErrors: [],
			items: {},
			integration: null,
			closure: null,
			activeSeats: {},
			createdAt: now,
			updatedAt: now,
		},
		graph,
		now,
	);
}

export function syncGraph(state: AgendaState, graph: TallyGraph, now: Millis): AgendaState {
	const items: Record<string, ItemRecord> = {};
	for (const node of itemNodes(graph)) items[node.key] = state.items[node.key] ?? newItem(node.key, now);
	const integration =
		graph.integrationNode === null
			? null
			: state.integration !== null && state.integration.key === graph.integrationNode.key
				? state.integration
				: newIntegration(graph.integrationNode.key, now);
	return {
		...state,
		rootKey: graph.rootKey,
		graphErrors: graph.lintErrors,
		items,
		integration,
		closure: graph.isTree ? (state.closure ?? { stage: { kind: "waiting_items" }, runs: null, lastError: null, updatedAt: now }) : null,
	};
}

export function unsatisfiedDependencies(spec: TallyNodeSpec, items: Readonly<Record<string, ItemRecord>>): readonly string[] {
	const waiting: string[] = [];
	for (const dep of spec.dependsOn) {
		const key = refKey(dep);
		const target = items[key];
		if (target === undefined) continue;
		if (target.stage.kind !== "done" && target.stage.kind !== "merged_to_buffer") waiting.push(key);
	}
	return waiting;
}

function isItemAction(stage: ItemStage): boolean {
	switch (stage.kind) {
		case "implementing":
		case "publishing":
		case "replaying_evidence":
		case "collecting_evidence":
		case "publishing_evidence":
		case "reviewing":
		case "landing":
			return true;
		case "pending_deps":
		case "waiting_ci":
		case "merged_to_buffer":
		case "done":
		case "awaiting_human":
		case "blocked":
			return false;
	}
}

function noProgressReason(kind: string, runs: number, head: string | null, lastError: string | null): string {
	return `${kind} 已执行 ${runs} 次仍无进展（PR head ${head === null ? "无" : head.slice(0, 7)}）${lastError === null ? "" : `：${lastError}`}`;
}

function withItemStage(item: ItemRecord, stage: ItemStage, now: Millis): ItemRecord {
	return sameJson(item.stage, stage) ? item : { ...item, stage, revision: item.revision + 1, updatedAt: now };
}

export type ItemInput =
	{ readonly kind: "waiting"; readonly waitingOn: readonly string[] } | { readonly kind: "assessed"; readonly assessment: ItemAssessment };

export function reconcileItem(item: ItemRecord, input: ItemInput, policy: ConductorPolicy, now: Millis): ItemRecord {
	if (input.kind === "waiting") {
		return item.stage.kind === "blocked" ? item : withItemStage(item, { kind: "pending_deps", waitingOn: input.waitingOn }, now);
	}
	const assessment = input.assessment;
	if (assessment.kind === "closed") return withItemStage(item, { kind: "done" }, now);
	if (assessment.kind === "merged_to_buffer") {
		return withItemStage(item, { kind: "merged_to_buffer", mergeCommit: assessment.mergeCommit, prNumber: assessment.prNumber }, now);
	}
	if (item.stage.kind === "blocked") return item;

	const pr = assessment.pr;
	const head = pr?.headRefOid ?? null;
	let { reviewCycles, lastFailVerdict, ciFixCycles, lastFailedHead } = item;
	let next: ItemStage;
	switch (assessment.kind) {
		case "needs_implementation":
			next = { kind: "implementing", prKey: pr?.key ?? null, reason: assessment.reason };
			break;
		case "needs_publish":
			next = { kind: "publishing", prKey: assessment.pr.key, reasons: assessment.reasons };
			break;
		case "waiting_ci":
			next = { kind: "waiting_ci", prKey: assessment.pr.key, pendingChecks: assessment.pendingChecks };
			break;
		case "ci_failed":
			if (head !== lastFailedHead) {
				ciFixCycles += 1;
				lastFailedHead = head;
			}
			next =
				ciFixCycles > policy.maxCiFixCycles
					? {
							kind: "blocked",
							reason: `CI 在 ${ciFixCycles} 个不同提交上失败，超过上限 ${policy.maxCiFixCycles}：${assessment.failedChecks.join(", ")}`,
						}
					: { kind: "implementing", prKey: assessment.pr.key, reason: `CI 检查失败：${assessment.failedChecks.join(", ")}` };
			break;
		case "evidence_replayable": {
			const replay: ItemStage = { kind: "replaying_evidence", prKey: assessment.pr.key, runnableCount: assessment.runnableCount };
			next =
				policy.autoReplayEvidence && runsAt(item.runs, stageMark(replay, head)) < policy.maxReplayAttempts
					? replay
					: {
							kind: "collecting_evidence",
							prKey: assessment.pr.key,
							reasons: assessment.check.reasons,
							nextActions: assessment.check.nextActions,
						};
			break;
		}
		case "needs_evidence": {
			const ev = assessment.assessment;
			next =
				ev.kind === "incomplete"
					? { kind: "collecting_evidence", prKey: assessment.pr.key, reasons: ev.reasons, nextActions: ev.nextActions }
					: { kind: "collecting_evidence", prKey: assessment.pr.key, reasons: ev.check.reasons, nextActions: ev.check.nextActions };
			break;
		}
		case "needs_evidence_publish":
			next = policy.autoPublishEvidence
				? { kind: "publishing_evidence", prKey: assessment.pr.key, reason: assessment.reason }
				: {
						kind: "awaiting_human",
						reason: `PR ${assessment.pr.key} 证据齐全，等待人工发布证据包（autoPublishEvidence=false）：${assessment.reason}`,
					};
			break;
		case "needs_review":
			next = { kind: "reviewing", prKey: assessment.pr.key, mode: assessment.mode, cycle: reviewCycles + 1 };
			break;
		case "review_failed":
			if (assessment.review.verdictUrl !== lastFailVerdict) {
				reviewCycles += 1;
				lastFailVerdict = assessment.review.verdictUrl;
			}
			next =
				reviewCycles > policy.maxReviewCycles
					? {
							kind: "blocked",
							reason: `Review FAIL ${reviewCycles} 轮，超过上限 ${policy.maxReviewCycles}：${assessment.review.verdictText} (${assessment.review.verdictUrl})`,
						}
					: {
							kind: "implementing",
							prKey: assessment.pr.key,
							reason: `按 review 结论 ${assessment.review.verdictText} 修复问题：${assessment.review.verdictUrl}`,
						};
			break;
		case "ready_to_land":
			next = policy.autoLand
				? { kind: "landing", prKey: assessment.pr.key }
				: { kind: "awaiting_human", reason: `PR ${assessment.pr.key} 已就绪，等待人工落盘（autoLand=false）` };
			break;
	}

	if (isItemAction(next) && next.kind !== "replaying_evidence") {
		const runs = runsAt(item.runs, stageMark(next, head));
		if (runs >= policy.maxRunsWithoutProgress) {
			next = { kind: "blocked", reason: noProgressReason(next.kind, runs, head, item.lastError) };
		}
	}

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
		ciFixCycles,
		lastFailedHead,
		revision: changed ? item.revision + 1 : item.revision,
		updatedAt: changed ? now : item.updatedAt,
	};
}

function withIntegrationStage(rec: IntegrationRecord, stage: IntegrationStage, now: Millis): IntegrationRecord {
	return sameJson(rec.stage, stage) ? rec : { ...rec, stage, revision: rec.revision + 1, updatedAt: now };
}

export function reconcileIntegration(
	rec: IntegrationRecord,
	assessment: IntegrationAssessment,
	policy: ConductorPolicy,
	now: Millis,
): IntegrationRecord {
	if (assessment.kind === "closed") return withIntegrationStage(rec, { kind: "done" }, now);
	if (rec.stage.kind === "blocked") return rec;
	let next: IntegrationStage;
	switch (assessment.kind) {
		case "waiting_children":
			next = { kind: "waiting_children", unmergedChildren: assessment.unmergedChildren };
			break;
		case "evidence_replayable": {
			const replay: IntegrationStage = { kind: "replaying_evidence", runnableCount: assessment.runnableCount };
			next =
				policy.autoReplayEvidence && runsAt(rec.runs, stageMark(replay, null)) < policy.maxReplayAttempts
					? replay
					: { kind: "collecting_evidence", reasons: assessment.check.reasons, nextActions: assessment.check.nextActions };
			break;
		}
		case "needs_evidence":
			next = !assessment.check.complete
				? { kind: "collecting_evidence", reasons: assessment.reasons, nextActions: assessment.nextActions }
				: policy.autoPublishEvidence
					? { kind: "publishing_evidence" }
					: { kind: "awaiting_human", reason: "总体验收证据齐全，等待人工发布证据包（autoPublishEvidence=false）" };
			break;
		case "published":
			next = { kind: "published", packUrl: assessment.packUrl };
			break;
	}
	if (next.kind === "collecting_evidence" || next.kind === "publishing_evidence") {
		const runs = runsAt(rec.runs, stageMark(next, null));
		if (runs >= policy.maxRunsWithoutProgress) {
			next = { kind: "blocked", reason: noProgressReason(next.kind, runs, null, rec.lastError) };
		}
	}
	return withIntegrationStage(rec, next, now);
}

export function closureReady(state: AgendaState): boolean {
	const itemsDone = Object.values(state.items).every((i) => i.stage.kind === "done" || i.stage.kind === "merged_to_buffer");
	const integrationDone =
		state.integration === null || state.integration.stage.kind === "published" || state.integration.stage.kind === "done";
	return itemsDone && integrationDone;
}

function withClosureStage(rec: ClosureRecord, stage: ClosureStage, now: Millis): ClosureRecord {
	return sameJson(rec.stage, stage) ? rec : { ...rec, stage, updatedAt: now };
}

export function reconcileClosure(
	rec: ClosureRecord,
	assessment: TreeClosureAssessment | null,
	policy: ConductorPolicy,
	now: Millis,
): ClosureRecord {
	if (assessment?.kind === "closed") return withClosureStage(rec, { kind: "done" }, now);
	if (rec.stage.kind === "blocked") return rec;
	if (assessment === null) return withClosureStage(rec, { kind: "waiting_items" }, now);
	let next: ClosureStage;
	switch (assessment.kind) {
		case "needs_tree_prs":
			next = { kind: "opening_tree_prs", missingRepos: assessment.missingRepos };
			break;
		case "waiting":
			next = { kind: "waiting_tree_prs", reasons: assessment.reasons };
			break;
		case "blocked":
			next = { kind: "awaiting_human", reason: assessment.problems.map((p) => `${p.where}: ${p.message}`).join("；") };
			break;
		case "ready_to_land":
			next = policy.autoLand
				? { kind: "landing_tree", treePrs: assessment.treePrs.map((t) => refKey(t.pr)) }
				: { kind: "awaiting_human", reason: "树已满足落盘前提，等待人工落盘（autoLand=false）" };
			break;
	}
	if (next.kind === "opening_tree_prs" || next.kind === "landing_tree") {
		const runs = runsAt(rec.runs, stageMark(next, null));
		if (runs >= policy.maxRunsWithoutProgress) {
			next = { kind: "blocked", reason: noProgressReason(next.kind, runs, null, rec.lastError) };
		}
	}
	return withClosureStage(rec, next, now);
}

type TargetUpdate = {
	readonly item: (item: ItemRecord) => ItemRecord;
	readonly integration: (rec: IntegrationRecord) => IntegrationRecord;
	readonly closure: (rec: ClosureRecord) => ClosureRecord;
};

function updateTarget(state: AgendaState, targetKey: string, update: TargetUpdate): AgendaState {
	const item = state.items[targetKey];
	if (item !== undefined) return { ...state, items: { ...state.items, [targetKey]: update.item(item) } };
	if (state.integration !== null && state.integration.key === targetKey) {
		return { ...state, integration: update.integration(state.integration) };
	}
	if (state.closure !== null && targetKey === state.rootKey) return { ...state, closure: update.closure(state.closure) };
	return state;
}

function recordRun(state: AgendaState, targetKey: string, mark: string, note: string | null, now: Millis): AgendaState {
	return updateTarget(state, targetKey, {
		item: (i) => ({ ...i, runs: bumpRuns(i.runs, mark), lastError: note, updatedAt: now }),
		integration: (r) => ({ ...r, runs: bumpRuns(r.runs, mark), lastError: note, updatedAt: now }),
		closure: (c) => ({ ...c, runs: bumpRuns(c.runs, mark), lastError: note, updatedAt: now }),
	});
}

function blockTarget(state: AgendaState, targetKey: string, reason: string, now: Millis): AgendaState {
	return updateTarget(state, targetKey, {
		item: (i) => ({ ...i, stage: { kind: "blocked", reason }, lastError: reason, revision: i.revision + 1, updatedAt: now }),
		integration: (r) => ({ ...r, stage: { kind: "blocked", reason }, lastError: reason, revision: r.revision + 1, updatedAt: now }),
		closure: (c) => ({ ...c, stage: { kind: "blocked", reason }, lastError: reason, updatedAt: now }),
	});
}

function applySeatResult(state: AgendaState, result: Extract<EffectResult, { readonly kind: "seat_finished" }>, now: Millis): AgendaState {
	const base: AgendaState = { ...state, updatedAt: now };
	const seat = result.result;
	switch (seat.kind) {
		case "handed_off":
			return updateTarget(recordRun(base, result.targetKey, result.mark, null, now), result.targetKey, {
				item: (i) => ({ ...i, prRef: seat.submittedPr ?? i.prRef, lastSessionId: seat.sessionId ?? i.lastSessionId }),
				integration: (r) => ({ ...r, lastSessionId: seat.sessionId ?? r.lastSessionId }),
				closure: (c) => c,
			});
		case "escalated":
			return blockTarget(base, result.targetKey, `席位升级：${seat.reason}`, now);
		case "aborted":
			return updateTarget(base, result.targetKey, {
				item: (i) => ({ ...i, lastError: seat.reason }),
				integration: (r) => ({ ...r, lastError: seat.reason }),
				closure: (c) => c,
			});
	}
}

export function applyResult(state: AgendaState, result: EffectResult, now: Millis): AgendaState {
	switch (result.kind) {
		case "seat_finished":
			return applySeatResult(state, result, now);
		case "launch_failed":
			return { ...recordRun(state, result.targetKey, result.mark, `席位启动失败：${result.error}`, now), updatedAt: now };
		case "action_finished":
			return { ...recordRun(state, result.targetKey, result.mark, result.note, now), updatedAt: now };
		case "action_blocked":
			return { ...blockTarget(state, result.targetKey, result.reason, now), updatedAt: now };
	}
}

export function retryAgenda(state: AgendaState, now: Millis): AgendaState {
	const items: Record<string, ItemRecord> = {};
	for (const item of Object.values(state.items)) {
		items[item.key] = {
			...item,
			stage: item.stage.kind === "blocked" ? { kind: "pending_deps", waitingOn: [] } : item.stage,
			reviewCycles: 0,
			lastFailVerdict: null,
			ciFixCycles: 0,
			lastFailedHead: null,
			runs: null,
			lastError: null,
			updatedAt: now,
		};
	}
	const integration =
		state.integration === null
			? null
			: {
					...state.integration,
					stage:
						state.integration.stage.kind === "blocked"
							? ({ kind: "waiting_children", unmergedChildren: [] } as const)
							: state.integration.stage,
					runs: null,
					lastError: null,
					updatedAt: now,
				};
	const closure =
		state.closure === null
			? null
			: {
					...state.closure,
					stage: state.closure.stage.kind === "blocked" ? ({ kind: "waiting_items" } as const) : state.closure.stage,
					runs: null,
					lastError: null,
					updatedAt: now,
				};
	return { ...state, status: "running", items, integration, closure, updatedAt: now };
}

export function planEffects(
	state: AgendaState,
	graph: TallyGraph,
	policy: ConductorPolicy,
	inflight: InflightEffects,
): readonly ConductorEffect[] {
	if (state.graphErrors.length > 0) return [];
	const effects: ConductorEffect[] = [];
	const nodes = new Map(graph.nodes.map((n) => [n.key, n]));
	const busy = new Set(inflight.keys());
	const kinds = [...inflight.values()];
	const seatsInUse = kinds.filter((k) => k === "launch_seat").length;
	let landBusy = kinds.some((k) => k === "land_pr" || k === "land_tree");
	let seatSlots = Math.max(0, policy.maxConcurrentSeats - seatsInUse);

	for (const item of Object.values(state.items)) {
		const spec = nodes.get(item.key);
		if (spec === undefined || busy.has(item.key) || item.prRef === null) continue;
		const mark = stageMark(item.stage, item.prHead);
		switch (item.stage.kind) {
			case "replaying_evidence":
				effects.push({ kind: "replay_evidence", targetKey: item.key, ref: item.prRef, isIntegration: false, mark });
				break;
			case "publishing_evidence":
				effects.push({ kind: "publish_evidence", targetKey: item.key, ref: item.prRef, isIntegration: false, mark });
				break;
			case "landing":
				if (landBusy) break;
				landBusy = true;
				effects.push({ kind: "land_pr", targetKey: item.key, prRef: item.prRef, issueRef: spec.ref, mark });
				break;
			default:
				break;
		}
	}

	const integration = state.integration;
	const integrationSpec = integration === null ? undefined : nodes.get(integration.key);
	if (integration !== null && integrationSpec !== undefined && !busy.has(integration.key)) {
		const mark = stageMark(integration.stage, null);
		if (integration.stage.kind === "replaying_evidence") {
			effects.push({ kind: "replay_evidence", targetKey: integration.key, ref: integrationSpec.ref, isIntegration: true, mark });
		} else if (integration.stage.kind === "publishing_evidence") {
			effects.push({ kind: "publish_evidence", targetKey: integration.key, ref: integrationSpec.ref, isIntegration: true, mark });
		}
	}

	const closure = state.closure;
	if (closure !== null && !busy.has(state.rootKey)) {
		const mark = stageMark(closure.stage, null);
		if (closure.stage.kind === "opening_tree_prs") {
			effects.push({ kind: "open_tree_prs", targetKey: state.rootKey, rootRef: graph.root, repos: closure.stage.missingRepos, mark });
		} else if (closure.stage.kind === "landing_tree" && !landBusy && seatsInUse === 0) {
			landBusy = true;
			effects.push({ kind: "land_tree", targetKey: state.rootKey, rootRef: graph.root, mark });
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
				});
				seatSlots -= 1;
				break;
			case "publishing":
			case "collecting_evidence":
				effects.push({
					kind: "launch_seat",
					targetKey: item.key,
					role: "deliver",
					revision: item.revision,
					reason: item.stage.reasons.join("；"),
					mark,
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
				});
				seatSlots -= 1;
				break;
			default:
				break;
		}
	}

	if (
		seatSlots > 0 &&
		integration !== null &&
		integrationSpec !== undefined &&
		!busy.has(integration.key) &&
		integration.stage.kind === "collecting_evidence"
	) {
		effects.push({
			kind: "launch_seat",
			targetKey: integration.key,
			role: "integration",
			revision: integration.revision,
			reason: integration.stage.reasons.join("；"),
			mark: stageMark(integration.stage, null),
		});
	}

	return effects;
}

export function deriveAgendaStatus(
	state: AgendaState,
	graph: TallyGraph,
	policy: ConductorPolicy,
	inflight: InflightEffects,
): AgendaStatus {
	if (state.status === "stopped") return "stopped";
	if (state.graphErrors.length > 0) return "blocked";
	const terminal = (i: ItemRecord): boolean => i.stage.kind === "done" || (graph.isTree && i.stage.kind === "merged_to_buffer");
	if (Object.values(state.items).every(terminal) && (state.closure === null || state.closure.stage.kind === "done")) {
		return "completed";
	}
	if (inflight.size > 0) return "running";
	if (planEffects(state, graph, policy, inflight).length > 0) return "running";
	const waiting = Object.values(state.items).some((i) => i.stage.kind === "waiting_ci") || state.closure?.stage.kind === "waiting_tree_prs";
	return waiting ? "running" : "blocked";
}
