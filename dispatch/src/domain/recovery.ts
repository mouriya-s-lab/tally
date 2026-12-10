import type { Millis } from "./model.ts";
import { type SeatStop, STOP_REMINDERS } from "./seat-stop.ts";

export const SEAT_FAILURE_KINDS = [
	"transient_error",
	"rate_limit",
	"provider_refusal",
	"stalled_process",
	"process_exited",
	"broker_down",
	"no_handoff",
] as const;
export type SeatFailureKind = (typeof SEAT_FAILURE_KINDS)[number];
export type SeatFailure =
	| { readonly kind: "transient_error"; readonly message: string }
	| { readonly kind: "rate_limit"; readonly resetAt: Millis | null }
	| { readonly kind: "provider_refusal"; readonly message: string }
	| { readonly kind: "stalled_process"; readonly stalledSeconds: number }
	| { readonly kind: "process_exited"; readonly code: number | null; readonly signal: string | null }
	| { readonly kind: "broker_down"; readonly message: string }
	| { readonly kind: "no_handoff" };

export type RecoveryDecision =
	| {
			readonly kind: "backoff_retry";
			readonly failure: SeatFailureKind;
			readonly attempt: number;
			readonly delaySeconds: number;
			readonly reason: string;
	  }
	| { readonly kind: "steer"; readonly failure: SeatFailureKind; readonly attempt: number; readonly reason: string }
	| { readonly kind: "interrupt_subprocess"; readonly failure: SeatFailureKind; readonly attempt: number; readonly reason: string }
	| { readonly kind: "restore_session"; readonly failure: SeatFailureKind; readonly attempt: number; readonly reason: string }
	| { readonly kind: "sanitize_fresh_restart"; readonly failure: SeatFailureKind; readonly attempt: number; readonly reason: string }
	| { readonly kind: "escalate_hub"; readonly failure: SeatFailureKind; readonly attempts: number; readonly reason: string };
export type RecoveryActionKind = RecoveryDecision["kind"];

export type RecoveryPolicy = {
	readonly backoffBaseSeconds: number;
	readonly backoffCapSeconds: number;
	readonly rateLimitCapSeconds: number;
	readonly maxTransientRetries: number;
	readonly maxBrokerRetries: number;
	readonly maxRefusalRestarts: number;
	readonly maxRestores: number;
	readonly maxSteers: number;
};
export const DEFAULT_RECOVERY_POLICY: RecoveryPolicy = {
	backoffBaseSeconds: 5,
	backoffCapSeconds: 300,
	rateLimitCapSeconds: 3_600,
	maxTransientRetries: 5,
	maxBrokerRetries: 5,
	maxRefusalRestarts: 2,
	maxRestores: 2,
	maxSteers: STOP_REMINDERS,
};

function backoff(policy: RecoveryPolicy, attempt: number, cap: number): number {
	return Math.min(cap, policy.backoffBaseSeconds * 2 ** Math.min(attempt, 30));
}

