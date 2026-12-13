import { formatMarker } from "../meerkat/markers.ts";
import { settlement } from "../meerkat/settlement.ts";
import {
	bodyHash,
	canonical,
	contains,
	digest,
	exactClosingBody,
	nextId,
	refKey,
	repoKey,
	sameRef,
	sameRepo,
	sameTarget,
	targetHead,
} from "./identity.ts";
import { contractRiskTier } from "./meta.ts";
import {
	type Action,
	type Agenda,
	type Caller,
	type ClosureGate,
	type CommandWorkspace,
	type ConveneInput,
	type DeepReadonly,
	type DomainError,
	draftAgenda,
	type Effect,
	type EffectAction,
	type EffectResult,
	type Entry,
	type EscalationCause,
	type Facts,
	type IssueRef,
	type MeerkatAsk,
	type MeerkatContext,
	type MergeCommitStamp,
	type NoteAuthor,
	type ParentStamp,
	type PortError,
	type PortInput,
	type PrSnapshot,
	type PullRequestStamp,
	type ReadonlyAgenda,
	type Repo,
	type Result,
	type Role,
	type RulingKind,
	type Suspension,
	type Target,
	type Ticket,
	type Tier,
	type WorkerStarted,
	type Workflow,
} from "./model.ts";
import { validateTopology } from "./parse.ts";
import {
	ASKING,
	type Branch,
	type CommandSubject,
	type CommandWorkspaceKind,
	type Condition,
	ESCALATE,
	ESCALATED,
	interpolateCommand,
	type Judge,
	type Observe,
	openVerdicts,
	type ParentState,
	pendingRoles,
	REPLACED,
	routeTarget,
	type SeatOptions,
	SUSPENDED_ON_GRAPH,
	stagePassed,
	type TicketAction,
	type TicketState,
	UNIMPLEMENTED,
} from "./workflow.ts";

const SYSTEM: NoteAuthor = { kind: "system" },
	MAIN: NoteAuthor = { kind: "main" };
const HOPS = 64;
type NoteKind = Ticket["notes"][number]["kind"];
type Holds = (condition: DeepReadonly<Condition>) => boolean;
type ReadonlyTicket = DeepReadonly<Ticket>;
function reject(kind: DomainError["kind"], message: string): { ok: false; error: DomainError } {
	return { ok: false, error: { kind, message } };
}
function note(ticket: Ticket, author: NoteAuthor, kind: NoteKind, text: string, at: number): void {
	ticket.notes.push({ at, author, kind, text });
}
function approvals<Gate extends { verdicts: readonly { status: string }[] }>(gates: Record<string, Gate>): Record<string, Gate> {
	return Object.fromEntries(Object.entries(gates).filter(([, gate]) => gate.verdicts.every((verdict) => verdict.status === "passed")));
}
function checkApprovals<Gate extends { status: string }>(gates: Record<string, Gate>): Record<string, Gate> {
	return Object.fromEntries(Object.entries(gates).filter(([, gate]) => gate.status === "passed"));
}
function escalateTicket(ticket: Ticket, text: string, at: number, kind: NoteKind): void {
	ticket.revision++;
	ticket.gates = approvals(ticket.gates);
	ticket.checkGates = checkApprovals(ticket.checkGates);
	ticket.state = ESCALATED;
	ticket.ask = null;
	note(ticket, SYSTEM, kind, text, at);
}
function escalateClosure(closure: ClosureGate, text: string): void {
	closure.revision++;
	closure.gates = approvals(closure.gates);
	closure.checkGates = checkApprovals(closure.checkGates);
	closure.state = ESCALATED;
	closure.notes.push(text);
}
export function enqueue(state: Agenda, ticketId: string, action: EffectAction, origin: Effect["origin"]): Effect {
	const effect: Effect = { id: nextId(state, "effect"), ticketId, action, origin, attempt: 0, state: { kind: "ready" } };
	state.effects.push(effect);
	return effect;
}

export function ticketDefinition(workflow: DeepReadonly<Workflow>, ticket: ReadonlyTicket): DeepReadonly<TicketState> | null {
	return ticket.state === ESCALATED ||
		ticket.state === ASKING ||
		ticket.state === REPLACED ||
		ticket.state === UNIMPLEMENTED ||
		ticket.state === SUSPENDED_ON_GRAPH
		? null
		: (workflow.ticket.states[ticket.state] ?? null);
}
export function parentDefinition(workflow: DeepReadonly<Workflow>, closure: DeepReadonly<ClosureGate>): DeepReadonly<ParentState> | null {
	return closure.state === ESCALATED ? null : (workflow.parent.states[closure.state] ?? null);
}
export function delivered(state: ReadonlyAgenda, ticket: ReadonlyTicket): boolean {
	return ticket.state === REPLACED || ticketDefinition(state.workflow, ticket)?.kind === "final";
}
export function dependenciesDone(state: ReadonlyAgenda, ticket: ReadonlyTicket): boolean {
	return ticket.dependsOn.every((id) => {
		const dependency = state.tickets.find((item) => item.id === id);
		return dependency !== undefined && delivered(state, dependency);
	});
}
function repoSnapshot(facts: Facts, repo: Repo) {
	return facts.repos.find((item) => sameRepo(item.repo, repo));
}
function targetIsDefault(facts: Facts, target: Target): boolean {
	const repo = repoSnapshot(facts, target.repo);
	const base = repo?.bases.find((item) => item.name === target.base);
	return base?.state.kind === "present" ? base.state.isDefault : repo?.defaultBranch === target.base;
}
function matchesIssueClosing(pr: PrSnapshot, issue: IssueRef, target: Target, facts: Facts): boolean {
	if (!exactClosingBody(pr.body, issue, pr.ref.repo)) return false;
	if (!targetIsDefault(facts, target)) return true;
	return pr.closes.length === 1 && sameRef(pr.closes[0]!, issue);
}
function hasNonDefaultTreeTarget(state: ReadonlyAgenda, facts: Facts): boolean {
	return state.parent !== null && state.tickets.some((ticket) => !targetIsDefault(facts, ticket.target));
}
export function defaultBranchLanded(facts: Facts, target: Target, mergeSha: string): boolean {
	const repoSnap = repoSnapshot(facts, target.repo);
	if (!repoSnap) return false;
	if (target.base === repoSnap.defaultBranch) return contains(facts, target.repo, mergeSha, repoSnap.defaultHead);
	if (contains(facts, target.repo, mergeSha, repoSnap.defaultHead)) return true;
	return facts.prs.some(
		(landingPr) =>
			sameRepo(landingPr.headRepo, target.repo) &&
			landingPr.headBranch === target.base &&
			sameRepo(landingPr.target.repo, target.repo) &&
			landingPr.target.base === repoSnap.defaultBranch &&
			landingPr.state.kind === "merged" &&
			contains(facts, target.repo, mergeSha, landingPr.head) &&
			contains(facts, target.repo, landingPr.state.sha, repoSnap.defaultHead),
	);
}
function unlandedChildrenProblem(state: ReadonlyAgenda, facts: Facts): string | null {
	for (const ticket of state.tickets) {
		if (ticket.state === UNIMPLEMENTED || ticket.state === REPLACED) continue;
		if (ticket.terminal?.kind === "merged") {
			const snap = repoSnapshot(facts, ticket.target.repo);
			if (!snap)
				return `ticket ${ticket.id} in ${repoKey(ticket.target.repo)} cannot be verified on default branch because the repository is unavailable`;
			if (!defaultBranchLanded(facts, ticket.target, ticket.terminal.mergeSha))
				return `ticket ${ticket.id} merged to ${ticket.target.base} in ${repoKey(ticket.target.repo)} has not landed on default branch ${snap.defaultBranch}`;
		}
	}
	for (const ticket of state.tickets) {
		if (ticket.state === UNIMPLEMENTED || ticket.state === REPLACED) continue;
		const issue = facts.issues.find((item) => sameRef(item.ref, ticket.issue));
		if (issue?.state !== "closed") return `child issue ${refKey(ticket.issue)} is still open`;
	}
	return null;
}
function sourcePr(ticket: ReadonlyTicket, facts: Facts): PrSnapshot | undefined {
	return ticket.pr?.ref ? facts.prs.find((pr) => sameRef(pr.ref, ticket.pr!.ref!)) : undefined;
}
function ticketHolds(ticket: ReadonlyTicket, facts: Facts): Holds {
	const holds: Holds = (condition) => {
		switch (condition.kind) {
			case "checks":
				return sourcePr(ticket, facts)?.checks.kind === condition.is;
			case "mergeable":
				return sourcePr(ticket, facts)?.mergeable === condition.is;
			case "visits":
				return (ticket.visits[condition.state] ?? 0) >= condition.atLeast;
			case "tier":
				return contractRiskTier(ticket.contract.body) === condition.is;
			case "all":
				return condition.of.every(holds);
			case "any":
				return condition.of.some(holds);
			case "not":
				return !holds(condition.of);
		}
	};
	return holds;
}
function parentHolds(closure: DeepReadonly<ClosureGate>): Holds {
	const holds: Holds = (condition) => {
		switch (condition.kind) {
			case "checks":
			case "mergeable":
			case "tier":
				return false;
			case "visits":
				return (closure.visits[condition.state] ?? 0) >= condition.atLeast;
			case "all":
				return condition.of.every(holds);
			case "any":
				return condition.of.some(holds);
			case "not":
				return !holds(condition.of);
		}
	};
	return holds;
}
function decide(decision: DeepReadonly<{ branches: Branch[]; otherwise: string | null }>, holds: Holds): string | null {
	return decision.branches.find((branch) => holds(branch.when))?.to ?? decision.otherwise;
}

function contractIssue(ticket: ReadonlyTicket, facts: Facts) {
	const issue = facts.issues.find((issue) => sameRef(issue.ref, ticket.issue));
	return issue && issue.bodyHash === ticket.contract.bodyHash ? issue : null;
}
export function pullRequestStamp(ticket: ReadonlyTicket, facts: Facts): PullRequestStamp | null {
	const issue = contractIssue(ticket, facts),
		pr = sourcePr(ticket, facts);
	if (
		!issue ||
		!pr ||
		pr.state.kind !== "open" ||
		pr.head !== ticket.pr?.head ||
		!sameTarget(pr.target, ticket.target) ||
		!matchesIssueClosing(pr, ticket.issue, ticket.target, facts)
	)
		return null;
	return {
		kind: "pullRequest",
		pr: pr.ref,
		head: pr.head,
		target: pr.target,
		bodyHash: issue.bodyHash,
		prBodyHash: pr.bodyHash,
		contractRevision: ticket.contract.revision,
		rulingsHash: digest(ticket.rulings),
	};
}
export function mergeCommitStamp(ticket: ReadonlyTicket, facts: Facts): MergeCommitStamp | null {
	const issue = contractIssue(ticket, facts),
		terminal = ticket.terminal,
		head = targetHead(facts, ticket.target);
	if (!issue || terminal?.kind !== "merged" || !head || !contains(facts, ticket.target.repo, terminal.mergeSha, head)) return null;
	const pr = facts.prs.find((pr) => sameRef(pr.ref, terminal.pr));
	if (pr?.state.kind !== "merged" || pr.state.sha !== terminal.mergeSha || !sameTarget(pr.target, ticket.target)) return null;
	return {
		kind: "mergeCommit",
		issue: ticket.issue,
		bodyHash: issue.bodyHash,
		contractRevision: ticket.contract.revision,
		terminal,
		target: ticket.target,
		commit: terminal.mergeSha,
		rulingsHash: digest(ticket.rulings),
	};
}
function parentStamp(state: ReadonlyAgenda, facts: Facts): ParentStamp | null {
	if (!state.parent || state.tickets.some((ticket) => !delivered(state, ticket) || !ticket.terminal)) return null;
	const parent = facts.issues.find((issue) => sameRef(issue.ref, state.parent!));
	if (!parent || parent.children.some((child) => !state.tickets.some((ticket) => sameRef(ticket.issue, child)))) return null;
	const allowOpen = hasNonDefaultTreeTarget(state, facts);
	const targets: Ticket["target"][] = [];
	const children: { id: string; issue: Ticket["issue"]; terminal: NonNullable<Ticket["terminal"]> }[] = [];
	for (const ticket of state.tickets) {
		const issue = facts.issues.find((issue) => sameRef(issue.ref, ticket.issue));
		if (!issue || issue.bodyHash !== ticket.contract.bodyHash || !ticket.terminal) return null;
		if (!allowOpen && issue.state !== "closed") return null;
		const head = targetHead(facts, ticket.target);
		if (ticket.terminal.kind === "merged") {
			const inTarget = head !== null && contains(facts, ticket.target.repo, ticket.terminal.mergeSha, head);
			const landed = !targetIsDefault(facts, ticket.target) && defaultBranchLanded(facts, ticket.target, ticket.terminal.mergeSha);
			if (!inTarget && !landed) return null;
		} else if (head === null && targetIsDefault(facts, ticket.target)) {
			return null;
		}
		if (!targets.some((item) => sameTarget(item, ticket.target))) targets.push(ticket.target);
		children.push({ id: ticket.id, issue: ticket.issue, terminal: ticket.terminal });
	}
	return {
		kind: "parent",
		parent: state.parent,
		bodyHash: parent.bodyHash,
		children,
		targets,
		rulingsHash: digest(state.closure?.rulings ?? []),
	};
}
function mergeReady(ticket: ReadonlyTicket, pr: PrSnapshot, facts: Facts): boolean {
	const base = facts.repos.find((item) => sameRepo(item.repo, ticket.target.repo))?.bases.find((item) => item.name === ticket.target.base);
	return pr.state.kind === "open" && pr.mergeable === "yes" && pr.checks.kind === "passing" && base?.state.kind === "present";
}

