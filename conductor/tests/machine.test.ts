import { describe, expect, test } from "bun:test";
import type { ItemAssessment, TransitAssessment } from "../../skills/gh-contract/src/contract/index.ts";
import { continuableConversation, DEFAULT_POLICY } from "../src/domain/dsl.ts";
import {
	acceptanceCircuitBreakReason,
	applyDirection,
	applyResult,
	clearAgendaExternalWait,
	deriveAgendaStatus,
	detectWaitStall,
	escalateWaitStall,
	forgetConversations,
	healResolvedExternalWaits,
	initAgenda,
	initPendingAgenda,
	lastProgressAt,
	markItemConflict,
	openProblems,
	parkAgendaForExternalDeps,
	partitionDependencies,
	pauseAgenda,
	planEffects,
	reconcileItem,
	reconcileTransit,
	recordDynamicFinding,
	recordUpstreamFiled,
	resumeWaitTimestamps,
	retryAgenda,
	seatConversation,
	stageMark,
	stopAgenda,
	syncGraph,
	unsatisfiedDependencies,
	unsettledItems,
	withActiveSeats,
} from "../src/domain/machine.ts";
import type {
	ActiveSeat,
	AgendaState,
	ConductorEffect,
	ConductorPolicy,
	ItemRecord,
	SeatConversation,
	SeatResult,
	SeatRole,
} from "../src/domain/types.ts";
import { check, child, conversation, H1, H2, node, prSnap, ref, repo, standaloneGraph, treeGraph } from "./fixtures.ts";

const none = new Map<string, ConductorEffect["kind"]>();
const spec = node(7);
const graph = standaloneGraph(spec);
const fresh = (): AgendaState => initAgenda("acme__app__7", graph, 0);
const assessed = (assessment: ItemAssessment) => ({ kind: "assessed" as const, assessment });
const withItem = (state: AgendaState, item: ItemRecord): AgendaState => ({ ...state, items: { ...state.items, [item.key]: item } });
const step = (state: AgendaState, assessment: TransitAssessment, now: number, policy: ConductorPolicy = DEFAULT_POLICY): AgendaState => ({
	...state,
	transit: reconcileTransit(state.transit, assessment, policy, now),
});
const finishSeat = (state: AgendaState, role: SeatRole, result: SeatResult = { kind: "handed_off", submittedPr: null }): AgendaState =>
	applyResult(
		state,
		{
			kind: "seat_finished",
			targetKey: state.transit.key,
			seatId: "s",
			mark: stageMark(state.transit.stage, state.transit.openPrHeads ?? null),
			role,
			conversation: null,
			result,
		},
		2,
	);
const settleItems = (state: AgendaState): AgendaState => ({
	...state,
	items: Object.fromEntries(
		Object.values(state.items).map((i) => [i.key, { ...i, stage: { kind: "merged_to_transit" as const, mergeCommit: H1, prNumber: 20 } }]),
	),
});
const seatsOf = (effects: readonly ConductorEffect[]) =>
	effects.flatMap((e) => (e.kind === "launch_seat" ? [{ targetKey: e.targetKey, role: e.role }] : []));
const ciFailed = (head: string): TransitAssessment => ({ kind: "ci_failed", head, failedChecks: ["test"], prs: [ref(30)] });

describe("item budgets", () => {
	test("review budget counts distinct FAIL verdicts", () => {
		const policy = { ...DEFAULT_POLICY, maxReviewCycles: 1 };
		const fail = (url: string): ItemAssessment => ({
			kind: "review_failed",
			pr: prSnap(12),
			review: { kind: "failed", verdictText: "FAIL@Gate2", verdictUrl: url, gate: 2, verdict: { kind: "fail", gate: 2 } },
		});
		let item = reconcileItem(fresh().items[spec.key]!, assessed(fail("u1")), policy, 1);
		item = reconcileItem(item, assessed(fail("u1")), policy, 2);
		expect(item.reviewCycles).toBe(1);
		expect(item.stage.kind).toBe("implementing");
		item = reconcileItem(item, assessed(fail("u2")), policy, 3);
		expect(item.stage.kind).toBe("blocked");
	});

	test("the same action on an unchanged PR head blocks after maxRunsWithoutProgress, a new head resets it", () => {
		const policy = { ...DEFAULT_POLICY, maxRunsWithoutProgress: 2 };
		const implement = (head: string): ItemAssessment => ({ kind: "needs_implementation", pr: prSnap(12, head), reason: "fix" });
		let state = withItem(fresh(), reconcileItem(fresh().items[spec.key]!, assessed(implement(H1)), policy, 1));
		for (let run = 0; run < 2; run += 1) {
			const [effect] = planEffects(state, graph, policy, none);
			expect(effect?.kind).toBe("launch_seat");
			state = applyResult(
				state,
				{
					kind: "seat_finished",
					targetKey: spec.key,
					seatId: `s${run}`,
					mark: effect!.mark,
					role: "deliver",
					conversation: null,
					result: { kind: "handed_off", submittedPr: null },
				},
				2,
			);
			state = withItem(state, reconcileItem(state.items[spec.key]!, assessed(implement(H1)), policy, 3));
		}
		expect(state.items[spec.key]!.stage.kind).toBe("blocked");
		expect(seatsOf(planEffects(state, graph, policy, none))).toEqual([{ targetKey: "lead:acme/app#7", role: "lead" }]);
		expect(deriveAgendaStatus(state, graph, policy, none)).toBe("running");

		const progressed = reconcileItem(
			{ ...state.items[spec.key]!, stage: { kind: "waiting_mergeable", prKey: "acme/app#12" } },
			assessed(implement(H2)),
			policy,
			4,
		);
		expect(progressed.stage.kind).toBe("implementing");
	});
});

describe("item routing", () => {
	test("a ready PR lands directly: no CI or evidence stage stands between review and land", () => {
		const ready: ItemAssessment = { kind: "ready_to_land", pr: prSnap(12) };
		const state = withItem(fresh(), reconcileItem(fresh().items[spec.key]!, assessed(ready), DEFAULT_POLICY, 1));
		expect(state.items[spec.key]!.stage).toEqual({ kind: "landing", prKey: "acme/app#12" });
		expect(planEffects(state, graph, DEFAULT_POLICY, none)).toEqual([
			{ kind: "land_pr", targetKey: spec.key, prRef: ref(12), issueRef: spec.ref, mark: stageMark(state.items[spec.key]!.stage, H1) },
		]);
	});

	test("a PR whose mergeability is still being computed waits without dispatching anything", () => {
		const waiting = withItem(
			fresh(),
			reconcileItem(fresh().items[spec.key]!, assessed({ kind: "waiting_mergeable", pr: prSnap(12) }), DEFAULT_POLICY, 1),
		);
		expect(waiting.items[spec.key]!.stage).toEqual({ kind: "waiting_mergeable", prKey: "acme/app#12" });
		expect(planEffects(waiting, graph, DEFAULT_POLICY, none)).toEqual([]);
		expect(deriveAgendaStatus(waiting, graph, DEFAULT_POLICY, none)).toBe("running");
	});

	test("lands run one at a time across items", () => {
		const a = node(7);
		const b = node(8);
		const g = { ...standaloneGraph(a), nodes: [a, b] };
		let state = initAgenda("x", g, 0);
		state = withItem(state, reconcileItem(state.items[a.key]!, assessed({ kind: "ready_to_land", pr: prSnap(12) }), DEFAULT_POLICY, 1));
		state = withItem(state, reconcileItem(state.items[b.key]!, assessed({ kind: "ready_to_land", pr: prSnap(13) }), DEFAULT_POLICY, 1));
		expect(planEffects(state, g, DEFAULT_POLICY, none).filter((e) => e.kind === "land_pr")).toHaveLength(1);
		expect(planEffects(state, g, DEFAULT_POLICY, new Map([[a.key, "land_pr"]]))).toEqual([]);
	});

	test("a blocked item survives reconcile until its issue closes or merges, and retry clears the block and budgets", () => {
		let state = applyResult(fresh(), { kind: "action_blocked", targetKey: spec.key, reason: "证据含疑似凭据" }, 1);
		const blocked = state.items[spec.key]!;
		expect(reconcileItem(blocked, assessed({ kind: "needs_implementation", pr: null, reason: "x" }), DEFAULT_POLICY, 2)).toBe(blocked);
		expect(reconcileItem(blocked, assessed({ kind: "closed" }), DEFAULT_POLICY, 2).stage.kind).toBe("done");
		const merged: ItemAssessment = { kind: "merged_to_transit", mergeCommit: H1, prNumber: 20, mergedAt: "2026-11-01T00:00:00Z" };
		expect(reconcileItem(blocked, assessed(merged), DEFAULT_POLICY, 2).stage).toEqual({
			kind: "merged_to_transit",
			mergeCommit: H1,
			prNumber: 20,
		});
		state = retryAgenda(state, 3);
		expect(state.items[spec.key]!.stage.kind).toBe("pending_deps");
		expect(state.items[spec.key]!.runs).toBeNull();
	});

	test("an item waits for dependencies until they are merged to the transit branch or done", () => {
		const a = node(7);
		const b = node(8, { dependsOn: [ref(7)] });
		const state = initAgenda("x", { ...standaloneGraph(a), nodes: [a, b] }, 0);
		expect(unsatisfiedDependencies(b, state.items)).toEqual([a.key]);
		const merged = settleItems(state);
		expect(unsatisfiedDependencies(b, merged.items)).toEqual([]);
		const done = withItem(state, { ...state.items[a.key]!, stage: { kind: "done" } });
		expect(unsatisfiedDependencies(b, done.items)).toEqual([]);
	});

	test("issue lint errors dispatch nothing but the lead", () => {
		const g = standaloneGraph(spec, ["结果 1 缺少面"]);
		const state = withItem(
			initAgenda("x", g, 0),
			reconcileItem(fresh().items[spec.key]!, assessed({ kind: "needs_implementation", pr: null, reason: "x" }), DEFAULT_POLICY, 1),
		);
		expect(seatsOf(planEffects(state, g, DEFAULT_POLICY, none))).toEqual([{ targetKey: "lead:acme/app#7", role: "lead" }]);
		expect(deriveAgendaStatus(state, g, DEFAULT_POLICY, none)).toBe("running");
	});

	test("deriveAgendaStatus returns completed even when graphErrors is non-empty once all items are settled and transit is done", () => {
		const g = standaloneGraph(spec, ["历史树 lint 错误"]);
		const completedWithErrors: AgendaState = {
			...step(settleItems(initAgenda("x", g, 0)), { kind: "closed" }, 1),
			graphErrors: ["历史树 lint 错误"],
		};
		expect(deriveAgendaStatus(completedWithErrors, g, DEFAULT_POLICY, none)).toBe("completed");
	});

	test("syncGraph keeps item and transit records of surviving issues, adds new items and drops removed ones", () => {
		const a = node(7);
		const b = node(8);
		const state = initAgenda("x", { ...standaloneGraph(a), nodes: [a, b] }, 0);
		const marked = {
			...withItem(state, { ...state.items[a.key]!, reviewCycles: 2 }),
			transit: { ...state.transit, ciFixCycles: 2, lastFailedHead: "acme/app@h" },
		};
		const synced = syncGraph(marked, { ...standaloneGraph(a), nodes: [a, node(9)] }, 1);
		expect(Object.keys(synced.items).sort()).toEqual(["acme/app#7", "acme/app#9"]);
		expect(synced.items[a.key]!.reviewCycles).toBe(2);
		expect(synced.transit).toBe(marked.transit);
	});
});

