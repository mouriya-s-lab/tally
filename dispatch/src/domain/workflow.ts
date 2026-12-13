import { CACHE_TTLS, type CacheTtl, describeHarnessError, type HarnessSpec, harnessFields, parseHarnessChoice } from "./harness.ts";
import { RISK_TIERS, type RiskTier } from "./meta.ts";
import type { ChecksSnapshot, DeepReadonly, ParseError, PrSnapshot, Result, Role, Verdict } from "./model.ts";
import { encodeSeatProfile, parseSeatProfile, type SeatProfile, WORKFLOW_PRESETS, type WorkflowPreset } from "./profile.ts";

export const ESCALATE = "escalate";
export const ESCALATED = "Escalated";
export const ASKING = "Asking";
export const REPLACED = "Replaced";
export const UNIMPLEMENTED = "Unimplemented";
export const SUSPENDED_ON_GRAPH = "SuspendedOnGraph";

export type Condition =
	| { kind: "checks"; is: ChecksSnapshot["kind"] }
	| { kind: "mergeable"; is: PrSnapshot["mergeable"] }
	| { kind: "visits"; state: string; atLeast: number }
	| { kind: "tier"; is: RiskTier }
	| { kind: "all"; of: Condition[] }
	| { kind: "any"; of: Condition[] }
	| { kind: "not"; of: Condition };
export type Branch = { when: Condition; to: string };
export type Route = { branches: Branch[]; otherwise: string };
export type Guard = { when: Condition; otherwise: string };
export const JUDGE_STANCES = ["whiteBox", "blackBox", "postMerge", "contractVerifier"] as const;
export type JudgeStance = (typeof JUDGE_STANCES)[number];
export type JudgeSubject = "pullRequest" | "mergeCommit" | "parent";
export type SeatOptions = { harness?: HarnessSpec; model?: string; effort?: string; cacheTtl?: CacheTtl; profile?: SeatProfile };
export type StateProfile = { profile?: SeatProfile };
export type Judge = { role: Role; agent: string; brief: string; stance?: JudgeStance } & SeatOptions;
export const COMMAND_WORKSPACES = ["coordinator", "commit", "base"] as const;
export type CommandWorkspaceKind = (typeof COMMAND_WORKSPACES)[number];
export const TICKET_COMMAND_CONFIRMS = ["merged", "issueClosed", "exitZero"] as const;
export type TicketCommandConfirm = (typeof TICKET_COMMAND_CONFIRMS)[number];
export const PARENT_COMMAND_CONFIRMS = ["parentClosed", "exitZero"] as const;
export type ParentCommandConfirm = (typeof PARENT_COMMAND_CONFIRMS)[number];
export type CommandSubject = "ticket" | "pullRequest" | "mergeCommit";
export const DEFAULT_CHECK_TIMEOUT_SECONDS = 60;
export const DEFAULT_COMMAND_TIMEOUT_SECONDS = 120;
export type Observe = { checksFailed: string; conflict: string; behind: string; drift: string };
export type TicketAction =
	| { kind: "publishPr" }
	| { kind: "merge"; requires: string[]; observe: Observe }
	| { kind: "closeIssue"; requires: string[] }
	| { kind: "rerunChecks" }
	| {
			kind: "command";
			command: string[];
			confirm: "merged";
			subject: "pullRequest";
			workspace: "coordinator" | "commit";
			timeoutSeconds: number;
			requires: string[];
			observe: Observe;
	  }
	| {
			kind: "command";
			command: string[];
			confirm: "issueClosed";
			subject: "mergeCommit";
			workspace: "coordinator" | "commit";
			timeoutSeconds: number;
			requires: string[];
	  }
	| {
			kind: "command";
			command: string[];
			confirm: "exitZero";
			subject: "ticket";
			workspace: "coordinator" | "base";
			timeoutSeconds: number;
			requires: string[];
	  }
	| {
			kind: "command";
			command: string[];
			confirm: "exitZero";
			subject: "pullRequest";
			workspace: "coordinator" | "commit";
			timeoutSeconds: number;
			requires: string[];
			observe: Observe;
	  }
	| {
			kind: "command";
			command: string[];
			confirm: "exitZero";
			subject: "mergeCommit";
			workspace: "coordinator" | "commit";
			timeoutSeconds: number;
			requires: string[];
	  };
export type TicketState =
	| ({
			kind: "work";
			role: Role;
			agent: string;
			brief: string;
			guard: Guard | null;
			on: { submitted: Route; escalated: Route };
	  } & SeatOptions)
	| ({
			kind: "judge";
			subject: "pullRequest";
			judges: Judge[];
			guard: Guard | null;
			observe: Observe;
			on: { passed: Route; rejected: Route; escalated: Route };
	  } & StateProfile)
	| ({
			kind: "judge";
			subject: "mergeCommit";
			judges: Judge[];
			guard: Guard | null;
			on: { passed: Route; rejected: Route; escalated: Route };
	  } & StateProfile)
	| {
			kind: "check";
			subject: "pullRequest";
			command: string[];
			workspace: "coordinator" | "commit";
			timeoutSeconds: number;
			guard: Guard | null;
			observe: Observe;
			on: { passed: Route; failed: Route; error: Route };
	  }
	| {
			kind: "check";
			subject: "mergeCommit";
			command: string[];
			workspace: "coordinator" | "commit";
			timeoutSeconds: number;
			guard: Guard | null;
			on: { passed: Route; failed: Route; error: Route };
	  }
	| { kind: "action"; action: TicketAction; guard: Guard | null; on: { done: Route } }
	| { kind: "decision"; guard: Guard | null; observe: Observe; branches: Branch[]; otherwise: string | null }
	| { kind: "final"; guard: Guard | null };
export type ParentAction =
	| { kind: "closeParent"; requires: string[] }
	| {
			kind: "command";
			command: string[];
			confirm: ParentCommandConfirm;
			workspace: "coordinator" | "base";
			timeoutSeconds: number;
			requires: string[];
	  };
export type ParentState =
	| ({ kind: "judge"; judges: Judge[]; guard: Guard | null; on: { passed: Route; rejected: Route; escalated: Route } } & StateProfile)
	| {
			kind: "check";
			command: string[];
			workspace: "coordinator" | "base";
			timeoutSeconds: number;
			guard: Guard | null;
			on: { passed: Route; failed: Route; error: Route };
	  }
	| { kind: "action"; action: ParentAction; guard: Guard | null; on: { done: Route } }
	| { kind: "decision"; guard: Guard | null; branches: Branch[]; otherwise: string | null }
	| { kind: "final"; guard: Guard | null };
