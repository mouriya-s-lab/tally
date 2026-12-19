import type { ConductorPolicy, HarnessSpec, Result, RoutingConfig, SeatRole, TransitStage } from "./types.ts";

export const DEFAULT_OMP_PROFILE = "tally";

export type ResourceSpec =
	| { readonly raw: string; readonly name: string; readonly mode: "whole" }
	| { readonly raw: string; readonly name: string; readonly mode: "acceptance" }
	| { readonly raw: string; readonly name: string; readonly mode: "transit" }
	| { readonly raw: string; readonly name: string; readonly mode: "stage"; readonly stage: TransitStage["kind"] };

const RESOURCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const TRANSIT_STAGE_KINDS: readonly TransitStage["kind"][] = [
	"waiting_items",
	"opening_transit_prs",
	"syncing_transit_prs",
	"beginning_queue_transaction",
	"releasing_queue_transaction",
	"resolving_conflicts",
	"waiting_ci",
	"fixing_ci",
	"replaying_evidence",
	"collecting_evidence",
	"publishing_evidence",
	"reviewing_evidence",
	"landing",
	"waiting_merge_queue",
	"waiting_external_deps",
	"done",
	"awaiting_human",
	"blocked",
];

export function parseResourceSpec(raw: string): Result<ResourceSpec, string> {
	const trimmed = raw.trim();
	if (trimmed === "") return { ok: false, error: "resource tag must be non-empty" };
	const colon = trimmed.indexOf(":");
	if (colon < 0) {
		if (!RESOURCE_NAME.test(trimmed)) {
			return { ok: false, error: `invalid resource tag "${raw}": expected <name> or <name>:<stage>` };
		}
		return { ok: true, value: { raw: trimmed, name: trimmed, mode: "whole" } };
	}
	const name = trimmed.slice(0, colon);
	const scope = trimmed.slice(colon + 1);
	if (!RESOURCE_NAME.test(name) || scope === "" || scope.includes(":")) {
		return { ok: false, error: `invalid resource tag "${raw}": expected <name> or <name>:<stage>` };
	}
	if (scope === "acceptance") {
		return { ok: true, value: { raw: `${name}:acceptance`, name, mode: "acceptance" } };
	}
	if (scope === "transit") {
		return { ok: true, value: { raw: `${name}:transit`, name, mode: "transit" } };
	}
	const stage = TRANSIT_STAGE_KINDS.find((k) => k === scope);
	if (stage !== undefined) {
		return { ok: true, value: { raw: `${name}:${stage}`, name, mode: "stage", stage } };
	}
	return {
		ok: false,
		error: `invalid resource stage "${scope}" in "${raw}": expected acceptance, transit, or a valid transit stage`,
	};
}

export function normalizeResources(resources: readonly string[]): Result<readonly string[], string> {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of resources) {
		const parsed = parseResourceSpec(raw);
		if (!parsed.ok) return parsed;
		if (!seen.has(parsed.value.raw)) {
			seen.add(parsed.value.raw);
			out.push(parsed.value.raw);
		}
	}
	return { ok: true, value: out };
}

function isAcceptanceScoped(spec: ResourceSpec): boolean {
	return (
		spec.mode === "acceptance" || (spec.mode === "stage" && (spec.stage === "collecting_evidence" || spec.stage === "replaying_evidence"))
	);
}

function isBroadScoped(spec: ResourceSpec): boolean {
	return (
		spec.mode === "transit" ||
		spec.mode === "whole" ||
		(spec.mode === "stage" && spec.stage !== "collecting_evidence" && spec.stage !== "replaying_evidence")
	);
}

