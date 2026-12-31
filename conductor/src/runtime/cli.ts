#!/usr/bin/env bun
import { mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
	collectExternalDependencies,
	conductorHolder,
	describeClaim,
	hasBugLabel,
	issueState,
	loadTallyGraph,
	parseRef,
	parseRepo,
	type Ref,
	refKey,
	repoKey,
	sameHolder,
	type TallyGraph,
} from "../../../skills/gh-contract/src/contract/index.ts";
import { applyMetaToLaunch, launchToCliArgs, mergeAgendaLaunch, parseIssueConductorMeta } from "../domain/issue-meta.ts";
import { forgetConversations, lastProgressAt, openProblems, pauseAgenda, retryAgenda, stopAgenda } from "../domain/machine.ts";
import { externalWaits, parkedOn } from "../domain/order.ts";
import { normalizeResources, validateResourceScopesAcrossPool } from "../domain/resources.ts";
import { type AgendaLaunch, type AgendaState, type ConductorPolicy, EMPTY_LAUNCH, type HarnessSpec, type Result } from "../domain/types.ts";
import { HARNESS_FORMS, parseHarnessSpec } from "../harness/index.ts";
import { isProcessAlive, killProcessTree, signalProcess } from "../ports/flock.ts";
import { describeReport, describeUnpublished, discardAgendaFolders, reclaimAgendaFolders } from "../ports/kept-seats.ts";
import { createSeatHost } from "../ports/seat-host.ts";
import { createLiveTallyContractPort, type TallyContractPort } from "../ports/tally-contract.ts";
import { createWorktreeManager } from "../ports/worktrees.ts";
import {
	applyWorkspaceConfigToLaunch,
	defaultResourcesForRepo,
	expandPath,
	loadConductorConfig,
	loadEffectiveEnvironments,
	loadWorkspaceConductorConfig,
	mergeRepoResources,
} from "./config.ts";
import { runAgendaDaemon } from "./daemon.ts";
import {
	formatConductorStatsText,
	loadAgendaHistory,
	parseSinceOption,
	recordAgendaHistory,
	summarizeConductorHistory,
} from "./history.ts";
import {
	enqueuePoolEntry,
	loadPoolState,
	notifyLauncherPoolTick,
	type PoolReconcileResult,
	reconcilePool,
	removePoolEntry,
	setPoolMaxParallel,
} from "./pool.ts";
import {
	acquireAgendaLock,
	agendaIdForRef,
	agendaLockHolder,
	appendAgendaEvent,
	currentConductorCodeRev,
	daemonLogPath,
	listAgendas,
	loadAgendaState,
	readAgendaEvents,
	saveAgendaState,
} from "./store.ts";

const HELP = `tally-conductor — standalone daemon issue processor for tally

Usage:
  tally-conductor run <owner/repo#N> [--config PATH] [--harness ${HARNESS_FORMS.join("|")}] [--prompts-dir DIR] [--workspace DIR] [--auto-replay-evidence|--no-auto-replay-evidence] [--env K=V] [--once] [--json]
  tally-conductor start <owner/repo#N> [--config PATH] [--harness ${HARNESS_FORMS.join("|")}] [--prompts-dir DIR] [--workspace DIR] [--auto-replay-evidence|--no-auto-replay-evidence] [--env K=V] [--json]
  tally-conductor pause [<owner/repo#N>] [--all] [--force] [--grace-ms N] [--config PATH] [--json]
  tally-conductor resume [<owner/repo#N>] [--all] [--max-parallel N] [--config PATH] [--json]
  tally-conductor retry <owner/repo#N> [--config PATH] [--json]
  tally-conductor status <owner/repo#N> [--config PATH] [--json]
  tally-conductor ls [--config PATH] [--json]
  tally-conductor stop [<owner/repo#N>] [--all] [--force] [--grace-ms N] [--config PATH] [--json]
  tally-conductor logs <owner/repo#N> [--tail N] [--config PATH]
  tally-conductor stats [--since <Nd|Nh|ISO>] [--repo <owner/repo>] [--config PATH] [--json]
  tally-conductor config [--config PATH] [--workspace DIR] [--json]
  tally-conductor queue add <owner/repo#N> [--after <owner/repo#M>]... [--resource <tag>]... [--priority] [--harness ...] [--prompts-dir DIR] [--workspace DIR] [--auto-replay-evidence|--no-auto-replay-evidence] [--env K=V]... [--config PATH] [--json]
  tally-conductor queue ls [--config PATH] [--json]
  tally-conductor queue rm <owner/repo#N> [--config PATH] [--json]
  tally-conductor queue parallel <N> [--config PATH] [--json]
  tally-conductor queue tick [--config PATH] [--json]

  pause          gracefully pause running agenda(s) and force-kill all processes after grace timeout (or immediately with --force)
  resume         restart paused or interrupted agenda(s) from persisted per-tree state and launch config
  run --once     reconcile against GitHub once and save state (--json prints it); no seats or actions
  retry          clear open problems and retry budgets of a stopped/paused agenda, then start its daemon
  stats          summarize archived terminal agenda history, durations, rework cycles, and seat token/cost usage
  queue          manage the persistent multi-tree scheduling pool (add, ls, rm, parallel, tick)

  --harness      also accepts a JSON object to set a model and effort, where the harness has them: '{"kind":"<harness>","model":"<provider/id>","effort":"low"}'`;

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

type ParsedArgs = {
	readonly positional: string[];
	readonly values: Map<string, string>;
	readonly multi: Map<string, string[]>;
	readonly env: Record<string, string>;
	readonly bools: Set<string>;
};

function parseArgs(argv: readonly string[]): ParsedArgs {
	const valued = new Set([
		"--config",
		"--harness",
		"--prompts-dir",
		"--workspace",
		"--tail",
		"--grace-ms",
		"--max-parallel",
		"--since",
		"--repo",
	]);
	const repeatable = new Set(["--after", "--resource"]);
	const bools = new Set([
		"--once",
		"--json",
		"--all",
		"--force",
		"--priority",
		"--auto-replay-evidence",
		"--no-auto-replay-evidence",
		"--help",
		"-h",
	]);
	const out: ParsedArgs = { positional: [], values: new Map(), multi: new Map(), env: {}, bools: new Set() };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i]!;
		if (arg === "--env") {
			const pair = argv[i + 1];
			if (pair === undefined) throw new Error("--env requires KEY=VALUE");
			const eq = pair.indexOf("=");
			if (eq <= 0) throw new Error(`--env requires KEY=VALUE, got: ${pair}`);
			const key = pair.slice(0, eq);
			if (!ENV_KEY.test(key)) throw new Error(`Invalid environment variable name: ${key}`);
			out.env[key] = pair.slice(eq + 1);
			i += 1;
		} else if (repeatable.has(arg)) {
			const val = argv[i + 1];
			if (val === undefined) throw new Error(`${arg} requires a value`);
			const prev = out.multi.get(arg) ?? [];
			prev.push(val);
			out.multi.set(arg, prev);
			i += 1;
		} else if (valued.has(arg)) {
			const val = argv[i + 1];
			if (val === undefined) throw new Error(`${arg} requires a value`);
			out.values.set(arg, val);
			i += 1;
		} else if (bools.has(arg)) {
			out.bools.add(arg);
		} else if (arg.startsWith("--")) {
			throw new Error(`Unknown option: ${arg}`);
		} else {
			out.positional.push(arg);
		}
	}
	return out;
}

