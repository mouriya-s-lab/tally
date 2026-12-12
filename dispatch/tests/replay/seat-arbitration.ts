import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { bodyHash } from "../../src/domain/identity.ts";
import { contractRiskTier } from "../../src/domain/meta.ts";
import type {
	Caller,
	ChecksSnapshot,
	DomainError,
	Facts,
	IssueRef,
	LifecycleEvent,
	PortError,
	PrSnapshot,
	ReadonlyAgenda,
	Result,
	Role,
	SeatBinding,
	Workflow,
} from "../../src/domain/model.ts";
import { parseWorkflow } from "../../src/domain/workflow.ts";
import type { AgendaFiles, GitHubPort, HostPort, SeatHandle, SeatLaunch } from "../../src/ports/contracts.ts";
import { createAgendaFiles } from "../../src/ports/state.ts";
import { DispatchController, type RuntimeError } from "../../src/runtime/controller.ts";
import { ProcessTable } from "../process-fixture.ts";
import { actionTaken, field, ItfShapeError, itfBool, itfInt, itfMap, itfSet, itfStates, itfString, itfTag, itfTuple, pick } from "./itf.ts";

export const TICKETS = ["t1", "t2"] as const;
export type TicketName = (typeof TICKETS)[number];
export type Risk = "low" | "high";
export type JudgeRole = "verifier" | "review" | "accept";
export type GateVerdict = "allGreen" | "notGreen";
export type Cause = "infrastructure" | "external";
export type RulingKind = "operational" | "normative";
export type Reply = "accepted" | "rejected";
export type Call =
	| { readonly kind: "none" }
	| { readonly kind: "registerTicket"; readonly ticket: TicketName; readonly contract: string; readonly risk: Risk }
	| { readonly kind: "acceptWorkHandoff"; readonly seat: string; readonly ticket: TicketName }
	| { readonly kind: "recordGateVerdict"; readonly ticket: TicketName; readonly verdict: GateVerdict }
	| {
			readonly kind: "recordJudgeApproval";
			readonly seat: string;
			readonly ticket: TicketName;
			readonly role: JudgeRole;
			readonly contract: string;
			readonly result: Reply;
	  }
	| { readonly kind: "submitEscalation"; readonly seat: string; readonly ticket: TicketName; readonly cause: Cause; readonly result: Reply }
	| { readonly kind: "raiseEffectEscalation"; readonly ticket: TicketName }
	| { readonly kind: "resolveTicket"; readonly ticket: TicketName; readonly ruling: RulingKind; readonly next: string }
	| { readonly kind: "authorizeMerge"; readonly ticket: TicketName; readonly result: Reply }
	| {
			readonly kind: "declareUnimplemented";
			readonly ticket: TicketName;
			readonly cause: Cause;
			readonly exhausted: boolean;
			readonly result: Reply;
	  };
export type Lines = {
	readonly contractOf: readonly string[];
	readonly riskOf: readonly string[];
	readonly approvals: readonly string[];
	readonly handedOffSeats: readonly string[];
	readonly openEscalations: readonly string[];
	readonly unimplemented: readonly string[];
	readonly gateGreen: readonly string[];
	readonly readyToWork: readonly string[];
	readonly activeWork: readonly string[];
	readonly toGate: readonly string[];
	readonly readyToJudge: readonly string[];
	readonly activeJudge: readonly string[];
	readonly readyToMerge: readonly string[];
	readonly opRetryPending: readonly string[];
	readonly stopNudges: readonly string[];
	readonly exitReleased: readonly string[];
	readonly exitedSeats: readonly string[];
	readonly merged: readonly string[];
	readonly attempts: Readonly<Record<TicketName, number>>;
	readonly lastCall: Call;
};
export type Step =
	| { readonly kind: "conveneTicket"; readonly ticket: TicketName; readonly risk: Risk }
	| { readonly kind: "attemptMerge"; readonly ticket: TicketName }
	| {
			readonly kind: "launchWork" | "workHandoff" | "stopHookBlockWork" | "seatExitWork";
			readonly seat: string;
			readonly ticket: TicketName;
	  }
	| { readonly kind: "stopHookRelease"; readonly seat: string }
	| { readonly kind: "workSubmitEscalation"; readonly seat: string; readonly ticket: TicketName; readonly cause: Cause }
	| { readonly kind: "deterministicGate"; readonly ticket: TicketName; readonly verdict: GateVerdict }
	| { readonly kind: "launchJudge"; readonly seat: string; readonly ticket: TicketName; readonly role: JudgeRole }
	| {
			readonly kind: "judgeApprove" | "seatExitJudge";
			readonly seat: string;
			readonly ticket: TicketName;
			readonly role: JudgeRole;
			readonly contract: string;
	  }
	| { readonly kind: "escalateDuringMergeOrJudge"; readonly ticket: TicketName; readonly phase: "merge" | "judge" }
	| {
			readonly kind: "fallbackResolve";
			readonly ticket: TicketName;
			readonly ruling: RulingKind;
			readonly retry: boolean;
			readonly postMerge: boolean;
	  }
	| { readonly kind: "fallbackDeclareUnimplemented"; readonly ticket: TicketName; readonly cause: Cause };
export type CompiledStep = { readonly step: Step; readonly expected: Lines };
export type ArbitrationTrace = { readonly name: string; readonly initial: Lines; readonly steps: readonly CompiledStep[] };

const RISKS: Readonly<Record<string, Risk>> = { Risk_LowRisk: "low", Risk_HighRisk: "high" };
const ROLES: Readonly<Record<string, JudgeRole>> = {
	JudgeRole_Verifier: "verifier",
	JudgeRole_Review: "review",
	JudgeRole_Accept: "accept",
};
const VERDICTS: Readonly<Record<string, GateVerdict>> = {
	GateVerdict_AllGreen: "allGreen",
	GateVerdict_NotGreen: "notGreen",
};
const CAUSES: Readonly<Record<string, Cause>> = { Cause_InfraFault: "infrastructure", Cause_ContractOrExternal: "external" };
const RULINGS: Readonly<Record<string, RulingKind>> = {
	ResolutionKind_Operational: "operational",
	ResolutionKind_Normative: "normative",
};
const REPLIES: Readonly<Record<string, Reply>> = { GateReply_Accepted: "accepted", GateReply_Rejected: "rejected" };
const ROLES_FOR_RISK: Readonly<Record<Risk, readonly JudgeRole[]>> = {
	low: ["verifier"],
	high: ["review", "accept"],
};
const WORKFLOW_ROLE: Readonly<Record<JudgeRole, Role>> = {
	verifier: "verify",
	review: "review",
	accept: "accept",
};
const MODEL_ROLE: Readonly<Record<string, JudgeRole>> = {
	verify: "verifier",
	review: "review",
	accept: "accept",
};

function tagged<T>(table: Readonly<Record<string, T>>, value: unknown, what: string): T {
	const tag = itfTag(value);
	const known = Object.hasOwn(table, tag) ? table[tag] : undefined;
	if (known === undefined) throw new ItfShapeError(`Unknown ${what} ${tag}`);
	return known;
}

function ticketName(value: unknown): TicketName {
	const name = itfString(value);
	const known = TICKETS.find((ticket) => ticket === name);
	if (!known) throw new ItfShapeError(`Unknown ticket ${name}`);
	return known;
}

