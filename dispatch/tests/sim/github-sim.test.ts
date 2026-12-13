import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGitHubPort } from "../../src/ports/github.ts";
import { branchHead, git, readState, remotePath, seedGitHub } from "./github-sim.ts";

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

describe("github-sim multi-repo, pagination, cross-repo closing, and landing PRs", () => {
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

	test("omits closingIssuesReferences on non-default branches and populates them on defaultBranch, supporting openPrsByHead", async () => {
		const root = mkdtempSync(join(tmpdir(), "github-sim-nondefault-"));
		const simDir = join(root, "github");
		const workRoot = join(root, "work");
		mkdirSync(workRoot, { recursive: true });
		try {
			const binDir = seedGitHub(simDir, {
				viewer: "sim",
				repos: {
					"oh-my-omp/omp-config": {
						files: { "config.ts": "export const v = 1;\n" },
						issues: [
							{ number: 618, title: "Epic #618", body: "Root issue.", children: [619] },
							{ number: 619, title: "Child #619", body: "Child issue." },
						],
					},
				},
			});
			const configRepo = { owner: "oh-my-omp", name: "omp-config" };
			const rootIssue = { repo: configRepo, number: 618 };
			const childIssue = { repo: configRepo, number: 619 };
			const buffer = "tree/oh-my-omp-omp-config-618";
			const mainSha = branchHead(simDir, "oh-my-omp/omp-config", "main")!;

			const createRef = Bun.spawnSync(
				[join(binDir, "gh"), "api", "--include", "--method", "POST", "repos/oh-my-omp/omp-config/git/refs", "--input", "-"],
				{ stdin: Buffer.from(JSON.stringify({ ref: `refs/heads/${buffer}`, sha: mainSha })) },
			);
			expect(createRef.exitCode).toBe(0);

			const childHead = pushBranchCommit(
				simDir,
				workRoot,
				"oh-my-omp/omp-config",
				"feat/619",
				{ "child.ts": "export const c = 1;\n" },
				buffer,
			);

			await withBinPath(binDir, async () => {
				const github = createGitHubPort();
				const childPr = await github.createPr({
					headRepo: configRepo,
					branch: "feat/619",
					head: childHead,
					target: { repo: configRepo, base: buffer },
					title: "Deliver #619",
					body: "Closes oh-my-omp/omp-config#619\n",
				});
				expect(childPr.ok).toBe(true);
				if (!childPr.ok) return;

				const childFacts = await github.facts(
					{
						issues: [childIssue],
						prs: [childPr.value],
						repos: [{ repo: configRepo, bases: ["main", buffer] }],
						branches: [],
						commits: [],
						checkRuns: [],
						creations: [],
					},
					"non-default base check",
				);
				expect(childFacts.ok).toBe(true);
				if (!childFacts.ok) return;
				expect(childFacts.value.links).toEqual([]);
				expect(childFacts.value.prs[0]?.closes).toEqual([]);

				const foundChildPrs = await github.openPrsByHead(configRepo, "feat/619", { repo: configRepo, base: buffer });
				expect(foundChildPrs.ok).toBe(true);
				if (!foundChildPrs.ok) return;
				expect(foundChildPrs.value.map((item) => item.ref)).toEqual([childPr.value]);
				expect(foundChildPrs.value[0]?.closes).toEqual([]);

				const bufferHead = pushBranchCommit(
					simDir,
					workRoot,
					"oh-my-omp/omp-config",
					buffer,
					{ "child.ts": "export const c = 1;\n" },
					buffer,
				);
				const treePr = await github.createPr({
					headRepo: configRepo,
					branch: buffer,
					head: bufferHead,
					target: { repo: configRepo, base: "main" },
					title: "Land tree #618",
					body: "Tree oh-my-omp/omp-config#618\n\nCloses oh-my-omp/omp-config#618\nCloses oh-my-omp/omp-config#619\n",
				});
				expect(treePr.ok).toBe(true);
				if (!treePr.ok) return;

				const treeFacts = await github.facts(
					{
						issues: [rootIssue, childIssue],
						prs: [treePr.value],
						repos: [{ repo: configRepo, bases: ["main"] }],
						branches: [],
						commits: [],
						checkRuns: [],
						creations: [],
					},
					"default base tree check",
				);
				expect(treeFacts.ok).toBe(true);
				if (!treeFacts.ok) return;
				expect(treeFacts.value.prs[0]?.closes).toEqual([rootIssue, childIssue]);
				expect(treeFacts.value.links).toEqual([
					{ issue: rootIssue, pr: treePr.value },
					{ issue: childIssue, pr: treePr.value },
				]);

				const foundTreePrs = await github.openPrsByHead(configRepo, buffer, { repo: configRepo, base: "main" });
				expect(foundTreePrs.ok).toBe(true);
				if (!foundTreePrs.ok) return;
				expect(foundTreePrs.value.map((item) => item.ref)).toEqual([treePr.value]);
				expect(foundTreePrs.value[0]?.closes).toEqual([rootIssue, childIssue]);
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("creates buffer branches via POST git/refs, rejects duplicates with 422, and reads via REST and GraphQL", async () => {
		const root = mkdtempSync(join(tmpdir(), "github-sim-git-refs-"));
		const simDir = join(root, "github");
		try {
			const binDir = seedGitHub(simDir, {
				viewer: "sim",
				repos: {
					"oh-my-omp/omp-config": { files: { "README.md": "# config\n" } },
				},
			});
			const mainSha = branchHead(simDir, "oh-my-omp/omp-config", "main")!;
			const buffer = "tree/oh-my-omp-omp-config-618";

			const created = Bun.spawnSync(
				[join(binDir, "gh"), "api", "--include", "--method", "POST", "repos/oh-my-omp/omp-config/git/refs", "--input", "-"],
				{ stdin: Buffer.from(JSON.stringify({ ref: `refs/heads/${buffer}`, sha: mainSha })) },
			);
			expect(created.exitCode).toBe(0);
			const createdRaw = created.stdout.toString();
			expect(createdRaw.startsWith("HTTP/2.0 201")).toBe(true);
			const createdBody = JSON.parse(createdRaw.slice(createdRaw.indexOf("\r\n\r\n") + 4)) as {
				ref: string;
				object: { sha: string };
			};
			expect(createdBody.ref).toBe(`refs/heads/${buffer}`);
			expect(createdBody.object.sha).toBe(mainSha);

			const duplicate = Bun.spawnSync(
				[join(binDir, "gh"), "api", "--include", "--method", "POST", "repos/oh-my-omp/omp-config/git/refs", "--input", "-"],
				{ stdin: Buffer.from(JSON.stringify({ ref: `refs/heads/${buffer}`, sha: mainSha })) },
			);
			expect(duplicate.stdout.toString().startsWith("HTTP/2.0 422")).toBe(true);

			const fetched = Bun.spawnSync([
				join(binDir, "gh"),
				"api",
				"--include",
				"--method",
				"GET",
				`repos/oh-my-omp/omp-config/git/ref/heads/${buffer}`,
			]);
			expect(fetched.exitCode).toBe(0);
			const fetchedRaw = fetched.stdout.toString();
			expect(fetchedRaw.startsWith("HTTP/2.0 200")).toBe(true);
			const fetchedBody = JSON.parse(fetchedRaw.slice(fetchedRaw.indexOf("\r\n\r\n") + 4)) as {
				ref: string;
				object: { sha: string };
			};
			expect(fetchedBody.ref).toBe(`refs/heads/${buffer}`);
			expect(fetchedBody.object.sha).toBe(mainSha);

			await withBinPath(binDir, async () => {
				const github = createGitHubPort();
				const gqlBranch = await github.branchHead({ owner: "oh-my-omp", name: "omp-config" }, buffer);
				expect(gqlBranch).toEqual({ ok: true, value: { kind: "present", head: mainSha } });
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("gh pr merge --squash --delete-branch creates real squash commits, deletes head branches, and closes multi-Closes tree issues", async () => {
		const root = mkdtempSync(join(tmpdir(), "github-sim-squash-"));
		const simDir = join(root, "github");
		const workRoot = join(root, "work");
		mkdirSync(workRoot, { recursive: true });
		try {
			const binDir = seedGitHub(simDir, {
				viewer: "sim",
				repos: {
					"oh-my-omp/omp-config": {
						files: { "base.txt": "v0\n" },
						issues: [
							{ number: 618, title: "Epic #618", body: "Root.", children: [619, 620] },
							{ number: 619, title: "Child #619", body: "Task 1." },
							{ number: 620, title: "Child #620", body: "Task 2." },
						],
					},
				},
			});
			const repoKey = "oh-my-omp/omp-config";
			const configRepo = { owner: "oh-my-omp", name: "omp-config" };
			const buffer = "tree/oh-my-omp-omp-config-618";
			const initialMain = branchHead(simDir, repoKey, "main")!;

			Bun.spawnSync([join(binDir, "gh"), "api", "--include", "--method", "POST", `repos/${repoKey}/git/refs`, "--input", "-"], {
				stdin: Buffer.from(JSON.stringify({ ref: `refs/heads/${buffer}`, sha: initialMain })),
			});

			const child1Head = pushBranchCommit(simDir, workRoot, repoKey, "feat/619", { "f619.txt": "ok 619\n" }, buffer);
			const child2Head = pushBranchCommit(simDir, workRoot, repoKey, "feat/620", { "f620.txt": "ok 620\n" }, buffer);

			await withBinPath(binDir, async () => {
				const github = createGitHubPort();
				const pr1 = await github.createPr({
					headRepo: configRepo,
					branch: "feat/619",
					head: child1Head,
					target: { repo: configRepo, base: buffer },
					title: "Deliver #619",
					body: "Closes oh-my-omp/omp-config#619\n",
				});
				const pr2 = await github.createPr({
					headRepo: configRepo,
					branch: "feat/620",
					head: child2Head,
					target: { repo: configRepo, base: buffer },
					title: "Deliver #620",
					body: "Closes oh-my-omp/omp-config#620\n",
				});
				expect(pr1.ok && pr2.ok).toBe(true);
				if (!pr1.ok || !pr2.ok) return;

				const merge1 = Bun.spawnSync([
					join(binDir, "gh"),
					"pr",
					"merge",
					String(pr1.value.number),
					"--repo",
					repoKey,
					"--squash",
					"--delete-branch",
					"--match-head-commit",
					child1Head,
				]);
				expect(merge1.exitCode).toBe(0);
				expect(branchHead(simDir, repoKey, "feat/619")).toBeNull();

				const bufferAfter1 = branchHead(simDir, repoKey, buffer)!;
				expect(bufferAfter1).not.toBe(child1Head);
				const parents1 = git(remotePath(simDir, repoKey), ["rev-list", "--parents", "-n", "1", bufferAfter1]).stdout.split(" ");
				expect(parents1).toEqual([bufferAfter1, initialMain]);
				expect(git(remotePath(simDir, repoKey), ["merge-base", "--is-ancestor", child1Head, bufferAfter1], true).code).toBe(1);

				const merge2 = Bun.spawnSync([
					join(binDir, "gh"),
					"pr",
					"merge",
					String(pr2.value.number),
					"--repo",
					repoKey,
					"--squash",
					"--delete-branch",
					"--match-head-commit",
					child2Head,
				]);
				expect(merge2.exitCode).toBe(0);
				expect(branchHead(simDir, repoKey, "feat/620")).toBeNull();

				const stateBeforeTreeMerge = readState(simDir);
				expect(stateBeforeTreeMerge.issues.every((issue) => issue.state === "OPEN")).toBe(true);

				const bufferFinal = branchHead(simDir, repoKey, buffer)!;
				const treePr = await github.createPr({
					headRepo: configRepo,
					branch: buffer,
					head: bufferFinal,
					target: { repo: configRepo, base: "main" },
					title: "Land tree #618",
					body: "Tree oh-my-omp/omp-config#618\n\nCloses oh-my-omp/omp-config#618\nCloses oh-my-omp/omp-config#619\nCloses oh-my-omp/omp-config#620\n",
				});
				expect(treePr.ok).toBe(true);
				if (!treePr.ok) return;

				const mergeTree = Bun.spawnSync([
					join(binDir, "gh"),
					"pr",
					"merge",
					String(treePr.value.number),
					"--repo",
					repoKey,
					"--squash",
					"--delete-branch",
					"--match-head-commit",
					bufferFinal,
				]);
				expect(mergeTree.exitCode).toBe(0);
				expect(branchHead(simDir, repoKey, buffer)).toBeNull();

				const mainAfter = branchHead(simDir, repoKey, "main")!;
				const mainParents = git(remotePath(simDir, repoKey), ["rev-list", "--parents", "-n", "1", mainAfter]).stdout.split(" ");
				expect(mainParents).toEqual([mainAfter, initialMain]);
				expect(git(remotePath(simDir, repoKey), ["merge-base", "--is-ancestor", bufferFinal, mainAfter], true).code).toBe(1);
				expect(git(remotePath(simDir, repoKey), ["cat-file", "-e", `${mainAfter}:f619.txt`], true).code).toBe(0);
				expect(git(remotePath(simDir, repoKey), ["cat-file", "-e", `${mainAfter}:f620.txt`], true).code).toBe(0);

				const finalState = readState(simDir);
				for (const num of [618, 619, 620]) {
					const issue = finalState.issues.find((item) => item.number === num)!;
					expect(issue.state).toBe("CLOSED");
					expect(issue.events.some((event) => event.kind === "closed")).toBe(true);
				}
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("discovers merged landing PRs via GraphQL mergedPrsByHead (states: [MERGED]) and verifies two-hop containment after branch deletion", async () => {
		const root = mkdtempSync(join(tmpdir(), "github-sim-merged-by-head-"));
		const simDir = join(root, "github");
		const workRoot = join(root, "work");
		mkdirSync(workRoot, { recursive: true });
		try {
			const binDir = seedGitHub(simDir, {
				viewer: "sim",
				repos: {
					"oh-my-omp/omp-config": {
						files: { "base.txt": "v0\n" },
						issues: [
							{ number: 618, title: "Epic #618", body: "Root.", children: [619] },
							{ number: 619, title: "Child #619", body: "Task 1." },
						],
					},
				},
			});
			const repoKey = "oh-my-omp/omp-config";
			const configRepo = { owner: "oh-my-omp", name: "omp-config" };
			const staging = "integration/epic-618";
			const initialMain = branchHead(simDir, repoKey, "main")!;

			expect(
				Bun.spawnSync([join(binDir, "gh"), "api", "--include", "--method", "POST", `repos/${repoKey}/git/refs`, "--input", "-"], {
					stdin: Buffer.from(JSON.stringify({ ref: `refs/heads/${staging}`, sha: initialMain })),
				}).exitCode,
			).toBe(0);

			const childHead = pushBranchCommit(simDir, workRoot, repoKey, "feat/619", { "f619.txt": "delivered\n" }, staging);

			await withBinPath(binDir, async () => {
				const github = createGitHubPort();
				const childPr = await github.createPr({
					headRepo: configRepo,
					branch: "feat/619",
					head: childHead,
					target: { repo: configRepo, base: staging },
					title: "Deliver #619",
					body: "Closes oh-my-omp/omp-config#619\n",
				});
				expect(childPr.ok).toBe(true);
				if (!childPr.ok) return;

				expect(
					Bun.spawnSync([
						join(binDir, "gh"),
						"pr",
						"merge",
						String(childPr.value.number),
						"--repo",
						repoKey,
						"--squash",
						"--delete-branch",
						"--match-head-commit",
						childHead,
					]).exitCode,
				).toBe(0);
				const childMergeSha = branchHead(simDir, repoKey, staging)!;

				const landingPr = await github.createPr({
					headRepo: configRepo,
					branch: staging,
					head: childMergeSha,
					target: { repo: configRepo, base: "main" },
					title: "Land integration/epic-618",
					body: "Closes oh-my-omp/omp-config#618\nCloses oh-my-omp/omp-config#619\n",
				});
				expect(landingPr.ok).toBe(true);
				if (!landingPr.ok) return;

				const mergedBefore = await github.mergedPrsByHead!(configRepo, staging, { repo: configRepo, base: "main" });
				expect(mergedBefore).toEqual({ ok: true, value: [] });

				expect(
					Bun.spawnSync([
						join(binDir, "gh"),
						"pr",
						"merge",
						String(landingPr.value.number),
						"--repo",
						repoKey,
						"--squash",
						"--delete-branch",
						"--match-head-commit",
						childMergeSha,
					]).exitCode,
				).toBe(0);
				expect(branchHead(simDir, repoKey, staging)).toBeNull();
				const mainAfter = branchHead(simDir, repoKey, "main")!;

				const openAfter = await github.openPrsByHead(configRepo, staging, { repo: configRepo, base: "main" });
				expect(openAfter).toEqual({ ok: true, value: [] });

				const mergedAfter = await github.mergedPrsByHead!(configRepo, staging, { repo: configRepo, base: "main" });
				expect(mergedAfter.ok).toBe(true);
				if (!mergedAfter.ok) return;
				expect(mergedAfter.value).toHaveLength(1);
				const discovered = mergedAfter.value[0]!;
				expect(discovered.ref).toEqual(landingPr.value);
				expect(discovered.headBranch).toBe(staging);
				expect(discovered.head).toBe(childMergeSha);
				expect(discovered.target).toEqual({ repo: configRepo, base: "main" });
				expect(discovered.state).toMatchObject({ kind: "merged", sha: mainAfter });

				expect(await github.contains(configRepo, childMergeSha, mainAfter)).toEqual({ ok: true, value: "notContained" });
				expect(await github.contains(configRepo, childMergeSha, discovered.head)).toEqual({ ok: true, value: "contains" });
				expect(await github.contains(configRepo, mainAfter, mainAfter)).toEqual({ ok: true, value: "contains" });
			});

			const requests = readFileSync(join(simDir, "requests.jsonl"), "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as { query?: string; unhandled?: boolean });
			expect(requests.some((entry) => entry.unhandled === true)).toBe(false);
			expect(requests.some((entry) => (entry.query ?? "").includes("states:[MERGED]"))).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
