import {
	CACHE_TTLS,
	type CacheTtl,
	describeHarnessError,
	type HarnessError,
	type HarnessSpec,
	parseCacheTtl,
	parseHarnessChoice,
} from "./harness.ts";
import { parseTargetReference } from "./identity.ts";
import type { Result, Target } from "./model.ts";
import { parseSeatProfile, type SeatProfile } from "./profile.ts";

export const RISK_TIERS = ["fast", "standard", "critical"] as const;
export type RiskTier = (typeof RISK_TIERS)[number];
export const DEFAULT_RISK_TIER: RiskTier = "standard";

export const FORK_MODES = [
	"fresh",
	"static-prefix",
	"fork-session",
	"inherit-coder",
	"cut-point",
	"ephemeral-manifest",
	"tangential-clone",
] as const;
export type ForkMode = (typeof FORK_MODES)[number];
const INHERITS_CODER_HISTORY: { readonly [Mode in ForkMode]: boolean } = {
	fresh: false,
	"static-prefix": false,
	"fork-session": true,
	"inherit-coder": true,
	"cut-point": true,
	"ephemeral-manifest": true,
	"tangential-clone": true,
};

export function inheritsCoderHistory(mode: ForkMode): boolean {
	return INHERITS_CODER_HISTORY[mode];
}

export type SeatClass = "work" | "judge";
export type StanceViolation = { readonly seat: "judge"; readonly forkMode: ForkMode };

export function checkForkStance(seat: SeatClass, forkMode: ForkMode): StanceViolation | null {
	return seat === "judge" && inheritsCoderHistory(forkMode) ? { seat, forkMode } : null;
}

export type SeatMeta = {
	readonly harness?: HarnessSpec;
	readonly agent?: string;
	readonly model?: string;
	readonly effort?: string;
	readonly forkMode?: ForkMode;
	readonly cacheTtl?: CacheTtl;
	readonly profile?: SeatProfile;
};
export type DispatchMeta = SeatMeta & {
	readonly tier?: RiskTier;
	readonly dependsOn?: readonly number[];
	readonly target?: Target;
	readonly judge?: SeatMeta;
};

export type MetaError =
	| { readonly kind: "malformedMarker"; readonly line: number }
	| { readonly kind: "duplicateMarker"; readonly lines: readonly number[] }
	| { readonly kind: "invalidJson"; readonly line: number; readonly message: string }
	| { readonly kind: "notAnObject"; readonly path: string }
	| { readonly kind: "unknownField"; readonly path: string; readonly allowed: readonly string[] }
	| { readonly kind: "invalidType"; readonly path: string; readonly expected: string }
	| { readonly kind: "invalidEnum"; readonly path: string; readonly value: unknown; readonly allowed: readonly string[] }
	| { readonly kind: "invalidHarness"; readonly path: string; readonly error: HarnessError }
	| { readonly kind: "invalidProfile"; readonly path: string; readonly reason: string }
	| { readonly kind: "duplicateDependency"; readonly path: string; readonly issue: number }
	| { readonly kind: "stanceViolation"; readonly path: string; readonly seat: "judge"; readonly forkMode: ForkMode };

const SEAT_FIELDS = ["harness", "runtime", "agent", "model", "effort", "forkMode", "cacheTtl", "profile"] as const;
const META_FIELDS = [...SEAT_FIELDS, "tier", "dependsOn", "target", "judge"] as const;
const OPENING = /<!--\s*dispatch:meta\b/g;
const TOKEN = /^\S+$/;

type Raw = Readonly<Record<string, unknown>>;
type Mutable<T> = { -readonly [Key in keyof T]: T[Key] };

function mapping(value: unknown, path: string, allowed: readonly string[], errors: MetaError[]): Raw | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		errors.push({ kind: "notAnObject", path });
		return null;
	}
	for (const key of Object.keys(value))
		if (!allowed.includes(key)) errors.push({ kind: "unknownField", path: path ? `${path}.${key}` : key, allowed });
	return value as Raw;
}

function token(value: unknown, path: string, errors: MetaError[]): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string" && TOKEN.test(value)) return value;
	errors.push({ kind: "invalidType", path, expected: "a nonempty string without whitespace" });
	return undefined;
}

function choice<const T extends readonly string[]>(value: unknown, path: string, allowed: T, errors: MetaError[]): T[number] | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string" && allowed.includes(value)) return value;
	errors.push({ kind: "invalidEnum", path, value, allowed });
	return undefined;
}

function seatMeta(raw: Raw, prefix: string, errors: MetaError[]): Mutable<SeatMeta> {
	const seat: Mutable<SeatMeta> = {};
	const harness = parseHarnessChoice(raw.harness, raw.runtime);
	if (!harness.ok)
		errors.push({
			kind: "invalidHarness",
			path: `${prefix}${harness.error.kind === "unknownHarness" ? "harness" : "runtime"}`,
			error: harness.error,
		});
	else if (harness.value) seat.harness = harness.value;
	const agent = token(raw.agent, `${prefix}agent`, errors),
		model = token(raw.model, `${prefix}model`, errors),
		effort = token(raw.effort, `${prefix}effort`, errors),
		forkMode = choice(raw.forkMode, `${prefix}forkMode`, FORK_MODES, errors);
	if (agent !== undefined) seat.agent = agent;
	if (model !== undefined) seat.model = model;
	if (effort !== undefined) seat.effort = effort;
	if (forkMode !== undefined) seat.forkMode = forkMode;
	if (raw.cacheTtl !== undefined) {
		const cacheTtl = parseCacheTtl(raw.cacheTtl);
		if (cacheTtl) seat.cacheTtl = cacheTtl;
		else errors.push({ kind: "invalidEnum", path: `${prefix}cacheTtl`, value: raw.cacheTtl, allowed: CACHE_TTLS });
	}
	if (raw.profile !== undefined) {
		const profile = parseSeatProfile(raw.profile, `${prefix}profile`);
		if (profile.ok) seat.profile = profile.value;
		else errors.push({ kind: "invalidProfile", path: profile.error.path, reason: profile.error.reason });
	}
	return seat;
}

