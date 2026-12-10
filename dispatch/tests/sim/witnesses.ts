import type { WitnessName } from "../replay/write-recovery.ts";

export type SeatArbitrationWitness =
	| "witnessBlockedStopThenExit"
	| "witnessOperationalRetryPreservesApproval"
	| "witnessStaleJudgeRejected"
	| "witnessMergedOnRevisedContract"
	| "witnessUnimplementedAfterExhaustion"
	| "witnessInfraRejected";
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
	| { readonly kind: "unreplayed"; readonly concern: Concern; readonly reason: string };

const crashAfterApply: Concern = { model: "writeRecovery", witness: "witnessCrashAfterApply" };
const reconciledAfterCrash: Concern = { model: "writeRecovery", witness: "witnessReconciledAfterCrash" };
const lateApply: Concern = { model: "writeRecovery", witness: "witnessLateApplyAfterUncertain" };
const takeover: Concern = { model: null, risk: "killedCoordinatorTakeover" };
const blockedStop: Concern = { model: "seatArbitration", witness: "witnessBlockedStopThenExit" };
const infraRejected: Concern = { model: "seatArbitration", witness: "witnessInfraRejected" };
const operationalRetry: Concern = { model: "seatArbitration", witness: "witnessOperationalRetryPreservesApproval" };
const unimplementedAfterExhaustion: Concern = { model: "seatArbitration", witness: "witnessUnimplementedAfterExhaustion" };
const mergedOnRevised: Concern = { model: "seatArbitration", witness: "witnessMergedOnRevisedContract" };
const STATE_MACHINE = "tests/ticket-state-machine.test.ts";
const UNIMPLEMENTED_UNIT =
	"an unimplemented declaration needs an admissible cause and two attempts, lets finish complete, and a later ruling reopens it";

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
	{ kind: "scenario", concern: blockedStop, cases: ["stall", "abandon"] },
	{
		kind: "unit",
		concern: blockedStop,
		file: STATE_MACHINE,
		tests: ["a stopping seat is nudged until its reminders run out and released once handed off, superseded, or no longer offered"],
	},
	{ kind: "scenario", concern: infraRejected, cases: ["infra"] },
	{ kind: "unit", concern: infraRejected, file: STATE_MACHINE, tests: [UNIMPLEMENTED_UNIT] },
	{ kind: "scenario", concern: operationalRetry, cases: ["merge-retry"] },
	{
		kind: "unit",
		concern: operationalRetry,
		file: STATE_MACHINE,
		tests: ["an operational ruling is refused once the issue body changed; a normative ruling adopts it as a new contract"],
	},
	{ kind: "scenario", concern: unimplementedAfterExhaustion, cases: ["unimplemented"] },
	{ kind: "unit", concern: unimplementedAfterExhaustion, file: STATE_MACHINE, tests: [UNIMPLEMENTED_UNIT] },
	{ kind: "scenario", concern: mergedOnRevised, cases: ["tree"] },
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
		concern: mergedOnRevised,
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
	}
}
