import { describe, expect, test } from "bun:test";
import type { CheckResult, PrSnapshot, TallyGraph, TallyNodeSpec } from "../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY } from "../src/domain/dsl.ts";
import {
	applyLandPrOutcome,
	applyLandTreeOutcome,
	applyPublishOutcome,
	applyReplayOutcome,
	applySeatEscalation,
	deriveAgendaStatus,
	initAgenda,
	planEffects,
	reconcileIntegration,
	reconcileItem,
	reconcileTreeClosure,
	unsatisfiedDependencies,
} from "../src/domain/machine.ts";

const repo = { owner: "acme", name: "app" };
const P1 = "1".repeat(40);
const P2 = "2".repeat(40);
const H1 = "a".repeat(40);

const makeNode = (num: number, over: Partial<TallyNodeSpec> = {}): TallyNodeSpec => ({
	ref: { repo, number: num },
	key: `acme/app#${num}`,
	title: `Issue ${num}`,
	state: "OPEN",
	kind: "standard",
	parent: { repo, number: 1 },
	codeRepo: repo,
	targetBase: "tree/acme-app-1",
	dependsOn: [],
	composed: [],
	faces: ["cli"],
	hasExternalFace: false,
	bodyRev: "2026-11-01T00:00:00Z",
	url: `https://github.com/acme/app/issues/${num}`,
	...over,
});

const makePr = (num: number): PrSnapshot => ({
	ref: { repo, number: num },
	key: `acme/app#${num}`,
	url: `https://github.com/acme/app/pull/${num}`,
	state: "OPEN",
	isDraft: false,
	headRefName: `tally-pr-${num}`,
	headRefOid: H1,
	headTreeOid: "c".repeat(40),
	baseRefName: "tree/acme-app-1",
	mergeable: "MERGEABLE",
	checks: [{ name: "test", state: "success" }],
	nonEvChecksState: "success",
	pendingChecks: [],
	failedChecks: [],
	hasTestCheck: true,
	fingerprint: { head: H1, treeOid: "c".repeat(40), patchId: P1, patchIdU0: P1, base: "tree/acme-app-1", issueRev: "rev1" },
	lintErrors: [],
});

const dummyCheck = (complete: boolean): CheckResult => ({
	issue: {
		ref: { repo, number: 2 },
		nodeId: "I",
		title: "t",
		state: "OPEN",
		stateReason: null,
		body: "",
		createdAt: "2026-11-01T00:00:00Z",
		bodyRev: "2026-11-01T00:00:00Z",
		url: "u",
		parent: null,
		subIssues: [],
		comments: [],
	},
	modeKind: "pr",
	testState: "absent",
	declaredFaces: ["cli"],
	expectedOutcomeCount: 1,
	skippedOutcomes: [],
	recordsLoaded: 1,
	outcomes: [],
	unseenFaces: [],
	complete,
	reasons: complete ? [] : ["stale record"],
	warnings: [],
	nextActions: [],
	patch: P1,
	heads: [],
	base: "b".repeat(40),
});

