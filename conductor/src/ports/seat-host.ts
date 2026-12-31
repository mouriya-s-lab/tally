import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { type Ref, type Repo, refKey, repoKey } from "../../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_RECOVERY, planRecovery, type RecoveryPolicy, type SeatFailure, ZERO_COUNTS } from "../domain/recovery.ts";
import { parseResourceSpec } from "../domain/resources.ts";
import type { ActiveSeat, GatewayConfig, HarnessSpec, Millis, Result, SeatConversation, SeatRole } from "../domain/types.ts";
import { HARNESSES, harnessOf } from "../harness/index.ts";
import type { HarnessSession, HarnessTable } from "../harness/strategy.ts";
import { describeBlocked, discardAgendaFolders, type FolderReport, reclaimAgendaFolders } from "./kept-seats.ts";
import { type ConductorMcpServer, startConductorMcpServer } from "./mcp-server.ts";
import type { DirectInput, OrderInput, SeatHandoff, SeatToolHandlers } from "./seat-tools.ts";
import { createSeatWorkspaces, describeContinuation, type SeatWorkspace } from "./seat-workspace.ts";
import { type BranchCheckout, type KeptCheckout, repoLower, type WorktreeManager, type WorktreeSpec } from "./worktrees.ts";

export type EvidenceInput = Parameters<SeatToolHandlers["recordEvidence"]>[0];

export type WaitUpstreamCallbackResult = {
	readonly responseJson: string;
	readonly resolvedIssues: readonly Ref[];
};

export type AcquireResourceOutcome =
	| { readonly kind: "granted"; readonly message: string; readonly heldResources?: readonly string[] }
	| { readonly kind: "would_pause" }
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
	readonly priorConversation?: SeatConversation | null;
	readonly seatContext: () => Promise<string>;
	readonly onShare?: (text: string) => Promise<Result<null, string>>;
	readonly onDirect?: (input: DirectInput) => Promise<Result<string, string>>;
	readonly onOrder?: (input: OrderInput) => Promise<Result<string, string>>;
	readonly submitRefusal?: () => string | null;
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
	}) => Promise<Result<string | WaitUpstreamCallbackResult | undefined, string>>;
	readonly onAcquireResource?: (input: {
		readonly resources: readonly string[];
		readonly reason: string;
		readonly mayPause: boolean;
	}) => Promise<Result<AcquireResourceOutcome, string>>;
};

export type SeatOutcome =
	| { readonly kind: "handed_off"; readonly handoff: SeatHandoff; readonly sessionId: string | null }
	| { readonly kind: "escalated"; readonly reason: string; readonly sessionId: string | null }
	| { readonly kind: "aborted"; readonly reason: string; readonly sessionId: string | null }
	| { readonly kind: "unpublished"; readonly reason: string; readonly sessionId: string | null };

export type UnpublishedLeftovers = { readonly ok: false; readonly error: string; readonly unpublished: true };

export type SeatLaunchResult = Result<ActiveSeat, string> | UnpublishedLeftovers;

export type SeatHost = {
	launch(
		req: SeatLaunchRequest,
		onDone: (seat: ActiveSeat, outcome: SeatOutcome, stopFailures?: readonly string[]) => void,
	): Promise<SeatLaunchResult>;
	reclaim(agendaId: string): Promise<FolderReport>;
	discardAgenda(agendaId: string): Promise<FolderReport>;
	cancelAll(reason?: string, targetKey?: string): Promise<void>;
	dispose(): Promise<void>;
};

export type SeatHostOptions = {
	readonly dataDir: string;
	readonly worktrees: WorktreeManager;
	readonly gateway: GatewayConfig;
	readonly idleTimeoutMs: number;
	readonly toolTimeoutMs?: number;
	readonly maxRuntimeMs?: number;
	readonly harnesses?: HarnessTable;
	readonly recovery?: RecoveryPolicy;
	readonly abortGraceMs?: number;
	readonly now?: () => Millis;
};

