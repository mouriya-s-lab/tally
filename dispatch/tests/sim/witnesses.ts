import type { ControllerOptions } from "../../src/runtime/controller.ts";
import type { WitnessName as SeatArbitrationWitnessName } from "../replay/seat-arbitration.ts";
import type { WitnessName } from "../replay/write-recovery.ts";

export type SeatArbitrationWitness = SeatArbitrationWitnessName;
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

const confirmed: Concern = { model: "writeRecovery", witness: "witnessConfirmed" };
const failed: Concern = { model: "writeRecovery", witness: "witnessFailed" };
const crashAfterApply: Concern = { model: "writeRecovery", witness: "witnessCrashAfterApply" };
const reconciledAfterCrash: Concern = { model: "writeRecovery", witness: "witnessReconciledAfterCrash" };
const lateApply: Concern = { model: "writeRecovery", witness: "witnessLateApplyAfterUncertain" };
const takeover: Concern = { model: null, risk: "killedCoordinatorTakeover" };
const blockedStop: Concern = { model: "seatArbitration", witness: "witnessBlockedStopThenExit" };
const infraRejected: Concern = { model: "seatArbitration", witness: "witnessInfraRejected" };
const operationalRetry: Concern = { model: "seatArbitration", witness: "witnessOperationalRetryPreservesApproval" };
const staleJudgeRejected: Concern = { model: "seatArbitration", witness: "witnessStaleJudgeRejected" };
const mergedOnRevised: Concern = { model: "seatArbitration", witness: "witnessMergedOnRevisedContract" };
const highRiskPartial: Concern = { model: "seatArbitration", witness: "witnessHighRiskPartialApprovalRejected" };
const highRiskMerged: Concern = { model: "seatArbitration", witness: "witnessHighRiskMergedAfterBothApprovals" };
const postMergeEscalation: Concern = { model: "seatArbitration", witness: "witnessPostMergeEscalationSettled" };
const unimplementedAfterExhaustion: Concern = { model: "seatArbitration", witness: "witnessUnimplementedAfterExhaustion" };
const gateRedRework: Concern = { model: "seatArbitration", witness: "witnessGateRedReworkWithoutReview" };
const staleGreenGate: Concern = { model: "seatArbitration", witness: "witnessStaleGreenGateBlocksMerge" };
const STATE_MACHINE = "tests/ticket-state-machine.test.ts";
const UNIMPLEMENTED_UNIT =
	"an unimplemented declaration needs an admissible cause and two attempts, lets finish complete, and a later ruling reopens it";

export const REGISTER: readonly RegisterEntry[] = [
	{ kind: "scenario", concern: confirmed, cases: ["restart-meerkat/arrived"] },
	{ kind: "scenario", concern: failed, cases: ["restart-meerkat/dropped"] },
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
		concern: staleJudgeRejected,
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
	{
		kind: "unit",
		concern: highRiskPartial,
		file: STATE_MACHINE,
		tests: ["a custom pullRequest roster requires both named judges before enqueuing merge"],
	},
	{ kind: "scenario", concern: highRiskMerged, cases: ["tree"] },
	{
		kind: "unit",
		concern: highRiskMerged,
		file: STATE_MACHINE,
		tests: ["both gate approvals merge and postMerge complete the ticket"],
	},
	{
		kind: "unit",
		concern: highRiskMerged,
		file: "tests/workflow-tier.test.ts",
		tests: ["standard, critical and unmarked tickets take the dual white-box and black-box review"],
	},
	{
		kind: "unit",
		concern: postMergeEscalation,
		file: STATE_MACHINE,
		tests: ["reopening a Done issue escalates the final-state invariant"],
	},
	{ kind: "scenario", concern: gateRedRework, cases: ["ci"] },
	{
		kind: "unit",
		concern: gateRedRework,
		file: "tests/ghc-gate.test.ts",
		tests: ["a failing ghc gate sends the PR back to the Owner's own session with its diagnostics before any reviewer seat opens"],
	},
	{
		kind: "unit",
		concern: gateRedRework,
		file: STATE_MACHINE,
		tests: ["review and accept open only once the PR is mergeable with passing required checks"],
	},
	{ kind: "scenario", concern: staleGreenGate, cases: ["head"] },
	{
		kind: "unit",
		concern: staleGreenGate,
		file: STATE_MACHINE,
		tests: [
			"merge waits without an effect while checks are pending and resumes when they pass",
			"a drifted PR head after both approvals cancels the merge and escalates",
		],
	},
];

