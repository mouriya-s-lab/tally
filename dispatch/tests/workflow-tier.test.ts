import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { YAML } from "bun";
import { seatBrief } from "../src/domain/briefs.ts";
import { applyOperation, availableRoles, confirmEffect, createAgenda, currentSeat, satisfiedResult } from "../src/domain/engine.ts";
import type {
	Agenda,
	Caller,
	Effect,
	Facts,
	IssueRef,
	ParseError,
	PrSnapshot,
	Repo,
	Result,
	RiskTier,
	Role,
	Target,
	Ticket,
} from "../src/domain/model.ts";
import { encodeWorkflow, type Judge, parseWorkflow, type Workflow } from "../src/domain/workflow.ts";

const source = await Bun.file(new URL("../src/default-workflow.yml", import.meta.url)).text();
const defaultWorkflow = unwrap(parseWorkflow(YAML.parse(source)), "default workflow");

function unwrap<T, E>(result: Result<T, E>, label: string): T {
	if (!result.ok) throw new Error(`${label} failed: ${JSON.stringify(result.error)}`);
	return result.value;
}
function edited(text: string): Result<Workflow, ParseError> {
	return parseWorkflow(YAML.parse(text));
}
function judgesOf(workflow: Workflow): Judge[] {
	return [...Object.values(workflow.ticket.states), ...Object.values(workflow.parent.states)].flatMap((state) =>
		state.kind === "judge" ? state.judges : [],
	);
}

describe("workflow tier predicate and seat options", () => {
	test("tier conditions parse, encode and parse back exactly", () => {
		const text = source.replace("{all: [{checks: passing}, {mergeable: 'yes'}]}", "{all: [{checks: passing}, {not: {tier: critical}}]}");
		const workflow = unwrap(edited(text), "tier workflow");
		const awaiting = workflow.ticket.states.AwaitingChecks;
		expect(awaiting?.kind === "decision" ? awaiting.branches.map((branch) => branch.when) : null).toEqual([
			{
				kind: "all",
				of: [
					{ kind: "checks", is: "passing" },
					{ kind: "mergeable", is: "yes" },
					{ kind: "tier", is: "fast" },
				],
			},
			{
				kind: "all",
				of: [
					{ kind: "checks", is: "passing" },
					{ kind: "not", of: { kind: "tier", is: "critical" } },
				],
			},
		]);
		expect(parseWorkflow(encodeWorkflow(workflow))).toEqual({ ok: true, value: workflow });
	});

	test("unknown tiers and tier conditions in the parent machine are refused", () => {
		expect(edited(source.replace("{tier: fast}]}", "{tier: slow}]}"))).toMatchObject({
			ok: false,
			error: { path: expect.stringContaining("tier") },
		});
		const parent = source.replace(
			"      on: {passed: Closing, rejected: escalate, escalated: escalate}\n    Closing:\n      kind: action\n      action: closeParent",
			"      on: {passed: [{when: {tier: fast}, to: Closing}, {to: Closing}], rejected: escalate, escalated: escalate}\n    Closing:\n      kind: action\n      action: closeParent",
		);
		expect(parent).not.toBe(source);
		expect(edited(parent)).toEqual({
			ok: false,
			error: { path: "parent.states.Reviewing", reason: "the parent machine has no ticket tier; use visits, all, any or not" },
		});
	});

	test("work and judge seats carry harness, runtime, model, effort, cache TTL and stance through encode and parse", () => {
		const text = source
			.replace(
				"      agent: dispatch-owner\n",
				"      agent: dispatch-owner\n      harness: oar\n      runtime: claude\n      model: anthropic/claude-opus-4-6\n      effort: high\n      cacheTtl: 1h\n",
			)
			.replace("          stance: blackBox\n", "          stance: blackBox\n          harness: omp-tern\n          cacheTtl: 5m\n");
		const workflow = unwrap(edited(text), "seat options");
		expect(workflow.ticket.states.Coding).toMatchObject({
			harness: { kind: "oar", runtime: "claude" },
			model: "anthropic/claude-opus-4-6",
			effort: "high",
			cacheTtl: "1h",
		});
		const reviewing = workflow.ticket.states.Reviewing;
		expect(reviewing?.kind === "judge" ? reviewing.judges[1] : null).toMatchObject({
			role: "accept",
			stance: "blackBox",
			harness: { kind: "omp-tern" },
			cacheTtl: "5m",
		});
		expect(parseWorkflow(encodeWorkflow(workflow))).toEqual({ ok: true, value: workflow });
	});

	test("incoherent seat harnesses, unknown stances and stances on the wrong subject are refused", () => {
		for (const [text, path] of [
			[
				source.replace("      agent: dispatch-owner\n", "      agent: dispatch-owner\n      runtime: claude\n"),
				"ticket.states.Coding.runtime",
			],
			[
				source.replace("          stance: whiteBox\n", "          stance: whiteBox\n          harness: oar\n"),
				"ticket.states.Reviewing.judges[0].runtime",
			],
			[source.replace("stance: whiteBox", "stance: greyBox"), "ticket.states.Reviewing.judges[0].stance"],
			[source.replace("stance: whiteBox", "stance: postMerge"), "ticket.states.Reviewing.judges"],
			[source.replace("          stance: postMerge\n", "          stance: whiteBox\n"), "ticket.states.Verifying.judges"],
			[
				source.replace("        - role: closure\n", "        - role: closure\n          stance: contractVerifier\n"),
				"parent.states.Reviewing.judges",
			],
		] as const)
			expect(edited(text)).toMatchObject({ ok: false, error: { path } });
		expect(edited(source.replace("        - role: closure\n", "        - role: closure\n          stance: blackBox\n")).ok).toBe(true);
	});

	test("every work state of one role keeps one harness, and SuspendedOnGraph is a reserved state name", () => {
		const workflow = structuredClone(defaultWorkflow);
		const coding = workflow.ticket.states.Coding!;
		if (coding.kind !== "work") throw new Error("Expected Coding work state");
		workflow.ticket.states.Rework = { ...structuredClone(coding), harness: { kind: "omp-tern" } };
		coding.on.escalated.otherwise = "Rework";
		expect(parseWorkflow(encodeWorkflow(workflow))).toMatchObject({ ok: false, error: { path: "ticket.states.Rework.harness" } });
		workflow.ticket.states.Rework = structuredClone(coding);
		expect(parseWorkflow(encodeWorkflow(workflow)).ok).toBe(true);
		const reserved = structuredClone(defaultWorkflow);
		reserved.ticket.states.SuspendedOnGraph = { kind: "final", guard: null };
		expect(parseWorkflow(encodeWorkflow(reserved))).toMatchObject({ ok: false, error: { path: "ticket.states.SuspendedOnGraph" } });
	});

	test("the built-in judges take orthogonal stances with distinct duties", () => {
		const judges = judgesOf(defaultWorkflow);
		expect(judges.map((judge) => [judge.role, judge.stance])).toEqual([
			["review", "whiteBox"],
			["accept", "blackBox"],
			["verify", "contractVerifier"],
			["postMerge", "postMerge"],
			["closure", undefined],
		]);
		expect(new Set(judges.map((judge) => judge.brief)).size).toBe(judges.length);
	});
});

