import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	GHC_LABEL,
	type IssueData,
	MERGE_QUEUE_LABELS,
	type Ref,
	refKey,
	type TallyGraph,
	type TallyNodeSpec,
	type TransitAssessment,
} from "../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY, parseResourceSpec } from "../src/domain/dsl.ts";
import {
	applyResult,
	initAgenda,
	initPendingAgenda,
	pauseAgenda,
	planEffects,
	reconcileTransit,
	stageMark,
} from "../src/domain/machine.ts";
import { type AgendaState, type ConductorPolicy, EMPTY_LAUNCH, type ItemRecord, type TransitStage } from "../src/domain/types.ts";
import type { SeatHost, SeatLaunchRequest } from "../src/ports/seat-host.ts";
import type { TallyContractPort } from "../src/ports/tally-contract.ts";
import { haltAgenda } from "../src/runtime/cli.ts";
import {
	formatWaitUpstreamResponse,
	isGitHubRateLimitError,
	parseRateLimitHint,
	resolveUpstreamIssueToRoot,
	runAgendaDaemon,
} from "../src/runtime/daemon.ts";
import {
	enqueuePoolEntry,
	entryNeedsResourceNow,
	loadPoolState,
	type PoolEntry,
	reconcilePool,
	savePoolState,
	setPoolMaxParallel,
} from "../src/runtime/pool.ts";
import { type AgendaEvent, acquireAgendaLock, agendaIdForRef, loadAgendaState, saveAgendaState } from "../src/runtime/store.ts";
import { check, issueData, contract as makeContractPort } from "./fixtures.ts";

const rootTmp = mkdtempSync(join(tmpdir(), "tally-runtime-hardening-"));
afterAll(() => {
	rmSync(rootTmp, { recursive: true, force: true });
});

const repo = (name = "app") => ({ owner: "acme", name });
const ref = (number: number, name = "app"): Ref => ({ repo: repo(name), number });

const fastPolicy: ConductorPolicy = {
	...DEFAULT_POLICY,
	recomputeIntervalSeconds: 0.05,
	ciPollSeconds: 0.05,
	landTimeoutSeconds: 5,
	seatIdleTimeoutSeconds: 5,
	waitStallTimeoutSeconds: 10,
	queueWaitStallTimeoutSeconds: 10,
};

function makeNode(number: number, overrides: Partial<TallyNodeSpec> = {}): TallyNodeSpec {
	const r = overrides.ref ?? ref(number);
	return {
		ref: r,
		key: refKey(r),
		title: `Issue #${number}`,
		state: "OPEN",
		kind: "standard",
		parent: null,
		codeRepo: r.repo,
		targetBase: `tree/${r.repo.owner}-${r.repo.name}-${r.number}`,
		dependsOn: [],
		composed: [],
		faces: ["cli"],
		hasExternalFace: false,
		bodyRev: "rev-1",
		body: "",
		comments: [],
		url: `https://github.com/${r.repo.owner}/${r.repo.name}/issues/${r.number}`,
		...overrides,
	};
}

function makeStandaloneGraph(spec: TallyNodeSpec, overrides: Partial<TallyGraph> = {}): TallyGraph {
	return {
		root: spec.ref,
		rootKey: spec.key,
		rootTitle: spec.title,
		rootState: spec.state,
		rootLabels: [GHC_LABEL],
		rootBody: spec.body ?? "",
		rootDependsOn: spec.dependsOn,
		isTree: false,
		transitBranch: spec.targetBase,
		repos: [spec.codeRepo],
		plannedRepos: [spec.codeRepo],
		nodes: [spec],
		integrationNode: null,
		lintErrors: [],
		...overrides,
	};
}

function makeIssue(r: Ref, overrides: Partial<IssueData> = {}): IssueData {
	return issueData(r, { labels: [GHC_LABEL], ...overrides });
}

function makeItem(key: string, stage: ItemRecord["stage"], updatedAt = 100): ItemRecord {
	return {
		key,
		stage,
		prRef: null,
		prUrl: null,
		prHead: null,
		prBranch: null,
		revision: 1,
		reviewCycles: 0,
		lastFailVerdict: null,
		runs: null,
		lastError: null,
		lastSessionId: null,
		updatedAt,
	};
}

function makeDir(name: string): string {
	const d = join(rootTmp, name);
	mkdirSync(d, { recursive: true });
	return d;
}

