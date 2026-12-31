import { describe, expect, test } from "bun:test";
import type { ItemAssessment, TransitAssessment } from "../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY } from "../src/domain/dsl.ts";
import {
	applyDirection,
	applyResult,
	continuesIn,
	initAgenda,
	planEffects,
	reconcileItem,
	reconcileTransit,
	retryAgenda,
	stageMark,
} from "../src/domain/machine.ts";
import { planTakeover, stuckCount, type TakeoverStep } from "../src/domain/takeover.ts";
import type { AgendaState, SeatResult, SeatRole } from "../src/domain/types.ts";
import { seatToolDefinitions } from "../src/ports/seat-tools.ts";
import { check, conversation, H1, H2, node, prSnap, ref, repo, standaloneGraph } from "./fixtures.ts";

const spec = node(7);
const graph = standaloneGraph(spec);
const policy = DEFAULT_POLICY;
const handedOff: SeatResult = { kind: "handed_off", submittedPr: null };
const escalated: SeatResult = { kind: "escalated", reason: "timed out" };

const assessItem = (state: AgendaState, assessment: ItemAssessment): AgendaState => ({
	...state,
	items: { [spec.key]: reconcileItem(state.items[spec.key]!, assessment, policy, 1) },
});
const assessTransit = (state: AgendaState, assessment: TransitAssessment): AgendaState => ({
	...state,
	transit: reconcileTransit(state.transit, assessment, policy, 1),
});
const launch = (state: AgendaState) => {
	const seats = planEffects(state, graph, policy, new Map()).flatMap((e) => (e.kind === "launch_seat" ? [e] : []));
	return seats.map(({ role, takeover }) => (takeover === true ? `${role} by lead` : role));
};
const finish = (state: AgendaState, targetKey: string, role: SeatRole, result: SeatResult): AgendaState => {
	const target = state.items[targetKey];
	const mark =
		target === undefined ? stageMark(state.transit.stage, state.transit.openPrHeads ?? null) : stageMark(target.stage, target.prHead);
	return applyResult(state, { kind: "seat_finished", targetKey, seatId: "s", mark, role, conversation: null, result }, 2);
};
const direct = (state: AgendaState, targetKey: string): AgendaState => applyDirection(state, { targetKey, instruction: "try again" }, 3);
const fresh = (): AgendaState => initAgenda("a", graph, 0);
const transitReady = (): AgendaState => {
	const state = fresh();
	return {
		...state,
		items: { [spec.key]: { ...state.items[spec.key]!, stage: { kind: "merged_to_transit", mergeCommit: H1, prNumber: 20 } } },
	};
};
const transitKey = fresh().transit.key;
const needsWork: ItemAssessment = { kind: "needs_implementation", pr: prSnap(12), reason: "fix" };
const reviewFailed = (n: number): ItemAssessment => ({
	kind: "review_failed",
	pr: prSnap(12, `${n}`.repeat(40)),
	review: { kind: "failed", verdictText: "FAIL@Gate2", verdictUrl: `u${n}`, gate: 2, verdict: { kind: "fail", gate: 2 } },
});

