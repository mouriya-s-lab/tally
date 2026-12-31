import type { Result, TransitStage } from "./types.ts";

type ResourceSpecBase = { readonly raw: string; readonly name: string; readonly candidates?: readonly string[] };

type ResourceScopeFields =
	| { readonly mode: "whole" }
	| { readonly mode: "acceptance"; readonly shared?: true }
	| { readonly mode: "transit" }
	| { readonly mode: "stage"; readonly stage: TransitStage["kind"] };

export type ResourceSpec = ResourceSpecBase & ResourceScopeFields;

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
	"preparing_environment",
	"replaying_evidence",
	"collecting_evidence",
	"publishing_evidence",
	"reviewing_evidence",
	"landing",
	"waiting_merge_queue",
	"waiting_external_deps",
	"done",
	"blocked",
];

export function isAcceptanceStage(kind: TransitStage["kind"]): boolean {
	return kind === "preparing_environment" || kind === "collecting_evidence" || kind === "replaying_evidence";
}

export function isAcceptanceScoped(spec: ResourceSpec): boolean {
	return spec.mode === "acceptance" || (spec.mode === "stage" && isAcceptanceStage(spec.stage));
}

export function isSharedUse(spec: ResourceSpec): boolean {
	return spec.mode === "acceptance" && spec.shared === true;
}

export function specCandidates(spec: ResourceSpec): readonly string[] {
	return spec.candidates ?? [spec.name];
}

export function isAnyOfSpec(spec: ResourceSpec): boolean {
	return specCandidates(spec).length > 1;
}

export function usesResourceShared(resources: readonly string[], name: string): boolean {
	let shared = false;
	for (const raw of resources) {
		const parsed = parseResourceSpec(raw);
		if (!parsed.ok || !specCandidates(parsed.value).includes(name)) continue;
		if (!isSharedUse(parsed.value)) return false;
		shared = true;
	}
	return shared;
}

function stageSuffix(spec: ResourceSpec): string {
	if (spec.mode === "whole") return "";
	if (spec.mode === "acceptance") return spec.shared === true ? ":acceptance-shared" : ":acceptance";
	if (spec.mode === "transit") return ":transit";
	return `:${spec.stage}`;
}

export function singleSpecForCandidate(spec: ResourceSpec, candidate: string): ResourceSpec {
	const raw = `${candidate}${stageSuffix(spec)}`;
	if (spec.mode === "whole") return { raw, name: candidate, mode: "whole" };
	if (spec.mode === "acceptance") {
		return spec.shared === true ? { raw, name: candidate, mode: "acceptance", shared: true } : { raw, name: candidate, mode: "acceptance" };
	}
	if (spec.mode === "transit") return { raw, name: candidate, mode: "transit" };
	return { raw, name: candidate, mode: "stage", stage: spec.stage };
}

function parseScope(scope: string): { readonly rawSuffix: string; readonly fields: ResourceScopeFields } | null {
	if (scope === "acceptance") return { rawSuffix: ":acceptance", fields: { mode: "acceptance" } };
	if (scope === "acceptance-shared") {
		return { rawSuffix: ":acceptance-shared", fields: { mode: "acceptance", shared: true } };
	}
	if (scope === "transit") return { rawSuffix: ":transit", fields: { mode: "transit" } };
	const stage = TRANSIT_STAGE_KINDS.find((k) => k === scope);
	if (stage !== undefined) return { rawSuffix: `:${stage}`, fields: { mode: "stage", stage } };
	return null;
}

function specFromParts(names: readonly string[], scope: string | null, rawInput: string): Result<ResourceSpec, string> {
	let parsedScope: { readonly rawSuffix: string; readonly fields: ResourceScopeFields } | null = null;
	if (scope !== null) {
		parsedScope = parseScope(scope);
		if (parsedScope === null) {
			return {
				ok: false,
				error: `invalid resource stage "${scope}" in "${rawInput}": expected acceptance, acceptance-shared, transit, or a valid transit stage`,
			};
		}
	}
	const unique: string[] = [];
	for (const name of names) {
		if (!RESOURCE_NAME.test(name)) {
			return { ok: false, error: `invalid resource tag "${rawInput}": expected <name> or <name>:<stage>` };
		}
		if (!unique.includes(name)) unique.push(name);
	}
	const suffix = parsedScope?.rawSuffix ?? "";
	if (unique.length === 1) {
		const name = unique[0]!;
		const fields = parsedScope?.fields ?? { mode: "whole" as const };
		return { ok: true, value: { raw: `${name}${suffix}`, name, ...fields } };
	}
	const fields = parsedScope?.fields ?? { mode: "whole" as const };
	return {
		ok: true,
		value: { raw: `${unique.join("|")}${suffix}`, name: unique.join("|"), candidates: unique, ...fields },
	};
}