const REPO: Repo = { owner: "octo", name: "arena" };
const ISSUE: IssueRef = { repo: REPO, number: 12 };
const PR: IssueRef = { repo: REPO, number: 40 };
const TARGET: Target = { repo: REPO, base: "main" };
const BRANCH = "feature/12";
const HEAD = "1".repeat(40);
const MERGE = "3".repeat(40);
const BASE = "4".repeat(40);
const AT = 1_000;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const contract = (tier: RiskTier | null) => `Deliver the flag.\n${tier ? `<!-- dispatch:meta {"tier":"${tier}"} -->\n` : ""}`;

function facts(body: string, pr: PrSnapshot["state"] | null, base: string, closed = false): Facts {
	return {
		viewer: "octo",
		issues: [
			{
				ref: ISSUE,
				body,
				bodyHash: sha256(body),
				updatedAt: AT,
				state: closed ? "closed" : "open",
				lastClose: closed ? { id: "close-1", at: AT + 2 } : null,
				lastReopen: null,
				children: [],
				meerkat: null,
			},
		],
		prs: pr
			? [
					{
						ref: PR,
						headRepo: REPO,
						headBranch: BRANCH,
						head: HEAD,
						target: TARGET,
						title: "Flag",
						body: "Closes #12",
						bodyHash: sha256("Closes #12"),
						updatedAt: AT,
						state: pr,
						closes: [ISSUE],
						mergeable: "yes",
						checks: { kind: "passing", required: [] },
					},
				]
			: [],
		links: [],
		repos: [
			{
				repo: REPO,
				defaultBranch: "main",
				defaultHead: base,
				bases: [
					{ name: "main", state: { kind: "present", head: base, isDefault: true, rules: { required: [], strict: true, constraints: [] } } },
				],
			},
		],
		branches: [{ repo: REPO, name: BRANCH, state: { kind: "present", head: HEAD } }],
		maintenance: pr
			? [
					{
						pr: PR,
						result: {
							kind: "maintainable",
							basis: {
								headRepo: REPO,
								headBranch: BRANCH,
								viewerPermission: "ADMIN",
								author: "octo",
								maintainerCanModify: true,
								authorization: { kind: "actorIsAuthor", actor: "octo" },
							},
						},
					},
				]
			: [],
		commits: [],
		checkAttempts: [],
		createdIssues: [],
	};
}
const seat = (role: Role, revision: number): Caller => ({
	agentId: `${role}-agent`,
	sessionId: `${role}-session`,
	sessionFile: `/tmp/${role}.json`,
	kind: "seat",
	ticketId: "T",
	role,
	revision,
});
const ticketOf = (agenda: Agenda): Ticket => agenda.tickets[0]!;

