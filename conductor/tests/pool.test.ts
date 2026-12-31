import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Ref, refKey, type TallyGraph } from "../../skills/gh-contract/src/contract/index.ts";
import { initPendingAgenda, newItem, pauseAgenda } from "../src/domain/machine.ts";
import { isAcceptanceScoped, normalizeResources } from "../src/domain/resources.ts";
import { AGENDA_STATE_VERSION, type AgendaState, EMPTY_LAUNCH, type TransitStage } from "../src/domain/types.ts";
import { serveLauncher } from "../src/launcher/server.ts";
import { haltAgenda, preflightQueueAdd } from "../src/runtime/cli.ts";
import {
	enqueuePoolEntry,
	hasResourceWaiters,
	isHoldingResource,
	loadPoolState,
	POOL_STATE_VERSION,
	type PoolAction,
	type PoolEntry,
	type PoolReconcileOptions,
	type PoolSpawnOptions,
	parsePoolState,
	parseResourceSpec,
	peekActiveResourceHolder,
	poolFilePath,
	reconcilePool,
	removePoolEntry,
	savePoolState,
	setPoolMaxParallel,
	startPoolScheduler,
	tryAcquireDynamicResources,
	tryClaimOrDeferResources,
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
import { conversation, parked } from "./fixtures.ts";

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
	readonly paused: string[];
	readonly spawn: PoolReconcileOptions["spawn"];
	readonly pause: PoolReconcileOptions["pause"];
	completeAndPurge(num: number): Promise<void>;
	markStoppedAndExit(num: number): Promise<void>;
	markPausedAndExit(num: number): Promise<void>;
	cleanup(): Promise<void>;
};

function createFakeDaemonRig(dataDir: string): FakeDaemonRig {
	const active = new Map<string, { readonly lock: AgendaLock; readonly spawnOpts: PoolSpawnOptions }>();
	const spawned: string[] = [];
	const paused: string[] = [];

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
				? { ...loaded.value, status: "running", pausedAt: null, pausedForResource: null, updatedAt: Date.now() }
				: initPendingAgenda(id, opts.reference, Date.now());
		await saveAgendaState(dataDir, state);
		active.set(opts.reference, { lock: lock.value, spawnOpts: opts });
		spawned.push(opts.reference);
		return { kind: "started", pid: process.pid, logPath: lock.value.info.logPath };
	};

	const pause: PoolReconcileOptions["pause"] = async (ref) => {
		const key = refKey(ref);
		const id = agendaIdForRef(ref);
		paused.push(key);
		const running = active.get(key);
		if (running !== undefined) {
			await running.lock.release();
			active.delete(key);
		}
		const loaded = await loadAgendaState(dataDir, id);
		if (loaded.ok && loaded.value !== null) {
			await saveAgendaState(dataDir, pauseAgenda(loaded.value, Date.now()));
		}
		return { kind: "paused", rootKey: key, pid: process.pid, forced: false };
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

	return { active, spawned, paused, spawn, pause, completeAndPurge, markStoppedAndExit, markPausedAndExit, cleanup };
}