function approved(
	roster: DeepReadonly<TicketState | ParentState> | undefined,
	gate: DeepReadonly<{ stamp: unknown; verdicts: Ticket["gates"][string]["verdicts"] }> | undefined,
	stamp: unknown,
): boolean {
	return (
		roster?.kind === "judge" &&
		gate !== undefined &&
		canonical(gate.stamp) === canonical(stamp) &&
		stagePassed(roster.judges, gate.verdicts)
	);
}
function checkApproved(
	definition: DeepReadonly<TicketState | ParentState> | undefined,
	gate: DeepReadonly<{ stamp: unknown; status: "pending" | "passed" | "failed" }> | undefined,
	stamp: unknown,
): boolean {
	return definition?.kind === "check" && gate !== undefined && gate.status === "passed" && canonical(gate.stamp) === canonical(stamp);
}
function gateApproved(
	definition: DeepReadonly<TicketState | ParentState> | undefined,
	judgeGate: DeepReadonly<{ stamp: unknown; verdicts: Ticket["gates"][string]["verdicts"] }> | undefined,
	checkGate: DeepReadonly<{ stamp: unknown; status: "pending" | "passed" | "failed" }> | undefined,
	stamp: unknown,
): boolean {
	if (definition?.kind === "judge") return approved(definition, judgeGate, stamp);
	if (definition?.kind === "check") return checkApproved(definition, checkGate, stamp);
	return false;
}
function mergeProblem(state: ReadonlyAgenda, ticket: ReadonlyTicket, facts: Facts, requires: readonly string[]): string | null {
	const stamp = pullRequestStamp(ticket, facts);
	if (!stamp) return "the pull request is not an open PR that closes exactly this issue at its target";
	for (const name of requires)
		if (!gateApproved(state.workflow.ticket.states[name], ticket.gates[name], ticket.checkGates[name], stamp))
			return `${name} has not approved the current pull request`;
	for (const [name, gate] of Object.entries(ticket.gates))
		if (gate.stamp.kind === "pullRequest" && !approved(state.workflow.ticket.states[name], gate, stamp))
			return `${name} approved a different pull request fingerprint`;
	for (const [name, gate] of Object.entries(ticket.checkGates))
		if (gate.stamp.kind === "pullRequest" && !checkApproved(state.workflow.ticket.states[name], gate, stamp))
			return `${name} did not pass the current pull request fingerprint`;
	return null;
}
function mergeCommitGateProblem(state: ReadonlyAgenda, ticket: ReadonlyTicket, facts: Facts, requires: readonly string[]): string | null {
	const stamp = mergeCommitStamp(ticket, facts);
	if (!stamp) return "the merge commit or its contract is not present in the target";
	for (const name of requires)
		if (!gateApproved(state.workflow.ticket.states[name], ticket.gates[name], ticket.checkGates[name], stamp))
			return `${name} has not approved the current merge commit`;
	for (const [name, gate] of Object.entries(ticket.gates))
		if (gate.stamp.kind === "mergeCommit" && !approved(state.workflow.ticket.states[name], gate, stamp))
			return `${name} approved a different merge fingerprint`;
	for (const [name, gate] of Object.entries(ticket.checkGates))
		if (gate.stamp.kind === "mergeCommit" && !checkApproved(state.workflow.ticket.states[name], gate, stamp))
			return `${name} did not pass the current merge fingerprint`;
	return null;
}
function closeProblem(state: ReadonlyAgenda, ticket: ReadonlyTicket, facts: Facts, requires: readonly string[]): string | null {
	const terminal = ticket.terminal,
		issue = facts.issues.find((issue) => sameRef(issue.ref, ticket.issue));
	if (terminal?.kind === "noCode")
		return terminal.bodyHash === issue?.bodyHash ? null : "the noCode ruling no longer matches the issue contract";
	if (terminal?.kind !== "merged") return "the ticket has neither a merged PR nor a noCode ruling";
	return mergeCommitGateProblem(state, ticket, facts, requires);
}
function commandActionProblem(
	state: ReadonlyAgenda,
	ticket: ReadonlyTicket,
	facts: Facts,
	action: DeepReadonly<Extract<TicketAction, { kind: "command" }>>,
): string | null {
	switch (action.subject) {
		case "ticket":
			return null;
		case "pullRequest":
			return mergeProblem(state, ticket, facts, action.requires);
		case "mergeCommit":
			return action.confirm === "issueClosed"
				? closeProblem(state, ticket, facts, action.requires)
				: mergeCommitGateProblem(state, ticket, facts, action.requires);
	}
}
function parentApprovalProblem(
	state: ReadonlyAgenda,
	closure: DeepReadonly<ClosureGate>,
	facts: Facts,
	requires: readonly string[],
): string | null {
	const stamp = parentStamp(state, facts);
	if (!stamp || canonical(stamp) !== canonical(closure.stamp)) return "the children, their terminals or targets changed";
	for (const name of requires)
		if (!gateApproved(state.workflow.parent.states[name], closure.gates[name], closure.checkGates[name], stamp))
			return `${name} has not approved the current children`;
	for (const [name, gate] of Object.entries(closure.gates))
		if (!approved(state.workflow.parent.states[name], gate, stamp)) return `${name} approved different children`;
	for (const [name, gate] of Object.entries(closure.checkGates))
		if (!checkApproved(state.workflow.parent.states[name], gate, stamp)) return `${name} did not pass the current children`;
	return null;
}
function closeParentProblem(
	state: ReadonlyAgenda,
	closure: DeepReadonly<ClosureGate>,
	facts: Facts,
	requires: readonly string[],
): string | null {
	const unlanded = unlandedChildrenProblem(state, facts);
	if (unlanded) return unlanded;
	return parentApprovalProblem(state, closure, facts, requires);
}
function finalProblem(state: ReadonlyAgenda, ticket: ReadonlyTicket, facts: Facts): string | null {
	const issue = facts.issues.find((issue) => sameRef(issue.ref, ticket.issue)),
		terminal = ticket.terminal;
	if (!issue) return "the issue is unavailable";
	const allowOpen =
		state.parent !== null &&
		(!targetIsDefault(facts, ticket.target) || (terminal?.kind === "noCode" && hasNonDefaultTreeTarget(state, facts)));
	if (!allowOpen && issue.state !== "closed") return "the issue is not closed";
	if (!terminal) return "the ticket has neither a merged PR nor a noCode ruling";
	switch (terminal.kind) {
		case "noCode":
			return terminal.bodyHash === issue.bodyHash ? null : "the noCode ruling no longer matches the issue contract";
		case "replaced":
			return `the issue was replaced by ${terminal.by}, not delivered through this workflow`;
		case "unimplemented":
			return `Main declared the ticket unimplemented (${terminal.cause}), not delivered through this workflow`;
		case "merged": {
			const head = targetHead(facts, ticket.target);
			if (head !== null && contains(facts, ticket.target.repo, terminal.mergeSha, head)) return null;
			if (state.parent !== null && !targetIsDefault(facts, ticket.target) && defaultBranchLanded(facts, ticket.target, terminal.mergeSha))
				return null;
			return "the merge is no longer in the target";
		}
	}
}
function currentOrigin(state: ReadonlyAgenda, effect: DeepReadonly<Effect>): boolean {
	const owner =
		state.tickets.find((ticket) => ticket.id === effect.ticketId) ?? (state.closure?.id === effect.ticketId ? state.closure : null);
	return effect.origin !== null && owner !== null && owner.state === effect.origin.state && owner.revision === effect.origin.revision;
}
function liveFromEntry(state: ReadonlyAgenda, ticketId: string, origin: { state: string; revision: number }): DeepReadonly<Effect>[] {
	return state.effects.filter(
		(effect) =>
			effect.ticketId === ticketId &&
			effect.origin?.state === origin.state &&
			effect.origin.revision === origin.revision &&
			effect.state.kind !== "cancelled",
	);
}

function enterTicket(state: Agenda, ticket: Ticket, target: string, facts: Facts, at: number): void {
	const holds = ticketHolds(ticket, facts);
	let next = target;
	for (let hop = 0; hop < HOPS; hop++) {
		if (next === ESCALATE) {
			escalateTicket(ticket, "The workflow routed this ticket to Main.", at, "escalation");
			return;
		}
		const definition: TicketState = state.workflow.ticket.states[next]!;
		if (definition.guard && !holds(definition.guard.when)) {
			next = definition.guard.otherwise;
			continue;
		}
		ticket.revision++;
		ticket.state = next;
		ticket.ask = null;
		ticket.visits[next] = (ticket.visits[next] ?? 0) + 1;
		const after = arriveTicket(state, ticket, next, definition, facts, at, holds);
		if (after === null) return;
		next = after;
	}
	escalateTicket(ticket, `The workflow moved through ${HOPS} states without waiting; check its routes for a loop.`, at, "escalation");
}
const MAX_COMMAND_NOTE = 2000;
export function formatCommandOutput(stdout: string, stderr: string, limit = MAX_COMMAND_NOTE): string {
	const parts = [stdout.trim(), stderr.trim()].filter((part) => part.length > 0);
	const combined = parts.join("\n");
	if (combined.length <= limit) return combined;
	return `${combined.slice(0, Math.max(0, limit - 3))}...`;
}
export function buildCommandVars(
	state: ReadonlyAgenda,
	subjectEntity: DeepReadonly<Ticket | ClosureGate>,
	facts: Facts,
): Record<string, string> {
	if ("issue" in subjectEntity) {
		const vars: Record<string, string> = {
			"agenda.id": state.id,
			"ticket.id": subjectEntity.id,
			"issue.ref": refKey(subjectEntity.issue),
			"issue.owner": subjectEntity.issue.repo.owner,
			"issue.repo": subjectEntity.issue.repo.name,
			"issue.number": String(subjectEntity.issue.number),
			"target.repo": repoKey(subjectEntity.target.repo),
			"target.owner": subjectEntity.target.repo.owner,
			"target.name": subjectEntity.target.repo.name,
			"target.base": subjectEntity.target.base,
		};
		const pr = sourcePr(subjectEntity, facts);
		if (pr) {
			vars["pr.ref"] = refKey(pr.ref);
			vars["pr.owner"] = pr.ref.repo.owner;
			vars["pr.repo"] = pr.ref.repo.name;
			vars["pr.number"] = String(pr.ref.number);
			vars["pr.head"] = pr.head;
			vars["pr.branch"] = pr.headBranch;
			vars["pr.headRepo"] = repoKey(pr.headRepo);
		} else if (subjectEntity.pr?.ref) {
			vars["pr.ref"] = refKey(subjectEntity.pr.ref);
			vars["pr.owner"] = subjectEntity.pr.ref.repo.owner;
			vars["pr.repo"] = subjectEntity.pr.ref.repo.name;
			vars["pr.number"] = String(subjectEntity.pr.ref.number);
			vars["pr.head"] = subjectEntity.pr.head;
			vars["pr.branch"] = subjectEntity.pr.branch;
			vars["pr.headRepo"] = repoKey(subjectEntity.pr.headRepo);
		}
		if (subjectEntity.terminal?.kind === "merged") {
			vars["merge.sha"] = subjectEntity.terminal.mergeSha;
			vars["pr.ref"] = refKey(subjectEntity.terminal.pr);
			vars["pr.owner"] = subjectEntity.terminal.pr.repo.owner;
			vars["pr.repo"] = subjectEntity.terminal.pr.repo.name;
			vars["pr.number"] = String(subjectEntity.terminal.pr.number);
		}
		return vars;
	}
	const vars: Record<string, string> = {
		"agenda.id": state.id,
		"closure.id": subjectEntity.id,
	};
	if (state.parent) {
		vars["parent.ref"] = refKey(state.parent);
		vars["parent.owner"] = state.parent.repo.owner;
		vars["parent.repo"] = state.parent.repo.name;
		vars["parent.number"] = String(state.parent.number);
	}
	return vars;
}
export function buildCommandContextJson(
	state: ReadonlyAgenda,
	subjectEntity: DeepReadonly<Ticket | ClosureGate>,
	facts: Facts,
	stateName: string,
	purpose: "check" | "command",
): string {
	const parent = state.parent
		? { ref: refKey(state.parent), owner: state.parent.repo.owner, repo: state.parent.repo.name, number: state.parent.number }
		: null;
	const vars = buildCommandVars(state, subjectEntity, facts);
	if ("issue" in subjectEntity) {
		return JSON.stringify({
			agendaId: state.id,
			kind: "ticket",
			purpose,
			state: stateName,
			parent,
			ticket: {
				id: subjectEntity.id,
				revision: subjectEntity.revision,
				state: subjectEntity.state,
				issue: {
					ref: refKey(subjectEntity.issue),
					owner: subjectEntity.issue.repo.owner,
					repo: subjectEntity.issue.repo.name,
					number: subjectEntity.issue.number,
				},
				target: {
					repo: repoKey(subjectEntity.target.repo),
					owner: subjectEntity.target.repo.owner,
					name: subjectEntity.target.repo.name,
					base: subjectEntity.target.base,
				},
				contract: {
					revision: subjectEntity.contract.revision,
					bodyHash: subjectEntity.contract.bodyHash,
				},
				pr: subjectEntity.pr
					? {
							ref: subjectEntity.pr.ref ? refKey(subjectEntity.pr.ref) : null,
							headRepo: repoKey(subjectEntity.pr.headRepo),
							branch: subjectEntity.pr.branch,
							head: subjectEntity.pr.head,
						}
					: null,
				terminal: subjectEntity.terminal,
			},
			vars,
		});
	}
	return JSON.stringify({
		agendaId: state.id,
		kind: "parent",
		purpose,
		state: stateName,
		parent,
		closure: {
			id: subjectEntity.id,
			revision: subjectEntity.revision,
			state: subjectEntity.state,
			stamp: subjectEntity.stamp,
		},
		tickets: state.tickets.map((ticket) => ({
			id: ticket.id,
			state: ticket.state,
			issue: refKey(ticket.issue),
			target: { repo: repoKey(ticket.target.repo), base: ticket.target.base },
			terminal: ticket.terminal,
		})),
		vars,
	});
}
function resolveTicketCommandWorkspace(
	ticket: ReadonlyTicket,
	subject: CommandSubject,
	workspace: CommandWorkspaceKind,
	facts: Facts,
): Result<CommandWorkspace, string> {
	if (workspace === "coordinator") return { ok: true, value: { kind: "coordinator" } };
	if (workspace === "base")
		return { ok: true, value: { kind: "base", target: { repo: { ...ticket.target.repo }, base: ticket.target.base } } };
	if (subject === "pullRequest") {
		const pr = sourcePr(ticket, facts);
		if (!pr) return { ok: false, error: "commit workspace requires an open pull request" };
		return { ok: true, value: { kind: "commit", repo: { ...pr.target.repo }, sha: pr.head, pull: pr.ref.number } };
	}
	if (subject === "mergeCommit") {
		if (ticket.terminal?.kind !== "merged") return { ok: false, error: "commit workspace requires a merged commit" };
		return { ok: true, value: { kind: "commit", repo: { ...ticket.target.repo }, sha: ticket.terminal.mergeSha, pull: null } };
	}
	return { ok: false, error: "commit workspace is not available for ticket subject" };
}
function resolveParentCommandWorkspace(state: ReadonlyAgenda, workspace: "coordinator" | "base"): CommandWorkspace {
	if (workspace === "coordinator") return { kind: "coordinator" };
	const parentRepo = state.parent?.repo;
	const target =
		(parentRepo ? state.tickets.find((item) => sameRepo(item.target.repo, parentRepo))?.target : undefined) ?? state.tickets[0]!.target;
	return { kind: "base", target: { repo: { ...target.repo }, base: target.base } };
}
function enqueueMergeCommand(
	state: Agenda,
	ticket: Ticket,
	name: string,
	action: DeepReadonly<Extract<TicketAction, { kind: "command"; confirm: "merged" }>>,
	due: { pr: PrSnapshot; stamp: PullRequestStamp },
	origin: { state: string; revision: number },
	facts: Facts,
): Result<null, string> {
	const argv = interpolateCommand(action.command, buildCommandVars(state, ticket, facts));
	if (!argv.ok) return argv;
	const workspace = resolveTicketCommandWorkspace(ticket, action.subject, action.workspace, facts);
	if (!workspace.ok) return workspace;
	enqueue(
		state,
		ticket.id,
		{
			kind: "runCommand",
			state: name,
			confirm: "merged",
			subject: "pullRequest",
			argv: argv.value,
			workspace: workspace.value,
			timeoutSeconds: action.timeoutSeconds,
			issue: ticket.issue,
			pr: due.pr.ref,
			head: due.pr.head,
			target: ticket.target,
			stampHash: digest(due.stamp),
		},
		origin,
	);
	return { ok: true, value: null };
}

