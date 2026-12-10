import { describe, expect, test } from "bun:test";
import type { SeatBinding } from "../src/domain/model.ts";
import {
	DEFAULT_RECOVERY_POLICY,
	decideSeatRecovery,
	type RecoveryDecision,
	type RecoveryPolicy,
	SEAT_FAILURE_KINDS,
	type SeatFailure,
} from "../src/domain/recovery.ts";
import { STOP_REMINDERS } from "../src/domain/seat-stop.ts";
import {
	type AskInput,
	type AskSource,
	answerBrokerAsk,
	cancelBrokerAsk,
	classifyAskConstraint,
	openBrokerAsk,
	triageAsk,
} from "../src/domain/triage.ts";

const NOW = 1_000_000;
const FAILURES: { readonly [Kind in SeatFailure["kind"]]: Extract<SeatFailure, { kind: Kind }> } = {
	transient_error: { kind: "transient_error", message: "overloaded" },
	rate_limit: { kind: "rate_limit", resetAt: null },
	provider_refusal: { kind: "provider_refusal", message: "refused" },
	stalled_process: { kind: "stalled_process", stalledSeconds: 900 },
	process_exited: { kind: "process_exited", code: 1, signal: null },
	broker_down: { kind: "broker_down", message: "connection refused" },
	no_handoff: { kind: "no_handoff" },
};
const ladder = (failure: SeatFailure, attempts: number, policy?: RecoveryPolicy) =>
	Array.from({ length: attempts }, (_, attempt) => decideSeatRecovery(failure, attempt, NOW, policy).kind);

describe("seat recovery decisions", () => {
	test("every failure kind has a minimal-destruction ladder that ends at the hub", () => {
		expect(ladder(FAILURES.transient_error, 7)).toEqual([...Array(5).fill("backoff_retry"), "escalate_hub", "escalate_hub"]);
		expect(ladder(FAILURES.broker_down, 6)).toEqual([...Array(5).fill("backoff_retry"), "escalate_hub"]);
		expect(ladder(FAILURES.provider_refusal, 4)).toEqual([
			"sanitize_fresh_restart",
			"sanitize_fresh_restart",
			"escalate_hub",
			"escalate_hub",
		]);
		expect(ladder(FAILURES.stalled_process, 4)).toEqual(["interrupt_subprocess", "restore_session", "escalate_hub", "escalate_hub"]);
		expect(ladder(FAILURES.process_exited, 3)).toEqual(["restore_session", "restore_session", "escalate_hub"]);
		expect(ladder(FAILURES.no_handoff, STOP_REMINDERS + 1)).toEqual([...Array(STOP_REMINDERS).fill("steer"), "escalate_hub"]);
		expect(Object.keys(FAILURES).sort()).toEqual([...SEAT_FAILURE_KINDS].sort());
	});

	test("provider_refusal never steers or retries in place, whatever the attempt count, clock or policy", () => {
		const policies: RecoveryPolicy[] = [0, 1, 2, 5, 50].map((maxRefusalRestarts) => ({
			...DEFAULT_RECOVERY_POLICY,
			maxRefusalRestarts,
			maxSteers: 1_000,
			maxTransientRetries: 1_000,
		}));
		for (const policy of policies)
			for (let attempt = 0; attempt <= 120; attempt++)
				for (const now of [0, NOW, Number.MAX_SAFE_INTEGER]) {
					const decision = decideSeatRecovery({ kind: "provider_refusal", message: "unsafe" }, attempt, now, policy);
					expect(decision.kind).toBe(attempt < policy.maxRefusalRestarts ? "sanitize_fresh_restart" : "escalate_hub");
					expect(decision.failure).toBe("provider_refusal");
				}
	});

	test("transient backoff doubles from its base and stops at its cap", () => {
		const delays = Array.from({ length: 5 }, (_, attempt) => {
			const decision = decideSeatRecovery(FAILURES.transient_error, attempt, NOW, { ...DEFAULT_RECOVERY_POLICY, backoffCapSeconds: 60 });
			return decision.kind === "backoff_retry" ? decision.delaySeconds : null;
		});
		expect(delays).toEqual([5, 10, 20, 40, 60]);
	});

	test("rate limits always back off and resume, waiting until the reported reset", () => {
		for (let attempt = 0; attempt < 40; attempt++) expect(decideSeatRecovery(FAILURES.rate_limit, attempt, NOW).kind).toBe("backoff_retry");
		const delay = (decision: RecoveryDecision) => (decision.kind === "backoff_retry" ? decision.delaySeconds : null);
		expect(delay(decideSeatRecovery({ kind: "rate_limit", resetAt: NOW + 42_500 }, 0, NOW))).toBe(43);
		expect(delay(decideSeatRecovery({ kind: "rate_limit", resetAt: NOW - 5_000 }, 0, NOW))).toBe(1);
		expect(delay(decideSeatRecovery({ kind: "rate_limit", resetAt: NOW + 86_400_000 }, 0, NOW))).toBe(3_600);
		expect(delay(decideSeatRecovery(FAILURES.rate_limit, 30, NOW))).toBe(3_600);
	});

	test("escalation records the failure kind and the attempts spent", () => {
		expect(decideSeatRecovery(FAILURES.process_exited, 2, NOW)).toMatchObject({
			kind: "escalate_hub",
			failure: "process_exited",
			attempts: 2,
		});
	});
});