export type Workflow = {
	workflowPreset?: WorkflowPreset;
	seatProfile?: SeatProfile;
	ticket: { initial: string; adopted: { pullRequest: string; mergeCommit: string }; states: Record<string, TicketState> };
	parent: { initial: string; states: Record<string, ParentState> };
};

class Invalid extends Error {
	constructor(
		readonly path: string,
		reason: string,
	) {
		super(reason);
	}
}
type Raw = Record<string, unknown>;
const NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;
const CHECKS = ["passing", "failing", "pending", "unknown"] as const satisfies readonly ChecksSnapshot["kind"][];
const MERGEABLE = ["yes", "no", "behind", "draft", "unknown"] as const satisfies readonly PrSnapshot["mergeable"][];
const SEAT = ["harness", "runtime", "model", "effort", "cacheTtl", "profile"] as const;
const STANCE_SUBJECTS: { readonly [Stance in JudgeStance]: readonly JudgeSubject[] } = {
	whiteBox: ["pullRequest"],
	blackBox: ["pullRequest", "mergeCommit", "parent"],
	postMerge: ["mergeCommit"],
	contractVerifier: ["pullRequest"],
};

function record(value: unknown, path: string, keys: readonly string[]): Raw {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Invalid(path, "must be a mapping");
	for (const key of Object.keys(value))
		if (!keys.includes(key)) throw new Invalid(`${path}.${key}`, `unknown field; expected one of ${keys.join(", ")}`);
	return value as Raw;
}
function text(value: unknown, path: string): string {
	if (typeof value !== "string" || !value.trim()) throw new Invalid(path, "must be a nonempty string");
	return value;
}
function name(value: unknown, path: string): string {
	const result = text(value, path);
	if (!NAME.test(result)) throw new Invalid(path, "must start with a letter and use only letters, digits, _ or -");
	return result;
}
function list(value: unknown, path: string): unknown[] {
	if (!Array.isArray(value)) throw new Invalid(path, "must be a list");
	return value;
}
function oneOf<const T extends readonly string[]>(value: unknown, path: string, values: T): T[number] {
	if (typeof value !== "string" || !values.includes(value))
		throw new Invalid(path, `must be one of ${values.join(", ")} (quote yes/no in YAML)`);
	return value;
}
function profile(value: unknown, path: string): SeatProfile {
	const parsed = parseSeatProfile(value, path);
	if (!parsed.ok) throw new Invalid(parsed.error.path, parsed.error.reason);
	return parsed.value;
}
function stateProfile(raw: Raw, path: string): StateProfile {
	return raw.profile === undefined ? {} : { profile: profile(raw.profile, `${path}.profile`) };
}
function condition(value: unknown, path: string): Condition {
	const raw = record(value, path, ["checks", "mergeable", "visits", "tier", "all", "any", "not"]);
	const keys = Object.keys(raw);
	if (keys.length !== 1) throw new Invalid(path, "a condition has exactly one of checks, mergeable, visits, tier, all, any, not");
	const key = keys[0]!;
	switch (key) {
		case "checks":
			return { kind: "checks", is: oneOf(raw.checks, `${path}.checks`, CHECKS) };
		case "mergeable":
			return { kind: "mergeable", is: oneOf(raw.mergeable, `${path}.mergeable`, MERGEABLE) };
		case "visits": {
			const visits = record(raw.visits, `${path}.visits`, ["state", "atLeast"]);
			const atLeast = visits.atLeast;
			if (typeof atLeast !== "number" || !Number.isSafeInteger(atLeast) || atLeast < 1)
				throw new Invalid(`${path}.visits.atLeast`, "must be a positive whole number");
			return { kind: "visits", state: name(visits.state, `${path}.visits.state`), atLeast };
		}
		case "tier":
			return { kind: "tier", is: oneOf(raw.tier, `${path}.tier`, RISK_TIERS) };
		case "all":
		case "any": {
			const of = list(raw[key], `${path}.${key}`).map((item, index) => condition(item, `${path}.${key}[${index}]`));
			if (!of.length) throw new Invalid(`${path}.${key}`, "must list at least one condition");
			return { kind: key, of };
		}
		default:
			return { kind: "not", of: condition(raw.not, `${path}.not`) };
	}
}
function route(value: unknown, path: string): Route {
	if (typeof value === "string") return { branches: [], otherwise: name(value, path) };
	const items = list(value, path);
	if (!items.length) throw new Invalid(path, "must name a target or list branches");
	const branches: Branch[] = [];
	for (const [index, item] of items.entries()) {
		const raw = record(item, `${path}[${index}]`, ["when", "to"]);
		const to = name(raw.to, `${path}[${index}].to`);
		const last = index === items.length - 1;
		if (raw.when === undefined) {
			if (!last) throw new Invalid(`${path}[${index}]`, "only the last branch may omit when");
			return { branches, otherwise: to };
		}
		if (last) throw new Invalid(path, "the last branch must omit when and name the fallback target");
		branches.push({ when: condition(raw.when, `${path}[${index}].when`), to });
	}
	throw new Invalid(path, "the last branch must omit when and name the fallback target");
}
function decisionBranches(value: unknown, path: string): { branches: Branch[]; otherwise: string | null } {
	const items = list(value, path);
	if (!items.length) throw new Invalid(path, "must list at least one branch");
	const branches: Branch[] = [];
	for (const [index, item] of items.entries()) {
		const raw = record(item, `${path}[${index}]`, ["when", "to"]);
		const to = name(raw.to, `${path}[${index}].to`);
		if (raw.when !== undefined) {
			branches.push({ when: condition(raw.when, `${path}[${index}].when`), to });
			continue;
		}
		if (index !== items.length - 1) throw new Invalid(`${path}[${index}]`, "only the last branch may omit when");
		return { branches, otherwise: to };
	}
	return { branches, otherwise: null };
}
function guard(raw: Raw, path: string): Guard | null {
	if (raw.when === undefined && raw.otherwise === undefined) return null;
	if (raw.when === undefined || raw.otherwise === undefined) throw new Invalid(path, "when and otherwise must be given together");
	return { when: condition(raw.when, `${path}.when`), otherwise: name(raw.otherwise, `${path}.otherwise`) };
}
function seatOptions(raw: Raw, path: string): SeatOptions {
	const harness = parseHarnessChoice(raw.harness, raw.runtime);
	if (!harness.ok)
		throw new Invalid(`${path}.${harness.error.kind === "unknownHarness" ? "harness" : "runtime"}`, describeHarnessError(harness.error));
	return {
		...(harness.value ? { harness: harness.value } : {}),
		...(raw.model === undefined ? {} : { model: text(raw.model, `${path}.model`) }),
		...(raw.effort === undefined ? {} : { effort: text(raw.effort, `${path}.effort`) }),
		...(raw.cacheTtl === undefined ? {} : { cacheTtl: oneOf(raw.cacheTtl, `${path}.cacheTtl`, CACHE_TTLS) }),
		...stateProfile(raw, path),
	};
}
function judges(value: unknown, path: string): Judge[] {
	return list(value, path).map((item, index) => {
		const raw = record(item, `${path}[${index}]`, ["role", "agent", "brief", "stance", ...SEAT]);
		return {
			role: name(raw.role, `${path}[${index}].role`),
			agent: text(raw.agent, `${path}[${index}].agent`),
			brief: text(raw.brief, `${path}[${index}].brief`),
			...(raw.stance === undefined ? {} : { stance: oneOf(raw.stance, `${path}[${index}].stance`, JUDGE_STANCES) }),
			...seatOptions(raw, `${path}[${index}]`),
		};
	});
}
function outcomes<const K extends readonly string[]>(value: unknown, path: string, keys: K): Record<K[number], Route> {
	const raw = record(value, path, keys);
	const result = {} as Record<K[number], Route>;
	for (const key of keys as readonly K[number][]) {
		if (raw[key] === undefined) throw new Invalid(`${path}.${key}`, "every outcome of this state kind needs a target");
		result[key] = route(raw[key], `${path}.${key}`);
	}
	return result;
}
function observe(value: unknown, path: string): Observe {
	const raw = value === undefined ? {} : record(value, path, ["checksFailed", "conflict", "behind", "drift"]);
	const target = (key: keyof Observe) => (raw[key] === undefined ? ESCALATE : name(raw[key], `${path}.${key}`));
	return {
		checksFailed: target("checksFailed"),
		conflict: target("conflict"),
		behind: target("behind"),
		drift: target("drift"),
	};
}
const TICKET_BASE_VARS: ReadonlySet<string> = new Set([
	"agenda.id",
	"ticket.id",
	"issue.ref",
	"issue.owner",
	"issue.repo",
	"issue.number",
	"target.repo",
	"target.owner",
	"target.name",
	"target.base",
]);
const PULL_REQUEST_VARS: ReadonlySet<string> = new Set([
	...TICKET_BASE_VARS,
	"pr.ref",
	"pr.owner",
	"pr.repo",
	"pr.number",
	"pr.head",
	"pr.branch",
	"pr.headRepo",
]);
const MERGE_COMMIT_VARS: ReadonlySet<string> = new Set([...TICKET_BASE_VARS, "merge.sha", "pr.ref", "pr.owner", "pr.repo", "pr.number"]);
const PARENT_VARS: ReadonlySet<string> = new Set(["agenda.id", "closure.id", "parent.ref", "parent.owner", "parent.repo", "parent.number"]);

