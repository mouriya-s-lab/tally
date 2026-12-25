import { DEFAULT_HARNESS, harnessOf, parseHarnessSpec } from "../harness/index.ts";
import { asRecord, optionalString } from "./fields.ts";
import type { ConductorPolicy, HarnessSpec, Result, RoutingConfig, SeatConversation, SeatConversations, SeatRole } from "./types.ts";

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
		defaultHarness: DEFAULT_HARNESS,
		roleOverrides: {},
		promptsDir: null,
	},
};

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

export function slugifyBranch(key: string): string {
	return `tally/${key
		.replace(/[^A-Za-z0-9]+/g, "-")
		.replace(/^-|-$/g, "")
		.toLowerCase()}`;
}

export function continuableConversation(
	conversations: SeatConversations,
	role: SeatRole,
	harness: HarnessSpec,
	repo: string,
): SeatConversation | null {
	const prior = conversations[role];
	const strategy = harnessOf(harness);
	if (prior === undefined || prior.repo !== repo || strategy.seatFolder !== "kept") return null;
	return strategy.sameConversation(harness, prior.harness) ? prior : null;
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
