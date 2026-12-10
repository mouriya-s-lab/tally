import { createHash } from "node:crypto";
import { applyOperation, confirmEffect, createAgenda, satisfiedResult } from "../src/domain/engine.ts";
import type {
	Agenda,
	Caller,
	Effect,
	Facts,
	GhcGateFacts,
	IssueRef,
	PrSnapshot,
	Repo,
	Result,
	Role,
	Target,
	Ticket,
	Workflow,
} from "../src/domain/model.ts";
import type { WorkflowPreset } from "../src/domain/profile.ts";
import { loadWorkflow } from "../src/ports/workflow.ts";

export const REPO: Repo = { owner: "RiriAgent", name: "dispatch-presets" };
export const ISSUE: IssueRef = { repo: REPO, number: 41 };
export const PR: IssueRef = { repo: REPO, number: 42 };
export const TARGET: Target = { repo: REPO, base: "main" };
export const TICKET = "T1";
export const HEAD = "1".repeat(40);
export const MERGE = "3".repeat(40);
export const AT = 1_000;
const BRANCH = "feature/41";
const CONTRACT = "Deliver the preset regression.\n";
const PR_TITLE = "Preset regression";
const PR_BODY = "Closes #41";
const BASE = "4".repeat(40);

export function unwrap<T, E>(result: Result<T, E>, label: string): T {
	if (!result.ok) throw new Error(`${label} failed: ${JSON.stringify(result.error)}`);
	return result.value;
}
export async function preset(name: WorkflowPreset): Promise<Workflow> {
	return unwrap(await loadWorkflow({ kind: "preset", preset: name }), name);
}
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export const ticketOf = (state: Agenda): Ticket => state.tickets.find((item) => item.id === TICKET)!;

export function facts(input: {
	pr?: PrSnapshot["state"];
	issue?: "open" | "closed";
	baseHead?: string;
	ghc?: GhcGateFacts["result"];
}): Facts {
	return {
		viewer: "RiriAgent",
		issues: [
			{
				ref: ISSUE,
				body: CONTRACT,
				bodyHash: sha256(CONTRACT),
				updatedAt: 1_000,
				state: input.issue ?? "open",
				lastClose: input.issue === "closed" ? { id: "close-1", at: 4_000 } : null,
				lastReopen: null,
				children: [],
				meerkat: null,
			},
		],
		prs: input.pr
			? [
					{
						ref: PR,
						headRepo: REPO,
						headBranch: BRANCH,
						head: HEAD,
						target: TARGET,
						title: PR_TITLE,
						body: PR_BODY,
						bodyHash: sha256(PR_BODY),
						updatedAt: 2_000,
						state: input.pr,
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
				defaultHead: input.baseHead ?? BASE,
				bases: [
					{
						name: "main",
						state: {
							kind: "present",
							head: input.baseHead ?? BASE,
							isDefault: true,
							rules: { required: [], strict: true, constraints: [] },
						},
					},
				],
			},
		],
		branches: [{ repo: REPO, name: BRANCH, state: { kind: "present", head: HEAD } }],
		maintenance: [
			{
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
			},
		],
		commits: [],
		checkAttempts: [],
		createdIssues: [],
		...(input.ghc ? { ghc: [{ pr: PR, head: HEAD, result: input.ghc }] } : {}),
	};
}
export const OPEN = facts({ pr: { kind: "open" } });

export function convene(workflow: Workflow): Agenda {
	return unwrap(
		createAgenda(
			{ op: "convene", parent: null, tickets: [{ id: TICKET, issue: ISSUE, target: TARGET, dependsOn: [], adoptPr: null }] },
			workflow,
			facts({}),
			AT,
			"agenda-1",
		),
		"convene",
	);
}
export function confirm(agenda: Agenda, kind: Effect["action"]["kind"], source: Facts): void {
	const effect = agenda.effects.find((item) => item.action.kind === kind && item.state.kind === "ready");
	if (!effect) throw new Error(`no ready ${kind} effect`);
	const result = satisfiedResult(agenda, effect, source);
	if (!result) throw new Error(`${kind} was not source-confirmed`);
	confirmEffect(agenda, effect, result, source, AT);
}
export function submitAndPublish(agenda: Agenda, role: Role): Agenda {
	const revision = ticketOf(agenda).revision;
	const caller: Extract<Caller, { kind: "seat" }> = {
		kind: "seat",
		agentId: `${role}-agent`,
		sessionId: `${role}-session`,
		sessionFile: `/tmp/dispatch/${role}.json`,
		ticketId: TICKET,
		role,
		revision,
	};
	const submitted = unwrap(
		applyOperation(
			agenda,
			{ op: "submit", ticketId: TICKET, revision, branch: BRANCH, head: HEAD, title: PR_TITLE, body: PR_BODY },
			caller,
			facts({}),
			AT,
			null,
		),
		`${role} submit`,
	);
	confirm(submitted, "publishPr", OPEN);
	return submitted;
}
