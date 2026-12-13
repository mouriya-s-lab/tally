import { type CachePolicy, type CachePolicyError, type HarnessSpec, resolveSeatHarness, seatCachePolicy } from "./harness.ts";
import { DEFAULT_RISK_TIER, type MetaError, parseDispatchMeta, type RiskTier, type SeatMeta } from "./meta.ts";
import type { Result } from "./model.ts";
import { type ResolvedSeatProfile, resolveSeatProfile } from "./profile.ts";
import type { SeatOptions } from "./workflow.ts";

export type RoutedSeat = "work" | "judge";
export type SeatRouteSource = "meta" | "workflow" | "default";
export type SeatRouting = { readonly seat: HarnessSpec };
export type SeatRouteInput = {
	readonly seat: RoutedSeat;
	readonly agent: string;
	readonly options: SeatOptions;
	readonly contract: string | null;
	readonly defaults: SeatRouting;
	readonly defaultProfile: ResolvedSeatProfile;
};
export type SeatRoute = {
	readonly seat: RoutedSeat;
	readonly agent: string;
	readonly harness: HarnessSpec;
	readonly model: string | null;
	readonly effort: string | null;
	readonly tier: RiskTier;
	readonly source: SeatRouteSource;
	readonly cachePolicy: CachePolicy;
	readonly profile: ResolvedSeatProfile;
};
export type RouteError =
	| { readonly kind: "invalidMeta"; readonly errors: readonly MetaError[] }
	| { readonly kind: "cachePolicy"; readonly errors: readonly CachePolicyError[] };

function seatMeta(seat: RoutedSeat, contract: string | null): Result<{ meta: SeatMeta | null; tier: RiskTier }, RouteError> {
	if (contract === null) return { ok: true, value: { meta: null, tier: DEFAULT_RISK_TIER } };
	const parsed = parseDispatchMeta(contract);
	if (!parsed.ok) return { ok: false, error: { kind: "invalidMeta", errors: parsed.error } };
	const meta = parsed.value;
	return { ok: true, value: { meta: seat === "work" ? meta : (meta?.judge ?? null), tier: meta?.tier ?? DEFAULT_RISK_TIER } };
}

export function routeSeat(input: SeatRouteInput): Result<SeatRoute, RouteError> {
	const read = seatMeta(input.seat, input.contract);
	if (!read.ok) return read;
	const { meta, tier } = read.value;
	const source: SeatRouteSource = meta?.harness ? "meta" : input.options.harness ? "workflow" : "default";
	const model = meta?.model ?? input.options.model;
	const effort = meta?.effort ?? input.options.effort;
	const cacheTtl = meta?.cacheTtl ?? input.options.cacheTtl;
	const policy = seatCachePolicy(input.seat, cacheTtl === undefined ? {} : { cacheTtl });
	if (!policy.ok) return { ok: false, error: { kind: "cachePolicy", errors: policy.error } };
	const harness = resolveSeatHarness({
		harness: meta?.harness ?? input.options.harness ?? input.defaults.seat,
		...(model === undefined ? {} : { model }),
		...(effort === undefined ? {} : { effort }),
	});
	return {
		ok: true,
		value: {
			seat: input.seat,
			agent: meta?.agent ?? input.agent,
			harness,
			model: model ?? null,
			effort: effort ?? null,
			tier,
			source,
			cachePolicy: policy.value,
			profile: resolveSeatProfile(meta?.profile, input.options.profile, input.defaultProfile),
		},
	};
}

export function describeRouteError(error: RouteError): string {
	switch (error.kind) {
		case "invalidMeta":
			return `the ticket's dispatch:meta is invalid (${error.errors.length} error(s))`;
		case "cachePolicy":
			return `the seat cache policy is invalid: ${error.errors.map((item) => item.kind).join(", ")}`;
	}
}
