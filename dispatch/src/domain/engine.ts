import { formatMarker } from "../meerkat/markers.ts";
import { settlement } from "../meerkat/settlement.ts";
import {
	bodyHash,
	canonical,
	contains,
	digest,
	exactClosingBody,
	exactTreeClosingBody,
	isTreeTarget,
	nextId,
	refKey,
	repoKey,
	sameRef,
	sameRepo,
	sameTarget,
	targetHead,
	treeBufferBranch,
} from "./identity.ts";
import { contractRiskTier } from "./meta.ts";
import {
	type Action,
	type Agenda,
	type Caller,
	type ClosureGate,
	type ConveneInput,
	type DeepReadonly,
	type DomainError,
	draftAgenda,
	type Effect,
	type EffectResult,
	type Entry,
	type EscalationCause,
	type Facts,
	type GhcGateFacts,
	type GhcProbe,
	type IssueRef,
	type MeerkatAsk,
	type MeerkatContext,
	type MergeCommitStamp,
	type NoteAuthor,
	type ParentStamp,
	type PortError,
	type PortInput,
	type PrRef,
	type PrSnapshot,
	type PullRequestStamp,
	type ReadonlyAgenda,
	type Repo,
	type Result,
	type Role,
	type RulingKind,
	type Sha,
	type Suspension,
	type Target,
	type Ticket,
	type Tier,
	type TreePrRecord,
	type WorkerStarted,
	type Workflow,
} from "./model.ts";
import { validateTopology } from "./parse.ts";
import {
	ASKING,
	type Branch,
	type Condition,
	ESCALATE,
	ESCALATED,
	type Judge,
	type Observe,
	openVerdicts,
	type ParentAction,
	type ParentState,
	pendingRoles,
	REPLACED,
	routeTarget,
	type SeatOptions,
	SUSPENDED_ON_GRAPH,
	stagePassed,
	type TicketState,
	ticketStateUsesGhc,
	UNIMPLEMENTED,
	workflowUsesGhc,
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
function escalateTicket(ticket: Ticket, text: string, at: number, kind: NoteKind): void {
	ticket.revision++;
	ticket.gates = approvals(ticket.gates);
	ticket.state = ESCALATED;
	ticket.ask = null;
	note(ticket, SYSTEM, kind, text, at);
}
function escalateClosure(closure: ClosureGate, text: string): void {
	closure.revision++;
	closure.gates = approvals(closure.gates);
	closure.state = ESCALATED;
	closure.notes.push(text);
}
export function enqueue(state: Agenda, ticketId: string, action: Action, origin: Effect["origin"]): Effect {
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
	if (base?.state.kind === "present") return base.state.isDefault;
	return repo !== undefined && repo.defaultBranch === target.base;
}
function matchesIssueClosing(pr: PrSnapshot, issue: IssueRef, target: Target, facts: Facts): boolean {
	if (!exactClosingBody(pr.body, issue, pr.ref.repo)) return false;
	if (!targetIsDefault(facts, target)) return true;
	return pr.closes.length === 1 && sameRef(pr.closes[0]!, issue);
}
function isTreeMode(state: ReadonlyAgenda): boolean {
	return state.workflow.deliveryMode === "tree" && state.parent !== null;
}
function isTreeTicket(state: ReadonlyAgenda, ticket: ReadonlyTicket): boolean {
	return state.parent !== null && (isTreeTarget(state.parent, ticket.target) || state.workflow.deliveryMode === "tree");
}
function targetBranchPending(state: ReadonlyAgenda, target: DeepReadonly<Target>): boolean {
	return state.effects.some(
		(effect) =>
			effect.action.kind === "ensureBranch" &&
			sameRepo(effect.action.repo, target.repo) &&
			effect.action.branch === target.base &&
			effect.state.kind !== "confirmed" &&
			effect.state.kind !== "cancelled",
	);
}
function repoLandedViaTreePr(closure: DeepReadonly<ClosureGate> | null, repo: Repo, facts: Facts): boolean {
	const snap = repoSnapshot(facts, repo);
	if (!snap || !closure) return false;
	const record = (closure.treePrs ?? []).find((item) => sameRepo(item.repo, repo));
	if (!record?.pr || !record.mergeSha || record.baseBranch !== snap.defaultBranch) return false;
	return contains(facts, repo, record.mergeSha, snap.defaultHead);
}
function repoLandedDirectly(state: ReadonlyAgenda, repo: Repo, facts: Facts): boolean {
	const snap = repoSnapshot(facts, repo);
	if (!snap) return false;
	for (const ticket of state.tickets) {
		if (ticket.terminal?.kind !== "merged" || !sameRepo(ticket.target.repo, repo)) continue;
		if (!contains(facts, repo, ticket.terminal.mergeSha, snap.defaultHead)) return false;
	}
	return true;
}
function unlandedNonDefaultProblem(state: ReadonlyAgenda, closure: DeepReadonly<ClosureGate> | null, facts: Facts): string | null {
	for (const ticket of state.tickets) {
		if (ticket.terminal?.kind !== "merged") continue;
		const snap = repoSnapshot(facts, ticket.target.repo);
		if (!snap) return `repository ${repoKey(ticket.target.repo)} is unavailable to verify landing on default branch`;
		if (ticket.target.base === snap.defaultBranch) continue;
		const landedViaTreePr = repoLandedViaTreePr(closure, ticket.target.repo, facts);
		const landedDirectly = contains(facts, ticket.target.repo, ticket.terminal.mergeSha, snap.defaultHead);
		if (!landedViaTreePr && !landedDirectly)
			return `ticket ${ticket.id} merged to non-default branch ${ticket.target.base} in ${repoKey(ticket.target.repo)} has not landed on ${snap.defaultBranch}`;
	}
	return null;
}
function expectedTreeCloses(state: ReadonlyAgenda, repo: Repo, isRoot: boolean, facts: Facts): IssueRef[] {
	const refs: IssueRef[] = [];
	for (const ticket of state.tickets) {
		if (ticket.state === UNIMPLEMENTED || ticket.state === REPLACED) continue;
		if (!sameRepo(ticket.issue.repo, repo)) continue;
		const issue = facts.issues.find((item) => sameRef(item.ref, ticket.issue));
		if (issue?.state === "open") refs.push(ticket.issue);
	}
	if (isRoot && state.parent) {
		const parent = facts.issues.find((item) => sameRef(item.ref, state.parent!));
		if (parent?.state === "open") refs.push(state.parent);
	}
	refs.sort((a, b) => refKey(a).toLowerCase().localeCompare(refKey(b).toLowerCase()));
	return refs;
}
function formatTreePrBody(root: IssueRef, closes: readonly IssueRef[], ticketsInRepo: readonly ReadonlyTicket[]): string {
	const lines = [`Tree ${refKey(root)}`, "", "## 摘要", ""];
	if (ticketsInRepo.length) {
		for (const ticket of ticketsInRepo) lines.push(`- ${refKey(ticket.issue)} (${ticket.id})`);
	} else {
		lines.push(`- Land ${treeBufferBranch(root)} for ${refKey(root)}`);
	}
	if (closes.length) {
		lines.push("", "## 关闭", "");
		for (const issue of closes) lines.push(`Closes ${refKey(issue)}`);
	}
	return lines.join("\n");
}
function touchedTreeRepos(state: ReadonlyAgenda, facts: Facts): Repo[] {
	if (!state.parent) return [];
	const buffer = treeBufferBranch(state.parent);
	const list: Repo[] = [];
	const add = (repo: Repo) => {
		if (!list.some((item) => sameRepo(item, repo))) list.push(repo);
	};
	for (const ticket of state.tickets) {
		if (ticket.terminal?.kind === "merged" || isTreeTarget(state.parent, ticket.target)) add(ticket.target.repo);
		if (ticket.state !== UNIMPLEMENTED && ticket.state !== REPLACED) {
			const issue = facts.issues.find((item) => sameRef(item.ref, ticket.issue));
			if (issue?.state === "open") add(ticket.issue.repo);
		}
	}
	for (const record of state.closure?.treePrs ?? []) add(record.repo);
	const parentBuffer = targetHead(facts, { repo: state.parent.repo, base: buffer });
	const hasRootOpenChild = state.tickets.some(
		(ticket) =>
			ticket.state !== UNIMPLEMENTED &&
			ticket.state !== REPLACED &&
			sameRepo(ticket.issue.repo, state.parent!.repo) &&
			facts.issues.find((item) => sameRef(item.ref, ticket.issue))?.state === "open",
	);
	if (parentBuffer !== null || hasRootOpenChild) add(state.parent.repo);
	const nonRoot = list
		.filter((repo) => !sameRepo(repo, state.parent!.repo))
		.sort((a, b) => repoKey(a).toLowerCase().localeCompare(repoKey(b).toLowerCase()));
	const root = list.find((repo) => sameRepo(repo, state.parent!.repo));
	return root ? [...nonRoot, root] : nonRoot;
}
function sourcePr(ticket: ReadonlyTicket, facts: Facts): PrSnapshot | undefined {
	return ticket.pr?.ref ? facts.prs.find((pr) => sameRef(pr.ref, ticket.pr!.ref!)) : undefined;
}
function sourceGhc(ticket: ReadonlyTicket, facts: Facts): GhcGateFacts["result"] | undefined {
	const pr = sourcePr(ticket, facts);
	return pr ? facts.ghc?.find((gate) => sameRef(gate.pr, pr.ref) && gate.head === pr.head)?.result : undefined;
}
function ticketHolds(state: ReadonlyAgenda, ticket: ReadonlyTicket, facts: Facts): Holds {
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
			case "ghc":
				return sourceGhc(ticket, facts)?.kind === condition.is;
			case "inTree":
				return (state.parent !== null && isTreeTarget(state.parent, ticket.target)) === condition.is;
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
			case "ghc":
			case "inTree":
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
	const tree = isTreeMode(state);
	const targets: Ticket["target"][] = [];
	const children: { id: string; issue: Ticket["issue"]; terminal: NonNullable<Ticket["terminal"]> }[] = [];
	for (const ticket of state.tickets) {
		const issue = facts.issues.find((issue) => sameRef(issue.ref, ticket.issue));
		if (!issue || issue.bodyHash !== ticket.contract.bodyHash || !ticket.terminal) return null;
		if (!tree && issue.state !== "closed") return null;
		const head = targetHead(facts, ticket.target);
		if (!tree) {
			if (!head) return null;
			if (ticket.terminal.kind === "merged" && !contains(facts, ticket.target.repo, ticket.terminal.mergeSha, head)) return null;
		} else {
			const snap = repoSnapshot(facts, ticket.target.repo);
			if (!snap) return null;
			if (ticket.terminal.kind === "merged") {
				const inTarget = head !== null && contains(facts, ticket.target.repo, ticket.terminal.mergeSha, head);
				const inDefault = contains(facts, ticket.target.repo, ticket.terminal.mergeSha, snap.defaultHead);
				const inTreePr = repoLandedViaTreePr(state.closure, ticket.target.repo, facts);
				if (!inTarget && !inDefault && !inTreePr) return null;
			}
		}
		if (!targets.some((item) => sameTarget(item, ticket.target))) targets.push(ticket.target);
		children.push({ id: ticket.id, issue: ticket.issue, terminal: ticket.terminal });
	}
	if (!tree) {
		return {
			kind: "parent",
			parent: state.parent,
			bodyHash: parent.bodyHash,
			children,
			targets,
			rulingsHash: digest(state.closure?.rulings ?? []),
		};
	}
	const buffer = treeBufferBranch(state.parent);
	const heads: { repo: Repo; base: string; head: Sha }[] = [];
	for (const repo of touchedTreeRepos(state, facts)) {
		const snap = repoSnapshot(facts, repo);
		if (!snap) return null;
		const bufferHead = targetHead(facts, { repo, base: buffer });
		const landedRecord = (state.closure?.treePrs ?? []).find(
			(item) => sameRepo(item.repo, repo) && item.mergeSha !== null && item.head !== null,
		);
		const landedInDefault = landedRecord !== undefined && contains(facts, repo, landedRecord.mergeSha!, snap.defaultHead);
		if (landedInDefault && (bufferHead === null || bufferHead === landedRecord.head)) {
			heads.push({ repo, base: buffer, head: landedRecord.head! });
		} else if (bufferHead !== null) {
			heads.push({ repo, base: buffer, head: bufferHead });
		} else {
			heads.push({ repo, base: snap.defaultBranch, head: snap.defaultHead });
		}
	}
	return {
		kind: "parent",
		parent: state.parent,
		bodyHash: parent.bodyHash,
		children,
		targets,
		heads,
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
function mergeProblem(state: ReadonlyAgenda, ticket: ReadonlyTicket, facts: Facts, requires: readonly string[]): string | null {
	const stamp = pullRequestStamp(ticket, facts);
	if (!stamp) return "the pull request is not an open PR that closes exactly this issue at its target";
	for (const name of requires)
		if (!approved(state.workflow.ticket.states[name], ticket.gates[name], stamp))
			return `${name} has not approved the current pull request`;
	for (const [name, gate] of Object.entries(ticket.gates))
		if (gate.stamp.kind === "pullRequest" && !approved(state.workflow.ticket.states[name], gate, stamp))
			return `${name} approved a different pull request fingerprint`;
	return null;
}
function closeProblem(state: ReadonlyAgenda, ticket: ReadonlyTicket, facts: Facts, requires: readonly string[]): string | null {
	const terminal = ticket.terminal,
		issue = facts.issues.find((issue) => sameRef(issue.ref, ticket.issue));
	if (terminal?.kind === "noCode")
		return terminal.bodyHash === issue?.bodyHash ? null : "the noCode ruling no longer matches the issue contract";
	if (terminal?.kind !== "merged") return "the ticket has neither a merged PR nor a noCode ruling";
	const stamp = mergeCommitStamp(ticket, facts);
	if (!stamp) return "the merge commit or its contract is not present in the target";
	for (const name of requires)
		if (!approved(state.workflow.ticket.states[name], ticket.gates[name], stamp))
			return `${name} has not approved the current merge commit`;
	for (const [name, gate] of Object.entries(ticket.gates))
		if (gate.stamp.kind === "mergeCommit" && !approved(state.workflow.ticket.states[name], gate, stamp))
			return `${name} approved a different merge fingerprint`;
	return null;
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
		if (!approved(state.workflow.parent.states[name], closure.gates[name], stamp)) return `${name} has not approved the current children`;
	for (const [name, gate] of Object.entries(closure.gates))
		if (!approved(state.workflow.parent.states[name], gate, stamp)) return `${name} approved different children`;
	return null;
}
function closeParentProblem(
	state: ReadonlyAgenda,
	closure: DeepReadonly<ClosureGate>,
	facts: Facts,
	requires: readonly string[],
): string | null {
	const unlanded = unlandedNonDefaultProblem(state, closure, facts);
	if (unlanded) return unlanded;
	for (const ticket of state.tickets) {
		if (ticket.state === UNIMPLEMENTED || ticket.state === REPLACED) continue;
		const issue = facts.issues.find((item) => sameRef(item.ref, ticket.issue));
		if (issue?.state !== "closed") return `child issue ${refKey(ticket.issue)} is not closed`;
	}
	return parentApprovalProblem(state, closure, facts, requires);
}
function finalProblem(state: ReadonlyAgenda, ticket: ReadonlyTicket, facts: Facts): string | null {
	const issue = facts.issues.find((issue) => sameRef(issue.ref, ticket.issue)),
		terminal = ticket.terminal,
		tree = isTreeTicket(state, ticket);
	if (!issue) return "the issue is unavailable";
	if (!tree && issue.state !== "closed") return "the issue is not closed";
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
			if (head && contains(facts, ticket.target.repo, terminal.mergeSha, head)) return null;
			if (tree) {
				const snap = repoSnapshot(facts, ticket.target.repo);
				if (repoLandedViaTreePr(state.closure, ticket.target.repo, facts)) return null;
				if (snap && contains(facts, ticket.target.repo, terminal.mergeSha, snap.defaultHead)) return null;
			}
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
	const holds = ticketHolds(state, ticket, facts);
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
	const ghc = observe.ghcFailed === undefined ? undefined : sourceGhc(ticket, facts);
	if (ghc?.kind === "unknown") {
		escalateTicket(pass.ticket(index).ticket, `The ghc gate cannot be verified: ${ghc.reason}`, at, "ghc");
		return true;
	}
	const ghcFailed = ghc?.kind === "failing" && observe.ghcFailed !== undefined ? { route: observe.ghcFailed, gate: ghc } : null;
	const drifted = pr.head !== ticket.pr.head || pr.body !== ticket.pr.body || pr.title !== ticket.pr.title;
	if (!drifted && pr.checks.kind !== "failing" && !ghcFailed && pr.mergeable !== "no" && pr.mergeable !== "behind") return false;
	const { state, ticket: writable } = pass.ticket(index);
	if (drifted) {
		writable.pr = { ...writable.pr!, head: pr.head, title: pr.title, body: pr.body };
		for (const [name, gate] of Object.entries(writable.gates)) if (gate.stamp.kind === "pullRequest") delete writable.gates[name];
		note(writable, SYSTEM, "sourceChange", `Open PR changed to head ${pr.head}; gates restart on the new fingerprint.`, at);
	}
	if (ghcFailed) note(writable, SYSTEM, "ghc", JSON.stringify(ghcFailed.gate), at);
	if (pr.checks.kind === "failing") {
		note(writable, SYSTEM, "checks", JSON.stringify(pr.checks), at);
		enterTicket(state, writable, observe.checksFailed, facts, at);
		return true;
	}
	if (ghcFailed) {
		enterTicket(state, writable, ghcFailed.route, facts, at);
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
	const holds = ticketHolds(state, ticket, facts);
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
		case "action": {
			if (definition.action.kind !== "merge") return;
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
	for (const ticket of state.tickets) {
		if (ticket.state === UNIMPLEMENTED || ticket.state === REPLACED) continue;
		const issue = facts.issues.find((item) => sameRef(item.ref, ticket.issue));
		if (issue?.state !== "closed") return `child issue ${refKey(ticket.issue)} is not closed`;
	}
	const unlanded = unlandedNonDefaultProblem(state, closure, facts);
	if (unlanded) return unlanded;
	const stamp = parentStamp(state, facts);
	return stamp && canonical(stamp) === canonical(closure.stamp) ? null : "the children, their terminals or targets changed";
}
function hasLiveTreeEffect(
	state: ReadonlyAgenda,
	closureId: string,
	origin: { state: string; revision: number },
	kind: "publishTreePr" | "mergeTreePr",
	repo: Repo,
): boolean {
	return liveFromEntry(state, closureId, origin).some(
		(effect) => effect.action.kind === kind && sameRepo(effect.action.repo, repo) && effect.state.kind !== "confirmed",
	);
}
function hasLiveCloseIssueEffect(
	state: ReadonlyAgenda,
	closureId: string,
	origin: { state: string; revision: number },
	issue: IssueRef,
): boolean {
	return liveFromEntry(state, closureId, origin).some(
		(effect) =>
			effect.action.kind === "setIssueState" &&
			!effect.action.open &&
			sameRef(effect.action.issue, issue) &&
			effect.state.kind !== "confirmed",
	);
}
function syncTreePrPlan(state: Agenda, closure: ClosureGate, facts: Facts): string | null {
	if (!state.parent) return "agenda has no parent issue";
	const buffer = treeBufferBranch(state.parent);
	const repos = touchedTreeRepos(state, facts);
	const next: TreePrRecord[] = [];
	for (const repo of repos) {
		const isRoot = sameRepo(repo, state.parent.repo);
		const snap = repoSnapshot(facts, repo);
		if (!snap) return `repository ${repoKey(repo)} is unavailable`;
		const bufferHead = targetHead(facts, { repo, base: buffer });
		const existing = (closure.treePrs ?? []).find((item) => sameRepo(item.repo, repo));
		if (existing?.mergeSha !== null && existing !== undefined) {
			if (!contains(facts, repo, existing.mergeSha, snap.defaultHead))
				return `merged tree PR for ${repoKey(repo)} is no longer in ${snap.defaultBranch}`;
			next.push(existing);
			continue;
		}
		if (bufferHead !== null && bufferHead !== snap.defaultHead) {
			if (existing) {
				existing.baseBranch = snap.defaultBranch;
				existing.head = bufferHead;
				next.push(existing);
			} else {
				const openExisting = facts.prs.find(
					(pr) =>
						pr.state.kind === "open" &&
						sameRepo(pr.headRepo, repo) &&
						pr.headBranch === buffer &&
						sameTarget(pr.target, { repo, base: snap.defaultBranch }),
				);
				next.push({
					repo,
					isRoot,
					headBranch: buffer,
					baseBranch: snap.defaultBranch,
					pr: openExisting?.ref ?? null,
					head: bufferHead,
					mergeSha: null,
					mergedAt: null,
				});
			}
			continue;
		}
		if (!repoLandedDirectly(state, repo, facts))
			return `buffer branch ${buffer} in ${repoKey(repo)} has no unlanded diff, yet merged child commits are not in ${snap.defaultBranch}`;
		if (existing) next.push(existing);
	}
	closure.treePrs = next;
	return null;
}
function nonRootLandedProblem(state: ReadonlyAgenda, closure: DeepReadonly<ClosureGate>, facts: Facts): string | null {
	if (!state.parent) return "agenda has no parent issue";
	for (const record of closure.treePrs ?? []) {
		if (record.isRoot) continue;
		const snap = repoSnapshot(facts, record.repo);
		if (!snap) return `non-root repository ${repoKey(record.repo)} is unavailable`;
		if (!record.mergeSha || !contains(facts, record.repo, record.mergeSha, snap.defaultHead))
			return `non-root repository ${repoKey(record.repo)} has not landed on ${snap.defaultBranch}`;
	}
	for (const ticket of state.tickets) {
		if (ticket.terminal?.kind === "merged" && !sameRepo(ticket.target.repo, state.parent.repo)) {
			const snap = repoSnapshot(facts, ticket.target.repo);
			if (!snap) return `non-root repository ${repoKey(ticket.target.repo)} is unavailable`;
			if (
				!repoLandedViaTreePr(closure, ticket.target.repo, facts) &&
				!contains(facts, ticket.target.repo, ticket.terminal.mergeSha, snap.defaultHead)
			)
				return `non-root ticket ${ticket.id} in ${repoKey(ticket.target.repo)} has not landed on ${snap.defaultBranch}`;
		}
		if (ticket.state !== UNIMPLEMENTED && ticket.state !== REPLACED && !sameRepo(ticket.issue.repo, state.parent.repo)) {
			const issue = facts.issues.find((item) => sameRef(item.ref, ticket.issue));
			if (issue?.state !== "closed") return `non-root child issue ${refKey(ticket.issue)} is not closed`;
		}
	}
	return null;
}
function observeAndDriveTreePr(
	state: Agenda,
	closure: ClosureGate,
	name: string,
	record: TreePrRecord,
	facts: Facts,
): "landed" | "waiting" | "escalated" {
	const parent = state.parent!;
	const snap = repoSnapshot(facts, record.repo);
	if (!snap) {
		escalateClosure(closure, `${name}: repository ${repoKey(record.repo)} is unavailable.`);
		return "escalated";
	}
	const origin = { state: name, revision: closure.revision };
	if (record.mergeSha !== null) {
		if (!contains(facts, record.repo, record.mergeSha, snap.defaultHead)) {
			escalateClosure(closure, `${name}: merged tree PR for ${repoKey(record.repo)} is no longer contained in ${snap.defaultBranch}.`);
			return "escalated";
		}
		return expectedTreeCloses(state, record.repo, record.isRoot, facts).length === 0 ? "landed" : "waiting";
	}
	const expectedCloses = expectedTreeCloses(state, record.repo, record.isRoot, facts);
	const ticketsInRepo = state.tickets.filter((ticket) => sameRepo(ticket.target.repo, record.repo) && ticket.terminal?.kind === "merged");
	if (record.pr === null) {
		if (!record.head) {
			escalateClosure(closure, `${name}: missing buffer head for ${repoKey(record.repo)}.`);
			return "escalated";
		}
		if (!hasLiveTreeEffect(state, closure.id, origin, "publishTreePr", record.repo)) {
			enqueue(
				state,
				closure.id,
				{
					kind: "publishTreePr",
					parent,
					repo: record.repo,
					headBranch: record.headBranch,
					head: record.head,
					baseBranch: record.baseBranch,
					pr: null,
					expectedBodyHash: null,
					title: `Tree ${refKey(parent)}`,
					body: formatTreePrBody(parent, expectedCloses, ticketsInRepo),
				},
				origin,
			);
		}
		return "waiting";
	}
	const pr = facts.prs.find((item) => sameRef(item.ref, record.pr!));
	if (!pr) {
		escalateClosure(closure, `${name}: tree PR ${refKey(record.pr)} is missing from GitHub.`);
		return "escalated";
	}
	if (pr.state.kind === "merged") {
		if (
			sameTarget(pr.target, { repo: record.repo, base: record.baseBranch }) &&
			contains(facts, record.repo, pr.state.sha, snap.defaultHead)
		) {
			record.mergeSha = pr.state.sha;
			record.mergedAt = pr.state.at;
			return expectedTreeCloses(state, record.repo, record.isRoot, facts).length === 0 ? "landed" : "waiting";
		}
		escalateClosure(closure, `${name}: tree PR ${refKey(pr.ref)} merged to an unexpected target or is not in ${record.baseBranch}.`);
		return "escalated";
	}
	if (pr.state.kind !== "open") {
		escalateClosure(closure, `${name}: tree PR ${refKey(pr.ref)} was closed without merging.`);
		return "escalated";
	}
	if (!sameTarget(pr.target, { repo: record.repo, base: record.baseBranch }) || pr.headBranch !== record.headBranch) {
		escalateClosure(closure, `${name}: tree PR ${refKey(pr.ref)} branch or base target changed.`);
		return "escalated";
	}
	if (!exactTreeClosingBody(pr.body, parent, expectedCloses, record.repo)) {
		escalateClosure(closure, `${name}: tree PR ${refKey(pr.ref)} body does not match required Tree header and Closes set.`);
		return "escalated";
	}
	if (pr.checks.kind === "failing") {
		escalateClosure(closure, `${name}: tree PR ${refKey(pr.ref)} checks failed: ${JSON.stringify(pr.checks)}`);
		return "escalated";
	}
	if (pr.checks.kind === "unknown") {
		escalateClosure(closure, `${name}: tree PR ${refKey(pr.ref)} checks cannot be verified: ${pr.checks.reason}`);
		return "escalated";
	}
	if (pr.mergeable === "no") {
		escalateClosure(closure, `${name}: tree PR ${refKey(pr.ref)} conflicts with ${record.baseBranch}.`);
		return "escalated";
	}
	if (pr.mergeable === "behind") {
		escalateClosure(closure, `${name}: tree PR ${refKey(pr.ref)} is behind ${record.baseBranch}.`);
		return "escalated";
	}
	if (pr.mergeable === "draft") {
		escalateClosure(closure, `${name}: tree PR ${refKey(pr.ref)} is a draft.`);
		return "escalated";
	}
	if (workflowUsesGhc(state.workflow)) {
		const lint = facts.ghc?.find((gate) => sameRef(gate.pr, pr.ref) && gate.head === pr.head)?.result;
		if (lint?.kind === "failing") {
			escalateClosure(closure, `${name}: tree PR ${refKey(pr.ref)} failed ghc lint: ${JSON.stringify(lint)}`);
			return "escalated";
		}
		if (lint?.kind === "unknown") {
			escalateClosure(closure, `${name}: tree PR ${refKey(pr.ref)} ghc lint could not be verified: ${lint.reason}`);
			return "escalated";
		}
		if (!record.isRoot) {
			if (lint?.kind !== "passing") return "waiting";
		} else {
			const treeGhc = facts.treeGhc && sameRef(facts.treeGhc.root, parent) ? facts.treeGhc.result : undefined;
			if (treeGhc?.kind === "failing") {
				escalateClosure(closure, `${name}: tree ${refKey(parent)} failed ghc merge-ready --tree: ${JSON.stringify(treeGhc)}`);
				return "escalated";
			}
			if (treeGhc?.kind === "unknown") {
				escalateClosure(closure, `${name}: tree ${refKey(parent)} ghc merge-ready --tree could not be verified: ${treeGhc.reason}`);
				return "escalated";
			}
			if (treeGhc?.kind !== "passing") return "waiting";
		}
	}
	if (pr.checks.kind !== "passing" || pr.mergeable !== "yes") return "waiting";
	for (const ticket of ticketsInRepo) {
		if (ticket.terminal?.kind === "merged" && !contains(facts, record.repo, ticket.terminal.mergeSha, pr.head)) {
			escalateClosure(
				closure,
				`${name}: merged child ${ticket.id} (${ticket.terminal.mergeSha}) is not contained in tree PR ${refKey(pr.ref)} head ${pr.head}.`,
			);
			return "escalated";
		}
	}
	if (!hasLiveTreeEffect(state, closure.id, origin, "mergeTreePr", record.repo)) {
		enqueue(
			state,
			closure.id,
			{
				kind: "mergeTreePr",
				parent,
				repo: record.repo,
				pr: pr.ref,
				head: pr.head,
				baseBranch: record.baseBranch,
				stampHash: digest(closure.stamp),
			},
			origin,
		);
	}
	return "waiting";
}
function stepLandTree(
	state: Agenda,
	closure: ClosureGate,
	name: string,
	action: DeepReadonly<Extract<ParentAction, { kind: "landTree" }>>,
	definition: DeepReadonly<Extract<ParentState, { kind: "action" }>>,
	facts: Facts,
	holds: Holds,
): string | null {
	const approval = parentApprovalProblem(state, closure, facts, action.requires);
	const parent = state.parent ? facts.issues.find((issue) => sameRef(issue.ref, state.parent!)) : undefined;
	if (approval || !parent) {
		escalateClosure(closure, `${name} cannot land tree: ${approval ?? "the parent issue is unavailable"}.`);
		return null;
	}
	const planned = syncTreePrPlan(state, closure, facts);
	if (planned) {
		escalateClosure(closure, `${name} cannot land tree: ${planned}.`);
		return null;
	}
	const origin = { state: name, revision: closure.revision };
	if (action.phase === "nonRoot") {
		let allLanded = true;
		const treePrs = closure.treePrs ?? [];
		for (const record of treePrs) {
			if (record.isRoot) continue;
			const status = observeAndDriveTreePr(state, closure, name, record, facts);
			if (status === "escalated") return null;
			if (status !== "landed") allLanded = false;
		}
		for (const ticket of state.tickets) {
			if (ticket.state === UNIMPLEMENTED || ticket.state === REPLACED) continue;
			if (sameRepo(ticket.issue.repo, parent.ref.repo)) continue;
			if (treePrs.some((record) => sameRepo(record.repo, ticket.issue.repo))) continue;
			const issue = facts.issues.find((item) => sameRef(item.ref, ticket.issue));
			if (issue?.state === "open") {
				allLanded = false;
				if (!hasLiveCloseIssueEffect(state, closure.id, origin, issue.ref))
					enqueue(
						state,
						closure.id,
						{ kind: "setIssueState", issue: issue.ref, open: false, bodyHash: issue.bodyHash, afterEvent: issue.lastReopen?.id ?? null },
						origin,
					);
			}
		}
		return allLanded ? routeTarget(definition.on.done, holds) : null;
	}
	const nonRootProblem = nonRootLandedProblem(state, closure, facts);
	if (nonRootProblem) {
		escalateClosure(closure, `${name} cannot land root repo: ${nonRootProblem}.`);
		return null;
	}
	const rootRecord = (closure.treePrs ?? []).find((record) => record.isRoot);
	if (rootRecord) {
		const status = observeAndDriveTreePr(state, closure, name, rootRecord, facts);
		if (status === "escalated") return null;
		if (status !== "landed") return null;
		const stillOpen = state.tickets.some(
			(ticket) =>
				ticket.state !== UNIMPLEMENTED &&
				ticket.state !== REPLACED &&
				facts.issues.find((item) => sameRef(item.ref, ticket.issue))?.state !== "closed",
		);
		if (stillOpen || parent.state !== "closed") return null;
		return routeTarget(definition.on.done, holds);
	}
	let pendingClose = false;
	for (const ticket of state.tickets) {
		if (ticket.state === UNIMPLEMENTED || ticket.state === REPLACED) continue;
		const issue = facts.issues.find((item) => sameRef(item.ref, ticket.issue));
		if (issue?.state === "open") {
			pendingClose = true;
			if (!hasLiveCloseIssueEffect(state, closure.id, origin, issue.ref))
				enqueue(
					state,
					closure.id,
					{ kind: "setIssueState", issue: issue.ref, open: false, bodyHash: issue.bodyHash, afterEvent: issue.lastReopen?.id ?? null },
					origin,
				);
		}
	}
	if (parent.state === "open") {
		pendingClose = true;
		if (!hasLiveCloseIssueEffect(state, closure.id, origin, parent.ref))
			enqueue(
				state,
				closure.id,
				{ kind: "setIssueState", issue: parent.ref, open: false, bodyHash: parent.bodyHash, afterEvent: parent.lastReopen?.id ?? null },
				origin,
			);
	}
	return pendingClose ? null : routeTarget(definition.on.done, holds);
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
		case "action": {
			if (definition.action.kind === "landTree") return stepLandTree(state, closure, name, definition.action, definition, facts, holds);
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
			rulings: [],
			notes: [],
			treePrs: [],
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
		enterParent(writable, gate, writable.workflow.parent.initial, facts, at);
		return;
	}
	const definition = parentDefinition(state.workflow, closure);
	if (definition?.kind === "action" && definition.action.kind === "landTree") {
		const candidate = draftAgenda(state);
		const candidateDef = parentDefinition(candidate.workflow, candidate.closure!);
		if (candidateDef?.kind === "action" && candidateDef.action.kind === "landTree") {
			const next = stepLandTree(
				candidate,
				candidate.closure!,
				candidate.closure!.state,
				candidateDef.action,
				candidateDef,
				facts,
				parentHolds(candidate.closure!),
			);
			if (next) enterParent(candidate, candidate.closure!, next, facts, at);
			if (canonical(candidate) !== canonical(state)) {
				const writable = pass.write();
				writable.nextId = candidate.nextId;
				writable.closure = candidate.closure;
				writable.effects = candidate.effects;
			}
		}
		return;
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
	if (!definition || !dependenciesDone(state, ticket) || targetBranchPending(state, ticket.target)) return [];
	switch (definition.kind) {
		case "work":
			return [definition.role];
		case "judge": {
			const gate = ticket.gates[ticket.state];
			return gate ? pendingRoles(definition.judges, gate.verdicts) : [];
		}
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
	return (
		!ticket.started &&
		definition !== null &&
		definition.kind !== "final" &&
		dependenciesDone(state, ticket) &&
		!targetBranchPending(state, ticket.target)
	);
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
export function ghcProbes(state: ReadonlyAgenda, facts: Facts): GhcProbe[] {
	return state.tickets.flatMap((ticket) => {
		const definition = ticketDefinition(state.workflow, ticket),
			pr = sourcePr(ticket, facts);
		return definition && ticketStateUsesGhc(definition) && !ticket.terminal && pr?.state.kind === "open"
			? [{ pr: pr.ref, issue: ticket.issue, head: pr.head }]
			: [];
	});
}
export type GhcTreePrLintProbe = { readonly pr: PrRef; readonly head: Sha };
export function ghcTreePrLintProbes(state: ReadonlyAgenda, facts: Facts): GhcTreePrLintProbe[] {
	const closure = state.closure;
	if (!closure || !state.parent) return [];
	const definition = parentDefinition(state.workflow, closure);
	if (definition?.kind !== "action" || definition.action.kind !== "landTree" || definition.action.phase !== "nonRoot") return [];
	const probes: GhcTreePrLintProbe[] = [];
	for (const record of closure.treePrs ?? []) {
		if (record.isRoot || !record.pr || record.mergeSha !== null) continue;
		const pr = facts.prs.find((item) => sameRef(item.ref, record.pr!));
		if (pr?.state.kind === "open") probes.push({ pr: pr.ref, head: pr.head });
	}
	return probes;
}
export function ghcTreeMergeReadyProbe(state: ReadonlyAgenda, facts: Facts): IssueRef | null {
	const closure = state.closure;
	if (!closure || !state.parent) return null;
	const definition = parentDefinition(state.workflow, closure);
	if (definition?.kind !== "action" || definition.action.kind !== "landTree" || definition.action.phase !== "root") return null;
	const rootRecord = (closure.treePrs ?? []).find((item) => item.isRoot);
	if (!rootRecord?.pr || rootRecord.mergeSha !== null) return null;
	const pr = facts.prs.find((item) => sameRef(item.ref, rootRecord.pr!));
	return pr?.state.kind === "open" ? state.parent : null;
}

function enqueueEnsureBranchIfMissing(state: Agenda, ownerId: string, target: Target, facts: Facts): boolean {
	const repo = repoSnapshot(facts, target.repo);
	if (!isTreeMode(state) || !isTreeTarget(state.parent, target) || !repo) return false;
	const alreadyQueued = state.effects.some(
		(effect) =>
			effect.action.kind === "ensureBranch" &&
			sameRepo(effect.action.repo, target.repo) &&
			effect.action.branch === target.base &&
			effect.state.kind !== "cancelled",
	);
	if (!alreadyQueued)
		enqueue(
			state,
			ownerId,
			{ kind: "ensureBranch", repo: target.repo, branch: target.base, fromBranch: repo.defaultBranch, fromHead: repo.defaultHead },
			null,
		);
	return true;
}

function ticketFrom(state: Agenda, entry: Entry, facts: Facts, at: number): Result<Ticket, DomainError> {
	const source = facts.issues.find((issue) => sameRef(issue.ref, entry.issue));
	if (!source) return reject("sourceUnavailable", `Issue ${entry.id} was not returned by GitHub`);
	if (!targetHead(facts, entry.target)) {
		if (entry.adoptPr || !enqueueEnsureBranchIfMissing(state, entry.id, entry.target, facts))
			return reject("sourceUnavailable", `Target for ${entry.id} does not exist`);
	}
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

export const ESCALATES_ON_FAILURE: Readonly<Record<Action["kind"], boolean>> = {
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
	ensureBranch: true,
	publishTreePr: true,
	mergeTreePr: true,
};
export const REPLAYABLE: Readonly<Record<Action["kind"], boolean>> = {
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
	ensureBranch: false,
	publishTreePr: false,
	mergeTreePr: false,
};

export const ADMISSIBLE_CAUSE: Readonly<Record<EscalationCause, boolean>> = { infrastructure: false, contract: true, external: true };
export const ATTEMPT_BUDGET: { readonly unimplemented: number } = { unimplemented: 2 };
export const RENEWS_CONTRACT: Readonly<Record<RulingKind, boolean>> = { operational: false, normative: true };
const INFRASTRUCTURE_ESCALATION =
	"Infrastructure faults (broken CI, flaky tests, upstream code bugs, merge conflicts, tool or environment errors) are not grounds for escalation. Fix a fault inside this repository yourself and hand off; for a fault outside this ticket's scope, escalate with kind split proposing the prerequisite repair ticket.";

const RETRY_RESENDS: Readonly<Record<Action["kind"], boolean>> = {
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
	ensureBranch: false,
	publishTreePr: false,
	mergeTreePr: false,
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
			if (closure?.id !== effect.ticketId || parent?.kind !== "action") return "Parent closure gate changed";
			if (parent.action.kind === "closeParent") return closeParentProblem(state, closure, facts, parent.action.requires);
			const approval = parentApprovalProblem(state, closure, facts, parent.action.requires);
			if (approval) return approval;
			if (state.parent && sameRef(action.issue, state.parent)) return unlandedNonDefaultProblem(state, closure, facts);
			return repoLandedDirectly(state, action.issue.repo, facts)
				? null
				: `merged children in ${repoKey(action.issue.repo)} have not landed on default branch`;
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
		case "ensureBranch":
			return repoSnapshot(facts, action.repo) ? null : `Repository ${repoKey(action.repo)} is unavailable`;
		case "publishTreePr": {
			const closure = state.closure;
			if (!closure || closure.id !== effect.ticketId || !state.parent || !sameRef(state.parent, action.parent))
				return "Parent closure no longer owns tree PR publication";
			const branchSnap = facts.branches.find((item) => sameRepo(item.repo, action.repo) && item.name === action.headBranch);
			const branchHead =
				targetHead(facts, { repo: action.repo, base: action.headBranch }) ??
				(branchSnap?.state.kind === "present" ? branchSnap.state.head : null);
			if (branchHead !== action.head) return "Tree buffer branch head changed";
			const expectedCloses = expectedTreeCloses(state, action.repo, sameRepo(action.repo, action.parent.repo), facts);
			if (!exactTreeClosingBody(action.body, action.parent, expectedCloses, action.repo))
				return "Tree PR body does not match required Tree header and Closes set";
			if (action.pr) {
				const pr = facts.prs.find((item) => sameRef(item.ref, action.pr!));
				if (pr?.state.kind !== "open" || pr.bodyHash !== action.expectedBodyHash) return "Tree PR edit baseline changed";
				if (!facts.maintenance.some((item) => sameRef(item.pr, action.pr!) && item.result.kind === "maintainable"))
					return "The authenticated actor does not own an authorized editable tree PR";
			}
			return null;
		}
		case "mergeTreePr": {
			const closure = state.closure,
				parent = closure ? parentDefinition(state.workflow, closure) : null;
			if (
				!closure ||
				closure.id !== effect.ticketId ||
				!state.parent ||
				!sameRef(state.parent, action.parent) ||
				parent?.kind !== "action" ||
				parent.action.kind !== "landTree"
			)
				return "Parent closure no longer authorizes tree PR merge";
			const approval = parentApprovalProblem(state, closure, facts, parent.action.requires);
			if (approval || digest(closure.stamp) !== action.stampHash) return approval ?? "Parent closure stamp changed";
			const isRoot = sameRepo(action.repo, action.parent.repo);
			if (isRoot) {
				const nonRoot = nonRootLandedProblem(state, closure, facts);
				if (nonRoot) return nonRoot;
			}
			const pr = facts.prs.find((item) => sameRef(item.ref, action.pr));
			const expectedCloses = expectedTreeCloses(state, action.repo, isRoot, facts);
			if (
				pr?.state.kind !== "open" ||
				pr.head !== action.head ||
				!sameTarget(pr.target, { repo: action.repo, base: action.baseBranch }) ||
				pr.checks.kind !== "passing" ||
				pr.mergeable !== "yes" ||
				!exactTreeClosingBody(pr.body, action.parent, expectedCloses, action.repo)
			)
				return "Tree PR head, target, body, checks, or mergeability no longer permit merging";
			for (const item of state.tickets) {
				if (item.terminal?.kind === "merged" && sameRepo(item.target.repo, action.repo)) {
					if (!contains(facts, action.repo, item.terminal.mergeSha, pr.head))
						return `Merged child ${item.id} is not contained in tree PR head ${pr.head}`;
				}
			}
			if (workflowUsesGhc(state.workflow)) {
				if (!isRoot) {
					const lint = facts.ghc?.find((gate) => sameRef(gate.pr, pr.ref) && gate.head === pr.head)?.result;
					if (lint?.kind !== "passing") return "Tree PR ghc lint gate has not passed";
				} else {
					const treeGhc = facts.treeGhc && sameRef(facts.treeGhc.root, action.parent) ? facts.treeGhc.result : undefined;
					if (treeGhc?.kind !== "passing") return "Tree ghc merge-ready --tree gate has not passed";
				}
			}
			return null;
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
		case "ensureBranch": {
			const branchSnap = facts.branches.find((item) => sameRepo(item.repo, action.repo) && item.name === action.branch);
			const head =
				targetHead(facts, { repo: action.repo, base: action.branch }) ??
				(branchSnap?.state.kind === "present" ? branchSnap.state.head : null);
			return head ? { kind: "branchEnsured", repo: action.repo, branch: action.branch, head } : null;
		}
		case "publishTreePr": {
			const target = { repo: action.repo, base: action.baseBranch };
			const candidates = facts.prs.filter(
				(pr) =>
					(!action.pr || sameRef(pr.ref, action.pr)) &&
					pr.state.kind === "open" &&
					sameRepo(pr.headRepo, action.repo) &&
					pr.headBranch === action.headBranch &&
					pr.head === action.head &&
					sameTarget(pr.target, target) &&
					pr.title === action.title &&
					pr.body === action.body,
			);
			const pr = candidates.length === 1 ? candidates[0] : undefined;
			const maintained = pr && facts.maintenance.some((item) => sameRef(item.pr, pr.ref) && item.result.kind === "maintainable");
			return pr && maintained ? { kind: "treePrPublished", repo: action.repo, pr: pr.ref } : null;
		}
		case "mergeTreePr": {
			const snap = repoSnapshot(facts, action.repo);
			const pr = facts.prs.find((item) => sameRef(item.ref, action.pr));
			return snap &&
				pr?.state.kind === "merged" &&
				pr.head === action.head &&
				sameTarget(pr.target, { repo: action.repo, base: action.baseBranch }) &&
				contains(facts, action.repo, pr.state.sha, snap.defaultHead)
				? { kind: "treePrMerged", repo: action.repo, pr: pr.ref, mergeSha: pr.state.sha, at: pr.state.at }
				: null;
		}
	}
}
export function confirmEffect(state: Agenda, effect: Effect, result: EffectResult, facts: Facts, at: number): void {
	effect.state = { kind: "confirmed", result };
	const ticket = state.tickets.find((ticket) => ticket.id === effect.ticketId);
	if (ticket) {
		if (result.kind === "published" && ticket.pr) ticket.pr.ref = result.pr;
		if (result.kind === "merged") ticket.terminal = { kind: "merged", pr: result.pr, mergeSha: result.mergeSha, at: result.at };
	} else if (state.closure?.id === effect.ticketId) {
		const treePrs = state.closure.treePrs ?? [];
		if (result.kind === "treePrPublished") {
			const record = treePrs.find((item) => sameRepo(item.repo, result.repo));
			if (record) record.pr = result.pr;
		}
		if (result.kind === "treePrMerged") {
			const record = treePrs.find((item) => sameRepo(item.repo, result.repo));
			if (record) {
				record.pr = result.pr;
				record.mergeSha = result.mergeSha;
				record.mergedAt = result.at;
			}
		}
	}
	const origin = effect.origin;
	if (
		origin &&
		currentOrigin(state, effect) &&
		liveFromEntry(state, effect.ticketId, origin).every((item) => item.state.kind === "confirmed")
	) {
		if (ticket) {
			const definition = ticketDefinition(state.workflow, ticket);
			if (definition?.kind === "action")
				enterTicket(state, ticket, routeTarget(definition.on.done, ticketHolds(state, ticket, facts)), facts, at);
		} else if (state.closure?.id === effect.ticketId) {
			const closure = state.closure,
				definition = parentDefinition(state.workflow, closure);
			if (definition?.kind === "action" && definition.action.kind === "closeParent")
				enterParent(state, closure, routeTarget(definition.on.done, parentHolds(closure)), facts, at);
		}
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
	if (RENEWS_CONTRACT[operation.kind]) {
		closure.rulings.push({ at, summary: operation.ruling });
		closure.gates = {};
	}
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
	if (operation.noCode && !(target?.kind === "final" || (target?.kind === "action" && target.action.kind === "closeIssue")))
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
	} else if (source.bodyHash !== ticket.contract.bodyHash)
		return reject("sourceChanged", "The issue body differs from the ticket contract; only a normative ruling adopts it");
	note(ticket, MAIN, "ruling", `${operation.kind}: ${operation.ruling}`, at);
	if (operation.dependsOn) ticket.dependsOn = operation.dependsOn;
	if (operation.target) {
		if (!sameTarget(operation.target, ticket.target)) ticket.sessions = {};
		ticket.target = operation.target;
		if (!targetHead(facts, operation.target)) enqueueEnsureBranchIfMissing(next, ticket.id, operation.target, facts);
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
	if (operation.noCode && !(landed?.kind === "final" || (landed?.kind === "action" && landed.action.kind === "closeIssue")))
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
		if (targetBranchPending(next, ticket.target))
			return reject("invalidTransition", "The target buffer branch is being created; wait before launching");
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
		enterTicket(next, ticket, routeTarget(definition.on.submitted, ticketHolds(next, ticket, facts)), facts, at);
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
				else enterTicket(next, ticket, routeTarget(definition.on.escalated, ticketHolds(next, ticket, facts)), facts, at);
			} else if (definition.kind === "judge") {
				delete ticket.gates[ticket.state];
				enterTicket(next, ticket, routeTarget(definition.on.escalated, ticketHolds(next, ticket, facts)), facts, at);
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
				enterTicket(next, ticket, routeTarget(definition.on.rejected, ticketHolds(next, ticket, facts)), facts, at);
			} else if (stagePassed(definition.judges, gate.verdicts))
				enterTicket(next, ticket, routeTarget(definition.on.passed, ticketHolds(next, ticket, facts)), facts, at);
		}
	} else return reject("invalidTransition", "Operation does not change a ticket");
	reconcile(next, facts, at);
	next.version++;
	return { ok: true, value: next };
}
