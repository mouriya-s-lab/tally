import type { Result } from "./model.ts";

export const HARNESS_KINDS = ["omp-inproc", "omp-tern", "oar"] as const;
export type HarnessKind = (typeof HARNESS_KINDS)[number];
export type HarnessSpec =
	| { readonly kind: "omp-inproc" }
	| { readonly kind: "omp-tern" }
	| { readonly kind: "oar"; readonly runtime: string; readonly model?: string; readonly effort?: string };
export const DEFAULT_HARNESS: HarnessSpec = { kind: "omp-inproc" };

export const HUB_HARNESS_KINDS = ["omp", "oar"] as const;
export type HubHarnessKind = (typeof HUB_HARNESS_KINDS)[number];
export type HubHarnessSpec =
	| { readonly kind: "omp" }
	| {
			readonly kind: "oar";
			readonly runtime: string;
			readonly control: "userPromptMcp";
			readonly model?: string;
			readonly effort?: string;
	  };
export const DEFAULT_HUB_HARNESS: HubHarnessSpec = { kind: "omp" };

export type HarnessError =
	| { readonly kind: "unknownHarness"; readonly value: unknown; readonly allowed: readonly string[] }
	| { readonly kind: "missingRuntime" }
	| { readonly kind: "invalidRuntime"; readonly value: unknown }
	| { readonly kind: "runtimeWithoutOar" };

const RUNTIME_ID = /^[a-z][a-z0-9-]*$/;

function oarRuntime(runtime: unknown): Result<string, HarnessError> {
	if (runtime === undefined) return { ok: false, error: { kind: "missingRuntime" } };
	if (typeof runtime !== "string" || !RUNTIME_ID.test(runtime)) return { ok: false, error: { kind: "invalidRuntime", value: runtime } };
	return { ok: true, value: runtime };
}

export function parseHarnessChoice(harness: unknown, runtime: unknown): Result<HarnessSpec | null, HarnessError> {
	if (harness === undefined) return runtime === undefined ? { ok: true, value: null } : { ok: false, error: { kind: "runtimeWithoutOar" } };
	if (typeof harness !== "string" || !(HARNESS_KINDS as readonly string[]).includes(harness))
		return { ok: false, error: { kind: "unknownHarness", value: harness, allowed: HARNESS_KINDS } };
	const kind = harness as HarnessKind;
	if (kind !== "oar") return runtime === undefined ? { ok: true, value: { kind } } : { ok: false, error: { kind: "runtimeWithoutOar" } };
	const parsed = oarRuntime(runtime);
	return parsed.ok ? { ok: true, value: { kind, runtime: parsed.value } } : parsed;
}

export function parseHubHarness(harness: unknown, runtime: unknown): Result<HubHarnessSpec, HarnessError> {
	if (harness === undefined)
		return runtime === undefined ? { ok: true, value: DEFAULT_HUB_HARNESS } : { ok: false, error: { kind: "runtimeWithoutOar" } };
	if (harness === "omp")
		return runtime === undefined ? { ok: true, value: { kind: "omp" } } : { ok: false, error: { kind: "runtimeWithoutOar" } };
	if (harness !== "oar") return { ok: false, error: { kind: "unknownHarness", value: harness, allowed: HUB_HARNESS_KINDS } };
	const parsed = oarRuntime(runtime);
	return parsed.ok ? { ok: true, value: { kind: "oar", runtime: parsed.value, control: "userPromptMcp" } } : parsed;
}

export function describeHarnessError(error: HarnessError): string {
	switch (error.kind) {
		case "unknownHarness":
			return `must be one of ${error.allowed.join(", ")}`;
		case "missingRuntime":
			return "the oar harness needs a runtime";
		case "invalidRuntime":
			return "runtime must be a lowercase runtime id such as antigravity, claude or codex";
		case "runtimeWithoutOar":
			return "runtime is only valid with the oar harness";
	}
}

export type SeatModelOptions = { readonly harness?: HarnessSpec; readonly model?: string; readonly effort?: string };

