import {
	type IntegrationAssessment,
	type ItemAssessment,
	type LandOutcome,
	type PublishEvidenceResult,
	refKey,
	repoKey,
	type TallyGraph,
	type TreeClosureAssessment,
	type TreeLandOutcome,
} from "../../../skills/gh-contract/src/contract/index.ts";
import type {
	AgendaState,
	AgendaStatus,
	ConductorEffect,
	ConductorPolicy,
	IntegrationRecord,
	IntegrationStage,
	ItemRecord,
	ItemStage,
	Millis,
	TreeClosureStage,
} from "./types.ts";

export function initAgenda(agendaId: string, graph: TallyGraph, now: Millis): AgendaState {
	const items: Record<string, ItemRecord> = {};
	for (const node of graph.nodes) {
		if (node.kind === "integration") continue;
		items[node.key] = {
			spec: node,
			stage: { kind: "pending_deps", waitingOn: node.dependsOn.map(refKey) },
			prRef: null,
			prUrl: null,
			revision: 1,
			reviewCycles: 0,
			ciFixCycles: 0,
			replayAttempts: 0,
			lastError: null,
			lastSessionId: null,
			updatedAt: now,
		};
	}
	const integration: IntegrationRecord | null =
		graph.integrationNode === null
			? null
			: {
					spec: graph.integrationNode,
					stage: { kind: "waiting_children", unmergedChildren: graph.integrationNode.composed.map(refKey) },
					revision: 1,
					replayAttempts: 0,
					lastError: null,
					lastSessionId: null,
					updatedAt: now,
				};
	return {
		version: 1,
		agendaId,
		root: graph.root,
		rootKey: graph.rootKey,
		rootTitle: graph.rootTitle,
		isTree: graph.isTree,
		bufferBranch: graph.bufferBranch,
		status: "running",
		items,
		integration,
		closure: graph.isTree ? { kind: "waiting_integration" } : null,
		activeSeats: {},
		createdAt: now,
		updatedAt: now,
	};
}

export function unsatisfiedDependencies(item: ItemRecord, items: Readonly<Record<string, ItemRecord>>): readonly string[] {
	const waiting: string[] = [];
	for (const dep of item.spec.dependsOn) {
		const key = refKey(dep);
		const target = items[key];
		if (target === undefined) continue;
		if (target.stage.kind !== "done" && target.stage.kind !== "merged_to_buffer") {
			waiting.push(key);
		}
	}
	return waiting;
}

function stageChanged(a: ItemStage, b: ItemStage): boolean {
	return JSON.stringify(a) !== JSON.stringify(b);
}

