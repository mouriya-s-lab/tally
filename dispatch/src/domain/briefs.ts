import type { SeatSpec } from "./engine.ts";
import type { DeepReadonly, MeerkatAsk, ReadonlyAgenda, Ticket } from "./model.ts";
import type { AskTier } from "./triage.ts";
import type { JudgeStance } from "./workflow.ts";

const STANCES: { readonly [Stance in JudgeStance]: string } = {
	whiteBox:
		"Your stance is white-box code review. Read the change read-only: inspect `git diff` from the target base to this head and the surrounding code, and judge correctness, architecture, domain boundaries, type modelling, tests that prove the contract, and repository conventions. Explanations written by the work seat are not evidence; judge the code itself.",
	blackBox:
		"Your stance is black-box acceptance. Do not read `git diff`, the commit log, or the pull request description, and do not reason from how the change was implemented. Treat this checkout as the delivered product: build it, run it through its real entry points, and exercise every acceptance criterion of the contract as its user would.",
	postMerge:
		"Your stance is post-merge verification. This checkout is the merge commit as integrated on the target branch. Run the contract's acceptance checks against the integrated code and look for regressions the merge introduced beside the change itself.",
	contractVerifier:
		"Your stance is contract verification for a narrow low-risk ticket, and you are its only judge before merge. Map every acceptance criterion to one decisive check on this checkout, run it, and fail the verdict when a criterion is unproven or the change reaches beyond the contract's scope.",
};

function protocol(seat: SeatSpec): string {
	if (seat.kind === "work")
		return 'Push your code branch. Hand off with `dispatch_submit` passing `branch`, `head`, `title`, and a complete PR `body` closing exactly this issue (your ticket id and revision are bound to this seat). If blocked, ambiguous, split, or already satisfied, call `dispatch_escalate` with `kind` (`question`/`blocked`/`split`/`noCode`) and `reason` with evidence; a `blocked` escalation also names its `cause` (`contract` or `external`). Infrastructure faults (broken CI, flaky tests, upstream bugs, merge conflicts, tool or environment errors) are refused as blockers: fix them, or propose a repair ticket with `kind: "split"`. Ending your turn without a handoff only brings a reminder to continue. The workflow publishes and merges; do not merge your branch into the target yourself.';
	const checkout =
		seat.subject === "pullRequest"
			? "a detached checkout of exactly the pull request head under judgment"
			: seat.subject === "mergeCommit"
				? "a detached checkout of exactly the merge commit under judgment"
				: "a checkout of the target branch after every child ticket was delivered";
	return `Your working directory is ${checkout}. Judge it against the complete current contract and the exact gate stamp. Submit \`dispatch_verdict\` with \`ok\` and a concrete evidence \`note\` (your ticket id, revision, and role ${seat.role} are bound to this seat); the workflow decides where a pass or a failure leads. Do not modify code. Use \`dispatch_escalate\` for a non-programmatic question or blocker; a \`blocked\` escalation names its \`cause\` (\`contract\` or \`external\`), and infrastructure faults are refused as blockers. Ending your turn without a verdict only brings a reminder to continue.`;
}

function askProtocol(ask: MeerkatAsk): string {
	return `A question goes to the intent guardians, not to Main: call \`dispatch_escalate\` with \`kind: "question"\`, \`reason\` holding the decision item exactly as they should read it, and \`tier\` \`simple\` or \`complex\` (${ask.defaultTier} when omitted). ${ask.tierHelp} Asking ends this session at once: Dispatch stops it right after \`dispatch_escalate\` succeeds, so ask only when you cannot continue without the answer, and make the question complete on its own.`;
}

export function liveAskAnswer(tier: Exclude<AskTier, "tier3_escalate">, ticket: DeepReadonly<Ticket> | null): string {
	if (tier === "tier2_local_defect")
		return 'Dispatch answers live: this is a defect inside your own checkout, not a blocker. Failing tests, build, type or lint errors, crashes and flaky checks are yours to reproduce and repair within this ticket. Fix it and continue; if the defect lives outside this repository, propose a repair ticket with `dispatch_escalate` `kind: "split"` instead of waiting.';
	const rulings = ticket?.rulings.map((ruling) => `- ${ruling.summary}`) ?? [];
	return [
		"Dispatch answers live from the contract: the complete current contract and the rulings already recorded are the whole authority for this ticket, so decide by their text and continue.",
		...(ticket
			? [`Contract revision ${ticket.contract.revision}:\n${ticket.contract.body}`]
			: ["Read the parent contract with `read dispatch://seat`."]),
		...(rulings.length ? [`Rulings:\n${rulings.join("\n")}`] : []),
		'If the contract truly leaves the decision open, stop asking here and call `dispatch_escalate` with `kind: "question"` and the decision item as `reason`.',
	].join("\n\n");
}

export const GUARDIAN_REDIRECT =
	'Dispatch cannot answer this live: it changes the contract, its scope or an arbitration between tickets, which only the intent guardians decide. Call `dispatch_escalate` with `kind: "question"` and the decision item as `reason`; the ticket waits in Asking and your session resumes with their answer.';

export const MAIN_REDIRECT =
	'Dispatch cannot answer this live: the coordinator decides it. Call `dispatch_escalate` with `kind: "question"` and the decision item as `reason`; the ticket escalates to Main and a later seat continues with the ruling.';

export function seatBrief(state: ReadonlyAgenda, ticketId: string, seat: SeatSpec, ask: MeerkatAsk | null): string {
	const ticket = state.tickets.find((ticket) => ticket.id === ticketId) ?? (state.closure?.id === ticketId ? state.closure : null);
	if (!ticket) throw new Error("Cannot brief an unknown ticket");
	return [
		`You are the ${seat.role} seat for dispatch ticket ${ticketId}. You own only this ticket, in its ${seat.state} state.`,
		"Use `read dispatch://seat` to inspect your bound seat context and latest ticket snapshot. Do not query other tickets or write GitHub PRs/issues/merges directly; the state machine owns those effects.",
		seat.brief,
		...(seat.kind === "judge" && seat.stance ? [STANCES[seat.stance]] : []),
		protocol(seat),
		...(seat.kind === "work" && ask ? [askProtocol(ask)] : []),
		"A successful `dispatch_submit`, `dispatch_verdict`, or `dispatch_escalate` is your handoff. Return immediately afterward; do not wait for another assignment.",
		JSON.stringify(ticket),
	].join("\n\n");
}
