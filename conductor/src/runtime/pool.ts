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
	type OrderTree,
	openPrerequisites,
	parkedOn,
	queuedTree,
	refreshOrder,
	sameKey,
	takeQueuedWaits,
	treeOf,
} from "../domain/order.ts";
import {
	type AgendaLaunch,
	type AgendaState,
	EMPTY_LAUNCH,
	type HarnessSpec,
	type Millis,
	type QueuedChange,
	type Result,
} from "../domain/types.ts";
import { isProcessAlive, lockExclusive } from "../ports/flock.ts";
import { agendaHoldsUnpublishedWork, describeReport, discardAgendaFolders } from "../ports/kept-seats.ts";
import { createWorktreeManager } from "../ports/worktrees.ts";
import { applyWorkspaceConfigToLaunch, loadWorkspaceConductorConfig } from "./config.ts";
import { decodeHarnessSpec } from "./harness-codec.ts";
import { publishSharedNotes } from "./shared-notes.ts";
import { agendaIdForRef, agendaLockHolder, listAgendas, loadAgendaState, purgeAgenda, saveAgendaState } from "./store.ts";

export const POOL_STATE_VERSION = 1 as const;
export const DEFAULT_MAX_PARALLEL = 2;

export type PoolEntryStatus = "queued" | "running" | "paused" | "stopped" | "waiting_external_deps";

export type PoolEntry = {
	readonly rootKey: string;
	readonly after: readonly string[];
	readonly changes: readonly QueuedChange[];
	readonly launch: AgendaLaunch;
	readonly cliLaunch?: AgendaLaunch;
	readonly enqueuedAt: Millis;
	readonly status: PoolEntryStatus;
	readonly startedAt: Millis | null;
	readonly lastReason: string | null;
	readonly updatedAt: Millis;
};

export type PoolState = {
	readonly version: typeof POOL_STATE_VERSION;
	readonly maxParallel: number;
	readonly entries: readonly PoolEntry[];
	readonly updatedAt: Millis;
};

export type PoolAction =
	| { readonly kind: "started"; readonly rootKey: string; readonly pid: number; readonly logPath: string }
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

export type PoolReconcileOptions = {
	readonly dataDir: string;
	readonly configPath?: string;
	readonly now?: () => Millis;
	readonly isIssueClosed?: (ref: Ref) => Promise<boolean>;
	readonly spawn: PoolSpawner;
	readonly postComment?: (root: Ref, body: string) => Promise<unknown>;
	readonly clearClosedClaim: (root: Ref) => Promise<unknown>;
	readonly checkClosedRoots?: boolean;
	readonly knownClosedKeys?: ReadonlySet<string>;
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
	readonly isIssueClosed?: (ref: Ref) => Promise<boolean>;
	readonly clearClosedClaim: (root: Ref) => Promise<unknown>;
	readonly now?: () => Millis;
	readonly fallbackIntervalMs?: number;
	readonly pidWatchIntervalMs?: number;
	readonly debounceMs?: number;
	readonly rootClosedCheckIntervalMs?: number;
	readonly externalAfterCheckIntervalMs?: number;
	readonly log?: (entry: Readonly<Record<string, unknown>>) => void;
};

export type PoolScheduler = {
	trigger(opts?: { readonly forceRootClosedCheck?: boolean }): Promise<PoolReconcileResult | null>;
	notifyChange(): void;
	notifyIssueClosed(issue: Ref): void;
	close(): Promise<void>;
};

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const POOL_STATUSES: readonly PoolEntryStatus[] = ["queued", "running", "paused", "stopped", "waiting_external_deps"];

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

function issueKey(v: unknown, path: string): string {
	const parsed = parseRef(str(v, path));
	return parsed === null ? fail(path, "valid owner/repo#N reference") : refKey(parsed);
}

