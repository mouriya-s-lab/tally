import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Ref, refKey, type TallyGraph } from "../../skills/gh-contract/src/contract/index.ts";
import { initPendingAgenda, newItem, pauseAgenda } from "../src/domain/machine.ts";
import { AGENDA_STATE_VERSION, type AgendaState, EMPTY_LAUNCH, type QueuedChange, type TransitStage } from "../src/domain/types.ts";
import { serveLauncher } from "../src/launcher/server.ts";
import { haltAgenda, preflightQueueAdd } from "../src/runtime/cli.ts";
import {
	enqueuePoolEntry,
	loadPoolState,
	POOL_STATE_VERSION,
	type PoolAction,
	type PoolReconcileOptions,
	type PoolSpawnOptions,
	parsePoolState,
	poolFilePath,
	queueOrderChanges,
	reconcilePool,
	removePoolEntry,
	savePoolState,
	setPoolMaxParallel,
	startPoolScheduler,
} from "../src/runtime/pool.ts";
import {
	type AgendaLock,
	acquireAgendaLock,
	agendaDir,
	agendaIdForRef,
	currentConductorCodeRev,
	loadAgendaState,
	pidFilePath,
	purgeAgenda,
	saveAgendaState,
} from "../src/runtime/store.ts";
import { conversation, noClaim, parked } from "./fixtures.ts";

const root = realpathSync(mkdtempSync("/tmp/tally-conductor-pool-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const CLI = join(import.meta.dir, "../src/runtime/cli.ts");
const STORE = join(import.meta.dir, "../src/runtime/store.ts");

function dir(name: string): string {
	const d = join(root, name);
	mkdirSync(d, { recursive: true });
	return d;
}

function makeRef(num: number, owner = "acme", name = "app"): Ref {
	return { repo: { owner, name }, number: num };
}

function makeState(num: number, overrides: Partial<AgendaState> = {}): AgendaState {
	const r = makeRef(num);
	const base = initPendingAgenda(agendaIdForRef(r), refKey(r), 100, {
		...EMPTY_LAUNCH,
		harness: { kind: "omp", profile: "tally" },
	});
	return { ...base, ...overrides };
}

function withTransit(state: AgendaState, stage: TransitStage, updatedAt: number): AgendaState {
	return {
		...state,
		transit: {
			...state.transit,
			stage,
			updatedAt,
		},
		updatedAt,
	};
}

async function parkOn(dataDir: string, num: number, on: readonly string[]): Promise<void> {
	const queued = await enqueuePoolEntry({ dataDir, reference: `acme/app#${num}` });
	if (!queued.ok) throw new Error(queued.error);
	await saveAgendaState(dataDir, parked(makeState(num), on, 100));
}

async function waitFor(cond: () => Promise<boolean> | boolean, timeoutMs = 4_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await cond()) return;
		await Bun.sleep(25);
	}
	throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

async function runCli(
	args: readonly string[],
	env: Record<string, string> = {},
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
	const proc = Bun.spawn([process.execPath, CLI, ...args], {
		env: { ...process.env, TALLY_QUEUE_PREFLIGHT: "0", ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, stdout, stderr };
}

type FakeDaemonRig = {
	readonly active: Map<string, { readonly lock: AgendaLock; readonly spawnOpts: PoolSpawnOptions }>;
	readonly spawned: string[];
	readonly spawn: PoolReconcileOptions["spawn"];
	completeAndPurge(num: number): Promise<void>;
	markStoppedAndExit(num: number): Promise<void>;
	markPausedAndExit(num: number): Promise<void>;
	cleanup(): Promise<void>;
};

function createFakeDaemonRig(dataDir: string): FakeDaemonRig {
	const active = new Map<string, { readonly lock: AgendaLock; readonly spawnOpts: PoolSpawnOptions }>();
	const spawned: string[] = [];

	const spawn: PoolReconcileOptions["spawn"] = async (opts) => {
		const m = /^([^/]+)\/([^#]+)#(\d+)$/.exec(opts.reference);
		if (m === null) throw new Error(`bad ref ${opts.reference}`);
		const r = makeRef(Number(m[3]), m[1], m[2]);
		const id = agendaIdForRef(r);
		const existing = active.get(opts.reference);
		if (existing !== undefined) {
			return { kind: "existing", pid: process.pid, logPath: existing.lock.info.logPath };
		}
		const lock = await acquireAgendaLock(dataDir, id, opts.reference);
		if (!lock.ok) throw new Error(`lock held for ${opts.reference}`);
		const loaded = await loadAgendaState(dataDir, id);
		const state: AgendaState =
			loaded.ok && loaded.value !== null
				? { ...loaded.value, status: "running", pausedAt: null, updatedAt: Date.now() }
				: initPendingAgenda(id, opts.reference, Date.now());
		await saveAgendaState(dataDir, state);
		active.set(opts.reference, { lock: lock.value, spawnOpts: opts });
		spawned.push(opts.reference);
		return { kind: "started", pid: process.pid, logPath: lock.value.info.logPath };
	};

	const completeAndPurge = async (num: number): Promise<void> => {
		const r = makeRef(num);
		const key = refKey(r);
		const id = agendaIdForRef(r);
		const running = active.get(key);
		if (running !== undefined) {
			await running.lock.release();
			active.delete(key);
		}
		await purgeAgenda(dataDir, id);
	};

	const markStoppedAndExit = async (num: number): Promise<void> => {
		const r = makeRef(num);
		const key = refKey(r);
		const id = agendaIdForRef(r);
		const loaded = await loadAgendaState(dataDir, id);
		if (loaded.ok && loaded.value !== null) {
			await saveAgendaState(dataDir, { ...loaded.value, status: "stopped", activeSeats: {}, updatedAt: Date.now() });
		}
		const running = active.get(key);
		if (running !== undefined) {
			await running.lock.release();
			active.delete(key);
		}
	};

	const markPausedAndExit = async (num: number): Promise<void> => {
		const r = makeRef(num);
		const key = refKey(r);
		const id = agendaIdForRef(r);
		const loaded = await loadAgendaState(dataDir, id);
		if (loaded.ok && loaded.value !== null) {
			await saveAgendaState(dataDir, pauseAgenda(loaded.value, Date.now()));
		}
		const running = active.get(key);
		if (running !== undefined) {
			await running.lock.release();
			active.delete(key);
		}
	};

	const cleanup = async (): Promise<void> => {
		for (const item of active.values()) {
			await item.lock.release().catch(() => {});
		}
		active.clear();
	};

	return { active, spawned, spawn, completeAndPurge, markStoppedAndExit, markPausedAndExit, cleanup };
}

describe("pool state codec and persistence", () => {
	test("round-trips pool.json and rejects malformed or invalid records with offending paths", async () => {
		const dataDir = dir("codec");
		await setPoolMaxParallel({ dataDir, maxParallel: 3, now: () => 10 });
		const added = await enqueuePoolEntry({
			dataDir,
			reference: "acme/app#11",
			after: ["acme/app#10", "acme/app#10"],
			launch: {
				configPath: "/tmp/c.yml",
				harness: { kind: "omp", profile: "tally" },
				promptsDir: "/tmp/prompts",
				workspace: "/tmp/ws",
				repos: { "acme/lib": "/tmp/ws/lib" },
				env: { FOO: "bar" },
			},
			now: () => 20,
		});
		expect(added.ok).toBe(true);
		const reloaded = await loadPoolState(dataDir);
		expect(reloaded.ok).toBe(true);
		if (!reloaded.ok) throw new Error(reloaded.error);
		expect(reloaded.value.version).toBe(POOL_STATE_VERSION);
		expect(reloaded.value.maxParallel).toBe(3);
		expect(reloaded.value.entries).toHaveLength(1);
		expect(reloaded.value.entries[0]?.after).toEqual(["acme/app#10"]);
		expect(reloaded.value.entries[0]?.launch.env).toEqual({ FOO: "bar" });

		expect(parsePoolState({ version: 99, maxParallel: 2, entries: [], updatedAt: 1 }).ok).toBe(false);
		expect(parsePoolState({ version: 1, maxParallel: -1, entries: [], updatedAt: 1 })).toEqual({
			ok: false,
			error: "pool.maxParallel: expected non-negative integer",
		});
		const dup = parsePoolState({
			version: 1,
			maxParallel: 2,
			entries: [reloaded.value.entries[0], reloaded.value.entries[0]],
			updatedAt: 1,
		});
		expect(dup.ok).toBe(false);
		if (!dup.ok) expect(dup.error).toContain("pool.entries[1].rootKey");

		const badChange = parsePoolState({
			version: 1,
			maxParallel: 2,
			entries: [
				{
					...reloaded.value.entries[0],
					changes: [{ kind: "wait", issue: "not-a-ref", on: "acme/app#10" }],
				},
			],
			updatedAt: 1,
		});
		expect(badChange.ok).toBe(false);
		if (!badChange.ok) expect(badChange.error).toContain("pool.entries[0].changes[0].issue");

		const selfDep = parsePoolState({
			version: 1,
			maxParallel: 2,
			entries: [{ ...reloaded.value.entries[0], after: ["acme/app#11"] }],
			updatedAt: 1,
		});
		expect(selfDep.ok).toBe(false);
		if (!selfDep.ok) expect(selfDep.error).toContain("pool.entries[0].after[0]");

		writeFileSync(poolFilePath(dataDir), "{broken json");
		const corrupt = await loadPoolState(dataDir);
		expect(corrupt.ok).toBe(false);
	});

	test("a QueuedChange survives a write and read of pool.json", async () => {
		const dataDir = dir("queued-change-roundtrip");
		const added = await enqueuePoolEntry({ dataDir, reference: "acme/app#1", now: () => 10 });
		expect(added.ok).toBe(true);
		const waitChange: QueuedChange = {
			kind: "wait",
			issue: "acme/app#1",
			on: "acme/app#9",
			root: "acme/app#9",
			by: "acme/app#1",
			note: "hold until upstream closes",
			at: 20,
		};
		const dropChange: QueuedChange = { kind: "drop", issue: "acme/app#1", on: "acme/app#8" };
		const queued = await queueOrderChanges(dataDir, new Map([["acme/app#1", [waitChange, dropChange]]]), 30);
		expect(queued.ok).toBe(true);
		const reloaded = await loadPoolState(dataDir);
		expect(reloaded.ok).toBe(true);
		if (!reloaded.ok) throw new Error(reloaded.error);
		expect(reloaded.value.entries[0]?.changes).toEqual([waitChange, dropChange]);
	});
});

describe("pool scheduling semantics", () => {
	test("dynamic max-parallel grow/shrink and backfill on completion, stop, pause, and closed root", async () => {
		const dataDir = dir("parallel-backfill");
		const rig = createFakeDaemonRig(dataDir);
		const closedIssues = new Set<string>(["acme/app#5"]);
		const isIssueClosed = async (r: Ref): Promise<boolean> => closedIssues.has(refKey(r));

		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 1 });
			for (const n of [1, 2, 3, 4, 5]) {
				await enqueuePoolEntry({ dataDir, reference: `acme/app#${n}` });
			}

			const released: string[] = [];
			const clearClosedClaim = async (r: Ref): Promise<void> => {
				released.push(refKey(r));
			};
			const r1 = await reconcilePool({ clearClosedClaim, dataDir, spawn: rig.spawn, isIssueClosed });
			expect(r1.ok).toBe(true);
			if (!r1.ok) throw new Error(r1.error);
			expect(rig.spawned).toEqual(["acme/app#1"]);
			expect(released).toEqual(["acme/app#5"]);
			expect(r1.value.activeCount).toBe(1);
			expect(r1.value.state.entries.map((e) => e.rootKey)).toEqual(["acme/app#1", "acme/app#2", "acme/app#3", "acme/app#4"]);
			expect(r1.value.actions.some((a) => a.kind === "removed" && a.rootKey === "acme/app#5" && a.reason === "issue_closed")).toBe(true);

			await setPoolMaxParallel({ dataDir, maxParallel: 3 });
			const r2 = await reconcilePool({ clearClosedClaim: noClaim, dataDir, spawn: rig.spawn, isIssueClosed });
			expect(r2.ok).toBe(true);
			if (!r2.ok) throw new Error(r2.error);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2", "acme/app#3"]);
			expect(r2.value.activeCount).toBe(3);

			await setPoolMaxParallel({ dataDir, maxParallel: 1 });
			await rig.completeAndPurge(1);
			const r3 = await reconcilePool({ clearClosedClaim: noClaim, dataDir, spawn: rig.spawn, isIssueClosed });
			expect(r3.ok).toBe(true);
			if (!r3.ok) throw new Error(r3.error);
			expect(r3.value.state.entries.map((e) => e.rootKey)).toEqual(["acme/app#2", "acme/app#3", "acme/app#4"]);
			expect(r3.value.actions.some((a) => a.kind === "removed" && a.rootKey === "acme/app#1" && a.reason === "completed_and_purged")).toBe(
				true,
			);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2", "acme/app#3"]);
			expect(r3.value.activeCount).toBe(2);

			await rig.markStoppedAndExit(2);
			const r4 = await reconcilePool({ clearClosedClaim: noClaim, dataDir, spawn: rig.spawn, isIssueClosed });
			expect(r4.ok).toBe(true);
			if (!r4.ok) throw new Error(r4.error);
			expect(r4.value.state.entries.find((e) => e.rootKey === "acme/app#2")?.status).toBe("stopped");
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2", "acme/app#3"]);

			await rig.markPausedAndExit(3);
			const r5 = await reconcilePool({ clearClosedClaim: noClaim, dataDir, spawn: rig.spawn, isIssueClosed });
			expect(r5.ok).toBe(true);
			if (!r5.ok) throw new Error(r5.error);
			expect(r5.value.state.entries.find((e) => e.rootKey === "acme/app#3")?.status).toBe("paused");
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2", "acme/app#3", "acme/app#4"]);
			expect(r5.value.activeCount).toBe(1);
		} finally {
			await rig.cleanup();
		}
	});

	test("parked trees stay out until their prerequisites close while independent trees fill the slots", async () => {
		const dataDir = dir("after-gate");
		const rig = createFakeDaemonRig(dataDir);
		const closedIssues = new Set<string>();
		const isIssueClosed = async (r: Ref): Promise<boolean> => closedIssues.has(refKey(r));

		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 2 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1" });
			await parkOn(dataDir, 2, ["acme/app#1"]);
			await enqueuePoolEntry({ dataDir, reference: "acme/app#3" });
			await parkOn(dataDir, 4, ["acme/app#1", "acme/app#3"]);

			const r1 = await reconcilePool({ clearClosedClaim: noClaim, dataDir, spawn: rig.spawn, isIssueClosed });
			expect(r1.ok).toBe(true);
			if (!r1.ok) throw new Error(r1.error);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#3"]);
			expect(r1.value.state.entries.find((e) => e.rootKey === "acme/app#2")?.lastReason).toContain("acme/app#1");

			await rig.completeAndPurge(1);
			closedIssues.add("acme/app#1");
			const r2 = await reconcilePool({ clearClosedClaim: noClaim, dataDir, spawn: rig.spawn, isIssueClosed });
			expect(r2.ok).toBe(true);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#3", "acme/app#2"]);

			await rig.completeAndPurge(3);
			closedIssues.add("acme/app#3");
			const r3 = await reconcilePool({ clearClosedClaim: noClaim, dataDir, spawn: rig.spawn, isIssueClosed });
			expect(r3.ok).toBe(true);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#3", "acme/app#2", "acme/app#4"]);
		} finally {
			await rig.cleanup();
		}
	});

	test("queued trees start by enqueuedAt and then rootKey within maxParallel", async () => {
		const dataDir = dir("start-order");
		const rig = createFakeDaemonRig(dataDir);
		const isIssueClosed = async (): Promise<boolean> => false;
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 2, now: () => 1 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1", now: () => 40 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#3", now: () => 20 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#2", now: () => 20 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#4", now: () => 10 });

			const first = await reconcilePool({ clearClosedClaim: noClaim, dataDir, spawn: rig.spawn, isIssueClosed });
			expect(first.ok).toBe(true);
			expect(rig.spawned).toEqual(["acme/app#4", "acme/app#2"]);

			await rig.completeAndPurge(4);
			const second = await reconcilePool({ clearClosedClaim: noClaim, dataDir, spawn: rig.spawn, isIssueClosed });
			expect(second.ok).toBe(true);
			expect(rig.spawned).toEqual(["acme/app#4", "acme/app#2", "acme/app#3"]);

			await rig.completeAndPurge(2);
			const third = await reconcilePool({ clearClosedClaim: noClaim, dataDir, spawn: rig.spawn, isIssueClosed });
			expect(third.ok).toBe(true);
			expect(rig.spawned).toEqual(["acme/app#4", "acme/app#2", "acme/app#3", "acme/app#1"]);
		} finally {
			await rig.cleanup();
		}
	});
});