function arriveTicket(
	state: Agenda,
	ticket: Ticket,
	name: string,
	definition: TicketState,
	facts: Facts,
	at: number,
	holds: Holds,
): string | null {
	const origin = { state: name, revision: ticket.revision };
	switch (definition.kind) {
		case "work":
			ticket.gates = {};
			ticket.checkGates = {};
			return null;
		case "judge": {
			const stamp = definition.subject === "pullRequest" ? pullRequestStamp(ticket, facts) : mergeCommitStamp(ticket, facts);
			if (!stamp) {
				escalateTicket(
					ticket,
					definition.subject === "pullRequest"
						? `${name} needs an open PR that closes exactly this issue at its target.`
						: `${name} needs the merged commit and its contract in the target.`,
					at,
					"sourceChange",
				);
				return null;
			}
			ticket.gates[name] = { stamp, verdicts: openVerdicts(definition.judges) };
			return definition.judges.length ? null : routeTarget(definition.on.passed, holds);
		}
		case "check": {
			const stamp = definition.subject === "pullRequest" ? pullRequestStamp(ticket, facts) : mergeCommitStamp(ticket, facts);
			if (!stamp) {
				escalateTicket(
					ticket,
					definition.subject === "pullRequest"
						? `${name} needs an open PR that closes exactly this issue at its target.`
						: `${name} needs the merged commit and its contract in the target.`,
					at,
					"sourceChange",
				);
				return null;
			}
			const argv = interpolateCommand(definition.command, buildCommandVars(state, ticket, facts));
			if (!argv.ok) {
				escalateTicket(ticket, `${name} cannot interpolate check command: ${argv.error}.`, at, "escalation");
				return null;
			}
			const workspace = resolveTicketCommandWorkspace(ticket, definition.subject, definition.workspace, facts);
			if (!workspace.ok) {
				escalateTicket(ticket, `${name} cannot resolve check workspace: ${workspace.error}.`, at, "escalation");
				return null;
			}
			ticket.checkGates[name] = { stamp, status: "pending", exitCode: null, note: "" };
			enqueue(
				state,
				ticket.id,
				{
					kind: "runCheck",
					state: name,
					subject: definition.subject,
					argv: argv.value,
					workspace: workspace.value,
					timeoutSeconds: definition.timeoutSeconds,
					stampHash: digest(stamp),
				},
				origin,
			);
			return null;
		}
		case "action": {
			const action = definition.action;
			switch (action.kind) {
				case "publishPr": {
					const submission = ticket.pr;
					if (!submission) {
						escalateTicket(ticket, `${name} cannot publish: no work state has submitted a branch.`, at, "escalation");
						return null;
					}
					enqueue(
						state,
						ticket.id,
						{
							kind: "publishPr",
							issue: ticket.issue,
							headRepo: submission.headRepo,
							branch: submission.branch,
							head: submission.head,
							title: submission.title,
							body: submission.body,
							pr: submission.ref,
							target: ticket.target,
							expectedBodyHash: sourcePr(ticket, facts)?.bodyHash ?? null,
						},
						origin,
					);
					return null;
				}
				case "merge": {
					const problem = mergeProblem(state, ticket, facts, action.requires);
					if (problem) {
						escalateTicket(ticket, `${name} cannot merge: ${problem}.`, at, "escalation");
						return null;
					}
					const due = mergeDue(state, ticket, origin, facts);
					if (due) enqueueMerge(state, ticket, due, origin);
					return null;
				}
				case "closeIssue": {
					const problem = closeProblem(state, ticket, facts, action.requires);
					const issue = facts.issues.find((issue) => sameRef(issue.ref, ticket.issue));
					if (problem || !issue) {
						escalateTicket(ticket, `${name} cannot close the issue: ${problem ?? "the issue is unavailable"}.`, at, "escalation");
						return null;
					}
					if (state.parent !== null && ticket.terminal?.kind === "merged" && !targetIsDefault(facts, ticket.target))
						return routeTarget(definition.on.done, holds);
					enqueue(
						state,
						ticket.id,
						{ kind: "setIssueState", issue: ticket.issue, open: false, bodyHash: issue.bodyHash, afterEvent: issue.lastReopen?.id ?? null },
						origin,
					);
					return null;
				}
				case "rerunChecks": {
					const pr = sourcePr(ticket, facts);
					const runs =
						pr?.checks.kind === "failing" ? pr.checks.required.flatMap((failure) => (failure.kind === "actions" ? [failure] : [])) : [];
					if (!pr || !runs.length) {
						escalateTicket(ticket, `${name} cannot rerun checks: the PR has no failing GitHub Actions check.`, at, "checks");
						return null;
					}
					for (const run of runs.filter((run, index) => runs.findIndex((item) => item.workflowRunId === run.workflowRunId) === index))
						enqueue(
							state,
							ticket.id,
							{
								kind: "rerunChecks",
								pr: pr.ref,
								repo: pr.ref.repo,
								workflowRunId: run.workflowRunId,
								previousAttempt: run.runAttempt,
								head: pr.head,
							},
							origin,
						);
					return null;
				}
				case "command": {
					if (action.confirm === "merged") {
						const problem = mergeProblem(state, ticket, facts, action.requires);
						if (problem) {
							escalateTicket(ticket, `${name} cannot merge: ${problem}.`, at, "escalation");
							return null;
						}
						const due = mergeDue(state, ticket, origin, facts);
						if (due) {
							const enqueued = enqueueMergeCommand(state, ticket, name, action, due, origin, facts);
							if (!enqueued.ok) escalateTicket(ticket, `${name} cannot run command: ${enqueued.error}.`, at, "escalation");
						}
						return null;
					}
					if (action.confirm === "issueClosed") {
						const problem = closeProblem(state, ticket, facts, action.requires);
						const issue = facts.issues.find((issue) => sameRef(issue.ref, ticket.issue));
						if (problem || !issue) {
							escalateTicket(ticket, `${name} cannot close the issue: ${problem ?? "the issue is unavailable"}.`, at, "escalation");
							return null;
						}
						if (state.parent !== null && ticket.terminal?.kind === "merged" && !targetIsDefault(facts, ticket.target))
							return routeTarget(definition.on.done, holds);
						const argv = interpolateCommand(action.command, buildCommandVars(state, ticket, facts));
						if (!argv.ok) {
							escalateTicket(ticket, `${name} cannot interpolate command: ${argv.error}.`, at, "escalation");
							return null;
						}
						const workspace = resolveTicketCommandWorkspace(ticket, action.subject, action.workspace, facts);
						if (!workspace.ok) {
							escalateTicket(ticket, `${name} cannot resolve workspace: ${workspace.error}.`, at, "escalation");
							return null;
						}
						const stamp = ticket.terminal?.kind === "merged" ? mergeCommitStamp(ticket, facts) : null;
						enqueue(
							state,
							ticket.id,
							{
								kind: "runCommand",
								state: name,
								confirm: "issueClosed",
								subject: "mergeCommit",
								argv: argv.value,
								workspace: workspace.value,
								timeoutSeconds: action.timeoutSeconds,
								issue: ticket.issue,
								pr: ticket.terminal?.kind === "merged" ? ticket.terminal.pr : (ticket.pr?.ref ?? null),
								head: null,
								target: ticket.target,
								stampHash: stamp ? digest(stamp) : null,
							},
							origin,
						);
						return null;
					}
					const problem = commandActionProblem(state, ticket, facts, action);
					if (problem) {
						escalateTicket(ticket, `${name} cannot run command: ${problem}.`, at, "escalation");
						return null;
					}
					const argv = interpolateCommand(action.command, buildCommandVars(state, ticket, facts));
					if (!argv.ok) {
						escalateTicket(ticket, `${name} cannot interpolate command: ${argv.error}.`, at, "escalation");
						return null;
					}
					const workspace = resolveTicketCommandWorkspace(ticket, action.subject, action.workspace, facts);
					if (!workspace.ok) {
						escalateTicket(ticket, `${name} cannot resolve workspace: ${workspace.error}.`, at, "escalation");
						return null;
					}
					const pr = sourcePr(ticket, facts);
					const stamp =
						action.subject === "pullRequest"
							? pullRequestStamp(ticket, facts)
							: action.subject === "mergeCommit"
								? mergeCommitStamp(ticket, facts)
								: null;
					enqueue(
						state,
						ticket.id,
						{
							kind: "runCommand",
							state: name,
							confirm: "exitZero",
							subject: action.subject,
							argv: argv.value,
							workspace: workspace.value,
							timeoutSeconds: action.timeoutSeconds,
							issue: ticket.issue,
							pr:
								action.subject === "pullRequest"
									? (pr?.ref ?? ticket.pr?.ref ?? null)
									: action.subject === "mergeCommit" && ticket.terminal?.kind === "merged"
										? ticket.terminal.pr
										: null,
							head: action.subject === "pullRequest" ? (pr?.head ?? ticket.pr?.head ?? null) : null,
							target: ticket.target,
							stampHash: stamp ? digest(stamp) : null,
						},
						origin,
					);
					return null;
				}
			}
			return null;
		}
		case "decision":
			return decide(definition, holds);
		case "final": {
			const problem = finalProblem(state, ticket, facts);
			if (problem) escalateTicket(ticket, `${name} is final, but ${problem}.`, at, "sourceChange");
			return null;
		}
	}
}
function mergeDue(
	state: ReadonlyAgenda,
	ticket: ReadonlyTicket,
	origin: { state: string; revision: number },
	facts: Facts,
): { pr: PrSnapshot; stamp: PullRequestStamp } | null {
	if (liveFromEntry(state, ticket.id, origin).length || !dependenciesDone(state, ticket)) return null;
	const pr = sourcePr(ticket, facts),
		stamp = pullRequestStamp(ticket, facts);
	return pr && stamp && mergeReady(ticket, pr, facts) ? { pr, stamp } : null;
}
function enqueueMerge(
	state: Agenda,
	ticket: Ticket,
	due: { pr: PrSnapshot; stamp: PullRequestStamp },
	origin: { state: string; revision: number },
): void {
	enqueue(
		state,
		ticket.id,
		{ kind: "merge", issue: ticket.issue, pr: due.pr.ref, head: due.pr.head, target: ticket.target, stampHash: digest(due.stamp) },
		origin,
	);
}