describe("transit closure", () => {
	const c2 = child(2);
	const acceptance = child(4, { kind: "integration", composed: [ref(2)] });
	const tree = treeGraph([c2], acceptance);
	const treeKey = "transit:acme/app#1";

	test("the transit record advances waiting_items → opening_transit_prs → waiting_ci → collecting_evidence → publishing_evidence → landing → done, and the agenda completes only at the end", () => {
		let state = initAgenda("t", tree, 0);
		expect(state.transit.key).toBe(treeKey);
		expect(unsettledItems(state)).toEqual([c2.key]);

		state = step(state, { kind: "waiting_items", unmerged: [c2.key] }, 1);
		expect(state.transit.stage).toEqual({ kind: "waiting_items", unmerged: [c2.key] });
		expect(planEffects(state, tree, DEFAULT_POLICY, none)).toEqual([]);

		state = settleItems(state);
		expect(unsettledItems(state)).toEqual([]);
		expect(deriveAgendaStatus(state, tree, DEFAULT_POLICY, none)).not.toBe("completed");

		state = step(state, { kind: "needs_transit_prs", missingRepos: [repo] }, 2);
		expect(planEffects(state, tree, DEFAULT_POLICY, none)).toEqual([
			{ kind: "open_transit_prs", targetKey: treeKey, rootRef: ref(1), repos: [repo], mark: stageMark(state.transit.stage, null) },
		]);

		state = step(state, { kind: "waiting_ci", reasons: ["acme/app#30 test：pending"] }, 3);
		expect(state.transit.stage).toEqual({ kind: "waiting_ci", reasons: ["acme/app#30 test：pending"] });
		expect(planEffects(state, tree, DEFAULT_POLICY, none)).toEqual([]);
		expect(deriveAgendaStatus(state, tree, DEFAULT_POLICY, none)).toBe("running");

		state = step(
			state,
			{ kind: "needs_evidence", target: ref(4), reasons: ["结果 1 缺证据"], nextActions: ["ghc ev run acme/app#4"], check: check(false) },
			4,
		);
		expect(state.transit.stage).toEqual({ kind: "preparing_environment", target: "acme/app#4" });
		expect(seatsOf(planEffects(state, tree, DEFAULT_POLICY, none))).toEqual([{ targetKey: treeKey, role: "env_prep" }]);
		state = step(
			finishSeat(state, "env_prep"),
			{ kind: "needs_evidence", target: ref(4), reasons: ["结果 1 缺证据"], nextActions: ["ghc ev run acme/app#4"], check: check(false) },
			4,
		);
		expect(state.transit.stage).toEqual({
			kind: "collecting_evidence",
			target: "acme/app#4",
			reasons: ["结果 1 缺证据"],
			nextActions: ["ghc ev run acme/app#4"],
		});
		expect(seatsOf(planEffects(state, tree, DEFAULT_POLICY, none))).toEqual([{ targetKey: treeKey, role: "acceptance" }]);

		state = step(state, { kind: "needs_evidence_publish", target: ref(4), reason: "证据齐全" }, 5);
		expect(planEffects(state, tree, DEFAULT_POLICY, none)).toEqual([
			{ kind: "publish_evidence", targetKey: treeKey, ref: ref(4), mark: stageMark(state.transit.stage, null) },
		]);

		state = step(state, { kind: "ready_to_land", treePrs: [{ repo, pr: ref(30) }], repos: [repo] }, 6);
		expect(state.transit.stage).toEqual({ kind: "landing", treePrs: ["acme/app#30"] });
		expect(planEffects(state, tree, DEFAULT_POLICY, none)).toEqual([
			{ kind: "land_transit", targetKey: treeKey, rootRef: ref(1), mark: stageMark(state.transit.stage, null) },
		]);
		expect(planEffects(state, tree, DEFAULT_POLICY, new Map([[c2.key, "launch_seat"]]))).toEqual([]);
		expect(deriveAgendaStatus(state, tree, DEFAULT_POLICY, none)).toBe("running");

		state = step(state, { kind: "closed" }, 7);
		expect(state.transit.stage).toEqual({ kind: "done" });
		expect(deriveAgendaStatus(state, tree, DEFAULT_POLICY, none)).toBe("completed");
		const reopened = withItem(state, { ...state.items[c2.key]!, stage: { kind: "implementing", prKey: null, reason: "x" } });
		expect(deriveAgendaStatus(reopened, tree, DEFAULT_POLICY, none)).toBe("running");
	});

	test("a published pack goes to an evidence review seat; each distinct FAIL returns to acceptance until maxReviewCycles is exceeded", () => {
		const policy = { ...DEFAULT_POLICY, maxReviewCycles: 1 };
		const packUrl = "https://github.com/acme/app/issues/4#issuecomment-5";
		const failed = (n: number): TransitAssessment => ({
			kind: "evidence_review_failed",
			target: ref(4),
			packUrl,
			verdictUrl: `https://github.com/acme/app/issues/4#issuecomment-${n}`,
			findings: "结果 1：输出是 echo 打印的字面量",
		});
		const prepared = settleItems(initAgenda("t", tree, 0));
		let state = step(
			{ ...prepared, transit: { ...prepared.transit, environment: { head: null, ready: true } } },
			{ kind: "needs_evidence_review", target: ref(4), packUrl },
			1,
			policy,
		);
		expect(state.transit.stage).toEqual({ kind: "reviewing_evidence", target: "acme/app#4", packUrl, cycle: 1 });
		expect(seatsOf(planEffects(state, tree, policy, none))).toEqual([{ targetKey: treeKey, role: "review" }]);

		state = step(state, failed(6), 2, policy);
		expect(state.transit.stage).toEqual({
			kind: "collecting_evidence",
			target: "acme/app#4",
			reasons: ["证据审查 FAIL（https://github.com/acme/app/issues/4#issuecomment-6）：结果 1：输出是 echo 打印的字面量"],
			nextActions: ["按证据审查结论重采 acme/app#4 上被指出的结果；结果本身不成立时按缺陷开 issue"],
		});
		expect(seatsOf(planEffects(state, tree, policy, none))).toEqual([{ targetKey: treeKey, role: "acceptance" }]);
		state = step(state, failed(6), 3, policy);
		expect(state.transit.evidenceReviewCycles).toBe(1);

		state = step(state, { kind: "needs_evidence_review", target: ref(4), packUrl }, 4, policy);
		expect(state.transit.stage).toMatchObject({ kind: "reviewing_evidence", cycle: 2 });
		state = step(state, failed(8), 5, policy);
		expect(state.transit.stage).toEqual({
			kind: "blocked",
			reason: "证据审查 FAIL 2 轮，超过上限 1：https://github.com/acme/app/issues/4#issuecomment-8",
		});

		const reset = retryAgenda(state, 7);
		expect(reset.transit.evidenceReviewCycles).toBe(0);
		expect(reset.transit.lastEvidenceFailVerdict).toBeNull();
	});

	test("blocking problems go to the lead, whose decision lets the transit be assessed again", () => {
		const base = settleItems(initAgenda("t", tree, 0));
		const stuck = step(base, { kind: "blocked", problems: [{ severity: "error", where: "acme/app#30", message: "test：failure" }] }, 1);
		expect(openProblems(stuck)).toEqual([{ targetKey: treeKey, reason: "acme/app#30: test：failure" }]);
		const directed = applyDirection(stuck, { targetKey: treeKey, instruction: "rerun the check", waitingOn: null }, 2);
		expect(openProblems(directed)).toEqual([]);
		expect(directed.transit.guidance).toBe("rerun the check");
		expect(directed.lead.decisions).toEqual([
			{ at: 2, targetKey: treeKey, problem: "acme/app#30: test：failure", instruction: "rerun the check" },
		]);
		const recovered = step(directed, { kind: "ready_to_land", treePrs: [{ repo, pr: ref(30) }], repos: [repo] }, 3);
		expect(recovered.transit.stage.kind).toBe("landing");
	});

	test("a blocked transit is not overwritten by later assessments until the root closes", () => {
		const blocked = applyResult(
			settleItems(initAgenda("t", tree, 0)),
			{ kind: "action_blocked", targetKey: treeKey, reason: "中转 PR 落盘受阻" },
			1,
		);
		expect(blocked.transit.stage).toEqual({ kind: "blocked", reason: "中转 PR 落盘受阻" });
		expect(reconcileTransit(blocked.transit, { kind: "ready_to_land", treePrs: [], repos: [repo] }, DEFAULT_POLICY, 2)).toBe(
			blocked.transit,
		);
		expect(reconcileTransit(blocked.transit, { kind: "closed" }, DEFAULT_POLICY, 2).stage.kind).toBe("done");
	});

	test("stale evidence is replayed at most maxReplayAttempts times, then handed to an acceptance seat", () => {
		const policy = { ...DEFAULT_POLICY, maxReplayAttempts: 1 };
		const key = "transit:acme/app#7";
		const replayable: TransitAssessment = {
			kind: "evidence_replayable",
			target: ref(30),
			runnableCount: 1,
			manualCount: 0,
			check: check(false),
		};
		let state = step(settleItems(fresh()), replayable, 1, policy);
		expect(state.transit.stage).toEqual({ kind: "preparing_environment", target: "acme/app#30" });
		state = step(finishSeat(state, "env_prep"), replayable, 1, policy);
		expect(state.transit.stage).toEqual({ kind: "replaying_evidence", target: "acme/app#30", runnableCount: 1 });
		const [replay] = planEffects(state, graph, policy, none);
		expect(replay).toEqual({ kind: "replay_evidence", targetKey: key, ref: ref(30), mark: stageMark(state.transit.stage, null) });
		state = applyResult(state, { kind: "action_finished", targetKey: key, mark: replay!.mark, note: "still stale" }, 2);
		state = step(state, replayable, 3, policy);
		expect(state.transit.stage.kind).toBe("collecting_evidence");
		expect(seatsOf(planEffects(state, graph, policy, none))).toEqual([{ targetKey: key, role: "acceptance" }]);
	});

	test("the environment is prepared once per transit HEAD, again after an acceptance seat returns it, by the lead after three returns, and blocks when that never helps", () => {
		const policy = DEFAULT_POLICY;
		const needsEvidence = (head: string): TransitAssessment => ({
			kind: "needs_evidence",
			target: ref(30),
			reasons: ["结果 1 缺证据"],
			nextActions: [],
			check: check(false),
			openPrHeads: `acme/app@${head}`,
		});
		const returned: SeatResult = { kind: "environment_rejected", reason: "port 8080 refuses connections" };
		let state = step(settleItems(fresh()), needsEvidence(H1), 1, policy);
		expect(state.transit.stage.kind).toBe("preparing_environment");
		state = step(finishSeat(state, "env_prep"), needsEvidence(H1), 3, policy);
		expect(state.transit.stage.kind).toBe("collecting_evidence");

		state = step(finishSeat(state, "acceptance", returned), needsEvidence(H1), 4, policy);
		expect(state.transit.stage.kind).toBe("preparing_environment");
		expect(state.transit.lastError).toContain("port 8080 refuses connections");
		state = step(finishSeat(state, "env_prep"), needsEvidence(H1), 5, policy);
		expect(state.transit.stage.kind).toBe("collecting_evidence");

		const newHead = step(state, needsEvidence(H2), 6, policy);
		expect(newHead.transit.stage.kind).toBe("preparing_environment");

		for (const takeover of [false, true]) {
			state = step(finishSeat(state, "acceptance", returned), needsEvidence(H1), 7, policy);
			const [effect] = planEffects(state, graph, policy, none);
			expect(effect).toMatchObject({ kind: "launch_seat", role: "env_prep" });
			expect("takeover" in effect!).toBe(takeover);
			state = step(finishSeat(state, "env_prep"), needsEvidence(H1), 7, policy);
			expect(state.transit.stage.kind).toBe("collecting_evidence");
		}
		state = step(finishSeat(state, "acceptance", returned), needsEvidence(H1), 7, policy);
		expect(state.transit.stage).toEqual({
			kind: "blocked",
			reason: "env_prep 已被卡 4 次，主席位接手后仍未完成：采集者退回测试环境：port 8080 refuses connections",
		});
		const directed = applyDirection(state, { targetKey: state.transit.key, instruction: "reboot the testbed", waitingOn: null }, 8);
		expect(step(directed, needsEvidence(H1), 9, policy).transit.stage.kind).toBe("preparing_environment");
	});

	test("a preparation that finishes after the transit HEAD moved does not count for the new HEAD", () => {
		const evidence = (head: string): TransitAssessment => ({
			kind: "needs_evidence",
			target: ref(30),
			reasons: [],
			nextActions: [],
			check: check(false),
			openPrHeads: `acme/app@${head}`,
		});
		const before = step(settleItems(fresh()), evidence(H1), 1);
		const mark = stageMark(before.transit.stage, before.transit.openPrHeads ?? null);
		const moved = applyResult(
			step(before, evidence(H2), 2),
			{
				kind: "seat_finished",
				targetKey: before.transit.key,
				seatId: "s",
				mark,
				role: "env_prep",
				conversation: null,
				result: { kind: "handed_off", submittedPr: null },
			},
			3,
		);
		expect(step(moved, evidence(H2), 4).transit.stage.kind).toBe("preparing_environment");
	});

	test("the same transit action without progress blocks after maxRunsWithoutProgress", () => {
		const policy = { ...DEFAULT_POLICY, maxRunsWithoutProgress: 2 };
		const key = "transit:acme/app#7";
		const needsEvidence: TransitAssessment = {
			kind: "needs_evidence",
			target: ref(30),
			reasons: ["结果 1 缺证据"],
			nextActions: [],
			check: check(false),
		};
		let state = step(finishSeat(step(settleItems(fresh()), needsEvidence, 1, policy), "env_prep"), needsEvidence, 1, policy);
		for (let run = 0; run < 2; run += 1) {
			const [effect] = planEffects(state, graph, policy, none);
			expect(effect?.kind).toBe("launch_seat");
			state = applyResult(
				state,
				{
					kind: "seat_finished",
					targetKey: key,
					seatId: `s${run}`,
					mark: effect!.mark,
					role: "acceptance",
					conversation: conversation("sess"),
					result: { kind: "handed_off", submittedPr: null },
				},
				2,
			);
			state = step(state, needsEvidence, 3, policy);
		}
		expect(state.transit.stage.kind).toBe("blocked");
		expect(state.transit.conversations).toEqual({ acceptance: conversation("sess") });
		expect(planEffects(state, graph, policy, none)).toMatchObject([{ kind: "launch_seat", role: "lead" }]);
	});

	test("waiting_merge_queue preserves runs, clears lastError, plans no effects, and keeps the agenda running", () => {
		const ready: TransitAssessment = {
			kind: "ready_to_land",
			treePrs: [{ repo, pr: ref(30) }],
			repos: [repo],
			openPrHeads: `acme/app@${H1}`,
		};
		let state = step(settleItems(initAgenda("t", tree, 0)), ready, 1);
		const [land] = planEffects(state, tree, DEFAULT_POLICY, none);
		expect(land?.kind).toBe("land_transit");
		state = applyResult(state, { kind: "action_finished", targetKey: treeKey, mark: land!.mark, note: "transient error" }, 2);
		expect(state.transit.runs).toEqual({ mark: land!.mark, count: 1 });
		expect(state.transit.lastError).toBe("transient error");

		const queued: TransitAssessment = {
			kind: "waiting_merge_queue",
			prs: [
				{ pr: ref(30), mode: "native", state: "QUEUED" },
				{ pr: { repo: { owner: "acme", name: "lib" }, number: 31 }, mode: "label", state: "processing" },
			],
			openPrHeads: `acme/app@${H1}`,
		};
		state = step(state, queued, 3);
		expect(state.transit.stage).toEqual({
			kind: "waiting_merge_queue",
			prs: ["acme/app#30 (native:QUEUED)", "acme/lib#31 (label:processing)"],
		});
		expect(state.transit.runs).toEqual({ mark: land!.mark, count: 1 });
		expect(state.transit.lastError).toBeNull();
		expect(planEffects(state, tree, DEFAULT_POLICY, none)).toEqual([]);
		expect(deriveAgendaStatus(state, tree, DEFAULT_POLICY, none)).toBe("running");

		const rev = state.transit.revision;
		state = step(state, queued, 4);
		expect(state.transit.revision).toBe(rev);
		expect(state.transit.updatedAt).toBe(3);
	});

	test("transit runs bind to openPrHeads so distinct HEAD cycles succeed while same-HEAD loops block after maxRunsWithoutProgress", () => {
		const policy = { ...DEFAULT_POLICY, maxRunsWithoutProgress: 2, maxCiFixCycles: 10 };
		let state = settleItems(initAgenda("t", tree, 0));

		for (let cycle = 1; cycle <= 4; cycle += 1) {
			const sha = String(cycle).padStart(40, "0");
			const heads = `acme/app@${sha}`;
			const ready: TransitAssessment = { kind: "ready_to_land", treePrs: [{ repo, pr: ref(30) }], repos: [repo], openPrHeads: heads };
			const queued: TransitAssessment = {
				kind: "waiting_merge_queue",
				prs: [{ pr: ref(30), mode: "label", state: "ready" }],
				openPrHeads: heads,
			};
			state = step(state, ready, cycle * 10, policy);
			expect(state.transit.stage).toEqual({ kind: "landing", treePrs: ["acme/app#30"] });
			const [land] = planEffects(state, tree, policy, none);
			expect(land?.kind).toBe("land_transit");
			expect(land?.mark).toContain(heads);
			state = applyResult(state, { kind: "action_finished", targetKey: treeKey, mark: land!.mark, note: null }, cycle * 10 + 1);

			state = step(state, queued, cycle * 10 + 2, policy);
			expect(state.transit.stage.kind).toBe("waiting_merge_queue");
			expect(state.transit.runs).toEqual({ mark: land!.mark, count: 1 });
			expect(state.transit.lastError).toBeNull();

			state = step(state, ciFailed(heads), cycle * 10 + 3, policy);
			expect(state.transit.stage.kind).toBe("fixing_ci");
			state = step(state, { kind: "waiting_ci", reasons: ["acme/app#30 test：pending"], openPrHeads: heads }, cycle * 10 + 4, policy);
			expect(state.transit.stage.kind).toBe("waiting_ci");
		}

		const sameHead = `acme/app@${"9".repeat(40)}`;
		const sameReady: TransitAssessment = {
			kind: "ready_to_land",
			treePrs: [{ repo, pr: ref(30) }],
			repos: [repo],
			openPrHeads: sameHead,
		};
		const sameQueued: TransitAssessment = {
			kind: "waiting_merge_queue",
			prs: [{ pr: ref(30), mode: "label", state: "ready" }],
			openPrHeads: sameHead,
		};
		state = step(state, sameReady, 99, policy);
		expect(state.transit.stage).toEqual({ kind: "landing", treePrs: ["acme/app#30"] });
		for (let loop = 0; loop < 2; loop += 1) {
			const [land] = planEffects(state, tree, policy, none);
			state = applyResult(state, { kind: "action_finished", targetKey: treeKey, mark: land!.mark, note: null }, 100 + loop * 3);
			state = step(state, sameQueued, 101 + loop * 3, policy);
			state = step(state, sameReady, 102 + loop * 3, policy);
		}
		expect(state.transit.stage.kind).toBe("blocked");
	});

	test("needs_queue_begin plans begin_queue_transaction, preserves runs across waiting_merge_queue, and bounds retries on failure", () => {
		const policy = { ...DEFAULT_POLICY, maxRunsWithoutProgress: 2 };
		const begin: TransitAssessment = { kind: "needs_queue_begin", prs: [ref(30)], openPrHeads: `acme/app@${H1}` };
		let state = step(settleItems(initAgenda("t", tree, 0)), begin, 1, policy);
		expect(state.transit.stage).toEqual({ kind: "beginning_queue_transaction", prs: [ref(30)] });
		const [effect] = planEffects(state, tree, policy, none);
		expect(effect).toEqual({
			kind: "begin_queue_transaction",
			targetKey: treeKey,
			prs: [ref(30)],
			mark: stageMark(state.transit.stage, `acme/app@${H1}`),
		});
		expect(deriveAgendaStatus(state, tree, policy, none)).toBe("running");

		state = applyResult(state, { kind: "action_finished", targetKey: treeKey, mark: effect!.mark, note: null }, 2);
		state = step(
			state,
			{ kind: "waiting_merge_queue", prs: [{ pr: ref(30), mode: "label", state: "queued_for_turn" }], openPrHeads: `acme/app@${H1}` },
			3,
			policy,
		);
		expect(state.transit.stage).toEqual({
			kind: "waiting_merge_queue",
			prs: ["acme/app#30 (label:queued_for_turn)"],
		});
		expect(state.transit.runs).toEqual({ mark: effect!.mark, count: 1 });
		expect(state.transit.lastError).toBeNull();

		let stuck = step(settleItems(initAgenda("t", tree, 0)), begin, 10, policy);
		for (let i = 0; i < 2; i += 1) {
			const [e] = planEffects(stuck, tree, policy, none);
			stuck = applyResult(stuck, { kind: "action_finished", targetKey: treeKey, mark: e!.mark, note: "api error" }, 11 + i);
			stuck = step(stuck, begin, 12 + i, policy);
		}
		expect(stuck.transit.stage.kind).toBe("blocked");
	});

	test("blocked with releaseQueuePrs plans release_queue_transaction before it becomes a problem and bounds retries on failure", () => {
		const policy = { ...DEFAULT_POLICY, maxRunsWithoutProgress: 2 };
		const libPr = { repo: { owner: "acme", name: "lib" }, number: 31 };
		const blockedWithLocks: TransitAssessment = {
			kind: "blocked",
			problems: [{ severity: "error", where: "acme/app#30", message: "mergeable = CONFLICTING" }],
			releaseQueuePrs: [ref(30), libPr],
		};
		let state = step(settleItems(initAgenda("t", tree, 0)), blockedWithLocks, 1, policy);
		expect(state.transit.stage).toEqual({
			kind: "releasing_queue_transaction",
			prs: [ref(30), libPr],
			reason: "acme/app#30: mergeable = CONFLICTING",
		});
		const [effect] = planEffects(state, tree, policy, none);
		expect(effect).toEqual({
			kind: "release_queue_transaction",
			targetKey: treeKey,
			prs: [ref(30), libPr],
			mark: stageMark(state.transit.stage, null),
		});
		expect(deriveAgendaStatus(state, tree, policy, none)).toBe("running");

		state = applyResult(state, { kind: "action_finished", targetKey: treeKey, mark: effect!.mark, note: null }, 2);
		state = step(
			state,
			{ kind: "blocked", problems: [{ severity: "error", where: "acme/app#30", message: "mergeable = CONFLICTING" }] },
			3,
			policy,
		);
		expect(state.transit.stage).toEqual({ kind: "blocked", reason: "acme/app#30: mergeable = CONFLICTING" });
		expect(seatsOf(planEffects(state, tree, policy, none))).toEqual([{ targetKey: "lead:acme/app#1", role: "lead" }]);
		expect(deriveAgendaStatus(state, tree, policy, none)).toBe("running");

		let stuck = step(settleItems(initAgenda("t", tree, 0)), blockedWithLocks, 10, policy);
		for (let i = 0; i < 2; i += 1) {
			const [e] = planEffects(stuck, tree, policy, none);
			stuck = applyResult(stuck, { kind: "action_finished", targetKey: treeKey, mark: e!.mark, note: "api error" }, 11 + i);
			stuck = step(stuck, blockedWithLocks, 12 + i, policy);
		}
		expect(stuck.transit.stage.kind).toBe("blocked");
	});

	test("needs_transit_pr_sync plans sync_transit_prs and bounds retries on failure", () => {
		const policy = { ...DEFAULT_POLICY, maxRunsWithoutProgress: 2 };
		const syncAssessment: TransitAssessment = {
			kind: "needs_transit_pr_sync",
			prs: [{ pr: ref(30), missing: [ref(21)] }],
		};
		let state = step(settleItems(initAgenda("t", tree, 0)), syncAssessment, 1, policy);
		expect(state.transit.stage).toEqual({
			kind: "syncing_transit_prs",
			prs: [ref(30)],
			missing: ["acme/app#21"],
		});
		const [effect] = planEffects(state, tree, policy, none);
		expect(effect).toEqual({
			kind: "sync_transit_prs",
			targetKey: treeKey,
			rootRef: ref(1),
			prs: [ref(30)],
			mark: stageMark(state.transit.stage, null),
		});
		expect(deriveAgendaStatus(state, tree, policy, none)).toBe("running");

		for (let i = 0; i < 2; i += 1) {
			const [e] = planEffects(state, tree, policy, none);
			state = applyResult(state, { kind: "action_finished", targetKey: treeKey, mark: e!.mark, note: "edit failed" }, 2 + i);
			state = step(state, syncAssessment, 3 + i, policy);
		}
		expect(state.transit.stage.kind).toBe("blocked");
	});
});

