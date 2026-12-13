import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { YAML } from "bun";
import {
	applyOperation,
	availableRoles,
	closureRoles,
	confirmEffect,
	createAgenda,
	defaultBranchLanded,
	effectPrecondition,
	failEffect,
	REPLAYABLE,
	satisfiedResult,
	settleCheck,
} from "../src/domain/engine.ts";
import type {
	Agenda,
	Caller,
	DomainError,
	Effect,
	Facts,
	IssueRef,
	IssueSnapshot,
	MaintenanceObservation,
	PrSnapshot,
	Repo,
	RepoSnapshot,
	Result,
	Role,
	Target,
	Ticket,
	Workflow,
} from "../src/domain/model.ts";
import { encodeAgenda, parseAgenda } from "../src/domain/parse.ts";
import { STOP_REMINDERS, seatStop } from "../src/domain/seat-stop.ts";
import { encodeWorkflow, parseWorkflow, type TicketState } from "../src/domain/workflow.ts";
import { checkedReconcile as reconcile } from "./reconcile-check.ts";

const defaultWorkflow = unwrap(
	parseWorkflow(YAML.parse(await Bun.file(new URL("../src/default-workflow.yml", import.meta.url)).text())),
	"default workflow",
);

const REPO: Repo = { owner: "RiriAgent", name: "dispatch-lifecycle" };
const ISSUE: IssueRef = { repo: REPO, number: 189 };
const PR: IssueRef = { repo: REPO, number: 99 };
const TARGET: Target = { repo: REPO, base: "main" };
const TICKET = "T1";
const BRANCH = "feature/189";
const CONTRACT = "Deliver the ticket-state-machine regression.\n";
const DRIFTED_CONTRACT = "Rewritten contract after approval.\n";
const PR_TITLE = "Ticket lifecycle regression";
const PR_BODY = "Closes #189";
const HEAD = "1".repeat(40);
const DRIFTED_HEAD = "2".repeat(40);
const MERGE = "3".repeat(40);
const BASE = "4".repeat(40);
const AT = 1_000;
const MERGED_AT = 3_000;
const CLOSED_AT = 4_000;
const OWNER_SESSION = "/tmp/dispatch/T1-owner.json";
const REVIEW_SESSION = "/tmp/dispatch/T1-review.json";
const ACCEPT_SESSION = "/tmp/dispatch/T1-accept.json";
const POST_MERGE_SESSION = "/tmp/dispatch/T1-postmerge.json";

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function unwrap<T, E>(result: Result<T, E>, label: string): T {
	if (!result.ok) throw new Error(`${label} failed: ${JSON.stringify(result.error)}`);
	return result.value;
}

function ticketOf(state: Agenda, id = TICKET): Ticket {
	const ticket = state.tickets.find((item) => item.id === id);
	if (!ticket) throw new Error(`ticket ${id} is missing`);
	return ticket;
}

function effectOf(state: Agenda, match: (effect: Effect) => boolean): Effect {
	const effect = state.effects.find(match);
	if (!effect) throw new Error("effect is missing");
	return effect;
}

function seat(role: Role, sessionFile: string, revision: number): Extract<Caller, { kind: "seat" }> {
	return { agentId: `${role}-agent`, sessionId: `${role}-session`, sessionFile, kind: "seat", ticketId: TICKET, role, revision };
}

function buildFacts(input: {
	issues: Facts["issues"];
	prs?: Facts["prs"];
	repos?: Facts["repos"];
	branches?: Facts["branches"];
	maintenance?: Facts["maintenance"];
}): Facts {
	return {
		viewer: "RiriAgent",
		issues: input.issues,
		prs: input.prs ?? [],
		links: [],
		repos: input.repos ?? [],
		branches: input.branches ?? [],
		maintenance: input.maintenance ?? [],
		commits: [],
		checkAttempts: [],
		createdIssues: [],
	};
}

function issueSnapshot(state: "open" | "closed", lastClose: IssueSnapshot["lastClose"], body = CONTRACT): IssueSnapshot {
	return { ref: ISSUE, body, bodyHash: sha256(body), updatedAt: 1_000, state, lastClose, lastReopen: null, children: [], meerkat: null };
}

function repoSnapshot(head: string): RepoSnapshot {
	return {
		repo: REPO,
		defaultBranch: "main",
		defaultHead: head,
		bases: [{ name: "main", state: { kind: "present", head, isDefault: true, rules: { required: [], strict: true, constraints: [] } } }],
	};
}

function branch(head: string): Facts["branches"][number] {
	return { repo: REPO, name: BRANCH, state: { kind: "present", head } };
}

const OPEN_STATE: PrSnapshot["state"] = { kind: "open" };
const MERGED_STATE: PrSnapshot["state"] = { kind: "merged", sha: MERGE, at: MERGED_AT };

const MAINTAINABLE: MaintenanceObservation = {
	pr: PR,
	result: {
		kind: "maintainable",
		basis: {
			headRepo: REPO,
			headBranch: BRANCH,
			viewerPermission: "ADMIN",
			author: "RiriAgent",
			maintainerCanModify: true,
			authorization: { kind: "actorIsAuthor", actor: "RiriAgent" },
		},
	},
};

function openSource(): Facts {
	return buildFacts({ issues: [issueSnapshot("open", null)], repos: [repoSnapshot(BASE)], branches: [branch(HEAD)] });
}

function scenario(options: {
	prHead: string;
	baseHead: string;
	prState: PrSnapshot["state"];
	issueState: "open" | "closed";
	lastClose?: IssueSnapshot["lastClose"];
	prBody?: string;
	contractBody?: string;
}): Facts {
	return buildFacts({
		issues: [issueSnapshot(options.issueState, options.lastClose ?? null, options.contractBody ?? CONTRACT)],
		repos: [repoSnapshot(options.baseHead)],
		branches: [branch(options.prHead)],
		prs: [
			{
				ref: PR,
				headRepo: REPO,
				headBranch: BRANCH,
				head: options.prHead,
				target: TARGET,
				title: PR_TITLE,
				body: options.prBody ?? PR_BODY,
				bodyHash: sha256(options.prBody ?? PR_BODY),
				updatedAt: 2_000,
				state: options.prState,
				closes: [ISSUE],
				mergeable: "yes",
				checks: { kind: "passing", required: [] },
			},
		],
		maintenance: [MAINTAINABLE],
	});
}

function conveneTicket(workflow: Workflow = defaultWorkflow): Agenda {
	return unwrap(
		createAgenda(
			{ op: "convene", parent: null, tickets: [{ id: TICKET, issue: ISSUE, target: TARGET, dependsOn: [], adoptPr: null }] },
			workflow,
			openSource(),
			AT,
			"agenda-1",
		),
		"convene",
	);
}

function publishTicket(workflow: Workflow = defaultWorkflow): { agenda: Agenda; facts: Facts } {
	const publishing = unwrap(
		applyOperation(
			conveneTicket(workflow),
			{ op: "submit", ticketId: TICKET, revision: 1, branch: BRANCH, head: HEAD, title: PR_TITLE, body: PR_BODY },
			seat("owner", OWNER_SESSION, 1),
			openSource(),
			AT,
			null,
		),
		"owner submit",
	);
	const effect = effectOf(publishing, (item) => item.action.kind === "publishPr");
	const facts = scenario({ prHead: HEAD, baseHead: BASE, prState: OPEN_STATE, issueState: "open" });
	const result = satisfiedResult(publishing, effect, facts);
	if (!result) throw new Error("publication was not source-confirmed");
	confirmEffect(publishing, effect, result, facts, AT);
	return { agenda: publishing, facts };
}

function driveToMerging(): { agenda: Agenda; facts: Facts } {
	const { agenda, facts } = publishTicket();
	const reviewed = unwrap(verdict(agenda, facts, "review"), "review verdict");
	const accepted = unwrap(verdict(reviewed, facts, "accept"), "accept verdict");
	return { agenda: accepted, facts };
}

describe("ticket delivery lifecycle", () => {
	test("an Owner submission is published into the dual-gate review", () => {
		const convened = conveneTicket();
		const coding = ticketOf(convened);
		expect(coding.state).toBe("Coding");
		expect(coding.sessions.owner).toBeUndefined();

		const submitted = unwrap(
			applyOperation(
				convened,
				{ op: "submit", ticketId: TICKET, revision: coding.revision, branch: BRANCH, head: HEAD, title: PR_TITLE, body: PR_BODY },
				seat("owner", OWNER_SESSION, coding.revision),
				openSource(),
				AT,
				null,
			),
			"owner submit",
		);
		const publishing = ticketOf(submitted);
		expect(publishing.state).toBe("Publishing");
		expect(publishing.sessions.owner).toBe(OWNER_SESSION);

		const effect = effectOf(submitted, (item) => item.action.kind === "publishPr");
		const facts = scenario({ prHead: HEAD, baseHead: BASE, prState: OPEN_STATE, issueState: "open" });
		expect(effect.state.kind).toBe("ready");
		expect(effectPrecondition(submitted, effect, facts)).toBeNull();

		const confirmed = satisfiedResult(submitted, effect, facts);
		if (!confirmed) throw new Error("publication was not source-confirmed");
		confirmEffect(submitted, effect, confirmed, facts, AT);

		const published = ticketOf(submitted);
		expect(published.state).toBe("Reviewing");
		expect(published.pr?.ref).toEqual(PR);
		expect(published.gates.Reviewing?.verdicts).toEqual([
			{ role: "review", status: "pending", note: "" },
			{ role: "accept", status: "pending", note: "" },
		]);
		expect(availableRoles(submitted, published)).toEqual(["review", "accept"]);
	});

	test("a rejecting review returns the ticket to Coding with its finding and owner session", () => {
		const { agenda, facts } = publishTicket();
		const before = ticketOf(agenda);
		const rejecting = unwrap(
			applyOperation(
				agenda,
				{
					op: "verdict",
					ticketId: TICKET,
					revision: before.revision,
					role: "review",
					ok: false,
					note: "Missing regression for the drift check.",
				},
				seat("review", REVIEW_SESSION, before.revision),
				facts,
				AT,
				null,
			),
			"review verdict",
		);

		const after = ticketOf(rejecting);
		expect(after.state).toBe("Coding");
		expect(after.revision).toBe(before.revision + 1);
		expect(after.gates.Reviewing).toBeUndefined();
		expect(after.gates.Verifying).toBeUndefined();
		expect(after.sessions.owner).toBe(OWNER_SESSION);
		const finding = after.notes.find((note) => note.author.kind === "seat" && note.author.role === "review" && note.kind === "finding");
		expect(finding?.text).toBe("Missing regression for the drift check.");
		expect(rejecting.effects.some((item) => item.action.kind === "merge")).toBe(false);
	});

	test("an accept rejection after a passing review resets both gates and returns to Coding", () => {
		const { agenda, facts } = publishTicket();
		const revision = ticketOf(agenda).revision;
		const reviewed = unwrap(
			applyOperation(
				agenda,
				{ op: "verdict", ticketId: TICKET, revision, role: "review", ok: true, note: "Review approves." },
				seat("review", REVIEW_SESSION, revision),
				facts,
				AT,
				null,
			),
			"review verdict",
		);
		expect(ticketOf(reviewed).gates.Reviewing?.verdicts.find((verdict) => verdict.role === "review")?.status).toBe("passed");

		const rejected = unwrap(
			applyOperation(
				reviewed,
				{ op: "verdict", ticketId: TICKET, revision, role: "accept", ok: false, note: "Accept demands a regression." },
				seat("accept", ACCEPT_SESSION, revision),
				facts,
				AT,
				null,
			),
			"accept verdict",
		);
		const ticket = ticketOf(rejected);
		expect(ticket.state).toBe("Coding");
		expect(ticket.revision).toBe(revision + 1);
		expect(ticket.gates.Reviewing).toBeUndefined();
		expect(ticket.gates.Verifying).toBeUndefined();
		expect(rejected.effects.some((item) => item.action.kind === "merge")).toBe(false);
	});

	test("both gate approvals merge and postMerge complete the ticket", () => {
		const { agenda, facts } = driveToMerging();
		expect(ticketOf(agenda).state).toBe("Merging");
		const mergeEffect = effectOf(agenda, (item) => item.action.kind === "merge");
		expect(effectPrecondition(agenda, mergeEffect, facts)).toBeNull();

		const mergedFacts = scenario({ prHead: HEAD, baseHead: MERGE, prState: MERGED_STATE, issueState: "open" });
		const merged = satisfiedResult(agenda, mergeEffect, mergedFacts);
		if (!merged) throw new Error("merge was not source-confirmed");
		confirmEffect(agenda, mergeEffect, merged, mergedFacts, AT);

		const verifying = ticketOf(agenda);
		expect(verifying.state).toBe("Verifying");
		expect(verifying.terminal).toEqual({ kind: "merged", pr: PR, mergeSha: MERGE, at: MERGED_AT });
		expect(verifying.gates.Verifying?.verdicts).toEqual([{ role: "postMerge", status: "pending", note: "" }]);

		const postMerged = unwrap(
			applyOperation(
				agenda,
				{ op: "verdict", ticketId: TICKET, revision: verifying.revision, role: "postMerge", ok: true, note: "Post-merge verified." },
				seat("postMerge", POST_MERGE_SESSION, verifying.revision),
				mergedFacts,
				AT,
				null,
			),
			"postMerge verdict",
		);
		expect(ticketOf(postMerged).gates.Verifying?.verdicts).toEqual([{ role: "postMerge", status: "passed", note: "Post-merge verified." }]);

		const closingEffect = effectOf(postMerged, (item) => item.action.kind === "setIssueState" && item.state.kind === "ready");
		const closedFacts = scenario({
			prHead: HEAD,
			baseHead: MERGE,
			prState: MERGED_STATE,
			issueState: "closed",
			lastClose: { id: "close-1", at: CLOSED_AT },
		});
		const closed = satisfiedResult(postMerged, closingEffect, closedFacts);
		if (!closed) throw new Error("issue closure was not source-confirmed");
		confirmEffect(postMerged, closingEffect, closed, closedFacts, AT);

		const done = ticketOf(postMerged);
		expect(done.state).toBe("Done");
		expect(availableRoles(postMerged, done)).toEqual([]);

		const terminal = structuredClone(postMerged);
		reconcile(postMerged, closedFacts, AT + 100);
		expect(postMerged).toEqual(terminal);
		const reVerdict = applyOperation(
			postMerged,
			{ op: "verdict", ticketId: TICKET, revision: done.revision, role: "postMerge", ok: true, note: "Post-merge again." },
			seat("postMerge", POST_MERGE_SESSION, done.revision),
			closedFacts,
			AT,
			null,
		);
		expect(reVerdict.ok).toBe(false);
		expect(postMerged).toEqual(terminal);
	});

	test("a drifted PR head after both approvals cancels the merge and escalates", () => {
		const { agenda, facts } = driveToMerging();
		const mergeEffect = effectOf(agenda, (item) => item.action.kind === "merge");
		const revision = ticketOf(agenda).revision;
		expect(effectPrecondition(agenda, mergeEffect, facts)).toBeNull();

		const drifted = scenario({ prHead: DRIFTED_HEAD, baseHead: BASE, prState: OPEN_STATE, issueState: "open" });
		reconcile(agenda, drifted, AT + 100);
		const ticket = ticketOf(agenda);
		expect(ticket.state).toBe("Escalated");
		expect(ticket.revision).toBe(revision + 1);
		expect(ticket.gates.Reviewing).toBeUndefined();
		expect(ticket.gates.Verifying).toBeUndefined();
		expect(effectPrecondition(agenda, mergeEffect, drifted)).not.toBeNull();

		const escalated = structuredClone(agenda);
		reconcile(agenda, drifted, AT + 200);
		expect(agenda).toEqual(escalated);
	});

	test("review and accept open only once the PR is mergeable with passing required checks", () => {
		const submitted = unwrap(
			applyOperation(
				conveneTicket(),
				{ op: "submit", ticketId: TICKET, revision: 1, branch: BRANCH, head: HEAD, title: PR_TITLE, body: PR_BODY },
				seat("owner", OWNER_SESSION, 1),
				openSource(),
				AT,
				null,
			),
			"owner submit",
		);
		const effect = effectOf(submitted, (item) => item.action.kind === "publishPr");
		const facts = scenario({ prHead: HEAD, baseHead: BASE, prState: OPEN_STATE, issueState: "open" });
		const pr = facts.prs[0]!;
		pr.mergeable = "unknown";
		const published = satisfiedResult(submitted, effect, facts);
		if (!published) throw new Error("publication was not source-confirmed");
		confirmEffect(submitted, effect, published, facts, AT);
		expect(ticketOf(submitted).state).toBe("AwaitingChecks");
		expect(availableRoles(submitted, ticketOf(submitted))).toEqual([]);

		pr.mergeable = "yes";
		pr.checks = { kind: "pending", required: [{ identity: { name: "ci", source: { kind: "any" } }, head: HEAD }] };
		reconcile(submitted, facts, AT + 1);
		expect(availableRoles(submitted, ticketOf(submitted))).toEqual([]);

		pr.checks = { kind: "passing", required: [] };
		reconcile(submitted, facts, AT + 2);
		expect(availableRoles(submitted, ticketOf(submitted))).toEqual(["review", "accept"]);
	});

	test("a new head on the open PR restarts both gates on its fingerprint instead of escalating", () => {
		const { agenda, facts } = publishTicket();
		const revision = ticketOf(agenda).revision;
		const reviewed = unwrap(verdict(agenda, facts, "review"), "review verdict");
		reconcile(reviewed, scenario({ prHead: DRIFTED_HEAD, baseHead: BASE, prState: OPEN_STATE, issueState: "open" }), AT + 1);
		const ticket = ticketOf(reviewed);
		expect(ticket.state).toBe("Reviewing");
		expect(ticket.revision).toBe(revision + 2);
		expect(ticket.pr?.head).toBe(DRIFTED_HEAD);
		expect(ticket.gates.Reviewing).toMatchObject({
			stamp: { head: DRIFTED_HEAD },
			verdicts: [
				{ role: "review", status: "pending" },
				{ role: "accept", status: "pending" },
			],
		});
	});

	test("a contract body change after both approvals escalates without an authorized merge", () => {
		const { agenda, facts } = driveToMerging();
		const mergeEffect = effectOf(agenda, (item) => item.action.kind === "merge");
		expect(effectPrecondition(agenda, mergeEffect, facts)).toBeNull();

		const drifted = scenario({ prHead: HEAD, baseHead: BASE, prState: OPEN_STATE, issueState: "open", contractBody: DRIFTED_CONTRACT });
		reconcile(agenda, drifted, AT + 100);
		expect(ticketOf(agenda).state).toBe("Escalated");
		expect(effectPrecondition(agenda, mergeEffect, drifted)).not.toBeNull();
	});

	test("a removed closing keyword after both approvals escalates without an authorized merge", () => {
		const { agenda, facts } = driveToMerging();
		const mergeEffect = effectOf(agenda, (item) => item.action.kind === "merge");
		expect(effectPrecondition(agenda, mergeEffect, facts)).toBeNull();

		const drifted = scenario({ prHead: HEAD, baseHead: BASE, prState: OPEN_STATE, issueState: "open", prBody: "Relates to #189" });
		reconcile(agenda, drifted, AT + 100);
		expect(ticketOf(agenda).state).toBe("Escalated");
		expect(effectPrecondition(agenda, mergeEffect, drifted)).not.toBeNull();
	});

	test("reconcile and effect confirmation are idempotent while review is pending", () => {
		const { agenda, facts } = publishTicket();
		const unpublished = structuredClone(agenda);
		reconcile(agenda, facts, AT);
		expect(agenda).toEqual(unpublished);

		const publishEffect = effectOf(agenda, (item) => item.action.kind === "publishPr" && item.state.kind === "confirmed");
		if (publishEffect.state.kind !== "confirmed") throw new Error("publishPr effect did not confirm");
		const confirmed = structuredClone(agenda);
		confirmEffect(agenda, publishEffect, publishEffect.state.result, facts, AT);
		expect(agenda).toEqual(confirmed);

		const { agenda: merging, facts: mergeFacts } = driveToMerging();
		const mergingSnapshot = structuredClone(merging);
		reconcile(merging, mergeFacts, AT);
		expect(merging).toEqual(mergingSnapshot);
		expect(merging.effects.filter((item) => item.action.kind === "merge").length).toBe(1);
	});
});