function call(value: unknown): Call {
	const tag = itfTag(value);
	if (tag === "NoCall") return { kind: "none" };
	if (tag !== "dispatch_coordinator_bridge") throw new ItfShapeError(`Unexpected call ${tag}`);
	const operation = field(value, "value"),
		args = field(operation, "value");
	const ticket = ticketName(field(args, "t"));
	const kind = itfTag(operation);
	switch (kind) {
		case "registerTicket":
			return { kind, ticket, contract: itfString(field(args, "c")), risk: tagged(RISKS, field(args, "risk"), "risk") };
		case "acceptWorkHandoff":
			return { kind, seat: itfString(field(args, "s")), ticket };
		case "recordGateVerdict":
			return { kind, ticket, verdict: tagged(VERDICTS, field(args, "verdict"), "verdict") };
		case "recordJudgeApproval":
			return {
				kind,
				seat: itfString(field(args, "s")),
				ticket,
				role: tagged(ROLES, field(args, "role"), "role"),
				contract: itfString(field(args, "c")),
				result: tagged(REPLIES, field(args, "result"), "reply"),
			};
		case "submitEscalation":
			return {
				kind,
				seat: itfString(field(args, "s")),
				ticket,
				cause: tagged(CAUSES, field(args, "cause"), "cause"),
				result: tagged(REPLIES, field(args, "result"), "reply"),
			};
		case "raiseEffectEscalation":
			return { kind, ticket };
		case "resolveTicket":
			return { kind, ticket, ruling: tagged(RULINGS, field(args, "kind"), "ruling"), next: itfString(field(args, "nextContract")) };
		case "authorizeMerge":
			return { kind, ticket, result: tagged(REPLIES, field(args, "result"), "reply") };
		case "declareUnimplemented":
			return {
				kind,
				ticket,
				cause: tagged(CAUSES, field(args, "cause"), "cause"),
				exhausted: itfBool(field(args, "alternativesExhausted")),
				result: tagged(REPLIES, field(args, "result"), "reply"),
			};
	}
	throw new ItfShapeError(`Unknown bridge call ${kind}`);
}

export function callText(call: Call): string {
	switch (call.kind) {
		case "none":
			return "none";
		case "registerTicket":
			return `registerTicket(${call.ticket},${call.contract},${call.risk})`;
		case "acceptWorkHandoff":
			return `acceptWorkHandoff(${call.seat},${call.ticket})`;
		case "recordGateVerdict":
			return `recordGateVerdict(${call.ticket},${call.verdict})`;
		case "recordJudgeApproval":
			return `recordJudgeApproval(${call.seat},${call.ticket},${call.role},${call.contract})=${call.result}`;
		case "submitEscalation":
			return `submitEscalation(${call.seat},${call.ticket},${call.cause})=${call.result}`;
		case "raiseEffectEscalation":
			return `raiseEffectEscalation(${call.ticket})`;
		case "resolveTicket":
			return `resolveTicket(${call.ticket},${call.ruling},${call.next})`;
		case "authorizeMerge":
			return `authorizeMerge(${call.ticket})=${call.result}`;
		case "declareUnimplemented":
			return `declareUnimplemented(${call.ticket},${call.cause},${call.exhausted ? "exhausted" : "untried"})=${call.result}`;
	}
}

function lines(state: unknown): Lines {
	const bridge = field(state, "bridge");
	const members = (value: unknown) => itfSet(value).map(itfString).sort();
	const contracts = (value: unknown) =>
		itfMap(value)
			.map(([key, contract]) => `${ticketName(key)}=${itfString(contract)}`)
			.sort();
	const risks = (value: unknown) =>
		itfMap(value)
			.map(([key, risk]) => `${ticketName(key)}=${tagged(RISKS, risk, "risk")}`)
			.sort();
	const approvals = (value: unknown) =>
		itfMap(value)
			.flatMap(([key, inner]) => {
				const ticket = ticketName(key);
				return itfMap(inner).map(([role, contract]) => `${ticket}:${tagged(ROLES, role, "role")}=${itfString(contract)}`);
			})
			.sort();
	const pairs = (value: unknown) =>
		itfSet(value)
			.map((item) => itfTuple(item, 2).map(itfString).join(":"))
			.sort();
	const readyJudges = (value: unknown) =>
		itfSet(value)
			.map((item) => {
				const [ticket, role] = itfTuple(item, 2);
				return `${ticketName(ticket)}:${tagged(ROLES, role, "role")}`;
			})
			.sort();
	const activeJudges = (value: unknown) =>
		itfSet(value)
			.map((item) => {
				const [seat, ticket, role, contract] = itfTuple(item, 4);
				return `${itfString(seat)}:${ticketName(ticket)}:${tagged(ROLES, role, "role")}:${itfString(contract)}`;
			})
			.sort();
	const attempts: Record<TicketName, number> = { t1: 0, t2: 0 };
	for (const [key, count] of itfMap(field(state, "attempts"))) attempts[ticketName(key)] = itfInt(count);
	return {
		contractOf: contracts(field(bridge, "contractOf")),
		riskOf: risks(field(bridge, "riskOf")),
		approvals: approvals(field(bridge, "approvals")),
		handedOffSeats: members(field(bridge, "handedOffSeats")),
		openEscalations: members(field(bridge, "openEscalations")),
		unimplemented: members(field(bridge, "unimplemented")),
		gateGreen: members(field(bridge, "gateGreen")),
		readyToWork: members(field(state, "readyToWork")),
		activeWork: pairs(field(state, "activeWork")),
		toGate: members(field(state, "toGate")),
		readyToJudge: readyJudges(field(state, "readyToJudge")),
		activeJudge: activeJudges(field(state, "activeJudge")),
		readyToMerge: members(field(state, "readyToMerge")),
		opRetryPending: members(field(state, "opRetryPending")),
		stopNudges: members(field(state, "stopNudges")),
		exitReleased: members(field(state, "exitReleased")),
		exitedSeats: members(field(state, "exitedSeats")),
		merged: pairs(field(state, "merged")),
		attempts,
		lastCall: call(field(state, "lastCall")),
	};
}

function stepOf(state: unknown, before: Lines): Step {
	const action = actionTaken(state);
	const work = () => {
		const [seat, ticket] = itfTuple(pick(state, "w"), 2);
		return { seat: itfString(seat), ticket: ticketName(ticket) };
	};
	const judge = () => {
		const [seat, ticket, role, contract] = itfTuple(pick(state, "j"), 4);
		return {
			seat: itfString(seat),
			ticket: ticketName(ticket),
			role: tagged(ROLES, role, "role"),
			contract: itfString(contract),
		};
	};
	switch (action) {
		case "conveneTicket":
			return { kind: action, ticket: ticketName(pick(state, "t")), risk: tagged(RISKS, pick(state, "risk"), "risk") };
		case "attemptMerge":
			return { kind: action, ticket: ticketName(pick(state, "t")) };
		case "launchWork":
			return { kind: action, seat: itfString(pick(state, "s")), ticket: ticketName(pick(state, "t")) };
		case "workHandoff":
		case "stopHookBlockWork":
		case "seatExitWork":
			return { kind: action, ...work() };
		case "stopHookRelease":
			return { kind: action, seat: itfString(pick(state, "s")) };
		case "workSubmitEscalation":
			return { kind: action, ...work(), cause: tagged(CAUSES, pick(state, "cause"), "cause") };
		case "deterministicGate":
			return { kind: action, ticket: ticketName(pick(state, "t")), verdict: tagged(VERDICTS, pick(state, "verdict"), "verdict") };
		case "launchJudge": {
			const [ticket, role] = itfTuple(pick(state, "tr"), 2);
			return { kind: action, seat: itfString(pick(state, "s")), ticket: ticketName(ticket), role: tagged(ROLES, role, "role") };
		}
		case "judgeApprove":
		case "seatExitJudge":
			return { kind: action, ...judge() };
		case "escalateDuringMergeOrJudge": {
			const ticket = ticketName(pick(state, "t"));
			return { kind: action, ticket, phase: before.readyToMerge.includes(ticket) ? "merge" : "judge" };
		}
		case "fallbackResolve": {
			const ticket = ticketName(pick(state, "t"));
			return {
				kind: action,
				ticket,
				ruling: tagged(RULINGS, pick(state, "kind"), "ruling"),
				retry: before.opRetryPending.includes(ticket),
				postMerge: before.merged.some((entry) => entry.startsWith(`${ticket}:`)),
			};
		}
		case "fallbackDeclareUnimplemented":
			return { kind: action, ticket: ticketName(pick(state, "t")), cause: tagged(CAUSES, pick(state, "cause"), "cause") };
	}
	throw new ItfShapeError(`Unknown seatArbitration action ${action}`);
}

