import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	GHC_LABEL,
	type IssueData,
	MERGE_QUEUE_LABELS,
	type Ref,
	type ReplayOptions,
	refKey,
	type TallyGraph,
	type TallyNodeSpec,
	type TransitAssessment,
} from "../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY } from "../src/domain/dsl.ts";
import { launchToCliArgs } from "../src/domain/issue-meta.ts";
import {
	applyResult,
	initAgenda,
	initPendingAgenda,
	pauseAgenda,
	planEffects,
	reconcileTransit,
	retryAgenda,
	stageMark,
} from "../src/domain/machine.ts";
import { parseResourceSpec } from "../src/domain/resources.ts";
import { type AgendaState, type ConductorPolicy, EMPTY_LAUNCH, type ItemRecord, type TransitStage } from "../src/domain/types.ts";
import { openOmpRpcSession } from "../src/ports/omp-rpc-host.ts";
import { createSeatHost, type SeatHost, type SeatLaunchRequest, type SeatOutcome } from "../src/ports/seat-host.ts";
import type { TallyContractPort } from "../src/ports/tally-contract.ts";
import { createWorktreeManager } from "../src/ports/worktrees.ts";
import { haltAgenda, preflightQueueAdd, resumeAgendas } from "../src/runtime/cli.ts";
import { loadWorkspaceConductorConfig, mergeRepoResources } from "../src/runtime/config.ts";
import {
	classifyWaitingCiReasons,
	findUpstreamDependencyCycle,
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
	tryClaimOrDeferResources,
} from "../src/runtime/pool.ts";
import { type AgendaEvent, acquireAgendaLock, agendaIdForRef, loadAgendaState, saveAgendaState } from "../src/runtime/store.ts";
import { check, gateway, issueData, contract as makeContractPort, pauseAtProblem, prSnap, withOmp } from "./fixtures.ts";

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
		stuck: {},
		attempt: null,
		runs: null,
		lastError: null,
		conversations: {},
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
			transit: { ...state.transit, environment: { head, ready: true } },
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

