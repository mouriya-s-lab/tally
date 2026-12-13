import { describe, expect, test } from "bun:test";
import { createAgenda } from "../src/domain/engine.ts";
import { bodyHash, sameRef } from "../src/domain/identity.ts";
import type {
	Action,
	Agenda,
	CreatedIssueObservation,
	Effect,
	Facts,
	IssueRef,
	PrRef,
	PrSnapshot,
	Repo,
	SourceScope,
	Target,
} from "../src/domain/model.ts";
import type { GitHubPort } from "../src/ports/contracts.ts";
import { createSourceReader } from "../src/runtime/source.ts";
import { DELIVERY_WORKFLOW } from "./agenda-fixture.ts";

const REPO_A: Repo = { owner: "acme", name: "app" };
const REPO_B: Repo = { owner: "acme", name: "lib" };
const FORK_REPO: Repo = { owner: "forker", name: "app" };
const TARGET_A: Target = { repo: REPO_A, base: "main" };
const TARGET_B: Target = { repo: REPO_B, base: "release" };
const BASE_A = "a".repeat(40);
const BASE_B = "b".repeat(40);
const HEAD_SHA = "1".repeat(40);
const MERGE_SHA_1 = "2".repeat(40);
const MERGE_SHA_2 = "3".repeat(40);

const issueRef = (number: number, repo: Repo = REPO_A): IssueRef => ({ repo, number });
const prRef = (number: number, repo: Repo = REPO_A): PrRef => ({ repo, number });

function makeFacts(overrides: Partial<Facts> = {}): Facts {
	return {
		viewer: "DispatchBot",
		issues: [
			{
				ref: issueRef(1),
				body: "parent",
				bodyHash: bodyHash("parent"),
				updatedAt: 10,
				state: "open",
				lastClose: null,
				lastReopen: null,
				children: [issueRef(2)],
				meerkat: null,
			},
			{
				ref: issueRef(2),
				body: "ticket 1",
				bodyHash: bodyHash("ticket 1"),
				updatedAt: 10,
				state: "open",
				lastClose: null,
				lastReopen: null,
				children: [],
				meerkat: null,
			},
		],
		prs: [],
		links: [],
		repos: [
			{
				repo: REPO_A,
				defaultBranch: "main",
				defaultHead: BASE_A,
				bases: [
					{
						name: "main",
						state: { kind: "present", head: BASE_A, isDefault: true, rules: { required: [], strict: false, constraints: [] } },
					},
				],
			},
			{
				repo: REPO_B,
				defaultBranch: "release",
				defaultHead: BASE_B,
				bases: [
					{
						name: "release",
						state: { kind: "present", head: BASE_B, isDefault: true, rules: { required: [], strict: false, constraints: [] } },
					},
				],
			},
		],
		branches: [],
		maintenance: [],
		commits: [],
		checkAttempts: [],
		createdIssues: [],
		...overrides,
	};
}

function makeAgenda(): Agenda {
	const created = createAgenda(
		{
			op: "convene",
			parent: issueRef(1),
			tickets: [{ id: "T1", issue: issueRef(2), target: TARGET_A, dependsOn: [], adoptPr: null }],
		},
		DELIVERY_WORKFLOW,
		makeFacts(),
		1_000,
		"00000000-0000-4000-8000-000000000001",
	);
	if (!created.ok) throw new Error(created.error.message);
	return created.value;
}

function makeEffect(id: string, action: Action, state: Effect["state"]): Effect {
	return { id, ticketId: "T1", action, origin: { state: "Publishing", revision: 1 }, attempt: 1, state };
}

function makePr(ref: PrRef, state: PrSnapshot["state"], target: Target = TARGET_A): PrSnapshot {
	return {
		ref,
		headRepo: FORK_REPO,
		headBranch: "feat/x",
		head: HEAD_SHA,
		target,
		title: "PR",
		body: "Closes #2",
		bodyHash: bodyHash("Closes #2"),
		updatedAt: 2_000,
		state,
		closes: [issueRef(2)],
		mergeable: "yes",
		checks: { kind: "passing", required: [] },
	};
}