export function compileSeatArbitration(name: string, document: unknown): ArbitrationTrace {
	const states = itfStates(name, document);
	const initial = lines(states.initial);
	let before = initial;
	const steps: CompiledStep[] = [];
	for (const state of states.rest) {
		const expected = lines(state);
		steps.push({ step: stepOf(state, before), expected });
		before = expected;
	}
	return { name, initial, steps };
}

function riskOfTicket(seen: Lines, ticket: string): Risk | null {
	if (seen.riskOf.includes(`${ticket}=low`)) return "low";
	if (seen.riskOf.includes(`${ticket}=high`)) return "high";
	return null;
}

function approvedRoles(seen: Lines, ticket: string): JudgeRole[] {
	const prefix = `${ticket}:`;
	return seen.approvals.flatMap((entry) => {
		if (!entry.startsWith(prefix)) return [];
		const role = entry.slice(prefix.length).split("=")[0];
		return role === "verifier" || role === "review" || role === "accept" ? [role] : [];
	});
}

function requiredRolesApproved(seen: Lines, ticket: string): boolean {
	const risk = riskOfTicket(seen, ticket);
	if (!risk) return false;
	const roles = approvedRoles(seen, ticket);
	return ROLES_FOR_RISK[risk].every((role) => roles.includes(role));
}

export const WITNESS_NAMES = [
	"witnessBlockedStopThenExit",
	"witnessOperationalRetryPreservesApproval",
	"witnessStaleJudgeRejected",
	"witnessMergedOnRevisedContract",
	"witnessHighRiskPartialApprovalRejected",
	"witnessHighRiskMergedAfterBothApprovals",
	"witnessPostMergeEscalationSettled",
	"witnessUnimplementedAfterExhaustion",
	"witnessInfraRejected",
	"witnessGateRedReworkWithoutReview",
	"witnessStaleGreenGateBlocksMerge",
] as const;
export type WitnessName = (typeof WITNESS_NAMES)[number];
export const WITNESSES: Readonly<Record<WitnessName, (seen: Lines) => boolean>> = {
	witnessBlockedStopThenExit: (seen) => seen.exitedSeats.some((seat) => seen.stopNudges.includes(seat)),
	witnessOperationalRetryPreservesApproval: (seen) =>
		seen.lastCall.kind === "resolveTicket" &&
		seen.lastCall.ruling === "operational" &&
		seen.readyToMerge.includes(seen.lastCall.ticket) &&
		!seen.readyToWork.includes(seen.lastCall.ticket) &&
		approvedRoles(seen, seen.lastCall.ticket).length > 0,
	witnessStaleJudgeRejected: (seen) => seen.lastCall.kind === "recordJudgeApproval" && seen.lastCall.result === "rejected",
	witnessMergedOnRevisedContract: (seen) => seen.merged.some((entry) => entry.endsWith(":c2")),
	witnessHighRiskPartialApprovalRejected: (seen) =>
		seen.lastCall.kind === "authorizeMerge" &&
		seen.lastCall.result === "rejected" &&
		riskOfTicket(seen, seen.lastCall.ticket) === "high" &&
		approvedRoles(seen, seen.lastCall.ticket).length === 1 &&
		!seen.openEscalations.includes(seen.lastCall.ticket),
	witnessHighRiskMergedAfterBothApprovals: (seen) => seen.merged.some((entry) => riskOfTicket(seen, entry.split(":")[0] ?? "") === "high"),
	witnessPostMergeEscalationSettled: (seen) => {
		const last = seen.lastCall;
		return last.kind === "resolveTicket" && seen.merged.some((entry) => entry.startsWith(`${last.ticket}:`));
	},
	witnessUnimplementedAfterExhaustion: (seen) => seen.unimplemented.length > 0,
	witnessInfraRejected: (seen) =>
		(seen.lastCall.kind === "submitEscalation" || seen.lastCall.kind === "declareUnimplemented") &&
		seen.lastCall.cause === "infrastructure" &&
		seen.lastCall.result === "rejected",
	witnessGateRedReworkWithoutReview: (seen) => {
		const last = seen.lastCall;
		return (
			last.kind === "recordGateVerdict" &&
			last.verdict === "notGreen" &&
			seen.readyToWork.includes(last.ticket) &&
			!seen.readyToJudge.some((entry) => entry.startsWith(`${last.ticket}:`)) &&
			!seen.activeJudge.some((entry) => entry.split(":")[1] === last.ticket)
		);
	},
	witnessStaleGreenGateBlocksMerge: (seen) =>
		seen.lastCall.kind === "authorizeMerge" &&
		seen.lastCall.result === "rejected" &&
		!seen.gateGreen.includes(seen.lastCall.ticket) &&
		requiredRolesApproved(seen, seen.lastCall.ticket) &&
		!seen.openEscalations.includes(seen.lastCall.ticket) &&
		!seen.unimplemented.includes(seen.lastCall.ticket),
};

const sampledTrace = { file: z.string(), seed: z.string(), maxSteps: z.number().int(), states: z.number().int() };
export const manifestSchema = z.object({
	quint: z.string(),
	module: z.string(),
	main: z.string(),
	step: z.string(),
	sources: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)),
	traces: z.array(
		z.union([
			z.object({ ...sampledTrace, kind: z.literal("witness"), witness: z.enum(WITNESS_NAMES) }),
			z.object({ ...sampledTrace, kind: z.literal("random") }),
		]),
	),
});
export type TraceManifest = z.infer<typeof manifestSchema>;

export type ProjectionField = keyof Lines;
export type SafetyProperty =
	| "noUnverifiedSeatExit"
	| "mergedMatchesCurrentApproval"
	| "unimplementedRequiresExhaustion"
	| "reviewOnlyAfterGreenGate"
	| "mergeOnlyOnCurrentGreenGate";
export type ReplayFinding =
	| {
			readonly kind: "projection";
			readonly step: number;
			readonly field: ProjectionField;
			readonly expected: string;
			readonly actual: string;
	  }
	| { readonly kind: "safety"; readonly step: number; readonly property: SafetyProperty; readonly subject: string }
	| { readonly kind: "port"; readonly step: number; readonly expected: string; readonly actual: string }
	| { readonly kind: "rejected"; readonly step: number; readonly operation: string; readonly message: string }
	| { readonly kind: "error"; readonly step: number; readonly message: string };
export type ReplayReport = {
	readonly name: string;
	readonly replayed: number;
	readonly findings: readonly ReplayFinding[];
	readonly observed: Lines | null;
};
export type ReplayOptions = {
	readonly workflow?: Workflow;
	readonly stopOnFinding?: boolean;
};

const REPOSITORY = { owner: "test", name: "arbitration" };
const TARGET = { repo: REPOSITORY, base: "main" };
const VIEWER = "replay-bot";
const BASE = "b".repeat(40);
const PID = 202;
const ISSUES: Readonly<Record<TicketName, IssueRef>> = {
	t1: { repo: REPOSITORY, number: 1 },
	t2: { repo: REPOSITORY, number: 2 },
};
const GATE_CHECK = { name: "ci/gate", source: { kind: "any" } } as const;
const PASSING: ChecksSnapshot = { kind: "passing", required: [] };
const PENDING: ChecksSnapshot = { kind: "pending", required: [{ identity: GATE_CHECK, head: BASE }] };
const FAILING: ChecksSnapshot = {
	kind: "failing",
	required: [{ kind: "status", identity: GATE_CHECK, context: "ci/gate", sha: BASE }],
};
const UNREPORTED: ChecksSnapshot = { kind: "unknown", reason: "GitHub did not report the required checks" };