function scanTemplate(value: string, resolve: (variable: string) => Result<string, string>): Result<string, string> {
	let output = "";
	let cursor = 0;
	while (cursor < value.length) {
		const open = value.indexOf("{{", cursor);
		const close = value.indexOf("}}", cursor);
		if (close !== -1 && (open === -1 || close < open)) return { ok: false, error: "stray '}}' in command template" };
		if (open === -1) {
			output += value.slice(cursor);
			break;
		}
		output += value.slice(cursor, open);
		const end = value.indexOf("}}", open + 2);
		if (end === -1) return { ok: false, error: "unclosed '{{' in command template" };
		const nested = value.indexOf("{{", open + 2);
		if (nested !== -1 && nested < end) return { ok: false, error: "unclosed '{{' in command template" };
		const variable = value.slice(open + 2, end);
		if (variable.trim().length === 0) return { ok: false, error: "empty '{{}}' placeholder in command template" };
		if (variable !== variable.trim()) return { ok: false, error: `placeholder '{{${variable}}}' must not contain surrounding whitespace` };
		const substituted = resolve(variable);
		if (!substituted.ok) return substituted;
		output += substituted.value;
		cursor = end + 2;
	}
	return { ok: true, value: output };
}

export function interpolateCommand(argv: readonly string[], vars: Readonly<Record<string, string>>): Result<string[], string> {
	const result: string[] = [];
	for (const [index, arg] of argv.entries()) {
		const resolved = scanTemplate(arg, (variable) =>
			Object.hasOwn(vars, variable)
				? { ok: true, value: vars[variable]! }
				: { ok: false, error: `missing template variable '{{${variable}}}' in command[${index}]` },
		);
		if (!resolved.ok) return resolved;
		result.push(resolved.value);
	}
	return { ok: true, value: result };
}

function commandArgs(value: unknown, path: string, allowed: ReadonlySet<string>): string[] {
	const items = list(value, path);
	if (!items.length) throw new Invalid(path, "must list at least one command argument");
	return items.map((item, index) => {
		const itemPath = `${path}[${index}]`;
		const arg = text(item, itemPath);
		const checked = scanTemplate(arg, (variable) =>
			allowed.has(variable)
				? { ok: true, value: "" }
				: { ok: false, error: `unknown template variable '{{${variable}}}'; allowed: ${[...allowed].join(", ")}` },
		);
		if (!checked.ok) throw new Invalid(itemPath, checked.error);
		return arg;
	});
}

function timeoutSeconds(value: unknown, path: string, fallback: number): number {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Invalid(path, "must be a positive whole number");
	return value;
}