describe("transit CI repair", () => {
	const key = "transit:acme/app#7";
	const head = (sha: string): string => `acme/app@${sha}`;
	const H3 = "c".repeat(40);

	test("CI budget counts distinct failing transit HEADs, not reconcile passes, and stops at maxCiFixCycles", () => {
		let state = settleItems(fresh());
		for (let i = 0; i < 4; i += 1) state = step(state, ciFailed(head(H1)), i);
		expect(state.transit.ciFixCycles).toBe(1);
		expect(state.transit.lastFailedHead).toBe(head(H1));
		expect(state.transit.stage).toEqual({ kind: "fixing_ci", head: head(H1), failedChecks: ["test"], prs: ["acme/app#30"], cycle: 1 });
		const revision = state.transit.revision;
		state = step(state, ciFailed(head(H1)), 9);
		expect(state.transit.revision).toBe(revision);

		expect(seatsOf(planEffects(state, graph, DEFAULT_POLICY, none))).toEqual([{ targetKey: key, role: "ci_fix" }]);
		expect(planEffects(state, graph, DEFAULT_POLICY, new Map([[key, "launch_seat"]]))).toEqual([]);

		state = step(state, ciFailed(head(H2)), 10);
		expect(state.transit.ciFixCycles).toBe(2);
		expect(state.transit.stage).toEqual({ kind: "fixing_ci", head: head(H2), failedChecks: ["test"], prs: ["acme/app#30"], cycle: 2 });
		expect(seatsOf(planEffects(state, graph, DEFAULT_POLICY, none))).toEqual([{ targetKey: key, role: "ci_fix" }]);

		state = step(state, ciFailed(head(H3)), 11);
		expect(state.transit.ciFixCycles).toBe(3);
		expect(state.transit.stage.kind).toBe("blocked");
		if (state.transit.stage.kind === "blocked") {
			expect(state.transit.stage.reason).toContain("test");
			expect(state.transit.stage.reason).toContain(head(H3));
		}
		expect(seatsOf(planEffects(state, graph, DEFAULT_POLICY, none))).toEqual([{ targetKey: "lead:acme/app#7", role: "lead" }]);
		expect(deriveAgendaStatus(state, graph, DEFAULT_POLICY, none)).toBe("running");

		state = step(state, ciFailed(head(H3)), 12);
		expect(state.transit.ciFixCycles).toBe(3);
		expect(state.transit.stage.kind).toBe("blocked");
	});

	test("a CI repair seat that leaves the same failing HEAD standing blocks after maxRunsWithoutProgress", () => {
		const policy = { ...DEFAULT_POLICY, maxRunsWithoutProgress: 2 };
		let state = step(settleItems(fresh()), ciFailed(head(H1)), 1, policy);
		for (let run = 0; run < 2; run += 1) {
			const [effect] = planEffects(state, graph, policy, none);
			expect(effect?.kind).toBe("launch_seat");
			state = applyResult(
				state,
				{
					kind: "seat_finished",
					targetKey: key,
					seatId: `s${run}`,
					mark: effect!.mark,
					role: "deliver",
					conversation: null,
					result: { kind: "handed_off", submittedPr: null },
				},
				2,
			);
			state = step(state, ciFailed(head(H1)), 3, policy);
		}
		expect(state.transit.stage.kind).toBe("blocked");
		expect(state.transit.ciFixCycles).toBe(1);
		expect(seatsOf(planEffects(state, graph, policy, none))).toEqual([{ targetKey: "lead:acme/app#7", role: "lead" }]);
	});

	test("retry clears the CI budget, the failing HEAD memory and the open problem of the transit", () => {
		let state = settleItems(fresh());
		for (const sha of [H1, H2, H3]) state = step(state, ciFailed(head(sha)), 1);
		expect(state.transit.stage.kind).toBe("blocked");
		state = retryAgenda(state, 2);
		expect(state.transit).toMatchObject({
			stage: { kind: "waiting_items", unmerged: [] },
			ciFixCycles: 0,
			lastFailedHead: null,
			runs: null,
			lastError: null,
		});
		state = step(state, ciFailed(head(H3)), 3);
		expect(state.transit.stage).toEqual({ kind: "fixing_ci", head: head(H3), failedChecks: ["test"], prs: ["acme/app#30"], cycle: 1 });
	});

	test("a fix issue filed by the repair seat re-opens the agenda: it is not completed and the new sub-issue gets a deliver seat", () => {
		let state = step(settleItems(fresh()), ciFailed(head(H1)), 1);
		const [seat] = planEffects(state, graph, DEFAULT_POLICY, none);
		state = applyResult(
			state,
			{
				kind: "seat_finished",
				targetKey: key,
				seatId: "s0",
				mark: seat!.mark,
				role: "ci_fix",
				conversation: null,
				result: { kind: "handed_off", submittedPr: null },
			},
			2,
		);

		const fix = node(8, { parent: ref(7) });
		const grown = { ...graph, nodes: [spec, fix] };
		state = syncGraph(state, grown, 3);
		expect(Object.keys(state.items)).toEqual([spec.key, fix.key]);
		expect(state.items[fix.key]!.stage.kind).toBe("pending_deps");
		expect(state.items[spec.key]!.stage.kind).toBe("merged_to_transit");
		expect(deriveAgendaStatus(state, grown, DEFAULT_POLICY, none)).not.toBe("completed");

		state = withItem(
			state,
			reconcileItem(state.items[fix.key]!, assessed({ kind: "needs_implementation", pr: null, reason: "修 CI" }), DEFAULT_POLICY, 4),
		);
		state = step(state, { kind: "waiting_items", unmerged: [fix.key] }, 4);
		expect(seatsOf(planEffects(state, grown, DEFAULT_POLICY, none))).toEqual([{ targetKey: fix.key, role: "deliver" }]);
		expect(deriveAgendaStatus(state, grown, DEFAULT_POLICY, none)).toBe("running");

		state = withItem(state, { ...state.items[fix.key]!, stage: { kind: "merged_to_transit", mergeCommit: H2, prNumber: 21 } });
		state = step(state, ciFailed(head(H2)), 5);
		expect(state.transit.ciFixCycles).toBe(2);
		expect(state.transit.stage.kind).toBe("fixing_ci");
	});
});

