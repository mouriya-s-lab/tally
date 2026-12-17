import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import { basename, join } from "node:path";
import type { RuntimeRegistry } from "@botiverse/oar";
import { type Ref, type Repo, refKey, repoKey } from "../../../skills/gh-contract/src/contract/index.ts";
import { parseResourceSpec } from "../domain/dsl.ts";
import { DEFAULT_RECOVERY, planRecovery, type RecoveryPolicy, type SeatFailure, ZERO_COUNTS } from "../domain/recovery.ts";
import type { ActiveSeat, HarnessSpec, Millis, Result, SeatRole } from "../domain/types.ts";
import { type ConductorMcpServer, startConductorMcpServer } from "./mcp-server.ts";
import { type OarSeatSession, openOarSeatSession } from "./oar-host.ts";
import { type OmpRpcSession, openOmpRpcSession } from "./omp-rpc-host.ts";
import type { SeatHandoff, SeatToolHandlers } from "./seat-tools.ts";
import type { PreparedWorktree, WorktreeIsolation, WorktreeManager, WorktreeSpec } from "./worktrees.ts";

export type EvidenceInput = Parameters<SeatToolHandlers["recordEvidence"]>[0];

export type AcquireResourceOutcome =
	| { readonly kind: "granted"; readonly message: string; readonly heldResources?: readonly string[] }
	| { readonly kind: "paused_for_resource"; readonly message: string };

export type SeatLaunchRequest = {
	readonly agendaId: string;
	readonly agendaRootKey?: string;
	readonly targetKey: string;
	readonly role: SeatRole;
	readonly revision: number;
	readonly harness: HarnessSpec;
	readonly worktreeSpec: WorktreeSpec;
	readonly companionSpecs?: readonly WorktreeSpec[];
	readonly workspace?: string | null;
	readonly repos?: Readonly<Record<string, string>>;
	readonly env?: Readonly<Record<string, string>>;
	readonly heldResources?: readonly string[];
	readonly brief: (worktree: string, companions: Readonly<Record<string, string>>) => string | Promise<string>;
	readonly priorSessionId?: string | null;
	readonly seatContext: () => Promise<string>;
	readonly onOpenPr?: (input: { readonly title: string; readonly body: string }) => Promise<Result<string, string>>;
	readonly onFileIssue?: (input: {
		readonly repo: Repo | null;
		readonly title: string;
		readonly body: string;
	}) => Promise<Result<string, string>>;
	readonly onFileUpstreamIssue?: (input: {
		readonly repo: Repo;
		readonly title: string;
		readonly body: string;
		readonly resources: readonly string[];
	}) => Promise<Result<string, string>>;
	readonly onVerdict: (input: {
		readonly verdict: Extract<SeatHandoff, { readonly kind: "verdict" }>["verdict"];
		readonly body: string;
		readonly design: string | null;
	}) => Promise<Result<string, string>>;
	readonly onRecordEvidence: (
		input: EvidenceInput,
		checkouts: readonly string[],
		env?: Readonly<Record<string, string>>,
	) => Promise<Result<string, string>>;
	readonly onWaitUpstream?: (input: {
		readonly issues: readonly Ref[];
		readonly reason: string;
		readonly resources?: readonly string[];
	}) => Promise<Result<void, string>>;
	readonly onAcquireResource?: (input: {
		readonly resources: readonly string[];
		readonly reason: string;
	}) => Promise<Result<AcquireResourceOutcome, string>>;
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
	readonly toolTimeoutMs?: number;
	readonly maxRuntimeMs?: number;
	readonly oarRegistry?: RuntimeRegistry;
	readonly ompBin?: string;
	readonly recovery?: RecoveryPolicy;
	readonly abortGraceMs?: number;
	readonly now?: () => Millis;
};

type UnifiedSession = {
	pid(): number | null;
	sessionId(): string | null;
	lastEventAt(): Millis;
	activeTools(): number;
	prompt(text: string): Promise<SeatFailure | null>;
	abort(): Promise<void>;
	reopen(): Promise<Result<null, string>>;
	dispose(): Promise<void>;
};

type OpenedSeat = {
	readonly worktree: PreparedWorktree;
	readonly companions: readonly PreparedWorktree[];
	readonly companionPaths: Readonly<Record<string, string>>;
	readonly seatWorktreeBase: string;
	readonly companionBase: string | null;
	readonly session: UnifiedSession;
	readonly cleanupMcp: () => Promise<void>;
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

async function fileExists(path: string | null): Promise<boolean> {
	if (path === null) return false;
	return access(path).then(
		() => true,
		() => false,
	);
}

async function raceWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	const timeout = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), ms);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		if (timer !== null) clearTimeout(timer);
	}
}

