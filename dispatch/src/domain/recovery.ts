import type { Millis } from "./model.ts";
import { STOP_REMINDERS } from "./seat-stop.ts";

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