describe("single-issue root", () => {
	const key = "transit:acme/app#7";

	test("the root is a delivery item and the transit root under separate target keys that never interfere", () => {
		let state = fresh();
		expect(state.transit.key).toBe(key);
		expect(Object.keys(state.items)).toEqual([spec.key]);

		state = withItem(
			state,
			reconcileItem(state.items[spec.key]!, assessed({ kind: "needs_implementation", pr: null, reason: "x" }), DEFAULT_POLICY, 1),
		);
		state = step(state, { kind: "waiting_items", unmerged: [spec.key] }, 1);
		expect(seatsOf(planEffects(state, graph, DEFAULT_POLICY, none))).toEqual([{ targetKey: spec.key, role: "deliver" }]);

		const [seat] = planEffects(state, graph, DEFAULT_POLICY, none);
		state = applyResult(
			state,
			{
				kind: "seat_finished",
				targetKey: spec.key,
				seatId: "s0",
				mark: seat!.mark,
				role: "deliver",
				conversation: conversation("item-session"),
				result: { kind: "handed_off", submittedPr: ref(12) },
			},
			2,
		);
		expect(state.items[spec.key]!.runs?.count).toBe(1);
		expect(state.items[spec.key]!.conversations).toEqual({ deliver: conversation("item-session") });
		expect(state.transit.runs).toBeNull();
		expect(state.transit.conversations).toEqual({});

		state = settleItems(state);
		state = step(state, { kind: "needs_transit_prs", missingRepos: [repo] }, 3);
		const open: readonly ConductorEffect[] = [
			{ kind: "open_transit_prs", targetKey: key, rootRef: spec.ref, repos: [repo], mark: stageMark(state.transit.stage, null) },
		];
		expect(planEffects(state, graph, DEFAULT_POLICY, none)).toEqual(open);
		expect(planEffects(state, graph, DEFAULT_POLICY, new Map([[spec.key, "land_pr"]]))).toEqual(open);
		expect(planEffects(state, graph, DEFAULT_POLICY, new Map([[key, "open_transit_prs"]]))).toEqual([]);

		const ran = applyResult(state, { kind: "action_finished", targetKey: key, mark: open[0]!.mark, note: "opened" }, 4);
		expect(ran.transit.runs).toEqual({ mark: open[0]!.mark, count: 1 });
		expect(ran.items[spec.key]!.runs).toEqual(state.items[spec.key]!.runs);

		const blocked = applyResult(state, { kind: "action_blocked", targetKey: key, reason: "no permission" }, 4);
		expect(blocked.transit.stage).toEqual({ kind: "blocked", reason: "no permission" });
		expect(blocked.items[spec.key]!.stage.kind).toBe("merged_to_transit");
	});

	test("the agenda of a single issue completes only once the root item is settled and its transit is done", () => {
		let state = settleItems(fresh());
		expect(deriveAgendaStatus(state, graph, DEFAULT_POLICY, none)).not.toBe("completed");
		state = step(state, { kind: "closed" }, 1);
		expect(deriveAgendaStatus(state, graph, DEFAULT_POLICY, none)).toBe("completed");
		const stillWorking = withItem(state, {
			...state.items[spec.key]!,
			stage: { kind: "reviewing", prKey: "acme/app#12", mode: "full", cycle: 1 },
		});
		expect(deriveAgendaStatus(stillWorking, graph, DEFAULT_POLICY, none)).toBe("running");
	});
});