function requires(value: unknown, path: string): string[] {
	return value === undefined ? [] : list(value, path).map((item, index) => name(item, `${path}[${index}]`));
}
const GUARD = ["when", "otherwise"] as const;
function ticketState(value: unknown, path: string): TicketState {
	const kind = oneOf(
		record(value, path, [
			"kind",
			"when",
			"otherwise",
			"role",
			"agent",
			"brief",
			...SEAT,
			"subject",
			"judges",
			"action",
			"command",
			"confirm",
			"workspace",
			"timeoutSeconds",
			"requires",
			"observe",
			"branches",
			"on",
		]).kind,
		`${path}.kind`,
		["work", "judge", "check", "action", "decision", "final"],
	);
	switch (kind) {
		case "work": {
			const raw = record(value, path, ["kind", ...GUARD, "role", "agent", "brief", ...SEAT, "on"]);
			return {
				kind,
				role: name(raw.role, `${path}.role`),
				agent: text(raw.agent, `${path}.agent`),
				brief: text(raw.brief, `${path}.brief`),
				...seatOptions(raw, path),
				guard: guard(raw, path),
				on: outcomes(raw.on, `${path}.on`, ["submitted", "escalated"]),
			};
		}
		case "judge": {
			const subject = oneOf(
				record(value, path, ["kind", ...GUARD, "subject", "judges", "profile", "observe", "on"]).subject,
				`${path}.subject`,
				["pullRequest", "mergeCommit"],
			);
			const raw = record(
				value,
				path,
				subject === "pullRequest"
					? ["kind", ...GUARD, "subject", "judges", "profile", "observe", "on"]
					: ["kind", ...GUARD, "subject", "judges", "profile", "on"],
			);
			const common = {
				judges: judges(raw.judges, `${path}.judges`),
				guard: guard(raw, path),
				on: outcomes(raw.on, `${path}.on`, ["passed", "rejected", "escalated"]),
				...stateProfile(raw, path),
			};
			return subject === "pullRequest"
				? { kind, subject, ...common, observe: observe(raw.observe, `${path}.observe`) }
				: { kind, subject, ...common };
		}
		case "check": {
			const subject = oneOf(
				record(value, path, ["kind", ...GUARD, "subject", "command", "workspace", "timeoutSeconds", "observe", "on"]).subject,
				`${path}.subject`,
				["pullRequest", "mergeCommit"],
			);
			const raw = record(
				value,
				path,
				subject === "pullRequest"
					? ["kind", ...GUARD, "subject", "command", "workspace", "timeoutSeconds", "observe", "on"]
					: ["kind", ...GUARD, "subject", "command", "workspace", "timeoutSeconds", "on"],
			);
			const workspace = raw.workspace === undefined ? "coordinator" : oneOf(raw.workspace, `${path}.workspace`, ["coordinator", "commit"]);
			const common = {
				command: commandArgs(raw.command, `${path}.command`, subject === "pullRequest" ? PULL_REQUEST_VARS : MERGE_COMMIT_VARS),
				workspace,
				timeoutSeconds: timeoutSeconds(raw.timeoutSeconds, `${path}.timeoutSeconds`, DEFAULT_CHECK_TIMEOUT_SECONDS),
				guard: guard(raw, path),
				on: outcomes(raw.on, `${path}.on`, ["passed", "failed", "error"]),
			};
			return subject === "pullRequest"
				? { kind, subject, ...common, observe: observe(raw.observe, `${path}.observe`) }
				: { kind, subject, ...common };
		}
		case "action": {
			const prelim = record(value, path, [
				"kind",
				...GUARD,
				"action",
				"command",
				"confirm",
				"subject",
				"workspace",
				"timeoutSeconds",
				"requires",
				"observe",
				"on",
			]);
			const action = oneOf(prelim.action, `${path}.action`, ["publishPr", "merge", "closeIssue", "rerunChecks", "command"]);
			if (action === "command") {
				const confirm = oneOf(prelim.confirm, `${path}.confirm`, TICKET_COMMAND_CONFIRMS);
				if (confirm === "merged") {
					const subject = prelim.subject === undefined ? "pullRequest" : oneOf(prelim.subject, `${path}.subject`, ["pullRequest"]);
					const raw = record(value, path, [
						"kind",
						...GUARD,
						"action",
						"command",
						"confirm",
						"subject",
						"workspace",
						"timeoutSeconds",
						"requires",
						"observe",
						"on",
					]);
					return {
						kind,
						action: {
							kind: "command",
							command: commandArgs(raw.command, `${path}.command`, PULL_REQUEST_VARS),
							confirm,
							subject,
							workspace: raw.workspace === undefined ? "coordinator" : oneOf(raw.workspace, `${path}.workspace`, ["coordinator", "commit"]),
							timeoutSeconds: timeoutSeconds(raw.timeoutSeconds, `${path}.timeoutSeconds`, DEFAULT_COMMAND_TIMEOUT_SECONDS),
							requires: requires(raw.requires, `${path}.requires`),
							observe: observe(raw.observe, `${path}.observe`),
						},
						guard: guard(raw, path),
						on: outcomes(raw.on, `${path}.on`, ["done"]),
					};
				}
				if (confirm === "issueClosed") {
					const subject = prelim.subject === undefined ? "mergeCommit" : oneOf(prelim.subject, `${path}.subject`, ["mergeCommit"]);
					const raw = record(value, path, [
						"kind",
						...GUARD,
						"action",
						"command",
						"confirm",
						"subject",
						"workspace",
						"timeoutSeconds",
						"requires",
						"on",
					]);
					return {
						kind,
						action: {
							kind: "command",
							command: commandArgs(raw.command, `${path}.command`, MERGE_COMMIT_VARS),
							confirm,
							subject,
							workspace: raw.workspace === undefined ? "coordinator" : oneOf(raw.workspace, `${path}.workspace`, ["coordinator", "commit"]),
							timeoutSeconds: timeoutSeconds(raw.timeoutSeconds, `${path}.timeoutSeconds`, DEFAULT_COMMAND_TIMEOUT_SECONDS),
							requires: requires(raw.requires, `${path}.requires`),
						},
						guard: guard(raw, path),
						on: outcomes(raw.on, `${path}.on`, ["done"]),
					};
				}
				const subject =
					prelim.subject === undefined ? "ticket" : oneOf(prelim.subject, `${path}.subject`, ["ticket", "pullRequest", "mergeCommit"]);
				if (subject === "pullRequest") {
					const raw = record(value, path, [
						"kind",
						...GUARD,
						"action",
						"command",
						"confirm",
						"subject",
						"workspace",
						"timeoutSeconds",
						"requires",
						"observe",
						"on",
					]);
					return {
						kind,
						action: {
							kind: "command",
							command: commandArgs(raw.command, `${path}.command`, PULL_REQUEST_VARS),
							confirm,
							subject,
							workspace: raw.workspace === undefined ? "coordinator" : oneOf(raw.workspace, `${path}.workspace`, ["coordinator", "commit"]),
							timeoutSeconds: timeoutSeconds(raw.timeoutSeconds, `${path}.timeoutSeconds`, DEFAULT_COMMAND_TIMEOUT_SECONDS),
							requires: requires(raw.requires, `${path}.requires`),
							observe: observe(raw.observe, `${path}.observe`),
						},
						guard: guard(raw, path),
						on: outcomes(raw.on, `${path}.on`, ["done"]),
					};
				}
				const raw = record(value, path, [
					"kind",
					...GUARD,
					"action",
					"command",
					"confirm",
					"subject",
					"workspace",
					"timeoutSeconds",
					"requires",
					"on",
				]);
				if (subject === "mergeCommit") {
					return {
						kind,
						action: {
							kind: "command",
							command: commandArgs(raw.command, `${path}.command`, MERGE_COMMIT_VARS),
							confirm,
							subject,
							workspace: raw.workspace === undefined ? "coordinator" : oneOf(raw.workspace, `${path}.workspace`, ["coordinator", "commit"]),
							timeoutSeconds: timeoutSeconds(raw.timeoutSeconds, `${path}.timeoutSeconds`, DEFAULT_COMMAND_TIMEOUT_SECONDS),
							requires: requires(raw.requires, `${path}.requires`),
						},
						guard: guard(raw, path),
						on: outcomes(raw.on, `${path}.on`, ["done"]),
					};
				}
				return {
					kind,
					action: {
						kind: "command",
						command: commandArgs(raw.command, `${path}.command`, TICKET_BASE_VARS),
						confirm,
						subject,
						workspace: raw.workspace === undefined ? "coordinator" : oneOf(raw.workspace, `${path}.workspace`, ["coordinator", "base"]),
						timeoutSeconds: timeoutSeconds(raw.timeoutSeconds, `${path}.timeoutSeconds`, DEFAULT_COMMAND_TIMEOUT_SECONDS),
						requires: requires(raw.requires, `${path}.requires`),
					},
					guard: guard(raw, path),
					on: outcomes(raw.on, `${path}.on`, ["done"]),
				};
			}
			const raw = record(
				value,
				path,
				action === "merge"
					? ["kind", ...GUARD, "action", "requires", "observe", "on"]
					: action === "closeIssue"
						? ["kind", ...GUARD, "action", "requires", "on"]
						: ["kind", ...GUARD, "action", "on"],
			);
			const parsed: TicketAction =
				action === "merge"
					? { kind: action, requires: requires(raw.requires, `${path}.requires`), observe: observe(raw.observe, `${path}.observe`) }
					: action === "closeIssue"
						? { kind: action, requires: requires(raw.requires, `${path}.requires`) }
						: { kind: action };
			return { kind, action: parsed, guard: guard(raw, path), on: outcomes(raw.on, `${path}.on`, ["done"]) };
		}
		case "decision": {
			const raw = record(value, path, ["kind", ...GUARD, "observe", "branches"]);
			return {
				kind,
				guard: guard(raw, path),
				observe: observe(raw.observe, `${path}.observe`),
				...decisionBranches(raw.branches, `${path}.branches`),
			};
		}
		case "final":
			return { kind, guard: guard(record(value, path, ["kind", ...GUARD]), path) };
	}
}
function parentState(value: unknown, path: string): ParentState {
	const kind = oneOf(
		record(value, path, [
			"kind",
			"when",
			"otherwise",
			"judges",
			"profile",
			"action",
			"command",
			"confirm",
			"workspace",
			"timeoutSeconds",
			"requires",
			"branches",
			"on",
		]).kind,
		`${path}.kind`,
		["judge", "check", "action", "decision", "final"],
	);
	switch (kind) {
		case "judge": {
			const raw = record(value, path, ["kind", ...GUARD, "judges", "profile", "on"]);
			return {
				kind,
				judges: judges(raw.judges, `${path}.judges`),
				guard: guard(raw, path),
				on: outcomes(raw.on, `${path}.on`, ["passed", "rejected", "escalated"]),
				...stateProfile(raw, path),
			};
		}
		case "check": {
			const raw = record(value, path, ["kind", ...GUARD, "command", "workspace", "timeoutSeconds", "on"]);
			return {
				kind,
				command: commandArgs(raw.command, `${path}.command`, PARENT_VARS),
				workspace: raw.workspace === undefined ? "coordinator" : oneOf(raw.workspace, `${path}.workspace`, ["coordinator", "base"]),
				timeoutSeconds: timeoutSeconds(raw.timeoutSeconds, `${path}.timeoutSeconds`, DEFAULT_CHECK_TIMEOUT_SECONDS),
				guard: guard(raw, path),
				on: outcomes(raw.on, `${path}.on`, ["passed", "failed", "error"]),
			};
		}
		case "action": {
			const prelim = record(value, path, [
				"kind",
				...GUARD,
				"action",
				"command",
				"confirm",
				"workspace",
				"timeoutSeconds",
				"requires",
				"on",
			]);
			const action = oneOf(prelim.action, `${path}.action`, ["closeParent", "command"]);
			if (action === "command") {
				const raw = record(value, path, [
					"kind",
					...GUARD,
					"action",
					"command",
					"confirm",
					"workspace",
					"timeoutSeconds",
					"requires",
					"on",
				]);
				return {
					kind,
					action: {
						kind: "command",
						command: commandArgs(raw.command, `${path}.command`, PARENT_VARS),
						confirm: oneOf(raw.confirm, `${path}.confirm`, PARENT_COMMAND_CONFIRMS),
						workspace: raw.workspace === undefined ? "coordinator" : oneOf(raw.workspace, `${path}.workspace`, ["coordinator", "base"]),
						timeoutSeconds: timeoutSeconds(raw.timeoutSeconds, `${path}.timeoutSeconds`, DEFAULT_COMMAND_TIMEOUT_SECONDS),
						requires: requires(raw.requires, `${path}.requires`),
					},
					guard: guard(raw, path),
					on: outcomes(raw.on, `${path}.on`, ["done"]),
				};
			}
			const raw = record(value, path, ["kind", ...GUARD, "action", "requires", "on"]);
			return {
				kind,
				action: { kind: action, requires: requires(raw.requires, `${path}.requires`) },
				guard: guard(raw, path),
				on: outcomes(raw.on, `${path}.on`, ["done"]),
			};
		}
		case "decision": {
			const raw = record(value, path, ["kind", ...GUARD, "branches"]);
			return { kind, guard: guard(raw, path), ...decisionBranches(raw.branches, `${path}.branches`) };
		}
		case "final":
			return { kind, guard: guard(record(value, path, ["kind", ...GUARD]), path) };
	}
}
function states<S>(value: unknown, path: string, parse: (value: unknown, path: string) => S): Record<string, S> {
	const raw = record(value, path, Object.keys(typeof value === "object" && value !== null ? value : {}));
	const result: Record<string, S> = {};
	for (const [key, item] of Object.entries(raw)) {
		name(key, `${path}.${key}`);
		if (key === ESCALATE || key === ESCALATED) throw new Invalid(`${path}.${key}`, `${key} is reserved for Main's escalation`);
		if (key === ASKING) throw new Invalid(`${path}.${key}`, `${key} is reserved for a worker question the intent guardians settle`);
		if (key === REPLACED) throw new Invalid(`${path}.${key}`, `${key} is reserved for a ticket whose issue was replaced while it asked`);
		if (key === UNIMPLEMENTED) throw new Invalid(`${path}.${key}`, `${key} is reserved for a ticket Main declared unimplemented`);
		if (key === SUSPENDED_ON_GRAPH)
			throw new Invalid(`${path}.${key}`, `${key} is reserved for a ticket suspended behind a runtime touch-set collision`);
		result[key] = parse(item, `${path}.${key}`);
	}
	if (!Object.keys(result).length) throw new Invalid(path, "must define at least one state");
	return result;
}