describe("P0-1a: stageMark for replaying_evidence ignores runnableCount", () => {
	test("stageMark produces identical marks across decreasing runnableCount and strictly bounds maxReplayAttempts", () => {
		const head = "acme/app@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
		const m4 = stageMark({ kind: "replaying_evidence", target: "acme/app#30", runnableCount: 4 }, head);
		const m3 = stageMark({ kind: "replaying_evidence", target: "acme/app#30", runnableCount: 3 }, head);
		const m1 = stageMark({ kind: "replaying_evidence", target: "acme/app#30", runnableCount: 1 }, head);
		const mOtherHead = stageMark(
			{ kind: "replaying_evidence", target: "acme/app#30", runnableCount: 4 },
			"acme/app@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
		);
		expect(m4).toBe(`${head}|replaying_evidence:acme/app#30`);
		expect(m3).toBe(m4);
		expect(m1).toBe(m4);
		expect(mOtherHead).not.toBe(m4);

		const spec = makeNode(30);
		const graph = makeStandaloneGraph(spec);
		const pol: ConductorPolicy = { ...fastPolicy, autoReplayEvidence: true, maxReplayAttempts: 2 };
		let state = initAgenda("a-replay", graph, 100);
		state = {
			...state,
			items: {
				[spec.key]: makeItem(spec.key, { kind: "merged_to_transit", mergeCommit: "111", prNumber: 31 }, 100),
			},
		};

		const replayCounts = [4, 3, 2] as const;
		let replayDispatches = 0;
		for (const [idx, count] of replayCounts.entries()) {
			const now = 200 + idx * 10;
			const assessment: TransitAssessment = {
				kind: "evidence_replayable",
				target: spec.ref,
				runnableCount: count,
				manualCount: 0,
				check: check(false),
				openPrHeads: head,
			};
			state = { ...state, transit: reconcileTransit(state.transit, assessment, pol, now) };
			if (idx < 2) {
				expect(state.transit.stage).toEqual({ kind: "replaying_evidence", target: spec.key, runnableCount: count });
				const effects = planEffects(state, graph, pol, new Map());
				expect(effects).toHaveLength(1);
				expect(effects[0]?.kind).toBe("replay_evidence");
				replayDispatches += 1;
				state = applyResult(
					state,
					{
						kind: "action_finished",
						targetKey: state.transit.key,
						mark: effects[0]!.mark,
						note: "partial replay",
						action: "replay_evidence",
					},
					now + 1,
				);
			} else {
				expect(state.transit.stage.kind).toBe("collecting_evidence");
			}
		}
		expect(replayDispatches).toBe(2);
	});
});

describe("P0-1b: skip bare daemon replayEvidence when shared environment resources are declared", () => {
	test("agenda declaring soroic:acceptance skips replayEvidence and goes directly to acceptance seat with held resource", async () => {
		const dataDir = makeDir("p0-1b-skip-replay");
		const spec = makeNode(101);
		const graph = makeStandaloneGraph(spec);
		let replayCalls = 0;
		const launchedRequests: SeatLaunchRequest[] = [];
		let transitCalls = 0;
		const seatHost: SeatHost = {
			launch: async (req, onDone) => {
				launchedRequests.push(req);
				const seat = {
					seatId: "seat-acc-1",
					targetKey: req.targetKey,
					role: req.role,
					harness: req.harness,
					worktree: "/tmp/wt",
					sessionId: "sess-1",
					pid: null,
					revision: req.revision,
					startedAt: 100,
					heldResources: req.heldResources,
				};
				queueMicrotask(() => {
					onDone(seat, { kind: "handed_off", handoff: { kind: "submit", prRef: null, summary: "verified" }, sessionId: "sess-1" });
				});
				return { ok: true, value: seat };
			},
			discardStale: async () => {},
			cancelAll: async () => {},
			dispose: async () => {},
		};
		const port: TallyContractPort = makeContractPort({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "merged_to_transit", mergeCommit: "abc", prNumber: 111, mergedAt: "2026-12-01T00:00:00Z" }),
			assessTransit: async (): Promise<TransitAssessment> => {
				transitCalls += 1;
				if (transitCalls === 1) {
					return { kind: "evidence_replayable", target: spec.ref, runnableCount: 3, manualCount: 0, check: check(false) };
				}
				return { kind: "closed" };
			},
			replayEvidence: async () => {
				replayCalls += 1;
				throw new Error("bare replayEvidence must not be called when shared resources are declared");
			},
		});

		const res = await runAgendaDaemon({
			rootRef: graph.root,
			dataDir,
			policy: { ...fastPolicy, autoReplayEvidence: true },
			contract: port,
			seatHost,
			resources: ["soroic:acceptance"],
			log: () => {},
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.exitCode).toBe(0);
		expect(res.value.state.status).toBe("completed");
		expect(replayCalls).toBe(0);
		expect(launchedRequests).toHaveLength(1);
		expect(launchedRequests[0]?.role).toBe("acceptance");
		expect(launchedRequests[0]?.heldResources).toEqual(["soroic"]);
	});
});