describe("seat conversations", () => {
	const dim = { kind: "dim" as const };

	test("a running seat is recorded before it ends, every outcome keeps the record, and roles never overwrite each other", () => {
		const review = conversation("sess-review", { harness: dim });
		const started = conversation("sess-start", { harness: dim, folder: "/data/seats/a/seat-2", worktree: "/data/seats/a/seat-2/app" });
		let state = fresh();
		const finish = (over: { readonly role: SeatRole; readonly conversation: SeatConversation | null; readonly result: SeatResult }) =>
			applyResult(state, { kind: "seat_finished", targetKey: spec.key, seatId: "s", mark: "m", ...over }, 2);

		state = finish({ role: "review", conversation: review, result: { kind: "handed_off", submittedPr: null } });
		state = withActiveSeats(
			state,
			new Map([["s2", { seatId: "s2", targetKey: spec.key, role: "deliver", pid: null, revision: 1, startedAt: 3, ...started }]]),
			3,
		);
		expect(state.items[spec.key]!.conversations).toEqual({ review, deliver: started });

		const ended = { ...started, sessionId: "sess-end" };
		const outcomes: readonly SeatResult[] = [
			{ kind: "handed_off", submittedPr: null },
			{ kind: "waiting_external_deps", waitingOn: ["acme/lib#4"], reason: "x" },
			{ kind: "escalated", reason: "x" },
			{ kind: "aborted", reason: "x" },
		];
		for (const result of outcomes) {
			expect(finish({ role: "deliver", conversation: ended, result }).items[spec.key]!.conversations).toEqual({ review, deliver: ended });
			expect(finish({ role: "deliver", conversation: null, result }).items[spec.key]!.conversations).toEqual({ review, deliver: started });
		}
		expect(state.transit.conversations).toEqual({});
	});

	test("an omp seat in between leaves the record of a kept folder, so the role continues there afterwards", () => {
		const kept = conversation("sess-dim", { harness: dim });
		const seat = { seatId: "s", targetKey: spec.key, role: "deliver" as const, pid: null, revision: 1, startedAt: 3 };
		const omp: ActiveSeat = { ...seat, ...conversation("sess-omp", { folder: "/data/worktrees/a/seat-2" }) };
		const during = withActiveSeats(withActiveSeats(fresh(), new Map([["s", { ...seat, ...kept }]]), 2), new Map([["s", omp]]), 3);
		const after = applyResult(
			during,
			{
				kind: "seat_finished",
				targetKey: spec.key,
				seatId: "s",
				mark: "m",
				role: "deliver",
				conversation: seatConversation(omp, "sess-omp"),
				result: { kind: "handed_off", submittedPr: null },
			},
			4,
		);
		const { conversations } = after.items[spec.key]!;
		expect(continuableConversation(conversations, "deliver", omp.harness, "acme/app")).toBeNull();
		expect(continuableConversation(conversations, "deliver", dim, "acme/app")).toEqual(kept);
	});

	test("retry and a stopped daemon keep the conversations, forgetConversations drops them", () => {
		const state = applyResult(
			fresh(),
			{
				kind: "seat_finished",
				targetKey: spec.key,
				seatId: "s",
				mark: "m",
				role: "deliver",
				conversation: conversation("sess", { harness: dim }),
				result: { kind: "escalated", reason: "x" },
			},
			2,
		);
		expect(retryAgenda(state, 3).items[spec.key]!.conversations.deliver?.sessionId).toBe("sess");
		const stopped = stopAgenda(state, 3);
		expect(stopped.status).toBe("stopped");
		expect(stopped.items[spec.key]!.conversations.deliver?.sessionId).toBe("sess");
		expect(forgetConversations(stopped).items[spec.key]!.conversations).toEqual({});
	});
});

describe("pause and pending persistence", () => {
	test("initPendingAgenda persists launch before first graph load and pauseAgenda preserves all progress without bumping runs", () => {
		const launch = {
			configPath: "/tmp/c.yml",
			harness: { kind: "omp" as const, profile: "tally" },
			promptsDir: null,
			workspace: "/tmp/ws",
			repos: {},
			env: { FOO: "bar" },
		};
		const pending = initPendingAgenda("acme__app__7", spec.key, 10, launch);
		expect(pending.version).toBe(3);
		expect(pending.status).toBe("running");
		expect(pending.launch).toEqual(launch);
		expect(pending.pausedAt).toBeNull();

		let state = syncGraph(pending, graph, 11);
		state = withItem(
			state,
			reconcileItem(state.items[spec.key]!, assessed({ kind: "needs_implementation", pr: prSnap(12), reason: "fix" }), DEFAULT_POLICY, 12),
		);
		state = applyResult(
			state,
			{
				kind: "seat_finished",
				targetKey: spec.key,
				seatId: "s1",
				mark: stageMark(state.items[spec.key]!.stage, H1),
				role: "deliver",
				conversation: conversation("sess-paused"),
				result: { kind: "aborted", reason: "" },
			},
			13,
		);
		expect(state.items[spec.key]!.runs).toBeNull();
		expect(state.items[spec.key]!.lastError).toBeNull();
		expect(state.items[spec.key]!.conversations).toEqual({ deliver: conversation("sess-paused") });

		const paused = pauseAgenda(state, 14);
		expect(paused.status).toBe("paused");
		expect(paused.pausedAt).toBe(14);
		expect(paused.activeSeats).toEqual({});
		expect(paused.launch).toEqual(launch);
		expect(paused.items[spec.key]!.prRef).toEqual(ref(12));
		expect(paused.items[spec.key]!.conversations).toEqual({ deliver: conversation("sess-paused") });
		expect(deriveAgendaStatus(paused, graph, DEFAULT_POLICY, none)).toBe("paused");

		const retried = retryAgenda(paused, 15);
		expect(retried.status).toBe("running");
		expect(retried.pausedAt).toBeNull();
		expect(retried.launch).toEqual(launch);
	});
});

describe("wait-state stall detection and lastProgressAt", () => {
	const stallPolicy = { ...DEFAULT_POLICY, waitStallTimeoutSeconds: 60, queueWaitStallTimeoutSeconds: 180 };

	test("lastProgressAt follows authoritative state transitions and ignores poll updatedAt heartbeats", () => {
		let state = initAgenda("acme__app__7", graph, 1000);
		expect(lastProgressAt(state)).toBe(1000);
		state = { ...state, updatedAt: 50_000 };
		expect(lastProgressAt(state)).toBe(1000);

		state = withItem(
			state,
			reconcileItem(state.items[spec.key]!, assessed({ kind: "waiting_mergeable", pr: prSnap(12) }), stallPolicy, 2000),
		);
		expect(lastProgressAt(state)).toBe(2000);
		state = withItem(
			state,
			reconcileItem(state.items[spec.key]!, assessed({ kind: "waiting_mergeable", pr: prSnap(12) }), stallPolicy, 90_000),
		);
		state = { ...state, updatedAt: 90_000 };
		expect(lastProgressAt(state)).toBe(2000);

		state = {
			...state,
			activeSeats: {
				s1: {
					seatId: "s1",
					targetKey: spec.key,
					role: "deliver",
					harness: { kind: "omp", profile: "tally" },
					repo: "acme/app",
					folder: "/tmp",
					worktree: "/tmp/w",
					sessionId: null,
					pid: 1,
					revision: 1,
					startedAt: 5000,
				},
			},
		};
		expect(lastProgressAt(state)).toBe(5000);
	});

	test("detectWaitStall escalates waiting_merge_queue using queueWaitStallTimeoutSeconds and waiting_ci/waiting_mergeable using waitStallTimeoutSeconds", () => {
		const c2 = child(2);
		const tree = treeGraph([c2], null);
		let mq = settleItems(initAgenda("t", tree, 1000));
		mq = step(mq, { kind: "waiting_merge_queue", prs: [{ pr: ref(30), mode: "label", state: "queued_for_turn" }] }, 10_000, stallPolicy);
		expect(detectWaitStall(mq, tree, stallPolicy, none, 70_000)).toBeNull();
		expect(detectWaitStall(mq, tree, stallPolicy, none, 189_999)).toBeNull();
		expect(detectWaitStall(mq, tree, stallPolicy, new Map([[mq.transit.key, "land_transit"]]), 300_000)).toBeNull();
		const mqStall = detectWaitStall(mq, tree, stallPolicy, none, 190_000);
		expect(mqStall).not.toBeNull();
		expect(mqStall?.stage).toBe("waiting_merge_queue");
		expect(mqStall?.prs).toEqual(["acme/app#30 (label:queued_for_turn)"]);
		expect(mqStall?.stalledSeconds).toBe(180);
		expect(mqStall?.thresholdSeconds).toBe(180);
		expect(mqStall?.lastProgressAt).toBe(10_000);
		const blockedMq = escalateWaitStall(mq, mqStall!, 190_000);
		expect(blockedMq.transit.stage.kind).toBe("blocked");
		expect(deriveAgendaStatus(blockedMq, tree, stallPolicy, none)).toBe("running");

		const resumedMq = resumeWaitTimestamps(mq, 185_000);
		expect(detectWaitStall(resumedMq, tree, stallPolicy, none, 190_000)).toBeNull();

		let ci = settleItems(initAgenda("t", tree, 1000));
		ci = step(ci, { kind: "waiting_ci", reasons: ["acme/app#30 test：pending"] }, 10_000, stallPolicy);
		const ciStall = detectWaitStall(ci, tree, stallPolicy, none, 75_000);
		expect(ciStall?.stage).toBe("waiting_ci");
		expect(ciStall?.prs).toEqual(["acme/app#30"]);
		expect(ciStall?.stalledSeconds).toBe(65);

		let wm = initAgenda("acme__app__7", graph, 1000);
		wm = withItem(wm, reconcileItem(wm.items[spec.key]!, assessed({ kind: "waiting_mergeable", pr: prSnap(12) }), stallPolicy, 10_000));
		const wmStall = detectWaitStall(wm, graph, stallPolicy, none, 70_000);
		expect(wmStall?.stage).toBe("waiting_mergeable");
		expect(wmStall?.prs).toEqual(["acme/app#12"]);
		const blockedWm = escalateWaitStall(wm, wmStall!, 70_000);
		expect(blockedWm.items[spec.key]!.stage.kind).toBe("blocked");
	});
});