describe("conductor state machines", () => {
	test("gates dependent child until upstream child merges to buffer, then plans deliver and deterministic effects", () => {
		const n2 = makeNode(2);
		const n3 = makeNode(3, { dependsOn: [{ repo, number: 2 }] });
		const n4 = makeNode(4, {
			kind: "integration",
			composed: [
				{ repo, number: 2 },
				{ repo, number: 3 },
			],
			dependsOn: [
				{ repo, number: 2 },
				{ repo, number: 3 },
			],
		});
		const graph: TallyGraph = {
			root: { repo, number: 1 },
			rootKey: "acme/app#1",
			rootTitle: "Root tree",
			rootState: "OPEN",
			isTree: true,
			bufferBranch: "tree/acme-app-1",
			repos: [repo],
			nodes: [n2, n3, n4],
			integrationNode: n4,
			lintErrors: [],
		};

		let state = initAgenda("acme__app__1", graph, 100);
		expect(unsatisfiedDependencies(state.items["acme/app#3"]!, state.items)).toEqual(["acme/app#2"]);

		const r2 = reconcileItem(
			state.items["acme/app#2"]!,
			{ kind: "needs_implementation", pr: null, reason: "no PR" },
			[],
			DEFAULT_POLICY,
			200,
		);
		state = { ...state, items: { ...state.items, "acme/app#2": r2 } };
		const effects1 = planEffects(state, DEFAULT_POLICY);
		expect(effects1).toEqual([{ kind: "launch_seat", targetKey: "acme/app#2", role: "deliver", revision: 2, reason: "no PR" }]);

		const r2Replay = reconcileItem(
			r2,
			{ kind: "evidence_replayable", pr: makePr(20), runnableCount: 2, manualCount: 0, check: dummyCheck(false) },
			[],
			DEFAULT_POLICY,
			300,
		);
		state = { ...state, items: { ...state.items, "acme/app#2": r2Replay } };
		expect(planEffects(state, DEFAULT_POLICY)).toEqual([
			{ kind: "replay_evidence", targetKey: "acme/app#2", ref: { repo, number: 20 }, isIntegration: false },
		]);

		state = applyReplayOutcome(state, "acme/app#2", false, true, null, 400);
		expect(state.items["acme/app#2"]!.stage.kind).toBe("publishing_evidence");
		expect(planEffects(state, DEFAULT_POLICY)).toEqual([
			{ kind: "publish_evidence", targetKey: "acme/app#2", ref: { repo, number: 20 }, isIntegration: false },
		]);

		state = applyPublishOutcome(state, "acme/app#2", false, { kind: "published", ok: true, url: "https://gh/c1", reasons: [] }, 500);
		expect(state.items["acme/app#2"]!.stage).toEqual({ kind: "reviewing", prKey: "acme/app#20", mode: "full", cycle: 1 });

		const r2Land = reconcileItem(state.items["acme/app#2"]!, { kind: "ready_to_land", pr: makePr(20) }, [], DEFAULT_POLICY, 600);
		state = { ...state, items: { ...state.items, "acme/app#2": r2Land } };
		expect(planEffects(state, DEFAULT_POLICY)).toEqual([
			{ kind: "land_pr", targetKey: "acme/app#2", prRef: { repo, number: 20 }, issueRef: { repo, number: 2 } },
		]);

		state = applyLandPrOutcome(state, "acme/app#2", { kind: "merged", head: H1, rebased: false, patchId: P1 }, 700);
		expect(state.items["acme/app#2"]!.stage.kind).toBe("merged_to_buffer");
		expect(unsatisfiedDependencies(state.items["acme/app#3"]!, state.items)).toEqual([]);
	});

	test("routes land patch_changed to incremental review and conflict back to implementing", () => {
		const n2 = makeNode(2, { parent: null, targetBase: "main" });
		const graph: TallyGraph = {
			root: { repo, number: 2 },
			rootKey: "acme/app#2",
			rootTitle: "Standalone",
			rootState: "OPEN",
			isTree: false,
			bufferBranch: null,
			repos: [repo],
			nodes: [n2],
			integrationNode: null,
			lintErrors: [],
		};
		let state = initAgenda("acme__app__2", graph, 100);
		const r2 = reconcileItem(state.items["acme/app#2"]!, { kind: "ready_to_land", pr: makePr(20) }, [], DEFAULT_POLICY, 200);
		state = { ...state, items: { ...state.items, "acme/app#2": r2 } };

		const afterPatchChange = applyLandPrOutcome(
			state,
			"acme/app#2",
			{ kind: "patch_changed", oldPatch: P1, newPatch: P2, newHead: H1 },
			300,
		);
		expect(afterPatchChange.items["acme/app#2"]!.stage).toEqual({
			kind: "reviewing",
			prKey: "acme/app#20",
			mode: "incremental",
			cycle: 1,
		});

		const afterConflict = applyLandPrOutcome(state, "acme/app#2", { kind: "conflict", files: ["a.ts"] }, 300);
		expect(afterConflict.items["acme/app#2"]!.stage.kind).toBe("implementing");
	});

	test("enforces bounded review failure cycles and escalates cleanly", () => {
		const n2 = makeNode(2, { parent: null, targetBase: "main" });
		const policy = { ...DEFAULT_POLICY, maxReviewCycles: 1 };
		const graph: TallyGraph = {
			root: { repo, number: 2 },
			rootKey: "acme/app#2",
			rootTitle: "Standalone",
			rootState: "OPEN",
			isTree: false,
			bufferBranch: null,
			repos: [repo],
			nodes: [n2],
			integrationNode: null,
			lintErrors: [],
		};
		let state = initAgenda("acme__app__2", graph, 100);
		const failAssessment = {
			kind: "review_failed" as const,
			pr: makePr(20),
			review: {
				kind: "failed" as const,
				verdictText: "FAIL@Gate2",
				verdictUrl: "https://gh/c2",
				gate: 2,
				verdict: { kind: "fail" as const, gate: 2 },
			},
		};
		const firstFail = reconcileItem(state.items["acme/app#2"]!, failAssessment, [], policy, 200);
		expect(firstFail.stage.kind).toBe("implementing");
		const backToReview = reconcileItem(
			firstFail,
			{ kind: "needs_review", pr: makePr(20), review: { kind: "missing", reason: "re-review" }, mode: "incremental" },
			[],
			policy,
			300,
		);
		const secondFail = reconcileItem(backToReview, failAssessment, [], policy, 400);
		expect(secondFail.stage.kind).toBe("blocked");
		state = { ...state, items: { ...state.items, "acme/app#2": secondFail } };
		expect(deriveAgendaStatus(state, policy)).toBe("blocked");

		const escalated = applySeatEscalation(state, "acme/app#2", "ambiguous requirement", 500);
		expect(escalated.items["acme/app#2"]!.stage).toEqual({
			kind: "blocked",
			reason: "ambiguous requirement",
			recoverable: false,
		});
	});

	test("reconciles integration and tree closure through land_tree to completed", () => {
		const n2 = makeNode(2);
		const n4 = makeNode(4, { kind: "integration", composed: [{ repo, number: 2 }] });
		const graph: TallyGraph = {
			root: { repo, number: 1 },
			rootKey: "acme/app#1",
			rootTitle: "Tree",
			rootState: "OPEN",
			isTree: true,
			bufferBranch: "tree/acme-app-1",
			repos: [repo],
			nodes: [n2, n4],
			integrationNode: n4,
			lintErrors: [],
		};
		let state = initAgenda("acme__app__1", graph, 100);
		state = {
			...state,
			items: {
				"acme/app#2": reconcileItem(
					state.items["acme/app#2"]!,
					{ kind: "merged_to_buffer", mergeCommit: H1, prNumber: 20, mergedAt: "2026-11-02T00:00:00Z" },
					[],
					DEFAULT_POLICY,
					200,
				),
			},
		};
		state = {
			...state,
			integration: reconcileIntegration(state.integration!, { kind: "published", packUrl: "https://gh/pack" }, DEFAULT_POLICY, 300),
		};
		state = {
			...state,
			closure: reconcileTreeClosure(
				state.integration,
				{ kind: "ready_to_land", treePrs: [{ repo, pr: { repo, number: 30 } }], repos: [repo] },
				DEFAULT_POLICY,
			),
		};
		expect(planEffects(state, DEFAULT_POLICY)).toEqual([{ kind: "land_tree", rootRef: { repo, number: 1 } }]);
		state = applyLandTreeOutcome(state, { kind: "merged", landedPrs: [{ repo, number: 30 }] }, 400);
		expect(deriveAgendaStatus(state, DEFAULT_POLICY)).toBe("completed");
	});
});
