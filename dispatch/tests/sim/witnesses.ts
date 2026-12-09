import type { WitnessName } from "../replay/write-recovery.ts";

export type SeatArbitrationWitness =
	| "witnessBlockedStopThenExit"
	| "witnessOperationalRetryPreservesApproval"
	| "witnessStaleJudgeRejected"
	| "witnessMergedOnRevisedContract"
	| "witnessUnimplementedAfterExhaustion"
	| "witnessInfraRejected";
export type Requirement = "REQ-91" | "REQ-120" | "REQ-121" | "REQ-122" | "REQ-123";
export type Concern =
	| { readonly model: "writeRecovery"; readonly witness: WitnessName }
	| { readonly model: "seatArbitration"; readonly witness: SeatArbitrationWitness }
	| { readonly model: null; readonly risk: "killedCoordinatorTakeover" };
export type RegisterEntry =
	| { readonly kind: "scenario"; readonly concern: Concern; readonly cases: readonly string[] }
	| { readonly kind: "unit"; readonly concern: Concern; readonly file: string; readonly tests: readonly string[] }
	| {
			readonly kind: "drift";
			readonly concern: Concern;
			readonly model: string;
			readonly real: string;
			readonly evidence: readonly string[];
	  }
	| { readonly kind: "unreplayed"; readonly concern: Concern; readonly reason: string }
	| {
			readonly kind: "unimplemented";
			readonly concern: Concern;
			readonly requirement: Requirement;
			readonly missing: string;
			readonly real: string;
	  };

const crashAfterApply: Concern = { model: "writeRecovery", witness: "witnessCrashAfterApply" };
const reconciledAfterCrash: Concern = { model: "writeRecovery", witness: "witnessReconciledAfterCrash" };
const lateApply: Concern = { model: "writeRecovery", witness: "witnessLateApplyAfterUncertain" };
const takeover: Concern = { model: null, risk: "killedCoordinatorTakeover" };
const STATE_MACHINE = "tests/ticket-state-machine.test.ts";

export const REGISTER: readonly RegisterEntry[] = [
	{ kind: "scenario", concern: crashAfterApply, cases: ["restart-meerkat/arrived"] },
	{ kind: "scenario", concern: reconciledAfterCrash, cases: ["restart-meerkat/arrived"] },
	{ kind: "scenario", concern: lateApply, cases: ["restart-meerkat/lost"] },
	{
		kind: "drift",
		concern: lateApply,
		model: "failedIsNotShown: a write recorded as failed is never shown on GitHub",
		real: "reconcilePass closes an uncertain comment, setProjectField or requestAnswer as failed when the next read does not show it, so a late apply leaves a shown write recorded as failed until Main's retry adopts it",
		evidence: [
			"src/domain/engine.ts reconcilePass",
			"tests/sim restart-meerkat/lost",
			"tests/write-recovery-replay.test.ts ESCALATES_ON_FAILURE counterexample",
		],
	},
	{
		kind: "unreplayed",
		concern: lateApply,
		reason:
			"the fast channel replays createIssue only; once a shown uncertain write exists, the next refresh confirms it, so traces that start another write past that point are outside the serial schedule",
	},
	{
		kind: "unreplayed",
		concern: crashAfterApply,
		reason:
			"a write queued when the coordinator dies stays ready in the saved agenda, while the model drops it, so traces that crash with a queued write are outside the serial schedule",
	},
	{
		kind: "unreplayed",
		concern: reconciledAfterCrash,
		reason:
			"GitHub is substituted at GitHubPort in the fast channel; timeouts, HTTP error mapping and the gh process run only in the sim's fake gh",
	},
	{ kind: "scenario", concern: takeover, cases: ["restart"] },
	{
		kind: "unit",
		concern: takeover,
		file: "tests/controller-effects.test.ts",
		tests: ["resume refuses with agenda_attached while the coordinator process still runs, and the run stays with it"],
	},
	{
		kind: "unreplayed",
		concern: takeover,
		reason:
			"neither model has a coordinator crash for seats: seatArbitration never kills the coordinator, and writeRecovery's crash and reconcile cover interrupted writes only",
	},
	{
		kind: "unimplemented",
		concern: { model: "seatArbitration", witness: "witnessBlockedStopThenExit" },
		requirement: "REQ-120",
		missing: "a native stop hook that sends a continue nudge instead of letting a seat exit without an accepted handoff",
		real: "a seat that exits without handing off goes through DispatchController.seatExited to abandonSeat and escalates its ticket",
	},
	{
		kind: "unimplemented",
		concern: { model: "seatArbitration", witness: "witnessInfraRejected" },
		requirement: "REQ-122",
		missing: "classifying an escalation as an infrastructure fault the bridge rejects with a nudge, apart from contract or external causes",
		real: "escalate accepts blocked, split, noCode and question; none is rejected by cause",
	},
	{
		kind: "unimplemented",
		concern: { model: "seatArbitration", witness: "witnessOperationalRetryPreservesApproval" },
		requirement: "REQ-123",
		missing: "an operational ruling that resumes the merge and keeps the review approval",
		real: "resolveTicket clears every gate on any ruling, so the ticket is reviewed again",
	},
	{
		kind: "unimplemented",
		concern: { model: "seatArbitration", witness: "witnessUnimplementedAfterExhaustion" },
		requirement: "REQ-121",
		missing: "counting independent work attempts and declaring a ticket unimplemented once they run out",
		real: "no attempt budget exists; Main resolves or escalates every round by hand",
	},
	{
		kind: "unit",
		concern: { model: "seatArbitration", witness: "witnessStaleJudgeRejected" },
		file: STATE_MACHINE,
		tests: [
			"both gate approvals merge and postMerge complete the ticket",
			"a contract body change after both approvals escalates without an authorized merge",
			"an approval on another fingerprint escalates Merging and cancels its queued merge in the same pass",
			"a stale merge-commit gate restarts its judge state on the current fingerprint",
		],
	},
	{
		kind: "unit",
		concern: { model: "seatArbitration", witness: "witnessMergedOnRevisedContract" },
		file: STATE_MACHINE,
		tests: [
			"Main cannot resolve directly to merge without a passed Reviewing gate",
			"a drifted PR head after both approvals cancels the merge and escalates",
			"a removed closing keyword after both approvals escalates without an authorized merge",
			"a failed parent close can be cancelled through resolve and the parent re-reviewed",
		],
	},
];

export function concernName(concern: Concern): string {
	return concern.model === null ? concern.risk : `${concern.model}.${concern.witness}`;
}

export function describeEntry(entry: RegisterEntry): string {
	switch (entry.kind) {
		case "scenario":
			return `real channel: ${entry.cases.join(", ")}`;
		case "unit":
			return `unit tests in ${entry.file}: ${entry.tests.join("; ")}`;
		case "drift":
			return `drift: the model holds ${entry.model}; the implementation ${entry.real} (${entry.evidence.join(", ")})`;
		case "unreplayed":
			return `not replayed: ${entry.reason}`;
		case "unimplemented":
			return `${entry.requirement} unimplemented: ${entry.missing}; today ${entry.real}`;
	}
}
