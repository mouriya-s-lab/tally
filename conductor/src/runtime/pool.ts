import { type FSWatcher, watch } from "node:fs";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { issueState, parseRef, parseRepo, postComment, type Ref, refKey, repoKey } from "../../../skills/gh-contract/src/contract/index.ts";
import { launchToCliArgs, mergeAgendaLaunch } from "../domain/issue-meta.ts";
import { openProblems } from "../domain/machine.ts";
import {
	applyHolds,
	buildOrderGraph,
	childPrerequisites,
	cyclesThrough,
	isAttended,
	isParked,
	MAX_OVERTAKES,
	type OrderTree,
	openPrerequisites,
	parkedOn,
	queuedTree,
	type ResourceEdge,
	rankTrees,
	refreshOrder,
	sameKey,
	type TreeRank,
	takeQueuedWaits,
	treeOf,
} from "../domain/order.ts";
import {
	isAcceptanceScoped,
	isAcceptanceStage,
	isAnyOfSpec,
	isSharedUse,
	normalizeResources,
	parseResourceSpec,
	type ResourceSpec,
	singleSpecForCandidate,
	specCandidates,
	TRANSIT_STAGE_KINDS,
	usesResourceShared,
	validateResourceScopesAcrossPool,
} from "../domain/resources.ts";
import {
	type ActiveSeat,
	type AgendaLaunch,
	type AgendaState,
	EMPTY_LAUNCH,
	type HarnessSpec,
	type Millis,
	type Result,
} from "../domain/types.ts";
import { isProcessAlive, lockExclusive } from "../ports/flock.ts";
import { agendaHoldsUnpublishedWork, describeReport, discardAgendaFolders } from "../ports/kept-seats.ts";
import { createWorktreeManager } from "../ports/worktrees.ts";
import {
	applyWorkspaceConfigToLaunch,
	defaultResourcesForRepo,
	loadEffectiveEnvironments,
	loadWorkspaceConductorConfig,
	mergeRepoResources,
} from "./config.ts";
import { type EnvironmentAvailability, type EnvironmentConfigs, probeEnvironments } from "./environments.ts";
import { decodeHarnessSpec } from "./harness-codec.ts";
import { publishSharedNotes } from "./shared-notes.ts";
import { agendaIdForRef, agendaLockHolder, listAgendas, loadAgendaState, purgeAgenda, saveAgendaState } from "./store.ts";

export { parseResourceSpec, type ResourceSpec, TRANSIT_STAGE_KINDS };

export const POOL_STATE_VERSION = 1 as const;
export const DEFAULT_MAX_PARALLEL = 2;
export const DEFAULT_RESERVATION_TTL_MS = 20 * 60_000;

export type PoolReservation = {
	readonly rootKey: string;
	readonly reservedAt: Millis;
};

export type PoolEntryStatus = "queued" | "running" | "paused_for_resource" | "paused" | "stopped" | "waiting_external_deps";

export type PoolEntry = {
	readonly rootKey: string;
	readonly priority: boolean;
	readonly after: readonly string[];
	readonly resources: readonly string[];
	readonly launch: AgendaLaunch;
	readonly cliLaunch?: AgendaLaunch;
	readonly grants?: Readonly<Record<string, string>>;
	readonly unavailableEnvironments?: Readonly<Record<string, string>>;
	readonly enqueuedAt: Millis;
	readonly status: PoolEntryStatus;
	readonly startedAt: Millis | null;
	readonly pausedForResource: string | null;
	readonly pausedForResourceAt: Millis | null;
	readonly overtaken: number;
	readonly lastReason: string | null;
	readonly updatedAt: Millis;
};

export type PoolReservations = Readonly<Record<string, readonly PoolReservation[]>>;

export type PoolState = {
	readonly version: typeof POOL_STATE_VERSION;
	readonly maxParallel: number;
	readonly entries: readonly PoolEntry[];
	readonly reservations?: PoolReservations;
	readonly updatedAt: Millis;
};

export type PoolAction =
	| { readonly kind: "started"; readonly rootKey: string; readonly pid: number; readonly logPath: string }
	| {
			readonly kind: "resumed_from_resource";
			readonly rootKey: string;
			readonly resource: string;
			readonly pid: number;
			readonly logPath: string;
	  }
	| { readonly kind: "paused_for_resource"; readonly rootKey: string; readonly resource: string; readonly heldBy: string }
	| { readonly kind: "dependency_cycle"; readonly rootKey: string; readonly cycle: readonly string[] }
	| { readonly kind: "removed"; readonly rootKey: string; readonly reason: "completed_and_purged" | "completed" | "issue_closed" }
	| { readonly kind: "error"; readonly rootKey: string; readonly detail: string };

export type PoolSpawnOptions = {
	readonly reference: string;
	readonly dataDir: string;
	readonly configPath?: string;
	readonly extraArgs?: readonly string[];
};

export type PoolSpawnResult =
	| { readonly kind: "started"; readonly pid: number; readonly logPath: string }
	| { readonly kind: "existing"; readonly pid: number; readonly logPath: string };

export type PoolSpawner = (options: PoolSpawnOptions) => Promise<PoolSpawnResult>;

export type PoolPauser = (ref: Ref) => Promise<unknown>;

export type PoolReconcileOptions = {
	readonly dataDir: string;
	readonly configPath?: string;
	readonly now?: () => Millis;
	readonly isIssueClosed?: (ref: Ref) => Promise<boolean>;
	readonly spawn: PoolSpawner;
	readonly pause: PoolPauser;
	readonly postComment?: (root: Ref, body: string) => Promise<unknown>;
	readonly checkClosedRoots?: boolean;
	readonly knownClosedKeys?: ReadonlySet<string>;
	readonly reservationTtlMs?: number;
	readonly environments?: EnvironmentConfigs;
	readonly onAction?: (action: PoolAction) => void;
};

export type PoolReconcileResult = {
	readonly state: PoolState;
	readonly actions: readonly PoolAction[];
	readonly activeCount: number;
};

export type PoolSchedulerOptions = {
	readonly dataDir: string;
	readonly configPath?: string;
	readonly spawn: PoolSpawner;
	readonly pause: PoolPauser;
	readonly isIssueClosed?: (ref: Ref) => Promise<boolean>;
	readonly now?: () => Millis;
	readonly fallbackIntervalMs?: number;
	readonly pidWatchIntervalMs?: number;
	readonly debounceMs?: number;
	readonly rootClosedCheckIntervalMs?: number;
	readonly externalAfterCheckIntervalMs?: number;
	readonly environments?: EnvironmentConfigs;
	readonly log?: (entry: Readonly<Record<string, unknown>>) => void;
};

export type PoolScheduler = {
	trigger(opts?: { readonly forceRootClosedCheck?: boolean }): Promise<PoolReconcileResult | null>;
	notifyChange(): void;
	notifyIssueClosed(issue: Ref): void;
	close(): Promise<void>;
};

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const POOL_STATUSES: readonly PoolEntryStatus[] = [
	"queued",
	"running",
	"paused_for_resource",
	"paused",
	"stopped",
	"waiting_external_deps",
];

class PoolCodecError extends Error {}

type Raw = Readonly<Record<string, unknown>>;

function fail(path: string, expected: string): never {
	throw new PoolCodecError(`${path}: expected ${expected}`);
}

function rec(v: unknown, path: string): Raw {
	return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Raw) : fail(path, "object");
}

function str(v: unknown, path: string): string {
	return typeof v === "string" ? v : fail(path, "string");
}

function strOrNull(v: unknown, path: string): string | null {
	return v === null ? null : str(v, path);
}

function int(v: unknown, path: string): number {
	return typeof v === "number" && Number.isInteger(v) ? v : fail(path, "integer");
}

function nonNegInt(v: unknown, path: string): number {
	const n = int(v, path);
	if (n < 0) fail(path, "non-negative integer");
	return n;
}

function intOrNull(v: unknown, path: string): number | null {
	return v === null ? null : int(v, path);
}

function oneOf<T extends string>(v: unknown, path: string, options: readonly T[]): T {
	const s = str(v, path);
	return options.find((o) => o === s) ?? fail(path, options.join(" | "));
}

function parseHarness(v: unknown, path: string): HarnessSpec | null {
	if (v === null) return null;
	const decoded = decodeHarnessSpec(v, path);
	if (!decoded.ok) throw new PoolCodecError(decoded.error);
	return decoded.value;
}

function parseOptionalStringRecord(v: unknown, path: string): Readonly<Record<string, string>> | undefined {
	if (v === undefined) return undefined;
	return parseStringRecord(v, path);
}

function parseStringRecord(v: unknown, path: string): Readonly<Record<string, string>> {
	const r = rec(v, path);
	const out: Record<string, string> = {};
	for (const [k, val] of Object.entries(r)) {
		out[k] = str(val, `${path}.${k}`);
	}
	return out;
}

function parseLaunch(v: unknown, path: string): AgendaLaunch {
	const r = rec(v, path);
	const reposRaw = parseStringRecord(r.repos, `${path}.repos`);
	const repos: Record<string, string> = {};
	for (const [k, val] of Object.entries(reposRaw)) {
		const parsed = parseRepo(k);
		if (parsed === null) fail(`${path}.repos.${k}`, "owner/repo");
		repos[repoKey(parsed)] = val;
	}
	const envRaw = parseStringRecord(r.env, `${path}.env`);
	for (const k of Object.keys(envRaw)) {
		if (!ENV_KEY.test(k)) fail(`${path}.env.${k}`, "valid environment variable name");
	}
	const autoReplayEvidence =
		r.autoReplayEvidence === undefined
			? undefined
			: typeof r.autoReplayEvidence === "boolean"
				? r.autoReplayEvidence
				: fail(`${path}.autoReplayEvidence`, "boolean");
	return {
		configPath: strOrNull(r.configPath, `${path}.configPath`),
		harness: parseHarness(r.harness, `${path}.harness`),
		promptsDir: strOrNull(r.promptsDir, `${path}.promptsDir`),
		workspace: strOrNull(r.workspace, `${path}.workspace`),
		repos,
		env: envRaw,
		...(autoReplayEvidence !== undefined ? { autoReplayEvidence } : {}),
	};
}

function parseEntry(v: unknown, path: string): PoolEntry {
	const r = rec(v, path);
	const rootRaw = str(r.rootKey, `${path}.rootKey`);
	const rootRef = parseRef(rootRaw);
	if (rootRef === null) fail(`${path}.rootKey`, "valid owner/repo#N reference");
	const rootKey = refKey(rootRef);
	if (!Array.isArray(r.after)) fail(`${path}.after`, "array");
	const after: string[] = [];
	const seenAfter = new Set<string>();
	for (let i = 0; i < r.after.length; i += 1) {
		const rawDep = str(r.after[i], `${path}.after[${i}]`);
		const depRef = parseRef(rawDep);
		if (depRef === null) fail(`${path}.after[${i}]`, "valid owner/repo#N reference");
		const key = refKey(depRef);
		if (key === rootKey) fail(`${path}.after[${i}]`, "dependency different from rootKey");
		if (!seenAfter.has(key)) {
			seenAfter.add(key);
			after.push(key);
		}
	}
	if (!Array.isArray(r.resources)) fail(`${path}.resources`, "array");
	const normalizedRes = normalizeResources(
		r.resources.map((raw, i) => {
			const parsed = parseResourceSpec(str(raw, `${path}.resources[${i}]`));
			return parsed.ok ? parsed.value.raw : fail(`${path}.resources[${i}]`, parsed.error);
		}),
	);
	if (!normalizedRes.ok) fail(`${path}.resources`, normalizedRes.error);
	const resources = normalizedRes.value;
	const pausedForResource = strOrNull(r.pausedForResource, `${path}.pausedForResource`);
	if (pausedForResource !== null) {
		const parsed = parseResourceSpec(pausedForResource);
		if (!parsed.ok) fail(`${path}.pausedForResource`, parsed.error);
	}
	const priority = r.priority === undefined ? false : typeof r.priority === "boolean" ? r.priority : fail(`${path}.priority`, "boolean");
	const grants = parseOptionalStringRecord(r.grants, `${path}.grants`);
	const unavailableEnvironments = parseOptionalStringRecord(r.unavailableEnvironments, `${path}.unavailableEnvironments`);
	return {
		rootKey,
		priority,
		after,
		resources,
		launch: parseLaunch(r.launch, `${path}.launch`),
		...(grants !== undefined ? { grants } : {}),
		...(unavailableEnvironments !== undefined ? { unavailableEnvironments } : {}),
		...(r.cliLaunch === undefined ? {} : { cliLaunch: parseLaunch(r.cliLaunch, `${path}.cliLaunch`) }),
		enqueuedAt: int(r.enqueuedAt, `${path}.enqueuedAt`),
		status: oneOf(r.status, `${path}.status`, POOL_STATUSES),
		startedAt: intOrNull(r.startedAt, `${path}.startedAt`),
		pausedForResource,
		pausedForResourceAt: intOrNull(r.pausedForResourceAt, `${path}.pausedForResourceAt`),
		overtaken: r.overtaken === undefined ? 0 : nonNegInt(r.overtaken, `${path}.overtaken`),
		lastReason: strOrNull(r.lastReason, `${path}.lastReason`),
		updatedAt: int(r.updatedAt, `${path}.updatedAt`),
	};
}

function parseReservations(v: unknown, path: string): PoolReservations {
	if (v === undefined) return {};
	const r = rec(v, path);
	const out: Record<string, readonly PoolReservation[]> = {};
	for (const [name, val] of Object.entries(r)) {
		const parsedName = parseResourceSpec(name);
		if (!parsedName.ok || parsedName.value.mode !== "whole") {
			fail(`${path}.${name}`, "valid resource name");
		}
		if (!Array.isArray(val)) fail(`${path}.${name}`, "array");
		out[parsedName.value.name] = val.map((raw, i) => {
			const itemPath = `${path}.${name}[${i}]`;
			const item = rec(raw, itemPath);
			const rootRef = parseRef(str(item.rootKey, `${itemPath}.rootKey`));
			if (rootRef === null) fail(`${itemPath}.rootKey`, "valid owner/repo#N reference");
			return { rootKey: refKey(rootRef), reservedAt: int(item.reservedAt, `${itemPath}.reservedAt`) };
		});
	}
	return out;
}

export function parsePoolState(raw: unknown): Result<PoolState, string> {
	try {
		const r = rec(raw, "pool");
		if (r.version !== POOL_STATE_VERSION) {
			return { ok: false, error: `pool.version: expected ${POOL_STATE_VERSION}, got ${JSON.stringify(r.version)}` };
		}
		const maxParallel = nonNegInt(r.maxParallel, "pool.maxParallel");
		if (!Array.isArray(r.entries)) fail("pool.entries", "array");
		const entries: PoolEntry[] = [];
		const seen = new Set<string>();
		for (let i = 0; i < r.entries.length; i += 1) {
			const entry = parseEntry(r.entries[i], `pool.entries[${i}]`);
			if (seen.has(entry.rootKey)) fail(`pool.entries[${i}].rootKey`, `unique rootKey (duplicate ${entry.rootKey})`);
			seen.add(entry.rootKey);
			entries.push(entry);
		}
		const reservations = parseReservations(r.reservations, "pool.reservations");
		return {
			ok: true,
			value: {
				version: POOL_STATE_VERSION,
				maxParallel,
				entries,
				reservations,
				updatedAt: int(r.updatedAt, "pool.updatedAt"),
			},
		};
	} catch (error) {
		if (error instanceof PoolCodecError) return { ok: false, error: error.message };
		throw error;
	}
}

export function emptyPoolState(now: Millis = Date.now(), maxParallel: number = DEFAULT_MAX_PARALLEL): PoolState {
	return {
		version: POOL_STATE_VERSION,
		maxParallel,
		entries: [],
		reservations: {},
		updatedAt: now,
	};
}

export function poolFilePath(dataDir: string): string {
	return join(dataDir, "pool.json");
}

function poolLockPath(dataDir: string): string {
	return join(dataDir, "pool.lock");
}

