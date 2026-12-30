import {
	type AvailableInstallation,
	type FailedTurn,
	promptAndWait,
	ResumeCwdError,
	type Runtime,
	RuntimeFailureError,
	type Session,
	SessionNotFoundError,
	type SessionOptions,
	UnsupportedOptionError,
} from "@botiverse/oar";
import type { SeatFailure } from "../domain/recovery.ts";
import type { Millis, Result } from "../domain/types.ts";
import type { HarnessContext, HarnessOpenError, HarnessSession } from "../harness/strategy.ts";
import type { McpRegistration } from "./mcp-server.ts";

export type OarSessionAccess = {
	readonly env: Readonly<Record<string, string>>;
	readonly launchArgs?: readonly string[];
	readonly model?: string;
	readonly effort?: string;
};

export type OarAccess = {
	open(): Promise<Result<OarSessionAccess, string>>;
	close(): Promise<Result<null, string>>;
};

export type OarConnection = {
	readonly name: string;
	readonly runtime: Runtime;
	readonly installationEnv: Readonly<Record<string, string>>;
	readonly access: OarAccess;
};

type RawOpenError = Pick<HarnessOpenError, "kind" | "error">;

export function buildOarSessionOptions(
	cwd: string,
	mcp: McpRegistration,
	access: OarSessionAccess,
	resume: string | null | undefined,
): SessionOptions {
	return {
		cwd,
		...access,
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
	{ name, runtime: found, installationEnv, access }: OarConnection,
	cwd: string,
	mcp: McpRegistration,
	resume: string | null,
): Promise<Result<Session, RawOpenError>> {
	const failed = (error: string): Result<Session, RawOpenError> => ({ ok: false, error: { kind: "failed", error } });
	const gone = (error: string): Result<Session, RawOpenError> => ({ ok: false, error: { kind: "session_gone", error } });
	const runtime = found.execution === "process" ? found.withPlacement("isolated") : found;
	const snapshot = runtime.installation === undefined ? null : await runtime.installation({ env: installationEnv });
	if (snapshot === null || snapshot.kind !== "available") {
		const detail = snapshot === null ? "no installation probe" : snapshot.kind === "not_found" ? "not installed" : snapshot.reason;
		return failed(`${name} is unavailable: ${detail}`);
	}
	const installation: AvailableInstallation = snapshot;
	try {
		const opened = await access.open();
		if (!opened.ok) return failed(opened.error);
		return { ok: true, value: await runtime.session(installation, buildOarSessionOptions(cwd, mcp, opened.value, resume)) };
	} catch (error) {
		if (error instanceof SessionNotFoundError) return gone(`${name} session ${error.sessionId} not found`);
		if (error instanceof ResumeCwdError) return gone(error.message);
		if (error instanceof UnsupportedOptionError) return failed(`${name} refused option ${error.option}: ${error.message}`);
		if (error instanceof RuntimeFailureError) return failed(`${name} failed to open (${error.failure}): ${error.reason}`);
		return failed(error instanceof Error ? error.message : String(error));
	}
}

function openError({ kind, error }: RawOpenError, stopFailure: string | null): HarnessOpenError {
	switch (kind) {
		case "session_gone":
			return { kind, error, stopFailure };
		case "failed":
			return { kind, error: stopFailure === null ? error : `${error}; ${stopFailure}` };
	}
}

export async function openOarSession(
	context: HarnessContext,
	connection: OarConnection,
): Promise<Result<HarnessSession, HarnessOpenError>> {
	const server = await context.mcp();
	const mcp = server.register(context.role, context.handlers);
	const opened = await openRawSession(connection, context.cwd, mcp, context.resume);
	if (!opened.ok) {
		server.unregister(mcp.id);
		const closed = await connection.access.close();
		return { ok: false, error: openError(opened.error, closed.ok ? null : closed.error) };
	}
	let session = opened.value;
	let lastEventAt = context.now();
	let exitCode: number | null = null;
	const activeTools = new Set<string>();

	const subscribe = (target: Session) =>
		target.events(
			(event) => {
				lastEventAt = event.receivedAt;
				switch (event.kind) {
					case "tool_call_started":
						activeTools.add(event.callId);
						break;
					case "tool_call_ended":
						activeTools.delete(event.callId);
						break;
					case "exited":
						exitCode = event.code;
						activeTools.clear();
						break;
					case "turn_ended":
						activeTools.clear();
						break;
				}
			},
			{ cursor: { sessionId: target.id, afterSeq: -1 } },
		);

	let unwatch = subscribe(session);
	const release = async (): Promise<Result<null, string>> => {
		try {
			await session.dispose();
			return { ok: true, value: null };
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			return { ok: false, error: `${connection.name} session ${session.id} could not be stopped: ${detail}` };
		} finally {
			unwatch();
		}
	};

	return {
		ok: true,
		value: {
			pid: () => null,
			sessionId: () => session.id,
			lastEventAt: () => lastEventAt,
			activeTools: () => activeTools.size,
			async prompt(text) {
				const run = await promptAndWait(session, text);
				switch (run.kind) {
					case "ended":
					case "interrupted":
						return run.outcome.kind === "failed" ? mapOarFailure(run.outcome, exitCode, context.now()) : null;
					case "handled":
						return { kind: "transient_error", message: "runtime handled input without turn" };
					case "rejected":
						return { kind: "transient_error", message: `${run.code}: ${run.reason}` };
				}
			},
			async abort() {
				await session.abort();
			},
			async reopen() {
				const previous = session.id;
				activeTools.clear();
				const released = await release();
				if (!released.ok) return released;
				const reopened = await openRawSession(connection, context.cwd, mcp, previous);
				if (!reopened.ok) return { ok: false, error: reopened.error.error };
				session = reopened.value;
				exitCode = null;
				unwatch = subscribe(session);
				return { ok: true, value: null };
			},
			async dispose() {
				const released = await release();
				server.unregister(mcp.id);
				const closed = await connection.access.close();
				const failures = [released, closed].flatMap((result) => (result.ok ? [] : [result.error]));
				return failures.length === 0 ? { ok: true, value: null } : { ok: false, error: failures.join("; ") };
			},
		},
	};
}