test("independent tickets are runnable while a dependent waits for source-confirmed noCode closure", () => {
	const source = openSource();
	const second = { repo: REPO, number: 190 },
		third = { repo: REPO, number: 191 };
	source.issues.push({ ...issueSnapshot("open", null), ref: second }, { ...issueSnapshot("open", null), ref: third });
	let agenda = unwrap(
		createAgenda(
			{
				op: "convene",
				parent: null,
				tickets: [
					{ id: TICKET, issue: ISSUE, target: TARGET, dependsOn: [], adoptPr: null },
					{ id: "B", issue: second, target: TARGET, dependsOn: [], adoptPr: null },
					{ id: "C", issue: third, target: TARGET, dependsOn: [TICKET], adoptPr: null },
				],
			},
			defaultWorkflow,
			source,
			AT,
			"agenda-parallel",
		),
		"convene parallel graph",
	);
	const main: Caller = { kind: "main", agentId: "Main", sessionId: "coordinator", sessionFile: null };
	agenda.run = {
		kind: "attached",
		id: "run",
		mainAgentId: main.agentId,
		mainSessionId: main.sessionId,
		pid: 101,
		startedAt: "Sat Nov 7 06:00:00 2026",
	};
	expect(availableRoles(agenda, ticketOf(agenda))).toEqual(["owner"]);
	expect(availableRoles(agenda, ticketOf(agenda, "B"))).toEqual(["owner"]);
	expect(availableRoles(agenda, ticketOf(agenda, "C"))).toEqual([]);
	agenda = unwrap(
		applyOperation(
			agenda,
			{ op: "escalate", ticketId: TICKET, revision: 1, kind: "noCode", reason: "The required behavior already exists." },
			seat("owner", OWNER_SESSION, 1),
			source,
			AT,
			null,
		),
		"noCode escalation",
	);
	agenda = unwrap(
		applyOperation(
			agenda,
			{
				op: "resolve",
				kind: "normative",
				ticketId: TICKET,
				revision: ticketOf(agenda).revision,
				ruling: "Verified the existing behavior.",
				to: "Closing",
				noCode: "Already satisfied at source.",
			},
			main,
			source,
			AT,
			null,
		),
		"noCode ruling",
	);
	expect(ticketOf(agenda).state).not.toBe("Done");
	expect(availableRoles(agenda, ticketOf(agenda, "C"))).toEqual([]);
	source.issues[0]!.state = "closed";
	source.issues[0]!.lastClose = { id: "no-code-close", at: AT + 1 };
	const effect = effectOf(agenda, (item) => item.action.kind === "setIssueState");
	const result = satisfiedResult(agenda, effect, source);
	if (!result) throw new Error("Closure was not observed");
	confirmEffect(agenda, effect, result, source, AT + 1);
	expect(ticketOf(agenda).terminal?.kind).toBe("noCode");
	expect(ticketOf(agenda).state).toBe("Done");
	expect(availableRoles(agenda, ticketOf(agenda, "C"))).toEqual(["owner"]);
});

test("a cyclic dependency graph is rejected before an agenda can run", () => {
	const source = openSource(),
		other = { repo: REPO, number: 190 };
	source.issues.push({ ...issueSnapshot("open", null), ref: other });
	const result = createAgenda(
		{
			op: "convene",
			parent: null,
			tickets: [
				{ id: "A", issue: ISSUE, target: TARGET, dependsOn: ["B"], adoptPr: null },
				{ id: "B", issue: other, target: TARGET, dependsOn: ["A"], adoptPr: null },
			],
		},
		defaultWorkflow,
		source,
		AT,
		"agenda-cycle",
	);
	expect(result).toMatchObject({ ok: false, error: { kind: "invalidTopology" } });
});

test("parent membership remains valid after a topology ruling and closure rejects ticket-only fields", () => {
	const parent = { repo: REPO, number: 1 },
		other = { repo: REPO, number: 190 };
	const facts = openSource();
	facts.issues.push(
		{ ...issueSnapshot("open", null), ref: other },
		{ ...issueSnapshot("open", null), ref: parent, children: [ISSUE, other] },
	);
	const agenda = unwrap(
		createAgenda(
			{
				op: "convene",
				parent,
				tickets: [
					{ id: TICKET, issue: ISSUE, target: TARGET, dependsOn: [], adoptPr: null },
					{ id: "other", issue: other, target: TARGET, dependsOn: [], adoptPr: null },
				],
			},
			defaultWorkflow,
			facts,
			AT,
			"parent-agenda",
		),
		"parent convene",
	);
	const main: Caller = { kind: "main", agentId: "Main", sessionId: "parent-main", sessionFile: null };
	agenda.run = {
		kind: "attached",
		id: "run",
		mainAgentId: main.agentId,
		mainSessionId: main.sessionId,
		pid: 101,
		startedAt: "Sat Nov 7 06:00:00 2026",
	};
	expect(
		applyOperation(
			agenda,
			{
				op: "resolve",
				kind: "normative",
				ticketId: TICKET,
				revision: 1,
				to: "Coding",
				ruling: "Remove still attached child.",
				remove: ["other"],
			},
			main,
			facts,
			AT,
			null,
		),
	).toMatchObject({ ok: false, error: { kind: "invalidTopology" } });
	expect(
		applyOperation(
			agenda,
			{
				op: "resolve",
				kind: "normative",
				ticketId: TICKET,
				revision: 1,
				to: "Coding",
				ruling: "Add parent as child.",
				add: [{ id: "parent", issue: parent, target: TARGET, dependsOn: [], adoptPr: null }],
			},
			main,
			facts,
			AT,
			null,
		),
	).toMatchObject({ ok: false, error: { kind: "invalidTopology" } });
	for (const ticket of agenda.tickets) {
		ticket.state = "Done";
		ticket.terminal = { kind: "noCode", bodyHash: ticket.contract.bodyHash, reason: "Already satisfied", at: AT };
	}
	for (const issue of facts.issues) if (issue.ref.number !== parent.number) issue.state = "closed";
	reconcile(agenda, facts, AT);
	const closure = agenda.closure;
	if (!closure) throw new Error("Expected closure");
	expect(
		applyOperation(
			agenda,
			{
				op: "resolve",
				kind: "normative",
				ticketId: closure.id,
				revision: closure.revision,
				to: "Reviewing",
				ruling: "Invalid closure topology edit.",
				remove: ["other"],
			},
			main,
			facts,
			AT,
			null,
		),
	).toMatchObject({ ok: false, error: { kind: "invalidTransition" } });
});

test("GitHub draft and behind observations cannot authorize a merge or masquerade as a conflict", () => {
	for (const status of ["behind", "draft"] as const) {
		const { agenda, facts } = driveToMerging();
		facts.prs[0]!.mergeable = status;
		reconcile(agenda, facts, AT);
		const ticket = ticketOf(agenda);
		expect(ticket.state).toBe(status === "behind" ? "Coding" : "Escalated");
		if (status === "behind") expect(ticket.gates.Reviewing).toBeUndefined();
		else expect(ticket.gates.Reviewing?.verdicts.map((verdict) => verdict.status)).toEqual(["passed", "passed"]);
		expect(ticket.notes.at(-1)?.text).not.toBe("PR conflicts with the target.");
		expect(
			effectPrecondition(
				agenda,
				effectOf(agenda, (effect) => effect.action.kind === "merge"),
				facts,
			),
		).not.toBeNull();
	}
});

test("Main revoking noCode cancels its queued close before coding resumes", () => {
	const facts = openSource();
	let agenda = conveneTicket();
	const main: Caller = { kind: "main", agentId: "Main", sessionId: "revocation-main", sessionFile: null };
	agenda.run = {
		kind: "attached",
		id: "run",
		mainAgentId: main.agentId,
		mainSessionId: main.sessionId,
		pid: 101,
		startedAt: "Sat Nov 7 06:00:00 2026",
	};
	agenda = unwrap(
		applyOperation(
			agenda,
			{
				op: "resolve",
				kind: "normative",
				ticketId: TICKET,
				revision: 1,
				to: "Closing",
				noCode: "Already satisfied.",
				ruling: "First inspection.",
			},
			main,
			facts,
			AT,
			null,
		),
		"noCode",
	);
	const close = effectOf(agenda, (effect) => effect.action.kind === "setIssueState");
	expect(close.state.kind).toBe("ready");
	agenda = unwrap(
		applyOperation(
			agenda,
			{
				op: "resolve",
				kind: "normative",
				ticketId: TICKET,
				revision: ticketOf(agenda).revision,
				to: "Coding",
				ruling: "New evidence requires code before closure.",
			},
			main,
			facts,
			AT + 1,
			null,
		),
		"revoke noCode",
	);
	expect(ticketOf(agenda).state).toBe("Coding");
	expect(ticketOf(agenda).terminal).toBeNull();
	expect(effectOf(agenda, (effect) => effect.action.kind === "setIssueState").state.kind).toBe("cancelled");
	expect(effectPrecondition(agenda, close, facts)).not.toBeNull();
});

test("postMerge keeps its merge anchor across independent target advances but rejects lost ancestry", () => {
	const { agenda } = driveToMerging();
	const mergedFacts = scenario({
		prHead: HEAD,
		baseHead: MERGE,
		prState: MERGED_STATE,
		issueState: "closed",
		lastClose: { id: "merge-close", at: MERGED_AT },
	});
	const effect = effectOf(agenda, (item) => item.action.kind === "merge");
	const result = satisfiedResult(agenda, effect, mergedFacts);
	if (!result) throw new Error("Merge was not source-confirmed");
	confirmEffect(agenda, effect, result, mergedFacts, AT);
	const revision = ticketOf(agenda).revision,
		stamp = structuredClone(ticketOf(agenda).gates.Verifying?.stamp);
	const advanced = scenario({
		prHead: HEAD,
		baseHead: DRIFTED_HEAD,
		prState: MERGED_STATE,
		issueState: "closed",
		lastClose: { id: "merge-close", at: MERGED_AT },
	});
	advanced.commits.push({ repo: REPO, ancestor: MERGE, descendant: DRIFTED_HEAD, result: "contains" });
	reconcile(agenda, advanced, AT + 1);
	expect(ticketOf(agenda).revision).toBe(revision);
	expect(ticketOf(agenda).gates.Verifying?.stamp).toEqual(stamp);
	const lost = structuredClone(agenda),
		rewritten = structuredClone(advanced);
	rewritten.commits[0]!.result = "notContained";
	reconcile(lost, rewritten, AT + 2);
	expect(ticketOf(lost).state).toBe("Escalated");
	expect(ticketOf(lost).gates.Verifying).toBeUndefined();
	const passed = unwrap(
		applyOperation(
			agenda,
			{
				op: "verdict",
				ticketId: TICKET,
				revision,
				role: "postMerge",
				ok: true,
				note: "Target still contains the exact merge after an independent delivery.",
			},
			seat("postMerge", POST_MERGE_SESSION, revision),
			advanced,
			AT + 3,
			null,
		),
		"stable postMerge",
	);
	confirmSourceEffects(passed, advanced);
	expect(ticketOf(passed).state).toBe("Done");
});

test("closure fingerprints survive unrelated forward merges but reject lost child ancestry", () => {
	const parent = { repo: REPO, number: 1 };
	const source = scenario({
		prHead: HEAD,
		baseHead: MERGE,
		prState: MERGED_STATE,
		issueState: "closed",
		lastClose: { id: "child-close", at: MERGED_AT },
	});
	source.issues.push({ ...issueSnapshot("open", null), ref: parent, children: [ISSUE] });
	let agenda = unwrap(
		createAgenda(
			{ op: "convene", parent, tickets: [{ id: TICKET, issue: ISSUE, target: TARGET, dependsOn: [], adoptPr: PR }] },
			defaultWorkflow,
			source,
			AT,
			"closure-anchor",
		),
		"adopt merged child",
	);
	agenda = unwrap(verdict(agenda, source, "postMerge"), "postMerge");
	confirmSourceEffects(agenda, source);
	const closure = agenda.closure;
	if (!closure) throw new Error("Expected closure after child Done");
	const original = structuredClone(closure.gates.Reviewing!.stamp),
		revision = closure.revision;
	const advanced = structuredClone(source);
	const base = advanced.repos[0]!.bases[0]!;
	if (base.state.kind !== "present") throw new Error("Expected target");
	base.state.head = DRIFTED_HEAD;
	advanced.repos[0]!.defaultHead = DRIFTED_HEAD;
	advanced.commits.push({ repo: REPO, ancestor: MERGE, descendant: DRIFTED_HEAD, result: "contains" });
	reconcile(agenda, advanced, AT + 1);
	expect(agenda.closure?.revision).toBe(revision);
	expect(agenda.closure?.gates.Reviewing?.stamp).toEqual(original);
	const lost = structuredClone(agenda),
		rewritten = structuredClone(advanced);
	rewritten.commits[0]!.result = "notContained";
	reconcile(lost, rewritten, AT + 2);
	expect(lost.closure?.state).toBe("Escalated");
	const caller: Caller = {
		kind: "seat",
		agentId: "closure",
		sessionId: "closure",
		sessionFile: "/tmp/closure.jsonl",
		ticketId: closure.id,
		revision,
		role: "closure",
	};
	const passed = unwrap(
		applyOperation(
			agenda,
			{
				op: "verdict",
				ticketId: closure.id,
				revision,
				role: "closure",
				ok: true,
				note: "Every terminal remains contained in the current target.",
			},
			caller,
			advanced,
			AT + 3,
			null,
		),
		"stable closure",
	);
	expect(passed.closure?.gates.Reviewing?.verdicts).toEqual([
		{ role: "closure", status: "passed", note: "Every terminal remains contained in the current target." },
	]);
});

function ticketJudge(workflow: Workflow, name: string): Extract<TicketState, { kind: "judge" }> {
	const state = workflow.ticket.states[name];
	if (state?.kind !== "judge") throw new Error(`Expected judge ${name}`);
	return state;
}
function parentJudge(workflow: Workflow) {
	const state = workflow.parent.states.Reviewing!;
	if (state.kind !== "judge") throw new Error("Expected parent judge");
	return state;
}
function configured(change: (workflow: Workflow) => void): Workflow {
	const workflow = structuredClone(defaultWorkflow);
	change(workflow);
	return unwrap(parseWorkflow(encodeWorkflow(workflow)), "custom workflow");
}
const customWorkflow = configured((workflow) => {
	ticketJudge(workflow, "Reviewing").judges = [
		{ role: "security", agent: "task:mid", brief: "Audit the change." },
		{ role: "usability", agent: "task:mid", brief: "Check user behavior." },
	];
	ticketJudge(workflow, "Verifying").judges = [{ role: "deployment", agent: "task:mid", brief: "Verify the merged delivery." }];
	parentJudge(workflow).judges = [
		{ role: "product", agent: "task:mid", brief: "Check all child outcomes." },
		{ role: "operations", agent: "task:mid", brief: "Confirm readiness." },
	];
});
function verdict(agenda: Agenda, facts: Facts, role: Role, ok = true, ticketId = TICKET): Result<Agenda, DomainError> {
	const revision = ticketId === agenda.closure?.id ? agenda.closure.revision : ticketOf(agenda, ticketId).revision;
	return applyOperation(
		agenda,
		{ op: "verdict", ticketId, revision, role, ok, note: `${role} ${ok ? "approves" : "rejects"} the delivery.` },
		{ ...seat(role, `/tmp/${role}.jsonl`, revision), ticketId },
		facts,
		AT,
		null,
	);
}
function confirmSourceEffects(agenda: Agenda, facts: Facts): void {
	for (const effect of agenda.effects)
		if (effect.state.kind === "ready") {
			const result = satisfiedResult(agenda, effect, facts);
			if (result) confirmEffect(agenda, effect, result, facts, AT);
		}
}
function adoptMerged(workflow: Workflow, parent: IssueRef | null = null): { agenda: Agenda; facts: Facts } {
	const facts = scenario({
		prHead: HEAD,
		baseHead: MERGE,
		prState: MERGED_STATE,
		issueState: parent ? "closed" : "open",
		lastClose: parent ? { id: "child-closed", at: CLOSED_AT } : null,
	});
	if (parent) facts.issues.push({ ...issueSnapshot("open", null), ref: parent, children: [ISSUE] });
	const agenda = unwrap(
		createAgenda(
			{ op: "convene", parent, tickets: [{ id: TICKET, issue: ISSUE, target: TARGET, dependsOn: [], adoptPr: PR }] },
			workflow,
			facts,
			AT,
			"aaaabbbb-1111-4111-8111-111111111111",
		),
		"adopt merged",
	);
	if (parent) confirmSourceEffects(agenda, facts);
	return { agenda, facts };
}

test("a custom pullRequest roster requires both named judges before enqueuing merge", () => {
	const { agenda, facts } = publishTicket(customWorkflow);
	expect(availableRoles(agenda, ticketOf(agenda))).toEqual(["security", "usability"]);
	const first = unwrap(verdict(agenda, facts, "security"), "first custom verdict");
	expect(ticketOf(first).state).toBe("Reviewing");
	expect(availableRoles(first, ticketOf(first))).toEqual(["usability"]);
	expect(first.effects.filter((effect) => effect.action.kind === "merge")).toEqual([]);
	const second = unwrap(verdict(first, facts, "usability"), "second custom verdict");
	expect(ticketOf(second).state).toBe("Merging");
	expect(second.effects.filter((effect) => effect.action.kind === "merge")).toHaveLength(1);
});