export async function withPoolLock<T>(dataDir: string, fn: () => Promise<T>): Promise<T> {
	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	const path = poolLockPath(dataDir);
	const handle = await open(path, "a", 0o600);
	try {
		await lockExclusive(handle.fd, path);
		return await fn();
	} finally {
		await handle.close();
	}
}

export async function loadPoolState(dataDir: string, now: () => Millis = Date.now): Promise<Result<PoolState, string>> {
	const raw = await readFile(poolFilePath(dataDir), "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (raw === null) return { ok: true, value: emptyPoolState(now()) };
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch (error) {
		return { ok: false, error: `pool.json is not JSON: ${error instanceof Error ? error.message : String(error)}` };
	}
	return parsePoolState(json);
}

export async function savePoolState(dataDir: string, state: PoolState): Promise<void> {
	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	const target = poolFilePath(dataDir);
	const tmp = `${target}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
	await rename(tmp, target);
}

export async function notifyLauncherPoolTick(
	port: number,
	dataDir: string,
): Promise<{ readonly ok: true; readonly result: PoolReconcileResult } | { readonly ok: false }> {
	try {
		const res = await fetch(`http://127.0.0.1:${port}/pool/tick`, {
			method: "POST",
			headers: { "content-type": "application/json", "x-tally-cli": "1" },
			body: JSON.stringify({ dataDir }),
			signal: AbortSignal.timeout(1_500),
		});
		if (!res.ok) return { ok: false };
		const body = (await res.json()) as { readonly ok?: boolean; readonly result?: PoolReconcileResult };
		if (body.ok !== true || body.result === undefined) return { ok: false };
		return { ok: true, result: body.result };
	} catch {
		return { ok: false };
	}
}

export async function isGitHubIssueClosed(ref: Ref): Promise<boolean> {
	return (await issueState(ref)) === "CLOSED";
}

function normalizeAfter(rootKey: string, after: readonly string[]): Result<readonly string[], string> {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of after) {
		const ref = parseRef(raw);
		if (ref === null) return { ok: false, error: `Invalid --after reference: ${raw}` };
		const key = refKey(ref);
		if (key === rootKey) return { ok: false, error: `Entry ${rootKey} cannot depend on itself via --after` };
		if (!seen.has(key)) {
			seen.add(key);
			out.push(key);
		}
	}
	return { ok: true, value: out };
}

export async function enqueuePoolEntry(options: {
	readonly dataDir: string;
	readonly reference: string;
	readonly priority?: boolean;
	readonly after?: readonly string[];
	readonly resources?: readonly string[];
	readonly repoResources?: Readonly<Record<string, readonly string[]>>;
	readonly launch?: AgendaLaunch;
	readonly cliLaunch?: AgendaLaunch;
	readonly now?: () => Millis;
}): Promise<Result<{ readonly entry: PoolEntry; readonly state: PoolState; readonly created: boolean }, string>> {
	const ref = parseRef(options.reference);
	if (ref === null) return { ok: false, error: `Invalid issue reference: ${options.reference}` };
	const rootKey = refKey(ref);
	const after = normalizeAfter(rootKey, options.after ?? []);
	if (!after.ok) return after;
	const rawLaunch = options.launch ?? EMPTY_LAUNCH;
	const wsLoaded =
		rawLaunch.workspace !== null ? await loadWorkspaceConductorConfig(rawLaunch.workspace) : { ok: true as const, value: null };
	if (!wsLoaded.ok) return wsLoaded;
	const mergedRepoResources = mergeRepoResources(options.repoResources, wsLoaded.value?.repoResources);
	if (!mergedRepoResources.ok) return mergedRepoResources;
	const repoDefaults = defaultResourcesForRepo(mergedRepoResources.value, repoKey(ref.repo));
	const resources = normalizeResources([...(options.resources ?? []), ...repoDefaults]);
	if (!resources.ok) return resources;
	const launch = mergeAgendaLaunch(applyWorkspaceConfigToLaunch(EMPTY_LAUNCH, wsLoaded.value), rawLaunch);
	const incomingCliLaunch = options.cliLaunch !== undefined ? options.cliLaunch : options.launch !== undefined ? rawLaunch : undefined;
	const now = options.now ?? Date.now;

	return withPoolLock(options.dataDir, async () => {
		const loaded = await loadPoolState(options.dataDir, now);
		if (!loaded.ok) return loaded;
		const ts = now();
		const agendaId = agendaIdForRef(ref);
		const holder = await agendaLockHolder(options.dataDir, agendaId);
		const alive = holder !== null;
		const existingIdx = loaded.value.entries.findIndex((e) => e.rootKey === rootKey);

		if (existingIdx >= 0) {
			const prev = loaded.value.entries[existingIdx]!;
			const mergedResources = normalizeResources([...prev.resources, ...resources.value]);
			if (!mergedResources.ok) return mergedResources;
			const mergedLaunch = options.launch !== undefined ? mergeAgendaLaunch(prev.launch, launch) : prev.launch;
			const mergedCliLaunch =
				incomingCliLaunch !== undefined ? mergeAgendaLaunch(prev.cliLaunch ?? prev.launch, incomingCliLaunch) : prev.cliLaunch;
			const nextStatus: PoolEntryStatus = alive
				? "running"
				: prev.status === "paused_for_resource" || prev.status === "waiting_external_deps"
					? prev.status
					: "queued";
			const updated: PoolEntry = {
				...prev,
				priority: prev.priority || Boolean(options.priority),
				after: options.after !== undefined ? after.value : prev.after,
				resources: mergedResources.value,
				launch: mergedLaunch,
				...(mergedCliLaunch !== undefined ? { cliLaunch: mergedCliLaunch } : {}),
				status: nextStatus,
				startedAt: alive ? (prev.startedAt ?? ts) : prev.startedAt,
				pausedForResource: nextStatus === "paused_for_resource" ? prev.pausedForResource : null,
				pausedForResourceAt: nextStatus === "paused_for_resource" ? prev.pausedForResourceAt : null,
				lastReason: !alive && prev.status === nextStatus ? prev.lastReason : null,
				updatedAt: ts,
			};
			const entries = [...loaded.value.entries];
			entries[existingIdx] = updated;
			const scopeCheck = validateResourceScopesAcrossPool(entries.flatMap((e) => e.resources));
			if (!scopeCheck.ok) return scopeCheck;
			const nextState: PoolState = { ...loaded.value, entries, updatedAt: ts };
			await savePoolState(options.dataDir, nextState);
			return { ok: true, value: { entry: updated, state: nextState, created: false } };
		}

		const entry: PoolEntry = {
			rootKey,
			priority: Boolean(options.priority),
			after: after.value,
			resources: resources.value,
			launch,
			cliLaunch: incomingCliLaunch ?? EMPTY_LAUNCH,
			enqueuedAt: ts,
			status: alive ? "running" : "queued",
			startedAt: alive ? ts : null,
			pausedForResource: null,
			pausedForResourceAt: null,
			overtaken: 0,
			lastReason: null,
			updatedAt: ts,
		};
		const entries = [...loaded.value.entries, entry];
		const scopeCheck = validateResourceScopesAcrossPool(entries.flatMap((e) => e.resources));
		if (!scopeCheck.ok) return scopeCheck;
		const nextState: PoolState = {
			...loaded.value,
			entries,
			updatedAt: ts,
		};
		await savePoolState(options.dataDir, nextState);
		return { ok: true, value: { entry, state: nextState, created: true } };
	});
}

function dropReservationsForRoot(
	reservations: PoolReservations | undefined,
	rootKey: string,
	names?: readonly string[],
): Record<string, readonly PoolReservation[]> {
	const out: Record<string, readonly PoolReservation[]> = {};
	if (reservations === undefined) return out;
	const lower = rootKey.toLowerCase();
	for (const [name, list] of Object.entries(reservations)) {
		const kept = names !== undefined && !names.includes(name) ? list : list.filter((res) => res.rootKey.toLowerCase() !== lower);
		if (kept.length > 0) out[name] = kept;
	}
	return out;
}

type ResourceHolder = { readonly rootKey: string; readonly shared: boolean };
type ResourceHolders = Map<string, ResourceHolder[]>;

function addHolder(holders: ResourceHolders, name: string, holder: ResourceHolder): void {
	const list = holders.get(name);
	if (list === undefined) holders.set(name, [holder]);
	else if (!list.some((h) => h.rootKey.toLowerCase() === holder.rootKey.toLowerCase())) list.push(holder);
}

function reservationHolders(entries: readonly PoolEntry[], reservations: PoolReservations, name: string): readonly ResourceHolder[] {
	return (reservations[name] ?? []).map((res) => {
		const lower = res.rootKey.toLowerCase();
		const entry = entries.find((e) => e.rootKey.toLowerCase() === lower);
		return { rootKey: res.rootKey, shared: entry !== undefined && usesResourceShared(entry.resources, name) };
	});
}

function conflictingHolder(spec: ResourceSpec, holders: readonly ResourceHolder[] | undefined, rootKey: string): string | undefined {
	const lower = rootKey.toLowerCase();
	const shared = isSharedUse(spec);
	return holders?.find((h) => h.rootKey.toLowerCase() !== lower && !(shared && h.shared))?.rootKey;
}

export async function removePoolEntry(options: {
	readonly dataDir: string;
	readonly reference: string;
	readonly now?: () => Millis;
}): Promise<Result<{ readonly removed: boolean; readonly rootKey: string; readonly state: PoolState }, string>> {
	const ref = parseRef(options.reference);
	if (ref === null) return { ok: false, error: `Invalid issue reference: ${options.reference}` };
	const rootKey = refKey(ref);
	const now = options.now ?? Date.now;

	return withPoolLock(options.dataDir, async () => {
		const loaded = await loadPoolState(options.dataDir, now);
		if (!loaded.ok) return loaded;
		const filtered = loaded.value.entries.filter((e) => e.rootKey !== rootKey);
		const nextReservations = dropReservationsForRoot(loaded.value.reservations, rootKey);
		const reservationsChanged = JSON.stringify(nextReservations) !== JSON.stringify(loaded.value.reservations ?? {});
		if (filtered.length === loaded.value.entries.length && !reservationsChanged) {
			return { ok: true, value: { removed: false, rootKey, state: loaded.value } };
		}
		const ts = now();
		const nextState: PoolState = { ...loaded.value, entries: filtered, reservations: nextReservations, updatedAt: ts };
		await savePoolState(options.dataDir, nextState);
		return { ok: true, value: { removed: filtered.length !== loaded.value.entries.length, rootKey, state: nextState } };
	});
}

export async function setPoolMaxParallel(options: {
	readonly dataDir: string;
	readonly maxParallel: number;
	readonly now?: () => Millis;
}): Promise<Result<PoolState, string>> {
	if (!Number.isInteger(options.maxParallel) || options.maxParallel < 0) {
		return { ok: false, error: "max-parallel must be a non-negative integer" };
	}
	const now = options.now ?? Date.now;
	return withPoolLock(options.dataDir, async () => {
		const loaded = await loadPoolState(options.dataDir, now);
		if (!loaded.ok) return loaded;
		const ts = now();
		const nextState: PoolState = { ...loaded.value, maxParallel: options.maxParallel, updatedAt: ts };
		await savePoolState(options.dataDir, nextState);
		return { ok: true, value: nextState };
	});
}

function parseEntryResources(entry: PoolEntry): readonly ResourceSpec[] {
	const out: ResourceSpec[] = [];
	for (const raw of entry.resources) {
		const parsed = parseResourceSpec(raw);
		if (parsed.ok) out.push(parsed.value);
	}
	return out;
}

type ResolvedResource = { readonly declared: ResourceSpec; readonly spec: ResourceSpec; readonly granted?: string };

function resolveEntryResources(entry: PoolEntry): readonly ResolvedResource[] {
	return parseEntryResources(entry).map((declared) => {
		if (!isAnyOfSpec(declared)) return { declared, spec: declared };
		const grant = entry.grants?.[declared.raw];
		if (grant !== undefined && specCandidates(declared).includes(grant)) {
			return { declared, spec: singleSpecForCandidate(declared, grant), granted: grant };
		}
		return { declared, spec: declared };
	});
}

function holderLookupFromGetter(get: (name: string) => readonly ResourceHolder[] | undefined): HolderLookup {
	return (spec, key) => {
		if (!isAnyOfSpec(spec)) return conflictingHolder(spec, get(spec.name), key);
		const candidates = specCandidates(spec);
		const blocked = candidates
			.map((candidate) => ({
				candidate,
				holder: conflictingHolder(singleSpecForCandidate(spec, candidate), get(candidate), key),
			}))
			.filter((entry) => entry.holder !== undefined);
		return blocked.length === candidates.length ? blocked[0]?.holder : undefined;
	};
}

function holderLookupFrom(holders: ResourceHolders): HolderLookup {
	return holderLookupFromGetter((name) => holders.get(name));
}

function reservationHolderMap(entries: readonly PoolEntry[], reservations: PoolReservations): ResourceHolders {
	const out: ResourceHolders = new Map();
	for (const [name, list] of Object.entries(reservations)) {
		for (const res of list) {
			const resEntry = entries.find((entry) => sameKey(entry.rootKey, res.rootKey));
			addHolder(out, name, {
				rootKey: res.rootKey,
				shared: resEntry !== undefined && usesResourceShared(resEntry.resources, name),
			});
		}
	}
	return out;
}

function specSatisfiesDeclared(declaredRaw: string | null, spec: ResourceSpec): boolean {
	if (declaredRaw === null) return false;
	const parsed = parseResourceSpec(declaredRaw);
	if (!parsed.ok) return false;
	if (parsed.value.raw === spec.raw) return true;
	return specCandidates(parsed.value).includes(spec.name);
}

function mergeHolders(...maps: readonly ResourceHolders[]): ResourceHolders {
	const out: ResourceHolders = new Map();
	for (const map of maps) {
		for (const [name, list] of map) {
			for (const holder of list) addHolder(out, name, holder);
		}
	}
	return out;
}

function groupCandidateNames(specs: readonly ResourceSpec[]): readonly string[] {
	const names: string[] = [];
	for (const spec of specs) {
		if (!isAnyOfSpec(spec)) continue;
		for (const candidate of specCandidates(spec)) {
			if (!names.includes(candidate)) names.push(candidate);
		}
	}
	return names;
}

type CandidateFailure = { readonly candidate: string; readonly reason: string; readonly holder?: string };
type CandidateSelection =
	| { readonly kind: "selected"; readonly candidate: string; readonly spec: ResourceSpec; readonly score: number }
	| { readonly kind: "unavailable"; readonly reasons: readonly CandidateFailure[] };

type CandidateContext = {
	readonly holderOf: HolderLookup;
	readonly snapshot: PoolSnapshot;
	readonly claimant: PoolEntry;
	readonly closed: ReadonlySet<string>;
	readonly probes: ReadonlyMap<string, EnvironmentAvailability>;
	readonly unavailable?: Readonly<Record<string, string>>;
};

function selectGroupCandidate(
	declared: ResourceSpec,
	rootKey: string,
	ctx: CandidateContext,
	opts?: { readonly grant?: string; readonly ignoreWaiterAhead?: boolean },
): CandidateSelection {
	const reasons: CandidateFailure[] = [];
	const available: { readonly candidate: string; readonly spec: ResourceSpec; readonly score: number }[] = [];
	const candidates = opts?.grant !== undefined ? [opts.grant] : specCandidates(declared);
	for (const candidate of candidates) {
		if (!specCandidates(declared).includes(candidate)) {
			reasons.push({ candidate, reason: "not a declared candidate" });
			continue;
		}
		const candidateSpec = singleSpecForCandidate(declared, candidate);
		const holder = ctx.holderOf(candidateSpec, rootKey);
		if (holder !== undefined) {
			reasons.push({ candidate, reason: `held by ${holder}`, holder });
			continue;
		}
		if (opts?.grant === undefined) {
			const unavailableReason = ctx.unavailable?.[candidate];
			if (unavailableReason !== undefined) {
				reasons.push({ candidate, reason: `unavailable: ${unavailableReason}` });
				continue;
			}
			const probe = ctx.probes.get(candidate);
			if (probe === undefined || !probe.configured) {
				reasons.push({ candidate, reason: "not configured" });
				continue;
			}
			if (!probe.available) {
				reasons.push({ candidate, reason: probe.reason ?? "unavailable" });
				continue;
			}
			if (opts?.ignoreWaiterAhead !== true) {
				const ahead = waiterAhead(ctx.snapshot, ctx.claimant, candidateSpec, ctx.holderOf, ctx.closed);
				if (ahead !== undefined) {
					reasons.push({ candidate, reason: `waiting behind ${ahead.rootKey}`, holder: ahead.rootKey });
					continue;
				}
			}
			available.push({ candidate, spec: candidateSpec, score: probe.score });
		} else {
			available.push({ candidate, spec: candidateSpec, score: 0 });
		}
	}
	if (available.length === 0) return { kind: "unavailable", reasons };
	available.sort((a, b) => b.score - a.score);
	const chosen = available[0]!;
	return { kind: "selected", candidate: chosen.candidate, spec: chosen.spec, score: chosen.score };
}

