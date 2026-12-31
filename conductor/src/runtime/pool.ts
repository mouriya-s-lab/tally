import { type FSWatcher, watch } from "node:fs";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { issueState, parseRef, parseRepo, postComment, type Ref, refKey, repoKey } from "../../../skills/gh-contract/src/contract/index.ts";
import { launchToCliArgs, mergeAgendaLaunch } from "../domain/issue-meta.ts";
import { clearAgendaExternalWait, parkAgendaForExternalDeps } from "../domain/machine.ts";
import {
	isAcceptanceScoped,
	isAcceptanceStage,
	isSharedUse,
	normalizeResources,
	parseResourceSpec,
	type ResourceSpec,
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
import { applyWorkspaceConfigToLaunch, defaultResourcesForRepo, loadWorkspaceConductorConfig, mergeRepoResources } from "./config.ts";
import { decodeHarnessSpec } from "./harness-codec.ts";
import { publishSharedNotes } from "./shared-notes.ts";
import {
	acquireAgendaLock,
	agendaIdForRef,
	agendaLockHolder,
	listAgendas,
	loadAgendaState,
	purgeAgenda,
	saveAgendaState,
} from "./store.ts";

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
	readonly enqueuedAt: Millis;
	readonly status: PoolEntryStatus;
	readonly startedAt: Millis | null;
	readonly pausedForResource: string | null;
	readonly pausedForResourceAt: Millis | null;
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
	return {
		rootKey,
		priority,
		after,
		resources,
		launch: parseLaunch(r.launch, `${path}.launch`),
		...(r.cliLaunch === undefined ? {} : { cliLaunch: parseLaunch(r.cliLaunch, `${path}.cliLaunch`) }),
		enqueuedAt: int(r.enqueuedAt, `${path}.enqueuedAt`),
		status: oneOf(r.status, `${path}.status`, POOL_STATUSES),
		startedAt: intOrNull(r.startedAt, `${path}.startedAt`),
		pausedForResource,
		pausedForResourceAt: intOrNull(r.pausedForResourceAt, `${path}.pausedForResourceAt`),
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

function mergeAfterKeys(rootKey: string, existing: readonly string[], extra: readonly string[]): readonly string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of [...existing, ...extra]) {
		const ref = parseRef(raw);
		if (ref === null) continue;
		const key = refKey(ref);
		if (key === rootKey || seen.has(key)) continue;
		seen.add(key);
		out.push(key);
	}
	return out;
}