describe("P0-2a: SIGUSR1 pause and default haltAgenda pause release held transit locks", () => {
	test("SIGUSR1 graceful pause releases held transit locks and emits transit_locks_released", async () => {
		const dataDir = makeDir("p0-2a-sigusr1-pause");
		const spec = makeNode(201);
		const graph = makeStandaloneGraph(spec);
		const released: string[] = [];
		const events: AgendaEvent[] = [];
		let pausedSent = false;
		const noopSeatHost: SeatHost = {
			launch: async () => ({ ok: false, error: "unused" }),
			discardStale: async () => {},
			cancelAll: async () => {},
			dispose: async () => {},
		};
		const port = makeContractPort({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "merged_to_transit", mergeCommit: "abc", prNumber: 211, mergedAt: "2026-12-01T00:00:00Z" }),
			openHeldTransitPrs: async () => [ref(220)],
			releaseTransitTransaction: async (prs) => {
				released.push(...prs.map(refKey));
			},
			assessTransit: async (): Promise<TransitAssessment> => {
				if (!pausedSent) {
					pausedSent = true;
					setTimeout(() => {
						process.emit("SIGUSR1");
					}, 20);
				}
				return { kind: "waiting_merge_queue", prs: [{ pr: ref(220), mode: "label", state: "queued_for_turn" }] };
			},
		});

		const res = await runAgendaDaemon({
			rootRef: graph.root,
			dataDir,
			policy: { ...fastPolicy, recomputeIntervalSeconds: 60, ciPollSeconds: 60 },
			contract: port,
			seatHost: noopSeatHost,
			log: () => {},
			onEvent: (ev) => events.push(ev),
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.state.status).toBe("paused");
		expect(released).toEqual(["acme/app#220"]);
		expect(events.some((e) => e.kind === "transit_locks_released" && e.detail === "acme/app#220")).toBe(true);
		expect(events.some((e) => e.kind === "daemon_paused")).toBe(true);
	});

	test("haltAgenda pause releases held locks by default without releaseLocks flag", async () => {
		const dataDir = makeDir("p0-2a-cli-pause");
		const spec = makeNode(202);
		const graph = makeStandaloneGraph(spec);
		const st = initAgenda(agendaIdForRef(spec.ref), graph, 100);
		await saveAgendaState(dataDir, {
			...st,
			transit: {
				...st.transit,
				stage: { kind: "collecting_evidence", target: spec.key, reasons: ["need"], nextActions: [] },
			},
		});
		const released: string[] = [];
		const out = await haltAgenda({
			dataDir,
			ref: spec.ref,
			mode: "pause",
			force: false,
			graceMs: 500,
			contract: {
				loadGraph: async () => graph,
				openHeldTransitPrs: async () => [ref(221)],
				releaseTransitTransaction: async (prs) => {
					released.push(...prs.map(refKey));
				},
			},
		});
		expect(out.kind).toBe("paused");
		expect(released).toEqual(["acme/app#221"]);
		const reloaded = await loadAgendaState(dataDir, agendaIdForRef(spec.ref));
		expect(reloaded.ok && reloaded.value?.status).toBe("paused");
	});
});