type AnyState = TicketState | ParentState;
function conditions(state: DeepReadonly<AnyState>): DeepReadonly<Condition>[] {
	const routes: DeepReadonly<Route>[] = "on" in state ? Object.values(state.on) : [];
	return [
		...(state.guard ? [state.guard.when] : []),
		...routes.flatMap((item) => item.branches.map((branch) => branch.when)),
		...(state.kind === "decision" ? state.branches.map((branch) => branch.when) : []),
	];
}
function flatten(condition: DeepReadonly<Condition>): DeepReadonly<Condition>[] {
	switch (condition.kind) {
		case "all":
		case "any":
			return [condition, ...condition.of.flatMap(flatten)];
		case "not":
			return [condition, ...flatten(condition.of)];
		case "checks":
		case "mergeable":
		case "visits":
		case "tier":
			return [condition];
	}
}
function targets(state: AnyState): string[] {
	const routes = "on" in state ? Object.values(state.on) : [];
	const observed =
		"observe" in state
			? Object.values(state.observe)
			: state.kind === "action" && "observe" in state.action
				? Object.values(state.action.observe)
				: [];
	return [
		...routes.flatMap((item) => [...item.branches.map((branch) => branch.to), item.otherwise]),
		...(state.kind === "decision" ? [...state.branches.map((branch) => branch.to), ...(state.otherwise ? [state.otherwise] : [])] : []),
		...(state.guard ? [state.guard.otherwise] : []),
		...observed,
	];
}
function validateMachine(machine: Record<string, AnyState>, entries: string[], path: string, parent: boolean): void {
	const exists = (target: string) => target === ESCALATE || target in machine;
	for (const entry of entries) if (!(entry in machine)) throw new Invalid(path, `entry state ${entry} is not defined`);
	for (const [key, state] of Object.entries(machine)) {
		for (const target of targets(state))
			if (!exists(target)) throw new Invalid(`${path}.states.${key}`, `target ${target} is not a state of this machine`);
		for (const item of conditions(state).flatMap(flatten)) {
			if (item.kind === "visits" && !(item.state in machine))
				throw new Invalid(`${path}.states.${key}`, `visits names unknown state ${item.state}`);
			if (parent && (item.kind === "checks" || item.kind === "mergeable"))
				throw new Invalid(`${path}.states.${key}`, "the parent machine has no pull request; use visits, all, any or not");
			if (parent && item.kind === "tier")
				throw new Invalid(`${path}.states.${key}`, "the parent machine has no ticket tier; use visits, all, any or not");
		}
		const seen = new Set<string>([key]);
		for (let next = state.guard?.otherwise; next && next !== ESCALATE; next = machine[next]?.guard?.otherwise) {
			if (seen.has(next)) throw new Invalid(`${path}.states.${key}`, `entry guards form a cycle through ${next}`);
			seen.add(next);
		}
	}
	const reached = new Set<string>(),
		pending = [...entries];
	for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
		if (reached.has(next) || next === ESCALATE) continue;
		reached.add(next);
		pending.push(...targets(machine[next]!));
	}
	for (const key of Object.keys(machine))
		if (!reached.has(key)) throw new Invalid(`${path}.states.${key}`, "is unreachable from the entry states");
	if (!Object.values(machine).some((state) => state.kind === "final")) throw new Invalid(path, "needs at least one final state");
}
function validate(workflow: Workflow): void {
	const ticket = workflow.ticket.states,
		parent = workflow.parent.states;
	const initial = ticket[workflow.ticket.initial];
	if (initial && (initial.kind !== "work" || initial.guard))
		throw new Invalid("ticket.initial", "must be a work state without an entry guard; Main launches it");
	validateMachine(
		ticket,
		[workflow.ticket.initial, workflow.ticket.adopted.pullRequest, workflow.ticket.adopted.mergeCommit],
		"ticket",
		false,
	);
	validateMachine(parent, [workflow.parent.initial], "parent", true);
	const agents = new Map<Role, string>(),
		harnesses = new Map<Role, HarnessSpec | undefined>(),
		judgeRoles = new Set<Role>();
	for (const [key, state] of Object.entries(ticket))
		if (state.kind === "work") {
			const agent = agents.get(state.role);
			if (agent !== undefined && agent !== state.agent)
				throw new Invalid(
					`ticket.states.${key}.agent`,
					`work role ${state.role} continues one session, so every state of it must use agent ${agent}`,
				);
			const harness = harnesses.get(state.role);
			if (
				harnesses.has(state.role) &&
				(harness?.kind !== state.harness?.kind ||
					(harness?.kind === "oar" && state.harness?.kind === "oar" && harness.runtime !== state.harness.runtime))
			)
				throw new Invalid(
					`ticket.states.${key}.harness`,
					`work role ${state.role} continues one session, so every state of it must use the same harness and runtime`,
				);
			agents.set(state.role, state.agent);
			harnesses.set(state.role, state.harness);
		}
	const machines: [string, Record<string, AnyState>][] = [
		["ticket", ticket],
		["parent", parent],
	];
	for (const [machine, map] of machines)
		for (const [key, state] of Object.entries(map)) {
			if (state.kind !== "judge") continue;
			const subject: JudgeSubject = "subject" in state ? state.subject : "parent";
			for (const judge of state.judges) {
				if (agents.has(judge.role) || judgeRoles.has(judge.role))
					throw new Invalid(`${machine}.states.${key}.judges`, `role ${judge.role} is configured more than once`);
				if (judge.stance && !STANCE_SUBJECTS[judge.stance].includes(subject))
					throw new Invalid(
						`${machine}.states.${key}.judges`,
						`role ${judge.role} takes stance ${judge.stance}, which judges only ${STANCE_SUBJECTS[judge.stance].join(" or ")} subjects`,
					);
				judgeRoles.add(judge.role);
			}
		}
	const required = (path: string, names: string[], accepts: (state: AnyState | undefined) => boolean, what: string) => {
		for (const item of names)
			if (!accepts(path.startsWith("parent") ? parent[item] : ticket[item]))
				throw new Invalid(path, `requires ${item}, which is not ${what}`);
	};
	const isPrGate = (item: AnyState | undefined) =>
		(item?.kind === "judge" || item?.kind === "check") && "subject" in item && item.subject === "pullRequest";
	const isMergeCommitGate = (item: AnyState | undefined) =>
		(item?.kind === "judge" || item?.kind === "check") && "subject" in item && item.subject === "mergeCommit";
	const isParentGate = (item: AnyState | undefined) => item?.kind === "judge" || item?.kind === "check";
	for (const [key, state] of Object.entries(ticket))
		if (state.kind === "action") {
			if (state.action.kind === "merge")
				required(`ticket.states.${key}.requires`, state.action.requires, isPrGate, "a pullRequest judge or check state");
			if (state.action.kind === "closeIssue")
				required(`ticket.states.${key}.requires`, state.action.requires, isMergeCommitGate, "a mergeCommit judge or check state");
			if (state.action.kind === "command") {
				if (state.action.subject === "ticket") {
					if (state.action.requires.length > 0)
						throw new Invalid(`ticket.states.${key}.requires`, "ticket-subject command actions cannot declare requires");
				} else if (state.action.subject === "pullRequest")
					required(`ticket.states.${key}.requires`, state.action.requires, isPrGate, "a pullRequest judge or check state");
				else required(`ticket.states.${key}.requires`, state.action.requires, isMergeCommitGate, "a mergeCommit judge or check state");
			}
		}
	for (const [key, state] of Object.entries(parent))
		if (state.kind === "action")
			required(`parent.states.${key}.requires`, state.action.requires, isParentGate, "a parent judge or check state");
}