export function resolveSeatHarness(options: SeatModelOptions): HarnessSpec {
	const harness = options.harness ?? DEFAULT_HARNESS;
	if (harness.kind !== "oar") return harness;
	return {
		...harness,
		...(options.model === undefined ? {} : { model: options.model }),
		...(options.effort === undefined ? {} : { effort: options.effort }),
	};
}

export function harnessFields(harness: HarnessSpec): { harness: HarnessKind; runtime?: string } {
	return harness.kind === "oar" ? { harness: harness.kind, runtime: harness.runtime } : { harness: harness.kind };
}

export const CACHE_TTLS = ["5m", "1h"] as const;
export type CacheTtl = (typeof CACHE_TTLS)[number];
export type CachePolicy = {
	readonly cacheTtl: CacheTtl;
	readonly heartbeatSeconds: number;
	readonly stallSeconds: number;
	readonly contextBudgetTokens: number;
};
export type CachePolicyRole = "work" | "judge" | "hub";
export const PREMIUM_CONTEXT_TOKENS = 200_000;
export const DEFAULT_CACHE_POLICIES: { readonly [Role in CachePolicyRole]: CachePolicy } = {
	work: { cacheTtl: "1h", heartbeatSeconds: 240, stallSeconds: 900, contextBudgetTokens: 180_000 },
	judge: { cacheTtl: "5m", heartbeatSeconds: 120, stallSeconds: 600, contextBudgetTokens: 120_000 },
	hub: { cacheTtl: "1h", heartbeatSeconds: 300, stallSeconds: 1_800, contextBudgetTokens: 180_000 },
};

export type CachePolicyError =
	| { readonly kind: "notPositiveInteger"; readonly field: "heartbeatSeconds" | "stallSeconds" | "contextBudgetTokens" }
	| { readonly kind: "heartbeatOutlivesCache"; readonly heartbeatSeconds: number; readonly ttlSeconds: number }
	| { readonly kind: "stallWithinHeartbeat"; readonly stallSeconds: number; readonly heartbeatSeconds: number }
	| { readonly kind: "contextBudgetOverPremium"; readonly contextBudgetTokens: number; readonly limit: number };

export function parseCacheTtl(value: unknown): CacheTtl | null {
	return typeof value === "string" && (CACHE_TTLS as readonly string[]).includes(value) ? (value as CacheTtl) : null;
}

export function cacheTtlSeconds(ttl: CacheTtl): number {
	switch (ttl) {
		case "5m":
			return 300;
		case "1h":
			return 3_600;
	}
}

export function cachePolicy(input: CachePolicy): Result<CachePolicy, CachePolicyError[]> {
	const errors: CachePolicyError[] = [];
	for (const field of ["heartbeatSeconds", "stallSeconds", "contextBudgetTokens"] as const)
		if (!Number.isSafeInteger(input[field]) || input[field] <= 0) errors.push({ kind: "notPositiveInteger", field });
	if (errors.length) return { ok: false, error: errors };
	const ttlSeconds = cacheTtlSeconds(input.cacheTtl);
	if (input.heartbeatSeconds >= ttlSeconds)
		errors.push({ kind: "heartbeatOutlivesCache", heartbeatSeconds: input.heartbeatSeconds, ttlSeconds });
	if (input.stallSeconds <= input.heartbeatSeconds)
		errors.push({ kind: "stallWithinHeartbeat", stallSeconds: input.stallSeconds, heartbeatSeconds: input.heartbeatSeconds });
	if (input.contextBudgetTokens > PREMIUM_CONTEXT_TOKENS)
		errors.push({ kind: "contextBudgetOverPremium", contextBudgetTokens: input.contextBudgetTokens, limit: PREMIUM_CONTEXT_TOKENS });
	return errors.length ? { ok: false, error: errors } : { ok: true, value: input };
}

export function seatCachePolicy(role: CachePolicyRole, overrides: Partial<CachePolicy>): Result<CachePolicy, CachePolicyError[]> {
	return cachePolicy({ ...DEFAULT_CACHE_POLICIES[role], ...overrides });
}