class Pass {
	private draft: Agenda | null;
	private wrote = false;
	constructor(
		private readonly base: ReadonlyAgenda,
		owned: Agenda | null,
	) {
		this.draft = owned;
	}
	get state(): ReadonlyAgenda {
		return this.draft ?? this.base;
	}
	get changed(): boolean {
		return this.wrote;
	}
	write(): Agenda {
		this.wrote = true;
		if (!this.draft) this.draft = draftAgenda(this.base);
		return this.draft;
	}
	ticket(index: number): { state: Agenda; ticket: Ticket } {
		const state = this.write();
		return { state, ticket: state.tickets[index]! };
	}
}
function observePullRequest(pass: Pass, index: number, observe: Observe, facts: Facts, at: number): boolean {
	const ticket = pass.state.tickets[index]!;
	if (!ticket.pr?.ref || ticket.terminal) return false;
	const pr = sourcePr(ticket, facts);
	if (pr?.state.kind !== "open" || !sameTarget(pr.target, ticket.target) || !matchesIssueClosing(pr, ticket.issue, ticket.target, facts)) {
		escalateTicket(
			pass.ticket(index).ticket,
			"PR is closed, missing, retargeted, or no longer closes exactly this issue.",
			at,
			"sourceChange",
		);
		return true;
	}
	if (pr.checks.kind === "unknown") {
		escalateTicket(pass.ticket(index).ticket, `Required CI observations cannot be verified: ${pr.checks.reason}`, at, "checks");
		return true;
	}
	if (pr.mergeable === "draft") {
		escalateTicket(
			pass.ticket(index).ticket,
			"The PR is a draft; Main must obtain a source change or adopt a ready PR.",
			at,
			"sourceChange",
		);
		return true;
	}
	const drifted = pr.head !== ticket.pr.head || pr.body !== ticket.pr.body || pr.title !== ticket.pr.title;
	if (!drifted && pr.checks.kind !== "failing" && pr.mergeable !== "no" && pr.mergeable !== "behind") return false;
	const { state, ticket: writable } = pass.ticket(index);
	if (drifted) {
		writable.pr = { ...writable.pr!, head: pr.head, title: pr.title, body: pr.body };
		for (const [name, gate] of Object.entries(writable.gates)) if (gate.stamp.kind === "pullRequest") delete writable.gates[name];
		for (const [name, gate] of Object.entries(writable.checkGates)) if (gate.stamp.kind === "pullRequest") delete writable.checkGates[name];
		note(writable, SYSTEM, "sourceChange", `Open PR changed to head ${pr.head}; gates restart on the new fingerprint.`, at);
	}
	if (pr.checks.kind === "failing") {
		note(writable, SYSTEM, "checks", JSON.stringify(pr.checks), at);
		enterTicket(state, writable, observe.checksFailed, facts, at);
		return true;
	}
	if (pr.mergeable === "no") {
		note(writable, SYSTEM, "conflict", "PR conflicts with the target.", at);
		enterTicket(state, writable, observe.conflict, facts, at);
		return true;
	}
	if (pr.mergeable === "behind") {
		note(writable, SYSTEM, "conflict", "GitHub requires this branch to be updated with the target.", at);
		enterTicket(state, writable, observe.behind, facts, at);
		return true;
	}
	enterTicket(state, writable, observe.drift, facts, at);
	return true;
}
function reconcileTicket(pass: Pass, index: number, facts: Facts, at: number): void {
	const state = pass.state,
		ticket = state.tickets[index]!,
		definition = ticketDefinition(state.workflow, ticket);
	if (!definition) return;
	const issue = facts.issues.find((issue) => sameRef(issue.ref, ticket.issue));
	if (!issue) return;
	if (issue.bodyHash !== ticket.contract.bodyHash) {
		escalateTicket(
			pass.ticket(index).ticket,
			"GitHub issue body changed; Main must synchronize the contract and rule.",
			at,
			"sourceChange",
		);
		return;
	}
	const holds = ticketHolds(ticket, facts);
	switch (definition.kind) {
		case "work":
			return;
		case "final": {
			const problem = finalProblem(state, ticket, facts);
			if (problem)
				escalateTicket(
					pass.ticket(index).ticket,
					`Completed source was reopened or its merge is no longer in the target: ${problem}.`,
					at,
					"sourceChange",
				);
			return;
		}
		case "judge": {
			if (definition.subject === "pullRequest") {
				observePullRequest(pass, index, definition.observe, facts, at);
				return;
			}
			const stamp = mergeCommitStamp(ticket, facts),
				gate = ticket.gates[ticket.state];
			if (!stamp)
				escalateTicket(pass.ticket(index).ticket, "Merged commit or post-merge contract is not present in the target.", at, "sourceChange");
			else if (gate && canonical(gate.stamp) !== canonical(stamp)) {
				const writable = pass.ticket(index);
				enterTicket(writable.state, writable.ticket, writable.ticket.state, facts, at);
			}
			return;
		}
		case "check": {
			if (definition.subject === "pullRequest") {
				if (observePullRequest(pass, index, definition.observe, facts, at)) return;
				const stamp = pullRequestStamp(ticket, facts),
					gate = ticket.checkGates[ticket.state];
				if (!stamp)
					escalateTicket(
						pass.ticket(index).ticket,
						"PR is closed, missing, retargeted, or no longer closes exactly this issue.",
						at,
						"sourceChange",
					);
				else if (!gate || canonical(gate.stamp) !== canonical(stamp)) {
					const writable = pass.ticket(index);
					enterTicket(writable.state, writable.ticket, writable.ticket.state, facts, at);
				}
				return;
			}
			const stamp = mergeCommitStamp(ticket, facts),
				gate = ticket.checkGates[ticket.state];
			if (!stamp)
				escalateTicket(pass.ticket(index).ticket, "Merged commit or post-merge contract is not present in the target.", at, "sourceChange");
			else if (!gate || canonical(gate.stamp) !== canonical(stamp)) {
				const writable = pass.ticket(index);
				enterTicket(writable.state, writable.ticket, writable.ticket.state, facts, at);
			}
			return;
		}
		case "action": {
			if (definition.action.kind === "merge") {
				if (observePullRequest(pass, index, definition.action.observe, facts, at)) return;
				const problem = mergeProblem(state, ticket, facts, definition.action.requires);
				if (problem) {
					escalateTicket(
						pass.ticket(index).ticket,
						`PR head, target, closing link, body, or review contract changed after approval; fresh gates are required (${problem}).`,
						at,
						"sourceChange",
					);
					return;
				}
				const origin = { state: ticket.state, revision: ticket.revision },
					due = mergeDue(state, ticket, origin, facts);
				if (due) {
					const writable = pass.ticket(index);
					enqueueMerge(writable.state, writable.ticket, due, origin);
				}
				return;
			}
			if (definition.action.kind === "command") {
				if (definition.action.subject === "pullRequest" && observePullRequest(pass, index, definition.action.observe, facts, at)) return;
				if (definition.action.confirm !== "merged") return;
				const problem = mergeProblem(state, ticket, facts, definition.action.requires);
				if (problem) {
					escalateTicket(
						pass.ticket(index).ticket,
						`PR head, target, closing link, body, or review contract changed after approval; fresh gates are required (${problem}).`,
						at,
						"sourceChange",
					);
					return;
				}
				const origin = { state: ticket.state, revision: ticket.revision },
					due = mergeDue(state, ticket, origin, facts);
				if (due) {
					const writable = pass.ticket(index);
					const enqueued = enqueueMergeCommand(
						writable.state,
						writable.ticket,
						writable.ticket.state,
						definition.action,
						due,
						origin,
						facts,
					);
					if (!enqueued.ok)
						escalateTicket(writable.ticket, `${writable.ticket.state} cannot run command: ${enqueued.error}.`, at, "escalation");
				}
			}
			return;
		}
		case "decision": {
			if (observePullRequest(pass, index, definition.observe, facts, at)) return;
			const next = decide(definition, holds);
			if (next) {
				const writable = pass.ticket(index);
				enterTicket(writable.state, writable.ticket, next, facts, at);
			}
			return;
		}
	}
}

function enterParent(state: Agenda, closure: ClosureGate, target: string, facts: Facts, _at: number): void {
	const holds = parentHolds(closure);
	let next = target;
	for (let hop = 0; hop < HOPS; hop++) {
		if (next === ESCALATE) {
			escalateClosure(closure, "The workflow routed the parent closure to Main.");
			return;
		}
		const definition: ParentState = state.workflow.parent.states[next]!;
		if (definition.guard && !holds(definition.guard.when)) {
			next = definition.guard.otherwise;
			continue;
		}
		closure.revision++;
		closure.state = next;
		closure.visits[next] = (closure.visits[next] ?? 0) + 1;
		const after = arriveParent(state, closure, next, definition, facts, holds);
		if (after === null) return;
		next = after;
	}
	escalateClosure(closure, `The parent workflow moved through ${HOPS} states without waiting; check its routes for a loop.`);
}
function parentFinalProblem(state: ReadonlyAgenda, closure: DeepReadonly<ClosureGate>, facts: Facts): string | null {
	const parent = state.parent ? facts.issues.find((issue) => sameRef(issue.ref, state.parent!)) : undefined;
	if (parent?.state !== "closed") return "the parent issue is not closed";
	const unlanded = unlandedChildrenProblem(state, facts);
	if (unlanded) return unlanded;
	const stamp = parentStamp(state, facts);
	return stamp && canonical(stamp) === canonical(closure.stamp) ? null : "the children, their terminals or targets changed";
}
function arriveParent(
	state: Agenda,
	closure: ClosureGate,
	name: string,
	definition: ParentState,
	facts: Facts,
	holds: Holds,
): string | null {
	switch (definition.kind) {
		case "judge":
			closure.gates[name] = { stamp: closure.stamp, verdicts: openVerdicts(definition.judges) };
			return definition.judges.length ? null : routeTarget(definition.on.passed, holds);
		case "check": {
			const argv = interpolateCommand(definition.command, buildCommandVars(state, closure, facts));
			if (!argv.ok) {
				escalateClosure(closure, `${name} cannot interpolate check command: ${argv.error}.`);
				return null;
			}
			const workspace = resolveParentCommandWorkspace(state, definition.workspace);
			closure.checkGates[name] = { stamp: closure.stamp, status: "pending", exitCode: null, note: "" };
			enqueue(
				state,
				closure.id,
				{
					kind: "runCheck",
					state: name,
					subject: "parent",
					argv: argv.value,
					workspace,
					timeoutSeconds: definition.timeoutSeconds,
					stampHash: digest(closure.stamp),
				},
				{ state: name, revision: closure.revision },
			);
			return null;
		}
		case "action": {
			if (definition.action.kind === "command") {
				const problem = parentApprovalProblem(state, closure, facts, definition.action.requires);
				const parent = state.parent ? facts.issues.find((issue) => sameRef(issue.ref, state.parent!)) : undefined;
				if (problem || !parent) {
					escalateClosure(closure, `${name} cannot run parent command: ${problem ?? "the parent issue is unavailable"}.`);
					return null;
				}
				const argv = interpolateCommand(definition.action.command, buildCommandVars(state, closure, facts));
				if (!argv.ok) {
					escalateClosure(closure, `${name} cannot interpolate command: ${argv.error}.`);
					return null;
				}
				const workspace = resolveParentCommandWorkspace(state, definition.action.workspace);
				enqueue(
					state,
					closure.id,
					{
						kind: "runCommand",
						state: name,
						confirm: definition.action.confirm,
						subject: "parent",
						argv: argv.value,
						workspace,
						timeoutSeconds: definition.action.timeoutSeconds,
						issue: parent.ref,
						pr: null,
						head: null,
						target: null,
						stampHash: digest(closure.stamp),
					},
					{ state: name, revision: closure.revision },
				);
				return null;
			}
			const problem = closeParentProblem(state, closure, facts, definition.action.requires);
			const parent = state.parent ? facts.issues.find((issue) => sameRef(issue.ref, state.parent!)) : undefined;
			if (problem || !parent) {
				escalateClosure(closure, `${name} cannot close the parent: ${problem ?? "the parent issue is unavailable"}.`);
				return null;
			}
			enqueue(
				state,
				closure.id,
				{ kind: "setIssueState", issue: parent.ref, open: false, bodyHash: parent.bodyHash, afterEvent: parent.lastReopen?.id ?? null },
				{ state: name, revision: closure.revision },
			);
			return null;
		}
		case "decision":
			return decide(definition, holds);
		case "final": {
			const problem = parentFinalProblem(state, closure, facts);
			if (problem) escalateClosure(closure, `${name} is final, but ${problem}.`);
			return null;
		}
	}
}
function reconcileParent(pass: Pass, facts: Facts, at: number): void {
	const state = pass.state;
	if (!state.parent) return;
	const stamp = parentStamp(state, facts);
	if (!state.closure) {
		if (!stamp) return;
		const writable = pass.write();
		writable.closure = {
			id: `${writable.id}/closure`,
			revision: 0,
			state: writable.workflow.parent.initial,
			stamp: parentStamp(writable, facts)!,
			visits: {},
			gates: {},
			checkGates: {},
			rulings: [],
			notes: [],
		};
		enterParent(writable, writable.closure, writable.workflow.parent.initial, facts, at);
		return;
	}
	const closure = state.closure;
	if (!stamp) {
		if (closure.state !== ESCALATED)
			escalateClosure(pass.write().closure!, "Parent, child membership, terminal, or target verification changed.");
		return;
	}
	if (canonical(closure.stamp) !== canonical(stamp)) {
		const writable = pass.write(),
			gate = writable.closure!;
		gate.stamp = parentStamp(writable, facts)!;
		gate.gates = {};
		gate.checkGates = {};
		enterParent(writable, gate, writable.workflow.parent.initial, facts, at);
		return;
	}
	const definition = parentDefinition(state.workflow, closure);
	if (definition?.kind === "check") {
		const gate = closure.checkGates[closure.state];
		if (!gate || canonical(gate.stamp) !== canonical(stamp)) {
			const writable = pass.write();
			enterParent(writable, writable.closure!, writable.closure!.state, facts, at);
			return;
		}
	}
	if (definition?.kind === "decision") {
		const next = decide(definition, parentHolds(closure));
		if (next) {
			const writable = pass.write();
			enterParent(writable, writable.closure!, next, facts, at);
		}
	}
	if (definition?.kind === "final") {
		const problem = parentFinalProblem(state, closure, facts);
		if (problem) escalateClosure(pass.write().closure!, `The delivered parent no longer holds: ${problem}.`);
	}
}

export function availableRoles(state: ReadonlyAgenda, ticket: ReadonlyTicket): Role[] {
	const definition = ticketDefinition(state.workflow, ticket);
	if (!definition || !dependenciesDone(state, ticket)) return [];
	switch (definition.kind) {
		case "work":
			return [definition.role];
		case "judge": {
			const gate = ticket.gates[ticket.state];
			return gate ? pendingRoles(definition.judges, gate.verdicts) : [];
		}
		case "check":
		case "action":
		case "decision":
		case "final":
			return [];
	}
}
export function closureRoles(state: ReadonlyAgenda): Role[] {
	const closure = state.closure,
		definition = closure ? parentDefinition(state.workflow, closure) : null;
	if (!closure || definition?.kind !== "judge") return [];
	const gate = closure.gates[closure.state];
	return gate ? pendingRoles(definition.judges, gate.verdicts) : [];
}
export function awaitsLaunch(state: ReadonlyAgenda, ticket: ReadonlyTicket): boolean {
	const definition = ticketDefinition(state.workflow, ticket);
	return !ticket.started && definition !== null && definition.kind !== "final" && dependenciesDone(state, ticket);
}
export type SeatSpec =
	| ({ kind: "work"; state: string; role: Role; agent: string; brief: string } & SeatOptions)
	| ({ kind: "judge"; state: string; subject: "pullRequest" | "mergeCommit" | "parent" } & Judge);
