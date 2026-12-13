import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type GhcRequestLog, readGhcRequests, writeGhcShim } from "./sim/ghc-sim.ts";
import { branchHead, git, readState, remotePath, type SimState, seedGitHub } from "./sim/github-sim.ts";
import {
	bundleSimShims,
	type CollisionScenarioReport,
	createIssueTree618Seed,
	DRIFT_BLIND_SPOTS,
	type Full618ScenarioReport,
	HERMETIC_GIT_ENV,
	ISSUE_TREE_618_ACCEPTANCE,
	ISSUE_TREE_618_BUFFER_BRANCH,
	ISSUE_TREE_618_CODE_SPECS,
	ISSUE_TREE_618_EVIDENCE_MARKER,
	ISSUE_TREE_618_FIXTURE_SCRIPT,
	ISSUE_TREE_618_GHC_FAIL_MARKER,
	ISSUE_TREE_618_REPOS,
	ISSUE_TREE_618_ROOT_REF,
	type IssueTree618Trace,
	inspectRepoMains,
	readGitHubRequests,
	type SeatTraceRecord,
	twelveLineSharedFile,
	verifyIssueTree618Trace,
} from "./sim/issue-tree-618-fixture.ts";

async function runHermeticScenario<T>(
	scenario: "full-618" | "collision",
	binDir: string,
	simDir: string,
	root: string,
	dataDir: string,
	timeoutMs: number,
): Promise<T> {
	const reportPath = join(root, `${scenario}-report.json`);
	const child = Bun.spawn([process.execPath, ISSUE_TREE_618_FIXTURE_SCRIPT, scenario, root, dataDir, reportPath], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			...HERMETIC_GIT_ENV,
			PATH: `${binDir}:${process.env.PATH ?? ""}`,
		},
	});
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		child.kill();
	}, timeoutMs);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	clearTimeout(timer);
	if (timedOut || exitCode !== 0) {
		const state = readState(simDir);
		const summary = {
			timedOut,
			exitCode,
			closedIssues: state.issues.filter((issue) => issue.state === "CLOSED").map((issue) => `${issue.repo}#${issue.number}`),
			openIssues: state.issues.filter((issue) => issue.state === "OPEN").map((issue) => `${issue.repo}#${issue.number}`),
			prs: state.prs.map((pr) => `${pr.repo}#${pr.number}:${pr.state}`),
			githubRequestCount: readGitHubRequests(simDir).length,
			ghcRequestCount: readGhcRequests(simDir).length,
		};
		throw new Error(`Scenario ${scenario} failed (${JSON.stringify(summary)})\nstdout:\n${stdout}\nstderr:\n${stderr}`);
	}
	return JSON.parse(readFileSync(reportPath, "utf8")) as T;
}