test("either custom pullRequest judge can reject the delivery back to Coding", () => {
	for (const role of ["security", "usability"]) {
		const { agenda, facts } = publishTicket(customWorkflow);
		const other = role === "security" ? "usability" : "security";
		const approved = unwrap(verdict(agenda, facts, other), "other judge approval");
		const rejected = unwrap(verdict(approved, facts, role, false), "custom rejection");
		expect(ticketOf(rejected)).toMatchObject({ state: "Coding", revision: ticketOf(approved).revision + 1, gates: {} });
		expect(rejected.effects.some((effect) => effect.action.kind === "merge")).toBe(false);
		expect(ticketOf(rejected).notes.at(-1)).toMatchObject({
			author: { kind: "seat", role },
			kind: "finding",
			text: `${role} rejects the delivery.`,
		});
	}
});

test("a verdict from another stage or an unknown role cannot approve a pullRequest", () => {
	const { agenda, facts } = publishTicket(customWorkflow),
		before = structuredClone(agenda);
	for (const role of ["deployment", "product", "stranger"]) expect(verdict(agenda, facts, role).ok).toBe(false);
	expect(agenda).toEqual(before);
	expect(availableRoles(agenda, ticketOf(agenda))).toEqual(["security", "usability"]);
});

test("an empty pullRequest roster still waits for mergeability and checks then merges without verdicts", () => {
	const workflow = structuredClone(customWorkflow);
	ticketJudge(workflow, "Reviewing").judges = [];
	const facts = scenario({ prHead: HEAD, baseHead: BASE, prState: OPEN_STATE, issueState: "open" });
	facts.prs[0]!.mergeable = "unknown";
	const agenda = unwrap(
		createAgenda(
			{ op: "convene", parent: null, tickets: [{ id: TICKET, issue: ISSUE, target: TARGET, dependsOn: [], adoptPr: PR }] },
			workflow,
			facts,
			AT,
			"empty-review",
		),
		"adopt PR",
	);
	expect(ticketOf(agenda)).toMatchObject({ state: "AwaitingChecks", gates: {} });
	expect(agenda.effects).toEqual([]);
	facts.prs[0]!.mergeable = "yes";
	facts.prs[0]!.checks = { kind: "pending", required: [{ identity: { name: "ci", source: { kind: "any" } }, head: HEAD }] };
	reconcile(agenda, facts, AT + 1);
	expect(ticketOf(agenda).state).toBe("AwaitingChecks");
	expect(agenda.effects).toEqual([]);
	facts.prs[0]!.checks = { kind: "passing", required: [] };
	reconcile(agenda, facts, AT + 2);
	expect(ticketOf(agenda)).toMatchObject({ state: "Merging", gates: { Reviewing: { verdicts: [] } } });
	expect(availableRoles(agenda, ticketOf(agenda))).toEqual([]);
	expect(
		effectPrecondition(
			agenda,
			effectOf(agenda, (effect) => effect.action.kind === "merge"),
			facts,
		),
	).toBeNull();
});

test("an empty mergeCommit roster queues issue closure after merge confirmation and reaches Done", () => {
	const workflow = structuredClone(customWorkflow);
	ticketJudge(workflow, "Reviewing").judges = [];
	ticketJudge(workflow, "Verifying").judges = [];
	const { agenda } = publishTicket(workflow);
	const facts = scenario({ prHead: HEAD, baseHead: MERGE, prState: MERGED_STATE, issueState: "open" });
	const merge = effectOf(agenda, (effect) => effect.action.kind === "merge");
	const merged = satisfiedResult(agenda, merge, facts);
	if (!merged) throw new Error("Expected merged source");
	confirmEffect(agenda, merge, merged, facts, AT);
	expect(ticketOf(agenda)).toMatchObject({ state: "Closing", gates: { Verifying: { verdicts: [] } } });
	expect(availableRoles(agenda, ticketOf(agenda))).toEqual([]);
	const close = effectOf(agenda, (effect) => effect.action.kind === "setIssueState");
	expect(close.action).toMatchObject({ issue: ISSUE, open: false });
	expect(effectPrecondition(agenda, close, facts)).toBeNull();
	facts.issues[0]!.state = "closed";
	facts.issues[0]!.lastClose = { id: "closed", at: CLOSED_AT };
	const closed = satisfiedResult(agenda, close, facts);
	if (!closed) throw new Error("Expected issue closure");
	confirmEffect(agenda, close, closed, facts, AT);
	expect(ticketOf(agenda).state).toBe("Done");
});

test("a custom mergeCommit judge rejection escalates instead of returning to Coding", () => {
	const { agenda, facts } = adoptMerged(customWorkflow);
	expect(availableRoles(agenda, ticketOf(agenda))).toEqual(["deployment"]);
	const rejected = unwrap(verdict(agenda, facts, "deployment", false), "merged rejection");
	expect(ticketOf(rejected)).toMatchObject({ state: "Escalated", revision: ticketOf(agenda).revision + 1 });
	expect(rejected.effects.some((effect) => effect.action.kind === "setIssueState")).toBe(false);
});

test("parent closure needs both custom judges and one failure escalates it", () => {
	const parent = { repo: REPO, number: 1 },
		workflow = structuredClone(customWorkflow);
	ticketJudge(workflow, "Verifying").judges = [];
	const { agenda, facts } = adoptMerged(workflow, parent),
		id = agenda.closure!.id;
	expect(closureRoles(agenda)).toEqual(["product", "operations"]);
	expect(agenda.effects.filter((effect) => effect.ticketId === id)).toEqual([]);
	const first = unwrap(verdict(agenda, facts, "product", true, id), "first parent verdict");
	expect(first.closure?.state).toBe("Reviewing");
	expect(closureRoles(first)).toEqual(["operations"]);
	expect(first.effects.filter((effect) => effect.ticketId === id)).toEqual([]);
	const failed = unwrap(verdict(first, facts, "operations", false, id), "failed parent verdict");
	expect(failed.closure).toMatchObject({ state: "Escalated", revision: 2 });
	expect(closureRoles(failed)).toEqual([]);
	expect(failed.effects.filter((effect) => effect.ticketId === id)).toEqual([]);
	const passed = unwrap(verdict(first, facts, "operations", true, id), "second parent verdict");
	const close = effectOf(passed, (effect) => effect.ticketId === id && effect.action.kind === "setIssueState");
	expect(effectPrecondition(passed, close, facts)).toBeNull();
	expect(close.action).toMatchObject({ issue: parent, open: false });
	facts.issues.find((issue) => issue.ref.number === parent.number)!.state = "closed";
	const closed = satisfiedResult(passed, close, facts);
	if (!closed) throw new Error("Expected parent closure");
	confirmEffect(passed, close, closed, facts, AT);
	expect(passed.closure?.state).toBe("Done");
});

test("an empty parent roster closes the parent without offering a seat", () => {
	const parent = { repo: REPO, number: 1 },
		workflow = structuredClone(customWorkflow);
	ticketJudge(workflow, "Verifying").judges = [];
	parentJudge(workflow).judges = [];
	const { agenda, facts } = adoptMerged(workflow, parent);
	expect(agenda.closure).toMatchObject({ state: "Closing", gates: { Reviewing: { verdicts: [] } } });
	expect(closureRoles(agenda)).toEqual([]);
	const close = effectOf(agenda, (effect) => effect.ticketId === agenda.closure!.id && effect.action.kind === "setIssueState");
	expect(effectPrecondition(agenda, close, facts)).toBeNull();
	facts.issues.find((issue) => issue.ref.number === parent.number)!.state = "closed";
	const closed = satisfiedResult(agenda, close, facts);
	if (!closed) throw new Error("Expected parent closure");
	confirmEffect(agenda, close, closed, facts, AT);
	expect(agenda.closure?.state).toBe("Done");
});

test("parseAgenda rejects missing, extra, reordered or wrong-stage pullRequest verdict roles", () => {
	const { agenda } = publishTicket(customWorkflow);
	agenda.id = "aaaabbbb-1111-4111-8111-111111111111";
	expect(parseAgenda(encodeAgenda(agenda)).ok).toBe(true);
	const original = ticketOf(agenda).gates.Reviewing!.verdicts;
	for (const roles of [["security"], ["security", "usability", "extra"], ["usability", "security"], ["security", "deployment"]]) {
		const invalid = structuredClone(agenda);
		ticketOf(invalid).gates.Reviewing!.verdicts = roles.map((role) => ({ role, status: "pending", note: "" }));
		expect(parseAgenda(encodeAgenda(invalid))).toMatchObject({ ok: false, error: { path: "tickets" } });
	}
	expect(ticketOf(agenda).gates.Reviewing!.verdicts).toEqual(original);
});

test("parseAgenda rejects mergeCommit and parent verdicts outside their frozen rosters", () => {
	const { agenda } = adoptMerged(customWorkflow);
	expect(parseAgenda(encodeAgenda(agenda)).ok).toBe(true);
	ticketOf(agenda).gates.Verifying!.verdicts[0]!.role = "security";
	expect(parseAgenda(encodeAgenda(agenda))).toMatchObject({ ok: false, error: { path: "tickets" } });
	const workflow = structuredClone(customWorkflow);
	ticketJudge(workflow, "Verifying").judges = [];
	const { agenda: parent } = adoptMerged(workflow, { repo: REPO, number: 1 });
	expect(parseAgenda(encodeAgenda(parent)).ok).toBe(true);
	parent.closure!.gates.Reviewing!.verdicts.reverse();
	expect(parseAgenda(encodeAgenda(parent))).toMatchObject({ ok: false, error: { path: "closure" } });
});

function attachedMain(agenda: Agenda): Extract<Caller, { kind: "main" }> {
	const main: Extract<Caller, { kind: "main" }> = { kind: "main", agentId: "Main", sessionId: "state-machine-main", sessionFile: null };
	agenda.run = {
		kind: "attached",
		id: "run",
		mainAgentId: main.agentId,
		mainSessionId: main.sessionId,
		pid: 101,
		startedAt: "Sat Nov 7 06:00:00 2026",
	};
	return main;
}
function submitAgain(agenda: Agenda, facts: Facts): Agenda {
	const revision = ticketOf(agenda).revision;
	const next = unwrap(
		applyOperation(
			agenda,
			{ op: "submit", ticketId: TICKET, revision, branch: BRANCH, head: HEAD, title: PR_TITLE, body: PR_BODY },
			seat("owner", OWNER_SESSION, revision),
			facts,
			AT,
			null,
		),
		"submit again",
	);
	confirmSourceEffects(next, facts);
	return next;
}
function adoptOpen(workflow: Workflow, facts: Facts): Agenda {
	return unwrap(
		createAgenda(
			{ op: "convene", parent: null, tickets: [{ id: TICKET, issue: ISSUE, target: TARGET, dependsOn: [], adoptPr: PR }] },
			workflow,
			facts,
			AT,
			"aaaabbbb-1111-4111-8111-111111111111",
		),
		"adopt open",
	);
}

test("added pullRequest judge states are visited in their configured order", () => {
	const workflow = configured((workflow) => {
		const reviewing = ticketJudge(workflow, "Reviewing");
		workflow.ticket.states.Security = {
			...structuredClone(reviewing),
			judges: [{ role: "security", agent: "task:mid", brief: "Inspect security." }],
			on: { ...reviewing.on, passed: { branches: [], otherwise: "Experience" } },
		};
		workflow.ticket.states.Experience = {
			...structuredClone(reviewing),
			judges: [{ role: "experience", agent: "task:mid", brief: "Inspect user behavior." }],
		};
		reviewing.on.passed = { branches: [], otherwise: "Security" };
		const merging = workflow.ticket.states.Merging!;
		if (merging.kind === "action" && merging.action.kind === "merge") merging.action.requires = ["Reviewing", "Security", "Experience"];
	});
	let { agenda, facts } = publishTicket(workflow);
	const seen = [ticketOf(agenda).state];
	agenda = unwrap(verdict(agenda, facts, "review"), "review");
	agenda = unwrap(verdict(agenda, facts, "accept"), "accept");
	seen.push(ticketOf(agenda).state);
	expect(availableRoles(agenda, ticketOf(agenda))).toEqual(["security"]);
	expect(agenda.effects.some((effect) => effect.action.kind === "merge")).toBe(false);
	agenda = unwrap(verdict(agenda, facts, "security"), "security");
	seen.push(ticketOf(agenda).state);
	expect(availableRoles(agenda, ticketOf(agenda))).toEqual(["experience"]);
	agenda = unwrap(verdict(agenda, facts, "experience"), "experience");
	seen.push(ticketOf(agenda).state);
	expect(seen).toEqual(["Reviewing", "Security", "Experience", "Merging"]);
	expect(ticketOf(agenda).visits).toMatchObject({ Reviewing: 1, Security: 1, Experience: 1, Merging: 1 });
	expect(agenda.effects.filter((effect) => effect.action.kind === "merge")).toHaveLength(1);
});

test("the same judge rejection follows Coding or Escalated according to its configured outcome", () => {
	for (const [route, expected] of [
		["Coding", "Coding"],
		["escalate", "Escalated"],
	] as const) {
		const workflow = configured((workflow) => {
			ticketJudge(workflow, "Reviewing").on.rejected = { branches: [], otherwise: route };
		});
		const { agenda, facts } = publishTicket(workflow);
		const rejected = unwrap(verdict(agenda, facts, "review", false), "configured rejection");
		expect(ticketOf(rejected).state).toBe(expected);
		expect(ticketOf(rejected).gates.Reviewing).toBeUndefined();
		expect(rejected.effects.some((effect) => effect.action.kind === "merge")).toBe(false);
	}
});

test("entry guards route false entries without seating judges and permit true entries", () => {
	for (const atLeast of [2, 1]) {
		const workflow = configured((workflow) => {
			ticketJudge(workflow, "Reviewing").guard = { when: { kind: "visits", state: "Coding", atLeast }, otherwise: "Coding" };
		});
		const { agenda, facts } = publishTicket(workflow);
		if (atLeast === 2) {
			expect(ticketOf(agenda).state).toBe("Coding");
			expect(ticketOf(agenda).visits.Reviewing).toBeUndefined();
			expect(ticketOf(agenda).gates.Reviewing).toBeUndefined();
			expect(availableRoles(agenda, ticketOf(agenda))).toEqual(["owner"]);
			const entered = submitAgain(agenda, facts);
			expect(ticketOf(entered).state).toBe("Reviewing");
			expect(ticketOf(entered).visits.Coding).toBe(2);
			expect(availableRoles(entered, ticketOf(entered))).toEqual(["review", "accept"]);
		} else {
			expect(ticketOf(agenda).state).toBe("Reviewing");
			expect(availableRoles(agenda, ticketOf(agenda))).toEqual(["review", "accept"]);
		}
	}
});

test("configured action X reruns each distinct failing actions run, while closeIssue at X closes the issue", () => {
	for (const action of ["rerunChecks", "closeIssue"] as const) {
		const workflow = configured((workflow) => {
			const awaiting = workflow.ticket.states.AwaitingChecks!;
			if (awaiting.kind !== "decision") throw new Error("Expected decision");
			awaiting.observe.checksFailed = "X";
			workflow.ticket.states.X = {
				kind: "action",
				guard: null,
				action: action === "rerunChecks" ? { kind: action } : { kind: action, requires: [] },
				on: { done: { branches: [], otherwise: "Coding" } },
			};
		});
		const facts = scenario({ prHead: HEAD, baseHead: BASE, prState: OPEN_STATE, issueState: "open" });
		if (action === "rerunChecks") {
			facts.prs[0]!.checks = {
				kind: "failing",
				required: [
					...[10, 10, 20].map((workflowRunId, index) => ({
						kind: "actions" as const,
						identity: { name: `job-${index}`, source: { kind: "any" as const } },
						checkRunId: index + 1,
						workflowRunId,
						jobId: index + 1,
						runAttempt: 2,
						head: HEAD,
					})),
					{ kind: "status", identity: { name: "external", source: { kind: "any" } }, context: "external", sha: HEAD },
				],
			};
			const agenda = adoptOpen(workflow, facts);
			expect(ticketOf(agenda).state).toBe("X");
			expect(agenda.effects.map((effect) => effect.action)).toEqual(
				[10, 20].map((workflowRunId) => ({ kind: "rerunChecks", pr: PR, repo: REPO, workflowRunId, previousAttempt: 2, head: HEAD })),
			);
			expect(agenda.effects.every((effect) => effect.origin?.state === "X" && effect.origin.revision === ticketOf(agenda).revision)).toBe(
				true,
			);
		} else {
			const agenda = adoptOpen(workflow, facts),
				main = attachedMain(agenda);
			const closed = unwrap(
				applyOperation(
					agenda,
					{
						op: "resolve",
						kind: "normative",
						ticketId: TICKET,
						revision: ticketOf(agenda).revision,
						to: "X",
						ruling: "No code is required.",
						noCode: "Already delivered.",
					},
					main,
					facts,
					AT,
					null,
				),
				"configured close",
			);
			expect(ticketOf(closed).state).toBe("X");
			expect(closed.effects.map((effect) => effect.action)).toEqual([
				{ kind: "setIssueState", issue: ISSUE, open: false, bodyHash: facts.issues[0]!.bodyHash, afterEvent: null },
			]);
		}
	}
});

test("conditional outcomes use first-match order, fallback and visits across re-entries", () => {
	const workflow = configured((workflow) => {
		const coding = workflow.ticket.states.Coding!;
		if (coding.kind !== "work") throw new Error("Expected work");
		workflow.ticket.states.Fallback = structuredClone(coding);
		ticketJudge(workflow, "Reviewing").on.rejected = {
			branches: [
				{ when: { kind: "visits", state: "Reviewing", atLeast: 2 }, to: "escalate" },
				{ when: { kind: "checks", is: "passing" }, to: "Coding" },
			],
			otherwise: "Fallback",
		};
	});
	const { agenda, facts } = publishTicket(workflow);
	const first = unwrap(verdict(agenda, facts, "review", false), "first rejection");
	expect(ticketOf(first).state).toBe("Coding");
	const second = submitAgain(first, facts);
	expect(ticketOf(second).visits).toMatchObject({ Coding: 2, Publishing: 2, AwaitingChecks: 2, Reviewing: 2 });
	const rejected = unwrap(verdict(second, facts, "review", false), "second rejection");
	expect(ticketOf(rejected).state).toBe("Escalated");
	const pending = structuredClone(facts);
	pending.prs[0]!.checks = { kind: "pending", required: [{ identity: { name: "ci", source: { kind: "any" } }, head: HEAD }] };
	const fallback = unwrap(verdict(agenda, pending, "review", false), "fallback rejection");
	expect(ticketOf(fallback).state).toBe("Fallback");
	expect(availableRoles(fallback, ticketOf(fallback))).toEqual(["owner"]);
});

