import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RuntimeRegistry } from "@botiverse/oar";
import { z } from "@oh-my-pi/omptype/zod";
import type { HarnessSpec } from "../domain/harness.ts";
import type { Caller, PortInput, Result, SeatBinding } from "../domain/model.ts";
import {
	DEFAULT_RECOVERY_POLICY,
	planSeatStep,
	type RecoveryPolicy,
	type SeatAttempts,
	type SeatFailure,
	type SeatPlan,
} from "../domain/recovery.ts";
import { describeRouteError, type SeatRoute, type SeatRouting } from "../domain/routing.ts";
import type { SeatStop } from "../domain/seat-stop.ts";
import { ASKING } from "../domain/workflow.ts";
import type { ControllerOutput, RuntimeError } from "../runtime/controller.ts";
import type { AskHandle, BrokerAskView } from "./ask-broker.ts";
import type { HostPort, SeatEnd, SeatHandle, SeatLaunch, SeatMonitor, SeatTelemetry } from "./contracts.ts";
import { modelFailure, pause } from "./failures.ts";
import type { DispatchMcpServer, McpRegistration, ToolReply } from "./mcp-server.ts";
import { type OarOpenError, type OarSeatOutcome, type OarSeatRunner, openOarSeat } from "./oar-host.ts";
import type { SeatStatus } from "./omp-jsonl.ts";
import { launchRoute, seatBase } from "./seat-launch.ts";
import type { TernOmpHost } from "./tern-omp-host.ts";
import { oarSessionPointer, type PreparedWorkspace, type SeatWorkspacePort } from "./worktrees.ts";

export type AgentProfiles = (cwd: string, name: string) => Promise<Result<string, string>>;
export type AskSink = (handle: AskHandle, current: () => BrokerAskView | null) => void;
export type SeatRouterOptions = {
	readonly dataDir: string;
	readonly routing: SeatRouting;
	readonly inproc: (HostPort & SeatMonitor) | null;
	readonly tern: TernOmpHost;
	readonly oarRegistry?: RuntimeRegistry;
	readonly mcp: () => Promise<DispatchMcpServer>;
	readonly asks: AskSink;
	readonly askPending: (ticketId: string) => string | null;
	readonly guardians: boolean;
	readonly extension: string;
	readonly workspaces: SeatWorkspacePort;
	readonly profiles: AgentProfiles;
	readonly execute: (caller: Caller, input: PortInput) => Promise<Result<ControllerOutput, RuntimeError>>;
	readonly ticketRevision: (ticketId: string) => number | null;
	readonly stopping: (seat: SeatBinding, handedOff: boolean, reminders: number) => SeatStop;
	readonly onExit: (seat: SeatBinding, end: SeatEnd) => void;
	readonly onSeatError: (ticketId: string, message: string) => void;
	readonly pollMs?: number;
	readonly sessionWaitMs?: number;
	readonly recovery?: RecoveryPolicy;
	readonly now?: () => number;
};
export type SeatRouter = HostPort & SeatMonitor & { routed(ticketId: string, role: string): SeatRoute | null };

type RoutedSeat = {
	readonly id: string;
	readonly input: SeatLaunch;
	readonly route: SeatRoute;
	readonly binding: SeatBinding;
	readonly workspace: PreparedWorkspace;
	readonly abort: AbortController;
	readonly startedAt: number;
	lastEventAt: number | null;
	pendingJobs: number;
	contextTokens: number | null;
	sessionFile: string | null;
	sessionId: string | null;
	handedOff: boolean;
	asked: boolean;
	done: Promise<void>;
};

