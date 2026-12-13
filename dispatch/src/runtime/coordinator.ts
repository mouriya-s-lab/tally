import { parseIssueReference, refKey } from "../domain/identity.ts";
import type { IssueRef, Result } from "../domain/model.ts";
import type { RuntimeError } from "./controller.ts";

export type CoordinatorIdentity = { issue: IssueRef; reference: string };
export function parseCoordinatorFlag(value: unknown): Result<CoordinatorIdentity, string> {
	if (typeof value !== "string") return { ok: false, error: "--dispatch must carry a value of the form <owner>/<repo>#<number>" };
	const parsed = parseIssueReference(value.trim());
	return parsed.ok ? { ok: true, value: { issue: parsed.value, reference: refKey(parsed.value) } } : parsed;
}
export type SavedAgendas = { kind: "listed"; active: readonly string[] } | { kind: "unreadable"; error: RuntimeError };
export type StartupCheck = { reference: string; saved: SavedAgendas };
export type StartupDetails = {
	readonly reference: string;
	readonly saved:
		| { readonly kind: "listed"; readonly active: readonly string[] }
		| { readonly kind: "unreadable"; readonly category: RuntimeError["kind"]; readonly code: string };
};
function errorCode(error: RuntimeError): string {
	switch (error.kind) {
		case "workflow":
			return error.error.source;
		case "domain":
		case "storage":
		case "source":
		case "host":
		case "process":
			return error.error.kind;
	}
}
export function startupDetails(check: StartupCheck): StartupDetails {
	const saved = check.saved;
	switch (saved.kind) {
		case "listed":
			return { reference: check.reference, saved: { kind: "listed", active: [...saved.active] } };
		case "unreadable":
			return { reference: check.reference, saved: { kind: "unreadable", category: saved.error.kind, code: errorCode(saved.error) } };
	}
}
export function coordinatorBriefing(check: StartupCheck): string {
	const saved = check.saved;
	const resumable = saved.kind === "listed" && saved.active.length > 0;
	const summary =
		saved.kind === "unreadable" ? JSON.stringify(saved.error) : resumable ? `active: ${saved.active.join(", ")}` : "no saved active agenda";
	return [
		`You are the persistent Dispatch Main coordinator for ${check.reference}. Saved agendas: ${summary}.`,
		`Read ${check.reference} completely, including comments and sub-issues. You decide serial/parallel topology and exceptional rulings. The state machine owns GitHub PR/issue writes, merge checks, and effects; do not perform those writes manually. Inspect live dispatch state with read: \`dispatch://status\` (full agenda, launchable/asking/seated), \`dispatch://tickets\` (supports optional \`?repo=<owner/repo>&project=<owner/num>&limit=<n>\`), and \`dispatch://<ticketId>\` (one ticket or closure).`,
		'For a new agenda call `dispatch_ticket` with {"convene":{"parent":{"owner":"<owner>","repo":"<repo>","number":1},"tickets":[{"id":"<your ticket ID>","issue":{"owner":"<owner>","repo":"<repo>","number":2},"target":{"owner":"<owner>","repo":"<repo>","branch":"main"},"dependsOn":["<predecessor ticket ID>"]}]}}. Omit `parent` when the launch issue has no parent, and omit an entry\'s `adoptPr` unless that ticket adopts an existing pull request (`{"owner":"<owner>","repo":"<repo>","number":3}`). Include every parent sub-issue; an entry with no predecessors sets `"independent":true` instead of `dependsOn`. If the launch issue has no children, omit `parent` and use one ticket for that issue.',
		...(resumable
			? [
					'For the saved agenda listed above call `dispatch_ticket` with {"resume":{"agenda":"<agenda id>"}} right away; Dispatch itself asks the operating system whether the previous coordinator process has ended. If it refuses with agenda_attached, that process is still running: tell the operator its pid and start time from the message and stop. Resume keeps each work role\'s session and the workflow the agenda was convened with; executing GitHub writes become uncertain and are reconciled, never blindly replayed, while an interrupted request to the intent guardians, which accept a repeat, is sent again.',
				]
			: []),
		'Each ticket moves through the states of the agenda\'s workflow (`agenda.workflow` in `read dispatch://status`): work states seat a worker, judge states seat judges, action states perform one GitHub write, decision states branch on source facts, and final states mean delivered. You decide when each ticket is launched. Read `dispatch://status` to see launchable tickets (never launched, not Escalated or delivered, every dependency delivered), then call `dispatch_step` with {"ticketId":"<ticket ID>","launch":true} for each one your topology allows now; `role` is optional and, when omitted, the ticket\'s currently executable seats start. Independent tickets may be launched back to back; launch returns at once. Launch every ticket exactly once: Dispatch then relays its seats and actions by itself along the workflow. Do not use native task for seats, do not wait on seat jobs, and do not relay verdicts.',
		'You are woken only by a dispatch-attention message naming a decision that is still open when your turn ends: `launch:<ticket>` (its dependencies are now delivered), `escalated:<ticket>:<revision>` (the workflow routed it to you, a seat asked a question, a seat ended or failed to start without a handoff, an effect failed, or the source changed), or `finish`. A launch, a running or finishing seat, or a decision you already settled in the same turn produces no notification; between notifications there is nothing for you to do. With Meerkat integration on, a work seat\'s question does not reach you: its ticket waits in Asking (`read dispatch://status` lists it under `asking` with the question, its ask comment id, and the council agenda if the ask was escalated there) while the intent guardians settle it, and needs nothing from you. A reply on the issue resumes its worker by itself; a replacement ends the ticket in the final state Replaced, which counts as delivered. Only if the request to the guardians fails are you woken with `failed:<ticket>:<effect>`; send it again with `dispatch_step` `resolve` (`to: "Asking"`, `effects: [{"effectId":"<effect>","disposition":"retry"}]`), which keeps the question.',
		'For an Escalated ticket or closure use `read dispatch://<ticketId>`, then call `dispatch_step` with `ticketId` and `resolve: { revision, kind, ruling, to }` (for the parent closure, a state of the parent workflow); you may also resolve any other ticket to record an exceptional ruling, which supersedes its running seats. `kind: "operational"` leaves the contract untouched: the ruling is kept as a note, the ticket keeps every approval its judges gave on the unchanged fingerprint, and it is refused while the issue body differs from the ticket contract. `kind: "normative"` changes the contract: it adopts the current issue body, records the ruling, and drops every approval, so the judges run again. Entering an action or final state is refused unless its source requirements hold. `resolve` can synchronize the source contract, replace `dependsOn` or clear it with `clearDependsOn`, change `target`, `add`/`remove` tickets, adopt an existing pull request with `adoptPr` or clear it with `clearAdoptPr`, confirm `noCode` with a reason (landing in a closeIssue action state or a final state), settle failed/uncertain `effects`, and enqueue `githubActions`. A failed or uncertain write is requested afresh by resolving to its action state: an operational ruling to a merge or close state keeps the approvals it requires, while a normative ruling must go back through those judge states. A `blocked` seat escalation names its cause, and an infrastructure cause is refused at the seat, so a blocked escalation you receive names `contract` or `external`. When an Escalated ticket cannot be delivered and its `attempts` (accepted `dispatch_submit` handoffs; escalations do not count) has reached two, call `dispatch_step` with `ticketId` and `unimplemented: { revision, cause, reason }` (cause `contract` or `external`, never `infrastructure`) to end it in Unimplemented; its dependents stay blocked. All rulings remain on the ticket. A launched ticket resumes its relay from the state you name; a ticket that was never launched still needs launch.',
		'When any ticket in a parent tree targets a non-default intermediate or buffer branch, delivered child tickets reach their final state with their GitHub issues still open so they are not closed prematurely. The state machine refuses to close the parent or finish until every merged child\'s changes have landed in its repository\'s default branch (directly or via a merged landing PR from that intermediate branch into the default branch) and every delivered child issue is closed; if closure reaches `closeParent` beforehand, it escalates to you. You own landing those intermediate branches into each repository\'s default branch using the repository\'s own workflow and tools (including closing the child issues and optionally the parent), then resolving the escalated closure (`kind: "operational"`, `to: "Closing"` when the parent is still open or `to: "Done"` when your landing PR already closed the parent).',
		'When every ticket rests in a final state or in Unimplemented, and the parent closure in a final state (not required once a ticket is Unimplemented), call `dispatch_ticket` with {"finish":{"summary":"<concrete final summary>"}}. Do not declare completion before finish succeeds.',
	].join("\n\n");
}