function parseChange(v: unknown, path: string): QueuedChange {
	const r = rec(v, path);
	const pair = { issue: issueKey(r.issue, `${path}.issue`), on: issueKey(r.on, `${path}.on`) };
	const kind = oneOf(r.kind, `${path}.kind`, ["wait", "drop"]);
	switch (kind) {
		case "drop":
			return { kind, ...pair };
		case "wait":
			return {
				kind,
				...pair,
				root: issueKey(r.root, `${path}.root`),
				by: issueKey(r.by, `${path}.by`),
				note: str(r.note, `${path}.note`),
				at: int(r.at, `${path}.at`),
			};
	}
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
	const rawChanges = r.changes ?? [];
	if (!Array.isArray(rawChanges)) fail(`${path}.changes`, "array");
	return {
		rootKey,
		after,
		changes: rawChanges.map((raw, i) => parseChange(raw, `${path}.changes[${i}]`)),
		launch: parseLaunch(r.launch, `${path}.launch`),
		...(r.cliLaunch === undefined ? {} : { cliLaunch: parseLaunch(r.cliLaunch, `${path}.cliLaunch`) }),
		enqueuedAt: int(r.enqueuedAt, `${path}.enqueuedAt`),
		status: oneOf(r.status, `${path}.status`, POOL_STATUSES),
		startedAt: intOrNull(r.startedAt, `${path}.startedAt`),
		lastReason: strOrNull(r.lastReason, `${path}.lastReason`),
		updatedAt: int(r.updatedAt, `${path}.updatedAt`),
	};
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
		return {
			ok: true,
			value: {
				version: POOL_STATE_VERSION,
				maxParallel,
				entries,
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
	readonly after?: readonly string[];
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
			const mergedLaunch = options.launch !== undefined ? mergeAgendaLaunch(prev.launch, launch) : prev.launch;
			const mergedCliLaunch =
				incomingCliLaunch !== undefined ? mergeAgendaLaunch(prev.cliLaunch ?? prev.launch, incomingCliLaunch) : prev.cliLaunch;
			const nextStatus: PoolEntryStatus = alive ? "running" : prev.status === "waiting_external_deps" ? prev.status : "queued";
			const updated: PoolEntry = {
				...prev,
				after: options.after !== undefined ? after.value : prev.after,
				launch: mergedLaunch,
				...(mergedCliLaunch !== undefined ? { cliLaunch: mergedCliLaunch } : {}),
				status: nextStatus,
				startedAt: alive ? (prev.startedAt ?? ts) : prev.startedAt,
				lastReason: !alive && prev.status === nextStatus ? prev.lastReason : null,
				updatedAt: ts,
			};
			const entries = [...loaded.value.entries];
			entries[existingIdx] = updated;
			const nextState: PoolState = { ...loaded.value, entries, updatedAt: ts };
			await savePoolState(options.dataDir, nextState);
			return { ok: true, value: { entry: updated, state: nextState, created: false } };
		}

		const entry: PoolEntry = {
			rootKey,
			after: after.value,
			changes: [],
			launch,
			cliLaunch: incomingCliLaunch ?? EMPTY_LAUNCH,
			enqueuedAt: ts,
			status: alive ? "running" : "queued",
			startedAt: alive ? ts : null,
			lastReason: null,
			updatedAt: ts,
		};
		const nextState: PoolState = { ...loaded.value, entries: [...loaded.value.entries, entry], updatedAt: ts };
		await savePoolState(options.dataDir, nextState);
		return { ok: true, value: { entry, state: nextState, created: true } };
	});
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
		if (filtered.length === loaded.value.entries.length) {
			return { ok: true, value: { removed: false, rootKey, state: loaded.value } };
		}
		const ts = now();
		const nextState: PoolState = { ...loaded.value, entries: filtered, updatedAt: ts };
		await savePoolState(options.dataDir, nextState);
		return { ok: true, value: { removed: true, rootKey, state: nextState } };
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