function formatCandidateFailures(reasons: readonly CandidateFailure[]): string {
	return reasons.map((failure) => `${failure.candidate}: ${failure.reason}`).join("; ");
}

function failureHolder(reasons: readonly CandidateFailure[]): string {
	const held = reasons.find((failure) => failure.holder !== undefined);
	return held?.holder ?? `unavailable (${formatCandidateFailures(reasons)})`;
}

function entryResourceHolders(
	entries: readonly PoolEntry[],
	stateFor: (rootKey: string) => AgendaState | null,
	excludeRootKey?: string,
): ResourceHolders {
	const holders: ResourceHolders = new Map();
	const excludeLower = excludeRootKey?.toLowerCase();
	for (const entry of entries) {
		if (excludeLower !== undefined && entry.rootKey.toLowerCase() === excludeLower) continue;
		const state = stateFor(entry.rootKey);
		if (entry.status === "paused_for_resource") {
			for (const name of state?.transit.heldResources ?? []) {
				addHolder(holders, name, { rootKey: entry.rootKey, shared: false });
			}
			continue;
		}
		if (entry.status !== "running") continue;
		for (const resolved of resolveEntryResources(entry)) {
			if (isAnyOfSpec(resolved.spec)) continue;
			if (occupiesResource(resolved.spec, state)) {
				addHolder(holders, resolved.spec.name, { rootKey: entry.rootKey, shared: isSharedUse(resolved.spec) });
			}
		}
		for (const seat of Object.values(state?.activeSeats ?? {})) {
			for (const name of seat.heldResources ?? []) {
				addHolder(holders, name, { rootKey: entry.rootKey, shared: usesResourceShared(entry.resources, name) });
			}
		}
	}
	return holders;
}

function isAcceptanceSeat(seat: ActiveSeat): boolean {
	return seat.role === "env_prep" || seat.role === "acceptance";
}

export function isHoldingResource(spec: ResourceSpec, state: AgendaState | null): boolean {
	if (state === null) return spec.mode === "whole";
	const candidates = specCandidates(spec);
	if (Object.values(state.activeSeats).some((seat) => candidates.some((name) => seat.heldResources?.includes(name)))) return true;
	if (isParked(state)) return false;
	if (spec.mode === "whole") return true;
	const kind = state.transit.stage.kind;
	if (spec.mode === "acceptance") {
		return (
			isAcceptanceStage(kind) ||
			(kind === "waiting_ci" && candidates.some((name) => state.transit.heldResources.includes(name))) ||
			Object.values(state.activeSeats).some(isAcceptanceSeat)
		);
	}
	if (spec.mode === "transit") {
		return kind !== "waiting_items" && kind !== "done" && kind !== "blocked";
	}
	return kind === spec.stage;
}

function occupiesResource(spec: ResourceSpec, state: AgendaState | null): boolean {
	if (isHoldingResource(spec, state)) return true;
	return (
		state !== null &&
		!isParked(state) &&
		spec.mode === "acceptance" &&
		state.transit.stage.kind === "waiting_items" &&
		specCandidates(spec).some((name) => state.transit.heldResources.includes(name))
	);
}

function resourceEnteredAt(spec: ResourceSpec, entry: PoolEntry, state: AgendaState | null): Millis {
	if (spec.mode === "whole" || state === null) return entry.startedAt ?? entry.enqueuedAt;
	if (spec.mode === "acceptance") {
		const times: number[] = [];
		const kind = state.transit.stage.kind;
		if (isAcceptanceStage(kind)) {
			times.push(state.transit.updatedAt);
		} else if (kind === "waiting_items" && state.transit.resourceHeldSince !== null) {
			times.push(state.transit.resourceHeldSince);
		}
		for (const seat of Object.values(state.activeSeats)) {
			if (isAcceptanceSeat(seat) || seat.heldResources?.includes(spec.name)) times.push(seat.startedAt);
		}
		return times.length > 0 ? Math.min(...times) : state.transit.updatedAt;
	}
	return state.transit.updatedAt;
}

function entryDiffers(a: PoolEntry, b: PoolEntry): boolean {
	return (
		a.rootKey !== b.rootKey ||
		a.priority !== b.priority ||
		a.status !== b.status ||
		a.startedAt !== b.startedAt ||
		a.pausedForResource !== b.pausedForResource ||
		a.pausedForResourceAt !== b.pausedForResourceAt ||
		a.overtaken !== b.overtaken ||
		a.lastReason !== b.lastReason ||
		a.enqueuedAt !== b.enqueuedAt ||
		JSON.stringify(a.after) !== JSON.stringify(b.after) ||
		JSON.stringify(a.resources) !== JSON.stringify(b.resources) ||
		JSON.stringify(a.grants ?? null) !== JSON.stringify(b.grants ?? null) ||
		JSON.stringify(a.unavailableEnvironments ?? null) !== JSON.stringify(b.unavailableEnvironments ?? null) ||
		JSON.stringify(a.launch) !== JSON.stringify(b.launch) ||
		JSON.stringify(a.cliLaunch ?? null) !== JSON.stringify(b.cliLaunch ?? null)
	);
}

function updateEntry(prev: PoolEntry, patch: Partial<Omit<PoolEntry, "rootKey" | "updatedAt">>, ts: Millis): PoolEntry {
	const candidate: PoolEntry = { ...prev, ...patch, updatedAt: prev.updatedAt };
	return entryDiffers(prev, candidate) ? { ...candidate, updatedAt: ts } : prev;
}

function poolChanged(prev: PoolState, next: PoolState): boolean {
	if (prev.maxParallel !== next.maxParallel || prev.entries.length !== next.entries.length) return true;
	if (JSON.stringify(prev.reservations ?? {}) !== JSON.stringify(next.reservations ?? {})) return true;
	for (let i = 0; i < prev.entries.length; i += 1) {
		if (entryDiffers(prev.entries[i]!, next.entries[i]!)) return true;
	}
	return false;
}

function isPostAcceptanceStage(state: AgendaState | null): boolean {
	if (state === null) return false;
	if (Object.values(state.activeSeats).some((seat) => isAcceptanceSeat(seat) || (seat.heldResources?.length ?? 0) > 0)) return false;
	const kind = state.transit.stage.kind;
	return (
		kind === "publishing_evidence" ||
		kind === "reviewing_evidence" ||
		kind === "landing" ||
		kind === "waiting_merge_queue" ||
		kind === "done"
	);
}

function hasPassedAcceptance(state: AgendaState | null): boolean {
	return isPostAcceptanceStage(state) && state?.transit.stage.kind !== "waiting_merge_queue";
}

function isRepairingTransit(state: AgendaState | null): boolean {
	const kind = state?.transit.stage.kind;
	return kind === "resolving_conflicts" || kind === "fixing_ci";
}

function hasStepsBeforeAcceptance(state: AgendaState): boolean {
	const kind = state.transit.stage.kind;
	return (
		kind === "resolving_conflicts" ||
		kind === "waiting_ci" ||
		kind === "fixing_ci" ||
		kind === "waiting_external_deps" ||
		kind === "blocked"
	);
}

function isReadyForAcceptanceTransit(state: AgendaState | null): boolean {
	if (state === null) return false;
	const items = Object.values(state.items);
	if (items.length === 0 || state.transit.stage.kind === "waiting_external_deps") return false;
	if (!items.every((item) => item.stage.kind === "merged_to_transit" || item.stage.kind === "done")) return false;
	return !isPostAcceptanceStage(state);
}

export function entryNeedsResourceNow(spec: ResourceSpec, entry: PoolEntry, state: AgendaState | null): boolean {
	if (occupiesResource(spec, state)) return true;
	if (state !== null && isParked(state)) return false;
	if (entry.status === "paused_for_resource" && entry.pausedForResource === spec.raw) return true;
	if (spec.mode === "acceptance" && isReadyForAcceptanceTransit(state)) return true;
	return false;
}

async function pruneReservations(
	dataDir: string,
	reservations: PoolReservations | undefined,
	entries: readonly PoolEntry[],
	agendaStates: ReadonlyMap<string, AgendaState> | null,
	now: Millis,
	ttlMs: number,
	liveAgendaIds?: ReadonlySet<string> | null,
): Promise<Record<string, readonly PoolReservation[]>> {
	const out: Record<string, readonly PoolReservation[]> = {};
	if (reservations === undefined) return out;
	const entryByLower = new Map(entries.map((e) => [e.rootKey.toLowerCase(), e]));
	for (const [name, res] of Object.entries(reservations).flatMap(([key, list]) => list.map((r) => [key, r] as const))) {
		if (now - res.reservedAt >= ttlMs) continue;
		const entry = entryByLower.get(res.rootKey.toLowerCase());
		if (entry === undefined || entry.status !== "running") continue;
		const ref = parseRef(entry.rootKey);
		if (ref === null) continue;
		const agendaId = agendaIdForRef(ref);
		const alive =
			liveAgendaIds !== undefined && liveAgendaIds !== null
				? liveAgendaIds.has(agendaId)
				: (await agendaLockHolder(dataDir, agendaId).catch(() => null)) !== null;
		if (!alive) continue;
		let agendaState: AgendaState | null = null;
		if (agendaStates !== null) {
			agendaState = agendaStates.get(agendaId) ?? null;
		} else {
			const loaded = await loadAgendaState(dataDir, agendaId).catch(() => null);
			agendaState = loaded?.ok ? loaded.value : null;
		}
		if (agendaState !== null && agendaState.status !== "running" && agendaState.status !== "paused") continue;
		if (agendaState !== null && agendaState.pausedForResource !== null && agendaState.updatedAt > res.reservedAt) continue;
		const specsForName = parseEntryResources(entry).filter((s) => specCandidates(s).includes(name));
		if (
			specsForName.length > 0 &&
			specsForName.every(isAcceptanceScoped) &&
			(hasPassedAcceptance(agendaState) || isRepairingTransit(agendaState))
		) {
			continue;
		}
		out[name] = [...(out[name] ?? []), res];
	}
	return out;
}

async function collectActiveHolders(dataDir: string, pool: PoolState, excludeRootKey: string): Promise<ResourceHolders> {
	const excludeLower = excludeRootKey.toLowerCase();
	const holders: ResourceHolders = new Map();
	const entryById = new Map<string, PoolEntry>();
	const aliveById = new Map<string, { readonly rootKey: string; readonly state: AgendaState | null }>();

	const summaries = await listAgendas(dataDir).catch(() => []);
	for (const summary of summaries) {
		if (!summary.daemonAlive) continue;
		const loaded = await loadAgendaState(dataDir, summary.agendaId);
		aliveById.set(summary.agendaId, {
			rootKey: summary.rootKey,
			state: loaded.ok ? loaded.value : null,
		});
	}

	for (const entry of pool.entries) {
		const ref = parseRef(entry.rootKey);
		if (ref === null) continue;
		const id = agendaIdForRef(ref);
		entryById.set(id, entry);
		if (!aliveById.has(id)) {
			const lockHolder = await agendaLockHolder(dataDir, id).catch(() => null);
			if (lockHolder !== null) {
				const loaded = await loadAgendaState(dataDir, id);
				aliveById.set(id, {
					rootKey: entry.rootKey,
					state: loaded.ok ? loaded.value : null,
				});
			} else if (entry.status === "paused_for_resource" && entry.rootKey.toLowerCase() !== excludeLower) {
				const loaded = await loadAgendaState(dataDir, id);
				for (const name of (loaded.ok ? loaded.value?.transit.heldResources : undefined) ?? []) {
					addHolder(holders, name, { rootKey: entry.rootKey, shared: false });
				}
			}
		}
	}

	for (const [id, info] of aliveById) {
		if (info.rootKey.toLowerCase() === excludeLower) continue;
		const poolEntry = entryById.get(id);
		const registered = poolEntry?.resources ?? [];
		const isRegistered = (name: string) =>
			registered.some((raw) => {
				const parsed = parseResourceSpec(raw);
				return parsed.ok && specCandidates(parsed.value).includes(name);
			});
		const hold = (name: string) =>
			addHolder(holders, name, {
				rootKey: info.rootKey,
				shared: usesResourceShared(isRegistered(name) ? registered : (info.state?.resources ?? []), name),
			});
		const stateOnly = info.state?.resources ?? [];
		const declaredResources = [...registered, ...stateOnly];
		const resolved: { readonly raw: string; readonly spec: ResourceSpec }[] = [];
		const seenRaw = new Set<string>();
		for (const raw of declaredResources) {
			if (seenRaw.has(raw)) continue;
			seenRaw.add(raw);
			const parsed = parseResourceSpec(raw);
			if (!parsed.ok) continue;
			if (isAnyOfSpec(parsed.value)) {
				const grant = poolEntry?.grants?.[parsed.value.raw];
				if (grant === undefined || !specCandidates(parsed.value).includes(grant)) continue;
				resolved.push({ raw, spec: singleSpecForCandidate(parsed.value, grant) });
			} else {
				resolved.push({ raw, spec: parsed.value });
			}
		}
		for (const { spec } of resolved) {
			if (occupiesResource(spec, info.state)) hold(spec.name);
		}
		for (const seat of Object.values(info.state?.activeSeats ?? {})) {
			for (const name of seat.heldResources ?? []) hold(name);
		}
	}
	return holders;
}

export type ActiveResourceBlocker = {
	readonly resourceRaw: string;
	readonly resourceName: string;
	readonly holder: string;
	readonly candidateReasons?: readonly { readonly candidate: string; readonly reason: string; readonly holder?: string }[];
};