export function reconcileItem(
	item: ItemRecord,
	assessment: ItemAssessment,
	waitingOn: readonly string[],
	policy: ConductorPolicy,
	now: Millis,
): ItemRecord {
	if (item.stage.kind === "blocked" && !item.stage.recoverable) {
		if (assessment.kind === "closed") {
			return { ...item, stage: { kind: "done" }, revision: item.revision + 1, updatedAt: now };
		}
		return item;
	}
	if (assessment.kind === "closed") {
		return item.stage.kind === "done" ? item : { ...item, stage: { kind: "done" }, revision: item.revision + 1, updatedAt: now };
	}
	if (assessment.kind === "merged_to_buffer") {
		const next: ItemStage = {
			kind: "merged_to_buffer",
			mergeCommit: assessment.mergeCommit,
			prNumber: assessment.prNumber,
		};
		return stageChanged(item.stage, next) ? { ...item, stage: next, revision: item.revision + 1, updatedAt: now } : item;
	}
	if (waitingOn.length > 0) {
		const next: ItemStage = { kind: "pending_deps", waitingOn };
		return stageChanged(item.stage, next) ? { ...item, stage: next, updatedAt: now } : item;
	}

	let next: ItemStage;
	let prRef = item.prRef;
	let prUrl = item.prUrl;
	let reviewCycles = item.reviewCycles;
	let ciFixCycles = item.ciFixCycles;

	switch (assessment.kind) {
		case "needs_implementation":
			prRef = assessment.pr?.ref ?? item.prRef;
			prUrl = assessment.pr?.url ?? item.prUrl;
			next = {
				kind: "implementing",
				prKey: assessment.pr?.key ?? null,
				reason: assessment.reason,
				attempt: item.stage.kind === "implementing" ? item.stage.attempt : 1,
			};
			break;
		case "needs_publish":
			prRef = assessment.pr.ref;
			prUrl = assessment.pr.url;
			next = { kind: "publishing", prKey: assessment.pr.key, reasons: assessment.reasons };
			break;
		case "waiting_ci":
			prRef = assessment.pr.ref;
			prUrl = assessment.pr.url;
			next = { kind: "waiting_ci", prKey: assessment.pr.key, pendingChecks: assessment.pendingChecks };
			break;
		case "ci_failed":
			prRef = assessment.pr.ref;
			prUrl = assessment.pr.url;
			if (item.stage.kind !== "implementing") ciFixCycles += 1;
			next =
				ciFixCycles > policy.maxCiFixCycles
					? {
							kind: "blocked",
							reason: `CI 连续失败超过上限（${policy.maxCiFixCycles} 次）：${assessment.failedChecks.join(", ")}`,
							recoverable: false,
						}
					: {
							kind: "implementing",
							prKey: assessment.pr.key,
							reason: `CI 检查失败：${assessment.failedChecks.join(", ")}`,
							attempt: ciFixCycles,
						};
			break;
		case "evidence_replayable":
			prRef = assessment.pr.ref;
			prUrl = assessment.pr.url;
			next =
				policy.autoReplayEvidence && item.replayAttempts < policy.maxReplayAttempts
					? { kind: "replaying_evidence", prKey: assessment.pr.key, runnableCount: assessment.runnableCount }
					: {
							kind: "collecting_evidence",
							prKey: assessment.pr.key,
							reasons: assessment.check.reasons,
							nextActions: assessment.check.nextActions,
						};
			break;
		case "needs_evidence":
			prRef = assessment.pr.ref;
			prUrl = assessment.pr.url;
			next =
				assessment.assessment.kind === "incomplete"
					? {
							kind: "collecting_evidence",
							prKey: assessment.pr.key,
							reasons: assessment.assessment.reasons,
							nextActions: assessment.assessment.nextActions,
						}
					: {
							kind: "collecting_evidence",
							prKey: assessment.pr.key,
							reasons: assessment.assessment.check.reasons,
							nextActions: assessment.assessment.check.nextActions,
						};
			break;
		case "needs_review":
			prRef = assessment.pr.ref;
			prUrl = assessment.pr.url;
			next = {
				kind: "reviewing",
				prKey: assessment.pr.key,
				mode: assessment.mode,
				cycle: Math.max(1, reviewCycles + (item.stage.kind === "reviewing" ? 0 : 1)),
			};
			break;
		case "review_failed":
			prRef = assessment.pr.ref;
			prUrl = assessment.pr.url;
			if (item.stage.kind !== "implementing") reviewCycles += 1;
			next =
				reviewCycles > policy.maxReviewCycles
					? {
							kind: "blocked",
							reason: `Review 连续 FAIL 超过上限（${policy.maxReviewCycles} 轮）：${assessment.review.verdictText} (${assessment.review.verdictUrl})`,
							recoverable: false,
						}
					: {
							kind: "implementing",
							prKey: assessment.pr.key,
							reason: `按 review 结论 ${assessment.review.verdictText} 修复问题：${assessment.review.verdictUrl}`,
							attempt: reviewCycles + 1,
						};
			break;
		case "ready_to_land":
			prRef = assessment.pr.ref;
			prUrl = assessment.pr.url;
			next = policy.autoLand
				? { kind: "landing", prKey: assessment.pr.key }
				: { kind: "blocked", reason: `PR ${assessment.pr.key} 已就绪（autoLand=false，等待人工落盘）`, recoverable: true };
			break;
	}

	const changed = stageChanged(item.stage, next) || prRef?.number !== item.prRef?.number;
	return {
		...item,
		stage: next,
		prRef,
		prUrl,
		reviewCycles,
		ciFixCycles,
		revision: changed ? item.revision + 1 : item.revision,
		updatedAt: changed ? now : item.updatedAt,
	};
}

