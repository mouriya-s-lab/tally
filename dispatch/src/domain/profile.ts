import type { ParseError, Result } from "./model.ts";

export const SEAT_PROFILE_KINDS = ["minimal", "default", "named"] as const;
export type SeatProfileKind = (typeof SEAT_PROFILE_KINDS)[number];
export type SeatProfile =
	| {
			readonly kind: "minimal";
			readonly tools?: readonly string[];
			readonly skills?: readonly string[];
			readonly extensions?: readonly string[];
	  }
	| { readonly kind: "default" }
	| {
			readonly kind: "named";
			readonly name: string;
			readonly config?: readonly string[];
			readonly tools?: readonly string[];
			readonly skills?: readonly string[];
	  };

export const WORKFLOW_PRESETS = ["role-split", "ghc-pr", "single-node"] as const;
export type WorkflowPreset = (typeof WORKFLOW_PRESETS)[number];
export const DEFAULT_WORKFLOW_PRESET: WorkflowPreset = "role-split";
export const PRESET_SEAT_PROFILES: { readonly [Preset in WorkflowPreset]: SeatProfile } = {
	"role-split": { kind: "minimal" },
	"ghc-pr": { kind: "minimal" },
	"single-node": { kind: "default" },
};

export type SeatProfileSource = "meta" | "state" | "workflow" | "preset";
export type ResolvedSeatProfile = { readonly profile: SeatProfile; readonly source: SeatProfileSource };
export type ProfileSeat = "work" | "judge";

export const MINIMAL_ROLE_TOOLS: { readonly [Seat in ProfileSeat]: readonly string[] } = {
	work: ["read", "edit", "write", "bash", "grep", "glob", "find", "ast_edit", "lsp", "todo", "wait", "ask"],
	judge: ["read", "bash", "grep", "glob", "find", "lsp", "todo", "wait", "ask"],
};

const FIELDS: { readonly [Kind in SeatProfileKind]: readonly string[] } = {
	minimal: ["kind", "tools", "skills", "extensions"],
	default: ["kind"],
	named: ["kind", "name", "config", "tools", "skills"],
};
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PATTERN = /^[^\s,]+$/;

class Invalid extends Error {
	constructor(
		readonly path: string,
		reason: string,
	) {
		super(reason);
	}
}

function entries(value: unknown, path: string, item: RegExp | null): readonly string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new Invalid(path, "must be a list");
	const seen: string[] = [];
	for (const [index, entry] of value.entries()) {
		if (typeof entry !== "string" || !entry.trim()) throw new Invalid(`${path}[${index}]`, "must be a nonempty string");
		if (item && !item.test(entry)) throw new Invalid(`${path}[${index}]`, "must contain no whitespace or commas");
		if (seen.includes(entry)) throw new Invalid(`${path}[${index}]`, `repeats ${entry}`);
		seen.push(entry);
	}
	return seen;
}

function object(value: unknown, path: string): SeatProfile {
	if (value === "minimal" || value === "default") return { kind: value };
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Invalid(path, "must be minimal, default, or a profile mapping with kind minimal, default or named");
	const raw = value as Readonly<Record<string, unknown>>;
	const kind = raw.kind;
	if (kind !== "minimal" && kind !== "default" && kind !== "named")
		throw new Invalid(`${path}.kind`, `must be one of ${SEAT_PROFILE_KINDS.join(", ")}`);
	for (const key of Object.keys(raw))
		if (!FIELDS[kind].includes(key)) throw new Invalid(`${path}.${key}`, `unknown field; expected one of ${FIELDS[kind].join(", ")}`);
	const tools = entries(raw.tools, `${path}.tools`, PATTERN),
		skills = entries(raw.skills, `${path}.skills`, PATTERN);
	switch (kind) {
		case "default":
			return { kind };
		case "minimal": {
			const extensions = entries(raw.extensions, `${path}.extensions`, null);
			return {
				kind,
				...(tools === undefined ? {} : { tools }),
				...(skills === undefined ? {} : { skills }),
				...(extensions === undefined ? {} : { extensions }),
			};
		}
		case "named": {
			if (typeof raw.name !== "string" || !NAME.test(raw.name))
				throw new Invalid(`${path}.name`, "must name an omp profile with letters, digits, ., _ or -");
			const config = entries(raw.config, `${path}.config`, null);
			return {
				kind,
				name: raw.name,
				...(config === undefined ? {} : { config }),
				...(tools === undefined ? {} : { tools }),
				...(skills === undefined ? {} : { skills }),
			};
		}
	}
}

export function parseSeatProfile(value: unknown, path: string): Result<SeatProfile, ParseError> {
	try {
		return { ok: true, value: object(value, path) };
	} catch (error) {
		if (error instanceof Invalid) return { ok: false, error: { path: error.path, reason: error.message } };
		throw error;
	}
}

export function encodeSeatProfile(profile: SeatProfile): unknown {
	switch (profile.kind) {
		case "default":
			return profile.kind;
		case "minimal":
			return profile.tools === undefined && profile.skills === undefined && profile.extensions === undefined
				? profile.kind
				: { ...profile };
		case "named":
			return { ...profile };
	}
}

export function parseWorkflowPreset(value: unknown): WorkflowPreset | null {
	return typeof value === "string" && (WORKFLOW_PRESETS as readonly string[]).includes(value) ? (value as WorkflowPreset) : null;
}

export function defaultSeatProfile(workflow: {
	readonly workflowPreset?: WorkflowPreset;
	readonly seatProfile?: SeatProfile;
}): ResolvedSeatProfile {
	return workflow.seatProfile
		? { profile: workflow.seatProfile, source: "workflow" }
		: { profile: PRESET_SEAT_PROFILES[workflow.workflowPreset ?? DEFAULT_WORKFLOW_PRESET], source: "preset" };
}

export function resolveSeatProfile(
	meta: SeatProfile | undefined,
	state: SeatProfile | undefined,
	fallback: ResolvedSeatProfile,
): ResolvedSeatProfile {
	if (meta) return { profile: meta, source: "meta" };
	if (state) return { profile: state, source: "state" };
	return fallback;
}
