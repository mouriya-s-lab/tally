import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AvailableInstallation, Event, Runtime, Session, SessionOptions } from "@botiverse/oar";
import {
	GHC_LABEL,
	type ItemAssessment,
	type MaterializedIssueContext,
	type MaterializeIssueInput,
	MERGE_QUEUE_LABELS,
	type Ref,
	type ReplayOptions,
	type Repo,
	refKey,
	repoKey,
	type TallyGraph,
	type TallyNodeSpec,
	type TransitAssessment,
} from "../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY } from "../src/domain/dsl.ts";
import { parseIssueConductorMeta } from "../src/domain/issue-meta.ts";
import { initAgenda, initPendingAgenda, pauseAgenda, retryAgenda } from "../src/domain/machine.ts";
import { parkedOn } from "../src/domain/order.ts";
import { validateResourceScopesAcrossPool } from "../src/domain/resources.ts";
import { type ActiveSeat, type AgendaState, type ConductorPolicy, EMPTY_LAUNCH, type HarnessSpec } from "../src/domain/types.ts";
import { createAgyStrategy } from "../src/harness/agy.ts";
import { isProcessAlive } from "../src/ports/flock.ts";
import { createSeatHost, type SeatHost, type SeatOutcome } from "../src/ports/seat-host.ts";
import type { TallyContractPort } from "../src/ports/tally-contract.ts";
import { createWorktreeManager, type WorktreeManager } from "../src/ports/worktrees.ts";
import { haltAgenda, resumeAgendas, spawnDetachedConductor } from "../src/runtime/cli.ts";
import { runAgendaDaemon } from "../src/runtime/daemon.ts";
import { enqueuePoolEntry, loadPoolState, peekActiveResourceHolder, savePoolState, tryClaimOrDeferResources } from "../src/runtime/pool.ts";
import {
	type AgendaEvent,
	acquireAgendaLock,
	agendaDir,
	agendaIdForRef,
	agendaLockHolder,
	listAgendas,
	loadAgendaState,
	readAgendaEvents,
	saveAgendaState,
	sessionAgendaDir,
	stateFilePath,
	worktreeAgendaDir,
} from "../src/runtime/store.ts";
import type { FakeLogEntry, FakeScenario } from "./fake-omp.ts";
import {
	answersNotices,
	check,
	child,
	contract,
	gateway,
	issueData,
	node,
	ompConfigDir,
	P1,
	parked,
	pauseAtProblem,
	prSnap,
	ref,
	repo,
	saveArranged,
	standaloneGraph,
	treeGraph,
	withOmp,
} from "./fixtures.ts";
import { callTool, script } from "./seat-rig.ts";

setDefaultTimeout(60_000);