export async function peekActiveResourceHolder(
	dataDir: string,
	rootKey: string,
	resources: readonly string[],
	modeFilter?: (spec: ResourceSpec) => boolean,
	now: Millis = Date.now(),
	reservationTtlMs: number = DEFAULT_RESERVATION_TTL_MS,
	closed: ReadonlySet<string> = NONE_CLOSED,
	environments?: EnvironmentConfigs,
): Promise<Result<ActiveResourceBlocker | null, string>> {
	const ref = parseRef(rootKey);
	if (ref === null) return { ok: false, error: `Invalid issue reference: ${rootKey}` };
	const normalizedRootKey = refKey(ref);
	const normalizedRes = normalizeResources(resources);
	if (!normalizedRes.ok) return normalizedRes;
	const specs: ResourceSpec[] = [];
	const seenNames = new Set<string>();
	for (const raw of normalizedRes.value) {
		const parsed = parseResourceSpec(raw);
		if (!parsed.ok) return parsed;
		if (modeFilter !== undefined && !modeFilter(parsed.value)) continue;
		if (!seenNames.has(parsed.value.name)) {
			seenNames.add(parsed.value.name);
			specs.push(parsed.value);
		}
	}
	if (specs.length === 0) return { ok: true, value: null };
	const probes = await probeEnvironments(environments, groupCandidateNames(specs));
	return withPoolLock(dataDir, async () => {
		const loaded = await loadPoolState(dataDir, () => now);
		if (!loaded.ok) return loaded;
		const pool = loaded.value;
		const activeHolders = await collectActiveHolders(dataDir, pool, normalizedRootKey);
		const reservations = await pruneReservations(dataDir, pool.reservations, pool.entries, null, now, reservationTtlMs);
		const snapshot = await readSnapshot(dataDir, pool.entries);
		const claimant = pool.entries.find((entry) => sameKey(entry.rootKey, normalizedRootKey));
		const reservationMap: ResourceHolders = new Map();
		for (const [name, list] of Object.entries(reservations)) {
			for (const res of list) {
				const resEntry = pool.entries.find((entry) => sameKey(entry.rootKey, res.rootKey));
				addHolder(reservationMap, name, {
					rootKey: res.rootKey,
					shared: resEntry !== undefined && usesResourceShared(resEntry.resources, name),
				});
			}
		}
		const allHolders = mergeHolders(
			activeHolders,
			entryResourceHolders(pool.entries, snapshot.stateFor, normalizedRootKey),
			reservationMap,
		);
		const holderOf = holderLookupFrom(allHolders);
		const reserved = (name: string): boolean => (reservations[name] ?? []).some((res) => sameKey(res.rootKey, normalizedRootKey));
		const context: CandidateContext = {
			holderOf,
			snapshot,
			claimant: claimant ?? newEntry(normalizedRootKey, resources, now),
			closed,
			probes,
			unavailable: claimant?.unavailableEnvironments,
		};
		for (const spec of specs) {
			if (!isAnyOfSpec(spec)) {
				const holder =
					holderOf(spec, normalizedRootKey) ??
					(claimant === undefined || reserved(spec.name) ? undefined : waiterAhead(snapshot, claimant, spec, holderOf, closed)?.rootKey);
				if (holder !== undefined) {
					return { ok: true, value: { resourceRaw: spec.raw, resourceName: spec.name, holder } };
				}
				continue;
			}
			const grant = claimant?.grants?.[spec.raw];
			const selection = selectGroupCandidate(spec, normalizedRootKey, context, {
				...(grant !== undefined ? { grant } : {}),
				ignoreWaiterAhead: grant !== undefined,
			});
			if (selection.kind === "unavailable") {
				return {
					ok: true,
					value: {
						resourceRaw: spec.raw,
						resourceName: spec.name,
						holder: failureHolder(selection.reasons),
						candidateReasons: selection.reasons,
					},
				};
			}
		}
		return { ok: true, value: null };
	});
}

export async function activeReservedResourceSpecsForRoot(
	dataDir: string,
	rootKey: string,
	agendaResources: readonly string[],
	now: Millis = Date.now(),
	ttlMs: number = DEFAULT_RESERVATION_TTL_MS,
): Promise<Result<readonly ResourceSpec[], string>> {
	const loaded = await loadPoolState(dataDir, () => now);
	if (!loaded.ok) return loaded;
	const reservations = loaded.value.reservations;
	if (reservations === undefined) return { ok: true, value: [] };
	const lower = rootKey.toLowerCase();
	const entry = loaded.value.entries.find((e) => e.rootKey.toLowerCase() === lower);
	const knownSpecs: ResourceSpec[] = [];
	const seenKnown = new Set<string>();
	for (const raw of [...agendaResources, ...(entry?.resources ?? [])]) {
		const parsed = parseResourceSpec(raw);
		if (parsed.ok && !seenKnown.has(parsed.value.raw)) {
			seenKnown.add(parsed.value.raw);
			knownSpecs.push(parsed.value);
		}
	}
	const out: ResourceSpec[] = [];
	const seenOut = new Set<string>();
	for (const [name, list] of Object.entries(reservations)) {
		if (!list.some((res) => res.rootKey.toLowerCase() === lower && now - res.reservedAt < ttlMs)) continue;
		const matched = knownSpecs.filter((sp) => specCandidates(sp).includes(name));
		if (matched.length > 0) {
			for (const sp of matched) {
				if (!seenOut.has(sp.raw)) {
					seenOut.add(sp.raw);
					out.push(sp);
				}
			}
		} else {
			const parsed = parseResourceSpec(name);
			if (parsed.ok && !seenOut.has(parsed.value.raw)) {
				seenOut.add(parsed.value.raw);
				out.push(parsed.value);
			}
		}
	}
	return { ok: true, value: out };
}

export async function releaseUnavailableEnvironment(
	dataDir: string,
	rootKey: string,
	candidate: string,
	reason: string,
	now: Millis = Date.now(),
): Promise<Result<PoolState, string>> {
	const ref = parseRef(rootKey);
	if (ref === null) return { ok: false, error: `Invalid issue reference: ${rootKey}` };
	const normalizedRootKey = refKey(ref);
	return withPoolLock(dataDir, async () => {
		const loaded = await loadPoolState(dataDir, () => now);
		if (!loaded.ok) return loaded;
		const prevPool = loaded.value;
		const idx = prevPool.entries.findIndex((entry) => entry.rootKey.toLowerCase() === normalizedRootKey.toLowerCase());
		if (idx < 0) return { ok: false, error: `No pool entry for ${normalizedRootKey}` };
		const entry = prevPool.entries[idx]!;
		const grants = { ...(entry.grants ?? {}) };
		let released = false;
		for (const [raw, granted] of Object.entries(grants)) {
			if (granted !== candidate) continue;
			delete grants[raw];
			released = true;
		}
		const entries = [...prevPool.entries];
		entries[idx] = updateEntry(
			entry,
			{
				...(Object.keys(grants).length > 0 ? { grants } : {}),
				unavailableEnvironments: { ...(entry.unavailableEnvironments ?? {}), [candidate]: reason },
			},
			now,
		);
		const nextEntry = entries[idx]!;
		if (released && entry.grants !== undefined && Object.keys(grants).length === 0) {
			const { grants: _removedGrants, ...rest } = nextEntry;
			entries[idx] = rest;
		}
		const candidatePool: PoolState = { ...prevPool, entries, updatedAt: prevPool.updatedAt };
		if (!poolChanged(prevPool, candidatePool)) return { ok: true, value: prevPool };
		const nextPool: PoolState = { ...candidatePool, updatedAt: now };
		await savePoolState(dataDir, nextPool);
		return { ok: true, value: nextPool };
	});
}

export async function markPoolEntryPausedForResource(
	dataDir: string,
	rootKey: string,
	resourceRaw: string,
	holder: string | null,
	resources: readonly string[],
	launch: AgendaLaunch,
	now: Millis = Date.now(),
	opts?: { readonly priority?: boolean; readonly cliLaunch?: AgendaLaunch },
): Promise<Result<void, string>> {
	const ref = parseRef(rootKey);
	if (ref === null) return { ok: false, error: `Invalid issue reference: ${rootKey}` };
	const normalizedRootKey = refKey(ref);
	const agendaId = agendaIdForRef(ref);
	const parsedSpec = parseResourceSpec(resourceRaw);
	if (!parsedSpec.ok) return parsedSpec;
	const normalizedRes = normalizeResources([...resources, parsedSpec.value.raw]);
	const effectiveResources = normalizedRes.ok ? normalizedRes.value : [parsedSpec.value.raw];

	return withPoolLock(dataDir, async () => {
		const liveHolder = await agendaLockHolder(dataDir, agendaId).catch(() => null);
		if (liveHolder !== null) return { ok: true, value: undefined };
		const loaded = await loadPoolState(dataDir, () => now);
		if (!loaded.ok) return loaded;
		const prevPool = loaded.value;
		const existingIdx = prevPool.entries.findIndex((e) => e.rootKey.toLowerCase() === normalizedRootKey.toLowerCase());
		const reason =
			holder !== null ? `paused for resource ${parsedSpec.value.raw} (held by ${holder})` : `paused for resource ${parsedSpec.value.raw}`;
		const entries = [...prevPool.entries];
		if (existingIdx >= 0) {
			const prev = entries[existingIdx]!;
			const mergedRes = normalizeResources([...prev.resources, ...effectiveResources]);
			entries[existingIdx] = updateEntry(
				prev,
				{
					priority: prev.priority || Boolean(opts?.priority),
					resources: mergedRes.ok ? mergedRes.value : prev.resources,
					launch: mergeAgendaLaunch(prev.launch, launch),
					...(opts?.cliLaunch !== undefined ? { cliLaunch: mergeAgendaLaunch(prev.cliLaunch ?? prev.launch, opts.cliLaunch) } : {}),
					status: "paused_for_resource",
					pausedForResource: parsedSpec.value.raw,
					pausedForResourceAt: prev.pausedForResourceAt ?? now,
					lastReason: prev.status === "paused_for_resource" && prev.lastReason !== null ? prev.lastReason : reason,
				},
				now,
			);
		} else {
			entries.push({
				rootKey: normalizedRootKey,
				priority: Boolean(opts?.priority),
				after: [],
				resources: effectiveResources,
				launch,
				...(opts?.cliLaunch !== undefined ? { cliLaunch: opts.cliLaunch } : {}),
				enqueuedAt: now,
				status: "paused_for_resource",
				startedAt: now,
				pausedForResource: parsedSpec.value.raw,
				pausedForResourceAt: now,
				overtaken: 0,
				lastReason: reason,
				updatedAt: now,
			});
		}
		const nextReservations = dropReservationsForRoot(prevPool.reservations, normalizedRootKey);
		const candidatePool: PoolState = {
			...prevPool,
			entries,
			reservations: nextReservations,
			updatedAt: prevPool.updatedAt,
		};
		if (poolChanged(prevPool, candidatePool)) {
			await savePoolState(dataDir, { ...candidatePool, updatedAt: now });
		}
		return { ok: true, value: undefined };
	});
}

export async function clearQueuedPrerequisites(dataDir: string, rootKey: string, taken: readonly string[]): Promise<void> {
	await withPoolLock(dataDir, async () => {
		const loaded = await loadPoolState(dataDir);
		if (!loaded.ok) return;
		const entries = loaded.value.entries.map((entry) =>
			sameKey(entry.rootKey, rootKey) ? { ...entry, after: entry.after.filter((key) => !taken.includes(key)) } : entry,
		);
		await savePoolState(dataDir, { ...loaded.value, entries });
	});
}

export type PoolSnapshot = {
	readonly entries: readonly PoolEntry[];
	readonly stateFor: (rootKey: string) => AgendaState | null;
};

async function readSnapshot(dataDir: string, entries: readonly PoolEntry[]): Promise<PoolSnapshot> {
	const states = new Map<string, AgendaState>();
	for (const { rootKey } of entries) {
		const ref = parseRef(rootKey);
		const loaded = ref === null ? null : await loadAgendaState(dataDir, agendaIdForRef(ref));
		if (loaded?.ok && loaded.value !== null) states.set(rootKey.toLowerCase(), loaded.value);
	}
	return { entries, stateFor: (rootKey) => states.get(rootKey.toLowerCase()) ?? null };
}

export async function loadPoolSnapshot(dataDir: string): Promise<PoolSnapshot> {
	const loaded = await loadPoolState(dataDir);
	return loaded.ok ? readSnapshot(dataDir, loaded.value.entries) : { entries: [], stateFor: () => null };
}

const NONE_CLOSED: ReadonlySet<string> = new Set();

export function orderTrees({ entries, stateFor }: PoolSnapshot, closed: ReadonlySet<string>): readonly OrderTree[] {
	return entries.map(({ rootKey, priority, after }) => {
		const state = stateFor(rootKey);
		if (state !== null) return treeOf(state, priority, after, closed);
		return queuedTree(
			rootKey,
			priority,
			after.filter((on) => !closed.has(on.toLowerCase())),
		);
	});
}

function clashes(a: ResourceSpec, b: ResourceSpec): boolean {
	if (isSharedUse(a) && isSharedUse(b)) return false;
	const bc = new Set(specCandidates(b));
	return specCandidates(a).some((name) => bc.has(name));
}

function neededSpecs(entry: PoolEntry, state: AgendaState | null): readonly ResourceSpec[] {
	return resolveEntryResources(entry)
		.map((resolved) => resolved.spec)
		.filter((spec) => entryNeedsResourceNow(spec, entry, state));
}

function newEntry(rootKey: string, resources: readonly string[], now: Millis): PoolEntry {
	return {
		rootKey,
		priority: false,
		after: [],
		resources,
		launch: EMPTY_LAUNCH,
		enqueuedAt: now,
		status: "running",
		startedAt: now,
		pausedForResource: null,
		pausedForResourceAt: null,
		overtaken: 0,
		lastReason: null,
		updatedAt: now,
	};
}

type HolderLookup = (spec: ResourceSpec, rootKey: string) => string | undefined;

function resourceEdges({ entries, stateFor }: PoolSnapshot, holderOf: HolderLookup): readonly ResourceEdge[] {
	return entries
		.filter((entry) => entry.status === "paused_for_resource")
		.flatMap((entry) =>
			neededSpecs(entry, stateFor(entry.rootKey)).flatMap((spec) => {
				const holder = holderOf(spec, entry.rootKey);
				return holder === undefined ? [] : [{ waiter: entry.rootKey, holder }];
			}),
		);
}

export type QueueRanks = ReadonlyMap<string, TreeRank>;

export function compareInQueue(ranks: QueueRanks): (a: PoolEntry, b: PoolEntry) => number {
	const rankOf = (entry: PoolEntry): TreeRank => ranks.get(entry.rootKey.toLowerCase()) ?? { urgent: entry.priority, path: 0, blocks: [] };
	return (a, b) => {
		const byAge =
			(a.pausedForResourceAt ?? a.enqueuedAt) - (b.pausedForResourceAt ?? b.enqueuedAt) ||
			a.enqueuedAt - b.enqueuedAt ||
			a.rootKey.localeCompare(b.rootKey);
		const passedOver = Number(b.overtaken >= MAX_OVERTAKES) - Number(a.overtaken >= MAX_OVERTAKES);
		if (passedOver !== 0) return passedOver;
		if (a.overtaken >= MAX_OVERTAKES) return byAge;
		const [rankA, rankB] = [rankOf(a), rankOf(b)];
		return (
			Number(rankB.urgent) - Number(rankA.urgent) ||
			rankB.path - rankA.path ||
			rankB.blocks.length - rankA.blocks.length ||
			Number(b.status === "paused_for_resource") - Number(a.status === "paused_for_resource") ||
			byAge
		);
	};
}

function waiterAhead(
	snapshot: PoolSnapshot,
	claimant: PoolEntry,
	spec: ResourceSpec,
	holderOf: HolderLookup,
	closed: ReadonlySet<string>,
): PoolEntry | undefined {
	const others = snapshot.entries.filter((entry) => !sameKey(entry.rootKey, claimant.rootKey));
	const queue: PoolSnapshot = { ...snapshot, entries: [...others, claimant] };
	const compare = compareInQueue(rankTrees(buildOrderGraph(orderTrees(queue, closed)), resourceEdges(queue, holderOf)));
	return others
		.filter((entry) => entry.status === "paused_for_resource" && compare(entry, claimant) < 0)
		.sort(compare)
		.find((entry) => {
			const needs = neededSpecs(entry, snapshot.stateFor(entry.rootKey));
			if (!needs.some((need) => clashes(need, spec))) return false;
			return entry.overtaken >= MAX_OVERTAKES || needs.every((need) => holderOf(need, entry.rootKey) === undefined);
		});
}

function countOvertaken(
	{ entries, stateFor }: PoolSnapshot,
	admitted: { readonly rootKey: string; readonly since: Millis; readonly specs: readonly ResourceSpec[] },
): readonly PoolEntry[] {
	return entries.map((entry) => {
		if (entry.status !== "paused_for_resource" || sameKey(entry.rootKey, admitted.rootKey)) return entry;
		if ((entry.pausedForResourceAt ?? entry.enqueuedAt) > admitted.since) return entry;
		const passed = neededSpecs(entry, stateFor(entry.rootKey)).some((need) => admitted.specs.some((spec) => clashes(need, spec)));
		return passed ? { ...entry, overtaken: entry.overtaken + 1 } : entry;
	});
}

export type ResourceClaimOutcome =
	| {
			readonly kind: "claimed";
			readonly heldResourceNames: readonly string[];
			readonly grantedResources?: Readonly<Record<string, string>>;
	  }
	| {
			readonly kind: "deferred";
			readonly resourceName: string;
			readonly resourceRaw: string;
			readonly holder: string;
			readonly candidateReasons?: readonly { readonly candidate: string; readonly reason: string; readonly holder?: string }[];
	  };

