import {
	type AvailableInstallation,
	defaultRuntimes,
	type Event,
	type FailedTurn,
	promptAndWait,
	RuntimeFailureError,
	type RuntimeRegistry,
	type Session,
	SessionNotFoundError,
	type SessionOptions,
	type TurnOutcome,
	UnsupportedOptionError,
} from "@botiverse/oar";
import type { SeatFailure } from "../domain/recovery.ts";
import type { HarnessSpec, Millis, Result } from "../domain/types.ts";
import type { McpRegistration } from "./mcp-server.ts";

export type OarHarnessSpec = Extract<HarnessSpec, { readonly kind: "oar" }>;

export type OarTurnOutcome =
	| { readonly kind: "completed"; readonly text: string }
	| { readonly kind: "aborted"; readonly text: string }
	| { readonly kind: "failed"; readonly failure: SeatFailure; readonly text: string };

export type OarSeatSession = {
	sessionId(): string;
	lastEventAt(): Millis;
	prompt(text: string): Promise<OarTurnOutcome>;
	abort(): Promise<void>;
	reopen(): Promise<Result<null, string>>;
	dispose(): Promise<void>;
};

export type OarOpenOptions = {
	readonly harness: OarHarnessSpec;
	readonly cwd: string;
	readonly mcp: McpRegistration;
	readonly resume?: string | null;
	readonly registry?: RuntimeRegistry;
	readonly now?: () => Millis;
	readonly onEvent?: (event: Event) => void;
};

export function buildOarSessionOptions(cwd: string, mcp: McpRegistration, resume: string | null | undefined): SessionOptions {
	return {
		cwd,
		mcpServers: [{ name: mcp.name, type: "http", url: mcp.url }],
		...(resume !== undefined && resume !== null ? { resume } : {}),
	};
}

export function mapOarFailure(turn: FailedTurn, exitCode: number | null, now: Millis): SeatFailure {
	switch (turn.failure) {
		case "quota": {
			const resetAt = turn.resetsAt === undefined ? Number.NaN : Date.parse(turn.resetsAt);
			return { kind: "rate_limit", resetAt: resetAt > now ? resetAt : null };
		}
		case "rate_limited":
			return { kind: "rate_limit", resetAt: null };
		case "auth":
		case "billing":
		case "model_unavailable":
		case "model_refused":
		case "input_too_large":
		case "invalid_request":
		case "output_schema":
			return { kind: "provider_refusal", message: `${turn.failure}: ${turn.reason}` };
		case "overloaded":
		case "provider":
		case "limit_reached":
		case "unknown":
			return { kind: "transient_error", message: `${turn.failure}: ${turn.reason}` };
		case "runtime_exited":
			return { kind: "process_exited", code: exitCode, signal: null };
	}
}

async function openRawSession(
	registry: RuntimeRegistry,
	runtimeId: string,
	cwd: string,
	mcp: McpRegistration,
	resume: string | null | undefined,
): Promise<Result<Session, string>> {
	const found = registry.get(runtimeId);
	if (found === undefined) {
		return {
			ok: false,
			error: `Unknown OAR runtime "${runtimeId}"; available: ${registry
				.list()
				.map((r) => r.id)
				.join(", ")}`,
		};
	}
	const runtime = found.execution === "process" ? found.withPlacement("isolated") : found;
	const snapshot = runtime.installation === undefined ? null : await runtime.installation();
	if (snapshot === null || snapshot.kind !== "available") {
		const detail = snapshot === null ? "no installation probe" : snapshot.kind === "not_found" ? "not installed" : snapshot.reason;
		return { ok: false, error: `OAR runtime "${runtimeId}" is unavailable: ${detail}` };
	}
	const installation: AvailableInstallation = snapshot;
	try {
		const session = await runtime.session(installation, buildOarSessionOptions(cwd, mcp, resume));
		return { ok: true, value: session };
	} catch (error) {
		if (error instanceof UnsupportedOptionError) return { ok: false, error: `OAR refused option ${error.option}: ${error.message}` };
		if (error instanceof SessionNotFoundError) return { ok: false, error: `OAR session ${error.sessionId} not found` };
		if (error instanceof RuntimeFailureError) return { ok: false, error: `OAR runtime failure (${error.failure}): ${error.reason}` };
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

export async function openOarSeatSession(options: OarOpenOptions): Promise<Result<OarSeatSession, string>> {
	const registry = options.registry ?? defaultRuntimes;
	const now = options.now ?? Date.now;
	const opened = await openRawSession(registry, options.harness.runtime, options.cwd, options.mcp, options.resume);
	if (!opened.ok) return opened;
	let session = opened.value;
	let lastEventAt = now();
	let exitCode: number | null = null;

	const subscribe = (target: Session) =>
		target.events(
			(event) => {
				lastEventAt = event.receivedAt;
				if (event.kind === "exited") exitCode = event.code;
				options.onEvent?.(event);
			},
			{ cursor: { sessionId: target.id, afterSeq: -1 } },
		);

	let unwatch = subscribe(session);
	const release = async (): Promise<void> => {
		await session.dispose();
		unwatch();
	};

	const toTurnOutcome = (outcome: TurnOutcome, text: string): OarTurnOutcome => {
		switch (outcome.kind) {
			case "completed":
				return { kind: "completed", text };
			case "aborted":
				return { kind: "aborted", text };
			case "failed":
				return { kind: "failed", failure: mapOarFailure(outcome, exitCode, now()), text };
		}
	};

	return {
		ok: true,
		value: {
			sessionId: () => session.id,
			lastEventAt: () => lastEventAt,
			async prompt(text) {
				const run = await promptAndWait(session, text);
				switch (run.kind) {
					case "ended":
					case "interrupted":
						return toTurnOutcome(run.outcome, run.text);
					case "handled":
						return { kind: "failed", failure: { kind: "transient_error", message: "runtime handled input without turn" }, text: "" };
					case "rejected":
						return { kind: "failed", failure: { kind: "transient_error", message: `${run.code}: ${run.reason}` }, text: "" };
				}
			},
			async abort() {
				await session.abort();
			},
			async reopen() {
				const prevId = session.id;
				await release();
				const reopened = await openRawSession(registry, options.harness.runtime, options.cwd, options.mcp, prevId);
				if (!reopened.ok) return reopened;
				session = reopened.value;
				exitCode = null;
				unwatch = subscribe(session);
				return { ok: true, value: null };
			},
			dispose: release,
		},
	};
}