export function parseResourceSpec(raw: string): Result<ResourceSpec, string> {
	const trimmed = raw.trim();
	if (trimmed === "") return { ok: false, error: "resource tag must be non-empty" };
	const colon = trimmed.indexOf(":");
	if (colon < 0) {
		return specFromParts(trimmed.split("|"), null, raw);
	}
	const namePart = trimmed.slice(0, colon);
	const scope = trimmed.slice(colon + 1);
	if (namePart === "" || scope === "" || scope.includes(":")) {
		return { ok: false, error: `invalid resource tag "${raw}": expected <name> or <name>:<stage>` };
	}
	return specFromParts(namePart.split("|"), scope, raw);
}

function sameModeFamily(a: ResourceSpec, b: ResourceSpec): boolean {
	if (a.mode === "acceptance" && b.mode === "acceptance") return true;
	if (a.mode !== b.mode) return false;
	if (a.mode === "stage" && b.mode === "stage") return a.stage === b.stage;
	return true;
}

export function normalizeResources(resources: readonly string[]): Result<readonly string[], string> {
	const specs: ResourceSpec[] = [];
	const seen = new Set<string>();
	for (const raw of resources) {
		const parsed = parseResourceSpec(raw);
		if (!parsed.ok) return parsed;
		if (!seen.has(parsed.value.raw)) {
			seen.add(parsed.value.raw);
			specs.push(parsed.value);
		}
	}
	const singles = specs.filter((spec) => !isAnyOfSpec(spec));
	const pinned = (group: ResourceSpec): boolean =>
		singles.some((single) => sameModeFamily(single, group) && specCandidates(group).includes(single.name));
	const keptAfterPin = specs.filter((spec) => !isAnyOfSpec(spec) || !pinned(spec));
	const exclusiveNames = new Set<string>();
	for (const spec of keptAfterPin) {
		if (isSharedUse(spec)) continue;
		for (const name of specCandidates(spec)) exclusiveNames.add(name);
	}
	const out: string[] = [];
	for (const spec of keptAfterPin) {
		if (isSharedUse(spec) && specCandidates(spec).some((name) => exclusiveNames.has(name))) continue;
		if (!out.includes(spec.raw)) out.push(spec.raw);
	}
	return { ok: true, value: out };
}

export function validateResourceScopesAcrossPool(allResources: readonly string[]): Result<void, string> {
	const scopesByName = new Map<string, { acceptanceRaw: string | null; broadRaw: string | null }>();
	for (const raw of allResources) {
		const parsed = parseResourceSpec(raw);
		if (!parsed.ok) return parsed;
		const spec = parsed.value;
		for (const name of specCandidates(spec)) {
			const entry = scopesByName.get(name) ?? { acceptanceRaw: null, broadRaw: null };
			if (isAcceptanceScoped(spec) && entry.acceptanceRaw === null) entry.acceptanceRaw = spec.raw;
			if (!isAcceptanceScoped(spec) && entry.broadRaw === null) entry.broadRaw = spec.raw;
			scopesByName.set(name, entry);
			if (entry.acceptanceRaw !== null && entry.broadRaw !== null) {
				return {
					ok: false,
					error: `conflicting resource scopes for "${name}": "${entry.acceptanceRaw}" cannot be mixed with "${entry.broadRaw}" (mixing :acceptance with :transit, non-acceptance :stage, or whole-agenda scope inverts 2PL < Resource lock order and risks deadlock)`,
				};
			}
		}
	}
	return { ok: true, value: undefined };
}