export type ReplayModel = NonNullable<Concern["model"]>;
export type SubstitutedPort = keyof Pick<ControllerOptions, "github" | "host" | "process">;
export type Channel =
	| { readonly kind: "scenario"; readonly cases: readonly string[] }
	| { readonly kind: "unit"; readonly file: string; readonly tests: readonly string[] }
	| { readonly kind: "gate"; readonly command: string };
export type Substitution = {
	readonly standIn: string;
	readonly unseen: string;
	readonly channels: readonly Channel[];
	readonly unwatched: string;
};

const GITHUB_UNWATCHED =
	"GitHub and the gh CLI themselves: tests/sim/github-sim.ts and tests/github-fixture.ts answer src/ports/github.ts from a model of gh, and no test talks to GitHub, so a change in what GitHub or gh answers first shows in a real coordinator run";
const HOST_UNWATCHED =
	"host behaviour on paths only the full bun run sim drives (forks, MCP tools added during a call, coordinator restarts) between runs of it";
const PROCESS_UNWATCHED = "the process table of an operating system no check runs on";
const HOST_GATE: Channel = { kind: "gate", command: "bun ../shared/deps.ts gate ." };
const MCP_PROBE: Channel = {
	kind: "unit",
	file: "tests/host-contract.test.ts",
	tests: ["the MCP manager singleton hands seat launch a follower that mints proxies and disposes"],
};
const JOB_PROBE: Channel = {
	kind: "unit",
	file: "tests/host-jobs.test.ts",
	tests: ["a seat runs as an owned task job on the host manager and its completion is not pushed to Main"],
};
const PROCESS_PORT: Channel = {
	kind: "unit",
	file: "tests/process-port.test.ts",
	tests: [
		"the OS names this process by pid and a start time that a second read repeats",
		"a process that has exited is absent from the OS process table",
	],
};

export const SUBSTITUTIONS: Readonly<Record<ReplayModel, Readonly<Record<SubstitutedPort, Substitution>>>> = {
	writeRecovery: {
		github: {
			standIn:
				"GitHubLink over GitHubRecord in tests/replay/write-recovery.ts, an in-memory issue list in which each createIssue request takes effect or not and is answered or not as the trace step says",
			unseen:
				"what GitHub and gh answer src/ports/github.ts for issue writes and reads: exit codes, output shapes, timeouts, error mapping, and whether a read right after a write shows it",
			channels: [{ kind: "scenario", cases: ["restart-meerkat/arrived", "restart-meerkat/lost", "restart-meerkat/dropped"] }],
			unwatched: GITHUB_UNWATCHED,
		},
		host: {
			standIn: "HOST in tests/replay/write-recovery.ts, which refuses bind and launch because the model seats nobody",
			unseen: "the omp seat launch, session events, stop hook, MCP follower and async job manager that src/ports/host.ts drives",
			channels: [{ kind: "scenario", cases: ["merge-retry", "stall"] }, MCP_PROBE, JOB_PROBE, HOST_GATE],
			unwatched: HOST_UNWATCHED,
		},
		process: {
			standIn: "ProcessTable in tests/process-fixture.ts, one fake pid and start time per coordinator epoch",
			unseen:
				"how the operating system reports a pid and its start time to src/ports/process.ts when a coordinator dies and another takes over",
			channels: [PROCESS_PORT, { kind: "scenario", cases: ["restart"] }],
			unwatched: PROCESS_UNWATCHED,
		},
	},
	seatArbitration: {
		github: {
			standIn:
				"GitHubRecord in tests/replay/seat-arbitration.ts, whose pull requests, heads, required checks and merges answer as the trace step says",
			unseen: "what GitHub and gh answer src/ports/github.ts for pull request heads, required checks and merges",
			channels: [
				{ kind: "scenario", cases: ["merge-retry", "head", "ci"] },
				{
					kind: "unit",
					file: "tests/github-pagination.test.ts",
					tests: ["reads every status check page and every branch rules page of a pull request"],
				},
			],
			unwatched: GITHUB_UNWATCHED,
		},
		host: {
			standIn:
				"SeatTable in tests/replay/seat-arbitration.ts, which only records launches, while the replay calls the controller's seatStopping itself in place of the omp stop hook",
			unseen:
				"the omp seat launch through createAgentSession and the session end and stop events that src/ports/host.ts turns into seatStopping calls",
			channels: [{ kind: "scenario", cases: ["stall", "abandon", "infra"] }, MCP_PROBE, JOB_PROBE, HOST_GATE],
			unwatched: HOST_UNWATCHED,
		},
		process: {
			standIn: "ProcessTable in tests/process-fixture.ts with one coordinator process that never dies",
			unseen: "how the operating system reports the coordinator's pid and start time to src/ports/process.ts",
			channels: [PROCESS_PORT],
			unwatched: PROCESS_UNWATCHED,
		},
	},
};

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