export function reconcileIntegration(
	integration: IntegrationRecord,
	assessment: IntegrationAssessment,
	policy: ConductorPolicy,
	now: Millis,
): IntegrationRecord {
	if (integration.stage.kind === "blocked" && assessment.kind !== "closed") return integration;
	let next: IntegrationStage;
	switch (assessment.kind) {
		case "closed":
			next = { kind: "done" };
			break;
		case "waiting_children":
			next = { kind: "waiting_children", unmergedChildren: assessment.unmergedChildren };
			break;
		case "evidence_replayable":
			next =
				policy.autoReplayEvidence && integration.replayAttempts < policy.maxReplayAttempts
					? { kind: "replaying_evidence", runnableCount: assessment.runnableCount }
					: { kind: "collecting_evidence", reasons: assessment.check.reasons, nextActions: assessment.check.nextActions };
			break;
		case "needs_evidence":
			next =
				assessment.check.complete && policy.autoPublishEvidence
					? { kind: "publishing_evidence" }
					: { kind: "collecting_evidence", reasons: assessment.reasons, nextActions: assessment.nextActions };
			break;
		case "published":
			next = { kind: "published", packUrl: assessment.packUrl };
			break;
	}
	const changed = JSON.stringify(integration.stage) !== JSON.stringify(next);
	return {
		...integration,
		stage: next,
		revision: changed ? integration.revision + 1 : integration.revision,
		updatedAt: changed ? now : integration.updatedAt,
	};
}

export function reconcileTreeClosure(
	integration: IntegrationRecord | null,
	assessment: TreeClosureAssessment,
	policy: ConductorPolicy,
): TreeClosureStage {
	if (assessment.kind === "closed") return { kind: "done" };
	if (integration !== null && integration.stage.kind !== "published" && integration.stage.kind !== "done") {
		return { kind: "waiting_integration" };
	}
	switch (assessment.kind) {
		case "ready_to_land":
			return policy.autoLand
				? { kind: "landing_tree", treePrs: assessment.treePrs.map((t) => refKey(t.pr)) }
				: { kind: "blocked", reason: "树已满足落盘前提（autoLand=false，等待人工落盘）" };
		case "blocked":
			return {
				kind: "waiting_tree_prs",
				missingRepos: assessment.missingTreePrRepos.map(repoKey),
				problems: assessment.problems.filter((p) => p.severity === "error").map((p) => `${p.where}: ${p.message}`),
			};
	}
}

export function applyReplayOutcome(
	state: AgendaState,
	targetKey: string,
	isIntegration: boolean,
	ok: boolean,
	error: string | null,
	now: Millis,
): AgendaState {
	if (isIntegration && state.integration !== null && state.integration.spec.key === targetKey) {
		const nextStage: IntegrationStage = ok
			? { kind: "publishing_evidence" }
			: { kind: "collecting_evidence", reasons: [error ?? "自动回放失败，需人工重新采集"], nextActions: [] };
		return {
			...state,
			integration: {
				...state.integration,
				stage: nextStage,
				replayAttempts: state.integration.replayAttempts + 1,
				lastError: error,
				revision: state.integration.revision + 1,
				updatedAt: now,
			},
			updatedAt: now,
		};
	}
	const item = state.items[targetKey];
	if (item === undefined || item.prRef === null) return state;
	const prKey = refKey(item.prRef);
	const nextStage: ItemStage = ok
		? { kind: "publishing_evidence", prKey }
		: { kind: "collecting_evidence", prKey, reasons: [error ?? "自动回放失败，需人工重新采集"], nextActions: [] };
	return {
		...state,
		items: {
			...state.items,
			[targetKey]: {
				...item,
				stage: nextStage,
				replayAttempts: item.replayAttempts + 1,
				lastError: error,
				revision: item.revision + 1,
				updatedAt: now,
			},
		},
		updatedAt: now,
	};
}

export function applyPublishOutcome(
	state: AgendaState,
	targetKey: string,
	isIntegration: boolean,
	result: PublishEvidenceResult,
	now: Millis,
): AgendaState {
	if (isIntegration && state.integration !== null && state.integration.spec.key === targetKey) {
		let nextStage: IntegrationStage;
		switch (result.kind) {
			case "published":
				nextStage = result.ok
					? { kind: "published", packUrl: result.url }
					: { kind: "collecting_evidence", reasons: result.reasons, nextActions: [] };
				break;
			case "skipped_test_only":
				nextStage = { kind: "published", packUrl: "" };
				break;
			case "blocked_secrets":
				nextStage = { kind: "blocked", reason: `证据含疑似凭据：${result.reasons.join("；")}` };
				break;
		}
		return {
			...state,
			integration: { ...state.integration, stage: nextStage, revision: state.integration.revision + 1, updatedAt: now },
			updatedAt: now,
		};
	}
	const item = state.items[targetKey];
	if (item === undefined || item.prRef === null) return state;
	const prKey = refKey(item.prRef);
	let nextStage: ItemStage;
	switch (result.kind) {
		case "published":
			nextStage = result.ok
				? { kind: "reviewing", prKey, mode: item.reviewCycles > 0 ? "incremental" : "full", cycle: item.reviewCycles + 1 }
				: { kind: "collecting_evidence", prKey, reasons: result.reasons, nextActions: [] };
			break;
		case "skipped_test_only":
			nextStage = { kind: "reviewing", prKey, mode: item.reviewCycles > 0 ? "incremental" : "full", cycle: item.reviewCycles + 1 };
			break;
		case "blocked_secrets":
			nextStage = { kind: "blocked", reason: `证据含疑似凭据：${result.reasons.join("；")}`, recoverable: false };
			break;
	}
	return {
		...state,
		items: {
			...state.items,
			[targetKey]: { ...item, stage: nextStage, revision: item.revision + 1, updatedAt: now },
		},
		updatedAt: now,
	};
}