describe("autonomous transit conflict resolution and delivery land conflicts", () => {
	const c2 = child(2);
	const tree = treeGraph([c2], null);
	const treeKey = "transit:acme/app#1";
	const libRepo = { owner: "acme", name: "lib" };
	const webRepo = { owner: "acme", name: "web" };
	const cliRepo = { owner: "acme", name: "cli" };
	const H3 = "c".repeat(40);
	const H4 = "d".repeat(40);

	const conflictFor = (r: { owner: string; name: string }, num: number, head: string, detail = "conflict in a.ts") => ({
		pr: { repo: r, number: num },
		repo: r,
		baseBranch: "main",
		headRefName: "tree/acme-app-1",
		headRefOid: head,
		detail,
	});

	test("needs_queue_release releases high-rank locks, while needs_conflict_resolution launches conflict_fix directly inside held locks and bounds per-PR cycles", () => {
		const c1 = conflictFor(repo, 30, H1, "src/app.ts");
		const c2Pr = conflictFor(libRepo, 31, H1, "src/lib.ts");
		const c3Pr = conflictFor(webRepo, 32, H1, "src/web.ts");
		const c4Pr = conflictFor(cliRepo, 33, H1, "src/cli.ts");

		let state = settleItems(initAgenda("t", tree, 0));
		state = step(
			state,
			{
				kind: "needs_queue_release",
				prs: [c2Pr.pr],
				reason: "rank inversion release",
			},
			1,
		);
		expect(state.transit.stage).toEqual({
			kind: "releasing_queue_transaction",
			prs: [c2Pr.pr],
			reason: "rank inversion release",
		});
		const [relEffect] = planEffects(state, tree, DEFAULT_POLICY, none);
		expect(relEffect?.kind).toBe("release_queue_transaction");

		state = applyResult(state, { kind: "action_finished", targetKey: treeKey, mark: relEffect!.mark, note: null }, 2);
		for (const [idx, remaining] of [[c1, c2Pr, c3Pr, c4Pr], [c2Pr, c3Pr, c4Pr], [c3Pr, c4Pr], [c4Pr]].entries()) {
			state = step(
				state,
				{
					kind: "needs_conflict_resolution",
					head: `${remaining[0]!.repo.owner}/${remaining[0]!.repo.name}@${remaining[0]!.headRefOid}`,
					conflicts: remaining,
				},
				10 + idx,
			);
			expect(state.transit.stage).toEqual({
				kind: "resolving_conflicts",
				pr: remaining[0]!.pr,
				repo: remaining[0]!.repo,
				baseBranch: "main",
				headRefName: "tree/acme-app-1",
				head: remaining[0]!.headRefOid,
				detail: remaining[0]!.detail,
				remainingCount: remaining.length,
				cycle: 1,
			});
			expect(state.transit.conflictFixCycles).toBe(1);
			const effects = planEffects(state, tree, DEFAULT_POLICY, none);
			expect(effects).toHaveLength(1);
			expect(effects[0]?.kind).toBe("launch_seat");
			if (effects[0]?.kind === "launch_seat") {
				expect(effects[0].role).toBe("conflict_fix");
				expect(effects[0].targetKey).toBe(treeKey);
			}
		}

		let stuck = settleItems(initAgenda("t", tree, 0));
		for (const [i, head] of [H1, H2, H3].entries()) {
			stuck = step(
				stuck,
				{ kind: "needs_conflict_resolution", head: `acme/app@${head}`, conflicts: [conflictFor(repo, 30, head)] },
				20 + i,
			);
			expect(stuck.transit.stage.kind).toBe("resolving_conflicts");
			expect(stuck.transit.conflictFixCycles).toBe(i + 1);
		}
		stuck = step(stuck, { kind: "needs_conflict_resolution", head: `acme/app@${H4}`, conflicts: [conflictFor(repo, 30, H4)] }, 25);
		expect(stuck.transit.stage.kind).toBe("blocked");
		expect(deriveAgendaStatus(stuck, tree, DEFAULT_POLICY, none)).toBe("running");
	});

	test("two PRs that conflict in turn each reach their own limit", () => {
		let state = settleItems(initAgenda("t", tree, 0));
		for (const [i, head] of [H1, H2, H3].entries()) {
			for (const [j, other] of [repo, libRepo].entries()) {
				const conflict = conflictFor(other, 30 + j, head);
				state = step(state, { kind: "needs_conflict_resolution", head: `${other.name}@${head}`, conflicts: [conflict] }, 2 * i + j);
				expect(state.transit.stage).toMatchObject({ kind: "resolving_conflicts", cycle: i + 1 });
			}
		}
		state = step(state, { kind: "needs_conflict_resolution", head: `app@${H4}`, conflicts: [conflictFor(repo, 30, H4)] }, 9);
		expect(state.transit.stage.kind).toBe("blocked");
	});

	test("conflicts of one PR that return after each push and re-queue still end at the lead", () => {
		let state = settleItems(initAgenda("t", tree, 0));
		const stages: string[] = [];
		for (const [i, head] of [H1, H2, H3, H4].entries()) {
			const conflict = conflictFor(repo, 30, head);
			state = step(state, { kind: "needs_queue_begin", prs: [conflict.pr] }, 20 + 2 * i);
			state = step(state, { kind: "needs_conflict_resolution", head: `acme/app@${head}`, conflicts: [conflict] }, 21 + 2 * i);
			stages.push(state.transit.stage.kind);
		}
		expect(stages).toEqual(["resolving_conflicts", "resolving_conflicts", "resolving_conflicts", "blocked"]);
	});

	test("markItemConflict transitions a conflicting delivery item directly to implementing while keeping prRef/prHead/prBranch and bounding retries", () => {
		const policy = { ...DEFAULT_POLICY, maxRunsWithoutProgress: 2 };
		let state = initAgenda("acme__app__7", graph, 0);
		state = withItem(state, reconcileItem(state.items[spec.key]!, assessed({ kind: "ready_to_land", pr: prSnap(12) }), policy, 1));
		const item = state.items[spec.key]!;
		const conflicted = markItemConflict(item, ["src/a.ts", "src/b.ts"], policy, 2);
		expect(conflicted.stage).toEqual({
			kind: "implementing",
			prKey: "acme/app#12",
			reason: "PR acme/app#12 rebase 冲突（src/a.ts, src/b.ts），需 rebase 到目标分支解决冲突",
		});
		expect(conflicted.prRef).toEqual(item.prRef);
		expect(conflicted.prHead).toBe(item.prHead);
		expect(conflicted.prBranch).toBe(item.prBranch);
	});
});