const root = realpathSync(mkdtempSync("/tmp/tally-conductor-daemon-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const FAKE_OMP = join(import.meta.dir, "fake-omp.ts");
const STORE = join(import.meta.dir, "../src/runtime/store.ts");
const policy: ConductorPolicy = { ...DEFAULT_POLICY, recomputeIntervalSeconds: 0.05, ciPollSeconds: 1, landTimeoutSeconds: 5 };
const identity = {
	GIT_AUTHOR_NAME: "seat",
	GIT_AUTHOR_EMAIL: "seat@example.com",
	GIT_COMMITTER_NAME: "seat",
	GIT_COMMITTER_EMAIL: "seat@example.com",
};

function git(cwd: string, ...args: string[]): string {
	const r = Bun.spawnSync(["git", "-C", cwd, ...args], { env: { ...process.env, ...identity } });
	if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
	return r.stdout.toString().trim();
}

type Rig = {
	readonly dir: string;
	readonly remote: string;
	readonly seed: string;
	readonly primaryRepo: string;
	readonly dataDir: string;
	readonly worktrees: WorktreeManager;
	readonly mainSha: string;
	readonly ompBin: string;
	readonly wtLog: string;
	branchSha(branch: string): string | null;
	pushBranch(branch: string, file: string): string;
	entries(): readonly FakeLogEntry[];
	wtAdds(): readonly Readonly<Record<string, unknown>>[];
	seatHost(ompBin?: string, idleTimeoutMs?: number, agyRuntime?: Runtime): SeatHost;
};

function rig(name: string, scenario: FakeScenario): Rig {
	const dir = join(root, name);
	const remote = join(dir, "origin.git");
	const seed = join(dir, "seed");
	const reposDir = join(dir, "repos");
	const primaryRepo = join(reposDir, "acme__app");
	const dataDir = join(dir, "data");
	const log = join(dir, "fake-omp.log");
	const wtLog = join(dir, "fake-omp-wt.log");
	mkdirSync(remote, { recursive: true });
	mkdirSync(seed, { recursive: true });
	git(remote, "init", "--quiet", "--bare", "-b", "main");
	git(seed, "init", "--quiet", "-b", "main");
	writeFileSync(join(seed, "README.md"), "app\n");
	git(seed, "add", "-A");
	git(seed, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "init");
	git(seed, "remote", "add", "origin", remote);
	git(seed, "push", "--quiet", "origin", "main");
	mkdirSync(reposDir, { recursive: true });
	git(dir, "clone", "--quiet", remote, primaryRepo);
	const ompBin = join(dir, "omp");
	const exports = Object.entries({ ...identity, FAKE_OMP_SCENARIO: scenario, FAKE_OMP_LOG: log, FAKE_OMP_WT_LOG: wtLog }).map(
		([k, v]) => `export ${k}='${v}'`,
	);
	writeFileSync(ompBin, ["#!/bin/sh", ...exports, `exec bun '${FAKE_OMP}' "$@"`, ""].join("\n"));
	chmodSync(ompBin, 0o755);
	const worktrees = createWorktreeManager(reposDir, { ompBin, ovnfsBin: null });
	return {
		dir,
		remote,
		seed,
		primaryRepo,
		dataDir,
		worktrees,
		mainSha: git(remote, "rev-parse", "main"),
		ompBin,
		wtLog,
		branchSha(branch) {
			const r = Bun.spawnSync(["git", "-C", remote, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
			return r.exitCode === 0 ? r.stdout.toString().trim() : null;
		},
		pushBranch(branch, file) {
			git(seed, "checkout", "--quiet", "-B", branch, "main");
			writeFileSync(join(seed, file), `${branch}\n`);
			git(seed, "add", "-A");
			git(seed, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", branch);
			git(seed, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
			return git(seed, "rev-parse", "HEAD");
		},
		entries() {
			if (!existsSync(log)) return [];
			return readFileSync(log, "utf8")
				.split("\n")
				.filter((line) => line !== "")
				.map((line) => JSON.parse(line) as FakeLogEntry);
		},
		wtAdds() {
			if (!existsSync(wtLog)) return [];
			return readFileSync(wtLog, "utf8")
				.split("\n")
				.filter((line) => line !== "")
				.map((line) => JSON.parse(line) as Readonly<Record<string, unknown>>);
		},
		seatHost(bin = ompBin, idleTimeoutMs = 30_000, agyRuntime?: Runtime) {
			return answersNotices(
				createSeatHost({
					dataDir,
					worktrees,
					gateway,
					idleTimeoutMs,
					harnesses: { ...withOmp(bin), ...(agyRuntime !== undefined ? { agy: createAgyStrategy({ runtime: agyRuntime }) } : {}) },
					abortGraceMs: 500,
				}),
			);
		},
	};
}

async function run(
	r: Rig,
	rootRef: TallyNodeSpec["ref"],
	port: TallyContractPort,
	seatHost: SeatHost = r.seatHost(),
	atProblem: (event: AgendaEvent) => void = pauseAtProblem,
) {
	const events: AgendaEvent[] = [];
	const res = await runAgendaDaemon({
		rootRef,
		dataDir: r.dataDir,
		policy,
		contract: port,
		seatHost,
		log: () => {},
		onEvent: (ev) => {
			events.push(ev);
			atProblem(ev);
		},
	});
	if (!res.ok) throw new Error(res.error);
	if (res.value.state.status === "completed") {
		const id = agendaIdForRef(rootRef);
		expect(existsSync(agendaDir(r.dataDir, id))).toBe(false);
		expect(existsSync(worktreeAgendaDir(r.dataDir, id))).toBe(false);
		expect(existsSync(sessionAgendaDir(r.dataDir, id))).toBe(false);
		expect(existsSync(r.primaryRepo)).toBe(true);
	}
	return { ...res.value, events };
}

const spec = node(7);
const graph: TallyGraph = standaloneGraph(spec);
const branch = "tally/acme-app-7";
const transitBranch = spec.targetBase;
const merged = (r: Rig): ItemAssessment => ({
	kind: "merged_to_transit",
	mergeCommit: r.mainSha,
	prNumber: 20,
	mergedAt: "2026-12-01T00:00:00Z",
});
const closed = async (): Promise<TransitAssessment> => ({ kind: "closed" });

describe("agenda daemon with real git, store, seat host and an omp rpc peer", () => {
	test("a delivery PR with red CI is reviewed and landed on its transit branch, and the closed transit completes the agenda", async () => {
		const r = rig("review-land", "push");
		const trace: string[] = [];
		const landedWith: string[] = [];
		let verdict = false;
		let landed = false;
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async (): Promise<ItemAssessment> => {
				if (landed) return merged(r);
				const head = r.branchSha(branch);
				if (head === null) return { kind: "needs_implementation", pr: null, reason: "还没有 PR" };
				git(r.remote, "update-ref", "refs/pull/12/head", head);
				const pr = prSnap(12, head, {
					headRefName: branch,
					baseRefName: transitBranch,
					nonEvChecksState: "failure",
					failedChecks: ["check"],
					checks: [{ name: "check", state: "failure" }],
				});
				if (!verdict) return { kind: "needs_review", pr, review: { kind: "missing", reason: "no review" }, mode: "full" };
				return { kind: "ready_to_land", pr };
			},
			postVerdict: async (_pr, v) => {
				trace.push(`verdict ${v.kind}`);
				verdict = true;
				return { header: "Gate", url: "https://github.com/acme/app/pull/12#issuecomment-2", patchId: P1, patchIdU0: P1 };
			},
			landPr: async (prRef, issueRef) => {
				trace.push("land");
				landedWith.push(refKey(prRef), refKey(issueRef));
				landed = true;
				return { kind: "merged", head: r.branchSha(branch) ?? "", rebased: false, patchId: P1 };
			},
			assessTransit: closed,
		});

		const result = await run(r, spec.ref, port);
		expect(result.state.status).toBe("completed");
		expect(result.state.items[spec.key]?.stage.kind).toBe("merged_to_transit");
		expect(trace).toEqual(["verdict pass", "land"]);
		expect(landedWith).toEqual(["acme/app#12", "acme/app#7"]);
		const [deliver, review] = r.entries();
		expect([deliver?.role, review?.role]).toEqual(["deliver", "review"]);
		expect(deliver?.head).toBe(r.mainSha);
		expect(deliver?.brief).toContain(transitBranch);
		expect(deliver?.wtCommands).toEqual([]);
		expect(review?.head).toBe(r.branchSha(branch) ?? "");
		expect(review?.wtCommands).toEqual([]);
		const wtAdds = r.wtAdds();
		expect(wtAdds).toHaveLength(2);
		expect(wtAdds[0]?.branchName).toBe(branch);
		expect(wtAdds[0]?.wtPath).toBe(deliver?.cwd);
		expect(wtAdds[1]?.detach).toBe(true);
		expect(wtAdds[1]?.wtPath).toBe(review?.cwd);
		expect(r.branchSha(transitBranch)).toBe(r.mainSha);
		for (const entry of r.entries()) {
			expect(entry.brief).toContain(`\`${entry.cwd}\``);
			expect(entry.cwd).not.toBe(r.primaryRepo);
			expect(entry.cwd.startsWith(join(r.dataDir, "worktrees", agendaIdForRef(spec.ref)))).toBe(true);
		}
	}, 60_000);

	test("a published evidence pack gets a read-only review seat on the transit branch whose verdict is posted on the evidence target", async () => {
		const r = rig("evidence-review", "submit");
		const transitSha = r.pushBranch(transitBranch, "transit.txt");
		const packUrl = "https://github.com/acme/app/pull/30#issuecomment-5";
		const posted: string[] = [];
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> =>
				posted.length === 0 ? { kind: "needs_evidence_review", target: ref(30), packUrl } : { kind: "closed" },
			postEvidenceVerdict: async (target, verdict, body) => {
				posted.push(`${refKey(target)} ${verdict.kind} ${body}`);
				return {
					header: "Gate 结论 · evidence · PASS",
					url: "https://github.com/acme/app/pull/30#issuecomment-6",
					pack: packUrl,
					records: "0".repeat(12),
				};
			},
		});
		const result = await run(r, spec.ref, port);
		expect(result.state.status).toBe("completed");
		expect(posted).toEqual(["acme/app#30 pass Looks right"]);
		const [review] = r.entries();
		expect(review?.role).toBe("review");
		expect(review?.brief).toContain(packUrl);
		expect(review?.head).toBe(transitSha);
	}, 60_000);

	test("a deliver seat that never moves its issue forward is launched three times, then once by the lead", async () => {
		const r = rig("bounded-relaunch", "submit");
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "还没有 PR" }),
		});
		const result = await run(r, spec.ref, port);
		expect(result.exitCode).toBe(0);
		expect(result.state.items[spec.key]?.stage.kind).toBe("blocked");
		expect(r.entries().map((e) => `${e.role} ${e.brief.includes("## Lead Takeover")}`)).toEqual([
			"deliver false",
			"deliver false",
			"deliver false",
			"deliver true",
		]);
	}, 60_000);

	test("a restarted daemon resumes the PR branch even when a killed run left its worktree behind", async () => {
		const r = rig("re-entry", "push");
		const before = r.pushBranch(branch, "first.txt");
		const agendaId = agendaIdForRef(spec.ref);
		const stale = join(r.dataDir, "worktrees", agendaId, "seat-killed");
		const left = await r.worktrees.prepare(stale, { kind: "branch", repo, targetBase: "main", branchName: branch });
		expect(left.ok).toBe(true);
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async (): Promise<ItemAssessment> =>
				r.branchSha(branch) === before
					? { kind: "needs_publish", pr: prSnap(12, before, { headRefName: branch }), reasons: ["PR 正文缺少 ## 实现说明"] }
					: merged(r),
			assessTransit: closed,
		});
		const result = await run(r, spec.ref, port);
		expect(result.state.status).toBe("completed");
		expect(r.entries().map((e) => e.head)).toEqual([before]);
		expect(git(r.remote, "rev-parse", `${branch}~1`)).toBe(before);
		expect(existsSync(stale)).toBe(false);
	}, 60_000);

	test("GitHub failures become events and the daemon keeps reconciling", async () => {
		const r = rig("github-errors", "submit");
		let graphCalls = 0;
		let assessCalls = 0;
		const port = contract({
			loadGraph: async () => {
				graphCalls += 1;
				if (graphCalls === 1) throw new Error("gh: HTTP 502 Bad Gateway");
				return graph;
			},
			assessItem: async () => {
				assessCalls += 1;
				if (assessCalls <= 2) throw new Error("gh: HTTP 502 Bad Gateway");
				return { kind: "closed" };
			},
			assessTransit: closed,
		});
		const result = await run(r, spec.ref, port);
		expect(result.state.status).toBe("completed");
		expect(result.events.filter((e) => e.kind === "graph_error" || e.kind === "assess_error").map((e) => e.kind)).toEqual([
			"graph_error",
			"assess_error",
			"assess_error",
		]);
	}, 60_000);

	test("a state.json from the previous version is discarded with an event and the agenda is rebuilt from GitHub", async () => {
		const r = rig("legacy-state", "submit");
		const file = stateFilePath(r.dataDir, agendaIdForRef(spec.ref));
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			JSON.stringify({ version: 2, agendaId: agendaIdForRef(spec.ref), rootKey: spec.key, integration: null, closure: null }),
		);
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "closed" }),
			assessTransit: closed,
		});
		const result = await run(r, spec.ref, port);
		expect(result.state.status).toBe("completed");
		expect(result.state.version).toBe(3);
		const reset = result.events.find((e) => e.kind === "state_reset");
		expect(reset?.detail).toBe("state.version: expected 3, found 2");
	}, 60_000);

	test("a tree whose items are merged opens its transit PRs, keeps polling while CI is pending, then lands", async () => {
		const r = rig("transit-close", "submit");
		const tree = treeGraph([child(2)], null);
		const trace: string[] = [];
		let opened = false;
		let pending = 2;
		let landed = false;
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => {
				if (landed) return { kind: "closed" };
				if (!opened) return { kind: "needs_transit_prs", missingRepos: [repo] };
				if (pending > 0) {
					pending -= 1;
					return { kind: "waiting_ci", reasons: ["acme/app#30 check：pending"] };
				}
				return { kind: "ready_to_land", treePrs: [{ repo, pr: ref(30) }], repos: [repo] };
			},
			openTreePrs: async (rootRef, repos) => {
				trace.push(`open ${rootRef.number} ${repos.map((x) => `${x.owner}/${x.name}`).join(",")}`);
				opened = true;
				return [{ repo, pr: ref(30), url: "https://github.com/acme/app/pull/30" }];
			},
			landTree: async () => {
				trace.push(`land transit pending=${pending}`);
				landed = true;
				return { kind: "merged", landedPrs: [ref(30)] };
			},
		});
		const result = await run(r, tree.root, port);
		expect(result.state.status).toBe("completed");
		expect(trace).toEqual(["open 1 acme/app", "land transit pending=0"]);
	}, 60_000);

	test("an action whose finish event cannot be written still reports its result", async () => {
		const r = rig("event-write-failure", "submit");
		const tree = treeGraph([child(2)], null);
		const events = join(agendaDir(r.dataDir, agendaIdForRef(tree.root)), "events.jsonl");
		let landed = 0;
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> =>
				landed > 0 ? { kind: "closed" } : { kind: "ready_to_land", treePrs: [{ repo, pr: ref(30) }], repos: [repo] },
			landTree: async () => {
				landed += 1;
				return { kind: "merged", landedPrs: [ref(30)] };
			},
		});
		const result = await run(r, tree.root, port, r.seatHost(), (event) => {
			if (event.kind !== "land_transit_done") return;
			rmSync(events, { force: true });
			mkdirSync(events);
		});
		expect(result.state.status).toBe("completed");
		expect(landed).toBe(1);
	}, 20_000);

	test("land_transit passes enqueueOnly, emits transit_queued on queued outcome, waits in waiting_merge_queue, and completes", async () => {
		const r = rig("transit-merge-queue", "submit");
		const tree = treeGraph([child(2)], null);
		const landOpts: Array<Parameters<TallyContractPort["landTree"]>[1]> = [];
		let queuedPolls = 0;
		let enqueued = false;
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => {
				if (!enqueued) return { kind: "ready_to_land", treePrs: [{ repo, pr: ref(30) }], repos: [repo] };
				queuedPolls += 1;
				if (queuedPolls <= 2) {
					return { kind: "waiting_merge_queue", prs: [{ pr: ref(30), mode: "label", state: queuedPolls === 1 ? "ready" : "processing" }] };
				}
				return { kind: "closed" };
			},
			landTree: async (_rootRef, opts) => {
				landOpts.push(opts);
				enqueued = true;
				return { kind: "queued", queuedPrs: [{ pr: ref(30), mode: "label" }], landedPrs: [] };
			},
		});
		const result = await run(r, tree.root, port);
		expect(result.exitCode).toBe(0);
		expect(result.state.status).toBe("completed");
		expect(landOpts).toEqual([{ pollSeconds: policy.ciPollSeconds, timeoutSeconds: policy.landTimeoutSeconds, enqueueOnly: true }]);
		expect(queuedPolls).toBe(3);
		const queuedEvent = result.events.find((e) => e.kind === "transit_queued");
		expect(queuedEvent?.target).toBe("transit:acme/app#1");
		expect(queuedEvent?.detail).toBe("acme/app#30 (label)");
	}, 60_000);

	test("needs_queue_begin calls beginTransitTransaction, emits transit_transaction_begun, waits in waiting_merge_queue, then lands", async () => {
		const r = rig("transit-begin-transaction", "submit");
		const tree = treeGraph([child(2)], null);
		const begun: string[] = [];
		let phase: "begin" | "queued" | "ready" | "closed" = "begin";
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => {
				switch (phase) {
					case "begin":
						return { kind: "needs_queue_begin", prs: [ref(30)] };
					case "queued":
						phase = "ready";
						return { kind: "waiting_merge_queue", prs: [{ pr: ref(30), mode: "label", state: "queued_for_turn" }] };
					case "ready":
						return { kind: "ready_to_land", treePrs: [{ repo, pr: ref(30) }], repos: [repo] };
					case "closed":
						return { kind: "closed" };
				}
			},
			beginTransitTransaction: async (prs) => {
				begun.push(...prs.map(refKey));
				phase = "queued";
			},
			landTree: async () => {
				phase = "closed";
				return { kind: "queued", queuedPrs: [{ pr: ref(30), mode: "label" }], landedPrs: [] };
			},
		});
		const result = await run(r, tree.root, port);
		expect(result.exitCode).toBe(0);
		expect(result.state.status).toBe("completed");
		expect(begun).toEqual(["acme/app#30"]);
		const begunEvent = result.events.find((e) => e.kind === "transit_transaction_begun");
		expect(begunEvent?.target).toBe("transit:acme/app#1");
		expect(begunEvent?.detail).toBe("acme/app#30");
	}, 60_000);

	test("conflicting multi-repo transit releases held queue locks, emits transit_locks_released, and becomes a problem", async () => {
		const r = rig("transit-release-locks", "submit");
		const libRepo = { owner: "acme", name: "lib" };
		const libPr = { repo: libRepo, number: 31 };
		const tree = { ...treeGraph([child(2)], null), repos: [repo, libRepo] };
		const released: string[] = [];
		let locksHeld = true;
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => ({
				kind: "blocked",
				problems: [{ severity: "error", where: "acme/app#30", message: "mergeable = CONFLICTING" }],
				...(locksHeld ? { releaseQueuePrs: [ref(30), libPr] } : {}),
			}),
			releaseTransitTransaction: async (prs) => {
				released.push(...prs.map(refKey));
				locksHeld = false;
			},
			openHeldTransitPrs: async () => (locksHeld ? [ref(30), libPr] : []),
		});
		const result = await run(r, tree.root, port);
		expect(result.exitCode).toBe(0);
		expect(result.state.status).toBe("paused");
		expect(result.state.transit.stage).toEqual({
			kind: "blocked",
			reason: "acme/app#30: mergeable = CONFLICTING",
		});
		expect(released).toEqual(["acme/app#30", "acme/lib#31"]);
		const releasedEvent = result.events.find((e) => e.kind === "transit_locks_released");
		expect(releasedEvent?.target).toBe("transit:acme/app#1");
		expect(releasedEvent?.detail).toBe("acme/app#30, acme/lib#31");
	}, 60_000);

	test("seat_escalated during transit releases held merge-queue locks, preserves ghc, and emits transit_locks_released before the lead takes over", async () => {
		const r = rig("transit-seat-escalated-locks", "escalate");
		r.pushBranch("tree/acme-app-1", "transit.txt");
		const libRepo = { owner: "acme", name: "lib" };
		const libRemote = join(r.dir, "lib-origin.git");
		const libSeed = join(r.dir, "lib-seed");
		const libPrimary = join(r.dir, "repos", "acme__lib");
		mkdirSync(libRemote, { recursive: true });
		mkdirSync(libSeed, { recursive: true });
		git(libRemote, "init", "--quiet", "--bare", "-b", "main");
		git(libSeed, "init", "--quiet", "-b", "main");
		writeFileSync(join(libSeed, "lib.txt"), "v1\n");
		git(libSeed, "add", "-A");
		git(libSeed, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "lib init");
		git(libSeed, "remote", "add", "origin", libRemote);
		git(libSeed, "push", "--quiet", "origin", "main");
		git(libSeed, "checkout", "--quiet", "-b", "tree/acme-app-1");
		writeFileSync(join(libSeed, "lib-transit.txt"), "transit\n");
		git(libSeed, "add", "-A");
		git(libSeed, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "lib transit");
		git(libSeed, "push", "--quiet", "origin", "tree/acme-app-1");
		git(r.dir, "clone", "--quiet", libRemote, libPrimary);
		const libPr = { repo: libRepo, number: 31 };
		const acceptance = child(4, { kind: "integration", composed: [ref(2)] });
		const tree: TallyGraph = { ...treeGraph([child(2)], acceptance), repos: [repo, libRepo] };
		const labels = new Map<string, Set<string>>([
			["acme/app#30", new Set([GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing])],
			["acme/lib#31", new Set([GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready])],
		]);
		const lockLabels = [MERGE_QUEUE_LABELS.ready, MERGE_QUEUE_LABELS.processing, MERGE_QUEUE_LABELS.preparing];
		const released: string[] = [];
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => ({
				kind: "needs_evidence",
				target: acceptance.ref,
				reasons: ["结果 1 缺少证据"],
				nextActions: [],
				check: check(false),
			}),
			openHeldTransitPrs: async () =>
				[ref(30), libPr].filter((pr) => {
					const set = labels.get(refKey(pr));
					return set !== undefined && lockLabels.some((l) => set.has(l));
				}),
			releaseTransitTransaction: async (prs) => {
				for (const pr of prs) {
					released.push(refKey(pr));
					const set = labels.get(refKey(pr));
					if (set !== undefined) {
						for (const l of lockLabels) set.delete(l);
					}
				}
			},
		});
		const result = await run(r, tree.root, port);
		expect(result.exitCode).toBe(0);
		expect(result.state.version).toBe(3);
		expect(result.state.status).toBe("paused");
		expect(result.state.transit.stage.kind).toBe("blocked");
		expect(released).toEqual(["acme/app#30", "acme/lib#31"]);
		expect([...(labels.get("acme/app#30") ?? [])]).toEqual([GHC_LABEL]);
		expect([...(labels.get("acme/lib#31") ?? [])]).toEqual([GHC_LABEL]);
		const kinds = result.events.map((e) => e.kind);
		const escalatedIdx = kinds.indexOf("seat_escalated");
		const releasedIdx = kinds.indexOf("transit_locks_released");
		const blockedIdx = kinds.indexOf("daemon_paused");
		expect(escalatedIdx).toBeGreaterThanOrEqual(0);
		expect(releasedIdx).toBeGreaterThan(escalatedIdx);
		expect(blockedIdx).toBeGreaterThan(releasedIdx);
		const releasedEvent = result.events[releasedIdx];
		expect(releasedEvent?.target).toBe("transit:acme/app#1");
		expect(releasedEvent?.detail).toBe("acme/app#30, acme/lib#31");
		const persisted = await loadAgendaState(r.dataDir, agendaIdForRef(tree.root));
		expect(persisted.ok && persisted.value?.status).toBe("paused");
		expect(persisted.ok && persisted.value?.version).toBe(3);
	}, 60_000);

	test("wait_stalled during waiting_merge_queue releases held merge-queue locks and emits transit_locks_released before the lead takes over", async () => {
		const r = rig("wait-stall-mq-release-locks", "submit");
		const tree = treeGraph([child(2)], null);
		const stallPolicy: ConductorPolicy = { ...policy, waitStallTimeoutSeconds: 60, queueWaitStallTimeoutSeconds: 60 };
		let clock = 1_000_000;
		let polls = 0;
		const prLabels = new Set<string>([GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready]);
		const lockLabels = [MERGE_QUEUE_LABELS.ready, MERGE_QUEUE_LABELS.processing, MERGE_QUEUE_LABELS.preparing];
		const released: string[] = [];
		const events: AgendaEvent[] = [];
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => {
				polls += 1;
				if (polls >= 2) clock += 70_000;
				return { kind: "waiting_merge_queue", prs: [{ pr: ref(30), mode: "label", state: "queued_for_turn" }] };
			},
			openHeldTransitPrs: async () => (lockLabels.some((l) => prLabels.has(l)) ? [ref(30)] : []),
			releaseTransitTransaction: async (prs) => {
				for (const pr of prs) {
					released.push(refKey(pr));
					for (const l of lockLabels) prLabels.delete(l);
				}
			},
		});
		const res = await runAgendaDaemon({
			rootRef: tree.root,
			dataDir: r.dataDir,
			policy: stallPolicy,
			contract: port,
			seatHost: r.seatHost(),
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
		expect(res.value.state.transit.stage.kind).toBe("blocked");
		expect(released).toEqual(["acme/app#30"]);
		expect([...prLabels]).toEqual([GHC_LABEL]);
		const kinds = events.map((e) => e.kind);
		const stalledIdx = kinds.indexOf("wait_stalled");
		const releasedIdx = kinds.indexOf("transit_locks_released");
		const blockedIdx = kinds.indexOf("daemon_paused");
		expect(stalledIdx).toBeGreaterThanOrEqual(0);
		expect(releasedIdx).toBeGreaterThan(stalledIdx);
		expect(blockedIdx).toBeGreaterThan(releasedIdx);
		expect(events[releasedIdx]?.target).toBe("transit:acme/app#1");
		expect(events[releasedIdx]?.detail).toBe("acme/app#30");
	}, 60_000);

	test("waiting_items blocked releases held uncommitted transit locks so child fix failures never leak locks", async () => {
		const r = rig("waiting-items-release", "escalate");
		const tree = treeGraph([child(2)], null);
		const released: string[] = [];
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "还没有 PR" }),
			openHeldTransitPrs: async () => (released.length === 0 ? [ref(30)] : []),
			releaseTransitTransaction: async (prs) => {
				released.push(...prs.map(refKey));
			},
		});
		const result = await run(r, tree.root, port);
		expect(result.exitCode).toBe(0);
		expect(result.state.status).toBe("paused");
		expect(result.state.transit.stage.kind).toBe("waiting_items");
		expect(released).toEqual(["acme/app#30"]);
		expect(result.events.some((e) => e.kind === "transit_locks_released" && e.detail === "acme/app#30")).toBe(true);
	}, 60_000);

	test("retry after blocked lock release cleanly re-enters beginning_queue_transaction and completes", async () => {
		const r = rig("retry-after-lock-release", "escalate");
		r.pushBranch("tree/acme-app-1", "transit.txt");
		const acceptance = child(4, { kind: "integration", composed: [ref(2)] });
		const tree = treeGraph([child(2)], acceptance);
		const prLabels = new Set<string>([GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing]);
		const lockLabels = [MERGE_QUEUE_LABELS.ready, MERGE_QUEUE_LABELS.processing, MERGE_QUEUE_LABELS.preparing];
		const released: string[] = [];
		const begun: string[] = [];
		let phase: "collecting" | "queued" | "ready" | "closed" = "collecting";

		const firstPort = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => ({
				kind: "needs_evidence",
				target: acceptance.ref,
				reasons: ["结果 1 缺少证据"],
				nextActions: [],
				check: check(false),
			}),
			openHeldTransitPrs: async () => (lockLabels.some((l) => prLabels.has(l)) ? [ref(30)] : []),
			releaseTransitTransaction: async (prs) => {
				for (const pr of prs) {
					released.push(refKey(pr));
					for (const l of lockLabels) prLabels.delete(l);
				}
			},
		});
		const first = await run(r, tree.root, firstPort);
		expect(first.exitCode).toBe(0);
		expect(first.state.status).toBe("paused");
		expect(released).toEqual(["acme/app#30"]);
		expect([...prLabels]).toEqual([GHC_LABEL]);

		const agendaId = agendaIdForRef(tree.root);
		const loaded = await loadAgendaState(r.dataDir, agendaId);
		expect(loaded.ok && loaded.value !== null).toBe(true);
		if (!loaded.ok || loaded.value === null) return;
		await saveAgendaState(r.dataDir, retryAgenda(loaded.value, Date.now()));

		const retryPort = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => {
				if (!lockLabels.some((l) => prLabels.has(l)) && phase !== "closed") {
					return { kind: "needs_queue_begin", prs: [ref(30)] };
				}
				if (phase === "queued") {
					phase = "ready";
					return { kind: "waiting_merge_queue", prs: [{ pr: ref(30), mode: "label", state: "queued_for_turn" }] };
				}
				if (phase === "ready") {
					return { kind: "ready_to_land", treePrs: [{ repo, pr: ref(30) }], repos: [repo] };
				}
				return { kind: "closed" };
			},
			beginTransitTransaction: async (prs) => {
				for (const pr of prs) {
					begun.push(refKey(pr));
					prLabels.add(MERGE_QUEUE_LABELS.preparing);
					prLabels.add(MERGE_QUEUE_LABELS.ready);
				}
				phase = "queued";
			},
			landTree: async () => {
				phase = "closed";
				return { kind: "queued", queuedPrs: [{ pr: ref(30), mode: "label" }], landedPrs: [] };
			},
			openHeldTransitPrs: async () => (lockLabels.some((l) => prLabels.has(l)) ? [ref(30)] : []),
		});
		const retried = await run(r, tree.root, retryPort);
		expect(retried.exitCode).toBe(0);
		expect(retried.state.status).toBe("completed");
		expect(begun).toEqual(["acme/app#30"]);
		const begunEvent = retried.events.find((e) => e.kind === "transit_transaction_begun");
		expect(begunEvent?.target).toBe("transit:acme/app#1");
		expect(begunEvent?.detail).toBe("acme/app#30");
	}, 60_000);

	test("lock release failure at a problem emits transit_locks_release_failed without losing the persisted problem", async () => {
		const r = rig("transit-lock-release-error", "escalate");
		r.pushBranch("tree/acme-app-1", "transit.txt");
		const acceptance = child(4, { kind: "integration", composed: [ref(2)] });
		const tree = treeGraph([child(2)], acceptance);
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => ({
				kind: "needs_evidence",
				target: acceptance.ref,
				reasons: ["结果 1 缺少证据"],
				nextActions: [],
				check: check(false),
			}),
			openHeldTransitPrs: async () => [ref(30)],
			releaseTransitTransaction: async () => {
				throw new Error("gh: HTTP 502 Bad Gateway");
			},
		});
		const result = await run(r, tree.root, port);
		expect(result.exitCode).toBe(0);
		expect(result.state.status).toBe("paused");
		expect(result.state.transit.stage.kind).toBe("blocked");
		expect(result.events.some((e) => e.kind === "transit_locks_released")).toBe(false);
		const failedIdx = result.events.findIndex((e) => e.kind === "transit_locks_release_failed");
		const blockedIdx = result.events.findIndex((e) => e.kind === "daemon_paused");
		expect(failedIdx).toBeGreaterThanOrEqual(0);
		expect(blockedIdx).toBeGreaterThan(failedIdx);
		expect(result.events[failedIdx]?.detail).toContain("HTTP 502 Bad Gateway");
		const persisted = await loadAgendaState(r.dataDir, agendaIdForRef(tree.root));
		expect(persisted.ok && persisted.value?.status).toBe("paused");
		expect(persisted.ok && persisted.value?.version).toBe(3);
	}, 60_000);

	test("adding a fix sub-issue after opening a transit PR automatically syncs missing Closes lines before landing", async () => {
		const r = rig("transit-sync-closes", "submit");
		const fixChild = child(21);
		const tree = treeGraph([child(2), fixChild], null);
		const syncCalls: string[] = [];
		let prBody = ["Tree acme/app#1", "", "## 摘要", "", "x", "", "## 关闭", "", "Closes acme/app#2", "Closes acme/app#1", ""].join("\n");
		let synced = false;
		let landed = false;
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => {
				if (landed) return { kind: "closed" };
				if (!synced) return { kind: "needs_transit_pr_sync", prs: [{ pr: ref(30), missing: [fixChild.ref] }] };
				return { kind: "ready_to_land", treePrs: [{ repo, pr: ref(30) }], repos: [repo] };
			},
			syncTreePrCloses: async (rootRef, prs) => {
				syncCalls.push(`${refKey(rootRef)}:${prs.map(refKey).join(",")}`);
				prBody = `${prBody}Closes acme/app#21\n`;
				synced = true;
				return [{ pr: ref(30), added: [fixChild.ref] }];
			},
			landTree: async () => {
				expect(prBody).toContain("Closes acme/app#21");
				landed = true;
				return { kind: "merged", landedPrs: [ref(30)] };
			},
		});
		const result = await run(r, tree.root, port);
		expect(result.exitCode).toBe(0);
		expect(result.state.status).toBe("completed");
		expect(syncCalls).toEqual(["acme/app#1:acme/app#30"]);
		const syncedEvent = result.events.find((e) => e.kind === "transit_prs_synced");
		expect(syncedEvent?.target).toBe("transit:acme/app#1");
		expect(syncedEvent?.detail).toBe("acme/app#30 (+acme/app#21)");
	}, 60_000);

	test("stalled waiting_merge_queue emits wait_stalled, becomes a problem, and preserves lastProgressAt separately from poll updatedAt", async () => {
		const r = rig("wait-stall-mq", "submit");
		const tree = treeGraph([child(2)], null);
		const stallPolicy: ConductorPolicy = { ...policy, waitStallTimeoutSeconds: 60, queueWaitStallTimeoutSeconds: 60 };
		let clock = 1_000_000;
		let polls = 0;
		let summaryDuringWait: { updatedAt: number; lastProgressAt: number } | null = null;
		const events: AgendaEvent[] = [];
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => {
				polls += 1;
				if (polls === 2) {
					clock += 30_000;
				} else if (polls === 3) {
					const [summary] = await listAgendas(r.dataDir);
					if (summary !== undefined) {
						summaryDuringWait = { updatedAt: summary.updatedAt, lastProgressAt: summary.lastProgressAt };
					}
					clock += 40_000;
				} else if (polls > 3) {
					clock += 40_000;
				}
				return { kind: "waiting_merge_queue", prs: [{ pr: ref(30), mode: "label", state: "queued_for_turn" }] };
			},
		});
		const res = await runAgendaDaemon({
			rootRef: tree.root,
			dataDir: r.dataDir,
			policy: stallPolicy,
			contract: port,
			seatHost: r.seatHost(),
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
		expect(res.value.state.version).toBe(3);
		expect(res.value.state.status).toBe("paused");
		expect(res.value.state.transit.stage.kind).toBe("blocked");
		expect(summaryDuringWait).not.toBeNull();
		expect(summaryDuringWait!.lastProgressAt).toBe(1_000_000);
		expect(summaryDuringWait!.updatedAt).toBe(1_030_000);
		const stalledEvent = events.find((e) => e.kind === "wait_stalled");
		expect(stalledEvent).toBeDefined();
		expect(stalledEvent?.target).toBe("transit:acme/app#1");
		expect(stalledEvent?.data?.stage).toBe("waiting_merge_queue");
		expect(stalledEvent?.data?.prs).toEqual(["acme/app#30 (label:queued_for_turn)"]);
		expect(stalledEvent?.data?.lastProgressAt).toBe(1_000_000);
		expect(Number(stalledEvent?.data?.stalledSeconds)).toBeGreaterThanOrEqual(60);

		const cliPath = join(import.meta.dir, "../src/runtime/cli.ts");
		const env = { ...process.env, TALLY_CONDUCTOR_DATA_DIR: r.dataDir };
		const lsJson = Bun.spawnSync([process.execPath, cliPath, "ls", "--json"], { env });
		expect(lsJson.exitCode).toBe(0);
		const lsRows = JSON.parse(lsJson.stdout.toString()) as { rootKey: string; lastProgressAt: number; status: string }[];
		expect(lsRows).toHaveLength(1);
		expect(lsRows[0]?.rootKey).toBe("acme/app#1");
		expect(lsRows[0]?.status).toBe("paused");
		expect(typeof lsRows[0]?.lastProgressAt).toBe("number");

		const statusJson = Bun.spawnSync([process.execPath, cliPath, "status", "acme/app#1", "--json"], { env });
		expect(statusJson.exitCode).toBe(0);
		const statusOut = JSON.parse(statusJson.stdout.toString()) as { lastProgressAt: number; state: { version: number; status: string } };
		expect(statusOut.state.version).toBe(3);
		expect(statusOut.state.status).toBe("paused");
		expect(statusOut.lastProgressAt).toBe(lsRows[0]!.lastProgressAt);

		const lsText = Bun.spawnSync([process.execPath, cliPath, "ls"], { env });
		expect(lsText.exitCode).toBe(0);
		expect(lsText.stdout.toString()).toContain("lastProgress=");
	}, 60_000);

	test("waiting_ci that progresses within waitStallTimeoutSeconds completes normally without triggering wait_stalled", async () => {
		const r = rig("wait-ci-within-threshold", "submit");
		const tree = treeGraph([child(2)], null);
		const stallPolicy: ConductorPolicy = { ...policy, waitStallTimeoutSeconds: 60 };
		let clock = 1_000_000;
		let polls = 0;
		const events: AgendaEvent[] = [];
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => {
				polls += 1;
				clock += 10_000;
				if (polls <= 2) return { kind: "waiting_ci", reasons: ["acme/app#30 test：pending"] };
				return { kind: "closed" };
			},
		});
		const res = await runAgendaDaemon({
			rootRef: tree.root,
			dataDir: r.dataDir,
			policy: stallPolicy,
			contract: port,
			seatHost: r.seatHost(),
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
	}, 60_000);

	test("acceptance evidence for a tree is recorded on the acceptance issue inside a read-only checkout of the transit branch", async () => {
		const r = rig("acceptance-tree", "acceptance_evidence");
		const transitSha = r.pushBranch("tree/acme-app-1", "transit.txt");
		const acceptance = child(4, { kind: "integration", composed: [ref(2)] });
		const tree = treeGraph([child(2)], acceptance);
		const recorded: { issue: string; cwd: string | null; checkouts: readonly string[] | null }[] = [];
		const published: string[] = [];
		const port = contract({
			postComment: async (target, body) => {
				published.push(`${refKey(target)} ${body}`);
				return "https://github.com/acme/app/issues/1#issuecomment-9";
			},
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> =>
				recorded.length > 0
					? { kind: "closed" }
					: { kind: "needs_evidence", target: acceptance.ref, reasons: ["结果 1 缺少证据"], nextActions: [], check: check(false) },
			recordRunEvidence: async (input) => {
				recorded.push({ issue: refKey(input.issue), cwd: input.cwd ?? null, checkouts: input.checkouts ?? null });
				return 0;
			},
		});
		const result = await run(r, tree.root, port);
		expect(result.state.status).toBe("completed");
		const [prep, seat] = r.entries();
		expect(prep?.role).toBe("env_prep");
		expect(prep?.head).toBe(transitSha);
		expect(seat?.role).toBe("acceptance");
		expect(seat?.brief).toContain("testbed answers on port 8080");
		expect(published).toHaveLength(1);
		expect(published[0]).toStartWith("acme/app#1 <!-- tally-shared-notes -->");
		expect(published[0]).toContain("testbed answers on port 8080");
		expect(seat?.head).toBe(transitSha);
		expect(seat?.wtCommands).toEqual([]);
		expect(r.wtAdds().some((entry) => entry.detach === true && entry.wtPath === seat?.cwd)).toBe(true);
		expect(seat?.brief).toContain("acme/app#4");
		expect(recorded).toEqual([{ issue: "acme/app#4", cwd: seat?.cwd ?? "", checkouts: [seat?.cwd ?? ""] }]);
	}, 60_000);

	test("acceptance evidence for a single issue is recorded on the root issue while the transit PR is the evidence target", async () => {
		const r = rig("acceptance-single", "acceptance_evidence");
		const transitSha = r.pushBranch(transitBranch, "transit.txt");
		const recorded: string[] = [];
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> =>
				recorded.length > 0
					? { kind: "closed" }
					: { kind: "needs_evidence", target: ref(30), reasons: ["结果 1 缺少证据"], nextActions: [], check: check(false) },
			recordRunEvidence: async (input) => {
				recorded.push(refKey(input.issue));
				return 0;
			},
		});
		const result = await run(r, spec.ref, port);
		expect(result.state.status).toBe("completed");
		const [, seat] = r.entries();
		expect(seat?.role).toBe("acceptance");
		expect(seat?.head).toBe(transitSha);
		expect(seat?.brief).toContain("acme/app#30");
		expect(recorded).toEqual(["acme/app#7"]);
	}, 60_000);

	test("evidence work renews the merge locks it holds, and stops on a transit conflict only for a single issue", async () => {
		const observe = async (name: string, evidenceGraph: TallyGraph, target: Ref) => {
			const r = rig(name, "submit");
			const head = r.pushBranch(evidenceGraph.transitBranch, "transit.txt");
			const roles: string[] = [];
			const cancelled: (string | undefined)[] = [];
			let conflictReads = 0;
			let stop: (outcome: SeatOutcome) => void = () => {};
			const aborted = (reason: string): SeatOutcome => ({ kind: "aborted", reason, sessionId: null });
			const seatHost: SeatHost = {
				launch: async (req, onDone) => {
					const seat: ActiveSeat = {
						seatId: `seat-${roles.length}`,
						targetKey: req.targetKey,
						role: req.role,
						harness: req.harness,
						repo: repoKey(req.worktreeSpec.repo),
						folder: "/kept/seat",
						worktree: "/kept/seat/app",
						sessionId: null,
						pid: null,
						revision: req.revision,
						startedAt: Date.now(),
					};
					roles.push(req.role);
					stop = (outcome) => onDone(seat, outcome);
					return { ok: true, value: seat };
				},
				reclaim: async () => ({ unpublished: [], failures: [] }),
				discardAgenda: async () => ({ unpublished: [], failures: [] }),
				cancelAll: async (reason = "", targetKey) => {
					if (roles.length !== 1 || cancelled.length > 0) return;
					cancelled.push(targetKey);
					stop(aborted(reason));
				},
				dispose: async () => {},
			};
			let finished = false;
			const port = contract({
				loadGraph: async () => evidenceGraph,
				assessItem: async () => merged(r),
				renewTransitLeases: async () => [ref(30)],
				prMergeable: async () => {
					conflictReads += 1;
					return conflictReads < 3 ? "MERGEABLE" : "CONFLICTING";
				},
				assessTransit: async (): Promise<TransitAssessment> => {
					if (finished) return { kind: "closed" };
					if (cancelled.length === 0) return { kind: "needs_evidence", target, reasons: ["need"], nextActions: [], check: check(false) };
					return {
						kind: "needs_conflict_resolution",
						head: `acme/app@${head}`,
						conflicts: [
							{ pr: ref(30), repo, baseBranch: "main", headRefName: evidenceGraph.transitBranch, headRefOid: head, detail: "CONFLICTING" },
						],
					};
				},
			});
			const result = await run(r, evidenceGraph.root, port, seatHost, (ev) => {
				pauseAtProblem(ev);
				if (ev.kind !== "seat_launched") return;
				if (roles.at(-1) === "conflict_fix") {
					finished = true;
					stop(aborted(""));
				} else if (evidenceGraph.isTree) {
					setTimeout(() => {
						finished = true;
						stop(aborted(""));
					}, 400);
				}
			});
			expect(result.state.status).toBe("completed");
			const count = (kind: string): number => result.events.filter((e) => e.kind === kind).length;
			return { roles, cancelled, conflictReads, outdated: count("evidence_outdated"), renewed: count("transit_leases_renewed") };
		};

		expect(await observe("evidence-conflict-single", graph, ref(30))).toEqual({
			roles: ["env_prep", "conflict_fix"],
			cancelled: [`transit:${spec.key}`],
			conflictReads: 3,
			outdated: 1,
			renewed: 1,
		});
		const acceptance = child(4, { kind: "integration", composed: [ref(2)] });
		expect(await observe("evidence-conflict-tree", treeGraph([child(2)], acceptance), acceptance.ref)).toEqual({
			roles: ["env_prep"],
			cancelled: [],
			conflictReads: 0,
			outdated: 0,
			renewed: 1,
		});
	}, 60_000);

	test("a red transit launches a ci_fix seat on the transit branch whose brief names the failing head and checks", async () => {
		const r = rig("ci-fix", "submit");
		const transitSha = r.pushBranch(transitBranch, "transit.txt");
		const head = `acme/app@${transitSha}`;
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> =>
				r.entries().length > 0 ? { kind: "closed" } : { kind: "ci_failed", head, failedChecks: ["check", "lint"], prs: [ref(30)] },
		});
		const result = await run(r, spec.ref, port);
		expect(result.state.status).toBe("completed");
		const [seat] = r.entries();
		expect(seat?.role).toBe("ci_fix");
		expect(seat?.head).toBe(transitSha);
		expect(seat?.wtCommands).toEqual([]);
		expect(r.wtAdds().some((entry) => entry.detach === true && entry.wtPath === seat?.cwd)).toBe(true);
		for (const fragment of [head, "check", "lint", "acme/app#30", transitBranch]) expect(seat?.brief).toContain(fragment);
	}, 60_000);

	test("a transit that stays red on the same head launches ci_fix three times, then once by the lead", async () => {
		const r = rig("ci-fix-same-head", "submit");
		const head = `acme/app@${"c".repeat(40)}`;
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => ({ kind: "ci_failed", head, failedChecks: ["check"], prs: [ref(30)] }),
		});
		const result = await run(r, spec.ref, port);
		expect(result.exitCode).toBe(0);
		expect(result.state.transit.stage.kind).toBe("blocked");
		expect(r.entries().map((e) => `${e.role} ${e.brief.includes("## Lead Takeover")}`)).toEqual([
			"ci_fix false",
			"ci_fix false",
			"ci_fix false",
			"ci_fix true",
		]);
	}, 60_000);

	test("a transit that is still red on a new head after every fix becomes a problem at maxCiFixCycles distinct heads", async () => {
		const r = rig("ci-fix-new-heads", "submit");
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => ({
				kind: "ci_failed",
				head: `acme/app@${String(r.entries().length).padStart(40, "0")}`,
				failedChecks: ["check"],
				prs: [ref(30)],
			}),
		});
		const result = await run(r, spec.ref, port);
		expect(result.exitCode).toBe(0);
		const stage = result.state.transit.stage;
		expect(stage.kind).toBe("blocked");
		if (stage.kind === "blocked") expect(stage.reason).toContain("check");
		expect(r.entries().filter((e) => e.role === "ci_fix")).toHaveLength(policy.maxCiFixCycles - 1);
	}, 60_000);

	test("seat launch failures count against the run budget and leave no worktree behind", async () => {
		const r = rig("launch-failure", "submit");
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "还没有 PR" }),
		});
		const result = await run(r, spec.ref, port, r.seatHost(join(r.dir, "missing-omp")));
		expect(result.exitCode).toBe(0);
		expect(result.events.filter((e) => e.kind === "seat_launch_failed")).toHaveLength(4);
		const seatDir = join(r.dataDir, "worktrees", agendaIdForRef(spec.ref));
		expect(existsSync(seatDir) ? readdirSync(seatDir) : []).toEqual([]);
	}, 60_000);

	test("a land that keeps failing on the same head stops after maxRunsWithoutProgress attempts", async () => {
		const r = rig("land-failure", "submit");
		let lands = 0;
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "ready_to_land", pr: prSnap(12) }),
			landPr: async () => {
				lands += 1;
				return { kind: "merge_refused", detail: "protected branch refused merge" };
			},
		});
		const result = await run(r, spec.ref, port);
		expect(result.exitCode).toBe(0);
		expect(lands).toBe(policy.maxRunsWithoutProgress);
		expect(result.state.items[spec.key]?.stage.kind).toBe("blocked");
	}, 60_000);

	test("a delivery PR land conflict immediately routes to deliver seat once per HEAD without oscillating", async () => {
		const r = rig("land-conflict-deliver", "submit");
		let lands = 0;
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "ready_to_land", pr: prSnap(12) }),
			landPr: async () => {
				lands += 1;
				return { kind: "conflict", files: ["src/app.ts"] };
			},
		});
		const result = await run(r, spec.ref, port);
		expect(result.exitCode).toBe(0);
		expect(r.entries().filter((e) => e.role === "deliver")).toHaveLength(1);
		expect(r.entries()[0]?.brief).toContain("src/app.ts");
		expect(lands).toBe(policy.maxRunsWithoutProgress + 1);
		expect(result.state.items[spec.key]?.stage.kind).toBe("blocked");
	}, 60_000);

	test("issue lint errors are a problem before any seat starts", async () => {
		const r = rig("lint-errors", "submit");
		const port = contract({
			loadGraph: async () => standaloneGraph(spec, ["结果 1 没有声明面"]),
			assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "还没有 PR" }),
		});
		const result = await run(r, spec.ref, port);
		expect(result.exitCode).toBe(0);
		expect(result.state.graphErrors).toEqual(["结果 1 没有声明面"]);
		expect(r.entries()).toEqual([]);
	}, 60_000);

	test("hidden tally-conductor metadata links cross-repo workspace siblings and env for omp seats without touching the workspace on cleanup", async () => {
		const r = rig("acme-workspace-siblings", "submit");
		const ws = join(r.dir, "acme-ws");
		const wsDesign = join(ws, "acme-design");
		const wsStore = join(ws, "acme-store");
		const wsSelf = join(ws, "acme-app");
		mkdirSync(join(wsDesign, "traces"), { recursive: true });
		mkdirSync(join(wsStore, "src"), { recursive: true });
		mkdirSync(wsSelf, { recursive: true });
		writeFileSync(join(ws, "AGENTS.md"), "# Workspace Rules\n");
		writeFileSync(join(wsDesign, "traces", "manifest.json"), '{"version":1}\n');
		writeFileSync(join(wsStore, "src", "contract.ts"), "export const v = 1;\n");
		writeFileSync(join(wsSelf, "LOCAL_UNTRACKED.txt"), "do-not-delete\n");

		for (const [dirPath, url] of [
			[wsDesign, "https://github.com/acme/design.git"],
			[wsStore, "git@github.com:acme/store.git"],
			[wsSelf, "https://github.com/acme/app.git"],
		] as const) {
			git(dirPath, "init", "--quiet", "-b", "main");
			git(dirPath, "remote", "add", "origin", url);
		}

		const hiddenBody = ["<!-- tally-conductor", `workspace: ${ws}`, "env:", `  ACME_DESIGN_DIR: ${wsDesign}`, "-->"].join("\n");
		const wsGraph: TallyGraph = { ...graph, rootBody: hiddenBody };
		const port = contract({
			loadGraph: async () => wsGraph,
			assessItem: async (): Promise<ItemAssessment> =>
				r.entries().length > 0 ? merged(r) : { kind: "needs_implementation", pr: null, reason: "还没有 PR" },
			assessTransit: closed,
		});

		const result = await run(r, spec.ref, port);
		expect(result.state.status).toBe("completed");
		const [deliver] = r.entries();
		expect(deliver?.env?.ACME_DESIGN_DIR).toBe(wsDesign);
		expect(deliver?.siblings).toContain("AGENTS.md");
		expect(deliver?.siblings).toContain("CLAUDE.md");
		expect(deliver?.siblings).toContain("acme-design");
		expect(deliver?.siblings).toContain("acme-store");
		expect(deliver?.siblings).not.toContain("acme-app");
		expect(existsSync(join(ws, "AGENTS.md"))).toBe(true);
		expect(existsSync(join(wsDesign, "traces", "manifest.json"))).toBe(true);
		expect(existsSync(join(wsStore, "src", "contract.ts"))).toBe(true);
		expect(existsSync(join(wsSelf, "LOCAL_UNTRACKED.txt"))).toBe(true);
		expect(existsSync(agendaDir(r.dataDir, agendaIdForRef(spec.ref)))).toBe(false);
	}, 60_000);

	test("multi-repo tree: ci_fix checks out the failing repo and acceptance prepares companion transit checkouts for all repos", async () => {
		const r = rig("multi-repo-tree", "acceptance_evidence");
		const libRepo = { owner: "acme", name: "lib" };
		const libRemote = join(r.dir, "lib-origin.git");
		const libSeed = join(r.dir, "lib-seed");
		const libPrimary = join(r.dir, "repos", "acme__lib");
		mkdirSync(libRemote, { recursive: true });
		mkdirSync(libSeed, { recursive: true });
		git(libRemote, "init", "--quiet", "--bare", "-b", "main");
		git(libSeed, "init", "--quiet", "-b", "main");
		writeFileSync(join(libSeed, "lib.txt"), "v1\n");
		git(libSeed, "add", "-A");
		git(libSeed, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "lib init");
		git(libSeed, "remote", "add", "origin", libRemote);
		git(libSeed, "push", "--quiet", "origin", "main");
		git(libSeed, "checkout", "--quiet", "-b", "tree/acme-app-1");
		writeFileSync(join(libSeed, "lib-transit.txt"), "transit\n");
		git(libSeed, "add", "-A");
		git(libSeed, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "lib transit");
		git(libSeed, "push", "--quiet", "origin", "tree/acme-app-1");
		const libTransitSha = git(libSeed, "rev-parse", "HEAD");
		git(r.dir, "clone", "--quiet", libRemote, libPrimary);
		const appTransitSha = r.pushBranch("tree/acme-app-1", "app-transit.txt");

		const c2 = child(2);
		const c3 = child(3, { ref: { repo: libRepo, number: 3 }, key: "acme/lib#3", codeRepo: libRepo });
		const acceptance = child(4, { kind: "integration", composed: [c2.ref, c3.ref] });
		const multiTree: TallyGraph = { ...treeGraph([c2, c3], acceptance), repos: [repo, libRepo] };

		const recorded: { checkouts: readonly string[]; heads: readonly string[] }[] = [];
		let phase: "ci" | "ev" | "done" = "ci";
		const port = contract({
			loadGraph: async () => multiTree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => {
				if (phase === "ci") {
					if (r.entries().some((e) => e.role === "ci_fix")) phase = "ev";
					else
						return { kind: "ci_failed", head: `acme/lib@${libTransitSha}`, failedChecks: ["test"], prs: [{ repo: libRepo, number: 31 }] };
				}
				if (phase === "ev") {
					if (recorded.length > 0) phase = "done";
					else {
						return {
							kind: "needs_evidence",
							target: acceptance.ref,
							reasons: ["结果 1 缺少证据"],
							nextActions: [],
							check: check(false),
						};
					}
				}
				return { kind: "closed" };
			},
			recordRunEvidence: async (input) => {
				recorded.push({ checkouts: input.checkouts, heads: input.checkouts.map((c) => git(c, "rev-parse", "HEAD")) });
				return 0;
			},
		});

		const result = await run(r, multiTree.root, port);
		expect(result.state.status).toBe("completed");
		const ciSeat = r.entries().find((e) => e.role === "ci_fix");
		const accSeat = r.entries().find((e) => e.role === "acceptance");
		expect(ciSeat?.head).toBe(libTransitSha);
		expect(ciSeat?.siblings).toContain("app");
		expect(accSeat?.head).toBe(appTransitSha);
		expect(accSeat?.siblings).toContain("lib");
		expect(accSeat?.brief).toContain("Companion transit checkouts:");
		expect(recorded).toHaveLength(1);
		expect(recorded[0]?.checkouts).toHaveLength(2);
		expect(recorded[0]?.heads).toEqual([appTransitSha, libTransitSha]);
		expect(existsSync(agendaDir(r.dataDir, agendaIdForRef(multiTree.root)))).toBe(false);
	}, 60_000);

	test("zero blind polling while a local seat runs >3x recomputeIntervalSeconds and full issue body is injected into prompts", async () => {
		const r = rig("zero-blind-polling-seat", "slow_submit");
		const issueBodyText = "## 预期结果\n- 结果 1 [新]：事件驱动无盲轮询";
		const specWithBody = node(7, { body: issueBodyText });
		const bodyGraph = standaloneGraph(specWithBody);
		let loadGraphCalls = 0;
		let assessItemCalls = 0;
		let assessItemCallsDuringSeat = 0;
		let seatRunning = false;
		const port = contract({
			loadGraph: async () => {
				loadGraphCalls += 1;
				return bodyGraph;
			},
			assessItem: async (): Promise<ItemAssessment> => {
				assessItemCalls += 1;
				if (seatRunning) assessItemCallsDuringSeat += 1;
				if (r.entries().length > 0) return merged(r);
				return { kind: "needs_implementation", pr: null, reason: "还没有 PR" };
			},
			assessTransit: closed,
		});
		const fastPolicy: ConductorPolicy = { ...policy, recomputeIntervalSeconds: 0.05 };
		const events: AgendaEvent[] = [];
		await saveArranged(r.dataDir, bodyGraph);
		const res = await runAgendaDaemon({
			rootRef: specWithBody.ref,
			dataDir: r.dataDir,
			policy: fastPolicy,
			contract: port,
			seatHost: r.seatHost(),
			log: () => {},
			onEvent: (ev) => {
				events.push(ev);
				if (ev.kind === "seat_launched") seatRunning = true;
				if (ev.kind === "seat_handed_off") seatRunning = false;
			},
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.state.status).toBe("completed");
		expect(loadGraphCalls).toBe(1);
		expect(assessItemCallsDuringSeat).toBe(0);
		expect(assessItemCalls).toBe(2);
		const [deliver] = r.entries();
		expect(deliver?.brief).toContain(issueBodyText);
	}, 60_000);

	test("deliver uses tally_open_pr + tally_submit to verify only its own item, and land_pr merged transitions directly without re-assessing", async () => {
		const r = rig("targeted-open-pr-direct-land", "open_pr_and_submit");
		const settledChild = child(2, { body: "child 2 body" });
		const activeChild = child(3, { body: "child 3 unique body" });
		const tree = treeGraph([settledChild, activeChild], null);
		const branch3 = "tally/acme-app-3";
		let loadGraphCalls = 0;
		const assessedKeys: string[] = [];
		const openedPrInputs: { issue: string; head: string; base: string; title: string }[] = [];
		let verdictPosted = false;
		let landed = false;
		const port = contract({
			loadGraph: async () => {
				loadGraphCalls += 1;
				return tree;
			},
			openDeliveryPr: async (input) => {
				openedPrInputs.push({ issue: refKey(input.issue), head: input.head, base: input.base, title: input.title });
				return { ref: ref(12), url: "https://github.com/acme/app/pull/12" };
			},
			assessItem: async (n, knownPr): Promise<ItemAssessment> => {
				assessedKeys.push(n.key);
				if (n.key === settledChild.key) return merged(r);
				if (landed) throw new Error("assessItem must not be called after land_pr merged");
				const head = r.branchSha(branch3);
				if (head === null || knownPr === null || knownPr === undefined) {
					return { kind: "needs_implementation", pr: null, reason: "还没有 PR" };
				}
				git(r.remote, "update-ref", "refs/pull/12/head", head);
				const pr = prSnap(12, head, { headRefName: branch3, baseRefName: "tree/acme-app-1" });
				if (!verdictPosted) {
					return { kind: "needs_review", pr, review: { kind: "missing", reason: "no review" }, mode: "full" };
				}
				return { kind: "ready_to_land", pr };
			},
			postVerdict: async () => {
				verdictPosted = true;
				return { header: "Gate", url: "https://github.com/acme/app/pull/12#issuecomment-1", patchId: P1, patchIdU0: P1 };
			},
			landPr: async () => {
				landed = true;
				return { kind: "merged", head: r.branchSha(branch3) ?? r.mainSha, rebased: false, patchId: P1 };
			},
			assessTransit: closed,
		});
		const result = await run(r, tree.root, port);
		expect(result.state.status).toBe("completed");
		expect(loadGraphCalls).toBe(2);
		expect(openedPrInputs).toEqual([{ issue: "acme/app#3", head: branch3, base: "tree/acme-app-1", title: "Deliver issue via ghc" }]);
		expect(assessedKeys).toEqual(["acme/app#2", "acme/app#3", "acme/app#3", "acme/app#3"]);
		const [deliver, review] = r.entries();
		expect(deliver?.brief).toContain("child 3 unique body");
		expect(review?.brief).toContain("child 3 unique body");
	}, 60_000);

	test("tally_file_issue adds new child straight into local graph and schedules deliver without reloading the whole tree", async () => {
		const r = rig("file-issue-immediate-deliver", "file_issue_and_submit");
		const transitSha = r.pushBranch("tree/acme-app-1", "transit.txt");
		const c2 = child(2);
		const tree = treeGraph([c2], null);
		const filedChild = child(21, { title: "Fix CI check", body: "child body" });
		let loadGraphCalls = 0;
		const assessedKeys: string[] = [];
		const createdCalls: { parent: string; title: string }[] = [];
		let filedDelivered = false;
		const port = contract({
			loadGraph: async () => {
				loadGraphCalls += 1;
				return tree;
			},
			createChildIssue: async (input) => {
				createdCalls.push({ parent: refKey(input.parent), title: input.title });
				return {
					issue: {
						ref: filedChild.ref,
						nodeId: "I_21",
						title: input.title,
						state: "OPEN",
						stateReason: null,
						body: input.body,
						createdAt: "2026-12-01T00:00:00Z",
						bodyRev: "2026-12-01T00:00:00Z",
						url: filedChild.url,
						parent: input.parent,
						subIssues: [],
						comments: [],
						labels: [GHC_LABEL],
					},
					node: filedChild,
				};
			},
			assessItem: async (n): Promise<ItemAssessment> => {
				assessedKeys.push(n.key);
				if (n.key === c2.key) return merged(r);
				if (n.key === filedChild.key) {
					filedDelivered = true;
					return merged(r);
				}
				return { kind: "closed" };
			},
			assessTransit: async (): Promise<TransitAssessment> => {
				if (filedDelivered) return { kind: "closed" };
				return { kind: "ci_failed", head: `acme/app@${transitSha}`, failedChecks: ["test"], prs: [ref(30)] };
			},
		});
		const result = await run(r, tree.root, port);
		expect(result.state.status).toBe("completed");
		expect(loadGraphCalls).toBe(1);
		expect(createdCalls).toEqual([{ parent: "acme/app#1", title: "Fix CI check" }]);
		expect(assessedKeys).toEqual(["acme/app#2", "acme/app#21"]);
		expect(result.events.some((e) => e.kind === "child_issue_filed" && e.detail === "acme/app#21")).toBe(true);
		expect(r.entries().map((e) => e.role)).toEqual(["ci_fix", "deliver"]);
		expect(r.entries()[1]?.brief).toContain("acme/app#21");
	}, 60_000);

	test("waiting_merge_queue wakes immediately when PR closes even if merge-queue: ready label remains", async () => {
		const r = rig("rest-closed-ready-pr", "submit");
		let watchCalls = 0;
		let assessTransitCalls = 0;
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async () => merged(r),
			prQueueWatch: async () => {
				watchCalls += 1;
				return watchCalls === 1
					? { open: true, labels: ["bug", GHC_LABEL, MERGE_QUEUE_LABELS.ready] }
					: { open: false, labels: ["bug", GHC_LABEL, MERGE_QUEUE_LABELS.ready] };
			},
			assessTransit: async (): Promise<TransitAssessment> => {
				assessTransitCalls += 1;
				if (assessTransitCalls === 1) {
					return { kind: "waiting_merge_queue", prs: [{ pr: ref(48), mode: "label", state: "ready" }] };
				}
				return { kind: "closed" };
			},
		});
		const res = await runAgendaDaemon({
			rootRef: graph.root,
			dataDir: r.dataDir,
			policy: { ...policy, queueWaitStallTimeoutSeconds: 7200 },
			contract: port,
			seatHost: r.seatHost(),
			log: () => {},
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.exitCode).toBe(0);
		expect(res.value.state.status).toBe("completed");
		expect(watchCalls).toBe(2);
		expect(assessTransitCalls).toBe(2);
	});

	test("external waits use REST prLabels and prMergeable with zero loadGraph/assessItem churn and fire wait_stalled on deadline", async () => {
		const r = rig("rest-external-wait", "submit");
		const tree = treeGraph([child(2)], null);
		const stallPolicy: ConductorPolicy = { ...policy, waitStallTimeoutSeconds: 60, queueWaitStallTimeoutSeconds: 60 };
		let clock = 1_000_000;
		let loadGraphCalls = 0;
		let assessItemCalls = 0;
		let assessTransitCalls = 0;
		let labelChecks = 0;
		const events: AgendaEvent[] = [];
		const port = contract({
			loadGraph: async () => {
				loadGraphCalls += 1;
				return tree;
			},
			assessItem: async () => {
				assessItemCalls += 1;
				return merged(r);
			},
			prLabels: async () => {
				labelChecks += 1;
				clock += 25_000;
				return [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready];
			},
			assessTransit: async (): Promise<TransitAssessment> => {
				assessTransitCalls += 1;
				return { kind: "waiting_merge_queue", prs: [{ pr: ref(30), mode: "label", state: "queued_for_turn" }] };
			},
		});
		const res = await runAgendaDaemon({
			rootRef: tree.root,
			dataDir: r.dataDir,
			policy: stallPolicy,
			contract: port,
			seatHost: r.seatHost(),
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
		expect(loadGraphCalls).toBe(1);
		expect(assessItemCalls).toBe(1);
		expect(labelChecks).toBe(3);
		expect(assessTransitCalls).toBe(1);
		expect(events.some((e) => e.kind === "wait_stalled")).toBe(true);

		const r2 = rig("rest-waiting-mergeable", "submit");
		let mergeableGraphCalls = 0;
		let mergeableAssessCalls = 0;
		let mergeableRestCalls = 0;
		let resolved = false;
		const port2 = contract({
			loadGraph: async () => {
				mergeableGraphCalls += 1;
				return graph;
			},
			prMergeable: async () => {
				mergeableRestCalls += 1;
				if (mergeableRestCalls < 3) return "UNKNOWN";
				resolved = true;
				return "MERGEABLE";
			},
			assessItem: async (): Promise<ItemAssessment> => {
				mergeableAssessCalls += 1;
				return resolved
					? { kind: "ready_to_land", pr: prSnap(12) }
					: { kind: "waiting_mergeable", pr: prSnap(12, undefined, { mergeable: "UNKNOWN" }) };
			},
			landPr: async () => ({ kind: "merged", head: r2.mainSha, rebased: false, patchId: P1 }),
			assessTransit: closed,
		});
		const res2 = await run(r2, spec.ref, port2);
		expect(res2.state.status).toBe("completed");
		expect(mergeableGraphCalls).toBe(1);
		expect(mergeableRestCalls).toBe(3);
		expect(mergeableAssessCalls).toBe(2);
	}, 60_000);

	test("rate-limit errors back off exponentially and do not falsely trigger wait_stalled", async () => {
		const r = rig("rate-limit-backoff", "submit");
		const tree = treeGraph([child(2)], null);
		const rlPolicy: ConductorPolicy = { ...policy, waitStallTimeoutSeconds: 60, queueWaitStallTimeoutSeconds: 60 };
		let clock = 1_000_000;
		let labelChecks = 0;
		let done = false;
		const events: AgendaEvent[] = [];
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			prLabels: async () => {
				labelChecks += 1;
				if (labelChecks === 1) {
					clock += 10_000;
					throw new Error("gh api failed: HTTP 429 API rate limit exceeded");
				}
				if (labelChecks === 2) {
					clock += 120_000;
					throw new Error("gh api failed: HTTP 429 API rate limit exceeded");
				}
				if (labelChecks === 3) {
					clock += 240_000;
					return [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready];
				}
				clock += 10_000;
				done = true;
				return [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing];
			},
			assessTransit: async (): Promise<TransitAssessment> => {
				if (done) return { kind: "closed" };
				return { kind: "waiting_merge_queue", prs: [{ pr: ref(30), mode: "label", state: "queued_for_turn" }] };
			},
		});
		const res = await runAgendaDaemon({
			rootRef: tree.root,
			dataDir: r.dataDir,
			policy: rlPolicy,
			contract: port,
			seatHost: r.seatHost(),
			now: () => clock,
			rateLimitBaseBackoffMs: 20,
			rateLimitMaxBackoffMs: 80,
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
		const rlEvents = events.filter((e) => e.kind === "rate_limited");
		expect(rlEvents).toHaveLength(2);
		expect(rlEvents.map((e) => e.data?.streak)).toEqual([1, 2]);
		expect(rlEvents.map((e) => e.data?.backoffMs)).toEqual([20, 40]);
	}, 60_000);
});

