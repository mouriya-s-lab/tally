import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { RuntimeRegistry } from "@botiverse/oar";
import { DEFAULT_RECOVERY, planRecovery, type RecoveryPolicy, type SeatFailure, ZERO_COUNTS } from "../domain/recovery.ts";
import type { ActiveSeat, HarnessSpec, Millis, Result, SeatRole } from "../domain/types.ts";
import { type ConductorMcpServer, startConductorMcpServer } from "./mcp-server.ts";
import { type OarSeatSession, openOarSeatSession } from "./oar-host.ts";
import { type OmpRpcSession, openOmpRpcSession } from "./omp-rpc-host.ts";
import type { SeatHandoff, SeatToolHandlers } from "./seat-tools.ts";
import type { PreparedWorktree, WorktreeManager, WorktreeSpec } from "./worktrees.ts";

export type EvidenceInput = Parameters<SeatToolHandlers["recordEvidence"]>[0];

export type SeatLaunchRequest = {
	readonly agendaId: string;
	readonly targetKey: string;
	readonly role: SeatRole;
	readonly revision: number;
	readonly harness: HarnessSpec;
	readonly worktreeSpec: WorktreeSpec;
	readonly brief: (worktree: string) => string;
	readonly priorSessionId?: string | null;
	readonly seatContext: () => Promise<string>;
	readonly onVerdict: (input: {
		readonly verdict: Extract<SeatHandoff, { readonly kind: "verdict" }>["verdict"];
		readonly body: string;
		readonly design: string | null;
	}) => Promise<Result<string, string>>;
	readonly onRecordEvidence: (input: EvidenceInput, worktree: string) => Promise<Result<string, string>>;
};

export type SeatOutcome =
	| { readonly kind: "handed_off"; readonly handoff: SeatHandoff; readonly sessionId: string | null }
	| { readonly kind: "escalated"; readonly reason: string; readonly sessionId: string | null }
	| { readonly kind: "aborted"; readonly reason: string; readonly sessionId: string | null };

export type SeatHost = {
	launch(req: SeatLaunchRequest, onDone: (seat: ActiveSeat, outcome: SeatOutcome) => void): Promise<Result<ActiveSeat, string>>;
	discardStale(agendaId: string): Promise<void>;
	cancelAll(reason?: string): Promise<void>;
	dispose(): Promise<void>;
};

export type SeatHostOptions = {
	readonly dataDir: string;
	readonly worktrees: WorktreeManager;
	readonly idleTimeoutMs: number;
	readonly oarRegistry?: RuntimeRegistry;
	readonly ompBin?: string;
	readonly recovery?: RecoveryPolicy;
	readonly abortGraceMs?: number;
	readonly now?: () => Millis;
};

type UnifiedSession = {
	sessionId(): string | null;
	lastEventAt(): Millis;
	prompt(text: string): Promise<SeatFailure | null>;
	abort(): Promise<void>;
	reopen(): Promise<Result<null, string>>;
	dispose(): Promise<void>;
};

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
	if (ms <= 0 || signal.aborted) return Promise.resolve();
	const done = Promise.withResolvers<void>();
	const timer = setTimeout(() => {
		signal.removeEventListener("abort", onAbort);
		done.resolve();
	}, ms);
	const onAbort = () => {
		clearTimeout(timer);
		done.resolve();
	};
	signal.addEventListener("abort", onAbort, { once: true });
	return done.promise;
}