export function currentSeat(state: ReadonlyAgenda, ticketId: string, role: Role): SeatSpec | null {
	const ticket = state.tickets.find((ticket) => ticket.id === ticketId);
	if (ticket) {
		const definition = ticketDefinition(state.workflow, ticket);
		if (definition?.kind === "work" && definition.role === role) {
			const { kind, guard, on, ...seat } = definition;
			return { ...seat, kind, state: ticket.state };
		}
		const judge = definition?.kind === "judge" ? definition.judges.find((item) => item.role === role) : undefined;
		return definition?.kind === "judge" && judge
			? {
					kind: "judge",
					state: ticket.state,
					subject: definition.subject,
					...(definition.profile === undefined ? {} : { profile: definition.profile }),
					...judge,
				}
			: null;
	}
	const closure = state.closure?.id === ticketId ? state.closure : null,
		definition = closure ? parentDefinition(state.workflow, closure) : null;
	const judge = definition?.kind === "judge" ? definition.judges.find((item) => item.role === role) : undefined;
	return closure && definition?.kind === "judge" && judge
		? {
				kind: "judge",
				state: closure.state,
				subject: "parent",
				...(definition.profile === undefined ? {} : { profile: definition.profile }),
				...judge,
			}
		: null;
}
function ticketFrom(state: Agenda, entry: Entry, facts: Facts, at: number): Result<Ticket, DomainError> {
	const source = facts.issues.find((issue) => sameRef(issue.ref, entry.issue));
	if (!source) return reject("sourceUnavailable", `Issue ${entry.id} was not returned by GitHub`);
	if (!targetHead(facts, entry.target)) return reject("sourceUnavailable", `Target for ${entry.id} does not exist`);
	const initial = state.workflow.ticket.initial;
	const ticket: Ticket = {
		id: entry.id,
		revision: 1,
		issue: entry.issue,
		target: entry.target,
		dependsOn: entry.dependsOn,
		contract: { revision: 1, bodyHash: source.bodyHash, body: source.body },
		state: initial,
		started: false,
		attempts: 0,
		visits: entry.adoptPr ? {} : { [initial]: 1 },
		sessions: {},
		pr: null,
		gates: {},
		checkGates: {},
		rulings: [],
		notes: [],
		terminal: null,
		ask: null,
		resumeMessage: null,
		suspension: null,
	};
	if (entry.adoptPr) {
		const pr = facts.prs.find((pr) => sameRef(pr.ref, entry.adoptPr!));
		if (!pr || !sameTarget(pr.target, ticket.target) || !matchesIssueClosing(pr, ticket.issue, ticket.target, facts))
			return reject("sourceChanged", "Adopted PR must close exactly this issue at the target");
		ticket.pr = { ref: pr.ref, headRepo: pr.headRepo, branch: pr.headBranch, head: pr.head, title: pr.title, body: pr.body };
		if (pr.state.kind === "merged") {
			ticket.terminal = { kind: "merged", pr: pr.ref, mergeSha: pr.state.sha, at: pr.state.at };
			enterTicket(state, ticket, state.workflow.ticket.adopted.mergeCommit, facts, at);
		} else if (pr.state.kind === "open") enterTicket(state, ticket, state.workflow.ticket.adopted.pullRequest, facts, at);
		else return reject("invalidTransition", "A closed unmerged PR cannot be adopted");
	} else if (source.state === "closed") escalateTicket(ticket, "The issue is already closed; Main must rule on it.", at, "sourceChange");
	return { ok: true, value: ticket };
}
export function createAgenda(input: ConveneInput, workflow: Workflow, facts: Facts, at: number, id: string): Result<Agenda, DomainError> {
	const state: Agenda = {
		id,
		version: 1,
		nextId: 1,
		convenedAt: at,
		lifecycle: "active",
		parent: input.parent,
		workflow,
		tickets: [],
		closure: null,
		effects: [],
		run: { kind: "detached" },
		summary: null,
	};
	for (const entry of input.tickets) {
		const ticket = ticketFrom(state, entry, facts, at);
		if (!ticket.ok) return ticket;
		state.tickets.push(ticket.value);
	}
	const topology = validateTopology(state);
	if (topology) return reject("invalidTopology", topology);
	if (input.parent) {
		const parent = facts.issues.find((issue) => sameRef(issue.ref, input.parent!));
		if (!parent || parent.children.some((child) => !state.tickets.some((ticket) => sameRef(ticket.issue, child))))
			return reject("invalidTopology", "Every current parent sub-issue must be represented by a ticket");
		if (state.tickets.some((ticket) => sameRef(ticket.issue, input.parent!)))
			return reject("invalidTopology", "Parent cannot be its own delivery ticket");
	}
	reconcile(state, facts, at);
	return { ok: true, value: state };
}
export function agendaConcluded(state: ReadonlyAgenda): boolean {
	const closure = state.closure,
		unimplemented = state.tickets.some((ticket) => ticket.state === UNIMPLEMENTED);
	return (
		state.tickets.every((ticket) => delivered(state, ticket) || ticket.state === UNIMPLEMENTED) &&
		(!state.parent || unimplemented || (closure !== null && parentDefinition(state.workflow, closure)?.kind === "final")) &&
		state.effects.every((effect) => effect.state.kind === "confirmed" || effect.state.kind === "cancelled")
	);
}
export function belongsTo(state: ReadonlyAgenda, issue: IssueRef): boolean {
	return (state.parent !== null && sameRef(state.parent, issue)) || state.tickets.some((ticket) => sameRef(ticket.issue, issue));
}
export function reconcile(state: Agenda, facts: Facts, at: number): void {
	reconcilePass(new Pass(state, state), facts, at);
}
export function reconciled(state: ReadonlyAgenda, facts: Facts, at: number): Agenda | null {
	const pass = new Pass(state, null);
	reconcilePass(pass, facts, at);
	return pass.changed ? pass.write() : null;
}
function reconcilePass(pass: Pass, facts: Facts, at: number): void {
	for (let index = 0; index < pass.state.tickets.length; index++) settleAsk(pass, index, facts, at);
	for (let index = 0; index < pass.state.tickets.length; index++) reconcileTicket(pass, index, facts, at);
	reconcileParent(pass, facts, at);
	for (let index = 0; index < pass.state.effects.length; index++) {
		const effect = pass.state.effects[index]!;
		if (effect.state.kind === "ready" && effect.origin && !currentOrigin(pass.state, effect))
			pass.write().effects[index]!.state = { kind: "cancelled", reason: "The state that requested this effect has been left" };
	}
	for (let index = 0; index < pass.state.effects.length; index++) {
		const effect = pass.state.effects[index]!,
			settling = effect.state;
		if (settling.kind !== "uncertain" || ESCALATES_ON_FAILURE[effect.action.kind]) continue;
		const state = pass.write(),
			writable = state.effects[index]!,
			result = satisfiedResult(state, writable, facts);
		writable.state = result
			? { kind: "confirmed", result }
			: { kind: "failed", startedAt: settling.startedAt, error: { ...settling.error } };
	}
	for (let index = 0; index < pass.state.tickets.length; index++) {
		const state = pass.state,
			ticket = state.tickets[index]!,
			ask = ticket.ask;
		if (!ask || ask.comment !== null) continue;
		const posted = state.effects.some(
			(effect) =>
				effect.ticketId === ticket.id &&
				effect.state.kind === "confirmed" &&
				effect.action.kind === "comment" &&
				effect.action.marker.kind === "ask" &&
				effect.action.marker.key === ask.session,
		);
		const marker = posted
			? facts.issues
					.find((issue) => sameRef(issue.ref, ticket.issue))
					?.meerkat?.markers.find((marker) => marker.kind === "ask" && marker.json.session === ask.session)
			: undefined;
		if (!marker) continue;
		const writable = pass.ticket(index),
			asked = writable.ticket.ask!;
		asked.comment = marker.id;
		enqueue(
			writable.state,
			writable.ticket.id,
			{ kind: "requestAnswer", issue: writable.ticket.issue, comment: marker.id, question: asked.question, tier: asked.tier },
			{ state: ASKING, revision: writable.ticket.revision },
		);
	}
}

export const ESCALATES_ON_FAILURE: Readonly<Record<EffectAction["kind"], boolean>> = {
	publishPr: true,
	merge: true,
	setIssueState: true,
	replaceBody: true,
	createIssue: true,
	attachChild: true,
	rerunChecks: true,
	comment: false,
	setProjectField: false,
	requestAnswer: false,
	runCheck: false,
	runCommand: true,
};
export const REPLAYABLE: Readonly<Record<EffectAction["kind"], boolean>> = {
	publishPr: false,
	merge: false,
	setIssueState: false,
	replaceBody: false,
	createIssue: false,
	attachChild: false,
	rerunChecks: false,
	comment: false,
	setProjectField: false,
	requestAnswer: true,
	runCheck: true,
	runCommand: false,
};

export const ADMISSIBLE_CAUSE: Readonly<Record<EscalationCause, boolean>> = { infrastructure: false, contract: true, external: true };
export const ATTEMPT_BUDGET: { readonly unimplemented: number } = { unimplemented: 2 };
export const RENEWS_CONTRACT: Readonly<Record<RulingKind, boolean>> = { operational: false, normative: true };
const INFRASTRUCTURE_ESCALATION =
	"Infrastructure faults (broken CI, flaky tests, upstream code bugs, merge conflicts, tool or environment errors) are not grounds for escalation. Fix a fault inside this repository yourself and hand off; for a fault outside this ticket's scope, escalate with kind split proposing the prerequisite repair ticket.";

const RETRY_RESENDS: Readonly<Record<EffectAction["kind"], boolean>> = {
	publishPr: false,
	merge: false,
	setIssueState: false,
	replaceBody: false,
	createIssue: false,
	attachChild: false,
	rerunChecks: false,
	comment: true,
	setProjectField: true,
	requestAnswer: true,
	runCheck: true,
	runCommand: true,
};