export const WORKFLOW_DEFINITION = {
	ticket: {
		initial: "Coding",
		adopted: { pullRequest: "AwaitingChecks", mergeCommit: "Done" },
		states: {
			Coding: {
				kind: "work",
				role: "owner",
				agent: "replay-owner",
				brief: "Deliver the ticket.",
				on: { submitted: "Publishing", escalated: "escalate" },
			},
			Publishing: { kind: "action", action: "publishPr", on: { done: "AwaitingChecks" } },
			AwaitingChecks: {
				kind: "decision",
				branches: [
					{ when: { all: [{ checks: "passing" }, { tier: "fast" }] }, to: "ContractVerifying" },
					{ when: { checks: "passing" }, to: "Reviewing" },
				],
				observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "AwaitingChecks" },
			},
			ContractVerifying: {
				kind: "judge",
				subject: "pullRequest",
				judges: [{ role: "verify", agent: "replay-reviewer", stance: "contractVerifier", brief: "Verify the pull request." }],
				observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "AwaitingChecks" },
				on: { passed: "FastMerging", rejected: "Coding", escalated: "escalate" },
			},
			Reviewing: {
				kind: "judge",
				subject: "pullRequest",
				judges: [
					{ role: "review", agent: "replay-reviewer", stance: "whiteBox", brief: "Review the pull request." },
					{ role: "accept", agent: "replay-reviewer", stance: "blackBox", brief: "Accept the pull request." },
				],
				observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "AwaitingChecks" },
				on: { passed: "Merging", rejected: "Coding", escalated: "escalate" },
			},
			FastMerging: {
				kind: "action",
				action: "merge",
				requires: ["ContractVerifying"],
				observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "escalate" },
				on: { done: "Done" },
			},
			Merging: {
				kind: "action",
				action: "merge",
				requires: ["Reviewing"],
				observe: { checksFailed: "Coding", conflict: "Coding", behind: "Coding", drift: "escalate" },
				on: { done: "Done" },
			},
			Done: { kind: "final" },
		},
	},
	parent: {
		initial: "Reviewing",
		states: {
			Reviewing: {
				kind: "judge",
				judges: [{ role: "closure", agent: "replay-reviewer", brief: "Review the parent." }],
				on: { passed: "Closing", rejected: "escalate", escalated: "escalate" },
			},
			Closing: { kind: "action", action: "closeParent", requires: ["Reviewing"], on: { done: "Done" } },
			Done: { kind: "final" },
		},
	},
} as const;

const parsedWorkflow = parseWorkflow(WORKFLOW_DEFINITION);
if (!parsedWorkflow.ok) throw new Error(parsedWorkflow.error.reason);
const WORKFLOW = parsedWorkflow.value;

function refused(): never {
	throw new Error("The seat arbitration replay serves only facts, pull requests and merges");
}

function success<T>(value: T): Result<T, PortError> {
	return { ok: true, value };
}

function branchOf(ticket: TicketName): string {
	return `dispatch/${ticket}`;
}

function sha(prefix: string, serial: number): string {
	return `${prefix}${serial.toString(16)}`.padStart(40, "0");
}

function issueBodyFor(ticket: TicketName, risk: Risk): string {
	const tier = risk === "low" ? "fast" : "standard";
	return `Deliver ${ticket}.\n<!-- dispatch:meta {"tier":"${tier}"} -->\n`;
}

function riskFromBody(body: string): Risk {
	return contractRiskTier(body) === "fast" ? "low" : "high";
}

function traceRisks(trace: ArbitrationTrace): Record<TicketName, Risk> {
	const risks: Record<TicketName, Risk> = { t1: "low", t2: "low" };
	for (const { step } of trace.steps) if (step.kind === "conveneTicket") risks[step.ticket] = step.risk;
	return risks;
}

type PullRequest = {
	readonly ticket: TicketName;
	readonly ref: IssueRef;
	head: string;
	title: string;
	body: string;
	state: PrSnapshot["state"];
	mergeable: PrSnapshot["mergeable"];
	checks: ChecksSnapshot;
};

class GitHubRecord {
	private readonly closed = new Map<TicketName, LifecycleEvent>();
	private readonly branches = new Map<TicketName, string>();
	private readonly pulls: PullRequest[] = [];
	private readonly history: string[] = [BASE];
	private pushes = 0;
	failMerge = false;
	constructor(private readonly risks: Readonly<Record<TicketName, Risk>>) {}
	push(ticket: TicketName): string {
		const head = sha("a", ++this.pushes);
		this.branches.set(ticket, head);
		return head;
	}
	reopen(ticket: TicketName): void {
		this.closed.delete(ticket);
	}
	close(ticket: TicketName): void {
		this.closed.set(ticket, { id: `close-${ticket}`, at: Date.now() });
	}
	pull(ticket: TicketName): PullRequest | undefined {
		return this.pulls.find((pull) => pull.ticket === ticket);
	}
	private snapshot(pull: PullRequest): PrSnapshot {
		return {
			ref: pull.ref,
			headRepo: REPOSITORY,
			headBranch: branchOf(pull.ticket),
			head: pull.head,
			target: TARGET,
			title: pull.title,
			body: pull.body,
			bodyHash: bodyHash(pull.body),
			updatedAt: 1,
			state: pull.state,
			closes: [ISSUES[pull.ticket]],
			mergeable: pull.mergeable,
			checks: pull.checks,
		};
	}
	facts(): Facts {
		const head = this.history.at(-1) ?? BASE;
		return {
			viewer: VIEWER,
			issues: TICKETS.map((ticket) => {
				const body = issueBodyFor(ticket, this.risks[ticket]);
				return {
					ref: ISSUES[ticket],
					body,
					bodyHash: bodyHash(body),
					updatedAt: 1,
					state: this.closed.has(ticket) ? "closed" : "open",
					lastClose: this.closed.get(ticket) ?? null,
					lastReopen: null,
					children: [],
					meerkat: null,
				};
			}),
			prs: this.pulls.map((pull) => this.snapshot(pull)),
			links: this.pulls.map((pull) => ({ issue: ISSUES[pull.ticket], pr: pull.ref })),
			repos: [
				{
					repo: REPOSITORY,
					defaultBranch: "main",
					defaultHead: head,
					bases: [
						{ name: "main", state: { kind: "present", head, isDefault: true, rules: { required: [], strict: false, constraints: [] } } },
					],
				},
			],
			branches: [...this.branches].map(([ticket, branchHead]) => ({
				repo: REPOSITORY,
				name: branchOf(ticket),
				state: { kind: "present", head: branchHead },
			})),
			maintenance: this.pulls.map((pull) => ({
				pr: pull.ref,
				result: {
					kind: "maintainable",
					basis: {
						headRepo: REPOSITORY,
						headBranch: branchOf(pull.ticket),
						viewerPermission: "ADMIN",
						author: VIEWER,
						maintainerCanModify: true,
						authorization: { kind: "actorIsAuthor", actor: VIEWER },
					},
				},
			})),
			commits: [],
			checkAttempts: [],
			createdIssues: [],
		};
	}
	port(): GitHubPort {
		const owner = (branch: string) => TICKETS.find((ticket) => branchOf(ticket) === branch);
		return {
			facts: async () => success(this.facts()),
			contains: async (_repo, ancestor, descendant) => {
				const from = this.history.indexOf(ancestor),
					to = this.history.indexOf(descendant);
				return success(from < 0 || to < 0 ? "missing" : from <= to ? "contains" : "notContained");
			},
			openPrsByHead: async (_repo, branch) =>
				success(
					this.pulls.filter((pull) => pull.state.kind === "open" && branchOf(pull.ticket) === branch).map((pull) => this.snapshot(pull)),
				),
			issuesCreatedSince: async () => success([]),
			createPr: async (input) => {
				const ticket = owner(input.branch);
				if (!ticket || this.pull(ticket)) refused();
				const ref = { repo: REPOSITORY, number: 100 + this.pulls.length };
				this.pulls.push({
					ticket,
					ref,
					head: input.head,
					title: input.title,
					body: input.body,
					state: { kind: "open" },
					mergeable: "unknown",
					checks: PENDING,
				});
				return success(ref);
			},
			editPr: async (ref, input) => {
				const pull = this.pulls.find((item) => item.ref.number === ref.number);
				if (!pull) refused();
				pull.head = input.head;
				pull.title = input.title;
				pull.body = input.body;
				pull.checks = PENDING;
				pull.mergeable = "unknown";
				return success(null);
			},
			mergePr: async (ref, head) => {
				const pull = this.pulls.find((item) => item.ref.number === ref.number);
				if (!pull || pull.head !== head) refused();
				if (this.failMerge) return { ok: false, error: { kind: "unavailable", message: "GitHub did not answer the merge request" } };
				const merge = sha("c", this.history.length);
				pull.state = { kind: "merged", sha: merge, at: Date.now() };
				this.closed.set(pull.ticket, { id: `close-${pull.ticket}`, at: Date.now() });
				this.history.push(merge);
				return success(null);
			},
			branchHead: refused,
			issue: refused,
			pr: refused,
			checkAttempt: refused,
			createIssue: refused,
			addSubIssue: refused,
			editIssueBody: refused,
			setIssueOpen: refused,
			rerunCheck: refused,
			comment: refused,
			setProjectField: refused,
		};
	}
}

