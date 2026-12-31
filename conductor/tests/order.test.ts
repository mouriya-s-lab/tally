import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { refKey } from "../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY } from "../src/domain/dsl.ts";
import { initAgenda } from "../src/domain/machine.ts";
import { applyHolds, buildOrderGraph, cyclesThrough, type OrderTree, parkedOn, queuedTree } from "../src/domain/order.ts";
import type { ActiveSeat, ConductorPolicy } from "../src/domain/types.ts";
import type { SeatHost, SeatLaunchRequest, SeatOutcome } from "../src/ports/seat-host.ts";
import type { TallyContractPort } from "../src/ports/tally-contract.ts";
import { runAgendaDaemon } from "../src/runtime/daemon.ts";
import { enqueuePoolEntry, reconcilePool, setPoolMaxParallel } from "../src/runtime/pool.ts";
import { parseAgendaState } from "../src/runtime/state-codec.ts";
import { agendaIdForRef, loadAgendaState } from "../src/runtime/store.ts";
import { child, contract, issueData, noClaim, node, ref, standaloneGraph, treeGraph } from "./fixtures.ts";

const root = realpathSync(mkdtempSync("/tmp/tally-conductor-order-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const policy: ConductorPolicy = { ...DEFAULT_POLICY, recomputeIntervalSeconds: 0.02 };
const merged = { kind: "merged_to_transit", mergeCommit: "abc", prNumber: 12, mergedAt: "2026-12-01T00:00:00Z" } as const;
const key = (n: number): string => `acme/app#${n}`;
const handedOff: SeatOutcome = { kind: "handed_off", handoff: { kind: "submit", prRef: null, summary: "done" }, sessionId: null };

function hostFor(seat: (req: SeatLaunchRequest) => Promise<SeatOutcome>): SeatHost {
	let launched = 0;
	return {
		async launch(req, onDone) {
			launched += 1;
			const active: ActiveSeat = {
				seatId: `seat-${launched}`,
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
			setImmediate(() => void seat(req).then((outcome) => onDone(active, outcome)));
			return { ok: true, value: active };
		},
		reclaim: async () => ({ unpublished: [], failures: [] }),
		discardAgenda: async () => ({ unpublished: [], failures: [] }),
		cancelAll: async () => {},
		displace: () => {},
		dispose: async () => {},
	};
}

async function runDag(
	name: string,
	port: TallyContractPort,
	seatHost: SeatHost,
	rootRef: Parameters<typeof runAgendaDaemon>[0]["rootRef"],
	runPolicy: ConductorPolicy = policy,
) {
	const res = await runAgendaDaemon({
		rootRef,
		dataDir: join(root, name),
		policy: runPolicy,
		contract: port,
		seatHost,
		log: () => {},
	});
	if (!res.ok) throw new Error(res.error);
	return res.value;
}

describe("one graph over all trees", () => {
	test("a ring is reported to its members only, and one that runs through another tree's root is found by the issue that waits", () => {
		const trees: readonly OrderTree[] = [
			{
				rootKey: key(1),
				items: [
					{ key: key(11), settled: false },
					{ key: key(12), settled: false },
				],
				waits: [{ issue: key(11), on: key(2), root: key(2) }],
			},
			queuedTree(key(2), [key(1)], [], new Set()),
			queuedTree(key(3), [key(1)], [], new Set()),
		];
		const graph = buildOrderGraph(trees);
		expect(cyclesThrough(graph, key(1))[0]).toEqual([key(1), key(11), key(2), key(1)]);
		expect(cyclesThrough(graph, key(2))).toHaveLength(1);
		expect(cyclesThrough(graph, key(3))).toEqual([]);
	});
});

describe("the lead's order", () => {
	test("a wait that closes a cycle is refused and names the cycle", async () => {
		let refused = "";
		let repaired = false;
		const delivered = new Set<string>();
		const tree = treeGraph([child(2, { dependsOn: [ref(3)] }), child(3)], null);
		const result = await runDag(
			"cycle-refused",
			contract({
				loadGraph: async () => (repaired ? treeGraph([child(2), child(3)], null) : tree),
				getIssue: async (r) => issueData(r, { parent: r.number === 1 ? null : ref(1) }),
				assessItem: async (item) => (delivered.has(item.key) ? merged : { kind: "needs_implementation", pr: null, reason: "no PR" }),
				assessTransit: async () => ({ kind: "closed" }),
			}),
			hostFor(async (req) => {
				if (req.role !== "lead") {
					delivered.add(req.targetKey);
					return handedOff;
				}
				await req.seatContext();
				const answer = await req.onOrder!({
					sequence: null,
					waits: [{ issue: ref(3), waitsFor: [ref(2)], note: "would close the ring" }],
					drop: [],
				});
				refused = answer.ok ? "" : answer.error;
				repaired = true;
				return handedOff;
			}),
			tree.root,
		);
		expect(refused).toContain("acme/app#2 -> acme/app#3 -> acme/app#2");
		expect(result.state.status).toBe("completed");
	});

	test("reversing one edge by dropping it and adding the opposite in the same change is accepted", async () => {
		const answers: string[] = [];
		const tree = { ...treeGraph([child(2), child(3)], null), rootDependsOn: [ref(90)] };
		const result = await runDag(
			"reverse-edge",
			contract({
				loadGraph: async () => tree,
				getIssue: async (r) => issueData(r, { parent: r.number === 1 ? null : ref(1) }),
				assessItem: async () => merged,
				assessTransit: async () => ({ kind: "closed" }),
			}),
			hostFor(async (req) => {
				if (req.role !== "lead") return handedOff;
				await req.seatContext();
				const first = await req.onOrder!({
					sequence: null,
					waits: [{ issue: ref(2), waitsFor: [ref(3)], note: "3 first" }],
					drop: [],
				});
				answers.push(first.ok ? "ok" : first.error);
				const second = await req.onOrder!({
					sequence: null,
					waits: [{ issue: ref(3), waitsFor: [ref(2)], note: "2 first" }],
					drop: [{ issue: ref(2), waitsFor: [ref(3)] }],
				});
				answers.push(second.ok ? "ok" : second.error);
				return handedOff;
			}),
			tree.root,
		);
		expect(answers).toEqual(["ok", "ok"]);
		expect(result.state.status).toBe("waiting_external_deps");
		expect(result.state.order.plan.map(({ issue, on, note }) => ({ issue, on, note }))).toEqual([
			{ issue: "acme/app#3", on: "acme/app#2", note: "2 first" },
		]);
	});

	test("a prerequisite is dropped in the round that removed it from the issue body, and only then", async () => {
		const answers: string[] = [];
		const delivered = new Set<string>();
		let inBody = true;
		const result = await runDag(
			"drop-after-body-edit",
			contract({
				loadGraph: async () => treeGraph([child(2, { dependsOn: inBody ? [ref(90)] : [] })], null),
				issueState: async () => "OPEN",
				getIssue: async (r) =>
					issueData(r, {
						parent: r.number === 2 ? ref(1) : null,
						body: r.number === 2 && inBody ? "## 依赖关系\n\n- Depends on: acme/app#90\n" : "",
					}),
				assessItem: async (item) => (delivered.has(item.key) ? merged : { kind: "needs_implementation", pr: null, reason: "no PR" }),
				assessTransit: async () => ({ kind: "closed" }),
			}),
			hostFor(async (req) => {
				if (req.role !== "lead") {
					delivered.add(req.targetKey);
					return handedOff;
				}
				await req.seatContext();
				const pair = { issue: ref(2), waitsFor: [ref(90)] };
				const change = async (input: Partial<Parameters<NonNullable<typeof req.onOrder>>[0]>) => {
					const answer = await req.onOrder!({ sequence: null, waits: [], drop: [], ...input });
					answers.push(answer.ok ? "ok" : answer.error);
				};
				await change({ waits: [{ ...pair, note: "arranged earlier" }] });
				await change({ drop: [pair] });
				inBody = false;
				await change({ drop: [pair] });
				return handedOff;
			}),
			ref(1),
		);
		expect(answers).toEqual(["ok", expect.stringContaining("because its issue body says so"), "ok"]);
		expect(result.state.order.waits).toEqual([]);
		expect(result.state.order.plan).toEqual([]);
		expect([...delivered]).toEqual(["acme/app#2"]);
		expect(result.state.status).toBe("completed");
	});

	test("a chain inside a tree runs issue after issue without troubling the lead again", async () => {
		const launched: string[] = [];
		const problems: unknown[] = [];
		const delivered = new Set<string>();
		const tree = treeGraph([child(2), child(3), child(4)], null);
		const result = await runDag(
			"in-tree-chain",
			contract({
				loadGraph: async () => tree,
				getIssue: async (r) => issueData(r, { parent: r.number === 1 ? null : ref(1) }),
				assessItem: async (item) => (delivered.has(item.key) ? merged : { kind: "needs_implementation", pr: null, reason: "no PR" }),
				assessTransit: async () => ({ kind: "closed" }),
			}),
			hostFor(async (req) => {
				launched.push(`${req.role} ${req.targetKey}`);
				if (req.role !== "lead") {
					delivered.add(req.targetKey);
					return handedOff;
				}
				problems.push(...JSON.parse(await req.seatContext()).problems);
				const ordered = await req.onOrder!({
					sequence: null,
					waits: [
						{ issue: ref(3), waitsFor: [ref(2)], note: "2 first" },
						{ issue: ref(4), waitsFor: [ref(3)], note: "3 first" },
					],
					drop: [],
				});
				if (!ordered.ok) throw new Error(ordered.error);
				return handedOff;
			}),
			tree.root,
		);
		expect(problems).toEqual([]);
		expect(launched).toEqual(["lead lead:acme/app#1", "deliver acme/app#2", "deliver acme/app#3", "deliver acme/app#4"]);
		expect(result.state.status).toBe("completed");
	});

	test("startable issues start in the lead's sequence", async () => {
		const launched: string[] = [];
		const delivered = new Set<string>();
		const tree = treeGraph([child(2), child(3), child(4)], null);
		const result = await runDag(
			"sequence-order",
			contract({
				loadGraph: async () => tree,
				getIssue: async (r) => issueData(r, { parent: r.number === 1 ? null : ref(1) }),
				assessItem: async (item) => (delivered.has(item.key) ? merged : { kind: "needs_implementation", pr: null, reason: "no PR" }),
				assessTransit: async () => ({ kind: "closed" }),
			}),
			hostFor(async (req) => {
				if (req.role !== "lead") {
					launched.push(req.targetKey);
					delivered.add(req.targetKey);
					return handedOff;
				}
				await req.seatContext();
				const ordered = await req.onOrder!({ sequence: [ref(4), ref(3), ref(2)], waits: [], drop: [] });
				if (!ordered.ok) throw new Error(ordered.error);
				return handedOff;
			}),
			tree.root,
			{ ...policy, maxConcurrentSeats: 1 },
		);
		expect(launched).toEqual(["acme/app#4", "acme/app#3", "acme/app#2"]);
		expect(result.state.status).toBe("completed");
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
			displace: () => {},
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
				clearClosedClaim: noClaim,
				dataDir,
				isIssueClosed: async (r) => closed.has(refKey(r)),
				spawn: async ({ reference }) => {
					const n = Number(reference.split("#")[1]);
					const { port, deliver } = portFor(n);
					void unblocked.promise.then(deliver);
					daemons.push(runAgendaDaemon({ rootRef: ref(n), dataDir, policy, contract: port, seatHost: seatHostFor(n), log: () => {} }));
					return { kind: "started", pid: process.pid, logPath: "/tmp/log" };
				},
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
		};
		const read = parseAgendaState(JSON.parse(JSON.stringify(old)));
		if (!read.ok) throw new Error(read.error);
		expect(parkedOn(read.value)).toEqual(["acme/app#90", "acme/lib#4"]);
		expect(read.value.items[spec.key]?.stage).toMatchObject({
			kind: "waiting_external_deps",
			waitingOn: ["acme/app#90", "acme/lib#4"],
		});
		expect(new Set(read.value.order.waits.map((wait) => wait.on))).toEqual(new Set(["acme/app#90", "acme/lib#4"]));
		expect(read.value.order.notices).toEqual([]);
	});

	test("a tree that was parked during acceptance stays parked until the prerequisite closes", () => {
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
		expect(held.transit.stage).toMatchObject({ kind: "waiting_external_deps", waitingOn: ["acme/images#63"] });
		expect(applyHolds(held, new Set(["acme/images#63"]), new Set(), 7).transit.stage).toEqual({ kind: "waiting_items", unmerged: [] });
	});
});
