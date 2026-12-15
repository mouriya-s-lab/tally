import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type AvailableInstallation,
	createRuntimeRegistry,
	type Event,
	type Runtime,
	type Session,
	type SessionOptions,
} from "@botiverse/oar";
import {
	type ItemAssessment,
	refKey,
	type TallyGraph,
	type TallyNodeSpec,
	type TransitAssessment,
} from "../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY } from "../src/domain/dsl.ts";
import type { ActiveSeat, ConductorPolicy } from "../src/domain/types.ts";
import { createSeatHost, type SeatHost, type SeatOutcome } from "../src/ports/seat-host.ts";
import type { TallyContractPort } from "../src/ports/tally-contract.ts";
import { createWorktreeManager, type WorktreeManager } from "../src/ports/worktrees.ts";
import { runAgendaDaemon } from "../src/runtime/daemon.ts";
import { agendaIdForRef, readAgendaEvents, stateFilePath } from "../src/runtime/store.ts";
import type { FakeLogEntry, FakeScenario } from "./fake-omp.ts";
import { check, child, contract, node, P1, prSnap, ref, repo, standaloneGraph, treeGraph } from "./fixtures.ts";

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
	seatHost(ompBin?: string, idleTimeoutMs?: number, oarRegistry?: ReturnType<typeof createRuntimeRegistry>): SeatHost;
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
		seatHost(bin = ompBin, idleTimeoutMs = 30_000, oarRegistry?: ReturnType<typeof createRuntimeRegistry>) {
			return createSeatHost({
				dataDir,
				worktrees,
				idleTimeoutMs,
				ompBin: bin,
				...(oarRegistry !== undefined ? { oarRegistry } : {}),
				abortGraceMs: 500,
			});
		},
	};
}

