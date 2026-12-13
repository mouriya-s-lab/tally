import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agendaConvene, compileAgendaDAG } from "../src/domain/dag.ts";
import { bodyHash } from "../src/domain/identity.ts";
import type { Caller, Facts, IssueRef, PortError, Repo, Result } from "../src/domain/model.ts";
import type { GitHubPort, HostPort, SeatMonitor } from "../src/ports/contracts.ts";
import { createGitHubPort } from "../src/ports/github.ts";
import { createAgendaFiles } from "../src/ports/state.ts";
import { loadWorkflow } from "../src/ports/workflow.ts";
import { DispatchController } from "../src/runtime/controller.ts";
import { githubAgendaReader, ProgrammaticDriver } from "../src/runtime/driver.ts";
import { type FakeGhRoute, MAIN_OID, SERVED, startFakeGh, UPDATED_AT, VIEWER } from "./github-fixture.ts";
import { ProcessTable } from "./process-fixture.ts";

const CONFIG_REPO: Repo = { owner: "oh-my-omp", name: "omp-config" };
const SHARED_REPO: Repo = { owner: "oh-my-omp", name: "shared" };
const ASK_REPO: Repo = { owner: "oh-my-omp", name: "omp-ask-ng" };
const META_REPO: Repo = { owner: "oh-my-omp", name: "omp-meta-target" };
const CORE_REPO: Repo = { owner: "oh-my-omp", name: "omp-core" };

function repoName(repo: Repo): string {
	return `${repo.owner}/${repo.name}`;
}