export function parseWorkflow(value: unknown): Result<Workflow, ParseError> {
	try {
		const raw = record(value, "workflow", ["workflowPreset", "seatProfile", "ticket", "parent"]);
		const ticketRaw = record(raw.ticket, "ticket", ["initial", "adopted", "states"]);
		const adopted = record(ticketRaw.adopted, "ticket.adopted", ["pullRequest", "mergeCommit"]);
		const parentRaw = record(raw.parent, "parent", ["initial", "states"]);
		const workflow: Workflow = {
			...(raw.workflowPreset === undefined ? {} : { workflowPreset: oneOf(raw.workflowPreset, "workflowPreset", WORKFLOW_PRESETS) }),
			...(raw.seatProfile === undefined ? {} : { seatProfile: profile(raw.seatProfile, "seatProfile") }),
			ticket: {
				initial: name(ticketRaw.initial, "ticket.initial"),
				adopted: {
					pullRequest: name(adopted.pullRequest, "ticket.adopted.pullRequest"),
					mergeCommit: name(adopted.mergeCommit, "ticket.adopted.mergeCommit"),
				},
				states: states(ticketRaw.states, "ticket.states", ticketState),
			},
			parent: { initial: name(parentRaw.initial, "parent.initial"), states: states(parentRaw.states, "parent.states", parentState) },
		};
		validate(workflow);
		return { ok: true, value: workflow };
	} catch (error) {
		if (error instanceof Invalid) return { ok: false, error: { path: error.path, reason: error.message } };
		throw error;
	}
}