function entryDiffers(a: PoolEntry, b: PoolEntry): boolean {
	return (
		a.rootKey !== b.rootKey ||
		a.status !== b.status ||
		a.startedAt !== b.startedAt ||
		a.lastReason !== b.lastReason ||
		a.enqueuedAt !== b.enqueuedAt ||
		JSON.stringify(a.after) !== JSON.stringify(b.after) ||
		JSON.stringify(a.changes) !== JSON.stringify(b.changes) ||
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
	for (let i = 0; i < prev.entries.length; i += 1) {
		if (entryDiffers(prev.entries[i]!, next.entries[i]!)) return true;
	}
	return false;
}

export type QueuedOrder = Pick<PoolEntry, "after" | "changes">;

export async function clearQueuedOrder(dataDir: string, rootKey: string, taken: QueuedOrder): Promise<void> {
	const takenChanges = new Set(taken.changes.map((change) => JSON.stringify(change)));
	await withPoolLock(dataDir, async () => {
		const loaded = await loadPoolState(dataDir);
		if (!loaded.ok) return;
		const entries = loaded.value.entries.map((entry) =>
			sameKey(entry.rootKey, rootKey)
				? {
						...entry,
						after: entry.after.filter((key) => !taken.after.includes(key)),
						changes: entry.changes.filter((change) => !takenChanges.has(JSON.stringify(change))),
					}
				: entry,
		);
		await savePoolState(dataDir, { ...loaded.value, entries });
	});
}

export function withChanges(
	entries: readonly PoolEntry[],
	changesByRoot: ReadonlyMap<string, readonly QueuedChange[]>,
): readonly PoolEntry[] {
	return entries.map((entry) => {
		const added = changesByRoot.get(entry.rootKey);
		return added === undefined ? entry : { ...entry, changes: [...entry.changes, ...added] };
	});
}

export async function queueOrderChanges(
	dataDir: string,
	changesByRoot: ReadonlyMap<string, readonly QueuedChange[]>,
	now: Millis = Date.now(),
): Promise<Result<null, string>> {
	return withPoolLock(dataDir, async () => {
		const loaded = await loadPoolState(dataDir, () => now);
		if (!loaded.ok) return loaded;
		const missing = [...changesByRoot.keys()].find((root) => !loaded.value.entries.some((entry) => sameKey(entry.rootKey, root)));
		if (missing !== undefined) return { ok: false, error: `${missing} is no longer in the pool` };
		await savePoolState(dataDir, { ...loaded.value, entries: withChanges(loaded.value.entries, changesByRoot), updatedAt: now });
		return { ok: true, value: null };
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
	return entries.map(({ rootKey, after, changes }) => {
		const state = stateFor(rootKey);
		return state !== null ? treeOf(state, after, changes, closed) : queuedTree(rootKey, after, changes, closed);
	});
}

function errMsg(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function waitReason(state: AgendaState): string {
	return `waiting on: ${parkedOn(state).join(", ")}`;
}

export async function reconcilePool(options: PoolReconcileOptions): Promise<Result<PoolReconcileResult, string>> {
	const now = options.now ?? Date.now;
	const isIssueClosed = options.isIssueClosed ?? isGitHubIssueClosed;
	const checkClosedRoots = options.checkClosedRoots ?? true;

	const prefetchedClosed = new Map<string, boolean | null>();
	const snap = await loadPoolState(options.dataDir, now).catch(() => null);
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
			if (!alive && summary?.status === "waiting_external_deps" && aliveSnap.size < snap.value.maxParallel) {
				const loaded = await loadAgendaState(options.dataDir, agendaId);
				if (loaded.ok && loaded.value !== null) {
					for (const { on } of openPrerequisites(takeQueuedWaits(loaded.value, entry.after, entry.changes, 0), NONE_CLOSED)) {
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
				await options.clearClosedClaim(root).catch((error) => {
					emit({ kind: "error", rootKey, detail: `claim was not released: ${errMsg(error)}` });
				});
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
				surviving.push(updateEntry(entry, { status: "running", startedAt: entry.startedAt ?? ts, lastReason: null }, ts));
				continue;
			}

			if (agendaState !== null) {
				if (agendaState.status === "waiting_external_deps") {
					surviving.push(updateEntry(entry, { status: "waiting_external_deps", lastReason: waitReason(agendaState) }, ts));
				} else if (agendaState.status === "paused") {
					surviving.push(updateEntry(entry, { status: "paused", lastReason: "agenda paused" }, ts));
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

		const localActiveRootKeys = new Set(entries.map((e) => e.rootKey));
		const wokenState = async (entry: PoolEntry, state: AgendaState): Promise<AgendaState | null> => {
			const known = takeQueuedWaits(state, entry.after, entry.changes, ts);
			const closed = new Set(knownClosed);
			const unread = openPrerequisites(known, closed).filter(({ on }) => !localActiveRootKeys.has(on));
			if (unread.length > 0 && liveAgendaIds.size >= prevPool.maxParallel) return null;
			for (const { on } of unread) {
				const waited = parseRef(on);
				if (waited !== null && (await checkClosed(waited)) === true) closed.add(on.toLowerCase());
			}
			const attended = ({ on, root }: { readonly on: string; readonly root: string }): boolean => isAttended(graph, on, root);
			const cycles = cyclesOf.get(entry.rootKey) ?? [];
			const next = applyHolds(refreshOrder(known, { closed, attended, cycles }, ts), closed, new Set(), ts);
			if (!isParked(next)) return next;
			if (next.lead.retryAt !== null && next.lead.retryAt > ts) return null;
			return next.order.notices.length > 0 || openProblems(next).length > 0 ? next : null;
		};

		const candidates = entries
			.filter(({ status }) => status === "queued" || status === "waiting_external_deps")
			.sort((a, b) => a.enqueuedAt - b.enqueuedAt || a.rootKey.localeCompare(b.rootKey));
		for (const { rootKey } of candidates) {
			const idx = entries.findIndex((e) => e.rootKey === rootKey);
			const entry = entries[idx]!;
			const ref = parseRef(rootKey);
			if (ref === null) continue;
			const agendaId = agendaIdForRef(ref);
			if (liveAgendaIds.has(agendaId)) continue;
			const agendaState = agendaStates.get(agendaId) ?? null;
			const woken = entry.status === "waiting_external_deps" && agendaState !== null ? await wokenState(entry, agendaState) : agendaState;
			if (agendaState !== null && woken === null) {
				entries[idx] = updateEntry(entry, { lastReason: waitReason(agendaState) }, ts);
				continue;
			}

			if (liveAgendaIds.size >= prevPool.maxParallel) {
				entries[idx] = updateEntry(entry, { lastReason: `waiting for slot (max-parallel=${prevPool.maxParallel})` }, ts);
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
				entries[idx] = updateEntry(entry, { status: "running", startedAt: ts, lastReason: null }, ts);
				const { pid, logPath } = launched;
				emit({ kind: "started", rootKey, pid, logPath });
			} catch (error) {
				const detail = `spawn failed: ${errMsg(error)}`;
				entries[idx] = updateEntry(entry, { lastReason: detail }, ts);
				emit({ kind: "error", rootKey, detail });
			}
		}

		const candidatePool: PoolState = {
			version: POOL_STATE_VERSION,
			maxParallel: prevPool.maxParallel,
			entries,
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
			now,
			isIssueClosed: makeIssueClosedChecker(forceRootClosedCheck),
			clearClosedClaim: options.clearClosedClaim,
			spawn: options.spawn,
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