describe("P0-2b: pool entryNeedsResourceNow gates transit-ready trees on busy or reserved acceptance resources", () => {
	test("entryNeedsResourceNow differentiates unfinished items, all-merged transit, and post-acceptance stages", () => {
		const parsed = parseResourceSpec("soroic:acceptance");
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const spec = parsed.value;
		const entry: PoolEntry = {
			rootKey: "acme/app#1",
			priority: false,
			after: [],
			resources: ["soroic:acceptance"],
			launch: EMPTY_LAUNCH,
			enqueuedAt: 10,
			status: "queued",
			startedAt: null,
			pausedForResource: null,
			pausedForResourceAt: null,
			lastReason: null,
			updatedAt: 10,
		};
		expect(entryNeedsResourceNow(spec, entry, null)).toBe(false);

		const emptyItems = initPendingAgenda("a1", "acme/app#1", 10, EMPTY_LAUNCH, ["soroic:acceptance"]);
		expect(entryNeedsResourceNow(spec, entry, emptyItems)).toBe(false);

		const stillDelivering: AgendaState = {
			...emptyItems,
			items: {
				"acme/app#2": makeItem("acme/app#2", { kind: "implementing", prKey: null, reason: "wip" }),
				"acme/app#3": makeItem("acme/app#3", { kind: "merged_to_transit", mergeCommit: "a", prNumber: 13 }),
			},
		};
		expect(entryNeedsResourceNow(spec, entry, stillDelivering)).toBe(false);

		const allMergedStages: readonly TransitStage[] = [
			{ kind: "waiting_items", unmerged: [] },
			{ kind: "beginning_queue_transaction", prs: [ref(10)] },
			{ kind: "waiting_ci", reasons: ["ci"] },
			{ kind: "waiting_external_deps", waitingOn: ["acme/other#9"], reason: "wait" },
		];
		for (const stage of allMergedStages) {
			const readyTransit: AgendaState = {
				...emptyItems,
				items: {
					"acme/app#2": makeItem("acme/app#2", { kind: "merged_to_transit", mergeCommit: "a", prNumber: 12 }),
					"acme/app#3": makeItem("acme/app#3", { kind: "merged_to_transit", mergeCommit: "b", prNumber: 13 }),
				},
				transit: { ...emptyItems.transit, stage },
			};
			expect(entryNeedsResourceNow(spec, entry, readyTransit)).toBe(true);
		}

		const postAcc: AgendaState = {
			...emptyItems,
			items: {
				"acme/app#2": makeItem("acme/app#2", { kind: "merged_to_transit", mergeCommit: "a", prNumber: 12 }),
			},
			transit: { ...emptyItems.transit, stage: { kind: "publishing_evidence", target: "acme/app#1", reason: "ready" } },
		};
		expect(entryNeedsResourceNow(spec, entry, postAcc)).toBe(false);
	});

	test("reconcilePool defers waking transit-ready agenda while soroic:acceptance is held or reserved, yet still wakes deliver-phase peers", async () => {
		const dataDir = makeDir("p0-2b-pool-defer");
		await setPoolMaxParallel({ dataDir, maxParallel: 4, now: () => 10 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#1", resources: ["soroic:acceptance"], now: () => 20 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#2", resources: ["soroic:acceptance"], now: () => 30 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#3", resources: ["soroic:acceptance"], now: () => 40 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#4", resources: ["soroic:acceptance"], now: () => 50 });

		const holderLock = await acquireAgendaLock(dataDir, agendaIdForRef(ref(1)), "acme/app#1");
		expect(holderLock.ok).toBe(true);
		if (!holderLock.ok) return;
		try {
			const st1 = initPendingAgenda(agendaIdForRef(ref(1)), "acme/app#1", 20, EMPTY_LAUNCH, ["soroic:acceptance"]);
			await saveAgendaState(dataDir, {
				...st1,
				transit: { ...st1.transit, stage: { kind: "collecting_evidence", target: "acme/app#1", reasons: ["busy"], nextActions: [] } },
			});
			const st2 = initPendingAgenda(agendaIdForRef(ref(2)), "acme/app#2", 30, EMPTY_LAUNCH, ["soroic:acceptance"]);
			await saveAgendaState(dataDir, {
				...st2,
				items: {
					"acme/app#21": makeItem("acme/app#21", { kind: "merged_to_transit", mergeCommit: "c1", prNumber: 21 }),
				},
				transit: { ...st2.transit, stage: { kind: "waiting_items", unmerged: [] } },
			});
			const st3 = initPendingAgenda(agendaIdForRef(ref(3)), "acme/app#3", 40, EMPTY_LAUNCH, ["soroic:acceptance"]);
			await saveAgendaState(dataDir, {
				...st3,
				items: {
					"acme/app#31": makeItem("acme/app#31", { kind: "implementing", prKey: null, reason: "coding" }),
				},
			});
			const st4 = initPendingAgenda(agendaIdForRef(ref(4)), "acme/app#4", 50, EMPTY_LAUNCH, ["soroic:acceptance"]);
			await saveAgendaState(dataDir, {
				...st4,
				items: {
					"acme/app#41": makeItem("acme/app#41", { kind: "merged_to_transit", mergeCommit: "c4", prNumber: 41 }),
				},
				transit: { ...st4.transit, stage: { kind: "waiting_items", unmerged: [] } },
			});

			const spawned: string[] = [];
			const spawnedLocks: { readonly release: () => Promise<void> }[] = [];
			const fakeSpawn = async (opts: { readonly reference: string }) => {
				spawned.push(opts.reference);
				const num = Number(opts.reference.split("#")[1]);
				const lock = await acquireAgendaLock(dataDir, agendaIdForRef(ref(num)), opts.reference);
				if (lock.ok) spawnedLocks.push(lock.value);
				return { kind: "started" as const, pid: 9000 + spawned.length, logPath: "/tmp/log" };
			};
			try {
				const tick1 = await reconcilePool({
					dataDir,
					spawn: fakeSpawn,
					pause: async () => {},
					isIssueClosed: async () => false,
					now: () => 100,
				});
				expect(tick1.ok).toBe(true);
				expect(spawned).toEqual(["acme/app#3"]);
				if (!tick1.ok) return;
				const e2 = tick1.value.state.entries.find((e) => e.rootKey === "acme/app#2");
				const e4 = tick1.value.state.entries.find((e) => e.rootKey === "acme/app#4");
				expect(e2?.status).toBe("queued");
				expect(e2?.lastReason).toContain("waiting on resource soroic:acceptance (held by acme/app#1)");
				expect(e4?.status).toBe("queued");
				expect(e4?.lastReason).toContain("waiting on resource soroic:acceptance (held by acme/app#1)");

				await saveAgendaState(dataDir, {
					...st1,
					transit: { ...st1.transit, stage: { kind: "beginning_queue_transaction", prs: [ref(10)] } },
				});
				const poolWithRes = await loadPoolState(dataDir, () => 110);
				expect(poolWithRes.ok).toBe(true);
				if (!poolWithRes.ok) return;
				await savePoolState(dataDir, {
					...poolWithRes.value,
					reservations: { soroic: { rootKey: "acme/app#1", reservedAt: 105 } },
				});
				const tick2 = await reconcilePool({
					dataDir,
					spawn: fakeSpawn,
					pause: async () => {},
					isIssueClosed: async () => false,
					now: () => 115,
				});
				expect(tick2.ok).toBe(true);
				expect(spawned).toEqual(["acme/app#3"]);
				if (!tick2.ok) return;
				expect(tick2.value.state.entries.find((e) => e.rootKey === "acme/app#2")?.lastReason).toContain(
					"waiting on resource soroic:acceptance (held by acme/app#1)",
				);

				await saveAgendaState(dataDir, {
					...st1,
					transit: { ...st1.transit, stage: { kind: "publishing_evidence", target: "acme/app#1", reason: "done" } },
				});
				const tick3 = await reconcilePool({
					dataDir,
					spawn: fakeSpawn,
					pause: async () => {},
					isIssueClosed: async () => false,
					now: () => 120,
				});
				expect(tick3.ok).toBe(true);
				expect(spawned).toEqual(["acme/app#3", "acme/app#2"]);
				if (!tick3.ok) return;
				expect(tick3.value.state.reservations?.soroic?.rootKey).toBe("acme/app#2");
				const e4After = tick3.value.state.entries.find((e) => e.rootKey === "acme/app#4");
				expect(e4After?.status).toBe("queued");
				expect(e4After?.lastReason).toContain("waiting on resource soroic:acceptance (held by acme/app#2)");
			} finally {
				for (const lk of spawnedLocks) await lk.release();
			}
		} finally {
			await holderLock.value.release();
		}
	});
});

describe("P0-3: waitUpstreamFor resolves child issues to rootOwner and rejects closed roots or cycles", () => {
	test("resolveUpstreamIssueToRoot walks parent chain, rejects closed root / current tree / cycles, and formats resolvedToRoot JSON", async () => {
		const selfSpec = makeNode(10);
		const selfGraph = makeStandaloneGraph(selfSpec);
		const inTree = new Set<string>([selfGraph.rootKey.toLowerCase()]);

		const issues = new Map<string, IssueData>([
			["acme/ext#30", makeIssue(ref(30, "ext"), { state: "OPEN", parent: ref(20, "ext") })],
			["acme/ext#20", makeIssue(ref(20, "ext"), { state: "OPEN", parent: ref(1, "ext") })],
			["acme/ext#1", makeIssue(ref(1, "ext"), { state: "OPEN", parent: null })],
			["acme/ext#40", makeIssue(ref(40, "ext"), { state: "OPEN", parent: ref(2, "ext") })],
			["acme/ext#2", makeIssue(ref(2, "ext"), { state: "CLOSED", parent: null })],
			["acme/ext#50", makeIssue(ref(50, "ext"), { state: "OPEN", parent: ref(51, "ext") })],
			["acme/ext#51", makeIssue(ref(51, "ext"), { state: "OPEN", parent: ref(50, "ext") })],
			["acme/app#99", makeIssue(ref(99, "app"), { state: "OPEN", parent: ref(98, "app") })],
			["acme/app#98", makeIssue(ref(98, "app"), { state: "OPEN", parent: ref(10, "app") })],
		]);
		const getIssue = async (r: Ref): Promise<IssueData> => {
			const hit = issues.get(refKey(r));
			if (hit === undefined) throw new Error(`missing ${refKey(r)}`);
			return hit;
		};

		const okRoot = await resolveUpstreamIssueToRoot(ref(30, "ext"), selfGraph, inTree, getIssue);
		expect(okRoot.ok).toBe(true);
		if (!okRoot.ok) return;
		expect(okRoot.value.resolvedKey).toBe("acme/ext#1");
		expect(okRoot.value.resolvedToRoot).toBe("acme/ext#1");
		const json = JSON.parse(formatWaitUpstreamResponse([okRoot.value])) as {
			ok: boolean;
			accepted: string;
			issues: string[];
			resolvedToRoot: string;
		};
		expect(json).toEqual({
			ok: true,
			accepted: "wait_upstream",
			issues: ["acme/ext#1"],
			resolvedToRoot: "acme/ext#1",
		});

		const closedRoot = await resolveUpstreamIssueToRoot(ref(40, "ext"), selfGraph, inTree, getIssue);
		expect(closedRoot.ok).toBe(false);
		if (!closedRoot.ok) expect(closedRoot.error).toContain("CLOSED");

		const cyclic = await resolveUpstreamIssueToRoot(ref(50, "ext"), selfGraph, inTree, getIssue);
		expect(cyclic.ok).toBe(false);
		if (!cyclic.ok) expect(cyclic.error).toContain("cyclic");

		const sameTreeGrandchild = await resolveUpstreamIssueToRoot(ref(99, "app"), selfGraph, inTree, getIssue);
		expect(sameTreeGrandchild.ok).toBe(false);
		if (!sameTreeGrandchild.ok) expect(sameTreeGrandchild.error).toContain("belongs to the current tree");
	});

	test("daemon waitUpstreamFor normalizes child ref to rootOwner in waitingOn, pool.json after, and promotes standalone rootOwner", async () => {
		const dataDir = makeDir("p0-3-daemon-root-norm");
		const spec = makeNode(301);
		const graph = makeStandaloneGraph(spec);
		await enqueuePoolEntry({ dataDir, reference: spec.key, now: () => 10 });

		const promoted: string[] = [];
		const events: AgendaEvent[] = [];
		const closedRootErrors: string[] = [];
		const seatHost: SeatHost = {
			launch: async (req, onDone) => {
				const seat = {
					seatId: "seat-up-1",
					targetKey: req.targetKey,
					role: req.role,
					harness: req.harness,
					worktree: "/tmp/wt",
					sessionId: "sess-up",
					pid: null,
					revision: req.revision,
					startedAt: 100,
				};
				queueMicrotask(async () => {
					const rejected = await req.onWaitUpstream!({ issues: [ref(40, "ext")], reason: "stale child" });
					if (!rejected.ok) closedRootErrors.push(rejected.error);
					const accepted = await req.onWaitUpstream!({ issues: [ref(30, "ext")], reason: "blocked on child" });
					expect(accepted.ok).toBe(true);
					onDone(seat, {
						kind: "handed_off",
						handoff: { kind: "wait_upstream", issues: [ref(30, "ext")], reason: "blocked on child" },
						sessionId: "sess-up",
					});
				});
				return { ok: true, value: seat };
			},
			discardStale: async () => {},
			cancelAll: async () => {},
			dispose: async () => {},
		};
		const port = makeContractPort({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "wip" }),
			getIssue: async (r) => {
				const k = refKey(r);
				if (k === "acme/ext#30") return makeIssue(r, { state: "OPEN", parent: ref(1, "ext") });
				if (k === "acme/ext#1") return makeIssue(r, { state: "OPEN", parent: null, labels: [GHC_LABEL], body: "场景：工具行为" });
				if (k === "acme/ext#40") return makeIssue(r, { state: "OPEN", parent: ref(2, "ext") });
				if (k === "acme/ext#2") return makeIssue(r, { state: "CLOSED", parent: null });
				throw new Error(`unexpected getIssue ${k}`);
			},
			promoteStandaloneBug: async (r) => {
				promoted.push(refKey(r));
				return true;
			},
		});

		const res = await runAgendaDaemon({
			rootRef: graph.root,
			dataDir,
			policy: fastPolicy,
			contract: port,
			seatHost,
			log: () => {},
			onEvent: (ev) => events.push(ev),
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(closedRootErrors[0] ?? "").toContain("CLOSED");
		expect(res.value.exitCode).toBe(0);
		expect(res.value.state.status).toBe("waiting_external_deps");
		expect(res.value.state.waitingOn).toEqual(["acme/ext#1"]);
		expect(res.value.state.items[spec.key]?.stage).toEqual({
			kind: "waiting_external_deps",
			waitingOn: ["acme/ext#1"],
			reason: "blocked on child",
		});
		expect(promoted).toEqual(["acme/ext#1"]);
		expect(events.some((e) => e.kind === "upstream_resolved_to_root" && e.data?.resolvedToRoot === "acme/ext#1")).toBe(true);

		const pool = await loadPoolState(dataDir);
		expect(pool.ok).toBe(true);
		if (!pool.ok) return;
		const selfEntry = pool.value.entries.find((e) => e.rootKey === spec.key);
		const rootEntry = pool.value.entries.find((e) => e.rootKey === "acme/ext#1");
		expect(selfEntry?.after).toEqual(["acme/ext#1"]);
		expect(rootEntry?.priority).toBe(true);
	});
});

describe("P1-2b: rate-limit backoff in actions, low remaining throttling, and lightweight waiting_ci REST watch", () => {
	test("parseRateLimitHint and isGitHubRateLimitError detect Retry-After, reset epoch, ISO reset, and remaining=0", () => {
		expect(isGitHubRateLimitError(new Error("GraphQL RATE_LIMITED"))).toBe(true);
		expect(isGitHubRateLimitError(new Error("x-ratelimit-remaining: 0"))).toBe(true);
		expect(parseRateLimitHint(new Error("HTTP 429 retry-after: 45"), 1_000_000)).toEqual({
			retryAfterMs: 45_000,
			remaining: null,
		});
		expect(
			parseRateLimitHint(new Error("API rate limit exceeded x-ratelimit-remaining: 0 x-ratelimit-reset: 1700000100"), 1_700_000_000_000),
		).toEqual({
			retryAfterMs: 100_000,
			remaining: 0,
		});
		expect(parseRateLimitHint(new Error("resets at 2026-12-18T01:05:00Z"), Date.parse("2026-12-18T01:00:00Z"))).toEqual({
			retryAfterMs: 300_000,
			remaining: null,
		});
	});

	test("rate limit thrown by begin_queue_transaction backs off without counting against maxRunsWithoutProgress or storming", async () => {
		const dataDir = makeDir("p1-2b-action-429");
		const spec = makeNode(401);
		const graph = makeStandaloneGraph(spec);
		let beginAttempts = 0;
		let assessTransitCalls = 0;
		const events: AgendaEvent[] = [];
		const noopSeatHost: SeatHost = {
			launch: async () => ({ ok: false, error: "unused" }),
			discardStale: async () => {},
			cancelAll: async () => {},
			dispose: async () => {},
		};
		const port = makeContractPort({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "merged_to_transit", mergeCommit: "abc", prNumber: 411, mergedAt: "2026-12-01T00:00:00Z" }),
			assessTransit: async (): Promise<TransitAssessment> => {
				assessTransitCalls += 1;
				if (beginAttempts >= 4) return { kind: "closed" };
				return { kind: "needs_queue_begin", prs: [ref(420)] };
			},
			beginTransitTransaction: async () => {
				beginAttempts += 1;
				if (beginAttempts <= 3) {
					throw new Error("gh api failed: HTTP 429 API rate limit exceeded");
				}
			},
		});

		const res = await runAgendaDaemon({
			rootRef: graph.root,
			dataDir,
			policy: { ...fastPolicy, maxRunsWithoutProgress: 2 },
			contract: port,
			seatHost: noopSeatHost,
			rateLimitBaseBackoffMs: 15,
			rateLimitMaxBackoffMs: 40,
			log: () => {},
			onEvent: (ev) => events.push(ev),
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.exitCode).toBe(0);
		expect(res.value.state.status).toBe("completed");
		expect(beginAttempts).toBe(4);
		expect(assessTransitCalls).toBeLessThanOrEqual(5);
		const rlEvents = events.filter((e) => e.kind === "rate_limited");
		expect(rlEvents).toHaveLength(3);
		expect(rlEvents.map((e) => e.data?.backoffMs)).toEqual([15, 30, 40]);
	});

	test("waiting_ci with mergeable=UNKNOWN uses lightweight REST prMergeable and throttles when rateLimitRemaining is low", async () => {
		const dataDir = makeDir("p1-2b-waiting-ci-rest");
		const spec = makeNode(402);
		const graph = makeStandaloneGraph(spec);
		let mergeableCalls = 0;
		let assessTransitCalls = 0;
		const events: AgendaEvent[] = [];
		const noopSeatHost: SeatHost = {
			launch: async () => ({ ok: false, error: "unused" }),
			discardStale: async () => {},
			cancelAll: async () => {},
			dispose: async () => {},
		};
		const port = makeContractPort({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "merged_to_transit", mergeCommit: "abc", prNumber: 412, mergedAt: "2026-12-01T00:00:00Z" }),
			prMergeable: async () => {
				mergeableCalls += 1;
				return mergeableCalls < 3 ? "UNKNOWN" : "MERGEABLE";
			},
			assessTransit: async (): Promise<TransitAssessment> => {
				assessTransitCalls += 1;
				if (assessTransitCalls === 1) {
					return {
						kind: "waiting_ci",
						reasons: ["acme/app#421: mergeable = UNKNOWN（GitHub 正在计算可合并性，稍后重试）"],
					};
				}
				return { kind: "closed" };
			},
		});

		const res = await runAgendaDaemon({
			rootRef: graph.root,
			dataDir,
			policy: { ...fastPolicy, recomputeIntervalSeconds: 0.04, ciPollSeconds: 0.02 },
			contract: port,
			seatHost: noopSeatHost,
			rateLimitBaseBackoffMs: 40,
			rateLimitRemaining: () => 120,
			lowRateLimitThreshold: 400,
			log: () => {},
			onEvent: (ev) => events.push(ev),
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.state.status).toBe("completed");
		expect(mergeableCalls).toBe(3);
		expect(assessTransitCalls).toBe(2);
		expect(events.filter((e) => e.kind === "rate_limit_low")).toHaveLength(1);
	});
});