export function ticketSeatRoles(workflow: DeepReadonly<Workflow>): Role[] {
	const roles: Role[] = [];
	for (const state of Object.values(workflow.ticket.states)) {
		if (state.kind === "work" && !roles.includes(state.role)) roles.push(state.role);
		if (state.kind === "judge") roles.push(...state.judges.map((judge) => judge.role));
	}
	return roles;
}
export function parentSeatRoles(workflow: DeepReadonly<Workflow>): Role[] {
	return Object.values(workflow.parent.states).flatMap((state) => (state.kind === "judge" ? state.judges.map((judge) => judge.role) : []));
}
export function workflowAgents(workflow: Workflow): string[] {
	const states = [...Object.values(workflow.ticket.states), ...Object.values(workflow.parent.states)];
	return [
		...new Set(
			states.flatMap((state) =>
				state.kind === "work" ? [state.agent] : state.kind === "judge" ? state.judges.map((judge) => judge.agent) : [],
			),
		),
	];
}
export function openVerdicts(roster: readonly Judge[]): Verdict[] {
	return roster.map((judge) => ({ role: judge.role, status: "pending", note: "" }));
}
export function stagePassed(roster: readonly Judge[], verdicts: readonly Verdict[]): boolean {
	return roster.every((judge) => verdicts.some((verdict) => verdict.role === judge.role && verdict.status === "passed"));
}
export function pendingRoles(roster: readonly Judge[], verdicts: readonly Verdict[]): Role[] {
	return roster
		.filter((judge) => verdicts.some((verdict) => verdict.role === judge.role && verdict.status === "pending"))
		.map((judge) => judge.role);
}
export function verdictsMatch(roster: readonly Judge[], verdicts: readonly Verdict[]): boolean {
	return roster.length === verdicts.length && roster.every((judge, index) => verdicts[index]!.role === judge.role);
}
export function routeTarget(route: DeepReadonly<Route>, holds: (condition: DeepReadonly<Condition>) => boolean): string {
	return route.branches.find((branch) => holds(branch.when))?.to ?? route.otherwise;
}