function formatMaxRuntimeReason(elapsedMs: number, limitMs: number): string {
	if (limitMs < 1_000) {
		return `Seat exceeded maximum wall-clock runtime (${Math.max(1, Math.round(elapsedMs))}ms >= ${Math.round(limitMs)}ms)`;
	}
	const elapsedSec = Math.max(1, Math.round(elapsedMs / 1000));
	const limitSec = Math.max(1, Math.round(limitMs / 1000));
	return `Seat exceeded maximum wall-clock runtime (${elapsedSec}s >= ${limitSec}s)`;
}

function normalizeHeldResourceNames(resources: readonly string[] | undefined): readonly string[] {
	if (resources === undefined || resources.length === 0) return [];
	const names: string[] = [];
	const seen = new Set<string>();
	for (const raw of resources) {
		const parsed = parseResourceSpec(raw);
		const token = parsed.ok ? parsed.value.name : raw.trim();
		if (token === "" || seen.has(token)) continue;
		seen.add(token);
		names.push(token);
	}
	return names;
}

function formatHeldResourcesEnv(resources: readonly string[] | undefined): string {
	return normalizeHeldResourceNames(resources).join(",");
}

type WatchedPromptOutcome =
	{ readonly kind: "done"; readonly failure: SeatFailure | null } | { readonly kind: "max_runtime_exceeded"; readonly reason: string };