async function run(r: Rig, rootRef: TallyNodeSpec["ref"], port: TallyContractPort, seatHost: SeatHost = r.seatHost()) {
	const res = await runAgendaDaemon({ rootRef, dataDir: r.dataDir, policy, contract: port, seatHost, log: () => {} });
	if (!res.ok) throw new Error(res.error);
	const events = await readAgendaEvents(r.dataDir, agendaIdForRef(rootRef), 10_000);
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
		expect(deliver?.wtCommands).toEqual([branch]);
		expect(review?.head).toBe(r.branchSha(branch) ?? "");
		expect(review?.wtCommands).toHaveLength(1);
		expect(review?.wtCommands[0]).toMatch(/^tally-wt\/seat-/);
		expect(r.branchSha(transitBranch)).toBe(r.mainSha);
		for (const entry of r.entries()) {
			expect(entry.brief).toContain(`\`${entry.cwd}\``);
			expect(entry.cwd).not.toBe(r.primaryRepo);
			expect(entry.cwd.startsWith(join(r.dataDir, "worktrees", agendaIdForRef(spec.ref)))).toBe(true);
		}
	}, 60_000);

	test("a deliver seat that never moves its issue forward is launched at most maxRunsWithoutProgress times", async () => {
		const r = rig("bounded-relaunch", "submit");
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "还没有 PR" }),
		});
		const result = await run(r, spec.ref, port);
		expect(result.exitCode).toBe(1);
		expect(result.state.items[spec.key]?.stage.kind).toBe("blocked");
		expect(r.entries().filter((e) => e.role === "deliver")).toHaveLength(policy.maxRunsWithoutProgress);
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

	test("acceptance evidence for a tree is recorded on the acceptance issue inside a read-only checkout of the transit branch", async () => {
		const r = rig("acceptance-tree", "acceptance_evidence");
		const transitSha = r.pushBranch("tree/acme-app-1", "transit.txt");
		const acceptance = child(4, { kind: "integration", composed: [ref(2)] });
		const tree = treeGraph([child(2)], acceptance);
		const recorded: { issue: string; cwd: string | null; checkouts: readonly string[] | null }[] = [];
		const port = contract({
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
		const [seat] = r.entries();
		expect(seat?.role).toBe("acceptance");
		expect(seat?.head).toBe(transitSha);
		expect(seat?.wtCommands).toHaveLength(1);
		expect(seat?.wtCommands[0]).toMatch(/^tally-wt\/seat-/);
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
		const [seat] = r.entries();
		expect(seat?.role).toBe("acceptance");
		expect(seat?.head).toBe(transitSha);
		expect(seat?.brief).toContain("acme/app#30");
		expect(recorded).toEqual(["acme/app#7"]);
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
		expect(seat?.wtCommands).toHaveLength(1);
		expect(seat?.wtCommands[0]).toMatch(/^tally-wt\/seat-/);
		for (const fragment of [head, "check", "lint", "acme/app#30", transitBranch]) expect(seat?.brief).toContain(fragment);
	}, 60_000);

	test("a transit that stays red on the same head launches ci_fix at most maxRunsWithoutProgress times", async () => {
		const r = rig("ci-fix-same-head", "submit");
		const head = `acme/app@${"c".repeat(40)}`;
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async () => merged(r),
			assessTransit: async (): Promise<TransitAssessment> => ({ kind: "ci_failed", head, failedChecks: ["check"], prs: [ref(30)] }),
		});
		const result = await run(r, spec.ref, port);
		expect(result.exitCode).toBe(1);
		expect(result.state.transit.stage.kind).toBe("blocked");
		expect(r.entries().filter((e) => e.role === "ci_fix")).toHaveLength(policy.maxRunsWithoutProgress);
	}, 60_000);

	test("a transit that is still red on a new head after every fix stops for a human at maxCiFixCycles distinct heads", async () => {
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
		expect(result.exitCode).toBe(1);
		const stage = result.state.transit.stage;
		expect(stage.kind).toBe("awaiting_human");
		if (stage.kind === "awaiting_human") expect(stage.reason).toContain("check");
		expect(r.entries().filter((e) => e.role === "ci_fix")).toHaveLength(policy.maxCiFixCycles - 1);
	}, 60_000);

	test("seat launch failures count against the run budget and leave no worktree behind", async () => {
		const r = rig("launch-failure", "submit");
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "还没有 PR" }),
		});
		const result = await run(r, spec.ref, port, r.seatHost(join(r.dir, "missing-omp")));
		expect(result.exitCode).toBe(1);
		expect(result.events.filter((e) => e.kind === "seat_launch_failed")).toHaveLength(policy.maxRunsWithoutProgress);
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
				return { kind: "conflict", files: ["src/app.ts"] };
			},
		});
		const result = await run(r, spec.ref, port);
		expect(result.exitCode).toBe(1);
		expect(lands).toBe(policy.maxRunsWithoutProgress);
		expect(result.state.items[spec.key]?.stage.kind).toBe("blocked");
	}, 60_000);

	test("issue lint errors stop the agenda before any seat starts", async () => {
		const r = rig("lint-errors", "submit");
		const port = contract({
			loadGraph: async () => standaloneGraph(spec, ["结果 1 没有声明面"]),
			assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "还没有 PR" }),
		});
		const result = await run(r, spec.ref, port);
		expect(result.exitCode).toBe(1);
		expect(result.state.graphErrors).toEqual(["结果 1 没有声明面"]);
		expect(r.entries()).toEqual([]);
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
		expect(stalled?.wtCommands).toEqual([branch]);
		const sessionDir = join(r.dataDir, "sessions", "acme__app__7");
		expect(resumed?.argv.slice(resumed.argv.indexOf("--resume"))).toEqual(["--resume", join(sessionDir, `fake-${stalled?.pid}.jsonl`)]);
		expect(resumed?.wtCommands).toEqual([]);
		expect(resumed?.cwd).toBe(stalled?.cwd);
	}, 60_000);

	test("an agy (oar:antigravity) seat isolates its worktree via omp worktree add and cleans it up on finish", async () => {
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

		const registry = createRuntimeRegistry([fakeRuntime]);
		const host = r.seatHost(r.ompBin, 30_000, registry);
		const finished = Promise.withResolvers<SeatOutcome>();
		const launched = await host.launch(
			{
				agendaId: "acme__app__7",
				targetKey: spec.key,
				role: "deliver",
				revision: 1,
				harness: { kind: "oar", runtime: "antigravity" },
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
		expect(existsSync(observed.cwd!)).toBe(false);
		expect(r.wtAdds()).toHaveLength(1);
		expect(r.wtAdds()[0]?.branchName).toBe(branch);
		expect(r.wtAdds()[0]?.ompWorktreeDir).toStartWith(join(r.dataDir, "worktrees", "acme__app__7", "seat-"));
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
			{ stdin: "pipe", stdout: "pipe", stderr: "inherit" },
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