export function validateResourceScopesAcrossPool(allResources: readonly string[]): Result<void, string> {
	const scopesByName = new Map<string, { acceptanceRaw: string | null; broadRaw: string | null }>();
	for (const raw of allResources) {
		const parsed = parseResourceSpec(raw);
		if (!parsed.ok) return parsed;
		const spec = parsed.value;
		const entry = scopesByName.get(spec.name) ?? { acceptanceRaw: null, broadRaw: null };
		if (isAcceptanceScoped(spec) && entry.acceptanceRaw === null) entry.acceptanceRaw = spec.raw;
		if (isBroadScoped(spec) && entry.broadRaw === null) entry.broadRaw = spec.raw;
		scopesByName.set(spec.name, entry);
		if (entry.acceptanceRaw !== null && entry.broadRaw !== null) {
			return {
				ok: false,
				error: `conflicting resource scopes for "${spec.name}": "${entry.acceptanceRaw}" cannot be mixed with "${entry.broadRaw}" (mixing :acceptance with :transit, non-acceptance :stage, or whole-agenda scope inverts 2PL < Resource lock order and risks deadlock)`,
			};
		}
	}
	return { ok: true, value: undefined };
}

export const DEFAULT_POLICY: ConductorPolicy = {
	maxConcurrentSeats: 3,
	recomputeIntervalSeconds: 60,
	ciPollSeconds: 20,
	landTimeoutSeconds: 1800,
	seatIdleTimeoutSeconds: 600,
	seatToolTimeoutSeconds: 1800,
	seatMaxRuntimeSeconds: 7200,
	waitStallTimeoutSeconds: 1200,
	queueWaitStallTimeoutSeconds: 7200,
	maxReviewCycles: 3,
	maxReplayAttempts: 2,
	maxCiFixCycles: 3,
	maxConflictFixCycles: 3,
	maxRunsWithoutProgress: 3,
	warnResourceHoldSeconds: 3600,
	maxAcceptanceCycles: 4,
	maxBugAcceptanceCycles: 3,
	maxDynamicFindingsPerRepo: 3,
	autoReplayEvidence: true,
	autoPublishEvidence: true,
	autoLand: true,
	routing: {
		defaultHarness: { kind: "omp", profile: DEFAULT_OMP_PROFILE },
		roleOverrides: {},
		promptsDir: null,
	},
};

type RawRecord = Readonly<Record<string, unknown>>;

function asRecord(value: unknown, path: string): Result<RawRecord, string> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return { ok: false, error: `${path} must be a mapping` };
	}
	return { ok: true, value: value as RawRecord };
}

function positiveInt(value: unknown, path: string, fallback: number): Result<number, string> {
	if (value === undefined) return { ok: true, value: fallback };
	if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
		return { ok: false, error: `${path} must be a positive integer` };
	}
	return { ok: true, value };
}

function boolField(value: unknown, path: string, fallback: boolean): Result<boolean, string> {
	if (value === undefined) return { ok: true, value: fallback };
	if (typeof value !== "boolean") return { ok: false, error: `${path} must be a boolean` };
	return { ok: true, value };
}

function optionalString(value: unknown, path: string): Result<string | undefined, string> {
	if (value === undefined || value === null || value === "") return { ok: true, value: undefined };
	if (typeof value !== "string" || value.trim() === "") return { ok: false, error: `${path} must be a nonempty string` };
	return { ok: true, value: value.trim() };
}

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const RUNTIME_NAME = /^[a-z0-9][a-z0-9_-]*$/;

