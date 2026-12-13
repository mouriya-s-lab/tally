import {
	type AvailableInstallation,
	type ContextUsage,
	defaultRuntimes,
	type Event,
	type FailedTurn,
	type FailureClass,
	promptAndWait,
	type RejectionCode,
	RuntimeFailureError,
	type RuntimeRegistry,
	type Session,
	SessionNotFoundError,
	type SessionOptions,
	type TurnOutcome,
	UnsupportedOptionError,
} from "@botiverse/oar";
import type { HarnessSpec, HubHarnessSpec } from "../domain/harness.ts";
import type { Millis, Result } from "../domain/model.ts";
import type { SeatFailure } from "../domain/recovery.ts";
import type { SeatStop } from "../domain/seat-stop.ts";
import type { DispatchMcpEntry } from "./mcp-server.ts";

export type OarRuntimeSpec = Pick<Extract<HarnessSpec, { kind: "oar" }>, "runtime" | "model" | "effort">;
export type OarFailure = { readonly failureClass: FailureClass; readonly reason: string; readonly failure: SeatFailure };
export type OarOpenError =
	| { readonly kind: "unknownRuntime"; readonly runtime: string; readonly known: readonly string[] }
	| { readonly kind: "unavailable"; readonly runtime: string; readonly detail: string }
	| { readonly kind: "refusedOption"; readonly option: string; readonly message: string }
	| { readonly kind: "runtimeFailure"; readonly failure: OarFailure }
	| { readonly kind: "sessionNotFound"; readonly sessionId: string }
	| { readonly kind: "openFailed"; readonly message: string };
export type OarTurnReport =
	| { readonly kind: "completed"; readonly text: string }
	| { readonly kind: "aborted"; readonly text: string }
	| { readonly kind: "failed"; readonly failure: OarFailure; readonly text: string }
	| { readonly kind: "rejected"; readonly code: RejectionCode | "input_handled"; readonly reason: string };
export type OarToolCall =
	| { readonly state: "running"; readonly callId: string; readonly tool: string; readonly startedAt: Millis }
	| {
			readonly state: "ended";
			readonly callId: string;
			readonly tool: string;
			readonly startedAt: Millis;
			readonly endedAt: Millis;
			readonly result: "ok" | "failed" | null;
	  };
export type OarTelemetry = {
	readonly runtime: string;
	readonly sessionId: string;
	readonly status: "idle" | "running";
	readonly lastEventAt: Millis | null;
	readonly context: ContextUsage | null;
	readonly tools: readonly OarToolCall[];
	readonly exit: { readonly code: number | null } | null;
};
export type OarControl = {
	sessionId(): string;
	telemetry(): OarTelemetry;
	interrupt(): Promise<Result<null, { readonly code: RejectionCode; readonly reason: string }>>;
	reopen(): Promise<Result<null, OarOpenError>>;
	dispose(): Promise<void>;
};
export type OarHubRunner = OarControl & { wake(prompt: string): Promise<OarTurnReport> };
export type OarSeatOutcome =
	| { readonly kind: "released"; readonly reminders: number }
	| { readonly kind: "abandoned"; readonly reason: string; readonly reminders: number }
	| { readonly kind: "failed"; readonly failure: OarFailure; readonly reminders: number }
	| { readonly kind: "interrupted"; readonly reminders: number }
	| { readonly kind: "rejected"; readonly code: RejectionCode | "input_handled"; readonly reason: string; readonly reminders: number };
export type OarSeatRunner = OarControl & { run(): Promise<OarSeatOutcome>; resumeWith(prompt: string): Promise<OarSeatOutcome> };
type OarOpen = {
	readonly registry?: RuntimeRegistry;
	readonly cwd: string;
	readonly mcp: DispatchMcpEntry;
	readonly resume?: string;
	readonly observe?: (event: Event) => void;
	readonly now?: () => Millis;
};
export type OarHubOptions = OarOpen & { readonly harness: Extract<HubHarnessSpec, { kind: "oar" }> };
export type OarSeatOptions = OarOpen & {
	readonly harness: Extract<HarnessSpec, { kind: "oar" }>;
	readonly brief: string;
	readonly stop: (reminders: number) => SeatStop;
};
type Conversation = OarControl & { prompt(text: string): Promise<OarTurnReport> };