async function mutateStoppedAgendaState(
	dataDir: string,
	ref: Ref,
	transform: (state: AgendaState) => AgendaState | null,
): Promise<AgendaState | null> {
	const agendaId = agendaIdForRef(ref);
	const lock = await acquireAgendaLock(dataDir, agendaId, refKey(ref));
	if (!lock.ok) return null;
	try {
		const loaded = await loadAgendaState(dataDir, agendaId);
		if (!loaded.ok || loaded.value === null) return null;
		const next = transform(loaded.value);
		if (next === null) return loaded.value;
		await saveAgendaState(dataDir, next);
		return next;
	} finally {
		await lock.value.release();
	}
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
		let parkedExternalWait = false;
		if (!alive && options.after !== undefined && after.value.length > 0) {
			const persisted = await loadAgendaState(options.dataDir, agendaId);
			if (
				persisted.ok &&
				persisted.value !== null &&
				(persisted.value.status === "stopped" || persisted.value.status === "waiting_external_deps")
			) {
				const parked = await mutateStoppedAgendaState(options.dataDir, ref, (latest) =>
					latest.status === "stopped" || latest.status === "waiting_external_deps"
						? parkAgendaForExternalDeps(latest, after.value, "queued via --after", ts)
						: null,
				);
				if (parked !== null && parked.status === "waiting_external_deps") {
					parkedExternalWait = true;
				}
			}
		}

		if (existingIdx >= 0) {
			const prev = loaded.value.entries[existingIdx]!;
			const mergedResources = normalizeResources([...prev.resources, ...resources.value]);
			if (!mergedResources.ok) return mergedResources;
			const mergedLaunch = options.launch !== undefined ? mergeAgendaLaunch(prev.launch, launch) : prev.launch;
			const mergedCliLaunch =
				incomingCliLaunch !== undefined ? mergeAgendaLaunch(prev.cliLaunch ?? prev.launch, incomingCliLaunch) : prev.cliLaunch;
			const nextStatus: PoolEntryStatus = alive
				? "running"
				: parkedExternalWait
					? "waiting_external_deps"
					: prev.status === "paused_for_resource"
						? "paused_for_resource"
						: prev.status === "waiting_external_deps" && options.after === undefined
							? "waiting_external_deps"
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
				lastReason: alive ? null : parkedExternalWait ? "queued via --after" : prev.status === nextStatus ? prev.lastReason : null,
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
			status: alive ? "running" : parkedExternalWait ? "waiting_external_deps" : "queued",
			startedAt: alive ? ts : null,
			pausedForResource: null,
			pausedForResourceAt: null,
			lastReason: parkedExternalWait ? "queued via --after" : null,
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

function isAcceptanceSeat(seat: ActiveSeat): boolean {
	return seat.role === "env_prep" || seat.role === "acceptance";
}

export function isHoldingResource(spec: ResourceSpec, state: AgendaState | null): boolean {
	if (state !== null && Object.values(state.activeSeats).some((seat) => seat.heldResources?.includes(spec.name))) {
		return true;
	}
	if (spec.mode === "whole") return true;
	if (state === null) return false;
	const kind = state.transit.stage.kind;
	if (spec.mode === "acceptance") {
		return (
			isAcceptanceStage(kind) ||
			(kind === "waiting_ci" && state.transit.heldResources.includes(spec.name)) ||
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
		spec.mode === "acceptance" &&
		state.transit.stage.kind === "waiting_items" &&
		state.transit.heldResources.includes(spec.name)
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
		a.lastReason !== b.lastReason ||
		a.enqueuedAt !== b.enqueuedAt ||
		JSON.stringify(a.after) !== JSON.stringify(b.after) ||
		JSON.stringify(a.resources) !== JSON.stringify(b.resources) ||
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
	if (items.length === 0) return false;
	if (!items.every((item) => item.stage.kind === "merged_to_transit" || item.stage.kind === "done")) return false;
	return !isPostAcceptanceStage(state);
}

export function entryNeedsResourceNow(spec: ResourceSpec, entry: PoolEntry, state: AgendaState | null): boolean {
	if (spec.mode === "whole") return true;
	if (entry.status === "paused_for_resource" && entry.pausedForResource === spec.raw) return true;
	if (state !== null && occupiesResource(spec, state)) return true;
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
		const specsForName = parseEntryResources(entry).filter((s) => s.name === name);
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
		const rawResources = [...(poolEntry?.resources ?? []), ...(info.state?.resources ?? [])];
		const hold = (name: string) => addHolder(holders, name, { rootKey: info.rootKey, shared: usesResourceShared(rawResources, name) });
		for (const raw of rawResources) {
			const parsed = parseResourceSpec(raw);
			if (parsed.ok && occupiesResource(parsed.value, info.state)) hold(parsed.value.name);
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
};

export async function peekActiveResourceHolder(
	dataDir: string,
	rootKey: string,
	resources: readonly string[],
	modeFilter?: (spec: ResourceSpec) => boolean,
	now: Millis = Date.now(),
	reservationTtlMs: number = DEFAULT_RESERVATION_TTL_MS,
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
	return withPoolLock(dataDir, async () => {
		const loaded = await loadPoolState(dataDir, () => now);
		if (!loaded.ok) return loaded;
		const pool = loaded.value;
		const activeHolders = await collectActiveHolders(dataDir, pool, normalizedRootKey);
		const reservations = await pruneReservations(dataDir, pool.reservations, pool.entries, null, now, reservationTtlMs);
		for (const spec of specs) {
			const holder =
				conflictingHolder(spec, activeHolders.get(spec.name), normalizedRootKey) ??
				conflictingHolder(spec, reservationHolders(pool.entries, reservations, spec.name), normalizedRootKey);
			if (holder !== undefined) {
				return { ok: true, value: { resourceRaw: spec.raw, resourceName: spec.name, holder } };
			}
		}
		return { ok: true, value: null };
	});
}

export function detectPoolDependencyCycles(entries: readonly PoolEntry[]): ReadonlyMap<string, readonly string[]> {
	const canonicalByLower = new Map<string, string>();
	for (const entry of entries) {
		canonicalByLower.set(entry.rootKey.toLowerCase(), entry.rootKey);
	}
	const edges = new Map<string, readonly string[]>();
	for (const entry of entries) {
		const fromLower = entry.rootKey.toLowerCase();
		const nextSet = new Set<string>();
		for (const dep of entry.after) {
			const depLower = dep.toLowerCase();
			if (canonicalByLower.has(depLower)) nextSet.add(depLower);
		}
		edges.set(
			fromLower,
			[...nextSet].sort((a, b) => a.localeCompare(b)),
		);
	}
	const cycles = new Map<string, readonly string[]>();
	for (const entry of entries) {
		const startLower = entry.rootKey.toLowerCase();
		const direct = edges.get(startLower);
		if (direct === undefined || direct.length === 0) continue;
		const parentOf = new Map<string, string>();
		const visited = new Set<string>();
		const queue: string[] = [];
		let found = false;
		for (const next of direct) {
			if (next === startLower) {
				cycles.set(entry.rootKey, [entry.rootKey, entry.rootKey]);
				found = true;
				break;
			}
			if (!visited.has(next)) {
				visited.add(next);
				parentOf.set(next, startLower);
				queue.push(next);
			}
		}
		if (found) continue;
		let head = 0;
		while (head < queue.length && !found) {
			const cur = queue[head]!;
			head += 1;
			const neighbors = edges.get(cur);
			if (neighbors === undefined) continue;
			for (const next of neighbors) {
				if (next === startLower) {
					const path: string[] = [entry.rootKey];
					let back: string | undefined = cur;
					while (back !== undefined && back !== startLower) {
						path.push(canonicalByLower.get(back) ?? back);
						back = parentOf.get(back);
					}
					path.push(entry.rootKey);
					cycles.set(entry.rootKey, path.reverse());
					found = true;
					break;
				}
				if (!visited.has(next)) {
					visited.add(next);
					parentOf.set(next, cur);
					queue.push(next);
				}
			}
		}
	}
	return cycles;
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
		const matched = knownSpecs.filter((sp) => sp.name === name);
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

export type ResourceClaimOutcome =
	| { readonly kind: "claimed"; readonly heldResourceNames: readonly string[] }
	| { readonly kind: "deferred"; readonly resourceName: string; readonly resourceRaw: string; readonly holder: string };

function blockedTreeCounts(entries: readonly PoolEntry[]): ReadonlyMap<string, number> {
	const dependents = new Map<string, string[]>();
	for (const entry of entries) {
		for (const dep of entry.after) {
			const key = dep.toLowerCase();
			const list = dependents.get(key);
			if (list === undefined) dependents.set(key, [entry.rootKey.toLowerCase()]);
			else list.push(entry.rootKey.toLowerCase());
		}
	}
	const counts = new Map<string, number>();
	for (const entry of entries) {
		const root = entry.rootKey.toLowerCase();
		const seen = new Set([root]);
		for (const key of seen) {
			for (const next of dependents.get(key) ?? []) seen.add(next);
		}
		counts.set(entry.rootKey, seen.size - 1);
	}
	return counts;
}

function compareResourceWaiters(blocked: ReadonlyMap<string, number>): (a: PoolEntry, b: PoolEntry) => number {
	return (a, b) =>
		(blocked.get(b.rootKey) ?? 0) - (blocked.get(a.rootKey) ?? 0) ||
		(a.pausedForResourceAt ?? a.enqueuedAt) - (b.pausedForResourceAt ?? b.enqueuedAt) ||
		a.enqueuedAt - b.enqueuedAt;
}

function nextWaiter(pool: PoolState, spec: ResourceSpec, claimantKey: string, claimantPriority: boolean): PoolEntry | undefined {
	return pool.entries
		.filter((e) => {
			if (e.status !== "paused_for_resource" || e.pausedForResource === null || e.rootKey.toLowerCase() === claimantKey.toLowerCase()) {
				return false;
			}
			const waited = parseResourceSpec(e.pausedForResource);
			return (
				waited.ok &&
				waited.value.name === spec.name &&
				!(isSharedUse(spec) && isSharedUse(waited.value)) &&
				(e.priority || !claimantPriority)
			);
		})
		.sort(compareResourceWaiters(blockedTreeCounts(pool.entries)))[0];
}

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
		readonly reservationTtlMs?: number;
		readonly onClaimed?: () => Promise<void>;
	},
): Promise<Result<ResourceClaimOutcome, string>> {
	const ref = parseRef(rootKey);
	if (ref === null) return { ok: false, error: `Invalid issue reference: ${rootKey}` };
	const normalizedRootKey = refKey(ref);
	const normalizedRes = normalizeResources(resources);
	if (!normalizedRes.ok) return normalizedRes;
	if (normalizedRes.value.length === 0) {
		if (opts?.onClaimed !== undefined) await opts.onClaimed();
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
	const ttlMs = opts?.reservationTtlMs ?? DEFAULT_RESERVATION_TTL_MS;

	return withPoolLock(dataDir, async () => {
		const loaded = await loadPoolState(dataDir, () => now);
		if (!loaded.ok) return loaded;
		const prevPool = loaded.value;
		const activeHolders = await collectActiveHolders(dataDir, prevPool, normalizedRootKey);
		const reservations = await pruneReservations(dataDir, prevPool.reservations, prevPool.entries, null, now, ttlMs);
		const existingIdx = prevPool.entries.findIndex((e) => e.rootKey.toLowerCase() === normalizedRootKey.toLowerCase());
		const claimantPriority = Boolean(opts?.priority) || prevPool.entries[existingIdx]?.priority === true;

		let blocker: { readonly spec: ResourceSpec; readonly holder: string } | null = null;
		for (const spec of specs) {
			const reserved = reservationHolders(prevPool.entries, reservations, spec.name);
			const holder =
				conflictingHolder(spec, activeHolders.get(spec.name), normalizedRootKey) ?? conflictingHolder(spec, reserved, normalizedRootKey);
			if (holder !== undefined) {
				blocker = { spec, holder };
				break;
			}
			if (opts?.heldNames?.includes(spec.name) || reserved.some((h) => h.rootKey.toLowerCase() === normalizedRootKey.toLowerCase()))
				continue;
			const waiter = nextWaiter(prevPool, spec, normalizedRootKey, claimantPriority);
			if (waiter !== undefined) {
				blocker = { spec, holder: waiter.rootKey };
				break;
			}
		}

		if (blocker !== null) {
			const entries = [...prevPool.entries];
			const reason = `paused for resource ${blocker.spec.raw} (held by ${blocker.holder})`;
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
						pausedForResource: blocker.spec.raw,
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
					pausedForResource: blocker.spec.raw,
					pausedForResourceAt: now,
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
					resourceName: blocker.spec.name,
					resourceRaw: blocker.spec.raw,
					holder: blocker.holder,
				},
			};
		}

		const nextReservations = dropReservationsForRoot(
			reservations,
			normalizedRootKey,
			specs.map((spec) => spec.name),
		);
		const entries = [...prevPool.entries];
		if (existingIdx >= 0) {
			const prev = entries[existingIdx]!;
			const mergedRes = normalizeResources([...prev.resources, ...normalizedRes.value]);
			entries[existingIdx] = updateEntry(
				prev,
				{
					resources: mergedRes.ok ? mergedRes.value : prev.resources,
					status: "running",
					startedAt: prev.startedAt ?? now,
					pausedForResource: null,
					pausedForResourceAt: null,
					lastReason: null,
				},
				now,
			);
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
		if (opts?.onClaimed !== undefined) await opts.onClaimed();
		return {
			ok: true,
			value: {
				kind: "claimed",
				heldResourceNames: specs.map((s) => s.name),
			},
		};
	});
}

export type DynamicResourceAcquireOutcome =
	| {
			readonly kind: "granted";
			readonly effectiveResources: readonly string[];
			readonly heldResourceNames: readonly string[];
	  }
	| {
			readonly kind: "deferred";
			readonly resourceName: string;
			readonly resourceRaw: string;
			readonly holder: string;
			readonly effectiveResources: readonly string[];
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
		readonly reservationTtlMs?: number;
		readonly mayDefer?: boolean;
		readonly onGranted?: (effectiveResources: readonly string[]) => Promise<void>;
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
				lastReason: null,
				updatedAt: now,
			});
		}
		const scopeCheck = validateResourceScopesAcrossPool(candidateEntries.flatMap((e) => e.resources));
		if (!scopeCheck.ok) return scopeCheck;

		const activeHolders = await collectActiveHolders(dataDir, prevPool, normalizedRootKey);
		const reservations = await pruneReservations(dataDir, prevPool.reservations, prevPool.entries, null, now, ttlMs);

		let blocker: { readonly spec: ResourceSpec; readonly holder: string } | null = null;
		for (const spec of addSpecs) {
			const holder =
				conflictingHolder(spec, activeHolders.get(spec.name), normalizedRootKey) ??
				conflictingHolder(spec, reservationHolders(prevPool.entries, reservations, spec.name), normalizedRootKey);
			if (holder !== undefined) {
				blocker = { spec, holder };
				break;
			}
		}

		const entries = [...prevPool.entries];
		if (blocker !== null) {
			if (opts?.mayDefer === false) return { ok: true, value: { kind: "would_defer" } };
			const reason = `paused for resource ${blocker.spec.raw} (held by ${blocker.holder})`;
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
						pausedForResource: blocker.spec.raw,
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
					pausedForResource: blocker.spec.raw,
					pausedForResourceAt: now,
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
					resourceName: blocker.spec.name,
					resourceRaw: blocker.spec.raw,
					holder: blocker.holder,
					effectiveResources,
				},
			};
		}

		const nextReservations = dropReservationsForRoot(
			reservations,
			normalizedRootKey,
			addSpecs.map((spec) => spec.name),
		);
		if (existingIdx >= 0) {
			const prev = entries[existingIdx]!;
			entries[existingIdx] = updateEntry(
				prev,
				{
					priority: prev.priority || Boolean(opts?.priority),
					resources: effectiveResources,
					launch: mergeAgendaLaunch(prev.launch, launch),
					...(opts?.cliLaunch !== undefined ? { cliLaunch: mergeAgendaLaunch(prev.cliLaunch ?? prev.launch, opts.cliLaunch) } : {}),
					status: "running",
					startedAt: prev.startedAt ?? now,
					pausedForResource: null,
					pausedForResourceAt: null,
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
				launch,
				...(opts?.cliLaunch !== undefined ? { cliLaunch: opts.cliLaunch } : {}),
				enqueuedAt: now,
				status: "running",
				startedAt: now,
				pausedForResource: null,
				pausedForResourceAt: null,
				lastReason: null,
				updatedAt: now,
			});
		}
		await savePoolState(dataDir, { ...prevPool, entries, reservations: nextReservations, updatedAt: now });
		if (opts?.onGranted !== undefined) await opts.onGranted(effectiveResources);
		return {
			ok: true,
			value: {
				kind: "granted",
				effectiveResources,
				heldResourceNames: addSpecs.map((s) => s.name),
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
		const name = parsed.ok ? parsed.value.name : raw.trim();
		if (name !== "") wanted.add(name);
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
			const matchesPaused = pausedSpec?.ok && wanted.has(pausedSpec.value.name);
			const matchesRes = parseEntryResources(entry).some((s) => wanted.has(s.name));
			if (matchesPaused || matchesRes) waiters.push(entry.rootKey);
			continue;
		}
		if (entry.status === "queued" || entry.status === "waiting_external_deps") {
			const matchesWhole = parseEntryResources(entry).some((s) => s.mode === "whole" && wanted.has(s.name));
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

function slotLimitFor(entry: PoolEntry, maxParallel: number): number {
	return entry.priority ? maxParallel + Math.max(1, maxParallel) : maxParallel;
}

function errMsg(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function itemWaitsWithoutLocalWork(state: AgendaState | null, activeRootKeys: ReadonlySet<string>): readonly (readonly string[])[] {
	if (state?.status !== "waiting_external_deps") return [];
	return Object.values(state.items).flatMap(({ stage }) =>
		stage.kind === "waiting_external_deps" && stage.waitingOn.length > 0 && !stage.waitingOn.some((key) => activeRootKeys.has(key))
			? [stage.waitingOn]
			: [],
	);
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
			const hasLocalBlocker = entry.after.some((depKey) => localActiveRootKeysSnap.has(depKey));
			const isStoppedNonWait = summary !== null && (summary.status === "paused" || summary.status === "stopped");
			const isWaitCandidate =
				!isStoppedNonWait &&
				(entry.status === "queued" || entry.status === "waiting_external_deps" || summary?.status === "waiting_external_deps");
			const hasFreeSlotForEntry = aliveSnap.size < slotLimitFor(entry, snap.value.maxParallel);
			if (!alive && isWaitCandidate && hasFreeSlotForEntry) {
				const stateSnap = hasLocalBlocker && summary !== null ? await loadAgendaState(options.dataDir, agendaId) : null;
				const keys = hasLocalBlocker
					? itemWaitsWithoutLocalWork(stateSnap?.ok ? stateSnap.value : null, localActiveRootKeysSnap).flat()
					: entry.after;
				for (const depKey of keys) {
					const depRef = parseRef(depKey);
					if (depRef !== null) refsToCheck.set(depKey, depRef);
				}
			}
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
					const mergedAfter = mergeAfterKeys(entry.rootKey, entry.after, agendaState.waitingOn);
					surviving.push(
						updateEntry(
							entry,
							{
								after: mergedAfter,
								status: "waiting_external_deps",
								pausedForResource: null,
								pausedForResourceAt: null,
								lastReason: mergedAfter.length > 0 ? `waiting on external deps: ${mergedAfter.join(", ")}` : "waiting on external deps",
							},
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
					const mergedAfter = mergeAfterKeys(entry.rootKey, entry.after, agendaState.waitingOn);
					surviving.push(
						updateEntry(
							entry,
							{
								after: mergedAfter,
								status: "waiting_external_deps",
								pausedForResource: null,
								pausedForResourceAt: null,
								lastReason: mergedAfter.length > 0 ? `waiting on external deps: ${mergedAfter.join(", ")}` : "waiting on external deps",
							},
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

		const claimsByResource = new Map<
			string,
			{
				readonly idx: number;
				readonly entry: PoolEntry;
				readonly spec: ResourceSpec;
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
			for (const spec of parseEntryResources(entry)) {
				if (!occupiesResource(spec, agendaState)) continue;
				const list = claimsByResource.get(spec.name) ?? [];
				list.push({
					idx: i,
					entry,
					spec,
					claimed: agendaState?.transit.heldResources.includes(spec.name) === true,
					enteredAt: resourceEnteredAt(spec, entry, agendaState),
				});
				claimsByResource.set(spec.name, list);
			}
		}

		const pausedIndices = new Set<number>();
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
								pausedForResource: intruder.spec.raw,
								pausedForResourceAt: ts,
								lastReason: `paused for resource ${intruder.spec.raw} (held by ${reservedBy})`,
							},
							ts,
						);
						emit({
							kind: "paused_for_resource",
							rootKey: intruder.entry.rootKey,
							resource: intruder.spec.raw,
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
							pausedForResource: loser.spec.raw,
							pausedForResourceAt: ts,
							lastReason: `paused for resource ${loser.spec.raw} (held by ${winner})`,
						},
						ts,
					);
					emit({
						kind: "paused_for_resource",
						rootKey: loser.entry.rootKey,
						resource: loser.spec.raw,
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
			for (const spec of parseEntryResources(entry)) {
				const holder = { rootKey: entry.rootKey, shared: isSharedUse(spec) };
				if (occupiesResource(spec, agendaState)) {
					addHolder(heldResources, spec.name, holder);
				} else if (entryNeedsResourceNow(spec, entry, agendaState)) {
					addHolder(inFlightResourceGates, spec.name, holder);
				}
			}
		}

		const committedHolder = (spec: ResourceSpec, rootKey: string): string | undefined =>
			conflictingHolder(spec, heldResources.get(spec.name), rootKey) ??
			conflictingHolder(spec, reservationHolders(entries, nextReservations, spec.name), rootKey);

		const effectiveHolder = (spec: ResourceSpec, rootKey: string): string | undefined =>
			committedHolder(spec, rootKey) ?? conflictingHolder(spec, inFlightResourceGates.get(spec.name), rootKey);

		const resumeBlocker = (spec: ResourceSpec, rootKey: string): string | undefined => {
			const nearing = inFlightResourceGates.get(spec.name)?.filter((h) => {
				const ref = parseRef(h.rootKey);
				const state = ref === null ? null : (agendaStates.get(agendaIdForRef(ref)) ?? null);
				return state === null || !hasStepsBeforeAcceptance(state);
			});
			return committedHolder(spec, rootKey) ?? conflictingHolder(spec, nearing, rootKey);
		};

		const dependencyCycles = detectPoolDependencyCycles(entries);
		for (let i = 0; i < entries.length; i += 1) {
			const entry = entries[i]!;
			if (entry.status === "running") continue;
			const cycle = dependencyCycles.get(entry.rootKey);
			if (cycle === undefined) continue;
			const cycleReason = `dependency cycle: ${cycle.join(" -> ")}`;
			const prevEntry = prevEntryByRoot.get(entry.rootKey);
			if ((prevEntry?.lastReason ?? null) !== cycleReason) {
				emit({ kind: "dependency_cycle", rootKey: entry.rootKey, cycle });
			}
			const updated = updateEntry(entry, { lastReason: cycleReason }, ts);
			entries[i] = prevEntry !== undefined && !entryDiffers(prevEntry, updated) ? prevEntry : updated;
		}

		const cycleBreakers = new Set<string>();
		const cyclesSeen = new Set<string>();
		for (const { rootKey } of entries) {
			const cycle = dependencyCycles.get(rootKey);
			if (cycle === undefined || cyclesSeen.has(rootKey)) continue;
			for (const member of cycle) cyclesSeen.add(member);
			const members = entries.filter((e) => cycle.includes(e.rootKey));
			if (members.some((e) => e.status === "running")) continue;
			const breaker = members.find((e) => e.status === "queued" || e.status === "waiting_external_deps");
			if (breaker !== undefined) cycleBreakers.add(breaker.rootKey);
		}

		const localActiveRootKeys = new Set(entries.map((e) => e.rootKey));
		const attendedItemKeys = new Set(
			[...agendaStates.values()].flatMap((s) => (s === null ? [] : Object.keys(s.items).map((key) => key.toLowerCase()))),
		);
		const compareWaiters = compareResourceWaiters(blockedTreeCounts(entries));
		const exclusiveWaiters = new Map<string, string>();
		const usedBefore = new Set([...heldResources.keys(), ...Object.keys(nextReservations)]);
		for (const tierPriority of [true, false]) {
			const pausedCandidates = entries
				.map((entry, idx) => ({ entry, idx }))
				.filter((item) => item.entry.status === "paused_for_resource" && item.entry.priority === tierPriority)
				.sort((a, b) => compareWaiters(a.entry, b.entry));

			for (const { idx } of pausedCandidates) {
				const entry = entries[idx]!;
				const ref = parseRef(entry.rootKey);
				if (ref === null) continue;
				const agendaId = agendaIdForRef(ref);
				if (liveAgendaIds.has(agendaId)) continue;
				const agendaState = agendaStates.get(agendaId) ?? null;
				const specs = parseEntryResources(entry);
				let blocker: { readonly spec: ResourceSpec; readonly holder: string } | null = null;
				for (const spec of specs) {
					if (!entryNeedsResourceNow(spec, entry, agendaState)) continue;
					const joinsLate = isSharedUse(spec) && usedBefore.has(spec.name);
					const holder = resumeBlocker(spec, entry.rootKey) ?? (joinsLate ? exclusiveWaiters.get(spec.name) : undefined);
					if (holder !== undefined) {
						blocker = { spec, holder };
						break;
					}
				}
				if (blocker !== null) {
					if (!isSharedUse(blocker.spec) && !exclusiveWaiters.has(blocker.spec.name)) {
						exclusiveWaiters.set(blocker.spec.name, entry.rootKey);
					}
					entries[idx] = updateEntry(entry, { lastReason: `paused for resource ${blocker.spec.raw} (held by ${blocker.holder})` }, ts);
					continue;
				}
				const slotLimit = slotLimitFor(entry, prevPool.maxParallel);
				if (liveAgendaIds.size >= slotLimit) {
					entries[idx] = updateEntry(entry, { lastReason: `waiting for slot (max-parallel=${slotLimit})` }, ts);
					continue;
				}
				const entryCliLaunch = entry.cliLaunch ?? entry.launch;
				const stateCliLaunch = agendaState !== null ? (agendaState.cliLaunch ?? agendaState.launch) : null;
				const spawnCliLaunch = stateCliLaunch !== null ? mergeAgendaLaunch(stateCliLaunch, entryCliLaunch) : entryCliLaunch;
				const spawnConfigPath =
					spawnCliLaunch.configPath ?? options.configPath ?? entry.launch.configPath ?? agendaState?.launch.configPath ?? undefined;
				const prevResource = entry.pausedForResource ?? specs[0]?.raw ?? "resource";
				try {
					const launched = await options.spawn({
						reference: entry.rootKey,
						dataDir: options.dataDir,
						configPath: spawnConfigPath,
						extraArgs: launchToCliArgs(spawnCliLaunch),
					});
					liveAgendaIds.add(agendaId);
					for (const spec of specs) {
						if (entryNeedsResourceNow(spec, entry, agendaState)) {
							const holder = { rootKey: entry.rootKey, shared: isSharedUse(spec) };
							addHolder(inFlightResourceGates, spec.name, holder);
							const shouldReserve = entry.pausedForResource === spec.raw || isHoldingResource(spec, agendaState);
							if (spec.mode === "whole" || shouldReserve) {
								addHolder(heldResources, spec.name, holder);
							}
							if (spec.mode !== "whole" && shouldReserve) {
								nextReservations = dropReservationsForRoot(nextReservations, entry.rootKey, [spec.name]);
								nextReservations[spec.name] = [...(nextReservations[spec.name] ?? []), { rootKey: entry.rootKey, reservedAt: ts }];
							}
						}
					}
					entries[idx] = updateEntry(
						entry,
						{
							status: "running",
							startedAt: entry.startedAt ?? ts,
							pausedForResource: null,
							pausedForResourceAt: null,
							lastReason: null,
						},
						ts,
					);
					emit({
						kind: "resumed_from_resource",
						rootKey: entry.rootKey,
						resource: prevResource,
						pid: launched.pid,
						logPath: launched.logPath,
					});
				} catch (error) {
					const detail = `resume failed: ${errMsg(error)}`;
					entries[idx] = updateEntry(entry, { lastReason: detail }, ts);
					emit({ kind: "error", rootKey: entry.rootKey, detail });
				}
			}

			const launchCandidates = entries
				.map((entry, idx) => ({ entry, idx }))
				.filter(
					(item) =>
						(item.entry.status === "queued" || item.entry.status === "waiting_external_deps") && item.entry.priority === tierPriority,
				);

			for (const { idx } of launchCandidates) {
				const entry = entries[idx]!;
				const breaksCycle = cycleBreakers.has(entry.rootKey);
				if (dependencyCycles.has(entry.rootKey) && !breaksCycle) continue;
				const after = breaksCycle ? [] : entry.after;
				const ref = parseRef(entry.rootKey);
				if (ref === null) continue;
				const agendaId = agendaIdForRef(ref);
				let agendaState = agendaStates.get(agendaId) ?? null;

				const localWaitingAfter = after.filter((depKey) => localActiveRootKeys.has(depKey));
				const itemWaits = itemWaitsWithoutLocalWork(agendaState, localActiveRootKeys);
				if (localWaitingAfter.length > 0 && itemWaits.length === 0) {
					entries[idx] = updateEntry(entry, { lastReason: `waiting on after: ${localWaitingAfter.join(", ")}` }, ts);
					continue;
				}

				const slotLimit = slotLimitFor(entry, prevPool.maxParallel);
				if (liveAgendaIds.size >= slotLimit) {
					entries[idx] = updateEntry(entry, { lastReason: `waiting for slot (max-parallel=${slotLimit})` }, ts);
					continue;
				}

				let itemReady = false;
				for (const waits of itemWaits) {
					const closed = await Promise.all(
						waits.map(async (key) => {
							const waited = parseRef(key);
							return waited !== null && (await checkClosed(waited)) === true;
						}),
					);
					if (closed.every(Boolean)) {
						itemReady = true;
						break;
					}
				}
				if (!itemReady && localWaitingAfter.length > 0) {
					entries[idx] = updateEntry(entry, { lastReason: `waiting on after: ${localWaitingAfter.join(", ")}` }, ts);
					continue;
				}

				const waitingAfter: string[] = [];
				let afterError = false;
				for (const depKey of localWaitingAfter.length > 0 ? [] : after) {
					const depRef = parseRef(depKey);
					if (depRef === null) continue;
					const closed = await checkClosed(depRef);
					if (closed !== true) {
						if (closed === null) afterError = true;
						waitingAfter.push(depKey);
					}
				}
				const needsLead =
					entry.status === "queued" && !afterError && waitingAfter.some((depKey) => !attendedItemKeys.has(depKey.toLowerCase()));
				const keepsOtherWaits = itemReady && (localWaitingAfter.length > 0 || waitingAfter.length > 0);
				if (waitingAfter.length > 0 && !needsLead && !itemReady) {
					const prefix = afterError ? "waiting on after (check pending)" : "waiting on after";
					entries[idx] = updateEntry(entry, { lastReason: `${prefix}: ${waitingAfter.join(", ")}` }, ts);
					continue;
				}

				const specs = parseEntryResources(entry);
				const blockerOf = agendaState?.transit.stage.kind === "waiting_external_deps" ? resumeBlocker : effectiveHolder;
				let resourceBlocker: { readonly spec: ResourceSpec; readonly holder: string } | null = null;
				for (const spec of specs) {
					if (!entryNeedsResourceNow(spec, entry, agendaState)) continue;
					const holder = blockerOf(spec, entry.rootKey);
					if (holder !== undefined) {
						resourceBlocker = { spec, holder };
						break;
					}
				}
				if (resourceBlocker !== null) {
					entries[idx] = updateEntry(
						entry,
						{ lastReason: `waiting on resource ${resourceBlocker.spec.raw} (held by ${resourceBlocker.holder})` },
						ts,
					);
					continue;
				}

				if (!breaksCycle && agendaState !== null && agendaState.status === "waiting_external_deps") {
					const cleared = await mutateStoppedAgendaState(options.dataDir, ref, (latest) =>
						latest.status !== "waiting_external_deps"
							? null
							: keepsOtherWaits
								? { ...latest, status: "running", pausedAt: null, pausedForResource: null, updatedAt: ts }
								: clearAgendaExternalWait(latest, ts),
					);
					if (cleared === null) {
						entries[idx] = updateEntry(entry, { lastReason: "failed to acquire agenda lock to clear external wait" }, ts);
						continue;
					}
					agendaState = cleared;
					agendaStates.set(agendaId, cleared);
				}

				const entryCliLaunch = entry.cliLaunch ?? entry.launch;
				const stateCliLaunch = agendaState !== null ? (agendaState.cliLaunch ?? agendaState.launch) : null;
				const spawnCliLaunch = stateCliLaunch !== null ? mergeAgendaLaunch(stateCliLaunch, entryCliLaunch) : entryCliLaunch;
				const spawnConfigPath =
					spawnCliLaunch.configPath ?? options.configPath ?? entry.launch.configPath ?? agendaState?.launch.configPath ?? undefined;
				try {
					const launched = await options.spawn({
						reference: entry.rootKey,
						dataDir: options.dataDir,
						configPath: spawnConfigPath,
						extraArgs: launchToCliArgs(spawnCliLaunch),
					});
					liveAgendaIds.add(agendaId);
					for (const spec of specs) {
						if (entryNeedsResourceNow(spec, entry, agendaState)) {
							const holder = { rootKey: entry.rootKey, shared: isSharedUse(spec) };
							addHolder(inFlightResourceGates, spec.name, holder);
							if (spec.mode === "whole" || isHoldingResource(spec, agendaState)) {
								addHolder(heldResources, spec.name, holder);
							}
						}
					}
					entries[idx] = updateEntry(
						entry,
						{
							status: "running",
							startedAt: ts,
							pausedForResource: null,
							pausedForResourceAt: null,
							lastReason: null,
						},
						ts,
					);
					emit({ kind: "started", rootKey: entry.rootKey, pid: launched.pid, logPath: launched.logPath });
				} catch (error) {
					const detail = `spawn failed: ${errMsg(error)}`;
					entries[idx] = updateEntry(entry, { lastReason: detail }, ts);
					emit({ kind: "error", rootKey: entry.rootKey, detail });
				}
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