type PlannedResource = {
	readonly declared: ResourceSpec;
	readonly spec: ResourceSpec;
	readonly heldName: string;
	readonly admitted: boolean;
	readonly grant?: { readonly specRaw: string; readonly candidate: string };
};

export async function tryClaimOrDeferResources(
	dataDir: string,
	rootKey: string,
	resources: readonly string[],
	now: Millis = Date.now(),
	opts?: {
		readonly launch?: AgendaLaunch;
		readonly cliLaunch?: AgendaLaunch;
		readonly priority?: boolean;
		readonly heldNames?: readonly string[];
		readonly closed?: ReadonlySet<string>;
		readonly reservationTtlMs?: number;
		readonly environments?: EnvironmentConfigs;
		readonly onClaimed?: (info?: {
			readonly heldResourceNames: readonly string[];
			readonly grantedResources: Readonly<Record<string, string>>;
		}) => Promise<void>;
	},
): Promise<Result<ResourceClaimOutcome, string>> {
	const ref = parseRef(rootKey);
	if (ref === null) return { ok: false, error: `Invalid issue reference: ${rootKey}` };
	const normalizedRootKey = refKey(ref);
	const normalizedRes = normalizeResources(resources);
	if (!normalizedRes.ok) return normalizedRes;
	if (normalizedRes.value.length === 0) {
		if (opts?.onClaimed !== undefined) await opts.onClaimed({ heldResourceNames: [], grantedResources: {} });
		return { ok: true, value: { kind: "claimed", heldResourceNames: [] } };
	}
	const specs: ResourceSpec[] = [];
	const seenNames = new Set<string>();
	for (const raw of normalizedRes.value) {
		const parsed = parseResourceSpec(raw);
		if (!parsed.ok) return parsed;
		if (!seenNames.has(parsed.value.name)) {
			seenNames.add(parsed.value.name);
			specs.push(parsed.value);
		}
	}
	const hasGroupInput = specs.some(isAnyOfSpec);
	const probes = await probeEnvironments(opts?.environments, groupCandidateNames(specs));
	const ttlMs = opts?.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS;

	return withPoolLock(dataDir, async () => {
		const loaded = await loadPoolState(dataDir, () => now);
		if (!loaded.ok) return loaded;
		const prevPool = loaded.value;
		const activeHolders = await collectActiveHolders(dataDir, prevPool, normalizedRootKey);
		const reservations = await pruneReservations(dataDir, prevPool.reservations, prevPool.entries, null, now, ttlMs);
		const existingIdx = prevPool.entries.findIndex((e) => e.rootKey.toLowerCase() === normalizedRootKey.toLowerCase());
		const snapshot = await readSnapshot(dataDir, prevPool.entries);
		const known = prevPool.entries[existingIdx];
		const claimant: PoolEntry = {
			...(known ?? newEntry(normalizedRootKey, normalizedRes.value, now)),
			priority: Boolean(opts?.priority) || known?.priority === true,
		};
		const reservationMap: ResourceHolders = new Map();
		for (const [name, list] of Object.entries(reservations)) {
			for (const res of list) {
				const resEntry = prevPool.entries.find((entry) => sameKey(entry.rootKey, res.rootKey));
				addHolder(reservationMap, name, {
					rootKey: res.rootKey,
					shared: resEntry !== undefined && usesResourceShared(resEntry.resources, name),
				});
			}
		}
		const combinedHolders = mergeHolders(
			activeHolders,
			entryResourceHolders(prevPool.entries, snapshot.stateFor, normalizedRootKey),
			reservationMap,
		);
		const baseHolderOf = holderLookupFrom(combinedHolders);
		const holderOf: HolderLookup = (spec, key) =>
			!sameKey(key, normalizedRootKey) && specCandidates(spec).some((name) => opts?.heldNames?.includes(name))
				? normalizedRootKey
				: baseHolderOf(spec, key);
		const context: CandidateContext = {
			holderOf,
			snapshot,
			claimant,
			closed: opts?.closed ?? NONE_CLOSED,
			probes,
			unavailable: known?.unavailableEnvironments,
		};

		const planned: PlannedResource[] = [];
		const selectedGrants: Record<string, string> = {};
		let blocker: { readonly declared: ResourceSpec; readonly holder: string; readonly reasons?: readonly CandidateFailure[] } | null = null;
		for (const spec of specs) {
			if (!isAnyOfSpec(spec)) {
				const holder =
					holderOf(spec, normalizedRootKey) ??
					(opts?.heldNames?.includes(spec.name) !== true &&
					!(reservations[spec.name] ?? []).some((res) => sameKey(res.rootKey, normalizedRootKey))
						? waiterAhead(snapshot, claimant, spec, holderOf, opts?.closed ?? NONE_CLOSED)?.rootKey
						: undefined);
				if (holder !== undefined) {
					blocker = { declared: spec, holder };
					break;
				}
				const alreadyHeld = opts?.heldNames?.includes(spec.name) === true;
				const reservedSelf = (reservations[spec.name] ?? []).some((res) => sameKey(res.rootKey, normalizedRootKey));
				planned.push({ declared: spec, spec, heldName: spec.name, admitted: !alreadyHeld && !reservedSelf });
				continue;
			}
			const existingGrant = known?.grants?.[spec.raw];
			const grantCandidate = existingGrant !== undefined && specCandidates(spec).includes(existingGrant) ? existingGrant : undefined;
			const selection = selectGroupCandidate(spec, normalizedRootKey, context, {
				...(grantCandidate !== undefined ? { grant: grantCandidate } : {}),
				ignoreWaiterAhead: grantCandidate !== undefined,
			});
			if (selection.kind === "unavailable") {
				blocker = { declared: spec, holder: failureHolder(selection.reasons), reasons: selection.reasons };
				break;
			}
			const alreadyHeld = opts?.heldNames?.includes(selection.candidate) === true;
			const reservedSelf = (reservations[selection.candidate] ?? []).some((res) => sameKey(res.rootKey, normalizedRootKey));
			const needsGrant = grantCandidate === undefined;
			if (needsGrant) selectedGrants[spec.raw] = selection.candidate;
			planned.push({
				declared: spec,
				spec: selection.spec,
				heldName: selection.candidate,
				admitted: needsGrant && !alreadyHeld && !reservedSelf,
				grant: grantCandidate === undefined ? { specRaw: spec.raw, candidate: selection.candidate } : undefined,
			});
		}

		if (blocker !== null) {
			const literature = blocker.reasons !== undefined;
			const reason = literature
				? `paused for resource ${blocker.declared.raw} (${formatCandidateFailures(blocker.reasons!)})`
				: `paused for resource ${blocker.declared.raw} (held by ${blocker.holder})`;
			const entries = [...prevPool.entries];
			if (existingIdx >= 0) {
				const prev = entries[existingIdx]!;
				const mergedRes = normalizeResources([...prev.resources, ...normalizedRes.value]);
				entries[existingIdx] = updateEntry(
					prev,
					{
						priority: prev.priority || Boolean(opts?.priority),
						resources: mergedRes.ok ? mergedRes.value : prev.resources,
						launch: opts?.launch !== undefined ? mergeAgendaLaunch(prev.launch, opts.launch) : prev.launch,
						...(opts?.cliLaunch !== undefined ? { cliLaunch: mergeAgendaLaunch(prev.cliLaunch ?? prev.launch, opts.cliLaunch) } : {}),
						status: "paused_for_resource",
						pausedForResource: blocker.declared.raw,
						pausedForResourceAt: now,
						lastReason: reason,
					},
					now,
				);
			} else {
				entries.push({
					rootKey: normalizedRootKey,
					priority: Boolean(opts?.priority),
					after: [],
					resources: normalizedRes.value,
					launch: opts?.launch ?? EMPTY_LAUNCH,
					...(opts?.cliLaunch !== undefined ? { cliLaunch: opts.cliLaunch } : {}),
					enqueuedAt: now,
					status: "paused_for_resource",
					startedAt: now,
					pausedForResource: blocker.declared.raw,
					pausedForResourceAt: now,
					overtaken: 0,
					lastReason: reason,
					updatedAt: now,
				});
			}
			const nextReservations = dropReservationsForRoot(reservations, normalizedRootKey);
			const nextPool: PoolState = {
				...prevPool,
				entries,
				reservations: nextReservations,
				updatedAt: now,
			};
			await savePoolState(dataDir, nextPool);
			return {
				ok: true,
				value: {
					kind: "deferred",
					resourceName: blocker.declared.name,
					resourceRaw: blocker.declared.raw,
					holder: blocker.holder,
					...(blocker.reasons !== undefined ? { candidateReasons: blocker.reasons } : {}),
				},
			};
		}

		const heldResourceNames = planned.map((item) => item.heldName);
		const admittedSpecs = planned.filter((item) => item.admitted).map((item) => item.spec);
		const nextGrants = { ...(known?.grants ?? {}), ...selectedGrants };
		const hasGrants = Object.keys(nextGrants).length > 0;
		const nextReservations = dropReservationsForRoot(reservations, normalizedRootKey, heldResourceNames);
		const entries = [...countOvertaken(snapshot, { rootKey: normalizedRootKey, since: now, specs: admittedSpecs })];
		if (existingIdx >= 0) {
			const prev = entries[existingIdx]!;
			const mergedRes = normalizeResources([...prev.resources, ...normalizedRes.value]);
			entries[existingIdx] = updateEntry(
				prev,
				{
					resources: mergedRes.ok ? mergedRes.value : prev.resources,
					...(hasGrants ? { grants: nextGrants } : {}),
					status: "running",
					startedAt: prev.startedAt ?? now,
					pausedForResource: null,
					pausedForResourceAt: null,
					overtaken: 0,
					lastReason: null,
				},
				now,
			);
		} else if (hasGroupInput) {
			entries.push({
				rootKey: normalizedRootKey,
				priority: Boolean(opts?.priority),
				after: [],
				resources: normalizedRes.value,
				...(hasGrants ? { grants: nextGrants } : {}),
				launch: opts?.launch ?? EMPTY_LAUNCH,
				...(opts?.cliLaunch !== undefined ? { cliLaunch: opts.cliLaunch } : {}),
				enqueuedAt: now,
				status: "running",
				startedAt: now,
				pausedForResource: null,
				pausedForResourceAt: null,
				overtaken: 0,
				lastReason: null,
				updatedAt: now,
			});
		}
		const candidatePool: PoolState = {
			...prevPool,
			entries,
			reservations: nextReservations,
			updatedAt: now,
		};
		if (poolChanged(prevPool, candidatePool)) {
			await savePoolState(dataDir, candidatePool);
		}
		if (opts?.onClaimed !== undefined) {
			await opts.onClaimed({ heldResourceNames, grantedResources: nextGrants });
		}
		return {
			ok: true,
			value: {
				kind: "claimed",
				heldResourceNames,
				...(hasGroupInput && hasGrants ? { grantedResources: nextGrants } : {}),
			},
		};
	});
}

export type DynamicResourceAcquireOutcome =
	| {
			readonly kind: "granted";
			readonly effectiveResources: readonly string[];
			readonly heldResourceNames: readonly string[];
			readonly grantedResources?: Readonly<Record<string, string>>;
	  }
	| {
			readonly kind: "deferred";
			readonly resourceName: string;
			readonly resourceRaw: string;
			readonly holder: string;
			readonly effectiveResources: readonly string[];
			readonly candidateReasons?: readonly { readonly candidate: string; readonly reason: string; readonly holder?: string }[];
	  }
	| { readonly kind: "would_defer" };