function stubGitHub(overrides: Partial<GitHubPort>): GitHubPort {
	const unused = (): never => {
		throw new Error("Unexpected GitHubPort call");
	};
	return {
		facts: async () => ({ ok: true, value: makeFacts() }),
		contains: async () => ({ ok: true, value: "contains" }),
		branchHead: unused,
		issue: unused,
		pr: unused,
		openPrsByHead: async () => ({ ok: true, value: [] }),
		issuesCreatedSince: async () => ({ ok: true, value: [] }),
		checkAttempt: unused,
		createIssue: unused,
		addSubIssue: unused,
		editIssueBody: unused,
		setIssueOpen: unused,
		createPr: unused,
		editPr: unused,
		mergePr: unused,
		rerunCheck: unused,
		comment: unused,
		setProjectField: unused,
		...overrides,
	};
}

describe("createSourceReader scope construction", () => {
	test("collects scope from every Action kind, every EffectResult kind, cancelled skips, and maintenanceIntents", async () => {
		const agenda = makeAgenda();
		agenda.tickets[0]!.pr = {
			ref: prRef(10),
			headRepo: FORK_REPO,
			branch: "feat/t1",
			head: HEAD_SHA,
			title: "T1",
			body: "Closes #2",
		};
		agenda.tickets[0]!.terminal = { kind: "merged", pr: prRef(11), mergeSha: MERGE_SHA_1, at: 2_000 };

		const effects: Effect[] = [
			makeEffect(
				"e-publish-new",
				{
					kind: "publishPr",
					issue: issueRef(20),
					headRepo: FORK_REPO,
					branch: "feat/new",
					head: HEAD_SHA,
					target: TARGET_B,
					title: "New",
					body: "Body",
					expectedBodyHash: null,
					pr: null,
				},
				{ kind: "confirmed", result: { kind: "published", pr: prRef(200, REPO_B) } },
			),
			makeEffect(
				"e-publish-edit",
				{
					kind: "publishPr",
					issue: issueRef(21),
					headRepo: REPO_A,
					branch: "feat/edit",
					head: HEAD_SHA,
					target: TARGET_A,
					title: "Edit",
					body: "Body",
					expectedBodyHash: null,
					pr: prRef(201),
				},
				{ kind: "ready" },
			),
			makeEffect(
				"e-merge",
				{ kind: "merge", issue: issueRef(22), target: TARGET_A, pr: prRef(202), head: HEAD_SHA, stampHash: bodyHash("s") },
				{ kind: "confirmed", result: { kind: "merged", pr: prRef(203), mergeSha: MERGE_SHA_1, at: 2_000 } },
			),
			makeEffect(
				"e-state",
				{ kind: "setIssueState", issue: issueRef(23), open: false, bodyHash: bodyHash("x"), afterEvent: null },
				{ kind: "confirmed", result: { kind: "issueState", issue: issueRef(24), open: false } },
			),
			makeEffect(
				"e-body",
				{ kind: "replaceBody", issue: issueRef(25), expectedHash: bodyHash("h"), body: "next" },
				{ kind: "confirmed", result: { kind: "bodyReplaced", issue: issueRef(26), hash: bodyHash("next") } },
			),
			makeEffect(
				"e-comment",
				{ kind: "comment", issue: issueRef(27), body: "note", marker: { kind: "impl", key: "k1" } },
				{ kind: "confirmed", result: { kind: "commented", issue: issueRef(28), comment: 1 } },
			),
			makeEffect(
				"e-field",
				{ kind: "setProjectField", issue: issueRef(29), field: "status", option: "Done" },
				{ kind: "confirmed", result: { kind: "projectFieldSet", issue: issueRef(30), field: "status", option: "Done" } },
			),
			makeEffect(
				"e-ask",
				{ kind: "requestAnswer", issue: issueRef(31), comment: 5, question: "why?", tier: "simple" },
				{ kind: "confirmed", result: { kind: "answerRequested", issue: issueRef(32), comment: 5, status: 202 } },
			),
			makeEffect(
				"e-create",
				{ kind: "createIssue", repo: REPO_B, title: "Followup", body: "Details" },
				{ kind: "confirmed", result: { kind: "created", issue: issueRef(33, REPO_B) } },
			),
			makeEffect(
				"e-attach",
				{ kind: "attachChild", parent: issueRef(34), child: issueRef(35) },
				{ kind: "confirmed", result: { kind: "attached", parent: issueRef(36), child: issueRef(37) } },
			),
			makeEffect(
				"e-rerun",
				{ kind: "rerunChecks", repo: REPO_B, pr: prRef(204, REPO_B), workflowRunId: 9001, previousAttempt: 1, head: HEAD_SHA },
				{ kind: "confirmed", result: { kind: "rerun", repo: REPO_B, workflowRunId: 9001, attempt: 2 } },
			),
			makeEffect(
				"e-cancelled",
				{ kind: "comment", issue: issueRef(999), body: "ignored", marker: { kind: "impl", key: "k2" } },
				{ kind: "cancelled", reason: "superseded" },
			),
			makeEffect(
				"e-receipt-target",
				{
					kind: "publishPr",
					issue: issueRef(38),
					headRepo: REPO_A,
					branch: "feat/receipt",
					head: HEAD_SHA,
					target: TARGET_A,
					title: "Receipt",
					body: "Body",
					expectedBodyHash: null,
					pr: null,
				},
				{ kind: "executing", startedAt: 1_500 },
			),
		];
		agenda.effects = effects;

		const seenScopes: SourceScope[] = [];
		const reader = createSourceReader(
			stubGitHub({
				facts: async (scope) => {
					seenScopes.push(structuredClone(scope));
					return { ok: true, value: makeFacts() };
				},
			}),
		);

		const result = await reader.read(
			agenda,
			{
				op: "resolve",
				ticketId: "T1",
				revision: 1,
				kind: "operational",
				ruling: "adjust",
				to: "Coding",
				adoptPr: prRef(300),
				target: { repo: REPO_A, base: "dev" },
				add: [{ id: "T2", issue: issueRef(40), target: TARGET_B, dependsOn: [], adoptPr: prRef(301, REPO_B) }],
				actions: [{ kind: "comment", issue: issueRef(41), body: "from-resolve", marker: { kind: "impl", key: "k3" } }],
			},
			"resolve",
			{ effectId: "e-receipt-target", result: { kind: "published", pr: prRef(205) } },
		);

		expect(result.ok).toBe(true);
		expect(seenScopes).toHaveLength(1);
		const scope = seenScopes[0]!;
		const issueNumbers = scope.issues.map((item) => item.number);
		for (const n of [1, 2, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 40, 41])
			expect(issueNumbers).toContain(n);
		expect(issueNumbers).not.toContain(999);

		const prNumbers = scope.prs.map((item) => item.number);
		for (const n of [10, 11, 200, 201, 202, 203, 204, 205, 300, 301]) expect(prNumbers).toContain(n);

		expect(scope.checkRuns).toEqual([{ repo: REPO_B, runId: 9001 }]);
		expect(scope.branches).toEqual(
			expect.arrayContaining([
				{ repo: FORK_REPO, name: "feat/t1" },
				{ repo: FORK_REPO, name: "feat/new" },
				{ repo: REPO_A, name: "feat/edit" },
				{ repo: REPO_A, name: "feat/receipt" },
			]),
		);
		expect(scope.repos.find((item) => item.repo.name === "app")?.bases).toEqual(["main", "dev"]);
		expect(scope.repos.find((item) => item.repo.name === "lib")?.bases).toEqual(["release"]);
		expect(scope.maintenanceIntents).toEqual([
			{ kind: "systemCreated", pr: prRef(200, REPO_B), effectId: "e-publish-new" },
			{ kind: "systemCreated", pr: prRef(205), effectId: "e-receipt-target" },
		]);
	});

	test("constructs scope for convene and submit operations", async () => {
		const seenScopes: SourceScope[] = [];
		const reader = createSourceReader(
			stubGitHub({
				facts: async (scope) => {
					seenScopes.push(structuredClone(scope));
					return { ok: true, value: makeFacts() };
				},
			}),
		);

		const convened = await reader.read(
			null,
			{
				op: "convene",
				parent: issueRef(1),
				tickets: [{ id: "T1", issue: issueRef(2), target: TARGET_A, dependsOn: [], adoptPr: prRef(55) }],
			},
			"convene",
		);
		expect(convened.ok).toBe(true);
		expect(seenScopes[0]!.issues).toEqual([issueRef(1), issueRef(2)]);
		expect(seenScopes[0]!.prs).toEqual([prRef(55)]);

		const agenda = makeAgenda();
		const submitted = await reader.read(
			agenda,
			{ op: "submit", ticketId: "T1", revision: 1, branch: "feat/submit", head: HEAD_SHA, title: "S", body: "B" },
			"submit",
		);
		expect(submitted.ok).toBe(true);
		expect(seenScopes[1]!.branches).toEqual([{ repo: REPO_A, name: "feat/submit" }]);
	});

	test("discovers open PRs by head only for pending publishPr with pr === null and propagates errors", async () => {
		const agenda = makeAgenda();
		agenda.effects = [
			makeEffect(
				"pending-null",
				{
					kind: "publishPr",
					issue: issueRef(2),
					headRepo: FORK_REPO,
					branch: "feat/pending",
					head: HEAD_SHA,
					target: TARGET_A,
					title: "P",
					body: "B",
					expectedBodyHash: null,
					pr: null,
				},
				{ kind: "ready" },
			),
			makeEffect(
				"confirmed-null",
				{
					kind: "publishPr",
					issue: issueRef(2),
					headRepo: FORK_REPO,
					branch: "feat/done",
					head: HEAD_SHA,
					target: TARGET_A,
					title: "P",
					body: "B",
					expectedBodyHash: null,
					pr: null,
				},
				{ kind: "confirmed", result: { kind: "published", pr: prRef(80) } },
			),
			makeEffect(
				"cancelled-null",
				{
					kind: "publishPr",
					issue: issueRef(2),
					headRepo: FORK_REPO,
					branch: "feat/cancel",
					head: HEAD_SHA,
					target: TARGET_A,
					title: "P",
					body: "B",
					expectedBodyHash: null,
					pr: null,
				},
				{ kind: "cancelled", reason: "dropped" },
			),
			makeEffect(
				"pending-existing",
				{
					kind: "publishPr",
					issue: issueRef(2),
					headRepo: FORK_REPO,
					branch: "feat/update",
					head: HEAD_SHA,
					target: TARGET_A,
					title: "P",
					body: "B",
					expectedBodyHash: null,
					pr: prRef(81),
				},
				{ kind: "ready" },
			),
		];

		const queried: string[] = [];
		let capturedScope: SourceScope | null = null;
		const reader = createSourceReader(
			stubGitHub({
				openPrsByHead: async (_headRepo, branch) => {
					queried.push(branch);
					return { ok: true, value: [makePr(prRef(77), { kind: "open" })] };
				},
				facts: async (scope) => {
					capturedScope = structuredClone(scope);
					return { ok: true, value: makeFacts() };
				},
			}),
		);
		const read = await reader.read(agenda, null, "reconcile");
		expect(read.ok).toBe(true);
		expect(queried).toEqual(["feat/pending"]);
		expect(capturedScope!.prs.map((p) => p.number)).toContain(77);

		let factsCalled = false;
		const failingReader = createSourceReader(
			stubGitHub({
				openPrsByHead: async () => ({ ok: false, error: { kind: "rateLimited", message: "slow down", resetAt: 9_000 } }),
				facts: async () => {
					factsCalled = true;
					return { ok: true, value: makeFacts() };
				},
			}),
		);
		expect(await failingReader.read(agenda, null, "reconcile")).toEqual({
			ok: false,
			error: { kind: "rateLimited", message: "slow down", resetAt: 9_000 },
		});
		expect(factsCalled).toBe(false);
	});
});

