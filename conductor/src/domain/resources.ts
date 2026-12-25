import type { Result, TransitStage } from "./types.ts";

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
