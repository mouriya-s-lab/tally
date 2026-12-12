import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGhcGate } from "../../src/ports/ghc-gate.ts";
import { createGitHubPort } from "../../src/ports/github.ts";
import { readGhcRequests, writeGhcPolicy, writeGhcShim } from "./ghc-sim.ts";
import { git, readState, remotePath, seedGitHub } from "./github-sim.ts";

async function withBinPath<T>(binDir: string, work: () => Promise<T>): Promise<T> {
	const previous = process.env.PATH ?? "";
	process.env.PATH = `${binDir}:${previous}`;
	try {
		return await work();
	} finally {
		process.env.PATH = previous;
	}
}

function pushBranchCommit(
	simDir: string,
	workRoot: string,
	repo: string,
	branch: string,
	files: Record<string, string | null>,
	base = "main",
): string {
	const cloneDir = join(
		workRoot,
		`clone-${repo.replaceAll("/", "-")}-${branch.replaceAll("/", "-")}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
	);
	mkdirSync(cloneDir, { recursive: true });
	const remote = remotePath(simDir, repo);
	git(cloneDir, ["clone", "--quiet", remote, "."]);
	const hasRemoteBranch = git(cloneDir, ["rev-parse", "--verify", "--quiet", `origin/${branch}`], true).code === 0;
	if (hasRemoteBranch) git(cloneDir, ["checkout", "--quiet", "-B", branch, `origin/${branch}`]);
	else git(cloneDir, ["checkout", "--quiet", "-B", branch, `origin/${base}`]);
	for (const [path, content] of Object.entries(files)) {
		if (content === null) rmSync(join(cloneDir, path), { force: true });
		else writeFileSync(join(cloneDir, path), content);
	}
	git(cloneDir, ["add", "-A"]);
	git(cloneDir, ["commit", "--quiet", "-m", `update ${branch}`]);
	git(cloneDir, ["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`]);
	return git(cloneDir, ["rev-parse", "HEAD"]).stdout;
}