describe("pool state codec and persistence", () => {
	test("round-trips pool.json and rejects malformed or invalid records with offending paths", async () => {
		const dataDir = dir("codec");
		await setPoolMaxParallel({ dataDir, maxParallel: 3, now: () => 10 });
		const added = await enqueuePoolEntry({
			dataDir,
			reference: "acme/app#11",
			after: ["acme/app#10", "acme/app#10"],
			resources: ["testbed:acceptance", "gpu-0"],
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
		expect(reloaded.value.entries[0]?.resources).toEqual(["testbed:acceptance", "gpu-0"]);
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

		const badRes = parsePoolState({
			version: 1,
			maxParallel: 2,
			entries: [{ ...reloaded.value.entries[0], resources: ["testbed:unknown_stage"] }],
			updatedAt: 1,
		});
		expect(badRes.ok).toBe(false);
		if (!badRes.ok) expect(badRes.error).toContain("pool.entries[0].resources[0]");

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

	test("resource spec parsing and stage matching support whole, acceptance, transit, and explicit stages", () => {
		const whole = parseResourceSpec("testbed");
		expect(whole).toEqual({ ok: true, value: { raw: "testbed", name: "testbed", mode: "whole" } });
		const acc = parseResourceSpec("testbed:acceptance");
		expect(acc).toEqual({ ok: true, value: { raw: "testbed:acceptance", name: "testbed", mode: "acceptance" } });
		expect(parseResourceSpec("testbed:acceptance-shared")).toEqual({
			ok: true,
			value: { raw: "testbed:acceptance-shared", name: "testbed", mode: "acceptance", shared: true },
		});
		expect(normalizeResources(["testbed:acceptance-shared", "gpu:acceptance-shared", "testbed:acceptance"])).toEqual({
			ok: true,
			value: ["gpu:acceptance-shared", "testbed:acceptance"],
		});
		const transit = parseResourceSpec("testbed:transit");
		expect(transit).toEqual({ ok: true, value: { raw: "testbed:transit", name: "testbed", mode: "transit" } });
		const explicit = parseResourceSpec("testbed:landing");
		expect(explicit).toEqual({ ok: true, value: { raw: "testbed:landing", name: "testbed", mode: "stage", stage: "landing" } });
		expect(parseResourceSpec("").ok).toBe(false);
		expect(parseResourceSpec("testbed:nope").ok).toBe(false);
		expect(parseResourceSpec("bad tag").ok).toBe(false);

		const waiting = makeState(1);
		const collecting = withTransit(waiting, { kind: "collecting_evidence", target: "acme/app#1", reasons: [], nextActions: [] }, 500);
		const publishing = withTransit(waiting, { kind: "publishing_evidence", target: "acme/app#1", reason: "ok" }, 600);
		const withSeat: AgendaState = {
			...waiting,
			activeSeats: {
				s1: {
					seatId: "s1",
					targetKey: "acme/app#1",
					role: "acceptance",
					harness: { kind: "omp", profile: "tally" },
					repo: "acme/app",
					folder: "/tmp",
					worktree: "/tmp/wt",
					sessionId: null,
					pid: 123,
					revision: 1,
					startedAt: 400,
				},
			},
		};
		if (!whole.ok || !acc.ok) throw new Error("unexpected");
		expect(isHoldingResource(whole.value, null)).toBe(true);
		expect(isHoldingResource(acc.value, waiting)).toBe(false);
		expect(isHoldingResource(acc.value, collecting)).toBe(true);
		expect(isHoldingResource(acc.value, withSeat)).toBe(true);
		expect(isHoldingResource(acc.value, publishing)).toBe(false);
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

			const r1 = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed });
			expect(r1.ok).toBe(true);
			if (!r1.ok) throw new Error(r1.error);
			expect(rig.spawned).toEqual(["acme/app#1"]);
			expect(r1.value.activeCount).toBe(1);
			expect(r1.value.state.entries.map((e) => e.rootKey)).toEqual(["acme/app#1", "acme/app#2", "acme/app#3", "acme/app#4"]);
			expect(r1.value.actions.some((a) => a.kind === "removed" && a.rootKey === "acme/app#5" && a.reason === "issue_closed")).toBe(true);

			await setPoolMaxParallel({ dataDir, maxParallel: 3 });
			const r2 = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed });
			expect(r2.ok).toBe(true);
			if (!r2.ok) throw new Error(r2.error);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2", "acme/app#3"]);
			expect(r2.value.activeCount).toBe(3);

			await setPoolMaxParallel({ dataDir, maxParallel: 1 });
			await rig.completeAndPurge(1);
			const r3 = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed });
			expect(r3.ok).toBe(true);
			if (!r3.ok) throw new Error(r3.error);
			expect(r3.value.state.entries.map((e) => e.rootKey)).toEqual(["acme/app#2", "acme/app#3", "acme/app#4"]);
			expect(r3.value.actions.some((a) => a.kind === "removed" && a.rootKey === "acme/app#1" && a.reason === "completed_and_purged")).toBe(
				true,
			);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2", "acme/app#3"]);
			expect(r3.value.activeCount).toBe(2);

			await rig.markStoppedAndExit(2);
			const r4 = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed });
			expect(r4.ok).toBe(true);
			if (!r4.ok) throw new Error(r4.error);
			expect(r4.value.state.entries.find((e) => e.rootKey === "acme/app#2")?.status).toBe("stopped");
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2", "acme/app#3"]);

			await rig.markPausedAndExit(3);
			const r5 = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed });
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

			const r1 = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed });
			expect(r1.ok).toBe(true);
			if (!r1.ok) throw new Error(r1.error);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#3"]);
			expect(r1.value.state.entries.find((e) => e.rootKey === "acme/app#2")?.lastReason).toContain("acme/app#1");

			await rig.completeAndPurge(1);
			closedIssues.add("acme/app#1");
			const r2 = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed });
			expect(r2.ok).toBe(true);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#3", "acme/app#2"]);

			await rig.completeAndPurge(3);
			closedIssues.add("acme/app#3");
			const r3 = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed });
			expect(r3.ok).toBe(true);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#3", "acme/app#2", "acme/app#4"]);
		} finally {
			await rig.cleanup();
		}
	});

	test("whole-lifecycle --resource <tag> enforces single active tree and unblocks next on finish", async () => {
		const dataDir = dir("resource-whole");
		const rig = createFakeDaemonRig(dataDir);
		const isIssueClosed = async (): Promise<boolean> => false;

		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 3 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1", resources: ["testbed"] });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#2", resources: ["testbed"] });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#3" });

			const r1 = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed });
			expect(r1.ok).toBe(true);
			if (!r1.ok) throw new Error(r1.error);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#3"]);
			expect(r1.value.state.entries.find((e) => e.rootKey === "acme/app#2")?.lastReason).toContain("testbed");

			await rig.completeAndPurge(1);
			const r2 = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed });
			expect(r2.ok).toBe(true);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#3", "acme/app#2"]);
		} finally {
			await rig.cleanup();
		}
	});

	test("stage-level --resource <tag>:acceptance runs deliver/review in parallel, pauses second entrant on conflict, and auto-resumes when first exits acceptance", async () => {
		const dataDir = dir("resource-acceptance");
		const rig = createFakeDaemonRig(dataDir);
		const isIssueClosed = async (): Promise<boolean> => false;

		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 2 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1", resources: ["testbed:acceptance"], now: () => 10 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#2", resources: ["testbed:acceptance"], now: () => 20 });

			const r1 = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed, now: () => 30 });
			expect(r1.ok).toBe(true);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2"]);
			expect(rig.paused).toEqual([]);

			const s1 = await loadAgendaState(dataDir, agendaIdForRef(makeRef(1)));
			const s2 = await loadAgendaState(dataDir, agendaIdForRef(makeRef(2)));
			if (!s1.ok || !s1.value || !s2.ok || !s2.value) throw new Error("missing state");

			await saveAgendaState(
				dataDir,
				withTransit(s1.value, { kind: "collecting_evidence", target: "acme/app#1", reasons: ["need"], nextActions: [] }, 1_000),
			);
			const r2 = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed, now: () => 1_100 });
			expect(r2.ok).toBe(true);
			expect(rig.paused).toEqual([]);

			await saveAgendaState(
				dataDir,
				withTransit(s2.value, { kind: "collecting_evidence", target: "acme/app#2", reasons: ["need"], nextActions: [] }, 2_000),
			);
			const r3 = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed, now: () => 2_100 });
			expect(r3.ok).toBe(true);
			if (!r3.ok) throw new Error(r3.error);
			expect(rig.paused).toEqual(["acme/app#2"]);
			const entry2Paused = r3.value.state.entries.find((e) => e.rootKey === "acme/app#2");
			expect(entry2Paused?.status).toBe("paused_for_resource");
			expect(entry2Paused?.pausedForResource).toBe("testbed:acceptance");
			expect(r3.value.actions).toContainEqual({
				kind: "paused_for_resource",
				rootKey: "acme/app#2",
				resource: "testbed:acceptance",
				heldBy: "acme/app#1",
			});

			const r4 = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed, now: () => 2_200 });
			expect(r4.ok).toBe(true);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2"]);

			const s1Latest = await loadAgendaState(dataDir, agendaIdForRef(makeRef(1)));
			if (!s1Latest.ok || !s1Latest.value) throw new Error("missing s1");
			await saveAgendaState(dataDir, withTransit(s1Latest.value, { kind: "landing", treePrs: ["acme/app#10"] }, 3_000));

			const r5 = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed, now: () => 3_100 });
			expect(r5.ok).toBe(true);
			if (!r5.ok) throw new Error(r5.error);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2", "acme/app#2"]);
			const entry2Resumed = r5.value.state.entries.find((e) => e.rootKey === "acme/app#2");
			expect(entry2Resumed?.status).toBe("running");
			expect(entry2Resumed?.pausedForResource).toBeNull();
			expect(r5.value.actions.some((a) => a.kind === "resumed_from_resource" && a.rootKey === "acme/app#2")).toBe(true);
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
				pause: async () => {},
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
				pause: async () => {},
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
				pause: rig.pause,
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
				"--resource",
				"testbed:acceptance",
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
			expect(add1Json.entry.resources).toEqual(["testbed:acceptance"]);
			expect(add1Json.entry.launch.env).toEqual({ TEST_FLAG: "yes" });

			const add2 = await runCli([
				"queue",
				"add",
				"acme/app#2",
				"--after",
				"acme/app#1",
				"--resource",
				"testbed:acceptance",
				"--config",
				configPath,
				"--json",
			]);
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
	});

	test("launcher event loop automatically pauses second tree entering shared acceptance stage and resumes it on exit", async () => {
		const dataDir = dir("e2e-resource-stage-watch");
		const rig = createFakeDaemonRig(dataDir);
		await setPoolMaxParallel({ dataDir, maxParallel: 2 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#1", resources: ["testbed:acceptance"], now: () => 10 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#2", resources: ["testbed:acceptance"], now: () => 20 });

		const server = await serveLauncher({
			port: 0,
			dataDir,
			log: () => {},
			pool: {
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed: async () => false,
				pidWatchIntervalMs: 50,
				debounceMs: 25,
				fallbackIntervalMs: 60_000,
			},
		});

		try {
			await waitFor(() => rig.spawned.length === 2, 3_000);
			const s1 = await loadAgendaState(dataDir, agendaIdForRef(makeRef(1)));
			const s2 = await loadAgendaState(dataDir, agendaIdForRef(makeRef(2)));
			if (!s1.ok || !s1.value || !s2.ok || !s2.value) throw new Error("missing state");

			await saveAgendaState(
				dataDir,
				withTransit(s1.value, { kind: "collecting_evidence", target: "acme/app#1", reasons: [], nextActions: [] }, 1_000),
			);
			await saveAgendaState(
				dataDir,
				withTransit(s2.value, { kind: "collecting_evidence", target: "acme/app#2", reasons: [], nextActions: [] }, 2_000),
			);

			await waitFor(async () => {
				const st = await loadPoolState(dataDir);
				return st.ok && st.value.entries.find((e) => e.rootKey === "acme/app#2")?.status === "paused_for_resource";
			}, 3_000);
			expect(rig.paused).toEqual(["acme/app#2"]);

			const s1Cur = await loadAgendaState(dataDir, agendaIdForRef(makeRef(1)));
			if (!s1Cur.ok || !s1Cur.value) throw new Error("missing s1");
			await saveAgendaState(dataDir, withTransit(s1Cur.value, { kind: "landing", treePrs: ["acme/app#10"] }, 3_000));

			await waitFor(async () => {
				const st = await loadPoolState(dataDir);
				return st.ok && st.value.entries.find((e) => e.rootKey === "acme/app#2")?.status === "running";
			}, 3_000);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2", "acme/app#2"]);
		} finally {
			await server.close();
			await rig.cleanup();
		}
	});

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
			dataDir,
			spawn: rig.spawn,
			pause: rig.pause,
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
			await setPoolMaxParallel({ dataDir, maxParallel: 3 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#10", resources: ["gpu"] });
			await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed, checkClosedRoots: false });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1", resources: ["gpu"] });
			await parkOn(dataDir, 2, ["acme/app#1"]);

			const rQueued = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed, checkClosedRoots: false });
			expect(rQueued.ok).toBe(true);
			if (!rQueued.ok) throw new Error(rQueued.error);
			expect(rQueued.value.state.entries.find((e) => e.rootKey === "acme/app#1")?.status).toBe("queued");
			expect(rQueued.value.state.entries.find((e) => e.rootKey === "acme/app#2")?.lastReason).toBe("waiting on: acme/app#1");
			expect(checked).toEqual([]);

			await rig.completeAndPurge(10);
			const rRunning = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed, checkClosedRoots: false });
			expect(rRunning.ok).toBe(true);
			if (!rRunning.ok) throw new Error(rRunning.error);
			expect(rRunning.value.state.entries.find((e) => e.rootKey === "acme/app#1")?.status).toBe("running");
			expect(rRunning.value.state.entries.find((e) => e.rootKey === "acme/app#2")?.lastReason).toBe("waiting on: acme/app#1");
			expect(checked).toEqual([]);

			const rRunningWithRootCheck = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed,
				checkClosedRoots: true,
			});
			expect(rRunningWithRootCheck.ok).toBe(true);
			expect(checked).not.toContain("acme/app#1");

			checked.length = 0;
			await rig.markStoppedAndExit(1);
			const rBlocked = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed, checkClosedRoots: false });
			expect(rBlocked.ok).toBe(true);
			if (!rBlocked.ok) throw new Error(rBlocked.error);
			expect(rBlocked.value.state.entries.find((e) => e.rootKey === "acme/app#1")?.status).toBe("stopped");
			expect(rBlocked.value.state.entries.find((e) => e.rootKey === "acme/app#2")?.lastReason).toBe("waiting on: acme/app#1");
			expect(checked).toEqual(["acme/app#1"]);

			checked.length = 0;
			const rBlockedSteady = await reconcilePool({ dataDir, spawn: rig.spawn, pause: rig.pause, isIssueClosed, checkClosedRoots: false });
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
			dataDir,
			isIssueClosed: async () => false,
			spawn: async (opts) => {
				spawned.push(opts.extraArgs);
				return { kind: "started", pid: process.pid, logPath: "/tmp/log" };
			},
			pause: async () => {},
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
			dataDir,
			spawn: rig.spawn,
			pause: rig.pause,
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
			dataDir,
			spawn: rig.spawn,
			pause: rig.pause,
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
			dataDir,
			spawn: rig.spawn,
			pause: rig.pause,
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
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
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

			expect((await tick(500))?.status).toBe("waiting_external_deps");
			closedIssues.add("ext/repo#1");
			expect((await tick(600))?.status).toBe("waiting_external_deps");
			expect(rig.spawned).toEqual([]);

			closedIssues.add("ext/repo#2");
			expect((await tick(700))?.status).toBe("running");
			expect(rig.spawned).toEqual(["acme/app#10"]);
			const after = await loadAgendaState(dataDir, agendaIdForRef(makeRef(10)));
			if (!after.ok || after.value === null) throw new Error("missing state");
			expect(after.value.order).toEqual(waiting.order);
			expect(after.value.items).toEqual(waiting.items);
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
			dataDir,
			spawn: rig.spawn,
			pause: rig.pause,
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

	test("preflightQueueAdd enforces graph lintErrors, merges meta resources/launch/external deps, and warns on unqueued OPEN deps", async () => {
		const dataDir = dir("preflight-queue-add");
		await enqueuePoolEntry({ dataDir, reference: "acme/app#1" });

		const makeGraph = (overrides: Partial<TallyGraph> = {}): TallyGraph => ({
			root: makeRef(10),
			rootKey: "acme/app#10",
			rootTitle: "Root",
			rootState: "OPEN",
			rootBody: `<!-- tally-conductor\nworkspace: /ws/meta\nresources:\n  - testbed:acceptance\nenv:\n  META_VAR: from-meta\n  SHARED: meta\n-->`,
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
			cliResources: ["gpu-0"],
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
		expect(ok.value.resources).toEqual(["testbed:acceptance", "gpu-0"]);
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
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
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
			expect(st2Text.stdout).toContain("order: acme/app#2 waits for ext/repo#99 from implement");
			expect(st2Text.stdout).toContain("waiting_external_deps [ext/repo#99]: 从 implement 开始等待前置 issue 关闭：ext/repo#99");
		} finally {
			await lock1.value.release();
		}
	});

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
			dataDir,
			spawn: rig.spawn,
			pause: rig.pause,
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
				resources: ["testbed:acceptance"],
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

			const tick1 = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed,
				now: () => 300,
			});
			expect(tick1.ok).toBe(true);
			if (!tick1.ok) throw new Error(tick1.error);
			const discEntry1 = tick1.value.state.entries.find((e) => e.rootKey === discovererKey);
			expect(discEntry1?.status).toBe("waiting_external_deps");
			expect(discEntry1?.resources).toEqual(["testbed:acceptance"]);
			const up1Entry1 = tick1.value.state.entries.find((e) => e.rootKey === up1Key);
			const up2Entry1 = tick1.value.state.entries.find((e) => e.rootKey === up2Key);
			expect(up1Entry1?.status).toBe("running");
			expect(up1Entry1?.resources).toEqual([]);
			expect(up2Entry1?.status).toBe("running");
			expect(up2Entry1?.resources).toEqual([]);
			expect(rig.spawned).toEqual([up1Key, up2Key]);

			await completeExternal(up1Ref);
			const tick2 = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed,
				now: () => 400,
			});
			expect(tick2.ok).toBe(true);
			if (!tick2.ok) throw new Error(tick2.error);
			expect(tick2.value.actions.some((a) => a.kind === "removed" && a.rootKey === up1Key)).toBe(true);
			expect(tick2.value.state.entries.find((e) => e.rootKey === discovererKey)?.status).toBe("waiting_external_deps");
			expect(rig.spawned).toEqual([up1Key, up2Key]);

			await completeExternal(up2Ref);
			const tick3 = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed,
				now: () => 500,
			});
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

	test("priority entries parse backward-compatibly, upgrade monotonically, auto-detect bug label in preflight, and show in CLI queue ls", async () => {
		const dataDir = dir("priority-codec-cli");
		const legacyParsed = parsePoolState({
			version: POOL_STATE_VERSION,
			maxParallel: 2,
			updatedAt: 100,
			entries: [
				{
					rootKey: "acme/app#1",
					after: [],
					resources: [],
					launch: EMPTY_LAUNCH,
					enqueuedAt: 100,
					status: "queued",
					startedAt: null,
					pausedForResource: null,
					pausedForResourceAt: null,
					lastReason: null,
					updatedAt: 100,
				},
			],
		});
		expect(legacyParsed.ok).toBe(true);
		if (!legacyParsed.ok) throw new Error(legacyParsed.error);
		expect(legacyParsed.value.entries[0]?.priority).toBe(false);

		const badPriority = parsePoolState({
			version: POOL_STATE_VERSION,
			maxParallel: 2,
			updatedAt: 100,
			entries: [
				{
					rootKey: "acme/app#1",
					priority: "yes",
					after: [],
					resources: [],
					launch: EMPTY_LAUNCH,
					enqueuedAt: 100,
					status: "queued",
					startedAt: null,
					pausedForResource: null,
					pausedForResourceAt: null,
					lastReason: null,
					updatedAt: 100,
				},
			],
		});
		expect(badPriority.ok).toBe(false);

		const first = await enqueuePoolEntry({ dataDir, reference: "acme/app#10", now: () => 100 });
		expect(first.ok && first.value.entry.priority).toBe(false);
		const upgraded = await enqueuePoolEntry({ dataDir, reference: "acme/app#10", priority: true, now: () => 200 });
		expect(upgraded.ok && upgraded.value.entry.priority).toBe(true);
		const kept = await enqueuePoolEntry({ dataDir, reference: "acme/app#10", now: () => 300 });
		expect(kept.ok && kept.value.entry.priority).toBe(true);

		const bugGraph: TallyGraph = {
			root: makeRef(20),
			rootKey: "acme/app#20",
			rootTitle: "Urgent bug",
			rootState: "OPEN",
			rootLabels: ["ghc", "BUG"],
			rootBody: "",
			rootDependsOn: [],
			isTree: false,
			transitBranch: "tree/acme-app-20",
			repos: [{ owner: "acme", name: "app" }],
			plannedRepos: [{ owner: "acme", name: "app" }],
			nodes: [],
			integrationNode: null,
			lintErrors: [],
		};
		const preflightBug = await preflightQueueAdd({
			dataDir,
			reference: "acme/app#20",
			cliLaunch: EMPTY_LAUNCH,
			deps: { loadGraph: async () => bugGraph },
		});
		expect(preflightBug.ok).toBe(true);
		if (!preflightBug.ok) throw new Error(preflightBug.error);
		expect(preflightBug.value.priority).toBe(true);

		const preflightFlag = await preflightQueueAdd({
			dataDir,
			reference: "acme/app#21",
			cliPriority: true,
			cliLaunch: EMPTY_LAUNCH,
			skipPreflight: true,
		});
		expect(preflightFlag.ok).toBe(true);
		if (!preflightFlag.ok) throw new Error(preflightFlag.error);
		expect(preflightFlag.value.priority).toBe(true);

		const configPath = join(dataDir, "conductor.yml");
		writeFileSync(configPath, `dataDir: ${JSON.stringify(dataDir)}\nlauncher:\n  linkPort: 1\n`);
		const cliAdd = await runCli(["queue", "add", "acme/app#30", "--priority", "--config", configPath, "--json"]);
		expect(cliAdd.code).toBe(0);
		expect(JSON.parse(cliAdd.stdout).entry.priority).toBe(true);

		const cliLs = await runCli(["queue", "ls", "--config", configPath]);
		expect(cliLs.code).toBe(0);
		expect(cliLs.stdout).toContain("acme/app#30\tstatus=queued\tpriority=true");
	});

	test("priority bug entry uses express slot headroom while maxParallel is full of waiting_merge_queue tasks, wakes discoverer, and wins resource contention over non-priority entries", async () => {
		const dataDir = dir("priority-headroom-and-resource");
		const rig = createFakeDaemonRig(dataDir);
		const closedIssues = new Set<string>();
		const isIssueClosed = async (r: Ref): Promise<boolean> => closedIssues.has(refKey(r));
		const completeRef = async (r: Ref): Promise<void> => {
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
			await setPoolMaxParallel({ dataDir, maxParallel: 2, now: () => 10 });

			const reg1Ref = makeRef(1);
			const reg2Ref = makeRef(2);
			const discovererRef = makeRef(3);
			const regQueuedRef = makeRef(4);
			const bugRef = makeRef(99, "acme", "other");

			await enqueuePoolEntry({ dataDir, reference: refKey(reg1Ref), now: () => 20 });
			await enqueuePoolEntry({ dataDir, reference: refKey(reg2Ref), now: () => 30 });

			const boot = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed,
				now: () => 40,
			});
			expect(boot.ok).toBe(true);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2"]);

			for (const r of [reg1Ref, reg2Ref]) {
				const st = makeState(r.number);
				await saveAgendaState(dataDir, {
					...st,
					transit: {
						...st.transit,
						stage: { kind: "waiting_merge_queue", prs: [`acme/app#${r.number + 100} (label:queued_for_turn)`] },
						updatedAt: 45,
					},
				});
			}

			const discState = parked(makeState(3), [refKey(bugRef)], 50);
			await saveAgendaState(dataDir, discState);
			await enqueuePoolEntry({ dataDir, reference: refKey(discovererRef), now: () => 50 });
			await enqueuePoolEntry({ dataDir, reference: refKey(regQueuedRef), now: () => 55 });
			await enqueuePoolEntry({ dataDir, reference: refKey(bugRef), priority: true, now: () => 60 });

			const expressTick = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed,
				now: () => 70,
			});
			expect(expressTick.ok).toBe(true);
			if (!expressTick.ok) throw new Error(expressTick.error);
			expect(expressTick.value.activeCount).toBe(3);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2", "acme/other#99"]);
			expect(expressTick.value.state.entries.find((e) => e.rootKey === "acme/other#99")?.status).toBe("running");
			expect(expressTick.value.state.entries.find((e) => e.rootKey === "acme/app#4")?.status).toBe("queued");
			expect(expressTick.value.state.entries.find((e) => e.rootKey === "acme/app#4")?.lastReason).toContain("waiting for slot");
			expect(expressTick.value.state.entries.find((e) => e.rootKey === "acme/app#3")?.status).toBe("waiting_external_deps");

			await completeRef(bugRef);
			await completeRef(reg2Ref);

			const wakeTick = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed,
				now: () => 100,
			});
			expect(wakeTick.ok).toBe(true);
			if (!wakeTick.ok) throw new Error(wakeTick.error);
			expect(wakeTick.value.actions.some((a) => a.kind === "removed" && a.rootKey === "acme/other#99")).toBe(true);
			expect(wakeTick.value.actions.some((a) => a.kind === "started" && a.rootKey === "acme/app#3")).toBe(true);
			expect(wakeTick.value.state.entries.find((e) => e.rootKey === "acme/app#3")?.status).toBe("running");

			const resDir = dir("priority-resource-contention");
			const resRig = createFakeDaemonRig(resDir);
			try {
				await setPoolMaxParallel({ dataDir: resDir, maxParallel: 2, now: () => 10 });
				expect((await enqueuePoolEntry({ dataDir: resDir, reference: "acme/app#50", resources: ["testbed"], now: () => 20 })).ok).toBe(
					true,
				);
				expect((await enqueuePoolEntry({ dataDir: resDir, reference: "acme/app#51", resources: ["testbed"], now: () => 30 })).ok).toBe(
					true,
				);
				const holderTick = await reconcilePool({
					dataDir: resDir,
					spawn: resRig.spawn,
					pause: resRig.pause,
					isIssueClosed: async () => false,
					now: () => 40,
				});
				expect(holderTick.ok).toBe(true);
				expect(resRig.spawned).toEqual(["acme/app#50"]);

				expect(
					(
						await enqueuePoolEntry({
							dataDir: resDir,
							reference: "acme/other#52",
							resources: ["testbed"],
							priority: true,
							now: () => 50,
						})
					).ok,
				).toBe(true);

				const blockedWhileHeld = await reconcilePool({
					dataDir: resDir,
					spawn: resRig.spawn,
					pause: resRig.pause,
					isIssueClosed: async () => false,
					now: () => 60,
				});
				expect(blockedWhileHeld.ok).toBe(true);
				if (!blockedWhileHeld.ok) throw new Error(blockedWhileHeld.error);
				expect(resRig.spawned).toEqual(["acme/app#50"]);
				expect(blockedWhileHeld.value.state.entries.find((e) => e.rootKey === "acme/other#52")?.lastReason).toContain(
					"waiting on resource testbed (held by acme/app#50)",
				);

				await resRig.completeAndPurge(50);
				const raceTick = await reconcilePool({
					dataDir: resDir,
					spawn: resRig.spawn,
					pause: resRig.pause,
					isIssueClosed: async () => false,
					now: () => 80,
				});
				expect(raceTick.ok).toBe(true);
				if (!raceTick.ok) throw new Error(raceTick.error);
				expect(resRig.spawned).toEqual(["acme/app#50", "acme/other#52"]);
				expect(raceTick.value.state.entries.find((e) => e.rootKey === "acme/other#52")?.status).toBe("running");
				expect(raceTick.value.state.entries.find((e) => e.rootKey === "acme/app#51")?.status).toBe("queued");
				expect(raceTick.value.state.entries.find((e) => e.rootKey === "acme/app#51")?.lastReason).toContain(
					"waiting on resource testbed (held by acme/other#52)",
				);
			} finally {
				await resRig.cleanup();
			}
		} finally {
			await rig.cleanup();
		}
	});

	test("soft reservations protect woken paused_for_resource trees during 2PL reacquisition, expire on TTL, and clear on removal/block", async () => {
		const dataDir = dir("reservations-lifecycle");
		const rig = createFakeDaemonRig(dataDir);
		try {
			const legacyNoRes = parsePoolState({
				version: POOL_STATE_VERSION,
				maxParallel: 2,
				entries: [],
				updatedAt: 1,
			});
			expect(legacyNoRes.ok).toBe(true);
			if (!legacyNoRes.ok) throw new Error(legacyNoRes.error);
			expect(legacyNoRes.value.reservations).toEqual({});

			const badRes = parsePoolState({
				version: POOL_STATE_VERSION,
				maxParallel: 2,
				entries: [],
				reservations: { "testbed:acceptance": { rootKey: "acme/app#1", reservedAt: 10 } },
				updatedAt: 1,
			});
			expect(badRes.ok).toBe(false);

			await setPoolMaxParallel({ dataDir, maxParallel: 4, now: () => 10 });
			expect((await enqueuePoolEntry({ dataDir, reference: "acme/app#1", resources: ["testbed:acceptance"], now: () => 20 })).ok).toBe(
				true,
			);
			expect((await enqueuePoolEntry({ dataDir, reference: "acme/app#2", resources: ["testbed:acceptance"], now: () => 30 })).ok).toBe(
				true,
			);
			expect((await enqueuePoolEntry({ dataDir, reference: "acme/app#3", resources: ["testbed:acceptance"], now: () => 40 })).ok).toBe(
				true,
			);

			const boot = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed: async () => false,
				now: () => 50,
			});
			expect(boot.ok).toBe(true);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2", "acme/app#3"]);

			await saveAgendaState(
				dataDir,
				withTransit(makeState(1), { kind: "collecting_evidence", target: "acme/app#1", reasons: ["need"], nextActions: [] }, 60),
			);
			await saveAgendaState(
				dataDir,
				withTransit(makeState(2), { kind: "collecting_evidence", target: "acme/app#2", reasons: ["need"], nextActions: [] }, 70),
			);
			await saveAgendaState(dataDir, withTransit(makeState(3), { kind: "waiting_ci", reasons: ["ci"] }, 75));

			const contend = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed: async () => false,
				now: () => 80,
			});
			expect(contend.ok).toBe(true);
			expect(rig.paused).toEqual(["acme/app#2"]);
			expect(await hasResourceWaiters(dataDir, ["testbed"], "acme/app#1")).toBe(true);
			expect(await hasResourceWaiters(dataDir, ["gpu"], "acme/app#1")).toBe(false);

			await saveAgendaState(dataDir, withTransit(makeState(1), { kind: "publishing_evidence", target: "acme/app#1", reason: "ok" }, 100));

			const wake2 = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed: async () => false,
				now: () => 110,
			});
			expect(wake2.ok).toBe(true);
			if (!wake2.ok) throw new Error(wake2.error);
			expect(wake2.value.actions.some((a) => a.kind === "resumed_from_resource" && a.rootKey === "acme/app#2")).toBe(true);
			expect(wake2.value.state.reservations?.testbed).toEqual([{ rootKey: "acme/app#2", reservedAt: 110 }]);

			await saveAgendaState(dataDir, withTransit(makeState(2), { kind: "beginning_queue_transaction", prs: [makeRef(20)] }, 120));

			const hijackAttempt = await tryClaimOrDeferResources(dataDir, "acme/app#3", ["testbed:acceptance"], 130);
			expect(hijackAttempt.ok).toBe(true);
			if (!hijackAttempt.ok) throw new Error(hijackAttempt.error);
			expect(hijackAttempt.value).toEqual({
				kind: "deferred",
				resourceName: "testbed",
				resourceRaw: "testbed:acceptance",
				holder: "acme/app#2",
			});

			const ownerClaim = await tryClaimOrDeferResources(dataDir, "acme/app#2", ["testbed:acceptance"], 140);
			expect(ownerClaim.ok).toBe(true);
			if (!ownerClaim.ok) throw new Error(ownerClaim.error);
			expect(ownerClaim.value).toEqual({ kind: "claimed", heldResourceNames: ["testbed"] });
			const afterConsume = await loadPoolState(dataDir);
			expect(afterConsume.ok && afterConsume.value.reservations?.testbed).toBeUndefined();

			const poolBeforeTtl = await loadPoolState(dataDir);
			if (!poolBeforeTtl.ok) throw new Error(poolBeforeTtl.error);
			await savePoolState(dataDir, {
				...poolBeforeTtl.value,
				reservations: { testbed: [{ rootKey: "acme/app#2", reservedAt: 1_000 }] },
			});
			const expiredTick = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed: async () => false,
				reservationTtlMs: 500,
				now: () => 2_000,
			});
			expect(expiredTick.ok).toBe(true);
			if (!expiredTick.ok) throw new Error(expiredTick.error);
			expect(expiredTick.value.state.reservations?.testbed).toBeUndefined();

			const poolBeforeRm = await loadPoolState(dataDir);
			if (!poolBeforeRm.ok) throw new Error(poolBeforeRm.error);
			await savePoolState(dataDir, {
				...poolBeforeRm.value,
				reservations: { testbed: [{ rootKey: "acme/app#2", reservedAt: 2_100 }] },
			});
			const removed = await removePoolEntry({ dataDir, reference: "acme/app#2", now: () => 2_200 });
			expect(removed.ok && removed.value.removed).toBe(true);
			expect(removed.ok && removed.value.state.reservations?.testbed).toBeUndefined();
		} finally {
			await rig.cleanup();
		}
	});

	test("enqueuePoolEntry, preflightQueueAdd, and tryAcquireDynamicResources enforce cross-pool resource scopes, repoResources defaults, and monotonic union", async () => {
		const dataDir = dir("scope-and-defaults");
		const repoResources = { "acme/e2e": ["testbed:acceptance"] };

		const added1 = await enqueuePoolEntry({
			dataDir,
			reference: "acme/e2e#10",
			repoResources,
			now: () => 100,
		});
		expect(added1.ok).toBe(true);
		if (!added1.ok) throw new Error(added1.error);
		expect(added1.value.entry.resources).toEqual(["testbed:acceptance"]);

		const unioned = await enqueuePoolEntry({
			dataDir,
			reference: "acme/e2e#10",
			resources: ["gpu-0:acceptance"],
			now: () => 110,
		});
		expect(unioned.ok).toBe(true);
		if (!unioned.ok) throw new Error(unioned.error);
		expect(unioned.value.entry.resources).toEqual(["testbed:acceptance", "gpu-0:acceptance"]);

		const conflictTransit = await enqueuePoolEntry({
			dataDir,
			reference: "acme/app#11",
			resources: ["testbed:transit"],
			now: () => 120,
		});
		expect(conflictTransit.ok).toBe(false);
		if (conflictTransit.ok) throw new Error("expected scope conflict");
		expect(conflictTransit.error).toContain("conflicting resource scopes");

		const conflictWhole = await preflightQueueAdd({
			dataDir,
			reference: "acme/app#12",
			cliResources: ["testbed"],
			cliLaunch: EMPTY_LAUNCH,
			skipPreflight: true,
		});
		expect(conflictWhole.ok).toBe(false);

		const preflightWithDefaults = await preflightQueueAdd({
			dataDir,
			reference: "acme/e2e#13",
			repoResources,
			cliLaunch: EMPTY_LAUNCH,
			skipPreflight: true,
		});
		expect(preflightWithDefaults.ok).toBe(true);
		if (!preflightWithDefaults.ok) throw new Error(preflightWithDefaults.error);
		expect(preflightWithDefaults.value.resources).toEqual(["testbed:acceptance"]);

		const dynConflict = await tryAcquireDynamicResources(dataDir, "acme/app#14", ["testbed:transit"], EMPTY_LAUNCH, 130);
		expect(dynConflict.ok).toBe(false);
		if (dynConflict.ok) throw new Error("expected dynamic scope conflict");
		expect(dynConflict.error).toContain("conflicting resource scopes");
	});

	test("a held resource is reported without parking the agenda or changing the pool when deferring is not allowed", async () => {
		const dataDir = dir("would-defer");
		await saveAgendaState(dataDir, { ...makeState(21, { resources: ["testbed"] }), status: "running" });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#21", resources: ["testbed"] });
		const holder = await acquireAgendaLock(dataDir, "acme__app__21", "acme/app#21");
		if (!holder.ok) throw new Error("lock is held");
		try {
			const before = await loadPoolState(dataDir);
			const ask = (mayDefer: boolean) => tryAcquireDynamicResources(dataDir, "acme/app#22", ["testbed"], EMPTY_LAUNCH, 200, { mayDefer });
			expect(await ask(false)).toEqual({ ok: true, value: { kind: "would_defer" } });
			expect(await loadPoolState(dataDir)).toEqual(before);
			expect(await ask(true)).toMatchObject({ ok: true, value: { kind: "deferred", holder: "acme/app#21" } });
			expect(await loadPoolState(dataDir)).not.toEqual(before);
		} finally {
			await holder.value.release();
		}
	});

	test("haltAgenda releaseLocks releases uncommitted 2PL locks on resource pause while preserving default pause, and CLI ls/queue ls --json expose observability metrics", async () => {
		const dataDir = dir("halt-release-and-cli-metrics");
		const r = makeRef(42);
		const stBase = makeState(42, {
			resources: ["testbed:acceptance"],
		});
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
				resourceHeldSince: 1_700_000_000_000,
			},
		};
		await saveAgendaState(dataDir, stWithMetrics);
		await enqueuePoolEntry({ dataDir, reference: refKey(r), resources: ["testbed:acceptance"], now: () => 100 });

		const configPath = join(dataDir, "conductor.yml");
		writeFileSync(configPath, `dataDir: ${JSON.stringify(dataDir)}\nlauncher:\n  linkPort: 1\n`);

		const lsJson = await runCli(["ls", "--config", configPath, "--json"]);
		expect(lsJson.code).toBe(0);
		const lsRows = JSON.parse(lsJson.stdout) as Array<{
			rootKey: string;
			resources: string[];
			acceptanceCycles: number;
			dynamicFindings: number;
			resourceHeldSince: number | null;
		}>;
		expect(lsRows[0]).toMatchObject({
			rootKey: "acme/app#42",
			resources: ["testbed:acceptance"],
			acceptanceCycles: 2,
			dynamicFindings: 3,
			resourceHeldSince: 1_700_000_000_000,
		});

		const queueLsJson = await runCli(["queue", "ls", "--config", configPath, "--json"]);
		expect(queueLsJson.code).toBe(0);
		const queueParsed = JSON.parse(queueLsJson.stdout) as {
			entries: Array<{
				rootKey: string;
				acceptanceCycles: number;
				dynamicFindings: number;
				resourceHeldSince: number | null;
			}>;
		};
		expect(queueParsed.entries[0]).toMatchObject({
			rootKey: "acme/app#42",
			acceptanceCycles: 2,
			dynamicFindings: 3,
			resourceHeldSince: 1_700_000_000_000,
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

		const forcedResourcePause = await haltAgenda({
			dataDir,
			ref: r,
			mode: "pause",
			force: false,
			graceMs: 1_000,
			releaseLocks: true,
			contract: fakeContract,
		});
		expect(forcedResourcePause.kind).toBe("paused");
		expect(released).toEqual(["acme/app#900", "acme/app#900"]);
	});

	test("regression #1: reconcilePool preserves paused_for_resource while deferring daemon is alive and auto-resumes via state.pausedForResource after exit", async () => {
		const dataDir = dir("reg1-defer-race");
		const rig = createFakeDaemonRig(dataDir);
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 4, now: () => 10 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1", resources: ["testbed:acceptance"], now: () => 20 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#2", resources: ["testbed:acceptance"], now: () => 30 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#3", resources: ["testbed:acceptance"], now: () => 35 });

			const boot = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed: async () => false,
				now: () => 40,
			});
			expect(boot.ok).toBe(true);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2", "acme/app#3"]);

			await saveAgendaState(
				dataDir,
				withTransit(makeState(1), { kind: "collecting_evidence", target: "acme/app#1", reasons: ["need"], nextActions: [] }, 50),
			);
			await saveAgendaState(dataDir, withTransit(makeState(2), { kind: "waiting_ci", reasons: ["ci"] }, 55));
			await saveAgendaState(dataDir, withTransit(makeState(3), { kind: "waiting_ci", reasons: ["ci"] }, 56));

			const defer2 = await tryClaimOrDeferResources(dataDir, "acme/app#2", ["testbed:acceptance"], 60);
			expect(defer2.ok && defer2.value.kind === "deferred").toBe(true);

			const tickWhileAlive = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed: async () => false,
				now: () => 70,
			});
			expect(tickWhileAlive.ok).toBe(true);
			if (!tickWhileAlive.ok) throw new Error(tickWhileAlive.error);
			const entry2Alive = tickWhileAlive.value.state.entries.find((e) => e.rootKey === "acme/app#2");
			expect(entry2Alive?.status).toBe("paused_for_resource");
			expect(entry2Alive?.pausedForResource).toBe("testbed:acceptance");

			await saveAgendaState(dataDir, withTransit(makeState(1), { kind: "publishing_evidence", target: "acme/app#1", reason: "ok" }, 75));
			const tickFreeWhileStillExiting = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed: async () => false,
				now: () => 80,
			});
			expect(tickFreeWhileStillExiting.ok).toBe(true);
			if (!tickFreeWhileStillExiting.ok) throw new Error(tickFreeWhileStillExiting.error);
			expect(tickFreeWhileStillExiting.value.actions.some((a) => a.kind === "resumed_from_resource")).toBe(false);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2", "acme/app#3"]);

			const bLock = rig.active.get("acme/app#2");
			if (bLock !== undefined) {
				await bLock.lock.release();
				rig.active.delete("acme/app#2");
			}
			await saveAgendaState(dataDir, pauseAgenda(makeState(2), 85, "testbed:acceptance"));

			await saveAgendaState(
				dataDir,
				withTransit(makeState(1), { kind: "collecting_evidence", target: "acme/app#1", reasons: ["still"], nextActions: [] }, 86),
			);
			const poolStale = await loadPoolState(dataDir);
			if (!poolStale.ok) throw new Error(poolStale.error);
			await savePoolState(dataDir, {
				...poolStale.value,
				entries: poolStale.value.entries.map((e) =>
					e.rootKey === "acme/app#2" ? { ...e, status: "running", pausedForResource: null, pausedForResourceAt: null } : e,
				),
			});

			const manualLock = rig.active.get("acme/app#3");
			if (manualLock !== undefined) {
				await manualLock.lock.release();
				rig.active.delete("acme/app#3");
			}
			await saveAgendaState(dataDir, pauseAgenda(makeState(3), 87));

			const reconcileAfterExit = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed: async () => false,
				now: () => 90,
			});
			expect(reconcileAfterExit.ok).toBe(true);
			if (!reconcileAfterExit.ok) throw new Error(reconcileAfterExit.error);
			const entry2Recovered = reconcileAfterExit.value.state.entries.find((e) => e.rootKey === "acme/app#2");
			expect(entry2Recovered?.status).toBe("paused_for_resource");
			expect(entry2Recovered?.pausedForResource).toBe("testbed:acceptance");
			const entry3Manual = reconcileAfterExit.value.state.entries.find((e) => e.rootKey === "acme/app#3");
			expect(entry3Manual?.status).toBe("paused");

			await saveAgendaState(dataDir, withTransit(makeState(1), { kind: "publishing_evidence", target: "acme/app#1", reason: "ok" }, 100));
			const wakeTick = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed: async () => false,
				now: () => 110,
			});
			expect(wakeTick.ok).toBe(true);
			if (!wakeTick.ok) throw new Error(wakeTick.error);
			expect(wakeTick.value.actions.some((a) => a.kind === "resumed_from_resource" && a.rootKey === "acme/app#2")).toBe(true);
			expect(wakeTick.value.state.entries.find((e) => e.rootKey === "acme/app#3")?.status).toBe("paused");
		} finally {
			await rig.cleanup();
		}
	});

	test("regression #2: pruneReservations preserves soft reservation during paused-to-running startup window while agenda.lock is held and drops it on death", async () => {
		const dataDir = dir("reg2-startup-window");
		const rig = createFakeDaemonRig(dataDir);
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 4, now: () => 10 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1", resources: ["testbed:acceptance"], now: () => 20 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#2", resources: ["testbed:acceptance"], now: () => 30 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#3", resources: ["testbed:acceptance"], now: () => 40 });

			const boot = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed: async () => false,
				now: () => 50,
			});
			expect(boot.ok).toBe(true);

			await saveAgendaState(
				dataDir,
				withTransit(makeState(1), { kind: "collecting_evidence", target: "acme/app#1", reasons: ["need"], nextActions: [] }, 60),
			);
			await saveAgendaState(
				dataDir,
				withTransit(makeState(2), { kind: "collecting_evidence", target: "acme/app#2", reasons: ["need"], nextActions: [] }, 70),
			);
			await saveAgendaState(dataDir, withTransit(makeState(3), { kind: "waiting_ci", reasons: ["ci"] }, 75));

			const contend = await reconcilePool({
				dataDir,
				spawn: rig.spawn,
				pause: rig.pause,
				isIssueClosed: async () => false,
				now: () => 80,
			});
			expect(contend.ok).toBe(true);
			await saveAgendaState(dataDir, pauseAgenda(makeState(2), 90, "testbed:acceptance"));
			await saveAgendaState(dataDir, withTransit(makeState(1), { kind: "publishing_evidence", target: "acme/app#1", reason: "ok" }, 100));

			const spawnKeepingPausedState: PoolReconcileOptions["spawn"] = async (opts) => {
				if (opts.reference !== "acme/app#2") return rig.spawn(opts);
				const r2 = makeRef(2);
				const id2 = agendaIdForRef(r2);
				const lock = await acquireAgendaLock(dataDir, id2, opts.reference);
				if (!lock.ok) throw new Error("failed to acquire lock for #2");
				rig.active.set(opts.reference, { lock: lock.value, spawnOpts: opts });
				rig.spawned.push(opts.reference);
				return { kind: "started", pid: process.pid, logPath: lock.value.info.logPath };
			};

			const wake = await reconcilePool({
				dataDir,
				spawn: spawnKeepingPausedState,
				pause: rig.pause,
				isIssueClosed: async () => false,
				now: () => 110,
			});
			expect(wake.ok).toBe(true);
			if (!wake.ok) throw new Error(wake.error);
			expect(wake.value.state.reservations?.testbed).toEqual([{ rootKey: "acme/app#2", reservedAt: 110 }]);

			const state2BeforeRewrite = await loadAgendaState(dataDir, agendaIdForRef(makeRef(2)));
			expect(state2BeforeRewrite.ok && state2BeforeRewrite.value?.status).toBe("paused");
			expect(state2BeforeRewrite.ok && state2BeforeRewrite.value?.pausedForResource).toBe("testbed:acceptance");

			const tickDuringBootWindow = await reconcilePool({
				dataDir,
				spawn: spawnKeepingPausedState,
				pause: rig.pause,
				isIssueClosed: async () => false,
				now: () => 120,
			});
			expect(tickDuringBootWindow.ok).toBe(true);
			if (!tickDuringBootWindow.ok) throw new Error(tickDuringBootWindow.error);
			expect(tickDuringBootWindow.value.state.reservations?.testbed).toEqual([{ rootKey: "acme/app#2", reservedAt: 110 }]);

			const hijack = await tryClaimOrDeferResources(dataDir, "acme/app#3", ["testbed:acceptance"], 125);
			expect(hijack.ok).toBe(true);
			if (!hijack.ok) throw new Error(hijack.error);
			expect(hijack.value).toEqual({
				kind: "deferred",
				resourceName: "testbed",
				resourceRaw: "testbed:acceptance",
				holder: "acme/app#2",
			});

			const bLock = rig.active.get("acme/app#2");
			if (bLock !== undefined) {
				await bLock.lock.release();
				rig.active.delete("acme/app#2");
			}
			const claimAfterDeath = await tryClaimOrDeferResources(dataDir, "acme/app#3", ["testbed:acceptance"], 130);
			expect(claimAfterDeath.ok).toBe(true);
			if (!claimAfterDeath.ok) throw new Error(claimAfterDeath.error);
			expect(claimAfterDeath.value).toEqual({ kind: "claimed", heldResourceNames: ["testbed"] });
		} finally {
			await rig.cleanup();
		}
	});

	test("regression #3: isHoldingResource recognizes ActiveSeat.heldResources on non-acceptance seats", () => {
		const spec = parseResourceSpec("testbed:acceptance");
		expect(spec.ok).toBe(true);
		if (!spec.ok) return;
		const deliverState: AgendaState = {
			...makeState(1),
			activeSeats: {
				s1: {
					seatId: "s1",
					targetKey: "acme/app#1",
					role: "deliver",
					harness: { kind: "omp", profile: "tally" },
					repo: "acme/app",
					folder: "/tmp",
					worktree: "/tmp/wt",
					sessionId: null,
					pid: 123,
					revision: 1,
					startedAt: 50,
					heldResources: ["testbed"],
				},
			},
		};
		expect(isHoldingResource(spec.value, deliverState)).toBe(true);
		const releasedState: AgendaState = { ...deliverState, activeSeats: {} };
		expect(isHoldingResource(spec.value, releasedState)).toBe(false);
	});

	test("pool.json preserves optional launch.autoReplayEvidence and preflightQueueAdd/enqueuePoolEntry apply workspace conductor.yml precedence", async () => {
		const dataDir = dir("pool-workspace-config");
		const wsDir = dir("ws-with-config");
		mkdirSync(join(wsDir, ".tally"), { recursive: true });
		writeFileSync(
			join(wsDir, ".tally", "conductor.yml"),
			[
				"autoReplayEvidence: false",
				"harness: omp:ws-profile",
				"env:",
				"  WS_VAR: from-ws",
				"  SHARED: from-ws",
				"repoResources:",
				"  acme/app:",
				"    - testbed:acceptance",
			].join("\n"),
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
			repoResources: { "acme/app": ["legacy:acceptance"] },
			cliLaunch: EMPTY_LAUNCH,
			deps: { loadGraph: async () => makeGraph(`<!-- tally-conductor\nworkspace: ${wsDir}\n-->`) },
		});
		expect(fromWorkspace.ok).toBe(true);
		if (!fromWorkspace.ok) throw new Error(fromWorkspace.error);
		expect(fromWorkspace.value.resources).toEqual(["testbed:acceptance"]);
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
		expect(added.value.entry.resources).toEqual(["testbed:acceptance"]);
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
			dataDir,
			now: () => 200,
			spawn: async (opts) => {
				spawnedArgs.push(opts.extraArgs);
				return { kind: "started", pid: 4321, logPath: "/tmp/l.log" };
			},
			pause: async () => {},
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
			dataDir,
			now: () => 40,
			spawn: async (opts) => {
				spawnedByRef.set(opts.reference, opts.extraArgs);
				return { kind: "started", pid: 5000 + spawnedByRef.size, logPath: "/tmp/l.log" };
			},
			pause: async () => {},
		});
		expect(tick.ok).toBe(true);
		expect(spawnedByRef.get("acme/app#1")).toEqual([]);
		expect(spawnedByRef.get("acme/app#2")).toEqual(["--no-auto-replay-evidence", "--env", "CLI_VAR=yes"]);
	});
});