describe("work of a writing seat that cannot be pushed", () => {
	const rejecting = (r: Rig): string => {
		for (const [key, value] of [
			["user.name", "t"],
			["user.email", "t@example.com"],
			["commit.gpgsign", "false"],
		] as const) {
			git(r.primaryRepo, "config", key, value);
		}
		const hook = join(r.remote, "hooks", "pre-receive");
		writeFileSync(hook, "#!/bin/sh\necho 'secret scanning found a token' >&2\nexit 1\n");
		chmodSync(hook, 0o755);
		return hook;
	};
	const unfinished = async (): Promise<ItemAssessment> => ({ kind: "needs_implementation", pr: null, reason: "还没有 PR" });

	test("a daemon start blocks the task of a dead daemon's leftovers and notifies, and after the cause is fixed a retry publishes them", async () => {
		const r = rig("startup-unpublished", "submit");
		const agendaId = agendaIdForRef(spec.ref);
		const stale = join(r.dataDir, "worktrees", agendaId, "seat-killed");
		const left = await r.worktrees.prepare(
			join(stale, "app"),
			{ kind: "branch", repo, targetBase: "main", branchName: branch },
			{ worktreeDir: stale },
		);
		if (!left.ok) throw new Error(left.error);
		writeFileSync(join(left.value.path, "draft.txt"), "draft\n");
		const hook = rejecting(r);
		await saveAgendaState(r.dataDir, initAgenda(agendaId, graph, Date.now()));

		const blocked = await run(r, spec.ref, contract({ loadGraph: async () => graph, assessItem: unfinished }));
		expect(blocked.exitCode).toBe(0);
		expect(r.entries()).toEqual([]);
		expect(blocked.state.items[spec.key]?.stage).toMatchObject({ kind: "blocked", reason: expect.stringContaining(left.value.path) });
		const events = blocked.events.filter((e) => e.kind === "seat_unpublished");
		expect(events.map((e) => e.target)).toEqual([spec.key]);
		for (const part of [left.value.path, branch, "secret scanning found a token"]) expect(events[0]?.detail).toContain(part);
		expect(readFileSync(join(left.value.path, "draft.txt"), "utf8")).toBe("draft\n");

		rmSync(hook);
		await saveAgendaState(r.dataDir, retryAgenda(blocked.state, Date.now()));
		const port = contract({ loadGraph: async () => graph, assessItem: async () => merged(r), assessTransit: closed });
		expect((await run(r, spec.ref, port)).state.status).toBe("completed");
		expect(git(r.remote, "show", `${branch}:draft.txt`)).toBe("draft");
	});

	test("a leftover on a branch name that two repositories share blocks the task of its own repository", async () => {
		const r = rig("startup-shared-branch", "submit");
		const tree = treeGraph([child(2), child(3)], null);
		const agendaId = agendaIdForRef(tree.root);
		const stale = join(r.dataDir, "worktrees", agendaId, "seat-killed");
		const left = await r.worktrees.prepare(
			join(stale, "app"),
			{ kind: "branch", repo, targetBase: "main", branchName: "feat/x" },
			{ worktreeDir: stale },
		);
		if (!left.ok) throw new Error(left.error);
		writeFileSync(join(left.value.path, "draft.txt"), "draft\n");
		rejecting(r);
		const fresh = initAgenda(agendaId, tree, Date.now());
		const adopted = { "acme/app#2": { owner: "acme", name: "lib" }, "acme/app#3": repo };
		const items = Object.entries(adopted).map(([key, prRepo]) => {
			const item = fresh.items[key];
			if (item === undefined) throw new Error(`no item ${key}`);
			return [key, { ...item, prBranch: "feat/x", prRef: { repo: prRepo, number: 12 } }] as const;
		});
		await saveAgendaState(r.dataDir, { ...fresh, items: Object.fromEntries(items) });

		const port = contract({
			loadGraph: async () => tree,
			assessItem: async (item) => (item.key === "acme/app#2" ? merged(r) : unfinished()),
		});
		const blocked = await run(r, tree.root, port);
		expect(blocked.events.filter((e) => e.kind === "seat_unpublished").map((e) => e.target)).toEqual(["acme/app#3"]);
	});

	test("a tree that completes with work that cannot be pushed notifies, stays open, and completes once the work was pushed", async () => {
		const r = rig("completed-unpublished", "submit");
		const agendaId = agendaIdForRef(spec.ref);
		const folder = join(r.dataDir, "seats", agendaId, "seat-1");
		const checkout = join(folder, "app");
		let hook = "";
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async () => {
				if (hook === "") {
					const left = await r.worktrees.prepare(
						checkout,
						{ kind: "branch", repo, targetBase: "main", branchName: branch },
						{ worktreeDir: folder },
					);
					if (!left.ok) throw new Error(left.error);
					writeFileSync(join(checkout, "draft.txt"), "draft\n");
					hook = rejecting(r);
				}
				return merged(r);
			},
			assessTransit: closed,
		});
		const held = await run(r, spec.ref, port);
		expect(held.state.status).toBe("paused");
		const alerts = (await readAgendaEvents(r.dataDir, agendaId)).filter((e) => e.kind === "seat_unpublished");
		expect(alerts.map((e) => e.detail)).toEqual([expect.stringContaining("secret scanning found a token")]);
		expect(alerts[0]?.detail).toContain(checkout);
		expect(readFileSync(join(checkout, "draft.txt"), "utf8")).toBe("draft\n");

		rmSync(hook);
		git(checkout, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
		await saveAgendaState(r.dataDir, retryAgenda(held.state, Date.now()));
		expect((await run(r, spec.ref, port)).state.status).toBe("completed");
		expect(existsSync(folder)).toBe(false);
	});

	test("a seat that ends with work the daemon cannot push blocks its task, and a retry lets it continue before any review", async () => {
		const r = rig("seat-unpublished", "submit");
		let hook = "";
		let handedOff = false;
		const s = script(async (turn) => {
			if (s.inputs.length > 1) {
				rmSync(hook);
				handedOff = !(await callTool(turn.options, "tally_submit", { summary: "done" })).isError;
				return;
			}
			writeFileSync(join(turn.options.cwd, "draft.txt"), "draft\n");
			hook = rejecting(r);
			await callTool(turn.options, "tally_escalate", { reason: "cannot push" });
		});
		const events: AgendaEvent[] = [];
		const daemon = async (assessItem: () => Promise<ItemAssessment>): Promise<AgendaState> => {
			const res = await runAgendaDaemon({
				rootRef: spec.ref,
				dataDir: r.dataDir,
				policy,
				launch: { ...EMPTY_LAUNCH, harness: { kind: "agy" } },
				contract: contract({ loadGraph: async () => graph, assessItem, assessTransit: closed }),
				seatHost: r.seatHost(r.ompBin, 30_000, s.runtime),
				log: () => {},
				onEvent: (ev) => {
					events.push(ev);
					pauseAtProblem(ev);
				},
			});
			if (!res.ok) throw new Error(res.error);
			return res.value.state;
		};
		const blocked = await daemon(unfinished);
		const stage = blocked.items[spec.key]?.stage;
		expect(stage?.kind).toBe("blocked");
		const reason = stage?.kind === "blocked" ? stage.reason : "";
		for (const part of [s.opened[0]?.cwd ?? "?", branch, "secret scanning found a token", "cannot push"]) expect(reason).toContain(part);
		expect(events.filter((e) => e.kind === "seat_unpublished").map((e) => [e.target, e.detail])).toEqual([[spec.key, reason]]);
		expect(s.opened).toHaveLength(1);

		events.length = 0;
		await saveAgendaState(r.dataDir, retryAgenda(blocked, Date.now()));
		const finished = await daemon(async () =>
			handedOff
				? merged(r)
				: {
						kind: "needs_review",
						pr: prSnap(12, undefined, { headRefName: branch }),
						review: { kind: "missing", reason: "no review" },
						mode: "full",
					},
		);
		expect(finished.status).toBe("completed");
		expect(events.filter((e) => e.kind === "seat_unpublished")).toEqual([]);
		expect(s.opened.map((o) => o.cwd)).toEqual([s.opened[0]?.cwd ?? "?", s.opened[0]?.cwd ?? "?"]);
		expect(s.opened[1]?.resume).toBeDefined();
		expect(s.inputs[1]).toContain("secret scanning found a token");
		expect(git(r.remote, "show", `${branch}:draft.txt`)).toBe("draft");
	});
});

describe("continued conversations", () => {
	test("a second deliver seat gets the first deliver seat's conversation, not the review's, and completion discards the kept folders", async () => {
		const r = rig("continued-conversations", "submit");
		const dim: HarnessSpec = { kind: "dim" };
		const priors: { readonly role: string; readonly prior: string | null; readonly folder: string | null }[] = [];
		const calls: string[] = [];
		let finish: () => void = () => {};
		const seatHost: SeatHost = {
			launch: async (req, onDone) => {
				const n = priors.length + 1;
				priors.push({
					role: req.role,
					prior: req.priorConversation?.sessionId ?? null,
					folder: req.priorConversation?.folder ?? null,
				});
				const seat: ActiveSeat = {
					seatId: `seat-${n}`,
					targetKey: req.targetKey,
					role: req.role,
					harness: req.harness,
					repo: repoKey(req.worktreeSpec.repo),
					folder: `/kept/seat-${n}`,
					worktree: `/kept/seat-${n}/app`,
					sessionId: `sess-${n}`,
					pid: null,
					revision: req.revision,
					startedAt: Date.now(),
				};
				finish = () => onDone(seat, { kind: "aborted", reason: "", sessionId: `sess-${n}` });
				return { ok: true, value: seat };
			},
			reclaim: async () => {
				calls.push("reclaim");
				return { unpublished: [], failures: [] };
			},
			discardAgenda: async (id) => {
				calls.push(`discard state=${existsSync(agendaDir(r.dataDir, id))}`);
				return { unpublished: [], failures: [] };
			},
			cancelAll: async () => {},
			dispose: async () => {},
		};
		const pr = prSnap(12);
		await saveArranged(r.dataDir, graph);
		const res = await runAgendaDaemon({
			rootRef: spec.ref,
			dataDir: r.dataDir,
			policy,
			launch: { ...EMPTY_LAUNCH, harness: dim },
			contract: contract({
				loadGraph: async () => graph,
				assessItem: async (): Promise<ItemAssessment> => {
					if (priors.length === 0) return { kind: "needs_implementation", pr: null, reason: "none" };
					if (priors.length === 1) return { kind: "needs_review", pr, review: { kind: "missing", reason: "no review" }, mode: "full" };
					if (priors.length === 2) return { kind: "needs_implementation", pr, reason: "fix" };
					return merged(r);
				},
				assessTransit: closed,
			}),
			seatHost,
			log: () => {},
			onEvent: (ev) => {
				if (ev.kind === "seat_launched") finish();
			},
		});
		expect(res.ok && res.value.state.status).toBe("completed");
		expect(priors).toEqual([
			{ role: "deliver", prior: null, folder: null },
			{ role: "review", prior: null, folder: null },
			{ role: "deliver", prior: "sess-1", folder: "/kept/seat-1" },
		]);
		expect(calls).toEqual(["reclaim", "discard state=true"]);
	}, 60_000);
});

describe("pause, force-kill, resume, and per-tree purge", () => {
	const DAEMON_MOD = join(import.meta.dir, "../src/runtime/daemon.ts");
	const SEAT_HOST_MOD = join(import.meta.dir, "../src/ports/seat-host.ts");
	const WORKTREES_MOD = join(import.meta.dir, "../src/ports/worktrees.ts");
	const DSL_MOD = join(import.meta.dir, "../src/domain/dsl.ts");
	const HARNESS_MOD = join(import.meta.dir, "../src/harness/index.ts");
	const OMP_MOD = join(import.meta.dir, "../src/harness/omp.ts");
	const FAKE_GATEWAY_MOD = join(import.meta.dir, "fake-gateway.ts");

	function writeMockCli(
		dir: string,
		opts: {
			readonly dataDir: string;
			readonly reposDir: string;
			readonly ompBin: string;
			readonly phaseFile: string;
			readonly mainSha: string;
			readonly grandchildPidFile?: string;
		},
	): string {
		const script = join(dir, "mock-cli.ts");
		writeFileSync(
			join(dir, "isolate-omp.ts"),
			`import { dropProviderKeys } from ${JSON.stringify(FAKE_GATEWAY_MOD)};

process.env.PI_CONFIG_DIR = ${JSON.stringify(ompConfigDir)};
dropProviderKeys();
`,
		);
		writeFileSync(
			script,
			`import "./isolate-omp.ts";
import { readFileSync } from "node:fs";
import { DEFAULT_POLICY } from ${JSON.stringify(DSL_MOD)};
import { HARNESSES } from ${JSON.stringify(HARNESS_MOD)};
import { createOmpStrategy } from ${JSON.stringify(OMP_MOD)};
import { createSeatHost } from ${JSON.stringify(SEAT_HOST_MOD)};
import { createWorktreeManager } from ${JSON.stringify(WORKTREES_MOD)};
import { runAgendaDaemon } from ${JSON.stringify(DAEMON_MOD)};

const argv = process.argv.slice(2);
const rootStr = argv[1]!;
const wsIdx = argv.indexOf("--workspace");
const workspace = wsIdx >= 0 ? argv[wsIdx + 1]! : null;
const env: Record<string, string> = {};
for (let i = 0; i < argv.length; i += 1) {
	if (argv[i] === "--env" && argv[i + 1]) {
		const pair = argv[i + 1]!;
		const eq = pair.indexOf("=");
		env[pair.slice(0, eq)] = pair.slice(eq + 1);
	}
}
const [repoPart, numStr] = rootStr.split("#");
const [owner, name] = repoPart!.split("/");
const rootRef = { repo: { owner: owner!, name: name! }, number: Number(numStr) };
const dataDir = ${JSON.stringify(opts.dataDir)};
if (${JSON.stringify(opts.grandchildPidFile ?? "")} !== "") {
	process.env.FAKE_OMP_SPAWN_GRANDCHILD_PID_FILE = ${JSON.stringify(opts.grandchildPidFile ?? "")};
}
const worktrees = createWorktreeManager(${JSON.stringify(opts.reposDir)}, { ompBin: ${JSON.stringify(opts.ompBin)}, ovnfsBin: null });
const seatHost = createSeatHost({ dataDir, worktrees, gateway: ${JSON.stringify(gateway)}, idleTimeoutMs: 60_000, harnesses: { ...HARNESSES, omp: createOmpStrategy({ bin: ${JSON.stringify(opts.ompBin)} }) }, abortGraceMs: 200 });
const policy = { ...DEFAULT_POLICY, recomputeIntervalSeconds: 0.05, ciPollSeconds: 1, landTimeoutSeconds: 5 };
const phase = () => readFileSync(${JSON.stringify(opts.phaseFile)}, "utf8").trim();
const spec = {
	ref: rootRef,
	key: rootStr,
	title: "Mock Issue",
	state: "OPEN" as const,
	kind: "standard" as const,
	parent: null,
	codeRepo: rootRef.repo,
	targetBase: \`tree/\${owner}-\${name}-\${rootRef.number}\`,
	dependsOn: [],
	composed: [],
	faces: ["cli" as const],
	hasExternalFace: false,
	bodyRev: "r1",
	url: "https://github.com/acme/app/issues/7",
};
const graph = {
	root: rootRef,
	rootKey: rootStr,
	rootTitle: "Mock",
	rootState: "OPEN" as const,
	isTree: false,
	transitBranch: spec.targetBase,
	repos: [rootRef.repo],
	nodes: [spec],
	integrationNode: null,
	lintErrors: [],
};
const res = await runAgendaDaemon({
	rootRef,
	dataDir,
	policy,
	launch: { configPath: null, harness: { kind: "omp", profile: "tally" }, promptsDir: null, workspace, repos: {}, env },
	seatHost,
	contract: {
		loadGraph: async () => graph,
		assessItem: async () =>
			phase() === "complete"
				? { kind: "merged_to_transit", mergeCommit: ${JSON.stringify(opts.mainSha)}, prNumber: 20, mergedAt: "2026-12-01T00:00:00Z" }
				: {
						kind: "review_failed",
						pr: {
							ref: { repo: rootRef.repo, number: 12 },
							key: "acme/app#12",
							url: "https://github.com/acme/app/pull/12",
							state: "OPEN",
							isDraft: false,
							headRefName: "tally/acme-app-7",
							headRefOid: "a".repeat(40),
							headTreeOid: null,
							baseRefName: spec.targetBase,
							mergeable: "MERGEABLE",
							checks: [],
							nonEvChecksState: "none",
							pendingChecks: [],
							failedChecks: [],
							hasTestCheck: false,
							fingerprint: { head: "a".repeat(40), treeOid: null, patchId: "1".repeat(40), patchIdU0: "1".repeat(40), base: spec.targetBase, issueRev: "r1" },
							lintErrors: [],
						},
						review: { kind: "failed", verdictText: "FAIL@Gate2", verdictUrl: "https://github.com/acme/app/pull/12#c1", gate: 2, verdict: { kind: "fail", gate: 2 } },
					},
		readClaim: async () => null,
		acquireClaim: async (root, holder) => ({ kind: "acquired", claim: { root, id: "1".repeat(40), holder, claimedAt: "2026-12-01T00:00:00Z" } }),
		releaseClaim: async () => ({ kind: "none" }),
		clearClosedClaim: async () => ({ kind: "none" }),
		assessTransit: async () => ({ kind: "closed" }),
		createChildIssue: async () => { throw new Error("unused"); },
		openDeliveryPr: async () => { throw new Error("unused"); },
		prLabels: async () => [],
		prMergeable: async () => "MERGEABLE",
		replayEvidence: async () => { throw new Error("unused"); },
		publishEvidence: async () => { throw new Error("unused"); },
		postVerdict: async () => { throw new Error("unused"); },
		landPr: async () => { throw new Error("unused"); },
		landTree: async () => { throw new Error("unused"); },
		openTreePrs: async () => { throw new Error("unused"); },
		syncTreePrCloses: async () => [],
		beginTransitTransaction: async () => { throw new Error("unused"); },
		releaseTransitTransaction: async () => { throw new Error("unused"); },
		openHeldTransitPrs: async () => [],
		recordRunEvidence: async () => 0,
		recordAttachEvidence: async () => 0,
	},
	log: (line) => console.log(line),
});
if (!res.ok) console.error("daemon error:", res.error);
process.exit(res.ok ? res.value.exitCode : 1);
`,
		);
		return script;
	}

	async function waitFor<T>(fn: () => Promise<T | null>, label: () => string, timeoutMs = 15_000): Promise<T> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const val = await fn();
			if (val !== null) return val;
			await Bun.sleep(40);
		}
		throw new Error(`waitFor timed out: ${label()}`);
	}

	test("graceful pause saves state machine progress and kills daemon + omp seat, then resume completes and permanently deletes tree record", async () => {
		const r = rig("pause-resume-graceful", "stall_forever");
		const phaseFile = join(r.dir, "phase.txt");
		writeFileSync(phaseFile, "stall");
		const cliEntry = writeMockCli(r.dir, {
			dataDir: r.dataDir,
			reposDir: join(r.dir, "repos"),
			ompBin: r.ompBin,
			phaseFile,
			mainSha: r.mainSha,
		});
		const prevEnv = process.env.TEST_DATA_DIR;
		process.env.TEST_DATA_DIR = r.dataDir;
		try {
			const started = await spawnDetachedConductor({
				reference: "acme/app#7",
				dataDir: r.dataDir,
				cliEntry,
				extraArgs: ["--workspace", "/tmp/demo-ws", "--env", "ACME_DESIGN_DIR=/tmp/demo-design"],
			});
			expect(started.kind).toBe("started");
			const agendaId = agendaIdForRef(spec.ref);

			const activeSeat = await waitFor(
				async () => {
					const loaded = await loadAgendaState(r.dataDir, agendaId);
					if (!loaded.ok || loaded.value === null) return null;
					const list = Object.values(loaded.value.activeSeats);
					return list.length > 0 && list[0]!.pid !== null ? list[0]! : null;
				},
				() => `activeSeat log=${existsSync(started.logPath) ? readFileSync(started.logPath, "utf8") : "missing"}`,
			);
			const seatPid = activeSeat.pid!;
			const holder = await agendaLockHolder(r.dataDir, agendaId);
			expect(holder?.pid).toBe(started.pid);
			expect(holder?.pgid).toBe(started.pid);
			expect(isProcessAlive(seatPid)).toBe(true);

			const halted = await haltAgenda({ dataDir: r.dataDir, ref: spec.ref, mode: "pause", force: false, graceMs: 5_000 });
			expect(halted.kind).toBe("paused");
			expect(isProcessAlive(started.pid)).toBe(false);
			expect(isProcessAlive(seatPid)).toBe(false);
			expect(await agendaLockHolder(r.dataDir, agendaId)).toBeNull();

			const pausedState = await loadAgendaState(r.dataDir, agendaId);
			expect(pausedState.ok).toBe(true);
			if (!pausedState.ok || pausedState.value === null) return;
			expect(pausedState.value.status).toBe("paused");
			expect(pausedState.value.pausedAt).not.toBeNull();
			expect(pausedState.value.activeSeats).toEqual({});
			expect(pausedState.value.launch.workspace).toBe("/tmp/demo-ws");
			expect(pausedState.value.launch.env).toEqual({ ACME_DESIGN_DIR: "/tmp/demo-design" });
			expect(pausedState.value.items["acme/app#7"]?.reviewCycles).toBe(1);
			expect(pausedState.value.items["acme/app#7"]?.prRef).toEqual(ref(12));
			expect(pausedState.value.items["acme/app#7"]?.runs).toBeNull();
			expect(pausedState.value.items["acme/app#7"]?.conversations).toEqual({});

			writeFileSync(phaseFile, "complete");
			const resumed = await resumeAgendas({
				dataDir: r.dataDir,
				target: null,
				maxParallel: 2,
				spawn: (o) => spawnDetachedConductor({ ...o, cliEntry }),
			});
			expect(resumed).toHaveLength(1);
			expect(resumed[0]?.kind).toBe("resumed");

			await waitFor(
				async () => (!existsSync(agendaDir(r.dataDir, agendaId)) ? true : null),
				() => `agenda purged log=${existsSync(started.logPath) ? readFileSync(started.logPath, "utf8") : "missing"}`,
			);
			expect(existsSync(worktreeAgendaDir(r.dataDir, agendaId))).toBe(false);
			expect(existsSync(sessionAgendaDir(r.dataDir, agendaId))).toBe(false);
			expect(await listAgendas(r.dataDir)).toEqual([]);
		} finally {
			if (prevEnv === undefined) delete process.env.TEST_DATA_DIR;
			else process.env.TEST_DATA_DIR = prevEnv;
		}
	}, 60_000);

	test("force pause SIGKILLs daemon, omp seat and grandchild process, cleans stale worktrees, and persists paused state for resume", async () => {
		const r = rig("pause-force-kill", "stall_forever");
		const phaseFile = join(r.dir, "phase.txt");
		const grandchildFile = join(r.dir, "grandchild.pid");
		writeFileSync(phaseFile, "stall");
		const cliEntry = writeMockCli(r.dir, {
			dataDir: r.dataDir,
			reposDir: join(r.dir, "repos"),
			ompBin: r.ompBin,
			phaseFile,
			mainSha: r.mainSha,
			grandchildPidFile: grandchildFile,
		});
		const prevEnv = process.env.TEST_DATA_DIR;
		process.env.TEST_DATA_DIR = r.dataDir;
		try {
			const started = await spawnDetachedConductor({ reference: "acme/app#7", dataDir: r.dataDir, cliEntry });
			expect(started.kind).toBe("started");
			const agendaId = agendaIdForRef(spec.ref);

			const grandchildPid = await waitFor(
				async () => {
					if (!existsSync(grandchildFile)) return null;
					const parsed = Number(readFileSync(grandchildFile, "utf8").trim());
					return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
				},
				() => `grandchild log=${existsSync(started.logPath) ? readFileSync(started.logPath, "utf8") : "missing"}`,
			);
			const activeSeat = await waitFor(
				async () => {
					const loaded = await loadAgendaState(r.dataDir, agendaId);
					if (!loaded.ok || loaded.value === null) return null;
					return Object.values(loaded.value.activeSeats)[0] ?? null;
				},
				() => `force activeSeat log=${existsSync(started.logPath) ? readFileSync(started.logPath, "utf8") : "missing"}`,
			);
			const seatPid = activeSeat.pid!;
			expect(isProcessAlive(started.pid)).toBe(true);
			expect(isProcessAlive(seatPid)).toBe(true);
			expect(isProcessAlive(grandchildPid)).toBe(true);

			const halted = await haltAgenda({ dataDir: r.dataDir, ref: spec.ref, mode: "pause", force: true, graceMs: 1_000 });
			expect(halted).toMatchObject({ kind: "paused", rootKey: "acme/app#7", forced: true });
			expect(isProcessAlive(started.pid)).toBe(false);
			expect(isProcessAlive(seatPid)).toBe(false);
			expect(isProcessAlive(grandchildPid)).toBe(false);
			expect(existsSync(worktreeAgendaDir(r.dataDir, agendaId))).toBe(false);

			const loaded = await loadAgendaState(r.dataDir, agendaId);
			expect(loaded.ok && loaded.value?.status).toBe("paused");
			expect(loaded.ok && loaded.value?.activeSeats).toEqual({});
			expect(loaded.ok && loaded.value?.items["acme/app#7"]?.reviewCycles).toBe(1);
		} finally {
			if (prevEnv === undefined) delete process.env.TEST_DATA_DIR;
			else process.env.TEST_DATA_DIR = prevEnv;
		}
	}, 60_000);

	test("resumeAgendas enforces --max-parallel across multiple persisted paused trees", async () => {
		const dataDir = join(root, "resume-max-parallel");
		for (const n of [1, 2, 3]) {
			const id = `acme__app__${n}`;
			const state = pauseAgenda(initPendingAgenda(id, `acme/app#${n}`, n * 100), n * 100 + 1);
			await saveAgendaState(dataDir, state);
		}
		const launched: string[] = [];
		const outcomes = await resumeAgendas({
			dataDir,
			target: null,
			maxParallel: 2,
			spawn: async (opts) => {
				launched.push(opts.reference);
				return { kind: "started", pid: 9000 + launched.length, logPath: "/tmp/mock.log" };
			},
		});
		expect(launched).toHaveLength(2);
		expect(outcomes.filter((o) => o.kind === "resumed")).toHaveLength(2);
		expect(outcomes.filter((o) => o.kind === "deferred")).toHaveLength(1);
	});

	test("an externally SIGKILLed daemon left as running(dead) is auto-recovered by resume --all and purged on completion", async () => {
		const r = rig("crash-recovery", "stall_forever");
		const phaseFile = join(r.dir, "phase.txt");
		writeFileSync(phaseFile, "stall");
		const cliEntry = writeMockCli(r.dir, {
			dataDir: r.dataDir,
			reposDir: join(r.dir, "repos"),
			ompBin: r.ompBin,
			phaseFile,
			mainSha: r.mainSha,
		});
		const started = await spawnDetachedConductor({ reference: "acme/app#7", dataDir: r.dataDir, cliEntry });
		const agendaId = agendaIdForRef(spec.ref);
		const activeSeat = await waitFor(
			async () => {
				const loaded = await loadAgendaState(r.dataDir, agendaId);
				if (!loaded.ok || loaded.value === null) return null;
				return Object.values(loaded.value.activeSeats)[0] ?? null;
			},
			() => "crash activeSeat",
		);
		process.kill(-started.pid, "SIGKILL");
		await waitFor(
			async () =>
				!isProcessAlive(started.pid) && !isProcessAlive(activeSeat.pid!) && (await agendaLockHolder(r.dataDir, agendaId)) === null
					? true
					: null,
			() => "crash dead",
		);

		const listed = await listAgendas(r.dataDir);
		expect(listed).toHaveLength(1);
		expect(listed[0]?.status).toBe("running");
		expect(listed[0]?.daemonAlive).toBe(false);

		writeFileSync(phaseFile, "complete");
		const resumed = await resumeAgendas({
			dataDir: r.dataDir,
			target: null,
			maxParallel: 2,
			spawn: (o) => spawnDetachedConductor({ ...o, cliEntry }),
		});
		expect(resumed).toHaveLength(1);
		expect(resumed[0]?.kind).toBe("resumed");

		await waitFor(
			async () => (!existsSync(agendaDir(r.dataDir, agendaId)) ? true : null),
			() => "crash purged",
		);
		expect(await listAgendas(r.dataDir)).toEqual([]);
	}, 60_000);
});