describe("createSourceReader parent-children expansion, merge observation, and created issues", () => {
	test("runs 2-pass parent-children expansion and fails if parent children change mid-read", async () => {
		const agenda = makeAgenda();
		const calls: Array<{ cause: string; issues: number[] }> = [];
		let pass = 0;

		const reader = createSourceReader(
			stubGitHub({
				facts: async (scope, cause) => {
					pass++;
					calls.push({ cause, issues: scope.issues.map((item) => item.number) });
					const facts = makeFacts();
					facts.issues[0]!.children = [issueRef(2), issueRef(3)];
					if (pass === 2) {
						facts.issues.push({
							ref: issueRef(3),
							body: "child 3",
							bodyHash: bodyHash("child 3"),
							updatedAt: 20,
							state: "open",
							lastClose: null,
							lastReopen: null,
							children: [],
							meerkat: null,
						});
					}
					return { ok: true, value: facts };
				},
			}),
		);
		const expanded = await reader.read(agenda, null, "poll");
		expect(expanded.ok).toBe(true);
		expect(calls).toEqual([
			{ cause: "poll", issues: [1, 2] },
			{ cause: "poll:children", issues: [1, 2, 3] },
		]);

		let racePass = 0;
		const racingReader = createSourceReader(
			stubGitHub({
				facts: async () => {
					racePass++;
					const facts = makeFacts();
					facts.issues[0]!.children = racePass === 1 ? [issueRef(2), issueRef(3)] : [issueRef(2), issueRef(3), issueRef(4)];
					if (racePass === 2) {
						facts.issues.push({
							ref: issueRef(3),
							body: "child 3",
							bodyHash: bodyHash("child 3"),
							updatedAt: 20,
							state: "open",
							lastClose: null,
							lastReopen: null,
							children: [],
							meerkat: null,
						});
					}
					return { ok: true, value: facts };
				},
			}),
		);
		expect(await racingReader.read(agenda, null, "poll")).toEqual({
			ok: false,
			error: { kind: "unavailable", message: "Parent children changed during the complete read" },
		});
	});

	test("observeMerge deduplicates contains queries, respects resolve.adoptPr === null, and checks adopted entries", async () => {
		const agenda = makeAgenda();
		agenda.tickets[0]!.terminal = { kind: "merged", pr: prRef(10), mergeSha: MERGE_SHA_1, at: 4_000 };
		const containsCalls: Array<{ repo: string; ancestor: string; descendant: string }> = [];

		const reader = createSourceReader(
			stubGitHub({
				facts: async () => ({
					ok: true,
					value: makeFacts({
						prs: [
							makePr(prRef(50), { kind: "merged", sha: MERGE_SHA_1, at: 5_000 }),
							makePr(prRef(51, REPO_B), { kind: "merged", sha: MERGE_SHA_2, at: 6_000 }, TARGET_B),
						],
					}),
				}),
				contains: async (repo, ancestor, descendant) => {
					containsCalls.push({ repo: `${repo.owner}/${repo.name}`, ancestor, descendant });
					return { ok: true, value: "contains" };
				},
			}),
		);

		const deduped = await reader.read(
			agenda,
			{
				op: "resolve",
				ticketId: "T1",
				revision: 1,
				kind: "operational",
				ruling: "add",
				to: "Coding",
				add: [
					{ id: "T2", issue: issueRef(3), target: TARGET_A, dependsOn: [], adoptPr: prRef(50) },
					{ id: "T3", issue: issueRef(4, REPO_B), target: TARGET_B, dependsOn: [], adoptPr: prRef(51, REPO_B) },
				],
			},
			"resolve",
		);
		expect(deduped.ok).toBe(true);
		expect(containsCalls).toEqual([
			{ repo: "acme/app", ancestor: MERGE_SHA_1, descendant: BASE_A },
			{ repo: "acme/lib", ancestor: MERGE_SHA_2, descendant: BASE_B },
		]);
		if (deduped.ok) {
			expect(deduped.value.commits).toEqual([
				{ repo: REPO_A, ancestor: MERGE_SHA_1, descendant: BASE_A, result: "contains" },
				{ repo: REPO_B, ancestor: MERGE_SHA_2, descendant: BASE_B, result: "contains" },
			]);
		}

		containsCalls.length = 0;
		const cleared = await reader.read(
			agenda,
			{
				op: "resolve",
				ticketId: "T1",
				revision: 1,
				kind: "normative",
				ruling: "clear adopted pr",
				to: "Coding",
				adoptPr: null,
			},
			"resolve",
		);
		expect(cleared.ok).toBe(true);
		expect(containsCalls).toEqual([]);
	});

	test("issuesCreatedSince matches actor case-insensitively, requires exact title/body, and deduplicates", async () => {
		const agenda = makeAgenda();
		agenda.effects = [
			makeEffect("create-1", { kind: "createIssue", repo: REPO_A, title: "Follow up", body: "Do X" }, { kind: "ready" }),
			makeEffect("create-2", { kind: "createIssue", repo: REPO_A, title: "Follow up", body: "Do X" }, { kind: "ready" }),
			makeEffect(
				"create-cancelled",
				{ kind: "createIssue", repo: REPO_B, title: "Ignored", body: "Nope" },
				{ kind: "cancelled", reason: "dropped" },
			),
		];

		const queriedRepos: string[] = [];
		const candidates: CreatedIssueObservation[] = [
			{ issue: issueRef(60), actor: "dispatchbot", title: "Follow up", body: "Do X", createdAt: 1_500 },
			{ issue: issueRef(61), actor: "someone-else", title: "Follow up", body: "Do X", createdAt: 1_500 },
			{ issue: issueRef(62), actor: "DISPATCHBOT", title: "Wrong title", body: "Do X", createdAt: 1_500 },
			{ issue: issueRef(63), actor: "DISPATCHBOT", title: "Follow up", body: "Wrong body", createdAt: 1_500 },
		];

		const reader = createSourceReader(
			stubGitHub({
				facts: async () => ({ ok: true, value: makeFacts() }),
				issuesCreatedSince: async (repo, since) => {
					queriedRepos.push(`${repo.owner}/${repo.name}@${since}`);
					return { ok: true, value: candidates };
				},
			}),
		);

		const result = await reader.read(agenda, null, "reconcile");
		expect(result.ok).toBe(true);
		expect(queriedRepos).toEqual(["acme/app@1000", "acme/app@1000"]);
		if (result.ok) {
			expect(result.value.createdIssues).toHaveLength(1);
			expect(sameRef(result.value.createdIssues[0]!.issue, issueRef(60))).toBe(true);
		}
	});

	test("collects tree scope, openPrsByHead, maintenanceIntents, and two-hop contains reads for tree actions and closure.treePrs", async () => {
		const BUFFER = "tree/acme-app-1";
		const BUFFER_HEAD_A = "c".repeat(40);
		const BUFFER_HEAD_B = "d".repeat(40);
		const TREE_PR_HEAD_B = "e".repeat(40);
		const TREE_MERGE_SHA_A = "f".repeat(40);
		const TREE_MERGE_SHA_B = "9".repeat(40);

		const agenda = makeAgenda();
		agenda.workflow = { ...agenda.workflow, deliveryMode: "tree", mergeStrategy: "squash" };
		agenda.tickets = [
			{
				...agenda.tickets[0]!,
				id: "T1",
				issue: issueRef(2, REPO_A),
				target: { repo: REPO_A, base: BUFFER },
				terminal: { kind: "merged", pr: prRef(10, REPO_A), mergeSha: MERGE_SHA_1, at: 2_000 },
			},
			{
				...agenda.tickets[0]!,
				id: "T2",
				issue: issueRef(3, REPO_B),
				target: { repo: REPO_B, base: BUFFER },
				terminal: { kind: "merged", pr: prRef(11, REPO_B), mergeSha: MERGE_SHA_2, at: 2_500 },
			},
		];
		agenda.closure = {
			id: `${agenda.id}/closure`,
			revision: 2,
			state: "LandingNonRoot",
			stamp: {
				kind: "parent",
				parent: issueRef(1),
				bodyHash: bodyHash("parent"),
				children: [],
				targets: [
					{ repo: REPO_A, base: BUFFER },
					{ repo: REPO_B, base: BUFFER },
				],
				rulingsHash: bodyHash("[]"),
			},
			visits: { Reviewing: 1, LandingNonRoot: 1 },
			gates: {},
			rulings: [],
			notes: [],
			treePrs: [
				{
					repo: REPO_B,
					isRoot: false,
					headBranch: BUFFER,
					baseBranch: "release",
					pr: prRef(401, REPO_B),
					head: TREE_PR_HEAD_B,
					mergeSha: TREE_MERGE_SHA_B,
					mergedAt: 3_000,
				},
				{
					repo: REPO_A,
					isRoot: true,
					headBranch: BUFFER,
					baseBranch: "main",
					pr: prRef(402, REPO_A),
					head: BUFFER_HEAD_A,
					mergeSha: null,
					mergedAt: null,
				},
			],
		};
		agenda.effects = [
			makeEffect(
				"e-ensure",
				{ kind: "ensureBranch", repo: REPO_B, branch: BUFFER, fromBranch: "release", fromHead: BASE_B },
				{ kind: "confirmed", result: { kind: "branchEnsured", repo: REPO_B, branch: BUFFER, head: BASE_B } },
			),
			makeEffect(
				"e-publish-tree-pending",
				{
					kind: "publishTreePr",
					parent: issueRef(1),
					repo: REPO_A,
					headBranch: BUFFER,
					head: BUFFER_HEAD_A,
					baseBranch: "main",
					pr: null,
					expectedBodyHash: null,
					title: "Tree acme/app#1",
					body: "Tree acme/app#1",
				},
				{ kind: "executing", startedAt: 2_800 },
			),
			makeEffect(
				"e-publish-tree-confirmed",
				{
					kind: "publishTreePr",
					parent: issueRef(1),
					repo: REPO_B,
					headBranch: BUFFER,
					head: BUFFER_HEAD_B,
					baseBranch: "release",
					pr: null,
					expectedBodyHash: null,
					title: "Tree acme/app#1",
					body: "Tree acme/app#1",
				},
				{ kind: "confirmed", result: { kind: "treePrPublished", repo: REPO_B, pr: prRef(401, REPO_B) } },
			),
			makeEffect(
				"e-merge-tree-root",
				{
					kind: "mergeTreePr",
					parent: issueRef(1),
					repo: REPO_A,
					pr: prRef(402, REPO_A),
					head: BUFFER_HEAD_A,
					baseBranch: "main",
					stampHash: bodyHash("stamp"),
				},
				{ kind: "ready" },
			),
			makeEffect(
				"e-merge-tree-done",
				{
					kind: "mergeTreePr",
					parent: issueRef(1),
					repo: REPO_B,
					pr: prRef(401, REPO_B),
					head: TREE_PR_HEAD_B,
					baseBranch: "release",
					stampHash: bodyHash("stamp"),
				},
				{
					kind: "confirmed",
					result: { kind: "treePrMerged", repo: REPO_B, pr: prRef(401, REPO_B), mergeSha: TREE_MERGE_SHA_B, at: 3_000 },
				},
			),
		];

		const seenScopes: SourceScope[] = [];
		const openHeadCalls: Array<{ repo: string; branch: string; base: string }> = [];
		const containsCalls: Array<{ repo: string; ancestor: string; descendant: string }> = [];

		const treeFacts = makeFacts({
			issues: [
				{
					ref: issueRef(1),
					body: "parent",
					bodyHash: bodyHash("parent"),
					updatedAt: 10,
					state: "open",
					lastClose: null,
					lastReopen: null,
					children: [issueRef(2, REPO_A), issueRef(3, REPO_B)],
					meerkat: null,
				},
				{
					ref: issueRef(2, REPO_A),
					body: "ticket 1",
					bodyHash: bodyHash("ticket 1"),
					updatedAt: 10,
					state: "open",
					lastClose: null,
					lastReopen: null,
					children: [],
					meerkat: null,
				},
				{
					ref: issueRef(3, REPO_B),
					body: "ticket 2",
					bodyHash: bodyHash("ticket 2"),
					updatedAt: 10,
					state: "open",
					lastClose: null,
					lastReopen: null,
					children: [],
					meerkat: null,
				},
			],
			repos: [
				{
					repo: REPO_A,
					defaultBranch: "main",
					defaultHead: BASE_A,
					bases: [
						{
							name: "main",
							state: { kind: "present", head: BASE_A, isDefault: true, rules: { required: [], strict: false, constraints: [] } },
						},
						{
							name: BUFFER,
							state: { kind: "present", head: BUFFER_HEAD_A, isDefault: false, rules: { required: [], strict: false, constraints: [] } },
						},
					],
				},
				{
					repo: REPO_B,
					defaultBranch: "release",
					defaultHead: BASE_B,
					bases: [
						{
							name: "release",
							state: { kind: "present", head: BASE_B, isDefault: true, rules: { required: [], strict: false, constraints: [] } },
						},
						{
							name: BUFFER,
							state: { kind: "present", head: BUFFER_HEAD_B, isDefault: false, rules: { required: [], strict: false, constraints: [] } },
						},
					],
				},
			],
			prs: [
				{
					...makePr(prRef(401, REPO_B), { kind: "merged", sha: TREE_MERGE_SHA_B, at: 3_000 }, { repo: REPO_B, base: "release" }),
					headRepo: REPO_B,
					headBranch: BUFFER,
					head: TREE_PR_HEAD_B,
				},
				{
					...makePr(prRef(402, REPO_A), { kind: "merged", sha: TREE_MERGE_SHA_A, at: 3_500 }, { repo: REPO_A, base: "main" }),
					headRepo: REPO_A,
					headBranch: BUFFER,
					head: BUFFER_HEAD_A,
				},
			],
		});

		const reader = createSourceReader(
			stubGitHub({
				openPrsByHead: async (headRepo, branch, target) => {
					openHeadCalls.push({ repo: `${headRepo.owner}/${headRepo.name}`, branch, base: target.base });
					return {
						ok: true,
						value: [
							{
								...makePr(prRef(405, REPO_A), { kind: "open" }, { repo: REPO_A, base: "main" }),
								headRepo: REPO_A,
								headBranch: BUFFER,
								head: BUFFER_HEAD_A,
							},
						],
					};
				},
				facts: async (scope) => {
					seenScopes.push(structuredClone(scope));
					return { ok: true, value: structuredClone(treeFacts) };
				},
				contains: async (repo, ancestor, descendant) => {
					containsCalls.push({ repo: `${repo.owner}/${repo.name}`, ancestor, descendant });
					return { ok: true, value: "contains" };
				},
			}),
		);

		const read = await reader.read(agenda, null, "tree-refresh", {
			effectId: "e-publish-tree-pending",
			result: { kind: "treePrPublished", repo: REPO_A, pr: prRef(402, REPO_A) },
		});
		expect(read.ok).toBe(true);
		expect(openHeadCalls).toEqual([{ repo: "acme/app", branch: BUFFER, base: "main" }]);

		const scope = seenScopes[0]!;
		expect(scope.repos.find((item) => item.repo.name === "app")?.bases).toEqual(expect.arrayContaining(["main", BUFFER]));
		expect(scope.repos.find((item) => item.repo.name === "lib")?.bases).toEqual(expect.arrayContaining(["release", BUFFER]));
		expect(scope.branches).toEqual(
			expect.arrayContaining([
				{ repo: REPO_A, name: BUFFER },
				{ repo: REPO_B, name: BUFFER },
			]),
		);
		expect(scope.prs.map((item) => `${item.repo.name}#${item.number}`)).toEqual(
			expect.arrayContaining(["app#10", "lib#11", "lib#401", "app#402", "app#405"]),
		);
		expect(scope.maintenanceIntents).toEqual([
			{ kind: "systemCreated", pr: prRef(401, REPO_B), effectId: "e-publish-tree-confirmed" },
			{ kind: "systemCreated", pr: prRef(402, REPO_A), effectId: "e-publish-tree-pending" },
		]);

		expect(containsCalls).toEqual([
			{ repo: "acme/app", ancestor: MERGE_SHA_1, descendant: BUFFER_HEAD_A },
			{ repo: "acme/app", ancestor: MERGE_SHA_1, descendant: BASE_A },
			{ repo: "acme/lib", ancestor: MERGE_SHA_2, descendant: BUFFER_HEAD_B },
			{ repo: "acme/lib", ancestor: MERGE_SHA_2, descendant: BASE_B },
			{ repo: "acme/lib", ancestor: MERGE_SHA_2, descendant: TREE_PR_HEAD_B },
			{ repo: "acme/lib", ancestor: TREE_MERGE_SHA_B, descendant: BASE_B },
			{ repo: "acme/app", ancestor: TREE_MERGE_SHA_A, descendant: BASE_A },
		]);
	});
});