export function applyLandPrOutcome(state: AgendaState, targetKey: string, outcome: LandOutcome, now: Millis): AgendaState {
	const item = state.items[targetKey];
	if (item === undefined || item.prRef === null) return state;
	const prKey = refKey(item.prRef);
	let nextStage: ItemStage;
	let lastError: string | null = null;
	switch (outcome.kind) {
		case "merged":
			nextStage =
				item.spec.parent !== null ? { kind: "merged_to_buffer", mergeCommit: outcome.head, prNumber: item.prRef.number } : { kind: "done" };
			break;
		case "conflict":
			lastError = `rebase 冲突：${outcome.files.join(", ")}`;
			nextStage = { kind: "implementing", prKey, reason: lastError, attempt: item.revision + 1 };
			break;
		case "patch_changed":
			lastError = `rebase 后补丁变化（${outcome.oldPatch.slice(0, 7)} -> ${outcome.newPatch.slice(0, 7)}），需增量复核`;
			nextStage = { kind: "reviewing", prKey, mode: "incremental", cycle: item.reviewCycles + 1 };
			break;
		case "checks_failed":
			lastError = outcome.detail;
			nextStage = { kind: "implementing", prKey, reason: `落盘前检查失败：${outcome.detail}`, attempt: item.revision + 1 };
			break;
		case "not_merge_ready":
			lastError = outcome.diagnostics.map((d) => `${d.where}: ${d.message}`).join("；");
			nextStage = { kind: "implementing", prKey, reason: `不满足合并前提：${lastError}`, attempt: item.revision + 1 };
			break;
		case "merge_refused":
		case "readback_failed":
			lastError = outcome.detail;
			nextStage = { kind: "blocked", reason: `落盘失败：${outcome.detail}`, recoverable: true };
			break;
	}
	return {
		...state,
		items: {
			...state.items,
			[targetKey]: { ...item, stage: nextStage, lastError, revision: item.revision + 1, updatedAt: now },
		},
		updatedAt: now,
	};
}

export function applyLandTreeOutcome(state: AgendaState, outcome: TreeLandOutcome, now: Millis): AgendaState {
	let closure: TreeClosureStage;
	switch (outcome.kind) {
		case "merged":
			closure = { kind: "done" };
			break;
		case "not_merge_ready":
			closure = {
				kind: "waiting_tree_prs",
				missingRepos: [],
				problems: outcome.diagnostics.map((d) => `${d.where}: ${d.message}`),
			};
			break;
		case "pr_blocked":
			closure = {
				kind: "blocked",
				reason: `tree PR ${refKey(outcome.pr)} 落盘受阻：${outcome.outcome.kind}`,
			};
			break;
		case "readback_failed":
			closure = { kind: "blocked", reason: `树落盘读回失败：${outcome.detail}` };
			break;
	}
	return { ...state, closure, updatedAt: now };
}

export function applySeatEscalation(state: AgendaState, targetKey: string, reason: string, now: Millis): AgendaState {
	if (state.integration !== null && state.integration.spec.key === targetKey) {
		return {
			...state,
			integration: {
				...state.integration,
				stage: { kind: "blocked", reason },
				lastError: reason,
				revision: state.integration.revision + 1,
				updatedAt: now,
			},
			updatedAt: now,
		};
	}
	const item = state.items[targetKey];
	if (item === undefined) return state;
	return {
		...state,
		items: {
			...state.items,
			[targetKey]: {
				...item,
				stage: { kind: "blocked", reason, recoverable: false },
				lastError: reason,
				revision: item.revision + 1,
				updatedAt: now,
			},
		},
		updatedAt: now,
	};
}