function extractCliLaunch(args: ParsedArgs): AgendaLaunch {
	let harness: HarnessSpec | null = null;
	const harnessArg = args.values.get("--harness");
	if (harnessArg !== undefined) {
		const parsed = parseHarnessSpec(harnessArg, "--harness");
		if (!parsed.ok) throw new Error(parsed.error);
		harness = parsed.value;
	}
	const enableReplay = args.bools.has("--auto-replay-evidence");
	const disableReplay = args.bools.has("--no-auto-replay-evidence");
	if (enableReplay && disableReplay) {
		throw new Error("Cannot specify both --auto-replay-evidence and --no-auto-replay-evidence");
	}
	const autoReplayEvidence = enableReplay ? true : disableReplay ? false : undefined;
	const promptsArg = args.values.get("--prompts-dir");
	const workspaceArg = args.values.get("--workspace");
	const configArg = args.values.get("--config");
	return {
		configPath: configArg !== undefined ? expandPath(configArg) : null,
		harness,
		promptsDir: promptsArg !== undefined ? expandPath(promptsArg) : null,
		workspace: workspaceArg !== undefined ? expandPath(workspaceArg) : null,
		repos: {},
		env: { ...args.env },
		...(autoReplayEvidence !== undefined ? { autoReplayEvidence } : {}),
	};
}

function applyPolicyOverrides(policy: ConductorPolicy, launch: AgendaLaunch): ConductorPolicy {
	return {
		...policy,
		...(launch.autoReplayEvidence !== undefined ? { autoReplayEvidence: launch.autoReplayEvidence } : {}),
		routing: {
			...policy.routing,
			...(launch.harness !== null ? { defaultHarness: launch.harness } : {}),
			...(launch.promptsDir !== null ? { promptsDir: launch.promptsDir } : {}),
		},
	};
}

function parsePositiveInt(raw: string | undefined, name: string, fallback: number): number {
	if (raw === undefined) return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
	return n;
}

export async function spawnDetachedConductor(options: {
	readonly reference: string;
	readonly dataDir: string;
	readonly configPath?: string;
	readonly extraArgs?: readonly string[];
	readonly cliEntry?: string;
	readonly waitForLockMs?: number;
}): Promise<
	| { readonly kind: "started"; readonly pid: number; readonly logPath: string }
	| { readonly kind: "existing"; readonly pid: number; readonly logPath: string }
> {
	const ref = parseRef(options.reference);
	if (ref === null) throw new Error(`Invalid issue reference: ${options.reference}`);
	const agendaId = agendaIdForRef(ref);
	const existing = await agendaLockHolder(options.dataDir, agendaId);
	if (existing !== null) {
		return { kind: "existing", pid: existing.pid, logPath: existing.logPath };
	}
	const logPath = daemonLogPath(options.dataDir, agendaId);
	await mkdir(dirname(logPath), { recursive: true, mode: 0o700 });
	const logFile = await open(logPath, "a", 0o600);
	const cliEntry = options.cliEntry ?? fileURLToPath(import.meta.url);
	const argv = [
		process.execPath,
		cliEntry,
		"run",
		refKey(ref),
		...(options.configPath ? ["--config", options.configPath] : []),
		...(options.extraArgs ?? []),
	];
	let child: Bun.Subprocess<"ignore", number, number>;
	try {
		child = Bun.spawn(argv, {
			stdin: "ignore",
			stdout: logFile.fd,
			stderr: logFile.fd,
			detached: true,
		});
		child.unref();
	} finally {
		await logFile.close();
	}

	const waitMs = options.waitForLockMs ?? 5_000;
	if (waitMs > 0) {
		const deadline = Date.now() + waitMs;
		while (Date.now() < deadline) {
			const holder = await agendaLockHolder(options.dataDir, agendaId);
			if (holder !== null && holder.pid > 0) {
				return { kind: "started", pid: holder.pid, logPath: holder.logPath };
			}
			if (child.exitCode !== null) {
				if (child.exitCode !== 0) {
					throw new Error(`Daemon for ${refKey(ref)} exited with code ${child.exitCode}; inspect ${logPath}`);
				}
				break;
			}
			await Bun.sleep(25);
		}
	}
	return { kind: "started", pid: child.pid, logPath };
}

export type HaltOutcome =
	| {
			readonly kind: "paused" | "stopped";
			readonly rootKey: string;
			readonly pid: number | null;
			readonly forced: boolean;
			readonly stopFailures: readonly string[];
	  }
	| {
			readonly kind: "already";
			readonly status: "paused" | "stopped";
			readonly rootKey: string;
			readonly stopFailures: readonly string[];
	  }
	| { readonly kind: "not_found"; readonly rootKey: string };

async function waitProcessesDead(dataDir: string, agendaId: string, pids: readonly number[], timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const holder = await agendaLockHolder(dataDir, agendaId);
		const anyAlive = pids.some(isProcessAlive);
		if (holder === null && !anyAlive) return true;
		if (Date.now() >= deadline) return false;
		await Bun.sleep(25);
	}
}

