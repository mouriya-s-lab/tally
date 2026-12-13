import type { Millis, Result, SeatBinding } from "./model.ts";

export const ASK_TIERS = ["tier1_contract", "tier2_local_defect", "tier3_escalate"] as const;
export type AskTier = (typeof ASK_TIERS)[number];
export const ASK_CONSTRAINTS = ["contract", "localDefect", "normative", "scope", "arbitration"] as const;
export type AskConstraint = (typeof ASK_CONSTRAINTS)[number];
export type AskSeatKind = "work" | "judge";
export type AskSource = { readonly seat: SeatBinding; readonly seatKind: AskSeatKind; readonly guardians: boolean };
export type AskInput = { readonly question: string; readonly declared: AskConstraint | null; readonly source: AskSource };
export type AskResolution = { readonly kind: "live_reply" } | { readonly kind: "escalate_asking" } | { readonly kind: "escalate_hub" };
export type AskTriage = { readonly constraint: AskConstraint; readonly tier: AskTier; readonly resolution: AskResolution };

export type BrokerAskState =
	| { readonly kind: "pending" }
	| { readonly kind: "answered"; readonly answer: string; readonly at: Millis }
	| { readonly kind: "cancelled"; readonly reason: string; readonly at: Millis };
export type BrokerAskRecord = {
	readonly id: string;
	readonly seat: SeatBinding;
	readonly seatKind: AskSeatKind;
	readonly question: string;
	readonly constraint: AskConstraint;
	readonly tier: AskTier;
	readonly resolution: AskResolution;
	readonly askedAt: Millis;
	readonly state: BrokerAskState;
};
export type BrokerAskError =
	| { readonly kind: "notPending"; readonly state: BrokerAskState["kind"] }
	| { readonly kind: "guardiansAnswer" }
	| { readonly kind: "emptyText" };

const CONSTRAINT_TIERS: { readonly [Constraint in AskConstraint]: AskTier } = {
	contract: "tier1_contract",
	localDefect: "tier2_local_defect",
	normative: "tier3_escalate",
	scope: "tier3_escalate",
	arbitration: "tier3_escalate",
};
const SIGNALS: readonly { readonly constraint: Exclude<AskConstraint, "contract">; readonly pattern: RegExp }[] = [
	{ constraint: "arbitration", pattern: /\b(?:conflict(?:s|ing)?|contradict(?:s|ion|ory)?|disagree(?:s|ment)?|overrule)\b/i },
	{
		constraint: "normative",
		pattern:
			/\b(?:change|relax|waive|drop|rewrite|redefine|loosen|tighten)\s+(?:the\s+|this\s+|a\s+)?(?:contract|acceptance|requirements?|criteri(?:on|a)|spec(?:ification)?)\b/i,
	},
	{
		constraint: "scope",
		pattern: /\b(?:out\s+of\s+scope|outside\s+(?:the\s+|this\s+)?scope|another\s+ticket|other\s+tickets?|separate\s+issue|upstream)\b/i,
	},
	{
		constraint: "localDefect",
		pattern:
			/\b(?:tests?\s+(?:fail(?:s|ed|ing)?|break(?:s)?)|failing\s+tests?|build\s+(?:fails|failed|failing|error|breaks)|compiler?\s+error|type\s+error|lint\s+error|stack\s+trace|exception|crash(?:es|ed)?|flaky|segfault)\b/i,
	},
];

export function classifyAskConstraint(question: string): AskConstraint {
	return SIGNALS.find((signal) => signal.pattern.test(question))?.constraint ?? "contract";
}

export function triageAsk(input: AskInput): AskTriage {
	const classified = classifyAskConstraint(input.question);
	const constraint =
		input.declared !== null && ASK_TIERS.indexOf(CONSTRAINT_TIERS[input.declared]) >= ASK_TIERS.indexOf(CONSTRAINT_TIERS[classified])
			? input.declared
			: classified;
	const tier = CONSTRAINT_TIERS[constraint];
	const resolution: AskResolution =
		tier !== "tier3_escalate"
			? { kind: "live_reply" }
			: input.source.seatKind === "work" && input.source.guardians
				? { kind: "escalate_asking" }
				: { kind: "escalate_hub" };
	return { constraint, tier, resolution };
}

export function openBrokerAsk(id: string, input: AskInput, at: Millis): Result<BrokerAskRecord, BrokerAskError> {
	if (!input.question.trim()) return { ok: false, error: { kind: "emptyText" } };
	const triage = triageAsk(input);
	return {
		ok: true,
		value: {
			id,
			seat: input.source.seat,
			seatKind: input.source.seatKind,
			question: input.question,
			...triage,
			askedAt: at,
			state: { kind: "pending" },
		},
	};
}

export function answerBrokerAsk(record: BrokerAskRecord, answer: string, at: Millis): Result<BrokerAskRecord, BrokerAskError> {
	if (record.state.kind !== "pending") return { ok: false, error: { kind: "notPending", state: record.state.kind } };
	if (record.resolution.kind === "escalate_asking") return { ok: false, error: { kind: "guardiansAnswer" } };
	if (!answer.trim()) return { ok: false, error: { kind: "emptyText" } };
	return { ok: true, value: { ...record, state: { kind: "answered", answer, at } } };
}

export function cancelBrokerAsk(record: BrokerAskRecord, reason: string, at: Millis): Result<BrokerAskRecord, BrokerAskError> {
	if (record.state.kind !== "pending") return { ok: false, error: { kind: "notPending", state: record.state.kind } };
	if (!reason.trim()) return { ok: false, error: { kind: "emptyText" } };
	return { ok: true, value: { ...record, state: { kind: "cancelled", reason, at } } };
}