test("Main cannot resolve directly to merge without a passed Reviewing gate", () => {
	const { agenda, facts } = publishTicket(),
		main = attachedMain(agenda),
		before = structuredClone(agenda);
	const result = applyOperation(
		agenda,
		{
			op: "resolve",
			kind: "normative",
			ticketId: TICKET,
			revision: ticketOf(agenda).revision,
			to: "Merging",
			ruling: "Attempt to bypass review.",
		},
		main,
		facts,
		AT,
		null,
	);
	expect(result).toMatchObject({
		ok: false,
		error: { kind: "invalidTransition", message: expect.stringContaining("Reviewing has not approved") },
	});
	expect(agenda).toEqual(before);
	expect(agenda.effects.some((effect) => effect.action.kind === "merge")).toBe(false);
});

test("merge waits without an effect while checks are pending and resumes when they pass", () => {
	const { agenda, facts } = publishTicket();
	const reviewed = unwrap(verdict(agenda, facts, "review"), "review");
	facts.prs[0]!.checks = { kind: "pending", required: [{ identity: { name: "ci", source: { kind: "any" } }, head: HEAD }] };
	const merging = unwrap(verdict(reviewed, facts, "accept"), "accept while pending");
	expect(ticketOf(merging).state).toBe("Merging");
	expect(merging.effects.some((effect) => effect.action.kind === "merge")).toBe(false);
	reconcile(merging, facts, AT + 1);
	expect(merging.effects.some((effect) => effect.action.kind === "merge")).toBe(false);
	facts.prs[0]!.checks = { kind: "passing", required: [] };
	reconcile(merging, facts, AT + 2);
	expect(merging.effects.filter((effect) => effect.action.kind === "merge")).toHaveLength(1);
});

test("merge waits without an effect until its dependency is delivered", () => {
	const workflow = configured((workflow) => {
		workflow.ticket.adopted.pullRequest = "Merging";
		const merging = workflow.ticket.states.Merging!;
		if (merging.kind === "action" && merging.action.kind === "merge") merging.action.requires = [];
	});
	const facts = scenario({ prHead: HEAD, baseHead: BASE, prState: OPEN_STATE, issueState: "open" }),
		other = { repo: REPO, number: 190 };
	facts.issues.push({ ...issueSnapshot("open", null), ref: other });
	let agenda = unwrap(
		createAgenda(
			{
				op: "convene",
				parent: null,
				tickets: [
					{ id: "dependency", issue: other, target: TARGET, dependsOn: [], adoptPr: null },
					{ id: TICKET, issue: ISSUE, target: TARGET, dependsOn: ["dependency"], adoptPr: PR },
				],
			},
			workflow,
			facts,
			AT,
			"dependency-merge",
		),
		"convene dependent merge",
	);
	expect(ticketOf(agenda).state).toBe("Merging");
	expect(agenda.effects).toEqual([]);
	const main = attachedMain(agenda);
	agenda = unwrap(
		applyOperation(
			agenda,
			{
				op: "resolve",
				kind: "normative",
				ticketId: "dependency",
				revision: 1,
				to: "Closing",
				ruling: "The dependency already exists.",
				noCode: "Already delivered.",
			},
			main,
			facts,
			AT,
			null,
		),
		"close dependency",
	);
	expect(agenda.effects.some((effect) => effect.action.kind === "merge")).toBe(false);
	facts.issues[1]!.state = "closed";
	facts.issues[1]!.lastClose = { id: "dependency-close", at: AT + 1 };
	confirmSourceEffects(agenda, facts);
	expect(ticketOf(agenda, "dependency").state).toBe("Done");
	expect(agenda.effects.filter((effect) => effect.action.kind === "merge")).toHaveLength(1);
});

test("leaving an action entry cancels its ready effects and a late confirmation does not advance the newer entry", () => {
	let agenda = unwrap(
		applyOperation(
			conveneTicket(),
			{ op: "submit", ticketId: TICKET, revision: 1, branch: BRANCH, head: HEAD, title: PR_TITLE, body: PR_BODY },
			seat("owner", OWNER_SESSION, 1),
			openSource(),
			AT,
			null,
		),
		"submit",
	);
	const origin = structuredClone(agenda.effects[0]!.origin),
		main = attachedMain(agenda);
	agenda = unwrap(
		applyOperation(
			agenda,
			{
				op: "resolve",
				kind: "normative",
				ticketId: TICKET,
				revision: ticketOf(agenda).revision,
				to: "Coding",
				ruling: "Return to implementation before publishing.",
			},
			main,
			openSource(),
			AT,
			null,
		),
		"leave publication",
	);
	const effect = agenda.effects[0]!;
	expect(effect.state.kind).toBe("cancelled");
	expect(origin).toEqual({ state: "Publishing", revision: 2 });
	const revision = ticketOf(agenda).revision;
	const facts = scenario({ prHead: HEAD, baseHead: BASE, prState: OPEN_STATE, issueState: "open" });
	const result = satisfiedResult(agenda, effect, facts);
	if (!result) throw new Error("Expected late source publication");
	confirmEffect(agenda, effect, result, facts, AT + 1);
	expect(effect.state.kind).toBe("confirmed");
	expect(ticketOf(agenda)).toMatchObject({ state: "Coding", revision });
	expect(ticketOf(agenda).visits.AwaitingChecks).toBeUndefined();
	expect(availableRoles(agenda, ticketOf(agenda))).toEqual(["owner"]);
});

test("reopening a Done issue escalates the final-state invariant", () => {
	let agenda = conveneTicket();
	const facts = openSource(),
		main = attachedMain(agenda);
	agenda = unwrap(
		applyOperation(
			agenda,
			{
				op: "resolve",
				kind: "normative",
				ticketId: TICKET,
				revision: 1,
				to: "Closing",
				ruling: "Already delivered.",
				noCode: "No code needed.",
			},
			main,
			facts,
			AT,
			null,
		),
		"noCode",
	);
	facts.issues[0]!.state = "closed";
	facts.issues[0]!.lastClose = { id: "closed", at: AT + 1 };
	confirmSourceEffects(agenda, facts);
	expect(ticketOf(agenda).state).toBe("Done");
	facts.issues[0]!.state = "open";
	facts.issues[0]!.lastReopen = { id: "reopened", at: AT + 2 };
	reconcile(agenda, facts, AT + 2);
	expect(ticketOf(agenda).state).toBe("Escalated");
	expect(ticketOf(agenda).notes.at(-1)?.text).toContain("reopened");
});

test("decision states wait when no branch matches and move on a later source observation", () => {
	const facts = scenario({ prHead: HEAD, baseHead: BASE, prState: OPEN_STATE, issueState: "open" });
	facts.prs[0]!.checks = { kind: "pending", required: [{ identity: { name: "ci", source: { kind: "any" } }, head: HEAD }] };
	const agenda = adoptOpen(defaultWorkflow, facts),
		revision = ticketOf(agenda).revision;
	expect(ticketOf(agenda).state).toBe("AwaitingChecks");
	reconcile(agenda, facts, AT + 1);
	expect(ticketOf(agenda).revision).toBe(revision);
	expect(availableRoles(agenda, ticketOf(agenda))).toEqual([]);
	expect(agenda.effects).toEqual([]);
	facts.prs[0]!.checks = { kind: "passing", required: [] };
	reconcile(agenda, facts, AT + 2);
	expect(ticketOf(agenda)).toMatchObject({ state: "Reviewing", revision: revision + 1 });
	expect(availableRoles(agenda, ticketOf(agenda))).toEqual(["review", "accept"]);
});

test("an unconditional decision loop reaches the hop limit and escalates instead of hanging", () => {
	const workflow = configured((workflow) => {
		const awaiting = workflow.ticket.states.AwaitingChecks!;
		if (awaiting.kind !== "decision") throw new Error("Expected decision");
		awaiting.branches = [{ when: { kind: "checks", is: "passing" }, to: "Loop" }, ...awaiting.branches];
		awaiting.otherwise = "Reviewing";
		workflow.ticket.states.Loop = {
			kind: "decision",
			guard: null,
			observe: structuredClone(awaiting.observe),
			branches: [],
			otherwise: "AwaitingChecks",
		};
	});
	const facts = scenario({ prHead: HEAD, baseHead: BASE, prState: OPEN_STATE, issueState: "open" }),
		agenda = adoptOpen(workflow, facts);
	expect(ticketOf(agenda).state).toBe("Escalated");
	expect(ticketOf(agenda).notes.at(-1)?.text).toContain("64 states without waiting");
	expect(ticketOf(agenda).visits.Loop).toBe(32);
	expect(agenda.effects).toEqual([]);
});

describe("review regressions", () => {
	const parent = { repo: REPO, number: 1 };
	function closedParent() {
		const workflow = structuredClone(customWorkflow);
		ticketJudge(workflow, "Verifying").judges = [];
		parentJudge(workflow).judges = [];
		const { agenda, facts } = adoptMerged(workflow, parent),
			id = agenda.closure!.id;
		const close = effectOf(agenda, (effect) => effect.ticketId === id && effect.action.kind === "setIssueState");
		facts.issues.find((issue) => issue.ref.number === parent.number)!.state = "closed";
		confirmEffect(agenda, close, satisfiedResult(agenda, close, facts)!, facts, AT);
		return { agenda, facts, close };
	}
	test("a delivered parent escalates when its issue is reopened, and finish is refused", () => {
		const { agenda, facts } = closedParent();
		expect(agenda.closure?.state).toBe("Done");
		facts.issues.find((issue) => issue.ref.number === parent.number)!.state = "open";
		reconcile(agenda, facts, AT + 1);
		expect(agenda.closure?.state).toBe("Escalated");
		expect(applyOperation(agenda, { op: "finish", summary: "Delivered." }, attachedMain(agenda), facts, AT + 2, null)).toMatchObject({
			ok: false,
			error: { kind: "invalidTransition" },
		});
	});
	test("a parent machine whose initial state is final does not deliver an open parent", () => {
		const workflow = configured((workflow) => {
			workflow.parent = { initial: "Done", states: { Done: { kind: "final", guard: null } } };
			ticketJudge(workflow, "Verifying").judges = [];
		});
		const { agenda } = adoptMerged(workflow, parent);
		expect(agenda.closure?.state).toBe("Escalated");
		expect(agenda.closure?.notes.at(-1)).toContain("the parent issue is not closed");
	});
	test("a failed parent close can be cancelled through resolve and the parent re-reviewed", () => {
		const workflow = structuredClone(customWorkflow);
		ticketJudge(workflow, "Verifying").judges = [];
		parentJudge(workflow).judges = [];
		const { agenda, facts } = adoptMerged(workflow, parent),
			id = agenda.closure!.id;
		const close = effectOf(agenda, (effect) => effect.ticketId === id && effect.action.kind === "setIssueState");
		failEffect(agenda, close, { kind: "permission", message: "Forbidden" }, false, AT);
		expect(agenda.closure?.state).toBe("Escalated");
		const resolved = unwrap(
			applyOperation(
				agenda,
				{
					op: "resolve",
					kind: "normative",
					ticketId: id,
					revision: agenda.closure!.revision,
					ruling: "Permission fixed; close again.",
					to: "Reviewing",
					effects: [{ effectId: close.id, disposition: "cancel" }],
				},
				attachedMain(agenda),
				facts,
				AT,
				null,
			),
			"closure resolve",
		);
		expect(resolved.effects.find((effect) => effect.id === close.id)?.state.kind).toBe("cancelled");
		expect(resolved.effects.filter((effect) => effect.ticketId === id && effect.state.kind === "ready")).toHaveLength(1);
		expect(resolved.closure?.state).toBe("Closing");
	});
	test("a noCode ruling whose entry condition redirects away from closing is refused", () => {
		const workflow = configured((workflow) => {
			workflow.ticket.states.Done = {
				kind: "final",
				guard: { when: { kind: "visits", state: "Coding", atLeast: 3 }, otherwise: "Coding" },
			};
		});
		const agenda = conveneTicket(workflow);
		const result = applyOperation(
			agenda,
			{
				op: "resolve",
				kind: "normative",
				ticketId: TICKET,
				revision: 1,
				ruling: "Already satisfied.",
				to: "Done",
				noCode: "Nothing to change.",
			},
			attachedMain(agenda),
			openSource(),
			AT,
			null,
		);
		expect(result).toMatchObject({ ok: false, error: { kind: "invalidTransition", message: expect.stringContaining("noCode must land") } });
	});
	test("an adopted ticket has not visited the initial work state", () => {
		const agenda = adoptOpen(defaultWorkflow, scenario({ prHead: HEAD, baseHead: BASE, prState: OPEN_STATE, issueState: "open" }));
		expect(ticketOf(agenda).visits.Coding).toBeUndefined();
		expect(ticketOf(agenda).visits.AwaitingChecks).toBe(1);
	});
	test("changing the target drops work sessions so the next work seat checks out the new target", () => {
		const { agenda, facts } = publishTicket();
		expect(ticketOf(agenda).sessions).toEqual({ owner: OWNER_SESSION });
		const moved = unwrap(
			applyOperation(
				agenda,
				{
					op: "resolve",
					kind: "normative",
					ticketId: TICKET,
					revision: ticketOf(agenda).revision,
					ruling: "Deliver on release instead.",
					to: "Coding",
					target: { repo: REPO, base: "release" },
				},
				attachedMain(agenda),
				facts,
				AT,
				null,
			),
			"retarget",
		);
		expect(ticketOf(moved)).toMatchObject({ state: "Coding", target: { repo: REPO, base: "release" }, sessions: {} });
	});
	test("a state that waits on the 64th entry is entered rather than escalated as a loop", () => {
		const workflow = configured((workflow) => {
			for (let index = 1; index <= 63; index++)
				workflow.ticket.states[`D${index}`] = {
					kind: "decision",
					guard: null,
					observe: structuredClone((workflow.ticket.states.AwaitingChecks as Extract<TicketState, { kind: "decision" }>).observe),
					branches: [],
					otherwise: index === 63 ? "Reviewing" : `D${index + 1}`,
				};
			workflow.ticket.adopted.pullRequest = "D1";
		});
		const agenda = adoptOpen(workflow, scenario({ prHead: HEAD, baseHead: BASE, prState: OPEN_STATE, issueState: "open" }));
		expect(ticketOf(agenda).state).toBe("Reviewing");
		expect(availableRoles(agenda, ticketOf(agenda))).toEqual(["review", "accept"]);
	});
});

describe("reconcile writes reached only by source changes", () => {
	test("unknown required checks on an observed PR escalate the ticket", () => {
		const { agenda, facts } = publishTicket(),
			revision = ticketOf(agenda).revision;
		facts.prs[0]!.checks = { kind: "unknown", reason: "The required check runs cannot be listed." };
		reconcile(agenda, facts, AT + 1);
		expect(ticketOf(agenda)).toMatchObject({ state: "Escalated", revision: revision + 1 });
	});
	test("a stale merge-commit gate restarts its judge state on the current fingerprint", () => {
		const { agenda } = driveToMerging();
		const mergedFacts = scenario({ prHead: HEAD, baseHead: MERGE, prState: MERGED_STATE, issueState: "open" });
		const merge = effectOf(agenda, (item) => item.action.kind === "merge"),
			merged = satisfiedResult(agenda, merge, mergedFacts);
		if (!merged) throw new Error("merge was not source-confirmed");
		confirmEffect(agenda, merge, merged, mergedFacts, AT);
		const gate = ticketOf(agenda).gates.Verifying!,
			revision = ticketOf(agenda).revision;
		gate.stamp = { ...gate.stamp, rulingsHash: "0".repeat(64) };
		reconcile(agenda, mergedFacts, AT + 1);
		expect(ticketOf(agenda)).toMatchObject({
			state: "Verifying",
			revision: revision + 1,
			gates: { Verifying: { verdicts: [{ role: "postMerge", status: "pending" }] } },
		});
		expect(ticketOf(agenda).gates.Verifying?.stamp.rulingsHash).not.toBe("0".repeat(64));
	});
	test("an approval on another fingerprint escalates Merging and cancels its queued merge in the same pass", () => {
		const { agenda, facts } = driveToMerging();
		const gate = ticketOf(agenda).gates.Reviewing!;
		gate.stamp = { ...gate.stamp, rulingsHash: "0".repeat(64) };
		reconcile(agenda, facts, AT + 1);
		expect(ticketOf(agenda).state).toBe("Escalated");
		expect(effectOf(agenda, (item) => item.action.kind === "merge").state.kind).toBe("cancelled");
	});
	function parentClosure(): { agenda: Agenda; source: Facts } {
		const parent = { repo: REPO, number: 1 };
		const source = scenario({
			prHead: HEAD,
			baseHead: MERGE,
			prState: MERGED_STATE,
			issueState: "closed",
			lastClose: { id: "child-close", at: MERGED_AT },
		});
		source.issues.push({ ...issueSnapshot("open", null), ref: parent, children: [ISSUE] });
		const agenda = unwrap(
			verdict(
				unwrap(
					createAgenda(
						{ op: "convene", parent, tickets: [{ id: TICKET, issue: ISSUE, target: TARGET, dependsOn: [], adoptPr: PR }] },
						defaultWorkflow,
						source,
						AT,
						"closure-pass",
					),
					"adopt merged child",
				),
				source,
				"postMerge",
			),
			"postMerge",
		);
		confirmSourceEffects(agenda, source);
		if (agenda.closure?.state !== "Reviewing") throw new Error("Expected the closure in Reviewing");
		return { agenda, source };
	}
	test("a changed parent contract restarts the parent machine on the new fingerprint", () => {
		const { agenda, source } = parentClosure(),
			revision = agenda.closure!.revision,
			parent = source.issues[1]!;
		parent.body = "The parent contract was rewritten.";
		parent.bodyHash = sha256(parent.body);
		reconcile(agenda, source, AT + 1);
		expect(agenda.closure).toMatchObject({
			state: "Reviewing",
			revision: revision + 1,
			stamp: { bodyHash: parent.bodyHash },
			gates: { Reviewing: { verdicts: [{ role: "closure", status: "pending" }] } },
		});
	});
	test("a parent decision state that now holds a branch moves the closure on", () => {
		const { agenda, source } = parentClosure(),
			closure = agenda.closure!,
			revision = closure.revision;
		agenda.workflow.parent.states.Waiting = {
			kind: "decision",
			guard: null,
			branches: [{ when: { kind: "visits", state: "Reviewing", atLeast: 1 }, to: "Closing" }],
			otherwise: null,
		};
		closure.state = "Waiting";
		reconcile(agenda, source, AT + 1);
		expect(agenda.closure).toMatchObject({ state: "Escalated" });
		expect(agenda.closure!.revision).toBeGreaterThan(revision);
	});
});