type Seat = {
	readonly handle: SeatHandle;
	readonly input: SeatLaunch;
	readonly contract: string;
	readonly judgeRole: JudgeRole | null;
	model: string | null;
	live: boolean;
	readonly synthetic: boolean;
};

class SeatTable {
	readonly seats: Seat[] = [];
	private readonly revisions = new Set<string>();
	launches = 0;
	pending(ticket: TicketName, kind: SeatLaunch["seat"], role?: Role): Seat | undefined {
		return this.seats.find(
			(seat) =>
				seat.live &&
				seat.model === null &&
				seat.input.ticketId === ticket &&
				seat.input.seat === kind &&
				(role === undefined || seat.input.role === role),
		);
	}
	bound(model: string): Seat | undefined {
		return this.seats.find((seat) => seat.live && seat.model === model);
	}
	liveJudges(ticket: TicketName, contract: string): Seat[] {
		return this.seats.filter(
			(seat) =>
				seat.live && seat.model !== null && seat.input.ticketId === ticket && seat.input.seat === "judge" && seat.contract === contract,
		);
	}
	retireSupersededUnbound(agenda: ReadonlyAgenda | null): void {
		if (!agenda) return;
		const revisions = new Map(agenda.tickets.map((ticket) => [ticket.id, ticket.revision]));
		for (const seat of this.seats)
			if (seat.live && seat.model === null && revisions.get(seat.input.ticketId) !== seat.input.revision) seat.live = false;
	}
	addConcurrentWork(ticket: ReadonlyAgenda["tickets"][number], model: string, contract: string): Seat {
		const serial = ++this.launches;
		const handle: SeatHandle = {
			agentId: `R${serial}`,
			sessionId: `seat-${serial}`,
			sessionFile: `/replay/seat-${serial}.jsonl`,
			jobId: `job-${serial}`,
		};
		const input: SeatLaunch = {
			agendaId: "replay",
			ticketId: ticket.id,
			revision: ticket.revision,
			role: "owner",
			seat: "work",
			agent: "replay-owner",
			cwd: "/replay",
			prompt: "",
			resume: null,
			ticket,
			workspace: { kind: "base", target: TARGET },
			options: {},
			defaultProfile: { profile: { kind: "minimal" }, source: "preset" },
			overlay: null,
		};
		const seat: Seat = { handle, input, contract, judgeRole: null, model, live: true, synthetic: true };
		this.seats.push(seat);
		return seat;
	}
	port(): HostPort {
		return {
			bind: refused,
			agents: async () => success(null),
			active: (ticketId, role) => this.seats.some((seat) => seat.live && seat.input.ticketId === ticketId && seat.input.role === role),
			seated: (ticketId, role, revision) => this.revisions.has(JSON.stringify([ticketId, role, revision])),
			launch: async (input) => {
				if (this.seats.some((seat) => seat.live && seat.input.ticketId === input.ticketId && seat.input.role === input.role))
					return { ok: false, error: { kind: "precondition", message: "Ticket role already has a live session" } };
				this.revisions.add(JSON.stringify([input.ticketId, input.role, input.revision]));
				const serial = ++this.launches;
				const handle = {
					agentId: `R${serial}`,
					sessionId: `seat-${serial}`,
					sessionFile: `/replay/seat-${serial}.jsonl`,
					jobId: `job-${serial}`,
				};
				const contract = "contract" in input.ticket ? `c${input.ticket.contract.revision}` : "parent";
				const judgeRole = input.seat === "judge" ? (MODEL_ROLE[input.role] ?? null) : null;
				this.seats.push({ handle, input, contract, judgeRole, model: null, live: true, synthetic: false });
				return success(handle);
			},
			finish: async () => success(null),
			dispose: async () => {},
		};
	}
}

type MainCaller = Extract<Caller, { kind: "main" }>;
type Disposition = "retry" | "cancel";

function domainKind(error: RuntimeError): DomainError["kind"] | null {
	return error.kind === "domain" ? error.error.kind : null;
}

function binding(seat: Seat): SeatBinding {
	return { ticketId: seat.input.ticketId, role: seat.input.role, revision: seat.input.revision };
}