describe("counting how often a step got stuck", () => {
	test("escalation, launch failure and an unfinished handoff add up across the lead's instructions, then the lead takes the step", () => {
		let state = assessItem(fresh(), needsWork);
		state = finish(state, spec.key, "deliver", escalated);
		expect(launch(state)).toEqual(["lead"]);
		state = assessItem(direct(state, spec.key), needsWork);
		expect(launch(state)).toEqual(["deliver"]);
		state = applyResult(state, { kind: "launch_failed", targetKey: spec.key, role: "deliver", mark: "m", error: "gateway down" }, 4);
		state = assessItem(state, needsWork);
		expect(launch(state)).toEqual(["deliver"]);
		state = assessItem(finish(state, spec.key, "deliver", handedOff), needsWork);
		expect(state.items[spec.key]!.stuck.deliver?.reasons).toEqual([
			"席位升级：timed out",
			"席位启动失败：gateway down",
			"席位交接后该步骤仍未完成：fix",
		]);
		expect(launch(state)).toEqual(["deliver by lead"]);
		expect(launch(assessItem(state, needsWork))).toEqual(["deliver by lead"]);
	});

	test("review rejections count against the deliver step; the review step itself starts clean, and approval clears both", () => {
		let state = fresh();
		for (const n of [1, 2, 3]) {
			state = assessItem(state, reviewFailed(n));
			state = assessItem(state, reviewFailed(n));
			expect(stuckCount(state.items[spec.key]!.stuck, "deliver")).toBe(n);
			expect(launch(state)).toEqual([n < 3 ? "deliver" : "deliver by lead"]);
			state = finish(state, spec.key, "deliver", handedOff);
			state = assessItem(state, { kind: "needs_review", pr: prSnap(12), review: { kind: "missing", reason: "new patch" }, mode: "full" });
			expect(launch(state)).toEqual(["review"]);
		}
		expect(assessItem(state, reviewFailed(4)).items[spec.key]!.stage).toMatchObject({ kind: "blocked" });
		state = assessItem(state, { kind: "ready_to_land", pr: prSnap(12) });
		expect(state.items[spec.key]!.stuck).toEqual({});
	});

	test("a review stuck three times is taken by the lead even after the lead delivered the work", () => {
		const review: ItemAssessment = { kind: "needs_review", pr: prSnap(12), review: { kind: "missing", reason: "none" }, mode: "full" };
		let state = fresh();
		for (const n of [1, 2, 3]) state = assessItem(state, reviewFailed(n));
		state = assessItem(finish(state, spec.key, "deliver", handedOff), review);
		for (let i = 0; i < 2; i += 1) state = assessItem(direct(finish(state, spec.key, "review", escalated), spec.key), review);
		expect(launch(state)).toEqual(["review"]);
		expect(launch(finish(state, spec.key, "review", escalated))).toEqual(["review by lead"]);
	});

	test("CI that stays red after each fix hands ci_fix to the lead beyond maxCiFixCycles, and green CI clears it", () => {
		const red = (n: number): TransitAssessment => ({ kind: "ci_failed", head: `acme/app@${n}`, failedChecks: ["test"], prs: [ref(30)] });
		let state = assessTransit(transitReady(), red(1));
		for (const n of [2, 3]) {
			state = assessTransit(finish(state, transitKey, "ci_fix", handedOff), { kind: "waiting_items", unmerged: ["acme/app#9"] });
			state = assessTransit(assessTransit(state, { kind: "waiting_ci", reasons: [] }), red(n));
		}
		expect(state.transit.stage.kind).toBe("blocked");
		state = assessTransit(direct(state, transitKey), red(3));
		expect(launch(state)).toEqual(["ci_fix"]);
		state = assessTransit(finish(state, transitKey, "ci_fix", handedOff), red(4));
		expect(launch(state)).toEqual(["ci_fix by lead"]);
		state = assessTransit(state, { kind: "needs_evidence", target: ref(30), reasons: [], nextActions: [], check: check(false) });
		expect(state.transit.stuck).toEqual({});
	});

	test("resolving one conflicting PR and moving on to the next one is progress, the same PR again is not", () => {
		const conflict = (pr: number, head: string): TransitAssessment => ({
			kind: "needs_conflict_resolution",
			head,
			conflicts: [{ repo, pr: ref(pr), baseBranch: "main", headRefName: "tree/x", headRefOid: head, detail: "a.ts" }],
		});
		let state = assessTransit(transitReady(), conflict(30, H1));
		state = assessTransit(finish(state, transitKey, "conflict_fix", handedOff), conflict(31, H1));
		expect(state.transit.stuck).toEqual({});
		state = assessTransit(finish(state, transitKey, "conflict_fix", handedOff), conflict(31, H2));
		expect(stuckCount(state.transit.stuck, "conflict_fix")).toBe(1);
	});

	test("filing a defect during environment preparation and evidence handed over for review are not counted", () => {
		const needsEvidence = (head: string): TransitAssessment => ({
			kind: "needs_evidence",
			target: ref(30),
			reasons: ["r"],
			nextActions: [],
			check: check(false),
			openPrHeads: head,
		});
		let state = assessTransit(transitReady(), needsEvidence(H1));
		state = assessTransit(finish(state, transitKey, "env_prep", handedOff), { kind: "waiting_items", unmerged: ["acme/app#9"] });
		state = assessTransit(state, needsEvidence(H2));
		expect(launch(state)).toEqual(["env_prep"]);
		state = assessTransit(finish(state, transitKey, "env_prep", handedOff), needsEvidence(H2));
		state = finish(state, transitKey, "acceptance", handedOff);
		state = assessTransit(state, { kind: "needs_evidence_publish", target: ref(30), reason: "complete" });
		state = assessTransit(state, { kind: "needs_evidence_review", target: ref(30), packUrl: "p" });
		expect(state.transit.stuck).toEqual({});
		const rejected = assessTransit(state, {
			kind: "evidence_review_failed",
			target: ref(30),
			packUrl: "p",
			verdictUrl: "v",
			findings: "stale",
		});
		expect(stuckCount(rejected.transit.stuck, "acceptance")).toBe(1);
	});

	test("an acceptance seat that escalates for the third time reaches the lead even when every record is already there", () => {
		const needsEvidence: TransitAssessment = {
			kind: "needs_evidence",
			target: ref(30),
			reasons: ["r"],
			nextActions: [],
			check: check(false),
			openPrHeads: H1,
		};
		const complete: TransitAssessment = { kind: "needs_evidence_publish", target: ref(30), reason: "complete", openPrHeads: H1 };
		let state = assessTransit(transitReady(), needsEvidence);
		state = assessTransit(finish(state, transitKey, "env_prep", handedOff), needsEvidence);
		for (let i = 0; i < 2; i += 1) {
			state = assessTransit(direct(finish(state, transitKey, "acceptance", escalated), transitKey), needsEvidence);
			state = assessTransit(finish(state, transitKey, "env_prep", handedOff), needsEvidence);
		}
		state = assessTransit(finish(state, transitKey, "acceptance", escalated), complete);
		expect(launch(state)).toEqual(["acceptance by lead"]);
		state = assessTransit(finish(state, transitKey, "acceptance", handedOff), complete);
		expect(state.transit.stage.kind).toBe("publishing_evidence");
	});

	test("cancelled seats do not count, unpublished work counts but goes to the lead first, and retry clears the count", () => {
		let state = assessItem(fresh(), needsWork);
		state = finish(state, spec.key, "deliver", { kind: "aborted", reason: "paused" });
		expect(state.items[spec.key]!.stuck).toEqual({});
		for (let i = 0; i < 3; i += 1) {
			state = finish(state, spec.key, "deliver", { kind: "unpublished", reason: "hook failed" });
			expect(launch(state)).toEqual(["lead"]);
			state = assessItem(direct(state, spec.key), needsWork);
		}
		expect(stuckCount(state.items[spec.key]!.stuck, "deliver")).toBe(3);
		expect(launch(state)).toEqual(["deliver"]);
		expect(retryAgenda(state, 5).items[spec.key]!.stuck).toEqual({});
	});
});

