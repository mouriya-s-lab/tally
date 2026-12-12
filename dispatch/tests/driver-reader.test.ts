import { describe, expect, test } from "bun:test";
import { agendaConvene, compileAgendaDAG } from "../src/domain/dag.ts";
import type { IssueRef, Repo } from "../src/domain/model.ts";
import { createGitHubPort } from "../src/ports/github.ts";
import { githubAgendaReader } from "../src/runtime/driver.ts";
import { type FakeGhRoute, MAIN_OID, SERVED, startFakeGh, UPDATED_AT, VIEWER } from "./github-fixture.ts";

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
