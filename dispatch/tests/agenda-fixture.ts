import { createHash } from "node:crypto";
import type { AgendaIssue } from "../src/domain/dag.ts";
import { bodyHash, contains } from "../src/domain/identity.ts";
import type { Facts, IssueRef, PortError, Result, Workflow } from "../src/domain/model.ts";
import { parseWorkflow } from "../src/domain/workflow.ts";
import type { GitHubPort } from "../src/ports/contracts.ts";
import type { AgendaReader } from "../src/runtime/driver.ts";

export const REPO = { owner: "acme", name: "dispatch" };
export const BASE = "f".repeat(40);

const parsed = parseWorkflow({
	ticket: {
		initial: "Coding",
		adopted: { pullRequest: "Merging", mergeCommit: "Closing" },
		states: {
			Coding: {
				kind: "work",
				role: "owner",
				agent: "dispatch-owner",
				brief: "Deliver the issue contract.",
				on: { submitted: "Publishing", escalated: "escalate" },
			},
			Publishing: { kind: "action", action: "publishPr", on: { done: "Merging" } },
			Merging: { kind: "action", action: "merge", on: { done: "Closing" } },
			Closing: { kind: "action", action: "closeIssue", on: { done: "Done" } },
			Done: { kind: "final" },
		},
	},
	parent: {
		initial: "Closing",
		states: { Closing: { kind: "action", action: "closeParent", on: { done: "Done" } }, Done: { kind: "final" } },
	},
});
if (!parsed.ok) throw new Error(parsed.error.reason);
export const DELIVERY_WORKFLOW: Workflow = parsed.value;

export type IssueSpec = { readonly number: number; readonly body: string; readonly children?: readonly number[] };

export function ref(number: number): IssueRef {
	return { repo: REPO, number };
}

export function shaOf(text: string): string {
	return createHash("sha1").update(text).digest("hex");
}

export function agendaFacts(issues: readonly IssueSpec[]): Facts {
	return {
		viewer: "dispatch-bot",
		prs: [],
		links: [],
		maintenance: [],
		commits: [],
		checkAttempts: [],
		createdIssues: [],
		issues: issues.map((issue) => ({
			ref: ref(issue.number),
			body: issue.body,
			bodyHash: bodyHash(issue.body),
			updatedAt: 1,
			state: "open" as const,
			lastClose: null,
			lastReopen: null,
			children: (issue.children ?? []).map(ref),
			meerkat: null,
		})),
		repos: [
			{
				repo: REPO,
				defaultBranch: "main",
				defaultHead: BASE,
				bases: [
					{
						name: "main",
						state: { kind: "present", head: BASE, isDefault: true, rules: { required: [], strict: false, constraints: [] } },
					},
				],
			},
		],
		branches: [],
	};
}

export function setBody(source: Facts, number: number, body: string): void {
	const issue = source.issues.find((item) => item.ref.number === number);
	if (!issue) throw new Error(`no issue #${number}`);
	issue.body = body;
	issue.bodyHash = bodyHash(body);
}

export function pushBranch(source: Facts, name: string, head: string): void {
	source.branches = [...source.branches.filter((branch) => branch.name !== name), { repo: REPO, name, state: { kind: "present", head } }];
}

export function submission(ticketId: string, issue: number): { branch: string; head: string; title: string; body: string } {
	return { branch: `dispatch/${ticketId}`, head: shaOf(ticketId), title: `Deliver ${ticketId}`, body: `Closes acme/dispatch#${issue}` };
}

function refused(): never {
	throw new Error("The agenda fixture serves issues, pull requests, merges and closes only");
}

function ok<T>(value: T): Result<T, PortError> {
	return { ok: true, value };
}

export function agendaGitHub(source: Facts): GitHubPort {
	let serial = 0;
	return {
		facts: async () => ok(structuredClone(source)),
		contains: async (repo, ancestor, descendant) => ok(contains(source, repo, ancestor, descendant) ? "contains" : "notContained"),
		openPrsByHead: async () => ok([]),
		createPr: async (input) => {
			const number = 100 + ++serial;
			const closes = /#(\d+)/.exec(input.body);
			source.prs.push({
				ref: { repo: input.target.repo, number },
				headRepo: input.headRepo,
				headBranch: input.branch,
				head: input.head,
				target: input.target,
				title: input.title,
				body: input.body,
				bodyHash: bodyHash(input.body),
				updatedAt: Date.now(),
				state: { kind: "open" },
				closes: closes ? [ref(Number(closes[1]))] : [],
				mergeable: "yes",
				checks: { kind: "passing", required: [] },
			});
			source.maintenance.push({
				pr: { repo: input.target.repo, number },
				result: {
					kind: "maintainable",
					basis: {
						headRepo: input.headRepo,
						headBranch: input.branch,
						viewerPermission: "ADMIN",
						author: source.viewer,
						maintainerCanModify: true,
						authorization: { kind: "actorIsAuthor", actor: source.viewer },
					},
				},
			});
			return ok({ repo: input.target.repo, number });
		},
		editPr: refused,
		mergePr: async (pr, head) => {
			const snapshot = source.prs.find((item) => item.ref.number === pr.number);
			const base = source.repos[0]!.bases[0]!;
			if (!snapshot || snapshot.head !== head || base.state.kind !== "present")
				return { ok: false, error: { kind: "precondition", message: "the pull request head moved" } };
			const merged = shaOf(`merge ${pr.number}`);
			const tip = base.state.head;
			const ancestors = [tip, ...source.commits.filter((item) => item.descendant === tip).map((item) => item.ancestor)];
			for (const ancestor of ancestors) source.commits.push({ repo: REPO, ancestor, descendant: merged, result: "contains" });
			snapshot.state = { kind: "merged", sha: merged, at: Date.now() };
			base.state.head = merged;
			source.repos[0]!.defaultHead = merged;
			return ok(null);
		},
		setIssueOpen: async (issue, open) => {
			const snapshot = source.issues.find((item) => item.ref.number === issue.number);
			if (!snapshot) return { ok: false, error: { kind: "precondition", message: `no issue #${issue.number}` } };
			snapshot.state = open ? "open" : "closed";
			if (!open) snapshot.lastClose = { id: `close-${issue.number}`, at: Date.now() };
			return ok(null);
		},
		branchHead: refused,
		issue: refused,
		pr: refused,
		issuesCreatedSince: refused,
		checkAttempt: refused,
		createIssue: refused,
		addSubIssue: refused,
		editIssueBody: refused,
		rerunCheck: refused,
		comment: refused,
		setProjectField: refused,
	};
}

export function agendaReader(source: Facts): AgendaReader {
	return async (issue) => {
		const root = source.issues.find((item) => item.ref.number === issue.number);
		if (!root) return { ok: false, error: `no issue #${issue.number}` };
		const children: AgendaIssue[] = source.issues
			.filter((item) => root.children.some((child) => child.number === item.ref.number))
			.map((item) => ({ ref: item.ref, body: item.body, state: item.state }));
		return {
			ok: true,
			value: { parent: root.ref, children, outside: [], defaultBranches: new Map([["acme/dispatch", "main"]]) },
		};
	};
}