export function encodeWorkflow(workflow: Workflow): unknown {
	const condition = (item: Condition): unknown => {
		switch (item.kind) {
			case "checks":
				return { checks: item.is };
			case "mergeable":
				return { mergeable: item.is };
			case "visits":
				return { visits: { state: item.state, atLeast: item.atLeast } };
			case "tier":
				return { tier: item.is };
			case "all":
			case "any":
				return { [item.kind]: item.of.map(condition) };
			case "not":
				return { not: condition(item.of) };
		}
	};
	const route = (item: Route): unknown =>
		item.branches.length
			? [...item.branches.map((branch) => ({ when: condition(branch.when), to: branch.to })), { to: item.otherwise }]
			: item.otherwise;
	const on = (item: Record<string, Route>) => Object.fromEntries(Object.entries(item).map(([key, value]) => [key, route(value)]));
	const guard = (item: Guard | null) => (item ? { when: condition(item.when), otherwise: item.otherwise } : {});
	const stateProfile = (item: StateProfile) => (item.profile === undefined ? {} : { profile: encodeSeatProfile(item.profile) });
	const seat = (item: SeatOptions) => ({
		...(item.harness ? harnessFields(item.harness) : {}),
		...(item.model === undefined ? {} : { model: item.model }),
		...(item.effort === undefined ? {} : { effort: item.effort }),
		...(item.cacheTtl === undefined ? {} : { cacheTtl: item.cacheTtl }),
		...stateProfile(item),
	});
	const judges = (items: Judge[]) =>
		items.map((item) => ({
			role: item.role,
			agent: item.agent,
			brief: item.brief,
			...(item.stance === undefined ? {} : { stance: item.stance }),
			...seat(item),
		}));
	const branches = (state: { branches: Branch[]; otherwise: string | null }) => [
		...state.branches.map((branch) => ({ when: condition(branch.when), to: branch.to })),
		...(state.otherwise ? [{ to: state.otherwise }] : []),
	];
	const ticket = (state: TicketState): unknown => {
		switch (state.kind) {
			case "work":
				return {
					kind: state.kind,
					...guard(state.guard),
					role: state.role,
					agent: state.agent,
					brief: state.brief,
					...seat(state),
					on: on(state.on),
				};
			case "judge":
				return {
					kind: state.kind,
					...guard(state.guard),
					subject: state.subject,
					judges: judges(state.judges),
					...stateProfile(state),
					...(state.subject === "pullRequest" ? { observe: state.observe } : {}),
					on: on(state.on),
				};
			case "check":
				return {
					kind: state.kind,
					...guard(state.guard),
					subject: state.subject,
					command: state.command,
					workspace: state.workspace,
					timeoutSeconds: state.timeoutSeconds,
					...(state.subject === "pullRequest" ? { observe: state.observe } : {}),
					on: on(state.on),
				};
			case "action": {
				const action = state.action;
				if (action.kind === "command")
					return {
						kind: state.kind,
						...guard(state.guard),
						action: action.kind,
						command: action.command,
						confirm: action.confirm,
						subject: action.subject,
						workspace: action.workspace,
						timeoutSeconds: action.timeoutSeconds,
						requires: action.requires,
						...(action.subject === "pullRequest" ? { observe: action.observe } : {}),
						on: on(state.on),
					};
				return {
					kind: state.kind,
					...guard(state.guard),
					action: action.kind,
					...(action.kind === "merge" || action.kind === "closeIssue" ? { requires: action.requires } : {}),
					...(action.kind === "merge" ? { observe: action.observe } : {}),
					on: on(state.on),
				};
			}
			case "decision":
				return { kind: state.kind, ...guard(state.guard), observe: state.observe, branches: branches(state) };
			case "final":
				return { kind: state.kind, ...guard(state.guard) };
		}
	};
	const parent = (state: ParentState): unknown => {
		switch (state.kind) {
			case "judge":
				return { kind: state.kind, ...guard(state.guard), judges: judges(state.judges), ...stateProfile(state), on: on(state.on) };
			case "check":
				return {
					kind: state.kind,
					...guard(state.guard),
					command: state.command,
					workspace: state.workspace,
					timeoutSeconds: state.timeoutSeconds,
					on: on(state.on),
				};
			case "action":
				if (state.action.kind === "command")
					return {
						kind: state.kind,
						...guard(state.guard),
						action: state.action.kind,
						command: state.action.command,
						confirm: state.action.confirm,
						workspace: state.action.workspace,
						timeoutSeconds: state.action.timeoutSeconds,
						requires: state.action.requires,
						on: on(state.on),
					};
				return {
					kind: state.kind,
					...guard(state.guard),
					action: state.action.kind,
					requires: state.action.requires,
					on: on(state.on),
				};
			case "decision":
				return { kind: state.kind, ...guard(state.guard), branches: branches(state) };
			case "final":
				return { kind: state.kind, ...guard(state.guard) };
		}
	};
	return {
		...(workflow.workflowPreset === undefined ? {} : { workflowPreset: workflow.workflowPreset }),
		...(workflow.seatProfile === undefined ? {} : { seatProfile: encodeSeatProfile(workflow.seatProfile) }),
		ticket: {
			initial: workflow.ticket.initial,
			adopted: workflow.ticket.adopted,
			states: Object.fromEntries(Object.entries(workflow.ticket.states).map(([key, state]) => [key, ticket(state)])),
		},
		parent: {
			initial: workflow.parent.initial,
			states: Object.fromEntries(Object.entries(workflow.parent.states).map(([key, state]) => [key, parent(state)])),
		},
	};
}