describe("arbitration edges outside the seat arbitration model", () => {
	const main: Caller = { kind: "main", agentId: "Main", sessionId: "arbitration-main", sessionFile: null };
	function attach(agenda: Agenda): Agenda {
		agenda.run = {
			kind: "attached",
			id: "run",
			mainAgentId: main.agentId,
			mainSessionId: main.sessionId,
			pid: 101,
			startedAt: "Sat Nov 7 06:00:00 2026",
		};
		return agenda;
	}
	function escalatedAfter(attempts: number): { agenda: Agenda; facts: Facts } {
		const facts = openSource();
		let agenda = attach(conveneTicket());
		for (let attempt = 1; attempt <= attempts; attempt++) {
			const revision = ticketOf(agenda).revision;
			agenda = unwrap(
				applyOperation(
					agenda,
					{ op: "submit", ticketId: TICKET, revision, branch: BRANCH, head: HEAD, title: PR_TITLE, body: PR_BODY },
					seat("owner", OWNER_SESSION, revision),
					facts,
					AT + attempt,
					null,
				),
				`submit ${attempt}`,
			);
			agenda = unwrap(
				applyOperation(
					agenda,
					{
						op: "resolve",
						kind: "normative",
						ticketId: TICKET,
						revision: ticketOf(agenda).revision,
						ruling: `Rework attempt ${attempt}.`,
						to: "Coding",
					},
					main,
					facts,
					AT + attempt,
					null,
				),
				`rework ${attempt}`,
			);
		}
		const revision = ticketOf(agenda).revision;
		agenda = unwrap(
			applyOperation(
				agenda,
				{ op: "escalate", ticketId: TICKET, revision, kind: "blocked", cause: "external", reason: "The vendor API was retired." },
				seat("owner", OWNER_SESSION, revision),
				facts,
				AT + 10,
				null,
			),
			"blocked escalation",
		);
		return { agenda, facts };
	}

	test("an operational ruling is refused once the issue body changed; a normative ruling adopts it as a new contract", () => {
		const { agenda, facts } = driveToMerging();
		attach(agenda);
		const merge = effectOf(agenda, (item) => item.action.kind === "merge");
		failEffect(agenda, merge, { kind: "unavailable", message: "merge API down" }, false, AT + 1);
		const revision = ticketOf(agenda).revision;
		expect(ticketOf(agenda).gates.Reviewing?.verdicts.map((verdict) => verdict.status)).toEqual(["passed", "passed"]);
		facts.issues[0] = issueSnapshot("open", null, DRIFTED_CONTRACT);
		expect(
			applyOperation(
				agenda,
				{ op: "resolve", kind: "operational", ticketId: TICKET, revision, ruling: "Retry the merge.", to: "Merging" },
				main,
				facts,
				AT + 2,
				null,
			),
		).toMatchObject({ ok: false, error: { kind: "sourceChanged" } });
		const adopted = unwrap(
			applyOperation(
				agenda,
				{
					op: "resolve",
					kind: "normative",
					ticketId: TICKET,
					revision,
					ruling: "Deliver the rewritten contract.",
					to: "Coding",
					effects: [{ effectId: merge.id, disposition: "cancel" }],
				},
				main,
				facts,
				AT + 2,
				null,
			),
			"normative ruling",
		);
		expect(ticketOf(adopted)).toMatchObject({
			state: "Coding",
			contract: { revision: 2, body: DRIFTED_CONTRACT },
			rulings: [{ summary: "Deliver the rewritten contract." }],
			gates: {},
		});
	});

	test("an unimplemented declaration needs an admissible cause and two attempts, lets finish complete, and a later ruling reopens it", () => {
		const early = escalatedAfter(1);
		expect(
			applyOperation(
				early.agenda,
				{ op: "unimplemented", ticketId: TICKET, revision: ticketOf(early.agenda).revision, cause: "external", reason: "No API." },
				main,
				early.facts,
				AT + 11,
				null,
			),
		).toMatchObject({ ok: false, error: { kind: "attemptsRemaining" } });
		const { agenda, facts } = escalatedAfter(2);
		const revision = ticketOf(agenda).revision;
		expect(ticketOf(agenda)).toMatchObject({ state: "Escalated", attempts: 2 });
		expect(
			applyOperation(
				agenda,
				{ op: "unimplemented", ticketId: TICKET, revision, cause: "infrastructure", reason: "CI is down." },
				main,
				facts,
				AT + 11,
				null,
			),
		).toMatchObject({ ok: false, error: { kind: "infrastructureFault" } });
		const declared = unwrap(
			applyOperation(
				agenda,
				{ op: "unimplemented", ticketId: TICKET, revision, cause: "external", reason: "No supported API remains." },
				main,
				facts,
				AT + 11,
				null,
			),
			"unimplemented declaration",
		);
		expect(ticketOf(declared)).toMatchObject({
			state: "Unimplemented",
			terminal: { kind: "unimplemented", cause: "external", reason: "No supported API remains." },
		});
		const stored = { ...JSON.parse(JSON.stringify(encodeAgenda(declared))), id: "aaaabbbb-1111-4111-8111-111111111111" };
		expect(parseAgenda(stored)).toMatchObject({ ok: true, value: { tickets: [{ state: "Unimplemented", attempts: 2 }] } });
		expect(
			unwrap(applyOperation(declared, { op: "finish", summary: "T1 cannot be delivered." }, main, facts, AT + 12, null), "finish")
				.lifecycle,
		).toBe("completed");
		const reopened = unwrap(
			applyOperation(
				declared,
				{
					op: "resolve",
					kind: "normative",
					ticketId: TICKET,
					revision: ticketOf(declared).revision,
					ruling: "A replacement API shipped.",
					to: "Coding",
				},
				main,
				facts,
				AT + 12,
				null,
			),
			"reopen",
		);
		expect(ticketOf(reopened)).toMatchObject({ state: "Coding", terminal: null });
	});

	test("a stopping seat is nudged until its reminders run out and released once handed off, superseded, or no longer offered", () => {
		const agenda = conveneTicket();
		const binding = { ticketId: TICKET, role: "owner", revision: ticketOf(agenda).revision };
		expect(seatStop(agenda, binding, false, STOP_REMINDERS - 1)).toMatchObject({ kind: "nudge" });
		expect(seatStop(agenda, binding, false, STOP_REMINDERS)).toMatchObject({ kind: "abandon" });
		expect(seatStop(agenda, binding, true, 0)).toEqual({ kind: "release" });
		expect(seatStop(agenda, { ...binding, revision: binding.revision - 1 }, false, 0)).toEqual({ kind: "release" });
		expect(seatStop(agenda, { ...binding, role: "review" }, false, 0)).toEqual({ kind: "release" });
		const { agenda: reviewing } = publishTicket();
		const judge = { ticketId: TICKET, role: "review", revision: ticketOf(reviewing).revision };
		const nudge = seatStop(reviewing, judge, false, 0);
		expect(nudge.kind === "nudge" && nudge.text.includes("dispatch_verdict")).toBe(true);
	});
});