describe("seat supervision", () => {
	test("a session that goes silent is aborted and reopened from its session file", async () => {
		const r = rig("stall-resume", "stall_once");
		const host = r.seatHost(r.ompBin, 400);
		const finished = Promise.withResolvers<SeatOutcome>();
		const launched = await host.launch(
			{
				agendaId: "acme__app__7",
				targetKey: spec.key,
				role: "deliver",
				revision: 1,
				harness: { kind: "omp", profile: "tally" },
				worktreeSpec: { kind: "branch", repo, targetBase: "main", branchName: branch },
				brief: (worktree) => `# Tally Deliver Seat\n\nWorktree: \`${worktree}\``,
				seatContext: async () => "{}",
				onVerdict: async () => ({ ok: false, error: "deliver" }),
				onRecordEvidence: async () => ({ ok: false, error: "unused" }),
			},
			(_seat: ActiveSeat, outcome) => finished.resolve(outcome),
		);
		expect(launched.ok).toBe(true);
		const outcome = await finished.promise;
		await host.dispose();
		expect(outcome.kind).toBe("handed_off");
		const [stalled, resumed] = r.entries();
		expect(stalled?.plan).toBe("stall");
		expect(stalled?.argv).not.toContain("--resume");
		expect(stalled?.wtCommands).toEqual([]);
		expect(r.wtAdds()).toHaveLength(1);
		expect(r.wtAdds()[0]?.branchName).toBe(branch);
		const sessionDir = join(r.dataDir, "sessions", "acme__app__7");
		expect(resumed?.argv.slice(resumed.argv.indexOf("--resume"))).toEqual(["--resume", join(sessionDir, `fake-${stalled?.pid}.jsonl`)]);
		expect(resumed?.wtCommands).toEqual([]);
		expect(resumed?.cwd).toBe(stalled?.cwd);
	}, 60_000);

	test("an agy seat isolates its worktree via omp worktree add and keeps it until the agenda is discarded", async () => {
		const r = rig("agy-wt-isolation", "submit");
		const observed: { cwd: string | null; mcpUrl: string | null; branch: string | null } = { cwd: null, mcpUrl: null, branch: null };

		const fakeRuntime = {
			id: "antigravity",
			execution: "in_process",
			placement: "inherit",
			withPlacement() {
				return fakeRuntime;
			},
			brand: { name: "Antigravity" },
			installation: async () => ({ kind: "available", binary: "agy", version: "1.0.0", details: {} }),
			session: async (_inst: AvailableInstallation, opts: SessionOptions) => {
				type Recorded = ReturnType<Session["records"]>[number];
				observed.cwd = opts.cwd;
				const firstMcp = opts.mcpServers?.[0];
				observed.mcpUrl = firstMcp !== undefined && "type" in firstMcp && firstMcp.type === "http" ? firstMcp.url : null;
				observed.branch = git(opts.cwd, "symbolic-ref", "--short", "HEAD");
				const eventListeners = new Set<(event: Event) => void>();
				const rawListeners = new Set<(record: Recorded) => void>();
				const recorded: Recorded[] = [];
				let seq = 0;
				const pushRaw = (record: Recorded) => {
					recorded.push(record);
					for (const listener of rawListeners) listener(record);
				};
				const fakeSession = {
					id: "agy-sess-1",
					placement: null,
					records: () => [...recorded],
					async prompt() {
						const promptSeq = ++seq;
						if (observed.mcpUrl !== null) {
							await fetch(observed.mcpUrl, {
								method: "POST",
								headers: { "content-type": "application/json" },
								body: JSON.stringify({
									jsonrpc: "2.0",
									id: 1,
									method: "tools/call",
									params: { name: "tally_submit", arguments: { summary: "agy-done" } },
								}),
							});
						}
						queueMicrotask(() => {
							const endSeq = ++seq;
							const endRecord = {
								seq: endSeq,
								sessionId: "agy-sess-1",
								agentPath: [],
								receivedAt: Date.now(),
								kind: "frame",
								body: { type: "turn/completed", native: null, events: [{ kind: "turn_ended", outcome: { kind: "completed" } }] },
							} as unknown as Recorded;
							pushRaw(endRecord);
						});
						return { kind: "accepted", seq: promptSeq, requestId: "req-1", request: { id: "req-1" } };
					},
					async queue() {
						return { kind: "accepted", seq: ++seq, requestId: "req-q", request: { id: "req-q" } };
					},
					async abort() {
						return { kind: "accepted" };
					},
					events(listener: (event: Event) => void) {
						eventListeners.add(listener);
						return () => {
							eventListeners.delete(listener);
						};
					},
					rawEvents(listener: (record: Recorded) => void) {
						for (const rec of recorded) listener(rec);
						rawListeners.add(listener);
						return () => {
							rawListeners.delete(listener);
						};
					},
					async dispose() {
						eventListeners.clear();
						rawListeners.clear();
					},
				} as unknown as Session;
				return fakeSession;
			},
		} as unknown as Runtime;

		const host = r.seatHost(r.ompBin, 30_000, fakeRuntime);
		const finished = Promise.withResolvers<SeatOutcome>();
		const launched = await host.launch(
			{
				agendaId: "acme__app__7",
				targetKey: spec.key,
				role: "deliver",
				revision: 1,
				harness: { kind: "agy" },
				worktreeSpec: { kind: "branch", repo, targetBase: "main", branchName: branch },
				brief: (worktree) => `# Tally Deliver Seat\n\nWorktree: \`${worktree}\``,
				seatContext: async () => "{}",
				onVerdict: async () => ({ ok: false, error: "deliver" }),
				onRecordEvidence: async () => ({ ok: false, error: "unused" }),
			},
			(_seat: ActiveSeat, outcome) => finished.resolve(outcome),
		);
		expect(launched.ok).toBe(true);
		const outcome = await finished.promise;
		await host.dispose();

		expect(outcome.kind).toBe("handed_off");
		expect(observed.cwd).not.toBeNull();
		expect(observed.cwd).not.toBe(r.primaryRepo);
		expect(observed.branch).toBe(branch);
		expect(existsSync(observed.cwd!)).toBe(true);
		expect(await host.discardAgenda("acme__app__7")).toEqual({ unpublished: [], failures: [] });
		expect(existsSync(observed.cwd!)).toBe(false);
		expect(r.wtAdds()).toHaveLength(1);
		expect(r.wtAdds()[0]?.branchName).toBe(branch);
		expect(r.wtAdds()[0]?.ompWorktreeDir).toStartWith(join(r.dataDir, "seats", "acme__app__7", "seat-"));
	}, 60_000);

	test("deliver, review, and acceptance seats receive materialized rewrittenBody, local scene/drift/attachment paths against their prepared worktree, and seatContext fields", async () => {
		const r = rig("materialize-seats", "submit");
		const transitSha = r.pushBranch("tree/acme-app-1", "transit.txt");
		const prBranch = "tally/acme-app-2";
		const prSha = r.pushBranch(prBranch, "pr.txt");
		git(r.remote, "update-ref", "refs/pull/22/head", prSha);

		const sceneUrl = `https://silo.example.invalid/${"a".repeat(64)}.tar.gz`;
		const childAttUrl = "https://github.com/user-attachments/assets/child-shot.png";
		const accAttUrl = "https://github.com/user-attachments/assets/acc-shot.png";
		const c2 = child(2, {
			body: `现场包：${sceneUrl}\n\n## 预期结果\n- 结果 1 [新]：对照 ${childAttUrl}`,
			comments: [
				{
					id: 101,
					author: "bob",
					body: "child comment",
					createdAt: "2026-12-01T00:00:00Z",
					url: "https://github.com/acme/app/issues/2#issuecomment-101",
				},
			],
		});
		const acc = child(3, {
			kind: "integration",
			composed: [c2.ref],
			body: `## 预期结果\n- 结果 1 [新]：总体验收图 ${accAttUrl}`,
		});
		const tree: TallyGraph = {
			...treeGraph([c2], acc),
			rootBody: `现场包：${sceneUrl}\n\n## 原始意图\n树根意图`,
			rootComments: [
				{
					id: 99,
					author: "root",
					body: "root comment",
					createdAt: "2026-12-01T00:00:00Z",
					url: "https://github.com/acme/app/issues/1#issuecomment-99",
				},
			],
		};

		const matCalls: MaterializeIssueInput[] = [];
		const seatContexts: Record<string, Readonly<Record<string, unknown>>> = {};
		let deliverDone = false;
		let verdictDone = false;
		let landed = false;
		let acceptanceDone = false;

		const port = contract({
			loadGraph: async () => tree,
			materializeIssue: async (input): Promise<MaterializedIssueContext> => {
				matCalls.push(input);
				const sceneDir = join(input.outDir, "scene");
				const attUrl = input.issue.ref.number === 2 ? childAttUrl : accAttUrl;
				const attFile = join(input.outDir, "attachments", input.issue.ref.number === 2 ? "001-child-shot.png" : "001-acc-shot.png");
				const intentFile = join(input.outDir, "intent.md");
				const refFile = join(input.outDir, "refs", "acme-app-1-42-s1.md");
				const diffFile = join(sceneDir, "drift", "acme-app", "src/a.ts.diff");
				const rewrittenBody = input.issue.body.replaceAll(sceneUrl, sceneDir).replaceAll(attUrl, attFile);
				return {
					dir: input.outDir,
					rewrittenBody,
					scene: {
						url: sceneUrl,
						sha256: "a".repeat(64),
						from: "acme/app#1",
						outcome: {
							kind: "extracted",
							dir: sceneDir,
							drift: { same: 1, changed: 1, deleted: 0, unchecked: 0, reference: 0 },
							changed: [{ label: "acme/app:src/a.ts", diffFile }],
						},
					},
					attachments: [{ url: attUrl, file: attFile, error: null }],
					contractRefs: [{ ref: "acme/app#1 决策 42 §1", file: refFile, error: null }],
					intent: { from: "acme/app#1", file: intentFile },
					sessions: [{ harness: "omp", id: "01a2426c-b9b9-732e-a936-0f577e60011f", from: "acme/app#1", log: "/tmp/s.jsonl" }],
					notes: [],
					warnings: [],
					lines: [
						`原始意图：${intentFile}（来自 acme/app#1）`,
						`现场包：${sceneDir}（来自 acme/app#1；与检出对比：相同 1、改动 1、已删 0、未核对 0，参考文件 0；明细 ${join(sceneDir, "drift.json")}）`,
						`  改动 acme/app:src/a.ts：${diffFile}`,
						`决策条款 acme/app#1 决策 42 §1：${refFile}`,
						`附件 ${attFile}（原链接 ${attUrl}）`,
					],
				};
			},
			assessItem: async (): Promise<ItemAssessment> => {
				if (landed) return merged(r);
				if (!deliverDone) {
					if (r.entries().some((e) => e.role === "deliver")) {
						deliverDone = true;
					} else {
						return { kind: "needs_implementation", pr: null, reason: "还没有 PR" };
					}
				}
				const pr = prSnap(22, prSha, { headRefName: prBranch, baseRefName: "tree/acme-app-1" });
				if (!verdictDone) {
					return { kind: "needs_review", pr, review: { kind: "missing", reason: "no review" }, mode: "full" };
				}
				return { kind: "ready_to_land", pr };
			},
			postVerdict: async () => {
				verdictDone = true;
				return { header: "Gate", url: "https://github.com/acme/app/pull/22#issuecomment-1", patchId: P1, patchIdU0: P1 };
			},
			landPr: async () => {
				landed = true;
				return { kind: "merged", head: prSha, rebased: false, patchId: P1 };
			},
			assessTransit: async (): Promise<TransitAssessment> => {
				if (!landed) return { kind: "waiting_items", unmerged: ["acme/app#2"] };
				if (!acceptanceDone) {
					if (r.entries().some((e) => e.role === "acceptance")) {
						acceptanceDone = true;
					} else {
						return {
							kind: "needs_evidence",
							target: acc.ref,
							reasons: ["结果 1 缺少证据"],
							nextActions: [],
							check: check(false),
						};
					}
				}
				expect(transitSha).toBeTruthy();
				return { kind: "closed" };
			},
		});

		const baseHost = r.seatHost();
		const spyHost: SeatHost = {
			...baseHost,
			launch(req, onDone) {
				return baseHost.launch(
					{
						...req,
						brief: async (wt, comps) => {
							const rendered = await req.brief(wt, comps);
							seatContexts[req.role] = JSON.parse(await req.seatContext()) as Readonly<Record<string, unknown>>;
							return rendered;
						},
					},
					onDone,
				);
			},
		};

		const result = await run(r, tree.root, port, spyHost);
		expect(result.state.status).toBe("completed");

		const deliverEntry = r.entries().find((e) => e.role === "deliver");
		const reviewEntry = r.entries().find((e) => e.role === "review");
		const accEntry = r.entries().find((e) => e.role === "acceptance");
		expect(deliverEntry).toBeDefined();
		expect(reviewEntry).toBeDefined();
		expect(accEntry).toBeDefined();
		expect(matCalls).toHaveLength(4);

		const [deliverMat, reviewMat, , accMat] = matCalls;
		expect(deliverMat?.checkouts).toEqual([deliverEntry!.cwd]);
		expect(reviewMat?.checkouts).toEqual([reviewEntry!.cwd]);
		expect(accMat?.checkouts).toEqual([accEntry!.cwd]);
		expect(deliverMat?.parentIssues?.map((p) => refKey(p.ref))).toEqual(["acme/app#1"]);
		expect(deliverMat?.parentIssues?.[0]?.body).toContain("树根意图");
		expect(deliverMat?.issue.comments).toHaveLength(1);
		expect(accMat?.parentIssues?.map((p) => refKey(p.ref))).toEqual(["acme/app#1"]);

		const issueBodySection = (brief: string): string => {
			const start = brief.indexOf("## Issue Body");
			const end = brief.indexOf("## Protocol");
			return brief.slice(start, end);
		};

		for (const [role, entry, mat, attName] of [
			["deliver", deliverEntry!, deliverMat!, "001-child-shot.png"],
			["review", reviewEntry!, reviewMat!, "001-child-shot.png"],
			["acceptance", accEntry!, accMat!, "001-acc-shot.png"],
		] as const) {
			const sceneDir = join(mat.outDir, "scene");
			const attFile = join(mat.outDir, "attachments", attName);
			const bodyBlock = issueBodySection(entry.brief);
			expect(bodyBlock).toContain(attFile);
			expect(bodyBlock).not.toContain(childAttUrl);
			expect(bodyBlock).not.toContain(accAttUrl);
			if (role !== "acceptance") {
				expect(bodyBlock).toContain(`现场包：${sceneDir}`);
				expect(bodyBlock).not.toContain(sceneUrl);
			}
			expect(entry.brief).toContain("Materialized local context:");
			expect(entry.brief).toContain(join(sceneDir, "drift.json"));
			expect(entry.brief).toContain(join(sceneDir, "drift", "acme-app", "src/a.ts.diff"));
			expect(entry.brief).toContain(join(mat.outDir, "refs", "acme-app-1-42-s1.md"));
			expect(entry.brief).toContain(join(mat.outDir, "intent.md"));
			expect(entry.brief).toContain("do NOT run `ghc fetch");

			const ctx = seatContexts[role];
			expect(ctx?.fetchedDir).toBe(mat.outDir);
			expect(ctx?.sceneDir).toBe(sceneDir);
			expect(Array.isArray(ctx?.attachments)).toBe(true);
			expect(Array.isArray(ctx?.contractRefs)).toBe(true);
			expect(ctx?.intent).toEqual({ from: "acme/app#1", file: join(mat.outDir, "intent.md") });
			expect(Array.isArray(ctx?.sessions)).toBe(true);
		}
	}, 60_000);

	test("materializeIssue failure falls back cleanly to raw issue body with warning and materialize_error event", async () => {
		const r = rig("materialize-fallback", "submit");
		const rawBody = "raw fallback body text";
		const specWithBody = node(7, { body: rawBody });
		const g = standaloneGraph(specWithBody);
		const port = contract({
			loadGraph: async () => g,
			materializeIssue: async () => {
				throw new Error("silo unreachable");
			},
			assessItem: async (): Promise<ItemAssessment> =>
				r.entries().length > 0 ? merged(r) : { kind: "needs_implementation", pr: null, reason: "还没有 PR" },
			assessTransit: closed,
		});
		const result = await run(r, specWithBody.ref, port);
		expect(result.state.status).toBe("completed");
		const [deliver] = r.entries();
		expect(deliver?.brief).toContain(rawBody);
		expect(deliver?.brief).toContain("WARN issue materialization failed (silo unreachable); injected raw issue body");
		expect(result.events.some((ev) => ev.kind === "materialize_error" && ev.detail.includes("silo unreachable"))).toBe(true);
	}, 60_000);

	test("transit conflict launches conflict_fix seat inside held lock without releasing locks or taking the reserved acceptance resource, rebases and force-pushes, and completes", async () => {
		const r = rig("transit-conflict-resolve", "resolve_conflict");
		const transit = "tree/acme-app-1";
		const tree = treeGraph([child(2)], null);

		git(r.seed, "checkout", "-B", transit, "main");
		writeFileSync(join(r.seed, "README.md"), "tree change\n");
		git(r.seed, "add", "README.md");
		git(r.seed, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "tree change");
		git(r.seed, "push", "--quiet", "origin", transit);
		const oldTransitHead = git(r.remote, "rev-parse", transit);

		git(r.seed, "checkout", "main");
		writeFileSync(join(r.seed, "README.md"), "main change\n");
		git(r.seed, "add", "README.md");
		git(r.seed, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "main change");
		git(r.seed, "push", "--quiet", "origin", "main");
		const newMainHead = git(r.remote, "rev-parse", "main");

		const released: string[] = [];
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			releaseTransitTransaction: async (prs) => {
				released.push(...prs.map(refKey));
			},
			assessTransit: async (): Promise<TransitAssessment> => {
				const currentHead = git(r.remote, "rev-parse", transit);
				if (currentHead === oldTransitHead) {
					return {
						kind: "needs_conflict_resolution",
						head: `acme/app@${oldTransitHead}`,
						conflicts: [
							{
								pr: ref(30),
								repo,
								baseBranch: "main",
								headRefName: transit,
								headRefOid: oldTransitHead,
								detail: "Conflicting files: README.md",
							},
						],
						openPrHeads: `acme/app@${oldTransitHead}`,
					};
				}
				return { kind: "closed" };
			},
		});

		await enqueuePoolEntry({ dataDir: r.dataDir, reference: refKey(tree.root), resources: ["testbed:acceptance"] });
		const pool = await loadPoolState(r.dataDir);
		if (!pool.ok) throw new Error(pool.error);
		await savePoolState(r.dataDir, {
			...pool.value,
			entries: pool.value.entries.map((e) => ({ ...e, status: "running", startedAt: 100 })),
			reservations: { testbed: [{ rootKey: refKey(tree.root), reservedAt: Date.now() }] },
		});
		const host = r.seatHost();
		const heldAtLaunch: (readonly string[])[] = [];
		const result = await run(r, tree.root, port, {
			...host,
			launch: (request, onDone) => {
				heldAtLaunch.push(request.heldResources ?? []);
				return host.launch(request, onDone);
			},
		});
		expect(result.exitCode).toBe(0);
		expect(result.state.status).toBe("completed");
		expect(released).toEqual([]);
		expect(heldAtLaunch).toEqual([[]]);
		const entries = r.entries();
		expect(entries).toHaveLength(1);
		expect(entries[0]?.role).toBe("conflict_fix");
		expect(entries[0]?.brief).toContain("acme/app#30");
		expect(entries[0]?.brief).toContain("README.md");
		const finalHead = git(r.remote, "rev-parse", transit);
		expect(finalHead).not.toBe(oldTransitHead);
		const ancestorCheck = Bun.spawnSync(["git", "-C", r.remote, "merge-base", "--is-ancestor", newMainHead, finalHead]);
		expect(ancestorCheck.exitCode).toBe(0);
		expect(git(r.remote, "show", `${finalHead}:README.md`)).toBe("resolved-both-sides");
	}, 60_000);

	test("waiting_merge_queue always runs assessTransit for rebasing, settling, and processing without REST label short-circuit", async () => {
		const r = rig("mq-no-short-circuit", "submit");
		const tree = treeGraph([child(2)], null);
		let labelChecks = 0;
		let polls = 0;
		const states = ["rebasing", "settling", "processing"] as const;
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			prLabels: async () => {
				labelChecks += 1;
				return [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing];
			},
			assessTransit: async (): Promise<TransitAssessment> => {
				const st = states[polls];
				polls += 1;
				if (st === undefined) return { kind: "closed" };
				return { kind: "waiting_merge_queue", prs: [{ pr: ref(30), mode: "label", state: st }] };
			},
		});
		const result = await run(r, tree.root, port);
		expect(result.exitCode).toBe(0);
		expect(result.state.status).toBe("completed");
		expect(polls).toBe(4);
		expect(labelChecks).toBe(0);
	}, 60_000);

	test("graceful stop releases held uncommitted transit locks before persisting stopped, and force-stop haltAgenda releases via contract", async () => {
		const r = rig("stop-releases-locks", "submit");
		const tree = treeGraph([child(2)], null);
		const released: string[] = [];
		const events: AgendaEvent[] = [];
		let sentStop = false;
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			openHeldTransitPrs: async () => [ref(30)],
			releaseTransitTransaction: async (prs) => {
				released.push(...prs.map(refKey));
			},
			assessTransit: async (): Promise<TransitAssessment> => {
				if (!sentStop) {
					sentStop = true;
					setTimeout(() => {
						process.emit("SIGTERM");
					}, 30);
				}
				return { kind: "waiting_merge_queue", prs: [{ pr: ref(30), mode: "label", state: "queued_for_turn" }] };
			},
		});
		const res = await runAgendaDaemon({
			rootRef: tree.root,
			dataDir: r.dataDir,
			policy: { ...policy, recomputeIntervalSeconds: 60, ciPollSeconds: 60 },
			contract: port,
			seatHost: r.seatHost(),
			log: () => {},
			onEvent: (ev) => {
				events.push(ev);
				pauseAtProblem(ev);
			},
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.state.status).toBe("stopped");
		expect(released).toEqual(["acme/app#30"]);
		expect(events.some((e) => e.kind === "transit_locks_released" && e.detail === "acme/app#30")).toBe(true);

		const r2 = rig("cli-force-stop-releases", "submit");
		const initial = initAgenda(agendaIdForRef(tree.root), tree, 100);
		await saveAgendaState(r2.dataDir, {
			...initial,
			transit: {
				...initial.transit,
				stage: { kind: "waiting_merge_queue", prs: ["acme/app#30 (label:queued_for_turn)"] },
			},
		});
		const cliReleased: string[] = [];
		let claimReleases = 0;
		const halted = await haltAgenda({
			dataDir: r2.dataDir,
			ref: tree.root,
			mode: "stop",
			force: true,
			graceMs: 500,
			contract: {
				loadGraph: async () => tree,
				readClaim: async () => null,
				releaseClaim: async () => {
					claimReleases += 1;
					return { kind: "none" };
				},
				openHeldTransitPrs: async () => [ref(30)],
				releaseTransitTransaction: async (prs) => {
					cliReleased.push(...prs.map(refKey));
				},
			},
		});
		expect(halted.kind).toBe("stopped");
		expect(cliReleased).toEqual(["acme/app#30"]);
		expect(claimReleases).toBe(1);
		const after = await loadAgendaState(r2.dataDir, agendaIdForRef(tree.root));
		expect(after.ok && after.value?.status).toBe("stopped");
	}, 60_000);

	test("a root claimed by someone else gets no seat, and stop leaves the holder's merge-queue locks and claim alone", async () => {
		const r = rig("claimed-elsewhere", "submit");
		const tree = treeGraph([child(2)], null);
		const claim = {
			root: tree.root,
			id: P1,
			holder: { kind: "agent", host: "h", harness: "omp", session: "other-session" },
			claimedAt: "2026-12-01T00:00:00Z",
		} as const;
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "还没有 PR" }),
			acquireClaim: async () => ({ kind: "held", claim }),
			readClaim: async () => claim,
			releaseClaim: async () => ({ kind: "held", claim }),
			openHeldTransitPrs: async () => [ref(30)],
		});
		const result = await run(r, tree.root, port, r.seatHost(), (ev) => {
			if (ev.kind === "claim_held") process.emit("SIGUSR1");
		});
		expect(result.state.status).toBe("paused");
		expect(result.events.find((e) => e.kind === "claim_held")?.detail).toContain("other-session");
		expect(result.events.some((e) => e.kind === "seat_launched" || e.kind.startsWith("transit_locks"))).toBe(false);

		await haltAgenda({ dataDir: r.dataDir, ref: tree.root, mode: "stop", force: true, graceMs: 500, contract: port });
		const events = await readAgendaEvents(r.dataDir, agendaIdForRef(tree.root));
		expect(events.some((e) => e.kind.startsWith("transit_locks") || e.kind === "claim_released")).toBe(false);
	}, 60_000);

	test("seatContext omits duplicated body and spec body/comments for deliver, review, acceptance, and conflict_fix while keeping live fields and preserving ci_fix body", async () => {
		const r = rig("seat-context-dedup", "submit");
		const transit = "tree/acme-app-1";
		const transitSha = r.pushBranch(transit, "transit.txt");
		const prBranch = "tally/acme-app-2";
		const prSha = r.pushBranch(prBranch, "pr.txt");
		git(r.remote, "update-ref", "refs/pull/22/head", prSha);
		const wsDir = join(r.dir, "ws");
		mkdirSync(wsDir, { recursive: true });

		const rootBodyText = "## 原始意图\n树根完整正文用于 ci_fix 与 conflict_fix 验证";
		const childBodyText = "## 预期结果\n- 结果 1 [新]：交付与审查正文去重";
		const accBodyText = "## 预期结果\n- 结果 1 [新]：验收正文去重";
		const c2 = child(2, {
			body: childBodyText,
			comments: [
				{
					id: 201,
					author: "alice",
					body: "child comment text",
					createdAt: "2026-12-01T00:00:00Z",
					url: "https://github.com/acme/app/issues/2#issuecomment-201",
				},
			],
		});
		const acc = child(3, {
			kind: "integration",
			composed: [c2.ref],
			body: accBodyText,
		});
		const tree: TallyGraph = {
			...treeGraph([c2], acc),
			rootBody: rootBodyText,
		};

		const seatContexts: Record<string, Readonly<Record<string, unknown>>> = {};
		let deliverDone = false;
		let verdictDone = false;
		let landed = false;
		let transitPhase: "ci" | "conflict" | "acceptance" | "done" = "ci";

		const port = contract({
			loadGraph: async () => tree,
			materializeIssue: async (input): Promise<MaterializedIssueContext> => {
				const sceneDir = join(input.outDir, "scene");
				const attFile = join(input.outDir, "attachments", "001-shot.png");
				const intentFile = join(input.outDir, "intent.md");
				const refFile = join(input.outDir, "refs", "ref-1.md");
				return {
					dir: input.outDir,
					rewrittenBody: `${input.issue.body}\n[rewritten]`,
					scene: {
						url: `https://silo.example.invalid/${"b".repeat(64)}.tar.gz`,
						sha256: "b".repeat(64),
						from: "acme/app#1",
						outcome: {
							kind: "extracted",
							dir: sceneDir,
							drift: { same: 1, changed: 0, deleted: 0, unchecked: 0, reference: 0 },
							changed: [],
						},
					},
					attachments: [{ url: "https://github.com/user-attachments/assets/shot.png", file: attFile, error: null }],
					contractRefs: [{ ref: "acme/app#1 决策 1 §1", file: refFile, error: null }],
					intent: { from: "acme/app#1", file: intentFile },
					sessions: [{ harness: "omp", id: "sess-1", from: "acme/app#1", log: "/tmp/s.jsonl" }],
					notes: [],
					warnings: [],
					lines: [`原始意图：${intentFile}`],
				};
			},
			assessItem: async (): Promise<ItemAssessment> => {
				if (landed) return merged(r);
				if (!deliverDone) {
					if (r.entries().some((e) => e.role === "deliver")) {
						deliverDone = true;
					} else {
						return { kind: "needs_implementation", pr: null, reason: "还没有 PR" };
					}
				}
				const pr = prSnap(22, prSha, { headRefName: prBranch, baseRefName: transit });
				if (!verdictDone) {
					return { kind: "needs_review", pr, review: { kind: "missing", reason: "no review" }, mode: "full" };
				}
				return { kind: "ready_to_land", pr };
			},
			postVerdict: async () => {
				verdictDone = true;
				return { header: "Gate", url: "https://github.com/acme/app/pull/22#issuecomment-1", patchId: P1, patchIdU0: P1 };
			},
			landPr: async () => {
				landed = true;
				return { kind: "merged", head: prSha, rebased: false, patchId: P1 };
			},
			assessTransit: async (): Promise<TransitAssessment> => {
				if (!landed) return { kind: "waiting_items", unmerged: [c2.key] };
				if (transitPhase === "ci") {
					if (r.entries().some((e) => e.role === "ci_fix")) {
						transitPhase = "conflict";
					} else {
						return { kind: "ci_failed", head: `acme/app@${transitSha}`, failedChecks: ["test"], prs: [ref(30)] };
					}
				}
				if (transitPhase === "conflict") {
					if (r.entries().some((e) => e.role === "conflict_fix")) {
						transitPhase = "acceptance";
					} else {
						return {
							kind: "needs_conflict_resolution",
							head: `acme/app@${transitSha}`,
							conflicts: [
								{
									pr: ref(30),
									repo,
									baseBranch: "main",
									headRefName: transit,
									headRefOid: transitSha,
									detail: "Conflicting files: README.md",
								},
							],
						};
					}
				}
				if (transitPhase === "acceptance") {
					if (r.entries().some((e) => e.role === "acceptance")) {
						transitPhase = "done";
					} else {
						return {
							kind: "needs_evidence",
							target: acc.ref,
							reasons: ["结果 1 缺少证据"],
							nextActions: [],
							check: check(false),
						};
					}
				}
				return { kind: "closed" };
			},
		});

		const baseHost = r.seatHost();
		const spyHost: SeatHost = {
			...baseHost,
			launch(req, onDone) {
				return baseHost.launch(
					{
						...req,
						brief: async (wt, comps) => {
							const rendered = await req.brief(wt, comps);
							seatContexts[req.role] = JSON.parse(await req.seatContext()) as Readonly<Record<string, unknown>>;
							return rendered;
						},
					},
					onDone,
				);
			},
		};

		const res = await runAgendaDaemon({
			rootRef: tree.root,
			dataDir: r.dataDir,
			policy,
			contract: port,
			seatHost: spyHost,
			launch: { configPath: null, harness: null, promptsDir: null, workspace: wsDir, repos: {}, env: {} },
			log: () => {},
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.state.status).toBe("completed");

		for (const role of ["deliver", "review", "acceptance", "conflict_fix"] as const) {
			const ctx = seatContexts[role];
			expect(ctx).toBeDefined();
			expect("body" in ctx!).toBe(false);
			expect(ctx?.role).toBe(role);
			expect(ctx?.workspace).toBe(wsDir);
			expect(ctx?.stage).toBeDefined();
		}

		for (const role of ["deliver", "review"] as const) {
			const ctx = seatContexts[role]!;
			const specObj = ctx.spec as Readonly<Record<string, unknown>>;
			expect(specObj).toBeDefined();
			expect("body" in specObj).toBe(false);
			expect("comments" in specObj).toBe(false);
			expect(specObj.key).toBe(c2.key);
			expect(specObj.title).toBe(c2.title);
			expect(specObj.targetBase).toBe(transit);
			expect(typeof ctx.fetchedDir).toBe("string");
			expect(typeof ctx.sceneDir).toBe("string");
			expect(Array.isArray(ctx.attachments)).toBe(true);
			expect(Array.isArray(ctx.contractRefs)).toBe(true);
			expect(ctx.intent).toBeDefined();
			expect(Array.isArray(ctx.sessions)).toBe(true);
		}
		expect(seatContexts.deliver?.targetBase).toBe(transit);
		expect(seatContexts.deliver?.prKey).toBe("none");
		expect(seatContexts.deliver?.prUrl).toBe("none");
		expect(seatContexts.review?.prKey).toBe("acme/app#22");
		expect(seatContexts.review?.prUrl).toBe("https://github.com/acme/app/pull/22");

		const accCtx = seatContexts.acceptance!;
		expect(typeof accCtx.fetchedDir).toBe("string");
		expect(typeof accCtx.sceneDir).toBe("string");
		expect(Array.isArray(accCtx.attachments)).toBe(true);
		expect(Array.isArray(accCtx.contractRefs)).toBe(true);
		expect(accCtx.intent).toBeDefined();
		expect(Array.isArray(accCtx.sessions)).toBe(true);

		const conflictCtx = seatContexts.conflict_fix!;
		expect(conflictCtx.prKey).toBe("acme/app#30");
		expect(conflictCtx.prUrl).toBe("https://github.com/acme/app/pull/30");
		expect(conflictCtx.baseBranch).toBe("main");
		expect(conflictCtx.headRefName).toBe(transit);
		expect(r.entries().find((e) => e.role === "conflict_fix")?.brief).toContain(rootBodyText);

		const ciCtx = seatContexts.ci_fix;
		expect(ciCtx).toBeDefined();
		expect("body" in ciCtx!).toBe(true);
		expect(ciCtx?.body).toBe(rootBodyText);
		expect(ciCtx?.transitBranch).toBe(transit);
		expect(ciCtx?.workspace).toBe(wsDir);
		expect(ciCtx?.stage).toBeDefined();
	}, 60_000);

	test("replay_evidence binds a temporary read-only transit checkout from a non-git cwd, cleans up after success and error, and preserves fallback without worktrees", async () => {
		const transit = "tree/acme-app-1";
		const acc = child(4, { kind: "integration", composed: [ref(2)] });
		const tree = treeGraph([child(2)], acc);

		const rOk = rig("replay-checkout-ok", "submit");
		const transitShaOk = rOk.pushBranch(transit, "transit-ok.txt");
		const nonGitDir = join(rOk.dir, "non-git-cwd");
		mkdirSync(nonGitDir, { recursive: true });
		const prevCwd = process.cwd();

		const okObserved: { opts: ReplayOptions | undefined; checkout: string | null; head: string | null } = {
			opts: undefined,
			checkout: null,
			head: null,
		};
		let okCleanedBeforeNextAssess = false;
		let okReplayed = false;

		process.chdir(nonGitDir);
		try {
			expect(Bun.spawnSync(["git", "rev-parse", "--git-dir"], { cwd: process.cwd() }).exitCode).not.toBe(0);

			const portOk = contract({
				loadGraph: async () => tree,
				assessItem: async () => merged(rOk),
				assessTransit: async (): Promise<TransitAssessment> => {
					if (!okReplayed) {
						return { kind: "evidence_replayable", target: acc.ref, runnableCount: 1, manualCount: 0, check: check(false) };
					}
					okCleanedBeforeNextAssess =
						okObserved.checkout !== null && !existsSync(okObserved.checkout) && !existsSync(dirname(okObserved.checkout));
					return { kind: "closed" };
				},
				replayEvidence: async (target, opts) => {
					okObserved.opts = opts;
					okObserved.checkout = opts?.checkout ?? null;
					expect(okObserved.checkout).not.toBeNull();
					expect(existsSync(okObserved.checkout!)).toBe(true);
					okObserved.head = git(okObserved.checkout!, "rev-parse", "HEAD");
					okReplayed = true;
					return {
						targetRef: refKey(target),
						issueRef: refKey(target),
						replayed: [{ sourceRecordId: "rec-1", ok: true, exitCode: 0, command: "bun test" }],
						manual: [],
						unpushed: [],
						check: check(true),
					};
				},
			});

			const resOk = await runAgendaDaemon({
				rootRef: tree.root,
				dataDir: rOk.dataDir,
				policy,
				contract: portOk,
				seatHost: rOk.seatHost(),
				worktrees: rOk.worktrees,
				log: () => {},
			});
			expect(resOk.ok).toBe(true);
			if (!resOk.ok) return;
			expect(resOk.value.exitCode).toBe(0);
			expect(resOk.value.state.status).toBe("completed");
			expect(okObserved.opts?.staleOnly).toBe(true);
			expect(okObserved.checkout).not.toBeNull();
			expect(okObserved.checkout!.startsWith(join(rOk.dataDir, "worktrees", agendaIdForRef(tree.root), "replay-"))).toBe(true);
			expect(okObserved.head).toBe(transitShaOk);
			expect(okCleanedBeforeNextAssess).toBe(true);
			expect(existsSync(okObserved.checkout!)).toBe(false);
			expect(existsSync(dirname(okObserved.checkout!))).toBe(false);

			const rErr = rig("replay-checkout-throw", "submit");
			const transitShaErr = rErr.pushBranch(transit, "transit-err.txt");
			const errObserved: { checkout: string | null; head: string | null } = { checkout: null, head: null };
			let errCleanedBeforeNextAssess = false;
			let errAttempted = false;
			const errEvents: AgendaEvent[] = [];

			const portErr = contract({
				loadGraph: async () => tree,
				assessItem: async () => merged(rErr),
				assessTransit: async (): Promise<TransitAssessment> => {
					if (!errAttempted) {
						return { kind: "evidence_replayable", target: acc.ref, runnableCount: 1, manualCount: 0, check: check(false) };
					}
					errCleanedBeforeNextAssess =
						errObserved.checkout !== null && !existsSync(errObserved.checkout) && !existsSync(dirname(errObserved.checkout));
					return { kind: "closed" };
				},
				replayEvidence: async (_target, opts) => {
					errAttempted = true;
					errObserved.checkout = opts?.checkout ?? null;
					expect(errObserved.checkout).not.toBeNull();
					expect(existsSync(errObserved.checkout!)).toBe(true);
					errObserved.head = git(errObserved.checkout!, "rev-parse", "HEAD");
					throw new Error("replay exploded");
				},
			});

			const resErr = await runAgendaDaemon({
				rootRef: tree.root,
				dataDir: rErr.dataDir,
				policy,
				contract: portErr,
				seatHost: rErr.seatHost(),
				worktrees: rErr.worktrees,
				log: () => {},
				onEvent: (ev) => errEvents.push(ev),
			});
			expect(resErr.ok).toBe(true);
			if (!resErr.ok) return;
			expect(resErr.value.state.status).toBe("completed");
			expect(errObserved.head).toBe(transitShaErr);
			expect(errCleanedBeforeNextAssess).toBe(true);
			expect(existsSync(errObserved.checkout!)).toBe(false);
			expect(existsSync(dirname(errObserved.checkout!))).toBe(false);
			expect(errEvents.some((ev) => ev.kind === "replay_evidence_done" && ev.detail.includes("replay exploded"))).toBe(true);

			const rNoWt = rig("replay-no-worktrees", "submit");
			let noWtOpts: ReplayOptions | undefined;
			let noWtReplayed = false;
			const portNoWt = contract({
				loadGraph: async () => tree,
				assessItem: async () => merged(rNoWt),
				assessTransit: async (): Promise<TransitAssessment> =>
					noWtReplayed
						? { kind: "closed" }
						: { kind: "evidence_replayable", target: acc.ref, runnableCount: 1, manualCount: 0, check: check(false) },
				replayEvidence: async (target, opts) => {
					noWtOpts = opts;
					noWtReplayed = true;
					return {
						targetRef: refKey(target),
						issueRef: refKey(target),
						replayed: [{ sourceRecordId: "rec-2", ok: true, exitCode: 0, command: "bun test" }],
						manual: [],
						unpushed: [],
						check: check(true),
					};
				},
			});

			const resNoWt = await runAgendaDaemon({
				rootRef: tree.root,
				dataDir: rNoWt.dataDir,
				policy,
				contract: portNoWt,
				seatHost: rNoWt.seatHost(),
				log: () => {},
			});
			expect(resNoWt.ok).toBe(true);
			if (!resNoWt.ok) return;
			expect(resNoWt.value.exitCode).toBe(0);
			expect(resNoWt.value.state.status).toBe("completed");
			expect(noWtOpts).toEqual({
				staleOnly: true,
				timeoutSeconds: policy.seatToolTimeoutSeconds ?? policy.seatIdleTimeoutSeconds * 3,
				env: { TALLY_AGENDA_ROOT: "acme/app#1", TALLY_HELD_RESOURCES: "" },
			});
			expect("checkout" in (noWtOpts ?? {})).toBe(false);
			expect("checkouts" in (noWtOpts ?? {})).toBe(false);
		} finally {
			process.chdir(prevCwd);
		}
	}, 60_000);

	test("external Depends on still OPEN at root, item, or integration level parks in waiting_external_deps with exitCode 0 and zero lock acquisition", async () => {
		const extRepo = { owner: "acme", name: "upstream" };
		const extRoot: Ref = { repo: extRepo, number: 101 };
		const extItem: Ref = { repo: extRepo, number: 102 };
		const extInt: Ref = { repo: extRepo, number: 103 };

		const rRoot = rig("ext-dep-root-open", "submit");
		const rootTree: TallyGraph = { ...treeGraph([child(2)], null), rootDependsOn: [extRoot] };
		const rootStateCalls: string[] = [];
		let rootAssessItemCalls = 0;
		let rootAssessTransitCalls = 0;
		const rootReleased: string[] = [];
		await enqueuePoolEntry({ dataDir: rRoot.dataDir, reference: refKey(extRoot) });
		const rootRes = await run(
			rRoot,
			rootTree.root,
			contract({
				loadGraph: async () => rootTree,
				issueState: async (r) => {
					rootStateCalls.push(refKey(r));
					return "OPEN";
				},
				assessItem: async () => {
					rootAssessItemCalls += 1;
					return { kind: "closed" };
				},
				assessTransit: async () => {
					rootAssessTransitCalls += 1;
					return { kind: "closed" };
				},
				openHeldTransitPrs: async () => [ref(30)],
				releaseTransitTransaction: async (prs) => {
					rootReleased.push(...prs.map(refKey));
				},
			}),
		);
		expect(rootRes.exitCode).toBe(0);
		expect(rootRes.state.status).toBe("waiting_external_deps");
		expect(parkedOn(rootRes.state)).toEqual(["acme/upstream#101"]);
		expect(rootRes.state.transit.stage.kind).toBe("waiting_items");
		expect(rootRes.state.items["acme/app#2"]?.stage.kind).toBe("waiting_external_deps");
		expect(new Set(rootStateCalls)).toEqual(new Set(["acme/upstream#101"]));
		expect(rootAssessItemCalls).toBe(0);
		expect(rootAssessTransitCalls).toBe(0);
		expect(rootReleased).toEqual(["acme/app#30"]);
		const rootWaitEv = rootRes.events.find((e) => e.kind === "daemon_waiting_external_deps");
		expect(rootWaitEv?.data).toEqual({ waitingOn: ["acme/upstream#101"] });
		const rootPersisted = await loadAgendaState(rRoot.dataDir, agendaIdForRef(rootTree.root));
		expect(rootPersisted.ok && rootPersisted.value?.status).toBe("waiting_external_deps");
		expect(rootPersisted.ok && rootPersisted.value !== null && parkedOn(rootPersisted.value)).toEqual(["acme/upstream#101"]);

		const rItem = rig("ext-dep-item-open", "submit");
		const cBlocked = child(2, { dependsOn: [extItem] });
		const cFree = child(3);
		const itemTree = treeGraph([cBlocked, cFree], null);
		const itemStateCalls: string[] = [];
		const assessedItems: string[] = [];
		let itemAssessTransitCalls = 0;
		await enqueuePoolEntry({ dataDir: rItem.dataDir, reference: refKey(extItem) });
		const itemRes = await run(
			rItem,
			itemTree.root,
			contract({
				loadGraph: async () => itemTree,
				issueState: async (r) => {
					itemStateCalls.push(refKey(r));
					return "OPEN";
				},
				assessItem: async (n) => {
					assessedItems.push(n.key);
					return merged(rItem);
				},
				assessTransit: async () => {
					itemAssessTransitCalls += 1;
					return { kind: "closed" };
				},
			}),
		);
		expect(itemRes.exitCode).toBe(0);
		expect(itemRes.state.status).toBe("waiting_external_deps");
		expect(parkedOn(itemRes.state)).toEqual(["acme/upstream#102"]);
		expect(itemRes.state.items[cBlocked.key]?.stage.kind).toBe("waiting_external_deps");
		expect(itemRes.state.items[cFree.key]?.stage.kind).toBe("merged_to_transit");
		expect(assessedItems).toEqual([cFree.key]);
		expect(new Set(itemStateCalls)).toEqual(new Set(["acme/upstream#102"]));
		expect(itemAssessTransitCalls).toBe(0);
		expect(itemRes.events.some((e) => e.kind === "daemon_waiting_external_deps")).toBe(true);

		const rInt = rig("ext-dep-integration-open", "submit");
		const cDone = child(2);
		const accWithExt = child(4, { kind: "integration", composed: [cDone.ref], dependsOn: [extInt] });
		const intTree = treeGraph([cDone], accWithExt);
		const intStateCalls: string[] = [];
		let intAssessTransitCalls = 0;
		let beginLockCalls = 0;
		await enqueuePoolEntry({ dataDir: rInt.dataDir, reference: refKey(extInt) });
		const intRes = await run(
			rInt,
			intTree.root,
			contract({
				loadGraph: async () => intTree,
				issueState: async (r) => {
					intStateCalls.push(refKey(r));
					return "OPEN";
				},
				assessItem: async () => merged(rInt),
				assessTransit: async () => {
					intAssessTransitCalls += 1;
					return { kind: "needs_queue_begin", prs: [ref(30)] };
				},
				beginTransitTransaction: async () => {
					beginLockCalls += 1;
				},
			}),
		);
		expect(intRes.exitCode).toBe(0);
		expect(intRes.state.status).toBe("waiting_external_deps");
		expect(parkedOn(intRes.state)).toEqual(["acme/upstream#103"]);
		expect(intRes.state.items[cDone.key]?.stage.kind).toBe("merged_to_transit");
		expect(intRes.state.transit.stage.kind).toBe("waiting_external_deps");
		expect(new Set(intStateCalls)).toEqual(new Set(["acme/upstream#103"]));
		expect(intAssessTransitCalls).toBe(1);
		expect(beginLockCalls).toBe(0);
		const intWaitEv = intRes.events.find((e) => e.kind === "daemon_waiting_external_deps");
		expect(intWaitEv?.data).toEqual({ waitingOn: ["acme/upstream#103"] });
	}, 60_000);

	test("external Depends on already CLOSED proceeds normally without parking and queries each external ref at most once", async () => {
		const extRepo = { owner: "acme", name: "upstream" };
		const extA: Ref = { repo: extRepo, number: 201 };
		const extB: Ref = { repo: extRepo, number: 202 };
		const r = rig("ext-dep-closed", "submit");
		const c2 = child(2, { dependsOn: [extA] });
		const acc = child(4, { kind: "integration", composed: [c2.ref], dependsOn: [extA, extB] });
		const tree: TallyGraph = { ...treeGraph([c2], acc), rootDependsOn: [extA] };
		const stateCalls: string[] = [];
		const result = await run(
			r,
			tree.root,
			contract({
				loadGraph: async () => tree,
				issueState: async (depRef) => {
					stateCalls.push(refKey(depRef));
					return "CLOSED";
				},
				assessItem: async () => merged(r),
				assessTransit: closed,
			}),
		);
		expect(result.exitCode).toBe(0);
		expect(result.state.status).toBe("completed");
		expect(stateCalls).toEqual(["acme/upstream#201", "acme/upstream#202"]);
		expect(result.events.some((e) => e.kind === "daemon_waiting_external_deps")).toBe(false);
	}, 60_000);

	test("tally_wait_upstream rejects same-tree, newly-attached child, closed, and missing refs so seat continues, then parks on open external ref with lock release and exit 0", async () => {
		const r = rig("wait-upstream-tool", "submit");
		r.pushBranch("tree/acme-app-1", "transit.txt");
		const c2 = child(2);
		const acc = child(4, { kind: "integration", composed: [c2.ref] });
		const tree = treeGraph([c2], acc);
		const tracePath = join(r.dir, "wait-upstream-trace.json");
		const customOmp = join(r.dir, "omp-wait-upstream");
		writeFileSync(
			customOmp,
			`#!/usr/bin/env bun
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
const tracePath = ${JSON.stringify(tracePath)};
const trace: Array<Record<string, unknown>> = [];
const steps = [
	{ id: "tc-1", issues: ["acme/app#1"], reason: "root in tree" },
	{ id: "tc-2", issues: ["acme/app#2"], reason: "child in tree" },
	{ id: "tc-3", issues: ["acme/app#99"], reason: "newly attached child" },
	{ id: "tc-4", issues: ["acme/upstream#50"], reason: "closed upstream" },
	{ id: "tc-5", issues: ["acme/upstream#404"], reason: "missing upstream" },
	{ id: "tc-6", issues: ["acme/upstream#77"], reason: "open upstream bug" },
];
let stepIdx = 0;
let promptId = "";
let buf = "";
const dec = new TextDecoder();
const sendNext = () => {
	const step = steps[stepIdx++];
	if (step === undefined) return;
	write({
		type: "host_tool_call",
		id: step.id,
		toolCallId: step.id,
		toolName: "tally_wait_upstream",
		arguments: { issues: step.issues, reason: step.reason },
	});
};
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
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-wu", sessionFile: join(process.cwd(), "wu.jsonl") } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const br = msg.message.slice(4).trim();
			const wtBase = process.env.OMP_WORKTREE_DIR ?? "/tmp";
			mkdirSync(wtBase, { recursive: true });
			const target = join(wtBase, "wt-wu-" + process.pid);
			const res = Bun.spawnSync(["git", "-C", process.cwd(), "worktree", "add", "-b", br, "--quiet", target, "HEAD"]);
			if (res.exitCode !== 0) throw new Error(res.stderr.toString());
			const realWt = realpathSync(target);
			process.chdir(realWt);
			write({ type: "command_output", text: "Moved to worktree " + realWt + " on branch " + br + " (started)." });
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			sendNext();
		} else if (msg.type === "host_tool_result") {
			const text = msg.result?.content?.[0]?.text ?? "";
			trace.push({ id: msg.id, isError: Boolean(msg.isError), text });
			writeFileSync(tracePath, JSON.stringify(trace));
			if (msg.isError) sendNext();
		} else if (msg.type === "abort") {
			write({ id: msg.id, type: "response", command: "abort", success: true });
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true });
		}
	}
}
`,
		);
		chmodSync(customOmp, 0o755);

		const released: string[] = [];
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => ({
				kind: "needs_evidence",
				target: acc.ref,
				reasons: ["结果 1 缺少证据"],
				nextActions: [],
				check: check(false),
			}),
			getIssue: async (target) => {
				const k = refKey(target);
				if (k === "acme/app#99") return issueData(target, { parent: tree.root, state: "OPEN" });
				if (k === "acme/upstream#50") return issueData(target, { state: "CLOSED" });
				if (k === "acme/upstream#404") throw new Error("gh: HTTP 404 Not Found");
				if (k === "acme/upstream#77") return issueData(target, { state: "OPEN" });
				throw new Error(`unexpected getIssue ${k}`);
			},
			openHeldTransitPrs: async () => [ref(30)],
			releaseTransitTransaction: async (prs) => {
				released.push(...prs.map(refKey));
			},
		});

		await enqueuePoolEntry({ dataDir: r.dataDir, reference: "acme/upstream#77" });
		const result = await run(r, tree.root, port, r.seatHost(customOmp));
		expect(result.exitCode).toBe(0);
		expect(result.state.status).toBe("waiting_external_deps");
		expect(parkedOn(result.state)).toEqual(["acme/upstream#77"]);
		expect(result.state.transit.stage).toEqual({
			kind: "waiting_external_deps",
			waitingOn: ["acme/upstream#77"],
			reason: "从 evidence 开始等待前置 issue 关闭：acme/upstream#77；open upstream bug",
			step: "evidence",
		});
		expect(released).toEqual(["acme/app#30"]);
		const trace = JSON.parse(readFileSync(tracePath, "utf8")) as Array<{ id: string; isError: boolean; text: string }>;
		expect(trace.map((t) => ({ id: t.id, isError: t.isError }))).toEqual([
			{ id: "tc-1", isError: true },
			{ id: "tc-2", isError: true },
			{ id: "tc-3", isError: true },
			{ id: "tc-4", isError: true },
			{ id: "tc-5", isError: true },
			{ id: "tc-6", isError: false },
		]);
		expect(trace[0]?.text).toContain("belongs to the current tree");
		expect(trace[1]?.text).toContain("belongs to the current tree");
		expect(trace[2]?.text).toContain("belongs to the current tree");
		expect(trace[3]?.text).toContain("already CLOSED");
		expect(trace[4]?.text).toContain("HTTP 404");
		const kinds = result.events.map((e) => e.kind);
		const releasedIdx = kinds.indexOf("transit_locks_released");
		const waitingIdx = kinds.indexOf("daemon_waiting_external_deps");
		expect(releasedIdx).toBeGreaterThanOrEqual(0);
		expect(waitingIdx).toBeGreaterThan(releasedIdx);
		const persisted = await loadAgendaState(r.dataDir, agendaIdForRef(tree.root));
		expect(persisted.ok && persisted.value?.status).toBe("waiting_external_deps");
		expect(persisted.ok && persisted.value !== null && parkedOn(persisted.value)).toEqual(["acme/upstream#77"]);

		const rDeliver = rig("wait-upstream-deliver", "submit");
		const deliverTree = standaloneGraph(spec);
		const deliverPort = contract({
			loadGraph: async () => deliverTree,
			assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "还没有 PR" }),
			getIssue: async (target) => {
				const k = refKey(target);
				if (k === "acme/app#99") return issueData(target, { parent: deliverTree.root, state: "OPEN" });
				if (k === "acme/upstream#50") return issueData(target, { state: "CLOSED" });
				if (k === "acme/upstream#404") throw new Error("gh: HTTP 404 Not Found");
				if (k === "acme/upstream#77") return issueData(target, { state: "OPEN" });
				return issueData(target, { state: "CLOSED" });
			},
		});
		await enqueuePoolEntry({ dataDir: rDeliver.dataDir, reference: "acme/upstream#77" });
		const deliverRes = await run(rDeliver, deliverTree.root, deliverPort, rDeliver.seatHost(customOmp));
		expect(deliverRes.exitCode).toBe(0);
		expect(deliverRes.state.status).toBe("waiting_external_deps");
		expect(parkedOn(deliverRes.state)).toEqual(["acme/upstream#77"]);
		expect(deliverRes.state.items[spec.key]?.stage).toEqual({
			kind: "waiting_external_deps",
			waitingOn: ["acme/upstream#77"],
			reason: "从 implement 开始等待前置 issue 关闭：acme/upstream#77；open upstream bug",
			step: "implement",
		});
		expect(deliverRes.events.some((e) => e.kind === "daemon_waiting_external_deps")).toBe(true);
	}, 60_000);

	test("multi-repo replay_evidence prepares primary and companion transit checkouts, passes checkouts, timeoutSeconds, and env, and cleans up all worktrees", async () => {
		const transit = "tree/acme-app-1";
		const libRepo = { owner: "acme", name: "lib" };
		const r = rig("replay-multi-repo", "submit");
		const appTransitSha = r.pushBranch(transit, "app-transit.txt");

		const libRemote = join(r.dir, "lib-origin.git");
		const libSeed = join(r.dir, "lib-seed");
		const libPrimary = join(r.dir, "repos", "acme__lib");
		mkdirSync(libRemote, { recursive: true });
		mkdirSync(libSeed, { recursive: true });
		git(libRemote, "init", "--quiet", "--bare", "-b", "main");
		git(libSeed, "init", "--quiet", "-b", "main");
		writeFileSync(join(libSeed, "lib.txt"), "v1\n");
		git(libSeed, "add", "-A");
		git(libSeed, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "lib init");
		git(libSeed, "remote", "add", "origin", libRemote);
		git(libSeed, "push", "--quiet", "origin", "main");
		git(libSeed, "checkout", "--quiet", "-b", transit);
		writeFileSync(join(libSeed, "lib-transit.txt"), "lib-transit\n");
		git(libSeed, "add", "-A");
		git(libSeed, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "lib transit");
		git(libSeed, "push", "--quiet", "origin", transit);
		const libTransitSha = git(libSeed, "rev-parse", "HEAD");
		git(r.dir, "clone", "--quiet", libRemote, libPrimary);

		const acc = child(4, { kind: "integration", composed: [ref(2)] });
		const multiTree: TallyGraph = { ...treeGraph([child(2)], acc), repos: [repo, libRepo] };
		const observed: { opts?: ReplayOptions; heads: string[]; paths: string[] } = { heads: [], paths: [] };
		let cleanedBeforeNextAssess = false;
		let replayed = false;

		const customPolicy: ConductorPolicy = { ...policy, seatToolTimeoutSeconds: 900 };
		const port = contract({
			loadGraph: async () => multiTree,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => {
				if (!replayed) {
					return { kind: "evidence_replayable", target: acc.ref, runnableCount: 1, manualCount: 0, check: check(false) };
				}
				cleanedBeforeNextAssess =
					observed.paths.length === 2 && observed.paths.every((p) => !existsSync(p)) && !existsSync(dirname(observed.paths[0]!));
				return { kind: "closed" };
			},
			replayEvidence: async (target, opts) => {
				observed.opts = opts;
				observed.paths = [...(opts?.checkouts ?? [])];
				for (const p of observed.paths) {
					expect(existsSync(p)).toBe(true);
					observed.heads.push(git(p, "rev-parse", "HEAD"));
				}
				replayed = true;
				return {
					targetRef: refKey(target),
					issueRef: refKey(target),
					replayed: [{ sourceRecordId: "rec-multi", ok: true, exitCode: 0, command: "bun test" }],
					manual: [],
					unpushed: [],
					check: check(true),
				};
			},
		});

		const res = await runAgendaDaemon({
			rootRef: multiTree.root,
			dataDir: r.dataDir,
			policy: customPolicy,
			contract: port,
			seatHost: r.seatHost(),
			worktrees: r.worktrees,
			launch: { ...EMPTY_LAUNCH, env: { ACME_DESIGN_DIR: "/design/path", EXTRA_FLAG: "1" } },
			log: () => {},
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.exitCode).toBe(0);
		expect(res.value.state.status).toBe("completed");
		expect(observed.opts?.staleOnly).toBe(true);
		expect(observed.opts?.timeoutSeconds).toBe(900);
		expect(observed.opts?.env).toEqual({
			ACME_DESIGN_DIR: "/design/path",
			EXTRA_FLAG: "1",
			TALLY_AGENDA_ROOT: "acme/app#1",
			TALLY_HELD_RESOURCES: "",
		});
		expect(observed.paths).toHaveLength(2);
		expect(observed.opts?.checkout).toBe(observed.paths[0]);
		expect(observed.heads).toEqual([appTransitSha, libTransitSha]);
		expect(cleanedBeforeNextAssess).toBe(true);
		for (const p of observed.paths) {
			expect(existsSync(p)).toBe(false);
		}
	}, 60_000);

	test("an already-CLOSED root with lintErrors completes cleanly on startup and post-land_transit reload without opening a problem", async () => {
		const rStartup = rig("closed-root-startup-lint", "submit");
		const closedTree: TallyGraph = {
			...treeGraph(
				[child(2, { state: "CLOSED" }), child(5, { state: "CLOSED" })],
				child(4, { kind: "integration", state: "CLOSED", composed: [ref(2)] }),
			),
			rootState: "CLOSED",
			lintErrors: ["acme/app#4 组合对象缺少 acme/app#5"],
		};
		const startupPort = contract({
			loadGraph: async () => closedTree,
		});
		const startupRes = await run(rStartup, closedTree.root, startupPort);
		expect(startupRes.exitCode).toBe(0);
		expect(startupRes.state.status).toBe("completed");
		expect(startupRes.state.graphErrors).toEqual([]);
		expect(startupRes.state.transit.stage).toEqual({ kind: "done" });
		expect(startupRes.state.items["acme/app#2"]?.stage).toEqual({ kind: "done" });
		expect(startupRes.state.items["acme/app#5"]?.stage).toEqual({ kind: "done" });
		expect(startupRes.events.some((e) => e.kind === "problem_opened")).toBe(false);
		expect(startupRes.events.some((e) => e.kind === "daemon_completed")).toBe(true);

		const rPostLand = rig("closed-root-postland-lint", "submit");
		const openTree = treeGraph([child(2)], child(4, { kind: "integration", composed: [ref(2)] }));
		let landed = false;
		const postLandPort = contract({
			loadGraph: async () =>
				landed
					? {
							...treeGraph(
								[child(2, { state: "CLOSED" }), child(5, { state: "CLOSED" })],
								child(4, { kind: "integration", state: "CLOSED", composed: [ref(2)] }),
							),
							rootState: "CLOSED",
							lintErrors: ["acme/app#4 组合对象缺少 acme/app#5"],
						}
					: openTree,
			assessItem: async () => merged(rPostLand),
			assessTransit: async (): Promise<TransitAssessment> => {
				if (landed) throw new Error("assessTransit should not be needed after CLOSED root reload");
				return { kind: "ready_to_land", treePrs: [{ repo, pr: ref(30) }], repos: [repo] };
			},
			landTree: async () => {
				landed = true;
				return { kind: "merged", landedPrs: [ref(30)] };
			},
		});
		const postLandRes = await run(rPostLand, openTree.root, postLandPort);
		expect(postLandRes.exitCode).toBe(0);
		expect(postLandRes.state.status).toBe("completed");
		expect(postLandRes.state.graphErrors).toEqual([]);
		expect(postLandRes.state.transit.stage).toEqual({ kind: "done" });
		expect(postLandRes.state.items["acme/app#2"]?.stage).toEqual({ kind: "done" });
		expect(postLandRes.state.items["acme/app#5"]?.stage).toEqual({ kind: "done" });
		expect(postLandRes.events.some((e) => e.kind === "problem_opened")).toBe(false);
		expect(postLandRes.events.some((e) => e.kind === "daemon_completed")).toBe(true);
	}, 60_000);

	test("single-repo acme/e2e#6 regression: blocks cross-repo tally_file_issue, allows tally_file_upstream_issue with dedup/permission guidance/pool enqueue, and parks on wait_upstream and submit fallback with lock release", async () => {
		const writeScriptedOmp = (
			dir: string,
			fileName: string,
			steps: readonly { readonly id: string; readonly tool: string; readonly args: Readonly<Record<string, unknown>> }[],
		): { readonly bin: string; readonly tracePath: string } => {
			const tracePath = join(dir, `${fileName}-trace.json`);
			const bin = join(dir, fileName);
			writeFileSync(
				bin,
				`#!/usr/bin/env bun
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
const tracePath = ${JSON.stringify(tracePath)};
const steps = ${JSON.stringify(steps)};
const trace: Array<Record<string, unknown>> = [];
let stepIdx = 0;
let promptId = "";
let aborted = false;
let buf = "";
const dec = new TextDecoder();
const sendNext = () => {
	if (aborted) return;
	const step = steps[stepIdx++];
	if (step === undefined) {
		write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
		return;
	}
	write({
		type: "host_tool_call",
		id: step.id,
		toolCallId: step.id,
		toolName: step.tool,
		arguments: step.args,
	});
};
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
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-scripted", sessionFile: join(process.cwd(), "scripted.jsonl") } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const br = msg.message.slice(4).trim();
			const wtBase = process.env.OMP_WORKTREE_DIR ?? "/tmp";
			mkdirSync(wtBase, { recursive: true });
			const target = join(wtBase, "wt-sc-" + process.pid + "-" + Math.random().toString(36).slice(2, 6));
			const res = Bun.spawnSync(["git", "-C", process.cwd(), "worktree", "add", "-b", br, "--quiet", target, "HEAD"]);
			if (res.exitCode !== 0) throw new Error(res.stderr.toString());
			const realWt = realpathSync(target);
			process.chdir(realWt);
			write({ type: "command_output", text: "Moved to worktree " + realWt + " on branch " + br + " (started)." });
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			aborted = false;
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			sendNext();
		} else if (msg.type === "host_tool_result") {
			const text = msg.result?.content?.[0]?.text ?? "";
			trace.push({ id: msg.id, isError: Boolean(msg.isError), text });
			writeFileSync(tracePath, JSON.stringify(trace));
			sendNext();
		} else if (msg.type === "abort") {
			aborted = true;
			write({ id: msg.id, type: "response", command: "abort", success: true });
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true });
		}
	}
}
`,
			);
			chmodSync(bin, 0o755);
			return { bin, tracePath };
		};

		const otherRepo: Repo = { owner: "acme", name: "other" };
		const rDeliver = rig("e2e6-deliver-upstream", "submit");
		const deliverSpec = node(7, {
			body: "<!-- tally-conductor\nresources:\n  - testbed:acceptance\n-->\n",
		});
		const deliverGraph: TallyGraph = {
			...standaloneGraph(deliverSpec),
			rootBody: deliverSpec.body,
		};
		const deliverScript = writeScriptedOmp(rDeliver.dir, "omp-e2e6-deliver", [
			{ id: "tc-1", tool: "tally_file_issue", args: { repo: "acme/other", title: "Cross bug", body: "body" } },
			{ id: "tc-2", tool: "tally_file_issue", args: { title: "Body smuggle", body: "## 上下文\n\n- **Repo**: acme/other\n" } },
			{ id: "tc-3", tool: "tally_file_upstream_issue", args: { repo: "acme/app", title: "Same repo", body: "body", resources: [] } },
			{
				id: "tc-4",
				tool: "tally_file_upstream_issue",
				args: { repo: "third/readonly", title: "Readonly bug", body: "body", resources: [] },
			},
			{
				id: "tc-5",
				tool: "tally_file_upstream_issue",
				args: {
					repo: "acme/other",
					title: "Upstream 404 bug",
					body: '<!-- tally-conductor\nenv:\n  UPSTREAM_ONLY: "1"\n-->\nupstream body',
					resources: [],
				},
			},
			{
				id: "tc-6",
				tool: "tally_file_upstream_issue",
				args: { repo: "acme/other", title: "Upstream 404 bug", body: "duplicate body", resources: [] },
			},
			{
				id: "tc-7",
				tool: "tally_wait_upstream",
				args: { issues: ["acme/other#22"], reason: "waiting on upstream fix" },
			},
		]);

		let childCalls = 0;
		const standaloneCalls: {
			readonly repo: Repo;
			readonly title: string;
			readonly bug?: boolean;
			readonly forbidDependsOn?: ReadonlySet<string>;
		}[] = [];
		const deliverPort = contract({
			loadGraph: async () => deliverGraph,
			assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "还没有 PR" }),
			createChildIssue: async () => {
				childCalls += 1;
				throw new Error("createChildIssue must not be called for cross-repo attempts");
			},
			createStandaloneIssue: async (input) => {
				standaloneCalls.push({ repo: input.repo, title: input.title, bug: input.bug, forbidDependsOn: input.forbidDependsOn });
				if (repoKey(input.repo) === "third/readonly") {
					throw new Error("gh: HTTP 403 Resource not accessible by integration (ensureLabel)");
				}
				const createdRef: Ref = { repo: otherRepo, number: 22 };
				const createdIssue = issueData(createdRef, { title: input.title, body: input.body, parent: null });
				const createdNode = node(22, {
					ref: createdRef,
					key: "acme/other#22",
					title: input.title,
					codeRepo: otherRepo,
					parent: null,
					targetBase: "tree/acme-other-22",
					body: input.body,
				});
				return { issue: createdIssue, node: createdNode };
			},
			getIssue: async (target) => issueData(target, { state: "OPEN", parent: null }),
		});

		const deliverEvents: AgendaEvent[] = [];
		const deliverRun = await runAgendaDaemon({
			rootRef: deliverGraph.root,
			dataDir: rDeliver.dataDir,
			policy,
			contract: deliverPort,
			seatHost: rDeliver.seatHost(deliverScript.bin),
			launch: { ...EMPTY_LAUNCH, workspace: "/tmp/ws", env: { BASE_ENV: "yes" } },
			log: () => {},
			onEvent: (ev) => deliverEvents.push(ev),
		});
		expect(deliverRun.ok).toBe(true);
		if (!deliverRun.ok) throw new Error(deliverRun.error);
		expect(deliverRun.value.exitCode).toBe(0);
		expect(deliverRun.value.state.status).toBe("waiting_external_deps");
		expect(parkedOn(deliverRun.value.state)).toEqual(["acme/other#22"]);
		expect(deliverRun.value.state.items["acme/app#7"]?.stage).toEqual({
			kind: "waiting_external_deps",
			waitingOn: ["acme/other#22"],
			reason: "从 implement 开始等待前置 issue 关闭：acme/other#22；waiting on upstream fix",
			step: "implement",
		});
		expect(childCalls).toBe(0);
		expect(deliverGraph.repos).toEqual([repo]);
		expect(standaloneCalls).toHaveLength(2);
		expect(standaloneCalls[0]?.bug).toBe(true);
		expect(standaloneCalls[1]?.bug).toBe(true);
		expect(standaloneCalls[1]?.forbidDependsOn?.has("acme/app#7")).toBe(true);
		expect(deliverEvents.filter((e) => e.kind === "upstream_issue_filed")).toHaveLength(1);
		expect(deliverEvents.find((e) => e.kind === "upstream_issue_filed")?.detail).toBe("acme/other#22");

		const deliverTrace = JSON.parse(readFileSync(deliverScript.tracePath, "utf8")) as Array<{
			id: string;
			isError: boolean;
			text: string;
		}>;
		expect(deliverTrace.map((t) => ({ id: t.id, isError: t.isError }))).toEqual([
			{ id: "tc-1", isError: true },
			{ id: "tc-2", isError: true },
			{ id: "tc-3", isError: true },
			{ id: "tc-4", isError: true },
			{ id: "tc-5", isError: false },
			{ id: "tc-6", isError: false },
			{ id: "tc-7", isError: false },
		]);
		expect(deliverTrace[0]?.text).toContain("tally_file_upstream_issue");
		expect(deliverTrace[1]?.text).toContain("**Repo**");
		expect(deliverTrace[2]?.text).toContain("tally_file_issue");
		expect(deliverTrace[3]?.text).toContain("tally_escalate");
		expect(JSON.parse(deliverTrace[5]!.text)).toMatchObject({ issueKey: "acme/other#22", deduplicated: true });

		const deliverPool = await loadPoolState(rDeliver.dataDir);
		expect(deliverPool.ok).toBe(true);
		if (!deliverPool.ok) throw new Error(deliverPool.error);
		const upEntry = deliverPool.value.entries.find((e) => e.rootKey === "acme/other#22");
		const discEntry = deliverPool.value.entries.find((e) => e.rootKey === "acme/app#7");
		expect(upEntry).toBeDefined();
		expect(upEntry?.priority).toBe(true);
		expect(upEntry?.resources).toEqual([]);
		expect(upEntry?.launch.workspace).toBe("/tmp/ws");
		expect(upEntry?.launch.env).toEqual({ UPSTREAM_ONLY: "1" });
		expect(upEntry?.cliLaunch).toEqual(EMPTY_LAUNCH);
		expect(discEntry).toBeDefined();
		expect(discEntry?.resources).toEqual(["testbed:acceptance"]);

		const rAcc = rig("e2e6-acceptance-submit-fallback", "submit");
		rAcc.pushBranch(transitBranch, "transit.txt");
		const accGraph = standaloneGraph(spec);
		const accScript = writeScriptedOmp(rAcc.dir, "omp-e2e6-acc", [
			{ id: "ac-1", tool: "tally_file_issue", args: { repo: "acme/other", title: "Cross bug", body: "body" } },
			{
				id: "ac-2",
				tool: "tally_file_upstream_issue",
				args: { repo: "acme/other", title: "Backend 500", body: "standalone body", resources: [] },
			},
			{ id: "ac-3", tool: "tally_submit", args: { summary: "filed upstream and submitted without wait_upstream" } },
		]);
		let accChildCalls = 0;
		let accAssessTransitCalls = 0;
		const accReleased: string[] = [];
		const accPort = contract({
			loadGraph: async () => accGraph,
			assessItem: async () => merged(rAcc),
			assessTransit: async (): Promise<TransitAssessment> => {
				accAssessTransitCalls += 1;
				return {
					kind: "needs_evidence",
					target: spec.ref,
					reasons: ["结果 1 缺少证据"],
					nextActions: [],
					check: check(false),
				};
			},
			createChildIssue: async () => {
				accChildCalls += 1;
				throw new Error("createChildIssue must not be called");
			},
			createStandaloneIssue: async (input) => {
				const createdRef: Ref = { repo: otherRepo, number: 99 };
				return {
					issue: issueData(createdRef, { title: input.title, body: input.body, parent: null }),
					node: node(99, {
						ref: createdRef,
						key: "acme/other#99",
						title: input.title,
						codeRepo: otherRepo,
						parent: null,
						targetBase: "tree/acme-other-99",
						body: input.body,
					}),
				};
			},
			openHeldTransitPrs: async () => [ref(30)],
			releaseTransitTransaction: async (prs) => {
				accReleased.push(...prs.map(refKey));
			},
		});

		const accRes = await run(rAcc, accGraph.root, accPort, rAcc.seatHost(accScript.bin));
		expect(accRes.exitCode).toBe(0);
		expect(accRes.state.status).toBe("waiting_external_deps");
		expect(parkedOn(accRes.state)).toEqual(["acme/other#99"]);
		expect(accRes.state.transit.stage.kind).toBe("waiting_external_deps");
		expect(accChildCalls).toBe(0);
		expect(accAssessTransitCalls).toBe(1);
		expect(accReleased).toEqual(["acme/app#30"]);
		expect(accGraph.repos).toEqual([repo]);
		const accTrace = JSON.parse(readFileSync(accScript.tracePath, "utf8")) as Array<{ id: string; isError: boolean; text: string }>;
		expect(accTrace.map((t) => ({ id: t.id, isError: t.isError }))).toEqual([
			{ id: "ac-1", isError: true },
			{ id: "ac-2", isError: false },
			{ id: "ac-3", isError: false },
		]);
		const accPool = await loadPoolState(rAcc.dataDir);
		expect(accPool.ok).toBe(true);
		if (!accPool.ok) throw new Error(accPool.error);
		expect(accPool.value.entries.find((e) => e.rootKey === "acme/other#99")?.priority).toBe(true);
	}, 60_000);

	test("multi-repo planned tree enforces seat/planned repo boundaries across ci_fix, acceptance, and deliver seats", async () => {
		const libRepo: Repo = { owner: "acme", name: "lib" };
		const thirdRepo: Repo = { owner: "acme", name: "third" };
		const setupLibRepo = (r: Rig, branchName: string): void => {
			const libRemote = join(r.dir, "lib-origin.git");
			const libSeed = join(r.dir, "lib-seed");
			const libPrimary = join(r.dir, "repos", "acme__lib");
			mkdirSync(libRemote, { recursive: true });
			mkdirSync(libSeed, { recursive: true });
			git(libRemote, "init", "--quiet", "--bare", "-b", "main");
			git(libSeed, "init", "--quiet", "-b", "main");
			writeFileSync(join(libSeed, "lib.txt"), "lib\n");
			git(libSeed, "add", "-A");
			git(libSeed, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "init lib");
			git(libSeed, "remote", "add", "origin", libRemote);
			git(libSeed, "push", "--quiet", "origin", "main");
			git(libSeed, "checkout", "--quiet", "-b", branchName);
			writeFileSync(join(libSeed, "lib-transit.txt"), "transit\n");
			git(libSeed, "add", "-A");
			git(libSeed, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "transit lib");
			git(libSeed, "push", "--quiet", "origin", branchName);
			git(r.dir, "clone", "--quiet", libRemote, libPrimary);
		};
		const writeOmp = (
			dir: string,
			fileName: string,
			roleMarker: string,
			steps: readonly { readonly id: string; readonly tool: string; readonly args: Readonly<Record<string, unknown>> }[],
		): { readonly bin: string; readonly tracePath: string } => {
			const tracePath = join(dir, `${fileName}-trace.json`);
			const bin = join(dir, fileName);
			writeFileSync(
				bin,
				`#!/usr/bin/env bun
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
const tracePath = ${JSON.stringify(tracePath)};
const roleMarker = ${JSON.stringify(roleMarker)};
const configuredSteps = ${JSON.stringify(steps)};
let activeSteps = configuredSteps;
let recordTrace = false;
const trace: Array<Record<string, unknown>> = [];
let stepIdx = 0;
let promptId = "";
let aborted = false;
let buf = "";
const dec = new TextDecoder();
const sendNext = () => {
	if (aborted) return;
	const step = activeSteps[stepIdx++];
	if (step === undefined) {
		write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
		return;
	}
	write({ type: "host_tool_call", id: step.id, toolCallId: step.id, toolName: step.tool, arguments: step.args });
};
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
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-mt", sessionFile: join(process.cwd(), "mt.jsonl") } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const br = msg.message.slice(4).trim();
			const wtBase = process.env.OMP_WORKTREE_DIR ?? "/tmp";
			mkdirSync(wtBase, { recursive: true });
			const target = join(wtBase, "wt-mt-" + process.pid + "-" + Math.random().toString(36).slice(2, 6));
			const res = Bun.spawnSync(["git", "-C", process.cwd(), "worktree", "add", "-b", br, "--quiet", target, "HEAD"]);
			if (res.exitCode !== 0) throw new Error(res.stderr.toString());
			const realWt = realpathSync(target);
			process.chdir(realWt);
			write({ type: "command_output", text: "Moved to worktree " + realWt + " on branch " + br + " (started)." });
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			aborted = false;
			stepIdx = 0;
			recordTrace = typeof msg.message === "string" && msg.message.includes(roleMarker);
			activeSteps = recordTrace ? configuredSteps : [{ id: "aux-1", tool: "tally_submit", args: { summary: "aux child done" } }];
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			sendNext();
		} else if (msg.type === "host_tool_result") {
			if (recordTrace) {
				const text = msg.result?.content?.[0]?.text ?? "";
				trace.push({ id: msg.id, isError: Boolean(msg.isError), text });
				writeFileSync(tracePath, JSON.stringify(trace));
			}
			sendNext();
		} else if (msg.type === "abort") {
			aborted = true;
			write({ id: msg.id, type: "response", command: "abort", success: true });
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true });
		}
	}
}
`,
			);
			chmodSync(bin, 0o755);
			return { bin, tracePath };
		};

		const cApp = child(2);
		const cLib = child(3, { ref: { repo: libRepo, number: 3 }, key: "acme/lib#3", codeRepo: libRepo });
		const acc = child(4, { kind: "integration", composed: [cApp.ref, cLib.ref] });
		const multiTree = treeGraph([cApp, cLib], acc);
		expect(multiTree.plannedRepos).toEqual([repo, libRepo]);

		const rCi = rig("multi-tree-cifix-boundary", "submit");
		rCi.pushBranch("tree/acme-app-1", "app-transit.txt");
		setupLibRepo(rCi, "tree/acme-app-1");
		const ciScript = writeOmp(rCi.dir, "omp-multi-ci", "CI Fix Seat", [
			{ id: "ci-1", tool: "tally_file_issue", args: { repo: "acme/lib", title: "Planned lib fix", body: "body" } },
			{ id: "ci-2", tool: "tally_file_issue", args: { repo: "acme/third", title: "Third repo child", body: "body" } },
			{
				id: "ci-3",
				tool: "tally_file_upstream_issue",
				args: { repo: "acme/lib", title: "Planned lib upstream", body: "body", resources: [] },
			},
			{ id: "ci-4", tool: "tally_file_upstream_issue", args: { repo: "acme/third", title: "Third repo bug", body: "body", resources: [] } },
			{ id: "ci-5", tool: "tally_wait_upstream", args: { issues: ["acme/third#55"], reason: "waiting on 3rd repo" } },
		]);
		const ciChildRepos: string[] = [];
		const ciPort = contract({
			loadGraph: async () => multiTree,
			assessItem: async () => merged(rCi),
			assessTransit: async (): Promise<TransitAssessment> => ({
				kind: "ci_failed",
				head: rCi.mainSha,
				failedChecks: ["test"],
				prs: [ref(30)],
			}),
			createChildIssue: async (input) => {
				ciChildRepos.push(repoKey(input.repo));
				const createdRef: Ref = { repo: input.repo, number: 25 };
				const createdNode = child(25, {
					ref: createdRef,
					key: refKey(createdRef),
					codeRepo: input.repo,
					title: input.title,
				});
				return { issue: issueData(createdRef, { title: input.title, body: input.body, parent: input.parent }), node: createdNode };
			},
			createStandaloneIssue: async (input) => {
				const createdRef: Ref = { repo: thirdRepo, number: 55 };
				return {
					issue: issueData(createdRef, { title: input.title, body: input.body, parent: null }),
					node: node(55, {
						ref: createdRef,
						key: "acme/third#55",
						codeRepo: thirdRepo,
						parent: null,
						targetBase: "tree/acme-third-55",
					}),
				};
			},
			getIssue: async (target) => issueData(target, { state: "OPEN", parent: null }),
		});
		const ciRes = await run(rCi, multiTree.root, ciPort, rCi.seatHost(ciScript.bin));
		expect(ciRes.exitCode).toBe(0);
		expect(ciRes.state.status).toBe("waiting_external_deps");
		expect(parkedOn(ciRes.state)).toEqual(["acme/third#55"]);
		expect(ciChildRepos).toEqual(["acme/lib"]);
		const ciTrace = JSON.parse(readFileSync(ciScript.tracePath, "utf8")) as Array<{ id: string; isError: boolean; text: string }>;
		expect(ciTrace.map((t) => ({ id: t.id, isError: t.isError }))).toEqual([
			{ id: "ci-1", isError: false },
			{ id: "ci-2", isError: true },
			{ id: "ci-3", isError: true },
			{ id: "ci-4", isError: false },
			{ id: "ci-5", isError: false },
		]);

		const rAcc = rig("multi-tree-acc-boundary", "submit");
		rAcc.pushBranch("tree/acme-app-1", "app-transit.txt");
		setupLibRepo(rAcc, "tree/acme-app-1");
		const accScript = writeOmp(rAcc.dir, "omp-multi-acc", "Acceptance Seat", [
			{ id: "ma-1", tool: "tally_file_issue", args: { repo: "acme/lib", title: "Planned lib acc fix", body: "body" } },
			{ id: "ma-2", tool: "tally_file_issue", args: { repo: "acme/third", title: "Third repo child", body: "body" } },
			{
				id: "ma-3",
				tool: "tally_file_upstream_issue",
				args: { repo: "acme/third", title: "Third repo acc bug", body: "body", resources: [] },
			},
			{ id: "ma-4", tool: "tally_wait_upstream", args: { issues: ["acme/third#56"], reason: "waiting on 3rd repo" } },
		]);
		const accChildRepos: string[] = [];
		const accPort = contract({
			loadGraph: async () => multiTree,
			assessItem: async () => merged(rAcc),
			assessTransit: async (): Promise<TransitAssessment> => ({
				kind: "needs_evidence",
				target: acc.ref,
				reasons: ["missing evidence"],
				nextActions: [],
				check: check(false),
			}),
			createChildIssue: async (input) => {
				accChildRepos.push(repoKey(input.repo));
				const createdRef: Ref = { repo: input.repo, number: 26 };
				const createdNode = child(26, { ref: createdRef, key: refKey(createdRef), codeRepo: input.repo, title: input.title });
				return { issue: issueData(createdRef, { title: input.title, body: input.body, parent: input.parent }), node: createdNode };
			},
			createStandaloneIssue: async (input) => {
				const createdRef: Ref = { repo: thirdRepo, number: 56 };
				return {
					issue: issueData(createdRef, { title: input.title, body: input.body, parent: null }),
					node: node(56, {
						ref: createdRef,
						key: "acme/third#56",
						codeRepo: thirdRepo,
						parent: null,
						targetBase: "tree/acme-third-56",
					}),
				};
			},
			getIssue: async (target) => issueData(target, { state: "OPEN", parent: null }),
		});
		const accRes = await run(rAcc, multiTree.root, accPort, rAcc.seatHost(accScript.bin));
		expect(accRes.exitCode).toBe(0);
		expect(accRes.state.status).toBe("waiting_external_deps");
		expect(accChildRepos).toEqual(["acme/lib"]);
		const accTrace = JSON.parse(readFileSync(accScript.tracePath, "utf8")) as Array<{ id: string; isError: boolean; text: string }>;
		expect(accTrace.map((t) => ({ id: t.id, isError: t.isError }))).toEqual([
			{ id: "ma-1", isError: false },
			{ id: "ma-2", isError: true },
			{ id: "ma-3", isError: false },
			{ id: "ma-4", isError: false },
		]);

		const rDel = rig("multi-tree-deliver-boundary", "submit");
		rDel.pushBranch("tree/acme-app-1", "app-transit.txt");
		setupLibRepo(rDel, "tree/acme-app-1");
		const delScript = writeOmp(rDel.dir, "omp-multi-del", "Deliver Seat", [
			{ id: "md-1", tool: "tally_file_issue", args: { repo: "acme/lib", title: "Other planned repo child", body: "body" } },
			{ id: "md-2", tool: "tally_file_issue", args: { repo: "acme/third", title: "Third repo child", body: "body" } },
			{
				id: "md-3",
				tool: "tally_file_upstream_issue",
				args: { repo: "acme/lib", title: "Other planned repo upstream", body: "body", resources: [] },
			},
			{
				id: "md-4",
				tool: "tally_file_upstream_issue",
				args: { repo: "acme/third", title: "Third repo deliver bug", body: "body", resources: [] },
			},
			{ id: "md-5", tool: "tally_wait_upstream", args: { issues: ["acme/third#57"], reason: "waiting on 3rd repo" } },
		]);
		let delChildCalls = 0;
		const delPort = contract({
			loadGraph: async () => multiTree,
			assessItem: async (n): Promise<ItemAssessment> =>
				n.key === cApp.key ? { kind: "needs_implementation", pr: null, reason: "还没有 PR" } : merged(rDel),
			createChildIssue: async () => {
				delChildCalls += 1;
				throw new Error("single-repo deliver must not file cross-repo child");
			},
			createStandaloneIssue: async (input) => {
				const createdRef: Ref = { repo: thirdRepo, number: 57 };
				return {
					issue: issueData(createdRef, { title: input.title, body: input.body, parent: null }),
					node: node(57, {
						ref: createdRef,
						key: "acme/third#57",
						codeRepo: thirdRepo,
						parent: null,
						targetBase: "tree/acme-third-57",
					}),
				};
			},
			getIssue: async (target) => issueData(target, { state: "OPEN", parent: null }),
		});
		const delRes = await run(rDel, multiTree.root, delPort, rDel.seatHost(delScript.bin));
		expect(delRes.exitCode).toBe(0);
		expect(delRes.state.status).toBe("waiting_external_deps");
		expect(parkedOn(delRes.state)).toEqual(["acme/third#57"]);
		expect(delChildCalls).toBe(0);
		const delTrace = JSON.parse(readFileSync(delScript.tracePath, "utf8")) as Array<{ id: string; isError: boolean; text: string }>;
		expect(delTrace.map((t) => ({ id: t.id, isError: t.isError }))).toEqual([
			{ id: "md-1", isError: true },
			{ id: "md-2", isError: true },
			{ id: "md-3", isError: true },
			{ id: "md-4", isError: false },
			{ id: "md-5", isError: false },
		]);
		expect(delTrace[0]?.text).toContain("tally_escalate");
		expect(delTrace[2]?.text).toContain("planned repositories");
	}, 60_000);

	test("standalone daemon restart releases a persisted wait once its upstream issues closed and resumes to completion", async () => {
		const rTransit = rig("restart-heal-transit", "submit");
		const gTransit = standaloneGraph(spec);
		const agendaId = agendaIdForRef(spec.ref);
		let seeded = initAgenda(agendaId, gTransit, 100);
		seeded = {
			...seeded,
			items: {
				...seeded.items,
				[spec.key]: {
					...seeded.items[spec.key]!,
					stage: { kind: "merged_to_transit", mergeCommit: rTransit.mainSha, prNumber: 20 },
				},
			},
		};
		seeded = parked(seeded, ["acme/other#22", "acme/other#23"], 200);
		await saveAgendaState(rTransit.dataDir, seeded);

		const closedUpstreams = new Set<string>(["acme/other#22"]);
		const queried1: string[] = [];
		let transitAssessed1 = 0;
		await enqueuePoolEntry({ dataDir: rTransit.dataDir, reference: "acme/other#23" });
		const restart1 = await run(
			rTransit,
			spec.ref,
			contract({
				loadGraph: async () => gTransit,
				issueState: async (depRef) => {
					const k = refKey(depRef);
					queried1.push(k);
					return closedUpstreams.has(k) ? "CLOSED" : "OPEN";
				},
				assessItem: async () => merged(rTransit),
				assessTransit: async () => {
					transitAssessed1 += 1;
					return { kind: "closed" };
				},
			}),
		);
		expect(restart1.exitCode).toBe(0);
		expect(restart1.state.status).toBe("waiting_external_deps");
		expect(new Set(queried1)).toEqual(new Set(["acme/other#22", "acme/other#23"]));
		expect(parkedOn(restart1.state)).toEqual(["acme/other#23"]);
		expect(restart1.state.transit.stage).toEqual({
			kind: "waiting_external_deps",
			waitingOn: ["acme/other#23"],
			reason: "从 implement 开始等待前置 issue 关闭：acme/other#23",
			step: "implement",
		});
		expect(transitAssessed1).toBe(0);

		closedUpstreams.add("acme/other#23");
		const queried2: string[] = [];
		let transitAssessed2 = 0;
		const restart2 = await run(
			rTransit,
			spec.ref,
			contract({
				loadGraph: async () => gTransit,
				issueState: async (depRef) => {
					const k = refKey(depRef);
					queried2.push(k);
					return closedUpstreams.has(k) ? "CLOSED" : "OPEN";
				},
				assessItem: async () => merged(rTransit),
				assessTransit: async () => {
					transitAssessed2 += 1;
					return { kind: "closed" };
				},
			}),
		);
		expect(restart2.exitCode).toBe(0);
		expect(restart2.state.status).toBe("completed");
		expect(new Set(queried2)).toEqual(new Set(["acme/other#22", "acme/other#23"]));
		expect(parkedOn(restart2.state)).toEqual([]);
		expect(transitAssessed2).toBe(1);

		const rItem = rig("restart-heal-item", "submit");
		const gItem = standaloneGraph(spec);
		const itemParked = parked(initAgenda(agendaIdForRef(spec.ref), gItem, 100), ["acme/other#30"], 200);
		await saveAgendaState(rItem.dataDir, itemParked);
		const itemQueried: string[] = [];
		const itemRes = await run(
			rItem,
			spec.ref,
			contract({
				loadGraph: async () => gItem,
				issueState: async (depRef) => {
					itemQueried.push(refKey(depRef));
					return "CLOSED";
				},
				assessItem: async () => merged(rItem),
				assessTransit: closed,
			}),
		);
		expect(itemRes.exitCode).toBe(0);
		expect(itemRes.state.status).toBe("completed");
		expect(itemQueried).toEqual(["acme/other#30"]);
		expect(parkedOn(itemRes.state)).toEqual([]);
	}, 60_000);

	test("tally_wait_upstream auto-promotes eligible open standalone managed issues to bug and enqueues with priority without inheriting discoverer resources", async () => {
		const r = rig("wait-upstream-promote-bug", "submit");
		const discovererSpec = node(7, {
			body: "<!-- tally-conductor\nresources:\n  - testbed:acceptance\n-->\n",
		});
		const discovererGraph: TallyGraph = {
			...standaloneGraph(discovererSpec),
			rootBody: discovererSpec.body,
		};

		await enqueuePoolEntry({
			dataDir: r.dataDir,
			reference: "acme/other#89",
			after: ["acme/pre#1"],
			priority: false,
		});

		const tracePath = join(r.dir, "promote-trace.json");
		const bin = join(r.dir, "omp-promote-upstream");
		writeFileSync(
			bin,
			`#!/usr/bin/env bun
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
const tracePath = ${JSON.stringify(tracePath)};
const trace: Array<Record<string, unknown>> = [];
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
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-prom", sessionFile: join(process.cwd(), "prom.jsonl") } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const br = msg.message.slice(4).trim();
			const wtBase = process.env.OMP_WORKTREE_DIR ?? "/tmp";
			mkdirSync(wtBase, { recursive: true });
			const target = join(wtBase, "wt-pr-" + process.pid + "-" + Math.random().toString(36).slice(2, 6));
			const res = Bun.spawnSync(["git", "-C", process.cwd(), "worktree", "add", "-b", br, "--quiet", target, "HEAD"]);
			if (res.exitCode !== 0) throw new Error(res.stderr.toString());
			const realWt = realpathSync(target);
			process.chdir(realWt);
			write({ type: "command_output", text: "Moved to worktree " + realWt + " on branch " + br + " (started)." });
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			write({
				type: "host_tool_call",
				id: "tc-wait",
				toolCallId: "tc-wait",
				toolName: "tally_wait_upstream",
				arguments: {
					issues: ["acme/other#88", "acme/other#89", "acme/tree#90", "acme/unmanaged#91"],
					reason: "waiting on existing open upstream issues",
				},
			});
		} else if (msg.type === "host_tool_result") {
			trace.push({ id: msg.id, isError: Boolean(msg.isError), text: msg.result?.content?.[0]?.text ?? "" });
			writeFileSync(tracePath, JSON.stringify(trace));
		} else if (msg.type === "abort") {
			write({ id: msg.id, type: "response", command: "abort", success: true });
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true });
		}
	}
}
`,
		);
		chmodSync(bin, 0o755);

		const promotedRefs: string[] = [];
		const standalone88Body = [
			"场景：工具行为",
			"Session：omp sess-88",
			"",
			"## 原始意图",
			"",
			"修复上游接口。",
			"",
			"## 现场",
			"",
			"1. 入口：`cli`",
			"   - 观察：返回 500",
			"   - 预期：返回 200",
			"",
			"## 目标与原因",
			"",
			"修复空指针。",
			"",
			"## 预期结果",
			"",
			"- 结果 1 [改] 返回 200",
			"",
			"## 上下文",
			"",
			"- **Repo**: acme/other",
			"",
			"## 影响范围",
			"",
			"- 证明面：cli",
			"",
			"## 测试形态",
			"",
			"- e2e",
			"",
			"## 依赖关系",
			"",
			"- Depends on: acme/core#12",
			"",
			"<!-- tally-conductor",
			"resources:",
			"  - other:acceptance",
			"env:",
			'  DEP_ONLY: "yes"',
			"-->",
		].join("\n");

		const standalone89Body = ["场景：工具行为", "Session：omp sess-89", "", "## 原始意图", "", "修复已有排队单。"].join("\n");

		const tree90Body = ["树形：跨仓特性", "Session：omp sess-90", "", "## 原始意图", "", "多仓树根。"].join("\n");

		const port = contract({
			loadGraph: async () => discovererGraph,
			assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "还没有 PR" }),
			getIssue: async (target) => {
				const k = refKey(target);
				if (k === "acme/other#88") {
					return issueData(target, { state: "OPEN", parent: null, labels: ["ghc"], body: standalone88Body });
				}
				if (k === "acme/other#89") {
					return issueData(target, { state: "OPEN", parent: null, labels: ["ghc"], body: standalone89Body });
				}
				if (k === "acme/tree#90") {
					return issueData(target, { state: "OPEN", parent: null, labels: ["ghc"], body: tree90Body });
				}
				if (k === "acme/unmanaged#91") {
					return issueData(target, { state: "OPEN", parent: null, labels: [], body: "plain issue" });
				}
				throw new Error(`unexpected getIssue ${k}`);
			},
			promoteStandaloneBug: async (target) => {
				promotedRefs.push(refKey(target));
				return true;
			},
		});

		const events: AgendaEvent[] = [];
		const res = await runAgendaDaemon({
			rootRef: discovererGraph.root,
			dataDir: r.dataDir,
			policy,
			contract: port,
			seatHost: r.seatHost(bin),
			launch: { ...EMPTY_LAUNCH, workspace: "/tmp/ws", env: { BASE_ENV: "yes" } },
			log: () => {},
			onEvent: (ev) => {
				events.push(ev);
				pauseAtProblem(ev);
			},
		});
		expect(res.ok).toBe(true);
		if (!res.ok) throw new Error(res.error);
		expect(res.value.exitCode).toBe(0);
		expect(events.filter((e) => e.kind === "lead_notice").map((e) => e.detail)).toEqual([expect.stringContaining("acme/unmanaged#91")]);
		expect(promotedRefs).toEqual(["acme/other#88", "acme/other#89"]);
		expect(
			events
				.filter((e) => e.kind === "upstream_issue_promoted")
				.map((e) => ({ detail: e.detail, promoted: e.data?.promoted, enqueued: e.data?.enqueued })),
		).toEqual([
			{ detail: "acme/other#88", promoted: true, enqueued: true },
			{ detail: "acme/other#89", promoted: true, enqueued: true },
			{ detail: "acme/tree#90", promoted: false, enqueued: true },
		]);

		const poolLoaded = await loadPoolState(r.dataDir);
		expect(poolLoaded.ok).toBe(true);
		if (!poolLoaded.ok) throw new Error(poolLoaded.error);
		const entry88 = poolLoaded.value.entries.find((e) => e.rootKey === "acme/other#88");
		const entry89 = poolLoaded.value.entries.find((e) => e.rootKey === "acme/other#89");
		const entry90 = poolLoaded.value.entries.find((e) => e.rootKey === "acme/tree#90");
		const entry91 = poolLoaded.value.entries.find((e) => e.rootKey === "acme/unmanaged#91");
		expect(entry88).toBeDefined();
		expect(entry88?.priority).toBe(true);
		expect(entry88?.after).toEqual(["acme/core#12"]);
		expect(entry88?.resources).toEqual(["other:acceptance"]);
		expect(entry88?.launch.workspace).toBe("/tmp/ws");
		expect(entry88?.launch.env).toEqual({ DEP_ONLY: "yes" });
		expect(entry88?.cliLaunch).toEqual(EMPTY_LAUNCH);
		expect(entry89).toBeDefined();
		expect(entry89?.priority).toBe(true);
		expect(entry89?.after).toEqual(["acme/pre#1"]);
		expect(entry89?.resources).toEqual([]);
		expect(entry90).toBeDefined();
		expect(entry90?.priority).toBe(true);
		expect(entry91).toBeUndefined();
	}, 60_000);

	test("tally_file_upstream_issue injects/merges resources into issue body and pool, honors repoResources and resources:[], and tally_wait_upstream unions resources monotonically", async () => {
		const writeScript = (
			dir: string,
			fileName: string,
			steps: readonly { readonly id: string; readonly tool: string; readonly args: Readonly<Record<string, unknown>> }[],
		): { readonly bin: string; readonly tracePath: string } => {
			const tracePath = join(dir, `${fileName}-trace.json`);
			const bin = join(dir, fileName);
			writeFileSync(
				bin,
				`#!/usr/bin/env bun
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
const tracePath = ${JSON.stringify(tracePath)};
const steps = ${JSON.stringify(steps)};
const trace: Array<Record<string, unknown>> = [];
let stepIdx = 0;
let promptId = "";
let aborted = false;
let buf = "";
const dec = new TextDecoder();
const sendNext = () => {
	if (aborted) return;
	const step = steps[stepIdx++];
	if (step === undefined) {
		write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
		return;
	}
	write({ type: "host_tool_call", id: step.id, toolCallId: step.id, toolName: step.tool, arguments: step.args });
};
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
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-res", sessionFile: join(process.cwd(), "res.jsonl") } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const br = msg.message.slice(4).trim();
			const wtBase = process.env.OMP_WORKTREE_DIR ?? "/tmp";
			mkdirSync(wtBase, { recursive: true });
			const target = join(wtBase, "wt-res-" + process.pid + "-" + Math.random().toString(36).slice(2, 6));
			const res = Bun.spawnSync(["git", "-C", process.cwd(), "worktree", "add", "-b", br, "--quiet", target, "HEAD"]);
			if (res.exitCode !== 0) throw new Error(res.stderr.toString());
			const realWt = realpathSync(target);
			process.chdir(realWt);
			write({ type: "command_output", text: "Moved to worktree " + realWt + " on branch " + br + " (started)." });
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			aborted = false;
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			sendNext();
		} else if (msg.type === "host_tool_result") {
			const text = msg.result?.content?.[0]?.text ?? "";
			trace.push({ id: msg.id, isError: Boolean(msg.isError), text, heldEnv: process.env.TALLY_HELD_RESOURCES ?? "" });
			writeFileSync(tracePath, JSON.stringify(trace));
			sendNext();
		} else if (msg.type === "abort") {
			aborted = true;
			write({ id: msg.id, type: "response", command: "abort", success: true });
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true });
		}
	}
}
`,
			);
			chmodSync(bin, 0o755);
			return { bin, tracePath };
		};

		const r = rig("upstream-resources-and-wait-union", "submit");
		const spec = node(7, { key: "acme/app#7", targetBase: "tree/acme-app-7" });
		const g = standaloneGraph(spec);
		const otherRepo: Repo = { owner: "acme", name: "other" };
		const localRepo: Repo = { owner: "acme", name: "local" };
		const deployRepo: Repo = { owner: "acme", name: "deploy" };

		await enqueuePoolEntry({
			dataDir: r.dataDir,
			reference: "acme/other#90",
			resources: ["existing:acceptance"],
			now: () => 50,
		});

		const script = writeScript(r.dir, "omp-up-res", [
			{ id: "s-0", tool: "tally_seat", args: {} },
			{
				id: "s-1",
				tool: "tally_file_upstream_issue",
				args: {
					repo: "acme/other",
					title: "Testbed bug plain",
					body: "## 原始意图\n\nNeeds testbed.",
					resources: ["testbed:acceptance"],
				},
			},
			{
				id: "s-2",
				tool: "tally_file_upstream_issue",
				args: {
					repo: "acme/other",
					title: "Testbed bug with meta",
					body: '## 原始意图\n\nHas env.\n\n<!-- tally-conductor\nenv:\n  FOO: "bar"\n-->',
					resources: ["testbed:acceptance"],
				},
			},
			{
				id: "s-3",
				tool: "tally_file_upstream_issue",
				args: {
					repo: "acme/local",
					title: "Pure local bug",
					body: "## 原始意图\n\nLocal only.",
					resources: [],
				},
			},
			{
				id: "s-4",
				tool: "tally_file_upstream_issue",
				args: {
					repo: "acme/deploy",
					title: "Deploy default resource bug",
					body: "## 原始意图\n\nDeploy bug.",
					resources: [],
				},
			},
			{
				id: "s-5",
				tool: "tally_wait_upstream",
				args: {
					issues: ["acme/other#90"],
					reason: "wait with monotonic resource union",
					resources: ["testbed:acceptance"],
				},
			},
		]);

		let nextNum = 30;
		const createdBodies = new Map<string, string>();
		const port = contract({
			loadGraph: async () => g,
			assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "no PR" }),
			createStandaloneIssue: async (input) => {
				const num = nextNum++;
				const createdRef: Ref = { repo: input.repo, number: num };
				const key = refKey(createdRef);
				createdBodies.set(key, input.body);
				return {
					issue: issueData(createdRef, { title: input.title, body: input.body, parent: null }),
					node: node(num, {
						ref: createdRef,
						key,
						title: input.title,
						codeRepo: input.repo,
						parent: null,
						targetBase: `tree/${input.repo.owner}-${input.repo.name}-${num}`,
						body: input.body,
					}),
				};
			},
			getIssue: async (target) => {
				if (refKey(target) === "acme/other#90") {
					return issueData(target, {
						state: "OPEN",
						parent: null,
						labels: [GHC_LABEL],
						body: "<!-- tally-conductor\nresources:\n  - meta-res:acceptance\n-->\nbody",
					});
				}
				return issueData(target, { state: "OPEN", parent: null, labels: [GHC_LABEL] });
			},
			promoteStandaloneBug: async () => true,
		});

		const res = await runAgendaDaemon({
			rootRef: g.root,
			dataDir: r.dataDir,
			policy,
			contract: port,
			seatHost: r.seatHost(script.bin),
			resources: ["testbed:acceptance"],
			repoResources: {
				[repoKey(deployRepo)]: ["testbed:acceptance"],
				[repoKey(otherRepo)]: ["repo-default:acceptance"],
			},
			log: () => {},
		});
		expect(res.ok).toBe(true);
		if (!res.ok) throw new Error(res.error);
		expect(res.value.exitCode).toBe(0);
		expect(res.value.state.status).toBe("waiting_external_deps");
		expect(res.value.state.resources).toEqual(["testbed:acceptance"]);
		expect(res.value.state.transit.upstreamIssuesFiled).toBe(4);

		const trace = JSON.parse(readFileSync(script.tracePath, "utf8")) as Array<{ id: string; isError: boolean; text: string }>;
		expect(trace.every((t) => !t.isError)).toBe(true);
		const seatCtx = JSON.parse(trace[0]!.text) as { resources: string[]; heldResources: string[] };
		expect(seatCtx.resources).toEqual(["testbed:acceptance"]);
		expect(seatCtx.heldResources).toEqual([]);

		const r1 = JSON.parse(trace[1]!.text) as { issueKey: string; resources: string[]; notice: string };
		expect(r1.resources).toEqual(["testbed:acceptance", "repo-default:acceptance"]);
		expect(r1.notice).toContain("tally_wait_upstream");
		const body1 = createdBodies.get(r1.issueKey) ?? "";
		const parsed1 = parseIssueConductorMeta(body1);
		expect(parsed1.ok && parsed1.value?.resources).toEqual(["testbed:acceptance", "repo-default:acceptance"]);

		const r2 = JSON.parse(trace[2]!.text) as { issueKey: string };
		const body2 = createdBodies.get(r2.issueKey) ?? "";
		const parsed2 = parseIssueConductorMeta(body2);
		expect(parsed2.ok && parsed2.value?.env).toEqual({ FOO: "bar" });
		expect(parsed2.ok && parsed2.value?.resources).toEqual(["testbed:acceptance", "repo-default:acceptance"]);

		const r3 = JSON.parse(trace[3]!.text) as { issueKey: string; resources: string[] };
		expect(r3.resources).toEqual([]);
		expect(createdBodies.get(r3.issueKey)).not.toContain("tally-conductor");

		const r4 = JSON.parse(trace[4]!.text) as { issueKey: string; resources: string[] };
		expect(r4.resources).toEqual(["testbed:acceptance"]);
		const parsed4 = parseIssueConductorMeta(createdBodies.get(r4.issueKey) ?? "");
		expect(parsed4.ok && parsed4.value?.resources).toEqual(["testbed:acceptance"]);

		const poolLoaded = await loadPoolState(r.dataDir);
		expect(poolLoaded.ok).toBe(true);
		if (!poolLoaded.ok) throw new Error(poolLoaded.error);
		expect(poolLoaded.value.entries.find((e) => e.rootKey === r1.issueKey)?.resources).toEqual([
			"testbed:acceptance",
			"repo-default:acceptance",
		]);
		expect(poolLoaded.value.entries.find((e) => e.rootKey === r3.issueKey)?.resources).toEqual([]);
		expect(poolLoaded.value.entries.find((e) => e.rootKey === r4.issueKey)?.resources).toEqual(["testbed:acceptance"]);
		expect(poolLoaded.value.entries.find((e) => e.rootKey === "acme/other#90")?.resources).toEqual([
			"existing:acceptance",
			"meta-res:acceptance",
			"repo-default:acceptance",
			"testbed:acceptance",
		]);
		expect(repoKey(localRepo)).toBe("acme/local");
	}, 60_000);

	test("synchronous 0ms lease pre-check intercepts collecting_evidence and replaying_evidence without spawning seats or replay, releases 2PL locks, and exits 0", async () => {
		const r = rig("sync-precheck-zero-race", "submit");
		const holderRef = ref(50);
		const holderId = agendaIdForRef(holderRef);
		const holderLock = await acquireAgendaLock(r.dataDir, holderId, refKey(holderRef));
		expect(holderLock.ok).toBe(true);
		if (!holderLock.ok) throw new Error("failed to acquire holder lock");
		try {
			const holderState = initPendingAgenda(holderId, refKey(holderRef), 100, EMPTY_LAUNCH, ["testbed:acceptance"]);
			await saveAgendaState(r.dataDir, {
				...holderState,
				transit: {
					...holderState.transit,
					stage: { kind: "collecting_evidence", target: refKey(holderRef), reasons: ["busy"], nextActions: [] },
					updatedAt: 100,
				},
			});
			await enqueuePoolEntry({ dataDir: r.dataDir, reference: refKey(holderRef), resources: ["testbed:acceptance"], now: () => 100 });

			const accSpec = node(51, { key: "acme/app#51", targetBase: "tree/acme-app-51" });
			const accGraph = standaloneGraph(accSpec);
			let seatLaunches = 0;
			const fakeSeatHost: SeatHost = {
				launch: async () => {
					seatLaunches += 1;
					throw new Error("seatHost.launch must never be called when resource pre-check defers");
				},
				reclaim: async () => ({ unpublished: [], failures: [] }),
				discardAgenda: async () => ({ unpublished: [], failures: [] }),
				cancelAll: async () => {},
				dispose: async () => {},
			};
			const releasedAcc: string[] = [];
			const eventsAcc: AgendaEvent[] = [];
			const accPort = contract({
				loadGraph: async () => accGraph,
				assessItem: async () => merged(r),
				assessTransit: async (): Promise<TransitAssessment> => ({
					kind: "needs_evidence",
					target: accSpec.ref,
					reasons: ["need evidence"],
					nextActions: [],
					check: check(false),
				}),
				openHeldTransitPrs: async () => [ref(510)],
				releaseTransitTransaction: async (prs) => {
					releasedAcc.push(...prs.map(refKey));
				},
			});

			const accRun = await runAgendaDaemon({
				rootRef: accGraph.root,
				dataDir: r.dataDir,
				policy,
				contract: accPort,
				seatHost: fakeSeatHost,
				resources: ["testbed:acceptance"],
				log: () => {},
				onEvent: (ev) => eventsAcc.push(ev),
			});
			expect(accRun.ok).toBe(true);
			if (!accRun.ok) throw new Error(accRun.error);
			expect(accRun.value.exitCode).toBe(0);
			expect(accRun.value.state.status).toBe("paused");
			expect(accRun.value.state.transit.resourceHeldSince).toBeNull();
			expect(seatLaunches).toBe(0);
			expect(releasedAcc).toEqual(["acme/app#510"]);
			expect(eventsAcc.some((e) => e.kind === "resource_deferred" && e.data?.holder === "acme/app#50")).toBe(true);

			const poolAfterAcc = await loadPoolState(r.dataDir);
			expect(poolAfterAcc.ok).toBe(true);
			if (!poolAfterAcc.ok) throw new Error(poolAfterAcc.error);
			const entry51 = poolAfterAcc.value.entries.find((e) => e.rootKey === "acme/app#51");
			expect(entry51?.status).toBe("paused_for_resource");
			expect(entry51?.pausedForResource).toBe("testbed:acceptance");
			expect(entry51?.lastReason).toContain("acme/app#50");

			const repSpec = node(52, { key: "acme/app#52", targetBase: "tree/acme-app-52" });
			const repGraph = standaloneGraph(repSpec);
			let replayCalls = 0;
			const releasedRep: string[] = [];
			const repPort = contract({
				loadGraph: async () => repGraph,
				assessItem: async () => merged(r),
				assessTransit: async (): Promise<TransitAssessment> => ({
					kind: "evidence_replayable",
					target: repSpec.ref,
					runnableCount: 1,
					manualCount: 0,
					check: check(false),
				}),
				replayEvidence: async () => {
					replayCalls += 1;
					throw new Error("replayEvidence must never run when resource pre-check defers");
				},
				openHeldTransitPrs: async () => [ref(520)],
				releaseTransitTransaction: async (prs) => {
					releasedRep.push(...prs.map(refKey));
				},
			});

			const repRun = await runAgendaDaemon({
				rootRef: repGraph.root,
				dataDir: r.dataDir,
				policy,
				contract: repPort,
				seatHost: fakeSeatHost,
				resources: ["testbed:acceptance"],
				log: () => {},
			});
			expect(repRun.ok).toBe(true);
			if (!repRun.ok) throw new Error(repRun.error);
			expect(repRun.value.exitCode).toBe(0);
			expect(repRun.value.state.status).toBe("paused");
			expect(replayCalls).toBe(0);
			expect(releasedRep).toEqual(["acme/app#520"]);
			const poolAfterRep = await loadPoolState(r.dataDir);
			expect(poolAfterRep.ok && poolAfterRep.value.entries.find((e) => e.rootKey === "acme/app#52")?.status).toBe("paused_for_resource");
		} finally {
			await holderLock.value.release();
		}
	}, 60_000);

	test("tally_acquire_resource grants free resource mid-seat and gracefully parks with 2PL lock release when contended", async () => {
		const writeAcquireOmp = (
			dir: string,
			fileName: string,
			steps: readonly { readonly id: string; readonly tool: string; readonly args: Readonly<Record<string, unknown>> }[],
		): { readonly bin: string; readonly tracePath: string } => {
			const tracePath = join(dir, `${fileName}-trace.json`);
			const bin = join(dir, fileName);
			writeFileSync(
				bin,
				`#!/usr/bin/env bun
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
const tracePath = ${JSON.stringify(tracePath)};
const steps = ${JSON.stringify(steps)};
const trace: Array<Record<string, unknown>> = [];
let stepIdx = 0;
let promptId = "";
let aborted = false;
let buf = "";
const dec = new TextDecoder();
const sendNext = () => {
	if (aborted) return;
	const step = steps[stepIdx++];
	if (step === undefined) {
		write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
		return;
	}
	write({ type: "host_tool_call", id: step.id, toolCallId: step.id, toolName: step.tool, arguments: step.args });
};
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
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-acq", sessionFile: join(process.cwd(), "acq.jsonl") } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const br = msg.message.slice(4).trim();
			const wtBase = process.env.OMP_WORKTREE_DIR ?? "/tmp";
			mkdirSync(wtBase, { recursive: true });
			const target = join(wtBase, "wt-acq-" + process.pid + "-" + Math.random().toString(36).slice(2, 6));
			const res = Bun.spawnSync(["git", "-C", process.cwd(), "worktree", "add", "-b", br, "--quiet", target, "HEAD"]);
			if (res.exitCode !== 0) throw new Error(res.stderr.toString());
			const realWt = realpathSync(target);
			process.chdir(realWt);
			write({ type: "command_output", text: "Moved to worktree " + realWt + " on branch " + br + " (started)." });
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			aborted = false;
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			sendNext();
		} else if (msg.type === "host_tool_result") {
			const text = msg.result?.content?.[0]?.text ?? "";
			trace.push({ id: msg.id, isError: Boolean(msg.isError), text, initialHeldEnv: process.env.TALLY_HELD_RESOURCES ?? "" });
			writeFileSync(tracePath, JSON.stringify(trace));
			sendNext();
		} else if (msg.type === "abort") {
			aborted = true;
			write({ id: msg.id, type: "response", command: "abort", success: true });
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true });
		}
	}
}
`,
			);
			chmodSync(bin, 0o755);
			return { bin, tracePath };
		};

		const rFree = rig("acquire-resource-free", "submit");
		rFree.pushBranch("tree/acme-app-61", "t.txt");
		const freeSpec = node(61, { key: "acme/app#61", targetBase: "tree/acme-app-61" });
		const freeGraph = standaloneGraph(freeSpec);
		const freeScript = writeAcquireOmp(rFree.dir, "omp-acq-free", [
			{ id: "f-1", tool: "tally_acquire_resource", args: { resources: ["testbed:acceptance"], reason: "need testbed" } },
			{ id: "f-2", tool: "tally_seat", args: {} },
			{ id: "f-3", tool: "tally_submit", args: { summary: "verified on testbed" } },
		]);
		let freeTransitChecks = 0;
		const freeEvents: AgendaEvent[] = [];
		const freePort = contract({
			loadGraph: async () => freeGraph,
			assessItem: async () => merged(rFree),
			assessTransit: async (): Promise<TransitAssessment> => {
				freeTransitChecks += 1;
				if (freeTransitChecks === 1) {
					return { kind: "needs_evidence", target: freeSpec.ref, reasons: ["need"], nextActions: [], check: check(false) };
				}
				return { kind: "closed" };
			},
		});
		const freeRes = await runAgendaDaemon({
			rootRef: freeGraph.root,
			dataDir: rFree.dataDir,
			policy,
			contract: freePort,
			seatHost: rFree.seatHost(freeScript.bin),
			log: () => {},
			onEvent: (ev) => freeEvents.push(ev),
		});
		expect(freeRes.ok).toBe(true);
		if (!freeRes.ok) throw new Error(freeRes.error);
		expect(freeRes.value.exitCode).toBe(0);
		expect(freeRes.value.state.status).toBe("completed");
		expect(freeRes.value.state.resources).toEqual(["testbed:acceptance"]);
		expect(freeEvents.some((e) => e.kind === "resource_acquired")).toBe(true);
		const freeTrace = JSON.parse(readFileSync(freeScript.tracePath, "utf8")) as Array<{
			id: string;
			isError: boolean;
			text: string;
			initialHeldEnv: string;
		}>;
		expect(freeTrace[0]?.initialHeldEnv).toBe("");
		expect(JSON.parse(freeTrace[0]!.text)).toMatchObject({ ok: true, status: "granted", heldResources: ["testbed"] });
		expect(JSON.parse(freeTrace[1]!.text)).toMatchObject({ resources: ["testbed:acceptance"], heldResources: ["testbed"] });

		const rBusy = rig("acquire-resource-busy", "submit");
		rBusy.pushBranch("tree/acme-app-62", "t.txt");
		const holderRef = ref(60);
		const holderId = agendaIdForRef(holderRef);
		const holderLock = await acquireAgendaLock(rBusy.dataDir, holderId, refKey(holderRef));
		expect(holderLock.ok).toBe(true);
		if (!holderLock.ok) throw new Error("failed to acquire holder lock");
		try {
			const holderState = initPendingAgenda(holderId, refKey(holderRef), 100, EMPTY_LAUNCH, ["testbed:acceptance"]);
			await saveAgendaState(rBusy.dataDir, {
				...holderState,
				transit: {
					...holderState.transit,
					stage: { kind: "collecting_evidence", target: refKey(holderRef), reasons: ["busy"], nextActions: [] },
					updatedAt: 100,
				},
			});
			await enqueuePoolEntry({ dataDir: rBusy.dataDir, reference: refKey(holderRef), resources: ["testbed:acceptance"], now: () => 100 });

			const busySpec = node(62, { key: "acme/app#62", targetBase: "tree/acme-app-62" });
			const busyGraph = standaloneGraph(busySpec);
			const busyScript = writeAcquireOmp(rBusy.dir, "omp-acq-busy", [
				{ id: "b-1", tool: "tally_acquire_resource", args: { resources: ["testbed:acceptance"], reason: "need testbed" } },
			]);
			const releasedBusy: string[] = [];
			const busyEvents: AgendaEvent[] = [];
			const busyPort = contract({
				loadGraph: async () => busyGraph,
				assessItem: async () => merged(rBusy),
				assessTransit: async (): Promise<TransitAssessment> => ({
					kind: "needs_evidence",
					target: busySpec.ref,
					reasons: ["need"],
					nextActions: [],
					check: check(false),
				}),
				openHeldTransitPrs: async () => [ref(620)],
				releaseTransitTransaction: async (prs) => {
					releasedBusy.push(...prs.map(refKey));
				},
			});

			const busyRes = await runAgendaDaemon({
				rootRef: busyGraph.root,
				dataDir: rBusy.dataDir,
				policy,
				contract: busyPort,
				seatHost: rBusy.seatHost(busyScript.bin),
				log: () => {},
				onEvent: (ev) => busyEvents.push(ev),
			});
			expect(busyRes.ok).toBe(true);
			if (!busyRes.ok) throw new Error(busyRes.error);
			expect(busyRes.value.exitCode).toBe(0);
			expect(busyRes.value.state.status).toBe("paused");
			expect(busyRes.value.state.resources).toEqual(["testbed:acceptance"]);
			expect(busyRes.value.state.transit.resourceHeldSince).toBeNull();
			expect(releasedBusy).toEqual(["acme/app#620"]);
			expect(busyEvents.some((e) => e.kind === "resource_deferred" && e.data?.holder === "acme/app#60")).toBe(true);
			const poolAfterBusy = await loadPoolState(rBusy.dataDir);
			expect(poolAfterBusy.ok && poolAfterBusy.value.entries.find((e) => e.rootKey === "acme/app#62")?.status).toBe("paused_for_resource");
		} finally {
			await holderLock.value.release();
		}
	}, 60_000);

	test("soft warnings (dynamic_findings_warning, repeated_repo_rework_warning, resource_hold_warning) and hard circuit breaker release 2PL locks, open a problem, and recover cleanly on retry", async () => {
		const writeAccFindingOmp = (dir: string, fileName: string, counterFile: string): string => {
			const bin = join(dir, fileName);
			writeFileSync(
				bin,
				`#!/usr/bin/env bun
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
const counterFile = ${JSON.stringify(counterFile)};
const nextCount = () => {
	const cur = existsSync(counterFile) ? Number(readFileSync(counterFile, "utf8").trim()) : 0;
	const n = cur + 1;
	writeFileSync(counterFile, String(n));
	return n;
};
let promptId = "";
let step = 0;
let round = 0;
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
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-cb", sessionFile: join(process.cwd(), "cb.jsonl") } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const br = msg.message.slice(4).trim();
			const wtBase = process.env.OMP_WORKTREE_DIR ?? "/tmp";
			mkdirSync(wtBase, { recursive: true });
			const target = join(wtBase, "wt-cb-" + process.pid + "-" + Math.random().toString(36).slice(2, 6));
			const res = Bun.spawnSync(["git", "-C", process.cwd(), "worktree", "add", "-b", br, "--quiet", target, "HEAD"]);
			if (res.exitCode !== 0) throw new Error(res.stderr.toString());
			const realWt = realpathSync(target);
			process.chdir(realWt);
			write({ type: "command_output", text: "Moved to worktree " + realWt + " on branch " + br + " (started)." });
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			step = 0;
			const isAcceptance = typeof msg.message === "string" && msg.message.includes("Acceptance");
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			if (!isAcceptance) {
				round = 99;
				write({
					type: "host_tool_call",
					id: "cb-deliver-submit",
					toolCallId: "cb-deliver-submit",
					toolName: "tally_submit",
					arguments: { summary: "delivered finding fix" },
				});
			} else {
				round = nextCount();
				if (round <= 2) {
					if (round === 2) await Bun.sleep(80);
					write({
						type: "host_tool_call",
						id: "cb-file-" + round,
						toolCallId: "cb-file-" + round,
						toolName: "tally_file_issue",
						arguments: { title: "Finding " + round, body: "finding body " + round },
					});
				} else {
					write({
						type: "host_tool_call",
						id: "cb-submit-" + round,
						toolCallId: "cb-submit-" + round,
						toolName: "tally_submit",
						arguments: { summary: "verified after retry" },
					});
				}
			}
		} else if (msg.type === "host_tool_result") {
			step += 1;
			if (round <= 2 && step === 1) {
				write({
					type: "host_tool_call",
					id: "cb-sub-" + round,
					toolCallId: "cb-sub-" + round,
					toolName: "tally_submit",
					arguments: { summary: "filed finding " + round },
				});
			} else {
				write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
			}
		} else if (msg.type === "abort") {
			write({ id: msg.id, type: "response", command: "abort", success: true });
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true });
		}
	}
}
`,
			);
			chmodSync(bin, 0o755);
			return bin;
		};

		const r = rig("warnings-and-circuit-breaker", "submit");
		r.pushBranch("tree/acme-app-70", "t.txt");
		const counterFile = join(r.dir, "acc-round.txt");
		const bin = writeAccFindingOmp(r.dir, "omp-cb", counterFile);
		const rootSpec = node(70, { key: "acme/app#70", targetBase: "tree/acme-app-70" });
		const bugGraph: TallyGraph = {
			...standaloneGraph(rootSpec),
			rootLabels: [GHC_LABEL, "bug"],
		};

		await enqueuePoolEntry({ dataDir: r.dataDir, reference: "acme/app#79", resources: ["testbed:acceptance"], now: () => 10 });
		const poolBefore = await loadPoolState(r.dataDir);
		if (!poolBefore.ok) throw new Error(poolBefore.error);
		await saveAgendaState(
			r.dataDir,
			pauseAgenda(initPendingAgenda(agendaIdForRef(ref(79)), "acme/app#79", 10, EMPTY_LAUNCH, ["testbed:acceptance"]), 10),
		);
		const waiterEntry = poolBefore.value.entries.find((e) => e.rootKey === "acme/app#79")!;
		await Bun.write(
			join(r.dataDir, "pool.json"),
			`${JSON.stringify({
				...poolBefore.value,
				entries: [
					{
						...waiterEntry,
						status: "paused_for_resource",
						pausedForResource: "testbed:acceptance",
						pausedForResourceAt: 20,
						lastReason: "paused for resource testbed:acceptance (held by acme/app#70)",
					},
				],
			})}\n`,
		);

		let clock = 1_000_000;
		const cbPolicy: ConductorPolicy = {
			...policy,
			warnResourceHoldSeconds: 1,
			maxBugAcceptanceCycles: 2,
			maxDynamicFindingsPerRepo: 2,
		};
		let nextChildNum = 71;
		let heldTransitLock = true;
		const releasedLocks: string[] = [];
		const events: AgendaEvent[] = [];
		let retryPhase = false;
		let retryAssessCount = 0;

		const port = contract({
			loadGraph: async () => bugGraph,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => {
				if (retryPhase) {
					retryAssessCount += 1;
					if (retryAssessCount === 1) {
						return { kind: "needs_evidence", target: rootSpec.ref, reasons: ["need"], nextActions: [], check: check(false) };
					}
					return { kind: "closed" };
				}
				return { kind: "needs_evidence", target: rootSpec.ref, reasons: ["need"], nextActions: [], check: check(false) };
			},
			createChildIssue: async (input) => {
				const num = nextChildNum++;
				const createdRef = ref(num);
				clock += 2_000;
				return {
					issue: issueData(createdRef, { title: input.title, body: input.body, parent: input.parent }),
					node: child(num, { ref: createdRef, key: refKey(createdRef), title: input.title, targetBase: "tree/acme-app-70" }),
				};
			},
			openHeldTransitPrs: async () => (heldTransitLock ? [ref(700)] : []),
			releaseTransitTransaction: async (prs) => {
				heldTransitLock = false;
				releasedLocks.push(...prs.map(refKey));
			},
		});

		const firstRun = await runAgendaDaemon({
			rootRef: bugGraph.root,
			dataDir: r.dataDir,
			policy: cbPolicy,
			contract: port,
			seatHost: r.seatHost(bin),
			resources: ["testbed:acceptance"],
			now: () => {
				clock += 100;
				return clock;
			},
			log: () => {},
			onEvent: (ev) => {
				events.push(ev);
				pauseAtProblem(ev);
			},
		});
		expect(firstRun.ok).toBe(true);
		if (!firstRun.ok) throw new Error(firstRun.error);
		expect(firstRun.value.exitCode).toBe(0);
		expect(firstRun.value.state.status).toBe("paused");
		expect(firstRun.value.state.transit.stage.kind).toBe("blocked");
		expect(firstRun.value.state.transit.acceptanceCycles).toBe(2);
		expect(firstRun.value.state.transit.dynamicFindings).toBe(2);
		expect(firstRun.value.state.transit.dynamicFindingsByRepo).toEqual({ "acme/app": 2 });
		expect(firstRun.value.state.transit.resourceHeldSince).toBeNull();
		expect(releasedLocks).toEqual(["acme/app#700"]);
		expect(events.some((e) => e.kind === "dynamic_findings_warning")).toBe(true);
		expect(events.some((e) => e.kind === "repeated_repo_rework_warning")).toBe(true);
		expect(events.some((e) => e.kind === "resource_hold_warning")).toBe(true);
		expect(events.some((e) => e.kind === "acceptance_circuit_broken")).toBe(true);

		const loadedBlocked = await loadAgendaState(r.dataDir, agendaIdForRef(bugGraph.root));
		expect(loadedBlocked.ok && loadedBlocked.value !== null).toBe(true);
		if (!loadedBlocked.ok || loadedBlocked.value === null) throw new Error("missing blocked state");
		await saveAgendaState(r.dataDir, retryAgenda(loadedBlocked.value, clock + 100));

		retryPhase = true;
		const secondRun = await runAgendaDaemon({
			rootRef: bugGraph.root,
			dataDir: r.dataDir,
			policy: cbPolicy,
			contract: port,
			seatHost: r.seatHost(bin),
			resources: ["testbed:acceptance"],
			log: () => {},
		});
		expect(secondRun.ok).toBe(true);
		if (!secondRun.ok) throw new Error(secondRun.error);
		expect(secondRun.value.exitCode).toBe(0);
		expect(secondRun.value.state.status).toBe("completed");
		expect(secondRun.value.state.transit.acceptanceCycles).toBe(0);
		expect(secondRun.value.state.transit.dynamicFindings).toBe(0);
	}, 60_000);

	test("a claimed resource stays with the tree while its deliver seat is being prepared, and is free once that seat ends even if a review still runs", async () => {
		const r = rig("claim-before-seat", "submit");
		const tree = treeGraph([child(2), child(3)], null);
		const rootKey = tree.rootKey;
		const resources = ["testbed:acceptance"];
		await enqueuePoolEntry({ dataDir: r.dataDir, reference: rootKey, resources, now: () => 100 });
		const pool = await loadPoolState(r.dataDir);
		if (!pool.ok) throw new Error(pool.error);
		await savePoolState(r.dataDir, {
			...pool.value,
			entries: pool.value.entries.map((e) => ({ ...e, status: "running", startedAt: 100 })),
			reservations: { testbed: [{ rootKey, reservedAt: Date.now() }] },
		});
		const holder = async () => {
			const peek = await peekActiveResourceHolder(r.dataDir, "acme/app#99", resources);
			if (!peek.ok) throw new Error(peek.error);
			return peek.value?.holder ?? null;
		};

		const holdersDuringPreparation: (string | null)[] = [];
		let delivered = false;
		let reviewed = false;
		const launched = new Map<string, () => void>();
		const bothLaunched = Promise.withResolvers<void>();
		const seatHost = answersNotices({
			launch: async (req, onDone) => {
				if (req.role === "deliver") holdersDuringPreparation.push(await holder());
				const seat: ActiveSeat = {
					seatId: `seat-${req.role}`,
					targetKey: req.targetKey,
					role: req.role,
					harness: req.harness,
					repo: repoKey(req.worktreeSpec.repo),
					folder: `/kept/${req.role}`,
					worktree: `/kept/${req.role}/app`,
					sessionId: null,
					pid: null,
					revision: req.revision,
					startedAt: Date.now(),
					heldResources: req.heldResources,
				};
				launched.set(req.role, () => onDone(seat, { kind: "aborted", reason: "", sessionId: null }));
				return { ok: true, value: seat };
			},
			reclaim: async () => ({ unpublished: [], failures: [] }),
			discardAgenda: async () => ({ unpublished: [], failures: [] }),
			cancelAll: async () => {},
			dispose: async () => {},
		});
		await saveArranged(r.dataDir, tree);
		const running = runAgendaDaemon({
			rootRef: tree.root,
			dataDir: r.dataDir,
			policy,
			contract: contract({
				loadGraph: async () => tree,
				assessItem: async (item): Promise<ItemAssessment> => {
					if (item.key === "acme/app#2") return delivered ? merged(r) : { kind: "needs_implementation", pr: null, reason: "none" };
					return reviewed
						? merged(r)
						: { kind: "needs_review", pr: prSnap(12), review: { kind: "missing", reason: "no review" }, mode: "full" };
				},
				assessTransit: async () => ({ kind: "closed" }),
			}),
			seatHost,
			log: () => {},
			onEvent: (ev) => {
				if (ev.kind === "seat_launched" && launched.size === 2) bothLaunched.resolve();
			},
		});
		await bothLaunched.promise;
		expect(holdersDuringPreparation).toEqual([rootKey]);
		expect(await holder()).toBe(rootKey);

		delivered = true;
		launched.get("deliver")?.();
		const deadline = Date.now() + 5_000;
		while ((await holder()) !== null && Date.now() < deadline) await Bun.sleep(20);
		expect(await holder()).toBeNull();

		reviewed = true;
		launched.get("review")?.();
		const result = await running;
		expect(result.ok && result.value.state.status).toBe("completed");
	}, 60_000);

	test("a deliver seat for a defect found during environment preparation does not inherit the environment", async () => {
		const r = rig("finding-without-environment", "submit");
		const acceptance = child(4, { kind: "integration", composed: [ref(2)] });
		const tree = treeGraph([child(2)], acceptance);
		r.pushBranch(tree.transitBranch, "transit.txt");
		const filedChild = child(21, { title: "Defect", body: "child body" });
		const resources = ["testbed:acceptance"];
		await enqueuePoolEntry({ dataDir: r.dataDir, reference: tree.rootKey, resources, now: () => 100 });
		const pool = await loadPoolState(r.dataDir);
		if (!pool.ok) throw new Error(pool.error);
		await savePoolState(r.dataDir, {
			...pool.value,
			entries: pool.value.entries.map((e) => ({ ...e, status: "running", startedAt: 100 })),
		});
		const holder = async () => {
			const peek = await peekActiveResourceHolder(r.dataDir, "acme/app#99", resources);
			if (!peek.ok) throw new Error(peek.error);
			return peek.value?.holder ?? null;
		};

		const held: Record<string, readonly string[]> = {};
		const stops: Record<string, () => void> = {};
		let fileDefect: () => void = () => {};
		let delivered = false;
		const deliverLaunched = Promise.withResolvers<void>();
		const seatHost: SeatHost = {
			launch: async (req, onDone) => {
				const seat: ActiveSeat = {
					seatId: `seat-${req.role}`,
					targetKey: req.targetKey,
					role: req.role,
					harness: req.harness,
					repo: repoKey(req.worktreeSpec.repo),
					folder: `/kept/${req.role}`,
					worktree: `/kept/${req.role}/app`,
					sessionId: null,
					pid: null,
					revision: req.revision,
					startedAt: Date.now(),
					heldResources: req.heldResources,
				};
				held[req.role] = req.heldResources ?? [];
				stops[req.role] = () => onDone(seat, { kind: "aborted", reason: "", sessionId: null });
				if (req.role === "env_prep") fileDefect = () => void req.onFileIssue?.({ repo: null, title: "Defect", body: "child body" });
				return { ok: true, value: seat };
			},
			reclaim: async () => ({ unpublished: [], failures: [] }),
			discardAgenda: async () => ({ unpublished: [], failures: [] }),
			cancelAll: async () => {},
			dispose: async () => {},
		};
		const running = runAgendaDaemon({
			rootRef: tree.root,
			dataDir: r.dataDir,
			policy,
			contract: contract({
				loadGraph: async () => tree,
				createChildIssue: async (input) => ({
					issue: {
						ref: filedChild.ref,
						nodeId: "I_21",
						title: input.title,
						state: "OPEN",
						stateReason: null,
						body: input.body,
						createdAt: "2026-12-01T00:00:00Z",
						bodyRev: "2026-12-01T00:00:00Z",
						url: filedChild.url,
						parent: input.parent,
						subIssues: [],
						comments: [],
						labels: [GHC_LABEL],
					},
					node: filedChild,
				}),
				assessItem: async (item): Promise<ItemAssessment> =>
					item.key === filedChild.key && !delivered ? { kind: "needs_implementation", pr: null, reason: "none" } : merged(r),
				assessTransit: async (): Promise<TransitAssessment> =>
					delivered
						? { kind: "closed" }
						: { kind: "needs_evidence", target: acceptance.ref, reasons: ["need"], nextActions: [], check: check(false) },
			}),
			seatHost,
			log: () => {},
			onEvent: (ev) => {
				if (ev.kind !== "seat_launched") return;
				if (ev.data?.role === "env_prep") fileDefect();
				if (ev.data?.role === "deliver") deliverLaunched.resolve();
			},
		});
		await deliverLaunched.promise;
		expect(held).toEqual({ env_prep: ["testbed"], deliver: [] });
		expect(await holder()).toBe(tree.rootKey);

		stops.env_prep?.();
		const deadline = Date.now() + 5_000;
		while ((await holder()) !== null && Date.now() < deadline) await Bun.sleep(20);
		expect(await holder()).toBeNull();

		delivered = true;
		stops.deliver?.();
		const result = await running;
		expect(result.ok && result.value.state.status).toBe("completed");
	}, 60_000);

	test("regression #3: deliver dynamic acquire exposes ActiveSeat.heldResources to competitors, reclaims own reservation, and recordEvidence/replay_evidence get live TALLY_HELD_RESOURCES", async () => {
		const rDeliver = rig("reg3-deliver-dynamic", "submit");
		rDeliver.pushBranch("tree/acme-app-81", "t.txt");
		const dSpec = node(81, { key: "acme/app#81", targetBase: "tree/acme-app-81" });
		const dGraph = standaloneGraph(dSpec);
		const gateFile = join(rDeliver.dir, "release-deliver-seat.flag");
		const dBin = join(rDeliver.dir, "omp-reg3-deliver");
		writeFileSync(
			dBin,
			`#!/usr/bin/env bun
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
const gateFile = ${JSON.stringify(gateFile)};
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
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-d81", sessionFile: join(process.cwd(), "d81.jsonl") } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const br = msg.message.slice(4).trim();
			const wtBase = process.env.OMP_WORKTREE_DIR ?? "/tmp";
			mkdirSync(wtBase, { recursive: true });
			const target = join(wtBase, "wt-d81-" + process.pid + "-" + Math.random().toString(36).slice(2, 6));
			const res = Bun.spawnSync(["git", "-C", process.cwd(), "worktree", "add", "-b", br, "--quiet", target, "HEAD"]);
			if (res.exitCode !== 0) throw new Error(res.stderr.toString());
			const realWt = realpathSync(target);
			process.chdir(realWt);
			write({ type: "command_output", text: "Moved to worktree " + realWt + " on branch " + br + " (started)." });
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			write({ type: "host_tool_call", id: "acq-1", toolCallId: "acq-1", toolName: "tally_acquire_resource", arguments: { resources: ["testbed:acceptance"], reason: "repro on testbed" } });
		} else if (msg.type === "host_tool_result" && msg.id === "acq-1") {
			while (!existsSync(gateFile)) await Bun.sleep(20);
			write({ type: "host_tool_call", id: "sub-1", toolCallId: "sub-1", toolName: "tally_submit", arguments: { summary: "done" } });
		} else if (msg.type === "host_tool_result" && msg.id === "sub-1") {
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
		} else if (msg.type === "abort") {
			write({ id: msg.id, type: "response", command: "abort", success: true });
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true });
		}
	}
}
`,
		);
		chmodSync(dBin, 0o755);

		let itemDone = false;
		let acquiredVerified = false;
		const acquiredSignal = Promise.withResolvers<void>();
		const dPort = contract({
			loadGraph: async () => dGraph,
			assessItem: async () => (itemDone ? merged(rDeliver) : { kind: "needs_implementation", pr: null, reason: "implement" }),
			assessTransit: async () => ({ kind: "closed" }),
		});

		const daemonPromise = runAgendaDaemon({
			rootRef: dGraph.root,
			dataDir: rDeliver.dataDir,
			policy,
			contract: dPort,
			seatHost: rDeliver.seatHost(dBin),
			log: () => {},
			onEvent: (ev) => {
				if (ev.kind === "resource_acquired") acquiredSignal.resolve();
			},
		});

		await acquiredSignal.promise;
		const persistedWhileRunning = await loadAgendaState(rDeliver.dataDir, agendaIdForRef(dGraph.root));
		expect(persistedWhileRunning.ok && persistedWhileRunning.value !== null).toBe(true);
		if (persistedWhileRunning.ok && persistedWhileRunning.value !== null) {
			const activeList = Object.values(persistedWhileRunning.value.activeSeats);
			expect(activeList.length).toBe(1);
			expect(activeList[0]?.role).toBe("deliver");
			expect(activeList[0]?.heldResources).toEqual(["testbed"]);
		}

		const competitorDuringDeliver = await tryClaimOrDeferResources(rDeliver.dataDir, "acme/app#99", ["testbed:acceptance"]);
		expect(competitorDuringDeliver.ok).toBe(true);
		if (competitorDuringDeliver.ok) {
			expect(competitorDuringDeliver.value).toEqual({
				kind: "deferred",
				resourceName: "testbed",
				resourceRaw: "testbed:acceptance",
				holder: "acme/app#81",
			});
			acquiredVerified = true;
		}

		itemDone = true;
		writeFileSync(gateFile, "go");
		const dRes = await daemonPromise;
		expect(acquiredVerified).toBe(true);
		expect(dRes.ok && dRes.value.state.status === "completed").toBe(true);

		const competitorAfterDeliver = await tryClaimOrDeferResources(rDeliver.dataDir, "acme/app#99", ["testbed:acceptance"]);
		expect(competitorAfterDeliver).toEqual({ ok: true, value: { kind: "claimed", heldResourceNames: ["testbed"] } });

		const rReserve = rig("reg3-deliver-reclaim-reservation", "submit");
		rReserve.pushBranch("tree/acme-app-82", "t.txt");
		const rSpec = node(82, { key: "acme/app#82", targetBase: "tree/acme-app-82" });
		const rGraph = standaloneGraph(rSpec);
		const enqRes = await enqueuePoolEntry({
			dataDir: rReserve.dataDir,
			reference: "acme/app#82",
			resources: ["testbed:acceptance"],
			now: () => 100,
		});
		expect(enqRes.ok).toBe(true);
		const loadedPoolRes = await loadPoolState(rReserve.dataDir);
		if (!loadedPoolRes.ok) throw new Error(loadedPoolRes.error);
		await savePoolState(rReserve.dataDir, {
			...loadedPoolRes.value,
			entries: loadedPoolRes.value.entries.map((e) => ({ ...e, status: "running", startedAt: 100 })),
			reservations: { testbed: [{ rootKey: "acme/app#82", reservedAt: Date.now() }] },
		});
		const observedEnvPath = join(rReserve.dir, "res-env.json");
		const rBin = join(rReserve.dir, "omp-reg3-reserve");
		writeFileSync(
			rBin,
			`#!/usr/bin/env bun
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-d82", sessionFile: join(process.cwd(), "d82.jsonl") } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const br = msg.message.slice(4).trim();
			const wtBase = process.env.OMP_WORKTREE_DIR ?? "/tmp";
			mkdirSync(wtBase, { recursive: true });
			const target = join(wtBase, "wt-d82-" + process.pid + "-" + Math.random().toString(36).slice(2, 6));
			const res = Bun.spawnSync(["git", "-C", process.cwd(), "worktree", "add", "-b", br, "--quiet", target, "HEAD"]);
			if (res.exitCode !== 0) throw new Error(res.stderr.toString());
			const realWt = realpathSync(target);
			process.chdir(realWt);
			write({ type: "command_output", text: "Moved to worktree " + realWt + " on branch " + br + " (started)." });
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			writeFileSync(${JSON.stringify(observedEnvPath)}, JSON.stringify({ held: process.env.TALLY_HELD_RESOURCES ?? "", root: process.env.TALLY_AGENDA_ROOT ?? "" }));
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			write({ type: "host_tool_call", id: "sub-1", toolCallId: "sub-1", toolName: "tally_submit", arguments: { summary: "ok" } });
		} else if (msg.type === "host_tool_result") {
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
		} else if (msg.type === "abort") {
			write({ id: msg.id, type: "response", command: "abort", success: true });
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true });
		}
	}
}
`,
		);
		chmodSync(rBin, 0o755);

		let rItemAssess = 0;
		const rPort = contract({
			loadGraph: async () => rGraph,
			assessItem: async () => {
				rItemAssess += 1;
				return rItemAssess === 1 ? { kind: "needs_implementation", pr: null, reason: "implement" } : merged(rReserve);
			},
			assessTransit: async () => ({ kind: "closed" }),
		});
		await saveArranged(rReserve.dataDir, rGraph);
		const rRes = await runAgendaDaemon({
			rootRef: rGraph.root,
			dataDir: rReserve.dataDir,
			policy,
			contract: rPort,
			seatHost: rReserve.seatHost(rBin),
			log: () => {},
		});
		expect(rRes.ok && rRes.value.state.status === "completed").toBe(true);
		const envSeen = JSON.parse(readFileSync(observedEnvPath, "utf8")) as { held: string; root: string };
		expect(envSeen).toEqual({ held: "testbed", root: "acme/app#82" });
		const poolAfterReclaim = await loadPoolState(rReserve.dataDir);
		expect(poolAfterReclaim.ok && poolAfterReclaim.value.reservations?.testbed).toBeUndefined();

		const rAcc = rig("reg3-record-and-replay-env", "submit");
		rAcc.pushBranch("tree/acme-app-83", "t.txt");
		const aSpec = node(83, { key: "acme/app#83", targetBase: "tree/acme-app-83" });
		const aGraph = standaloneGraph(aSpec);
		const aBin = join(rAcc.dir, "omp-reg3-acc");
		writeFileSync(
			aBin,
			`#!/usr/bin/env bun
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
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
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-a83", sessionFile: join(process.cwd(), "a83.jsonl") } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const br = msg.message.slice(4).trim();
			const wtBase = process.env.OMP_WORKTREE_DIR ?? "/tmp";
			mkdirSync(wtBase, { recursive: true });
			const target = join(wtBase, "wt-a83-" + process.pid + "-" + Math.random().toString(36).slice(2, 6));
			const res = Bun.spawnSync(["git", "-C", process.cwd(), "worktree", "add", "-b", br, "--quiet", target, "HEAD"]);
			if (res.exitCode !== 0) throw new Error(res.stderr.toString());
			const realWt = realpathSync(target);
			process.chdir(realWt);
			write({ type: "command_output", text: "Moved to worktree " + realWt + " on branch " + br + " (started)." });
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			write({ type: "host_tool_call", id: "acq-1", toolCallId: "acq-1", toolName: "tally_acquire_resource", arguments: { resources: ["testbed:acceptance"], reason: "live e2e" } });
		} else if (msg.type === "host_tool_result" && msg.id === "acq-1") {
			write({ type: "host_tool_call", id: "rec-1", toolCallId: "rec-1", toolName: "tally_record_evidence", arguments: { results: [1], shows: "verified live", operated: "ran echo in the seat shell", quotes: ["ok"], command: "echo ok" } });
		} else if (msg.type === "host_tool_result" && msg.id === "rec-1") {
			write({ type: "host_tool_call", id: "sub-1", toolCallId: "sub-1", toolName: "tally_submit", arguments: { summary: "recorded" } });
		} else if (msg.type === "host_tool_result" && msg.id === "sub-1") {
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
		} else if (msg.type === "abort") {
			write({ id: msg.id, type: "response", command: "abort", success: true });
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true });
		}
	}
}
`,
		);
		chmodSync(aBin, 0o755);

		let recordedEnv: Readonly<Record<string, string>> | undefined;
		let aTransitCalls = 0;
		const aPort = contract({
			loadGraph: async () => aGraph,
			assessItem: async () => merged(rAcc),
			assessTransit: async (): Promise<TransitAssessment> => {
				aTransitCalls += 1;
				if (aTransitCalls <= 2) {
					return { kind: "needs_evidence", target: aSpec.ref, reasons: ["need"], nextActions: [], check: check(false) };
				}
				return { kind: "closed" };
			},
			recordRunEvidence: async (input) => {
				recordedEnv = input.env;
				return 0;
			},
		});
		const aRes = await runAgendaDaemon({
			rootRef: aGraph.root,
			dataDir: rAcc.dataDir,
			policy,
			contract: aPort,
			seatHost: rAcc.seatHost(aBin),
			launch: { ...EMPTY_LAUNCH, env: { CUSTOM_KEY: "v1" } },
			log: () => {},
		});
		expect(aRes.ok && aRes.value.state.status === "completed").toBe(true);
		expect(recordedEnv?.CUSTOM_KEY).toBe("v1");
		expect(recordedEnv?.TALLY_AGENDA_ROOT).toBe("acme/app#83");
		expect(recordedEnv?.TALLY_HELD_RESOURCES).toBe("testbed");
		expect(recordedEnv?.TALLY_SEAT_ID).toStartWith("seat-");

		const rReplay = rig("reg3-replay-env", "submit");
		rReplay.pushBranch("tree/acme-app-84", "t.txt");
		const repSpec = node(84, { key: "acme/app#84", targetBase: "tree/acme-app-84" });
		const repGraph = standaloneGraph(repSpec);
		let replayedEnv: Readonly<Record<string, string>> | undefined;
		let replayed = false;
		const repPort = contract({
			loadGraph: async () => repGraph,
			assessItem: async () => merged(rReplay),
			assessTransit: async (): Promise<TransitAssessment> =>
				replayed
					? { kind: "closed" }
					: { kind: "evidence_replayable", target: repSpec.ref, runnableCount: 1, manualCount: 0, check: check(false) },
			replayEvidence: async (target, opts) => {
				replayedEnv = opts?.env;
				replayed = true;
				return {
					targetRef: refKey(target),
					issueRef: refKey(target),
					replayed: [{ sourceRecordId: "r-1", ok: true, exitCode: 0, command: "bun test" }],
					manual: [],
					unpushed: [],
					check: check(true),
				};
			},
		});
		const repRes = await runAgendaDaemon({
			rootRef: repGraph.root,
			dataDir: rReplay.dataDir,
			policy,
			contract: repPort,
			seatHost: rReplay.seatHost(),
			launch: { ...EMPTY_LAUNCH, env: { EXTRA: "yes" } },
			log: () => {},
		});
		expect(repRes.ok && repRes.value.state.status === "completed").toBe(true);
		expect(replayedEnv).toEqual({
			EXTRA: "yes",
			TALLY_AGENDA_ROOT: "acme/app#84",
			TALLY_HELD_RESOURCES: "",
		});
	}, 60_000);

	test("regression #4 & #1: corrupted pool.json fails closed without launching acceptance seat and recovers once repaired, while sync defer persists pausedForResource", async () => {
		const rFail = rig("reg4-fail-closed", "submit");
		rFail.pushBranch("tree/acme-app-85", "t.txt");
		const fSpec = node(85, { key: "acme/app#85", targetBase: "tree/acme-app-85" });
		const fGraph = standaloneGraph(fSpec);
		mkdirSync(rFail.dataDir, { recursive: true });
		writeFileSync(join(rFail.dataDir, "pool.json"), "{corrupted-pool-json");

		let seatLaunches = 0;
		let claimErrorSeen = false;
		let seatLaunchedBeforeRepair = false;
		let transitStep = 0;
		const events: AgendaEvent[] = [];
		const baseSeatHost = rFail.seatHost();
		const wrappedSeatHost: SeatHost = {
			...baseSeatHost,
			launch: async (req, onDone) => {
				seatLaunches += 1;
				if (!claimErrorSeen) seatLaunchedBeforeRepair = true;
				return baseSeatHost.launch(req, onDone);
			},
		};
		const fPort = contract({
			loadGraph: async () => fGraph,
			assessItem: async () => merged(rFail),
			assessTransit: async (): Promise<TransitAssessment> => {
				transitStep += 1;
				if (seatLaunches === 0) {
					return { kind: "needs_evidence", target: fSpec.ref, reasons: ["need"], nextActions: [], check: check(false) };
				}
				return { kind: "closed" };
			},
		});

		const fRes = await runAgendaDaemon({
			rootRef: fGraph.root,
			dataDir: rFail.dataDir,
			policy,
			contract: fPort,
			seatHost: wrappedSeatHost,
			resources: ["testbed:acceptance"],
			log: () => {},
			onEvent: (ev) => {
				events.push(ev);
				if (ev.kind === "resource_claim_error" && !claimErrorSeen) {
					claimErrorSeen = true;
					expect(seatLaunches).toBe(0);
					rmSync(join(rFail.dataDir, "pool.json"), { force: true });
				}
			},
		});
		expect(fRes.ok).toBe(true);
		if (!fRes.ok) throw new Error(fRes.error);
		expect(claimErrorSeen).toBe(true);
		expect(seatLaunchedBeforeRepair).toBe(false);
		expect(seatLaunches).toBe(1);
		expect(transitStep).toBeGreaterThanOrEqual(2);
		expect(fRes.value.state.status).toBe("completed");
		expect(events.some((e) => e.kind === "resource_claim_error")).toBe(true);

		const rDefer = rig("reg1-daemon-defer-persist", "submit");
		rDefer.pushBranch("tree/acme-app-86", "t.txt");
		const defSpec = node(86, { key: "acme/app#86", targetBase: "tree/acme-app-86" });
		const defGraph = standaloneGraph(defSpec);
		const holderId = agendaIdForRef(ref(87));
		const holderLock = await acquireAgendaLock(rDefer.dataDir, holderId, "acme/app#87");
		if (!holderLock.ok) throw new Error("failed to acquire holder lock");
		try {
			const holderBase = initPendingAgenda(holderId, "acme/app#87", 10, EMPTY_LAUNCH, ["testbed:acceptance"]);
			await saveAgendaState(rDefer.dataDir, {
				...holderBase,
				transit: {
					...holderBase.transit,
					stage: { kind: "collecting_evidence", target: "acme/app#87", reasons: ["busy"], nextActions: [] },
					updatedAt: 10,
				},
			});
			const defPort = contract({
				loadGraph: async () => defGraph,
				assessItem: async () => merged(rDefer),
				assessTransit: async (): Promise<TransitAssessment> => ({
					kind: "needs_evidence",
					target: defSpec.ref,
					reasons: ["need"],
					nextActions: [],
					check: check(false),
				}),
				openHeldTransitPrs: async () => [],
			});
			const defRes = await runAgendaDaemon({
				rootRef: defGraph.root,
				dataDir: rDefer.dataDir,
				policy,
				contract: defPort,
				seatHost: rDefer.seatHost(),
				resources: ["testbed:acceptance"],
				log: () => {},
			});
			expect(defRes.ok).toBe(true);
			if (!defRes.ok) throw new Error(defRes.error);
			expect(defRes.value.exitCode).toBe(0);
			expect(defRes.value.state.status).toBe("paused");
			expect(defRes.value.state.pausedForResource).toBe("testbed:acceptance");
			const persisted = await loadAgendaState(rDefer.dataDir, agendaIdForRef(defGraph.root));
			expect(persisted.ok && persisted.value?.pausedForResource).toBe("testbed:acceptance");
			const poolAfter = await loadPoolState(rDefer.dataDir);
			const poolEntry = poolAfter.ok ? poolAfter.value.entries.find((e) => e.rootKey === "acme/app#86") : undefined;
			expect(poolEntry?.status).toBe("paused_for_resource");
			expect(poolEntry?.pausedForResource).toBe("testbed:acceptance");
		} finally {
			await holderLock.value.release();
		}
	}, 60_000);

	test("pre-queue-transaction peek defers to paused_for_resource without calling beginTransitTransaction while acceptance resource is held, and proceeds once released", async () => {
		const rPeek = rig("pre-queue-peek", "push");
		const holderRef = ref(90);
		const holderId = agendaIdForRef(holderRef);
		const holderLock = await acquireAgendaLock(rPeek.dataDir, holderId, refKey(holderRef));
		expect(holderLock.ok).toBe(true);
		if (!holderLock.ok) throw new Error("failed to acquire holder lock");
		try {
			await enqueuePoolEntry({ dataDir: rPeek.dataDir, reference: refKey(holderRef), resources: ["testbed:acceptance"], now: () => 10 });
			const holderBase = initPendingAgenda(holderId, refKey(holderRef), 10, EMPTY_LAUNCH, ["testbed:acceptance"]);
			await saveAgendaState(rPeek.dataDir, {
				...holderBase,
				transit: {
					...holderBase.transit,
					stage: { kind: "collecting_evidence", target: refKey(holderRef), reasons: ["busy"], nextActions: [] },
					updatedAt: 10,
				},
			});

			const waiterSpec = node(91, { key: "acme/app#91", targetBase: "tree/acme-app-91" });
			const waiterGraph = standaloneGraph(waiterSpec);
			let beginCalls = 0;
			let begun = false;
			const earlierLock = ref(905);
			const released: string[] = [];
			const events1: AgendaEvent[] = [];
			const port1 = contract({
				loadGraph: async () => waiterGraph,
				assessItem: async () => merged(rPeek),
				assessTransit: async (): Promise<TransitAssessment> =>
					begun ? { kind: "closed" } : { kind: "needs_queue_begin", prs: [ref(910)], openPrHeads: rPeek.mainSha },
				beginTransitTransaction: async () => {
					beginCalls += 1;
					begun = true;
				},
				openHeldTransitPrs: async () => (released.length === 0 ? [earlierLock] : []),
				releaseTransitTransaction: async (prs) => {
					released.push(...prs.map(refKey));
				},
			});

			const run1 = await runAgendaDaemon({
				rootRef: waiterGraph.root,
				dataDir: rPeek.dataDir,
				policy,
				contract: port1,
				seatHost: rPeek.seatHost(),
				resources: ["testbed:acceptance"],
				log: () => {},
				onEvent: (ev) => events1.push(ev),
			});
			expect(run1.ok).toBe(true);
			if (!run1.ok) throw new Error(run1.error);
			expect(run1.value.exitCode).toBe(0);
			expect(run1.value.state.status).toBe("paused");
			expect(run1.value.state.pausedForResource).toBe("testbed:acceptance");
			expect(run1.value.state.transit.runs).toBeNull();
			expect(beginCalls).toBe(0);
			expect(released).toEqual([refKey(earlierLock)]);
			expect(
				events1.some(
					(e) => e.kind === "resource_deferred" && e.data?.holder === "acme/app#90" && e.data?.resource === "testbed:acceptance",
				),
			).toBe(true);

			const poolMid = await loadPoolState(rPeek.dataDir);
			expect(poolMid.ok).toBe(true);
			if (!poolMid.ok) throw new Error(poolMid.error);
			const entry91 = poolMid.value.entries.find((e) => e.rootKey === "acme/app#91");
			expect(entry91?.status).toBe("paused_for_resource");
			expect(entry91?.pausedForResource).toBe("testbed:acceptance");

			await saveAgendaState(rPeek.dataDir, {
				...holderBase,
				transit: {
					...holderBase.transit,
					stage: { kind: "publishing_evidence", target: refKey(holderRef), reason: "ready" },
					updatedAt: 20,
				},
			});

			const run2 = await runAgendaDaemon({
				rootRef: waiterGraph.root,
				dataDir: rPeek.dataDir,
				policy,
				contract: port1,
				seatHost: rPeek.seatHost(),
				resources: ["testbed:acceptance"],
				log: () => {},
			});
			expect(run2.ok).toBe(true);
			if (!run2.ok) throw new Error(run2.error);
			expect(run2.value.exitCode).toBe(0);
			expect(run2.value.state.status).toBe("completed");
			expect(beginCalls).toBe(1);
		} finally {
			await holderLock.value.release();
		}
	}, 60_000);

	test("repeated resource deferrals after begin_queue_transaction reset transit.runs and never trigger maxRunsWithoutProgress blocking", async () => {
		expect(validateResourceScopesAcrossPool(["testbed:acceptance", "testbed:transit"]).ok).toBe(false);
		const rBackoff = rig("resource-backoff-runs", "push");
		const holderRef = ref(92);
		const holderId = agendaIdForRef(holderRef);
		const holderLock = await acquireAgendaLock(rBackoff.dataDir, holderId, refKey(holderRef));
		expect(holderLock.ok).toBe(true);
		if (!holderLock.ok) throw new Error("failed to acquire holder lock");
		try {
			await enqueuePoolEntry({ dataDir: rBackoff.dataDir, reference: refKey(holderRef), resources: ["testbed:acceptance"], now: () => 10 });
			const holderBase = initPendingAgenda(holderId, refKey(holderRef), 10, EMPTY_LAUNCH, ["testbed:acceptance"]);
			const setHolderBusy = async (busy: boolean, at: number): Promise<void> => {
				await saveAgendaState(rBackoff.dataDir, {
					...holderBase,
					transit: {
						...holderBase.transit,
						stage: busy
							? { kind: "collecting_evidence", target: refKey(holderRef), reasons: ["busy"], nextActions: [] }
							: { kind: "waiting_items", unmerged: ["acme/app#92"] },
						updatedAt: at,
					},
				});
			};

			const targetSpec = node(93, { key: "acme/app#93", targetBase: "tree/acme-app-93" });
			const targetGraph = standaloneGraph(targetSpec);
			const strictPolicy: ConductorPolicy = { ...policy, maxRunsWithoutProgress: 2 };
			let totalBegins = 0;
			let totalReleases = 0;

			for (let round = 1; round <= 4; round += 1) {
				await setHolderBusy(false, round * 10);
				let queueBegunThisRound = false;
				const roundPort = contract({
					loadGraph: async () => targetGraph,
					assessItem: async () => merged(rBackoff),
					assessTransit: async (): Promise<TransitAssessment> =>
						queueBegunThisRound
							? {
									kind: "needs_evidence",
									target: targetSpec.ref,
									reasons: ["need evidence"],
									nextActions: [],
									check: check(false),
									openPrHeads: rBackoff.mainSha,
								}
							: { kind: "needs_queue_begin", prs: [ref(930)], openPrHeads: rBackoff.mainSha },
					beginTransitTransaction: async () => {
						totalBegins += 1;
						queueBegunThisRound = true;
						await setHolderBusy(true, round * 10 + 1);
					},
					openHeldTransitPrs: async () => (queueBegunThisRound ? [ref(930)] : []),
					releaseTransitTransaction: async () => {
						totalReleases += 1;
						queueBegunThisRound = false;
					},
				});

				const res = await runAgendaDaemon({
					rootRef: targetGraph.root,
					dataDir: rBackoff.dataDir,
					policy: strictPolicy,
					contract: roundPort,
					seatHost: rBackoff.seatHost(),
					resources: ["testbed:acceptance"],
					log: () => {},
				});
				expect(res.ok).toBe(true);
				if (!res.ok) throw new Error(res.error);
				expect(res.value.exitCode).toBe(0);
				expect(res.value.state.status).toBe("paused");
				expect(res.value.state.pausedForResource).toBe("testbed:acceptance");
				expect(res.value.state.transit.runs).toBeNull();
			}
			expect(totalBegins).toBe(4);
			expect(totalReleases).toBe(4);

			await setHolderBusy(false, 100);
			let finalBegun = false;
			const finalPort = contract({
				loadGraph: async () => targetGraph,
				assessItem: async () => merged(rBackoff),
				assessTransit: async (): Promise<TransitAssessment> =>
					finalBegun ? { kind: "closed" } : { kind: "needs_queue_begin", prs: [ref(930)], openPrHeads: rBackoff.mainSha },
				beginTransitTransaction: async () => {
					finalBegun = true;
				},
			});
			const finalRes = await runAgendaDaemon({
				rootRef: targetGraph.root,
				dataDir: rBackoff.dataDir,
				policy: strictPolicy,
				contract: finalPort,
				seatHost: rBackoff.seatHost(),
				resources: ["testbed:acceptance"],
				log: () => {},
			});
			expect(finalRes.ok).toBe(true);
			if (!finalRes.ok) throw new Error(finalRes.error);
			expect(finalRes.value.exitCode).toBe(0);
			expect(finalRes.value.state.status).toBe("completed");
		} finally {
			await holderLock.value.release();
		}
	}, 60_000);
});