describe("P2-2a/b: wait_stalled active-holder awareness and multi-repo 2PL fast acquisition step", () => {
	test("waiting_merge_queue defers wait_stalled and resets timer when an active local agenda holds merge-queue: processing in same repo", async () => {
		const dataDir = makeDir("p2-2a-active-holder");
		const holderSpec = makeNode(500);
		const holderGraph = makeStandaloneGraph(holderSpec);
		const waiterSpec = makeNode(501);
		const waiterGraph = makeStandaloneGraph(waiterSpec);

		await enqueuePoolEntry({ dataDir, reference: holderSpec.key, now: () => 10 });
		const poolLoaded = await loadPoolState(dataDir, () => 10);
		expect(poolLoaded.ok).toBe(true);
		if (!poolLoaded.ok) return;
		await savePoolState(dataDir, {
			...poolLoaded.value,
			entries: poolLoaded.value.entries.map((e) => (e.rootKey === holderSpec.key ? { ...e, status: "running", startedAt: 10 } : e)),
		});
		const holderLock = await acquireAgendaLock(dataDir, agendaIdForRef(holderSpec.ref), holderSpec.key);
		expect(holderLock.ok).toBe(true);
		if (!holderLock.ok) return;
		try {
			const holderState = initAgenda(agendaIdForRef(holderSpec.ref), holderGraph, 10);
			await saveAgendaState(dataDir, {
				...holderState,
				transit: {
					...holderState.transit,
					stage: { kind: "collecting_evidence", target: holderSpec.key, reasons: ["testing"], nextActions: [] },
				},
			});

			let clock = 1_000_000;
			let watchCalls = 0;
			let holderDone = false;
			const events: AgendaEvent[] = [];
			const noopSeatHost: SeatHost = {
				launch: async () => ({ ok: false, error: "unused" }),
				discardStale: async () => {},
				cancelAll: async () => {},
				dispose: async () => {},
			};
			const port = makeContractPort({
				loadGraph: async (r) => (r.number === 500 ? holderGraph : waiterGraph),
				assessItem: async () => ({ kind: "merged_to_transit", mergeCommit: "abc", prNumber: 511, mergedAt: "2026-12-01T00:00:00Z" }),
				openHeldTransitPrs: async (g) => (g.root.number === 500 ? [ref(550)] : [ref(551)]),
				prQueueWatch: async (pr) => {
					if (pr.number === 550) {
						return { open: true, labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing] };
					}
					watchCalls += 1;
					if (watchCalls === 1) {
						clock += 80_000;
						return { open: true, labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready] };
					}
					holderDone = true;
					return { open: true, labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing] };
				},
				assessTransit: async (): Promise<TransitAssessment> => {
					if (holderDone) return { kind: "closed" };
					return { kind: "waiting_merge_queue", prs: [{ pr: ref(551), mode: "label", state: "queued_for_turn" }] };
				},
			});

			const res = await runAgendaDaemon({
				rootRef: waiterGraph.root,
				dataDir,
				policy: { ...fastPolicy, queueWaitStallTimeoutSeconds: 60 },
				contract: port,
				seatHost: noopSeatHost,
				now: () => clock,
				log: () => {},
				onEvent: (ev) => events.push(ev),
			});
			expect(res.ok).toBe(true);
			if (!res.ok) return;
			expect(res.value.exitCode).toBe(0);
			expect(res.value.state.status).toBe("completed");
			expect(events.some((e) => e.kind === "wait_stalled")).toBe(false);
			expect(
				events.some(
					(e) => e.kind === "wait_stall_deferred" && e.data?.holderAgenda === holderSpec.key && e.data?.holderPr === "acme/app#550",
				),
			).toBe(true);
		} finally {
			await holderLock.value.release();
		}
	});

	test("waiting_merge_queue still fires wait_stalled when peer agenda in pool.json is paused or dead", async () => {
		const dataDir = makeDir("p2-2a-paused-holder");
		const holderSpec = makeNode(502);
		const holderGraph = makeStandaloneGraph(holderSpec);
		const waiterSpec = makeNode(503);
		const waiterGraph = makeStandaloneGraph(waiterSpec);

		await enqueuePoolEntry({ dataDir, reference: holderSpec.key, now: () => 10 });
		await saveAgendaState(dataDir, pauseAgenda(initAgenda(agendaIdForRef(holderSpec.ref), holderGraph, 10), 20));

		let clock = 2_000_000;
		const events: AgendaEvent[] = [];
		const noopSeatHost: SeatHost = {
			launch: async () => ({ ok: false, error: "unused" }),
			discardStale: async () => {},
			cancelAll: async () => {},
			dispose: async () => {},
		};
		const port = makeContractPort({
			loadGraph: async (r) => (r.number === 502 ? holderGraph : waiterGraph),
			assessItem: async () => ({ kind: "merged_to_transit", mergeCommit: "abc", prNumber: 513, mergedAt: "2026-12-01T00:00:00Z" }),
			openHeldTransitPrs: async () => [],
			prQueueWatch: async () => {
				clock += 80_000;
				return { open: true, labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready] };
			},
			assessTransit: async (): Promise<TransitAssessment> => ({
				kind: "waiting_merge_queue",
				prs: [{ pr: ref(553), mode: "label", state: "queued_for_turn" }],
			}),
		});

		const res = await runAgendaDaemon({
			rootRef: waiterGraph.root,
			dataDir,
			policy: { ...fastPolicy, queueWaitStallTimeoutSeconds: 60 },
			contract: port,
			seatHost: noopSeatHost,
			now: () => clock,
			log: () => {},
			onEvent: (ev) => events.push(ev),
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.exitCode).toBe(1);
		expect(res.value.state.status).toBe("blocked");
		expect(events.some((e) => e.kind === "wait_stall_deferred")).toBe(false);
		expect(events.some((e) => e.kind === "wait_stalled")).toBe(true);
	});

	test("multi-repo beginning_queue_transaction acquires 3 repos in strict lexicographical 2PL order without waiting 60s per repo", async () => {
		const dataDir = makeDir("p2-2b-multi-repo-2pl");
		const prA = ref(10, "alpha");
		const prB = ref(20, "beta");
		const prC = ref(30, "gamma");
		const spec = makeNode(600, { ref: ref(600, "alpha") });
		const graph = makeStandaloneGraph(spec, {
			repos: [repo("alpha"), repo("beta"), repo("gamma")],
			plannedRepos: [repo("alpha"), repo("beta"), repo("gamma")],
		});

		const begunOrder: string[] = [];
		const promoted = new Set<string>();
		const noopSeatHost: SeatHost = {
			launch: async () => ({ ok: false, error: "unused" }),
			discardStale: async () => {},
			cancelAll: async () => {},
			dispose: async () => {},
		};
		const ordered = [prA, prB, prC] as const;
		const port = makeContractPort({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "merged_to_transit", mergeCommit: "abc", prNumber: 601, mergedAt: "2026-12-01T00:00:00Z" }),
			beginTransitTransaction: async (prs) => {
				for (const pr of prs) begunOrder.push(refKey(pr));
			},
			prQueueWatch: async (pr) => {
				const k = refKey(pr);
				promoted.add(k);
				return { open: true, labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing] };
			},
			assessTransit: async (): Promise<TransitAssessment> => {
				for (const pr of ordered) {
					const k = refKey(pr);
					if (!begunOrder.includes(k)) {
						return { kind: "needs_queue_begin", prs: [pr] };
					}
					if (!promoted.has(k)) {
						return { kind: "waiting_merge_queue", prs: [{ pr, mode: "label", state: "queued_for_turn" }] };
					}
				}
				return { kind: "closed" };
			},
		});

		const startedAt = Date.now();
		const res = await runAgendaDaemon({
			rootRef: graph.root,
			dataDir,
			policy: { ...fastPolicy, recomputeIntervalSeconds: 60, ciPollSeconds: 20 },
			contract: port,
			seatHost: noopSeatHost,
			queueAcquisitionPollScheduleMs: [10, 20, 40],
			log: () => {},
		});
		const elapsedMs = Date.now() - startedAt;
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.exitCode).toBe(0);
		expect(res.value.state.status).toBe("completed");
		expect(begunOrder).toEqual(["acme/alpha#10", "acme/beta#20", "acme/gamma#30"]);
		expect(elapsedMs).toBeLessThan(2_000);
	});
});