describe("non-default branch delivery and default-branch landing invariants", () => {
	const ROOT_REPO: Repo = { owner: "oh-my-omp", name: "omp-config" };
	const ASK_REPO: Repo = { owner: "oh-my-omp", name: "omp-ask-ng" };
	const PARENT_ISSUE: IssueRef = { repo: ROOT_REPO, number: 618 };
	const ROOT_CHILD: IssueRef = { repo: ROOT_REPO, number: 620 };
	const INTEGRATE_CHILD: IssueRef = { repo: ROOT_REPO, number: 621 };
	const ASK_CHILD: IssueRef = { repo: ASK_REPO, number: 74 };
	const STAGING = "staging/epic-1";
	const MAIN_CALLER: Extract<Caller, { kind: "main" }> = {
		kind: "main",
		agentId: "Main",
		sessionId: "landing-main",
		sessionFile: null,
	};

	function attachMain(agenda: Agenda): Agenda {
		agenda.run = {
			kind: "attached",
			id: "landing-run",
			mainAgentId: MAIN_CALLER.agentId,
			mainSessionId: MAIN_CALLER.sessionId,
			pid: 101,
			startedAt: "Sun Dec 13 00:00:00 2026",
		};
		return agenda;
	}

	function makeIssue(ref: IssueRef, body: string, state: "open" | "closed" = "open", children: IssueRef[] = []): IssueSnapshot {
		return {
			ref,
			body,
			bodyHash: sha256(body),
			updatedAt: AT,
			state,
			lastClose: state === "closed" ? { id: `close-${ref.number}`, at: CLOSED_AT } : null,
			lastReopen: null,
			children,
			meerkat: null,
		};
	}

	function makeRepo(repo: Repo, defaultHead: string, stagingHead: string | null, branchName = STAGING): RepoSnapshot {
		const bases: RepoSnapshot["bases"] = [
			{
				name: "main",
				state: { kind: "present", head: defaultHead, isDefault: true, rules: { required: [], strict: false, constraints: [] } },
			},
		];
		if (stagingHead !== null) {
			bases.push({
				name: branchName,
				state: { kind: "present", head: stagingHead, isDefault: false, rules: { required: [], strict: false, constraints: [] } },
			});
		}
		return { repo, defaultBranch: "main", defaultHead, bases };
	}

	function makeMaintainable(pr: IssueRef, headRepo: Repo, headBranch: string): MaintenanceObservation {
		return {
			pr,
			result: {
				kind: "maintainable",
				basis: {
					headRepo,
					headBranch,
					viewerPermission: "ADMIN",
					author: "RiriAgent",
					maintainerCanModify: true,
					authorization: { kind: "actorIsAuthor", actor: "RiriAgent" },
				},
			},
		};
	}

	function seatFor(ticketId: string, role: Role, revision: number): Extract<Caller, { kind: "seat" }> {
		return {
			kind: "seat",
			agentId: `${role}-agent`,
			sessionId: `${ticketId}-${role}`,
			sessionFile: `/tmp/dispatch/${ticketId}-${role}.json`,
			ticketId,
			role,
			revision,
		};
	}

	test("non-default PRs accept empty pr.closes via exactClosingBody while default-branch PRs still require pr.closes match", () => {
		const rootBase = "a".repeat(40);
		const childHead = "c".repeat(40);
		const childPr: IssueRef = { repo: ROOT_REPO, number: 901 };
		const body = "Closes oh-my-omp/omp-config#620";

		const stagingInit = buildFacts({
			issues: [makeIssue(PARENT_ISSUE, "Parent 618", "open", [ROOT_CHILD]), makeIssue(ROOT_CHILD, "Root child 620")],
			repos: [makeRepo(ROOT_REPO, rootBase, rootBase)],
			branches: [{ repo: ROOT_REPO, name: "feat/620", state: { kind: "present", head: childHead } }],
		});
		const stagingAgenda = unwrap(
			createAgenda(
				{
					op: "convene",
					parent: PARENT_ISSUE,
					tickets: [{ id: "cfg-620", issue: ROOT_CHILD, target: { repo: ROOT_REPO, base: STAGING }, dependsOn: [], adoptPr: null }],
				},
				defaultWorkflow,
				stagingInit,
				AT,
				"non-default-closes-agenda",
			),
			"non-default convene",
		);
		const stagingSubmitted = unwrap(
			applyOperation(
				stagingAgenda,
				{ op: "submit", ticketId: "cfg-620", revision: 1, branch: "feat/620", head: childHead, title: "Child 620", body },
				seatFor("cfg-620", "owner", 1),
				stagingInit,
				AT + 1,
				null,
			),
			"non-default submit",
		);
		const stagingPublish = effectOf(stagingSubmitted, (item) => item.action.kind === "publishPr");
		const stagingPrFacts = buildFacts({
			issues: stagingInit.issues,
			repos: stagingInit.repos,
			branches: stagingInit.branches,
			prs: [
				{
					ref: childPr,
					headRepo: ROOT_REPO,
					headBranch: "feat/620",
					head: childHead,
					target: { repo: ROOT_REPO, base: STAGING },
					title: "Child 620",
					body,
					bodyHash: sha256(body),
					updatedAt: AT + 2,
					state: { kind: "open" },
					closes: [],
					mergeable: "yes",
					checks: { kind: "passing", required: [] },
				},
			],
			maintenance: [makeMaintainable(childPr, ROOT_REPO, "feat/620")],
		});
		const published = satisfiedResult(stagingSubmitted, stagingPublish, stagingPrFacts);
		expect(published).toEqual({ kind: "published", pr: childPr });
		confirmEffect(stagingSubmitted, stagingPublish, published!, stagingPrFacts, AT + 2);
		expect(ticketOf(stagingSubmitted, "cfg-620").state).toBe("Reviewing");

		const badBodyFacts = structuredClone(stagingPrFacts);
		badBodyFacts.prs[0]!.body = "Refs oh-my-omp/omp-config#620";
		badBodyFacts.prs[0]!.bodyHash = sha256(badBodyFacts.prs[0]!.body);
		const copyForBadBody = structuredClone(stagingSubmitted);
		reconcile(copyForBadBody, badBodyFacts, AT + 3);
		expect(ticketOf(copyForBadBody, "cfg-620").state).toBe("Escalated");

		const defaultSubmitted = unwrap(
			applyOperation(
				conveneTicket(),
				{ op: "submit", ticketId: TICKET, revision: 1, branch: BRANCH, head: HEAD, title: PR_TITLE, body: PR_BODY },
				seat("owner", OWNER_SESSION, 1),
				openSource(),
				AT,
				null,
			),
			"default submit",
		);
		const defaultPublish = effectOf(defaultSubmitted, (item) => item.action.kind === "publishPr");
		const defaultEmptyCloses = scenario({ prHead: HEAD, baseHead: BASE, prState: OPEN_STATE, issueState: "open" });
		defaultEmptyCloses.prs[0]!.closes = [];
		expect(satisfiedResult(defaultSubmitted, defaultPublish, defaultEmptyCloses)).toBeNull();
	});

	test("non-default tree child skips closeIssue and rests in Done while open, and noCode child in a non-default tree resolves directly to Done while open", () => {
		const rootBase = "a".repeat(40);
		const childMerge = "d".repeat(40);
		const childPr: IssueRef = { repo: ROOT_REPO, number: 910 };
		const body = "Closes oh-my-omp/omp-config#620";

		const source = buildFacts({
			issues: [
				makeIssue(PARENT_ISSUE, "Parent 618", "open", [ROOT_CHILD, INTEGRATE_CHILD]),
				makeIssue(ROOT_CHILD, "Root child 620", "open"),
				makeIssue(INTEGRATE_CHILD, "Integration child 621", "open"),
			],
			repos: [makeRepo(ROOT_REPO, rootBase, childMerge)],
			branches: [{ repo: ROOT_REPO, name: STAGING, state: { kind: "present", head: childMerge } }],
			prs: [
				{
					ref: childPr,
					headRepo: ROOT_REPO,
					headBranch: "feat/620",
					head: "c".repeat(40),
					target: { repo: ROOT_REPO, base: STAGING },
					title: "Child 620",
					body,
					bodyHash: sha256(body),
					updatedAt: AT + 1,
					state: { kind: "merged", sha: childMerge, at: MERGED_AT },
					closes: [],
					mergeable: "unknown",
					checks: { kind: "passing", required: [] },
				},
			],
		});

		let agenda = attachMain(
			unwrap(
				createAgenda(
					{
						op: "convene",
						parent: PARENT_ISSUE,
						tickets: [
							{ id: "cfg-620", issue: ROOT_CHILD, target: { repo: ROOT_REPO, base: STAGING }, dependsOn: [], adoptPr: childPr },
							{ id: "cfg-621", issue: INTEGRATE_CHILD, target: { repo: ROOT_REPO, base: "main" }, dependsOn: ["cfg-620"], adoptPr: null },
						],
					},
					defaultWorkflow,
					source,
					AT,
					"non-default-open-done-agenda",
				),
				"convene non-default open done",
			),
		);

		expect(ticketOf(agenda, "cfg-620").state).toBe("Verifying");
		const rev620 = ticketOf(agenda, "cfg-620").revision;
		agenda = unwrap(
			applyOperation(
				agenda,
				{ op: "verdict", ticketId: "cfg-620", revision: rev620, role: "postMerge", ok: true, note: "Verified on staging branch." },
				seatFor("cfg-620", "postMerge", rev620),
				source,
				AT + 2,
				null,
			),
			"postMerge verdict",
		);
		expect(ticketOf(agenda, "cfg-620").state).toBe("Done");
		expect(agenda.effects.some((item) => item.action.kind === "setIssueState")).toBe(false);
		reconcile(agenda, source, AT + 3);
		expect(ticketOf(agenda, "cfg-620").state).toBe("Done");

		const rev621 = ticketOf(agenda, "cfg-621").revision;
		agenda = unwrap(
			applyOperation(
				agenda,
				{
					op: "resolve",
					kind: "normative",
					ticketId: "cfg-621",
					revision: rev621,
					ruling: "Integration verification requires no code changes.",
					to: "Done",
					noCode: "Integration verification only.",
				},
				MAIN_CALLER,
				source,
				AT + 4,
				null,
			),
			"noCode resolve to Done",
		);
		expect(ticketOf(agenda, "cfg-621")).toMatchObject({
			state: "Done",
			terminal: { kind: "noCode", reason: "Integration verification only." },
		});
		reconcile(agenda, source, AT + 5);
		expect(ticketOf(agenda, "cfg-621").state).toBe("Done");
		expect(agenda.closure?.state).toBe("Reviewing");
		expect(closureRoles(agenda)).toEqual(["closure"]);
	});

	test("closeParentProblem and parentFinalProblem refuse and escalate while any non-default child is unlanded or any non-unimplemented child issue is open", () => {
		const rootBase = "1".repeat(40);
		const askBase = "2".repeat(40);
		const rootChildMerge = "3".repeat(40);
		const askChildMerge = "4".repeat(40);
		const rootPr: IssueRef = { repo: ROOT_REPO, number: 51 };
		const askPr: IssueRef = { repo: ASK_REPO, number: 52 };

		const unlandedFacts = buildFacts({
			issues: [
				makeIssue(PARENT_ISSUE, "Parent 618", "open", [ROOT_CHILD, ASK_CHILD, INTEGRATE_CHILD]),
				makeIssue(ROOT_CHILD, "Root child 620", "closed"),
				makeIssue(ASK_CHILD, "Ask child 74", "closed"),
				makeIssue(INTEGRATE_CHILD, "Integration child 621", "closed"),
			],
			repos: [makeRepo(ROOT_REPO, rootBase, rootChildMerge), makeRepo(ASK_REPO, askBase, askChildMerge)],
			branches: [
				{ repo: ROOT_REPO, name: STAGING, state: { kind: "present", head: rootChildMerge } },
				{ repo: ASK_REPO, name: STAGING, state: { kind: "present", head: askChildMerge } },
			],
			prs: [
				{
					ref: rootPr,
					headRepo: ROOT_REPO,
					headBranch: "feat/620",
					head: "c".repeat(40),
					target: { repo: ROOT_REPO, base: STAGING },
					title: "Child 620",
					body: "Closes oh-my-omp/omp-config#620",
					bodyHash: sha256("Closes oh-my-omp/omp-config#620"),
					updatedAt: AT,
					state: { kind: "merged", sha: rootChildMerge, at: MERGED_AT },
					closes: [],
					mergeable: "unknown",
					checks: { kind: "passing", required: [] },
				},
				{
					ref: askPr,
					headRepo: ASK_REPO,
					headBranch: "feat/74",
					head: "d".repeat(40),
					target: { repo: ASK_REPO, base: STAGING },
					title: "Child 74",
					body: "Closes oh-my-omp/omp-ask-ng#74",
					bodyHash: sha256("Closes oh-my-omp/omp-ask-ng#74"),
					updatedAt: AT,
					state: { kind: "merged", sha: askChildMerge, at: MERGED_AT },
					closes: [],
					mergeable: "unknown",
					checks: { kind: "passing", required: [] },
				},
			],
		});

		let agenda = attachMain(
			unwrap(
				createAgenda(
					{
						op: "convene",
						parent: PARENT_ISSUE,
						tickets: [
							{ id: "cfg-620", issue: ROOT_CHILD, target: { repo: ROOT_REPO, base: STAGING }, dependsOn: [], adoptPr: rootPr },
							{ id: "ask-74", issue: ASK_CHILD, target: { repo: ASK_REPO, base: STAGING }, dependsOn: [], adoptPr: askPr },
							{ id: "cfg-621", issue: INTEGRATE_CHILD, target: { repo: ROOT_REPO, base: STAGING }, dependsOn: [], adoptPr: null },
						],
					},
					defaultWorkflow,
					unlandedFacts,
					AT,
					"close-parent-invariant",
				),
				"convene closeParent invariant",
			),
		);
		for (const id of ["cfg-620", "ask-74"]) {
			const rev = ticketOf(agenda, id).revision;
			agenda = unwrap(
				applyOperation(
					agenda,
					{ op: "verdict", ticketId: id, revision: rev, role: "postMerge", ok: true, note: "Verified." },
					seatFor(id, "postMerge", rev),
					unlandedFacts,
					AT + 1,
					null,
				),
				`postMerge ${id}`,
			);
			expect(ticketOf(agenda, id).state).toBe("Done");
		}
		agenda = unwrap(
			applyOperation(
				agenda,
				{
					op: "resolve",
					kind: "normative",
					ticketId: "cfg-621",
					revision: ticketOf(agenda, "cfg-621").revision,
					ruling: "No code needed.",
					to: "Done",
					noCode: "Integration check only.",
				},
				MAIN_CALLER,
				unlandedFacts,
				AT + 2,
				null,
			),
			"noCode 621",
		);
		expect(agenda.closure?.state).toBe("Reviewing");

		const escalatedUnlanded = unwrap(
			applyOperation(
				agenda,
				{
					op: "verdict",
					ticketId: agenda.closure!.id,
					revision: agenda.closure!.revision,
					role: "closure",
					ok: true,
					note: "Approve parent.",
				},
				seatFor(agenda.closure!.id, "closure", agenda.closure!.revision),
				unlandedFacts,
				AT + 3,
				null,
			),
			"closeParent verdict",
		);
		expect(escalatedUnlanded.closure?.state).toBe("Escalated");
		expect(escalatedUnlanded.closure?.notes.at(-1)).toContain("has not landed on default branch main");
		expect(
			escalatedUnlanded.effects.some((item) => item.ticketId === escalatedUnlanded.closure!.id && item.action.kind === "setIssueState"),
		).toBe(false);

		const parentClosedUnlanded = structuredClone(unlandedFacts);
		parentClosedUnlanded.issues[0]!.state = "closed";
		parentClosedUnlanded.issues[0]!.lastClose = { id: "close-618", at: CLOSED_AT };
		const directFinalUnlanded = applyOperation(
			escalatedUnlanded,
			{
				op: "resolve",
				kind: "operational",
				ticketId: escalatedUnlanded.closure!.id,
				revision: escalatedUnlanded.closure!.revision,
				ruling: "Attempt to mark parent Done despite unlanded staging branch.",
				to: "Done",
			},
			MAIN_CALLER,
			parentClosedUnlanded,
			AT + 4,
			null,
		);
		expect(directFinalUnlanded).toMatchObject({ ok: false, error: { kind: "invalidTransition" } });
		if (!directFinalUnlanded.ok) expect(directFinalUnlanded.error.message).toContain("has not landed on default branch main");

		const landedButChildOpen = structuredClone(unlandedFacts);
		landedButChildOpen.commits.push(
			{ repo: ROOT_REPO, ancestor: rootChildMerge, descendant: rootBase, result: "contains" },
			{ repo: ASK_REPO, ancestor: askChildMerge, descendant: askBase, result: "contains" },
		);
		landedButChildOpen.issues.find((item) => item.ref.number === 621)!.state = "open";

		const closeWithOpenChild = applyOperation(
			escalatedUnlanded,
			{
				op: "resolve",
				kind: "operational",
				ticketId: escalatedUnlanded.closure!.id,
				revision: escalatedUnlanded.closure!.revision,
				ruling: "Attempt to close parent while integration child is still open.",
				to: "Closing",
			},
			MAIN_CALLER,
			landedButChildOpen,
			AT + 5,
			null,
		);
		expect(closeWithOpenChild).toMatchObject({ ok: false, error: { kind: "invalidTransition" } });
		if (!closeWithOpenChild.ok) expect(closeWithOpenChild.error.message).toContain("child issue oh-my-omp/omp-config#621 is still open");

		const parentClosedChildOpen = structuredClone(landedButChildOpen);
		parentClosedChildOpen.issues[0]!.state = "closed";
		parentClosedChildOpen.issues[0]!.lastClose = { id: "close-618", at: CLOSED_AT };
		const finalWithOpenChild = applyOperation(
			escalatedUnlanded,
			{
				op: "resolve",
				kind: "operational",
				ticketId: escalatedUnlanded.closure!.id,
				revision: escalatedUnlanded.closure!.revision,
				ruling: "Attempt to mark parent Done while child issue is still open.",
				to: "Done",
			},
			MAIN_CALLER,
			parentClosedChildOpen,
			AT + 6,
			null,
		);
		expect(finalWithOpenChild).toMatchObject({ ok: false, error: { kind: "invalidTransition" } });
		if (!finalWithOpenChild.ok) expect(finalWithOpenChild.error.message).toContain("child issue oh-my-omp/omp-config#621 is still open");
	});

	test("direct fast-forward landing on defaultBranch plus closed children lets closeParent and Done succeed", () => {
		const rootMainHead = "1".repeat(40);
		const askMainHead = "2".repeat(40);
		const rootChildMerge = "3".repeat(40);
		const askChildMerge = "4".repeat(40);
		const rootPr: IssueRef = { repo: ROOT_REPO, number: 61 };
		const askPr: IssueRef = { repo: ASK_REPO, number: 62 };

		const landedFacts = buildFacts({
			issues: [
				makeIssue(PARENT_ISSUE, "Parent 618", "open", [ROOT_CHILD, ASK_CHILD]),
				makeIssue(ROOT_CHILD, "Root child 620", "closed"),
				makeIssue(ASK_CHILD, "Ask child 74", "closed"),
			],
			repos: [makeRepo(ROOT_REPO, rootMainHead, rootChildMerge), makeRepo(ASK_REPO, askMainHead, askChildMerge)],
			branches: [
				{ repo: ROOT_REPO, name: STAGING, state: { kind: "present", head: rootChildMerge } },
				{ repo: ASK_REPO, name: STAGING, state: { kind: "present", head: askChildMerge } },
			],
			prs: [
				{
					ref: rootPr,
					headRepo: ROOT_REPO,
					headBranch: "feat/620",
					head: "c".repeat(40),
					target: { repo: ROOT_REPO, base: STAGING },
					title: "Child 620",
					body: "Closes oh-my-omp/omp-config#620",
					bodyHash: sha256("Closes oh-my-omp/omp-config#620"),
					updatedAt: AT,
					state: { kind: "merged", sha: rootChildMerge, at: MERGED_AT },
					closes: [],
					mergeable: "unknown",
					checks: { kind: "passing", required: [] },
				},
				{
					ref: askPr,
					headRepo: ASK_REPO,
					headBranch: "feat/74",
					head: "d".repeat(40),
					target: { repo: ASK_REPO, base: STAGING },
					title: "Child 74",
					body: "Closes oh-my-omp/omp-ask-ng#74",
					bodyHash: sha256("Closes oh-my-omp/omp-ask-ng#74"),
					updatedAt: AT,
					state: { kind: "merged", sha: askChildMerge, at: MERGED_AT },
					closes: [],
					mergeable: "unknown",
					checks: { kind: "passing", required: [] },
				},
			],
		});
		landedFacts.commits.push(
			{ repo: ROOT_REPO, ancestor: rootChildMerge, descendant: rootMainHead, result: "contains" },
			{ repo: ASK_REPO, ancestor: askChildMerge, descendant: askMainHead, result: "contains" },
		);

		expect(defaultBranchLanded(landedFacts, { repo: ROOT_REPO, base: STAGING }, rootChildMerge)).toBe(true);
		expect(defaultBranchLanded(landedFacts, { repo: ASK_REPO, base: STAGING }, askChildMerge)).toBe(true);

		let agenda = attachMain(
			unwrap(
				createAgenda(
					{
						op: "convene",
						parent: PARENT_ISSUE,
						tickets: [
							{ id: "cfg-620", issue: ROOT_CHILD, target: { repo: ROOT_REPO, base: STAGING }, dependsOn: [], adoptPr: rootPr },
							{ id: "ask-74", issue: ASK_CHILD, target: { repo: ASK_REPO, base: STAGING }, dependsOn: [], adoptPr: askPr },
						],
					},
					defaultWorkflow,
					landedFacts,
					AT,
					"direct-landing-agenda",
				),
				"convene direct landing",
			),
		);
		for (const id of ["cfg-620", "ask-74"]) {
			const rev = ticketOf(agenda, id).revision;
			agenda = unwrap(
				applyOperation(
					agenda,
					{ op: "verdict", ticketId: id, revision: rev, role: "postMerge", ok: true, note: "Verified." },
					seatFor(id, "postMerge", rev),
					landedFacts,
					AT + 1,
					null,
				),
				`postMerge ${id}`,
			);
		}
		expect(agenda.closure?.state).toBe("Reviewing");

		agenda = unwrap(
			applyOperation(
				agenda,
				{
					op: "verdict",
					ticketId: agenda.closure!.id,
					revision: agenda.closure!.revision,
					role: "closure",
					ok: true,
					note: "Direct fast-forward landed.",
				},
				seatFor(agenda.closure!.id, "closure", agenda.closure!.revision),
				landedFacts,
				AT + 2,
				null,
			),
			"closure verdict",
		);
		expect(agenda.closure?.state).toBe("Closing");

		const closeParentEffect = effectOf(agenda, (item) => item.ticketId === agenda.closure!.id && item.action.kind === "setIssueState");
		expect(effectPrecondition(agenda, closeParentEffect, landedFacts)).toBeNull();

		const parentClosedFacts = structuredClone(landedFacts);
		parentClosedFacts.issues[0]!.state = "closed";
		parentClosedFacts.issues[0]!.lastClose = { id: "close-618", at: CLOSED_AT };
		const closed = satisfiedResult(agenda, closeParentEffect, parentClosedFacts);
		expect(closed).toEqual({ kind: "issueState", issue: PARENT_ISSUE, open: false });
		confirmEffect(agenda, closeParentEffect, closed!, parentClosedFacts, AT + 3);

		expect(agenda.closure?.state).toBe("Done");
		const settledSnapshot = structuredClone(agenda);
		reconcile(agenda, parentClosedFacts, AT + 4);
		expect(agenda).toEqual(settledSnapshot);

		const finished = unwrap(
			applyOperation(agenda, { op: "finish", summary: "Direct landing completed." }, MAIN_CALLER, parentClosedFacts, AT + 5, null),
			"finish direct landing",
		);
		expect(finished.lifecycle).toBe("completed");
	});

	test("squash-PR landing with deleted intermediate branch keeps child finalProblem and parentStamp valid and resolves escalated closure to Done or Closing", () => {
		const askBase = "1".repeat(40);
		const askChildMerge = "2".repeat(40);
		const askLandingHead = "3".repeat(40);
		const askLandingSquash = "4".repeat(40);
		const rootBase = "5".repeat(40);
		const rootChildMerge = "6".repeat(40);
		const rootLandingHead = "7".repeat(40);
		const rootLandingSquash = "8".repeat(40);

		const askChildPr: IssueRef = { repo: ASK_REPO, number: 22 };
		const rootChildPr: IssueRef = { repo: ROOT_REPO, number: 33 };
		const askLandingPr: IssueRef = { repo: ASK_REPO, number: 201 };
		const rootLandingPr: IssueRef = { repo: ROOT_REPO, number: 301 };

		const preLandingFacts = buildFacts({
			issues: [
				makeIssue(PARENT_ISSUE, "Parent 618", "open", [ASK_CHILD, ROOT_CHILD]),
				makeIssue(ASK_CHILD, "Ask child 74", "open"),
				makeIssue(ROOT_CHILD, "Root child 620", "open"),
			],
			repos: [makeRepo(ASK_REPO, askBase, askChildMerge), makeRepo(ROOT_REPO, rootBase, rootChildMerge)],
			branches: [
				{ repo: ASK_REPO, name: STAGING, state: { kind: "present", head: askChildMerge } },
				{ repo: ROOT_REPO, name: STAGING, state: { kind: "present", head: rootChildMerge } },
			],
			prs: [
				{
					ref: askChildPr,
					headRepo: ASK_REPO,
					headBranch: "feat/74",
					head: "a".repeat(40),
					target: { repo: ASK_REPO, base: STAGING },
					title: "Child 74",
					body: "Closes oh-my-omp/omp-ask-ng#74",
					bodyHash: sha256("Closes oh-my-omp/omp-ask-ng#74"),
					updatedAt: AT,
					state: { kind: "merged", sha: askChildMerge, at: MERGED_AT },
					closes: [],
					mergeable: "unknown",
					checks: { kind: "passing", required: [] },
				},
				{
					ref: rootChildPr,
					headRepo: ROOT_REPO,
					headBranch: "feat/620",
					head: "b".repeat(40),
					target: { repo: ROOT_REPO, base: STAGING },
					title: "Child 620",
					body: "Closes oh-my-omp/omp-config#620",
					bodyHash: sha256("Closes oh-my-omp/omp-config#620"),
					updatedAt: AT,
					state: { kind: "merged", sha: rootChildMerge, at: MERGED_AT },
					closes: [],
					mergeable: "unknown",
					checks: { kind: "passing", required: [] },
				},
			],
		});

		let agenda = attachMain(
			unwrap(
				createAgenda(
					{
						op: "convene",
						parent: PARENT_ISSUE,
						tickets: [
							{ id: "ask-74", issue: ASK_CHILD, target: { repo: ASK_REPO, base: STAGING }, dependsOn: [], adoptPr: askChildPr },
							{ id: "cfg-620", issue: ROOT_CHILD, target: { repo: ROOT_REPO, base: STAGING }, dependsOn: [], adoptPr: rootChildPr },
						],
					},
					defaultWorkflow,
					preLandingFacts,
					AT,
					"squash-landing-agenda",
				),
				"convene squash landing",
			),
		);
		for (const id of ["ask-74", "cfg-620"]) {
			const rev = ticketOf(agenda, id).revision;
			agenda = unwrap(
				applyOperation(
					agenda,
					{ op: "verdict", ticketId: id, revision: rev, role: "postMerge", ok: true, note: "Verified on staging." },
					seatFor(id, "postMerge", rev),
					preLandingFacts,
					AT + 1,
					null,
				),
				`postMerge ${id}`,
			);
			expect(ticketOf(agenda, id).state).toBe("Done");
		}
		expect(agenda.closure?.state).toBe("Reviewing");

		agenda = unwrap(
			applyOperation(
				agenda,
				{
					op: "verdict",
					ticketId: agenda.closure!.id,
					revision: agenda.closure!.revision,
					role: "closure",
					ok: true,
					note: "Verified children; awaiting default-branch landing.",
				},
				seatFor(agenda.closure!.id, "closure", agenda.closure!.revision),
				preLandingFacts,
				AT + 2,
				null,
			),
			"closure verdict escalates before landing",
		);
		expect(agenda.closure?.state).toBe("Escalated");
		expect(agenda.closure?.notes.at(-1)).toContain("has not landed on default branch main");

		const landedOpenParentFacts = buildFacts({
			issues: [
				makeIssue(PARENT_ISSUE, "Parent 618", "open", [ASK_CHILD, ROOT_CHILD]),
				makeIssue(ASK_CHILD, "Ask child 74", "closed"),
				makeIssue(ROOT_CHILD, "Root child 620", "closed"),
			],
			repos: [makeRepo(ASK_REPO, askLandingSquash, null), makeRepo(ROOT_REPO, rootLandingSquash, null)],
			branches: [],
			prs: [
				...preLandingFacts.prs,
				{
					ref: askLandingPr,
					headRepo: ASK_REPO,
					headBranch: STAGING,
					head: askLandingHead,
					target: { repo: ASK_REPO, base: "main" },
					title: "Land staging/epic-1 in omp-ask-ng",
					body: "Closes oh-my-omp/omp-ask-ng#74",
					bodyHash: sha256("Closes oh-my-omp/omp-ask-ng#74"),
					updatedAt: AT + 5,
					state: { kind: "merged", sha: askLandingSquash, at: MERGED_AT + 100 },
					closes: [ASK_CHILD],
					mergeable: "unknown",
					checks: { kind: "passing", required: [] },
				},
				{
					ref: rootLandingPr,
					headRepo: ROOT_REPO,
					headBranch: STAGING,
					head: rootLandingHead,
					target: { repo: ROOT_REPO, base: "main" },
					title: "Land staging/epic-1 in omp-config",
					body: "Closes oh-my-omp/omp-config#620",
					bodyHash: sha256("Closes oh-my-omp/omp-config#620"),
					updatedAt: AT + 6,
					state: { kind: "merged", sha: rootLandingSquash, at: MERGED_AT + 200 },
					closes: [ROOT_CHILD],
					mergeable: "unknown",
					checks: { kind: "passing", required: [] },
				},
			],
		});
		landedOpenParentFacts.commits.push(
			{ repo: ASK_REPO, ancestor: askChildMerge, descendant: askLandingSquash, result: "notContained" },
			{ repo: ASK_REPO, ancestor: askChildMerge, descendant: askLandingHead, result: "contains" },
			{ repo: ASK_REPO, ancestor: askLandingSquash, descendant: askLandingSquash, result: "contains" },
			{ repo: ROOT_REPO, ancestor: rootChildMerge, descendant: rootLandingSquash, result: "notContained" },
			{ repo: ROOT_REPO, ancestor: rootChildMerge, descendant: rootLandingHead, result: "contains" },
			{ repo: ROOT_REPO, ancestor: rootLandingSquash, descendant: rootLandingSquash, result: "contains" },
		);

		const missingHop1 = structuredClone(landedOpenParentFacts);
		missingHop1.commits = missingHop1.commits.filter((item) => !(item.repo.name === "omp-ask-ng" && item.descendant === askLandingHead));
		expect(defaultBranchLanded(missingHop1, { repo: ASK_REPO, base: STAGING }, askChildMerge)).toBe(false);

		expect(defaultBranchLanded(landedOpenParentFacts, { repo: ASK_REPO, base: STAGING }, askChildMerge)).toBe(true);
		expect(defaultBranchLanded(landedOpenParentFacts, { repo: ROOT_REPO, base: STAGING }, rootChildMerge)).toBe(true);

		const reconciledAfterDelete = structuredClone(agenda);
		reconcile(reconciledAfterDelete, landedOpenParentFacts, AT + 7);
		expect(ticketOf(reconciledAfterDelete, "ask-74").state).toBe("Done");
		expect(ticketOf(reconciledAfterDelete, "cfg-620").state).toBe("Done");
		expect(reconciledAfterDelete.closure?.state).toBe("Escalated");

		const landedClosedParentFacts = structuredClone(landedOpenParentFacts);
		landedClosedParentFacts.issues[0]!.state = "closed";
		landedClosedParentFacts.issues[0]!.lastClose = { id: "close-618", at: CLOSED_AT };

		const resolvedDirectDone = unwrap(
			applyOperation(
				structuredClone(reconciledAfterDelete),
				{
					op: "resolve",
					kind: "operational",
					ticketId: reconciledAfterDelete.closure!.id,
					revision: reconciledAfterDelete.closure!.revision,
					ruling: "Squash landing PRs merged staging/epic-1 into main and closed parent and children.",
					to: "Done",
				},
				MAIN_CALLER,
				landedClosedParentFacts,
				AT + 8,
				null,
			),
			"resolve escalated closure directly to Done",
		);
		expect(resolvedDirectDone.closure?.state).toBe("Done");
		const doneSnapshot = structuredClone(resolvedDirectDone);
		reconcile(resolvedDirectDone, landedClosedParentFacts, AT + 9);
		expect(resolvedDirectDone).toEqual(doneSnapshot);
		const finishedDirect = unwrap(
			applyOperation(
				resolvedDirectDone,
				{ op: "finish", summary: "Squash landing PRs closed everything." },
				MAIN_CALLER,
				landedClosedParentFacts,
				AT + 10,
				null,
			),
			"finish direct Done",
		);
		expect(finishedDirect.lifecycle).toBe("completed");

		const resolvedToClosing = unwrap(
			applyOperation(
				structuredClone(reconciledAfterDelete),
				{
					op: "resolve",
					kind: "operational",
					ticketId: reconciledAfterDelete.closure!.id,
					revision: reconciledAfterDelete.closure!.revision,
					ruling: "Squash landing PRs merged staging/epic-1 into main; close parent issue.",
					to: "Closing",
				},
				MAIN_CALLER,
				landedOpenParentFacts,
				AT + 8,
				null,
			),
			"resolve escalated closure to Closing",
		);
		expect(resolvedToClosing.closure?.state).toBe("Closing");
		const closeParentEffect = effectOf(
			resolvedToClosing,
			(item) => item.ticketId === resolvedToClosing.closure!.id && item.action.kind === "setIssueState",
		);
		expect(effectPrecondition(resolvedToClosing, closeParentEffect, landedOpenParentFacts)).toBeNull();
		const closedResult = satisfiedResult(resolvedToClosing, closeParentEffect, landedClosedParentFacts);
		expect(closedResult).toEqual({ kind: "issueState", issue: PARENT_ISSUE, open: false });
		confirmEffect(resolvedToClosing, closeParentEffect, closedResult!, landedClosedParentFacts, AT + 9);
		expect(resolvedToClosing.closure?.state).toBe("Done");
		const finishedViaClosing = unwrap(
			applyOperation(
				resolvedToClosing,
				{ op: "finish", summary: "Squash landing PRs merged and parent closed." },
				MAIN_CALLER,
				landedClosedParentFacts,
				AT + 10,
				null,
			),
			"finish via Closing",
		);
		expect(finishedViaClosing.lifecycle).toBe("completed");
	});
});