describe("github-sim multi-repo, pagination, cross-repo closing, and ghc-sim", () => {
	test("paginates a 12-issue 10-repo #618 topology across 2 pages and returns cross-repo sub-issue repositories", async () => {
		const root = mkdtempSync(join(tmpdir(), "github-sim-618-"));
		const simDir = join(root, "github");
		try {
			const binDir = seedGitHub(simDir, {
				viewer: "sim",
				repos: {
					"oh-my-omp/omp-config": {
						files: { "README.md": "# omp-config\n" },
						issues: [
							{
								number: 618,
								title: "Epic #618",
								body: "Cross-repo rollout tracking issue.",
								children: [
									619,
									620,
									621,
									{ owner: "oh-my-omp", name: "omp-ask-ng", number: 74 },
									{ owner: "oh-my-omp", name: "omp-dispatch", number: 284 },
									{ owner: "oh-my-omp", name: "shared", number: 12 },
									{ owner: "oh-my-omp", name: "omp-memory", number: 31 },
									{ owner: "oh-my-omp", name: "omp-git", number: 45 },
									{ owner: "oh-my-omp", name: "omp-notify", number: 18 },
									{ owner: "oh-my-omp", name: "omp-hooks", number: 9 },
									{ owner: "oh-my-omp", name: "omp-web", number: 52 },
								],
							},
							{ number: 619, title: "Config 619", body: "Config task 619." },
							{ number: 620, title: "Config 620", body: "Config task 620." },
							{ number: 621, title: "Config 621", body: "Config task 621." },
						],
					},
					"oh-my-omp/omp-ask-ng": {
						files: { "src/ask.ts": "export const ask = 1;\n" },
						issues: [{ number: 74, title: "Ask 74", body: "Ask task 74." }],
					},
					"oh-my-omp/omp-dispatch": {
						files: { "src/dispatch.ts": "export const dispatch = 1;\n" },
						issues: [{ number: 284, title: "Dispatch 284", body: "Dispatch task 284." }],
					},
					"oh-my-omp/shared": {
						files: { "src/shared.ts": "export const shared = 1;\n" },
						issues: [{ number: 12, title: "Shared 12", body: "Shared task 12." }],
					},
					"oh-my-omp/omp-memory": {
						files: { "src/memory.ts": "export const memory = 1;\n" },
						issues: [{ number: 31, title: "Memory 31", body: "Memory task 31." }],
					},
					"oh-my-omp/omp-git": {
						files: { "src/git.ts": "export const gitUtil = 1;\n" },
						issues: [{ number: 45, title: "Git 45", body: "Git task 45." }],
					},
					"oh-my-omp/omp-notify": {
						files: { "src/notify.ts": "export const notify = 1;\n" },
						issues: [{ number: 18, title: "Notify 18", body: "Notify task 18." }],
					},
					"oh-my-omp/omp-hooks": {
						files: { "src/hooks.ts": "export const hooks = 1;\n" },
						issues: [{ number: 9, title: "Hooks 9", body: "Hooks task 9." }],
					},
					"oh-my-omp/omp-web": {
						files: { "src/web.ts": "export const web = 1;\n" },
						issues: [{ number: 52, title: "Web 52", body: "Web task 52." }],
					},
					"oh-my-omp/omp-docs": {
						files: { "docs/index.md": "# docs\n" },
					},
				},
			});

			const state = readState(simDir);
			expect(Object.keys(state.repos)).toHaveLength(10);
			expect(state.issues).toHaveLength(12);
			expect(state.nextNumbers["oh-my-omp/omp-config"]).toBe(622);
			expect(state.nextNumbers["oh-my-omp/omp-ask-ng"]).toBe(75);
			expect(state.nextNumbers["oh-my-omp/omp-docs"]).toBe(1);

			await withBinPath(binDir, async () => {
				const github = createGitHubPort();
				const rootIssue = await github.issue({ repo: { owner: "oh-my-omp", name: "omp-config" }, number: 618 });
				expect(rootIssue.ok).toBe(true);
				if (!rootIssue.ok) return;
				expect(rootIssue.value.children).toEqual([
					{ repo: { owner: "oh-my-omp", name: "omp-config" }, number: 619 },
					{ repo: { owner: "oh-my-omp", name: "omp-config" }, number: 620 },
					{ repo: { owner: "oh-my-omp", name: "omp-config" }, number: 621 },
					{ repo: { owner: "oh-my-omp", name: "omp-ask-ng" }, number: 74 },
					{ repo: { owner: "oh-my-omp", name: "omp-dispatch" }, number: 284 },
					{ repo: { owner: "oh-my-omp", name: "shared" }, number: 12 },
					{ repo: { owner: "oh-my-omp", name: "omp-memory" }, number: 31 },
					{ repo: { owner: "oh-my-omp", name: "omp-git" }, number: 45 },
					{ repo: { owner: "oh-my-omp", name: "omp-notify" }, number: 18 },
					{ repo: { owner: "oh-my-omp", name: "omp-hooks" }, number: 9 },
					{ repo: { owner: "oh-my-omp", name: "omp-web" }, number: 52 },
				]);
			});

			const requests = readFileSync(join(simDir, "requests.jsonl"), "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as { query?: string; unhandled?: boolean });
			expect(requests.some((entry) => entry.unhandled === true)).toBe(false);
			const subIssueQueries = requests.map((entry) => entry.query ?? "").filter((query) => query.includes("subIssues("));
			expect(subIssueQueries).toHaveLength(2);
			expect(subIssueQueries[0]).toContain("subIssues(first:10)");
			expect(subIssueQueries[1]).toContain('subIssues(first:10,after:"cursor:9")');

			const direct = Bun.spawnSync([join(binDir, "gh"), "api", "--include", "--method", "POST", "graphql", "--input", "-"], {
				stdin: Buffer.from(
					JSON.stringify({
						query:
							'query { repository(owner:"oh-my-omp",name:"omp-config") { issue(number:618) { subIssues(first:10) { pageInfo { hasNextPage endCursor } nodes { number repository { name owner { login } } } } } } }',
					}),
				),
			});
			expect(direct.exitCode).toBe(0);
			const rawOutput = direct.stdout.toString();
			const body = JSON.parse(rawOutput.slice(rawOutput.indexOf("\r\n\r\n") + 4)) as {
				data: {
					repository: {
						issue: {
							subIssues: {
								pageInfo: { hasNextPage: boolean; endCursor: string | null };
								nodes: { number: number; repository: { name: string; owner: { login: string } } }[];
							};
						};
					};
				};
			};
			expect(body.data.repository.issue.subIssues.pageInfo).toEqual({ hasNextPage: true, endCursor: "cursor:9" });
			expect(body.data.repository.issue.subIssues.nodes).toHaveLength(10);
			expect(body.data.repository.issue.subIssues.nodes[3]).toEqual({
				number: 74,
				repository: { name: "omp-ask-ng", owner: { login: "oh-my-omp" } },
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("links and closes cross-repo issues when a PR in another repo merges", async () => {
		const root = mkdtempSync(join(tmpdir(), "github-sim-xrepo-"));
		const simDir = join(root, "github");
		const workRoot = join(root, "work");
		mkdirSync(workRoot, { recursive: true });
		try {
			const binDir = seedGitHub(simDir, {
				viewer: "sim",
				repos: {
					"oh-my-omp/omp-config": {
						files: { "config.json": "{}\n" },
						issues: [{ number: 619, title: "Cross-repo target", body: "Needs shared change." }],
					},
					"oh-my-omp/shared": {
						files: { "lib.ts": "export const version = 1;\n" },
						requiredChecks: ["ci/test"],
						ciDefault: "SUCCESS",
					},
				},
			});

			const sharedRepo = { owner: "oh-my-omp", name: "shared" };
			const configRepo = { owner: "oh-my-omp", name: "omp-config" };
			const configIssue = { repo: configRepo, number: 619 };
			const head = pushBranchCommit(simDir, workRoot, "oh-my-omp/shared", "feat/close-619", {
				"lib.ts": "export const version = 2;\n",
			});

			await withBinPath(binDir, async () => {
				const github = createGitHubPort();
				const created = await github.createPr({
					headRepo: sharedRepo,
					branch: "feat/close-619",
					head,
					target: { repo: sharedRepo, base: "main" },
					title: "Implement shared change for #619",
					body: "Updates shared library.\n\nCloses oh-my-omp/omp-config#619\n",
				});
				expect(created.ok).toBe(true);
				if (!created.ok) return;
				expect(created.value).toEqual({ repo: sharedRepo, number: 1 });

				const facts = await github.facts(
					{
						issues: [configIssue],
						prs: [],
						repos: [{ repo: configRepo, bases: ["main"] }],
						branches: [],
						commits: [],
						checkRuns: [],
						creations: [],
					},
					"cross-repo link check",
				);
				expect(facts.ok).toBe(true);
				if (!facts.ok) return;
				expect(facts.value.links).toEqual([{ issue: configIssue, pr: created.value }]);
				expect(facts.value.prs).toHaveLength(1);
				expect(facts.value.prs[0]?.ref).toEqual(created.value);
				expect(facts.value.prs[0]?.closes).toEqual([configIssue]);

				const merged = await github.mergePr(created.value, head);
				expect(merged.ok).toBe(true);

				const after = await github.issue(configIssue);
				expect(after.ok).toBe(true);
				if (!after.ok) return;
				expect(after.value.state).toBe("closed");
				expect(after.value.lastClose).not.toBeNull();
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("creates issues via REST, attaches cross-repo sub-issues, comments, and repo-qualifies project items", async () => {
		const root = mkdtempSync(join(tmpdir(), "github-sim-rest-"));
		const simDir = join(root, "github");
		try {
			const binDir = seedGitHub(simDir, {
				viewer: "sim",
				repos: {
					"oh-my-omp/omp-config": {
						files: { "README.md": "root\n" },
						issues: [{ number: 618, title: "Root", body: "Parent issue." }],
					},
					"oh-my-omp/omp-docs": {
						files: { "README.md": "docs\n" },
					},
				},
			});

			const configRepo = { owner: "oh-my-omp", name: "omp-config" };
			const docsRepo = { owner: "oh-my-omp", name: "omp-docs" };

			await withBinPath(binDir, async () => {
				const github = createGitHubPort({ meerkat: { owner: "sim", number: 1, statusField: "Status" } });
				const since = Date.now() - 60_000;
				const created = await github.createIssue({
					repo: docsRepo,
					title: "Document #618 rollout",
					body: "Add docs for multi-repo rollout.",
				});
				expect(created.ok).toBe(true);
				if (!created.ok) return;
				expect(created.value).toEqual({ repo: docsRepo, number: 1 });

				const discovered = await github.issuesCreatedSince(docsRepo, since);
				expect(discovered.ok).toBe(true);
				if (!discovered.ok) return;
				expect(discovered.value.map((item) => item.issue)).toEqual([created.value]);
				expect(discovered.value[0]?.title).toBe("Document #618 rollout");

				const attached = await github.addSubIssue({ repo: configRepo, number: 618 }, created.value);
				expect(attached.ok).toBe(true);

				const parent = await github.issue({ repo: configRepo, number: 618 });
				expect(parent.ok).toBe(true);
				if (!parent.ok) return;
				expect(parent.value.children).toEqual([created.value]);

				const commented = await github.comment(created.value, "Rollout started.");
				expect(commented.ok).toBe(true);

				expect((await github.setProjectField({ repo: configRepo, number: 618 }, "status", "In Progress")).ok).toBe(true);
				expect((await github.setProjectField(created.value, "status", "Done")).ok).toBe(true);

				const directComment = Bun.spawnSync([join(binDir, "gh"), "api", "--include", "--method", "POST", "graphql", "--input", "-"], {
					stdin: Buffer.from(
						JSON.stringify({
							query:
								'query { repository(owner:"oh-my-omp",name:"omp-docs") { issue(number:1) { comments(first:10) { nodes { body url author { login } } } } } }',
						}),
					),
				});
				expect(directComment.exitCode).toBe(0);
				const text = directComment.stdout.toString();
				const parsed = JSON.parse(text.slice(text.indexOf("\r\n\r\n") + 4)) as {
					data: {
						repository: {
							issue: { comments: { nodes: { body: string; url: string; author: { login: string } }[] } };
						};
					};
				};
				expect(parsed.data.repository.issue.comments.nodes).toEqual([
					{
						body: "Rollout started.",
						url: expect.stringMatching(/^https:\/\/github\.com\/oh-my-omp\/omp-docs\/issues\/1#issuecomment-\d+$/),
						author: { login: "sim" },
					},
				]);
			});

			const state = readState(simDir);
			expect(state.project.items.map((item) => item.id)).toEqual(["PVTI_oh-my-omp/omp-config#618", "PVTI_oh-my-omp/omp-docs#1"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("runs createGhcGate through ghc-sim for fail (1), pass (0), and unknown (2) and logs traces to ghc-requests.jsonl", async () => {
		const root = mkdtempSync(join(tmpdir(), "ghc-sim-gate-"));
		const simDir = join(root, "github");
		const workRoot = join(root, "work");
		mkdirSync(workRoot, { recursive: true });
		try {
			const binDir = seedGitHub(simDir, {
				viewer: "sim",
				repos: {
					"oh-my-omp/omp-config": {
						files: { "config.ts": "export const a = 1;\n" },
						issues: [{ number: 619, title: "Config 619", body: "Needs verified PR." }],
					},
					"oh-my-omp/shared": {
						files: { "shared.ts": "export const s = 1;\n" },
					},
				},
			});
			const ghcBin = writeGhcShim(binDir, simDir, {
				ghcFailMarker: "LINT_BROKEN",
				requireEvidenceMarker: "<!-- evidence:ok -->",
			});

			const sharedRepo = { owner: "oh-my-omp", name: "shared" };
			const configIssue = { repo: { owner: "oh-my-omp", name: "omp-config" }, number: 619 };
			const badHead = pushBranchCommit(simDir, workRoot, "oh-my-omp/shared", "feat/ghc-check", {
				"shared.ts": "export const s = 2;\n",
				LINT_BROKEN: "fail\n",
			});

			await withBinPath(binDir, async () => {
				const github = createGitHubPort();
				const gate = createGhcGate({ ghc: ghcBin });
				const created = await github.createPr({
					headRepo: sharedRepo,
					branch: "feat/ghc-check",
					head: badHead,
					target: { repo: sharedRepo, base: "main" },
					title: "Add shared change",
					body: "Initial draft.\n\nCloses oh-my-omp/omp-config#619\n",
				});
				expect(created.ok).toBe(true);
				if (!created.ok) return;
				const prRef = created.value;

				const failing = await gate.probe({ pr: prRef, issue: configIssue, head: badHead });
				expect(failing.pr).toEqual(prRef);
				expect(failing.head).toBe(badHead);
				expect(failing.result.kind).toBe("failing");
				if (failing.result.kind === "failing") {
					expect(failing.result.diagnostics.map((item) => item.check)).toEqual(["lint", "evidence"]);
				}

				const fixedHead = pushBranchCommit(simDir, workRoot, "oh-my-omp/shared", "feat/ghc-check", {
					"shared.ts": "export const s = 3;\n",
					LINT_BROKEN: null,
				});
				const edited = await github.editPr(prRef, {
					headRepo: sharedRepo,
					branch: "feat/ghc-check",
					head: fixedHead,
					target: { repo: sharedRepo, base: "main" },
					title: "Add shared change",
					body: "Verified change.\n\n<!-- evidence:ok -->\n\nCloses oh-my-omp/omp-config#619\n",
				});
				expect(edited.ok).toBe(true);

				const passing = await gate.probe({ pr: prRef, issue: configIssue, head: fixedHead });
				expect(passing).toEqual({ pr: prRef, head: fixedHead, result: { kind: "passing" } });

				const viaPath = Bun.spawnSync(
					[
						process.execPath,
						"-e",
						`import { createGhcGate } from ${JSON.stringify(join(import.meta.dir, "../../src/ports/ghc-gate.ts"))}; const out = await createGhcGate().probe(${JSON.stringify({ pr: prRef, issue: configIssue, head: fixedHead })}); process.stdout.write(JSON.stringify(out));`,
					],
					{ env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` } },
				);
				expect(viaPath.exitCode).toBe(0);
				expect(JSON.parse(viaPath.stdout.toString())).toEqual({ pr: prRef, head: fixedHead, result: { kind: "passing" } });

				const badMergeReady = await gate.probe({
					pr: prRef,
					issue: { repo: { owner: "oh-my-omp", name: "omp-config" }, number: 620 },
					head: fixedHead,
				});
				expect(badMergeReady.result.kind).toBe("failing");
				if (badMergeReady.result.kind === "failing") {
					expect(badMergeReady.result.diagnostics).toEqual([
						{
							check: "mergeReady",
							where: "identity",
							message: "PR body must contain exactly one closing reference for oh-my-omp/omp-config#620",
						},
					]);
				}

				writeGhcPolicy(simDir, {
					unknownChecks: ["lint"],
					unknownReason: "ghc backend unavailable",
				});
				const unknown = await gate.probe({ pr: prRef, issue: configIssue, head: fixedHead });
				expect(unknown).toEqual({
					pr: prRef,
					head: fixedHead,
					result: { kind: "unknown", reason: "ghc lint exited 2: ghc backend unavailable" },
				});
			});

			const trace = readGhcRequests(simDir);
			expect(trace).toHaveLength(15);
			expect(trace.filter((entry) => entry.subcommand === "lint")).toHaveLength(5);
			expect(trace.filter((entry) => entry.subcommand === "ev check")).toHaveLength(5);
			expect(trace.filter((entry) => entry.subcommand === "merge-ready")).toHaveLength(5);
			expect(trace.some((entry) => entry.exitCode === 0 && entry.result === "pass")).toBe(true);
			expect(trace.some((entry) => entry.exitCode === 1 && entry.result === "fail")).toBe(true);
			expect(trace.some((entry) => entry.exitCode === 2 && entry.result === "unknown")).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);
});