export async function tryAcquireDynamicResources(
	dataDir: string,
	rootKey: string,
	addResources: readonly string[],
	launch: AgendaLaunch = EMPTY_LAUNCH,
	now: Millis = Date.now(),
	opts?: {
		readonly existingResources?: readonly string[];
		readonly cliLaunch?: AgendaLaunch;
		readonly priority?: boolean;
		readonly closed?: ReadonlySet<string>;
		readonly reservationTtlMs?: number;
		readonly mayDefer?: boolean;
		readonly environments?: EnvironmentConfigs;
		readonly onGranted?: (
			effectiveResources: readonly string[],
			heldResourceNames: readonly string[],
			grantedResources: Readonly<Record<string, string>>,
		) => Promise<void>;
	},
): Promise<Result<DynamicResourceAcquireOutcome, string>> {
	const ref = parseRef(rootKey);
	if (ref === null) return { ok: false, error: `Invalid issue reference: ${rootKey}` };
	const normalizedRootKey = refKey(ref);
	const normalizedAdd = normalizeResources(addResources);
	if (!normalizedAdd.ok) return normalizedAdd;
	if (normalizedAdd.value.length === 0) {
		return { ok: false, error: "addResources must contain at least one resource tag" };
	}
	const addSpecs: ResourceSpec[] = [];
	const seenAddNames = new Set<string>();
	for (const raw of normalizedAdd.value) {
		const parsed = parseResourceSpec(raw);
		if (!parsed.ok) return parsed;
		if (!seenAddNames.has(parsed.value.name)) {
			seenAddNames.add(parsed.value.name);
			addSpecs.push(parsed.value);
		}
	}
	const hasGroupInput = addSpecs.some(isAnyOfSpec);
	const probes = await probeEnvironments(opts?.environments, groupCandidateNames(addSpecs));
	const ttlMs = opts?.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS;

	return withPoolLock(dataDir, async () => {
		const loaded = await loadPoolState(dataDir, () => now);
		if (!loaded.ok) return loaded;
		const prevPool = loaded.value;
		const existingIdx = prevPool.entries.findIndex((e) => e.rootKey.toLowerCase() === normalizedRootKey.toLowerCase());
		const prevEntry = existingIdx >= 0 ? prevPool.entries[existingIdx]! : null;
		const mergedRes = normalizeResources([...(prevEntry?.resources ?? []), ...(opts?.existingResources ?? []), ...normalizedAdd.value]);
		if (!mergedRes.ok) return mergedRes;
		const effectiveResources = mergedRes.value;

		const candidateEntries = [...prevPool.entries];
		if (existingIdx >= 0) {
			candidateEntries[existingIdx] = { ...prevEntry!, resources: effectiveResources };
		} else {
			candidateEntries.push({
				rootKey: normalizedRootKey,
				priority: Boolean(opts?.priority),
				after: [],
				resources: effectiveResources,
				launch,
				enqueuedAt: now,
				status: "running",
				startedAt: now,
				pausedForResource: null,
				pausedForResourceAt: null,
				overtaken: 0,
				lastReason: null,
				updatedAt: now,
			});
		}
		const scopeCheck = validateResourceScopesAcrossPool(candidateEntries.flatMap((e) => e.resources));
		if (!scopeCheck.ok) return scopeCheck;

		const activeHolders = await collectActiveHolders(dataDir, prevPool, normalizedRootKey);
		const reservations = await pruneReservations(dataDir, prevPool.reservations, prevPool.entries, null, now, ttlMs);

		const snapshot = await readSnapshot(dataDir, prevPool.entries);
		const ownState = snapshot.stateFor(normalizedRootKey);
		const claimant: PoolEntry = {
			...(prevEntry ?? newEntry(normalizedRootKey, effectiveResources, now)),
			priority: Boolean(opts?.priority) || prevEntry?.priority === true,
		};
		const reservationMap: ResourceHolders = new Map();
		for (const [name, list] of Object.entries(reservations)) {
			for (const res of list) {
				const resEntry = prevPool.entries.find((entry) => sameKey(entry.rootKey, res.rootKey));
				addHolder(reservationMap, name, {
					rootKey: res.rootKey,
					shared: resEntry !== undefined && usesResourceShared(resEntry.resources, name),
				});
			}
		}
		const holderOf = holderLookupFrom(
			mergeHolders(activeHolders, entryResourceHolders(prevPool.entries, snapshot.stateFor, normalizedRootKey), reservationMap),
		);
		const context: CandidateContext = {
			holderOf,
			snapshot,
			claimant,
			closed: opts?.closed ?? NONE_CLOSED,
			probes,
			unavailable: prevEntry?.unavailableEnvironments,
		};
		const usedAlready = new Set(
			(prevEntry === null ? [] : parseEntryResources(prevEntry))
				.filter((spec) => !isAnyOfSpec(spec) && occupiesResource(spec, ownState))
				.map((spec) => spec.name),
		);
		const actualHeldNames = new Set<string>([
			...(ownState?.transit.heldResources ?? []),
			...Object.values(ownState?.activeSeats ?? {}).flatMap((seat) => seat.heldResources ?? []),
		]);
		for (const spec of addSpecs) {
			if (!isAnyOfSpec(spec)) continue;
			const recorded = prevEntry?.grants?.[spec.raw];
			if (recorded !== undefined && specCandidates(spec).includes(recorded)) usedAlready.add(recorded);
			const held = specCandidates(spec).find((candidate) => actualHeldNames.has(candidate));
			if (held !== undefined) usedAlready.add(held);
		}

		const planned: PlannedResource[] = [];
		const selectedGrants: Record<string, string> = {};
		let blocker: { readonly declared: ResourceSpec; readonly holder: string; readonly reasons?: readonly CandidateFailure[] } | null = null;
		for (const spec of addSpecs) {
			if (!isAnyOfSpec(spec)) {
				const admittedSingle = !usedAlready.has(spec.name);
				const holder =
					holderOf(spec, normalizedRootKey) ??
					(admittedSingle ? waiterAhead(snapshot, claimant, spec, holderOf, opts?.closed ?? NONE_CLOSED)?.rootKey : undefined);
				if (holder !== undefined) {
					blocker = { declared: spec, holder };
					break;
				}
				planned.push({ declared: spec, spec, heldName: spec.name, admitted: admittedSingle });
				continue;
			}
			const existingGrant = prevEntry?.grants?.[spec.raw];
			const recordedGrant = existingGrant !== undefined && specCandidates(spec).includes(existingGrant) ? existingGrant : undefined;
			const heldCandidate = specCandidates(spec).find((candidate) => usedAlready.has(candidate));
			const effectiveGrant = recordedGrant ?? heldCandidate;
			const selection = selectGroupCandidate(spec, normalizedRootKey, context, {
				...(effectiveGrant !== undefined ? { grant: effectiveGrant } : {}),
				ignoreWaiterAhead: effectiveGrant !== undefined,
			});
			if (selection.kind === "unavailable") {
				blocker = { declared: spec, holder: failureHolder(selection.reasons), reasons: selection.reasons };
				break;
			}
			const admittedGroup = !usedAlready.has(selection.candidate);
			if (recordedGrant === undefined) selectedGrants[spec.raw] = selection.candidate;
			planned.push({
				declared: spec,
				spec: selection.spec,
				heldName: selection.candidate,
				admitted: admittedGroup,
				grant: recordedGrant === undefined ? { specRaw: spec.raw, candidate: selection.candidate } : undefined,
			});
		}

		const admittedSpecs = planned.filter((item) => item.admitted).map((item) => item.spec);
		const entries = [
			...(blocker === null ? countOvertaken(snapshot, { rootKey: normalizedRootKey, since: now, specs: admittedSpecs }) : prevPool.entries),
		];
		if (blocker !== null) {
			if (opts?.mayDefer === false) return { ok: true, value: { kind: "would_defer" } };
			const reason =
				blocker.reasons !== undefined
					? `paused for resource ${blocker.declared.raw} (${formatCandidateFailures(blocker.reasons)})`
					: `paused for resource ${blocker.declared.raw} (held by ${blocker.holder})`;
			if (existingIdx >= 0) {
				const prev = entries[existingIdx]!;
				entries[existingIdx] = updateEntry(
					prev,
					{
						priority: prev.priority || Boolean(opts?.priority),
						resources: effectiveResources,
						launch: mergeAgendaLaunch(prev.launch, launch),
						...(opts?.cliLaunch !== undefined ? { cliLaunch: mergeAgendaLaunch(prev.cliLaunch ?? prev.launch, opts.cliLaunch) } : {}),
						status: "paused_for_resource",
						pausedForResource: blocker.declared.raw,
						pausedForResourceAt: now,
						lastReason: reason,
					},
					now,
				);
			} else {
				entries.push({
					rootKey: normalizedRootKey,
					priority: Boolean(opts?.priority),
					after: [],
					resources: effectiveResources,
					launch,
					...(opts?.cliLaunch !== undefined ? { cliLaunch: opts.cliLaunch } : {}),
					enqueuedAt: now,
					status: "paused_for_resource",
					startedAt: now,
					pausedForResource: blocker.declared.raw,
					pausedForResourceAt: now,
					overtaken: 0,
					lastReason: reason,
					updatedAt: now,
				});
			}
			const nextReservations = dropReservationsForRoot(reservations, normalizedRootKey);
			await savePoolState(dataDir, { ...prevPool, entries, reservations: nextReservations, updatedAt: now });
			return {
				ok: true,
				value: {
					kind: "deferred",
					resourceName: blocker.declared.name,
					resourceRaw: blocker.declared.raw,
					holder: blocker.holder,
					effectiveResources,
					...(blocker.reasons !== undefined ? { candidateReasons: blocker.reasons } : {}),
				},
			};
		}

		const heldResourceNames = planned.map((item) => item.heldName);
		const nextGrants = { ...(prevEntry?.grants ?? {}), ...selectedGrants };
		const hasGrants = Object.keys(nextGrants).length > 0;
		const nextReservations = dropReservationsForRoot(reservations, normalizedRootKey, heldResourceNames);
		if (existingIdx >= 0) {
			const prev = entries[existingIdx]!;
			entries[existingIdx] = updateEntry(
				prev,
				{
					priority: prev.priority || Boolean(opts?.priority),
					resources: effectiveResources,
					...(hasGrants ? { grants: nextGrants } : {}),
					launch: mergeAgendaLaunch(prev.launch, launch),
					...(opts?.cliLaunch !== undefined ? { cliLaunch: mergeAgendaLaunch(prev.cliLaunch ?? prev.launch, opts.cliLaunch) } : {}),
					status: "running",
					startedAt: prev.startedAt ?? now,
					pausedForResource: null,
					pausedForResourceAt: null,
					overtaken: 0,
					lastReason: null,
				},
				now,
			);
		} else {
			entries.push({
				rootKey: normalizedRootKey,
				priority: Boolean(opts?.priority),
				after: [],
				resources: effectiveResources,
				...(hasGrants ? { grants: nextGrants } : {}),
				launch,
				...(opts?.cliLaunch !== undefined ? { cliLaunch: opts.cliLaunch } : {}),
				enqueuedAt: now,
				status: "running",
				startedAt: now,
				pausedForResource: null,
				pausedForResourceAt: null,
				overtaken: 0,
				lastReason: null,
				updatedAt: now,
			});
		}
		await savePoolState(dataDir, { ...prevPool, entries, reservations: nextReservations, updatedAt: now });
		if (opts?.onGranted !== undefined) await opts.onGranted(effectiveResources, heldResourceNames, nextGrants);
		return {
			ok: true,
			value: {
				kind: "granted",
				effectiveResources,
				heldResourceNames,
				...(hasGroupInput && hasGrants ? { grantedResources: nextGrants } : {}),
			},
		};
	});
}

export async function resourceWaiters(
	dataDir: string,
	resourceNames: readonly string[],
	holderRootKey: string,
): Promise<readonly string[]> {
	const wanted = new Set<string>();
	for (const raw of resourceNames) {
		const parsed = parseResourceSpec(raw);
		if (parsed.ok) {
			for (const name of specCandidates(parsed.value)) wanted.add(name);
		} else if (raw.trim() !== "") {
			wanted.add(raw.trim());
		}
	}
	if (wanted.size === 0) return [];
	const loaded = await loadPoolState(dataDir).catch(() => null);
	if (loaded === null || !loaded.ok) return [];
	const holderLower = holderRootKey.toLowerCase();
	const waiters: string[] = [];
	for (const entry of loaded.value.entries) {
		if (entry.rootKey.toLowerCase() === holderLower) continue;
		if (entry.status === "paused_for_resource") {
			const pausedSpec = entry.pausedForResource !== null ? parseResourceSpec(entry.pausedForResource) : null;
			const matchesPaused = pausedSpec?.ok === true && specCandidates(pausedSpec.value).some((name) => wanted.has(name));
			const matchesRes = parseEntryResources(entry).some((s) => specCandidates(s).some((name) => wanted.has(name)));
			const matchesGrant = Object.values(entry.grants ?? {}).some((name) => wanted.has(name));
			if (matchesPaused || matchesRes || matchesGrant) waiters.push(entry.rootKey);
			continue;
		}
		if (entry.status === "queued" || entry.status === "waiting_external_deps") {
			const matchesWhole =
				entry.status === "queued" &&
				parseEntryResources(entry).some((s) => s.mode === "whole" && specCandidates(s).some((name) => wanted.has(name)));
			const matchesReason =
				entry.lastReason !== null && [...wanted].some((name) => entry.lastReason!.includes(`waiting on resource ${name}`));
			if (matchesWhole || matchesReason) waiters.push(entry.rootKey);
		}
	}
	return waiters;
}

export async function hasResourceWaiters(dataDir: string, resourceNames: readonly string[], holderRootKey: string): Promise<boolean> {
	return (await resourceWaiters(dataDir, resourceNames, holderRootKey)).length > 0;
}

