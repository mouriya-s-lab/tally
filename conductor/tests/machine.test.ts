import { describe, expect, test } from "bun:test";
import type { ItemAssessment } from "../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY } from "../src/domain/dsl.ts";
import {
	applyResult,
	deriveAgendaStatus,
	initAgenda,
	planEffects,
	reconcileClosure,
	reconcileItem,
	retryAgenda,
	stageMark,
	syncGraph,
} from "../src/domain/machine.ts";
import type { AgendaState, ConductorEffect, ItemRecord } from "../src/domain/types.ts";
import { check, child, H1, H2, node, prSnap, ref, repo, standaloneGraph, treeGraph } from "./fixtures.ts";

const none = new Map<string, ConductorEffect["kind"]>();
const spec = node(7);
const graph = standaloneGraph(spec);
const fresh = (): AgendaState => initAgenda("acme__app__7", graph, 0);
const assessed = (assessment: ItemAssessment) => ({ kind: "assessed" as const, assessment });
const withItem = (state: AgendaState, item: ItemRecord): AgendaState => ({ ...state, items: { ...state.items, [item.key]: item } });

describe("item budgets", () => {
	test("CI budget counts distinct failing heads, not reconcile passes", () => {
		const policy = { ...DEFAULT_POLICY, maxCiFixCycles: 2 };
		let item = fresh().items[spec.key]!;
		for (let i = 0; i < 4; i += 1)
			item = reconcileItem(item, assessed({ kind: "ci_failed", pr: prSnap(12, H1), failedChecks: ["test"] }), policy, i);
		expect(item.ciFixCycles).toBe(1);
		expect(item.stage.kind).toBe("implementing");
		item = reconcileItem(item, assessed({ kind: "ci_failed", pr: prSnap(12, H2), failedChecks: ["test"] }), policy, 5);
		expect(item.stage.kind).toBe("implementing");
		item = reconcileItem(item, assessed({ kind: "ci_failed", pr: prSnap(12, "c".repeat(40)), failedChecks: ["test"] }), policy, 6);
		expect(item.stage.kind).toBe("blocked");
	});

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
		const ciFailed = (head: string): ItemAssessment => ({ kind: "ci_failed", pr: prSnap(12, head), failedChecks: ["test"] });
		let state = withItem(fresh(), reconcileItem(fresh().items[spec.key]!, assessed(ciFailed(H1)), policy, 1));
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
					result: { kind: "handed_off", submittedPr: null, sessionId: null },
				},
				2,
			);
			state = withItem(state, reconcileItem(state.items[spec.key]!, assessed(ciFailed(H1)), policy, 3));
		}
		expect(state.items[spec.key]!.stage.kind).toBe("blocked");
		expect(planEffects(state, graph, policy, none)).toEqual([]);
		expect(deriveAgendaStatus(state, graph, policy, none)).toBe("blocked");

		const progressed = reconcileItem(
			{ ...state.items[spec.key]!, stage: { kind: "waiting_ci", prKey: "acme/app#12", pendingChecks: [] } },
			assessed(ciFailed(H2)),
			policy,
			4,
		);
		expect(progressed.stage.kind).toBe("implementing");
	});

	test("stale run evidence is replayed at most maxReplayAttempts times, then handed to a deliver seat", () => {
		const policy = { ...DEFAULT_POLICY, maxReplayAttempts: 1 };
		const replayable: ItemAssessment = {
			kind: "evidence_replayable",
			pr: prSnap(12),
			runnableCount: 1,
			manualCount: 0,
			check: check(false),
		};
		let state = withItem(fresh(), reconcileItem(fresh().items[spec.key]!, assessed(replayable), policy, 1));
		const [replay] = planEffects(state, graph, policy, none);
		expect(replay?.kind).toBe("replay_evidence");
		state = applyResult(state, { kind: "action_finished", targetKey: spec.key, mark: replay!.mark, note: "still stale" }, 2);
		state = withItem(state, reconcileItem(state.items[spec.key]!, assessed(replayable), policy, 3));
		expect(state.items[spec.key]!.stage.kind).toBe("collecting_evidence");
		expect(planEffects(state, graph, policy, none).map((e) => e.kind)).toEqual(["launch_seat"]);
	});
});