export function createSeatHost(options: SeatHostOptions): SeatHost {
	const now = options.now ?? Date.now;
	const recovery = options.recovery ?? DEFAULT_RECOVERY;
	const abortGraceMs = options.abortGraceMs ?? 10_000;
	const watchMs = Math.max(20, Math.min(10_000, Math.floor(options.idleTimeoutMs / 4)));
	const live = new Map<string, { readonly abort: AbortController; done: Promise<void> }>();
	let mcpPromise: Promise<ConductorMcpServer> | null = null;
	let disposed = false;

	const openUnifiedSession = async (
		req: SeatLaunchRequest,
		worktree: PreparedWorktree,
		sessionDir: string,
		handlers: SeatToolHandlers,
	): Promise<Result<{ readonly session: UnifiedSession; readonly cleanupMcp: () => Promise<void> }, string>> => {
		if (req.harness.kind === "omp") {
			const harness = req.harness;
			const open = (resume: string | null): Promise<Result<OmpRpcSession, string>> =>
				openOmpRpcSession({
					harness,
					role: req.role,
					cwd: worktree.path,
					sessionDir,
					handlers,
					...(options.ompBin !== undefined ? { ompBin: options.ompBin } : {}),
					resume,
					now,
				});
			const first = await open(null);
			if (!first.ok) return first;
			let current: OmpRpcSession | null = first.value;
			const session: UnifiedSession = {
				sessionId: () => current?.sessionId() ?? null,
				lastEventAt: () => current?.telemetry().lastEventAt ?? now(),
				async prompt(text) {
					if (current === null) return { kind: "process_exited", code: null, signal: null };
					const res = await current.prompt(text);
					return res.kind === "failed" ? res.failure : null;
				},
				async abort() {
					await current?.abort();
				},
				async reopen() {
					const resume = current?.sessionFile() ?? null;
					await current?.dispose();
					current = null;
					const next = await open(resume);
					if (!next.ok) return next;
					current = next.value;
					return { ok: true, value: null };
				},
				async dispose() {
					await current?.dispose();
					current = null;
				},
			};
			return { ok: true, value: { session, cleanupMcp: async () => {} } };
		}

		mcpPromise ??= startConductorMcpServer();
		const mcp = await mcpPromise;
		const reg = mcp.register(req.role, handlers);
		const opened = await openOarSeatSession({
			harness: req.harness,
			cwd: worktree.path,
			mcp: reg,
			resume: req.priorSessionId ?? null,
			...(options.oarRegistry !== undefined ? { registry: options.oarRegistry } : {}),
			now,
		});
		if (!opened.ok) {
			mcp.unregister(reg.id);
			return opened;
		}
		const oar: OarSeatSession = opened.value;
		const session: UnifiedSession = {
			sessionId: () => oar.sessionId(),
			lastEventAt: () => oar.lastEventAt(),
			async prompt(text) {
				const res = await oar.prompt(text);
				return res.kind === "failed" ? res.failure : null;
			},
			abort: () => oar.abort(),
			reopen: () => oar.reopen(),
			dispose: () => oar.dispose(),
		};
		return { ok: true, value: { session, cleanupMcp: async () => mcp.unregister(reg.id) } };
	};

	const watchedPrompt = async (session: UnifiedSession, text: string, signal: AbortSignal): Promise<SeatFailure | null> => {
		const turn = session.prompt(text).then((failure) => ({ failure }));
		for (;;) {
			const tick = await Promise.race([turn, sleepAbortable(watchMs, signal).then(() => null)]);
			if (tick !== null) return tick.failure;
			if (signal.aborted) {
				const graceful = await Promise.race([turn, Bun.sleep(abortGraceMs).then(() => null)]);
				if (graceful !== null) return graceful.failure;
				await session.dispose();
				return (await turn).failure;
			}
			const idleMs = now() - session.lastEventAt();
			if (idleMs >= options.idleTimeoutMs) {
				await session.abort();
				return { kind: "stalled", idleSeconds: Math.round(idleMs / 1000) };
			}
		}
	};

	return {
		async launch(req, onDone) {
			if (disposed) return { ok: false, error: "Seat host has shut down" };
			const seatId = `seat-${randomUUID().slice(0, 10)}`;
			const worktreePath = join(options.dataDir, "worktrees", req.agendaId, seatId);
			const sessionDir = join(options.dataDir, "sessions", req.agendaId);
			const prepared = await options.worktrees.prepare(worktreePath, req.worktreeSpec);
			if (!prepared.ok) return prepared;
			const worktree = prepared.value;

			let handoff: SeatHandoff | null = null;
			const handlers: SeatToolHandlers = {
				async seat() {
					return { ok: true, value: await req.seatContext() };
				},
				async submit(input) {
					if (handoff !== null) return { ok: false, error: "Seat has already handed off" };
					handoff = { kind: "submit", prRef: input.prRef, summary: input.summary };
					return { ok: true, value: JSON.stringify({ ok: true, accepted: "submit" }) };
				},
				async verdict(input) {
					if (handoff !== null) return { ok: false, error: "Seat has already handed off" };
					const posted = await req.onVerdict(input);
					if (!posted.ok) return posted;
					handoff = { kind: "verdict", verdict: input.verdict, body: input.body, design: input.design };
					return { ok: true, value: posted.value };
				},
				recordEvidence: (input) => req.onRecordEvidence(input, worktree.path),
				async ask(input) {
					return {
						ok: true,
						value: `Running in unattended daemon mode. Resolve "${input.question}" from repository facts and issue contract; if genuinely ambiguous or blocked, call tally_escalate.`,
					};
				},
				async escalate(input) {
					if (handoff !== null) return { ok: false, error: "Seat has already handed off" };
					handoff = { kind: "escalate", reason: input.reason };
					return { ok: true, value: JSON.stringify({ ok: true, accepted: "escalate" }) };
				},
			};

			const opened = await openUnifiedSession(req, worktree, sessionDir, handlers);
			if (!opened.ok) {
				await options.worktrees.release(worktree);
				return opened;
			}
			const { session, cleanupMcp } = opened.value;
			const seat: ActiveSeat = {
				seatId,
				targetKey: req.targetKey,
				role: req.role,
				harness: req.harness,
				worktree: worktree.path,
				sessionId: session.sessionId(),
				revision: req.revision,
				startedAt: now(),
			};
			const abort = new AbortController();
			const entry = { abort, done: Promise.resolve() };
			live.set(seatId, entry);

			const supervise = async (): Promise<void> => {
				let counts = ZERO_COUNTS;
				let nextPrompt = req.brief(worktree.path);
				let outcome: SeatOutcome | null = null;
				const onAbort = () => {
					void session.abort();
				};
				abort.signal.addEventListener("abort", onAbort, { once: true });
				try {
					for (;;) {
						if (abort.signal.aborted) {
							outcome = { kind: "aborted", reason: String(abort.signal.reason ?? "cancelled"), sessionId: session.sessionId() };
							break;
						}
						const failure = await watchedPrompt(session, nextPrompt, abort.signal);
						if (handoff !== null) {
							outcome =
								handoff.kind === "escalate"
									? { kind: "escalated", reason: handoff.reason, sessionId: session.sessionId() }
									: { kind: "handed_off", handoff, sessionId: session.sessionId() };
							break;
						}
						if (abort.signal.aborted) {
							outcome = { kind: "aborted", reason: String(abort.signal.reason ?? "cancelled"), sessionId: session.sessionId() };
							break;
						}
						const action = planRecovery(failure ?? { kind: "no_handoff" }, counts, now(), recovery);
						counts = action.counts;
						if (action.kind === "escalate") {
							outcome = { kind: "escalated", reason: action.reason, sessionId: session.sessionId() };
							break;
						}
						if (action.kind === "backoff_retry") await sleepAbortable(action.delayMs, abort.signal);
						if (action.kind === "reopen") {
							const reopened = await session.reopen();
							if (!reopened.ok) {
								outcome = { kind: "escalated", reason: `Session reopen failed: ${reopened.error}`, sessionId: session.sessionId() };
								break;
							}
						}
						nextPrompt = action.message;
					}
				} catch (error) {
					outcome = {
						kind: "escalated",
						reason: error instanceof Error ? error.message : String(error),
						sessionId: session.sessionId(),
					};
				} finally {
					abort.signal.removeEventListener("abort", onAbort);
					await session.dispose().catch(() => {});
					await cleanupMcp().catch(() => {});
					await options.worktrees.release(worktree).catch(() => {});
					live.delete(seatId);
					onDone(seat, outcome ?? { kind: "aborted", reason: "ended", sessionId: seat.sessionId });
				}
			};

			entry.done = supervise();
			return { ok: true, value: seat };
		},

		async discardStale(agendaId) {
			await rm(join(options.dataDir, "worktrees", agendaId), { recursive: true, force: true });
		},

		async cancelAll(reason = "conductor shutting down") {
			const entries = [...live.values()];
			for (const entry of entries) entry.abort.abort(reason);
			await Promise.allSettled(entries.map((e) => e.done));
		},

		async dispose() {
			disposed = true;
			await this.cancelAll("conductor disposed");
			if (mcpPromise !== null) {
				const server = await mcpPromise.catch(() => null);
				await server?.close().catch(() => {});
				mcpPromise = null;
			}
		},
	};
}