export function parseHarnessSpec(value: unknown, path: string): Result<HarnessSpec, string> {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed === "omp") return { ok: true, value: { kind: "omp", profile: DEFAULT_OMP_PROFILE } };
		if (trimmed.startsWith("omp:")) {
			const profile = trimmed.slice("omp:".length).trim();
			if (!PROFILE_NAME.test(profile)) return { ok: false, error: `${path}: invalid omp profile name ${profile}` };
			return { ok: true, value: { kind: "omp", profile } };
		}
		if (trimmed === "agy" || trimmed === "antigravity" || trimmed === "oar:antigravity") {
			return { ok: true, value: { kind: "oar", runtime: "antigravity" } };
		}
		if (trimmed.startsWith("oar:")) {
			const runtime = trimmed.slice("oar:".length).trim();
			if (!RUNTIME_NAME.test(runtime)) return { ok: false, error: `${path}: invalid oar runtime ${runtime}` };
			return { ok: true, value: { kind: "oar", runtime } };
		}
		return { ok: false, error: `${path}: unknown harness "${trimmed}" (use omp, omp:<profile>, agy, or oar:<runtime>)` };
	}
	const rec = asRecord(value, path);
	if (!rec.ok) return rec;
	const kind = rec.value.kind;
	if (kind === "omp") {
		const rawProfile = rec.value.profile ?? DEFAULT_OMP_PROFILE;
		if (typeof rawProfile !== "string" || !PROFILE_NAME.test(rawProfile)) {
			return { ok: false, error: `${path}.profile must be a valid omp profile name` };
		}
		const model = optionalString(rec.value.model, `${path}.model`);
		if (!model.ok) return model;
		const effort = optionalString(rec.value.effort, `${path}.effort`);
		if (!effort.ok) return effort;
		return {
			ok: true,
			value: {
				kind: "omp",
				profile: rawProfile,
				...(model.value !== undefined ? { model: model.value } : {}),
				...(effort.value !== undefined ? { effort: effort.value } : {}),
			},
		};
	}
	if (kind === "oar") {
		const runtime = rec.value.runtime;
		if (typeof runtime !== "string" || !RUNTIME_NAME.test(runtime)) {
			return { ok: false, error: `${path}.runtime must be a valid oar runtime name` };
		}
		if ("model" in rec.value || "effort" in rec.value || "systemPrompt" in rec.value) {
			return {
				ok: false,
				error: `${path}: oar harness uses local CLI defaults and does not accept model, effort, or systemPrompt overrides`,
			};
		}
		return { ok: true, value: { kind: "oar", runtime } };
	}
	return { ok: false, error: `${path}.kind must be "omp" or "oar"` };
}

const SEAT_ROLES: readonly SeatRole[] = ["deliver", "review", "ci_fix", "conflict_fix", "acceptance"];

function parseRouting(value: unknown, base: RoutingConfig): Result<RoutingConfig, string> {
	if (value === undefined) return { ok: true, value: base };
	const rec = asRecord(value, "routing");
	if (!rec.ok) return rec;
	let defaultHarness = base.defaultHarness;
	if (rec.value.default !== undefined || rec.value.defaultHarness !== undefined) {
		const parsed = parseHarnessSpec(rec.value.default ?? rec.value.defaultHarness, "routing.default");
		if (!parsed.ok) return parsed;
		defaultHarness = parsed.value;
	}
	const roleOverrides: Partial<Record<SeatRole, HarnessSpec>> = { ...base.roleOverrides };
	const rolesRaw = rec.value.roles ?? rec.value.roleOverrides;
	if (rolesRaw !== undefined) {
		const rolesRec = asRecord(rolesRaw, "routing.roles");
		if (!rolesRec.ok) return rolesRec;
		for (const [key, entry] of Object.entries(rolesRec.value)) {
			if (!SEAT_ROLES.includes(key as SeatRole)) {
				return { ok: false, error: `routing.roles.${key}: unknown seat role (expected ${SEAT_ROLES.join(", ")})` };
			}
			const parsed = parseHarnessSpec(entry, `routing.roles.${key}`);
			if (!parsed.ok) return parsed;
			roleOverrides[key as SeatRole] = parsed.value;
		}
	}
	const promptsDir = optionalString(rec.value.promptsDir, "routing.promptsDir");
	if (!promptsDir.ok) return promptsDir;
	return {
		ok: true,
		value: {
			defaultHarness,
			roleOverrides,
			promptsDir: promptsDir.value ?? base.promptsDir,
		},
	};
}