describe("event-driven launcher scheduler and restart recovery", () => {
	test("real subprocess daemon exit triggers sub-second backfill and persists across launcher restart", async () => {
		const dataDir = dir("e2e-launcher-backfill");
		const workerScript = join(dataDir, "mock-daemon.ts");
		writeFileSync(
			workerScript,
			`import { readFileSync } from "node:fs";
import { acquireAgendaLock, agendaIdForRef, purgeAgenda, saveAgendaState } from ${JSON.stringify(STORE)};
import { initPendingAgenda } from ${JSON.stringify(join(import.meta.dir, "../src/domain/machine.ts"))};
const refStr = process.argv[2]!;
const dataDir = process.argv[3]!;
const signalFile = process.argv[4]!;
const m = /^([^/]+)\\/([^#]+)#(\\d+)$/.exec(refStr)!;
const id = agendaIdForRef({ repo: { owner: m[1]!, name: m[2]! }, number: Number(m[3]!) });
const lock = await acquireAgendaLock(dataDir, id, refStr);
if (!lock.ok) process.exit(2);
await saveAgendaState(dataDir, initPendingAgenda(id, refStr, Date.now()));
for (;;) {
	const cmd = (() => { try { return readFileSync(signalFile, "utf8").trim(); } catch { return ""; } })();
	if (cmd === "complete") {
		await purgeAgenda(dataDir, id);
		await lock.value.release();
		process.exit(0);
	}
	if (cmd === "stop") {
		await saveAgendaState(dataDir, { ...initPendingAgenda(id, refStr, Date.now()), status: "stopped" });
		await lock.value.release();
		process.exit(1);
	}
	await Bun.sleep(20);
}
`,
		);

		const children: Bun.Subprocess[] = [];
		const startedAt = new Map<string, number>();
		const spawnReal: PoolReconcileOptions["spawn"] = async (opts) => {
			const sigFile = join(dataDir, `sig-${opts.reference.replace(/[^a-z0-9]/gi, "_")}`);
			const child = Bun.spawn([process.execPath, workerScript, opts.reference, dataDir, sigFile], {
				env: process.env,
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			});
			children.push(child);
			const m = /^([^/]+)\/([^#]+)#(\d+)$/.exec(opts.reference)!;
			const id = agendaIdForRef({ repo: { owner: m[1]!, name: m[2]! }, number: Number(m[3]!) });
			await waitFor(async () => {
				const st = await loadAgendaState(dataDir, id);
				return st.ok && st.value !== null;
			}, 3_000);
			startedAt.set(opts.reference, Date.now());
			return { kind: "started", pid: child.pid, logPath: join(dataDir, "mock.log") };
		};

		await setPoolMaxParallel({ dataDir, maxParallel: 1 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#1" });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#2" });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#3" });

		const server1 = await serveLauncher({
			port: 0,
			dataDir,
			log: () => {},
			pool: {
				spawn: spawnReal,
				isIssueClosed: async () => false,
				pidWatchIntervalMs: 50,
				debounceMs: 25,
				fallbackIntervalMs: 60_000,
			},
		});

		try {
			await waitFor(() => startedAt.has("acme/app#1"), 3_000);
			const completedAt = Date.now();
			writeFileSync(join(dataDir, "sig-acme_app_1"), "complete");

			await waitFor(() => startedAt.has("acme/app#2"), 3_000);
			const backfillLatencyMs = (startedAt.get("acme/app#2") ?? 0) - completedAt;
			expect(backfillLatencyMs).toBeLessThan(2_000);

			await waitFor(async () => {
				const st = await loadPoolState(dataDir);
				return st.ok && st.value.entries.every((e) => e.rootKey !== "acme/app#1");
			}, 3_000);
			const loadedMid = await loadPoolState(dataDir);
			expect(loadedMid.ok).toBe(true);
			if (loadedMid.ok) {
				expect(loadedMid.value.entries.map((e) => e.rootKey)).toEqual(["acme/app#2", "acme/app#3"]);
			}
		} finally {
			await server1.close();
		}

		const server2 = await serveLauncher({
			port: 0,
			dataDir,
			log: () => {},
			pool: {
				spawn: spawnReal,
				isIssueClosed: async () => false,
				pidWatchIntervalMs: 50,
				debounceMs: 25,
				fallbackIntervalMs: 60_000,
			},
		});

		try {
			const stoppedAt = Date.now();
			writeFileSync(join(dataDir, "sig-acme_app_2"), "stop");
			await waitFor(() => startedAt.has("acme/app#3"), 3_000);
			expect((startedAt.get("acme/app#3") ?? 0) - stoppedAt).toBeLessThan(2_000);

			await waitFor(async () => {
				const st = await loadPoolState(dataDir);
				return st.ok && st.value.entries.find((e) => e.rootKey === "acme/app#3")?.status === "running";
			}, 3_000);
			const loadedFinal = await loadPoolState(dataDir);
			expect(loadedFinal.ok).toBe(true);
			if (loadedFinal.ok) {
				expect(loadedFinal.value.entries.find((e) => e.rootKey === "acme/app#2")?.status).toBe("stopped");
				expect(loadedFinal.value.entries.find((e) => e.rootKey === "acme/app#3")?.status).toBe("running");
			}
			writeFileSync(join(dataDir, "sig-acme_app_3"), "complete");
			await waitFor(async () => {
				const st = await loadPoolState(dataDir);
				return st.ok && st.value.entries.every((e) => e.rootKey !== "acme/app#3");
			}, 3_000);
		} finally {
			await server2.close();
			for (const child of children) {
				try {
					child.kill("SIGKILL");
				} catch {}
			}
		}
	});

	test("CLI queue add/ls/rm/parallel/tick coordinates with launcher, isolates dataDir, and preserves existing CLI commands", async () => {
		const dataDir = dir("cli-e2e");
		const rig = createFakeDaemonRig(dataDir);
		const actions: PoolAction[] = [];

		const server = await serveLauncher({
			port: 0,
			dataDir,
			log: (entry) => {
				if (entry.source === "pool" && typeof entry.kind === "string") {
					actions.push(entry as unknown as PoolAction);
				}
			},
			pool: {
				spawn: rig.spawn,
				isIssueClosed: async () => false,
				pidWatchIntervalMs: 100,
				debounceMs: 30,
				fallbackIntervalMs: 60_000,
			},
		});

		const configPath = join(dataDir, "conductor.yml");
		writeFileSync(configPath, `dataDir: ${JSON.stringify(dataDir)}\nlauncher:\n  linkPort: ${server.port}\n`);

		try {
			const noHeader = await fetch(`http://127.0.0.1:${server.port}/pool/tick`, { method: "POST" });
			expect(noHeader.status).toBe(400);
			const wrongDir = await fetch(`http://127.0.0.1:${server.port}/pool/tick`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-tally-cli": "1" },
				body: JSON.stringify({ dataDir: "/tmp/some-other-dir" }),
			});
			expect(wrongDir.status).toBe(409);

			const par = await runCli(["queue", "parallel", "1", "--config", configPath, "--json"]);
			expect(par.code).toBe(0);
			expect(JSON.parse(par.stdout).maxParallel).toBe(1);

			const add1 = await runCli([
				"queue",
				"add",
				"acme/app#1",
				"--harness",
				"omp:tally",
				"--workspace",
				"/tmp/ws-test",
				"--env",
				"TEST_FLAG=yes",
				"--config",
				configPath,
				"--json",
			]);
			expect(add1.code).toBe(0);
			const add1Json = JSON.parse(add1.stdout);
			expect(add1Json.launcherNotified).toBe(true);
			expect(add1Json.entry.rootKey).toBe("acme/app#1");
			expect(add1Json.entry.status).toBe("running");
			expect(add1Json.entry.launch.env).toEqual({ TEST_FLAG: "yes" });

			const add2 = await runCli(["queue", "add", "acme/app#2", "--after", "acme/app#1", "--config", configPath, "--json"]);
			expect(add2.code).toBe(0);
			const add2Json = JSON.parse(add2.stdout);
			expect(add2Json.entry.after).toEqual(["acme/app#1"]);
			expect(add2Json.entry.status).toBe("queued");

			const ls = await runCli(["queue", "ls", "--config", configPath, "--json"]);
			expect(ls.code).toBe(0);
			const lsJson = JSON.parse(ls.stdout);
			expect(lsJson.maxParallel).toBe(1);
			expect(lsJson.entries).toHaveLength(2);

			const lsText = await runCli(["queue", "ls", "--config", configPath]);
			expect(lsText.code).toBe(0);
			expect(lsText.stdout).toContain("acme/app#1");
			expect(lsText.stdout).toContain("acme/app#2");

			const tick = await runCli(["queue", "tick", "--config", configPath, "--json"]);
			expect(tick.code).toBe(0);
			const tickJson = JSON.parse(tick.stdout);
			expect(tickJson.via).toBe("launcher");
			expect(tickJson.activeCount).toBe(1);

			const rm2 = await runCli(["queue", "rm", "acme/app#2", "--config", configPath, "--json"]);
			expect(rm2.code).toBe(0);
			expect(JSON.parse(rm2.stdout).removed).toBe(true);

			const rmMissing = await runCli(["queue", "rm", "acme/app#999", "--config", configPath, "--json"]);
			expect(rmMissing.code).toBe(1);
			expect(JSON.parse(rmMissing.stdout).removed).toBe(false);

			const badSelf = await runCli(["queue", "add", "acme/app#7", "--after", "acme/app#7", "--config", configPath]);
			expect(badSelf.code).toBe(2);

			const existingLs = await runCli(["ls", "--config", configPath, "--json"]);
			expect(existingLs.code).toBe(0);
			const existingAgendas = JSON.parse(existingLs.stdout) as { readonly rootKey: string }[];
			expect(existingAgendas.some((a) => a.rootKey === "acme/app#1")).toBe(true);

			const persisted = await loadAgendaState(dataDir, agendaIdForRef(makeRef(1)));
			expect(persisted.ok).toBe(true);
			if (persisted.ok) expect(persisted.value?.version).toBe(AGENDA_STATE_VERSION);

			const statusRes = await fetch(`http://127.0.0.1:${server.port}/pool/status?dataDir=${encodeURIComponent(dataDir)}`, {
				headers: { "x-tally-cli": "1" },
			});
			expect(statusRes.status).toBe(200);
			const statusBody = (await statusRes.json()) as { readonly ok: boolean; readonly state: { readonly entries: unknown[] } };
			expect(statusBody.ok).toBe(true);
			expect(statusBody.state.entries).toHaveLength(1);
		} finally {
			await server.close();
			await rig.cleanup();
		}

		const offlineDir = dir("cli-offline");
		const offlineCfg = join(offlineDir, "conductor.yml");
		writeFileSync(offlineCfg, `dataDir: ${JSON.stringify(offlineDir)}\nlauncher:\n  linkPort: 1\n`);
		expect((await runCli(["queue", "parallel", "0", "--config", offlineCfg, "--json"])).code).toBe(0);
		expect((await runCli(["queue", "add", "acme/app#42", "--config", offlineCfg, "--json"])).code).toBe(0);
		await savePoolState(offlineDir, {
			version: POOL_STATE_VERSION,
			maxParallel: 0,
			entries: [],
			updatedAt: 1,
		});
		const offlineTick = await runCli(["queue", "tick", "--config", offlineCfg, "--json"]);
		expect(offlineTick.code).toBe(0);
		expect(JSON.parse(offlineTick.stdout).via).toBe("local");

		const removedOffline = await removePoolEntry({ dataDir: offlineDir, reference: "acme/app#42" });
		expect(removedOffline.ok).toBe(true);
	}, 60_000);

	test("ls tells a tree that waits for a slot from one whose daemon died", async () => {
		const dataDir = dir("ls-queued");
		const configPath = join(dataDir, "conductor.yml");
		writeFileSync(configPath, `dataDir: ${JSON.stringify(dataDir)}\n`);
		for (const n of [1, 2]) await saveAgendaState(dataDir, makeState(n, { status: "running" }));
		await enqueuePoolEntry({ dataDir, reference: "acme/app#1" });
		const { code, stdout } = await runCli(["ls", "--config", configPath]);
		expect(code).toBe(0);
		expect(stdout).toContain("acme/app#1\tstatus=queued\t");
		expect(stdout).toContain("acme/app#2\tstatus=running(dead)\t");
	}, 60_000);

	test("reconcilePool prefetches isIssueClosed outside pool.lock so concurrent enqueuePoolEntry never blocks", async () => {
		const dataDir = dir("prefetch-lock-free");
		const rig = createFakeDaemonRig(dataDir);
		await setPoolMaxParallel({ dataDir, maxParallel: 2 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#1", after: ["acme/app#99"], now: () => 10 });

		let releaseCheck!: () => void;
		let checkStarted!: () => void;
		const startedPromise = new Promise<void>((resolve) => {
			checkStarted = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			releaseCheck = resolve;
		});

		const reconcilePromise = reconcilePool({
			clearClosedClaim: noClaim,
			dataDir,
			spawn: rig.spawn,
			isIssueClosed: async () => {
				checkStarted();
				await gate;
				return false;
			},
		});

		await startedPromise;
		const enqueueResult = await Promise.race([
			enqueuePoolEntry({ dataDir, reference: "acme/app#2", now: () => 20 }),
			new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 1_000)),
		]);
		expect(enqueueResult).not.toBe("timed_out");
		if (enqueueResult !== "timed_out") {
			expect(enqueueResult.ok).toBe(true);
		}

		releaseCheck();
		const reconciled = await reconcilePromise;
		expect(reconciled.ok).toBe(true);
		await rig.cleanup();
	});

	test("a prerequisite that is a tree of this pool is never read from GitHub while that tree is in the pool", async () => {
		const dataDir = dir("local-after-zero-gh");
		const rig = createFakeDaemonRig(dataDir);
		const checked: string[] = [];
		const isIssueClosed = async (r: Ref): Promise<boolean> => {
			checked.push(refKey(r));
			return false;
		};

		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 1 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#10" });
			await reconcilePool({ clearClosedClaim: noClaim, dataDir, spawn: rig.spawn, isIssueClosed, checkClosedRoots: false });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1" });
			await parkOn(dataDir, 2, ["acme/app#1"]);

			const rQueued = await reconcilePool({ clearClosedClaim: noClaim, dataDir, spawn: rig.spawn, isIssueClosed, checkClosedRoots: false });
			expect(rQueued.ok).toBe(true);
			if (!rQueued.ok) throw new Error(rQueued.error);
			expect(rQueued.value.state.entries.find((e) => e.rootKey === "acme/app#1")?.status).toBe("queued");
			expect(rQueued.value.state.entries.find((e) => e.rootKey === "acme/app#2")?.lastReason).toBe("waiting on: acme/app#1");
			expect(checked).toEqual([]);

			await rig.completeAndPurge(10);
			const rRunning = await reconcilePool({
				clearClosedClaim: noClaim,
				dataDir,
				spawn: rig.spawn,
				isIssueClosed,
				checkClosedRoots: false,
			});
			expect(rRunning.ok).toBe(true);
			if (!rRunning.ok) throw new Error(rRunning.error);
			expect(rRunning.value.state.entries.find((e) => e.rootKey === "acme/app#1")?.status).toBe("running");
			expect(rRunning.value.state.entries.find((e) => e.rootKey === "acme/app#2")?.lastReason).toBe("waiting on: acme/app#1");
			expect(checked).toEqual([]);

			const rRunningWithRootCheck = await reconcilePool({
				clearClosedClaim: noClaim,
				dataDir,
				spawn: rig.spawn,
				isIssueClosed,
				checkClosedRoots: true,
			});
			expect(rRunningWithRootCheck.ok).toBe(true);
			expect(checked).not.toContain("acme/app#1");

			checked.length = 0;
			await rig.markStoppedAndExit(1);
			const rBlocked = await reconcilePool({
				clearClosedClaim: noClaim,
				dataDir,
				spawn: rig.spawn,
				isIssueClosed,
				checkClosedRoots: false,
			});
			expect(rBlocked.ok).toBe(true);
			if (!rBlocked.ok) throw new Error(rBlocked.error);
			expect(rBlocked.value.state.entries.find((e) => e.rootKey === "acme/app#1")?.status).toBe("stopped");
			expect(rBlocked.value.state.entries.find((e) => e.rootKey === "acme/app#2")?.lastReason).toBe("waiting on: acme/app#1");
			expect(checked).toEqual(["acme/app#1"]);

			checked.length = 0;
			const rBlockedSteady = await reconcilePool({
				clearClosedClaim: noClaim,
				dataDir,
				spawn: rig.spawn,
				isIssueClosed,
				checkClosedRoots: false,
			});
			expect(rBlockedSteady.ok).toBe(true);
			expect(checked).toEqual([]);
		} finally {
			await rig.cleanup();
		}
	});

	test("a queued dim harness with a model survives pool.json and reaches the spawned daemon's arguments", async () => {
		const dataDir = dir("dim-harness");
		const harness = { kind: "dim" as const, model: "anthropic/claude-sonnet-5-6", effort: "low" };
		await enqueuePoolEntry({ dataDir, reference: "acme/app#70", launch: { ...EMPTY_LAUNCH, harness } });
		const loaded = await loadPoolState(dataDir);
		expect(loaded.ok && loaded.value.entries[0]?.launch.harness).toEqual(harness);
		const spawned: (readonly string[] | undefined)[] = [];
		await reconcilePool({
			clearClosedClaim: noClaim,
			dataDir,
			isIssueClosed: async () => false,
			spawn: async (opts) => {
				spawned.push(opts.extraArgs);
				return { kind: "started", pid: process.pid, logPath: "/tmp/log" };
			},
		});
		expect(spawned).toHaveLength(1);
		expect(spawned[0]?.[0]).toBe("--harness");
		expect(JSON.parse(spawned[0]?.[1] ?? "null")).toEqual(harness);
	});

	test("local dep makes 0 isIssueClosed calls while active/stopped/queued and exactly 1 confirmation check when purged", async () => {
		const dataDir = dir("local-after-purge-confirm");
		const rig = createFakeDaemonRig(dataDir);
		const closedIssues = new Set<string>();
		const checked: string[] = [];
		const isIssueClosed = async (r: Ref): Promise<boolean> => {
			const key = refKey(r);
			checked.push(key);
			return closedIssues.has(key);
		};

		await setPoolMaxParallel({ dataDir, maxParallel: 2 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#1" });
		await parkOn(dataDir, 2, ["acme/app#1"]);

		let clock = 10_000;
		const scheduler = startPoolScheduler({
			clearClosedClaim: noClaim,
			dataDir,
			spawn: rig.spawn,
			isIssueClosed,
			now: () => clock,
			fallbackIntervalMs: 30_000,
			pidWatchIntervalMs: 25,
			debounceMs: 10,
			externalAfterCheckIntervalMs: 300_000,
		});

		try {
			await waitFor(() => rig.spawned.includes("acme/app#1"), 3_000);
			await scheduler.trigger();
			checked.length = 0;

			await scheduler.trigger();
			expect(checked).toEqual([]);
			expect(rig.spawned).toEqual(["acme/app#1"]);

			closedIssues.add("acme/app#1");
			clock += 60_000;
			await rig.completeAndPurge(1);

			await waitFor(() => rig.spawned.includes("acme/app#2"), 3_000);
			await scheduler.trigger();
			const stateAfter = await loadPoolState(dataDir);
			expect(stateAfter.ok).toBe(true);
			if (stateAfter.ok) {
				expect(stateAfter.value.entries.map((e) => e.rootKey)).toEqual(["acme/app#2"]);
			}
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2"]);
			expect(checked).toEqual(["acme/app#1"]);
		} finally {
			await scheduler.close();
			await rig.cleanup();
		}
	});

	test("startPoolScheduler makes 0 steady-state isIssueClosed calls across multiple fallback cycles after startup", async () => {
		const dataDir = dir("scheduler-zero-steady-state");
		const rig = createFakeDaemonRig(dataDir);
		const checked: string[] = [];
		const isIssueClosed = async (r: Ref): Promise<boolean> => {
			checked.push(refKey(r));
			return false;
		};

		await setPoolMaxParallel({ dataDir, maxParallel: 2 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#1" });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#2" });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#3", after: ["acme/app#1", "ext/repo#77"] });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#4", after: ["acme/app#2", "ext/repo#88"] });

		await saveAgendaState(dataDir, { ...makeState(2), status: "stopped" });

		const scheduler = startPoolScheduler({
			clearClosedClaim: noClaim,
			dataDir,
			spawn: rig.spawn,
			isIssueClosed,
			fallbackIntervalMs: 25,
			pidWatchIntervalMs: 25,
			debounceMs: 10,
			rootClosedCheckIntervalMs: 10,
		});

		try {
			await waitFor(async () => {
				const st = await loadPoolState(dataDir);
				return (
					st.ok &&
					st.value.entries.find((e) => e.rootKey === "acme/app#1")?.status === "running" &&
					st.value.entries.find((e) => e.rootKey === "acme/app#2")?.status === "stopped"
				);
			}, 3_000);
			await scheduler.trigger();
			expect(checked).not.toContain("ext/repo#77");
			expect(checked).not.toContain("ext/repo#88");

			checked.length = 0;
			await Bun.sleep(150);
			scheduler.notifyChange();
			await Bun.sleep(40);
			await scheduler.trigger();
			expect(checked).toEqual([]);
		} finally {
			await scheduler.close();
			await rig.cleanup();
		}
	});

	test("explicit trigger({ forceRootClosedCheck: true }) checks closed roots and bypasses externalAfterCheckIntervalMs cache", async () => {
		const dataDir = dir("scheduler-force-root-check");
		const rig = createFakeDaemonRig(dataDir);
		const closedIssues = new Set<string>();
		const checked: string[] = [];
		const isIssueClosed = async (r: Ref): Promise<boolean> => {
			const key = refKey(r);
			checked.push(key);
			return closedIssues.has(key);
		};

		await setPoolMaxParallel({ dataDir, maxParallel: 2 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#1", after: ["ext/repo#55"] });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#2" });
		await saveAgendaState(dataDir, parked(makeState(1), ["ext/repo#55"], 200));
		await saveAgendaState(dataDir, { ...makeState(2), status: "stopped" });

		let clock = 1_000;
		const scheduler = startPoolScheduler({
			clearClosedClaim: noClaim,
			dataDir,
			spawn: rig.spawn,
			isIssueClosed,
			now: () => clock,
			fallbackIntervalMs: 25,
			pidWatchIntervalMs: 25,
			debounceMs: 10,
			externalAfterCheckIntervalMs: 300_000,
		});

		try {
			await waitFor(async () => {
				const st = await loadPoolState(dataDir);
				return (
					st.ok &&
					st.value.entries.find((e) => e.rootKey === "acme/app#2")?.status === "stopped" &&
					st.value.entries.find((e) => e.rootKey === "acme/app#1")?.lastReason?.includes("ext/repo#55") === true
				);
			}, 3_000);
			await scheduler.trigger();
			expect(checked).toContain("acme/app#1");
			expect(checked).toContain("acme/app#2");
			expect(checked).toContain("ext/repo#55");

			checked.length = 0;
			clock += 60_000;
			await Bun.sleep(100);
			await scheduler.trigger();
			expect(checked).toEqual([]);

			clock += 300_000;
			await scheduler.trigger();
			expect(checked).toEqual(["ext/repo#55"]);

			checked.length = 0;
			closedIssues.add("acme/app#2");
			closedIssues.add("ext/repo#55");
			const forced = await scheduler.trigger({ forceRootClosedCheck: true });
			expect(forced).not.toBeNull();
			expect(checked).toContain("acme/app#2");
			expect(checked).toContain("ext/repo#55");
			expect(forced?.actions.some((a) => a.kind === "removed" && a.rootKey === "acme/app#2" && a.reason === "issue_closed")).toBe(true);
			expect(rig.spawned).toEqual(["acme/app#1"]);
		} finally {
			await scheduler.close();
			await rig.cleanup();
		}
	});

	test("a tree parked on two prerequisites starts again only after both closed, and its own record of the waits is left to its daemon", async () => {
		const dataDir = dir("waiting-external-deps-sync");
		const rig = createFakeDaemonRig(dataDir);
		const closedIssues = new Set<string>();
		const tick = async (at: number) => {
			const result = await reconcilePool({
				clearClosedClaim: noClaim,
				dataDir,
				spawn: rig.spawn,
				isIssueClosed: async (r) => closedIssues.has(refKey(r)),
				now: () => at,
			});
			if (!result.ok) throw new Error(result.error);
			return result.value.state.entries.find((e) => e.rootKey === "acme/app#10");
		};

		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 2 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#10" });
			const base = makeState(10, {
				items: {
					"acme/app#11": {
						...newItem("acme/app#11", 100),
						stage: { kind: "merged_to_transit", mergeCommit: "abc1234", prNumber: 55 },
					},
					"acme/app#12": { ...newItem("acme/app#12", 100), conversations: { deliver: conversation("sess-12") } },
				},
			});
			const waiting = parked(base, ["ext/repo#1", "ext/repo#2"], 200);
			await saveAgendaState(dataDir, waiting);
			const saved = await loadAgendaState(dataDir, agendaIdForRef(makeRef(10)));
			if (!saved.ok || saved.value === null) throw new Error("missing state");

			expect((await tick(500))?.status).toBe("waiting_external_deps");
			closedIssues.add("ext/repo#1");
			expect((await tick(600))?.status).toBe("waiting_external_deps");
			expect(rig.spawned).toEqual([]);

			closedIssues.add("ext/repo#2");
			expect((await tick(700))?.status).toBe("running");
			expect(rig.spawned).toEqual(["acme/app#10"]);
			const after = await loadAgendaState(dataDir, agendaIdForRef(makeRef(10)));
			if (!after.ok || after.value === null) throw new Error("missing state");
			expect(after.value.order).toEqual(saved.value.order);
			expect(after.value.items).toEqual(saved.value.items);
		} finally {
			await rig.cleanup();
		}
	});

	test("a prerequisite queued for a stopped tree restarts it so that its lead can decide where to wait", async () => {
		const dataDir = dir("enqueue-blocked-after");
		await saveAgendaState(dataDir, { ...makeState(5), status: "stopped" });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#5", now: () => 100 });
		const updated = await enqueuePoolEntry({ dataDir, reference: "acme/app#5", after: ["ext/repo#77"], now: () => 200 });
		if (!updated.ok) throw new Error(updated.error);
		expect(updated.value.entry).toMatchObject({ status: "queued", after: ["ext/repo#77"] });
	});

	test("default startPoolScheduler does zero steady-state GitHub polling and invalidates cache on local removal and notifyIssueClosed", async () => {
		const dataDir = dir("scheduler-zero-polling-events");
		const rig = createFakeDaemonRig(dataDir);
		const closedIssues = new Set<string>();
		const checked: string[] = [];
		const isIssueClosed = async (r: Ref): Promise<boolean> => {
			const key = refKey(r);
			checked.push(key);
			return closedIssues.has(key);
		};

		await setPoolMaxParallel({ dataDir, maxParallel: 3 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#1" });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#2", after: ["acme/app#101"] });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#3", after: ["ext/repo#202"] });
		await saveAgendaState(dataDir, parked(makeState(2), ["acme/app#101"], 100));
		await saveAgendaState(dataDir, parked(makeState(3), ["ext/repo#202"], 100));

		let clock = 10_000;
		const scheduler = startPoolScheduler({
			clearClosedClaim: noClaim,
			dataDir,
			spawn: rig.spawn,
			isIssueClosed,
			now: () => clock,
			fallbackIntervalMs: 30_000,
			pidWatchIntervalMs: 25,
			debounceMs: 10,
		});

		try {
			await waitFor(() => rig.spawned.includes("acme/app#1"), 3_000);
			await scheduler.trigger();
			expect(checked).toContain("acme/app#101");
			expect(checked).toContain("ext/repo#202");

			checked.length = 0;
			clock += 24 * 60 * 60 * 1_000;
			await scheduler.trigger();
			await scheduler.trigger();
			expect(checked).toEqual([]);

			closedIssues.add("acme/app#101");
			await rig.completeAndPurge(1);
			await scheduler.trigger();
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2"]);
			expect(checked).toContain("acme/app#101");

			checked.length = 0;
			scheduler.notifyIssueClosed(makeRef(202, "ext", "repo"));
			await waitFor(() => rig.spawned.includes("acme/app#3"), 3_000);
			expect(checked).toEqual([]);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2", "acme/app#3"]);
		} finally {
			await scheduler.close();
			await rig.cleanup();
		}
	});

	test("preflightQueueAdd enforces graph lintErrors, merges meta launch/external deps, and warns on unqueued OPEN deps", async () => {
		const dataDir = dir("preflight-queue-add");
		await enqueuePoolEntry({ dataDir, reference: "acme/app#1" });

		const makeGraph = (overrides: Partial<TallyGraph> = {}): TallyGraph => ({
			root: makeRef(10),
			rootKey: "acme/app#10",
			rootTitle: "Root",
			rootState: "OPEN",
			rootBody: `<!-- tally-conductor\nworkspace: /ws/meta\nenv:\n  META_VAR: from-meta\n  SHARED: meta\n-->`,
			rootDependsOn: [makeRef(1), makeRef(50, "ext", "repo"), makeRef(51, "ext", "repo")],
			isTree: false,
			transitBranch: "tree/acme-app-10",
			repos: [{ owner: "acme", name: "app" }],
			plannedRepos: [{ owner: "acme", name: "app" }],
			nodes: [],
			integrationNode: null,
			lintErrors: [],
			...overrides,
		});

		const badLint = await preflightQueueAdd({
			dataDir,
			reference: "acme/app#10",
			cliLaunch: EMPTY_LAUNCH,
			deps: {
				loadGraph: async () => makeGraph({ lintErrors: ["acme/app#10 缺少 ghc 标签：受管 issue 必须打 ghc 标签"] }),
			},
		});
		expect(badLint.ok).toBe(false);
		if (!badLint.ok) expect(badLint.error).toContain("缺少 ghc 标签");

		const checkedStates: string[] = [];
		const ok = await preflightQueueAdd({
			dataDir,
			reference: "acme/app#10",
			cliAfter: ["ext/repo#52"],
			cliLaunch: { ...EMPTY_LAUNCH, env: { SHARED: "cli", CLI_VAR: "yes" } },
			deps: {
				loadGraph: async () => makeGraph(),
				getIssueState: async (r) => {
					const k = refKey(r);
					checkedStates.push(k);
					return k === "ext/repo#51" ? "CLOSED" : "OPEN";
				},
			},
		});
		expect(ok.ok).toBe(true);
		if (!ok.ok) throw new Error(ok.error);
		expect(ok.value.after).toEqual(["acme/app#1", "ext/repo#50", "ext/repo#51", "ext/repo#52"]);
		expect(ok.value.launch.workspace).toBe("/ws/meta");
		expect(ok.value.launch.env).toEqual({ META_VAR: "from-meta", SHARED: "cli", CLI_VAR: "yes" });
		expect(checkedStates).toEqual(["ext/repo#50", "ext/repo#51", "ext/repo#52"]);
		expect(ok.value.warnings).toEqual([
			"WARN: external prerequisite ext/repo#50 is OPEN and not queued in pool",
			"WARN: external prerequisite ext/repo#52 is OPEN and not queued in pool",
		]);
	});

	test("the prerequisites of single items are warned about and never queued for the whole tree", async () => {
		const node = (num: number, dependsOn: readonly Ref[]): TallyGraph["nodes"][number] => ({
			ref: makeRef(num),
			key: `acme/app#${num}`,
			title: `Item ${num}`,
			state: "OPEN",
			kind: "standard",
			parent: makeRef(10),
			codeRepo: { owner: "acme", name: "app" },
			targetBase: "tree/acme-app-10",
			dependsOn,
			composed: [],
			faces: ["cli"],
			hasExternalFace: false,
			bodyRev: "rev",
			url: `https://github.com/acme/app/issues/${num}`,
		});
		const graph: TallyGraph = {
			root: makeRef(10),
			rootKey: "acme/app#10",
			rootTitle: "Root",
			rootState: "OPEN",
			isTree: true,
			transitBranch: "tree/acme-app-10",
			repos: [{ owner: "acme", name: "app" }],
			plannedRepos: [{ owner: "acme", name: "app" }],
			nodes: [node(11, [makeRef(50, "ext", "repo")]), node(12, [makeRef(11), makeRef(52, "ext", "repo")])],
			integrationNode: null,
			lintErrors: [],
		};
		const added = await preflightQueueAdd({
			dataDir: dir("preflight-item-prerequisites"),
			reference: "acme/app#10",
			cliLaunch: EMPTY_LAUNCH,
			deps: { loadGraph: async () => graph, getIssueState: async () => "OPEN" },
		});
		if (!added.ok) throw new Error(added.error);
		expect(added.value.after).toBeUndefined();
		expect(added.value.warnings).toEqual([
			"WARN: external prerequisite ext/repo#50 is OPEN and not queued in pool",
			"WARN: external prerequisite ext/repo#52 is OPEN and not queued in pool",
		]);
	});

	test("a waiting tree starts again as soon as one item's prerequisites are closed, and keeps the other waits", async () => {
		const dataDir = dir("partial-external-wake");
		const rig = createFakeDaemonRig(dataDir);
		const closedIssues = new Set<string>();
		const checked: string[] = [];
		const isIssueClosed = async (r: Ref): Promise<boolean> => {
			checked.push(refKey(r));
			return closedIssues.has(refKey(r));
		};
		const treeKey = "acme/app#30";
		const treeId = agendaIdForRef(makeRef(30));
		const tick = async (at: number) => {
			const res = await reconcilePool({
				clearClosedClaim: noClaim,
				dataDir,
				spawn: rig.spawn,
				isIssueClosed,
				checkClosedRoots: false,
				now: () => at,
			});
			if (!res.ok) throw new Error(res.error);
			return res.value.state.entries.find((e) => e.rootKey === treeKey);
		};
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 3 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#40", now: () => 5 });
			await enqueuePoolEntry({ dataDir, reference: treeKey, now: () => 6 });
			const both: AgendaState = {
				...initPendingAgenda(treeId, treeKey, 10, EMPTY_LAUNCH),
				items: { "acme/app#31": newItem("acme/app#31", 10), "acme/app#32": newItem("acme/app#32", 10) },
			};
			await saveAgendaState(dataDir, parked(parked(both, ["ext/repo#1"], 11, "acme/app#31"), ["acme/app#40"], 12, "acme/app#32"));

			const held = await tick(100);
			expect(held?.status).toBe("waiting_external_deps");
			expect(held?.lastReason).toBe("waiting on: ext/repo#1, acme/app#40");
			expect(rig.spawned).toEqual(["acme/app#40"]);
			expect(checked).not.toContain("acme/app#40");

			closedIssues.add("ext/repo#1");
			expect((await tick(200))?.status).toBe("running");
			expect(rig.spawned).toEqual(["acme/app#40", treeKey]);
			const woken = await loadAgendaState(dataDir, treeId);
			if (!woken.ok || woken.value === null) throw new Error("agenda state missing");
			expect(woken.value.status).toBe("running");
			expect(woken.value.items["acme/app#32"]?.stage).toMatchObject({ kind: "waiting_external_deps", waitingOn: ["acme/app#40"] });
		} finally {
			await rig.cleanup();
		}
	});

	test("a tree held by an unfinished prerequisite says so while no slot is free, even after another prerequisite's tree left the pool", async () => {
		const dataDir = dir("held-without-slot");
		const rig = createFakeDaemonRig(dataDir);
		const checked: string[] = [];
		const treeKey = "acme/app#30";
		const treeId = agendaIdForRef(makeRef(30));
		const tick = async () => {
			const res = await reconcilePool({
				clearClosedClaim: noClaim,
				dataDir,
				spawn: rig.spawn,
				isIssueClosed: async (r) => {
					checked.push(refKey(r));
					return refKey(r) === "acme/app#41";
				},
				checkClosedRoots: false,
			});
			if (!res.ok) throw new Error(res.error);
			return res.value.state.entries.find((e) => e.rootKey === treeKey);
		};
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 1 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#40", now: () => 5 });
			await tick();
			await enqueuePoolEntry({ dataDir, reference: treeKey, now: () => 6 });
			const waiting = parked(initPendingAgenda(treeId, treeKey, 10, EMPTY_LAUNCH), ["acme/app#40", "acme/app#41"], 11);
			const told = { "acme/app#30 acme/app#40": "attended", "acme/app#30 acme/app#41": "attended" } as const;
			await saveAgendaState(dataDir, { ...waiting, order: { ...waiting.order, told } });

			expect((await tick())?.lastReason).toBe("waiting on: acme/app#40, acme/app#41");
			expect(rig.spawned).toEqual(["acme/app#40"]);
			expect(checked).not.toContain("acme/app#41");

			await setPoolMaxParallel({ dataDir, maxParallel: 2 });
			expect((await tick())?.status).toBe("waiting_external_deps");
			expect(checked).toContain("acme/app#41");
			expect(rig.spawned).toEqual(["acme/app#40"]);
		} finally {
			await rig.cleanup();
		}
	});

	test("CLI ls and status display codeRev drift tags, JSON drift fields, and waiting_external_deps waitingOn", async () => {
		const dataDir = dir("cli-drift-and-wait");
		const configPath = join(dataDir, "conductor.yml");
		writeFileSync(configPath, `dataDir: ${JSON.stringify(dataDir)}\n`);

		const ref1 = makeRef(1);
		const id1 = agendaIdForRef(ref1);
		const lock1 = await acquireAgendaLock(dataDir, id1, refKey(ref1));
		if (!lock1.ok) throw new Error("failed to acquire lock1");

		const currentRev = currentConductorCodeRev();
		const fakeOldRev = "1111111222222233333333444444445555555566";
		writeFileSync(pidFilePath(dataDir, id1), `${JSON.stringify({ ...lock1.value.info, codeRev: fakeOldRev }, null, 2)}\n`);
		await saveAgendaState(dataDir, makeState(1));

		const parked2 = parked(makeState(2), ["ext/repo#99"], 200);
		await saveAgendaState(dataDir, parked2);

		try {
			const lsText = await runCli(["ls", "--config", configPath]);
			expect(lsText.code).toBe(0);
			if (currentRev !== null) {
				expect(lsText.stdout).toContain(`[drift:${fakeOldRev.slice(0, 7)}->${currentRev.slice(0, 7)}]`);
			}
			expect(lsText.stdout).toContain("status=waiting_external_deps");
			expect(lsText.stdout).toContain("waitingOn=ext/repo#99");

			const lsJsonRes = await runCli(["ls", "--config", configPath, "--json"]);
			expect(lsJsonRes.code).toBe(0);
			const lsJson = JSON.parse(lsJsonRes.stdout) as {
				readonly rootKey: string;
				readonly daemonCodeRev: string | null;
				readonly currentCodeRev: string | null;
				readonly codeDrift: boolean;
			}[];
			const item1 = lsJson.find((x) => x.rootKey === "acme/app#1");
			expect(item1?.daemonCodeRev).toBe(fakeOldRev);
			expect(item1?.currentCodeRev).toBe(currentRev);
			expect(item1?.codeDrift).toBe(currentRev !== null);

			const st1Text = await runCli(["status", "acme/app#1", "--config", configPath]);
			expect(st1Text.code).toBe(0);
			if (currentRev !== null) {
				expect(st1Text.stdout).toContain(`[drift:${fakeOldRev.slice(0, 7)}->${currentRev.slice(0, 7)}]`);
			}

			const st1JsonRes = await runCli(["status", "acme/app#1", "--config", configPath, "--json"]);
			expect(st1JsonRes.code).toBe(0);
			const st1Json = JSON.parse(st1JsonRes.stdout) as {
				readonly daemonCodeRev: string | null;
				readonly currentCodeRev: string | null;
				readonly codeDrift: boolean;
			};
			expect(st1Json.daemonCodeRev).toBe(fakeOldRev);
			expect(st1Json.currentCodeRev).toBe(currentRev);
			expect(st1Json.codeDrift).toBe(currentRev !== null);

			const st2Text = await runCli(["status", "acme/app#2", "--config", configPath]);
			expect(st2Text.code).toBe(0);
			expect(st2Text.stdout).toContain("acme/app#2 (waiting_external_deps)");
			expect(st2Text.stdout).toContain("order: acme/app#2 waits for ext/repo#99");
			expect(st2Text.stdout).toContain("waiting_external_deps [ext/repo#99]: 等待前置 issue 关闭：ext/repo#99");
		} finally {
			await lock1.value.release();
		}
	}, 60_000);

	test("running daemon exiting blocked after GitHub root closed is detected once on exit, purged, removed, and immediately unblocks the tree parked on it in the same tick", async () => {
		const dataDir = dir("closed-root-on-exit");
		const rig = createFakeDaemonRig(dataDir);
		const closedIssues = new Set<string>();
		const checked: string[] = [];
		const isIssueClosed = async (r: Ref): Promise<boolean> => {
			const key = refKey(r);
			checked.push(key);
			return closedIssues.has(key);
		};

		await setPoolMaxParallel({ dataDir, maxParallel: 2 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#1" });
		await parkOn(dataDir, 2, ["acme/app#1"]);
		await enqueuePoolEntry({ dataDir, reference: "acme/app#3" });

		const scheduler = startPoolScheduler({
			clearClosedClaim: noClaim,
			dataDir,
			spawn: rig.spawn,
			isIssueClosed,
			fallbackIntervalMs: 30_000,
			pidWatchIntervalMs: 25,
			debounceMs: 10,
		});

		try {
			await waitFor(() => rig.spawned.includes("acme/app#1") && rig.spawned.includes("acme/app#3"), 3_000);
			await scheduler.trigger();
			checked.length = 0;

			const id1 = agendaIdForRef(makeRef(1));
			expect(existsSync(agendaDir(dataDir, id1))).toBe(true);

			closedIssues.add("acme/app#1");
			await rig.markStoppedAndExit(1);
			const res = await scheduler.trigger();
			expect(res).not.toBeNull();
			expect(checked).toEqual(["acme/app#1"]);
			expect(res?.actions.some((a) => a.kind === "removed" && a.rootKey === "acme/app#1" && a.reason === "issue_closed")).toBe(true);
			expect(res?.actions.some((a) => a.kind === "started" && a.rootKey === "acme/app#2")).toBe(true);
			expect(existsSync(agendaDir(dataDir, id1))).toBe(false);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#3", "acme/app#2"]);
			expect(res?.state.entries.map((e) => e.rootKey)).toEqual(["acme/app#2", "acme/app#3"]);

			checked.length = 0;
			await rig.markStoppedAndExit(3);
			const openExitRes = await scheduler.trigger();
			expect(openExitRes).not.toBeNull();
			expect(checked).toEqual(["acme/app#3"]);
			expect(openExitRes?.state.entries.find((e) => e.rootKey === "acme/app#3")?.status).toBe("stopped");

			checked.length = 0;
			await scheduler.trigger();
			expect(checked).toEqual([]);
		} finally {
			await scheduler.close();
			await rig.cleanup();
		}
	});

	test("dynamically enqueued upstream standalone issues and originally-unqueued parked discoverer run upstreams concurrently, and the discoverer wakes only after both closed", async () => {
		const dataDir = dir("dynamic-upstream-unqueued-discoverer");
		const rig = createFakeDaemonRig(dataDir);
		const closedIssues = new Set<string>();
		const isIssueClosed = async (r: Ref): Promise<boolean> => closedIssues.has(refKey(r));

		const discovererRef = makeRef(6, "acme", "e2e");
		const discovererKey = refKey(discovererRef);
		const discovererId = agendaIdForRef(discovererRef);
		const up1Ref = makeRef(22, "acme", "bb");
		const up1Key = refKey(up1Ref);
		const up2Ref = makeRef(494, "acme", "core");
		const up2Key = refKey(up2Ref);

		const completeExternal = async (r: Ref): Promise<void> => {
			const key = refKey(r);
			const id = agendaIdForRef(r);
			const running = rig.active.get(key);
			if (running !== undefined) {
				await running.lock.release();
				rig.active.delete(key);
			}
			await purgeAgenda(dataDir, id);
			closedIssues.add(key);
		};

		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 2 });

			const initialLock = await acquireAgendaLock(dataDir, discovererId, discovererKey);
			if (!initialLock.ok) throw new Error("failed to acquire discoverer lock");
			const discovererLaunch = {
				...EMPTY_LAUNCH,
				workspace: "/tmp/ws",
				harness: { kind: "omp" as const, profile: "tally" },
				env: { LAB_FLAG: "1" },
			};
			const discovererState = initPendingAgenda(discovererId, discovererKey, 100, discovererLaunch);
			await saveAgendaState(dataDir, discovererState);

			await enqueuePoolEntry({ dataDir, reference: up1Key, launch: discovererLaunch, now: () => 200 });
			await enqueuePoolEntry({
				dataDir,
				reference: discovererKey,
				launch: discovererLaunch,
				now: () => 210,
			});
			await enqueuePoolEntry({ dataDir, reference: up2Key, launch: discovererLaunch, now: () => 220 });
			await enqueuePoolEntry({
				dataDir,
				reference: discovererKey,
				now: () => 230,
			});

			const parkedState = parked(discovererState, [up1Key, up2Key], 240);
			await saveAgendaState(dataDir, parkedState);
			await initialLock.value.release();

			const tick1 = await reconcilePool({ clearClosedClaim: noClaim, dataDir, spawn: rig.spawn, isIssueClosed, now: () => 300 });
			expect(tick1.ok).toBe(true);
			if (!tick1.ok) throw new Error(tick1.error);
			const discEntry1 = tick1.value.state.entries.find((e) => e.rootKey === discovererKey);
			expect(discEntry1?.status).toBe("waiting_external_deps");
			const up1Entry1 = tick1.value.state.entries.find((e) => e.rootKey === up1Key);
			const up2Entry1 = tick1.value.state.entries.find((e) => e.rootKey === up2Key);
			expect(up1Entry1?.status).toBe("running");
			expect(up2Entry1?.status).toBe("running");
			expect(rig.spawned).toEqual([up1Key, up2Key]);

			await completeExternal(up1Ref);
			const tick2 = await reconcilePool({ clearClosedClaim: noClaim, dataDir, spawn: rig.spawn, isIssueClosed, now: () => 400 });
			expect(tick2.ok).toBe(true);
			if (!tick2.ok) throw new Error(tick2.error);
			expect(tick2.value.actions.some((a) => a.kind === "removed" && a.rootKey === up1Key)).toBe(true);
			expect(tick2.value.state.entries.find((e) => e.rootKey === discovererKey)?.status).toBe("waiting_external_deps");
			expect(rig.spawned).toEqual([up1Key, up2Key]);

			await completeExternal(up2Ref);
			const tick3 = await reconcilePool({ clearClosedClaim: noClaim, dataDir, spawn: rig.spawn, isIssueClosed, now: () => 500 });
			expect(tick3.ok).toBe(true);
			if (!tick3.ok) throw new Error(tick3.error);
			expect(tick3.value.actions.some((a) => a.kind === "removed" && a.rootKey === up2Key)).toBe(true);
			expect(tick3.value.actions.some((a) => a.kind === "started" && a.rootKey === discovererKey)).toBe(true);
			expect(rig.spawned).toEqual([up1Key, up2Key, discovererKey]);
			expect(tick3.value.state.entries.find((e) => e.rootKey === discovererKey)?.status).toBe("running");
		} finally {
			await rig.cleanup();
		}
	});

	test("haltAgenda releases uncommitted transit locks unless opted out, and CLI ls/queue ls --json expose observability metrics", async () => {
		const dataDir = dir("halt-release-and-cli-metrics");
		const r = makeRef(42);
		const stBase = makeState(42);
		const stWithMetrics: AgendaState = {
			...stBase,
			status: "running",
			transit: {
				...stBase.transit,
				stage: { kind: "collecting_evidence", target: refKey(r), reasons: ["need"], nextActions: [] },
				acceptanceCycles: 2,
				dynamicFindings: 3,
				dynamicFindingsByRepo: { "acme/app": 2, "acme/lib": 1 },
				upstreamIssuesFiled: 1,
			},
		};
		await saveAgendaState(dataDir, stWithMetrics);
		await enqueuePoolEntry({ dataDir, reference: refKey(r), now: () => 100 });

		const configPath = join(dataDir, "conductor.yml");
		writeFileSync(configPath, `dataDir: ${JSON.stringify(dataDir)}\nlauncher:\n  linkPort: 1\n`);

		const lsJson = await runCli(["ls", "--config", configPath, "--json"]);
		expect(lsJson.code).toBe(0);
		const lsRows = JSON.parse(lsJson.stdout) as Array<{
			rootKey: string;
			acceptanceCycles: number;
			dynamicFindings: number;
		}>;
		expect(lsRows[0]).toMatchObject({
			rootKey: "acme/app#42",
			acceptanceCycles: 2,
			dynamicFindings: 3,
		});

		const queueLsJson = await runCli(["queue", "ls", "--config", configPath, "--json"]);
		expect(queueLsJson.code).toBe(0);
		const queueParsed = JSON.parse(queueLsJson.stdout) as {
			entries: Array<{
				rootKey: string;
				acceptanceCycles: number;
				dynamicFindings: number;
			}>;
		};
		expect(queueParsed.entries[0]).toMatchObject({
			rootKey: "acme/app#42",
			acceptanceCycles: 2,
			dynamicFindings: 3,
		});

		const released: string[] = [];
		const fakeContract = {
			loadGraph: async (): Promise<TallyGraph> => ({
				root: r,
				rootKey: refKey(r),
				rootTitle: "t",
				rootState: "OPEN",
				rootLabels: ["ghc"],
				rootBody: "",
				rootDependsOn: [],
				isTree: false,
				transitBranch: "tree/acme-app-42",
				repos: [r.repo],
				plannedRepos: [r.repo],
				nodes: [],
				integrationNode: null,
				lintErrors: [],
			}),
			readClaim: async () => null,
			releaseClaim: async () => ({ kind: "none" as const }),
			openHeldTransitPrs: async () => [makeRef(900)],
			releaseTransitTransaction: async (prs: readonly Ref[]) => {
				released.push(...prs.map(refKey));
			},
		};

		const optOutPause = await haltAgenda({
			dataDir,
			ref: r,
			mode: "pause",
			force: false,
			graceMs: 1_000,
			releaseLocks: false,
			contract: fakeContract,
		});
		expect(optOutPause.kind).toBe("paused");
		expect(released).toEqual([]);

		await saveAgendaState(dataDir, stWithMetrics);
		const defaultPause = await haltAgenda({
			dataDir,
			ref: r,
			mode: "pause",
			force: false,
			graceMs: 1_000,
			contract: fakeContract,
		});
		expect(defaultPause.kind).toBe("paused");
		expect(released).toEqual(["acme/app#900"]);
	});

	test("pool.json preserves optional launch.autoReplayEvidence and preflightQueueAdd/enqueuePoolEntry apply workspace conductor.yml precedence", async () => {
		const dataDir = dir("pool-workspace-config");
		const wsDir = dir("ws-with-config");
		mkdirSync(join(wsDir, ".tally"), { recursive: true });
		writeFileSync(
			join(wsDir, ".tally", "conductor.yml"),
			["autoReplayEvidence: false", "harness: omp:ws-profile", "env:", "  WS_VAR: from-ws", "  SHARED: from-ws"].join("\n"),
		);

		const makeGraph = (rootBody: string): TallyGraph => ({
			root: makeRef(1),
			rootKey: "acme/app#1",
			rootTitle: "Root",
			rootState: "OPEN",
			rootBody,
			rootDependsOn: [],
			isTree: false,
			transitBranch: "tree/acme-app-1",
			repos: [{ owner: "acme", name: "app" }],
			plannedRepos: [{ owner: "acme", name: "app" }],
			nodes: [],
			integrationNode: null,
			lintErrors: [],
		});

		const fromWorkspace = await preflightQueueAdd({
			dataDir,
			reference: "acme/app#1",
			cliLaunch: EMPTY_LAUNCH,
			deps: { loadGraph: async () => makeGraph(`<!-- tally-conductor\nworkspace: ${wsDir}\n-->`) },
		});
		expect(fromWorkspace.ok).toBe(true);
		if (!fromWorkspace.ok) throw new Error(fromWorkspace.error);
		expect(fromWorkspace.value.launch.autoReplayEvidence).toBe(false);
		expect(fromWorkspace.value.launch.harness).toEqual({ kind: "omp", profile: "ws-profile" });
		expect(fromWorkspace.value.launch.env).toEqual({ WS_VAR: "from-ws", SHARED: "from-ws" });

		const issueOverridesWs = await preflightQueueAdd({
			dataDir,
			reference: "acme/app#1",
			cliLaunch: EMPTY_LAUNCH,
			deps: {
				loadGraph: async () =>
					makeGraph(`<!-- tally-conductor\nworkspace: ${wsDir}\nautoReplayEvidence: true\nenv:\n  SHARED: from-issue\n-->`),
			},
		});
		expect(issueOverridesWs.ok).toBe(true);
		if (!issueOverridesWs.ok) throw new Error(issueOverridesWs.error);
		expect(issueOverridesWs.value.launch.autoReplayEvidence).toBe(true);
		expect(issueOverridesWs.value.launch.env).toEqual({ WS_VAR: "from-ws", SHARED: "from-issue" });

		const cliOverridesIssue = await preflightQueueAdd({
			dataDir,
			reference: "acme/app#1",
			cliLaunch: { ...EMPTY_LAUNCH, autoReplayEvidence: false, env: { SHARED: "from-cli" } },
			deps: {
				loadGraph: async () =>
					makeGraph(`<!-- tally-conductor\nworkspace: ${wsDir}\nautoReplayEvidence: true\nenv:\n  SHARED: from-issue\n-->`),
			},
		});
		expect(cliOverridesIssue.ok).toBe(true);
		if (!cliOverridesIssue.ok) throw new Error(cliOverridesIssue.error);
		expect(cliOverridesIssue.value.launch.autoReplayEvidence).toBe(false);
		expect(cliOverridesIssue.value.launch.env).toEqual({ WS_VAR: "from-ws", SHARED: "from-cli" });

		const added = await enqueuePoolEntry({
			dataDir,
			reference: "acme/app#1",
			launch: { ...EMPTY_LAUNCH, workspace: wsDir },
			now: () => 100,
		});
		expect(added.ok).toBe(true);
		if (!added.ok) throw new Error(added.error);
		expect(added.value.entry.launch.autoReplayEvidence).toBe(false);

		const reloaded = await loadPoolState(dataDir);
		expect(reloaded.ok).toBe(true);
		if (!reloaded.ok) throw new Error(reloaded.error);
		expect(reloaded.value.entries[0]?.launch.autoReplayEvidence).toBe(false);

		const badPool = JSON.parse(JSON.stringify(reloaded.value));
		badPool.entries[0].launch.autoReplayEvidence = "no";
		expect(parsePoolState(badPool).ok).toBe(false);

		const spawnedArgs: (readonly string[] | undefined)[] = [];
		const tick = await reconcilePool({
			clearClosedClaim: noClaim,
			dataDir,
			now: () => 200,
			spawn: async (opts) => {
				spawnedArgs.push(opts.extraArgs);
				return { kind: "started", pid: 4321, logPath: "/tmp/l.log" };
			},
		});
		expect(tick.ok).toBe(true);
		expect(spawnedArgs[0]).toEqual(["--workspace", wsDir]);
		expect(spawnedArgs[0]).not.toContain("--no-auto-replay-evidence");

		const badWs = dir("ws-host-key");
		mkdirSync(join(badWs, ".tally"), { recursive: true });
		writeFileSync(join(badWs, ".tally", "conductor.yml"), "dataDir: /tmp/bad\n");
		const rejected = await enqueuePoolEntry({
			dataDir,
			reference: "acme/app#2",
			launch: { ...EMPTY_LAUNCH, workspace: badWs },
			now: () => 300,
		});
		expect(rejected.ok).toBe(false);
		if (!rejected.ok) expect(rejected.error).toContain("dataDir");
	});

	test("preflightQueueAdd preserves configLaunch.workspace and keeps cliLaunch separate so reconcilePool never promotes workspace or meta into CLI args", async () => {
		const dataDir = dir("pool-cli-launch-isolation");
		const wsDir = dir("ws-cli-isolation");
		mkdirSync(join(wsDir, ".tally"), { recursive: true });
		writeFileSync(
			join(wsDir, ".tally", "conductor.yml"),
			["autoReplayEvidence: false", "harness: omp:ws-profile", "env:", "  WS_ONLY: from-ws", "  SHARED: from-ws"].join("\n"),
		);

		const makeGraph = (rootBody: string): TallyGraph => ({
			root: makeRef(1),
			rootKey: "acme/app#1",
			rootTitle: "Root",
			rootState: "OPEN",
			rootBody,
			rootDependsOn: [],
			isTree: true,
			transitBranch: "tree/acme-app-1",
			repos: [{ owner: "acme", name: "app" }],
			plannedRepos: [{ owner: "acme", name: "app" }],
			nodes: [],
			integrationNode: null,
			lintErrors: [],
		});

		const configLaunch = {
			...EMPTY_LAUNCH,
			configPath: "/tmp/global.yml",
			workspace: wsDir,
			env: { GLOBAL_ONLY: "from-global" },
		};

		const normalPreflight = await preflightQueueAdd({
			dataDir,
			reference: "acme/app#1",
			configLaunch,
			cliLaunch: EMPTY_LAUNCH,
			deps: { loadGraph: async () => makeGraph("<!-- tally-conductor\nenv:\n  META_ONLY: from-meta\n-->") },
		});
		expect(normalPreflight.ok).toBe(true);
		if (!normalPreflight.ok) throw new Error(normalPreflight.error);
		expect(normalPreflight.value.launch.workspace).toBe(wsDir);
		expect(normalPreflight.value.launch.autoReplayEvidence).toBe(false);
		expect(normalPreflight.value.launch.harness).toEqual({ kind: "omp", profile: "ws-profile" });
		expect(normalPreflight.value.launch.env).toEqual({
			GLOBAL_ONLY: "from-global",
			WS_ONLY: "from-ws",
			SHARED: "from-ws",
			META_ONLY: "from-meta",
		});
		expect(normalPreflight.value.cliLaunch).toEqual(EMPTY_LAUNCH);

		const skipPreflight = await preflightQueueAdd({
			dataDir,
			reference: "acme/app#2",
			configLaunch,
			cliLaunch: EMPTY_LAUNCH,
			skipPreflight: true,
		});
		expect(skipPreflight.ok).toBe(true);
		if (!skipPreflight.ok) throw new Error(skipPreflight.error);
		expect(skipPreflight.value.launch.workspace).toBe(wsDir);
		expect(skipPreflight.value.launch.autoReplayEvidence).toBe(false);
		expect(skipPreflight.value.cliLaunch).toEqual(EMPTY_LAUNCH);

		await setPoolMaxParallel({ dataDir, maxParallel: 4, now: () => 10 });
		const addedNormal = await enqueuePoolEntry({
			dataDir,
			reference: "acme/app#1",
			launch: normalPreflight.value.launch,
			cliLaunch: normalPreflight.value.cliLaunch,
			now: () => 20,
		});
		expect(addedNormal.ok).toBe(true);
		if (!addedNormal.ok) throw new Error(addedNormal.error);
		expect(addedNormal.value.entry.launch.autoReplayEvidence).toBe(false);
		expect(addedNormal.value.entry.cliLaunch).toEqual(EMPTY_LAUNCH);

		const addedExplicitCli = await enqueuePoolEntry({
			dataDir,
			reference: "acme/app#2",
			launch: normalPreflight.value.launch,
			cliLaunch: { ...EMPTY_LAUNCH, autoReplayEvidence: false, env: { CLI_VAR: "yes" } },
			now: () => 30,
		});
		expect(addedExplicitCli.ok).toBe(true);

		const reloaded = await loadPoolState(dataDir);
		expect(reloaded.ok).toBe(true);
		if (!reloaded.ok) throw new Error(reloaded.error);
		const badCliPool = JSON.parse(JSON.stringify(reloaded.value));
		badCliPool.entries[0].cliLaunch.autoReplayEvidence = "bad";
		expect(parsePoolState(badCliPool).ok).toBe(false);

		const legacyPool = JSON.parse(JSON.stringify(reloaded.value));
		delete legacyPool.entries[0].cliLaunch;
		const parsedLegacy = parsePoolState(legacyPool);
		expect(parsedLegacy.ok).toBe(true);
		if (parsedLegacy.ok) expect(parsedLegacy.value.entries[0]?.cliLaunch).toBeUndefined();

		const spawnedByRef = new Map<string, readonly string[] | undefined>();
		const tick = await reconcilePool({
			clearClosedClaim: noClaim,
			dataDir,
			now: () => 40,
			spawn: async (opts) => {
				spawnedByRef.set(opts.reference, opts.extraArgs);
				return { kind: "started", pid: 5000 + spawnedByRef.size, logPath: "/tmp/l.log" };
			},
		});
		expect(tick.ok).toBe(true);
		expect(spawnedByRef.get("acme/app#1")).toEqual([]);
		expect(spawnedByRef.get("acme/app#2")).toEqual(["--no-auto-replay-evidence", "--env", "CLI_VAR=yes"]);
	});
});

describe("pool dependency cycle detection", () => {
	test("reconcilePool emits dependency_cycle once per unchanged cycle, names it in lastReason, and wakes every member so that each lead learns of it", async () => {
		const dataDir = dir("dependency-cycle-reconcile");
		const rig = createFakeDaemonRig(dataDir);
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 4, now: () => 10 });
			await parkOn(dataDir, 1, ["acme/app#2"]);
			await parkOn(dataDir, 2, ["acme/app#3"]);
			await parkOn(dataDir, 3, ["acme/app#1"]);
			await parkOn(dataDir, 4, ["acme/app#1"]);
			await parkOn(dataDir, 5, []);

			const closedSet = new Set<string>();
			const isIssueClosed = async (r: Ref): Promise<boolean> => closedSet.has(refKey(r));

			const tick1 = await reconcilePool({ clearClosedClaim: noClaim, dataDir, now: () => 30, isIssueClosed, spawn: rig.spawn });
			expect(tick1.ok).toBe(true);
			if (!tick1.ok) throw new Error(tick1.error);

			const cycleActions1 = tick1.value.actions.filter((a) => a.kind === "dependency_cycle");
			expect(cycleActions1).toEqual([
				{ kind: "dependency_cycle", rootKey: "acme/app#1", cycle: ["acme/app#1", "acme/app#2", "acme/app#3", "acme/app#1"] },
				{ kind: "dependency_cycle", rootKey: "acme/app#2", cycle: ["acme/app#2", "acme/app#3", "acme/app#1", "acme/app#2"] },
				{ kind: "dependency_cycle", rootKey: "acme/app#3", cycle: ["acme/app#3", "acme/app#1", "acme/app#2", "acme/app#3"] },
			]);
			expect([...rig.spawned].sort()).toEqual(["acme/app#1", "acme/app#2", "acme/app#3", "acme/app#5"]);
			const byKey1 = new Map(tick1.value.state.entries.map((e) => [e.rootKey, e]));
			expect(byKey1.get("acme/app#4")).toMatchObject({ status: "waiting_external_deps", lastReason: "waiting on: acme/app#1" });

			const tick2 = await reconcilePool({ clearClosedClaim: noClaim, dataDir, now: () => 60, isIssueClosed, spawn: rig.spawn });
			expect(tick2.ok).toBe(true);
			if (!tick2.ok) throw new Error(tick2.error);
			expect(tick2.value.actions.filter((a) => a.kind === "dependency_cycle")).toEqual([]);
			expect([...rig.spawned].sort()).toEqual(["acme/app#1", "acme/app#2", "acme/app#3", "acme/app#5"]);
		} finally {
			await rig.cleanup();
		}
	});

	test("a tree queued with an open prerequisite starts once so that its lead can decide, and once parked it wakes only when nobody works on the prerequisite any more", async () => {
		const dataDir = dir("unattended-prerequisite");
		const rig = createFakeDaemonRig(dataDir);
		const tick = async () => {
			const result = await reconcilePool({
				clearClosedClaim: noClaim,
				dataDir,
				isIssueClosed: async () => false,
				spawn: rig.spawn,
				checkClosedRoots: false,
			});
			if (!result.ok) throw new Error(result.error);
			return new Map(result.value.state.entries.map((e) => [e.rootKey, e]));
		};
		const leave = async (num: number) => {
			await rig.active.get(`acme/app#${num}`)?.lock.release();
			rig.active.delete(`acme/app#${num}`);
		};
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 4 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1" });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#2", after: ["acme/app#1"] });
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2"]);

			const waits = parked(makeState(2), ["acme/app#1"], 200);
			await saveAgendaState(dataDir, {
				...waits,
				order: { ...waits.order, told: Object.fromEntries(Object.keys(waits.order.told).map((key) => [key, "attended"])) },
			});
			await leave(2);
			expect((await tick()).get("acme/app#2")?.status).toBe("waiting_external_deps");
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2"]);

			await leave(1);
			await removePoolEntry({ dataDir, reference: "acme/app#1" });
			expect((await tick()).get("acme/app#2")?.status).toBe("running");
		} finally {
			await rig.cleanup();
		}
	});

	test("a prerequisite that has closed neither closes a ring nor starts the trees on it again", async () => {
		const dataDir = dir("closed-prerequisite-ring");
		const rig = createFakeDaemonRig(dataDir);
		const checked: string[] = [];
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 4 });
			await parkOn(dataDir, 2, ["acme/app#11", "ext/repo#9"]);
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1" });
			const waits = parked(
				makeState(1, {
					items: {
						"acme/app#11": { ...newItem("acme/app#11", 100), stage: { kind: "done" } },
						"acme/app#12": newItem("acme/app#12", 100),
					},
				}),
				["acme/app#2"],
				100,
				"acme/app#12",
			);
			await saveAgendaState(dataDir, {
				...waits,
				order: { ...waits.order, told: Object.fromEntries(Object.keys(waits.order.told).map((key) => [key, "attended"])) },
			});

			const result = await reconcilePool({
				clearClosedClaim: noClaim,
				dataDir,
				isIssueClosed: async (r) => {
					checked.push(refKey(r));
					return refKey(r) === "acme/app#11";
				},
				spawn: rig.spawn,
				checkClosedRoots: false,
			});
			if (!result.ok) throw new Error(result.error);
			expect(result.value.actions).toEqual([]);
			expect(result.value.state.entries.map((e) => e.status)).toEqual(["waiting_external_deps", "waiting_external_deps"]);
			expect([...checked].sort()).toEqual(["acme/app#11", "ext/repo#9"]);
		} finally {
			await rig.cleanup();
		}
	});

	test("a parked tree with an undelivered notice waits for the next round of its lead and then starts with it", async () => {
		const dataDir = dir("notice-after-backoff");
		const rig = createFakeDaemonRig(dataDir);
		const tick = async (at: number) => {
			const result = await reconcilePool({
				clearClosedClaim: noClaim,
				dataDir,
				isIssueClosed: async () => false,
				spawn: rig.spawn,
				checkClosedRoots: false,
				now: () => at,
			});
			if (!result.ok) throw new Error(result.error);
		};
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 1 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1" });
			const waits = parked(makeState(1), ["ext/repo#1"], 100);
			const notices = [{ id: "n1", at: 100, kind: "must_wait" as const, waits: [{ issue: "acme/app#1", on: "ext/repo#1" }] }];
			await saveAgendaState(dataDir, {
				...waits,
				order: { ...waits.order, notices },
				lead: { ...waits.lead, rounds: 2, retryAt: 1_000 },
			});
			await tick(500);
			expect(rig.spawned).toEqual([]);
			await tick(1_000);
			expect(rig.spawned).toEqual(["acme/app#1"]);
			const started = await loadAgendaState(dataDir, agendaIdForRef(makeRef(1)));
			expect(started.ok && started.value?.order.notices).toEqual(notices);
		} finally {
			await rig.cleanup();
		}
	});

	test("a tree parked in transit restarts once its prerequisite closes, while a running tree is still repairing", async () => {
		const dataDir = dir("restart-after-external-wait");
		const rig = createFakeDaemonRig(dataDir);
		const closed = new Set<string>();
		const tick = async () => {
			const result = await reconcilePool({
				clearClosedClaim: noClaim,
				dataDir,
				isIssueClosed: async (ref) => closed.has(refKey(ref)),
				spawn: rig.spawn,
				checkClosedRoots: false,
			});
			if (!result.ok) throw new Error(result.error);
		};
		const merged = (num: number) => ({
			[`acme/app#${num}`]: {
				...newItem(`acme/app#${num}`, 100),
				stage: { kind: "merged_to_transit" as const, mergeCommit: "abc1234", prNumber: 50 + num },
			},
		});
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 4 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1" });
			await tick();
			await saveAgendaState(dataDir, withTransit(makeState(1, { items: merged(1) }), { kind: "waiting_ci", reasons: ["ci"] }, 200));
			await enqueuePoolEntry({ dataDir, reference: "acme/app#2" });
			await saveAgendaState(dataDir, parked(makeState(2, { items: merged(2) }), ["ext/repo#9"], 150));
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1"]);

			closed.add("ext/repo#9");
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2"]);
		} finally {
			await rig.cleanup();
		}
	});
});