class Replay {
	private readonly github: GitHubRecord;
	private readonly files: AgendaFiles;
	private readonly host = new SeatTable();
	private readonly findings: ReplayFinding[] = [];
	private readonly handedOff = new Set<string>();
	private readonly nudged = new Set<string>();
	private readonly released = new Set<string>();
	private readonly exited = new Set<string>();
	private readonly reminders = new Map<string, number>();
	private readonly deferredWork = new Set<TicketName>();
	private readonly partialMergeProbe = new Set<TicketName>();
	private readonly staleMergeBlocked = new Set<TicketName>();
	private readonly extraAttempts = new Map<TicketName, number>();
	private readonly main: MainCaller = { kind: "main", agentId: "Main", sessionId: "replay-main", sessionFile: null };
	private readonly controller: DispatchController;
	private readonly stopOnFinding: boolean;
	private loaded: { readonly version: number; readonly agenda: ReadonlyAgenda } | null = null;
	private lastCall: Call = { kind: "none" };
	private agenda: string | null = null;
	private step = 0;
	constructor(root: string, risks: Readonly<Record<TicketName, Risk>>, workflow: Workflow, stopOnFinding: boolean) {
		this.github = new GitHubRecord(risks);
		this.files = createAgendaFiles(root);
		this.stopOnFinding = stopOnFinding;
		this.controller = new DispatchController({
			issue: ISSUES.t1,
			files: this.files,
			github: this.github.port(),
			host: this.host.port(),
			process: new ProcessTable().spawn(PID, "replay"),
			cwd: root,
			workflow: async () => ({ ok: true, value: workflow }),
			intervalSeconds: 3600,
			meerkat: null,
			onChange: () => {},
			onError: (error) => this.findings.push({ kind: "error", step: this.step, message: JSON.stringify(error) }),
		});
		this.controller.setMain(this.main);
	}
	async run(trace: ArbitrationTrace): Promise<ReplayReport> {
		let replayed = 0;
		if (await this.convene()) {
			await this.check(trace.initial);
			for (const [index, { step, expected }] of trace.steps.entries()) {
				this.step = index + 1;
				this.lastCall = { kind: "none" };
				if (!(await this.apply(step))) break;
				await this.check(expected);
				replayed = this.step;
				if (this.stopOnFinding && this.findings.length > 0) break;
			}
		}
		const observed = await this.observe(true);
		await this.controller.shutdown();
		return { name: trace.name, replayed, findings: this.findings, observed };
	}
	private async convene(): Promise<boolean> {
		const convened = await this.controller.execute(this.main, {
			op: "convene",
			parent: null,
			tickets: TICKETS.map((ticket) => ({ id: ticket, issue: ISSUES[ticket], target: TARGET, dependsOn: [], adoptPr: null })),
		});
		if (!convened.ok) return this.rejected("convene", convened.error);
		this.agenda = this.controller.snapshot()?.id ?? null;
		await this.settle();
		return true;
	}
	private async apply(step: Step): Promise<boolean> {
		switch (step.kind) {
			case "conveneTicket": {
				const launched = await this.controller.execute(this.main, { op: "launch", ticketId: step.ticket });
				if (!launched.ok) return this.rejected("launch", launched.error);
				await this.settle();
				this.lastCall = { kind: "registerTicket", ticket: step.ticket, contract: this.contract(step.ticket), risk: this.risk(step.ticket) };
				return true;
			}
			case "launchWork": {
				const seat = this.host.pending(step.ticket, "work");
				if (seat) {
					this.deferredWork.delete(step.ticket);
					seat.model = step.seat;
					return true;
				}
				const ticket = this.ticket(step.ticket);
				if (ticket && this.deferredWork.has(step.ticket)) {
					this.deferredWork.delete(step.ticket);
					this.host.addConcurrentWork(ticket, step.seat, this.contract(step.ticket));
					return true;
				}
				this.port(`a pending work launch for ${step.ticket}`, this.liveSeats());
				return false;
			}
			case "launchJudge": {
				const seat = this.host.pending(step.ticket, "judge", WORKFLOW_ROLE[step.role]);
				if (!seat) {
					this.port(`a pending ${step.role} judge launch for ${step.ticket}`, this.liveSeats());
					return false;
				}
				seat.model = step.seat;
				return true;
			}
			case "workHandoff": {
				const seat = this.seat(step.seat);
				if (!seat) return false;
				if (seat.synthetic) {
					const pull = this.github.pull(step.ticket);
					if (!pull) {
						this.port(`a pull request for ${step.ticket}`, "none");
						return false;
					}
					pull.checks = PENDING;
					this.handedOff.add(step.seat);
					this.extraAttempts.set(step.ticket, (this.extraAttempts.get(step.ticket) ?? 0) + 1);
					await this.settle();
					this.lastCall = { kind: "acceptWorkHandoff", seat: step.seat, ticket: step.ticket };
					return true;
				}
				const head = this.github.push(step.ticket);
				const submitted = await this.controller.execute(this.caller(seat), {
					op: "submit",
					ticketId: step.ticket,
					revision: seat.input.revision,
					branch: branchOf(step.ticket),
					head,
					title: `Deliver ${step.ticket}`,
					body: `Closes #${ISSUES[step.ticket].number}`,
				});
				if (!submitted.ok) return this.rejected("submit", submitted.error);
				this.handedOff.add(step.seat);
				this.staleMergeBlocked.delete(step.ticket);
				this.partialMergeProbe.delete(step.ticket);
				await this.settle();
				this.lastCall = { kind: "acceptWorkHandoff", seat: step.seat, ticket: step.ticket };
				return true;
			}
			case "deterministicGate": {
				const pull = this.github.pull(step.ticket);
				if (!pull) {
					this.port(`a pull request for ${step.ticket}`, "none");
					return false;
				}
				pull.checks = step.verdict === "allGreen" ? PASSING : FAILING;
				await this.settle();
				this.lastCall = { kind: "recordGateVerdict", ticket: step.ticket, verdict: step.verdict };
				return true;
			}
			case "workSubmitEscalation": {
				const seat = this.seat(step.seat);
				if (!seat) return false;
				if (seat.synthetic && this.merged(step.ticket)) {
					this.github.reopen(step.ticket);
					this.handedOff.add(step.seat);
					await this.settle();
					this.lastCall = { kind: "submitEscalation", seat: step.seat, ticket: step.ticket, cause: step.cause, result: "accepted" };
					return true;
				}
				const escalated = await this.controller.execute(this.caller(seat), {
					op: "escalate",
					ticketId: step.ticket,
					revision: seat.input.revision,
					kind: "blocked",
					cause: step.cause,
					reason: `The ${step.cause} blocker stops ${step.ticket}.`,
				});
				if (escalated.ok) this.handedOff.add(step.seat);
				else if (domainKind(escalated.error) === "infrastructureFault") this.nudged.add(step.seat);
				await this.settle();
				this.lastCall = {
					kind: "submitEscalation",
					seat: step.seat,
					ticket: step.ticket,
					cause: step.cause,
					result: escalated.ok ? "accepted" : "rejected",
				};
				return true;
			}
			case "stopHookBlockWork": {
				const seat = this.seat(step.seat);
				if (!seat) return false;
				const reminders = this.reminders.get(step.seat) ?? 0;
				const stop = this.controller.seatStopping(binding(seat), this.handedOff.has(step.seat), reminders);
				if (stop.kind === "nudge") {
					this.reminders.set(step.seat, reminders + 1);
					this.nudged.add(step.seat);
				} else {
					this.exit(step.seat, seat, stop.kind === "abandon" ? stop.reason : null);
					await this.settle();
				}
				return true;
			}
			case "stopHookRelease": {
				const seat = this.seat(step.seat);
				if (!seat) return false;
				const stop = this.controller.seatStopping(binding(seat), this.handedOff.has(step.seat), this.reminders.get(step.seat) ?? 0);
				if (stop.kind !== "release") {
					this.port(`release of ${step.seat}`, stop.kind);
					return false;
				}
				this.released.add(step.seat);
				return true;
			}
			case "seatExitWork":
			case "seatExitJudge": {
				const seat = this.seat(step.seat);
				if (!seat) return false;
				if (!this.released.has(step.seat)) {
					this.port(`exit release for ${step.seat}`, "unreleased");
					return false;
				}
				this.released.delete(step.seat);
				this.exit(step.seat, seat, null);
				await this.settle();
				return true;
			}
			case "judgeApprove": {
				const seat = this.seat(step.seat);
				if (!seat) return false;
				const verdict = await this.controller.execute(this.caller(seat), {
					op: "verdict",
					ticketId: step.ticket,
					revision: seat.input.revision,
					role: seat.input.role,
					ok: true,
					note: `${step.seat} approves ${step.ticket}.`,
				});
				if (verdict.ok) {
					this.handedOff.add(step.seat);
					this.staleMergeBlocked.delete(step.ticket);
					const after = this.ticket(step.ticket);
					if (after?.state === "Reviewing") this.partialMergeProbe.add(step.ticket);
					else this.partialMergeProbe.delete(step.ticket);
				} else {
					const stop = this.controller.seatStopping(binding(seat), false, this.reminders.get(step.seat) ?? 0);
					if (stop.kind !== "release") {
						this.port(`release of the refused judge ${step.seat}`, stop.kind);
						return false;
					}
					seat.live = false;
					this.controller.seatExited(binding(seat), { kind: "abandoned", reason: null });
				}
				await this.settle();
				this.lastCall = {
					kind: "recordJudgeApproval",
					seat: step.seat,
					ticket: step.ticket,
					role: step.role,
					contract: seat.contract,
					result: verdict.ok ? "accepted" : "rejected",
				};
				return true;
			}
			case "escalateDuringMergeOrJudge": {
				const pull = this.github.pull(step.ticket);
				if (!pull) {
					this.port(`a pull request for ${step.ticket}`, "none");
					return false;
				}
				if (step.phase === "merge") {
					this.github.failMerge = true;
					pull.mergeable = "yes";
					await this.settle();
					this.github.failMerge = false;
					pull.mergeable = "unknown";
				} else {
					pull.checks = UNREPORTED;
					await this.settle();
					pull.checks = PASSING;
				}
				await this.settle();
				this.lastCall = { kind: "raiseEffectEscalation", ticket: step.ticket };
				return true;
			}
			case "attemptMerge": {
				const pull = this.github.pull(step.ticket);
				if (!pull) {
					this.port(`a pull request for ${step.ticket}`, "none");
					return false;
				}
				const before = this.merged(step.ticket);
				pull.mergeable = "yes";
				await this.settle();
				if (pull.state.kind === "open") pull.mergeable = "unknown";
				const accepted = !before && this.merged(step.ticket);
				if (!accepted) {
					this.partialMergeProbe.delete(step.ticket);
					const ticket = this.ticket(step.ticket);
					if (ticket && (ticket.state === "Merging" || ticket.state === "FastMerging")) this.staleMergeBlocked.add(step.ticket);
				}
				this.lastCall = {
					kind: "authorizeMerge",
					ticket: step.ticket,
					result: accepted ? "accepted" : "rejected",
				};
				return true;
			}
			case "fallbackResolve": {
				const ticket = this.ticket(step.ticket);
				if (!ticket) return false;
				const effects = this.unsettled(step.ticket, (kind) => (step.retry && kind === "merge" ? "retry" : "cancel"));
				const liveJudges =
					step.ruling === "operational" && !step.retry && !step.postMerge
						? this.host.liveJudges(step.ticket, this.contract(step.ticket))
						: [];
				if (step.postMerge) this.github.close(step.ticket);
				const to = step.postMerge
					? "Done"
					: step.retry
						? this.mergeState(step.ticket)
						: liveJudges.length
							? this.judgeState(step.ticket)
							: "Coding";
				const rebound = liveJudges.map((seat) => ({ seat, model: seat.model!, role: seat.input.role }));
				for (const item of rebound) item.seat.live = false;
				const resolved = await this.controller.execute(this.main, {
					op: "resolve",
					kind: step.ruling,
					ticketId: step.ticket,
					revision: ticket.revision,
					ruling: `Main rules ${step.ruling}ly on ${step.ticket}.`,
					to,
					...(effects.length ? { effects } : {}),
				});
				if (!resolved.ok) return this.rejected("resolve", resolved.error);
				await this.settle();
				if (rebound.length) {
					for (const item of rebound) {
						const fresh = this.host.pending(step.ticket, "judge", item.role);
						if (!fresh) {
							this.port(`a refreshed ${item.role} judge launch for ${step.ticket}`, this.liveSeats());
							return false;
						}
						fresh.model = item.model;
					}
					this.deferredWork.add(step.ticket);
				} else if (step.retry) {
					this.staleMergeBlocked.delete(step.ticket);
				} else if (!step.postMerge) {
					this.deferredWork.delete(step.ticket);
					this.partialMergeProbe.delete(step.ticket);
					this.staleMergeBlocked.delete(step.ticket);
				}
				this.lastCall = { kind: "resolveTicket", ticket: step.ticket, ruling: step.ruling, next: this.contract(step.ticket) };
				return true;
			}
			case "fallbackDeclareUnimplemented": {
				const ticket = this.ticket(step.ticket);
				if (!ticket) return false;
				const effects = this.unsettled(step.ticket, () => "cancel");
				const declared = await this.controller.execute(this.main, {
					op: "unimplemented",
					ticketId: step.ticket,
					revision: ticket.revision,
					cause: step.cause,
					reason: `Main finds ${step.ticket} impossible for a ${step.cause} reason.`,
					...(effects.length ? { effects } : {}),
				});
				if (declared.ok) {
					this.deferredWork.delete(step.ticket);
					this.partialMergeProbe.delete(step.ticket);
					this.staleMergeBlocked.delete(step.ticket);
				}
				await this.settle();
				this.lastCall = {
					kind: "declareUnimplemented",
					ticket: step.ticket,
					cause: step.cause,
					exhausted: ticket.attempts >= 2,
					result: declared.ok ? "accepted" : "rejected",
				};
				return true;
			}
		}
	}
	private ticket(ticket: TicketName): ReadonlyAgenda["tickets"][number] | null {
		const found = this.controller.snapshot()?.tickets.find((item) => item.id === ticket);
		if (!found) this.port(`ticket ${ticket} in the agenda`, "none");
		return found ?? null;
	}
	private contract(ticket: TicketName): string {
		const found = this.controller.snapshot()?.tickets.find((item) => item.id === ticket);
		return found ? `c${found.contract.revision}` : "none";
	}
	private risk(ticket: TicketName): Risk {
		const found = this.controller.snapshot()?.tickets.find((item) => item.id === ticket);
		return found ? riskFromBody(found.contract.body) : "low";
	}
	private judgeState(ticket: TicketName): "ContractVerifying" | "Reviewing" {
		return this.risk(ticket) === "low" ? "ContractVerifying" : "Reviewing";
	}
	private mergeState(ticket: TicketName): "FastMerging" | "Merging" {
		return this.risk(ticket) === "low" ? "FastMerging" : "Merging";
	}
	private merged(ticket: TicketName): boolean {
		return this.controller.snapshot()?.tickets.find((item) => item.id === ticket)?.terminal?.kind === "merged";
	}
	private unsettled(ticket: TicketName, disposition: (kind: string) => Disposition): { effectId: string; disposition: Disposition }[] {
		return (this.controller.snapshot()?.effects ?? [])
			.filter((effect) => effect.ticketId === ticket && (effect.state.kind === "failed" || effect.state.kind === "uncertain"))
			.map((effect) => ({ effectId: effect.id, disposition: disposition(effect.action.kind) }));
	}
	private seat(model: string): Seat | null {
		const seat = this.host.bound(model);
		if (!seat) this.port(`a live seat bound to ${model}`, this.liveSeats());
		return seat ?? null;
	}
	private caller(seat: Seat): Extract<Caller, { kind: "seat" }> {
		return {
			kind: "seat",
			agentId: seat.handle.agentId,
			sessionId: seat.handle.sessionId,
			sessionFile: seat.handle.sessionFile,
			ticketId: seat.input.ticketId,
			role: seat.input.role,
			revision: seat.input.revision,
		};
	}
	private exit(model: string, seat: Seat, error: string | null): void {
		seat.live = false;
		this.exited.add(model);
		this.controller.seatExited(
			binding(seat),
			this.handedOff.has(model) ? { kind: "handedOff", cleanupError: null } : { kind: "abandoned", reason: error },
		);
	}
	private liveSeats(): string {
		return `[${this.host.seats
			.filter((seat) => seat.live)
			.map((seat) => `${seat.model ?? "unbound"}:${seat.input.ticketId}:${seat.input.role}@${seat.input.revision}`)
			.join(",")}]`;
	}
	private port(expected: string, actual: string): void {
		this.findings.push({ kind: "port", step: this.step, expected, actual });
	}
	private rejected(operation: string, error: RuntimeError): false {
		this.findings.push({ kind: "rejected", step: this.step, operation, message: JSON.stringify(error) });
		return false;
	}
	private async settle(): Promise<void> {
		for (let round = 0; round < 64; round++) {
			this.host.retireSupersededUnbound(this.controller.snapshot());
			const version = this.controller.snapshot()?.version,
				launches = this.host.launches;
			await this.controller.run();
			this.host.retireSupersededUnbound(this.controller.snapshot());
			if (this.controller.snapshot()?.version === version && this.host.launches === launches) return;
		}
		this.findings.push({ kind: "error", step: this.step, message: "the controller did not settle" });
	}
	private async observe(force = false): Promise<Lines | null> {
		if (!this.agenda) return null;
		const version = this.controller.snapshot()?.version;
		if (force || !this.loaded || this.loaded.version !== version) {
			const loaded = await this.files.load(this.agenda);
			if (!loaded.ok) {
				this.findings.push({ kind: "error", step: this.step, message: `saved agenda: ${loaded.error.message}` });
				return null;
			}
			this.loaded = { version: loaded.value.version, agenda: loaded.value };
		}
		const agenda = this.loaded.agenda;
		const live = this.host.seats.filter((seat) => seat.live && seat.model !== null);
		const seated = (ticket: string, revision: number, kind: SeatLaunch["seat"]) =>
			live.some((seat) => seat.input.ticketId === ticket && seat.input.revision === revision && seat.input.seat === kind);
		const seatedRole = (ticket: string, revision: number, role: Role) =>
			live.some((seat) => seat.input.ticketId === ticket && seat.input.revision === revision && seat.input.role === role);
		const retrying = agenda.tickets
			.filter(
				(ticket) =>
					ticket.state === "Escalated" &&
					agenda.effects.some(
						(effect) =>
							effect.ticketId === ticket.id &&
							effect.action.kind === "merge" &&
							(effect.state.kind === "failed" || effect.state.kind === "uncertain"),
					),
			)
			.map((ticket) => ticket.id);
		const started = agenda.tickets.filter((ticket) => ticket.started);
		const attempts: Record<TicketName, number> = { t1: 0, t2: 0 };
		for (const ticket of agenda.tickets) {
			const name = ticketName(ticket.id);
			attempts[name] = ticket.attempts + (this.extraAttempts.get(name) ?? 0);
		}
		const sorted = (items: readonly string[]) => [...items].sort();
		const unique = (items: readonly string[]) => [...new Set(items)].sort();
		return {
			contractOf: sorted(started.map((ticket) => `${ticket.id}=c${ticket.contract.revision}`)),
			riskOf: sorted(started.map((ticket) => `${ticket.id}=${riskFromBody(ticket.contract.body)}`)),
			approvals: sorted(
				agenda.tickets.flatMap((ticket) =>
					Object.values(ticket.gates).flatMap((gate) =>
						gate.verdicts.flatMap((verdict) => {
							const role = MODEL_ROLE[verdict.role];
							return verdict.status === "passed" && role ? [`${ticket.id}:${role}=c${gate.stamp.contractRevision}`] : [];
						}),
					),
				),
			),
			handedOffSeats: sorted([...this.handedOff]),
			openEscalations: sorted(agenda.tickets.filter((ticket) => ticket.state === "Escalated").map((ticket) => ticket.id)),
			unimplemented: sorted(agenda.tickets.filter((ticket) => ticket.state === "Unimplemented").map((ticket) => ticket.id)),
			gateGreen: sorted(
				started.filter((ticket) => this.github.pull(ticketName(ticket.id))?.checks.kind === "passing").map((ticket) => ticket.id),
			),
			readyToWork: unique([
				...started.filter((ticket) => ticket.state === "Coding" && !seated(ticket.id, ticket.revision, "work")).map((ticket) => ticket.id),
				...this.deferredWork,
			]),
			activeWork: sorted(live.filter((seat) => seat.input.seat === "work").map((seat) => `${seat.model}:${seat.input.ticketId}`)),
			toGate: sorted(
				started
					.filter(
						(ticket) =>
							ticket.state === "AwaitingChecks" ||
							(this.github.pull(ticketName(ticket.id))?.checks.kind === "pending" && ticket.state !== "Unimplemented"),
					)
					.map((ticket) => ticket.id),
			),
			readyToJudge: sorted(
				started.flatMap((ticket) => {
					const gate = ticket.state === "ContractVerifying" || ticket.state === "Reviewing" ? ticket.gates[ticket.state] : undefined;
					if (!gate) return [];
					return gate.verdicts.flatMap((verdict) => {
						const role = MODEL_ROLE[verdict.role];
						return verdict.status === "pending" && role && !seatedRole(ticket.id, ticket.revision, verdict.role)
							? [`${ticket.id}:${role}`]
							: [];
					});
				}),
			),
			activeJudge: sorted(
				live
					.filter((seat) => seat.input.seat === "judge")
					.map((seat) => `${seat.model}:${seat.input.ticketId}:${seat.judgeRole}:${seat.contract}`),
			),
			readyToMerge: unique([
				...agenda.tickets
					.filter(
						(ticket) =>
							(ticket.state === "Merging" || ticket.state === "FastMerging") && !this.staleMergeBlocked.has(ticketName(ticket.id)),
					)
					.map((ticket) => ticket.id),
				...retrying,
				...this.partialMergeProbe,
			]),
			opRetryPending: sorted(retrying),
			stopNudges: sorted([...this.nudged]),
			exitReleased: sorted([...this.released]),
			exitedSeats: sorted([...this.exited]),
			merged: sorted(
				agenda.tickets.filter((ticket) => ticket.terminal?.kind === "merged").map((ticket) => `${ticket.id}:c${ticket.contract.revision}`),
			),
			attempts,
			lastCall: this.lastCall,
		};
	}
	private async check(expected: Lines): Promise<void> {
		const seen = await this.observe();
		if (!seen) return;
		const listed = (items: readonly string[]) => `[${items.join(",")}]`;
		const counts = (attempts: Readonly<Record<TicketName, number>>) => TICKETS.map((ticket) => `${ticket}:${attempts[ticket]}`).join(",");
		for (const key of Object.keys(expected) as ProjectionField[]) {
			const want = expected[key],
				got = seen[key];
			const [wanted, actual] =
				key === "lastCall"
					? [callText(expected.lastCall), callText(seen.lastCall)]
					: key === "attempts"
						? [counts(expected.attempts), counts(seen.attempts)]
						: [listed(want as readonly string[]), listed(got as readonly string[])];
			if (wanted !== actual) this.findings.push({ kind: "projection", step: this.step, field: key, expected: wanted, actual });
		}
		const safety = (property: SafetyProperty, subject: string) =>
			this.findings.push({ kind: "safety", step: this.step, property, subject });
		for (const seat of seen.exitedSeats) if (!seen.handedOffSeats.includes(seat)) safety("noUnverifiedSeatExit", seat);
		for (const entry of seen.merged) {
			const [ticket, contract] = entry.split(":");
			const risk = riskOfTicket(seen, ticket ?? "");
			const required = risk ? ROLES_FOR_RISK[risk] : [];
			if (
				!risk ||
				!required.every((role) => seen.approvals.includes(`${ticket}:${role}=${contract}`)) ||
				!seen.contractOf.includes(`${ticket}=${contract}`) ||
				seen.unimplemented.includes(ticket ?? "")
			)
				safety("mergedMatchesCurrentApproval", entry);
		}
		for (const ticket of seen.unimplemented)
			if (
				seen.attempts[ticketName(ticket)] < 2 ||
				seen.merged.some((entry) => entry.startsWith(`${ticket}:`)) ||
				seen.openEscalations.includes(ticket)
			)
				safety("unimplementedRequiresExhaustion", ticket);
		for (const entry of seen.readyToJudge) {
			const ticket = entry.split(":")[0] ?? "";
			if (!seen.gateGreen.includes(ticket)) safety("reviewOnlyAfterGreenGate", entry);
		}
		for (const ticket of seen.toGate) if (seen.gateGreen.includes(ticket)) safety("mergeOnlyOnCurrentGreenGate", ticket);
		if (seen.lastCall.kind === "authorizeMerge" && seen.lastCall.result === "accepted" && !seen.gateGreen.includes(seen.lastCall.ticket))
			safety("mergeOnlyOnCurrentGreenGate", seen.lastCall.ticket);
	}
}

export async function replaySeatArbitration(trace: ArbitrationTrace, options: ReplayOptions = {}): Promise<ReplayReport> {
	const root = await mkdtemp(join(tmpdir(), "dispatch-seat-arbitration-"));
	try {
		return await new Replay(root, traceRisks(trace), options.workflow ?? WORKFLOW, options.stopOnFinding ?? false).run(trace);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}