function emptyConnection() {
	return { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
}

function issueRoute(ref: IssueRef, options: { body: string; state?: "OPEN" | "CLOSED"; children?: readonly IssueRef[] }): FakeGhRoute {
	return {
		when: `repository(owner:"${ref.repo.owner}",name:"${ref.repo.name}") { issue(number:${ref.number})`,
		data: {
			repository: {
				issue: {
					number: ref.number,
					repository: { nameWithOwner: repoName(ref.repo) },
					body: options.body,
					updatedAt: UPDATED_AT,
					state: options.state ?? "OPEN",
					subIssues: {
						nodes: (options.children ?? []).map((child) => ({
							number: child.number,
							repository: { nameWithOwner: repoName(child.repo) },
						})),
						pageInfo: { hasNextPage: false, endCursor: null },
					},
					lastClose: { nodes: [] },
					lastReopen: { nodes: [] },
					closedByPullRequestsReferences: emptyConnection(),
				},
			},
		},
	};
}

function repoData(repo: Repo, defaultBranch: string) {
	return {
		nameWithOwner: repoName(repo),
		viewerPermission: "WRITE",
		defaultBranchRef: {
			name: defaultBranch,
			target: { oid: MAIN_OID },
			branchProtectionRule: null,
			rules: SERVED.plainRules,
		},
	};
}

describe("githubAgendaReader", () => {
	test("reads parent and cross-repo children, resolves outside dependencies, and fetches default branches for proseTargetRepo and dispatch:meta targets", async () => {
		const parent: IssueRef = { repo: CONFIG_REPO, number: 618 };
		const child619: IssueRef = { repo: CONFIG_REPO, number: 619 };
		const child74: IssueRef = { repo: ASK_REPO, number: 74 };
		const child620: IssueRef = { repo: CONFIG_REPO, number: 620 };
		const outside12: IssueRef = { repo: CORE_REPO, number: 12 };

		const routes: FakeGhRoute[] = [
			issueRoute(parent, {
				body: "Cross-repo rollout epic",
				children: [child619, child74, child620],
			}),
			issueRoute(child619, {
				body: "- **Repo**: `oh-my-omp/shared`\n- Depends on: 无",
			}),
			issueRoute(child74, {
				body: "- Depends on: oh-my-omp/omp-config#619：提供最终版 shared 契约\n- Depends on: oh-my-omp/omp-core#12",
			}),
			issueRoute(child620, {
				body: `<!-- dispatch:meta ${JSON.stringify({ target: "oh-my-omp/omp-meta-target@release" })} -->\n- Depends on: oh-my-omp/omp-config#619 oh-my-omp/omp-ask-ng#74`,
			}),
			issueRoute(outside12, {
				body: "Pre-existing prerequisite",
				state: "CLOSED",
			}),
			{
				when: 'viewer { login } a0:repository(owner:"oh-my-omp",name:"omp-ask-ng")',
				data: {
					viewer: { login: VIEWER },
					a0: repoData(ASK_REPO, "develop"),
					a1: repoData(CONFIG_REPO, "main"),
					a2: repoData(META_REPO, "release"),
					a3: repoData(SHARED_REPO, "trunk"),
				},
			},
		];

		const source = await startFakeGh({ routes });
		try {
			const read = await source.run(() => githubAgendaReader(createGitHubPort())(parent));
			if (!read.ok) throw new Error(`Agenda read failed: ${read.error}\n${source.diagnostics()}`);

			expect(read.value.parent).toEqual(parent);
			expect(read.value.children.map((child) => child.ref)).toEqual([child619, child74, child620]);
			expect(read.value.outside).toEqual([{ ref: outside12, state: "closed" }]);
			expect([...read.value.defaultBranches.entries()].sort(([a], [b]) => a.localeCompare(b))).toEqual([
				["oh-my-omp/omp-ask-ng", "develop"],
				["oh-my-omp/omp-config", "main"],
				["oh-my-omp/omp-meta-target", "release"],
				["oh-my-omp/shared", "trunk"],
			]);

			const compiled = compileAgendaDAG({ children: read.value.children, outside: read.value.outside });
			if (!compiled.ok) throw new Error(`DAG compile failed: ${JSON.stringify(compiled.error)}`);
			expect(compiled.value.levels).toEqual([[child619], [child74], [child620]]);

			const convened = agendaConvene(
				read.value.parent,
				compiled.value,
				(repo) => read.value.defaultBranches.get(`${repo.owner}/${repo.name}`.toLowerCase()) ?? null,
			);
			if (!convened.ok) throw new Error(`agendaConvene failed: ${JSON.stringify(convened.error)}`);
			expect(convened.value.tickets).toEqual([
				{
					id: "omp-config-619",
					issue: child619,
					target: { repo: SHARED_REPO, base: "trunk" },
					dependsOn: [],
					adoptPr: null,
				},
				{
					id: "omp-ask-ng-74",
					issue: child74,
					target: { repo: ASK_REPO, base: "develop" },
					dependsOn: ["omp-config-619"],
					adoptPr: null,
				},
				{
					id: "omp-config-620",
					issue: child620,
					target: { repo: META_REPO, base: "release" },
					dependsOn: ["omp-ask-ng-74", "omp-config-619"],
					adoptPr: null,
				},
			]);
		} finally {
			source.dispose();
		}
	});

	test("fetches parent repository default branch even when all children live in other repositories", async () => {
		const parent: IssueRef = { repo: CONFIG_REPO, number: 618 };
		const child74: IssueRef = { repo: ASK_REPO, number: 74 };

		const routes: FakeGhRoute[] = [
			issueRoute(parent, { body: "Parent in omp-config", children: [child74] }),
			issueRoute(child74, { body: "- Depends on: 无" }),
			{
				when: 'viewer { login } a0:repository(owner:"oh-my-omp",name:"omp-ask-ng")',
				data: {
					viewer: { login: VIEWER },
					a0: repoData(ASK_REPO, "main"),
					a1: repoData(CONFIG_REPO, "main"),
				},
			},
		];

		const source = await startFakeGh({ routes });
		try {
			const read = await source.run(() => githubAgendaReader(createGitHubPort())(parent));
			if (!read.ok) throw new Error(`Agenda read failed: ${read.error}\n${source.diagnostics()}`);
			expect(read.value.defaultBranches.get("oh-my-omp/omp-config")).toBe("main");
			expect(read.value.defaultBranches.get("oh-my-omp/omp-ask-ng")).toBe("main");
		} finally {
			source.dispose();
		}
	});
});

describe("ProgrammaticDriver tree deliveryMode", () => {
	test("convenes ghc-pr issue trees onto tree/<owner>-<repo>-<number> while preserving meta.target overrides and standalone defaults", async () => {
		const loaded = await loadWorkflow({ kind: "preset", preset: "ghc-pr" });
		if (!loaded.ok) throw new Error(loaded.error.reason);
		const ghcPrWorkflow = loaded.value;
		const parent: IssueRef = { repo: CONFIG_REPO, number: 618 };
		const child619: IssueRef = { repo: CONFIG_REPO, number: 619 };
		const child74: IssueRef = { repo: ASK_REPO, number: 74 };
		const child620: IssueRef = { repo: CONFIG_REPO, number: 620 };
		const standalone: IssueRef = { repo: CONFIG_REPO, number: 700 };
		const ok = <T>(value: T): Result<T, PortError> => ({ ok: true, value });
		const unused = (): never => {
			throw new Error("Unexpected port call");
		};
		const makeHost = (): HostPort & SeatMonitor => ({
			agents: async () => ok(null),
			bind: unused,
			launch: async (input) => ok({ agentId: input.agent, sessionId: `s-${input.ticketId}`, sessionFile: "/tmp/s.json", jobId: "j1" }),
			active: () => false,
			seated: () => false,
			finish: async () => ok(null),
			dispose: async () => {},
			seats: () => [],
		});

		const treeFacts: Facts = {
			viewer: VIEWER,
			issues: [
				{
					ref: parent,
					body: "Tree root 618",
					bodyHash: bodyHash("Tree root 618"),
					updatedAt: 1,
					state: "open",
					lastClose: null,
					lastReopen: null,
					children: [child619, child74, child620],
					meerkat: null,
				},
				{
					ref: child619,
					body: "- **Repo**: `oh-my-omp/shared`\n- Depends on: 无",
					bodyHash: bodyHash("- **Repo**: `oh-my-omp/shared`\n- Depends on: 无"),
					updatedAt: 1,
					state: "open",
					lastClose: null,
					lastReopen: null,
					children: [],
					meerkat: null,
				},
				{
					ref: child74,
					body: "- Depends on: oh-my-omp/omp-config#619",
					bodyHash: bodyHash("- Depends on: oh-my-omp/omp-config#619"),
					updatedAt: 1,
					state: "open",
					lastClose: null,
					lastReopen: null,
					children: [],
					meerkat: null,
				},
				{
					ref: child620,
					body: `<!-- dispatch:meta ${JSON.stringify({ target: "oh-my-omp/omp-meta-target@release" })} -->`,
					bodyHash: bodyHash(`<!-- dispatch:meta ${JSON.stringify({ target: "oh-my-omp/omp-meta-target@release" })} -->`),
					updatedAt: 1,
					state: "open",
					lastClose: null,
					lastReopen: null,
					children: [],
					meerkat: null,
				},
			],
			prs: [],
			links: [],
			repos: [
				{
					repo: CONFIG_REPO,
					defaultBranch: "main",
					defaultHead: MAIN_OID,
					bases: [
						{
							name: "main",
							state: { kind: "present", head: MAIN_OID, isDefault: true, rules: { required: [], strict: false, constraints: [] } },
						},
					],
				},
				{
					repo: SHARED_REPO,
					defaultBranch: "trunk",
					defaultHead: MAIN_OID,
					bases: [
						{
							name: "trunk",
							state: { kind: "present", head: MAIN_OID, isDefault: true, rules: { required: [], strict: false, constraints: [] } },
						},
					],
				},
				{
					repo: ASK_REPO,
					defaultBranch: "develop",
					defaultHead: MAIN_OID,
					bases: [
						{
							name: "develop",
							state: { kind: "present", head: MAIN_OID, isDefault: true, rules: { required: [], strict: false, constraints: [] } },
						},
					],
				},
				{
					repo: META_REPO,
					defaultBranch: "release",
					defaultHead: MAIN_OID,
					bases: [
						{
							name: "release",
							state: { kind: "present", head: MAIN_OID, isDefault: true, rules: { required: [], strict: false, constraints: [] } },
						},
					],
				},
			],
			branches: [],
			maintenance: [],
			commits: [],
			checkAttempts: [],
			createdIssues: [],
		};

		const root = await mkdtemp(join(tmpdir(), "dispatch-driver-tree-"));
		const github: GitHubPort = {
			facts: async () => ok(structuredClone(treeFacts)),
			contains: async () => ok("contains"),
			branchHead: unused,
			issue: unused,
			pr: unused,
			openPrsByHead: async () => ok([]),
			issuesCreatedSince: async () => ok([]),
			checkAttempt: unused,
			createIssue: unused,
			addSubIssue: unused,
			editIssueBody: unused,
			setIssueOpen: unused,
			createPr: unused,
			editPr: unused,
			mergePr: unused,
			rerunCheck: unused,
			comment: unused,
			setProjectField: unused,
		};
		const host = makeHost();
		const controller = new DispatchController({
			issue: parent,
			files: createAgendaFiles(root),
			github,
			host,
			process: new ProcessTable().spawn(401, "Sun Dec 13 00:00:00 2026"),
			cwd: root,
			workflow: async () => ({ ok: true, value: ghcPrWorkflow }),
			intervalSeconds: 3600,
			meerkat: null,
			onChange: () => {},
			onError: unused,
		});
		const caller: Extract<Caller, { kind: "main" }> = { kind: "main", agentId: "Main", sessionId: "driver-tree", sessionFile: null };
		controller.setMain(caller);
		const transitions: string[] = [];
		const driver = new ProgrammaticDriver({
			controller,
			issue: parent,
			caller,
			read: async () => ({
				ok: true,
				value: {
					parent,
					children: treeFacts.issues.slice(1).map((item) => ({ ref: item.ref, body: item.body, state: item.state })),
					outside: [],
					defaultBranches: new Map([
						["oh-my-omp/omp-config", "main"],
						["oh-my-omp/shared", "trunk"],
						["oh-my-omp/omp-ask-ng", "develop"],
						["oh-my-omp/omp-meta-target", "release"],
					]),
				},
			}),
			host,
			suspendedDir: join(root, "suspended"),
			collisions: "touch-sets",
			onTransition: (text) => transitions.push(text),
		});

		const standaloneRoot = await mkdtemp(join(tmpdir(), "dispatch-driver-standalone-"));
		const standaloneFacts: Facts = {
			...structuredClone(treeFacts),
			issues: [
				{
					ref: standalone,
					body: "Standalone work item",
					bodyHash: bodyHash("Standalone work item"),
					updatedAt: 1,
					state: "open",
					lastClose: null,
					lastReopen: null,
					children: [],
					meerkat: null,
				},
			],
		};
		const standaloneHost = makeHost();
		const standaloneController = new DispatchController({
			issue: standalone,
			files: createAgendaFiles(standaloneRoot),
			github: { ...github, facts: async () => ok(structuredClone(standaloneFacts)) },
			host: standaloneHost,
			process: new ProcessTable().spawn(402, "Sun Dec 13 00:00:00 2026"),
			cwd: standaloneRoot,
			workflow: async () => ({ ok: true, value: ghcPrWorkflow }),
			intervalSeconds: 3600,
			meerkat: null,
			onChange: () => {},
			onError: unused,
		});
		standaloneController.setMain(caller);
		const standaloneDriver = new ProgrammaticDriver({
			controller: standaloneController,
			issue: standalone,
			caller,
			read: async () => ({
				ok: true,
				value: {
					parent: null,
					children: [{ ref: standalone, body: "Standalone work item", state: "open" }],
					outside: [],
					defaultBranches: new Map([["oh-my-omp/omp-config", "main"]]),
				},
			}),
			host: standaloneHost,
			suspendedDir: join(standaloneRoot, "suspended"),
			collisions: "touch-sets",
			onTransition: () => {},
		});

		try {
			const phase = await driver.tick();
			expect(phase.kind).toBe("running");
			const snapshot = controller.snapshot();
			if (!snapshot) throw new Error("Expected convened agenda");
			expect(snapshot.tickets.map((ticket) => [ticket.id, ticket.target])).toEqual([
				["omp-config-619", { repo: SHARED_REPO, base: "tree/oh-my-omp-omp-config-618" }],
				["omp-ask-ng-74", { repo: ASK_REPO, base: "tree/oh-my-omp-omp-config-618" }],
				["omp-config-620", { repo: META_REPO, base: "release" }],
			]);
			expect(
				snapshot.effects
					.filter((effect) => effect.action.kind === "ensureBranch")
					.map((effect) => (effect.action.kind === "ensureBranch" ? [effect.action.repo.name, effect.action.branch] : [])),
			).toEqual([
				["shared", "tree/oh-my-omp-omp-config-618"],
				["omp-ask-ng", "tree/oh-my-omp-omp-config-618"],
			]);
			expect(snapshot.tickets.find((ticket) => ticket.id === "omp-config-619")?.started).toBe(false);
			expect(snapshot.tickets.find((ticket) => ticket.id === "omp-config-620")?.started).toBe(true);
			expect(transitions.some((text) => text.includes("convened agenda"))).toBe(true);

			const standalonePhase = await standaloneDriver.tick();
			expect(standalonePhase.kind).toBe("running");
			expect(standaloneController.snapshot()?.tickets.map((ticket) => [ticket.id, ticket.target])).toEqual([
				["omp-config-700", { repo: CONFIG_REPO, base: "main" }],
			]);
		} finally {
			await controller.shutdown();
			await standaloneController.shutdown();
			await rm(root, { recursive: true, force: true });
			await rm(standaloneRoot, { recursive: true, force: true });
		}
	});
});