export function effectPrecondition(state: ReadonlyAgenda, effect: DeepReadonly<Effect>, facts: Facts): string | null {
	const action = effect.action,
		ticket = state.tickets.find((ticket) => ticket.id === effect.ticketId);
	if (effect.origin && !currentOrigin(state, effect)) return "The state that requested this effect has been left";
	const definition = ticket ? ticketDefinition(state.workflow, ticket) : null;
	switch (action.kind) {
		case "publishPr": {
			if (!ticket || ticket.contract.bodyHash !== facts.issues.find((issue) => sameRef(issue.ref, action.issue))?.bodyHash)
				return "Publishing contract changed";
			const branch = facts.branches.find((branch) => sameRepo(branch.repo, action.headRepo) && branch.name === action.branch);
			if (branch?.state.kind !== "present" || branch.state.head !== action.head) return "Submitted branch head changed";
			if (!exactClosingBody(action.body, action.issue, action.target.repo)) return "PR must close exactly its issue";
			if (action.pr) {
				const pr = facts.prs.find((pr) => sameRef(pr.ref, action.pr!));
				if (pr?.state.kind !== "open" || pr.bodyHash !== action.expectedBodyHash) return "PR edit baseline changed";
				if (!facts.maintenance.some((item) => sameRef(item.pr, action.pr!) && item.result.kind === "maintainable"))
					return "The authenticated actor does not own an authorized editable PR";
			}
			return null;
		}
		case "merge": {
			if (!ticket || definition?.kind !== "action" || definition.action.kind !== "merge" || !dependenciesDone(state, ticket))
				return "Ticket no longer authorizes merging";
			const pr = facts.prs.find((pr) => sameRef(pr.ref, action.pr)),
				stamp = pullRequestStamp(ticket, facts);
			if (
				!pr ||
				!stamp ||
				pr.head !== action.head ||
				!sameTarget(pr.target, action.target) ||
				digest(stamp) !== action.stampHash ||
				mergeProblem(state, ticket, facts, definition.action.requires) ||
				!mergeReady(ticket, pr, facts)
			)
				return "Fresh gates, exact PR head, CI, or mergeability no longer permit merging";
			return null;
		}
		case "setIssueState": {
			const issue = facts.issues.find((issue) => sameRef(issue.ref, action.issue));
			if (
				!issue ||
				issue.bodyHash !== action.bodyHash ||
				(action.open ? issue.lastClose : issue.lastReopen)?.id !== (action.afterEvent ?? undefined)
			)
				return "Issue body or opposite lifecycle event changed";
			if (action.open) return null;
			if (ticket)
				return definition?.kind === "action" && definition.action.kind === "closeIssue"
					? closeProblem(state, ticket, facts, definition.action.requires)
					: "Ticket has no accepted closure";
			const closure = state.closure,
				parent = closure ? parentDefinition(state.workflow, closure) : null;
			return closure?.id === effect.ticketId && parent?.kind === "action"
				? closeParentProblem(state, closure, facts, parent.action.requires)
				: "Parent closure gate changed";
		}
		case "replaceBody":
			return facts.issues.find((issue) => sameRef(issue.ref, action.issue))?.bodyHash === action.expectedHash
				? null
				: "Issue body edit baseline changed";
		case "createIssue":
			return null;
		case "attachChild":
			return facts.issues.some((issue) => sameRef(issue.ref, action.parent)) &&
				facts.issues.some((issue) => sameRef(issue.ref, action.child))
				? null
				: "Attachment source missing";
		case "rerunChecks": {
			const pr = facts.prs.find((pr) => sameRef(pr.ref, action.pr)),
				attempt = facts.checkAttempts.find((item) => sameRepo(item.repo, action.repo) && item.workflowRunId === action.workflowRunId);
			return pr?.head === action.head && attempt?.attempt === action.previousAttempt ? null : "Workflow attempt or PR head changed";
		}
		case "comment":
		case "setProjectField":
			return null;
		case "requestAnswer":
			return null;
		case "runCheck": {
			if (action.subject === "parent") {
				const closure = state.closure;
				const stamp = parentStamp(state, facts);
				if (!closure || closure.id !== effect.ticketId || !stamp || digest(stamp) !== action.stampHash)
					return "Parent stamp changed before check ran";
				return null;
			}
			if (!ticket) return "Ticket no longer exists";
			const stamp = action.subject === "pullRequest" ? pullRequestStamp(ticket, facts) : mergeCommitStamp(ticket, facts);
			if (!stamp || digest(stamp) !== action.stampHash) return "Check subject stamp changed before check ran";
			return null;
		}
		case "runCommand": {
			switch (action.confirm) {
				case "merged": {
					if (
						!ticket ||
						definition?.kind !== "action" ||
						definition.action.kind !== "command" ||
						definition.action.confirm !== "merged" ||
						!dependenciesDone(state, ticket)
					)
						return "Ticket no longer authorizes merging";
					if (!action.pr || !action.head || !action.target || !action.stampHash) return "Merge command is missing PR coordinates";
					const pr = facts.prs.find((pr) => sameRef(pr.ref, action.pr!)),
						stamp = pullRequestStamp(ticket, facts);
					if (
						!pr ||
						!stamp ||
						pr.head !== action.head ||
						!sameTarget(pr.target, action.target) ||
						digest(stamp) !== action.stampHash ||
						mergeProblem(state, ticket, facts, definition.action.requires) ||
						!mergeReady(ticket, pr, facts)
					)
						return "Fresh gates, exact PR head, CI, or mergeability no longer permit merging";
					return null;
				}
				case "issueClosed": {
					if (
						!ticket ||
						definition?.kind !== "action" ||
						definition.action.kind !== "command" ||
						definition.action.confirm !== "issueClosed"
					)
						return "Ticket has no accepted closure command";
					const problem = closeProblem(state, ticket, facts, definition.action.requires);
					if (problem) return problem;
					if (action.stampHash !== null) {
						const stamp = mergeCommitStamp(ticket, facts);
						if (!stamp || digest(stamp) !== action.stampHash) return "Merge commit stamp changed";
					}
					return null;
				}
				case "parentClosed": {
					const closure = state.closure,
						parent = closure ? parentDefinition(state.workflow, closure) : null;
					if (
						closure?.id !== effect.ticketId ||
						parent?.kind !== "action" ||
						parent.action.kind !== "command" ||
						parent.action.confirm !== "parentClosed"
					)
						return "Parent closure command gate changed";
					const problem = parentApprovalProblem(state, closure, facts, parent.action.requires);
					if (problem) return problem;
					if (action.stampHash !== null) {
						const stamp = parentStamp(state, facts);
						if (!stamp || digest(stamp) !== action.stampHash) return "Parent stamp changed";
					}
					return null;
				}
				case "exitZero": {
					if (action.subject === "parent") {
						const closure = state.closure,
							parent = closure ? parentDefinition(state.workflow, closure) : null;
						if (closure?.id !== effect.ticketId || parent?.kind !== "action" || parent.action.kind !== "command")
							return "Parent command gate changed";
						const problem = parentApprovalProblem(state, closure, facts, parent.action.requires);
						if (problem) return problem;
						if (action.stampHash !== null) {
							const stamp = parentStamp(state, facts);
							if (!stamp || digest(stamp) !== action.stampHash) return "Parent stamp changed";
						}
						return null;
					}
					if (!ticket || definition?.kind !== "action" || definition.action.kind !== "command")
						return "Ticket no longer authorizes command action";
					const problem = commandActionProblem(state, ticket, facts, definition.action);
					if (problem) return problem;
					if (action.stampHash !== null) {
						const stamp =
							action.subject === "pullRequest"
								? pullRequestStamp(ticket, facts)
								: action.subject === "mergeCommit"
									? mergeCommitStamp(ticket, facts)
									: null;
						if (!stamp || digest(stamp) !== action.stampHash) return "Command subject stamp changed";
					}
					return null;
				}
			}
		}
	}
}
export function satisfiedResult(state: ReadonlyAgenda, effect: DeepReadonly<Effect>, facts: Facts): EffectResult | null {
	const action = effect.action;
	switch (action.kind) {
		case "publishPr": {
			const candidates = facts.prs.filter(
				(pr) =>
					(!action.pr || sameRef(pr.ref, action.pr)) &&
					pr.state.kind === "open" &&
					sameRepo(pr.headRepo, action.headRepo) &&
					pr.headBranch === action.branch &&
					pr.head === action.head &&
					sameTarget(pr.target, action.target) &&
					pr.title === action.title &&
					pr.body === action.body &&
					matchesIssueClosing(pr, action.issue, action.target, facts),
			);
			const pr = candidates.length === 1 ? candidates[0] : undefined;
			const maintained = pr && facts.maintenance.some((item) => sameRef(item.pr, pr.ref) && item.result.kind === "maintainable");
			return pr && maintained ? { kind: "published", pr: pr.ref } : null;
		}
		case "merge": {
			const pr = facts.prs.find((pr) => sameRef(pr.ref, action.pr));
			return pr?.state.kind === "merged" &&
				pr.head === action.head &&
				sameTarget(pr.target, action.target) &&
				matchesIssueClosing(pr, action.issue, action.target, facts)
				? { kind: "merged", pr: pr.ref, mergeSha: pr.state.sha, at: pr.state.at }
				: null;
		}
		case "setIssueState": {
			const issue = facts.issues.find((issue) => sameRef(issue.ref, action.issue));
			return issue && issue.bodyHash === action.bodyHash && issue.state === (action.open ? "open" : "closed")
				? { kind: "issueState", issue: action.issue, open: action.open }
				: null;
		}
		case "replaceBody":
			return facts.issues.find((issue) => sameRef(issue.ref, action.issue))?.body === action.body
				? { kind: "bodyReplaced", issue: action.issue, hash: bodyHash(action.body) }
				: null;
		case "createIssue": {
			const candidates = facts.createdIssues.filter(
				(issue) =>
					sameRepo(issue.issue.repo, action.repo) &&
					issue.title === action.title &&
					issue.body === action.body &&
					issue.actor.toLowerCase() === facts.viewer.toLowerCase() &&
					issue.createdAt >= state.convenedAt,
			);
			return candidates.length === 1 ? { kind: "created", issue: candidates[0]!.issue } : null;
		}
		case "attachChild":
			return facts.issues.find((issue) => sameRef(issue.ref, action.parent))?.children.some((child) => sameRef(child, action.child))
				? { kind: "attached", parent: action.parent, child: action.child }
				: null;
		case "rerunChecks": {
			const attempt = facts.checkAttempts.find(
				(item) =>
					sameRepo(item.repo, action.repo) &&
					item.workflowRunId === action.workflowRunId &&
					item.head === action.head &&
					item.attempt > action.previousAttempt,
			);
			return attempt ? { kind: "rerun", repo: action.repo, workflowRunId: action.workflowRunId, attempt: attempt.attempt } : null;
		}
		case "comment": {
			const key = action.marker;
			const marker = facts.issues
				.find((issue) => sameRef(issue.ref, action.issue))
				?.meerkat?.markers.find(
					(marker) => (marker.kind === "impl" || marker.kind === "ask") && marker.kind === key.kind && marker.json.session === key.key,
				);
			return marker ? { kind: "commented", issue: action.issue, comment: marker.id } : null;
		}
		case "setProjectField":
			return facts.issues.find((issue) => sameRef(issue.ref, action.issue))?.meerkat?.item?.status === action.option
				? { kind: "projectFieldSet", issue: action.issue, field: action.field, option: action.option }
				: null;
		case "requestAnswer":
			return null;
		case "runCheck":
			return null;
		case "runCommand": {
			switch (action.confirm) {
				case "merged": {
					if (!action.pr || !action.head || !action.target || !action.issue) return null;
					const pr = facts.prs.find((pr) => sameRef(pr.ref, action.pr!));
					const head = targetHead(facts, action.target);
					return pr?.state.kind === "merged" &&
						pr.head === action.head &&
						sameTarget(pr.target, action.target) &&
						matchesIssueClosing(pr, action.issue, action.target, facts) &&
						head !== null &&
						contains(facts, action.target.repo, pr.state.sha, head)
						? { kind: "merged", pr: pr.ref, mergeSha: pr.state.sha, at: pr.state.at }
						: null;
				}
				case "issueClosed": {
					if (!action.issue) return null;
					const issue = facts.issues.find((issue) => sameRef(issue.ref, action.issue!));
					const ticket = state.tickets.find((item) => item.id === effect.ticketId);
					if (issue?.state !== "closed") return null;
					if (ticket && issue.bodyHash !== ticket.contract.bodyHash) return null;
					return { kind: "issueState", issue: action.issue, open: false };
				}
				case "parentClosed": {
					if (!state.parent) return null;
					const parent = facts.issues.find((issue) => sameRef(issue.ref, state.parent!));
					if (parent?.state !== "closed") return null;
					if (state.closure && parent.bodyHash !== state.closure.stamp.bodyHash) return null;
					if (unlandedChildrenProblem(state, facts) !== null) return null;
					return { kind: "issueState", issue: state.parent, open: false };
				}
				case "exitZero":
					return null;
			}
		}
	}
}
export function confirmEffect(state: Agenda, effect: Effect, result: EffectResult, facts: Facts, at: number): void {
	effect.state = { kind: "confirmed", result };
	const ticket = state.tickets.find((ticket) => ticket.id === effect.ticketId);
	if (ticket) {
		if (result.kind === "published" && ticket.pr) ticket.pr.ref = result.pr;
		if (result.kind === "merged") ticket.terminal = { kind: "merged", pr: result.pr, mergeSha: result.mergeSha, at: result.at };
	}
	const origin = effect.origin;
	if (
		origin &&
		currentOrigin(state, effect) &&
		liveFromEntry(state, effect.ticketId, origin).every((item) => item.state.kind === "confirmed")
	) {
		if (ticket) {
			const definition = ticketDefinition(state.workflow, ticket);
			if (definition?.kind === "action") enterTicket(state, ticket, routeTarget(definition.on.done, ticketHolds(ticket, facts)), facts, at);
		} else if (state.closure?.id === effect.ticketId) {
			const closure = state.closure,
				definition = parentDefinition(state.workflow, closure);
			if (definition?.kind === "action") enterParent(state, closure, routeTarget(definition.on.done, parentHolds(closure)), facts, at);
		}
	}
	reconcile(state, facts, at);
}
export function settleCheck(
	state: Agenda,
	effect: Effect,
	outcome: Result<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }, PortError>,
	facts: Facts,
	at: number,
): void {
	if (effect.action.kind !== "runCheck") return;
	const startedAt = effect.state.kind === "executing" ? effect.state.startedAt : at;
	if (!currentOrigin(state, effect)) {
		effect.state = { kind: "cancelled", reason: "The state that requested this check has been left" };
		return;
	}
	if (effect.action.subject === "parent") {
		const closure = state.closure?.id === effect.ticketId ? state.closure : null;
		const definition = closure ? parentDefinition(state.workflow, closure) : null;
		const stamp = parentStamp(state, facts);
		if (!closure || definition?.kind !== "check" || !stamp || digest(stamp) !== effect.action.stampHash) {
			effect.state = { kind: "cancelled", reason: "The parent check target changed before the check settled" };
			reconcile(state, facts, at);
			return;
		}
		if (outcome.ok) {
			const output = formatCommandOutput(outcome.value.stdout, outcome.value.stderr);
			if (outcome.value.exitCode === 0) {
				effect.state = { kind: "confirmed", result: { kind: "checked", outcome: "passed", exitCode: 0, note: output } };
				closure.checkGates[effect.action.state] = { stamp, status: "passed", exitCode: 0, note: output };
				enterParent(state, closure, routeTarget(definition.on.passed, parentHolds(closure)), facts, at);
			} else {
				effect.state = {
					kind: "confirmed",
					result: { kind: "checked", outcome: "failed", exitCode: outcome.value.exitCode, note: output },
				};
				closure.checkGates[effect.action.state] = { stamp, status: "failed", exitCode: outcome.value.exitCode, note: output };
				closure.notes.push(
					output
						? `${effect.action.state} failed (exit ${outcome.value.exitCode}): ${output}`
						: `${effect.action.state} failed (exit ${outcome.value.exitCode})`,
				);
				enterParent(state, closure, routeTarget(definition.on.failed, parentHolds(closure)), facts, at);
			}
		} else {
			effect.state = { kind: "failed", startedAt, error: outcome.error };
			closure.checkGates[effect.action.state] = { stamp, status: "failed", exitCode: null, note: outcome.error.message };
			closure.notes.push(`${effect.action.state} error: ${outcome.error.message}`);
			enterParent(state, closure, routeTarget(definition.on.error, parentHolds(closure)), facts, at);
		}
		reconcile(state, facts, at);
		return;
	}
	const ticket = state.tickets.find((item) => item.id === effect.ticketId) ?? null;
	const definition = ticket ? ticketDefinition(state.workflow, ticket) : null;
	const stamp =
		!ticket || definition?.kind !== "check"
			? null
			: definition.subject === "pullRequest"
				? pullRequestStamp(ticket, facts)
				: mergeCommitStamp(ticket, facts);
	if (!ticket || definition?.kind !== "check" || !stamp || digest(stamp) !== effect.action.stampHash) {
		effect.state = { kind: "cancelled", reason: "The check target changed before the check settled" };
		reconcile(state, facts, at);
		return;
	}
	if (outcome.ok) {
		const output = formatCommandOutput(outcome.value.stdout, outcome.value.stderr);
		if (outcome.value.exitCode === 0) {
			effect.state = { kind: "confirmed", result: { kind: "checked", outcome: "passed", exitCode: 0, note: output } };
			ticket.checkGates[effect.action.state] = { stamp, status: "passed", exitCode: 0, note: output };
			enterTicket(state, ticket, routeTarget(definition.on.passed, ticketHolds(ticket, facts)), facts, at);
		} else {
			effect.state = {
				kind: "confirmed",
				result: { kind: "checked", outcome: "failed", exitCode: outcome.value.exitCode, note: output },
			};
			ticket.checkGates[effect.action.state] = { stamp, status: "failed", exitCode: outcome.value.exitCode, note: output };
			note(
				ticket,
				SYSTEM,
				"finding",
				output
					? `${effect.action.state} failed (exit ${outcome.value.exitCode}): ${output}`
					: `${effect.action.state} failed (exit ${outcome.value.exitCode})`,
				at,
			);
			enterTicket(state, ticket, routeTarget(definition.on.failed, ticketHolds(ticket, facts)), facts, at);
		}
	} else {
		effect.state = { kind: "failed", startedAt, error: outcome.error };
		ticket.checkGates[effect.action.state] = { stamp, status: "failed", exitCode: null, note: outcome.error.message };
		note(ticket, SYSTEM, "escalation", `${effect.action.state} error: ${outcome.error.message}`, at);
		enterTicket(state, ticket, routeTarget(definition.on.error, ticketHolds(ticket, facts)), facts, at);
	}
	reconcile(state, facts, at);
}
export function failEffect(state: Agenda, effect: Effect, error: PortError, uncertain: boolean, at: number): void {
	const startedAt = effect.state.kind === "executing" ? effect.state.startedAt : at;
	effect.state = { kind: uncertain ? "uncertain" : "failed", startedAt, error };
	if (!ESCALATES_ON_FAILURE[effect.action.kind]) return;
	const ticket = state.tickets.find((ticket) => ticket.id === effect.ticketId);
	if (ticket) escalateTicket(ticket, `Effect ${effect.id} ${effect.state.kind}: ${error.message}`, at, "escalation");
	else if (state.closure) escalateClosure(state.closure, `Effect ${effect.id}: ${error.message}`);
}
export function abandonSeat(state: Agenda, ticketId: string, role: Role, revision: number, reason: string, at: number): boolean {
	const ticket = state.tickets.find((ticket) => ticket.id === ticketId);
	if (ticket) {
		if (ticket.revision !== revision || !availableRoles(state, ticket).includes(role)) return false;
		escalateTicket(ticket, `The ${role} seat ended without a handoff: ${reason}`, at, "escalation");
		return true;
	}
	const closure = state.closure;
	if (closure?.id !== ticketId || closure.revision !== revision || !closureRoles(state).includes(role)) return false;
	escalateClosure(closure, `The ${role} seat ended without a handoff: ${reason}`);
	return true;
}