describe("pool dependency cycle detection and read-only resource peek", () => {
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

			const tick1 = await reconcilePool({
				dataDir,
				now: () => 30,
				isIssueClosed,
				spawn: rig.spawn,
				pause: rig.pause,
			});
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

			const tick2 = await reconcilePool({
				dataDir,
				now: () => 60,
				isIssueClosed,
				spawn: rig.spawn,
				pause: rig.pause,
			});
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
				dataDir,
				isIssueClosed: async () => false,
				spawn: rig.spawn,
				pause: rig.pause,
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

	test.each(["lab:transit", "lab"])(
		"a tree that starts only to tell its lead of a prerequisite takes no turn for %s and holds nobody up",
		async (resource) => {
			const dataDir = dir(`notice-needs-no-resource-${resource.replace(":", "-")}`);
			const rig = createFakeDaemonRig(dataDir);
			const tick = async () => {
				const result = await reconcilePool({
					dataDir,
					isIssueClosed: async () => false,
					spawn: rig.spawn,
					pause: rig.pause,
					checkClosedRoots: false,
				});
				if (!result.ok) throw new Error(result.error);
				return new Map(result.value.state.entries.map((e) => [e.rootKey, e]));
			};
			const merged = (num: number) => ({
				[`acme/app#${num}`]: {
					...newItem(`acme/app#${num}`, 100),
					stage: { kind: "merged_to_transit" as const, mergeCommit: "abc1234", prNumber: 55 },
				},
			});
			try {
				await setPoolMaxParallel({ dataDir, maxParallel: 4 });
				for (const num of [1, 2, 3]) await enqueuePoolEntry({ dataDir, reference: `acme/app#${num}`, resources: [resource] });
				const using = withTransit(
					makeState(1, { resources: [resource], items: merged(1) }),
					{ kind: "waiting_ci", reasons: ["test"] },
					150,
				);
				await saveAgendaState(dataDir, {
					...pauseAgenda({ ...using, transit: { ...using.transit, heldResources: ["lab"] } }, 150),
					pausedForResource: resource,
				});
				await saveAgendaState(dataDir, { ...pauseAgenda(makeState(3, { resources: [resource] }), 300), pausedForResource: resource });
				const waits = parked(makeState(2, { resources: [resource], items: merged(2) }), ["ext/repo#1"], 200);
				await saveAgendaState(dataDir, { ...waits, order: { ...waits.order, told: {} } });

				const first = await tick();
				expect([...rig.spawned].sort()).toEqual(["acme/app#1", "acme/app#2"]);
				expect(first.get("acme/app#3")).toMatchObject({ status: "paused_for_resource", overtaken: 0 });

				await rig.completeAndPurge(1);
				const second = await tick();
				expect(rig.paused).toEqual([]);
				expect(second.get("acme/app#2")?.status).toBe("running");
				expect(second.get("acme/app#3")?.status).toBe("running");
			} finally {
				await rig.cleanup();
			}
		},
	);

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
				dataDir,
				isIssueClosed: async (r) => {
					checked.push(refKey(r));
					return refKey(r) === "acme/app#11";
				},
				spawn: rig.spawn,
				pause: rig.pause,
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

	test("a prerequisite that has closed gives the tree it belonged to no priority", async () => {
		const dataDir = dir("closed-prerequisite-rank");
		const rig = createFakeDaemonRig(dataDir);
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 1 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#5", now: () => 1 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1", now: () => 2 });
			await saveAgendaState(
				dataDir,
				makeState(1, {
					items: {
						"acme/app#11": { ...newItem("acme/app#11", 100), stage: { kind: "done" } },
						"acme/app#12": newItem("acme/app#12", 100),
					},
				}),
			);
			await parkOn(dataDir, 2, ["acme/app#11", "ext/repo#9"]);
			const result = await reconcilePool({
				dataDir,
				isIssueClosed: async (r) => refKey(r) === "acme/app#11",
				spawn: rig.spawn,
				pause: rig.pause,
				checkClosedRoots: false,
			});
			if (!result.ok) throw new Error(result.error);
			expect(rig.spawned).toEqual(["acme/app#5"]);
		} finally {
			await rig.cleanup();
		}
	});

	test("a parked tree with an undelivered notice waits for the next round of its lead and then starts with it", async () => {
		const dataDir = dir("notice-after-backoff");
		const rig = createFakeDaemonRig(dataDir);
		const tick = async (at: number) => {
			const result = await reconcilePool({
				dataDir,
				isIssueClosed: async () => false,
				spawn: rig.spawn,
				pause: rig.pause,
				checkClosedRoots: false,
				now: () => at,
			});
			if (!result.ok) throw new Error(result.error);
		};
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 1 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1" });
			const waits = parked(makeState(1), ["ext/repo#1"], 100);
			const notices = [
				{ id: "n1", at: 100, kind: "must_wait" as const, waits: [{ issue: "acme/app#1", on: "ext/repo#1", step: "implement" as const }] },
			];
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

	test("a tree reaching acceptance yields a free resource to a tree that has waited longer, unless it holds it or outranks the waiter", async () => {
		const dataDir = dir("resource-queue-order");
		const testbed = ["testbed:acceptance"];
		await setPoolMaxParallel({ dataDir, maxParallel: 4 });
		for (const num of [1, 2, 3]) await enqueuePoolEntry({ dataDir, reference: `acme/app#${num}`, resources: testbed });
		const loaded = await loadPoolState(dataDir);
		if (!loaded.ok) throw new Error(loaded.error);
		const waitingSince: Record<string, number> = { "acme/app#1": 200, "acme/app#2": 100 };
		await savePoolState(dataDir, {
			...loaded.value,
			entries: loaded.value.entries.map((e): PoolEntry => {
				const at = waitingSince[e.rootKey];
				return at === undefined
					? { ...e, status: "running", startedAt: 50 }
					: { ...e, status: "paused_for_resource", pausedForResource: "testbed:acceptance", pausedForResourceAt: at };
			}),
		});

		const holding = await tryClaimOrDeferResources(dataDir, "acme/app#3", testbed, 300, { heldNames: ["testbed"] });
		expect(holding.ok && holding.value.kind).toBe("claimed");
		const holdingAnother = await tryClaimOrDeferResources(dataDir, "acme/app#4", [...testbed, "lab-migration:transit"], 305, {
			heldNames: ["lab-migration"],
		});
		expect(holdingAnother.ok && holdingAnother.value).toMatchObject({ kind: "deferred", resourceName: "testbed", holder: "acme/app#2" });
		await removePoolEntry({ dataDir, reference: "acme/app#4" });
		const outranking = await tryClaimOrDeferResources(dataDir, "acme/app#3", testbed, 310, { priority: true });
		expect(outranking.ok && outranking.value.kind).toBe("claimed");
		const newcomer = await tryClaimOrDeferResources(dataDir, "acme/app#3", testbed, 320);
		expect(newcomer.ok && newcomer.value).toMatchObject({ kind: "deferred", holder: "acme/app#2" });
	});

	test("a freed resource goes to the waiting tree that blocks the most other trees, within its priority tier", async () => {
		const dataDir = dir("resource-queue-blocked-count");
		const rig = createFakeDaemonRig(dataDir);
		const testbed = ["testbed:acceptance"];
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 4 });
			for (const num of [1, 2, 3, 9]) await enqueuePoolEntry({ dataDir, reference: `acme/app#${num}`, resources: testbed });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#4", after: ["acme/app#2"] });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#5", after: ["acme/app#4"] });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#6", after: ["acme/app#3"] });
			const loaded = await loadPoolState(dataDir);
			if (!loaded.ok) throw new Error(loaded.error);
			const waitingSince: Record<string, number> = { "acme/app#1": 100, "acme/app#3": 200, "acme/app#2": 300 };
			await savePoolState(dataDir, {
				...loaded.value,
				entries: loaded.value.entries.map((e): PoolEntry => {
					const at = waitingSince[e.rootKey];
					return at === undefined
						? e
						: { ...e, status: "paused_for_resource", pausedForResource: "testbed:acceptance", pausedForResourceAt: at };
				}),
			});
			for (const num of [1, 2, 3]) {
				await saveAgendaState(dataDir, {
					...pauseAgenda(makeState(num, { resources: testbed }), waitingSince[`acme/app#${num}`]!),
					pausedForResource: "testbed:acceptance",
				});
			}

			const claim = await tryClaimOrDeferResources(dataDir, "acme/app#9", testbed, 400);
			expect(claim.ok && claim.value).toMatchObject({ kind: "deferred", holder: "acme/app#2" });

			const tick = await reconcilePool({
				dataDir,
				isIssueClosed: async () => false,
				spawn: rig.spawn,
				pause: rig.pause,
				checkClosedRoots: false,
			});
			if (!tick.ok) throw new Error(tick.error);
			expect(tick.value.actions.filter((a) => a.kind === "resumed_from_resource").map((a) => a.rootKey)).toEqual(["acme/app#2"]);
		} finally {
			await rig.cleanup();
		}
	});

	test("a woken tree that must repair its transit branch first gives its reservation to the next waiting tree and keeps running", async () => {
		const dataDir = dir("reservation-released-for-repair");
		const rig = createFakeDaemonRig(dataDir);
		const testbed = ["testbed:acceptance"];
		const tick = async () => {
			const result = await reconcilePool({
				dataDir,
				isIssueClosed: async () => false,
				spawn: rig.spawn,
				pause: rig.pause,
				checkClosedRoots: false,
			});
			if (!result.ok) throw new Error(result.error);
			return result.value.state;
		};
		const merged = {
			...newItem("acme/app#1", 100),
			stage: { kind: "merged_to_transit" as const, mergeCommit: "abc1234", prNumber: 55 },
		};
		const running = makeState(1, { status: "running", resources: testbed, items: { "acme/app#1": merged } });
		const reserve = async () => {
			const pool = await loadPoolState(dataDir);
			if (!pool.ok) throw new Error(pool.error);
			await savePoolState(dataDir, { ...pool.value, reservations: { testbed: [{ rootKey: "acme/app#1", reservedAt: Date.now() }] } });
		};
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 4 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1", resources: testbed });
			await tick();
			await enqueuePoolEntry({ dataDir, reference: "acme/app#2", resources: testbed });
			await saveAgendaState(dataDir, {
				...pauseAgenda(makeState(2, { resources: testbed }), 200),
				pausedForResource: "testbed:acceptance",
			});

			await saveAgendaState(dataDir, withTransit(running, { kind: "waiting_ci", reasons: ["mergeable = UNKNOWN"] }, 300));
			await reserve();
			expect((await tick()).reservations?.testbed?.map((r) => r.rootKey)).toEqual(["acme/app#1"]);
			expect(rig.spawned).toEqual(["acme/app#1"]);

			await saveAgendaState(
				dataDir,
				withTransit(running, { kind: "waiting_merge_queue", prs: ["acme/app#20 (label:queued_for_turn)"] }, 350),
			);
			expect((await tick()).reservations?.testbed?.map((r) => r.rootKey)).toEqual(["acme/app#1"]);
			expect(rig.spawned).toEqual(["acme/app#1"]);

			await saveAgendaState(
				dataDir,
				withTransit(
					running,
					{
						kind: "resolving_conflicts",
						pr: makeRef(20),
						repo: { owner: "acme", name: "app" },
						baseBranch: "main",
						headRefName: "tree/acme-app-1",
						head: "abc1234",
						detail: "Conflicting files: README.md",
						remainingCount: 1,
						cycle: 1,
					},
					400,
				),
			);
			expect((await tick()).reservations?.testbed?.map((r) => r.rootKey)).toEqual(["acme/app#2"]);
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2"]);
			expect(rig.paused).toEqual([]);
		} finally {
			await rig.cleanup();
		}
	});

	test("an exclusive tree is passed by at most three later sharers; then the door closes and it goes next", async () => {
		const dataDir = dir("resource-shared-use");
		const rig = createFakeDaemonRig(dataDir);
		const shared = ["testbed:acceptance-shared"];
		const exclusive = ["testbed:acceptance"];
		const collecting = (num: number, resources: readonly string[]) =>
			withTransit(
				makeState(num, { resources }),
				{ kind: "collecting_evidence", target: `acme/app#${num}`, reasons: ["need"], nextActions: [] },
				Date.now(),
			);
		const wait = async (num: number, resources: readonly string[], since = num * 100) => {
			await enqueuePoolEntry({ dataDir, reference: `acme/app#${num}`, resources });
			await saveAgendaState(dataDir, { ...pauseAgenda(collecting(num, resources), since), pausedForResource: resources[0]! });
		};
		const tick = async () => {
			const result = await reconcilePool({
				dataDir,
				isIssueClosed: async () => false,
				spawn: rig.spawn,
				pause: rig.pause,
				checkClosedRoots: false,
			});
			if (!result.ok) throw new Error(result.error);
			return result.value.state;
		};
		const finish = async (num: number, resources: readonly string[]) =>
			saveAgendaState(
				dataDir,
				withTransit(makeState(num, { resources }), { kind: "publishing_evidence", target: `acme/app#${num}`, reason: "ok" }, Date.now()),
			);
		const claims = async (num: number) => {
			await saveAgendaState(dataDir, collecting(num, shared));
			const claim = await tryClaimOrDeferResources(dataDir, `acme/app#${num}`, shared, Date.now());
			expect(claim.ok && claim.value.kind).toBe("claimed");
		};
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 8 });
			await wait(1, shared);
			await wait(3, exclusive, 150);
			await wait(2, shared);
			const woken = await tick();
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2"]);
			expect(woken.reservations?.testbed?.map((r) => r.rootKey)).toEqual(["acme/app#1", "acme/app#2"]);
			for (const num of [1, 2]) await claims(num);

			await wait(4, shared);
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2", "acme/app#4"]);
			await claims(4);
			await enqueuePoolEntry({ dataDir, reference: "acme/app#5", resources: shared });
			await claims(5);

			const late = await tryClaimOrDeferResources(dataDir, "acme/app#6", shared, Date.now());
			expect(late.ok && late.value).toMatchObject({ kind: "deferred", holder: "acme/app#3" });
			await removePoolEntry({ dataDir, reference: "acme/app#6" });
			await wait(7, shared);
			await tick();
			expect(rig.spawned).not.toContain("acme/app#7");
			expect(rig.paused).toEqual([]);

			for (const num of [1, 4, 5]) await finish(num, shared);
			await tick();
			expect(rig.spawned).not.toContain("acme/app#3");
			const upgrade = await tryAcquireDynamicResources(dataDir, "acme/app#2", exclusive, undefined, Date.now(), { mayDefer: false });
			expect(upgrade.ok && upgrade.value.kind).toBe("granted");

			await finish(2, exclusive);
			await tick();
			expect(rig.spawned).toContain("acme/app#3");
			expect(rig.spawned).not.toContain("acme/app#7");
			await saveAgendaState(dataDir, collecting(3, exclusive));
			await tick();
			expect(rig.spawned).not.toContain("acme/app#7");

			await finish(3, exclusive);
			await tick();
			expect(rig.spawned.at(-1)).toBe("acme/app#7");
		} finally {
			await rig.cleanup();
		}
	});

	test("a running tree whose pool registration becomes shared lets sharers in at once, while its own record still says exclusive", async () => {
		const dataDir = dir("resource-registration-shared");
		const rig = createFakeDaemonRig(dataDir);
		const shared = ["testbed:acceptance-shared"];
		const exclusive = ["testbed:acceptance"];
		const collecting = (num: number, resources: readonly string[]) =>
			withTransit(
				makeState(num, { resources }),
				{ kind: "collecting_evidence", target: `acme/app#${num}`, reasons: ["need"], nextActions: [] },
				Date.now(),
			);
		const claim = async () => {
			const result = await tryClaimOrDeferResources(dataDir, "acme/app#2", shared, Date.now());
			return result.ok ? result.value.kind : result.error;
		};
		try {
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1", resources: exclusive });
			const started = await reconcilePool({
				dataDir,
				isIssueClosed: async () => false,
				spawn: rig.spawn,
				pause: rig.pause,
				checkClosedRoots: false,
			});
			expect(started.ok).toBe(true);
			await saveAgendaState(dataDir, collecting(1, exclusive));
			await enqueuePoolEntry({ dataDir, reference: "acme/app#2", resources: shared });
			expect(await claim()).toBe("deferred");

			const pool = await loadPoolState(dataDir);
			if (!pool.ok) throw new Error(pool.error);
			await savePoolState(dataDir, {
				...pool.value,
				entries: pool.value.entries.map((entry) => (entry.rootKey === "acme/app#1" ? { ...entry, resources: shared } : entry)),
			});
			expect(await claim()).toBe("claimed");
		} finally {
			await rig.cleanup();
		}
	});

	test("a tree that nobody may pass any more starts beyond the ordinary slots, so that it does not leave a free resource idle", async () => {
		const dataDir = dir("overtaken-tree-gets-slot");
		const rig = createFakeDaemonRig(dataDir);
		const shared = ["testbed:acceptance-shared"];
		const exclusive = ["testbed:acceptance"];
		const wait = async (num: number, resources: readonly string[], priority: boolean) => {
			await enqueuePoolEntry({ dataDir, reference: `acme/app#${num}`, resources, priority });
			await saveAgendaState(dataDir, {
				...pauseAgenda(
					withTransit(
						makeState(num, { resources }),
						{ kind: "collecting_evidence", target: `acme/app#${num}`, reasons: ["need"], nextActions: [] },
						Date.now(),
					),
					num * 100,
				),
				pausedForResource: resources[0]!,
			});
		};
		const tick = async () => {
			const result = await reconcilePool({
				dataDir,
				isIssueClosed: async () => false,
				spawn: rig.spawn,
				pause: rig.pause,
				checkClosedRoots: false,
			});
			if (!result.ok) throw new Error(result.error);
			return result.value.state;
		};
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 2 });
			for (const num of [1, 2]) await enqueuePoolEntry({ dataDir, reference: `acme/app#${num}` });
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2"]);

			await wait(3, shared, false);
			await wait(4, exclusive, true);
			const pool = await loadPoolState(dataDir);
			if (!pool.ok) throw new Error(pool.error);
			await savePoolState(dataDir, {
				...pool.value,
				entries: pool.value.entries.map((entry) => (entry.rootKey === "acme/app#3" ? { ...entry, overtaken: 3 } : entry)),
			});

			await tick();
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2", "acme/app#3"]);
			expect(rig.paused).toEqual([]);
		} finally {
			await rig.cleanup();
		}
	});

	test("a resource registered on a running tree does not take it from the tree that claimed it", async () => {
		const dataDir = dir("resource-late-registration");
		const rig = createFakeDaemonRig(dataDir);
		const resources = ["lab-migration:transit"];
		const tick = async () => {
			const result = await reconcilePool({
				dataDir,
				isIssueClosed: async () => false,
				spawn: rig.spawn,
				pause: rig.pause,
				checkClosedRoots: false,
			});
			if (!result.ok) throw new Error(result.error);
			return result.value;
		};
		const ciWait = { kind: "waiting_ci" as const, reasons: ["ci"] };
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 4 });
			for (const num of [1, 2]) await enqueuePoolEntry({ dataDir, reference: `acme/app#${num}` });
			await tick();
			const claimed = withTransit(makeState(1, { resources }), ciWait, 200);
			await saveAgendaState(dataDir, {
				...claimed,
				transit: { ...claimed.transit, resourceHeldSince: 200, heldResources: ["lab-migration"] },
			});
			await saveAgendaState(dataDir, withTransit(makeState(2), ciWait, 100));
			for (const num of [1, 2]) await enqueuePoolEntry({ dataDir, reference: `acme/app#${num}`, resources });

			const { actions } = await tick();
			expect(actions.filter((a) => a.kind === "paused_for_resource")).toEqual([
				{ kind: "paused_for_resource", rootKey: "acme/app#2", resource: "lab-migration:transit", heldBy: "acme/app#1" },
			]);
		} finally {
			await rig.cleanup();
		}
	});

	test("a tree waiting for a short resource keeps the transit-wide resource it already claimed", async () => {
		const dataDir = dir("resource-kept-while-waiting");
		const rig = createFakeDaemonRig(dataDir);
		const migration = "lab-migration:transit";
		const refs = "build-refs:preparing_environment";
		const tick = async () => {
			const result = await reconcilePool({
				dataDir,
				isIssueClosed: async () => false,
				spawn: rig.spawn,
				pause: rig.pause,
				checkClosedRoots: false,
			});
			if (!result.ok) throw new Error(result.error);
		};
		const preparing = (num: number, resources: readonly string[]) =>
			withTransit(makeState(num, { resources }), { kind: "preparing_environment", target: `acme/app#${num}` }, 100);
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 8 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1", resources: [refs] });
			await tick();
			await saveAgendaState(dataDir, preparing(1, [refs]));

			const holder = preparing(2, [migration, refs]);
			await enqueuePoolEntry({ dataDir, reference: "acme/app#2", resources: [migration, refs] });
			await saveAgendaState(
				dataDir,
				pauseAgenda({ ...holder, transit: { ...holder.transit, resourceHeldSince: 100, heldResources: ["lab-migration"] } }, 200, refs),
			);
			await enqueuePoolEntry({ dataDir, reference: "acme/app#3", resources: [migration] });
			await saveAgendaState(
				dataDir,
				pauseAgenda(withTransit(makeState(3, { resources: [migration] }), { kind: "waiting_ci", reasons: ["ci"] }, 100), 150, migration),
			);
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1"]);
			const other = await tryClaimOrDeferResources(dataDir, "acme/app#4", [migration], 300);
			expect(other.ok && other.value).toMatchObject({ kind: "deferred", holder: "acme/app#2" });
			await removePoolEntry({ dataDir, reference: "acme/app#4" });

			await saveAgendaState(
				dataDir,
				withTransit(
					makeState(1, { resources: [refs] }),
					{ kind: "collecting_evidence", target: "acme/app#1", reasons: ["need"], nextActions: [] },
					300,
				),
			);
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2"]);
		} finally {
			await rig.cleanup();
		}
	});

	test("trees sharing an environment prepare it one at a time and collect evidence together", async () => {
		const dataDir = dir("resource-preparing-stage");
		const rig = createFakeDaemonRig(dataDir);
		const resources = ["testbed:acceptance-shared", "build-refs:preparing_environment"];
		const at = (num: number, stage: "preparing_environment" | "collecting_evidence" | "waiting_ci") => {
			const key = `acme/app#${num}`;
			const merged = {
				...newItem(key, 100),
				stage: { kind: "merged_to_transit" as const, mergeCommit: "abc1234", prNumber: 55 },
			};
			return withTransit(
				makeState(num, { resources, items: { [key]: merged } }),
				stage === "preparing_environment"
					? { kind: stage, target: key }
					: stage === "waiting_ci"
						? { kind: stage, reasons: ["ci"] }
						: { kind: stage, target: key, reasons: ["need"], nextActions: [] },
				Date.now(),
			);
		};
		const tick = async () => {
			const result = await reconcilePool({
				dataDir,
				isIssueClosed: async () => false,
				spawn: rig.spawn,
				pause: rig.pause,
				checkClosedRoots: false,
			});
			if (!result.ok) throw new Error(result.error);
		};
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 8 });
			for (const num of [1, 2]) {
				await enqueuePoolEntry({ dataDir, reference: `acme/app#${num}`, resources });
				await saveAgendaState(dataDir, {
					...pauseAgenda(at(num, "preparing_environment"), num * 100),
					pausedForResource: "testbed:acceptance-shared",
				});
			}
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1"]);

			await saveAgendaState(dataDir, at(1, "preparing_environment"));
			const claim = await tryClaimOrDeferResources(dataDir, "acme/app#1", resources, Date.now());
			expect(claim.ok && claim.value.kind).toBe("claimed");
			await enqueuePoolEntry({ dataDir, reference: "acme/app#3", resources: [...resources, "lab-migration:transit"] });
			await saveAgendaState(dataDir, { ...pauseAgenda(at(3, "waiting_ci"), 300), pausedForResource: "lab-migration:transit" });
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#3"]);

			await saveAgendaState(dataDir, at(1, "collecting_evidence"));
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#3", "acme/app#2"]);
			await saveAgendaState(dataDir, at(2, "preparing_environment"));
			const second = await tryClaimOrDeferResources(dataDir, "acme/app#2", resources, Date.now());
			expect(second.ok && second.value.kind).toBe("claimed");
			await tick();
			expect(rig.paused).toEqual([]);
		} finally {
			await rig.cleanup();
		}
	});

	test("a tree parked in transit restarts once its prerequisite closes, while a running tree is still repairing", async () => {
		const dataDir = dir("resource-restart-after-external-wait");
		const rig = createFakeDaemonRig(dataDir);
		const testbed = ["testbed:acceptance"];
		const closed = new Set<string>();
		const tick = async () => {
			const result = await reconcilePool({
				dataDir,
				isIssueClosed: async (ref) => closed.has(refKey(ref)),
				spawn: rig.spawn,
				pause: rig.pause,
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
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1", resources: testbed });
			await tick();
			await saveAgendaState(
				dataDir,
				withTransit(makeState(1, { resources: testbed, items: merged(1) }), { kind: "waiting_ci", reasons: ["ci"] }, 200),
			);
			await enqueuePoolEntry({ dataDir, reference: "acme/app#2", resources: testbed });
			await saveAgendaState(dataDir, parked(makeState(2, { resources: testbed, items: merged(2) }), ["ext/repo#9"], 150));
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1"]);

			closed.add("ext/repo#9");
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2"]);
		} finally {
			await rig.cleanup();
		}
	});

	test("a tree whose last prerequisite closed starts while its resource is busy, so that it queues for it, and takes nothing from the holder", async () => {
		const dataDir = dir("released-tree-queues-for-busy-resource");
		const rig = createFakeDaemonRig(dataDir);
		const testbed = ["testbed:acceptance"];
		const closed = new Set<string>();
		const tick = async () => {
			const result = await reconcilePool({
				dataDir,
				isIssueClosed: async (ref) => closed.has(refKey(ref)),
				spawn: rig.spawn,
				pause: rig.pause,
				checkClosedRoots: false,
			});
			if (!result.ok) throw new Error(result.error);
			return result.value.state;
		};
		const merged = (num: number) => ({
			[`acme/app#${num}`]: {
				...newItem(`acme/app#${num}`, 100),
				stage: { kind: "merged_to_transit" as const, mergeCommit: "abc1234", prNumber: 50 + num },
			},
		});
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 4 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1", resources: testbed });
			await tick();
			await saveAgendaState(
				dataDir,
				withTransit(
					makeState(1, { resources: testbed, items: merged(1) }),
					{ kind: "collecting_evidence", target: "acme/app#30", reasons: [], nextActions: [] },
					200,
				),
			);
			await enqueuePoolEntry({ dataDir, reference: "acme/app#2", resources: testbed });
			await saveAgendaState(dataDir, parked(makeState(2, { resources: testbed, items: merged(2) }), ["ext/repo#9"], 150));
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1"]);

			closed.add("ext/repo#9");
			const state = await tick();
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2"]);
			expect(rig.paused).toEqual([]);
			expect(state.reservations?.testbed ?? []).toEqual([]);

			const claim = await tryClaimOrDeferResources(dataDir, "acme/app#2", testbed);
			expect(claim).toMatchObject({ ok: true, value: { kind: "deferred", holder: "acme/app#1" } });
			const waiting = (await tick()).entries.find((entry) => entry.rootKey === "acme/app#2");
			expect(waiting?.pausedForResource).toBe("testbed:acceptance");
		} finally {
			await rig.cleanup();
		}
	});

	test("a tree that wakes only so that its lead learns of a wait neither needs the busy resource nor passes the trees queued for it", async () => {
		const dataDir = dir("notice-needs-no-resource");
		const rig = createFakeDaemonRig(dataDir);
		const testbed = ["testbed:acceptance"];
		const merged = (num: number) => ({
			[`acme/app#${num}`]: {
				...newItem(`acme/app#${num}`, 100),
				stage: { kind: "merged_to_transit" as const, mergeCommit: "abc1234", prNumber: 50 + num },
			},
		});
		const tick = async () => {
			const result = await reconcilePool({
				dataDir,
				isIssueClosed: async () => false,
				spawn: rig.spawn,
				pause: rig.pause,
				checkClosedRoots: false,
			});
			if (!result.ok) throw new Error(result.error);
			return new Map(result.value.state.entries.map((entry) => [entry.rootKey, entry]));
		};
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 4 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1", resources: testbed });
			await tick();
			const holding = withTransit(
				makeState(1, { resources: testbed, items: merged(1) }),
				{ kind: "collecting_evidence", target: "acme/app#1", reasons: ["need"], nextActions: [] },
				150,
			);
			await saveAgendaState(dataDir, holding);
			await enqueuePoolEntry({ dataDir, reference: "acme/app#2", resources: testbed });
			await saveAgendaState(dataDir, {
				...pauseAgenda(makeState(2, { resources: testbed, items: merged(2) }), 160),
				pausedForResource: "testbed:acceptance",
			});
			await enqueuePoolEntry({ dataDir, reference: "acme/app#3", resources: testbed });
			const told = parked(makeState(3, { resources: testbed, items: merged(3) }), ["ext/repo#9"], 170);
			await saveAgendaState(dataDir, { ...told, order: { ...told.order, told: {} } });

			const after = await tick();
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#3"]);
			expect(after.get("acme/app#2")).toMatchObject({ status: "paused_for_resource", overtaken: 0 });
		} finally {
			await rig.cleanup();
		}
	});

	test("a running tree that still has steps before acceptance does not keep a waiting tree from the free resource", async () => {
		const dataDir = dir("no-early-resource-gate");
		const rig = createFakeDaemonRig(dataDir);
		const tick = () =>
			reconcilePool({ dataDir, isIssueClosed: async () => false, spawn: rig.spawn, pause: rig.pause, checkClosedRoots: false });
		const merged = {
			...newItem("acme/app#1", 100),
			stage: { kind: "merged_to_transit" as const, mergeCommit: "abc1234", prNumber: 55 },
		};
		const running = makeState(1, { status: "running", resources: ["testbed:acceptance"], items: { "acme/app#1": merged } });
		try {
			await setPoolMaxParallel({ dataDir, maxParallel: 4 });
			await enqueuePoolEntry({ dataDir, reference: "acme/app#1", resources: ["testbed:acceptance"] });
			await tick();
			await enqueuePoolEntry({ dataDir, reference: "acme/app#2", resources: ["testbed:acceptance"] });
			await saveAgendaState(dataDir, {
				...pauseAgenda(makeState(2, { resources: ["testbed:acceptance"] }), 200),
				pausedForResource: "testbed:acceptance",
			});

			const implementing = makeState(1, { status: "running", resources: ["testbed:acceptance"] });
			await saveAgendaState(dataDir, {
				...implementing,
				transit: { ...implementing.transit, resourceHeldSince: 250, heldResources: ["testbed"] },
			});
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1"]);

			await saveAgendaState(dataDir, withTransit(running, { kind: "opening_transit_prs", missingRepos: [] }, 300));
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1"]);

			const waitingCi = withTransit(running, { kind: "waiting_ci", reasons: ["mergeable = UNKNOWN"] }, 400);
			await saveAgendaState(dataDir, {
				...waitingCi,
				transit: { ...waitingCi.transit, resourceHeldSince: 350, heldResources: ["testbed"] },
			});
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1"]);

			await saveAgendaState(dataDir, {
				...waitingCi,
				transit: { ...waitingCi.transit, resourceHeldSince: 350, heldResources: ["lab-migration"] },
			});
			await tick();
			expect(rig.spawned).toEqual(["acme/app#1", "acme/app#2"]);
		} finally {
			await rig.cleanup();
		}
	});

	test("peekActiveResourceHolder reports active holders and reservations without mutating pool.json", async () => {
		const dataDir = dir("peek-active-resource");
		await setPoolMaxParallel({ dataDir, maxParallel: 3, now: () => 10 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#10", resources: ["testbed:acceptance", "gpu"], now: () => 20 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#11", resources: ["testbed:acceptance", "gpu"], now: () => 25 });

		const holderRef = makeRef(10);
		const holderId = agendaIdForRef(holderRef);
		const holderLock = await acquireAgendaLock(dataDir, holderId, "acme/app#10");
		expect(holderLock.ok).toBe(true);
		if (!holderLock.ok) throw new Error("lock failed");
		try {
			await saveAgendaState(
				dataDir,
				withTransit(
					makeState(10, { resources: ["testbed:acceptance", "gpu"] }),
					{ kind: "collecting_evidence", target: "acme/app#10", reasons: ["busy"], nextActions: [] },
					30,
				),
			);

			const beforeRaw = await Bun.file(poolFilePath(dataDir)).text();

			const peekAcc = await peekActiveResourceHolder(dataDir, "acme/app#11", ["gpu", "testbed:acceptance"], isAcceptanceScoped, 40);
			expect(peekAcc).toEqual({
				ok: true,
				value: { resourceRaw: "testbed:acceptance", resourceName: "testbed", holder: "acme/app#10" },
			});

			const peekSelf = await peekActiveResourceHolder(dataDir, "acme/app#10", ["testbed:acceptance"], isAcceptanceScoped, 40);
			expect(peekSelf).toEqual({ ok: true, value: null });

			const afterRaw = await Bun.file(poolFilePath(dataDir)).text();
			expect(afterRaw).toBe(beforeRaw);

			await saveAgendaState(
				dataDir,
				withTransit(
					makeState(10, { resources: ["testbed:acceptance", "gpu"] }),
					{ kind: "publishing_evidence", target: "acme/app#10", reason: "done" },
					50,
				),
			);
			const peekPostAcc = await peekActiveResourceHolder(dataDir, "acme/app#11", ["testbed:acceptance"], isAcceptanceScoped, 60);
			expect(peekPostAcc).toEqual({ ok: true, value: null });

			const peekWhole = await peekActiveResourceHolder(dataDir, "acme/app#11", ["gpu"], undefined, 60);
			expect(peekWhole).toEqual({
				ok: true,
				value: { resourceRaw: "gpu", resourceName: "gpu", holder: "acme/app#10" },
			});
		} finally {
			await holderLock.value.release();
		}
	});
});