function dependencies(value: unknown, errors: MetaError[]): number[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) {
		errors.push({ kind: "invalidType", path: "dependsOn", expected: "a list of issue numbers" });
		return undefined;
	}
	const issues: number[] = [];
	for (const [index, item] of value.entries()) {
		if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 1)
			errors.push({ kind: "invalidType", path: `dependsOn[${index}]`, expected: "a positive issue number" });
		else if (issues.includes(item)) errors.push({ kind: "duplicateDependency", path: `dependsOn[${index}]`, issue: item });
		else issues.push(item);
	}
	return issues;
}

function metaObject(value: unknown, errors: MetaError[]): DispatchMeta | null {
	const raw = mapping(value, "", META_FIELDS, errors);
	if (!raw) return null;
	const meta: Mutable<DispatchMeta> = seatMeta(raw, "", errors);
	const tier = choice(raw.tier, "tier", RISK_TIERS, errors),
		dependsOn = dependencies(raw.dependsOn, errors);
	if (tier !== undefined) meta.tier = tier;
	if (dependsOn !== undefined) meta.dependsOn = dependsOn;
	if (raw.target !== undefined) {
		const target = typeof raw.target === "string" ? parseTargetReference(raw.target) : null;
		if (target?.ok) meta.target = target.value;
		else errors.push({ kind: "invalidType", path: "target", expected: "a target reference <owner>/<repo>@<branch>" });
	}
	if (raw.judge !== undefined) {
		const judgeRaw = mapping(raw.judge, "judge", SEAT_FIELDS, errors);
		if (judgeRaw) {
			const judge = seatMeta(judgeRaw, "judge.", errors);
			const violation = judge.forkMode === undefined ? null : checkForkStance("judge", judge.forkMode);
			if (violation) errors.push({ kind: "stanceViolation", path: "judge.forkMode", ...violation });
			meta.judge = judge;
		}
	}
	return meta;
}

export function parseDispatchMeta(body: string): Result<DispatchMeta | null, MetaError[]> {
	const errors: MetaError[] = [];
	const found: { line: number; payload: string }[] = [];
	for (const [index, text] of body.split(/\r?\n/).entries())
		for (const match of text.matchAll(OPENING)) {
			const rest = text.slice(match.index + match[0].length),
				close = rest.indexOf("-->");
			if (close < 0) errors.push({ kind: "malformedMarker", line: index + 1 });
			else found.push({ line: index + 1, payload: rest.slice(0, close).trim() });
		}
	if (found.length > 1) errors.push({ kind: "duplicateMarker", lines: found.map((item) => item.line) });
	const marker = found[0];
	if (errors.length) return { ok: false, error: errors };
	if (!marker) return { ok: true, value: null };
	let value: unknown;
	try {
		value = JSON.parse(marker.payload);
	} catch (error) {
		return {
			ok: false,
			error: [{ kind: "invalidJson", line: marker.line, message: error instanceof Error ? error.message : String(error) }],
		};
	}
	const meta = metaObject(value, errors);
	return errors.length || !meta ? { ok: false, error: errors } : { ok: true, value: meta };
}

export function contractRiskTier(body: string): RiskTier | null {
	const meta = parseDispatchMeta(body);
	return meta.ok ? (meta.value?.tier ?? DEFAULT_RISK_TIER) : null;
}

export function describeMetaError(error: MetaError): string {
	switch (error.kind) {
		case "malformedMarker":
			return `line ${error.line}: a dispatch:meta marker must open and close on one line`;
		case "duplicateMarker":
			return `lines ${error.lines.join(", ")}: an issue carries at most one dispatch:meta marker`;
		case "invalidJson":
			return `line ${error.line}: dispatch:meta is not valid JSON (${error.message})`;
		case "notAnObject":
			return `${error.path || "dispatch:meta"} must be a JSON object`;
		case "unknownField":
			return `${error.path} is not a dispatch:meta field; expected one of ${error.allowed.join(", ")}`;
		case "invalidType":
			return `${error.path} must be ${error.expected}`;
		case "invalidEnum":
			return `${error.path} is ${JSON.stringify(error.value)}; expected one of ${error.allowed.join(", ")}`;
		case "invalidHarness":
			return `${error.path}: ${describeHarnessError(error.error)}`;
		case "invalidProfile":
			return `${error.path}: ${error.reason}`;
		case "duplicateDependency":
			return `${error.path} repeats dependency #${error.issue}`;
		case "stanceViolation":
			return `${error.path}: fork mode ${error.forkMode} carries work history into a ${error.seat} seat`;
	}
}