const PACKAGE_AGENTS = fileURLToPath(new URL("../../agents/", import.meta.url));
const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
const headerIdSchema = z.object({ type: z.literal("session"), id: z.string().min(1) });
const HEADER_SCAN_LIMIT = 64;
export const EXTERNAL_SEAT_NOTE =
	"This seat runs outside the coordinator process, so `read dispatch://seat` is unavailable here: call the `dispatch_seat` tool for your bound seat context and ticket snapshot, and hand off with the `dispatch_submit`, `dispatch_verdict` or `dispatch_escalate` tool your seat lists (a runtime may show them with an MCP server prefix).";

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function packageAgentProfiles(): AgentProfiles {
	return async (cwd, name) => {
		for (const directory of [join(cwd, ".omp", "agents"), PACKAGE_AGENTS]) {
			const text = await readFile(join(directory, `${name}.md`), "utf8").catch(() => null);
			if (text !== null) return { ok: true, value: text.replace(FRONTMATTER, "").trim() };
		}
		return { ok: false, error: `Configured seat agent is unavailable: ${name}` };
	};
}

export function describeOarOpenError(error: OarOpenError): string {
	switch (error.kind) {
		case "unknownRuntime":
			return `OAR runtime ${error.runtime} is unknown; known runtimes: ${error.known.join(", ")}`;
		case "unavailable":
			return `OAR runtime ${error.runtime} is unavailable: ${error.detail}`;
		case "refusedOption":
			return `the OAR runtime refused option ${error.option}: ${error.message}`;
		case "runtimeFailure":
			return `the OAR runtime failed (${error.failure.failureClass}): ${error.failure.reason}`;
		case "sessionNotFound":
			return `OAR session ${error.sessionId} was not found`;
		case "openFailed":
			return error.message;
	}
}

export function seatPrompt(input: SeatLaunch): string {
	const brief = `${input.prompt}\n\n${EXTERNAL_SEAT_NOTE}`;
	return input.resume === null ? brief : `${input.resume}\n\n${brief}`;
}

export function ternFailure(status: SeatStatus, quietMs: number | null, stallSeconds: number): SeatFailure | null | "running" {
	switch (status.kind) {
		case "working":
		case "waiting_async":
		case "asking":
			return "running";
		case "idle":
			return (quietMs ?? 0) >= stallSeconds * 1_000 ? null : "running";
		case "done":
		case "idle_aborted":
			return null;
		case "error":
			return status.error.kind === "provider_refusal"
				? { kind: "provider_refusal", message: status.error.message }
				: modelFailure({ errorMessage: status.error.message });
		case "stalled":
			return status.pendingJobs.length > 0 ? "running" : { kind: "stalled_process", stalledSeconds: status.stalledSeconds };
		case "exited":
			return { kind: "process_exited", code: status.code, signal: null };
		case "gone":
			return { kind: "process_exited", code: null, signal: null };
		case "broker_down":
			return { kind: "broker_down", message: status.error };
	}
}

export async function sessionIdOf(file: string): Promise<string | null> {
	const text = await readFile(file, "utf8").catch(() => "");
	let start = 0;
	let seen = 0;
	while (start < text.length && seen < HEADER_SCAN_LIMIT) {
		const end = text.indexOf("\n", start);
		const line = (end === -1 ? text.slice(start) : text.slice(start, end)).trim();
		start = end === -1 ? text.length : end + 1;
		if (!line) continue;
		seen += 1;
		let json: unknown;
		try {
			json = JSON.parse(line);
		} catch {
			return null;
		}
		const header = headerIdSchema.safeParse(json);
		if (header.success) return header.data.id;
		const type = typeof json === "object" && json !== null && !Array.isArray(json) ? (json as Record<string, unknown>).type : null;
		if (type === "message" || type === "custom" || type === "custom_message") return null;
	}
	return null;
}