describe("item routing", () => {
	test("an unpublished evidence pack is published before review and the policy switch waits for a human", () => {
		const assessment: ItemAssessment = { kind: "needs_evidence_publish", pr: prSnap(12), reason: "PR 上还没有证据包" };
		const auto = withItem(fresh(), reconcileItem(fresh().items[spec.key]!, assessed(assessment), DEFAULT_POLICY, 1));
		expect(planEffects(auto, graph, DEFAULT_POLICY, none).map((e) => e.kind)).toEqual(["publish_evidence"]);

		const manual = { ...DEFAULT_POLICY, autoPublishEvidence: false };
		const waiting = withItem(fresh(), reconcileItem(fresh().items[spec.key]!, assessed(assessment), manual, 1));
		expect(waiting.items[spec.key]!.stage.kind).toBe("awaiting_human");
		expect(planEffects(waiting, graph, manual, none)).toEqual([]);
		expect(deriveAgendaStatus(waiting, graph, manual, none)).toBe("blocked");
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

	test("a blocked item survives reconcile until its issue closes, and retry clears the block and budgets", () => {
		let state = applyResult(fresh(), { kind: "action_blocked", targetKey: spec.key, reason: "证据含疑似凭据" }, 1);
		const blocked = state.items[spec.key]!;
		expect(reconcileItem(blocked, assessed({ kind: "needs_implementation", pr: null, reason: "x" }), DEFAULT_POLICY, 2)).toBe(blocked);
		expect(reconcileItem(blocked, assessed({ kind: "closed" }), DEFAULT_POLICY, 2).stage.kind).toBe("done");
		state = retryAgenda(state, 3);
		expect(state.items[spec.key]!.stage.kind).toBe("pending_deps");
		expect(state.items[spec.key]!.runs).toBeNull();
	});

	test("issue lint errors stop every dispatch", () => {
		const g = standaloneGraph(spec, ["结果 1 缺少面"]);
		const state = withItem(
			initAgenda("x", g, 0),
			reconcileItem(fresh().items[spec.key]!, assessed({ kind: "needs_implementation", pr: null, reason: "x" }), DEFAULT_POLICY, 1),
		);
		expect(planEffects(state, g, DEFAULT_POLICY, none)).toEqual([]);
		expect(deriveAgendaStatus(state, g, DEFAULT_POLICY, none)).toBe("blocked");
	});

	test("syncGraph keeps records of surviving issues, adds new ones and drops removed ones", () => {
		const a = node(7);
		const b = node(8);
		const state = initAgenda("x", { ...standaloneGraph(a), nodes: [a, b] }, 0);
		const marked = withItem(state, { ...state.items[a.key]!, ciFixCycles: 2 });
		const synced = syncGraph(marked, { ...standaloneGraph(a), nodes: [a, node(9)] }, 1);
		expect(Object.keys(synced.items).sort()).toEqual(["acme/app#7", "acme/app#9"]);
		expect(synced.items[a.key]!.ciFixCycles).toBe(2);
	});
});

describe("tree closure", () => {
	const c2 = child(2);
	const integration = child(4, { kind: "integration", composed: [ref(2)] });
	const tree = treeGraph([c2], integration);

	test("missing tree PRs are opened, blocking problems wait for a human, a ready tree lands once no seat runs", () => {
		let closure = initAgenda("t", tree, 0).closure!;
		closure = reconcileClosure(closure, { kind: "needs_tree_prs", missingRepos: [repo], problems: [] }, DEFAULT_POLICY, 1);
		let state: AgendaState = {
			...initAgenda("t", tree, 0),
			closure,
		};
		state = withItem(state, { ...state.items[c2.key]!, stage: { kind: "merged_to_buffer", mergeCommit: H1, prNumber: 20 } });
		expect(planEffects(state, tree, DEFAULT_POLICY, none)).toEqual([
			{ kind: "open_tree_prs", targetKey: "acme/app#1", rootRef: ref(1), repos: [repo], mark: stageMark(closure.stage, null) },
		]);

		const human = reconcileClosure(
			closure,
			{ kind: "blocked", problems: [{ severity: "error", where: "acme/app#30", message: "test：failure" }] },
			DEFAULT_POLICY,
			2,
		);
		expect(human.stage).toEqual({ kind: "awaiting_human", reason: "acme/app#30: test：failure" });

		const ready = reconcileClosure(closure, { kind: "ready_to_land", treePrs: [{ repo, pr: ref(30) }], repos: [repo] }, DEFAULT_POLICY, 3);
		state = { ...state, closure: ready };
		expect(planEffects(state, tree, DEFAULT_POLICY, none).map((e) => e.kind)).toEqual(["land_tree"]);
		expect(planEffects(state, tree, DEFAULT_POLICY, new Map([[c2.key, "launch_seat"]])).map((e) => e.kind)).toEqual([]);
	});

	test("a blocked closure is not overwritten by later assessments until the tree closes", () => {
		const blocked = { ...initAgenda("t", tree, 0).closure!, stage: { kind: "blocked" as const, reason: "tree PR 落盘受阻" } };
		expect(reconcileClosure(blocked, { kind: "ready_to_land", treePrs: [], repos: [repo] }, DEFAULT_POLICY, 1)).toBe(blocked);
		expect(reconcileClosure(blocked, { kind: "closed" }, DEFAULT_POLICY, 1).stage.kind).toBe("done");
	});
});