describe("an interrupted takeover", () => {
	const seatConversation = conversation("seat-session");
	const leadConversation = conversation("lead-session", { folder: "/data/seats/a/seat-2" });
	const ended = (state: AgendaState, result: SeatResult): AgendaState =>
		applyResult(
			state,
			{
				kind: "seat_finished",
				targetKey: spec.key,
				seatId: "s",
				mark: "m",
				role: "deliver",
				conversation: leadConversation,
				takeover: true,
				result,
			},
			2,
		);
	const takenOver = (): AgendaState => {
		const state = assessItem(fresh(), needsWork);
		const item = state.items[spec.key]!;
		const stuck = { deliver: { count: 3, reasons: ["a", "b", "c"] } };
		return { ...state, items: { [spec.key]: { ...item, stuck, conversations: { deliver: seatConversation } } } };
	};

	test("a displaced or paused takeover keeps its own conversation next to the role's, even with work left unpublished", () => {
		for (const result of [
			{ kind: "displaced", unpublished: null },
			{ kind: "displaced", unpublished: "push refused" },
			{ kind: "aborted", reason: "" },
		] as const) {
			const state = ended(takenOver(), result);
			expect(state.items[spec.key]).toMatchObject({
				takeover: { role: "deliver", conversation: leadConversation },
				conversations: { deliver: seatConversation },
			});
			expect(launch(state)).toEqual(["deliver by lead"]);
			expect(continuesIn(state, spec.key, leadConversation.folder)).toBe(true);
		}
	});

	test("a takeover that ended by itself leaves no conversation to continue", () => {
		for (const result of [handedOff, escalated, { kind: "unpublished", reason: "push refused" }] as const) {
			const state = ended(ended(takenOver(), { kind: "displaced", unpublished: null }), result);
			expect(state.items[spec.key]!.takeover).toBeUndefined();
			expect(state.items[spec.key]!.conversations.deliver).toEqual(seatConversation);
		}
	});
});

describe("the generated scope", () => {
	const plan = (step: TakeoverStep, leads: readonly SeatRole[] = []) =>
		planTakeover({
			step,
			targetKey: spec.key,
			writableBranch: null,
			tools: seatToolDefinitions(step.role).map((tool) => tool.name),
			stuck: {},
			executorOf: (role) => (leads.includes(role) ? "lead" : "seat"),
		});

	test("names the next party of every step", () => {
		const steps: readonly TakeoverStep[] = [
			{ role: "deliver" },
			{ role: "review", of: "pull_request" },
			{ role: "review", of: "evidence" },
			{ role: "ci_fix" },
			{ role: "conflict_fix" },
			{ role: "env_prep" },
			{ role: "acceptance" },
		];
		expect(steps.map((step) => plan(step).next.map((next) => next.to))).toEqual([
			["review"],
			["conductor", "deliver"],
			["conductor", "acceptance"],
			["deliver"],
			["env_prep", "ci_fix"],
			["acceptance"],
			["review"],
		]);
	});

	test("carries only the tools of the taken role and says when the next step is the lead's too", () => {
		const takeover = plan({ role: "review", of: "pull_request" }, ["deliver"]);
		expect(takeover.tools).toEqual(["tally_seat", "tally_verdict", "tally_share", "tally_escalate"]);
		expect(takeover.next.map((next) => next.executor)).toEqual(["conductor", "lead"]);
	});
});