export function createSeatRouter(options: SeatRouterOptions): SeatRouter {
	const seats = new Map<string, RoutedSeat>();
	const routes = new Map<string, SeatRoute>();
	const seatedRevisions = new Set<string>();
	const pollMs = options.pollMs ?? 2_000;
	const sessionWaitMs = options.sessionWaitMs ?? 30_000;
	const now = options.now ?? Date.now;
	const recovery = options.recovery ?? DEFAULT_RECOVERY_POLICY;
	let disposed = false;
	let mcpServer: Promise<DispatchMcpServer> | null = null;
	const mcp = () => {
		mcpServer ??= options.mcp();
		return mcpServer;
	};
	const unavailable = (message: string): { ok: false; error: { kind: "unavailable"; message: string } } => ({
		ok: false,
		error: { kind: "unavailable", message },
	});
	const promptFile = async (seat: { readonly input: SeatLaunch; readonly id: string }, name: string, text: string) => {
		const directory = join(options.dataDir, "prompts", seat.input.agendaId);
		await mkdir(directory, { recursive: true, mode: 0o700 });
		const file = join(directory, `${seat.id}-${name}.md`);
		await writeFile(file, text, { mode: 0o600 });
		return file;
	};
	const reply = (result: Result<ControllerOutput, RuntimeError>): ToolReply =>
		result.ok ? { ok: true, value: JSON.stringify(result.value) } : { ok: false, error: JSON.stringify(result.error) };
	const register = async (seat: RoutedSeat, caller: () => Promise<Result<Extract<Caller, { kind: "seat" }>, string>>) => {
		const server = await mcp();
		return server.register({
			kind: seat.input.seat,
			seat: seat.binding,
			tools: {
				seat: async () => ({
					ok: true,
					value: JSON.stringify({ ...seat.binding, seat: seat.input.seat, brief: seat.input.prompt, ticket: seat.input.ticket }),
				}),
				execute: async (operation) => {
					if (seat.handedOff) return { ok: false, error: JSON.stringify({ kind: "seat", reason: "handedOff" }) };
					const identity = await caller();
					if (!identity.ok)
						return { ok: false, error: JSON.stringify({ kind: "seat", reason: "identityPending", message: identity.error }) };
					const result = await options.execute(identity.value, operation);
					if (result.ok) {
						seat.handedOff = true;
						seat.asked = seat.input.seat === "work" && "ticket" in result.value && result.value.ticket.state === ASKING;
					}
					return reply(result);
				},
			},
		});
	};
	const conclude = async (seat: RoutedSeat, end: SeatEnd, stop: () => Promise<string | null>, registration: McpRegistration) => {
		let cleanup = await stop();
		(await mcp()).unregister(registration.id);
		if (seat.input.seat === "judge") {
			const released = await options.workspaces.release(seat.workspace);
			if (!released.ok) cleanup ??= released.error;
		}
		seats.delete(seat.id);
		options.onExit(seat.binding, end.kind === "handedOff" ? { kind: "handedOff", cleanupError: end.cleanupError ?? cleanup } : end);
	};
	const active = (ticketId: string, role: string): boolean =>
		(options.inproc?.active(ticketId, role) ?? false) ||
		[...seats.values()].some((seat) => seat.input.ticketId === ticketId && seat.input.role === role);
	const superseded = (seat: RoutedSeat): boolean => {
		if (seat.handedOff) return false;
		const revision = options.ticketRevision(seat.input.ticketId);
		return revision !== null && revision !== seat.input.revision;
	};
	const settled = (seat: RoutedSeat, plan: SeatPlan): SeatEnd | null => {
		switch (plan.step.kind) {
			case "release":
				return seat.handedOff ? { kind: "handedOff", cleanupError: null } : { kind: "abandoned", reason: null };
			case "isolate":
				return { kind: "providerRefusal", reason: plan.step.reason };
			case "escalate":
				return { kind: "abandoned", reason: plan.step.reason };
			case "recover":
				return null;
		}
	};

	const launchTern = async (seat: RoutedSeat): Promise<Result<SeatHandle, string>> => {
		const { input, route } = seat;
		const profile = await options.profiles(input.cwd, route.agent);
		if (!profile.ok) return profile;
		const prior = seat.workspace.prior;
		const brief = await promptFile(seat, "brief", seatPrompt(input));
		const profileFile = await promptFile(seat, "profile", profile.value);
		const sessionDir = join(options.dataDir, "sessions", input.agendaId);
		await mkdir(sessionDir, { recursive: true, mode: 0o700 });
		let block: string | null = null;
		const registration = await register(seat, async () => {
			let file = seat.sessionFile;
			if (file === null && block !== null) {
				const pane = await options.tern.inspect(block);
				file = pane.ok ? (pane.value?.sessionFile ?? null) : null;
			}
			if (file === null) return { ok: false, error: "the seat session file is not known yet" };
			seat.sessionFile = file;
			seat.sessionId ??= await sessionIdOf(file);
			return {
				ok: true,
				value: {
					kind: "seat",
					agentId: seat.id,
					sessionId: seat.sessionId ?? file,
					sessionFile: file,
					...seat.binding,
				},
			};
		});
		const started = await options.tern.start({
			name: `dispatch-${input.ticketId}-${input.role}`,
			cwd: seat.workspace.path,
			promptFile: brief,
			source: { seat: seat.binding, seatKind: input.seat, guardians: options.guardians },
			onAsk: (handle) =>
				options.asks(handle, () => (block === null ? null : (options.tern.broker(block)?.get(handle.ask.record.id) ?? null))),
			ompArgs: [
				"--approval-mode",
				"yolo",
				"--session-dir",
				sessionDir,
				"--agent-name",
				route.agent,
				"--append-system-prompt",
				profileFile,
				...(route.model ? ["--model", route.model] : []),
				...(route.effort ? ["--thinking", route.effort] : []),
				...(prior?.kind === "omp" ? ["--fork", prior.file] : []),
			],
			extensions: [options.extension],
			mcpServerUrl: registration.url,
			profile: { profile: route.profile.profile, seat: input.seat },
		});
		if (!started.ok) {
			(await mcp()).unregister(registration.id);
			return { ok: false, error: `tern could not start the seat: ${JSON.stringify(started.error)}` };
		}
		block = started.value.block;
		const deadline = now() + sessionWaitMs;
		while (seat.sessionFile === null && now() < deadline) {
			const pane = await options.tern.inspect(block);
			if (pane.ok && pane.value?.sessionFile) seat.sessionFile = pane.value.sessionFile;
			else await Bun.sleep(Math.min(pollMs, 250));
		}
		if (seat.sessionFile === null) {
			await options.tern.stop(block, { killSession: true, force: true });
			(await mcp()).unregister(registration.id);
			return { ok: false, error: `the omp seat in Tern block ${block} reported no session file within ${sessionWaitMs}ms` };
		}
		const sessionFile = seat.sessionFile;
		seat.sessionId = (await sessionIdOf(sessionFile)) ?? started.value.sessionId;
		const stop = async (): Promise<string | null> => {
			if (block === null) return null;
			const stopped = await options.tern.stop(block, { killSession: true, force: true });
			return stopped.ok ? null : `tern stop failed: ${JSON.stringify(stopped.error)}`;
		};
		const supervise = async (): Promise<void> => {
			let attempts: SeatAttempts = {};
			const signal = seat.abort.signal;
			for (;;) {
				await pause(pollMs, signal);
				if (signal.aborted) return conclude(seat, { kind: "abandoned", reason: "the seat host shut down" }, stop, registration);
				if (seat.asked) return conclude(seat, { kind: "handedOff", cleanupError: null }, stop, registration);
				if (superseded(seat)) return conclude(seat, { kind: "abandoned", reason: null }, stop, registration);
				const current: string = block ?? "";
				const report = await options.tern.status(current, { stallSeconds: route.cachePolicy.stallSeconds, now: now() });
				if (!report.ok) {
					if (report.error.kind === "unknownSeat")
						return conclude(seat, { kind: "abandoned", reason: "the Tern seat disappeared" }, stop, registration);
					options.onSeatError(input.ticketId, `tern status failed: ${JSON.stringify(report.error)}`);
					continue;
				}
				seat.lastEventAt = report.value.observation.lastEventAt ?? seat.lastEventAt;
				seat.pendingJobs = report.value.observation.pendingJobs.length;
				if (report.value.sessionFile) seat.sessionFile = report.value.sessionFile;
				const failure = ternFailure(report.value.status, report.value.pane?.quietMs ?? null, route.cachePolicy.stallSeconds);
				if (failure === "running") continue;
				if (seat.handedOff && failure === null) return conclude(seat, { kind: "handedOff", cleanupError: null }, stop, registration);
				const plan = planSeatStep(
					options.stopping(seat.binding, seat.handedOff, attempts.no_handoff ?? 0),
					failure,
					attempts,
					now(),
					recovery,
				);
				attempts = plan.attempts;
				const end = settled(seat, plan);
				if (end) return conclude(seat, end, stop, registration);
				if (plan.step.kind !== "recover") continue;
				const { decision, prompt } = plan.step;
				if (decision.kind === "backoff_retry") await pause(decision.delaySeconds * 1_000, signal);
				if (signal.aborted) continue;
				switch (decision.kind) {
					case "interrupt_subprocess": {
						const interrupted = await options.tern.interruptSubprocess(current);
						if (!interrupted.ok) {
							if (interrupted.error.kind === "interruptRefused" && interrupted.error.reason === "omp_foreground" && seat.pendingJobs > 0) {
								attempts = { ...attempts, stalled_process: 0 };
								break;
							}
							options.onSeatError(input.ticketId, `subprocess interrupt failed: ${JSON.stringify(interrupted.error)}`);
						}
						break;
					}
					case "restore_session": {
						if (seat.sessionFile === null)
							return conclude(
								seat,
								{ kind: "abandoned", reason: "the seat cannot be restored without a session file" },
								stop,
								registration,
							);
						const restored = await options.tern.restoreSession(seat.workspace.path, seat.sessionFile);
						if (!restored.ok)
							return conclude(
								seat,
								{ kind: "abandoned", reason: `session restore failed: ${JSON.stringify(restored.error)}` },
								stop,
								registration,
							);
						block = restored.value.block;
						break;
					}
					case "backoff_retry":
					case "steer": {
						const file = await promptFile(seat, `recover-${Object.values(attempts).reduce((sum, count) => sum + (count ?? 0), 0)}`, prompt);
						const steered = await options.tern.steer(current, file);
						if (!steered.ok) options.onSeatError(input.ticketId, `steering failed: ${JSON.stringify(steered.error)}`);
						break;
					}
				}
			}
		};
		seat.done = supervise().catch((error) => {
			options.onSeatError(input.ticketId, errorText(error));
			return conclude(seat, { kind: "abandoned", reason: errorText(error) }, stop, registration);
		});
		return { ok: true, value: { agentId: seat.id, sessionId: seat.sessionId, sessionFile, jobId: `tern:${block}` } };
	};

	const launchOar = async (seat: RoutedSeat, harness: Extract<HarnessSpec, { kind: "oar" }>): Promise<Result<SeatHandle, string>> => {
		const { input, route } = seat;
		const profile = await options.profiles(input.cwd, route.agent);
		if (!profile.ok) return profile;
		const prior = seat.workspace.prior;
		const pointerDir = join(options.dataDir, "sessions", input.agendaId);
		await mkdir(pointerDir, { recursive: true, mode: 0o700 });
		const pointer = join(pointerDir, `${seat.id}.oar.json`);
		let runner: OarSeatRunner | null = null;
		const registration = await register(seat, async () =>
			runner === null
				? { ok: false, error: "the OAR session is still opening" }
				: {
						ok: true,
						value: { kind: "seat", agentId: seat.id, sessionId: runner.sessionId(), sessionFile: pointer, ...seat.binding },
					},
		);
		const opened = await openOarSeat({
			...(options.oarRegistry ? { registry: options.oarRegistry } : {}),
			harness,
			cwd: seat.workspace.path,
			mcp: registration.entry,
			brief: `${profile.value}\n\n${seatPrompt(input)}`,
			stop: (reminders) => options.stopping(seat.binding, seat.handedOff, reminders),
			...(prior?.kind === "oar" && prior.runtime === harness.runtime ? { resume: prior.sessionId } : {}),
			observe: () => {
				seat.lastEventAt = now();
			},
			now,
		});
		if (!opened.ok) {
			(await mcp()).unregister(registration.id);
			return { ok: false, error: describeOarOpenError(opened.error) };
		}
		const control = opened.value;
		runner = control;
		await writeFile(pointer, oarSessionPointer(harness.runtime, control.sessionId(), seat.workspace.path), { mode: 0o600 });
		seat.sessionFile = pointer;
		seat.sessionId = control.sessionId();
		const stop = async (): Promise<string | null> => {
			await control.dispose();
			return null;
		};
		const watch = setInterval(() => {
			const telemetry = control.telemetry();
			seat.lastEventAt = telemetry.lastEventAt ?? seat.lastEventAt;
			seat.contextTokens = telemetry.context?.tokens ?? seat.contextTokens;
			seat.pendingJobs = telemetry.tools.filter((tool) => tool.state === "running").length;
			if (seat.asked || superseded(seat)) void control.interrupt();
		}, pollMs);
		const supervise = async (): Promise<void> => {
			let attempts: SeatAttempts = {};
			const signal = seat.abort.signal;
			const onAbort = () => {
				void control.interrupt();
			};
			signal.addEventListener("abort", onAbort, { once: true });
			try {
				let outcome: OarSeatOutcome = await control.run();
				for (;;) {
					if (signal.aborted) return conclude(seat, { kind: "abandoned", reason: "the seat host shut down" }, stop, registration);
					if (seat.asked) return conclude(seat, { kind: "handedOff", cleanupError: null }, stop, registration);
					let failure: SeatFailure | null;
					switch (outcome.kind) {
						case "released":
							return conclude(
								seat,
								seat.handedOff ? { kind: "handedOff", cleanupError: null } : { kind: "abandoned", reason: null },
								stop,
								registration,
							);
						case "abandoned":
							return conclude(seat, { kind: "abandoned", reason: outcome.reason }, stop, registration);
						case "rejected":
							return conclude(
								seat,
								{ kind: "abandoned", reason: `the OAR runtime rejected the prompt (${outcome.code}): ${outcome.reason}` },
								stop,
								registration,
							);
						case "interrupted":
							failure = null;
							break;
						case "failed":
							failure = outcome.failure.failure;
							break;
					}
					const plan = planSeatStep(options.stopping(seat.binding, seat.handedOff, outcome.reminders), failure, attempts, now(), recovery);
					attempts = plan.attempts;
					const end = settled(seat, plan);
					if (end) return conclude(seat, end, stop, registration);
					if (plan.step.kind !== "recover") continue;
					const { decision, prompt } = plan.step;
					if (decision.kind === "backoff_retry") await pause(decision.delaySeconds * 1_000, signal);
					if (decision.kind === "restore_session") {
						const reopened = await control.reopen();
						if (!reopened.ok)
							return conclude(
								seat,
								{ kind: "abandoned", reason: `OAR session restore failed: ${describeOarOpenError(reopened.error)}` },
								stop,
								registration,
							);
					}
					if (decision.kind === "interrupt_subprocess") await control.interrupt();
					outcome = await control.resumeWith(prompt);
				}
			} finally {
				clearInterval(watch);
				signal.removeEventListener("abort", onAbort);
			}
		};
		seat.done = supervise().catch((error) => {
			options.onSeatError(input.ticketId, errorText(error));
			return conclude(seat, { kind: "abandoned", reason: errorText(error) }, stop, registration);
		});
		return {
			ok: true,
			value: { agentId: seat.id, sessionId: control.sessionId(), sessionFile: pointer, jobId: `oar:${control.sessionId()}` },
		};
	};

	return {
		bind(ctx) {
			return options.inproc
				? options.inproc.bind(ctx)
				: { ok: false, error: { kind: "precondition", message: "Only the omp --dispatch coordinator binds native sessions" } };
		},
		resolveCaller(context) {
			return options.inproc?.resolveCaller
				? options.inproc.resolveCaller(context)
				: { ok: false, error: { kind: "precondition", message: "Only the omp --dispatch coordinator resolves native callers" } };
		},
		async agents(cwd, names) {
			if (options.inproc) return options.inproc.agents(cwd, names);
			for (const name of new Set(names)) {
				const profile = await options.profiles(cwd, name);
				if (!profile.ok) return { ok: false, error: { kind: "precondition", message: profile.error } };
			}
			return { ok: true, value: null };
		},
		active,
		seated(ticketId, role, revision) {
			return (options.inproc?.seated(ticketId, role, revision) ?? false) || seatedRevisions.has(JSON.stringify([ticketId, role, revision]));
		},
		routed(ticketId, role) {
			return routes.get(JSON.stringify([ticketId, role])) ?? null;
		},
		seats() {
			const own = [...seats.values()].map(
				(seat): SeatTelemetry => ({
					ticketId: seat.input.ticketId,
					role: seat.input.role,
					revision: seat.input.revision,
					seat: seat.input.seat,
					harness: seat.route.harness,
					runtime: seat.route.harness.kind === "oar" ? `oar:${seat.route.harness.runtime}` : seat.route.harness.kind,
					source: seat.route.source,
					cachePolicy: seat.route.cachePolicy,
					startedAt: seat.startedAt,
					lastEventAt: seat.lastEventAt,
					pendingJobs: seat.pendingJobs,
					ask: options.askPending(seat.input.ticketId),
					contextTokens: seat.contextTokens,
					worktree: seat.workspace.path,
					base: seatBase(seat.input),
					state: seat.input.ticket.state,
				}),
			);
			return [...(options.inproc?.seats() ?? []), ...own];
		},
		async launch(input) {
			if (disposed) return { ok: false, error: { kind: "precondition", message: "Seat host has shut down" } };
			if (active(input.ticketId, input.role))
				return { ok: false, error: { kind: "precondition", message: "Ticket role already has a live session" } };
			const routed = launchRoute(input, options.routing);
			if (!routed.ok) return unavailable(`The seat cannot be routed: ${describeRouteError(routed.error)}`);
			const route = routed.value;
			routes.set(JSON.stringify([input.ticketId, input.role]), route);
			const harness = route.harness;
			if (harness.kind === "omp-inproc") {
				if (!options.inproc)
					return unavailable("omp-inproc seats run inside the omp --dispatch coordinator; route this seat to omp-tern or an OAR runtime");
				return options.inproc.launch({ ...input, agent: route.agent });
			}
			const id = `${harness.kind === "oar" ? "Oa" : "Tn"}${randomUUID().replaceAll("-", "")}`;
			const prepared = await options.workspaces.prepare(input, id);
			if (!prepared.ok) return unavailable(prepared.error);
			const seat: RoutedSeat = {
				id,
				input,
				route,
				binding: { ticketId: input.ticketId, role: input.role, revision: input.revision },
				workspace: prepared.value,
				abort: new AbortController(),
				startedAt: now(),
				lastEventAt: null,
				pendingJobs: 0,
				contextTokens: null,
				sessionFile: null,
				sessionId: null,
				handedOff: false,
				asked: false,
				done: Promise.resolve(),
			};
			seats.set(id, seat);
			seatedRevisions.add(JSON.stringify([input.ticketId, input.role, input.revision]));
			let launched: Result<SeatHandle, string>;
			try {
				launched = harness.kind === "oar" ? await launchOar(seat, harness) : await launchTern(seat);
			} catch (error) {
				launched = { ok: false, error: errorText(error) };
			}
			if (launched.ok) return launched;
			seats.delete(id);
			const released = await options.workspaces.release(seat.workspace);
			return unavailable(released.ok ? launched.error : `${launched.error}; worktree cleanup failed: ${released.error}`);
		},
		async finish(agendaId) {
			if (options.inproc) return options.inproc.finish(agendaId);
			const cleaned = await options.workspaces.finish(agendaId);
			return cleaned.ok ? cleaned : unavailable(cleaned.error);
		},
		async dispose() {
			disposed = true;
			const live = [...seats.values()];
			for (const seat of live) seat.abort.abort();
			await Promise.all(live.map((seat) => seat.done));
			await options.inproc?.dispose();
		},
	};
}