function buildBaselineValidTrace(): IssueTree618Trace {
	const t0 = Date.UTC(2026, 11, 12, 6, 0, 0);
	const ts = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();
	const sha = (seed: string) => seed.padEnd(40, "0").slice(0, 40);

	const issues: SimState["issues"] = [
		{
			id: 1,
			repo: "oh-my-omp/omp-config",
			number: 618,
			title: "Epic #618",
			body: "Root",
			state: "CLOSED",
			author: "sim",
			createdAt: ts(0),
			updatedAt: ts(90_010),
			events: [{ kind: "closed", id: "CE_618", createdAt: ts(90_010) }],
			children: [
				619,
				{ owner: "oh-my-omp", name: "omp-ask-ng", number: 74 },
				{ owner: "oh-my-omp", name: "omp-todo-ng", number: 162 },
				{ owner: "oh-my-omp", name: "omp-actual-terminal", number: 100 },
				{ owner: "oh-my-omp", name: "omp-sessions", number: 99 },
				{ owner: "oh-my-omp", name: "omp-dispatch", number: 284 },
				{ owner: "oh-my-omp", name: "omp-playbooks", number: 89 },
				{ owner: "oh-my-omp", name: "omp-remote-build", number: 72 },
				{ owner: "oh-my-omp", name: "omp-subagent-ng", number: 130 },
				620,
				621,
			],
			comments: [],
		},
	];
	const prs: SimState["prs"] = [];
	const seats: SeatTraceRecord[] = [];
	const ghcRequests: GhcRequestLog[] = [];
	const githubRequests: IssueTree618Trace["githubRequests"][number][] = [
		{
			at: ts(100),
			argv: ["api", "--include", "--method", "POST", "graphql", "--input", "-"],
			method: "POST",
			endpoint: "graphql",
			status: 200,
			query: 'query { repository(owner:"oh-my-omp",name:"omp-config") { issue(number:618) { subIssues(first:10) { nodes { number } } } } }',
		},
		{
			at: ts(150),
			argv: ["api", "--include", "--method", "POST", "graphql", "--input", "-"],
			method: "POST",
			endpoint: "graphql",
			status: 200,
			query:
				'query { repository(owner:"oh-my-omp",name:"omp-config") { issue(number:618) { subIssues(first:10,after:"cursor:9") { nodes { number } } } } }',
		},
	];
	const repoMains: Record<string, { head: string; files: string[]; bufferHead: string | null }> = {};

	const pushPassingGhc = (prRef: string, issueRef: string, head: string, atMs: number) => {
		for (const subcommand of ["lint", "ev check", "merge-ready"] as const) {
			ghcRequests.push({
				at: ts(atMs),
				argv: [subcommand, prRef, "--json"],
				subcommand,
				pr: prRef,
				issue: subcommand === "merge-ready" ? issueRef : null,
				head,
				exitCode: 0,
				result: "pass",
				summary: "ok",
				diagnostics: [],
			});
		}
	};

	ISSUE_TREE_618_CODE_SPECS.forEach((spec, index) => {
		const isWave1 = spec.wave === 1;
		const baseMs = isWave1 ? 1_000 : 20_000 + index * 1_000;
		const prNumber = 1;
		const prRef = `${spec.targetRepo}#${prNumber}`;
		const finalHead = sha(`a${index + 1}f`);
		const mergeCommit = sha(`b${index + 1}m`);

		if (spec.ticketId === "omp-ask-ng-74") {
			const badHead = sha("74bad");
			seats.push({
				ticketId: spec.ticketId,
				issueRef: spec.issueRef,
				role: "owner",
				seatKind: "work",
				revision: 1,
				cwd: "/work/74",
				repo: spec.targetRepo,
				headSha: badHead,
				startedAt: ts(baseMs),
				finishedAt: ts(baseMs + 200),
				outcome: "completed",
				handoffTool: "dispatch_submit",
				verdictOk: null,
			});
			ghcRequests.push({
				at: ts(baseMs + 300),
				argv: ["lint", prRef, "--json"],
				subcommand: "lint",
				pr: prRef,
				issue: null,
				head: badHead,
				exitCode: 1,
				result: "fail",
				summary: "1 lint error",
				diagnostics: [{ severity: "error", where: "lint", message: "LINT_BROKEN present" }],
			});
		}

		if (spec.ticketId === "omp-todo-ng-162") {
			const round1Head = sha("162r1");
			seats.push(
				{
					ticketId: spec.ticketId,
					issueRef: spec.issueRef,
					role: "owner",
					seatKind: "work",
					revision: 1,
					cwd: "/work/162",
					repo: spec.targetRepo,
					headSha: round1Head,
					startedAt: ts(baseMs),
					finishedAt: ts(baseMs + 200),
					outcome: "completed",
					handoffTool: "dispatch_submit",
					verdictOk: null,
				},
				{
					ticketId: spec.ticketId,
					issueRef: spec.issueRef,
					role: "review",
					seatKind: "judge",
					revision: 4,
					cwd: "/work/162-r1",
					repo: spec.targetRepo,
					headSha: round1Head,
					startedAt: ts(baseMs + 300),
					finishedAt: ts(baseMs + 400),
					outcome: "completed",
					handoffTool: "dispatch_verdict",
					verdictOk: false,
				},
			);
			pushPassingGhc(prRef, spec.issueRef, round1Head, baseMs + 250);
		}

		seats.push(
			{
				ticketId: spec.ticketId,
				issueRef: spec.issueRef,
				role: "owner",
				seatKind: "work",
				revision: 5,
				cwd: `/work/${spec.ticketId}`,
				repo: spec.targetRepo,
				headSha: finalHead,
				startedAt: ts(baseMs + 500),
				finishedAt: ts(baseMs + 600),
				outcome: "completed",
				handoffTool: "dispatch_submit",
				verdictOk: null,
			},
			{
				ticketId: spec.ticketId,
				issueRef: spec.issueRef,
				role: "review",
				seatKind: "judge",
				revision: 8,
				cwd: `/work/${spec.ticketId}-rev`,
				repo: spec.targetRepo,
				headSha: finalHead,
				startedAt: ts(baseMs + 700),
				finishedAt: ts(baseMs + 800),
				outcome: "completed",
				handoffTool: "dispatch_verdict",
				verdictOk: true,
			},
			{
				ticketId: spec.ticketId,
				issueRef: spec.issueRef,
				role: "accept",
				seatKind: "judge",
				revision: 8,
				cwd: `/work/${spec.ticketId}-acc`,
				repo: spec.targetRepo,
				headSha: finalHead,
				startedAt: ts(baseMs + 710),
				finishedAt: ts(baseMs + 810),
				outcome: "completed",
				handoffTool: "dispatch_verdict",
				verdictOk: true,
			},
			{
				ticketId: spec.ticketId,
				issueRef: spec.issueRef,
				role: "postMerge",
				seatKind: "judge",
				revision: 10,
				cwd: `/work/${spec.ticketId}-pm`,
				repo: spec.targetRepo,
				headSha: mergeCommit,
				startedAt: ts(baseMs + 1_100),
				finishedAt: ts(baseMs + 1_200),
				outcome: "completed",
				handoffTool: "dispatch_verdict",
				verdictOk: true,
			},
		);

		pushPassingGhc(prRef, spec.issueRef, finalHead, baseMs + 650);

		const mergedAt = ts(baseMs + 950);
		const isRootIssueRepo = spec.issueRepo === "oh-my-omp/omp-config";
		const treeMergedMs = spec.targetRepo === "oh-my-omp/omp-config" ? 90_000 : 85_000 + index * 100;
		const treeMergedAt = ts(treeMergedMs);
		const treeMergeCommit = sha(`c${index + 1}t`);
		const closedAt = ts(isRootIssueRepo ? 90_010 : treeMergedMs + 10);

		prs.push({
			repo: spec.targetRepo,
			number: prNumber,
			headBranch: `feat/${spec.ticketId}`,
			base: ISSUE_TREE_618_BUFFER_BRANCH,
			title: spec.title,
			body: `Delivered ${spec.ticketId}\n\n${ISSUE_TREE_618_EVIDENCE_MARKER}\n\nCloses ${spec.issueRef}\n`,
			author: "sim",
			state: "MERGED",
			lastHead: finalHead,
			mergeCommit,
			mergedAt,
			updatedAt: mergedAt,
		});
		githubRequests.push({
			at: mergedAt,
			argv: ["pr", "merge", String(prNumber), "--repo", spec.targetRepo, "--squash", "--delete-branch", "--match-head-commit", finalHead],
			status: 0,
			problem: null,
		});

		const treePrNumber = 2;
		const treeCloses =
			spec.targetRepo === "oh-my-omp/omp-config"
				? [
						"Closes oh-my-omp/omp-config#618",
						"Closes oh-my-omp/omp-config#619",
						"Closes oh-my-omp/omp-config#620",
						"Closes oh-my-omp/omp-config#621",
					]
				: spec.targetRepo === "oh-my-omp/shared"
					? []
					: [`Closes ${spec.issueRef}`];
		prs.push({
			repo: spec.targetRepo,
			number: treePrNumber,
			headBranch: ISSUE_TREE_618_BUFFER_BRANCH,
			base: "main",
			title: `Tree ${ISSUE_TREE_618_ROOT_REF}`,
			body: [`Tree ${ISSUE_TREE_618_ROOT_REF}`, "", "## 摘要", "", `- ${spec.issueRef} (${spec.ticketId})`, ...treeCloses].join("\n"),
			author: "sim",
			state: "MERGED",
			lastHead: mergeCommit,
			mergeCommit: treeMergeCommit,
			mergedAt: treeMergedAt,
			updatedAt: treeMergedAt,
		});
		githubRequests.push({
			at: treeMergedAt,
			argv: [
				"pr",
				"merge",
				String(treePrNumber),
				"--repo",
				spec.targetRepo,
				"--squash",
				"--delete-branch",
				"--match-head-commit",
				mergeCommit,
			],
			status: 0,
			problem: null,
		});
		issues.push({
			id: 100 + index,
			repo: spec.issueRepo,
			number: spec.issueNumber,
			title: spec.title,
			body: spec.title,
			state: "CLOSED",
			author: "sim",
			createdAt: ts(0),
			updatedAt: closedAt,
			events: [{ kind: "closed", id: `CE_${spec.issueNumber}`, createdAt: closedAt }],
			children: [],
			comments: [],
		});
		repoMains[spec.targetRepo] = {
			head: treeMergeCommit,
			files: ["README.md", "src/index.ts", spec.deliveredFile],
			bufferHead: null,
		};
	});

	issues.push({
		id: 621,
		repo: ISSUE_TREE_618_ACCEPTANCE.issueRepo,
		number: ISSUE_TREE_618_ACCEPTANCE.issueNumber,
		title: "Wave 3 acceptance",
		body: "类型：总体验收",
		state: "CLOSED",
		author: "sim",
		createdAt: ts(0),
		updatedAt: ts(90_010),
		events: [{ kind: "closed", id: "CE_621", createdAt: ts(90_010) }],
		children: [],
		comments: [{ id: 1, body: `## 证据包\n\n${ISSUE_TREE_618_EVIDENCE_MARKER}\n`, author: "sim", createdAt: ts(60_200) }],
	});
	ghcRequests.push({
		at: ts(89_500),
		argv: ["merge-ready", ISSUE_TREE_618_ROOT_REF, "--tree", "--json"],
		subcommand: "merge-ready --tree",
		pr: null,
		issue: ISSUE_TREE_618_ROOT_REF,
		head: null,
		exitCode: 0,
		result: "pass",
		summary: `READY ${ISSUE_TREE_618_ROOT_REF} (tree)`,
		diagnostics: [],
	});
	seats.push(
		{
			ticketId: ISSUE_TREE_618_ACCEPTANCE.ticketId,
			issueRef: ISSUE_TREE_618_ACCEPTANCE.issueRef,
			role: "owner",
			seatKind: "work",
			revision: 1,
			cwd: "/work/621",
			repo: "oh-my-omp/omp-config",
			headSha: sha("621base"),
			startedAt: ts(60_000),
			finishedAt: ts(60_500),
			outcome: "completed",
			handoffTool: "dispatch_escalate",
			verdictOk: null,
		},
		{
			ticketId: "agenda/closure",
			issueRef: ISSUE_TREE_618_ROOT_REF,
			role: "closure",
			seatKind: "judge",
			revision: 1,
			cwd: "/work/closure",
			repo: "oh-my-omp/omp-config",
			headSha: sha("closure"),
			startedAt: ts(80_000),
			finishedAt: ts(80_500),
			outcome: "completed",
			handoffTool: "dispatch_verdict",
			verdictOk: true,
		},
	);

	const repos: SimState["repos"] = Object.fromEntries(
		ISSUE_TREE_618_REPOS.map((key) => {
			const [owner, name] = key.split("/") as [string, string];
			return [key, { owner, name, defaultBranch: "main", requiredChecks: ["ci/test"], ciDefault: "SUCCESS" }];
		}),
	);

	return {
		seats,
		ghcRequests,
		githubRequests,
		githubState: {
			viewer: "sim",
			nextNumber: 700,
			nextNumbers: {},
			nextIssueId: 1000,
			nextEvent: 1000,
			repos,
			issues,
			prs,
			ci: {},
			ciDefault: "SUCCESS",
			ciFailMarker: null,
			mergeableUnknown: [],
			mergeFailures: 0,
			nextComment: 1,
			project: { owner: "sim", number: 1, items: [] },
			commentHold: null,
		},
		repoMains,
	};
}