function errMsg(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function waitReason(state: AgendaState): string {
	return `waiting on: ${parkedOn(state).join(", ")}`;
}

function mostSlots(maxParallel: number): number {
	return maxParallel + Math.max(1, maxParallel);
}

export async function reconcilePool(options: PoolReconcileOptions): Promise<Result<PoolReconcileResult, string>> {
	const now = options.now ?? Date.now;
	const isIssueClosed = options.isIssueClosed ?? isGitHubIssueClosed;
	const checkClosedRoots = options.checkClosedRoots ?? true;

	const prefetchedClosed = new Map<string, boolean | null>();
	const snap = await loadPoolState(options.dataDir, now).catch(() => null);

	const prefetchedEntries = snap?.ok ? snap.value.entries : [];
	const prefetchedEnvLoaded = await loadEffectiveEnvironments({
		environments: options.environments,
		configPath: options.configPath,
		workspaces: prefetchedEntries.map((entry) => entry.launch.workspace),
	});
	if (!prefetchedEnvLoaded.ok) return prefetchedEnvLoaded;
	const prefetchedProbes = await probeEnvironments(
		prefetchedEnvLoaded.value,
		groupCandidateNames(prefetchedEntries.flatMap((entry) => parseEntryResources(entry).filter(isAnyOfSpec))),
	);
	if (snap?.ok && snap.value.entries.length > 0) {
		const summariesSnap = await listAgendas(options.dataDir).catch(() => []);
		const summaryById = new Map(summariesSnap.map((s) => [s.agendaId, s]));
		const aliveSnap = new Set(summariesSnap.filter((s) => s.daemonAlive).map((s) => s.agendaId));
		for (const entry of snap.value.entries) {
			const ref = parseRef(entry.rootKey);
			if (ref === null) continue;
			const agendaId = agendaIdForRef(ref);
			if (!aliveSnap.has(agendaId) && !summaryById.has(agendaId) && (entry.status === "running" || entry.startedAt !== null)) {
				const holder = await agendaLockHolder(options.dataDir, agendaId).catch(() => null);
				if (holder !== null) aliveSnap.add(agendaId);
			}
		}
		const localActiveRootKeysSnap = new Set<string>();
		for (const entry of snap.value.entries) {
			const ref = parseRef(entry.rootKey);
			if (ref === null) continue;
			const agendaId = agendaIdForRef(ref);
			const alive = aliveSnap.has(agendaId);
			const summary = summaryById.get(agendaId) ?? null;
			if (!alive && summary === null && (entry.status === "running" || entry.startedAt !== null)) continue;
			if (!alive && summary !== null && summary.status === "completed") continue;
			localActiveRootKeysSnap.add(entry.rootKey);
		}
		const refsToCheck = new Map<string, Ref>();
		for (const entry of snap.value.entries) {
			if (!localActiveRootKeysSnap.has(entry.rootKey)) continue;
			const ref = parseRef(entry.rootKey);
			if (ref === null) continue;
			const agendaId = agendaIdForRef(ref);
			const alive = aliveSnap.has(agendaId);
			const summary = summaryById.get(agendaId) ?? null;
			if (!alive && (checkClosedRoots || entry.status === "running" || options.knownClosedKeys?.has(entry.rootKey))) {
				refsToCheck.set(entry.rootKey, ref);
			}
			if (!alive && summary?.status === "waiting_external_deps" && aliveSnap.size < mostSlots(snap.value.maxParallel)) {
				const loaded = await loadAgendaState(options.dataDir, agendaId);
				if (loaded.ok && loaded.value !== null) {
					for (const { on } of openPrerequisites(takeQueuedWaits(loaded.value, entry.after, 0), new Set())) {
						const waited = parseRef(on);
						if (waited !== null && !localActiveRootKeysSnap.has(on)) refsToCheck.set(on, waited);
					}
				}
			}
		}
		const graph = buildOrderGraph(orderTrees(await readSnapshot(options.dataDir, snap.value.entries), NONE_CLOSED));
		for (const on of childPrerequisites(graph)) {
			const child = parseRef(on);
			if (child !== null) refsToCheck.set(refKey(child), child);
		}
		if (refsToCheck.size > 0) {
			await Promise.all(
				[...refsToCheck.entries()].map(async ([key, ref]) => {
					try {
						prefetchedClosed.set(key, await isIssueClosed(ref));
					} catch {
						prefetchedClosed.set(key, null);
					}
				}),
			);
		}
	}

	return withPoolLock(options.dataDir, async () => {
		const loaded = await loadPoolState(options.dataDir, now);
		if (!loaded.ok) return loaded;
		const prevPool = loaded.value;
		const prevEntryByRoot = new Map(prevPool.entries.map((e) => [e.rootKey, e]));
		const ts = now();
		const actions: PoolAction[] = [];
		const emit = (action: PoolAction): void => {
			actions.push(action);
			options.onAction?.(action);
		};

		const summaries = await listAgendas(options.dataDir);
		const liveAgendaIds = new Set<string>();
		const agendaStates = new Map<string, AgendaState>();

		for (const summary of summaries) {
			if (summary.daemonAlive) liveAgendaIds.add(summary.agendaId);
		}

		for (const entry of prevPool.entries) {
			const ref = parseRef(entry.rootKey);
			if (ref === null) continue;
			const agendaId = agendaIdForRef(ref);
			if (!liveAgendaIds.has(agendaId)) {
				const holder = await agendaLockHolder(options.dataDir, agendaId);
				if (holder !== null) liveAgendaIds.add(agendaId);
			}
			const stateLoaded = await loadAgendaState(options.dataDir, agendaId);
			if (stateLoaded.ok && stateLoaded.value !== null) {
				agendaStates.set(agendaId, stateLoaded.value);
			}
		}

		const closedCache = new Map<string, boolean | null>(prefetchedClosed);
		const checkClosed = async (ref: Ref): Promise<boolean | null> => {
			const key = refKey(ref);
			if (closedCache.has(key)) return closedCache.get(key) ?? null;
			try {
				const closed = await isIssueClosed(ref);
				closedCache.set(key, closed);
				return closed;
			} catch {
				closedCache.set(key, null);
				return null;
			}
		};

		const kept: {
			readonly entry: PoolEntry;
			readonly ref: Ref;
			readonly agendaId: string;
			readonly alive: boolean;
			readonly agendaState: AgendaState | null;
		}[] = [];
		const discardFolders = async (agendaId: string, rootKey: string): Promise<{ readonly workRemains: boolean }> => {
			const worktrees = createWorktreeManager(join(options.dataDir, "repos"));
			const report = await discardAgendaFolders({ dataDir: options.dataDir, agendaId }, worktrees);
			for (const detail of describeReport(report)) emit({ kind: "error", rootKey, detail });
			return { workRemains: report.unpublished.length > 0 };
		};
		const purgeEnded = async (agendaId: string, rootKey: string): Promise<void> => {
			const root = parseRef(rootKey);
			if (root !== null) {
				const failure = await publishSharedNotes({ dataDir: options.dataDir, agendaId, root, post: options.postComment ?? postComment });
				if (failure !== null) emit({ kind: "error", rootKey, detail: failure });
			}
			await purgeAgenda(options.dataDir, agendaId);
		};
		for (const entry of prevPool.entries) {
			const ref = parseRef(entry.rootKey);
			if (ref === null) continue;
			const agendaId = agendaIdForRef(ref);
			const alive = liveAgendaIds.has(agendaId);
			const agendaState = agendaStates.get(agendaId) ?? null;

			if (!alive && agendaState === null && (entry.status === "running" || entry.startedAt !== null)) {
				await discardFolders(agendaId, entry.rootKey);
				emit({ kind: "removed", rootKey: entry.rootKey, reason: "completed_and_purged" });
				continue;
			}
			if (!alive && agendaState !== null && agendaState.status === "completed") {
				emit({ kind: "removed", rootKey: entry.rootKey, reason: "completed" });
				continue;
			}
			if (!alive && (checkClosedRoots || entry.status === "running" || options.knownClosedKeys?.has(entry.rootKey))) {
				const closed = await checkClosed(ref);
				if (closed === true) {
					if ((await agendaLockHolder(options.dataDir, agendaId).catch(() => null)) === null) {
						const { workRemains } = await discardFolders(agendaId, entry.rootKey);
						if (workRemains && agendaState !== null) {
							if (agendaState.status !== "paused" && agendaState.status !== "stopped") {
								kept.push({ entry, ref, agendaId, alive, agendaState });
								continue;
							}
							await saveAgendaState(options.dataDir, { ...agendaState, status: "completed" });
						} else await purgeEnded(agendaId, entry.rootKey).catch(() => {});
					}
					emit({ kind: "removed", rootKey: entry.rootKey, reason: "issue_closed" });
					continue;
				}
			}
			kept.push({ entry, ref, agendaId, alive, agendaState });
		}
		for (const { agendaId, rootKey, status, daemonAlive } of summaries) {
			if (status !== "completed" || daemonAlive || (await agendaHoldsUnpublishedWork({ dataDir: options.dataDir, agendaId }))) continue;
			if (!(await discardFolders(agendaId, rootKey)).workRemains) await purgeEnded(agendaId, rootKey).catch(() => {});
		}

		const surviving: PoolEntry[] = [];
		for (const { entry, alive, agendaState } of kept) {
			if (alive) {
				if (entry.status === "paused_for_resource") {
					surviving.push(entry);
					continue;
				}
				surviving.push(
					updateEntry(
						entry,
						{
							status: "running",
							startedAt: entry.startedAt ?? ts,
							pausedForResource: null,
							pausedForResourceAt: null,
							lastReason: null,
						},
						ts,
					),
				);
				continue;
			}

			if (entry.status === "paused_for_resource") {
				if (agendaState !== null && agendaState.status === "waiting_external_deps") {
					surviving.push(
						updateEntry(
							entry,
							{ status: "waiting_external_deps", pausedForResource: null, pausedForResourceAt: null, lastReason: waitReason(agendaState) },
							ts,
						),
					);
				} else if (agendaState !== null && agendaState.status === "stopped") {
					surviving.push(
						updateEntry(
							entry,
							{
								status: agendaState.status,
								pausedForResource: null,
								pausedForResourceAt: null,
								lastReason: `agenda ${agendaState.status}`,
							},
							ts,
						),
					);
				} else {
					surviving.push(entry);
				}
				continue;
			}

			if (agendaState !== null) {
				if (agendaState.status === "waiting_external_deps") {
					surviving.push(
						updateEntry(
							entry,
							{ status: "waiting_external_deps", pausedForResource: null, pausedForResourceAt: null, lastReason: waitReason(agendaState) },
							ts,
						),
					);
				} else if (agendaState.status === "paused") {
					if (agendaState.pausedForResource !== null) {
						const parsedSpec = parseResourceSpec(agendaState.pausedForResource);
						const pausedRes = parsedSpec.ok ? parsedSpec.value.raw : null;
						surviving.push(
							updateEntry(
								entry,
								{
									status: "paused_for_resource",
									pausedForResource: pausedRes ?? entry.pausedForResource,
									pausedForResourceAt: entry.pausedForResourceAt ?? agendaState.pausedAt ?? ts,
									lastReason: entry.lastReason ?? `paused for resource ${pausedRes ?? agendaState.pausedForResource}`,
								},
								ts,
							),
						);
					} else {
						surviving.push(
							updateEntry(
								entry,
								{
									status: "paused",
									pausedForResource: null,
									pausedForResourceAt: null,
									lastReason: "agenda paused",
								},
								ts,
							),
						);
					}
				} else if (agendaState.status === "stopped") {
					surviving.push(updateEntry(entry, { status: "stopped", lastReason: "agenda stopped" }, ts));
				} else {
					surviving.push(updateEntry(entry, { status: "queued", lastReason: "daemon exited; requeued" }, ts));
				}
				continue;
			}

			surviving.push(updateEntry(entry, { status: "queued" }, ts));
		}

		const entries = [...surviving];
		const reservationTtlMs = options.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS;
		let nextReservations = await pruneReservations(
			options.dataDir,
			prevPool.reservations,
			entries,
			agendaStates,
			ts,
			reservationTtlMs,
			liveAgendaIds,
		);
		const probes = prefetchedProbes;
		const stateLookup = (rootKey: string): AgendaState | null => {
			const ref = parseRef(rootKey);
			return ref === null ? null : (agendaStates.get(agendaIdForRef(ref)) ?? null);
		};
		const selectSnapshot: PoolSnapshot = { entries, stateFor: stateLookup };
		const selectClosed = new Set([...(options.knownClosedKeys ?? [])].map((key) => key.toLowerCase()));
		const selectReservations = reservationHolderMap(entries, nextReservations);
		const selectHolders = mergeHolders(entryResourceHolders(entries, stateLookup), selectReservations);
		const selectHolderOf = holderLookupFrom(selectHolders);
		const pausedIndices = new Set<number>();

		for (let i = 0; i < entries.length; i += 1) {
			const entry = entries[i]!;
			if (entry.status !== "running") continue;
			const agendaState = stateLookup(entry.rootKey);
			if (agendaState === null) continue;
			for (const resolved of resolveEntryResources(entry)) {
				const declared = resolved.declared;
				if (!isAnyOfSpec(declared) || resolved.granted !== undefined) continue;
				if (!occupiesResource(declared, agendaState) && !entryNeedsResourceNow(declared, entry, agendaState)) continue;
				const ref = parseRef(entry.rootKey);
				if (ref === null) continue;
				const selection = selectGroupCandidate(declared, refKey(ref), {
					holderOf: selectHolderOf,
					snapshot: selectSnapshot,
					claimant: entry,
					closed: selectClosed,
					probes,
					unavailable: entry.unavailableEnvironments,
				});
				if (selection.kind === "selected") {
					entries[i] = updateEntry(entry, { grants: { ...(entry.grants ?? {}), [declared.raw]: selection.candidate } }, ts);
					addHolder(selectHolders, selection.candidate, { rootKey: entry.rootKey, shared: isSharedUse(declared) });
					continue;
				}
				const reason = `paused for resource ${declared.raw} (${formatCandidateFailures(selection.reasons)})`;
				try {
					await options.pause(ref);
					pausedIndices.add(i);
					liveAgendaIds.delete(agendaIdForRef(ref));
					nextReservations = dropReservationsForRoot(nextReservations, entry.rootKey);
					entries[i] = updateEntry(
						entry,
						{
							status: "paused_for_resource",
							pausedForResource: declared.raw,
							pausedForResourceAt: ts,
							lastReason: reason,
						},
						ts,
					);
					emit({
						kind: "paused_for_resource",
						rootKey: entry.rootKey,
						resource: declared.raw,
						heldBy: failureHolder(selection.reasons),
					});
				} catch (error) {
					emit({ kind: "error", rootKey: entry.rootKey, detail: `pause failed: ${errMsg(error)}` });
				}
			}
		}

		const claimsByResource = new Map<
			string,
			{
				readonly idx: number;
				readonly entry: PoolEntry;
				readonly spec: ResourceSpec;
				readonly declaredRaw: string;
				readonly claimed: boolean;
				readonly enteredAt: Millis;
			}[]
		>();

		for (let i = 0; i < entries.length; i += 1) {
			const entry = entries[i]!;
			if (entry.status !== "running") continue;
			const ref = parseRef(entry.rootKey);
			if (ref === null) continue;
			const agendaState = agendaStates.get(agendaIdForRef(ref)) ?? null;
			for (const resolved of resolveEntryResources(entry)) {
				const declared = resolved.declared;
				const spec = resolved.spec;
				if (isAnyOfSpec(spec)) continue;
				if (!occupiesResource(declared, agendaState)) continue;
				const list = claimsByResource.get(spec.name) ?? [];
				list.push({
					idx: i,
					entry,
					spec,
					declaredRaw: declared.raw,
					claimed: agendaState?.transit.heldResources.includes(spec.name) === true,
					enteredAt: resourceEnteredAt(declared, entry, agendaState),
				});
				claimsByResource.set(spec.name, list);
			}
		}
		for (const [resName, contenders] of claimsByResource) {
			const activeContenders = contenders.filter((c) => !pausedIndices.has(c.idx));
			const reserved = reservationHolders(entries, nextReservations, resName);
			if (reserved.length > 0) {
				for (const intruder of activeContenders) {
					if (reserved.some((h) => h.rootKey.toLowerCase() === intruder.entry.rootKey.toLowerCase())) continue;
					const reservedBy = conflictingHolder(intruder.spec, reserved, intruder.entry.rootKey);
					if (reservedBy === undefined || pausedIndices.has(intruder.idx)) continue;
					const intruderRef = parseRef(intruder.entry.rootKey);
					if (intruderRef === null) continue;
					try {
						await options.pause(intruderRef);
						pausedIndices.add(intruder.idx);
						liveAgendaIds.delete(agendaIdForRef(intruderRef));
						nextReservations = dropReservationsForRoot(nextReservations, intruder.entry.rootKey);
						entries[intruder.idx] = updateEntry(
							entries[intruder.idx]!,
							{
								status: "paused_for_resource",
								pausedForResource: intruder.declaredRaw,
								pausedForResourceAt: ts,
								lastReason: `paused for resource ${intruder.declaredRaw} (held by ${reservedBy})`,
							},
							ts,
						);
						emit({
							kind: "paused_for_resource",
							rootKey: intruder.entry.rootKey,
							resource: intruder.declaredRaw,
							heldBy: reservedBy,
						});
					} catch (error) {
						emit({ kind: "error", rootKey: intruder.entry.rootKey, detail: `pause failed: ${errMsg(error)}` });
					}
				}
			}
			const remainingContenders = activeContenders.filter((c) => !pausedIndices.has(c.idx));
			if (remainingContenders.length <= 1) continue;
			remainingContenders.sort((a, b) => {
				if (a.claimed !== b.claimed) return a.claimed ? -1 : 1;
				if (a.enteredAt !== b.enteredAt) return a.enteredAt - b.enteredAt;
				if (a.entry.priority !== b.entry.priority) return a.entry.priority ? -1 : 1;
				const aStart = a.entry.startedAt ?? a.entry.enqueuedAt;
				const bStart = b.entry.startedAt ?? b.entry.enqueuedAt;
				if (aStart !== bStart) return aStart - bStart;
				if (a.entry.enqueuedAt !== b.entry.enqueuedAt) return a.entry.enqueuedAt - b.entry.enqueuedAt;
				return a.entry.rootKey.localeCompare(b.entry.rootKey);
			});
			const winners: ResourceHolder[] = [];
			for (const loser of remainingContenders) {
				const winner = conflictingHolder(loser.spec, winners, loser.entry.rootKey);
				if (winner === undefined) {
					winners.push({ rootKey: loser.entry.rootKey, shared: isSharedUse(loser.spec) });
					continue;
				}
				if (pausedIndices.has(loser.idx)) continue;
				const loserRef = parseRef(loser.entry.rootKey);
				if (loserRef === null) continue;
				try {
					await options.pause(loserRef);
					pausedIndices.add(loser.idx);
					liveAgendaIds.delete(agendaIdForRef(loserRef));
					nextReservations = dropReservationsForRoot(nextReservations, loser.entry.rootKey);
					entries[loser.idx] = updateEntry(
						entries[loser.idx]!,
						{
							status: "paused_for_resource",
							pausedForResource: loser.declaredRaw,
							pausedForResourceAt: ts,
							lastReason: `paused for resource ${loser.declaredRaw} (held by ${winner})`,
						},
						ts,
					);
					emit({
						kind: "paused_for_resource",
						rootKey: loser.entry.rootKey,
						resource: loser.declaredRaw,
						heldBy: winner,
					});
				} catch (error) {
					emit({ kind: "error", rootKey: loser.entry.rootKey, detail: `pause failed: ${errMsg(error)}` });
				}
			}
		}

		const heldResources: ResourceHolders = new Map();
		const inFlightResourceGates: ResourceHolders = new Map();
		for (const entry of entries) {
			if (entry.status !== "running" && entry.status !== "paused_for_resource") continue;
			const ref = parseRef(entry.rootKey);
			if (ref === null) continue;
			const agendaState = agendaStates.get(agendaIdForRef(ref)) ?? null;
			if (entry.status === "paused_for_resource") {
				for (const name of agendaState?.transit.heldResources ?? [])
					addHolder(heldResources, name, { rootKey: entry.rootKey, shared: false });
				continue;
			}
			for (const resolved of resolveEntryResources(entry)) {
				const declared = resolved.declared;
				const spec = resolved.spec;
				if (isAnyOfSpec(spec)) continue;
				const holder = { rootKey: entry.rootKey, shared: isSharedUse(declared) };
				if (occupiesResource(declared, agendaState)) {
					addHolder(heldResources, spec.name, holder);
				} else if (entryNeedsResourceNow(declared, entry, agendaState)) {
					addHolder(inFlightResourceGates, spec.name, holder);
				}
			}
		}

		const committedHoldersFor = (name: string): readonly ResourceHolder[] => [
			...(heldResources.get(name) ?? []),
			...reservationHolders(entries, nextReservations, name),
		];
		const committedHolder = holderLookupFromGetter(committedHoldersFor);
		const effectiveHolder = holderLookupFromGetter((name) => [...committedHoldersFor(name), ...(inFlightResourceGates.get(name) ?? [])]);
		const resumeBlocker = holderLookupFromGetter((name) => {
			const nearing = (inFlightResourceGates.get(name) ?? []).filter((holder) => {
				const ref = parseRef(holder.rootKey);
				const state = ref === null ? null : (agendaStates.get(agendaIdForRef(ref)) ?? null);
				return state === null || !hasStepsBeforeAcceptance(state);
			});
			return [...committedHoldersFor(name), ...nearing];
		});

		const stateOf = (rootKey: string): AgendaState | null => {
			const ref = parseRef(rootKey);
			return ref === null ? null : (agendaStates.get(agendaIdForRef(ref)) ?? null);
		};
		const queued: PoolSnapshot = { entries, stateFor: stateOf };
		const knownClosed = new Set(
			[...(options.knownClosedKeys ?? []), ...[...closedCache].filter(([, closed]) => closed === true).map(([key]) => key)].map((key) =>
				key.toLowerCase(),
			),
		);
		for (const on of childPrerequisites(buildOrderGraph(orderTrees(queued, knownClosed)))) {
			const child = parseRef(on);
			if (child !== null && (await checkClosed(child)) === true) knownClosed.add(on.toLowerCase());
		}
		const graph = buildOrderGraph(orderTrees(queued, knownClosed));
		const ranks = rankTrees(graph, resourceEdges(queued, committedHolder));
		const cyclesOf = new Map(entries.map(({ rootKey }) => [rootKey, cyclesThrough(graph, rootKey)] as const));
		for (let i = 0; i < entries.length; i += 1) {
			const entry = entries[i]!;
			const cycle = cyclesOf.get(entry.rootKey)?.[0];
			if (entry.status === "running" || cycle === undefined) continue;
			const lastReason = `dependency cycle: ${cycle.join(" -> ")}`;
			const before = prevEntryByRoot.get(entry.rootKey);
			if (before?.lastReason !== lastReason) emit({ kind: "dependency_cycle", rootKey: entry.rootKey, cycle });
			const updated = updateEntry(entry, { lastReason }, ts);
			entries[i] = before !== undefined && !entryDiffers(before, updated) ? before : updated;
		}

		const slotsFor = (entry: PoolEntry): number =>
			entry.overtaken >= MAX_OVERTAKES || ranks.get(entry.rootKey.toLowerCase())?.urgent === true
				? mostSlots(prevPool.maxParallel)
				: prevPool.maxParallel;
		const localActiveRootKeys = new Set(entries.map((e) => e.rootKey));
		const wokenState = async (entry: PoolEntry, state: AgendaState): Promise<AgendaState | null> => {
			const known = takeQueuedWaits(state, entry.after, ts);
			const closed = new Set(knownClosed);
			if (liveAgendaIds.size < slotsFor(entry)) {
				for (const { on } of openPrerequisites(known, closed)) {
					const waited = localActiveRootKeys.has(on) ? null : parseRef(on);
					if (waited !== null && (await checkClosed(waited)) === true) closed.add(on.toLowerCase());
				}
			}
			const attended = ({ on, root }: { readonly on: string; readonly root: string }): boolean => isAttended(graph, on, root);
			const cycles = cyclesOf.get(entry.rootKey) ?? [];
			const next = applyHolds(refreshOrder(known, { closed, attended, cycles }, ts), closed, new Set(), ts);
			if (!isParked(next)) return next;
			if (next.lead.retryAt !== null && next.lead.retryAt > ts) return null;
			return next.order.notices.length > 0 || openProblems(next).length > 0 ? next : null;
		};

		const passedOver: { readonly rootKey: string; readonly needs: readonly ResourceSpec[] }[] = [];
		const candidates = entries
			.filter(({ status }) => status === "paused_for_resource" || status === "queued" || status === "waiting_external_deps")
			.sort(compareInQueue(ranks));
		for (const { rootKey } of candidates) {
			const idx = entries.findIndex((e) => e.rootKey === rootKey);
			let entry = entries[idx]!;
			const ref = parseRef(rootKey);
			if (ref === null) continue;
			const agendaId = agendaIdForRef(ref);
			if (liveAgendaIds.has(agendaId)) continue;
			const agendaState = agendaStates.get(agendaId) ?? null;
			const resumed = entry.status === "paused_for_resource";
			const woken = entry.status === "waiting_external_deps" && agendaState !== null ? await wokenState(entry, agendaState) : agendaState;
			if (agendaState !== null && woken === null) {
				entries[idx] = updateEntry(entry, { lastReason: waitReason(agendaState) }, ts);
				continue;
			}

			const needs = neededSpecs(entry, woken);
			let effectiveNeeds: ResourceSpec[] = [...needs];
			const holderOf = resumed || agendaState?.transit.stage.kind === "waiting_external_deps" ? resumeBlocker : effectiveHolder;
			let blocker: { readonly declared: ResourceSpec; readonly holder: string; readonly reasons?: readonly CandidateFailure[] } | null =
				null;
			for (const spec of needs) {
				if (isAnyOfSpec(spec)) {
					const selection = selectGroupCandidate(spec, rootKey, {
						holderOf,
						snapshot: queued,
						claimant: entry,
						closed: knownClosed,
						probes,
						unavailable: entry.unavailableEnvironments,
					});
					if (selection.kind === "selected") {
						entry = updateEntry(entry, { grants: { ...(entry.grants ?? {}), [spec.raw]: selection.candidate } }, ts);
						entries[idx] = entry;
						effectiveNeeds = effectiveNeeds.map((need) => (need === spec ? selection.spec : need));
						continue;
					}
					blocker = { declared: spec, holder: failureHolder(selection.reasons), reasons: selection.reasons };
					break;
				}
				const holder = holderOf(spec, rootKey) ?? passedOver.find((waiter) => waiter.needs.some((need) => clashes(need, spec)))?.rootKey;
				if (holder !== undefined) {
					blocker = { declared: spec, holder };
					break;
				}
			}
			const joinsQueue = entry.status === "waiting_external_deps" && woken !== null && !isParked(woken);
			if (blocker !== null && !joinsQueue) {
				if (entry.overtaken >= MAX_OVERTAKES) passedOver.push({ rootKey, needs: effectiveNeeds });
				const verb = resumed ? "paused for" : "waiting on";
				const detail = blocker.reasons !== undefined ? formatCandidateFailures(blocker.reasons) : `held by ${blocker.holder}`;
				entries[idx] = updateEntry(entry, { lastReason: `${verb} resource ${blocker.declared.raw} (${detail})` }, ts);
				continue;
			}
			const slotLimit = slotsFor(entry);
			if (liveAgendaIds.size >= slotLimit) {
				if (entry.overtaken >= MAX_OVERTAKES) passedOver.push({ rootKey, needs: effectiveNeeds });
				entries[idx] = updateEntry(entry, { lastReason: `waiting for slot (max-parallel=${slotLimit})` }, ts);
				continue;
			}

			const entryCliLaunch = entry.cliLaunch ?? entry.launch;
			const stateCliLaunch = agendaState !== null ? (agendaState.cliLaunch ?? agendaState.launch) : null;
			const spawnCliLaunch = stateCliLaunch !== null ? mergeAgendaLaunch(stateCliLaunch, entryCliLaunch) : entryCliLaunch;
			const spawnConfigPath =
				spawnCliLaunch.configPath ?? options.configPath ?? entry.launch.configPath ?? agendaState?.launch.configPath ?? undefined;
			try {
				const launched = await options.spawn({
					reference: rootKey,
					dataDir: options.dataDir,
					configPath: spawnConfigPath,
					extraArgs: launchToCliArgs(spawnCliLaunch),
				});
				liveAgendaIds.add(agendaId);
				const claimed = blocker === null ? effectiveNeeds : [];
				const taken = claimed.filter(
					(spec) => isHoldingResource(spec, woken) || (resumed && specSatisfiesDeclared(entry.pausedForResource, spec)),
				);
				for (const spec of claimed) {
					const holder = { rootKey, shared: isSharedUse(spec) };
					addHolder(inFlightResourceGates, spec.name, holder);
					if (!taken.includes(spec)) continue;
					addHolder(heldResources, spec.name, holder);
					if (resumed && spec.mode !== "whole") {
						nextReservations = dropReservationsForRoot(nextReservations, rootKey, [spec.name]);
						nextReservations[spec.name] = [...(nextReservations[spec.name] ?? []), { rootKey, reservedAt: ts }];
					}
				}
				const since = entry.pausedForResourceAt ?? ts;
				countOvertaken(queued, { rootKey, since, specs: taken }).forEach((counted, i) => {
					entries[i] = counted;
				});
				entries[idx] = updateEntry(
					entry,
					{
						status: "running",
						startedAt: resumed ? (entry.startedAt ?? ts) : ts,
						pausedForResource: null,
						pausedForResourceAt: null,
						lastReason: null,
					},
					ts,
				);
				const { pid, logPath } = launched;
				emit(
					resumed
						? {
								kind: "resumed_from_resource",
								rootKey,
								resource: entry.pausedForResource ?? effectiveNeeds[0]?.raw ?? "resource",
								pid,
								logPath,
							}
						: { kind: "started", rootKey, pid, logPath },
				);
			} catch (error) {
				const detail = `${resumed ? "resume" : "spawn"} failed: ${errMsg(error)}`;
				entries[idx] = updateEntry(entry, { lastReason: detail }, ts);
				emit({ kind: "error", rootKey, detail });
			}
		}

		const candidatePool: PoolState = {
			version: POOL_STATE_VERSION,
			maxParallel: prevPool.maxParallel,
			entries,
			reservations: nextReservations,
			updatedAt: prevPool.updatedAt,
		};
		const changed = poolChanged(prevPool, candidatePool);
		const nextPool: PoolState = changed ? { ...candidatePool, updatedAt: ts } : candidatePool;

		if (changed) {
			await savePoolState(options.dataDir, nextPool);
		}

		return {
			ok: true,
			value: {
				state: nextPool,
				actions,
				activeCount: liveAgendaIds.size,
			},
		};
	});
}

function isRelevantWatchEvent(filename: string | null): boolean {
	if (filename === null) return true;
	const norm = filename.replace(/\\/g, "/");
	if (norm === "pool.json" || norm.endsWith("/pool.json")) return true;
	if (norm.endsWith(".tmp") || norm.endsWith(".log") || norm.endsWith(".jsonl") || norm === "pool.lock") return false;
	if (norm.startsWith("repos/") || norm.startsWith("worktrees/") || norm.startsWith("sessions/")) return false;
	if (norm === "agendas" || norm.startsWith("agendas/")) {
		const parts = norm.split("/");
		if (parts.length <= 2) return true;
		const leaf = parts[parts.length - 1] ?? "";
		return leaf === "state.json" || leaf === "daemon.pid" || leaf === "daemon.lock";
	}
	return false;
}

export function startPoolScheduler(options: PoolSchedulerOptions): PoolScheduler {
	const fallbackIntervalMs = options.fallbackIntervalMs ?? 30_000;
	const pidWatchIntervalMs = options.pidWatchIntervalMs ?? 250;
	const debounceMs = options.debounceMs ?? 50;
	const externalAfterCheckIntervalMs = options.externalAfterCheckIntervalMs;
	const now = options.now ?? Date.now;
	const log = options.log ?? (() => {});
	const baseIsIssueClosed = options.isIssueClosed ?? isGitHubIssueClosed;
	const issueClosedCache = new Map<string, { readonly closed: boolean; readonly at: Millis }>();
	const knownClosedKeys = new Set<string>();
	const makeIssueClosedChecker = (bypassCache: boolean): ((ref: Ref) => Promise<boolean>) => {
		return async (ref: Ref): Promise<boolean> => {
			const key = refKey(ref);
			const cached = issueClosedCache.get(key);
			const current = now();
			if (
				!bypassCache &&
				cached !== undefined &&
				(cached.closed || externalAfterCheckIntervalMs === undefined || current - cached.at < externalAfterCheckIntervalMs)
			) {
				return cached.closed;
			}
			const closed = await baseIsIssueClosed(ref);
			issueClosedCache.set(key, { closed, at: now() });
			if (closed) knownClosedKeys.add(key);
			return closed;
		};
	};

	let closed = false;
	let inFlight: Promise<PoolReconcileResult | null> | null = null;
	let rerunRequested = false;
	let rerunForceRootCheck = false;
	let initialRootCheckDone = false;
	let debounceTimer: ReturnType<typeof setTimeout> | null = null;
	let trackedPids = new Map<string, number>();
	const watchers: FSWatcher[] = [];

	const refreshTrackedPids = async (): Promise<void> => {
		const next = new Map<string, number>();
		const summaries = await listAgendas(options.dataDir).catch(() => []);
		for (const s of summaries) {
			if (s.daemonAlive && s.pid !== null && s.pid > 0) {
				next.set(s.agendaId, s.pid);
			}
		}
		const loaded = await loadPoolState(options.dataDir, now).catch(() => null);
		if (loaded?.ok) {
			for (const entry of loaded.value.entries) {
				const ref = parseRef(entry.rootKey);
				if (ref === null) continue;
				const id = agendaIdForRef(ref);
				if (!next.has(id)) {
					const holder = await agendaLockHolder(options.dataDir, id).catch(() => null);
					if (holder !== null && holder.pid > 0) next.set(id, holder.pid);
				}
			}
		}
		trackedPids = next;
	};

	const runOnce = async (forceRootClosedCheck: boolean): Promise<PoolReconcileResult | null> => {
		if (closed) return null;
		const checkClosedRoots = forceRootClosedCheck || !initialRootCheckDone;
		initialRootCheckDone = true;

		const res = await reconcilePool({
			dataDir: options.dataDir,
			configPath: options.configPath,
			environments: options.environments,
			now,
			isIssueClosed: makeIssueClosedChecker(forceRootClosedCheck),
			spawn: options.spawn,
			pause: options.pause,
			checkClosedRoots,
			knownClosedKeys,
		});
		if (!res.ok) {
			log({ at: new Date().toISOString(), source: "pool", outcome: "error", detail: res.error });
			return null;
		}
		for (const entry of res.value.state.entries) {
			if (!issueClosedCache.get(entry.rootKey)?.closed) {
				issueClosedCache.delete(entry.rootKey);
			}
		}
		if (res.value.actions.some((a) => a.kind === "removed")) {
			for (const [key, cached] of issueClosedCache) {
				if (!cached.closed) issueClosedCache.delete(key);
			}
			rerunRequested = true;
		}
		for (const action of res.value.actions) {
			log({ at: new Date().toISOString(), source: "pool", ...action });
		}
		await refreshTrackedPids();
		return res.value;
	};

	const trigger = (opts?: { readonly forceRootClosedCheck?: boolean }): Promise<PoolReconcileResult | null> => {
		if (closed) return Promise.resolve(null);
		const force = opts?.forceRootClosedCheck ?? false;
		if (inFlight !== null) {
			rerunRequested = true;
			if (force) rerunForceRootCheck = true;
			return inFlight.then((res) => (rerunRequested && !closed ? trigger({ forceRootClosedCheck: rerunForceRootCheck }) : res));
		}
		const run = (async (): Promise<PoolReconcileResult | null> => {
			let last: PoolReconcileResult | null = null;
			const allActions: PoolAction[] = [];
			let forceNext = force;
			for (;;) {
				rerunRequested = false;
				rerunForceRootCheck = false;
				const step = await runOnce(forceNext);
				if (step !== null) {
					last = step;
					allActions.push(...step.actions);
				}
				if (closed || !rerunRequested) break;
				forceNext = rerunForceRootCheck;
			}
			return last === null ? null : { state: last.state, actions: allActions, activeCount: last.activeCount };
		})();
		inFlight = run;
		void run.finally(() => {
			if (inFlight === run) inFlight = null;
		});
		return run;
	};

	const notifyIssueClosed = (issue: Ref): void => {
		if (closed) return;
		const key = refKey(issue);
		issueClosedCache.set(key, { closed: true, at: now() });
		knownClosedKeys.add(key);
		void trigger();
	};

	const notifyChange = (): void => {
		if (closed) return;
		if (debounceTimer !== null) return;
		debounceTimer = setTimeout(() => {
			debounceTimer = null;
			void trigger();
		}, debounceMs);
	};

	const attachWatchers = async (): Promise<void> => {
		await mkdir(options.dataDir, { recursive: true, mode: 0o700 }).catch(() => {});
		if (closed) return;
		try {
			const watcher = watch(options.dataDir, { recursive: process.platform === "darwin" }, (_event, filename) => {
				const name = typeof filename === "string" ? filename : null;
				if (isRelevantWatchEvent(name)) notifyChange();
			});
			watcher.on("error", () => {});
			watchers.push(watcher);
		} catch {}
		if (process.platform !== "darwin") {
			const agendasDir = join(options.dataDir, "agendas");
			await mkdir(agendasDir, { recursive: true, mode: 0o700 }).catch(() => {});
			if (!closed) {
				try {
					const watcher = watch(agendasDir, () => notifyChange());
					watcher.on("error", () => {});
					watchers.push(watcher);
				} catch {}
			}
		}
	};

	const pidTimer = setInterval(() => {
		if (closed || trackedPids.size === 0) return;
		for (const pid of trackedPids.values()) {
			if (!isProcessAlive(pid)) {
				void trigger();
				return;
			}
		}
	}, pidWatchIntervalMs);

	const fallbackTimer = setInterval(() => {
		if (closed) return;
		void trigger();
	}, fallbackIntervalMs);

	void attachWatchers().then(() => {
		if (!closed) void trigger();
	});

	return {
		trigger,
		notifyChange,
		notifyIssueClosed,
		close: async () => {
			closed = true;
			clearInterval(pidTimer);
			clearInterval(fallbackTimer);
			if (debounceTimer !== null) {
				clearTimeout(debounceTimer);
				debounceTimer = null;
			}
			for (const w of watchers.splice(0)) {
				try {
					w.close();
				} catch {}
			}
			if (inFlight !== null) {
				await inFlight.catch(() => {});
			}
		},
	};
}