export type SuspendRequest = Omit<Suspension, "from" | "at"> & { readonly ticketId: string; readonly revision: number };
export function suspendTicket(state: Agenda, request: SuspendRequest, at: number): Result<Suspension, DomainError> {
	const ticket = state.tickets.find((ticket) => ticket.id === request.ticketId);
	if (!ticket) return reject("notFound", "Unknown ticket");
	if (ticket.revision !== request.revision) return reject("staleRevision", "The suspended seat revision has been superseded");
	const definition = ticketDefinition(state.workflow, ticket);
	if (definition?.kind !== "work" || definition.role !== request.role || !availableRoles(state, ticket).includes(request.role))
		return reject("invalidTransition", `Only the running ${request.role} work seat of ${ticket.id} can be suspended on the graph`);
	if (!state.tickets.some((item) => item.id === request.leader && item.id !== ticket.id))
		return reject("invalidTopology", `The collision leader ${request.leader} is not another ticket of this agenda`);
	const suspension: Suspension = {
		from: ticket.state,
		role: request.role,
		leader: request.leader,
		conflictPaths: [...request.conflictPaths],
		overlay: request.overlay,
		at,
	};
	ticket.revision++;
	ticket.state = SUSPENDED_ON_GRAPH;
	ticket.ask = null;
	ticket.suspension = suspension;
	note(
		ticket,
		SYSTEM,
		"conflict",
		`Suspended on the graph behind ${request.leader}: both worktrees change ${suspension.conflictPaths.join(", ")}. The overlay and context manifest are saved in ${suspension.overlay}; the hub decides how the work resumes from ${suspension.from}.`,
		at,
	);
	return { ok: true, value: suspension };
}

function askTicket(state: Agenda, ticket: Ticket, ask: { question: string; tier: Tier; session: string; file: string }): void {
	const from = ticket.state;
	ticket.revision++;
	ticket.gates = {};
	ticket.checkGates = {};
	ticket.state = ASKING;
	ticket.ask = { ...ask, comment: null, from, agenda: null };
	const marker = formatMarker({ kind: "ask", json: { v: 1, tier: ask.tier, session: ask.session } });
	enqueue(
		state,
		ticket.id,
		{ kind: "comment", issue: ticket.issue, body: `${ask.question}\n\n${marker}`, marker: { kind: "ask", key: ask.session } },
		{ state: ASKING, revision: ticket.revision },
	);
}
function askedFrom(state: ReadonlyAgenda, ticket: ReadonlyTicket, ask: DeepReadonly<NonNullable<Ticket["ask"]>>): string | null {
	if (ask.from !== null) return ask.from;
	const role = Object.entries(ticket.sessions).find(([, file]) => file === ask.file)?.[0];
	const states = Object.entries(state.workflow.ticket.states).filter(
		([, definition]) => definition.kind === "work" && definition.role === role,
	);
	return states.length === 1 ? states[0]![0] : null;
}
function settleAsk(pass: Pass, index: number, facts: Facts, at: number): void {
	const ticket = pass.state.tickets[index]!,
		ask = ticket.ask;
	if (ticket.state !== ASKING || !ask || ask.comment === null) return;
	const markers = facts.issues.find((issue) => sameRef(issue.ref, ticket.issue))?.meerkat?.markers;
	if (!markers) return;
	const read = settlement(ask.comment, markers);
	for (const ignored of read.ignored) {
		const text = `ignored settlement ${ignored.commentId} for ask ${ignored.ask ?? "none"}`;
		if (!pass.state.tickets[index]!.notes.some((item) => item.text === text))
			note(pass.ticket(index).ticket, SYSTEM, "sourceChange", text, at);
	}
	const settled = read.settlement;
	if (!settled || (settled.kind === "escalated" && ask.agenda === settled.agenda)) return;
	const { state, ticket: writable } = pass.ticket(index),
		asked = writable.ask!;
	switch (settled.kind) {
		case "escalated":
			asked.agenda = settled.agenda;
			note(
				writable,
				SYSTEM,
				"sourceChange",
				`ask ${asked.comment} was escalated to the council agenda ${settled.agenda} in comment ${settled.commentId}`,
				at,
			);
			return;
		case "replaced":
			writable.revision++;
			writable.gates = {};
			writable.checkGates = {};
			writable.state = REPLACED;
			writable.ask = null;
			writable.resumeMessage = null;
			writable.terminal = { kind: "replaced", by: settled.by, comment: settled.commentId, at };
			note(
				writable,
				SYSTEM,
				"sourceChange",
				`ask ${asked.comment} was settled by replacing the issue with ${settled.by} in comment ${settled.commentId}`,
				at,
			);
			return;
		case "reply": {
			const from = askedFrom(state, writable, asked);
			if (from === null) {
				escalateTicket(
					writable,
					`Ask ${asked.comment} was answered in comment ${settled.commentId}, but the work state it was asked from is unknown.`,
					at,
					"escalation",
				);
				return;
			}
			note(writable, SYSTEM, "sourceChange", `ask ${asked.comment} was answered in comment ${settled.commentId}`, at);
			writable.resumeMessage = settled.text;
			enterTicket(state, writable, from, facts, at);
			return;
		}
	}
}

export function workerStarted(
	state: ReadonlyAgenda,
	started: WorkerStarted,
	meerkat: MeerkatContext,
	facts: Facts,
): Result<Agenda, DomainError> {
	const next = draftAgenda(state),
		ticket = next.tickets.find((ticket) => ticket.id === started.ticketId);
	if (!ticket) return reject("notFound", "Unknown ticket");
	if (ticket.revision !== started.revision) return reject("staleRevision", "The seat revision has been superseded");
	const definition = ticketDefinition(next.workflow, ticket);
	if (definition?.kind !== "work" || definition.role !== started.role)
		return reject("invalidTransition", "Only the ticket\u2019s work seat starts its implementation");
	const marker = formatMarker({
		kind: "impl",
		json: { v: 1, host: meerkat.host, pid: meerkat.pid, agenda: next.id, session: started.sessionId, file: started.sessionFile },
	});
	enqueue(
		next,
		ticket.id,
		{
			kind: "comment",
			issue: ticket.issue,
			body: `工人会话 ${started.sessionId} 开始实现本 issue。\n\n${marker}`,
			marker: { kind: "impl", key: started.sessionId },
		},
		null,
	);
	if (facts.issues.find((issue) => sameRef(issue.ref, ticket.issue))?.meerkat?.item?.status !== meerkat.status.inProgress)
		enqueue(next, ticket.id, { kind: "setProjectField", issue: ticket.issue, field: "status", option: meerkat.status.inProgress }, null);
	ticket.resumeMessage = null;
	next.version++;
	return { ok: true, value: next };
}
export function statusOnDone(previous: ReadonlyAgenda, next: Agenda, meerkat: MeerkatContext): void {
	if (previous.id !== next.id) return;
	for (const ticket of next.tickets) {
		if (ticket.state !== "Done" || ticketDefinition(next.workflow, ticket)?.kind !== "final") continue;
		const before = previous.tickets.find((item) => item.id === ticket.id);
		const entries = (ticket.visits.Done ?? 0) - (before?.visits.Done ?? 0);
		if (entries <= 0) continue;
		const stayedInDone = before?.state === "Done" && ticket.revision - before.revision === entries;
		if (!stayedInDone)
			enqueue(next, ticket.id, { kind: "setProjectField", issue: ticket.issue, field: "status", option: meerkat.status.done }, null);
	}
}

const RESOLVE_ACTIONS: readonly Action["kind"][] = ["replaceBody", "createIssue", "attachChild", "rerunChecks"];
function settleEffects(
	next: Agenda,
	operation: Pick<Extract<PortInput, { op: "resolve" }>, "ticketId" | "ruling" | "effects">,
	facts: Facts,
	at: number,
): Result<null, DomainError> {
	for (const resolution of operation.effects ?? []) {
		const effect = next.effects.find((effect) => effect.id === resolution.effectId && effect.ticketId === operation.ticketId);
		if (!effect || (effect.state.kind !== "uncertain" && effect.state.kind !== "failed"))
			return reject("invalidTransition", "Only this ticket’s failed or uncertain effects can be resolved");
		const result = satisfiedResult(next, effect, facts);
		switch (resolution.disposition) {
			case "cancel":
				effect.state = { kind: "cancelled", reason: operation.ruling };
				break;
			case "adopt":
				if (!result) return reject("sourceChanged", "Source does not confirm the effect");
				confirmEffect(next, effect, result, facts, at);
				break;
			case "retry":
				if (result) confirmEffect(next, effect, result, facts, at);
				else
					effect.state = RETRY_RESENDS[effect.action.kind]
						? { kind: "ready" }
						: { kind: "cancelled", reason: `Main requested a retry: ${operation.ruling}` };
				break;
		}
	}
	if (
		next.effects.some(
			(effect) =>
				effect.ticketId === operation.ticketId &&
				(effect.state.kind === "failed" || effect.state.kind === "uncertain" || effect.state.kind === "executing"),
		)
	)
		return reject("invalidTransition", "Resolve every failed or uncertain effect before reopening work on this ticket");
	return { ok: true, value: null };
}
function resolveClosure(
	next: Agenda,
	closure: ClosureGate,
	operation: Extract<PortInput, { op: "resolve" }>,
	facts: Facts,
	at: number,
): Result<null, DomainError> {
	if (
		operation.add ||
		operation.remove ||
		operation.dependsOn ||
		operation.target ||
		operation.adoptPr !== undefined ||
		operation.noCode ||
		operation.actions
	)
		return reject(
			"invalidTransition",
			"Closure resolution accepts only a ruling, a target state and effect dispositions; edit topology on a delivery ticket",
		);
	if (!(operation.to in next.workflow.parent.states))
		return reject("invalidTransition", `${operation.to} is not a state of the parent workflow`);
	const parent = next.parent ? facts.issues.find((issue) => sameRef(issue.ref, next.parent!)) : undefined;
	if (!parent) return reject("sourceUnavailable", "Parent issue contract is unavailable");
	if (RENEWS_CONTRACT[operation.kind]) {
		closure.rulings.push({ at, summary: operation.ruling });
		closure.gates = {};
		closure.checkGates = {};
	} else if (parent.bodyHash !== closure.stamp.bodyHash)
		return reject("sourceChanged", "The parent issue body differs from the closure contract; only a normative ruling adopts it");
	closure.notes.push(`${operation.kind} ruling: ${operation.ruling}`);
	const stamp = parentStamp(next, facts);
	if (!stamp) return reject("sourceChanged", "Children are not complete at source");
	closure.stamp = stamp;
	const settled = settleEffects(next, operation, facts, at);
	if (!settled.ok) return settled;
	enterParent(next, closure, operation.to, facts, at);
	return closure.state === ESCALATED
		? reject("invalidTransition", closure.notes.at(-1) ?? "The parent closure could not enter that state")
		: { ok: true, value: null };
}
function resolveTicket(
	next: Agenda,
	ticket: Ticket,
	operation: Extract<PortInput, { op: "resolve" }>,
	facts: Facts,
	at: number,
): Result<null, DomainError> {
	const staysAsking = operation.to === ASKING;
	if (staysAsking && ticket.state !== ASKING)
		return reject("invalidTransition", `Only a ticket already in ${ASKING} can be resolved to ${ASKING}`);
	const target = staysAsking ? null : next.workflow.ticket.states[operation.to];
	if (!staysAsking && !target) return reject("invalidTransition", `${operation.to} is not a state of the ticket workflow`);
	if (
		operation.noCode &&
		!(
			target?.kind === "final" ||
			(target?.kind === "action" &&
				(target.action.kind === "closeIssue" || (target.action.kind === "command" && target.action.confirm === "issueClosed")))
		)
	)
		return reject("invalidTransition", "noCode resolves to a closeIssue action state or a final state");
	if (operation.actions?.some((action) => !RESOLVE_ACTIONS.includes(action.kind)))
		return reject(
			"invalidTransition",
			`resolve actions are limited to ${RESOLVE_ACTIONS.join(", ")}; the workflow owns publishing, merging and closing`,
		);
	if (operation.add)
		for (const entry of operation.add) {
			const added = ticketFrom(next, entry, facts, at);
			if (!added.ok) return added;
			next.tickets.push(added.value);
		}
	if (operation.remove) {
		for (const id of operation.remove)
			if (next.effects.some((effect) => effect.ticketId === id && effect.state.kind !== "confirmed" && effect.state.kind !== "cancelled"))
				return reject("invalidTransition", "Cannot remove a ticket with unsettled effects");
		next.tickets = next.tickets.filter((item) => !operation.remove!.includes(item.id));
		next.effects = next.effects.filter((effect) => !operation.remove!.includes(effect.ticketId));
		if (!next.tickets.includes(ticket)) return reject("invalidTransition", "Resolution cannot remove its own ticket");
	}
	if (next.parent) {
		const parent = facts.issues.find((issue) => sameRef(issue.ref, next.parent!));
		if (
			!parent ||
			parent.children.some((child) => !next.tickets.some((item) => sameRef(item.issue, child))) ||
			next.tickets.some((item) => sameRef(item.issue, next.parent!))
		)
			return reject("invalidTopology", "Every attached child must retain a ticket, and the parent cannot be a delivery ticket");
	}
	const source = facts.issues.find((issue) => sameRef(issue.ref, ticket.issue));
	if (!source) return reject("sourceUnavailable", "Issue contract is unavailable");
	if (RENEWS_CONTRACT[operation.kind]) {
		ticket.contract = { revision: ticket.contract.revision + 1, bodyHash: source.bodyHash, body: source.body };
		ticket.rulings.push({ at, summary: operation.ruling });
		ticket.gates = {};
		ticket.checkGates = {};
	} else if (source.bodyHash !== ticket.contract.bodyHash)
		return reject("sourceChanged", "The issue body differs from the ticket contract; only a normative ruling adopts it");
	note(ticket, MAIN, "ruling", `${operation.kind}: ${operation.ruling}`, at);
	if (operation.dependsOn) ticket.dependsOn = operation.dependsOn;
	if (operation.target) {
		if (!sameTarget(operation.target, ticket.target)) ticket.sessions = {};
		ticket.target = operation.target;
	}
	if (operation.adoptPr === null) {
		ticket.pr = null;
		ticket.terminal = null;
	} else if (operation.adoptPr) {
		const pr = facts.prs.find((pr) => sameRef(pr.ref, operation.adoptPr!));
		if (!pr || !sameTarget(pr.target, ticket.target) || !matchesIssueClosing(pr, ticket.issue, ticket.target, facts))
			return reject("sourceChanged", "Adopted PR does not close this issue at the target");
		ticket.pr = { ref: pr.ref, headRepo: pr.headRepo, branch: pr.headBranch, head: pr.head, title: pr.title, body: pr.body };
		ticket.terminal = pr.state.kind === "merged" ? { kind: "merged", pr: pr.ref, mergeSha: pr.state.sha, at: pr.state.at } : null;
	} else if (ticket.pr?.ref) {
		const pr = sourcePr(ticket, facts);
		if (pr && pr.state.kind === "open")
			ticket.pr = { ref: pr.ref, headRepo: pr.headRepo, branch: pr.headBranch, head: pr.head, title: pr.title, body: pr.body };
	}
	if (operation.noCode) ticket.terminal = { kind: "noCode", bodyHash: source.bodyHash, reason: operation.noCode, at };
	else if (ticket.terminal?.kind === "noCode" || ticket.terminal?.kind === "replaced" || ticket.terminal?.kind === "unimplemented")
		ticket.terminal = null;
	const settled = settleEffects(next, operation, facts, at);
	if (!settled.ok) return settled;
	if (!staysAsking) enterTicket(next, ticket, operation.to, facts, at);
	if (ticket.state === ESCALATED) return reject("invalidTransition", ticket.notes.at(-1)?.text ?? "The ticket could not enter that state");
	const landed = ticketDefinition(next.workflow, ticket);
	if (
		operation.noCode &&
		!(
			landed?.kind === "final" ||
			(landed?.kind === "action" &&
				(landed.action.kind === "closeIssue" || (landed.action.kind === "command" && landed.action.confirm === "issueClosed")))
		)
	)
		return reject(
			"invalidTransition",
			`noCode must land in a closeIssue action state or a final state; the entry condition led to ${ticket.state}`,
		);
	for (const action of operation.actions ?? []) enqueue(next, operation.ticketId, action, null);
	const topology = validateTopology(next);
	if (topology) return reject("invalidTopology", topology);
	return { ok: true, value: null };
}