export function decideSeatRecovery(
	failure: SeatFailure,
	attempt: number,
	now: Millis,
	policy: RecoveryPolicy = DEFAULT_RECOVERY_POLICY,
): RecoveryDecision {
	const escalate = (reason: string): RecoveryDecision => ({ kind: "escalate_hub", failure: failure.kind, attempts: attempt, reason });
	switch (failure.kind) {
		case "transient_error":
			return attempt < policy.maxTransientRetries
				? {
						kind: "backoff_retry",
						failure: failure.kind,
						attempt,
						delaySeconds: backoff(policy, attempt, policy.backoffCapSeconds),
						reason: `transient model error, retry ${attempt + 1} of ${policy.maxTransientRetries} after backoff`,
					}
				: escalate(`the transient error persisted through ${policy.maxTransientRetries} backoff retries: ${failure.message}`);
		case "rate_limit":
			return {
				kind: "backoff_retry",
				failure: failure.kind,
				attempt,
				delaySeconds:
					failure.resetAt === null
						? backoff(policy, attempt, policy.rateLimitCapSeconds)
						: Math.min(policy.rateLimitCapSeconds, Math.max(1, Math.ceil((failure.resetAt - now) / 1_000))),
				reason:
					failure.resetAt === null
						? "provider rate limit without a reset time; resume the same session after backoff"
						: "provider rate limit; resume the same session once the quota resets",
			};
		case "provider_refusal":
			return attempt < policy.maxRefusalRestarts
				? {
						kind: "sanitize_fresh_restart",
						failure: failure.kind,
						attempt,
						reason: `the provider refused the session; stop it and restart a clean session from a sanitized brief (restart ${attempt + 1} of ${policy.maxRefusalRestarts})`,
					}
				: escalate(`the provider refused ${policy.maxRefusalRestarts} sanitized fresh sessions: ${failure.message}`);
		case "stalled_process":
			return attempt === 0
				? {
						kind: "interrupt_subprocess",
						failure: failure.kind,
						attempt,
						reason: `the foreground subprocess made no progress for ${failure.stalledSeconds}s; interrupt only that subprocess`,
					}
				: attempt === 1
					? {
							kind: "restore_session",
							failure: failure.kind,
							attempt,
							reason: "the seat stayed stalled after the subprocess interrupt; restore the session in the same worktree",
						}
					: escalate(`the seat stayed stalled after an interrupt and a session restore (${failure.stalledSeconds}s without progress)`);
		case "process_exited":
			return attempt < policy.maxRestores
				? {
						kind: "restore_session",
						failure: failure.kind,
						attempt,
						reason: `the seat process exited (code ${failure.code ?? "none"}, signal ${failure.signal ?? "none"}); restore it in the same worktree (restore ${attempt + 1} of ${policy.maxRestores})`,
					}
				: escalate(`the seat process exited after ${policy.maxRestores} session restores`);
		case "broker_down":
			return attempt < policy.maxBrokerRetries
				? {
						kind: "backoff_retry",
						failure: failure.kind,
						attempt,
						delaySeconds: backoff(policy, attempt, policy.backoffCapSeconds),
						reason: `the ask broker is unreachable, retry ${attempt + 1} of ${policy.maxBrokerRetries} after backoff`,
					}
				: escalate(`the ask broker stayed unreachable through ${policy.maxBrokerRetries} retries: ${failure.message}`);
		case "no_handoff":
			return attempt < policy.maxSteers
				? {
						kind: "steer",
						failure: failure.kind,
						attempt,
						reason: `the seat ended its turn without a handoff; steer it to continue (reminder ${attempt + 1} of ${policy.maxSteers})`,
					}
				: escalate(`the seat ended without a handoff after ${policy.maxSteers} steering reminders`);
	}
}

export type SeatAttempts = Readonly<Partial<Record<SeatFailureKind, number>>>;
export type SeatRecovery = Extract<RecoveryDecision, { kind: "backoff_retry" | "steer" | "interrupt_subprocess" | "restore_session" }>;
export type SeatStep =
	| { readonly kind: "release" }
	| { readonly kind: "recover"; readonly decision: SeatRecovery; readonly prompt: string }
	| { readonly kind: "isolate"; readonly reason: string }
	| { readonly kind: "escalate"; readonly failure: SeatFailureKind; readonly reason: string };
export type SeatPlan = { readonly step: SeatStep; readonly attempts: SeatAttempts };

function resumePrompt(decision: SeatRecovery): string {
	return `Dispatch resumed this seat in the same session after ${decision.failure.replaceAll("_", " ")}: ${decision.reason}. Continue the ticket from where you stopped and hand off as your brief describes.`;
}

export function planSeatStep(
	stop: SeatStop,
	failure: SeatFailure | null,
	attempts: SeatAttempts,
	now: Millis,
	policy: RecoveryPolicy = DEFAULT_RECOVERY_POLICY,
): SeatPlan {
	if (stop.kind === "release") return { step: { kind: "release" }, attempts };
	const observed: SeatFailure = failure ?? { kind: "no_handoff" };
	const attempt = attempts[observed.kind] ?? 0;
	const next: SeatAttempts = { ...attempts, [observed.kind]: attempt + 1 };
	if (observed.kind === "no_handoff" && stop.kind === "abandon")
		return { step: { kind: "escalate", failure: "no_handoff", reason: stop.reason }, attempts: next };
	const decision = decideSeatRecovery(observed, attempt, now, policy);
	switch (decision.kind) {
		case "sanitize_fresh_restart":
			return { step: { kind: "isolate", reason: decision.reason }, attempts: next };
		case "escalate_hub":
			return {
				step:
					decision.failure === "provider_refusal"
						? { kind: "isolate", reason: decision.reason }
						: { kind: "escalate", failure: decision.failure, reason: decision.reason },
				attempts: next,
			};
		case "steer":
			return { step: { kind: "recover", decision, prompt: stop.kind === "nudge" ? stop.text : resumePrompt(decision) }, attempts: next };
		case "backoff_retry":
		case "interrupt_subprocess":
		case "restore_session":
			return { step: { kind: "recover", decision, prompt: resumePrompt(decision) }, attempts: next };
	}
}