function confirm(agenda: Agenda, match: (effect: Effect) => boolean, observed: Facts): void {
	const effect = agenda.effects.find((item) => match(item) && item.state.kind === "ready");
	if (!effect) throw new Error("effect is missing");
	const result = satisfiedResult(agenda, effect, observed);
	if (!result) throw new Error("effect was not source-confirmed");
	confirmEffect(agenda, effect, result, observed, AT);
}

function published(tier: RiskTier | null): Agenda {
	const body = contract(tier);
	const convened = unwrap(
		createAgenda(
			{ op: "convene", parent: null, tickets: [{ id: "T", issue: ISSUE, target: TARGET, dependsOn: [], adoptPr: null }] },
			defaultWorkflow,
			facts(body, null, BASE),
			AT,
			"agenda-tier",
		),
		"convene",
	);
	const submitted = unwrap(
		applyOperation(
			convened,
			{ op: "submit", ticketId: "T", revision: 1, branch: BRANCH, head: HEAD, title: "Flag", body: "Closes #12" },
			seat("owner", 1),
			facts(body, null, BASE),
			AT,
			null,
		),
		"submit",
	);
	confirm(submitted, (effect) => effect.action.kind === "publishPr", facts(body, { kind: "open" }, BASE));
	return submitted;
}

function approve(agenda: Agenda, role: Role, observed: Facts): Agenda {
	const revision = ticketOf(agenda).revision;
	return unwrap(
		applyOperation(
			agenda,
			{ op: "verdict", ticketId: "T", revision, role, ok: true, note: `${role} HEAD ${HEAD}` },
			seat(role, revision),
			observed,
			AT,
			null,
		),
		`${role} verdict`,
	);
}

describe("risk-tiered routing of the built-in workflow", () => {
	test("standard, critical and unmarked tickets take the dual white-box and black-box review", () => {
		for (const tier of [null, "standard", "critical"] as const) {
			const agenda = published(tier);
			expect(ticketOf(agenda).state).toBe("Reviewing");
			expect(availableRoles(agenda, ticketOf(agenda))).toEqual(["review", "accept"]);
		}
	});

	test("a fast ticket passes one contract verifier, merges and closes without a post-merge judge", () => {
		const body = contract("fast");
		const agenda = published("fast");
		expect(ticketOf(agenda).state).toBe("ContractVerifying");
		expect(availableRoles(agenda, ticketOf(agenda))).toEqual(["verify"]);
		const merging = approve(agenda, "verify", facts(body, { kind: "open" }, BASE));
		expect(ticketOf(merging).state).toBe("FastMerging");
		const merged = facts(body, { kind: "merged", sha: MERGE, at: AT + 1 }, MERGE);
		confirm(merging, (effect) => effect.action.kind === "merge", merged);
		expect(ticketOf(merging).state).toBe("FastClosing");
		confirm(
			merging,
			(effect) => effect.action.kind === "setIssueState",
			facts(body, { kind: "merged", sha: MERGE, at: AT + 1 }, MERGE, true),
		);
		expect(ticketOf(merging).state).toBe("Done");
		expect(Object.keys(ticketOf(merging).visits)).not.toContain("Verifying");
		expect(Object.keys(ticketOf(merging).visits)).not.toContain("Reviewing");
	});

	test("a fast-path merge returns to post-merge verification once the ticket is no longer fast", () => {
		const body = contract("fast");
		const merging = approve(published("fast"), "verify", facts(body, { kind: "open" }, BASE));
		ticketOf(merging).contract.body = contract("standard");
		confirm(merging, (effect) => effect.action.kind === "merge", facts(body, { kind: "merged", sha: MERGE, at: AT + 1 }, MERGE));
		expect(ticketOf(merging).state).toBe("Verifying");
		expect(availableRoles(merging, ticketOf(merging))).toEqual(["postMerge"]);
	});

	test("judge seats carry their stance into distinct briefs while the ticket snapshot stays last", () => {
		const briefs = new Map<Role, string>();
		const standard = published("standard");
		for (const role of ["review", "accept"]) {
			const spec = currentSeat(standard, "T", role);
			expect(spec?.kind === "judge" ? spec.stance : null).toBe(role === "review" ? "whiteBox" : "blackBox");
			briefs.set(role, seatBrief(standard, "T", spec!, null));
		}
		const fast = published("fast");
		briefs.set("verify", seatBrief(fast, "T", currentSeat(fast, "T", "verify")!, null));
		const texts = [...briefs.values()];
		expect(new Set(texts).size).toBe(3);
		for (const text of texts) expect(JSON.parse(text.slice(text.lastIndexOf("\n\n") + 2))).toMatchObject({ id: "T" });
		const stanceParagraphs = texts.map((text) => text.split("\n\n").find((paragraph) => paragraph.startsWith("Your stance is")));
		expect(new Set(stanceParagraphs).size).toBe(3);
		expect(stanceParagraphs.every((paragraph) => paragraph !== undefined)).toBe(true);
	});
});