describe("workflow check gates and command actions", () => {
	const MAIN_CALLER: Caller = {
		agentId: "main-agent",
		sessionId: "main-session",
		sessionFile: "/tmp/dispatch/main.json",
		kind: "main",
	};

	function checkAndCommandWorkflow(options: { mergeKind?: "merge" | "command"; closeKind?: "closeIssue" | "command" } = {}): Workflow {
		const mergeState =
			options.mergeKind === "merge"
				? {
						kind: "action",
						action: "merge",
						requires: ["LintGate", "Reviewing"],
						observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "LintGate" },
						on: { done: "PostCheck" },
					}
				: {
						kind: "action",
						action: "command",
						confirm: "merged",
						subject: "pullRequest",
						workspace: "coordinator",
						timeoutSeconds: 60,
						requires: ["LintGate", "Reviewing"],
						command: ["ext-cli", "land", "{{pr.ref}}", "{{issue.ref}}"],
						observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "LintGate" },
						on: { done: "PostCheck" },
					};
		const closeState =
			options.closeKind === "closeIssue"
				? {
						kind: "action",
						action: "closeIssue",
						requires: ["PostCheck"],
						on: { done: "Done" },
					}
				: {
						kind: "action",
						action: "command",
						confirm: "issueClosed",
						subject: "mergeCommit",
						workspace: "coordinator",
						timeoutSeconds: 45,
						requires: ["PostCheck"],
						command: ["ext-cli", "close", "{{issue.ref}}", "{{merge.sha}}"],
						on: { done: "Done" },
					};
		return unwrap(
			parseWorkflow({
				ticket: {
					initial: "Coding",
					adopted: { pullRequest: "LintGate", mergeCommit: "PostCheck" },
					states: {
						Coding: {
							kind: "work",
							role: "owner",
							agent: "dispatch-owner",
							brief: "Deliver the ticket.",
							on: { submitted: "Publishing", escalated: "escalate" },
						},
						Publishing: {
							kind: "action",
							action: "publishPr",
							on: { done: "LintGate" },
						},
						LintGate: {
							kind: "check",
							subject: "pullRequest",
							workspace: "coordinator",
							timeoutSeconds: 30,
							command: ["ext-cli", "lint", "{{pr.ref}}", "{{pr.head}}", "{{issue.ref}}"],
							observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "LintGate" },
							on: {
								passed: "Reviewing",
								failed: [{ when: { visits: { state: "LintGate", atLeast: 2 } }, to: "escalate" }, { to: "Coding" }],
								error: "escalate",
							},
						},
						Reviewing: {
							kind: "judge",
							subject: "pullRequest",
							judges: [{ role: "review", agent: "dispatch-reviewer", brief: "Review PR." }],
							observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "LintGate" },
							on: { passed: "PreLandHook", rejected: "Coding", escalated: "escalate" },
						},
						PreLandHook: {
							kind: "action",
							action: "command",
							confirm: "exitZero",
							subject: "pullRequest",
							workspace: "coordinator",
							timeoutSeconds: 20,
							requires: ["LintGate", "Reviewing"],
							command: ["ext-cli", "tag", "{{pr.ref}}"],
							observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "LintGate" },
							on: { done: "Merging" },
						},
						Merging: mergeState,
						PostCheck: {
							kind: "check",
							subject: "mergeCommit",
							workspace: "commit",
							timeoutSeconds: 30,
							command: ["ext-cli", "post", "{{merge.sha}}"],
							on: { passed: "Closing", failed: "escalate", error: "escalate" },
						},
						Closing: closeState,
						Done: { kind: "final" },
					},
				},
				parent: {
					initial: "ParentCheck",
					states: {
						ParentCheck: {
							kind: "check",
							workspace: "coordinator",
							timeoutSeconds: 30,
							command: ["ext-cli", "parent-check", "{{parent.ref}}"],
							on: { passed: "ParentHook", failed: "escalate", error: "escalate" },
						},
						ParentHook: {
							kind: "action",
							action: "command",
							confirm: "exitZero",
							workspace: "coordinator",
							timeoutSeconds: 30,
							requires: ["ParentCheck"],
							command: ["ext-cli", "parent-hook", "{{parent.ref}}"],
							on: { done: "ParentLand" },
						},
						ParentLand: {
							kind: "action",
							action: "command",
							confirm: "parentClosed",
							workspace: "coordinator",
							timeoutSeconds: 60,
							requires: ["ParentCheck"],
							command: ["ext-cli", "parent-land", "{{parent.ref}}"],
							on: { done: "Done" },
						},
						Done: { kind: "final" },
					},
				},
			}),
			"check and command workflow",
		);
	}

	function openPrSnapshot(overrides: Partial<PrSnapshot> = {}): PrSnapshot {
		const body = overrides.body ?? PR_BODY;
		return {
			ref: PR,
			headRepo: REPO,
			headBranch: BRANCH,
			head: HEAD,
			target: TARGET,
			title: PR_TITLE,
			body,
			bodyHash: sha256(body),
			updatedAt: AT,
			state: { kind: "open" },
			closes: [ISSUE],
			mergeable: "yes",
			checks: { kind: "passing", required: [] },
			...overrides,
		};
	}

	function openPrFacts(prOverrides: Partial<PrSnapshot> = {}, issueBody = CONTRACT): Facts {
		return buildFacts({
			issues: [issueSnapshot("open", null, issueBody)],
			repos: [repoSnapshot(BASE)],
			branches: [{ repo: REPO, name: BRANCH, state: { kind: "present", head: prOverrides.head ?? HEAD } }],
			prs: [openPrSnapshot(prOverrides)],
			maintenance: [MAINTAINABLE],
		});
	}

	function conveneAdoptedPr(workflow: Workflow, facts = openPrFacts()): Agenda {
		const created = unwrap(
			createAgenda(
				{ op: "convene", parent: null, tickets: [{ id: TICKET, issue: ISSUE, target: TARGET, dependsOn: [], adoptPr: PR }] },
				workflow,
				facts,
				AT,
				"11111111-2222-4333-8444-555555555555",
			),
			"convene adopted PR",
		);
		created.run = {
			kind: "attached",
			id: "run-1",
			mainAgentId: MAIN_CALLER.agentId,
			mainSessionId: MAIN_CALLER.sessionId,
			pid: 1,
			startedAt: "2026-12-13T00:00:00Z",
		};
		return created;
	}

	test("ticket pullRequest check enqueues interpolated runCheck, settles passed/failed/error, and escalates on visit limit", () => {
		const workflow = checkAndCommandWorkflow();
		const facts = openPrFacts();
		let agenda = conveneAdoptedPr(workflow, facts);

		expect(ticketOf(agenda).state).toBe("LintGate");
		expect(ticketOf(agenda).checkGates.LintGate?.status).toBe("pending");
		const check1 = effectOf(agenda, (item) => item.action.kind === "runCheck");
		expect(check1.action).toMatchObject({
			kind: "runCheck",
			state: "LintGate",
			subject: "pullRequest",
			argv: ["ext-cli", "lint", "RiriAgent/dispatch-lifecycle#99", HEAD, "RiriAgent/dispatch-lifecycle#189"],
			workspace: { kind: "coordinator" },
			timeoutSeconds: 30,
		});
		if (check1.action.kind !== "runCheck") throw new Error("expected runCheck");
		expect(check1.action.stampHash).toMatch(/^[a-f0-9]{64}$/);
		expect(effectPrecondition(agenda, check1, facts)).toBeNull();

		const passAgenda = structuredClone(agenda);
		const passEffect = effectOf(passAgenda, (item) => item.id === check1.id);
		settleCheck(passAgenda, passEffect, { ok: true, value: { exitCode: 0, stdout: "lint ok\n", stderr: "" } }, facts, AT + 1);
		expect(passEffect.state).toEqual({
			kind: "confirmed",
			result: { kind: "checked", outcome: "passed", exitCode: 0, note: "lint ok" },
		});
		expect(ticketOf(passAgenda).checkGates.LintGate).toMatchObject({ status: "passed", exitCode: 0, note: "lint ok" });
		expect(ticketOf(passAgenda).state).toBe("Reviewing");

		const softFailWorkflow = structuredClone(encodeWorkflow(workflow)) as {
			ticket: { states: Record<string, Record<string, unknown>> };
		};
		softFailWorkflow.ticket.states.LintGate!.on = { passed: "Reviewing", failed: "Reviewing", error: "escalate" };
		const softFailAgenda = conveneAdoptedPr(unwrap(parseWorkflow(softFailWorkflow), "soft fail workflow"), facts);
		const softFailEffect = effectOf(softFailAgenda, (item) => item.action.kind === "runCheck");
		settleCheck(softFailAgenda, softFailEffect, { ok: true, value: { exitCode: 1, stdout: "", stderr: "advisory fail" } }, facts, AT + 1);
		expect(ticketOf(softFailAgenda).state).toBe("Reviewing");
		expect(ticketOf(softFailAgenda).checkGates.LintGate).toMatchObject({ status: "failed", exitCode: 1, note: "advisory fail" });

		const errAgenda = structuredClone(agenda);
		const errEffect = effectOf(errAgenda, (item) => item.id === check1.id);
		settleCheck(errAgenda, errEffect, { ok: false, error: { kind: "unavailable", message: "binary missing" } }, facts, AT + 1);
		expect(errEffect.state).toMatchObject({ kind: "failed", error: { kind: "unavailable", message: "binary missing" } });
		expect(ticketOf(errAgenda).state).toBe("Escalated");
		expect(ticketOf(errAgenda).checkGates).toEqual({});
		expect(ticketOf(errAgenda).notes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					author: { kind: "system" },
					kind: "escalation",
					text: "LintGate error: binary missing",
				}),
			]),
		);

		settleCheck(agenda, check1, { ok: true, value: { exitCode: 1, stdout: "", stderr: "missing contract header" } }, facts, AT + 1);
		expect(ticketOf(agenda).state).toBe("Coding");
		expect(ticketOf(agenda).checkGates).toEqual({});
		expect(ticketOf(agenda).notes.at(-1)).toMatchObject({
			author: { kind: "system" },
			kind: "finding",
			text: "LintGate failed (exit 1): missing contract header",
		});

		const rev = ticketOf(agenda).revision;
		agenda = unwrap(
			applyOperation(
				agenda,
				{ op: "submit", ticketId: TICKET, revision: rev, branch: BRANCH, head: HEAD, title: PR_TITLE, body: PR_BODY },
				seat("owner", OWNER_SESSION, rev),
				facts,
				AT + 2,
				null,
			),
			"resubmit after lint failure",
		);
		const publish = effectOf(agenda, (item) => item.action.kind === "publishPr" && item.state.kind === "ready");
		confirmEffect(agenda, publish, { kind: "published", pr: PR }, facts, AT + 3);
		expect(ticketOf(agenda).state).toBe("LintGate");
		expect(ticketOf(agenda).visits.LintGate).toBe(2);

		const check2 = effectOf(agenda, (item) => item.action.kind === "runCheck" && item.state.kind === "ready");
		settleCheck(agenda, check2, { ok: true, value: { exitCode: 2, stdout: "still broken", stderr: "" } }, facts, AT + 4);
		expect(ticketOf(agenda).state).toBe("Escalated");
		expect(ticketOf(agenda).notes.some((item) => item.kind === "finding" && item.text.includes("still broken"))).toBe(true);
	});

	test("PR head/body drift cancels in-flight runCheck and stale or missing checkGates block merge and command(merged)", () => {
		for (const mergeKind of ["merge", "command"] as const) {
			const workflow = checkAndCommandWorkflow({ mergeKind });
			const facts = openPrFacts();
			const agenda = conveneAdoptedPr(workflow, facts);
			const inFlight = effectOf(agenda, (item) => item.action.kind === "runCheck");

			const headDrifted = openPrFacts({ head: DRIFTED_HEAD });
			const bodyDrifted = openPrFacts({ body: `${PR_BODY}\n\nExtra detail` });

			const cancelByHead = structuredClone(agenda);
			const effHead = effectOf(cancelByHead, (item) => item.id === inFlight.id);
			settleCheck(cancelByHead, effHead, { ok: true, value: { exitCode: 0, stdout: "ok", stderr: "" } }, headDrifted, AT + 1);
			expect(effHead.state.kind).toBe("cancelled");
			expect(ticketOf(cancelByHead).checkGates.LintGate?.status).not.toBe("passed");

			const cancelByBody = structuredClone(agenda);
			const effBody = effectOf(cancelByBody, (item) => item.id === inFlight.id);
			settleCheck(cancelByBody, effBody, { ok: true, value: { exitCode: 0, stdout: "ok", stderr: "" } }, bodyDrifted, AT + 1);
			expect(effBody.state.kind).toBe("cancelled");

			settleCheck(agenda, inFlight, { ok: true, value: { exitCode: 0, stdout: "ok", stderr: "" } }, facts, AT + 1);
			expect(ticketOf(agenda).state).toBe("Reviewing");

			const rev = ticketOf(agenda).revision;
			const afterReview = unwrap(
				applyOperation(
					agenda,
					{ op: "verdict", ticketId: TICKET, revision: rev, role: "review", ok: true, note: "LGTM" },
					seat("review", REVIEW_SESSION, rev),
					facts,
					AT + 2,
					null,
				),
				"review pass",
			);
			expect(ticketOf(afterReview).state).toBe("PreLandHook");
			const hook = effectOf(afterReview, (item) => item.action.kind === "runCommand" && item.action.confirm === "exitZero");
			confirmEffect(afterReview, hook, { kind: "command", exitCode: 0, output: "tagged" }, facts, AT + 3);
			expect(ticketOf(afterReview).state).toBe("Merging");
			const mergeEffect = effectOf(
				afterReview,
				(item) => item.action.kind === (mergeKind === "merge" ? "merge" : "runCommand") && item.state.kind === "ready",
			);
			expect(effectPrecondition(afterReview, mergeEffect, facts)).toBeNull();

			const missingGate = structuredClone(afterReview);
			delete ticketOf(missingGate).checkGates.LintGate;
			expect(effectPrecondition(missingGate, mergeEffect, facts)).toContain("Fresh gates");

			const failedGate = structuredClone(afterReview);
			ticketOf(failedGate).checkGates.LintGate!.status = "failed";
			expect(effectPrecondition(failedGate, mergeEffect, facts)).toContain("Fresh gates");

			const oldHeadGate = structuredClone(afterReview);
			const oldStamp = ticketOf(oldHeadGate).checkGates.LintGate!.stamp;
			if (oldStamp.kind !== "pullRequest") throw new Error("expected pullRequest stamp");
			oldStamp.head = DRIFTED_HEAD;
			expect(effectPrecondition(oldHeadGate, mergeEffect, facts)).toContain("Fresh gates");

			const oldContractFacts = openPrFacts({}, DRIFTED_CONTRACT);
			expect(effectPrecondition(afterReview, mergeEffect, oldContractFacts)).toContain("Fresh gates");
		}
	});

	test("normative resolve clears checkGates, operational resolve preserves passing checkGates on unchanged stamp, and entering work clears checkGates", () => {
		const workflow = checkAndCommandWorkflow();
		const facts = openPrFacts();
		const agenda = conveneAdoptedPr(workflow, facts);
		const check = effectOf(agenda, (item) => item.action.kind === "runCheck");
		settleCheck(agenda, check, { ok: true, value: { exitCode: 0, stdout: "clean", stderr: "" } }, facts, AT + 1);
		expect(ticketOf(agenda).state).toBe("Reviewing");
		expect(ticketOf(agenda).checkGates.LintGate?.status).toBe("passed");

		const escalated = unwrap(
			applyOperation(
				agenda,
				{
					op: "escalate",
					ticketId: TICKET,
					revision: ticketOf(agenda).revision,
					kind: "blocked",
					cause: "external",
					reason: "Need ruling",
				},
				seat("review", REVIEW_SESSION, ticketOf(agenda).revision),
				facts,
				AT + 2,
				null,
			),
			"escalate for resolve test",
		);
		expect(ticketOf(escalated).state).toBe("Escalated");
		expect(ticketOf(escalated).checkGates.LintGate?.status).toBe("passed");

		const operational = unwrap(
			applyOperation(
				structuredClone(escalated),
				{
					op: "resolve",
					ticketId: TICKET,
					revision: ticketOf(escalated).revision,
					kind: "operational",
					ruling: "Continue reviewing on the same PR head.",
					to: "Reviewing",
				},
				MAIN_CALLER,
				facts,
				AT + 3,
				null,
			),
			"operational resolve",
		);
		expect(ticketOf(operational).checkGates.LintGate?.status).toBe("passed");

		const normativeFacts = openPrFacts({}, DRIFTED_CONTRACT);
		const normative = unwrap(
			applyOperation(
				structuredClone(escalated),
				{
					op: "resolve",
					ticketId: TICKET,
					revision: ticketOf(escalated).revision,
					kind: "normative",
					ruling: "Contract changed; re-verify PR.",
					to: "Reviewing",
				},
				MAIN_CALLER,
				normativeFacts,
				AT + 3,
				null,
			),
			"normative resolve",
		);
		expect(ticketOf(normative).checkGates).toEqual({});

		const backToWork = unwrap(
			applyOperation(
				structuredClone(escalated),
				{
					op: "resolve",
					ticketId: TICKET,
					revision: ticketOf(escalated).revision,
					kind: "operational",
					ruling: "Send back to Coding.",
					to: "Coding",
				},
				MAIN_CALLER,
				facts,
				AT + 3,
				null,
			),
			"resolve to work",
		);
		expect(ticketOf(backToWork).state).toBe("Coding");
		expect(ticketOf(backToWork).checkGates).toEqual({});
	});

	test("command actions confirm merged, issueClosed (including non-default tree skip), exitZero, and parentClosed with two-hop squash landing enforcement", () => {
		const workflow = checkAndCommandWorkflow({ mergeKind: "command", closeKind: "command" });
		const facts = openPrFacts();
		const agenda = conveneAdoptedPr(workflow, facts);

		const lint = effectOf(agenda, (item) => item.action.kind === "runCheck");
		settleCheck(agenda, lint, { ok: true, value: { exitCode: 0, stdout: "ok", stderr: "" } }, facts, AT + 1);
		const reviewed = unwrap(
			applyOperation(
				agenda,
				{ op: "verdict", ticketId: TICKET, revision: ticketOf(agenda).revision, role: "review", ok: true, note: "LGTM" },
				seat("review", REVIEW_SESSION, ticketOf(agenda).revision),
				facts,
				AT + 2,
				null,
			),
			"review pass",
		);
		const preLand = effectOf(reviewed, (item) => item.action.kind === "runCommand" && item.action.confirm === "exitZero");
		expect(satisfiedResult(reviewed, preLand, facts)).toBeNull();
		confirmEffect(reviewed, preLand, { kind: "command", exitCode: 0, output: "tagged" }, facts, AT + 3);

		expect(ticketOf(reviewed).state).toBe("Merging");
		const mergeCmd = effectOf(reviewed, (item) => item.action.kind === "runCommand" && item.action.confirm === "merged");
		expect(satisfiedResult(reviewed, mergeCmd, facts)).toBeNull();

		const mergedFacts = buildFacts({
			issues: [issueSnapshot("open", null)],
			repos: [repoSnapshot(MERGE)],
			branches: [],
			prs: [openPrSnapshot({ state: { kind: "merged", sha: MERGE, at: MERGED_AT } })],
			maintenance: [MAINTAINABLE],
		});
		mergedFacts.commits.push({ repo: REPO, ancestor: MERGE, descendant: MERGE, result: "contains" });

		const mergedResult = satisfiedResult(reviewed, mergeCmd, mergedFacts);
		expect(mergedResult).toEqual({ kind: "merged", pr: PR, mergeSha: MERGE, at: MERGED_AT });
		confirmEffect(reviewed, mergeCmd, mergedResult!, mergedFacts, AT + 4);
		expect(ticketOf(reviewed).state).toBe("PostCheck");

		const postCheck = effectOf(reviewed, (item) => item.action.kind === "runCheck" && item.action.subject === "mergeCommit");
		expect(postCheck.action).toMatchObject({
			kind: "runCheck",
			subject: "mergeCommit",
			argv: ["ext-cli", "post", MERGE],
			workspace: { kind: "commit", repo: REPO, sha: MERGE, pull: null },
		});
		settleCheck(reviewed, postCheck, { ok: true, value: { exitCode: 0, stdout: "post ok", stderr: "" } }, mergedFacts, AT + 5);
		expect(ticketOf(reviewed).state).toBe("Closing");

		const closeCmd = effectOf(reviewed, (item) => item.action.kind === "runCommand" && item.action.confirm === "issueClosed");
		expect(satisfiedResult(reviewed, closeCmd, mergedFacts)).toBeNull();
		const closedFacts = structuredClone(mergedFacts);
		closedFacts.issues[0]!.state = "closed";
		closedFacts.issues[0]!.lastClose = { id: "close-189", at: CLOSED_AT };
		const closedResult = satisfiedResult(reviewed, closeCmd, closedFacts);
		expect(closedResult).toEqual({ kind: "issueState", issue: ISSUE, open: false });
		confirmEffect(reviewed, closeCmd, closedResult!, closedFacts, AT + 6);
		expect(ticketOf(reviewed).state).toBe("Done");

		const PARENT_ISSUE: IssueRef = { repo: REPO, number: 500 };
		const CHILD_ISSUE: IssueRef = { repo: REPO, number: 501 };
		const CHILD_PR: IssueRef = { repo: REPO, number: 502 };
		const LANDING_PR: IssueRef = { repo: REPO, number: 503 };
		const TREE_BASE = "staging/epic-500";
		const CHILD_MERGE = "a".repeat(40);
		const LANDING_HEAD = "b".repeat(40);
		const LANDING_SQUASH = "c".repeat(40);

		const preLandTreeFacts = buildFacts({
			issues: [
				{
					ref: PARENT_ISSUE,
					body: "Parent 500",
					bodyHash: sha256("Parent 500"),
					updatedAt: AT,
					state: "open",
					lastClose: null,
					lastReopen: null,
					children: [CHILD_ISSUE],
					meerkat: null,
				},
				{
					ref: CHILD_ISSUE,
					body: "Child 501",
					bodyHash: sha256("Child 501"),
					updatedAt: AT,
					state: "open",
					lastClose: null,
					lastReopen: null,
					children: [],
					meerkat: null,
				},
			],
			repos: [
				{
					repo: REPO,
					defaultBranch: "main",
					defaultHead: BASE,
					bases: [
						{
							name: "main",
							state: { kind: "present", head: BASE, isDefault: true, rules: { required: [], strict: true, constraints: [] } },
						},
						{
							name: TREE_BASE,
							state: { kind: "present", head: CHILD_MERGE, isDefault: false, rules: { required: [], strict: false, constraints: [] } },
						},
					],
				},
			],
			prs: [
				{
					ref: CHILD_PR,
					headRepo: REPO,
					headBranch: "feature/501",
					head: HEAD,
					target: { repo: REPO, base: TREE_BASE },
					title: "Child 501",
					body: "Closes #501",
					bodyHash: sha256("Closes #501"),
					updatedAt: AT,
					state: { kind: "merged", sha: CHILD_MERGE, at: MERGED_AT },
					closes: [CHILD_ISSUE],
					mergeable: "unknown",
					checks: { kind: "passing", required: [] },
				},
			],
		});
		preLandTreeFacts.commits.push(
			{ repo: REPO, ancestor: CHILD_MERGE, descendant: CHILD_MERGE, result: "contains" },
			{ repo: REPO, ancestor: CHILD_MERGE, descendant: BASE, result: "notContained" },
		);

		const treeAgenda = unwrap(
			createAgenda(
				{
					op: "convene",
					parent: PARENT_ISSUE,
					tickets: [{ id: "C1", issue: CHILD_ISSUE, target: { repo: REPO, base: TREE_BASE }, dependsOn: [], adoptPr: CHILD_PR }],
				},
				workflow,
				preLandTreeFacts,
				AT,
				"22222222-3333-4444-8555-666666666666",
			),
			"convene non-default tree parent agenda",
		);
		const childPost = effectOf(treeAgenda, (item) => item.ticketId === "C1" && item.action.kind === "runCheck");
		settleCheck(treeAgenda, childPost, { ok: true, value: { exitCode: 0, stdout: "ok", stderr: "" } }, preLandTreeFacts, AT + 1);
		expect(ticketOf(treeAgenda, "C1").state).toBe("Done");
		expect(
			treeAgenda.effects.some(
				(item) => item.ticketId === "C1" && item.action.kind === "runCommand" && item.action.confirm === "issueClosed",
			),
		).toBe(false);
		expect(treeAgenda.closure?.state).toBe("ParentCheck");

		const parentCheck = effectOf(treeAgenda, (item) => item.ticketId === treeAgenda.closure!.id && item.action.kind === "runCheck");
		settleCheck(treeAgenda, parentCheck, { ok: true, value: { exitCode: 0, stdout: "parent ok", stderr: "" } }, preLandTreeFacts, AT + 2);
		expect(treeAgenda.closure?.state).toBe("ParentHook");

		const parentHook = effectOf(
			treeAgenda,
			(item) => item.ticketId === treeAgenda.closure!.id && item.action.kind === "runCommand" && item.action.confirm === "exitZero",
		);
		expect(satisfiedResult(treeAgenda, parentHook, preLandTreeFacts)).toBeNull();
		confirmEffect(treeAgenda, parentHook, { kind: "command", exitCode: 0, output: "hook ok" }, preLandTreeFacts, AT + 3);
		expect(treeAgenda.closure?.state).toBe("ParentLand");

		const parentLand = effectOf(
			treeAgenda,
			(item) => item.ticketId === treeAgenda.closure!.id && item.action.kind === "runCommand" && item.action.confirm === "parentClosed",
		);
		expect(effectPrecondition(treeAgenda, parentLand, preLandTreeFacts)).toBeNull();

		const closedButUnlandedFacts = structuredClone(preLandTreeFacts);
		closedButUnlandedFacts.issues[0]!.state = "closed";
		closedButUnlandedFacts.issues[0]!.lastClose = { id: "close-500", at: CLOSED_AT };
		closedButUnlandedFacts.issues[1]!.state = "closed";
		closedButUnlandedFacts.issues[1]!.lastClose = { id: "close-501", at: CLOSED_AT };
		expect(satisfiedResult(treeAgenda, parentLand, closedButUnlandedFacts)).toBeNull();

		const squashLandedFacts = structuredClone(closedButUnlandedFacts);
		squashLandedFacts.repos[0]!.defaultHead = LANDING_SQUASH;
		squashLandedFacts.repos[0]!.bases[0] = {
			name: "main",
			state: { kind: "present", head: LANDING_SQUASH, isDefault: true, rules: { required: [], strict: true, constraints: [] } },
		};
		squashLandedFacts.prs.push({
			ref: LANDING_PR,
			headRepo: REPO,
			headBranch: TREE_BASE,
			head: LANDING_HEAD,
			target: { repo: REPO, base: "main" },
			title: "Land epic 500",
			body: "Closes #500",
			bodyHash: sha256("Closes #500"),
			updatedAt: AT + 5,
			state: { kind: "merged", sha: LANDING_SQUASH, at: MERGED_AT + 100 },
			closes: [PARENT_ISSUE],
			mergeable: "unknown",
			checks: { kind: "passing", required: [] },
		});
		squashLandedFacts.commits.push(
			{ repo: REPO, ancestor: CHILD_MERGE, descendant: LANDING_SQUASH, result: "notContained" },
			{ repo: REPO, ancestor: CHILD_MERGE, descendant: LANDING_HEAD, result: "contains" },
			{ repo: REPO, ancestor: LANDING_SQUASH, descendant: LANDING_SQUASH, result: "contains" },
		);

		const parentClosedResult = satisfiedResult(treeAgenda, parentLand, squashLandedFacts);
		expect(parentClosedResult).toEqual({ kind: "issueState", issue: PARENT_ISSUE, open: false });
		confirmEffect(treeAgenda, parentLand, parentClosedResult!, squashLandedFacts, AT + 6);
		expect(treeAgenda.closure?.state).toBe("Done");
	});

	test("REPLAYABLE marks runCheck replayable and runCommand non-replayable, and failEffect marks executing runCommand uncertain", () => {
		expect(REPLAYABLE.runCheck).toBe(true);
		expect(REPLAYABLE.runCommand).toBe(false);

		const workflow = checkAndCommandWorkflow();
		const facts = openPrFacts();
		const agenda = conveneAdoptedPr(workflow, facts);
		const checkEffect = effectOf(agenda, (item) => item.action.kind === "runCheck");
		checkEffect.attempt = 1;
		checkEffect.state = { kind: "executing", startedAt: AT + 1 };
		if (REPLAYABLE[checkEffect.action.kind]) checkEffect.state = { kind: "ready" };
		expect(checkEffect.state).toEqual({ kind: "ready" });

		settleCheck(agenda, checkEffect, { ok: true, value: { exitCode: 0, stdout: "ok", stderr: "" } }, facts, AT + 2);
		const reviewed = unwrap(
			applyOperation(
				agenda,
				{ op: "verdict", ticketId: TICKET, revision: ticketOf(agenda).revision, role: "review", ok: true, note: "ok" },
				seat("review", REVIEW_SESSION, ticketOf(agenda).revision),
				facts,
				AT + 3,
				null,
			),
			"review pass",
		);
		const cmdEffect = effectOf(reviewed, (item) => item.action.kind === "runCommand");
		cmdEffect.attempt = 1;
		cmdEffect.state = { kind: "executing", startedAt: AT + 4 };
		expect(REPLAYABLE[cmdEffect.action.kind]).toBe(false);
		failEffect(reviewed, cmdEffect, { kind: "uncertainOutcome", message: "Executing intent has no source-confirmed result" }, true, AT + 5);
		expect(effectOf(reviewed, (item) => item.id === cmdEffect.id).state.kind).toBe("uncertain");
		expect(ticketOf(reviewed).state).toBe("Escalated");
	});

	test("parseAgenda validates ticket.checkGates and closure.checkGates against the frozen workflow and defaults missing legacy checkGates to {}", () => {
		const workflow = checkAndCommandWorkflow();
		const facts = openPrFacts();
		const agenda = conveneAdoptedPr(workflow, facts);
		const encoded = encodeAgenda(agenda) as Record<string, unknown>;
		const tickets = encoded.tickets as Record<string, unknown>[];

		const legacyTicket = structuredClone(encoded) as { tickets: Record<string, unknown>[] };
		delete legacyTicket.tickets[0]!.checkGates;
		const parsedLegacy = parseAgenda(legacyTicket);
		expect(parsedLegacy.ok).toBe(true);
		if (parsedLegacy.ok) expect(parsedLegacy.value.tickets[0]!.checkGates).toEqual({});

		const validStamp = ticketOf(agenda).checkGates.LintGate!.stamp;
		const unknownTicketGate = structuredClone(encoded) as { tickets: Record<string, unknown>[] };
		unknownTicketGate.tickets[0]!.checkGates = {
			NonExistentCheck: { stamp: validStamp, status: "passed", exitCode: 0, note: "" },
		};
		expect(parseAgenda(unknownTicketGate)).toMatchObject({ ok: false });

		const wrongSubjectTicketGate = structuredClone(encoded) as { tickets: Record<string, unknown>[] };
		wrongSubjectTicketGate.tickets[0]!.checkGates = {
			PostCheck: { stamp: validStamp, status: "passed", exitCode: 0, note: "" },
		};
		expect(parseAgenda(wrongSubjectTicketGate)).toMatchObject({ ok: false });

		const judgeAsCheckGate = structuredClone(encoded) as { tickets: Record<string, unknown>[] };
		judgeAsCheckGate.tickets[0]!.checkGates = {
			Reviewing: { stamp: validStamp, status: "passed", exitCode: 0, note: "" },
		};
		expect(parseAgenda(judgeAsCheckGate)).toMatchObject({ ok: false });

		const parentStamp = {
			kind: "parent",
			parent: ISSUE,
			bodyHash: sha256(CONTRACT),
			children: [],
			targets: [],
			rulingsHash: sha256("[]"),
		};
		const legacyClosure = structuredClone(encoded);
		legacyClosure.parent = ISSUE;
		legacyClosure.closure = {
			id: `${agenda.id}/closure/1`,
			revision: 1,
			state: "ParentCheck",
			stamp: parentStamp,
			visits: { ParentCheck: 1 },
			gates: {},
			rulings: [],
			notes: [],
		};
		const parsedLegacyClosure = parseAgenda(legacyClosure);
		expect(parsedLegacyClosure.ok).toBe(true);
		if (parsedLegacyClosure.ok) expect(parsedLegacyClosure.value.closure?.checkGates).toEqual({});

		const badClosureGate = structuredClone(legacyClosure);
		(badClosureGate.closure as Record<string, unknown>).checkGates = {
			UnknownParentCheck: { stamp: parentStamp, status: "passed", exitCode: 0, note: "" },
		};
		expect(parseAgenda(badClosureGate)).toMatchObject({ ok: false });

		const validClosureGate = structuredClone(legacyClosure);
		(validClosureGate.closure as Record<string, unknown>).checkGates = {
			ParentCheck: { stamp: parentStamp, status: "passed", exitCode: 0, note: "ok" },
		};
		expect(parseAgenda(validClosureGate).ok).toBe(true);
		expect(tickets.length).toBe(1);
	});
});