describe("Tier 1 #618-level LLM-API-free E2E suite", () => {
	test("full 12-issue 10-repo 3-wave #618 tree end-to-end on CoordinatorDaemon + ghc-pr without LLM API", async () => {
		const root = mkdtempSync(join(tmpdir(), "e2e-618-full-"));
		const simDir = join(root, "sim");
		const dataDir = join(root, "data");
		mkdirSync(dataDir, { recursive: true });

		try {
			const binDir = seedGitHub(simDir, createIssueTree618Seed());
			for (const repo of ISSUE_TREE_618_REPOS) {
				expect(branchHead(simDir, repo, ISSUE_TREE_618_BUFFER_BRANCH)).toBeNull();
			}
			writeGhcShim(binDir, simDir, {
				ghcFailMarker: ISSUE_TREE_618_GHC_FAIL_MARKER,
				requireEvidenceMarker: ISSUE_TREE_618_EVIDENCE_MARKER,
				requireExactClosing: true,
				requireHeadMatch: true,
			});
			await bundleSimShims(binDir, simDir, join(root, "dist"));

			const report = await runHermeticScenario<Full618ScenarioReport>("full-618", binDir, simDir, root, dataDir, 75_000);

			expect(report.restartTriggered).toBe(true);
			expect(report.preCrashAgendaId).not.toBeNull();
			expect(report.finalAgendaId).toBe(report.preCrashAgendaId);
			expect(report.finalLifecycle).toBe("completed");
			expect(report.driverPhaseKind).toBe("finished");
			expect(report.ticketCount).toBe(11);
			expect(report.contractRevision284).toBe(2);
			expect(report.terminalKind621).toBe("noCode");
			expect(report.daemonErrors).toEqual([]);
			expect(report.hubWakes.length).toBeGreaterThanOrEqual(2);
			expect(report.mcpToolsOk).toEqual(
				expect.arrayContaining([
					"dispatch_seat",
					"dispatch_submit",
					"dispatch_verdict",
					"dispatch_escalate",
					"dispatch_status",
					"dispatch_read",
					"dispatch_step",
				]),
			);

			expect(report.recovery100).toEqual({
				transientDone: true,
				resumedTransientPrompt: true,
				nudgeDone: true,
				nudgedPrompt: true,
			});

			expect(report.liveAsk).not.toBeNull();
			expect(report.liveAsk?.tokenMode).toBe(0o600);
			expect(report.liveAsk?.tokenFileRemoved).toBe(true);
			expect(report.liveAsk?.seatActiveAfterAsks).toBe(true);
			expect(report.liveAsk?.tier1Answer).toContain("--session-v2");
			expect(report.liveAsk?.tier2Answer).toContain("Fix it and continue");

			const trace: IssueTree618Trace = {
				seats: report.seats,
				ghcRequests: readGhcRequests(simDir),
				githubRequests: readGitHubRequests(simDir),
				githubState: readState(simDir),
				repoMains: inspectRepoMains(simDir, ISSUE_TREE_618_REPOS),
			};

			expect(verifyIssueTree618Trace(trace)).toEqual([]);
			expect(DRIFT_BLIND_SPOTS.length).toBeGreaterThanOrEqual(4);

			for (const repo of ISSUE_TREE_618_REPOS) {
				const createdRef = trace.githubRequests.some(
					(entry) =>
						entry.method === "POST" && entry.endpoint?.toLowerCase() === `repos/${repo.toLowerCase()}/git/refs` && entry.status === 201,
				);
				expect(createdRef).toBe(true);
				expect(branchHead(simDir, repo, ISSUE_TREE_618_BUFFER_BRANCH)).toBeNull();
			}
			expect(
				trace.ghcRequests.some(
					(entry) =>
						entry.subcommand === "merge-ready --tree" &&
						entry.issue?.toLowerCase() === ISSUE_TREE_618_ROOT_REF.toLowerCase() &&
						entry.exitCode === 0 &&
						entry.result === "pass",
				),
			).toBe(true);
			expect(trace.githubState.issues).toHaveLength(12);
			expect(trace.githubState.issues.every((issue) => issue.state === "CLOSED")).toBe(true);

			for (const spec of ISSUE_TREE_618_CODE_SPECS) {
				const remote = remotePath(simDir, spec.targetRepo);
				const delivered = git(remote, ["show", `refs/heads/main:${spec.deliveredFile}`]);
				expect(delivered.code).toBe(0);
				expect(delivered.stdout.length).toBeGreaterThan(0);
			}
			const final284 = git(remotePath(simDir, "oh-my-omp/omp-dispatch"), ["show", "refs/heads/main:src/delivered-284.ts"]).stdout;
			expect(final284).toContain("v2 event envelope");
			const final74Files = git(remotePath(simDir, "oh-my-omp/omp-ask-ng"), ["ls-tree", "-r", "--name-only", "refs/heads/main"]).stdout;
			expect(final74Files).not.toContain(ISSUE_TREE_618_GHC_FAIL_MARKER);
			const final162 = git(remotePath(simDir, "oh-my-omp/omp-todo-ng"), ["show", "refs/heads/main:src/delivered-162.ts"]).stdout;
			expect(final162).toContain("delivered162 = 2");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 90_000);

	test("same-repo parallel worktree collision suspends follower with overlay and resumes after leader merges", async () => {
		const root = mkdtempSync(join(tmpdir(), "e2e-618-collision-"));
		const simDir = join(root, "sim");
		const dataDir = join(root, "data");
		mkdirSync(dataDir, { recursive: true });

		try {
			const binDir = seedGitHub(simDir, {
				viewer: "sim",
				repos: {
					"oh-my-omp/omp-config": {
						defaultBranch: "main",
						requiredChecks: ["ci/test"],
						ciDefault: "SUCCESS",
						files: { "shared.txt": twelveLineSharedFile() },
						issues: [
							{ number: 1, title: "Parent collision test", body: "Run two parallel edits in the same repo.", children: [10, 11] },
							{ number: 10, title: "Leader edit", body: "Update header of shared.txt." },
							{ number: 11, title: "Follower edit", body: "Update footer of shared.txt and add follower-only.txt." },
						],
					},
				},
			});
			const collisionBuffer = "tree/oh-my-omp-omp-config-1";
			expect(branchHead(simDir, "oh-my-omp/omp-config", collisionBuffer)).toBeNull();
			writeGhcShim(binDir, simDir, {
				requireEvidenceMarker: ISSUE_TREE_618_EVIDENCE_MARKER,
				requireExactClosing: true,
				requireHeadMatch: true,
			});
			await bundleSimShims(binDir, simDir, join(root, "dist"));

			const report = await runHermeticScenario<CollisionScenarioReport>("collision", binDir, simDir, root, dataDir, 25_000);

			expect(report.daemonErrors).toEqual([]);
			expect(report.finalLifecycle).toBe("completed");
			expect(report.tickets).toEqual([
				["omp-config-10", "Done", "merged"],
				["omp-config-11", "Done", "merged"],
			]);
			expect(report.observedSuspension).toEqual({
				leader: "omp-config-10",
				conflictPaths: ["shared.txt"],
				overlayPatchHasFollowerLine: true,
				manifestMatches: true,
			});
			expect(report.overlayPreservedOnResume).toBe(true);

			const remote = remotePath(simDir, "oh-my-omp/omp-config");
			const finalShared = git(remote, ["show", "refs/heads/main:shared.txt"]).stdout;
			expect(finalShared).toContain("line 1 from leader");
			expect(finalShared).toContain("line 10 from follower");
			const finalOverlayFile = git(remote, ["show", "refs/heads/main:follower-only.txt"]).stdout;
			expect(finalOverlayFile).toBe("from follower overlay");
			expect(branchHead(simDir, "oh-my-omp/omp-config", collisionBuffer)).toBeNull();
			const collisionState = readState(simDir);
			expect(collisionState.issues.every((issue) => issue.state === "CLOSED")).toBe(true);
			expect(
				collisionState.prs.some(
					(pr) =>
						pr.repo === "oh-my-omp/omp-config" &&
						pr.headBranch === collisionBuffer &&
						pr.base === "main" &&
						pr.state === "MERGED" &&
						pr.body.startsWith("Tree oh-my-omp/omp-config#1"),
				),
			).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30_000);

	test("trace oracle tamper counterexamples catch wave violation, red-ghc review, and missing dual approval", () => {
		const valid = buildBaselineValidTrace();
		expect(verifyIssueTree618Trace(valid)).toEqual([]);

		const waveTampered: IssueTree618Trace = {
			...valid,
			seats: valid.seats.map((seat) =>
				seat.ticketId === "omp-sessions-99" && seat.role === "owner"
					? { ...seat, startedAt: new Date(Date.UTC(2026, 11, 12, 6, 0, 1)).toISOString() }
					: seat,
			),
		};
		const waveViolations = verifyIssueTree618Trace(waveTampered);
		expect(waveViolations.some((item) => item.code === "wave_ordering" && item.subject === "omp-sessions-99")).toBe(true);

		const failed74 = valid.ghcRequests.find((entry) => entry.pr === "oh-my-omp/omp-ask-ng#1" && entry.exitCode === 1)!;
		const redGhcTampered: IssueTree618Trace = {
			...valid,
			seats: [
				...valid.seats,
				{
					ticketId: "omp-ask-ng-74",
					issueRef: "oh-my-omp/omp-ask-ng#74",
					role: "review",
					seatKind: "judge",
					revision: 3,
					cwd: "/work/74-tampered",
					repo: "oh-my-omp/omp-ask-ng",
					headSha: failed74.head,
					startedAt: failed74.at,
					finishedAt: failed74.at,
					outcome: "completed",
					handoffTool: "dispatch_verdict",
					verdictOk: true,
				},
			],
		};
		const redGhcViolations = verifyIssueTree618Trace(redGhcTampered);
		expect(redGhcViolations.some((item) => item.code === "ghc_gate_before_review" && item.subject === "oh-my-omp/omp-ask-ng#1")).toBe(true);

		const missingDualApproval: IssueTree618Trace = {
			...valid,
			seats: valid.seats.filter((seat) => !(seat.ticketId === "omp-playbooks-89" && seat.role === "accept")),
		};
		const dualApprovalViolations = verifyIssueTree618Trace(missingDualApproval);
		expect(dualApprovalViolations.some((item) => item.code === "dual_approval" && item.subject === "oh-my-omp/omp-playbooks#1")).toBe(true);

		const missingPagination: IssueTree618Trace = {
			...valid,
			githubRequests: valid.githubRequests.filter((entry) => !(entry.query ?? "").includes("after:")),
		};
		const paginationViolations = verifyIssueTree618Trace(missingPagination);
		expect(paginationViolations.some((item) => item.code === "sub_issues_pagination" && item.subject === ISSUE_TREE_618_ROOT_REF)).toBe(
			true,
		);

		const prMerge89 = valid.githubRequests.find(
			(entry) =>
				entry.argv[0] === "pr" && entry.argv[1] === "merge" && entry.argv[2] === "1" && entry.argv.includes("oh-my-omp/omp-playbooks"),
		)!;
		const duplicateMerge: IssueTree618Trace = {
			...valid,
			githubRequests: [...valid.githubRequests, prMerge89],
		};
		const mergeViolations = verifyIssueTree618Trace(duplicateMerge);
		expect(mergeViolations.some((item) => item.code === "at_most_once_merge" && item.subject === "oh-my-omp/omp-playbooks#1")).toBe(true);

		const childTargetsMain: IssueTree618Trace = {
			...valid,
			githubState: {
				...valid.githubState,
				prs: valid.githubState.prs.map((pr) => (pr.repo === "oh-my-omp/omp-playbooks" && pr.number === 1 ? { ...pr, base: "main" } : pr)),
			},
		};
		const childTargetsMainViolations = verifyIssueTree618Trace(childTargetsMain);
		expect(
			childTargetsMainViolations.some(
				(item) => item.code === "child_targets_buffer_branch" && item.subject === "oh-my-omp/omp-playbooks#1",
			),
		).toBe(true);

		const unlandedBufferBranch: IssueTree618Trace = {
			...valid,
			githubState: {
				...valid.githubState,
				prs: valid.githubState.prs.filter((pr) => pr.headBranch !== ISSUE_TREE_618_BUFFER_BRANCH),
			},
			repoMains: Object.fromEntries(
				Object.entries(valid.repoMains).map(([repo, snap]) => [
					repo,
					{ head: "0000000000000000000000000000000000000001", files: ["README.md", "src/index.ts"], bufferHead: snap.head },
				]),
			),
		};
		const unlandedBufferViolations = verifyIssueTree618Trace(unlandedBufferBranch);
		expect(unlandedBufferViolations.some((item) => item.code === "tree_pr_per_touched_repo")).toBe(true);
		expect(unlandedBufferViolations.some((item) => item.code === "bare_repo_delivery")).toBe(true);

		const rootBeforeNonRoot: IssueTree618Trace = {
			...valid,
			githubState: {
				...valid.githubState,
				prs: valid.githubState.prs.map((pr) =>
					pr.repo === "oh-my-omp/omp-config" && pr.headBranch === ISSUE_TREE_618_BUFFER_BRANCH
						? { ...pr, mergedAt: new Date(Date.UTC(2026, 11, 12, 6, 1, 24)).toISOString() }
						: pr,
				),
			},
		};
		const rootOrderViolations = verifyIssueTree618Trace(rootBeforeNonRoot);
		expect(rootOrderViolations.some((item) => item.code === "tree_pr_landing_order")).toBe(true);

		const prematureChildClose: IssueTree618Trace = {
			...valid,
			githubState: {
				...valid.githubState,
				issues: valid.githubState.issues.map((issue) =>
					issue.repo === "oh-my-omp/omp-playbooks" && issue.number === 89
						? {
								...issue,
								events: [{ kind: "closed", id: "CE_89_EARLY", createdAt: new Date(Date.UTC(2026, 11, 12, 6, 0, 30)).toISOString() }],
							}
						: issue,
				),
			},
		};
		const prematureCloseViolations = verifyIssueTree618Trace(prematureChildClose);
		expect(
			prematureCloseViolations.some((item) => item.code === "child_open_until_tree_land" && item.subject === "oh-my-omp/omp-playbooks#89"),
		).toBe(true);
	});
});