describe("agenda lock", () => {
	type Holder = Bun.Subprocess<"pipe", "pipe", "inherit">;
	const holder = (dataDir: string): Holder =>
		Bun.spawn(
			[
				"bun",
				"-e",
				`import { acquireAgendaLock } from ${JSON.stringify(STORE)};
const lock = await acquireAgendaLock(${JSON.stringify(dataDir)}, "acme__app__7", "acme/app#7");
console.log(lock.ok ? "acquired" : "held");
for await (const _ of Bun.stdin.stream()) {}
if (lock.ok) await lock.value.release();`,
			],
			{ stdin: "pipe", stdout: "pipe", stderr: "inherit", env: process.env },
		);
	const firstLine = async (proc: Holder): Promise<string> => {
		const reader = proc.stdout.getReader();
		const dec = new TextDecoder();
		let text = "";
		while (!text.includes("\n")) {
			const { value, done } = await reader.read();
			if (done) break;
			text += dec.decode(value, { stream: true });
		}
		reader.releaseLock();
		return text.trim();
	};

	test("exactly one of several concurrent processes holds an agenda, and a killed holder frees it", async () => {
		const dataDir = join(root, "lock");
		const procs = Array.from({ length: 6 }, () => holder(dataDir));
		const answers = await Promise.all(procs.map(firstLine));
		expect(answers.filter((a) => a === "acquired")).toHaveLength(1);
		expect(answers.filter((a) => a === "held")).toHaveLength(5);

		const owner = procs[answers.indexOf("acquired")]!;
		owner.kill("SIGKILL");
		await owner.exited;
		const next = holder(dataDir);
		expect(await firstLine(next)).toBe("acquired");
		for (const proc of [...procs, next]) {
			proc.stdin.end();
			await proc.exited;
		}
	}, 60_000);
});