type OpenedSeat = {
	readonly workspace: SeatWorkspace;
	readonly session: HarnessSession;
	readonly preface: string;
	readonly stopFailures: readonly string[];
	close(): Promise<readonly string[]>;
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

const COMMIT_SUBJECT_LIMIT = 72;

function submitCommitMessage(summary: string): string {
	const text = summary.trim();
	const firstLine = text.split("\n", 1)[0]?.trimEnd() ?? "";
	if (firstLine.length <= COMMIT_SUBJECT_LIMIT) return text.replace(/^[^\n]*\n+/, `${firstLine}\n\n`);
	return `${firstLine.slice(0, COMMIT_SUBJECT_LIMIT - 1).trimEnd()}…\n\n${text}`;
}

type PublishActivity = { running: number; lastEndedAt: Millis };

type LiveSeat = {
	readonly targetKey: string;
	readonly abort: AbortController;
	readonly done: Promise<void>;
	readonly branch: SeatBranch | null;
	readonly priorFolder: string | null;
};

type SeatBranch = { readonly repo: string; readonly name: string };

function branchOf(spec: WorktreeSpec): SeatBranch | null {
	return spec.kind === "branch" ? { repo: repoLower(spec.repo), name: spec.branchName } : null;
}

type WatchedPromptOutcome =
	{ readonly kind: "done"; readonly failure: SeatFailure | null } | { readonly kind: "max_runtime_exceeded"; readonly reason: string };

export function createSeatHost(options: SeatHostOptions): SeatHost {
	const now = options.now ?? Date.now;
	const harnesses = options.harnesses ?? HARNESSES;
	const workspaces = createSeatWorkspaces({ dataDir: options.dataDir, worktrees: options.worktrees, harnesses });
	const recovery = options.recovery ?? DEFAULT_RECOVERY;
	const abortGraceMs = options.abortGraceMs ?? 10_000;
	const toolTimeoutMs = Math.max(options.idleTimeoutMs, options.toolTimeoutMs ?? options.idleTimeoutMs * 3);
	const maxRuntimeMs = options.maxRuntimeMs;
	const watchMs = Math.max(20, Math.min(10_000, Math.floor(options.idleTimeoutMs / 4)));
	const live = new Map<string, LiveSeat>();
	let mcpPromise: Promise<ConductorMcpServer> | null = null;
	let disposed = false;

	const keptConversation = (req: SeatLaunchRequest): SeatConversation | null =>
		harnessOf(req.harness, harnesses).seatFolder === "kept" ? (req.priorConversation ?? null) : null;

	const openSeat = async (
		req: SeatLaunchRequest,
		seatId: string,
		handlers: SeatToolHandlers,
		seatEnv: () => Readonly<Record<string, string>>,
	): Promise<Result<OpenedSeat, string> | UnpublishedLeftovers> => {
		const strategy = harnessOf(req.harness, harnesses);
		const openIn = ({ folder, worktree }: SeatWorkspace, resume: string | null) =>
			strategy.open(
				{
					dataDir: options.dataDir,
					agendaId: req.agendaId,
					seatId,
					role: req.role,
					folder,
					cwd: worktree.path,
					resume,
					gateway: options.gateway,
					handlers,
					seatEnv,
					mcp() {
						mcpPromise ??= startConductorMcpServer();
						return mcpPromise;
					},
					now,
				},
				req.harness,
			);

		const stopFailures: string[] = [];
		const prior = keptConversation(req);
		const branch = branchOf(req.worktreeSpec);
		const others = () => [...live].filter(([id]) => id !== seatId);
		if (branch !== null && others().some(([, other]) => other.branch?.name === branch.name && other.branch.repo === branch.repo)) {
			return { ok: false, error: `Another running seat works on ${branch.name} in ${branch.repo}` };
		}
		const left = await workspaces.publishLeftovers(req, prior?.folder ?? null, (folder) =>
			others().some(([id, other]) => basename(folder) === id || folder === other.priorFolder),
		);
		const refuse = (): UnpublishedLeftovers => ({
			ok: false,
			error: [...left.map((kept) => describeBlocked(kept, false)), ...stopFailures].join("; "),
			unpublished: true,
		});
		const own = left.find((kept) => kept.folder === prior?.folder && kept.branch === branch?.name);
		if (left.some((kept) => kept !== own)) return refuse();
		if (prior !== null) {
			const kept = await workspaces.refresh(req, prior);
			if (!kept.ok) return kept;
			if (kept.value !== null) {
				const { workspace } = kept.value;
				const resumed = await openIn(workspace, prior.sessionId);
				if (resumed.ok) {
					const preface = `${describeContinuation(kept.value, own)}\n\n`;
					return { ok: true, value: { workspace, session: resumed.value, preface, stopFailures, close: async () => [] } };
				}
				if (resumed.error.kind === "failed") return { ok: false, error: resumed.error.error };
				if (resumed.error.stopFailure !== null) stopFailures.push(resumed.error.stopFailure);
			}
		}

		if (own !== undefined) return refuse();
		const prepared = await workspaces.prepare(req, seatId, strategy.seatFolder);
		if (!prepared.ok) return { ok: false, error: [prepared.error, ...stopFailures].join("; ") };
		const workspace = prepared.value;
		const opened = await openIn(workspace, null);
		if (!opened.ok) {
			return { ok: false, error: [opened.error.error, ...(await workspace.discard()), ...stopFailures].join("; ") };
		}
		const close = async (): Promise<readonly string[]> => (strategy.seatFolder === "per_seat" ? workspace.discard() : []);
		return { ok: true, value: { workspace, session: opened.value, preface: "", stopFailures, close } };
	};

	const watchedPrompt = async (
		session: HarnessSession,
		text: string,
		stopSession: () => Promise<void>,
		signal: AbortSignal,
		handoffReady: Promise<void>,
		hasHandoff: () => boolean,
		seatStartedAt: Millis,
		publishes: Readonly<PublishActivity>,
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
					if (graceful === null) await stopSession();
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
				await stopSession();
				const settled = await raceWithTimeout(turn, 500);
				return { kind: "done", failure: settled?.failure ?? null };
			}
			if (signal.aborted) {
				const graceful = await raceWithTimeout(turn, abortGraceMs);
				if (graceful !== null) return { kind: "done", failure: graceful.failure };
				await stopSession();
				const settled = await raceWithTimeout(turn, 500);
				return { kind: "done", failure: settled?.failure ?? null };
			}
			if (maxRuntimeMs !== undefined) {
				const elapsedMs = now() - seatStartedAt;
				if (elapsedMs >= maxRuntimeMs) {
					void session.abort().catch(() => {});
					const graceful = await raceWithTimeout(turn, abortGraceMs);
					if (graceful === null) await stopSession();
					return { kind: "max_runtime_exceeded", reason: formatMaxRuntimeReason(elapsedMs, maxRuntimeMs) };
				}
			}
			const effectiveIdleLimitMs = session.activeTools() + publishes.running > 0 ? toolTimeoutMs : options.idleTimeoutMs;
			const idleMs = now() - Math.max(session.lastEventAt(), publishes.lastEndedAt);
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

			let handoff: SeatHandoff | null = null;
			let resolvedCheckouts: readonly string[] | null = null;
			let branchCheckout: BranchCheckout | null = null;
			let currentHeldResources: readonly string[] = req.heldResources ?? [];
			let handoffTimer: ReturnType<typeof setTimeout> | null = null;
			const handoffReady = Promise.withResolvers<void>();
			const seatEnv = (): Readonly<Record<string, string>> => ({
				...(req.env ?? {}),
				TALLY_SEAT_ID: seatId,
				TALLY_AGENDA_ROOT: req.agendaRootKey ?? req.agendaId,
				TALLY_HELD_RESOURCES: formatHeldResourcesEnv(currentHeldResources),
			});
			let seatEnded = false;
			let publishChain: Promise<unknown> = Promise.resolve();
			const publishes: PublishActivity = { running: 0, lastEndedAt: 0 };
			const publish = async (user: "live_seat" | "none", message: string): Promise<KeptCheckout | null> => {
				const checkout = branchCheckout;
				if (checkout === null) return null;
				publishes.running += 1;
				const published = publishChain.then(() => options.worktrees.publish(checkout, user, message));
				publishChain = published;
				const kept = await published;
				publishes.running -= 1;
				publishes.lastEndedAt = now();
				return kept;
			};
			const seatCommitMessage = `chore: save ${req.role} work for ${req.targetKey}`;
			const refuseTool = (): Result<never, string> | null => {
				if (handoff !== null) return { ok: false, error: "Seat has already handed off" };
				return seatEnded ? { ok: false, error: "Seat has already ended" } : null;
			};
			const publishForTool = async (tool: string, message = seatCommitMessage): Promise<Result<never, string> | null> => {
				const kept = await publish("live_seat", message);
				if (kept === null) return refuseTool();
				return {
					ok: false,
					error: `${tool} was not carried out, because the work in ${kept.path} could not be committed and pushed to ${kept.branch}. Fix the cause and call ${tool} again.\n${kept.reason}`,
				};
			};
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
				direct: (input) =>
					req.onDirect !== undefined
						? req.onDirect(input)
						: Promise.resolve({ ok: false, error: "tally_direct is not available for this seat" }),
				order: (input) =>
					req.onOrder !== undefined
						? req.onOrder(input)
						: Promise.resolve({ ok: false, error: "tally_order is not available for this seat" }),
				async openPr(input) {
					if (req.onOpenPr === undefined) return { ok: false, error: "tally_open_pr is not available for this seat" };
					return (await publishForTool("tally_open_pr")) ?? req.onOpenPr(input);
				},
				fileIssue: (input) =>
					req.onFileIssue !== undefined
						? req.onFileIssue(input)
						: Promise.resolve({ ok: false, error: "tally_file_issue is not available for this seat" }),
				fileUpstreamIssue: (input) =>
					req.onFileUpstreamIssue !== undefined
						? req.onFileUpstreamIssue(input)
						: Promise.resolve({ ok: false, error: "tally_file_upstream_issue is not available for this seat" }),
				async submit(input) {
					const unfinished = req.submitRefusal?.() ?? null;
					if (unfinished !== null) return { ok: false, error: unfinished };
					const refused = refuseTool() ?? (await publishForTool("tally_submit", submitCommitMessage(input.summary)));
					if (refused !== null) return refused;
					if (req.role === "env_prep") {
						const shared = await req.onShare?.(input.summary);
						if (shared !== undefined && !shared.ok) return shared;
					}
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
				async waitUpstream(input) {
					if (handoff !== null) return { ok: false, error: "Seat has already handed off" };
					if (req.onWaitUpstream === undefined) {
						return { ok: false, error: "tally_wait_upstream is not available for this seat" };
					}
					const refused = await publishForTool("tally_wait_upstream");
					if (refused !== null) return refused;
					const verified = await req.onWaitUpstream(input);
					if (!verified.ok) return verified;
					const resolvedIssues =
						verified.value !== undefined && typeof verified.value !== "string" ? verified.value.resolvedIssues : input.issues;
					const responseJson =
						verified.value === undefined
							? JSON.stringify({
									ok: true,
									accepted: "wait_upstream",
									issues: resolvedIssues.map(refKey),
									...(input.resources !== undefined ? { resources: input.resources } : {}),
								})
							: typeof verified.value === "string"
								? verified.value
								: verified.value.responseJson;
					markHandoff({
						kind: "wait_upstream",
						issues: resolvedIssues,
						reason: input.reason,
						...(input.resources !== undefined ? { resources: input.resources } : {}),
					});
					return {
						ok: true,
						value: responseJson,
					};
				},
				async acquireResource(input) {
					if (handoff !== null) return { ok: false, error: "Seat has already handed off" };
					if (req.onAcquireResource === undefined) {
						return { ok: false, error: "tally_acquire_resource is not available for this seat" };
					}
					let decision = await req.onAcquireResource({ ...input, mayPause: req.worktreeSpec.kind !== "branch" });
					if (decision.ok && decision.value.kind === "would_pause") {
						const refused = await publishForTool("tally_acquire_resource");
						if (refused !== null) return refused;
						decision = await req.onAcquireResource({ ...input, mayPause: true });
					}
					if (!decision.ok) return decision;
					if (decision.value.kind === "would_pause")
						return { ok: false, error: "The resource request was not decided; call the tool again" };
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
				async requestEnvironment(input) {
					const refused = refuseTool();
					if (refused !== null) return refused;
					const shared = await req.onShare?.(input.reason);
					if (shared !== undefined && !shared.ok) return shared;
					markHandoff({ kind: "request_environment", reason: input.reason });
					return { ok: true, value: JSON.stringify({ ok: true, accepted: "request_environment" }) };
				},
				async share(input) {
					if (req.onShare === undefined) return { ok: false, error: "tally_share is not available for this seat" };
					const shared = await req.onShare(input.text);
					return shared.ok ? { ok: true, value: JSON.stringify({ ok: true, shared: true }) } : shared;
				},
				async escalate(input) {
					if (handoff !== null) return { ok: false, error: "Seat has already handed off" };
					await publish("live_seat", seatCommitMessage);
					const refused = refuseTool();
					if (refused !== null) return refused;
					markHandoff({ kind: "escalate", reason: input.reason });
					return { ok: true, value: JSON.stringify({ ok: true, accepted: "escalate" }) };
				},
			};

			const abort = new AbortController();
			const ended = Promise.withResolvers<void>();
			const branch = branchOf(req.worktreeSpec);
			live.set(seatId, {
				targetKey: req.targetKey,
				abort,
				done: ended.promise,
				branch,
				priorFolder: keptConversation(req)?.folder ?? null,
			});
			const opened = await openSeat(req, seatId, handlers, seatEnv).catch((error) => ({
				ok: false as const,
				error: error instanceof Error ? error.message : String(error),
			}));
			if (!opened.ok) {
				live.delete(seatId);
				ended.resolve();
				return opened;
			}
			const { workspace, session, preface, close } = opened.value;
			const stopFailures = new Set(opened.value.stopFailures);
			const stopSession = async (): Promise<void> => {
				const stopped = await session
					.dispose()
					.catch((error): Result<null, string> => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
				if (!stopped.ok) stopFailures.add(stopped.error);
			};
			const { worktree, companionPaths } = workspace;
			resolvedCheckouts = [worktree.path, ...Object.values(companionPaths)];
			if (branch !== null) {
				branchCheckout = { folder: workspace.folder, path: worktree.path, repo: branch.repo, branch: branch.name };
			}

			const seatStartedAt = now();
			const initialHeldNames = normalizeHeldResourceNames(currentHeldResources);
			const seat: ActiveSeat = {
				seatId,
				targetKey: req.targetKey,
				role: req.role,
				harness: req.harness,
				repo: repoKey(req.worktreeSpec.repo),
				folder: workspace.folder,
				worktree: worktree.path,
				sessionId: session.sessionId(),
				pid: session.pid(),
				revision: req.revision,
				startedAt: seatStartedAt,
				...(initialHeldNames.length > 0 ? { heldResources: initialHeldNames } : {}),
			};
			const supervise = async (): Promise<void> => {
				let counts = ZERO_COUNTS;
				let outcome: SeatOutcome | null = null;
				const onAbort = () => {
					void session.abort().catch(() => {});
				};
				abort.signal.addEventListener("abort", onAbort, { once: true });
				try {
					await Bun.sleep(0);
					const brief = abort.signal.aborted ? "" : await req.brief(worktree.path, companionPaths);
					let nextPrompt = `${preface}${brief}`;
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
							stopSession,
							abort.signal,
							handoffReady.promise,
							() => handoff !== null,
							seatStartedAt,
							publishes,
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
					seatEnded = true;
					await stopSession();
					let ended: SeatOutcome = outcome ?? { kind: "aborted", reason: "ended", sessionId: seat.sessionId };
					const kept = await publish("none", seatCommitMessage);
					if (kept === null) {
						for (const failure of await close()) stopFailures.add(failure);
					} else {
						const endedWith = ended.kind === "handed_off" ? ended.handoff.kind : ended.reason;
						const continues = harnessOf(req.harness, harnesses).seatFolder === "kept" && ended.sessionId !== null;
						const reason = `${describeBlocked(kept, continues)}. The seat ended with: ${endedWith}`;
						ended = { kind: "unpublished", reason, sessionId: ended.sessionId };
					}
					live.delete(seatId);
					onDone(seat, ended, [...stopFailures]);
				}
			};

			void supervise().finally(ended.resolve);
			return { ok: true, value: seat };
		},

		async reclaim(agendaId) {
			return reclaimAgendaFolders({ dataDir: options.dataDir, agendaId }, options.worktrees, harnesses);
		},

		async discardAgenda(agendaId) {
			return discardAgendaFolders({ dataDir: options.dataDir, agendaId }, options.worktrees, harnesses);
		},

		async cancelAll(reason = "conductor shutting down", targetKey) {
			const entries = [...live.values()].filter((entry) => targetKey === undefined || entry.targetKey === targetKey);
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