describe("fail-closed dependency partitioning and waiting_external_deps transitions", () => {
	const c2 = child(2);
	const c3 = child(3, { dependsOn: [ref(2), { repo: { owner: "acme", name: "upstream" }, number: 9 }] });
	const tree = treeGraph([c2, c3], null);
	const treeKey = "transit:acme/app#1";
	const extRef = { repo: { owner: "acme", name: "upstream" }, number: 9 };
	const extKey = "acme/upstream#9";

	test("partitionDependencies and unsatisfiedDependencies fail closed on external deps and respect closedExternalKeys", () => {
		const dupSpec = child(3, { dependsOn: [ref(2), extRef, extRef, ref(1)] });
		const state = initAgenda("t", tree, 0);
		const inTreeKeys = new Set([tree.rootKey, c2.key, c3.key]);

		expect(partitionDependencies(dupSpec, state.items, inTreeKeys)).toEqual({
			inTree: [c2.key],
			external: [extKey],
		});
		expect(unsatisfiedDependencies(c3, state.items)).toEqual([c2.key, extKey]);

		const closed = new Set([extKey]);
		expect(partitionDependencies(dupSpec, state.items, inTreeKeys, closed)).toEqual({
			inTree: [c2.key],
			external: [],
		});
		expect(unsatisfiedDependencies(c3, state.items, closed)).toEqual([c2.key]);

		const settled = settleItems(state);
		expect(partitionDependencies(dupSpec, settled.items, inTreeKeys)).toEqual({
			inTree: [],
			external: [extKey],
		});
		expect(unsatisfiedDependencies(c3, settled.items)).toEqual([extKey]);
		expect(unsatisfiedDependencies(c3, settled.items, closed)).toEqual([]);
	});

	test("applyResult handles seat waiting_external_deps on item and transit, merges waitingOn, clears seat, and preserves state across reconcile", () => {
		let state = initAgenda("t", tree, 10);
		state = withItem(
			state,
			reconcileItem(state.items[c2.key]!, assessed({ kind: "needs_implementation", pr: null, reason: "go" }), DEFAULT_POLICY, 11),
		);
		state = withItem(
			state,
			reconcileItem(state.items[c3.key]!, assessed({ kind: "needs_implementation", pr: null, reason: "go" }), DEFAULT_POLICY, 11),
		);
		state = {
			...state,
			activeSeats: {
				s1: {
					seatId: "s1",
					targetKey: c2.key,
					role: "deliver",
					harness: { kind: "omp", profile: "tally" },
					repo: "acme/app",
					folder: "/w",
					worktree: "/w/1",
					sessionId: "sess-1",
					pid: 101,
					revision: 1,
					startedAt: 12,
				},
				s2: {
					seatId: "s2",
					targetKey: c3.key,
					role: "deliver",
					harness: { kind: "omp", profile: "tally" },
					repo: "acme/app",
					folder: "/w",
					worktree: "/w/2",
					sessionId: "sess-2",
					pid: 102,
					revision: 1,
					startedAt: 12,
				},
			},
		};
		const prevRev = state.items[c2.key]!.revision;
		const afterItemWait = applyResult(
			state,
			{
				kind: "seat_finished",
				targetKey: c2.key,
				seatId: "s1",
				mark: "m1",
				role: "deliver",
				conversation: conversation("sess-1-new"),
				result: {
					kind: "waiting_external_deps",
					waitingOn: [extKey, extKey],
					reason: "upstream API still open",
				},
			},
			20,
		);
		expect(afterItemWait.items[c2.key]!.stage).toEqual({
			kind: "waiting_external_deps",
			waitingOn: [extKey],
			reason: "upstream API still open",
		});
		expect(afterItemWait.items[c2.key]!.revision).toBe(prevRev + 1);
		expect(afterItemWait.items[c2.key]!.conversations).toEqual({ deliver: conversation("sess-1-new") });
		expect(afterItemWait.items[c2.key]!.runs).toBeNull();
		expect(afterItemWait.waitingOn).toEqual([extKey]);
		expect(Object.keys(afterItemWait.activeSeats)).toEqual(["s2"]);
		expect(deriveAgendaStatus(afterItemWait, tree, DEFAULT_POLICY, none)).toBe("running");

		const preservedItem = reconcileItem(
			afterItemWait.items[c2.key]!,
			assessed({ kind: "needs_implementation", pr: null, reason: "still open" }),
			DEFAULT_POLICY,
			21,
		);
		expect(preservedItem).toBe(afterItemWait.items[c2.key]!);
		expect(reconcileItem(afterItemWait.items[c2.key]!, { kind: "waiting", waitingOn: [] }, DEFAULT_POLICY, 21)).toBe(
			afterItemWait.items[c2.key]!,
		);
		expect(reconcileItem(afterItemWait.items[c2.key]!, assessed({ kind: "closed" }), DEFAULT_POLICY, 21).stage.kind).toBe("done");

		const onlyWait = {
			...afterItemWait,
			activeSeats: {},
			items: {
				...afterItemWait.items,
				[c3.key]: { ...afterItemWait.items[c3.key]!, stage: { kind: "merged_to_transit" as const, mergeCommit: H1, prNumber: 21 } },
			},
		};
		expect(planEffects(onlyWait, tree, DEFAULT_POLICY, none)).toEqual([]);
		expect(deriveAgendaStatus(onlyWait, tree, DEFAULT_POLICY, none)).toBe("waiting_external_deps");

		let transitState = settleItems(initAgenda("t", tree, 10));
		transitState = step(
			transitState,
			{ kind: "needs_evidence", target: ref(1), reasons: ["need ev"], nextActions: [], check: check(false) },
			11,
		);
		const transitRev = transitState.transit.revision;
		const afterTransitWait = applyResult(
			transitState,
			{
				kind: "seat_finished",
				targetKey: treeKey,
				seatId: "st1",
				mark: "mt1",
				role: "acceptance",
				conversation: conversation("sess-acc"),
				result: {
					kind: "waiting_external_deps",
					waitingOn: [extKey, "acme/lib#4"],
					reason: "cluster fix pending",
				},
			},
			30,
		);
		expect(afterTransitWait.transit.stage).toEqual({
			kind: "waiting_external_deps",
			waitingOn: [extKey, "acme/lib#4"],
			reason: "cluster fix pending",
		});
		expect(afterTransitWait.transit.revision).toBe(transitRev + 1);
		expect(afterTransitWait.transit.conversations).toEqual({ acceptance: conversation("sess-acc") });
		expect(afterTransitWait.waitingOn).toEqual([extKey, "acme/lib#4"]);
		expect(reconcileTransit(afterTransitWait.transit, { kind: "ready_to_land", treePrs: [], repos: [repo] }, DEFAULT_POLICY, 31)).toBe(
			afterTransitWait.transit,
		);
		expect(reconcileTransit(afterTransitWait.transit, { kind: "closed" }, DEFAULT_POLICY, 31).stage.kind).toBe("done");
		expect(deriveAgendaStatus(afterTransitWait, tree, DEFAULT_POLICY, none)).toBe("waiting_external_deps");
	});

	test("parkAgendaForExternalDeps and clearAgendaExternalWait preserve merged items, cycle counters, and conversations", () => {
		let state = initAgenda("t", tree, 10);
		state = withItem(state, {
			...state.items[c2.key]!,
			stage: { kind: "merged_to_transit", mergeCommit: H1, prNumber: 20 },
			conversations: { deliver: conversation("sess-c2") },
		});
		state = withItem(state, {
			...state.items[c3.key]!,
			stage: { kind: "blocked", reason: "upstream missing" },
			reviewCycles: 2,
			runs: { mark: "m", count: 2 },
			lastError: "upstream missing",
			conversations: { deliver: conversation("sess-c3") },
		});
		state = {
			...state,
			status: "stopped",
			transit: {
				...state.transit,
				stage: { kind: "blocked", reason: "transit blocked" },
				ciFixCycles: 1,
				conflictFixCycles: 2,
				runs: { mark: "tm", count: 1 },
				lastError: "transit blocked",
				conversations: { acceptance: conversation("sess-t") },
			},
		};

		const parked = parkAgendaForExternalDeps(state, [extKey, "acme/lib#4", extKey], "queued via --after", 50);
		expect(parked.status).toBe("waiting_external_deps");
		expect(parked.waitingOn).toEqual([extKey, "acme/lib#4"]);
		expect(parked.items[c2.key]!.stage).toEqual({ kind: "merged_to_transit", mergeCommit: H1, prNumber: 20 });
		expect(parked.items[c2.key]!.conversations).toEqual({ deliver: conversation("sess-c2") });
		expect(parked.items[c3.key]!.stage).toEqual({
			kind: "waiting_external_deps",
			waitingOn: [extKey, "acme/lib#4"],
			reason: "queued via --after",
		});
		expect(parked.items[c3.key]!.conversations).toEqual({ deliver: conversation("sess-c3") });
		expect(parked.transit.stage).toEqual({
			kind: "waiting_external_deps",
			waitingOn: [extKey, "acme/lib#4"],
			reason: "queued via --after",
		});
		expect(parked.transit.conversations).toEqual({ acceptance: conversation("sess-t") });
		expect(deriveAgendaStatus(parked, tree, DEFAULT_POLICY, none)).toBe("waiting_external_deps");
		expect(detectWaitStall(parked, tree, DEFAULT_POLICY, none, 9_999_999)).toBeNull();

		const cleared = clearAgendaExternalWait(parked, 60);
		expect(cleared.status).toBe("running");
		expect(cleared.waitingOn).toEqual([]);
		expect(cleared.items[c2.key]!.stage).toEqual({ kind: "merged_to_transit", mergeCommit: H1, prNumber: 20 });
		expect(cleared.items[c3.key]!.stage).toEqual({ kind: "pending_deps", waitingOn: [] });
		expect(cleared.items[c3.key]!.runs).toBeNull();
		expect(cleared.items[c3.key]!.lastError).toBeNull();
		expect(cleared.items[c3.key]!.reviewCycles).toBe(2);
		expect(cleared.items[c3.key]!.conversations).toEqual({ deliver: conversation("sess-c3") });
		expect(cleared.transit.stage).toEqual({ kind: "waiting_items", unmerged: [c3.key] });
		expect(cleared.transit.runs).toBeNull();
		expect(cleared.transit.lastError).toBeNull();
		expect(cleared.transit.ciFixCycles).toBe(1);
		expect(cleared.transit.conflictFixCycles).toBe(2);
		expect(cleared.transit.conversations).toEqual({ acceptance: conversation("sess-t") });
	});

	test("an open problem keeps the agenda running even while it waits on external deps, and retryAgenda clears external wait", () => {
		const parked = parkAgendaForExternalDeps(initAgenda("t", tree, 10), [extKey], "waiting", 20);
		const withBlockedItem = withItem(parked, {
			...parked.items[c2.key]!,
			stage: { kind: "blocked", reason: "real failure" },
		});
		expect(deriveAgendaStatus(withBlockedItem, tree, DEFAULT_POLICY, none)).toBe("running");

		const withGraphError = { ...parked, graphErrors: ["lint error"] };
		expect(deriveAgendaStatus(withGraphError, tree, DEFAULT_POLICY, none)).toBe("running");

		const retried = retryAgenda(parked, 30);
		expect(retried.status).toBe("running");
		expect(retried.waitingOn).toEqual([]);
		expect(retried.items[c2.key]!.stage).toEqual({ kind: "pending_deps", waitingOn: [] });
		expect(retried.items[c3.key]!.stage).toEqual({ kind: "pending_deps", waitingOn: [] });
		expect(retried.transit.stage).toEqual({ kind: "waiting_items", unmerged: [] });
	});

	test("applyResult merges handed_off filedUpstream into waitingOn and healResolvedExternalWaits strips closed deps and resets waiting stages", () => {
		let state = initAgenda("t", tree, 10);
		state = applyResult(
			state,
			{
				kind: "seat_finished",
				targetKey: c2.key,
				seatId: "s1",
				mark: "m1",
				role: "deliver",
				conversation: null,
				result: {
					kind: "handed_off",
					submittedPr: ref(20),
					filedUpstream: [extKey, "acme/lib#4"],
				},
			},
			20,
		);
		expect(state.waitingOn).toEqual([extKey, "acme/lib#4"]);
		expect(state.items[c2.key]?.prRef).toEqual(ref(20));

		const parked = parkAgendaForExternalDeps(state, [extKey, "acme/lib#4"], "waiting on two upstreams", 30);
		const partial = healResolvedExternalWaits(parked, new Set([extKey]), 40);
		expect(partial.waitingOn).toEqual(["acme/lib#4"]);
		expect(partial.items[c2.key]?.stage).toEqual({
			kind: "waiting_external_deps",
			waitingOn: ["acme/lib#4"],
			reason: "waiting on two upstreams",
		});
		expect(partial.transit.stage).toEqual({
			kind: "waiting_external_deps",
			waitingOn: ["acme/lib#4"],
			reason: "waiting on two upstreams",
		});

		const healed = healResolvedExternalWaits(partial, new Set(["acme/lib#4"]), 50);
		expect(healed.waitingOn).toEqual([]);
		expect(healed.items[c2.key]?.stage).toEqual({ kind: "pending_deps", waitingOn: [] });
		expect(healed.items[c3.key]?.stage).toEqual({ kind: "pending_deps", waitingOn: [] });
		expect(healed.transit.stage).toEqual({ kind: "waiting_items", unmerged: [c2.key, c3.key] });
	});

	test("applyDirection records acceptedWaits including superseded raw keys and strips superseded keys from state.waitingOn", () => {
		let state = initAgenda("t", tree, 10);
		state = {
			...state,
			waitingOn: ["acme/other#1", "acme/child#79"],
			items: {
				...state.items,
				[c2.key]: {
					...state.items[c2.key]!,
					stage: { kind: "blocked", reason: "等待外部 issue acme/child#79 关闭，但调度池中没有任务在处理它" },
				},
			},
		};
		const directed = applyDirection(
			state,
			{
				targetKey: c2.key,
				instruction: "wait on upstream root",
				waitingOn: ["acme/root#74"],
				acceptedWaits: ["acme/root#74", "acme/child#79"],
				supersededWaits: ["acme/child#79"],
			},
			20,
		);
		expect(directed.lead.acceptedWaits).toEqual(["acme/root#74", "acme/child#79"]);
		expect(directed.waitingOn).toEqual(["acme/other#1", "acme/root#74"]);
		expect(directed.items[c2.key]?.stage).toEqual({
			kind: "waiting_external_deps",
			waitingOn: ["acme/root#74"],
			reason: "wait on upstream root",
		});
	});
});