const SEAT: SeatBinding = { ticketId: "T1", role: "owner", revision: 3 };
const source = (seatKind: AskSource["seatKind"], guardians: boolean): AskSource => ({ seat: SEAT, seatKind, guardians });
const ask = (question: string, declared: AskInput["declared"] = null, from = source("work", true)): AskInput => ({
	question,
	declared,
	source: from,
});

describe("ask triage", () => {
	test("question content is classified deterministically, with escalation signals taking precedence", () => {
		expect(classifyAskConstraint("Should the parser accept trailing commas as the issue says?")).toBe("contract");
		expect(classifyAskConstraint("The unit tests fail with a type error in parse.ts; how do I proceed?")).toBe("localDefect");
		expect(classifyAskConstraint("Can we relax the acceptance criteria for the CLI flag?")).toBe("normative");
		expect(classifyAskConstraint("This needs a fix upstream in another ticket.")).toBe("scope");
		expect(classifyAskConstraint("The ruling contradicts the contract and the build fails.")).toBe("arbitration");
	});

	test("tier 1 and tier 2 asks are answered live, tier 3 goes to the guardians or the hub", () => {
		expect(triageAsk(ask("Which flag name does the contract mean?"))).toEqual({
			constraint: "contract",
			tier: "tier1_contract",
			resolution: { kind: "live_reply" },
		});
		expect(triageAsk(ask("The build fails on a compiler error."))).toEqual({
			constraint: "localDefect",
			tier: "tier2_local_defect",
			resolution: { kind: "live_reply" },
		});
		const normative = "May I drop the requirement for Windows paths?";
		expect(triageAsk(ask(normative)).resolution).toEqual({ kind: "escalate_asking" });
		expect(triageAsk(ask(normative, null, source("work", false))).resolution).toEqual({ kind: "escalate_hub" });
		expect(triageAsk(ask(normative, null, source("judge", true))).resolution).toEqual({ kind: "escalate_hub" });
	});

	test("the stricter of the declared and the classified constraint wins", () => {
		expect(triageAsk(ask("Can we change the contract to skip retries?", "contract")).tier).toBe("tier3_escalate");
		expect(triageAsk(ask("Which flag name does the contract mean?", "scope"))).toMatchObject({
			constraint: "scope",
			tier: "tier3_escalate",
		});
		expect(triageAsk(ask("Which flag name does the contract mean?", "localDefect")).tier).toBe("tier2_local_defect");
		expect(triageAsk(ask("The lint error persists.", "contract")).tier).toBe("tier2_local_defect");
	});

	test("broker records answer live asks once, leave guardian asks to the guardians, and cancel pending asks", () => {
		const opened = openBrokerAsk("ask-1", ask("Which flag name does the contract mean?"), NOW);
		if (!opened.ok) throw new Error("open failed");
		expect(opened.value).toMatchObject({ id: "ask-1", seat: SEAT, tier: "tier1_contract", askedAt: NOW, state: { kind: "pending" } });
		const answered = answerBrokerAsk(opened.value, "Use --strict.", NOW + 1);
		expect(answered).toMatchObject({ ok: true, value: { state: { kind: "answered", answer: "Use --strict.", at: NOW + 1 } } });
		if (!answered.ok) throw new Error("answer failed");
		expect(answerBrokerAsk(answered.value, "Again.", NOW + 2)).toEqual({ ok: false, error: { kind: "notPending", state: "answered" } });
		expect(cancelBrokerAsk(answered.value, "seat ended", NOW + 2)).toEqual({ ok: false, error: { kind: "notPending", state: "answered" } });

		const guarded = openBrokerAsk("ask-2", ask("Can we relax the acceptance criteria?"), NOW);
		if (!guarded.ok) throw new Error("open failed");
		expect(guarded.value.resolution).toEqual({ kind: "escalate_asking" });
		expect(answerBrokerAsk(guarded.value, "Yes.", NOW)).toEqual({ ok: false, error: { kind: "guardiansAnswer" } });
		const cancelled = cancelBrokerAsk(guarded.value, "the seat entered Asking", NOW + 3);
		expect(cancelled).toMatchObject({ ok: true, value: { state: { kind: "cancelled", reason: "the seat entered Asking" } } });

		const hub = openBrokerAsk("ask-3", ask("Can we relax the acceptance criteria?", null, source("judge", false)), NOW);
		if (!hub.ok) throw new Error("open failed");
		expect(answerBrokerAsk(hub.value, "Keep them.", NOW + 1).ok).toBe(true);
		expect(openBrokerAsk("ask-4", ask("   "), NOW)).toEqual({ ok: false, error: { kind: "emptyText" } });
		expect(answerBrokerAsk(opened.value, " ", NOW)).toEqual({ ok: false, error: { kind: "emptyText" } });
	});
});