export function createSeatHost(options: SeatHostOptions): SeatHost {
	const now = options.now ?? Date.now;
	const recovery = options.recovery ?? DEFAULT_RECOVERY;
	const abortGraceMs = options.abortGraceMs ?? 10_000;
	const toolTimeoutMs = Math.max(options.idleTimeoutMs, options.toolTimeoutMs ?? options.idleTimeoutMs);
	const maxRuntimeMs = options.maxRuntimeMs;
	const watchMs = Math.max(20, Math.min(10_000, Math.floor(options.idleTimeoutMs / 4)));
	const live = new Map<string, { readonly abort: AbortController; done: Promise<void> }>();
	let mcpPromise: Promise<ConductorMcpServer> | null = null;
	let disposed = false;

	const openSeat = async (
		req: SeatLaunchRequest,
		seatId: string,
		agendaWorktreeRoot: string,
		sessionDir: string,
		handlers: SeatToolHandlers,
		seatEnv: () => Readonly<Record<string, string>>,
	): Promise<Result<OpenedSeat, string>> => {
		const seatWorktreeBase = join(agendaWorktreeRoot, seatId);
		const companions: PreparedWorktree[] = [];
		const companionPaths: Record<string, string> = {};
		const companionSpecs = req.companionSpecs ?? [];
		const companionBase = companionSpecs.length > 0 ? join(agendaWorktreeRoot, `${seatId}-companions`) : null;

		const cleanupCompanions = async (): Promise<void> => {
			for (const comp of companions) {
				await options.worktrees.release(comp).catch(() => {});
			}
			if (companionBase !== null) await options.worktrees.discardStale(companionBase).catch(() => {});
		};

		for (const compSpec of companionSpecs) {
			const key = repoKey(compSpec.repo);
			const compPath = join(companionBase!, `${compSpec.repo.owner}__${compSpec.repo.name}`.toLowerCase());
			const preparedComp = await options.worktrees.prepare(compPath, compSpec, { worktreeDir: companionBase! });
			if (!preparedComp.ok) {
				await cleanupCompanions();
				return { ok: false, error: `Companion worktree ${key} failed: ${preparedComp.error}` };
			}
			companions.push(preparedComp.value);
			companionPaths[key] = preparedComp.value.path;
		}

		await options.worktrees
			.linkWorkspaceSiblings(seatWorktreeBase, {
				currentRepo: req.worktreeSpec.repo,
				workspace: req.workspace ?? null,
				explicitRepos: req.repos,
				companions: companionPaths,
			})
			.catch(() => {});

		if (req.harness.kind === "omp") {
			const harness = req.harness;
			const wtBranch = req.worktreeSpec.kind === "branch" ? req.worktreeSpec.branchName : `tally-wt/${seatId}`;
			const started = await options.worktrees.withPrimaryCheckout(req.worktreeSpec, wtBranch, async (primary) => {
				const first = await openOmpRpcSession({
					harness,
					role: req.role,
					cwd: primary.repoRoot,
					sessionDir,
					handlers,
					worktree: { kind: "enter_wt", branch: primary.branch, worktreeDir: seatWorktreeBase },
					env: seatEnv(),
					...(options.ompBin !== undefined ? { ompBin: options.ompBin } : {}),
					now,
				});
				if (!first.ok) return first;
				const relocated = first.value.worktree();
				if (relocated === null) {
					await first.value.dispose();
					return { ok: false, error: "omp session did not relocate into a built-in /wt worktree" };
				}
				const isolation: WorktreeIsolation =
					relocated.backend.kind === "ovnfs"
						? {
								kind: "ovnfs",
								checkout: relocated.backend.checkout,
								command: await options.worktrees.resolveOvnfsCommand(seatWorktreeBase, relocated.backend.checkout),
							}
						: { kind: "omp_git" };
				const worktree: PreparedWorktree = {
					repoRoot: primary.repoRoot,
					path: relocated.path,
					head: primary.head,
					baseRef: primary.baseRef,
					localBranch: relocated.backend.kind === "git" ? relocated.branch : null,
					isolation,
				};
				return { ok: true, value: { first: first.value, worktree } };
			});
			if (!started.ok) {
				await cleanupCompanions();
				await options.worktrees.discardStale(seatWorktreeBase).catch(() => {});
				return started;
			}

			let current: OmpRpcSession | null = started.value.first;
			const worktree = started.value.worktree;
			const session: UnifiedSession = {
				pid: () => current?.pid() ?? null,
				sessionId: () => current?.sessionId() ?? null,
				lastEventAt: () => current?.telemetry().lastEventAt ?? now(),
				activeTools: () => current?.telemetry().activeTools ?? 0,
				async prompt(text) {
					if (current === null) return { kind: "process_exited", code: null, signal: null };
					const res = await current.prompt(text);
					return res.kind === "failed" ? res.failure : null;
				},
				async abort() {
					await current?.abort();
				},
				async reopen() {
					const rawResume = current?.sessionFile() ?? null;
					await current?.dispose();
					current = null;
					const resume = (await fileExists(rawResume)) ? rawResume : null;
					const next = await openOmpRpcSession({
						harness,
						role: req.role,
						cwd: worktree.path,
						sessionDir,
						handlers,
						worktree: { kind: "resumed", worktreeDir: seatWorktreeBase, resume },
						env: seatEnv(),
						...(options.ompBin !== undefined ? { ompBin: options.ompBin } : {}),
						now,
					});
					if (!next.ok) return next;
					current = next.value;
					return { ok: true, value: null };
				},
				async dispose() {
					await current?.dispose();
					current = null;
				},
			};
			return {
				ok: true,
				value: { worktree, companions, companionPaths, seatWorktreeBase, companionBase, session, cleanupMcp: async () => {} },
			};
		}

		const worktreePath = join(seatWorktreeBase, basename(req.worktreeSpec.repo.name) || "checkout");
		const prepared = await options.worktrees.prepare(worktreePath, req.worktreeSpec, { worktreeDir: seatWorktreeBase });
		if (!prepared.ok) {
			await cleanupCompanions();
			await options.worktrees.discardStale(seatWorktreeBase).catch(() => {});
			return prepared;
		}
		const worktree = prepared.value;

		mcpPromise ??= startConductorMcpServer();
		const mcp = await mcpPromise;
		const reg = mcp.register(req.role, handlers);
		const activeToolIds = new Set<string>();
		const opened = await openOarSeatSession({
			harness: req.harness,
			cwd: worktree.path,
			mcp: reg,
			resume: req.priorSessionId ?? null,
			...(options.oarRegistry !== undefined ? { registry: options.oarRegistry } : {}),
			now,
			onEvent: (event) => {
				if (event.kind === "tool_call_started") activeToolIds.add(event.callId);
				else if (event.kind === "tool_call_ended") activeToolIds.delete(event.callId);
				else if (event.kind === "turn_ended" || event.kind === "exited") activeToolIds.clear();
			},
		});
		if (!opened.ok) {
			mcp.unregister(reg.id);
			await options.worktrees.release(worktree).catch(() => {});
			await cleanupCompanions();
			await options.worktrees.discardStale(seatWorktreeBase).catch(() => {});
			return opened;
		}
		const oar: OarSeatSession = opened.value;
		const session: UnifiedSession = {
			pid: () => null,
			sessionId: () => oar.sessionId(),
			lastEventAt: () => oar.lastEventAt(),
			activeTools: () => activeToolIds.size,
			async prompt(text) {
				const res = await oar.prompt(text);
				return res.kind === "failed" ? res.failure : null;
			},
			abort: () => oar.abort(),
			async reopen() {
				activeToolIds.clear();
				return oar.reopen();
			},
			dispose: () => oar.dispose(),
		};
		return {
			ok: true,
			value: {
				worktree,
				companions,
				companionPaths,
				seatWorktreeBase,
				companionBase,
				session,
				cleanupMcp: async () => mcp.unregister(reg.id),
			},
		};
	};

	const watchedPrompt = async (
		session: UnifiedSession,
		text: string,
		signal: AbortSignal,
		handoffReady: Promise<void>,
		hasHandoff: () => boolean,
		seatStartedAt: Millis,
	): Promise<WatchedPromptOutcome> => {
		const turn = session.prompt(text).then((failure) => ({ kind: "turn" as const, failure }));
		const handoffWatch = handoffReady.then(() => ({ kind: "handoff" as const }));
		let handoffAbortSent = false;
		for (;;) {
			if (maxRuntimeMs !== undefined) {
				const elapsedMs = now() - seatStartedAt;
				if (elapsedMs >= maxRuntimeMs) {
					void session.abort().catch(() => {});
					const graceful = await raceWithTimeout(turn, abortGraceMs);
					if (graceful === null) await session.dispose().catch(() => {});
					return { kind: "max_runtime_exceeded", reason: formatMaxRuntimeReason(elapsedMs, maxRuntimeMs) };
				}
			}
			const remainingRuntimeMs = maxRuntimeMs === undefined ? null : Math.max(1, seatStartedAt + maxRuntimeMs - now());
			const stepMs = remainingRuntimeMs === null ? watchMs : Math.min(watchMs, remainingRuntimeMs);
			const racers: Promise<
				{ readonly kind: "turn"; readonly failure: SeatFailure | null } | { readonly kind: "handoff" } | { readonly kind: "tick" }
			>[] = [turn, sleepAbortable(stepMs, signal).then(() => ({ kind: "tick" as const }))];
			if (!handoffAbortSent) racers.push(handoffWatch);
			const event = await Promise.race(racers);
			if (event.kind === "turn") return { kind: "done", failure: event.failure };
			if (event.kind === "handoff" || (hasHandoff() && !handoffAbortSent)) {
				handoffAbortSent = true;
				void session.abort().catch(() => {});
				const graceful = await raceWithTimeout(turn, abortGraceMs);
				if (graceful !== null) return { kind: "done", failure: graceful.failure };
				await session.dispose().catch(() => {});
				const settled = await raceWithTimeout(turn, 500);
				return { kind: "done", failure: settled?.failure ?? null };
			}
			if (signal.aborted) {
				const graceful = await raceWithTimeout(turn, abortGraceMs);
				if (graceful !== null) return { kind: "done", failure: graceful.failure };
				await session.dispose().catch(() => {});
				const settled = await raceWithTimeout(turn, 500);
				return { kind: "done", failure: settled?.failure ?? null };
			}
			if (maxRuntimeMs !== undefined) {
				const elapsedMs = now() - seatStartedAt;
				if (elapsedMs >= maxRuntimeMs) {
					void session.abort().catch(() => {});
					const graceful = await raceWithTimeout(turn, abortGraceMs);
					if (graceful === null) await session.dispose().catch(() => {});
					return { kind: "max_runtime_exceeded", reason: formatMaxRuntimeReason(elapsedMs, maxRuntimeMs) };
				}
			}
			const effectiveIdleLimitMs = session.activeTools() > 0 ? toolTimeoutMs : options.idleTimeoutMs;
			const idleMs = now() - session.lastEventAt();
			if (idleMs >= effectiveIdleLimitMs) {
				await raceWithTimeout(
					session.abort().catch(() => {}),
					abortGraceMs,
				);
				return { kind: "done", failure: { kind: "stalled", idleSeconds: Math.round(idleMs / 1000) } };
			}
		}
	};

	return {
		async launch(req, onDone) {
			if (disposed) return { ok: false, error: "Seat host has shut down" };
			const seatId = `seat-${randomUUID().slice(0, 10)}`;
			const worktreeBase = join(options.dataDir, "worktrees", req.agendaId);
			const sessionDir = join(options.dataDir, "sessions", req.agendaId);

			let handoff: SeatHandoff | null = null;
			let resolvedCheckouts: readonly string[] | null = null;
			let currentHeldResources: readonly string[] = req.heldResources ?? [];
			let handoffTimer: ReturnType<typeof setTimeout> | null = null;
			const handoffReady = Promise.withResolvers<void>();
			const seatEnv = (): Readonly<Record<string, string>> => ({
				...(req.env ?? {}),
				TALLY_SEAT_ID: seatId,
				TALLY_AGENDA_ROOT: req.agendaRootKey ?? req.agendaId,
				TALLY_HELD_RESOURCES: formatHeldResourcesEnv(currentHeldResources),
			});
			const markHandoff = (next: SeatHandoff): void => {
				handoff = next;
				if (handoffTimer === null) {
					handoffTimer = setTimeout(() => {
						handoffTimer = null;
						handoffReady.resolve();
					}, 20);
				}
			};
			const handlers: SeatToolHandlers = {
				async seat() {
					return { ok: true, value: await req.seatContext() };
				},
				openPr: (input) =>
					req.onOpenPr !== undefined
						? req.onOpenPr(input)
						: Promise.resolve({ ok: false, error: "tally_open_pr is not available for this seat" }),
				fileIssue: (input) =>
					req.onFileIssue !== undefined
						? req.onFileIssue(input)
						: Promise.resolve({ ok: false, error: "tally_file_issue is not available for this seat" }),
				fileUpstreamIssue: (input) =>
					req.onFileUpstreamIssue !== undefined
						? req.onFileUpstreamIssue(input)
						: Promise.resolve({ ok: false, error: "tally_file_upstream_issue is not available for this seat" }),
				async submit(input) {
					if (handoff !== null) return { ok: false, error: "Seat has already handed off" };
					markHandoff({ kind: "submit", prRef: input.prRef, summary: input.summary });
					return { ok: true, value: JSON.stringify({ ok: true, accepted: "submit" }) };
				},
				async verdict(input) {
					if (handoff !== null) return { ok: false, error: "Seat has already handed off" };
					const posted = await req.onVerdict(input);
					if (!posted.ok) return posted;
					markHandoff({ kind: "verdict", verdict: input.verdict, body: input.body, design: input.design });
					return { ok: true, value: posted.value };
				},
				recordEvidence: (input) =>
					resolvedCheckouts === null
						? Promise.resolve({ ok: false, error: "Worktree has not been initialized" })
						: req.onRecordEvidence(input, resolvedCheckouts, seatEnv()),
				async ask(input) {
					return {
						ok: true,
						value: `Running in unattended daemon mode. Resolve "${input.question}" from repository facts and issue contract; if genuinely ambiguous or blocked, call tally_escalate.`,
					};
				},
				async waitUpstream(input) {
					if (handoff !== null) return { ok: false, error: "Seat has already handed off" };
					if (req.onWaitUpstream === undefined) {
						return { ok: false, error: "tally_wait_upstream is not available for this seat" };
					}
					const verified = await req.onWaitUpstream(input);
					if (!verified.ok) return verified;
					markHandoff({
						kind: "wait_upstream",
						issues: input.issues,
						reason: input.reason,
						...(input.resources !== undefined ? { resources: input.resources } : {}),
					});
					return {
						ok: true,
						value: JSON.stringify({
							ok: true,
							accepted: "wait_upstream",
							issues: input.issues.map(refKey),
							...(input.resources !== undefined ? { resources: input.resources } : {}),
						}),
					};
				},
				async acquireResource(input) {
					if (handoff !== null) return { ok: false, error: "Seat has already handed off" };
					if (req.onAcquireResource === undefined) {
						return { ok: false, error: "tally_acquire_resource is not available for this seat" };
					}
					const decision = await req.onAcquireResource(input);
					if (!decision.ok) return decision;
					if (decision.value.kind === "granted") {
						currentHeldResources = decision.value.heldResources ?? [...new Set([...currentHeldResources, ...input.resources])];
						return {
							ok: true,
							value: JSON.stringify({
								ok: true,
								status: "granted",
								resources: input.resources,
								heldResources: currentHeldResources,
								message: decision.value.message,
							}),
						};
					}
					markHandoff({ kind: "acquire_resource_wait", resources: input.resources, reason: input.reason });
					return {
						ok: true,
						value: JSON.stringify({
							ok: true,
							status: "paused_for_resource",
							resources: input.resources,
							message: decision.value.message,
						}),
					};
				},
				async escalate(input) {
					if (handoff !== null) return { ok: false, error: "Seat has already handed off" };
					markHandoff({ kind: "escalate", reason: input.reason });
					return { ok: true, value: JSON.stringify({ ok: true, accepted: "escalate" }) };
				},
			};

			const opened = await openSeat(req, seatId, worktreeBase, sessionDir, handlers, seatEnv);
			if (!opened.ok) return opened;
			const { worktree, companions, companionPaths, seatWorktreeBase, companionBase, session, cleanupMcp } = opened.value;
			resolvedCheckouts = [worktree.path, ...companions.map((c) => c.path)];

			const seatStartedAt = now();
			const initialHeldNames = normalizeHeldResourceNames(currentHeldResources);
			const seat: ActiveSeat = {
				seatId,
				targetKey: req.targetKey,
				role: req.role,
				harness: req.harness,
				worktree: worktree.path,
				sessionId: session.sessionId(),
				pid: session.pid(),
				revision: req.revision,
				startedAt: seatStartedAt,
				...(initialHeldNames.length > 0 ? { heldResources: initialHeldNames } : {}),
			};
			const abort = new AbortController();
			const entry = { abort, done: Promise.resolve() };
			live.set(seatId, entry);

			const supervise = async (): Promise<void> => {
				let counts = ZERO_COUNTS;
				let outcome: SeatOutcome | null = null;
				const onAbort = () => {
					void session.abort();
				};
				abort.signal.addEventListener("abort", onAbort, { once: true });
				try {
					let nextPrompt = await req.brief(worktree.path, companionPaths);
					for (;;) {
						if (abort.signal.aborted) {
							outcome = { kind: "aborted", reason: String(abort.signal.reason ?? "cancelled"), sessionId: session.sessionId() };
							break;
						}
						if (maxRuntimeMs !== undefined) {
							const elapsedMs = now() - seatStartedAt;
							if (elapsedMs >= maxRuntimeMs) {
								outcome = { kind: "escalated", reason: formatMaxRuntimeReason(elapsedMs, maxRuntimeMs), sessionId: session.sessionId() };
								break;
							}
						}
						const watched = await watchedPrompt(
							session,
							nextPrompt,
							abort.signal,
							handoffReady.promise,
							() => handoff !== null,
							seatStartedAt,
						);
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
						if (watched.kind === "max_runtime_exceeded") {
							outcome = { kind: "escalated", reason: watched.reason, sessionId: session.sessionId() };
							break;
						}
						const action = planRecovery(watched.failure ?? { kind: "no_handoff" }, counts, now(), recovery);
						counts = action.counts;
						if (action.kind === "escalate") {
							outcome = { kind: "escalated", reason: action.reason, sessionId: session.sessionId() };
							break;
						}
						if (action.kind === "backoff_retry") {
							const sleepMs =
								maxRuntimeMs === undefined ? action.delayMs : Math.min(action.delayMs, Math.max(0, seatStartedAt + maxRuntimeMs - now()));
							await sleepAbortable(sleepMs, abort.signal);
						}
						if (maxRuntimeMs !== undefined) {
							const elapsedMs = now() - seatStartedAt;
							if (elapsedMs >= maxRuntimeMs) {
								outcome = { kind: "escalated", reason: formatMaxRuntimeReason(elapsedMs, maxRuntimeMs), sessionId: session.sessionId() };
								break;
							}
						}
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
					if (handoffTimer !== null) {
						clearTimeout(handoffTimer);
						handoffTimer = null;
					}
					abort.signal.removeEventListener("abort", onAbort);
					await session.dispose().catch(() => {});
					await cleanupMcp().catch(() => {});
					await options.worktrees.release(worktree).catch(() => {});
					for (const comp of companions) {
						await options.worktrees.release(comp).catch(() => {});
					}
					await options.worktrees.discardStale(seatWorktreeBase).catch(() => {});
					if (companionBase !== null) await options.worktrees.discardStale(companionBase).catch(() => {});
					live.delete(seatId);
					onDone(seat, outcome ?? { kind: "aborted", reason: "ended", sessionId: seat.sessionId });
				}
			};

			entry.done = supervise();
			return { ok: true, value: seat };
		},

		async discardStale(agendaId) {
			await options.worktrees.discardStale(join(options.dataDir, "worktrees", agendaId));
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
