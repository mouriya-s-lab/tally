import type { ConductorPolicy, HarnessSpec, Result, RoutingConfig, SeatRole } from "./types.ts";

export const DEFAULT_OMP_PROFILE = "tally";

export const DEFAULT_POLICY: ConductorPolicy = {
	maxConcurrentSeats: 3,
	recomputeIntervalSeconds: 60,
	ciPollSeconds: 20,
	landTimeoutSeconds: 1800,
	seatIdleTimeoutSeconds: 600,
	waitStallTimeoutSeconds: 1200,
	queueWaitStallTimeoutSeconds: 7200,
	maxReviewCycles: 3,
	maxReplayAttempts: 2,
	maxCiFixCycles: 3,
	maxConflictFixCycles: 3,
	maxRunsWithoutProgress: 3,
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
			waitStallTimeoutSeconds: waitStallTimeoutSeconds.value,
			queueWaitStallTimeoutSeconds: queueWaitStallTimeoutSeconds.value,
			maxReviewCycles: maxReviewCycles.value,
			maxReplayAttempts: maxReplayAttempts.value,
			maxCiFixCycles: maxCiFixCycles.value,
			maxConflictFixCycles: maxConflictFixCycles.value,
			maxRunsWithoutProgress: maxRunsWithoutProgress.value,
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