describe("dynamic findings observability and acceptance circuit breaker", () => {
	const c2 = child(2);
	const acceptance = child(4, { kind: "integration", composed: [ref(2)] });
	const tree = treeGraph([c2], acceptance);
	const treeKey = "transit:acme/app#1";
	const needsEvidence: TransitAssessment = {
		kind: "needs_evidence",
		target: ref(4),
		reasons: ["结果 1 缺证据"],
		nextActions: ["ghc ev run acme/app#4"],
		check: check(false),
	};
	const replayable: TransitAssessment = {
		kind: "evidence_replayable",
		target: ref(4),
		runnableCount: 1,
		manualCount: 0,
		check: check(false),
	};

	test("recordDynamicFinding normalizes repo keys, tracks per-repo rework, and recordUpstreamFiled tracks upstream count", () => {
		let state = initAgenda("t", tree, 10, undefined, ["testbed:acceptance"]);
		expect(state.resources).toEqual(["testbed:acceptance"]);
		expect(state.transit.acceptanceCycles).toBe(0);
		expect(state.transit.dynamicFindings).toBe(0);
		expect(state.transit.dynamicFindingsByRepo).toEqual({});
		expect(state.transit.upstreamIssuesFiled).toBe(0);
		expect(state.transit.resourceHeldSince).toBeNull();

		const first = recordDynamicFinding(state, "Acme/App", true, 20);
		expect(first.repoCount).toBe(1);
		expect(first.acceptanceCycles).toBe(1);
		expect(first.isRepeatedRepoRework).toBe(false);
		expect(first.state.transit.dynamicFindings).toBe(1);
		expect(first.state.transit.dynamicFindingsByRepo).toEqual({ "acme/app": 1 });

		const otherRepo = recordDynamicFinding(first.state, "Acme/Harness", false, 30);
		expect(otherRepo.repoCount).toBe(1);
		expect(otherRepo.acceptanceCycles).toBe(1);
		expect(otherRepo.isRepeatedRepoRework).toBe(false);
		expect(otherRepo.state.transit.dynamicFindings).toBe(2);

		const repeat = recordDynamicFinding(otherRepo.state, "acme/app", true, 40);
		expect(repeat.repoCount).toBe(2);
		expect(repeat.acceptanceCycles).toBe(2);
		expect(repeat.isRepeatedRepoRework).toBe(true);
		expect(repeat.state.transit.dynamicFindings).toBe(3);
		expect(repeat.state.transit.dynamicFindingsByRepo).toEqual({
			"acme/app": 2,
			"acme/harness": 1,
		});

		state = recordUpstreamFiled(repeat.state, 50);
		expect(state.transit.upstreamIssuesFiled).toBe(1);
	});

	test("reconcileTransit enforces maxBugAcceptanceCycles vs maxAcceptanceCycles, maxDynamicFindingsPerRepo, releases held locks first, never blocks landing, and retryAgenda clears budgets", () => {
		const policy: ConductorPolicy = {
			...DEFAULT_POLICY,
			maxAcceptanceCycles: 4,
			maxBugAcceptanceCycles: 3,
			maxDynamicFindingsPerRepo: 3,
		};

		let state = settleItems(initAgenda("t", tree, 0));
		state = recordDynamicFinding(state, "acme/a", true, 1).state;
		state = recordDynamicFinding(state, "acme/b", true, 2).state;
		expect(acceptanceCircuitBreakReason(state.transit, policy, { isStandaloneBug: true })).toBeNull();
		expect(reconcileTransit(state.transit, needsEvidence, policy, 3, { isStandaloneBug: true }).stage.kind).toBe("preparing_environment");

		state = recordDynamicFinding(state, "acme/c", true, 4).state;
		expect(state.transit.acceptanceCycles).toBe(3);
		const treeStillAllowed = reconcileTransit(state.transit, needsEvidence, policy, 5, { isStandaloneBug: false });
		expect(treeStillAllowed.stage.kind).toBe("preparing_environment");

		const bugBrokenWithLocks = reconcileTransit(state.transit, needsEvidence, policy, 6, {
			isStandaloneBug: true,
			releaseQueuePrs: [ref(30)],
		});
		expect(bugBrokenWithLocks.stage.kind).toBe("releasing_queue_transaction");
		if (bugBrokenWithLocks.stage.kind === "releasing_queue_transaction") {
			expect(bugBrokenWithLocks.stage.prs).toEqual([ref(30)]);
			expect(bugBrokenWithLocks.stage.reason).toContain("3");
		}
		const releaseEffects = planEffects({ ...state, transit: bugBrokenWithLocks }, tree, policy, none);
		expect(releaseEffects).toEqual([
			{
				kind: "release_queue_transaction",
				targetKey: treeKey,
				prs: [ref(30)],
				mark: stageMark(bugBrokenWithLocks.stage, null),
			},
		]);

		const bugBroken = reconcileTransit(bugBrokenWithLocks, replayable, policy, 7, {
			isStandaloneBug: true,
			releaseQueuePrs: [],
		});
		expect(bugBroken.stage.kind).toBe("blocked");
		expect(deriveAgendaStatus({ ...state, transit: bugBroken }, tree, policy, none)).toBe("running");

		state = recordDynamicFinding(state, "acme/d", true, 8).state;
		expect(state.transit.acceptanceCycles).toBe(4);
		const treeBroken = reconcileTransit(state.transit, needsEvidence, policy, 9);
		expect(treeBroken.stage.kind).toBe("blocked");

		const overLimit = state.transit;
		const readyToLand: TransitAssessment = { kind: "ready_to_land", treePrs: [{ repo, pr: ref(30) }], repos: [repo] };
		expect(reconcileTransit(overLimit, readyToLand, policy, 10, { isStandaloneBug: true }).stage.kind).toBe("landing");
		expect(
			reconcileTransit(overLimit, { kind: "waiting_merge_queue", prs: [{ pr: ref(30), mode: "label", state: "ready" }] }, policy, 11, {
				isStandaloneBug: true,
			}).stage.kind,
		).toBe("waiting_merge_queue");
		expect(
			reconcileTransit(overLimit, { kind: "needs_evidence_publish", target: ref(4), reason: "齐全" }, policy, 12, {
				isStandaloneBug: true,
			}).stage.kind,
		).toBe("publishing_evidence");
		expect(reconcileTransit(treeBroken, { kind: "closed" }, policy, 13, { isStandaloneBug: true }).stage.kind).toBe("done");

		let repoState = settleItems(initAgenda("t2", tree, 0));
		repoState = recordDynamicFinding(repoState, "acme/app", false, 1).state;
		repoState = recordDynamicFinding(repoState, "acme/app", false, 2).state;
		expect(acceptanceCircuitBreakReason(repoState.transit, policy)).toBeNull();
		repoState = recordDynamicFinding(repoState, "ACME/APP", false, 3).state;
		expect(repoState.transit.acceptanceCycles).toBe(0);
		expect(repoState.transit.dynamicFindingsByRepo).toEqual({ "acme/app": 3 });
		const repoBroken = reconcileTransit(repoState.transit, needsEvidence, policy, 4);
		expect(repoBroken.stage.kind).toBe("blocked");
		if (repoBroken.stage.kind === "blocked") {
			expect(repoBroken.stage.reason).toContain("acme/app=3");
		}

		const heldBrokenState: AgendaState = {
			...repoState,
			transit: { ...repoBroken, upstreamIssuesFiled: 2, resourceHeldSince: 999 },
		};
		const retried = retryAgenda(heldBrokenState, 20);
		expect(retried.transit.stage).toEqual({ kind: "waiting_items", unmerged: [] });
		expect(retried.transit.acceptanceCycles).toBe(0);
		expect(retried.transit.dynamicFindings).toBe(0);
		expect(retried.transit.dynamicFindingsByRepo).toEqual({});
		expect(retried.transit.upstreamIssuesFiled).toBe(0);
		expect(retried.transit.resourceHeldSince).toBeNull();
		expect(reconcileTransit(retried.transit, needsEvidence, policy, 21, { isStandaloneBug: true }).stage.kind).toBe(
			"preparing_environment",
		);
	});
});

describe("resource deferral pause resets runs without relaxing real no-progress blocking", () => {
	test("pauseAgenda clears transit.runs and items[*].runs only when pausedForResource is non-null", () => {
		const policy: ConductorPolicy = { ...DEFAULT_POLICY, maxRunsWithoutProgress: 3 };
		let state = fresh();
		state = withItem(
			state,
			reconcileItem(state.items[spec.key]!, assessed({ kind: "needs_implementation", pr: prSnap(12, H1), reason: "fix" }), policy, 1),
		);
		const itemMark = stageMark(state.items[spec.key]!.stage, H1);
		state = applyResult(state, { kind: "action_finished", targetKey: spec.key, mark: itemMark, note: "retry", action: "land_pr" }, 2);
		const beginAssessment: TransitAssessment = { kind: "needs_queue_begin", prs: [ref(30)], openPrHeads: H1 };
		state = step(state, beginAssessment, 3, policy);
		const transitMark = stageMark(state.transit.stage, H1);
		state = applyResult(
			state,
			{ kind: "action_finished", targetKey: state.transit.key, mark: transitMark, note: null, action: "begin_queue_transaction" },
			4,
		);
		state = {
			...state,
			resources: ["testbed:acceptance", "lab-migration:transit"],
			transit: { ...state.transit, resourceHeldSince: 4, heldResources: ["testbed", "lab-migration"] },
		};
		expect(state.items[spec.key]!.runs).toEqual({ mark: itemMark, count: 1 });
		expect(state.transit.runs).toEqual({ mark: transitMark, count: 1 });

		const manualPause = pauseAgenda(state, 5);
		expect(manualPause.status).toBe("paused");
		expect(manualPause.pausedForResource).toBeNull();
		expect(manualPause.transit.resourceHeldSince).toBeNull();
		expect(manualPause.transit.heldResources).toEqual([]);
		expect(manualPause.items[spec.key]!.runs).toEqual({ mark: itemMark, count: 1 });
		expect(manualPause.transit.runs).toEqual({ mark: transitMark, count: 1 });

		const resourcePause = pauseAgenda(state, 6, "testbed:acceptance");
		expect(resourcePause.status).toBe("paused");
		expect(resourcePause.pausedForResource).toBe("testbed:acceptance");
		expect(resourcePause.transit.resourceHeldSince).toBeNull();
		expect(resourcePause.transit.heldResources).toEqual(["lab-migration"]);
		expect(pauseAgenda(resourcePause, 7).transit.heldResources).toEqual([]);
		expect(resourcePause.items[spec.key]!.runs).toBeNull();
		expect(resourcePause.transit.runs).toBeNull();
	});

	test("repeated pausedForResource deferrals on unchanged HEAD never hit maxRunsWithoutProgress while true no-progress still blocks", () => {
		const policy: ConductorPolicy = { ...DEFAULT_POLICY, maxRunsWithoutProgress: 3 };
		const beginAssessment: TransitAssessment = { kind: "needs_queue_begin", prs: [ref(30)], openPrHeads: H1 };
		let deferredState = settleItems(fresh());

		for (let round = 1; round <= 5; round += 1) {
			deferredState = step(deferredState, beginAssessment, round * 10, policy);
			expect(deferredState.transit.stage.kind).toBe("beginning_queue_transaction");
			const [effect] = planEffects(deferredState, graph, policy, none);
			expect(effect?.kind).toBe("begin_queue_transaction");
			deferredState = applyResult(
				deferredState,
				{
					kind: "action_finished",
					targetKey: deferredState.transit.key,
					mark: effect!.mark,
					note: null,
					action: "begin_queue_transaction",
				},
				round * 10 + 1,
			);
			expect(deferredState.transit.runs?.count).toBe(1);
			deferredState = pauseAgenda(deferredState, round * 10 + 2, "testbed:acceptance");
			expect(deferredState.transit.runs).toBeNull();
			deferredState = { ...deferredState, status: "running", pausedAt: null, pausedForResource: null };
		}
		deferredState = step(deferredState, beginAssessment, 100, policy);
		expect(deferredState.transit.stage.kind).toBe("beginning_queue_transaction");

		let stuckState = settleItems(fresh());
		for (let round = 1; round <= 3; round += 1) {
			stuckState = step(stuckState, beginAssessment, round * 10, policy);
			expect(stuckState.transit.stage.kind).toBe("beginning_queue_transaction");
			const [effect] = planEffects(stuckState, graph, policy, none);
			stuckState = applyResult(
				stuckState,
				{
					kind: "action_finished",
					targetKey: stuckState.transit.key,
					mark: effect!.mark,
					note: null,
					action: "begin_queue_transaction",
				},
				round * 10 + 1,
			);
		}
		stuckState = step(stuckState, beginAssessment, 50, policy);
		expect(stuckState.transit.stage.kind).toBe("blocked");
		expect(deriveAgendaStatus(stuckState, graph, policy, none)).toBe("running");
	});
});