export function applyOperation(
	state: ReadonlyAgenda,
	operation: PortInput,
	caller: Caller,
	facts: Facts,
	at: number,
	ask: MeerkatAsk | null,
): Result<Agenda, DomainError> {
	const next = draftAgenda(state);
	if (next.lifecycle !== "active") return reject("invalidTransition", "Agenda has completed");
	const main =
		caller.kind === "main" &&
		next.run.kind === "attached" &&
		caller.agentId === next.run.mainAgentId &&
		caller.sessionId === next.run.mainSessionId;
	if (operation.op === "finish") {
		if (!main) return reject("unauthorized", "Only the attached Main may finish");
		reconcile(next, facts, at);
		if (!agendaConcluded(next))
			return reject(
				"invalidTransition",
				"Every ticket must be delivered or declared unimplemented, every effect settled, and the parent closure complete unless a ticket is unimplemented",
			);
		next.summary = operation.summary;
		next.lifecycle = "completed";
		next.version++;
		return { ok: true, value: next };
	}
	if (!("ticketId" in operation)) return reject("invalidTransition", "Operation is not a ticket transition");
	const ticket = next.tickets.find((ticket) => ticket.id === operation.ticketId),
		closure = next.closure?.id === operation.ticketId ? next.closure : null;
	if (!ticket && !closure) return reject("notFound", "Unknown ticket");
	if (operation.op === "launch") {
		if (!main) return reject("unauthorized", "Only the attached Main launches a ticket");
		if (!ticket) return reject("invalidTransition", "The parent closure seats are relayed automatically once every ticket is delivered");
		if (ticket.started)
			return reject("invalidTransition", "This ticket is already launched; Dispatch relays its seats until it is delivered or Escalated");
		const definition = ticketDefinition(next.workflow, ticket);
		if (!definition || definition.kind === "final")
			return reject("invalidTransition", "Resolve an Escalated ticket before launching it; a delivered ticket needs no seat");
		if (!dependenciesDone(next, ticket))
			return reject("invalidTransition", "Every dependency must be delivered before this ticket is launched");
		if (operation.role && !availableRoles(next, ticket).includes(operation.role))
			return reject("invalidTransition", `This ticket's current state does not offer a ${operation.role} seat`);
		ticket.started = true;
		next.version++;
		return { ok: true, value: next };
	}
	if (!("revision" in operation) || operation.revision !== (ticket?.revision ?? closure?.revision))
		return reject(
			"staleRevision",
			caller.kind === "seat"
				? "This seat revision has been superseded. Exit; Dispatch relays a fresh seat."
				: "Read the current ticket revision",
		);
	const seat = caller.kind === "seat" && caller.ticketId === operation.ticketId && caller.revision === operation.revision;
	if (operation.op === "resolve") {
		if (!main) return reject("unauthorized", "Only the attached Main may resolve");
		const resolved = closure ? resolveClosure(next, closure, operation, facts, at) : resolveTicket(next, ticket!, operation, facts, at);
		if (!resolved.ok) return resolved;
	} else if (operation.op === "unimplemented") {
		if (!main) return reject("unauthorized", "Only the attached Main may declare a ticket unimplemented");
		if (!ticket || ticket.state !== ESCALATED)
			return reject("invalidTransition", "Only an Escalated delivery ticket can be declared unimplemented");
		if (!ADMISSIBLE_CAUSE[operation.cause])
			return reject(
				"infrastructureFault",
				"An infrastructure fault is never grounds for an unimplemented declaration; rule so the fault is fixed in this ticket or in a prerequisite repair ticket",
			);
		if (ticket.attempts < ATTEMPT_BUDGET.unimplemented)
			return reject(
				"attemptsRemaining",
				`Ticket ${ticket.id} has ${ticket.attempts} attempt(s); an unimplemented declaration needs ${ATTEMPT_BUDGET.unimplemented}, and only an accepted dispatch_submit counts as an attempt (escalations do not), so resolve it into another attempt first`,
			);
		const settled = settleEffects(next, { ticketId: ticket.id, ruling: operation.reason, effects: operation.effects }, facts, at);
		if (!settled.ok) return settled;
		ticket.revision++;
		ticket.gates = {};
		ticket.checkGates = {};
		ticket.state = UNIMPLEMENTED;
		ticket.terminal = { kind: "unimplemented", cause: operation.cause, reason: operation.reason, at };
		note(ticket, MAIN, "ruling", `unimplemented (${operation.cause}): ${operation.reason}`, at);
	} else if (operation.op === "submit") {
		const definition = ticket ? ticketDefinition(next.workflow, ticket) : null;
		if (
			!seat ||
			caller.kind !== "seat" ||
			!ticket ||
			definition?.kind !== "work" ||
			definition.role !== caller.role ||
			!dependenciesDone(next, ticket)
		)
			return reject("unauthorized", "Only the active runnable work seat may submit");
		if (facts.issues.find((issue) => sameRef(issue.ref, ticket.issue))?.bodyHash !== ticket.contract.bodyHash)
			return reject("sourceChanged", "Issue contract changed");
		if (!exactClosingBody(operation.body, ticket.issue, ticket.target.repo))
			return reject("invalidTransition", "PR body must contain exactly one closing keyword for this issue");
		ticket.pr = {
			ref: ticket.pr?.ref ?? null,
			headRepo: ticket.pr?.headRepo ?? ticket.target.repo,
			branch: operation.branch,
			head: operation.head,
			title: operation.title,
			body: operation.body,
		};
		ticket.sessions[caller.role] = caller.sessionFile;
		ticket.attempts++;
		ticket.suspension = null;
		enterTicket(next, ticket, routeTarget(definition.on.submitted, ticketHolds(ticket, facts)), facts, at);
	} else if (operation.op === "escalate") {
		if (!seat || caller.kind !== "seat") return reject("unauthorized", "Only the active ticket seat may escalate");
		if (operation.kind === "blocked" && !ADMISSIBLE_CAUSE[operation.cause]) return reject("infrastructureFault", INFRASTRUCTURE_ESCALATION);
		const raised = operation.kind === "blocked" ? `blocked (${operation.cause})` : operation.kind;
		if (ticket) {
			const definition = ticketDefinition(next.workflow, ticket);
			if (!definition || !availableRoles(next, ticket).includes(caller.role))
				return reject("invalidTransition", "Seat is no longer actionable");
			note(ticket, { kind: "seat", role: caller.role }, "escalation", `${raised}: ${operation.reason}`, at);
			if (definition.kind === "work") {
				ticket.sessions[caller.role] = caller.sessionFile;
				ticket.suspension = null;
				if (ask && operation.kind === "question")
					askTicket(next, ticket, {
						question: operation.reason,
						tier: operation.tier ?? ask.defaultTier,
						session: caller.sessionId,
						file: caller.sessionFile,
					});
				else enterTicket(next, ticket, routeTarget(definition.on.escalated, ticketHolds(ticket, facts)), facts, at);
			} else if (definition.kind === "judge") {
				delete ticket.gates[ticket.state];
				enterTicket(next, ticket, routeTarget(definition.on.escalated, ticketHolds(ticket, facts)), facts, at);
			}
		} else if (closure && closureRoles(next).includes(caller.role)) {
			const definition = parentDefinition(next.workflow, closure);
			closure.notes.push(`${caller.role} ${raised}: ${operation.reason}`);
			if (definition?.kind === "judge") {
				delete closure.gates[closure.state];
				enterParent(next, closure, routeTarget(definition.on.escalated, parentHolds(closure)), facts, at);
			}
		} else return reject("unauthorized", "Seat does not own the closure");
	} else if (operation.op === "verdict") {
		if (!seat || caller.kind !== "seat" || caller.role !== operation.role)
			return reject("unauthorized", "Only the active gate may submit its own verdict");
		if (closure) {
			const definition = parentDefinition(next.workflow, closure),
				gate = closure.gates[closure.state],
				stamp = parentStamp(next, facts);
			const verdict = gate?.verdicts.find((item) => item.role === operation.role);
			if (definition?.kind !== "judge" || !gate || verdict?.status !== "pending" || !stamp || canonical(stamp) !== canonical(gate.stamp))
				return reject("sourceChanged", "Closure stamp changed or this judge is no longer pending");
			verdict.status = operation.ok ? "passed" : "failed";
			verdict.note = operation.note;
			if (!operation.ok) {
				closure.notes.push(operation.note);
				delete closure.gates[closure.state];
				enterParent(next, closure, routeTarget(definition.on.rejected, parentHolds(closure)), facts, at);
			} else if (stagePassed(definition.judges, gate.verdicts))
				enterParent(next, closure, routeTarget(definition.on.passed, parentHolds(closure)), facts, at);
		} else if (ticket) {
			const definition = ticketDefinition(next.workflow, ticket),
				gate = ticket.gates[ticket.state];
			const stamp =
				definition?.kind !== "judge"
					? null
					: definition.subject === "pullRequest"
						? pullRequestStamp(ticket, facts)
						: mergeCommitStamp(ticket, facts);
			const verdict = gate?.verdicts.find((item) => item.role === operation.role);
			if (
				definition?.kind !== "judge" ||
				!availableRoles(next, ticket).includes(operation.role) ||
				!gate ||
				verdict?.status !== "pending" ||
				!stamp ||
				canonical(stamp) !== canonical(gate.stamp)
			)
				return reject("sourceChanged", "Gate stamp changed or gate is no longer pending");
			verdict.status = operation.ok ? "passed" : "failed";
			verdict.note = operation.note;
			note(ticket, { kind: "seat", role: operation.role }, "finding", operation.note, at);
			if (!operation.ok) {
				delete ticket.gates[ticket.state];
				enterTicket(next, ticket, routeTarget(definition.on.rejected, ticketHolds(ticket, facts)), facts, at);
			} else if (stagePassed(definition.judges, gate.verdicts))
				enterTicket(next, ticket, routeTarget(definition.on.passed, ticketHolds(ticket, facts)), facts, at);
		}
	} else return reject("invalidTransition", "Operation does not change a ticket");
	reconcile(next, facts, at);
	next.version++;
	return { ok: true, value: next };
}
