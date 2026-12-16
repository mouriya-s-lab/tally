import type { Millis } from "./types.ts";

export type SeatFailure =
	| { readonly kind: "rate_limit"; readonly resetAt: Millis | null }
	| { readonly kind: "transient_error"; readonly message: string }
	| { readonly kind: "provider_refusal"; readonly message: string }
	| { readonly kind: "stalled"; readonly idleSeconds: number }
	| { readonly kind: "process_exited"; readonly code: number | null; readonly signal: string | null }
	| { readonly kind: "no_handoff" };

export type RecoveryPolicy = {
	readonly maxTransientRetries: number;
	readonly maxNoHandoffReminders: number;
	readonly maxRestores: number;
	readonly baseBackoffSeconds: number;
	readonly maxBackoffSeconds: number;
};

export const DEFAULT_RECOVERY: RecoveryPolicy = {
	maxTransientRetries: 3,
	maxNoHandoffReminders: 2,
	maxRestores: 2,
	baseBackoffSeconds: 15,
	maxBackoffSeconds: 300,
};

export type FailureCounts = {
	readonly transient: number;
	readonly reminders: number;
	readonly restores: number;
};

export const ZERO_COUNTS: FailureCounts = { transient: 0, reminders: 0, restores: 0 };

export type RecoveryAction =
	| { readonly kind: "remind"; readonly message: string; readonly counts: FailureCounts }
	| { readonly kind: "backoff_retry"; readonly delayMs: number; readonly message: string; readonly counts: FailureCounts }
	| { readonly kind: "reopen"; readonly message: string; readonly counts: FailureCounts }
	| { readonly kind: "escalate"; readonly reason: string; readonly counts: FailureCounts };

export function planRecovery(
	failure: SeatFailure,
	counts: FailureCounts,
	now: Millis,
	policy: RecoveryPolicy = DEFAULT_RECOVERY,
): RecoveryAction {
	switch (failure.kind) {
		case "provider_refusal":
			return { kind: "escalate", reason: `Provider refused request: ${failure.message}`, counts };
		case "no_handoff": {
			const next = counts.reminders + 1;
			if (next > policy.maxNoHandoffReminders) {
				return { kind: "escalate", reason: `Seat stopped without handoff after ${counts.reminders} reminders`, counts };
			}
			return {
				kind: "remind",
				message:
					"Your turn ended without calling a tally handoff tool. Call `tally_submit`, `tally_verdict`, `tally_wait_upstream`, or `tally_escalate` once your work is complete.",
				counts: { ...counts, reminders: next },
			};
		}
		case "rate_limit": {
			const next = counts.transient + 1;
			if (next > policy.maxTransientRetries) {
				return { kind: "escalate", reason: `Rate limit retries exhausted (${policy.maxTransientRetries})`, counts };
			}
			const delaySeconds =
				failure.resetAt !== null && failure.resetAt > now
					? Math.min(policy.maxBackoffSeconds, Math.ceil((failure.resetAt - now) / 1000))
					: Math.min(policy.maxBackoffSeconds, policy.baseBackoffSeconds * 2 ** (next - 1));
			return {
				kind: "backoff_retry",
				delayMs: delaySeconds * 1000,
				message: "Rate limit lifted; continue your assigned task and call the appropriate tally handoff tool when done.",
				counts: { ...counts, transient: next },
			};
		}
		case "transient_error": {
			const next = counts.transient + 1;
			if (next > policy.maxTransientRetries) {
				return { kind: "escalate", reason: `Transient errors exhausted (${failure.message})`, counts };
			}
			const delaySeconds = Math.min(policy.maxBackoffSeconds, policy.baseBackoffSeconds * 2 ** (next - 1));
			return {
				kind: "backoff_retry",
				delayMs: delaySeconds * 1000,
				message: "Previous model turn hit a transient error; continue from where you left off.",
				counts: { ...counts, transient: next },
			};
		}
		case "stalled":
		case "process_exited": {
			const next = counts.restores + 1;
			if (next > policy.maxRestores) {
				const detail =
					failure.kind === "stalled"
						? `stalled for ${failure.idleSeconds}s`
						: `exited (code=${failure.code ?? "null"}, signal=${failure.signal ?? "null"})`;
				return { kind: "escalate", reason: `Seat ${detail} and exceeded restore budget (${policy.maxRestores})`, counts };
			}
			return {
				kind: "reopen",
				message: "Session recovered after interruption; inspect current git/repo state and finish your assigned task.",
				counts: { ...counts, restores: next },
			};
		}
	}
}
