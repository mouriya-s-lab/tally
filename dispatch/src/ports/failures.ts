import { classifyMessage, Flag, is } from "@oh-my-pi/pi-ai/error";
import type { SeatFailure } from "../domain/recovery.ts";

export function modelFailure(message: {
	readonly errorMessage?: string;
	readonly errorId?: number;
	readonly errorStatus?: number;
}): SeatFailure {
	const text = message.errorMessage || "unknown error";
	const id = classifyMessage(message);
	if (is(id, Flag.UsageLimit)) return { kind: "rate_limit", resetAt: null };
	if (is(id, Flag.AuthFailed) || is(id, Flag.AccountPolicy) || is(id, Flag.ContentBlocked) || is(id, Flag.OAuthExpiry))
		return { kind: "provider_refusal", message: text };
	return { kind: "transient_error", message: text };
}

export function pause(ms: number, signal: AbortSignal): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	if (signal.aborted) {
		resolve();
		return promise;
	}
	const finish = () => {
		clearTimeout(timer);
		signal.removeEventListener("abort", finish);
		resolve();
	};
	const timer = setTimeout(finish, ms);
	signal.addEventListener("abort", finish, { once: true });
	return promise;
}