export function planEffects(state: AgendaState, policy: ConductorPolicy): readonly ConductorEffect[] {
	const effects: ConductorEffect[] = [];
	const busyTargets = new Set(Object.values(state.activeSeats).map((s) => s.targetKey));
	let seatSlots = Math.max(0, policy.maxConcurrentSeats - Object.keys(state.activeSeats).length);

	for (const item of Object.values(state.items)) {
		const key = item.spec.key;
		if (busyTargets.has(key)) continue;
		switch (item.stage.kind) {
			case "replaying_evidence":
				if (item.prRef !== null) {
					effects.push({ kind: "replay_evidence", targetKey: key, ref: item.prRef, isIntegration: false });
				}
				break;
			case "publishing_evidence":
				if (item.prRef !== null) {
					effects.push({ kind: "publish_evidence", targetKey: key, ref: item.prRef, isIntegration: false });
				}
				break;
			case "landing":
				if (item.prRef !== null) {
					effects.push({ kind: "land_pr", targetKey: key, prRef: item.prRef, issueRef: item.spec.ref });
				}
				break;
			default:
				break;
		}
	}

	if (state.integration !== null && !busyTargets.has(state.integration.spec.key)) {
		if (state.integration.stage.kind === "replaying_evidence") {
			effects.push({
				kind: "replay_evidence",
				targetKey: state.integration.spec.key,
				ref: state.integration.spec.ref,
				isIntegration: true,
			});
		} else if (state.integration.stage.kind === "publishing_evidence") {
			effects.push({
				kind: "publish_evidence",
				targetKey: state.integration.spec.key,
				ref: state.integration.spec.ref,
				isIntegration: true,
			});
		}
	}

	if (state.closure !== null && state.closure.kind === "landing_tree" && Object.keys(state.activeSeats).length === 0) {
		effects.push({ kind: "land_tree", rootRef: state.root });
	}

	for (const item of Object.values(state.items)) {
		if (seatSlots <= 0) break;
		const key = item.spec.key;
		if (busyTargets.has(key)) continue;
		switch (item.stage.kind) {
			case "implementing":
				effects.push({ kind: "launch_seat", targetKey: key, role: "deliver", revision: item.revision, reason: item.stage.reason });
				seatSlots -= 1;
				break;
			case "publishing":
				effects.push({
					kind: "launch_seat",
					targetKey: key,
					role: "deliver",
					revision: item.revision,
					reason: item.stage.reasons.join("；"),
				});
				seatSlots -= 1;
				break;
			case "collecting_evidence":
				effects.push({
					kind: "launch_seat",
					targetKey: key,
					role: "deliver",
					revision: item.revision,
					reason: item.stage.reasons.join("；"),
				});
				seatSlots -= 1;
				break;
			case "reviewing":
				effects.push({
					kind: "launch_seat",
					targetKey: key,
					role: "review",
					revision: item.revision,
					reason: `${item.stage.mode} review (cycle ${item.stage.cycle})`,
				});
				seatSlots -= 1;
				break;
			default:
				break;
		}
	}

	if (
		seatSlots > 0 &&
		state.integration !== null &&
		!busyTargets.has(state.integration.spec.key) &&
		state.integration.stage.kind === "collecting_evidence"
	) {
		effects.push({
			kind: "launch_seat",
			targetKey: state.integration.spec.key,
			role: "integration",
			revision: state.integration.revision,
			reason: state.integration.stage.reasons.join("；"),
		});
	}

	return effects;
}

export function deriveAgendaStatus(state: AgendaState, policy: ConductorPolicy): AgendaStatus {
	if (state.status === "stopped") return "stopped";
	const allItemsTerminal = Object.values(state.items).every((i) =>
		state.isTree ? i.stage.kind === "done" || i.stage.kind === "merged_to_buffer" : i.stage.kind === "done",
	);
	const treeDone = !state.isTree || state.closure?.kind === "done";
	if (allItemsTerminal && treeDone) return "completed";
	const hasActive = Object.keys(state.activeSeats).length > 0;
	const hasEffects = planEffects(state, policy).length > 0;
	const hasWaiting = Object.values(state.items).some((i) => i.stage.kind === "waiting_ci") || state.closure?.kind === "waiting_tree_prs";
	if (!hasActive && !hasEffects && !hasWaiting) return "blocked";
	return "running";
}
