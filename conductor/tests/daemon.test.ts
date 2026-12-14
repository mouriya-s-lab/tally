import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ItemAssessment, TallyGraph, TallyNodeSpec } from "../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY } from "../src/domain/dsl.ts";
import type { ActiveSeat, ConductorPolicy } from "../src/domain/types.ts";
import { createSeatHost, type SeatHost, type SeatOutcome } from "../src/ports/seat-host.ts";
import type { TallyContractPort } from "../src/ports/tally-contract.ts";
import { createWorktreeManager, type WorktreeManager } from "../src/ports/worktrees.ts";
import { runAgendaDaemon } from "../src/runtime/daemon.ts";
import { agendaIdForRef, readAgendaEvents } from "../src/runtime/store.ts";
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
	readonly dataDir: string;
	readonly worktrees: WorktreeManager;
	readonly mainSha: string;
	readonly ompBin: string;
	branchSha(branch: string): string | null;
	pushBranch(branch: string, file: string): string;
	entries(): readonly FakeLogEntry[];
	seatHost(ompBin?: string, idleTimeoutMs?: number): SeatHost;
};

function rig(name: string, scenario: FakeScenario): Rig {
	const dir = join(root, name);
	const remote = join(dir, "origin.git");
	const seed = join(dir, "seed");
	const reposDir = join(dir, "repos");
	const dataDir = join(dir, "data");
	const log = join(dir, "fake-omp.log");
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
	git(dir, "clone", "--quiet", "--bare", remote, join(reposDir, "acme__app.git"));
	const ompBin = join(dir, "omp");
	const exports = Object.entries({ ...identity, FAKE_OMP_SCENARIO: scenario, FAKE_OMP_LOG: log }).map(([k, v]) => `export ${k}='${v}'`);
	writeFileSync(ompBin, ["#!/bin/sh", ...exports, `exec bun '${FAKE_OMP}' "$@"`, ""].join("\n"));
	chmodSync(ompBin, 0o755);
	const worktrees = createWorktreeManager(reposDir);
	return {
		dir,
		remote,
		seed,
		dataDir,
		worktrees,
		mainSha: git(remote, "rev-parse", "main"),
		ompBin,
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
		seatHost(bin = ompBin, idleTimeoutMs = 30_000) {
			return createSeatHost({ dataDir, worktrees, idleTimeoutMs, ompBin: bin, abortGraceMs: 500 });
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

describe("agenda daemon with real git, store, seat host and an omp rpc peer", () => {
	test("a pushed PR gets its evidence pack published before review, then lands", async () => {
		const r = rig("publish-review-land", "push");
		const trace: string[] = [];
		let published: string | null = null;
		let verdict = false;
		let landed = false;
		const port = contract({
			loadGraph: async () => graph,
			assessItem: async (): Promise<ItemAssessment> => {
				if (landed) return { kind: "closed" };
				const head = r.branchSha(branch);
				if (head === null) return { kind: "needs_implementation", pr: null, reason: "还没有 PR" };
				git(r.remote, "update-ref", "refs/pull/12/head", head);
				const pr = prSnap(12, head, { headRefName: branch });
				if (published !== head) return { kind: "needs_evidence_publish", pr, reason: "PR 上还没有证据包" };
				if (!verdict) return { kind: "needs_review", pr, review: { kind: "missing", reason: "no review" }, mode: "full" };
				return { kind: "ready_to_land", pr };
			},
			publishEvidence: async () => {
				trace.push("publish");
				published = r.branchSha(branch);
				return { kind: "published", ok: true, url: "https://github.com/acme/app/pull/12#issuecomment-1", reasons: [] };
			},
			postVerdict: async (_pr, v) => {
				trace.push(`verdict ${v.kind}`);
				verdict = true;
				return { header: "Gate", url: "https://github.com/acme/app/pull/12#issuecomment-2", patchId: P1, patchIdU0: P1 };
			},
			landPr: async () => {
				trace.push("land");
				landed = true;
				return { kind: "merged", head: r.branchSha(branch) ?? "", rebased: false, patchId: P1 };
			},
		});

		const result = await run(r, spec.ref, port);
		expect(result.state.status).toBe("completed");
		expect(trace).toEqual(["publish", "verdict pass", "land"]);
		const [deliver, review] = r.entries();
		expect([deliver?.role, review?.role]).toEqual(["deliver", "review"]);
		expect(deliver?.head).toBe(r.mainSha);
		expect(review?.head).toBe(r.branchSha(branch) ?? "");
		for (const entry of r.entries()) expect(entry.brief).toContain(`\`${entry.cwd}\``);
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
					? { kind: "ci_failed", pr: prSnap(12, before, { headRefName: branch }), failedChecks: ["test"] }
					: { kind: "closed" },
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
		});
		const result = await run(r, spec.ref, port);
		expect(result.state.status).toBe("completed");
		expect(result.events.filter((e) => e.kind === "graph_error" || e.kind === "assess_error").map((e) => e.kind)).toEqual([
			"graph_error",
			"assess_error",
			"assess_error",
		]);
	}, 60_000);

	test("a tree whose children are merged opens its missing tree PRs and lands them", async () => {
		const r = rig("tree-close", "submit");
		const tree = treeGraph([child(2)], null);
		const trace: string[] = [];
		let opened = false;
		let landed = false;
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => ({ kind: "merged_to_buffer", mergeCommit: r.mainSha, prNumber: 20, mergedAt: "2026-12-01T00:00:00Z" }),
			assessTreeClosure: async () =>
				landed
					? { kind: "closed" }
					: opened
						? { kind: "ready_to_land", treePrs: [{ repo, pr: ref(30) }], repos: [repo] }
						: { kind: "needs_tree_prs", missingRepos: [repo], problems: [] },
			openTreePrs: async (rootRef, repos) => {
				trace.push(`open ${rootRef.number} ${repos.map((x) => `${x.owner}/${x.name}`).join(",")}`);
				opened = true;
				return [{ repo, pr: ref(30), url: "https://github.com/acme/app/pull/30" }];
			},
			landTree: async () => {
				trace.push("land tree");
				landed = true;
				return { kind: "merged", landedPrs: [ref(30)] };
			},
		});
		const result = await run(r, tree.root, port);
		expect(result.state.status).toBe("completed");
		expect(trace).toEqual(["open 1 acme/app", "land tree"]);
	}, 60_000);

	test("integration evidence is recorded inside the seat's read-only checkout of the buffer branch", async () => {
		const r = rig("integration-cwd", "integration_evidence");
		const buffer = r.pushBranch("tree/acme-app-1", "buffer.txt");
		const tree = treeGraph([child(2)], child(4, { kind: "integration", composed: [ref(2)] }));
		const recorded: { cwd: string | null; checkouts: readonly string[] | null }[] = [];
		const port = contract({
			loadGraph: async () => tree,
			assessItem: async () => ({ kind: "merged_to_buffer", mergeCommit: buffer, prNumber: 20, mergedAt: "2026-12-01T00:00:00Z" }),
			assessIntegration: async () =>
				recorded.length > 0
					? { kind: "closed" }
					: { kind: "needs_evidence", reasons: ["结果 1 缺少证据"], nextActions: [], check: check(false) },
			assessTreeClosure: async () => ({ kind: "closed" }),
			recordRunEvidence: async (input) => {
				recorded.push({ cwd: input.cwd ?? null, checkouts: input.checkouts ?? null });
				return 0;
			},
		});
		const result = await run(r, tree.root, port);
		expect(result.state.status).toBe("completed");
		const [seat] = r.entries();
		expect(seat?.role).toBe("integration");
		expect(seat?.head).toBe(buffer);
		expect(recorded).toEqual([{ cwd: seat?.cwd ?? "", checkouts: [seat?.cwd ?? ""] }]);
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
		const sessionDir = join(r.dataDir, "sessions", "acme__app__7");
		expect(resumed?.argv.slice(resumed.argv.indexOf("--resume"))).toEqual(["--resume", join(sessionDir, `fake-${stalled?.pid}.jsonl`)]);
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