export async function haltAgenda(options: {
	readonly dataDir: string;
	readonly ref: Ref;
	readonly mode: "pause" | "stop";
	readonly force: boolean;
	readonly graceMs: number;
	readonly releaseLocks?: boolean;
	readonly contract?: Pick<
		TallyContractPort,
		"loadGraph" | "openHeldTransitPrs" | "releaseTransitTransaction" | "readClaim" | "releaseClaim"
	>;
}): Promise<HaltOutcome> {
	const rootKey = refKey(options.ref);
	const agendaId = agendaIdForRef(options.ref);
	const holder = await agendaLockHolder(options.dataDir, agendaId);
	const before = await loadAgendaState(options.dataDir, agendaId);
	const beforeState = before.ok ? before.value : null;

	if (holder === null && beforeState === null) {
		return { kind: "not_found", rootKey };
	}
	const targetStatus = options.mode === "pause" ? "paused" : "stopped";
	const contract = options.contract ?? createLiveTallyContractPort();
	const claimHolder = conductorHolder(options.dataDir);
	const releaseAgendaClaim = async (): Promise<void> => {
		try {
			const outcome = await contract.releaseClaim(options.ref, claimHolder);
			if (outcome.kind === "released") {
				await appendAgendaEvent(options.dataDir, agendaId, {
					kind: "claim_released",
					target: rootKey,
					detail: describeClaim(outcome.claim),
				});
			}
		} catch (error) {
			await appendAgendaEvent(options.dataDir, agendaId, {
				kind: "claim_release_failed",
				target: rootKey,
				detail: error instanceof Error ? error.message : String(error),
			});
		}
	};
	const stopSeats = async (): Promise<readonly string[]> => {
		const worktrees = createWorktreeManager(`${options.dataDir}/repos`);
		const scope = { dataDir: options.dataDir, agendaId };
		const report = await (options.mode === "stop" ? discardAgendaFolders : reclaimAgendaFolders)(scope, worktrees);
		const events = [
			...report.failures.map((detail) => ({ kind: "harness_stop_failed", detail })),
			...report.unpublished.map((kept) => ({ kind: "seat_unpublished", detail: describeUnpublished(kept) })),
		];
		for (const event of events) await appendAgendaEvent(options.dataDir, agendaId, event);
		return describeReport(report);
	};
	if (holder === null && beforeState !== null && beforeState.status === targetStatus && options.releaseLocks !== true) {
		const lock = await acquireAgendaLock(options.dataDir, agendaId, rootKey);
		if (!lock.ok) return { kind: "already", status: targetStatus, rootKey, stopFailures: [] };
		try {
			const stopFailures = await stopSeats();
			if (options.mode === "stop") {
				await saveAgendaState(options.dataDir, forgetConversations(beforeState));
				await releaseAgendaClaim();
			}
			return { kind: "already", status: targetStatus, rootKey, stopFailures };
		} finally {
			await lock.value.release();
		}
	}

	const childPids =
		beforeState === null
			? []
			: Object.values(beforeState.activeSeats)
					.map((s) => s.pid)
					.filter((pid): pid is number => pid !== null && pid > 0);
	const trackedPids = [...(holder !== null && holder.pid > 0 ? [holder.pid] : []), ...childPids];
	let forced = false;

	if (holder !== null && holder.pid > 0) {
		if (!options.force) {
			signalProcess(holder.pid, options.mode === "pause" ? "SIGUSR1" : "SIGTERM");
			const exited = await waitProcessesDead(options.dataDir, agendaId, trackedPids, options.graceMs);
			if (!exited) {
				forced = true;
				const latest = await loadAgendaState(options.dataDir, agendaId);
				const latestChildPids =
					latest.ok && latest.value !== null
						? Object.values(latest.value.activeSeats)
								.map((s) => s.pid)
								.filter((pid): pid is number => pid !== null && pid > 0)
						: [];
				const allChildren = [...new Set([...childPids, ...latestChildPids])];
				killProcessTree({ pid: holder.pid, pgid: holder.pgid, childPids: allChildren }, "SIGKILL");
				await waitProcessesDead(options.dataDir, agendaId, [holder.pid, ...allChildren], 5_000);
			}
		} else {
			forced = true;
			killProcessTree({ pid: holder.pid, pgid: holder.pgid, childPids }, "SIGKILL");
			await waitProcessesDead(options.dataDir, agendaId, trackedPids, 5_000);
		}
	} else if (childPids.length > 0) {
		forced = true;
		for (const pid of childPids) signalProcess(pid, "SIGKILL");
		await waitProcessesDead(options.dataDir, agendaId, childPids, 3_000);
	}

	let stopFailures: readonly string[] = [];
	const lock = await acquireAgendaLock(options.dataDir, agendaId, rootKey);
	if (lock.ok) {
		try {
			stopFailures = await stopSeats();
			const loaded = await loadAgendaState(options.dataDir, agendaId);
			if (loaded.ok && loaded.value !== null) {
				const releaseLocks = options.releaseLocks ?? true;
				const shouldReleaseLocks =
					loaded.value.transit.stage.kind !== "done" &&
					(options.releaseLocks === true || (releaseLocks && loaded.value.status !== targetStatus));
				if (shouldReleaseLocks) {
					try {
						const claim = await contract.readClaim(options.ref);
						const heldElsewhere = claim !== null && !sameHolder(claim.holder, claimHolder);
						const heldPrs = heldElsewhere ? [] : await contract.openHeldTransitPrs(await contract.loadGraph(options.ref));
						if (heldPrs.length > 0) {
							await contract.releaseTransitTransaction(heldPrs);
							await appendAgendaEvent(options.dataDir, agendaId, {
								kind: "transit_locks_released",
								target: loaded.value.transit.key,
								detail: heldPrs.map(refKey).join(", "),
							});
						}
					} catch (error) {
						await appendAgendaEvent(options.dataDir, agendaId, {
							kind: "transit_locks_release_failed",
							target: loaded.value.transit.key,
							detail: error instanceof Error ? error.message : String(error),
						});
					}
				}
				if (loaded.value.status !== targetStatus) {
					const now = Date.now();
					const next: AgendaState =
						options.mode === "pause" ? pauseAgenda(loaded.value, now) : forgetConversations(stopAgenda(loaded.value, now));
					await saveAgendaState(options.dataDir, next);
					const stopDetail = forced ? `force-killed all processes and marked ${targetStatus}` : `marked ${targetStatus}`;
					await appendAgendaEvent(options.dataDir, agendaId, {
						kind: options.mode === "pause" ? "daemon_paused" : "daemon_stopped",
						detail: stopDetail,
					});
					if (options.mode === "stop") {
						await recordAgendaHistory({
							dataDir: options.dataDir,
							state: next,
							outcome: "stopped",
							reason: stopDetail,
							finishedAt: next.updatedAt,
						}).catch(() => {});
					}
				} else if (options.mode === "stop") {
					await saveAgendaState(options.dataDir, forgetConversations(loaded.value));
				}
				if (options.mode === "stop") await releaseAgendaClaim();
			}
		} finally {
			await lock.value.release();
		}
	}

	return { kind: targetStatus, rootKey, pid: holder?.pid ?? null, forced, stopFailures };
}

export type ResumeOutcome =
	| { readonly kind: "resumed"; readonly rootKey: string; readonly pid: number; readonly logPath: string }
	| { readonly kind: "existing"; readonly rootKey: string; readonly pid: number; readonly logPath: string }
	| { readonly kind: "deferred"; readonly rootKey: string; readonly reason: string }
	| { readonly kind: "skipped"; readonly rootKey: string; readonly reason: string };

export async function resumeAgendas(options: {
	readonly dataDir: string;
	readonly target: Ref | null;
	readonly maxParallel: number | null;
	readonly configPathOverride?: string;
	readonly spawn?: typeof spawnDetachedConductor;
}): Promise<readonly ResumeOutcome[]> {
	const spawn = options.spawn ?? spawnDetachedConductor;

	const startOne = async (ref: Ref, state: AgendaState): Promise<ResumeOutcome> => {
		const rootKey = refKey(ref);
		const resumeLaunch = state.cliLaunch ?? state.launch;
		const started = await spawn({
			reference: rootKey,
			dataDir: options.dataDir,
			configPath: options.configPathOverride ?? resumeLaunch.configPath ?? state.launch.configPath ?? undefined,
			extraArgs: launchToCliArgs(resumeLaunch),
		});
		return started.kind === "existing"
			? { kind: "existing", rootKey, pid: started.pid, logPath: started.logPath }
			: { kind: "resumed", rootKey, pid: started.pid, logPath: started.logPath };
	};

	if (options.target !== null) {
		const agendaId = agendaIdForRef(options.target);
		const rootKey = refKey(options.target);
		const loaded = await loadAgendaState(options.dataDir, agendaId);
		if (!loaded.ok) return [{ kind: "skipped", rootKey, reason: `unreadable state: ${loaded.error}` }];
		if (loaded.value === null) return [{ kind: "skipped", rootKey, reason: "no persisted state found" }];
		return [await startOne(options.target, loaded.value)];
	}

	const all = await listAgendas(options.dataDir);
	let aliveCount = all.filter((a) => a.daemonAlive).length;
	const candidates = all.filter((a) => a.status === "paused" || (a.status === "running" && !a.daemonAlive));
	const out: ResumeOutcome[] = [];
	for (const summary of candidates) {
		const ref = parseRef(summary.rootKey);
		if (ref === null) continue;
		if (options.maxParallel !== null && aliveCount >= options.maxParallel) {
			out.push({ kind: "deferred", rootKey: summary.rootKey, reason: `max-parallel=${options.maxParallel} reached` });
			continue;
		}
		const loaded = await loadAgendaState(options.dataDir, summary.agendaId);
		if (!loaded.ok || loaded.value === null) {
			out.push({ kind: "skipped", rootKey: summary.rootKey, reason: loaded.ok ? "missing state" : loaded.error });
			continue;
		}
		const res = await startOne(ref, loaded.value);
		if (res.kind === "resumed") aliveCount += 1;
		out.push(res);
	}
	return out;
}

function formatCodeDriftTag(daemonCodeRev: string | null, currentCodeRev: string | null, codeDrift: boolean): string {
	if (!codeDrift) return "";
	const daemonRev7 = daemonCodeRev !== null ? daemonCodeRev.slice(0, 7) : "unknown";
	const currentRev7 = currentCodeRev !== null ? currentCodeRev.slice(0, 7) : "unknown";
	return `[drift:${daemonRev7}->${currentRev7}]`;
}