export function parsePolicyObject(raw: unknown, base: ConductorPolicy = DEFAULT_POLICY): Result<ConductorPolicy, string> {
	if (raw === undefined || raw === null) return { ok: true, value: base };
	const rec = asRecord(raw, "policy");
	if (!rec.ok) return rec;
	const maxConcurrentSeats = positiveInt(rec.value.maxConcurrentSeats, "maxConcurrentSeats", base.maxConcurrentSeats);
	if (!maxConcurrentSeats.ok) return maxConcurrentSeats;
	const recomputeIntervalSeconds = positiveInt(
		rec.value.recomputeIntervalSeconds,
		"recomputeIntervalSeconds",
		base.recomputeIntervalSeconds,
	);
	if (!recomputeIntervalSeconds.ok) return recomputeIntervalSeconds;
	const ciPollSeconds = positiveInt(rec.value.ciPollSeconds, "ciPollSeconds", base.ciPollSeconds);
	if (!ciPollSeconds.ok) return ciPollSeconds;
	const landTimeoutSeconds = positiveInt(rec.value.landTimeoutSeconds, "landTimeoutSeconds", base.landTimeoutSeconds);
	if (!landTimeoutSeconds.ok) return landTimeoutSeconds;
	const seatIdleTimeoutSeconds = positiveInt(rec.value.seatIdleTimeoutSeconds, "seatIdleTimeoutSeconds", base.seatIdleTimeoutSeconds);
	if (!seatIdleTimeoutSeconds.ok) return seatIdleTimeoutSeconds;
	const seatToolTimeoutSeconds = positiveInt(
		rec.value.seatToolTimeoutSeconds,
		"seatToolTimeoutSeconds",
		base.seatToolTimeoutSeconds ?? 1800,
	);
	if (!seatToolTimeoutSeconds.ok) return seatToolTimeoutSeconds;
	const seatMaxRuntimeSeconds = positiveInt(rec.value.seatMaxRuntimeSeconds, "seatMaxRuntimeSeconds", base.seatMaxRuntimeSeconds ?? 7200);
	if (!seatMaxRuntimeSeconds.ok) return seatMaxRuntimeSeconds;
	const waitStallTimeoutSeconds = positiveInt(rec.value.waitStallTimeoutSeconds, "waitStallTimeoutSeconds", base.waitStallTimeoutSeconds);
	if (!waitStallTimeoutSeconds.ok) return waitStallTimeoutSeconds;
	const queueWaitStallTimeoutSeconds = positiveInt(
		rec.value.queueWaitStallTimeoutSeconds,
		"queueWaitStallTimeoutSeconds",
		base.queueWaitStallTimeoutSeconds ?? 7200,
	);
	if (!queueWaitStallTimeoutSeconds.ok) return queueWaitStallTimeoutSeconds;
	const maxReviewCycles = positiveInt(rec.value.maxReviewCycles, "maxReviewCycles", base.maxReviewCycles);
	if (!maxReviewCycles.ok) return maxReviewCycles;
	const maxReplayAttempts = positiveInt(rec.value.maxReplayAttempts, "maxReplayAttempts", base.maxReplayAttempts);
	if (!maxReplayAttempts.ok) return maxReplayAttempts;
	const maxCiFixCycles = positiveInt(rec.value.maxCiFixCycles, "maxCiFixCycles", base.maxCiFixCycles);
	if (!maxCiFixCycles.ok) return maxCiFixCycles;
	const maxConflictFixCycles = positiveInt(rec.value.maxConflictFixCycles, "maxConflictFixCycles", base.maxConflictFixCycles);
	if (!maxConflictFixCycles.ok) return maxConflictFixCycles;
	const maxRunsWithoutProgress = positiveInt(rec.value.maxRunsWithoutProgress, "maxRunsWithoutProgress", base.maxRunsWithoutProgress);
	if (!maxRunsWithoutProgress.ok) return maxRunsWithoutProgress;
	const warnResourceHoldSeconds = positiveInt(rec.value.warnResourceHoldSeconds, "warnResourceHoldSeconds", base.warnResourceHoldSeconds);
	if (!warnResourceHoldSeconds.ok) return warnResourceHoldSeconds;
	const maxAcceptanceCycles = positiveInt(rec.value.maxAcceptanceCycles, "maxAcceptanceCycles", base.maxAcceptanceCycles);
	if (!maxAcceptanceCycles.ok) return maxAcceptanceCycles;
	const maxBugAcceptanceCycles = positiveInt(rec.value.maxBugAcceptanceCycles, "maxBugAcceptanceCycles", base.maxBugAcceptanceCycles);
	if (!maxBugAcceptanceCycles.ok) return maxBugAcceptanceCycles;
	const maxDynamicFindingsPerRepo = positiveInt(
		rec.value.maxDynamicFindingsPerRepo,
		"maxDynamicFindingsPerRepo",
		base.maxDynamicFindingsPerRepo,
	);
	if (!maxDynamicFindingsPerRepo.ok) return maxDynamicFindingsPerRepo;
	const autoReplayEvidence = boolField(rec.value.autoReplayEvidence, "autoReplayEvidence", base.autoReplayEvidence);
	if (!autoReplayEvidence.ok) return autoReplayEvidence;
	const autoPublishEvidence = boolField(rec.value.autoPublishEvidence, "autoPublishEvidence", base.autoPublishEvidence);
	if (!autoPublishEvidence.ok) return autoPublishEvidence;
	const autoLand = boolField(rec.value.autoLand, "autoLand", base.autoLand);
	if (!autoLand.ok) return autoLand;
	const routing = parseRouting(rec.value.routing, base.routing);
	if (!routing.ok) return routing;

	return {
		ok: true,
		value: {
			maxConcurrentSeats: maxConcurrentSeats.value,
			recomputeIntervalSeconds: recomputeIntervalSeconds.value,
			ciPollSeconds: ciPollSeconds.value,
			landTimeoutSeconds: landTimeoutSeconds.value,
			seatIdleTimeoutSeconds: seatIdleTimeoutSeconds.value,
			seatToolTimeoutSeconds: seatToolTimeoutSeconds.value,
			seatMaxRuntimeSeconds: seatMaxRuntimeSeconds.value,
			waitStallTimeoutSeconds: waitStallTimeoutSeconds.value,
			queueWaitStallTimeoutSeconds: queueWaitStallTimeoutSeconds.value,
			maxReviewCycles: maxReviewCycles.value,
			maxReplayAttempts: maxReplayAttempts.value,
			maxCiFixCycles: maxCiFixCycles.value,
			maxConflictFixCycles: maxConflictFixCycles.value,
			maxRunsWithoutProgress: maxRunsWithoutProgress.value,
			warnResourceHoldSeconds: warnResourceHoldSeconds.value,
			maxAcceptanceCycles: maxAcceptanceCycles.value,
			maxBugAcceptanceCycles: maxBugAcceptanceCycles.value,
			maxDynamicFindingsPerRepo: maxDynamicFindingsPerRepo.value,
			autoReplayEvidence: autoReplayEvidence.value,
			autoPublishEvidence: autoPublishEvidence.value,
			autoLand: autoLand.value,
			routing: routing.value,
		},
	};
}

export function parsePolicyYaml(text: string, base: ConductorPolicy = DEFAULT_POLICY): Result<ConductorPolicy, string> {
	if (text.trim() === "") return { ok: true, value: base };
	let parsed: unknown;
	try {
		parsed = Bun.YAML.parse(text);
	} catch (error) {
		return { ok: false, error: `Invalid YAML: ${error instanceof Error ? error.message : String(error)}` };
	}
	return parsePolicyObject(parsed, base);
}

export function harnessForRole(policy: ConductorPolicy, role: SeatRole): HarnessSpec {
	return policy.routing.roleOverrides[role] ?? policy.routing.defaultHarness;
}