describe("P0-1b: autoReplayEvidence is orthogonal to shared resources and respects explicit opt-out", () => {
	test.each([
		["testbed:acceptance", false],
		["testbed:acceptance-shared", true],
	] as const)(
		"autoReplayEvidence: true with resources: [%s] runs replayEvidence under pool lock with TALLY_HELD_RESOURCES=testbed and tells the seat whether it shares the resource",
		async (resource, shared) => {
			const dataDir = makeDir(`p0-1b-replay-with-resource-lock-${shared}`);
			const spec = makeNode(101);
			const graph = makeStandaloneGraph(spec);
			const replayCalls: ReplayOptions[] = [];
			const launchedRequests: SeatLaunchRequest[] = [];
			const seatHost: SeatHost = {
				launch: async (req, onDone) => {
					launchedRequests.push(req);
					if (req.role !== "env_prep") return { ok: false, error: "acceptance seat should not launch when replay succeeds" };
					const seat = {
						seatId: "seat-prep",
						targetKey: req.targetKey,
						role: req.role,
						harness: req.harness,
						repo: "acme/app",
						folder: "/tmp",
						worktree: "/tmp/wt",
						sessionId: null,
						pid: null,
						revision: req.revision,
						startedAt: 100,
					};
					queueMicrotask(() =>
						onDone(seat, { kind: "handed_off", handoff: { kind: "submit", prRef: null, summary: "ready" }, sessionId: null }),
					);
					return { ok: true, value: seat };
				},
				reclaim: async () => ({ unpublished: [], failures: [] }),
				discardAgenda: async () => ({ unpublished: [], failures: [] }),
				cancelAll: async () => {},
				dispose: async () => {},
			};
			const port: TallyContractPort = makeContractPort({
				loadGraph: async () => graph,
				assessItem: async () => ({ kind: "merged_to_transit", mergeCommit: "abc", prNumber: 111, mergedAt: "2026-12-01T00:00:00Z" }),
				assessTransit: async (): Promise<TransitAssessment> => {
					if (replayCalls.length === 0) {
						return { kind: "evidence_replayable", target: spec.ref, runnableCount: 3, manualCount: 0, check: check(false) };
					}
					return { kind: "closed" };
				},
				replayEvidence: async (target, opts) => {
					replayCalls.push(opts ?? {});
					const pool = await loadPoolState(dataDir);
					expect(pool.ok).toBe(true);
					return {
						targetRef: refKey(target),
						issueRef: refKey(spec.ref),
						replayed: [{ sourceRecordId: "ev-1", ok: true, exitCode: 0, command: "bun test" }],
						manual: [],
						unpushed: [],
						check: check(true),
					};
				},
			});

			const res = await runAgendaDaemon({
				rootRef: graph.root,
				dataDir,
				policy: { ...fastPolicy, autoReplayEvidence: true },
				contract: port,
				seatHost,
				resources: [resource],
				log: () => {},
			});
			expect(res.ok).toBe(true);
			if (!res.ok) return;
			expect(res.value.exitCode).toBe(0);
			expect(res.value.state.status).toBe("completed");
			expect(replayCalls).toHaveLength(1);
			expect(replayCalls[0]?.env?.TALLY_HELD_RESOURCES).toBe("testbed");
			expect(replayCalls[0]?.env?.TALLY_AGENDA_ROOT).toBe("acme/app#101");
			expect(launchedRequests.map((req) => [req.role, req.heldResources])).toEqual([["env_prep", ["testbed"]]]);
			const brief = await launchedRequests[0]!.brief("/tmp/wt", {});
			expect(brief.includes("## Shared use of testbed")).toBe(shared);
		},
	);

	test("autoReplayEvidence: true with resources: [testbed:acceptance] defers replay_evidence to paused_for_resource when another agenda holds testbed", async () => {
		const dataDir = makeDir("p0-1b-replay-deferred-by-lock");
		const holderRef = ref(100);
		const holderId = agendaIdForRef(holderRef);
		const holderLock = await acquireAgendaLock(dataDir, holderId, refKey(holderRef));
		expect(holderLock.ok).toBe(true);
		if (!holderLock.ok) return;
		try {
			const holderState: AgendaState = {
				...initPendingAgenda(holderId, refKey(holderRef), 10, EMPTY_LAUNCH, ["testbed:acceptance"]),
				status: "running",
				transit: {
					...initPendingAgenda(holderId, refKey(holderRef), 10).transit,
					stage: { kind: "collecting_evidence", target: refKey(holderRef), reasons: ["need"], nextActions: [] },
				},
			};
			await saveAgendaState(dataDir, holderState);
			await enqueuePoolEntry({ dataDir, reference: refKey(holderRef), resources: ["testbed:acceptance"], now: () => 10 });

			const spec = makeNode(102);
			const graph = makeStandaloneGraph(spec);
			let replayCalls = 0;
			const port: TallyContractPort = makeContractPort({
				loadGraph: async () => graph,
				assessItem: async () => ({ kind: "merged_to_transit", mergeCommit: "abc", prNumber: 112, mergedAt: "2026-12-01T00:00:00Z" }),
				assessTransit: async (): Promise<TransitAssessment> => ({
					kind: "evidence_replayable",
					target: spec.ref,
					runnableCount: 2,
					manualCount: 0,
					check: check(false),
				}),
				replayEvidence: async (target) => {
					replayCalls += 1;
					return {
						targetRef: refKey(target),
						issueRef: refKey(spec.ref),
						replayed: [],
						manual: [],
						unpushed: [],
						check: check(true),
					};
				},
			});
			const res = await runAgendaDaemon({
				rootRef: graph.root,
				dataDir,
				policy: { ...fastPolicy, autoReplayEvidence: true },
				contract: port,
				seatHost: {
					launch: async () => ({ ok: false, error: "unused" }),
					reclaim: async () => ({ unpublished: [], failures: [] }),
					discardAgenda: async () => ({ unpublished: [], failures: [] }),
					cancelAll: async () => {},
					dispose: async () => {},
				},
				resources: ["testbed:acceptance"],
				log: () => {},
			});
			expect(res.ok).toBe(true);
			if (!res.ok) return;
			expect(res.value.state.status).toBe("paused");
			expect(res.value.state.pausedForResource).toBe("testbed:acceptance");
			expect(replayCalls).toBe(0);
		} finally {
			await holderLock.value.release();
		}
	});

	test("explicit autoReplayEvidence: false via policy, workspace config, or issue meta skips replayEvidence and enters acceptance seat with held resource", async () => {
		const runCase = async (
			name: string,
			opts: {
				readonly policyAutoReplay: boolean;
				readonly rootBody?: string;
				readonly workspaceAutoReplay?: boolean;
			},
		): Promise<void> => {
			const dataDir = makeDir(`p0-1b-optout-${name}`);
			let workspaceDir: string | null = null;
			if (opts.workspaceAutoReplay !== undefined) {
				workspaceDir = makeDir(`p0-1b-ws-${name}`);
				mkdirSync(join(workspaceDir, ".tally"), { recursive: true });
				writeFileSync(
					join(workspaceDir, ".tally", "conductor.yml"),
					`autoReplayEvidence: ${opts.workspaceAutoReplay}\nrepoResources:\n  acme/app:\n    - testbed:acceptance\n`,
				);
			}
			const spec = makeNode(103);
			const graph: TallyGraph = {
				...makeStandaloneGraph(spec),
				...(opts.rootBody !== undefined ? { rootBody: opts.rootBody } : {}),
			};
			let replayCalls = 0;
			const launchedRequests: SeatLaunchRequest[] = [];
			let transitCalls = 0;
			const seatHost: SeatHost = {
				launch: async (req, onDone) => {
					launchedRequests.push(req);
					const seat = {
						seatId: `seat-acc-${name}`,
						targetKey: req.targetKey,
						role: req.role,
						harness: req.harness,
						repo: "acme/app",
						folder: "/tmp",
						worktree: "/tmp/wt",
						sessionId: `sess-${name}`,
						pid: null,
						revision: req.revision,
						startedAt: 100,
						heldResources: req.heldResources,
					};
					queueMicrotask(() => {
						onDone(seat, {
							kind: "handed_off",
							handoff: { kind: "submit", prRef: null, summary: "verified" },
							sessionId: `sess-${name}`,
						});
					});
					return { ok: true, value: seat };
				},
				reclaim: async () => ({ unpublished: [], failures: [] }),
				discardAgenda: async () => ({ unpublished: [], failures: [] }),
				cancelAll: async () => {},
				dispose: async () => {},
			};
			const port: TallyContractPort = makeContractPort({
				loadGraph: async () => graph,
				assessItem: async () => ({ kind: "merged_to_transit", mergeCommit: "abc", prNumber: 113, mergedAt: "2026-12-01T00:00:00Z" }),
				assessTransit: async (): Promise<TransitAssessment> => {
					transitCalls += 1;
					if (transitCalls <= 2) {
						return { kind: "evidence_replayable", target: spec.ref, runnableCount: 3, manualCount: 0, check: check(false) };
					}
					return { kind: "closed" };
				},
				replayEvidence: async () => {
					replayCalls += 1;
					throw new Error("replayEvidence must be skipped when autoReplayEvidence is explicitly false");
				},
			});

			const res = await runAgendaDaemon({
				rootRef: graph.root,
				dataDir,
				policy: { ...fastPolicy, autoReplayEvidence: opts.policyAutoReplay },
				contract: port,
				seatHost,
				...(workspaceDir !== null ? { launch: { ...EMPTY_LAUNCH, workspace: workspaceDir } } : { resources: ["testbed:acceptance"] }),
				log: () => {},
			});
			expect(res.ok).toBe(true);
			if (!res.ok) return;
			expect(res.value.exitCode).toBe(0);
			expect(res.value.state.status).toBe("completed");
			expect(replayCalls).toBe(0);
			expect(launchedRequests.map((req) => [req.role, req.heldResources])).toEqual([
				["env_prep", ["testbed"]],
				["acceptance", ["testbed"]],
			]);
		};

		await runCase("policy", { policyAutoReplay: false });
		await runCase("workspace", { policyAutoReplay: true, workspaceAutoReplay: false });
		await runCase("issue-meta", {
			policyAutoReplay: true,
			rootBody: "<!-- tally-conductor\nautoReplayEvidence: false\n-->",
		});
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
			reclaim: async () => ({ unpublished: [], failures: [] }),
			discardAgenda: async () => ({ unpublished: [], failures: [] }),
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
			onEvent: (ev) => {
				events.push(ev);
				pauseAtProblem(ev);
			},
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
				readClaim: async () => null,
				releaseClaim: async () => ({ kind: "none" }),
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
		const parsed = parseResourceSpec("testbed:acceptance");
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const spec = parsed.value;
		const entry: PoolEntry = {
			rootKey: "acme/app#1",
			priority: false,
			after: [],
			resources: ["testbed:acceptance"],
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

		const emptyItems = initPendingAgenda("a1", "acme/app#1", 10, EMPTY_LAUNCH, ["testbed:acceptance"]);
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

	test("reconcilePool defers waking transit-ready agenda while testbed:acceptance is held or reserved, yet still wakes deliver-phase peers", async () => {
		const dataDir = makeDir("p0-2b-pool-defer");
		await setPoolMaxParallel({ dataDir, maxParallel: 4, now: () => 10 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#1", resources: ["testbed:acceptance"], now: () => 20 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#2", resources: ["testbed:acceptance"], now: () => 30 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#3", resources: ["testbed:acceptance"], now: () => 40 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#4", resources: ["testbed:acceptance"], now: () => 50 });

		const holderLock = await acquireAgendaLock(dataDir, agendaIdForRef(ref(1)), "acme/app#1");
		expect(holderLock.ok).toBe(true);
		if (!holderLock.ok) return;
		try {
			const st1 = initPendingAgenda(agendaIdForRef(ref(1)), "acme/app#1", 20, EMPTY_LAUNCH, ["testbed:acceptance"]);
			await saveAgendaState(dataDir, {
				...st1,
				transit: { ...st1.transit, stage: { kind: "collecting_evidence", target: "acme/app#1", reasons: ["busy"], nextActions: [] } },
			});
			const st2 = initPendingAgenda(agendaIdForRef(ref(2)), "acme/app#2", 30, EMPTY_LAUNCH, ["testbed:acceptance"]);
			await saveAgendaState(dataDir, {
				...st2,
				items: {
					"acme/app#21": makeItem("acme/app#21", { kind: "merged_to_transit", mergeCommit: "c1", prNumber: 21 }),
				},
				transit: { ...st2.transit, stage: { kind: "waiting_items", unmerged: [] } },
			});
			const st3 = initPendingAgenda(agendaIdForRef(ref(3)), "acme/app#3", 40, EMPTY_LAUNCH, ["testbed:acceptance"]);
			await saveAgendaState(dataDir, {
				...st3,
				items: {
					"acme/app#31": makeItem("acme/app#31", { kind: "implementing", prKey: null, reason: "coding" }),
				},
			});
			const st4 = initPendingAgenda(agendaIdForRef(ref(4)), "acme/app#4", 50, EMPTY_LAUNCH, ["testbed:acceptance"]);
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
				expect(e2?.lastReason).toContain("waiting on resource testbed:acceptance (held by acme/app#1)");
				expect(e4?.status).toBe("queued");
				expect(e4?.lastReason).toContain("waiting on resource testbed:acceptance (held by acme/app#1)");

				await saveAgendaState(dataDir, {
					...st1,
					transit: { ...st1.transit, stage: { kind: "beginning_queue_transaction", prs: [ref(10)] } },
				});
				const poolWithRes = await loadPoolState(dataDir, () => 110);
				expect(poolWithRes.ok).toBe(true);
				if (!poolWithRes.ok) return;
				await savePoolState(dataDir, {
					...poolWithRes.value,
					reservations: { testbed: [{ rootKey: "acme/app#1", reservedAt: 105 }] },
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
					"waiting on resource testbed:acceptance (held by acme/app#1)",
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
				expect(tick3.value.state.reservations?.testbed).toBeUndefined();
				const e4After = tick3.value.state.entries.find((e) => e.rootKey === "acme/app#4");
				expect(e4After?.status).toBe("queued");
				expect(e4After?.lastReason).toContain("waiting on resource testbed:acceptance (held by acme/app#2)");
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
					repo: "acme/app",
					folder: "/tmp",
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
			reclaim: async () => ({ unpublished: [], failures: [] }),
			discardAgenda: async () => ({ unpublished: [], failures: [] }),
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
			onEvent: (ev) => {
				events.push(ev);
				pauseAtProblem(ev);
			},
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
			reclaim: async () => ({ unpublished: [], failures: [] }),
			discardAgenda: async () => ({ unpublished: [], failures: [] }),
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
			onEvent: (ev) => {
				events.push(ev);
				pauseAtProblem(ev);
			},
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
			reclaim: async () => ({ unpublished: [], failures: [] }),
			discardAgenda: async () => ({ unpublished: [], failures: [] }),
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
			onEvent: (ev) => {
				events.push(ev);
				pauseAtProblem(ev);
			},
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
				reclaim: async () => ({ unpublished: [], failures: [] }),
				discardAgenda: async () => ({ unpublished: [], failures: [] }),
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
				onEvent: (ev) => {
					events.push(ev);
					pauseAtProblem(ev);
				},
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
			reclaim: async () => ({ unpublished: [], failures: [] }),
			discardAgenda: async () => ({ unpublished: [], failures: [] }),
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
			onEvent: (ev) => {
				events.push(ev);
				pauseAtProblem(ev);
			},
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.exitCode).toBe(0);
		expect(res.value.state.status).toBe("paused");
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
			reclaim: async () => ({ unpublished: [], failures: [] }),
			discardAgenda: async () => ({ unpublished: [], failures: [] }),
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

describe("R2 hardening regressions (P0 #1-#2, P1 #3-#4, P2 path safety)", () => {
	test("P0 #1: classifyWaitingCiReasons splits mixed mergeable/pending reasons and daemon level-triggers on 304 cached green/missing pending", async () => {
		const mixed = classifyWaitingCiReasons([
			"acme/app#10: mergeable = CONFLICTING（GitHub 正在更新可合并性缓存，稍后重试）",
			"acme/lib#20 test：pending",
			"acme/web#30: deploy/preview：pending（检查仍在运行，等待完成）",
		]);
		expect(mixed.hasUnrecognized).toBe(false);
		expect(mixed.mergeablePrs).toEqual([{ pr: ref(10, "app"), expected: "CONFLICTING" }]);
		expect(mixed.ciPrs).toEqual([ref(20, "lib"), ref(30, "web")]);
		expect([...(mixed.pendingByPr.get("acme/lib#20") ?? [])]).toEqual(["test"]);
		expect([...(mixed.pendingByPr.get("acme/web#30") ?? [])]).toEqual(["deploy/preview"]);

		const dataDir = makeDir("r2-p0-1-level-trigger-304");
		const spec = makeNode(701);
		const graph = makeStandaloneGraph(spec);
		let assessCalls = 0;
		let lightProbes = 0;
		const noopSeatHost: SeatHost = {
			launch: async () => ({ ok: false, error: "unused" }),
			reclaim: async () => ({ unpublished: [], failures: [] }),
			discardAgenda: async () => ({ unpublished: [], failures: [] }),
			cancelAll: async () => {},
			dispose: async () => {},
		};
		const port = makeContractPort({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "merged_to_transit", mergeCommit: "abc", prNumber: 711, mergedAt: "2026-12-01T00:00:00Z" }),
			assessTransit: async (): Promise<TransitAssessment> => {
				assessCalls += 1;
				if (assessCalls === 1) {
					return { kind: "waiting_ci", reasons: ["acme/app#711 test：pending"] };
				}
				return { kind: "closed" };
			},
			prLightProbe: async () => {
				lightProbes += 1;
				return {
					kind: "unchanged",
					snapshot: {
						ref: ref(711),
						state: "OPEN",
						isDraft: false,
						headSha: "a".repeat(40),
						headRefName: graph.transitBranch,
						baseRefName: "main",
						baseSha: "b".repeat(40),
						labels: [GHC_LABEL],
						mergeable: "MERGEABLE",
						mergeableState: "clean",
						checks: {
							headSha: "a".repeat(40),
							checks: [{ name: "test", state: "success" }],
							totalCount: 1,
							summary: "success",
							pendingChecks: [],
							failedChecks: [],
							hasTestCheck: true,
						},
					},
					rateLimit: null,
					rateLimitState: { kind: "unknown" },
				};
			},
		});
		const res = await runAgendaDaemon({
			rootRef: graph.root,
			dataDir,
			policy: { ...fastPolicy, recomputeIntervalSeconds: 0.03, ciPollSeconds: 0.02 },
			contract: port,
			seatHost: noopSeatHost,
			log: () => {},
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.exitCode).toBe(0);
		expect(res.value.state.status).toBe("completed");
		expect(lightProbes).toBeGreaterThanOrEqual(1);
		expect(assessCalls).toBe(2);

		const dataDirMissing = makeDir("r2-p0-1-missing-pending-304");
		let missingAssess = 0;
		const portMissing = makeContractPort({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "merged_to_transit", mergeCommit: "abc", prNumber: 711, mergedAt: "2026-12-01T00:00:00Z" }),
			assessTransit: async (): Promise<TransitAssessment> => {
				missingAssess += 1;
				if (missingAssess === 1) {
					return { kind: "waiting_ci", reasons: ["acme/app#711 deploy/preview：pending"] };
				}
				return { kind: "closed" };
			},
			prLightProbe: async () => ({
				kind: "unchanged",
				snapshot: {
					ref: ref(711),
					state: "OPEN",
					isDraft: false,
					headSha: "a".repeat(40),
					headRefName: graph.transitBranch,
					baseRefName: "main",
					baseSha: "b".repeat(40),
					labels: [GHC_LABEL],
					mergeable: "MERGEABLE",
					mergeableState: "clean",
					checks: {
						headSha: "a".repeat(40),
						checks: [{ name: "other-check", state: "pending" }],
						totalCount: 1,
						summary: "pending",
						pendingChecks: ["other-check"],
						failedChecks: [],
						hasTestCheck: false,
					},
				},
				rateLimit: null,
				rateLimitState: { kind: "unknown" },
			}),
		});
		const resMissing = await runAgendaDaemon({
			rootRef: graph.root,
			dataDir: dataDirMissing,
			policy: { ...fastPolicy, recomputeIntervalSeconds: 0.03, ciPollSeconds: 0.02 },
			contract: portMissing,
			seatHost: noopSeatHost,
			log: () => {},
		});
		expect(resMissing.ok).toBe(true);
		if (!resMissing.ok) return;
		expect(resMissing.value.exitCode).toBe(0);
		expect(missingAssess).toBe(2);

		const dataDirMixed = makeDir("r2-p0-1-mixed-mergeable");
		let mixedAssess = 0;
		const mergeablePolled: string[] = [];
		const lightPolled: string[] = [];
		const portMixed = makeContractPort({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "merged_to_transit", mergeCommit: "abc", prNumber: 711, mergedAt: "2026-12-01T00:00:00Z" }),
			assessTransit: async (): Promise<TransitAssessment> => {
				mixedAssess += 1;
				if (mixedAssess === 1) {
					return {
						kind: "waiting_ci",
						reasons: ["acme/app#711: mergeable = CONFLICTING（GitHub 正在更新可合并性缓存，稍后重试）", "acme/lib#712 test：pending"],
					};
				}
				return { kind: "closed" };
			},
			prMergeable: async (pr) => {
				mergeablePolled.push(refKey(pr));
				return "MERGEABLE";
			},
			prLightProbe: async (pr) => {
				lightPolled.push(refKey(pr));
				return { kind: "unchanged", snapshot: null, rateLimit: null, rateLimitState: { kind: "unknown" } };
			},
		});
		const resMixed = await runAgendaDaemon({
			rootRef: graph.root,
			dataDir: dataDirMixed,
			policy: { ...fastPolicy, recomputeIntervalSeconds: 0.03, ciPollSeconds: 0.02 },
			contract: portMixed,
			seatHost: noopSeatHost,
			log: () => {},
		});
		expect(resMixed.ok).toBe(true);
		if (!resMixed.ok) return;
		expect(resMixed.value.exitCode).toBe(0);
		expect(mergeablePolled).toEqual(["acme/app#711"]);
		expect(lightPolled).toEqual([]);
		expect(mixedAssess).toBe(2);
	});

	test("P0 #2: inFlightResourceGates blocks queued pre-2PL peer while running tree is in waiting_ci without persisting pre-2PL reservations", async () => {
		const dataDir = makeDir("r2-p0-2-in-flight-gates");
		await setPoolMaxParallel({ dataDir, maxParallel: 4, now: () => 10 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#721", resources: ["testbed:acceptance"], now: () => 20 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#722", resources: ["testbed:acceptance"], now: () => 30 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#723", resources: ["testbed:acceptance"], now: () => 40 });

		const lockB = await acquireAgendaLock(dataDir, agendaIdForRef(ref(721)), "acme/app#721");
		expect(lockB.ok).toBe(true);
		if (!lockB.ok) return;
		try {
			const stB = initPendingAgenda(agendaIdForRef(ref(721)), "acme/app#721", 20, EMPTY_LAUNCH, ["testbed:acceptance"]);
			await saveAgendaState(dataDir, {
				...stB,
				items: {
					"acme/app#7211": makeItem("acme/app#7211", { kind: "merged_to_transit", mergeCommit: "c1", prNumber: 7211 }),
				},
				transit: { ...stB.transit, stage: { kind: "waiting_ci", reasons: ["acme/app#7211 test：pending"] } },
			});
			const stA = initPendingAgenda(agendaIdForRef(ref(722)), "acme/app#722", 30, EMPTY_LAUNCH, ["testbed:acceptance"]);
			await saveAgendaState(dataDir, {
				...stA,
				items: {
					"acme/app#7221": makeItem("acme/app#7221", { kind: "merged_to_transit", mergeCommit: "c2", prNumber: 7221 }),
				},
				transit: { ...stA.transit, stage: { kind: "waiting_items", unmerged: [] } },
			});
			const stC = initPendingAgenda(agendaIdForRef(ref(723)), "acme/app#723", 40, EMPTY_LAUNCH, ["testbed:acceptance"]);
			await saveAgendaState(dataDir, {
				...stC,
				items: {
					"acme/app#7231": makeItem("acme/app#7231", { kind: "merged_to_transit", mergeCommit: "c3", prNumber: 7231 }),
				},
				transit: { ...stC.transit, stage: { kind: "waiting_items", unmerged: [] } },
			});

			const spawned: string[] = [];
			const paused: string[] = [];
			const tick1 = await reconcilePool({
				dataDir,
				spawn: async (opts) => {
					spawned.push(opts.reference);
					return { kind: "started", pid: 9101, logPath: "/tmp/log" };
				},
				pause: async (r) => {
					paused.push(refKey(r));
				},
				isIssueClosed: async () => false,
				now: () => 100,
			});
			expect(tick1.ok).toBe(true);
			if (!tick1.ok) return;
			expect(spawned).toEqual([]);
			expect(paused).toEqual([]);
			expect(tick1.value.state.reservations).toEqual({});
			expect(tick1.value.state.entries.find((e) => e.rootKey === "acme/app#722")?.lastReason).toContain(
				"waiting on resource testbed:acceptance (held by acme/app#721)",
			);

			const claimedB = await tryClaimOrDeferResources(dataDir, "acme/app#721", ["testbed:acceptance"], 120);
			expect(claimedB.ok).toBe(true);
			if (claimedB.ok) expect(claimedB.value.kind).toBe("claimed");

			await saveAgendaState(dataDir, {
				...stB,
				items: {
					"acme/app#7211": makeItem("acme/app#7211", { kind: "merged_to_transit", mergeCommit: "c1", prNumber: 7211 }),
				},
				transit: { ...stB.transit, stage: { kind: "publishing_evidence", target: "acme/app#721", reason: "done" } },
			});
			const tick2 = await reconcilePool({
				dataDir,
				spawn: async (opts) => {
					spawned.push(opts.reference);
					return { kind: "started", pid: 9102, logPath: "/tmp/log" };
				},
				pause: async (r) => {
					paused.push(refKey(r));
				},
				isIssueClosed: async () => false,
				now: () => 150,
			});
			expect(tick2.ok).toBe(true);
			if (!tick2.ok) return;
			expect(spawned).toEqual(["acme/app#722"]);
			expect(tick2.value.state.reservations).toEqual({});
			expect(tick2.value.state.entries.find((e) => e.rootKey === "acme/app#723")?.status).toBe("queued");
			expect(tick2.value.state.entries.find((e) => e.rootKey === "acme/app#723")?.lastReason).toContain(
				"waiting on resource testbed:acceptance (held by acme/app#722)",
			);
		} finally {
			await lockB.value.release();
		}
	});

	test("P0 #2: pausedCandidates only writes nextReservations for pausedForResource or held specs, never incidental pre-2PL specs", async () => {
		const dataDir = makeDir("r2-p0-2-paused-reserve-scope");
		await setPoolMaxParallel({ dataDir, maxParallel: 4, now: () => 10 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#731", resources: ["other:acceptance", "testbed:acceptance"], now: () => 20 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#732", resources: ["testbed:acceptance"], now: () => 30 });

		const loaded = await loadPoolState(dataDir, () => 40);
		expect(loaded.ok).toBe(true);
		if (!loaded.ok) return;
		await savePoolState(dataDir, {
			...loaded.value,
			entries: loaded.value.entries.map((e) =>
				e.rootKey === "acme/app#731"
					? { ...e, status: "paused_for_resource", pausedForResource: "other:acceptance", pausedForResourceAt: 35 }
					: e,
			),
		});
		const st731 = initPendingAgenda(agendaIdForRef(ref(731)), "acme/app#731", 20, EMPTY_LAUNCH, ["other:acceptance", "testbed:acceptance"]);
		await saveAgendaState(dataDir, {
			...st731,
			items: { "acme/app#7311": makeItem("acme/app#7311", { kind: "merged_to_transit", mergeCommit: "c1", prNumber: 7311 }) },
			transit: { ...st731.transit, stage: { kind: "waiting_items", unmerged: [] } },
		});
		const st732 = initPendingAgenda(agendaIdForRef(ref(732)), "acme/app#732", 30, EMPTY_LAUNCH, ["testbed:acceptance"]);
		await saveAgendaState(dataDir, {
			...st732,
			items: { "acme/app#7321": makeItem("acme/app#7321", { kind: "merged_to_transit", mergeCommit: "c2", prNumber: 7321 }) },
			transit: { ...st732.transit, stage: { kind: "waiting_items", unmerged: [] } },
		});

		const spawned: string[] = [];
		const tick = await reconcilePool({
			dataDir,
			spawn: async (opts) => {
				spawned.push(opts.reference);
				return { kind: "started", pid: 9201, logPath: "/tmp/log" };
			},
			pause: async () => {},
			isIssueClosed: async () => false,
			now: () => 100,
		});
		expect(tick.ok).toBe(true);
		if (!tick.ok) return;
		expect(spawned).toEqual(["acme/app#731"]);
		expect(tick.value.state.reservations?.other).toEqual([{ rootKey: "acme/app#731", reservedAt: 100 }]);
		expect(tick.value.state.reservations?.testbed).toBeUndefined();
		expect(tick.value.state.entries.find((e) => e.rootKey === "acme/app#732")?.status).toBe("queued");
	});

	test("P1 #3: waitUpstreamFor blocks pool transitive and body Depends on cycles, promotes tree rootOwner in pool without bug label, and normalizes on SIGUSR1 pause", async () => {
		const cycleEntries: PoolEntry[] = [
			{
				rootKey: "acme/tree#459",
				priority: false,
				after: ["acme/mid#50"],
				resources: [],
				launch: EMPTY_LAUNCH,
				enqueuedAt: 1,
				startedAt: null,
				pausedForResource: null,
				pausedForResourceAt: null,
				status: "queued",
				lastReason: null,
				updatedAt: 1,
			},
			{
				rootKey: "acme/mid#50",
				priority: false,
				after: ["acme/e2e#4"],
				resources: [],
				launch: EMPTY_LAUNCH,
				enqueuedAt: 2,
				startedAt: null,
				pausedForResource: null,
				pausedForResourceAt: null,
				status: "queued",
				lastReason: null,
				updatedAt: 2,
			},
		];
		const detected = findUpstreamDependencyCycle("acme/e2e#4", new Set(["acme/e2e#4"]), "acme/tree#459", [], cycleEntries);
		expect(detected).toEqual(["acme/e2e#4", "acme/tree#459", "acme/mid#50", "acme/e2e#4"]);

		const dataDir = makeDir("r2-p1-3-cycle-and-root-promote");
		const spec = makeNode(4, { ref: ref(4, "e2e") });
		const graph = makeStandaloneGraph(spec);
		await enqueuePoolEntry({ dataDir, reference: "acme/e2e#4", now: () => 10 });
		await enqueuePoolEntry({ dataDir, reference: "acme/tree#459", after: ["acme/mid#50"], priority: false, now: () => 11 });
		await enqueuePoolEntry({ dataDir, reference: "acme/mid#50", after: ["acme/e2e#4"], priority: false, now: () => 12 });
		await enqueuePoolEntry({ dataDir, reference: "acme/tree#800", priority: false, now: () => 13 });

		const promotedBugCalls: string[] = [];
		const callbackResults: { readonly label: string; readonly ok: boolean; readonly detail: string }[] = [];
		const seatHost: SeatHost = {
			launch: async (req, onDone) => {
				const seat = {
					seatId: "seat-p1-3",
					targetKey: req.targetKey,
					role: req.role,
					harness: req.harness,
					repo: "acme/app",
					folder: "/tmp",
					worktree: "/tmp/wt",
					sessionId: "sess-p1-3",
					pid: null,
					revision: req.revision,
					startedAt: 100,
				};
				queueMicrotask(async () => {
					const rPoolCycle = await req.onWaitUpstream!({ issues: [ref(18, "e2e")], reason: "child of downstream pool tree" });
					callbackResults.push({
						label: "pool_cycle",
						ok: rPoolCycle.ok,
						detail: rPoolCycle.ok ? "ok" : rPoolCycle.error,
					});

					const rBodyCycle = await req.onWaitUpstream!({ issues: [ref(19, "e2e")], reason: "child of reverse dependsOn tree" });
					callbackResults.push({
						label: "body_cycle",
						ok: rBodyCycle.ok,
						detail: rBodyCycle.ok ? "ok" : rBodyCycle.error,
					});

					const rTreeRoot = await req.onWaitUpstream!({ issues: [ref(801, "e2e")], reason: "child of valid upstream tree root" });
					callbackResults.push({
						label: "valid_tree_root",
						ok: rTreeRoot.ok,
						detail:
							rTreeRoot.ok && rTreeRoot.value !== undefined && typeof rTreeRoot.value !== "string"
								? rTreeRoot.value.resolvedIssues.map(refKey).join(",")
								: "unexpected",
					});

					onDone(seat, {
						kind: "handed_off",
						handoff: { kind: "wait_upstream", issues: [ref(801, "e2e")], reason: "child of valid upstream tree root" },
						sessionId: "sess-p1-3",
					});
					process.emit("SIGUSR1", "SIGUSR1");
				});
				return { ok: true, value: seat };
			},
			reclaim: async () => ({ unpublished: [], failures: [] }),
			discardAgenda: async () => ({ unpublished: [], failures: [] }),
			cancelAll: async () => {},
			dispose: async () => {},
		};
		const port = makeContractPort({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "wip" }),
			getIssue: async (r) => {
				const k = refKey(r);
				if (k === "acme/e2e#18") return makeIssue(r, { state: "OPEN", parent: ref(459, "tree") });
				if (k === "acme/tree#459") return makeIssue(r, { state: "OPEN", parent: null, body: "树形：跨仓特性\nSession：omp s1\n" });
				if (k === "acme/e2e#19") return makeIssue(r, { state: "OPEN", parent: ref(460, "tree") });
				if (k === "acme/tree#460") {
					return makeIssue(r, {
						state: "OPEN",
						parent: null,
						body: "树形：跨仓特性\nSession：omp s2\n\n## 依赖关系\n- Depends on: acme/e2e#4\n",
					});
				}
				if (k === "acme/e2e#801") return makeIssue(r, { state: "OPEN", parent: ref(800, "tree") });
				if (k === "acme/tree#800") {
					return makeIssue(r, {
						state: "OPEN",
						parent: null,
						labels: [GHC_LABEL],
						body: "树形：跨仓特性\nSession：omp s3\n",
					});
				}
				throw new Error(`unexpected getIssue ${k}`);
			},
			promoteStandaloneBug: async (r) => {
				promotedBugCalls.push(refKey(r));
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
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(callbackResults).toEqual([
			{
				label: "pool_cycle",
				ok: false,
				detail:
					"Circular upstream dependency detected: acme/e2e#4 -> acme/tree#459 -> acme/mid#50 -> acme/e2e#4; refusing to wait on acme/tree#459",
			},
			{
				label: "body_cycle",
				ok: false,
				detail: "Circular upstream dependency detected: acme/e2e#4 -> acme/tree#460 -> acme/e2e#4; refusing to wait on acme/tree#460",
			},
			{
				label: "valid_tree_root",
				ok: true,
				detail: "acme/tree#800",
			},
		]);
		expect(promotedBugCalls).toEqual([]);
		expect(res.value.state.waitingOn).toEqual(["acme/tree#800"]);
		expect(res.value.state.items[spec.key]?.stage).toEqual({
			kind: "waiting_external_deps",
			waitingOn: ["acme/tree#800"],
			reason: "child of valid upstream tree root",
		});
		const poolAfter = await loadPoolState(dataDir);
		expect(poolAfter.ok).toBe(true);
		if (!poolAfter.ok) return;
		expect(poolAfter.value.entries.find((e) => e.rootKey === "acme/tree#800")?.priority).toBe(true);
	});

	test("P1 #3: seat-host markHandoff stores normalized resolvedIssues returned by onWaitUpstream", async () => {
		const dataDir = makeDir("r2-p1-3-seat-host-norm");
		const fakeOmp = join(dataDir, "fake-omp-norm-wu");
		await Bun.write(
			fakeOmp,
			`#!/usr/bin/env bun
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let promptId = "";
let buf = "";
const dec = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
	buf += dec.decode(chunk, { stream: true });
	for (let idx = buf.indexOf("\\n"); idx !== -1; idx = buf.indexOf("\\n")) {
		const line = buf.slice(0, idx).trim();
		buf = buf.slice(idx + 1);
		if (line === "") continue;
		const msg = JSON.parse(line);
		if (msg.type === "set_host_tools") {
			write({ id: msg.id, type: "response", command: "set_host_tools", success: true });
		} else if (msg.type === "get_state") {
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-norm", sessionFile: "/tmp/s.jsonl" } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			write({
				type: "host_tool_call",
				id: "tc-1",
				toolCallId: "tc-1",
				toolName: "tally_wait_upstream",
				arguments: { issues: ["acme/e2e#18"], reason: "child" },
			});
		} else if (msg.type === "abort") {
			write({ id: msg.id, type: "response", command: "abort", success: true });
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true });
		}
	}
}
`,
		);
		await Bun.$`chmod 755 ${fakeOmp}`;
		const wtDir = makeDir("r2-p1-3-seat-host-wt");
		const host = createSeatHost({
			dataDir,
			worktrees: {
				...createWorktreeManager(wtDir),
				prepare: async (worktreePath, spec) => {
					mkdirSync(worktreePath, { recursive: true });
					return {
						ok: true,
						value: {
							repoRoot: wtDir,
							path: worktreePath,
							head: "a".repeat(40),
							baseRef: `origin/${spec.targetBase}`,
							localBranch: spec.kind === "branch" ? spec.branchName : null,
							isolation: { kind: "omp_git" },
						},
					};
				},
				linkWorkspaceSiblings: async () => [],
				publish: async () => null,
				release: async () => ({ ok: true, value: null }),
				discardStale: async () => [],
			},
			gateway,
			idleTimeoutMs: 5_000,
			harnesses: withOmp(fakeOmp),
			abortGraceMs: 500,
		});
		const done = Promise.withResolvers<SeatOutcome>();
		try {
			const launched = await host.launch(
				{
					agendaId: "agenda-norm",
					targetKey: "acme/app#1",
					role: "deliver",
					revision: 1,
					harness: { kind: "omp", profile: "tally" },
					worktreeSpec: { kind: "branch", repo: repo("app"), targetBase: "main", branchName: "tally/norm" },
					brief: () => "deliver",
					seatContext: async () => "{}",
					onVerdict: async () => ({ ok: false, error: "unused" }),
					onRecordEvidence: async () => ({ ok: false, error: "unused" }),
					onWaitUpstream: async () => ({
						ok: true,
						value: {
							responseJson: JSON.stringify({
								ok: true,
								accepted: "wait_upstream",
								issues: ["acme/tree#459"],
								resolvedToRoot: "acme/tree#459",
							}),
							resolvedIssues: [ref(459, "tree")],
						},
					}),
				},
				(_seat, outcome) => done.resolve(outcome),
			);
			expect(launched.ok).toBe(true);
			const outcome = await done.promise;
			expect(outcome).toEqual({
				kind: "handed_off",
				handoff: {
					kind: "wait_upstream",
					issues: [ref(459, "tree")],
					reason: "child",
				},
				sessionId: "sess-norm",
			});
		} finally {
			await host.dispose();
		}
	});

	test("P1 #4: rateLimitUntilMs prevents concurrent triggerWake() from breaching 429 backoff window", async () => {
		const dataDir = makeDir("r2-p1-4-rate-limit-until");
		const n1 = makeNode(801);
		const n2 = makeNode(802);
		const graph: TallyGraph = {
			...makeStandaloneGraph(n1),
			isTree: true,
			root: ref(800),
			rootKey: "acme/app#800",
			nodes: [n1, n2],
		};

		let n1AssessCalls = 0;
		let hit429At = 0;
		let nextCallAfter429At = 0;
		let n2Merged = false;
		const seatHost: SeatHost = {
			launch: async (req, onDone) => {
				const seat = {
					seatId: `seat-${req.targetKey}`,
					targetKey: req.targetKey,
					role: req.role,
					harness: req.harness,
					repo: "acme/app",
					folder: "/tmp",
					worktree: "/tmp/wt",
					sessionId: "sess-rl",
					pid: null,
					revision: req.revision,
					startedAt: Date.now(),
				};
				setTimeout(() => {
					n2Merged = true;
					onDone(seat, {
						kind: "handed_off",
						handoff: { kind: "submit", prRef: ref(8020), summary: "done" },
						sessionId: "sess-rl",
					});
				}, 20);
				return { ok: true, value: seat };
			},
			reclaim: async () => ({ unpublished: [], failures: [] }),
			discardAgenda: async () => ({ unpublished: [], failures: [] }),
			cancelAll: async () => {},
			dispose: async () => {},
		};
		const port = makeContractPort({
			loadGraph: async () => graph,
			assessItem: async (node) => {
				if (node.key === n2.key) {
					if (!n2Merged) return { kind: "needs_implementation", pr: null, reason: "wip" };
					return { kind: "merged_to_transit", mergeCommit: "c2", prNumber: 8020, mergedAt: "2026-12-01T00:00:00Z" };
				}
				n1AssessCalls += 1;
				if (n1AssessCalls === 1) {
					return { kind: "waiting_mergeable", pr: prSnap(8010) };
				}
				if (n1AssessCalls === 2) {
					hit429At = Date.now();
					throw new Error("gh api failed: HTTP 429 API rate limit exceeded");
				}
				if (nextCallAfter429At === 0) {
					nextCallAfter429At = Date.now();
				}
				return { kind: "merged_to_transit", mergeCommit: "c1", prNumber: 8010, mergedAt: "2026-12-01T00:00:00Z" };
			},
			prMergeable: async () => "MERGEABLE",
			assessTransit: async () => ({ kind: "closed" }),
		});

		const res = await runAgendaDaemon({
			rootRef: graph.root,
			dataDir,
			policy: { ...fastPolicy, recomputeIntervalSeconds: 0.01, ciPollSeconds: 0.01 },
			contract: port,
			seatHost,
			rateLimitBaseBackoffMs: 140,
			rateLimitMaxBackoffMs: 280,
			log: () => {},
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.exitCode).toBe(0);
		expect(res.value.state.status).toBe("completed");
		expect(hit429At).toBeGreaterThan(0);
		expect(nextCallAfter429At).toBeGreaterThan(0);
		expect(nextCallAfter429At - hit429At).toBeGreaterThanOrEqual(115);
	});

	test("P2: openOmpRpcSession rejects unsafe seatId path segments before spawning", async () => {
		const sessionDir = makeDir("r2-p2-seat-id-safe");
		for (const badSeatId of ["../escape", "a/b", "a\\b", "..", "."]) {
			const res = await openOmpRpcSession({
				harness: { kind: "omp", profile: "tally" },
				role: "deliver",
				cwd: sessionDir,
				sessionDir,
				seatId: badSeatId,
				handlers: {
					seat: async () => ({ ok: true, value: "{}" }),
					openPr: async () => ({ ok: false, error: "unused" }),
					fileIssue: async () => ({ ok: false, error: "unused" }),
					fileUpstreamIssue: async () => ({ ok: false, error: "unused" }),
					submit: async () => ({ ok: false, error: "unused" }),
					verdict: async () => ({ ok: false, error: "unused" }),
					recordEvidence: async () => ({ ok: false, error: "unused" }),
					waitUpstream: async () => ({ ok: false, error: "unused" }),
					acquireResource: async () => ({ ok: false, error: "unused" }),
					escalate: async () => ({ ok: false, error: "unused" }),
				},
			});
			expect(res.ok).toBe(false);
			if (!res.ok) expect(res.error).toContain("Invalid seatId path segment");
		}
	});

	test("P1 #1b: waiting_ci with mergeable = MERGEABLE refreshes transit instead of polling prMergeable forever", async () => {
		const dataDir = makeDir("r2-p1-1b-mergeable-refresh");
		const spec = makeNode(805);
		const graph = makeStandaloneGraph(spec);
		let assessTransitCalls = 0;
		let prMergeableCalls = 0;
		const port = makeContractPort({
			loadGraph: async () => graph,
			assessItem: async () => ({
				kind: "merged_to_transit",
				mergeCommit: "abc",
				prNumber: 1,
				mergedAt: "2026-12-01T00:00:00Z",
			}),
			prMergeable: async () => {
				prMergeableCalls += 1;
				return "MERGEABLE";
			},
			assessTransit: async () => {
				assessTransitCalls += 1;
				if (assessTransitCalls === 1) {
					return {
						kind: "waiting_ci",
						prs: [prSnap(50)],
						reasons: ["acme/app#50: mergeable = MERGEABLE（GitHub 正在更新可合并性缓存，稍后重试）"],
					};
				}
				return { kind: "closed" };
			},
		});
		const res = await runAgendaDaemon({
			rootRef: graph.root,
			dataDir,
			policy: { ...fastPolicy, recomputeIntervalSeconds: 0.01, ciPollSeconds: 0.01, waitStallTimeoutSeconds: 2 },
			contract: port,
			seatHost: {
				launch: async () => ({ ok: false, error: "unused" }),
				reclaim: async () => ({ unpublished: [], failures: [] }),
				discardAgenda: async () => ({ unpublished: [], failures: [] }),
				cancelAll: async () => {},
				dispose: async () => {},
			},
			log: () => {},
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.exitCode).toBe(0);
		expect(res.value.state.status).toBe("completed");
		expect(assessTransitCalls).toBeGreaterThanOrEqual(2);
		expect(prMergeableCalls).toBe(0);
	});
});

describe("workspace .tally/conductor.yml config, host-key rejection, and precedence", () => {
	test("loadWorkspaceConductorConfig returns null when absent, parses allowed workspace fields, and rejects dataDir/launcher/unknown keys", async () => {
		const emptyWs = makeDir("ws-missing");
		expect(await loadWorkspaceConductorConfig(emptyWs)).toEqual({ ok: true, value: null });

		const validWs = makeDir("ws-valid");
		mkdirSync(join(validWs, ".tally"), { recursive: true });
		writeFileSync(
			join(validWs, ".tally", "conductor.yml"),
			[
				"harness: omp:ws-custom",
				"promptsDir: ./custom-prompts",
				"autoReplayEvidence: false",
				"repos:",
				"  acme/app: ./app",
				"env:",
				"  ACME_DESIGN_DIR: ./design",
				"repoResources:",
				"  acme/e2e:",
				"    - testbed:acceptance",
			].join("\n"),
		);
		const parsed = await loadWorkspaceConductorConfig(validWs);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok || parsed.value === null) throw new Error("expected workspace config");
		expect(parsed.value.harness).toEqual({ kind: "omp", profile: "ws-custom" });
		expect(parsed.value.promptsDir).toBe(join(validWs, "custom-prompts"));
		expect(parsed.value.autoReplayEvidence).toBe(false);
		expect(parsed.value.repos).toEqual({ "acme/app": join(validWs, "app") });
		expect(parsed.value.env).toEqual({ ACME_DESIGN_DIR: "./design" });
		expect(parsed.value.repoResources).toEqual({ "acme/e2e": ["testbed:acceptance"] });

		const merged = mergeRepoResources({ "acme/e2e": ["old:acceptance"], "acme/lib": ["gpu:acceptance"] }, parsed.value.repoResources);
		expect(merged).toEqual({
			ok: true,
			value: {
				"acme/e2e": ["testbed:acceptance"],
				"acme/lib": ["gpu:acceptance"],
			},
		});

		for (const forbidden of ["dataDir: /tmp/evil\n", "launcher:\n  linkPort: 1234\n", "policy:\n  autoLand: false\n"]) {
			const badWs = makeDir(`ws-bad-${forbidden.slice(0, 6)}`);
			mkdirSync(join(badWs, ".tally"), { recursive: true });
			writeFileSync(join(badWs, ".tally", "conductor.yml"), forbidden);
			const res = await loadWorkspaceConductorConfig(badWs);
			expect(res.ok).toBe(false);
		}
	});

	test("daemon enforces DEFAULT_POLICY < global < workspace < issue meta < CLI precedence for autoReplayEvidence, harness, env, and repoResources", async () => {
		const wsDir = makeDir("ws-precedence");
		mkdirSync(join(wsDir, ".tally"), { recursive: true });
		writeFileSync(
			join(wsDir, ".tally", "conductor.yml"),
			[
				"autoReplayEvidence: false",
				"harness: omp:from-ws",
				"env:",
				"  FROM_WS: ws",
				"  SHARED: ws",
				"repoResources:",
				"  acme/app:",
				"    - testbed:acceptance",
			].join("\n"),
		);

		const runScenario = async (
			tag: string,
			opts: {
				readonly rootBody?: string;
				readonly cliLaunch?: typeof EMPTY_LAUNCH;
			},
		): Promise<{
			readonly replayCalls: number;
			readonly replayEnv: Readonly<Record<string, string>> | undefined;
			readonly seats: SeatLaunchRequest[];
		}> => {
			const dataDir = makeDir(`ws-prec-run-${tag}`);
			const spec = makeNode(901);
			const graph: TallyGraph = {
				...makeStandaloneGraph(spec),
				...(opts.rootBody !== undefined ? { rootBody: opts.rootBody } : {}),
			};
			let replayCalls = 0;
			let replayEnv: Readonly<Record<string, string>> | undefined;
			const seats: SeatLaunchRequest[] = [];
			const seatHost: SeatHost = {
				launch: async (req, onDone) => {
					seats.push(req);
					const seat = {
						seatId: `seat-${tag}`,
						targetKey: req.targetKey,
						role: req.role,
						harness: req.harness,
						repo: "acme/app",
						folder: "/tmp",
						worktree: "/tmp/wt",
						sessionId: `sess-${tag}`,
						pid: null,
						revision: req.revision,
						startedAt: 100,
						heldResources: req.heldResources,
					};
					queueMicrotask(() => {
						onDone(seat, {
							kind: "handed_off",
							handoff: { kind: "submit", prRef: null, summary: "done" },
							sessionId: `sess-${tag}`,
						});
					});
					return { ok: true, value: seat };
				},
				reclaim: async () => ({ unpublished: [], failures: [] }),
				discardAgenda: async () => ({ unpublished: [], failures: [] }),
				cancelAll: async () => {},
				dispose: async () => {},
			};
			const port: TallyContractPort = makeContractPort({
				loadGraph: async () => graph,
				assessItem: async () => ({ kind: "merged_to_transit", mergeCommit: "abc", prNumber: 911, mergedAt: "2026-12-01T00:00:00Z" }),
				assessTransit: async (): Promise<TransitAssessment> => {
					if (replayCalls === 0 && !seats.some((req) => req.role === "acceptance")) {
						return { kind: "evidence_replayable", target: spec.ref, runnableCount: 2, manualCount: 0, check: check(false) };
					}
					return { kind: "closed" };
				},
				replayEvidence: async (target, replayOpts) => {
					replayCalls += 1;
					replayEnv = replayOpts?.env;
					return {
						targetRef: refKey(target),
						issueRef: refKey(spec.ref),
						replayed: [{ sourceRecordId: "ev-1", ok: true, exitCode: 0, command: "bun test" }],
						manual: [],
						unpushed: [],
						check: check(true),
					};
				},
			});
			const res = await runAgendaDaemon({
				rootRef: graph.root,
				dataDir,
				policy: { ...fastPolicy, autoReplayEvidence: true },
				configLaunch: { ...EMPTY_LAUNCH, workspace: wsDir, env: { FROM_GLOBAL: "global", SHARED: "global" } },
				launch: opts.cliLaunch ?? EMPTY_LAUNCH,
				repoResources: { "acme/app": ["legacy:acceptance"] },
				contract: port,
				seatHost,
				log: () => {},
			});
			expect(res.ok).toBe(true);
			return { replayCalls, replayEnv, seats };
		};

		const wsWinsGlobal = await runScenario("ws-over-global", {});
		expect(wsWinsGlobal.replayCalls).toBe(0);
		expect(wsWinsGlobal.seats.map((req) => req.role)).toEqual(["env_prep", "acceptance"]);
		expect(wsWinsGlobal.seats[0]?.harness).toEqual({ kind: "omp", profile: "from-ws" });
		expect(wsWinsGlobal.seats[0]?.heldResources).toEqual(["testbed"]);
		expect(wsWinsGlobal.seats[0]?.env).toEqual({ FROM_GLOBAL: "global", FROM_WS: "ws", SHARED: "ws" });

		const issueWinsWs = await runScenario("issue-over-ws", {
			rootBody: "<!-- tally-conductor\nautoReplayEvidence: true\nenv:\n  SHARED: issue\n-->",
		});
		expect(issueWinsWs.replayCalls).toBe(1);
		expect(issueWinsWs.seats.map((req) => req.role)).toEqual(["env_prep"]);
		expect(issueWinsWs.replayEnv?.SHARED).toBe("issue");
		expect(issueWinsWs.replayEnv?.FROM_WS).toBe("ws");
		expect(issueWinsWs.replayEnv?.TALLY_HELD_RESOURCES).toBe("testbed");

		const cliWinsIssue = await runScenario("cli-over-issue", {
			rootBody: "<!-- tally-conductor\nautoReplayEvidence: true\nenv:\n  SHARED: issue\n-->",
			cliLaunch: {
				...EMPTY_LAUNCH,
				autoReplayEvidence: false,
				harness: { kind: "omp", profile: "from-cli" },
				env: { SHARED: "cli" },
			},
		});
		expect(cliWinsIssue.replayCalls).toBe(0);
		expect(cliWinsIssue.seats.map((req) => req.role)).toEqual(["env_prep", "acceptance"]);
		expect(cliWinsIssue.seats[0]?.harness).toEqual({ kind: "omp", profile: "from-cli" });
		expect(cliWinsIssue.seats[0]?.env).toEqual({ FROM_GLOBAL: "global", FROM_WS: "ws", SHARED: "cli" });

		expect(launchToCliArgs(EMPTY_LAUNCH)).toEqual([]);
		expect(launchToCliArgs({ ...EMPTY_LAUNCH, autoReplayEvidence: false })).toEqual(["--no-auto-replay-evidence"]);
		expect(launchToCliArgs({ ...EMPTY_LAUNCH, autoReplayEvidence: true })).toEqual(["--auto-replay-evidence"]);

		const globalCfg = join(makeDir("ws-cli-cfg"), "conductor.yml");
		writeFileSync(globalCfg, "policy:\n  autoReplayEvidence: true\nrepoResources:\n  acme/app:\n    - legacy:acceptance\n");
		const cliEntry = join(import.meta.dir, "../src/runtime/cli.ts");
		const cfgProc = Bun.spawnSync([process.execPath, cliEntry, "config", "--config", globalCfg, "--workspace", wsDir, "--json"], {
			stdout: "pipe",
			stderr: "pipe",
			env: process.env,
		});
		expect(cfgProc.exitCode).toBe(0);
		const cfgJson = JSON.parse(cfgProc.stdout.toString()) as {
			readonly policy: { readonly autoReplayEvidence: boolean; readonly routing: { readonly defaultHarness: unknown } };
			readonly repoResources: Record<string, string[]>;
		};
		expect(cfgJson.policy.autoReplayEvidence).toBe(false);
		expect(cfgJson.policy.routing.defaultHarness).toEqual({ kind: "omp", profile: "from-ws" });
		expect(cfgJson.repoResources).toEqual({ "acme/app": ["testbed:acceptance"] });

		const cliFlagProc = Bun.spawnSync(
			[process.execPath, cliEntry, "config", "--config", globalCfg, "--workspace", wsDir, "--auto-replay-evidence", "--json"],
			{ stdout: "pipe", stderr: "pipe", env: process.env },
		);
		expect(cliFlagProc.exitCode).toBe(0);
		const cliFlagJson = JSON.parse(cliFlagProc.stdout.toString()) as { readonly policy: { readonly autoReplayEvidence: boolean } };
		expect(cliFlagJson.policy.autoReplayEvidence).toBe(true);

		const badWs = makeDir("ws-cli-bad");
		mkdirSync(join(badWs, ".tally"), { recursive: true });
		writeFileSync(join(badWs, ".tally", "conductor.yml"), "launcher:\n  webhookPort: 9999\n");
		const badProc = Bun.spawnSync([process.execPath, cliEntry, "config", "--config", globalCfg, "--workspace", badWs, "--json"], {
			stdout: "pipe",
			stderr: "pipe",
			env: process.env,
		});
		expect(badProc.exitCode).toBe(2);
		expect(badProc.stderr.toString()).toContain("launcher");
	});

	test("loadWorkspaceConductorConfig returns Result error on EISDIR and mergeRepoResources normalizes, deduplicates, and rejects invalid keys", async () => {
		const dirAsFileWs = makeDir("ws-eisdir");
		mkdirSync(join(dirAsFileWs, ".tally", "conductor.yml"), { recursive: true });
		const dirRes = await loadWorkspaceConductorConfig(dirAsFileWs);
		expect(dirRes.ok).toBe(false);
		if (!dirRes.ok) expect(dirRes.error).toContain(join(dirAsFileWs, ".tally", "conductor.yml"));

		const normalized = mergeRepoResources(
			{
				"Acme/App": [" legacy:acceptance ", "legacy:acceptance", "gpu:acceptance"],
				"acme/lib": [" shared:acceptance "],
			},
			{
				"acme/app": [" testbed:acceptance ", "testbed:acceptance"],
			},
		);
		expect(normalized).toEqual({
			ok: true,
			value: {
				"acme/app": ["testbed:acceptance"],
				"acme/lib": ["shared:acceptance"],
			},
		});

		const badBaseKey = mergeRepoResources({ "not-a-repo": ["testbed:acceptance"] }, undefined);
		expect(badBaseKey.ok).toBe(false);
		if (!badBaseKey.ok) expect(badBaseKey.error).toBe("repoResources.not-a-repo: expected owner/repo");

		const badOverrideKey = mergeRepoResources({ "acme/app": ["testbed:acceptance"] }, { badkey: ["gpu:acceptance"] });
		expect(badOverrideKey.ok).toBe(false);
		if (!badOverrideKey.ok) expect(badOverrideKey.error).toBe("repoResources.badkey: expected owner/repo");

		const badSpec = mergeRepoResources({ "acme/app": ["testbed:unknown_stage"] }, undefined);
		expect(badSpec.ok).toBe(false);
		if (!badSpec.ok) expect(badSpec.error).toContain("repoResources.acme/app:");
	});

	test("plan tree queue add -> pool -> run, pause -> resume, and blocked -> retry never elevate workspace/meta into CLI args and honor child, integrationNode, and updated configs", async () => {
		const dataDir = makeDir("r2-5layer-e2e");
		const wsDir = makeDir("ws-5layer-e2e");
		mkdirSync(join(wsDir, ".tally"), { recursive: true });
		writeFileSync(
			join(wsDir, ".tally", "conductor.yml"),
			[
				"autoReplayEvidence: false",
				"harness: omp:from-ws",
				"env:",
				"  WS_VAR: v1",
				"  SHARED: ws-v1",
				"repoResources:",
				"  acme/app:",
				"    - testbed:acceptance",
			].join("\n"),
		);

		const rootRef = ref(950);
		const childSpec = makeNode(951, {
			parent: rootRef,
			body: "<!-- tally-conductor\nharness: omp:child-override\nenv:\n  SHARED: child-v1\n-->",
		});
		const integrationSpec = makeNode(952, {
			kind: "integration",
			parent: rootRef,
			body: "<!-- tally-conductor\nautoReplayEvidence: true\nenv:\n  SHARED: integration-meta\n-->",
		});
		const treeGraph = (childBody: string, integrationBody: string): TallyGraph => ({
			root: rootRef,
			rootKey: refKey(rootRef),
			rootTitle: "Plan Tree Root",
			rootState: "OPEN",
			rootBody: `<!-- tally-conductor\nworkspace: ${wsDir}\n-->`,
			rootDependsOn: [],
			rootLabels: [],
			isTree: true,
			transitBranch: "tree/acme-app-950",
			repos: [repo()],
			plannedRepos: [repo()],
			nodes: [
				{ ...childSpec, body: childBody },
				{ ...integrationSpec, body: integrationBody },
			],
			integrationNode: { ...integrationSpec, body: integrationBody },
			lintErrors: [],
		});

		const preflight = await preflightQueueAdd({
			dataDir,
			reference: refKey(rootRef),
			cliLaunch: EMPTY_LAUNCH,
			deps: { loadGraph: async () => treeGraph(childSpec.body ?? "", integrationSpec.body ?? "") },
		});
		expect(preflight.ok).toBe(true);
		if (!preflight.ok) throw new Error(preflight.error);
		expect(preflight.value.launch.autoReplayEvidence).toBe(false);
		expect(preflight.value.cliLaunch).toEqual(EMPTY_LAUNCH);

		const enqueued = await enqueuePoolEntry({
			dataDir,
			reference: refKey(rootRef),
			launch: preflight.value.launch,
			cliLaunch: preflight.value.cliLaunch,
			now: () => 10,
		});
		expect(enqueued.ok).toBe(true);

		const poolSpawnArgs: (readonly string[] | undefined)[] = [];
		const poolTick = await reconcilePool({
			dataDir,
			now: () => 20,
			spawn: async (opts) => {
				poolSpawnArgs.push(opts.extraArgs);
				return { kind: "started", pid: 7001, logPath: "/tmp/p.log" };
			},
			pause: async () => {},
		});
		expect(poolTick.ok).toBe(true);
		expect(poolSpawnArgs).toEqual([[]]);

		const firstSeats: SeatLaunchRequest[] = [];
		let firstReplayCalls = 0;
		let firstReplayEnv: Readonly<Record<string, string>> | undefined;
		let itemMerged = false;
		let transitCalls = 0;
		const makeHost = (sink: SeatLaunchRequest[], outcome: "submit" | "escalate"): SeatHost => ({
			launch: async (req, onDone) => {
				sink.push(req);
				const seat = {
					seatId: `seat-${sink.length}`,
					targetKey: req.targetKey,
					role: req.role,
					harness: req.harness,
					repo: "acme/app",
					folder: "/tmp",
					worktree: "/tmp/wt",
					sessionId: `sess-${sink.length}`,
					pid: null,
					revision: req.revision,
					startedAt: 100,
					heldResources: req.heldResources,
				};
				setTimeout(() => {
					if (outcome === "submit") {
						itemMerged = true;
						onDone(seat, {
							kind: "handed_off",
							handoff: { kind: "submit", prRef: null, summary: "done" },
							sessionId: seat.sessionId,
						});
					} else {
						onDone(seat, {
							kind: "escalated",
							reason: "pause for retry test",
							sessionId: seat.sessionId,
						});
					}
				}, 5);
				return { ok: true, value: seat };
			},
			reclaim: async () => ({ unpublished: [], failures: [] }),
			discardAgenda: async () => ({ unpublished: [], failures: [] }),
			cancelAll: async () => {},
			dispose: async () => {},
		});

		const firstRun = await runAgendaDaemon({
			rootRef,
			dataDir,
			policy: { ...fastPolicy, autoReplayEvidence: true },
			launch: EMPTY_LAUNCH,
			repoResources: { "acme/app": ["legacy:acceptance"] },
			contract: makeContractPort({
				loadGraph: async () => treeGraph(childSpec.body ?? "", integrationSpec.body ?? ""),
				assessItem: async () =>
					itemMerged
						? { kind: "merged_to_transit", mergeCommit: "abc", prNumber: 960, mergedAt: "2026-12-01T00:00:00Z" }
						: { kind: "needs_implementation", pr: null, reason: "no PR" },
				assessTransit: async (): Promise<TransitAssessment> => {
					transitCalls += 1;
					if (transitCalls <= 2) {
						return {
							kind: "evidence_replayable",
							target: integrationSpec.ref,
							runnableCount: 1,
							manualCount: 0,
							check: check(false),
						};
					}
					return {
						kind: "blocked",
						problems: [{ severity: "error", where: refKey(rootRef), message: "stop before purge to inspect state" }],
					};
				},
				replayEvidence: async (target, replayOpts) => {
					firstReplayCalls += 1;
					firstReplayEnv = replayOpts?.env;
					return {
						targetRef: refKey(target),
						issueRef: refKey(integrationSpec.ref),
						replayed: [{ sourceRecordId: "ev-1", ok: true, exitCode: 0, command: "bun test" }],
						manual: [],
						unpushed: [],
						check: check(true),
					};
				},
			}),
			seatHost: makeHost(firstSeats, "submit"),
			log: () => {},
			onEvent: pauseAtProblem,
		});
		expect(firstRun.ok).toBe(true);
		if (!firstRun.ok) throw new Error(firstRun.error);
		expect(firstRun.value.state.status).toBe("paused");
		expect(firstRun.value.state.resources).toEqual(["testbed:acceptance"]);
		expect(firstRun.value.state.resources).not.toContain("legacy:acceptance");
		expect(firstRun.value.state.cliLaunch).toEqual(EMPTY_LAUNCH);
		expect(firstSeats.map((req) => req.role)).toEqual(["deliver", "env_prep"]);
		expect(firstSeats[0]?.harness).toEqual({ kind: "omp", profile: "child-override" });
		expect(firstSeats[0]?.env).toEqual({ WS_VAR: "v1", SHARED: "child-v1" });
		expect(firstReplayCalls).toBe(1);
		expect(firstReplayEnv?.SHARED).toBe("integration-meta");
		expect(firstReplayEnv?.TALLY_HELD_RESOURCES).toBe("testbed");

		const agendaId = agendaIdForRef(rootRef);
		const paused = pauseAgenda(firstRun.value.state, 500);
		await saveAgendaState(dataDir, paused);
		const resumeSpawnArgs: (readonly string[] | undefined)[] = [];
		const resumed = await resumeAgendas({
			dataDir,
			target: rootRef,
			maxParallel: null,
			spawn: async (opts) => {
				resumeSpawnArgs.push(opts.extraArgs);
				return { kind: "started", pid: 7002, logPath: "/tmp/r.log" };
			},
		});
		expect(resumed).toHaveLength(1);
		expect(resumed[0]?.kind).toBe("resumed");
		expect(resumeSpawnArgs).toEqual([[]]);

		writeFileSync(
			join(wsDir, ".tally", "conductor.yml"),
			[
				"autoReplayEvidence: true",
				"harness: omp:from-ws-v2",
				"env:",
				"  WS_VAR: v2",
				"  SHARED: ws-v2",
				"repoResources:",
				"  acme/app:",
				"    - testbed:acceptance",
			].join("\n"),
		);
		await saveAgendaState(dataDir, retryAgenda(firstRun.value.state, 600));
		const retrySeats: SeatLaunchRequest[] = [];
		let retryReplayCalls = 0;
		const retryRun = await runAgendaDaemon({
			rootRef,
			dataDir,
			policy: { ...fastPolicy, autoReplayEvidence: true },
			launch: EMPTY_LAUNCH,
			contract: makeContractPort({
				loadGraph: async () =>
					treeGraph(
						childSpec.body ?? "",
						"<!-- tally-conductor\nautoReplayEvidence: false\nharness: omp:int-v2\nenv:\n  SHARED: int-v2\n-->",
					),
				assessItem: async () => ({
					kind: "merged_to_transit",
					mergeCommit: "abc",
					prNumber: 960,
					mergedAt: "2026-12-01T00:00:00Z",
				}),
				assessTransit: async (): Promise<TransitAssessment> => ({
					kind: "evidence_replayable",
					target: integrationSpec.ref,
					runnableCount: 1,
					manualCount: 0,
					check: check(false),
				}),
				replayEvidence: async () => {
					retryReplayCalls += 1;
					throw new Error("updated integrationNode autoReplayEvidence: false must skip replay");
				},
			}),
			seatHost: makeHost(retrySeats, "escalate"),
			log: () => {},
			onEvent: pauseAtProblem,
		});
		expect(retryRun.ok).toBe(true);
		if (!retryRun.ok) throw new Error(retryRun.error);
		expect(retryRun.value.state.launch.harness).toEqual({ kind: "omp", profile: "from-ws-v2" });
		expect(retryRun.value.state.launch.env).toEqual({ WS_VAR: "v2", SHARED: "ws-v2" });
		expect(retryReplayCalls).toBe(0);
		expect(retrySeats).toHaveLength(1);
		expect(retrySeats[0]?.role).toBe("env_prep");
		expect(retrySeats[0]?.harness).toEqual({ kind: "omp", profile: "int-v2" });
		expect(retrySeats[0]?.env).toEqual({ WS_VAR: "v2", SHARED: "int-v2" });

		const savedAfterRetry = await loadAgendaState(dataDir, agendaId);
		expect(savedAfterRetry.ok && savedAfterRetry.value?.cliLaunch).toEqual(EMPTY_LAUNCH);

		const legacyPaused = { ...paused };
		delete (legacyPaused as { cliLaunch?: unknown }).cliLaunch;
		await saveAgendaState(dataDir, legacyPaused);
		const legacyResumeArgs: (readonly string[] | undefined)[] = [];
		const legacyResumed = await resumeAgendas({
			dataDir,
			target: rootRef,
			maxParallel: null,
			spawn: async (opts) => {
				legacyResumeArgs.push(opts.extraArgs);
				return { kind: "started", pid: 7003, logPath: "/tmp/r2.log" };
			},
		});
		expect(legacyResumed).toHaveLength(1);
		expect(legacyResumed[0]?.kind).toBe("resumed");
		expect(legacyResumeArgs[0]).toContain("--no-auto-replay-evidence");
	});

	test("daemon fails closed into blocked on broken root workspace config, EISDIR, repoResources scope conflict, invalid meta, and broken child/replay workspace", async () => {
		const runRootFailureCase = async (
			tag: string,
			opts: {
				readonly rootBody: string;
				readonly repoResources?: Readonly<Record<string, readonly string[]>>;
			},
		) => {
			const dataDir = makeDir(`r2-fail-closed-${tag}`);
			const spec = makeNode(970);
			const graph: TallyGraph = {
				...makeStandaloneGraph(spec),
				rootBody: opts.rootBody,
			};
			let seatLaunches = 0;
			let replayCalls = 0;
			const events: AgendaEvent[] = [];
			const res = await runAgendaDaemon({
				rootRef: graph.root,
				dataDir,
				policy: { ...fastPolicy, autoReplayEvidence: true },
				...(opts.repoResources !== undefined ? { repoResources: opts.repoResources } : {}),
				contract: makeContractPort({
					loadGraph: async () => graph,
					assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "no PR" }),
					replayEvidence: async () => {
						replayCalls += 1;
						throw new Error("replayEvidence must not execute when fail-closed");
					},
				}),
				seatHost: {
					launch: async () => {
						seatLaunches += 1;
						throw new Error("seatHost.launch must not execute when fail-closed");
					},
					reclaim: async () => ({ unpublished: [], failures: [] }),
					discardAgenda: async () => ({ unpublished: [], failures: [] }),
					cancelAll: async () => {},
					dispose: async () => {},
				},
				log: () => {},
				onEvent: (ev) => {
					events.push(ev);
					pauseAtProblem(ev);
				},
			});
			expect(res.ok).toBe(true);
			if (!res.ok) throw new Error(res.error);
			expect(res.value.exitCode).toBe(0);
			expect(res.value.state.status).toBe("paused");
			expect(res.value.state.graphErrors.length).toBeGreaterThan(0);
			expect(events.some((e) => e.kind === "meta_error")).toBe(true);
			expect(seatLaunches).toBe(0);
			expect(replayCalls).toBe(0);
			return res.value.state;
		};

		const badYamlWs = makeDir("ws-broken-yaml");
		mkdirSync(join(badYamlWs, ".tally"), { recursive: true });
		writeFileSync(join(badYamlWs, ".tally", "conductor.yml"), "dataDir: /forbidden\n");
		const badYamlState = await runRootFailureCase("host-key", {
			rootBody: `<!-- tally-conductor\nworkspace: ${badYamlWs}\n-->`,
		});
		expect(badYamlState.graphErrors.join(" ")).toContain("dataDir");

		const eisdirWs = makeDir("ws-root-eisdir");
		mkdirSync(join(eisdirWs, ".tally", "conductor.yml"), { recursive: true });
		const eisdirState = await runRootFailureCase("eisdir", {
			rootBody: `<!-- tally-conductor\nworkspace: ${eisdirWs}\n-->`,
		});
		expect(eisdirState.graphErrors.join(" ")).toContain("conductor.yml");

		const scopeConflictWs = makeDir("ws-scope-conflict");
		mkdirSync(join(scopeConflictWs, ".tally"), { recursive: true });
		writeFileSync(join(scopeConflictWs, ".tally", "conductor.yml"), "repoResources:\n  acme/other:\n    - testbed:transit\n");
		const conflictState = await runRootFailureCase("scope-conflict", {
			rootBody: `<!-- tally-conductor\nworkspace: ${scopeConflictWs}\n-->`,
			repoResources: { "acme/app": ["testbed:acceptance"] },
		});
		expect(conflictState.graphErrors.join(" ")).toContain("repoResources");

		const badMetaState = await runRootFailureCase("bad-root-meta", {
			rootBody: "<!-- tally-conductor\nunknownKey: 123\n-->",
		});
		expect(badMetaState.graphErrors.join(" ")).toContain("unknownKey");

		const badChildWs = makeDir("ws-child-broken");
		mkdirSync(join(badChildWs, ".tally"), { recursive: true });
		writeFileSync(join(badChildWs, ".tally", "conductor.yml"), "launcher:\n  linkPort: 9999\n");

		const childDataDir = makeDir("r2-child-fail-closed");
		const rootRef = ref(975);
		const badChildSpec = makeNode(976, {
			parent: rootRef,
			body: `<!-- tally-conductor\nworkspace: ${badChildWs}\n-->`,
		});
		const childTreeGraph: TallyGraph = {
			root: rootRef,
			rootKey: refKey(rootRef),
			rootTitle: "Child Bad WS",
			rootState: "OPEN",
			rootBody: "",
			rootDependsOn: [],
			rootLabels: [],
			isTree: true,
			transitBranch: "tree/acme-app-975",
			repos: [repo()],
			plannedRepos: [repo()],
			nodes: [badChildSpec],
			integrationNode: null,
			lintErrors: [],
		};
		let childSeatLaunches = 0;
		const childEvents: AgendaEvent[] = [];
		const childRes = await runAgendaDaemon({
			rootRef,
			dataDir: childDataDir,
			policy: { ...fastPolicy, maxRunsWithoutProgress: 1 },
			contract: makeContractPort({
				loadGraph: async () => childTreeGraph,
				assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "no PR" }),
			}),
			seatHost: {
				launch: async () => {
					childSeatLaunches += 1;
					throw new Error("child seat must not launch when child workspace config is broken");
				},
				reclaim: async () => ({ unpublished: [], failures: [] }),
				discardAgenda: async () => ({ unpublished: [], failures: [] }),
				cancelAll: async () => {},
				dispose: async () => {},
			},
			log: () => {},
			onEvent: (ev) => {
				childEvents.push(ev);
				pauseAtProblem(ev);
			},
		});
		expect(childRes.ok).toBe(true);
		if (!childRes.ok) throw new Error(childRes.error);
		expect(childRes.value.exitCode).toBe(0);
		expect(childRes.value.state.status).toBe("paused");
		expect(childSeatLaunches).toBe(0);
		expect(childEvents.some((e) => e.kind === "seat_launch_failed" && e.detail.includes("launcher"))).toBe(true);

		const replayDataDir = makeDir("r2-replay-fail-closed");
		const replaySpec = makeNode(978, {
			body: `<!-- tally-conductor\nworkspace: ${badChildWs}\n-->`,
		});
		const replayGraph: TallyGraph = {
			...makeStandaloneGraph(replaySpec),
			rootBody: "",
		};
		let replayInvoked = 0;
		const replayRes = await runAgendaDaemon({
			rootRef: replayGraph.root,
			dataDir: replayDataDir,
			policy: { ...fastPolicy, autoReplayEvidence: true },
			contract: makeContractPort({
				loadGraph: async () => replayGraph,
				assessItem: async () => ({ kind: "merged_to_transit", mergeCommit: "abc", prNumber: 979, mergedAt: "2026-12-01T00:00:00Z" }),
				assessTransit: async () => ({
					kind: "evidence_replayable",
					target: replaySpec.ref,
					runnableCount: 1,
					manualCount: 0,
					check: check(false),
				}),
				replayEvidence: async () => {
					replayInvoked += 1;
					throw new Error("replayEvidence must not execute when target workspace config is broken");
				},
			}),
			seatHost: {
				launch: async () => ({ ok: false, error: "unused" }),
				reclaim: async () => ({ unpublished: [], failures: [] }),
				discardAgenda: async () => ({ unpublished: [], failures: [] }),
				cancelAll: async () => {},
				dispose: async () => {},
			},
			log: () => {},
			onEvent: pauseAtProblem,
		});
		expect(replayRes.ok).toBe(true);
		if (!replayRes.ok) throw new Error(replayRes.error);
		expect(replayRes.value.exitCode).toBe(0);
		expect(replayRes.value.state.status).toBe("paused");
		expect(replayInvoked).toBe(0);
		expect(replayRes.value.state.transit.stage.kind).toBe("blocked");
	});

	test("fileUpstreamIssueFor and waitUpstreamFor isolate target workspace config and repoResources without leaking discoverer launch fields or mutating existing entries", async () => {
		const dataDir = makeDir("r2-upstream-isolation");
		const ws1 = makeDir("ws-discoverer");
		const ws2 = makeDir("ws-target");
		mkdirSync(join(ws1, ".tally"), { recursive: true });
		mkdirSync(join(ws2, ".tally"), { recursive: true });
		writeFileSync(
			join(ws1, ".tally", "conductor.yml"),
			[
				"autoReplayEvidence: false",
				"harness: omp:ws1-profile",
				"env:",
				"  WS1_ONLY: yes",
				"  SHARED: ws1",
				"repoResources:",
				"  acme/other:",
				"    - ws1-res:acceptance",
			].join("\n"),
		);
		writeFileSync(
			join(ws2, ".tally", "conductor.yml"),
			[
				"autoReplayEvidence: true",
				"harness: omp:ws2-profile",
				"env:",
				"  WS2_ONLY: yes",
				"  SHARED: ws2",
				"repoResources:",
				"  acme/other:",
				"    - ws2-res:acceptance",
			].join("\n"),
		);

		const existingQueued = await enqueuePoolEntry({
			dataDir,
			reference: "acme/other#901",
			launch: { ...EMPTY_LAUNCH, workspace: ws2, env: { EXISTING_ONLY: "keep" } },
			cliLaunch: EMPTY_LAUNCH,
			now: () => 10,
		});
		expect(existingQueued.ok).toBe(true);

		const spec = makeNode(980, {
			body: `<!-- tally-conductor\nworkspace: ${ws1}\n-->`,
		});
		const graph: TallyGraph = {
			...makeStandaloneGraph(spec),
			rootBody: spec.body,
		};

		let createdNum = 910;
		const seatHost: SeatHost = {
			launch: async (req, onDone) => {
				const seat = {
					seatId: "seat-upstream-iso",
					targetKey: req.targetKey,
					role: req.role,
					harness: req.harness,
					repo: "acme/app",
					folder: "/tmp",
					worktree: "/tmp/wt",
					sessionId: "sess-upstream-iso",
					pid: null,
					revision: req.revision,
					startedAt: 100,
				};
				queueMicrotask(async () => {
					const r1 = await req.onFileUpstreamIssue?.({
						repo: repo("other"),
						title: "Bug in ws2",
						body: `<!-- tally-conductor\nworkspace: ${ws2}\nenv:\n  ISSUE_VAR: from-issue\n-->\nbody`,
						resources: [],
					});
					expect(r1?.ok).toBe(true);
					const r2 = await req.onFileUpstreamIssue?.({
						repo: repo("other"),
						title: "Bug inheriting ws1 fallback",
						body: "<!-- tally-conductor\nenv:\n  FALLBACK_VAR: yes\n-->\nbody",
						resources: [],
					});
					expect(r2?.ok).toBe(true);
					const w = await req.onWaitUpstream?.({
						issues: [ref(901, "other"), ref(902, "other")],
						reason: "wait on both existing and newly promoted upstreams",
					});
					expect(w?.ok).toBe(true);
					onDone(seat, {
						kind: "handed_off",
						handoff: {
							kind: "wait_upstream",
							issues: [ref(901, "other"), ref(902, "other")],
							reason: "wait on upstreams",
						},
						sessionId: seat.sessionId,
					});
				});
				return { ok: true, value: seat };
			},
			reclaim: async () => ({ unpublished: [], failures: [] }),
			discardAgenda: async () => ({ unpublished: [], failures: [] }),
			cancelAll: async () => {},
			dispose: async () => {},
		};

		const port = makeContractPort({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "no PR" }),
			createStandaloneIssue: async (input) => {
				const num = createdNum++;
				const createdRef = ref(num, input.repo.name);
				return {
					issue: issueData(createdRef, { title: input.title, body: input.body, parent: null }),
					node: makeNode(num, {
						ref: createdRef,
						key: refKey(createdRef),
						title: input.title,
						codeRepo: input.repo,
						parent: null,
						body: input.body,
					}),
				};
			},
			getIssue: async (target) => {
				if (refKey(target) === "acme/other#901") {
					return issueData(target, { state: "OPEN", parent: null, labels: [GHC_LABEL], body: "existing queued issue" });
				}
				if (refKey(target) === "acme/other#902") {
					return issueData(target, {
						state: "OPEN",
						parent: null,
						labels: [GHC_LABEL],
						body: `<!-- tally-conductor\nworkspace: ${ws2}\nenv:\n  DEP902: ok\n-->\nbody`,
					});
				}
				return issueData(target, { state: "OPEN", parent: null, labels: [GHC_LABEL], body: "plain" });
			},
			promoteStandaloneBug: async () => true,
		});

		const res = await runAgendaDaemon({
			rootRef: graph.root,
			dataDir,
			policy: fastPolicy,
			contract: port,
			seatHost,
			launch: { ...EMPTY_LAUNCH, env: { DISCOVERER_CLI: "leak-check" } },
			log: () => {},
		});
		expect(res.ok).toBe(true);
		if (!res.ok) throw new Error(res.error);
		expect(res.value.state.status).toBe("waiting_external_deps");

		const poolLoaded = await loadPoolState(dataDir);
		expect(poolLoaded.ok).toBe(true);
		if (!poolLoaded.ok) throw new Error(poolLoaded.error);

		const entryWs2 = poolLoaded.value.entries.find((e) => e.rootKey === "acme/other#910");
		expect(entryWs2).toBeDefined();
		expect(entryWs2?.launch.workspace).toBe(ws2);
		expect(entryWs2?.launch.harness).toEqual({ kind: "omp", profile: "ws2-profile" });
		expect(entryWs2?.launch.autoReplayEvidence).toBe(true);
		expect(entryWs2?.launch.env).toEqual({ WS2_ONLY: "yes", SHARED: "ws2", ISSUE_VAR: "from-issue" });
		expect(entryWs2?.resources).toEqual(["ws2-res:acceptance"]);
		expect(entryWs2?.cliLaunch).toEqual(EMPTY_LAUNCH);

		const entryFallback = poolLoaded.value.entries.find((e) => e.rootKey === "acme/other#911");
		expect(entryFallback).toBeDefined();
		expect(entryFallback?.launch.workspace).toBe(ws1);
		expect(entryFallback?.launch.harness).toEqual({ kind: "omp", profile: "ws1-profile" });
		expect(entryFallback?.launch.autoReplayEvidence).toBe(false);
		expect(entryFallback?.launch.env).toEqual({ WS1_ONLY: "yes", SHARED: "ws1", FALLBACK_VAR: "yes" });
		expect(entryFallback?.resources).toEqual(["ws1-res:acceptance"]);
		expect(entryFallback?.cliLaunch).toEqual(EMPTY_LAUNCH);

		const entryExisting = poolLoaded.value.entries.find((e) => e.rootKey === "acme/other#901");
		expect(entryExisting).toBeDefined();
		expect(entryExisting?.priority).toBe(true);
		expect(entryExisting?.launch.workspace).toBe(ws2);
		expect(entryExisting?.launch.harness).toEqual({ kind: "omp", profile: "ws2-profile" });
		expect(entryExisting?.launch.autoReplayEvidence).toBe(true);
		expect(entryExisting?.launch.env).toEqual({ WS2_ONLY: "yes", SHARED: "ws2", EXISTING_ONLY: "keep" });
		expect(entryExisting?.cliLaunch).toEqual(EMPTY_LAUNCH);

		const entry902 = poolLoaded.value.entries.find((e) => e.rootKey === "acme/other#902");
		expect(entry902).toBeDefined();
		expect(entry902?.launch.workspace).toBe(ws2);
		expect(entry902?.launch.harness).toEqual({ kind: "omp", profile: "ws2-profile" });
		expect(entry902?.launch.autoReplayEvidence).toBe(true);
		expect(entry902?.launch.env).toEqual({ WS2_ONLY: "yes", SHARED: "ws2", DEP902: "ok" });
		expect(entry902?.resources).toEqual(["ws2-res:acceptance"]);
		expect(entry902?.cliLaunch).toEqual(EMPTY_LAUNCH);
	});
});
