import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { refKey } from "../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY } from "../src/domain/dsl.ts";
import { initAgenda } from "../src/domain/machine.ts";
import {
	applyHolds,
	buildOrderGraph,
	cyclesThrough,
	MAX_OVERTAKES,
	type OrderTree,
	parkedOn,
	queuedTree,
	rankTrees,
} from "../src/domain/order.ts";
import type { ActiveSeat, ConductorPolicy } from "../src/domain/types.ts";
import type { SeatHost } from "../src/ports/seat-host.ts";
import { runAgendaDaemon } from "../src/runtime/daemon.ts";
import { compareInQueue, enqueuePoolEntry, loadPoolState, type PoolEntry, reconcilePool, setPoolMaxParallel } from "../src/runtime/pool.ts";
import { parseAgendaState } from "../src/runtime/state-codec.ts";
import { agendaIdForRef, loadAgendaState } from "../src/runtime/store.ts";
import { contract, issueData, node, ref, standaloneGraph } from "./fixtures.ts";

const root = realpathSync(mkdtempSync("/tmp/tally-conductor-order-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const policy: ConductorPolicy = { ...DEFAULT_POLICY, recomputeIntervalSeconds: 0.02 };
const merged = { kind: "merged_to_transit", mergeCommit: "abc", prNumber: 12, mergedAt: "2026-12-01T00:00:00Z" } as const;
const key = (n: number): string => `acme/app#${n}`;
const queuedOn = (n: number, on: readonly number[], urgent = false): OrderTree => queuedTree(key(n), urgent, on.map(key));

describe("one graph over all trees", () => {
	test("urgency reaches every tree in the way, the longest chain counts, and unrelated trees gain nothing", () => {
		const ranks = rankTrees(
			buildOrderGraph([queuedOn(1, []), queuedOn(2, [1]), queuedOn(3, [2], true), queuedOn(4, [1]), queuedOn(5, [])]),
		);
		expect(ranks.get(key(1))).toMatchObject({ urgent: true, path: 2 });
		expect([...(ranks.get(key(1))?.blocks ?? [])].sort()).toEqual([key(2), key(3), key(4)]);
		expect(ranks.get(key(2))).toMatchObject({ urgent: true, path: 1, blocks: [key(3)] });
		expect(ranks.get(key(4))).toMatchObject({ urgent: false, path: 0, blocks: [] });
		expect(ranks.get(key(5))).toMatchObject({ urgent: false, path: 0, blocks: [] });
	});

	test("the holder of a resource inherits the urgency of the tree waiting for it, without that counting as a ring", () => {
		const graph = buildOrderGraph([queuedOn(1, [2]), queuedOn(2, [], true)]);
		const ranks = rankTrees(graph, [{ waiter: key(2), holder: key(1) }]);
		expect(ranks.get(key(1))?.urgent).toBe(true);
		expect(cyclesThrough(graph, key(1))).toEqual([]);
	});

	test("a ring is reported to its members only, and one that runs through issues of a tree is found by the issue that waits", () => {
		const trees: readonly OrderTree[] = [
			{
				rootKey: key(1),
				urgent: false,
				items: [
					{ key: key(11), settled: false },
					{ key: key(12), settled: false },
				],
				waits: [{ issue: key(11), on: key(2), root: key(2), step: "implement" }],
			},
			queuedOn(2, [1]),
			queuedOn(3, [1]),
		];
		const graph = buildOrderGraph(trees);
		expect(cyclesThrough(graph, key(1))[0]).toEqual([key(1), key(11), key(2), key(1)]);
		expect(cyclesThrough(graph, key(2))).toHaveLength(1);
		expect(cyclesThrough(graph, key(3))).toEqual([]);
	});

	test("the queue puts inherited urgency, then the longest chain, then age first; a tree passed over too often goes before all of them", async () => {
		const dataDir = join(root, "queue");
		for (const n of [1, 2, 3, 4, 5]) await enqueuePoolEntry({ dataDir, reference: key(n), now: () => n });
		const pool = await loadPoolState(dataDir);
		if (!pool.ok) throw new Error(pool.error);
		const ranks = rankTrees(
			buildOrderGraph([
				queuedOn(1, []),
				queuedOn(2, []),
				queuedOn(3, []),
				queuedOn(4, []),
				queuedOn(5, []),
				queuedOn(6, [4]),
				queuedOn(7, [5], true),
			]),
		);
		const sorted = (entries: readonly PoolEntry[]) => [...entries].sort(compareInQueue(ranks)).map((entry) => entry.rootKey);
		expect(sorted(pool.value.entries)).toEqual([key(5), key(4), key(1), key(2), key(3)]);
		const passed = pool.value.entries.map((entry) => (entry.rootKey === key(3) ? { ...entry, overtaken: MAX_OVERTAKES } : entry));
		expect(sorted(passed)).toEqual([key(3), key(5), key(4), key(1), key(2)]);
	});
});

describe("the end of one prerequisite", () => {
	test("wakes every tree that has nothing else to wait for, tells each lead once, survives a crash, and leaves the others parked", async () => {
		const dataDir = join(root, "fan-out");
		const closed = new Set<string>();
		const told = new Map<number, string[]>();
		let crash = true;
		const waitsOf: Readonly<Record<number, readonly number[]>> = { 10: [90], 11: [90], 12: [90, 91] };
		const daemons: Promise<unknown>[] = [];
		const unblocked = Promise.withResolvers<void>();

		const seatHostFor = (n: number): SeatHost => ({
			launch: async (req, onDone) => {
				const seat: ActiveSeat = {
					seatId: `seat-${n}-${req.revision}`,
					targetKey: req.targetKey,
					role: req.role,
					harness: req.harness,
					repo: "acme/app",
					folder: "/seat",
					worktree: "/seat/app",
					sessionId: null,
					pid: null,
					revision: req.revision,
					startedAt: Date.now(),
				};
				const notices: string = req.role === "lead" ? JSON.parse(await req.seatContext()).notices : "";
				setImmediate(() => {
					if (req.role !== "lead") {
						void unblocked.promise.then(() =>
							onDone(seat, { kind: "handed_off", handoff: { kind: "submit", prRef: null, summary: "ok" }, sessionId: null }),
						);
						return;
					}
					if (n === 11 && notices.includes("前置已关闭") && crash) {
						crash = false;
						onDone(seat, { kind: "escalated", reason: "process exited", sessionId: null });
						return;
					}
					told.set(n, [...(told.get(n) ?? []), notices]);
					if ([10, 11].every((tree) => told.get(tree)?.length === 2)) unblocked.resolve();
					onDone(seat, { kind: "handed_off", handoff: { kind: "submit", prRef: null, summary: "read" }, sessionId: null });
				});
				return { ok: true, value: seat };
			},
			reclaim: async () => ({ unpublished: [], failures: [] }),
			discardAgenda: async () => ({ unpublished: [], failures: [] }),
			cancelAll: async () => {},
			dispose: async () => {},
		});
		const portFor = (n: number) => {
			let delivered = false;
			return {
				port: contract({
					loadGraph: async () => standaloneGraph(node(n, { dependsOn: waitsOf[n]!.map(ref) })),
					issueState: async (r) => (closed.has(refKey(r)) ? "CLOSED" : "OPEN"),
					getIssue: async (r) => issueData(r),
					assessItem: async () => (delivered ? merged : { kind: "needs_implementation", pr: null, reason: "no PR" }),
					assessTransit: async () => ({ kind: "closed" }),
				}),
				deliver: () => {
					delivered = true;
				},
			};
		};
		const tick = async () => {
			const result = await reconcilePool({
				dataDir,
				isIssueClosed: async (r) => closed.has(refKey(r)),
				spawn: async ({ reference }) => {
					const n = Number(reference.split("#")[1]);
					const { port, deliver } = portFor(n);
					void unblocked.promise.then(deliver);
					daemons.push(runAgendaDaemon({ rootRef: ref(n), dataDir, policy, contract: port, seatHost: seatHostFor(n), log: () => {} }));
					return { kind: "started", pid: process.pid, logPath: "/tmp/log" };
				},
				pause: async () => {},
				checkClosedRoots: false,
			});
			if (!result.ok) throw new Error(result.error);
			await Promise.all(daemons.splice(0));
			return result.value.actions.flatMap((action) => (action.kind === "started" ? [action.rootKey] : [])).sort();
		};

		await setPoolMaxParallel({ dataDir, maxParallel: 5 });
		for (const n of [10, 11, 12]) await enqueuePoolEntry({ dataDir, reference: key(n) });
		expect(await tick()).toEqual([key(10), key(11), key(12)]);
		expect([...told.values()].map((notices) => notices.length)).toEqual([1, 1, 1]);
		expect(await tick()).toEqual([]);

		closed.add(key(90));
		expect(await tick()).toEqual([key(10), key(11)]);
		expect(told.get(10)).toHaveLength(2);
		expect(told.get(11)).toHaveLength(2);
		expect(told.get(12)).toHaveLength(1);
		expect(crash).toBe(false);
		for (const n of [10, 11]) expect(told.get(n)?.[1]).toContain("没有其他前置");
		const rest = await loadAgendaState(dataDir, agendaIdForRef(ref(12)));
		expect(rest.ok && rest.value?.status).toBe("waiting_external_deps");
		expect(await tick()).toEqual([]);
	}, 30_000);
});

describe("state written before the lead ordered issues", () => {
	test("keeps its waits, whoever declared them, and asks for no arrangement", () => {
		const spec = node(7, { dependsOn: [ref(90)] });
		const { order: _, ...state } = initAgenda("acme__app__7", standaloneGraph(spec), 5);
		const stage = { kind: "waiting_external_deps", waitingOn: ["acme/app#90", "acme/lib#4"], reason: "needs the new API" };
		const old = {
			...state,
			status: "waiting_external_deps",
			waitingOn: ["acme/app#90", "acme/lib#4"],
			items: { [spec.key]: { ...state.items[spec.key]!, stage } },
			transit: { ...state.transit, stage },
			lead: { ...state.lead, acceptedWaits: ["acme/lib#4"] },
		};
		const read = parseAgendaState(JSON.parse(JSON.stringify(old)));
		if (!read.ok) throw new Error(read.error);
		expect(parkedOn(read.value)).toEqual(["acme/app#90", "acme/lib#4"]);
		expect(read.value.items[spec.key]?.stage).toMatchObject({ kind: "waiting_external_deps", step: "implement" });
		expect(new Set(read.value.order.waits.map((wait) => wait.on))).toEqual(new Set(["acme/app#90", "acme/lib#4"]));
		expect(read.value.order.notices).toEqual([]);
	});

	test("a tree that was parked during acceptance stays parked at that step until the prerequisite closes", () => {
		const { order: _, ...state } = initAgenda("acme__app__7", standaloneGraph(node(7)), 5);
		const old = {
			...state,
			status: "waiting_external_deps",
			waitingOn: ["acme/images#63"],
			items: { [key(7)]: { ...state.items[key(7)]!, stage: { kind: "merged_to_transit", mergeCommit: "abc", prNumber: 12 } } },
			transit: {
				...state.transit,
				stage: { kind: "waiting_external_deps", waitingOn: ["acme/images#63"], reason: "the image lacks bb-app" },
			},
		};
		const read = parseAgendaState(JSON.parse(JSON.stringify(old)));
		if (!read.ok) throw new Error(read.error);
		const held = applyHolds(read.value, new Set(), new Set(), 6);
		expect(held.transit.stage).toMatchObject({ kind: "waiting_external_deps", waitingOn: ["acme/images#63"], step: "evidence" });
		expect(applyHolds(held, new Set(["acme/images#63"]), new Set(), 7).transit.stage).toEqual({ kind: "waiting_items", unmerged: [] });
	});
});