export function seatFailureOf(turn: FailedTurn, exitCode: number | null, now: Millis): SeatFailure {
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

export function oarSessionOptions(spec: OarRuntimeSpec, cwd: string, mcp: DispatchMcpEntry, resume: string | undefined): SessionOptions {
	return {
		cwd,
		mcpServers: [{ name: mcp.name, type: "http", url: mcp.url }],
		...(resume === undefined ? {} : { resume }),
		...(spec.model === undefined ? {} : { model: spec.model }),
		...(spec.effort === undefined ? {} : { effort: spec.effort }),
	};
}

async function openSession(
	registry: RuntimeRegistry,
	spec: OarRuntimeSpec,
	options: OarOpen,
	resume: string | undefined,
	now: Millis,
): Promise<Result<Session, OarOpenError>> {
	const found = registry.get(spec.runtime);
	if (found === undefined)
		return { ok: false, error: { kind: "unknownRuntime", runtime: spec.runtime, known: registry.list().map((runtime) => runtime.id) } };
	const runtime = found.execution === "process" ? found.withPlacement("isolated") : found;
	const snapshot = runtime.installation === undefined ? null : await runtime.installation();
	if (snapshot === null || snapshot.kind !== "available") {
		const detail =
			snapshot === null ? "the runtime has no installation probe" : snapshot.kind === "not_found" ? "not installed" : snapshot.reason;
		return { ok: false, error: { kind: "unavailable", runtime: spec.runtime, detail } };
	}
	const installation: AvailableInstallation = snapshot;
	try {
		return { ok: true, value: await runtime.session(installation, oarSessionOptions(spec, options.cwd, options.mcp, resume)) };
	} catch (error) {
		if (error instanceof UnsupportedOptionError)
			return { ok: false, error: { kind: "refusedOption", option: error.option, message: error.message } };
		if (error instanceof SessionNotFoundError) return { ok: false, error: { kind: "sessionNotFound", sessionId: error.sessionId } };
		if (error instanceof RuntimeFailureError) {
			const turn: FailedTurn = { kind: "failed", failure: error.failure, reason: error.reason };
			return {
				ok: false,
				error: {
					kind: "runtimeFailure",
					failure: { failureClass: error.failure, reason: error.reason, failure: seatFailureOf(turn, null, now) },
				},
			};
		}
		return { ok: false, error: { kind: "openFailed", message: error instanceof Error ? error.message : String(error) } };
	}
}

async function converse(spec: OarRuntimeSpec, options: OarOpen): Promise<Result<Conversation, OarOpenError>> {
	const registry = options.registry ?? defaultRuntimes;
	const now = options.now ?? Date.now;
	const first = await openSession(registry, spec, options, options.resume, now());
	if (!first.ok) return first;
	let session = first.value;
	const tools = new Map<string, OarToolCall>();
	let exit: { readonly code: number | null } | null = null;
	const watch = (target: Session) =>
		target.events(
			(event) => {
				switch (event.kind) {
					case "tool_call_started":
						tools.set(`${event.sessionId}/${event.agentPath.join("/")}/${event.callId}`, {
							state: "running",
							callId: event.callId,
							tool: event.tool,
							startedAt: event.receivedAt,
						});
						break;
					case "tool_call_ended": {
						const key = `${event.sessionId}/${event.agentPath.join("/")}/${event.callId}`;
						const started = tools.get(key);
						tools.set(key, {
							state: "ended",
							callId: event.callId,
							tool: started?.tool ?? "",
							startedAt: started?.startedAt ?? event.receivedAt,
							endedAt: event.receivedAt,
							result: event.result ?? null,
						});
						break;
					}
					case "exited":
						exit = { code: event.code };
						break;
				}
				options.observe?.(event);
			},
			{ cursor: { sessionId: target.id, afterSeq: -1 } },
		);
	let unwatch = watch(session);
	const release = async (): Promise<void> => {
		await session.dispose();
		unwatch();
	};
	return {
		ok: true,
		value: {
			sessionId: () => session.id,
			telemetry: () => ({
				runtime: spec.runtime,
				sessionId: session.id,
				status: session.status().value.kind,
				lastEventAt: session.records().at(-1)?.receivedAt ?? null,
				context: session.contextUsage().value,
				tools: [...tools.values()],
				exit,
			}),
			async prompt(text) {
				const run = await promptAndWait(session, text);
				const report = (outcome: TurnOutcome, said: string): OarTurnReport => {
					switch (outcome.kind) {
						case "completed":
							return { kind: "completed", text: said };
						case "aborted":
							return { kind: "aborted", text: said };
						case "failed":
							return {
								kind: "failed",
								text: said,
								failure: {
									failureClass: outcome.failure,
									reason: outcome.reason,
									failure: seatFailureOf(outcome, exit?.code ?? null, now()),
								},
							};
					}
				};
				switch (run.kind) {
					case "handled":
						return { kind: "rejected", code: "input_handled", reason: "the runtime handled the input without a model turn" };
					case "rejected":
						return { kind: "rejected", code: run.code, reason: run.reason };
					case "ended":
					case "interrupted":
						return report(run.outcome, run.text);
				}
			},
			async interrupt() {
				const outcome = await session.abort();
				return outcome.kind === "accepted"
					? { ok: true, value: null }
					: { ok: false, error: { code: outcome.code, reason: outcome.reason } };
			},
			async reopen() {
				const previous = session.id;
				await release();
				const reopened = await openSession(registry, spec, options, previous, now());
				if (!reopened.ok) return reopened;
				session = reopened.value;
				exit = null;
				unwatch = watch(session);
				return { ok: true, value: null };
			},
			dispose: release,
		},
	};
}

export async function openOarHub(options: OarHubOptions): Promise<Result<OarHubRunner, OarOpenError>> {
	const opened = await converse(options.harness, options);
	if (!opened.ok) return opened;
	const { prompt, ...control } = opened.value;
	return { ok: true, value: { ...control, wake: prompt } };
}

export async function openOarSeat(options: OarSeatOptions): Promise<Result<OarSeatRunner, OarOpenError>> {
	const opened = await converse(options.harness, options);
	if (!opened.ok) return opened;
	const { prompt, ...control } = opened.value;
	let reminders = 0;
	const settle = async (report: OarTurnReport): Promise<OarSeatOutcome> => {
		const stop = options.stop(reminders);
		if (stop.kind === "release") return { kind: "released", reminders };
		switch (report.kind) {
			case "failed":
				return { kind: "failed", failure: report.failure, reminders };
			case "aborted":
				return { kind: "interrupted", reminders };
			case "rejected":
				return { kind: "rejected", code: report.code, reason: report.reason, reminders };
			case "completed":
				if (stop.kind === "abandon") return { kind: "abandoned", reason: stop.reason, reminders };
				reminders += 1;
				return settle(await prompt(stop.text));
		}
	};
	return {
		ok: true,
		value: {
			...control,
			run: async () => settle(await prompt(options.brief)),
			resumeWith: async (text) => settle(await prompt(text)),
		},
	};
}