export type QueueAddPreflightDeps = {
	readonly loadGraph?: (ref: Ref) => Promise<TallyGraph>;
	readonly getIssueState?: (ref: Ref) => Promise<"OPEN" | "CLOSED">;
};

export type QueueAddPreflightInput = {
	readonly dataDir: string;
	readonly reference: string;
	readonly cliPriority?: boolean;
	readonly cliAfter?: readonly string[];
	readonly cliResources?: readonly string[];
	readonly repoResources?: Readonly<Record<string, readonly string[]>>;
	readonly configLaunch?: AgendaLaunch;
	readonly cliLaunch: AgendaLaunch;
	readonly skipPreflight?: boolean;
	readonly deps?: QueueAddPreflightDeps;
};

export type QueueAddPreflightOutput = {
	readonly priority: boolean;
	readonly after?: readonly string[];
	readonly resources?: readonly string[];
	readonly launch: AgendaLaunch;
	readonly cliLaunch?: AgendaLaunch;
	readonly warnings: readonly string[];
};

export async function preflightQueueAdd(input: QueueAddPreflightInput): Promise<Result<QueueAddPreflightOutput, string>> {
	const ref = parseRef(input.reference);
	if (ref === null) return { ok: false, error: `Invalid issue reference: ${input.reference}` };
	const rootKey = refKey(ref);
	const baseLaunch = input.configLaunch ?? EMPTY_LAUNCH;
	if (input.skipPreflight) {
		const workspaceDir = input.cliLaunch.workspace ?? baseLaunch.workspace;
		const wsLoaded = workspaceDir !== null ? await loadWorkspaceConductorConfig(workspaceDir) : { ok: true as const, value: null };
		if (!wsLoaded.ok) return wsLoaded;
		const mergedRepoResources = mergeRepoResources(input.repoResources, wsLoaded.value?.repoResources);
		if (!mergedRepoResources.ok) return mergedRepoResources;
		const refRepoDefaults = defaultResourcesForRepo(mergedRepoResources.value, repoKey(ref.repo));
		const launch = mergeAgendaLaunch(applyWorkspaceConfigToLaunch(baseLaunch, wsLoaded.value), input.cliLaunch);
		const rawResources = [...refRepoDefaults, ...(input.cliResources ?? [])];
		const normalized = normalizeResources(rawResources);
		if (!normalized.ok) return normalized;
		const hasResources = normalized.value.length > 0 || input.cliResources !== undefined;
		if (normalized.value.length > 0) {
			const poolLoaded = await loadPoolState(input.dataDir);
			const existingRes = poolLoaded.ok ? poolLoaded.value.entries.flatMap((e) => e.resources) : [];
			const scopeCheck = validateResourceScopesAcrossPool([...existingRes, ...normalized.value]);
			if (!scopeCheck.ok) return scopeCheck;
		}
		return {
			ok: true,
			value: {
				priority: Boolean(input.cliPriority),
				...(input.cliAfter !== undefined ? { after: input.cliAfter } : {}),
				...(hasResources ? { resources: normalized.value } : {}),
				launch,
				cliLaunch: input.cliLaunch,
				warnings: [],
			},
		};
	}

	const loadGraph = input.deps?.loadGraph ?? loadTallyGraph;
	let graph: TallyGraph;
	try {
		graph = await loadGraph(ref);
	} catch (error) {
		return {
			ok: false,
			error: `failed to load issue graph for ${rootKey}: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	if (graph.lintErrors.length > 0) {
		return {
			ok: false,
			error: `preflight lint failed for ${rootKey}:\n${graph.lintErrors.map((e) => `  - ${e}`).join("\n")}`,
		};
	}

	const metaParsed = parseIssueConductorMeta(graph.rootBody ?? "");
	if (!metaParsed.ok) {
		return { ok: false, error: `invalid tally-conductor metadata on ${rootKey}: ${metaParsed.error}` };
	}
	const meta = metaParsed.value;
	const workspaceDir = input.cliLaunch.workspace ?? meta?.workspace ?? baseLaunch.workspace;
	const wsLoaded = workspaceDir !== null ? await loadWorkspaceConductorConfig(workspaceDir) : { ok: true as const, value: null };
	if (!wsLoaded.ok) return wsLoaded;
	const mergedRepoResources = mergeRepoResources(input.repoResources, wsLoaded.value?.repoResources);
	if (!mergedRepoResources.ok) return mergedRepoResources;
	const launch = mergeAgendaLaunch(applyMetaToLaunch(applyWorkspaceConfigToLaunch(baseLaunch, wsLoaded.value), meta), input.cliLaunch);
	const refRepoDefaults = defaultResourcesForRepo(mergedRepoResources.value, repoKey(ref.repo));
	const targetRepo = graph.nodes.find((n) => n.key === graph.rootKey)?.codeRepo ?? graph.plannedRepos[0] ?? graph.root.repo;
	const targetRepoDefaults = defaultResourcesForRepo(mergedRepoResources.value, repoKey(targetRepo));
	const metaResources = meta?.resources ?? [];
	const normalizedRes = normalizeResources([...refRepoDefaults, ...targetRepoDefaults, ...metaResources, ...(input.cliResources ?? [])]);
	if (!normalizedRes.ok) return normalizedRes;
	const hasResources = normalizedRes.value.length > 0 || input.cliResources !== undefined;
	const resources = hasResources ? normalizedRes.value : undefined;
	const poolLoaded = await loadPoolState(input.dataDir);
	if (resources !== undefined && resources.length > 0) {
		const existingRes = poolLoaded.ok ? poolLoaded.value.entries.flatMap((e) => e.resources) : [];
		const scopeCheck = validateResourceScopesAcrossPool([...existingRes, ...resources]);
		if (!scopeCheck.ok) return scopeCheck;
	}

	const getIssueState = input.deps?.getIssueState ?? issueState;
	const external = collectExternalDependencies(graph).map(refKey);
	const ofRoot = new Set((graph.nodes.find((n) => n.key === graph.rootKey)?.dependsOn ?? graph.rootDependsOn ?? []).map(refKey));
	const graphExternalAfter = external.filter((key) => ofRoot.has(key));
	const hasAfter = graphExternalAfter.length > 0 || input.cliAfter !== undefined;
	let after: readonly string[] | undefined;
	if (hasAfter) {
		const deduped: string[] = [];
		const seen = new Set<string>();
		for (const rawDep of [...graphExternalAfter, ...(input.cliAfter ?? [])]) {
			const depRef = parseRef(rawDep);
			if (depRef === null) return { ok: false, error: `Invalid --after reference: ${rawDep}` };
			const depKey = refKey(depRef);
			if (depKey === rootKey) return { ok: false, error: `Entry ${rootKey} cannot depend on itself via --after` };
			if (!seen.has(depKey)) {
				seen.add(depKey);
				deduped.push(depKey);
			}
		}
		after = deduped;
	}

	const warnings: string[] = [];
	const queuedKeys = new Set(poolLoaded.ok ? poolLoaded.value.entries.map((e) => e.rootKey) : []);
	for (const depKey of new Set([...external, ...(after ?? [])])) {
		if (queuedKeys.has(depKey)) continue;
		const depRef = parseRef(depKey);
		if (depRef === null) continue;
		try {
			const st = await getIssueState(depRef);
			if (st === "OPEN") {
				warnings.push(`WARN: external prerequisite ${depKey} is OPEN and not queued in pool`);
			}
		} catch (error) {
			warnings.push(`WARN: failed to check external prerequisite ${depKey}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	const priority = Boolean(input.cliPriority) || hasBugLabel(graph.rootLabels);

	return {
		ok: true,
		value: {
			priority,
			...(after !== undefined ? { after } : {}),
			...(resources !== undefined ? { resources } : {}),
			launch,
			cliLaunch: input.cliLaunch,
			warnings,
		},
	};
}

async function main(): Promise<number> {
	const raw = process.argv.slice(2);
	const args = parseArgs(raw);
	const cmd = args.positional[0];
	if (cmd === undefined || cmd === "help" || args.bools.has("--help") || args.bools.has("-h")) {
		process.stdout.write(`${HELP}\n`);
		return 0;
	}
	const loaded = await loadConductorConfig(args.values.get("--config") ?? null);
	if (!loaded.ok) {
		process.stderr.write(`tally-conductor: ${loaded.error}\n`);
		return 2;
	}
	const config = loaded.value;
	const json = args.bools.has("--json");

	switch (cmd) {
		case "config": {
			const cliLaunch = extractCliLaunch(args);
			const workspaceDir = cliLaunch.workspace ?? config.launchDefaults.workspace;
			const wsLoaded = workspaceDir !== null ? await loadWorkspaceConductorConfig(workspaceDir) : { ok: true as const, value: null };
			if (!wsLoaded.ok) {
				process.stderr.write(`tally-conductor: ${wsLoaded.error}\n`);
				return 2;
			}
			const mergedRepoResources = mergeRepoResources(config.repoResources, wsLoaded.value?.repoResources);
			if (!mergedRepoResources.ok) {
				process.stderr.write(`tally-conductor: ${mergedRepoResources.error}\n`);
				return 2;
			}
			const effectiveEnvironments = await loadEffectiveEnvironments({
				environments: config.environments,
				workspaces: workspaceDir !== null ? [workspaceDir] : [],
			});
			if (!effectiveEnvironments.ok) {
				process.stderr.write(`tally-conductor: ${effectiveEnvironments.error}\n`);
				return 2;
			}
			const effectiveLaunch = mergeAgendaLaunch(applyWorkspaceConfigToLaunch(config.launchDefaults, wsLoaded.value), cliLaunch);
			const policy = applyPolicyOverrides(config.policy, effectiveLaunch);
			if (json) {
				process.stdout.write(
					`${JSON.stringify(
						{
							...config,
							environments: effectiveEnvironments.value,
							policy,
							launchDefaults: effectiveLaunch,
							repoResources: mergedRepoResources.value,
						},
						null,
						2,
					)}\n`,
				);
			} else {
				process.stdout.write(`configPath: ${config.configPath}\n`);
				process.stdout.write(`dataDir: ${config.dataDir}\n`);
				process.stdout.write(`gateway: ${config.gateway.url} (token file ${config.gateway.tokenFile})\n`);
				process.stdout.write(`defaultHarness: ${JSON.stringify(policy.routing.defaultHarness)}\n`);
				process.stdout.write(`promptsDir: ${policy.routing.promptsDir ?? "(built-in)"}\n`);
				process.stdout.write(`autoReplayEvidence: ${policy.autoReplayEvidence}\n`);
				process.stdout.write(`workspace: ${effectiveLaunch.workspace ?? "(none)"}\n`);
				process.stdout.write(`repoResources: ${JSON.stringify(mergedRepoResources.value)}\n`);
				process.stdout.write(`environments: ${JSON.stringify(effectiveEnvironments.value)}\n`);
			}
			return 0;
		}
		case "ls": {
			const list = await listAgendas(config.dataDir);
			if (json) {
				process.stdout.write(`${JSON.stringify(list, null, 2)}\n`);
				return 0;
			}
			if (list.length === 0) {
				process.stdout.write("No agendas found.\n");
				return 0;
			}
			for (const a of list) {
				const st = a.status === "running" && !a.daemonAlive ? "running(dead)" : a.status;
				const driftTag = formatCodeDriftTag(a.daemonCodeRev, a.currentCodeRev, a.codeDrift);
				let waitingOnText = "";
				if (a.status === "waiting_external_deps") {
					const loadedState = await loadAgendaState(config.dataDir, a.agendaId);
					if (loadedState.ok && loadedState.value !== null) {
						waitingOnText = `\twaitingOn=${parkedOn(loadedState.value).join(",")}`;
					}
				}
				const metricsText = [
					a.resources.length > 0 ? `resources=${a.resources.join(",")}` : "",
					a.acceptanceCycles > 0 ? `acceptanceCycles=${a.acceptanceCycles}` : "",
					a.dynamicFindings > 0 ? `dynamicFindings=${a.dynamicFindings}` : "",
					a.resourceHeldSince !== null ? `resourceHeldSince=${new Date(a.resourceHeldSince).toISOString()}` : "",
				]
					.filter((x) => x !== "")
					.map((x) => `\t${x}`)
					.join("");
				process.stdout.write(
					`${a.rootKey}\tstatus=${st}\tpid=${a.pid ?? "-"}${driftTag ? `\t${driftTag}` : ""}\titems=${a.itemCount}\tseats=${a.activeSeatCount}\tlastProgress=${new Date(a.lastProgressAt).toISOString()}${waitingOnText}${metricsText}${a.workspace ? `\tworkspace=${a.workspace}` : ""}\n`,
				);
			}
			return 0;
		}
		case "status": {
			const refArg = args.positional[1];
			const ref = refArg ? parseRef(refArg) : null;
			if (ref === null) {
				process.stderr.write("tally-conductor status requires <owner/repo#N>\n");
				return 2;
			}
			const agendaId = agendaIdForRef(ref);
			const stateLoaded = await loadAgendaState(config.dataDir, agendaId);
			if (!stateLoaded.ok) {
				process.stderr.write(`Unreadable state for ${refKey(ref)}: ${stateLoaded.error}\n`);
				return 1;
			}
			const state = stateLoaded.value;
			if (state === null) {
				process.stderr.write(`No state found for ${refKey(ref)}\n`);
				return 1;
			}
			const holder = await agendaLockHolder(config.dataDir, agendaId);
			const currentCodeRev = currentConductorCodeRev();
			const daemonCodeRev = holder?.codeRev ?? null;
			const codeDrift = holder !== null && holder.pid > 0 && currentCodeRev !== null && daemonCodeRev !== currentCodeRev;
			const progressAt = lastProgressAt(state);
			const poolLoaded = await loadPoolState(config.dataDir);
			const poolEntry = poolLoaded.ok
				? poolLoaded.value.entries.find((entry) => entry.rootKey.toLowerCase() === refKey(ref).toLowerCase())
				: undefined;
			if (json) {
				process.stdout.write(
					`${JSON.stringify(
						{
							state,
							lastProgressAt: progressAt,
							daemonCodeRev,
							currentCodeRev,
							codeDrift,
							daemon: { pid: holder?.pid ?? null, pgid: holder?.pgid ?? null, alive: holder !== null, codeRev: daemonCodeRev },
							...(poolEntry !== undefined ? { poolEntry } : {}),
						},
						null,
						2,
					)}\n`,
				);
				return 0;
			}
			const driftTag = formatCodeDriftTag(daemonCodeRev, currentCodeRev, codeDrift);
			process.stdout.write(
				`${state.rootKey} (${state.status}) daemon=${holder !== null ? `pid:${holder.pid}` : "stopped"}${driftTag ? ` ${driftTag}` : ""} lastProgress=${new Date(progressAt).toISOString()}${state.launch.workspace ? ` workspace=${state.launch.workspace}` : ""}\n`,
			);
			for (const [raw, granted] of Object.entries(poolEntry?.grants ?? {})) {
				process.stdout.write(`  granted: ${raw} => ${granted}\n`);
			}
			for (const [candidate, reason] of Object.entries(poolEntry?.unavailableEnvironments ?? {})) {
				process.stdout.write(`  unavailable: ${candidate} (${reason})\n`);
			}
			for (const { issue, on, step } of externalWaits(state)) {
				process.stdout.write(`  order: ${issue} waits for ${on} from ${step}\n`);
			}
			if (state.heldBy !== undefined) {
				process.stdout.write(`  held by: ${state.heldBy.holder} (waiting since ${new Date(state.heldBy.since).toISOString()})\n`);
			}
			for (const error of state.graphErrors) process.stdout.write(`  issue lint: ${error}\n`);
			const detail = (
				stage: {
					readonly kind: string;
					readonly reason?: string;
					readonly waitingOn?: readonly string[];
					readonly pr?: Ref;
					readonly remainingCount?: number;
					readonly cycle?: number;
				},
				lastError: string | null,
			): string => {
				if (stage.kind === "resolving_conflicts" && stage.pr !== undefined) {
					return `${stage.kind}: ${refKey(stage.pr)} (剩余 ${stage.remainingCount ?? 1} 个冲突 PR, 第 ${stage.cycle ?? 1} 轮)`;
				}
				if (stage.kind === "waiting_external_deps") {
					const deps = stage.waitingOn !== undefined && stage.waitingOn.length > 0 ? ` [${stage.waitingOn.join(", ")}]` : "";
					return `${stage.kind}${deps}${stage.reason !== undefined ? `: ${stage.reason}` : ""}`;
				}
				return `${stage.kind}${stage.reason !== undefined ? `: ${stage.reason}` : lastError !== null ? ` (last: ${lastError})` : ""}`;
			};
			for (const item of Object.values(state.items)) {
				process.stdout.write(
					`  item ${item.key}${item.prRef ? ` (PR #${item.prRef.number})` : ""}: ${detail(item.stage, item.lastError)}\n`,
				);
			}
			process.stdout.write(`  transit: ${detail(state.transit.stage, state.transit.lastError)}\n`);
			for (const problem of openProblems(state)) {
				process.stdout.write(`  lead: ${problem.targetKey}: ${problem.reason}\n`);
			}
			const { rounds, retryAt, lastError } = state.lead;
			if (rounds > 0) {
				process.stdout.write(
					`  lead: round ${rounds}${retryAt === null ? "" : `, next at ${new Date(retryAt).toISOString()}`}${lastError === null ? "" : ` (last: ${lastError})`}\n`,
				);
			}
			return 0;
		}
		case "logs": {
			const refArg = args.positional[1];
			const ref = refArg ? parseRef(refArg) : null;
			if (ref === null) {
				process.stderr.write("tally-conductor logs requires <owner/repo#N>\n");
				return 2;
			}
			const tail = Number(args.values.get("--tail") ?? "50");
			const events = await readAgendaEvents(config.dataDir, agendaIdForRef(ref), Number.isFinite(tail) && tail > 0 ? tail : 50);
			for (const ev of events) {
				process.stdout.write(`[${ev.at}] ${ev.kind}${ev.target ? ` (${ev.target})` : ""}: ${ev.detail}\n`);
			}
			return 0;
		}
		case "stats": {
			const sinceRaw = args.values.get("--since");
			let sinceMs: number | null = null;
			if (sinceRaw !== undefined) {
				const parsedSince = parseSinceOption(sinceRaw);
				if (!parsedSince.ok) {
					process.stderr.write(`tally-conductor stats: ${parsedSince.error}\n`);
					return 2;
				}
				sinceMs = parsedSince.value;
			}
			const repoRaw = args.values.get("--repo");
			let repoFilter: string | null = null;
			if (repoRaw !== undefined) {
				const parsedRepo = parseRepo(repoRaw);
				if (parsedRepo === null) {
					process.stderr.write(`tally-conductor stats: invalid --repo "${repoRaw}", expected owner/repo\n`);
					return 2;
				}
				repoFilter = repoKey(parsedRepo);
			}
			const records = await loadAgendaHistory(config.dataDir);
			const summary = summarizeConductorHistory(records, { sinceMs, repo: repoFilter });
			if (json) {
				process.stdout.write(
					`${JSON.stringify(
						{
							ok: true,
							filter: { since: sinceRaw ?? null, sinceMs, repo: repoFilter },
							...summary,
						},
						null,
						2,
					)}\n`,
				);
				return 0;
			}
			process.stdout.write(formatConductorStatsText(summary, { since: sinceRaw ?? null, repo: repoFilter }));
			return 0;
		}
		case "pause":
		case "stop": {
			const mode = cmd;
			const refArg = args.positional[1];
			const allFlag = args.bools.has("--all") || refArg === undefined;
			const force = args.bools.has("--force");
			const graceMs = parsePositiveInt(args.values.get("--grace-ms"), "--grace-ms", 5_000);
			const targets: Ref[] = [];
			if (!allFlag && refArg !== undefined) {
				const ref = parseRef(refArg);
				if (ref === null) {
					process.stderr.write(`tally-conductor ${mode} requires valid <owner/repo#N> or --all\n`);
					return 2;
				}
				targets.push(ref);
			} else {
				const summaries = await listAgendas(config.dataDir);
				for (const s of summaries) {
					if (s.daemonAlive || s.status === "running") {
						const ref = parseRef(s.rootKey);
						if (ref !== null) targets.push(ref);
					}
				}
			}
			const outcomes = await Promise.all(targets.map((ref) => haltAgenda({ dataDir: config.dataDir, ref, mode, force, graceMs })));
			if (json) {
				process.stdout.write(`${JSON.stringify(outcomes, null, 2)}\n`);
				return 0;
			}
			if (outcomes.length === 0) {
				process.stdout.write(`No running agendas to ${mode}.\n`);
				return 0;
			}
			for (const o of outcomes) {
				if (o.kind === "not_found") {
					process.stdout.write(`${o.rootKey}: not found.\n`);
					continue;
				}
				if (o.kind === "already") process.stdout.write(`${o.rootKey}: already ${o.status}.\n`);
				else {
					process.stdout.write(
						`${o.rootKey}: ${o.kind}${o.pid !== null ? ` (was PID ${o.pid})` : ""}${o.forced ? " [force-killed]" : ""}.\n`,
					);
				}
				for (const failure of o.stopFailures) process.stdout.write(`${o.rootKey}: ${failure}\n`);
			}
			return 0;
		}
		case "resume": {
			const refArg = args.positional[1];
			const allFlag = args.bools.has("--all") || refArg === undefined;
			let target: Ref | null = null;
			if (!allFlag && refArg !== undefined) {
				target = parseRef(refArg);
				if (target === null) {
					process.stderr.write("tally-conductor resume requires valid <owner/repo#N> or --all\n");
					return 2;
				}
			}
			const rawMax = args.values.get("--max-parallel");
			const maxParallel = rawMax !== undefined ? parsePositiveInt(rawMax, "--max-parallel", 0) : null;
			const outcomes = await resumeAgendas({
				dataDir: config.dataDir,
				target,
				maxParallel: maxParallel !== null && maxParallel > 0 ? maxParallel : null,
				configPathOverride: args.values.get("--config"),
			});
			if (json) {
				process.stdout.write(`${JSON.stringify(outcomes, null, 2)}\n`);
				return outcomes.some((o) => o.kind === "skipped") && target !== null ? 1 : 0;
			}
			if (outcomes.length === 0) {
				process.stdout.write("No paused or interrupted agendas to resume.\n");
				return 0;
			}
			let hasSingleSkip = false;
			for (const o of outcomes) {
				if (o.kind === "resumed") process.stdout.write(`Resumed ${o.rootKey} (PID ${o.pid}, log: ${o.logPath})\n`);
				else if (o.kind === "existing") process.stdout.write(`${o.rootKey} already running (PID ${o.pid}, log: ${o.logPath})\n`);
				else if (o.kind === "deferred") process.stdout.write(`Deferred ${o.rootKey}: ${o.reason}\n`);
				else {
					if (target !== null) hasSingleSkip = true;
					process.stderr.write(`Skipped ${o.rootKey}: ${o.reason}\n`);
				}
			}
			return hasSingleSkip ? 1 : 0;
		}
		case "retry": {
			const refArg = args.positional[1];
			const ref = refArg ? parseRef(refArg) : null;
			if (ref === null) {
				process.stderr.write("tally-conductor retry requires <owner/repo#N>\n");
				return 2;
			}
			const agendaId = agendaIdForRef(ref);
			const lock = await acquireAgendaLock(config.dataDir, agendaId, refKey(ref));
			if (!lock.ok) {
				process.stderr.write(`${refKey(ref)} daemon is running (PID ${lock.error.holder?.pid ?? "?"}); stop or pause it before retry.\n`);
				return 1;
			}
			let savedCliLaunch: AgendaLaunch = EMPTY_LAUNCH;
			let savedConfigPath: string | null = null;
			try {
				const stateLoaded = await loadAgendaState(config.dataDir, agendaId);
				if (stateLoaded.ok && stateLoaded.value !== null) {
					savedCliLaunch = stateLoaded.value.cliLaunch ?? stateLoaded.value.launch;
					savedConfigPath = savedCliLaunch.configPath ?? stateLoaded.value.launch.configPath;
					await saveAgendaState(config.dataDir, retryAgenda(stateLoaded.value, Date.now()));
				}
			} finally {
				await lock.value.release();
			}
			const started = await spawnDetachedConductor({
				reference: refKey(ref),
				dataDir: config.dataDir,
				configPath: args.values.get("--config") ?? savedConfigPath ?? undefined,
				extraArgs: launchToCliArgs(savedCliLaunch),
			});
			if (json) process.stdout.write(`${JSON.stringify(started, null, 2)}\n`);
			else
				process.stdout.write(`Reset retry budgets and started daemon for ${refKey(ref)} (PID ${started.pid}, log: ${started.logPath})\n`);
			return 0;
		}
		case "start": {
			const refArg = args.positional[1];
			const ref = refArg ? parseRef(refArg) : null;
			if (ref === null) {
				process.stderr.write("tally-conductor start requires <owner/repo#N>\n");
				return 2;
			}
			const cliLaunch = extractCliLaunch(args);
			const started = await spawnDetachedConductor({
				reference: refKey(ref),
				dataDir: config.dataDir,
				configPath: args.values.get("--config"),
				extraArgs: launchToCliArgs(cliLaunch),
			});
			if (json) process.stdout.write(`${JSON.stringify(started, null, 2)}\n`);
			else if (started.kind === "existing") {
				process.stdout.write(`${refKey(ref)} already running (PID ${started.pid}, log: ${started.logPath})\n`);
			} else {
				process.stdout.write(`Started daemon for ${refKey(ref)} (PID ${started.pid}, log: ${started.logPath})\n`);
			}
			return 0;
		}
		case "run": {
			const refArg = args.positional[1];
			const ref = refArg ? parseRef(refArg) : null;
			if (ref === null) {
				process.stderr.write("tally-conductor run requires <owner/repo#N>\n");
				return 2;
			}
			const cliLaunch = extractCliLaunch(args);
			const worktrees = createWorktreeManager(`${config.dataDir}/repos`);
			const seatHost = createSeatHost({
				dataDir: config.dataDir,
				worktrees,
				gateway: config.gateway,
				idleTimeoutMs: config.policy.seatIdleTimeoutSeconds * 1000,
				toolTimeoutMs: (config.policy.seatToolTimeoutSeconds ?? 1800) * 1000,
				maxRuntimeMs: (config.policy.seatMaxRuntimeSeconds ?? 7200) * 1000,
			});
			const contract = createLiveTallyContractPort();
			const poolLoaded = await loadPoolState(config.dataDir);
			const poolEntry = poolLoaded.ok
				? poolLoaded.value.entries.find((e) => e.rootKey.toLowerCase() === refKey(ref).toLowerCase())
				: undefined;
			const result = await runAgendaDaemon({
				rootRef: ref,
				dataDir: config.dataDir,
				policy: config.policy,
				contract,
				seatHost,
				worktrees,
				launch: cliLaunch,
				configLaunch: config.launchDefaults,
				configPath: args.values.get("--config") ?? config.configPath,
				environments: config.environments,
				...(poolEntry !== undefined && poolEntry.resources.length > 0 ? { resources: poolEntry.resources } : {}),
				...(config.repoResources !== undefined ? { repoResources: config.repoResources } : {}),
				launcherLinkPort: config.launcher.linkPort,
				once: args.bools.has("--once"),
				...(json ? { log: (line: string) => process.stderr.write(`${line}\n`) } : {}),
			});
			if (!result.ok) {
				process.stderr.write(`tally-conductor: ${result.error}\n`);
				return 1;
			}
			if (json) process.stdout.write(`${JSON.stringify(result.value.state, null, 2)}\n`);
			return result.value.exitCode;
		}
		case "queue": {
			const sub = args.positional[1];
			switch (sub) {
				case "add": {
					const refArg = args.positional[2];
					if (refArg === undefined) {
						process.stderr.write("tally-conductor queue add requires <owner/repo#N>\n");
						return 2;
					}
					const cliLaunch = extractCliLaunch(args);
					const preflight = await preflightQueueAdd({
						dataDir: config.dataDir,
						reference: refArg,
						cliPriority: args.bools.has("--priority"),
						...(args.multi.has("--after") ? { cliAfter: args.multi.get("--after")! } : {}),
						...(args.multi.has("--resource") ? { cliResources: args.multi.get("--resource")! } : {}),
						...(config.repoResources !== undefined ? { repoResources: config.repoResources } : {}),
						configLaunch: config.launchDefaults,
						cliLaunch,
						skipPreflight: process.env.TALLY_QUEUE_PREFLIGHT === "0",
					});
					if (!preflight.ok) {
						process.stderr.write(`tally-conductor queue add: ${preflight.error}\n`);
						return 2;
					}
					const added = await enqueuePoolEntry({
						dataDir: config.dataDir,
						reference: refArg,
						priority: preflight.value.priority,
						...(preflight.value.after !== undefined ? { after: preflight.value.after } : {}),
						...(preflight.value.resources !== undefined ? { resources: preflight.value.resources } : {}),
						launch: preflight.value.launch,
						cliLaunch: preflight.value.cliLaunch ?? cliLaunch,
					});
					if (!added.ok) {
						process.stderr.write(`tally-conductor queue add: ${added.error}\n`);
						return 2;
					}
					const tick = await notifyLauncherPoolTick(config.launcher.linkPort, config.dataDir);
					const finalState = tick.ok ? tick.result.state : added.value.state;
					const finalEntry = finalState.entries.find((e) => e.rootKey === added.value.entry.rootKey) ?? added.value.entry;
					if (json) {
						process.stdout.write(
							`${JSON.stringify({ entry: finalEntry, state: finalState, created: added.value.created, launcherNotified: tick.ok, warnings: preflight.value.warnings }, null, 2)}\n`,
						);
						return 0;
					}
					for (const warning of preflight.value.warnings) {
						process.stderr.write(`${warning}\n`);
					}
					const extra = [
						finalEntry.priority ? "priority=true" : "",
						finalEntry.after.length > 0 ? `after=${finalEntry.after.join(",")}` : "",
						finalEntry.resources.length > 0 ? `resources=${finalEntry.resources.join(",")}` : "",
					]
						.filter((x) => x !== "")
						.join(" ");
					process.stdout.write(
						`${added.value.created ? "Queued" : "Updated"} ${finalEntry.rootKey} (status=${finalEntry.status}, max-parallel=${finalState.maxParallel}${extra ? `, ${extra}` : ""})\n`,
					);
					return 0;
				}
				case "ls": {
					const poolLoaded = await loadPoolState(config.dataDir);
					if (!poolLoaded.ok) {
						process.stderr.write(`tally-conductor queue ls: ${poolLoaded.error}\n`);
						return 1;
					}
					const state = poolLoaded.value;
					const summaries = await listAgendas(config.dataDir);
					const summaryByRoot = new Map(summaries.map((s) => [s.rootKey.toLowerCase(), s]));
					if (json) {
						const enriched = {
							...state,
							entries: state.entries.map((entry) => {
								const summary = summaryByRoot.get(entry.rootKey.toLowerCase());
								return {
									...entry,
									acceptanceCycles: summary?.acceptanceCycles ?? 0,
									dynamicFindings: summary?.dynamicFindings ?? 0,
									dynamicFindingsByRepo: summary?.dynamicFindingsByRepo ?? {},
									upstreamIssuesFiled: summary?.upstreamIssuesFiled ?? 0,
									resourceHeldSince: summary?.resourceHeldSince ?? null,
								};
							}),
						};
						process.stdout.write(`${JSON.stringify(enriched, null, 2)}\n`);
						return 0;
					}
					if (state.entries.length === 0) {
						process.stdout.write(`Queue is empty (max-parallel=${state.maxParallel}).\n`);
						return 0;
					}
					process.stdout.write(`max-parallel=${state.maxParallel}\tentries=${state.entries.length}\n`);
					for (const e of state.entries) {
						const summary = summaryByRoot.get(e.rootKey.toLowerCase());
						const parts = [
							e.rootKey,
							`status=${e.status}`,
							...(e.priority ? ["priority=true"] : []),
							...(e.after.length > 0 ? [`after=${e.after.join(",")}`] : []),
							...(e.resources.length > 0 ? [`resources=${e.resources.join(",")}`] : []),
							...(e.grants !== undefined && Object.keys(e.grants).length > 0
								? [
										`granted=${Object.entries(e.grants)
											.map(([raw, granted]) => `${raw}=>${granted}`)
											.join(",")}`,
									]
								: []),
							...(e.unavailableEnvironments !== undefined && Object.keys(e.unavailableEnvironments).length > 0
								? [
										`unavailable=${Object.entries(e.unavailableEnvironments)
											.map(([candidate, reason]) => `${candidate}: ${reason}`)
											.join("; ")}`,
									]
								: []),
							...(e.pausedForResource !== null ? [`pausedFor=${e.pausedForResource}`] : []),
							...(summary !== undefined && summary.acceptanceCycles > 0 ? [`acceptanceCycles=${summary.acceptanceCycles}`] : []),
							...(summary !== undefined && summary.dynamicFindings > 0 ? [`dynamicFindings=${summary.dynamicFindings}`] : []),
							...(summary !== undefined && summary.resourceHeldSince !== null
								? [`resourceHeldSince=${new Date(summary.resourceHeldSince).toISOString()}`]
								: []),
							...(e.overtaken > 0 ? [`overtaken=${e.overtaken}`] : []),
							...(e.lastReason !== null ? [`reason=${e.lastReason}`] : []),
						];
						process.stdout.write(`${parts.join("\t")}\n`);
					}
					return 0;
				}
				case "rm": {
					const refArg = args.positional[2];
					if (refArg === undefined) {
						process.stderr.write("tally-conductor queue rm requires <owner/repo#N>\n");
						return 2;
					}
					const removed = await removePoolEntry({ dataDir: config.dataDir, reference: refArg });
					if (!removed.ok) {
						process.stderr.write(`tally-conductor queue rm: ${removed.error}\n`);
						return 2;
					}
					const tick = removed.value.removed
						? await notifyLauncherPoolTick(config.launcher.linkPort, config.dataDir)
						: { ok: false as const };
					const finalState = tick.ok ? tick.result.state : removed.value.state;
					if (json) {
						process.stdout.write(
							`${JSON.stringify({ removed: removed.value.removed, rootKey: removed.value.rootKey, state: finalState, launcherNotified: tick.ok }, null, 2)}\n`,
						);
						return removed.value.removed ? 0 : 1;
					}
					if (!removed.value.removed) {
						process.stderr.write(`${removed.value.rootKey} is not in the queue.\n`);
						return 1;
					}
					process.stdout.write(`Removed ${removed.value.rootKey} from queue.\n`);
					return 0;
				}
				case "parallel": {
					const rawN = args.positional[2];
					if (rawN === undefined) {
						process.stderr.write("tally-conductor queue parallel requires <N>\n");
						return 2;
					}
					const maxParallel = parsePositiveInt(rawN, "max-parallel", -1);
					const updated = await setPoolMaxParallel({ dataDir: config.dataDir, maxParallel });
					if (!updated.ok) {
						process.stderr.write(`tally-conductor queue parallel: ${updated.error}\n`);
						return 2;
					}
					const tick = await notifyLauncherPoolTick(config.launcher.linkPort, config.dataDir);
					const finalState = tick.ok ? tick.result.state : updated.value;
					if (json) {
						process.stdout.write(
							`${JSON.stringify({ maxParallel: finalState.maxParallel, state: finalState, launcherNotified: tick.ok }, null, 2)}\n`,
						);
						return 0;
					}
					process.stdout.write(`Set queue max-parallel=${finalState.maxParallel}.\n`);
					return 0;
				}
				case "tick": {
					const viaLauncher = await notifyLauncherPoolTick(config.launcher.linkPort, config.dataDir);
					let result: PoolReconcileResult;
					let via: "launcher" | "local";
					if (viaLauncher.ok) {
						result = viaLauncher.result;
						via = "launcher";
					} else {
						const local = await reconcilePool({
							dataDir: config.dataDir,
							configPath: args.values.get("--config"),
							environments: config.environments,
							spawn: spawnDetachedConductor,
							pause: (ref) => haltAgenda({ dataDir: config.dataDir, ref, mode: "pause", force: false, graceMs: 5_000, releaseLocks: true }),
						});
						if (!local.ok) {
							process.stderr.write(`tally-conductor queue tick: ${local.error}\n`);
							return 1;
						}
						result = local.value;
						via = "local";
					}
					if (json) {
						process.stdout.write(`${JSON.stringify({ ...result, via }, null, 2)}\n`);
						return 0;
					}
					process.stdout.write(
						`Pool tick (${via}): active=${result.activeCount}/${result.state.maxParallel} queued=${result.state.entries.length} actions=${result.actions.length}\n`,
					);
					for (const a of result.actions) {
						process.stdout.write(`  ${a.kind}: ${a.rootKey}\n`);
					}
					return 0;
				}
				default:
					process.stderr.write(`Unknown queue subcommand "${sub ?? ""}". Expected: add, ls, rm, parallel, tick.\n`);
					return 2;
			}
		}
		default:
			process.stderr.write(`Unknown subcommand "${cmd}". Run tally-conductor --help.\n`);
			return 2;
	}
}

if (import.meta.main) {
	main()
		.then((code) => process.exit(code))
		.catch((error) => {
			process.stderr.write(`tally-conductor: ${error instanceof Error ? error.message : String(error)}\n`);
			process.exit(2);
		});
}
