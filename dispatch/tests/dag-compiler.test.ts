import { describe, expect, test } from "bun:test";
import {
	type AgendaIssue,
	type AgendaSource,
	agendaConvene,
	type CompiledAgendaGraph,
	compileAgendaDAG,
	conveneOutcome,
	type GraphDiagnostic,
	issueKey,
	type OutsideIssue,
	proseDependencies,
	proseTargetRepo,
} from "../src/domain/dag.ts";
import type { IssueRef, Repo } from "../src/domain/model.ts";

const REPO: Repo = { owner: "octo", name: "arena" };
const ref = (number: number, repo: Repo = REPO): IssueRef => ({ repo, number });
const issue = (number: number, body = "", state: AgendaIssue["state"] = "open"): AgendaIssue => ({ ref: ref(number), body, state });
const meta = (value: unknown) => `<!-- dispatch:meta ${JSON.stringify(value)} -->`;
const refs = (...numbers: number[]) => numbers.map((number) => ref(number));

function compiled(children: AgendaIssue[], outside: OutsideIssue[] = []): CompiledAgendaGraph {
	const result = compileAgendaDAG({ children, outside });
	if (!result.ok) throw new Error(`expected a graph, got ${JSON.stringify(result.error)}`);
	return result.value;
}

function diagnostics(children: AgendaIssue[], outside: OutsideIssue[] = []): GraphDiagnostic[] {
	const result = compileAgendaDAG({ children, outside });
	if (result.ok) throw new Error("expected compile diagnostics");
	return result.error;
}

describe("agenda DAG compilation", () => {
	const source: AgendaSource = {
		children: [
			issue(4, `Wire it.\nDepends on #2 and #3\n${meta({ dependsOn: [3, 2], tier: "critical" })}`),
			issue(1, "Lay the foundation."),
			issue(3, `Extend it.\n${meta({ dependsOn: [1, 2] })}`),
			issue(2, "Build on it. Depends on #1."),
		],
		outside: [],
	};

	test("prose and metadata dependencies build a deterministic topological order, levels and node maps", () => {
		const graph = compiled([...source.children]);
		expect(graph.order).toEqual(refs(1, 2, 3, 4));
		expect(graph.levels).toEqual([refs(1), refs(2), refs(3), refs(4)]);
		expect(graph.ready).toEqual(refs(1));
		expect([...graph.edges]).toEqual([
			[issueKey(ref(1)), []],
			[issueKey(ref(2)), [issueKey(ref(1))]],
			[issueKey(ref(3)), [issueKey(ref(1)), issueKey(ref(2))]],
			[issueKey(ref(4)), [issueKey(ref(2)), issueKey(ref(3))]],
		]);
		expect([...graph.nodes.values()].map((node) => [node.issue.number, node.dependencySource, node.level, node.tier])).toEqual([
			[1, "none", 0, "standard"],
			[2, "prose", 1, "standard"],
			[3, "meta", 2, "standard"],
			[4, "agreed", 3, "critical"],
		]);
		expect(compileAgendaDAG({ children: [...source.children].reverse(), outside: [] })).toEqual(compileAgendaDAG(source));
	});

	test("independent issues share a level, and closed dependencies make their dependents ready", () => {
		const graph = compiled([issue(1, "", "closed"), issue(2, "Depends on #1"), issue(3, "Depends on #1, #2"), issue(5)]);
		expect(graph.levels).toEqual([refs(1, 5), refs(2), refs(3)]);
		expect(graph.ready).toEqual(refs(2, 5));
	});

	test("a closed issue outside the tree satisfies a dependency and is marked on the node", () => {
		const other: Repo = { owner: "octo", name: "infra" };
		const graph = compiled(
			[issue(1, "Depends on #50 and octo/infra#7")],
			[
				{ ref: ref(50), state: "closed" },
				{ ref: ref(7, other), state: "closed" },
			],
		);
		expect(graph.nodes.get(issueKey(ref(1)))?.satisfiedOutside).toEqual([ref(50), ref(7, other)]);
		expect(graph.nodes.get(issueKey(ref(1)))?.dependsOn).toEqual([]);
		expect(graph.ready).toEqual(refs(1));
	});

	test("dangling and open outside dependencies are diagnosed", () => {
		expect(diagnostics([issue(1, "Depends on #99"), issue(2, meta({ dependsOn: [50] }))], [{ ref: ref(50), state: "open" }])).toEqual([
			{ kind: "danglingDependency", issue: ref(1), dependency: ref(99) },
			{ kind: "openOutsideDependency", issue: ref(2), dependency: ref(50) },
		]);
	});

	test("prose that disagrees with dispatch:meta dependsOn is a conflict, including an explicit empty list", () => {
		expect(diagnostics([issue(1), issue(2), issue(3, `Depends on #2\n${meta({ dependsOn: [1] })}`)])).toEqual([
			{ kind: "dependencyConflict", issue: ref(3), prose: refs(2), meta: refs(1) },
		]);
		expect(diagnostics([issue(1), issue(2, `Depends on #1\n${meta({ dependsOn: [] })}`)])).toEqual([
			{ kind: "dependencyConflict", issue: ref(2), prose: refs(1), meta: [] },
		]);
	});

	test("Tarjan SCC reports the exact path of a self-loop, a two-node cycle and a three-node cycle", () => {
		expect(diagnostics([issue(1, "Depends on #1")])).toEqual([{ kind: "cycle", members: refs(1), path: refs(1, 1) }]);
		expect(diagnostics([issue(1, "Depends on #2"), issue(2, "Depends on #1")])).toEqual([
			{ kind: "cycle", members: refs(1, 2), path: refs(1, 2, 1) },
		]);
		expect(diagnostics([issue(1, "Depends on #3"), issue(2, "Depends on #1"), issue(3, "Depends on #2")])).toEqual([
			{ kind: "cycle", members: refs(1, 2, 3), path: refs(1, 3, 2, 1) },
		]);
	});

	test("a component with a chord reports its shortest cycle, and separate cycles are each reported", () => {
		expect(diagnostics([issue(1, "Depends on #2"), issue(2, "Depends on #1, #3"), issue(3, "Depends on #1")])).toEqual([
			{ kind: "cycle", members: refs(1, 2, 3), path: refs(1, 2, 1) },
		]);
		expect(
			diagnostics([
				issue(7, "Depends on #7"),
				issue(5, "Depends on #4"),
				issue(4, "Depends on #5"),
				issue(2, "Depends on #1"),
				issue(1, "Depends on #2"),
				issue(9, "Depends on #1"),
			]),
		).toEqual([
			{ kind: "cycle", members: refs(1, 2), path: refs(1, 2, 1) },
			{ kind: "cycle", members: refs(4, 5), path: refs(4, 5, 4) },
			{ kind: "cycle", members: refs(7), path: refs(7, 7) },
		]);
	});

	test("metadata schema errors, stance violations and duplicate issues are diagnosed per node", () => {
		expect(
			diagnostics([
				issue(1, meta({ tier: "slow" })),
				issue(2, meta({ judge: { forkMode: "inherit-coder" } })),
				issue(2, "duplicate"),
				issue(3, "<!-- dispatch:meta {broken} -->"),
			]),
		).toEqual([
			{ kind: "duplicateIssue", issue: ref(2) },
			{
				kind: "invalidMeta",
				issue: ref(1),
				error: { kind: "invalidEnum", path: "tier", value: "slow", allowed: ["fast", "standard", "critical"] },
			},
			{ kind: "stanceViolation", issue: ref(2), path: "judge.forkMode", forkMode: "inherit-coder" },
			{ kind: "invalidMeta", issue: ref(3), error: { kind: "invalidJson", line: 1, message: expect.any(String) } },
		]);
	});

	test("any diagnostic escalates the convene with zero work seats, and a clean graph launches its ready issues", () => {
		const escalated = conveneOutcome(compileAgendaDAG({ children: [issue(1, "Depends on #2"), issue(2, "Depends on #1")], outside: [] }));
		expect(escalated).toEqual({
			kind: "ConveneEscalated",
			diagnostics: [{ kind: "cycle", members: refs(1, 2), path: refs(1, 2, 1) }],
			launch: [],
		});
		const ready = conveneOutcome(compileAgendaDAG(source));
		expect(ready.kind).toBe("ConveneReady");
		expect(ready.launch).toEqual(refs(1));
	});

	test("proseDependencies handles #618-style colons, Chinese explanations, space-separated cross-repo refs, backticks and newline boundaries", () => {
		const configRepo: Repo = { owner: "oh-my-omp", name: "omp-config" };
		const askRepo: Repo = { owner: "oh-my-omp", name: "omp-ask-ng" };
		const todoRepo: Repo = { owner: "oh-my-omp", name: "omp-todo-ng" };
		const memRepo: Repo = { owner: "oh-my-omp", name: "omp-memory" };
		const planRepo: Repo = { owner: "oh-my-omp", name: "omp-plan" };
		const reviewRepo: Repo = { owner: "oh-my-omp", name: "omp-review" };
		const researchRepo: Repo = { owner: "oh-my-omp", name: "omp-research" };
		const dispatchRepo: Repo = { owner: "oh-my-omp", name: "omp-dispatch" };
		const syncRepo: Repo = { owner: "oh-my-omp", name: "omp-sync" };

		expect(proseDependencies("- Depends on: 无\n- Related: #99", configRepo)).toEqual([]);
		expect(
			proseDependencies("- Depends on: oh-my-omp/omp-config#619：提供最终版 shared 契约（参考 #999）\n- Next: #88", configRepo),
		).toEqual([ref(619, configRepo)]);
		expect(proseDependencies("- Depends on: #1\n#99\n- See #100", REPO)).toEqual([ref(1)]);
		expect(proseDependencies("- Depends on: `oh-my-omp/omp-config#619`、`oh-my-omp/omp-ask-ng#74`；`#620`", configRepo)).toEqual([
			ref(74, askRepo),
			ref(619, configRepo),
			ref(620, configRepo),
		]);
		expect(
			proseDependencies(
				"- Depends on: oh-my-omp/omp-config#619 oh-my-omp/omp-ask-ng#74 oh-my-omp/omp-todo-ng#162 oh-my-omp/omp-memory#11 oh-my-omp/omp-plan#33 oh-my-omp/omp-review#44 oh-my-omp/omp-research#22 oh-my-omp/omp-dispatch#55 oh-my-omp/omp-sync#66 oh-my-omp/omp-config#620\n- Notes: #777",
				configRepo,
			),
		).toEqual([
			ref(74, askRepo),
			ref(619, configRepo),
			ref(620, configRepo),
			ref(55, dispatchRepo),
			ref(11, memRepo),
			ref(33, planRepo),
			ref(22, researchRepo),
			ref(44, reviewRepo),
			ref(66, syncRepo),
			ref(162, todoRepo),
		]);
	});

	test("proseTargetRepo parses context repo lines and obeys dispatch:meta > proseTargetRepo > issue.ref.repo precedence", () => {
		const sharedRepo: Repo = { owner: "oh-my-omp", name: "shared" };
		const metaRepo: Repo = { owner: "oh-my-omp", name: "override-repo" };
		const configRepo: Repo = { owner: "oh-my-omp", name: "omp-config" };

		expect(proseTargetRepo("- **Repo**: `oh-my-omp/shared`")).toEqual(sharedRepo);
		expect(proseTargetRepo("- Repo: `oh-my-omp/shared`")).toEqual(sharedRepo);
		expect(proseTargetRepo("* **Repo**: oh-my-omp/shared")).toEqual(sharedRepo);
		expect(proseTargetRepo("Repo: oh-my-omp/shared")).toEqual(sharedRepo);
		expect(proseTargetRepo("- **Repo**：`oh-my-omp/shared`")).toEqual(sharedRepo);
		expect(proseTargetRepo("No repo declaration here.")).toBeNull();
		expect(proseTargetRepo("- **Repo**: `oh-my-omp/shared`\n- **Repo**: `oh-my-omp/omp-config`")).toEqual(sharedRepo);

		const graph = compiled([
			{
				ref: ref(1, configRepo),
				body: `- **Repo**: \`oh-my-omp/shared\`\n${meta({ target: "oh-my-omp/override-repo@release" })}`,
				state: "open",
			},
			{
				ref: ref(2, configRepo),
				body: "- **Repo**: `oh-my-omp/shared`",
				state: "open",
			},
			{
				ref: ref(3, configRepo),
				body: "Plain issue in own repo.",
				state: "open",
			},
		]);

		expect(graph.nodes.get(issueKey(ref(1, configRepo)))?.targetRepo).toEqual(metaRepo);
		expect(graph.nodes.get(issueKey(ref(2, configRepo)))?.targetRepo).toEqual(sharedRepo);
		expect(graph.nodes.get(issueKey(ref(3, configRepo)))?.targetRepo).toEqual(configRepo);

		const convened = agendaConvene(ref(618, configRepo), graph, (repo) => (repo.name === "shared" ? "trunk" : "main"));
		if (!convened.ok) throw new Error(`expected convene input, got ${JSON.stringify(convened.error)}`);
		expect(convened.value.tickets.map((ticket) => [ticket.id, ticket.target])).toEqual([
			["omp-config-1", { repo: metaRepo, base: "release" }],
			["omp-config-2", { repo: sharedRepo, base: "trunk" }],
			["omp-config-3", { repo: configRepo, base: "main" }],
		]);

		const missing = agendaConvene(ref(618, configRepo), graph, (repo) => (repo.name === "shared" ? null : "main"));
		expect(missing).toEqual({ ok: false, error: { kind: "missingTarget", issue: ref(2, configRepo) } });
	});

	test("full 11-child #618 cross-repo agenda compiles into 3 waves and maps #619 to oh-my-omp/shared@main", () => {
		const configRepo: Repo = { owner: "oh-my-omp", name: "omp-config" };
		const sharedRepo: Repo = { owner: "oh-my-omp", name: "shared" };
		const parent = ref(618, configRepo);
		const root619 = ref(619, configRepo);
		const final621 = ref(621, configRepo);
		const followers: readonly IssueRef[] = [
			ref(74, { owner: "oh-my-omp", name: "omp-ask-ng" }),
			ref(620, configRepo),
			ref(55, { owner: "oh-my-omp", name: "omp-dispatch" }),
			ref(11, { owner: "oh-my-omp", name: "omp-memory" }),
			ref(33, { owner: "oh-my-omp", name: "omp-plan" }),
			ref(22, { owner: "oh-my-omp", name: "omp-research" }),
			ref(44, { owner: "oh-my-omp", name: "omp-review" }),
			ref(66, { owner: "oh-my-omp", name: "omp-sync" }),
			ref(162, { owner: "oh-my-omp", name: "omp-todo-ng" }),
		];
		const depLine = [root619, ...followers].map((item) => `${item.repo.owner}/${item.repo.name}#${item.number}`).join(" ");
		const children: AgendaIssue[] = [
			{
				ref: final621,
				body: `- **Repo**: \`oh-my-omp/omp-config\`\n- Depends on: ${depLine}\n- Verification: #618`,
				state: "open",
			},
			...followers.map((item) => ({
				ref: item,
				body: `- **Repo**: \`${item.repo.owner}/${item.repo.name}\`\n- Depends on: oh-my-omp/omp-config#619：提供最终版 shared 契约`,
				state: "open" as const,
			})),
			{
				ref: root619,
				body: "- **Repo**: `oh-my-omp/shared`\n- Depends on: 无",
				state: "open",
			},
		];

		const graph = compiled(children);
		expect(graph.levels).toEqual([[root619], [...followers], [final621]]);
		expect(graph.ready).toEqual([root619]);
		expect(graph.nodes.get(issueKey(root619))?.targetRepo).toEqual(sharedRepo);

		const convened = agendaConvene(parent, graph, () => "main");
		if (!convened.ok) throw new Error(`expected convene input, got ${JSON.stringify(convened.error)}`);
		expect(convened.value.parent).toEqual(parent);
		expect(convened.value.tickets).toHaveLength(11);
		const ticket619 = convened.value.tickets.find((ticket) => ticket.id === "omp-config-619");
		expect(ticket619).toEqual({
			id: "omp-config-619",
			issue: root619,
			target: { repo: sharedRepo, base: "main" },
			dependsOn: [],
			adoptPr: null,
		});
		const ticket621 = convened.value.tickets.find((ticket) => ticket.id === "omp-config-621");
		expect(ticket621?.target).toEqual({ repo: configRepo, base: "main" });
		expect(ticket621?.dependsOn).toHaveLength(10);
		expect(ticket621?.dependsOn).toContain("omp-config-619");
		expect(ticket621?.dependsOn).toContain("omp-ask-ng-74");
		expect(ticket621?.dependsOn).toContain("omp-todo-ng-162");
		expect(ticket621?.dependsOn).toContain("omp-config-620");
	});

	test("agendaConvene tree deliveryMode targets tree/<owner>-<repo>-<number> while preserving meta.target overrides and direct defaults", () => {
		const configRepo: Repo = { owner: "oh-my-omp", name: "omp-config" };
		const sharedRepo: Repo = { owner: "oh-my-omp", name: "shared" };
		const overrideRepo: Repo = { owner: "oh-my-omp", name: "custom-target" };
		const parent = ref(618, configRepo);
		const graph = compiled([
			{ ref: ref(619, configRepo), body: "- **Repo**: `oh-my-omp/shared`", state: "open" },
			{ ref: ref(620, configRepo), body: "In root repo.", state: "open" },
			{
				ref: ref(621, configRepo),
				body: meta({ target: "oh-my-omp/custom-target@release" }),
				state: "open",
			},
		]);

		const treeConvened = agendaConvene(parent, graph, (repo) => (repo.name === "shared" ? "trunk" : "main"), "tree");
		if (!treeConvened.ok) throw new Error(`expected tree convene input, got ${JSON.stringify(treeConvened.error)}`);
		expect(treeConvened.value.tickets.map((ticket) => [ticket.id, ticket.target])).toEqual([
			["omp-config-619", { repo: sharedRepo, base: "tree/oh-my-omp-omp-config-618" }],
			["omp-config-620", { repo: configRepo, base: "tree/oh-my-omp-omp-config-618" }],
			["omp-config-621", { repo: overrideRepo, base: "release" }],
		]);

		const standaloneTree = agendaConvene(null, graph, (repo) => (repo.name === "shared" ? "trunk" : "main"), "tree");
		if (!standaloneTree.ok) throw new Error(`expected standalone convene input, got ${JSON.stringify(standaloneTree.error)}`);
		expect(standaloneTree.value.tickets.map((ticket) => [ticket.id, ticket.target])).toEqual([
			["omp-config-619", { repo: sharedRepo, base: "trunk" }],
			["omp-config-620", { repo: configRepo, base: "main" }],
			["omp-config-621", { repo: overrideRepo, base: "release" }],
		]);

		const directDefault = agendaConvene(parent, graph, (repo) => (repo.name === "shared" ? "trunk" : "main"));
		if (!directDefault.ok) throw new Error(`expected direct convene input, got ${JSON.stringify(directDefault.error)}`);
		expect(directDefault.value.tickets.map((ticket) => [ticket.id, ticket.target])).toEqual([
			["omp-config-619", { repo: sharedRepo, base: "trunk" }],
			["omp-config-620", { repo: configRepo, base: "main" }],
			["omp-config-621", { repo: overrideRepo, base: "release" }],
		]);

		const missingInTree = agendaConvene(parent, graph, (repo) => (repo.name === "shared" ? null : "main"), "tree");
		expect(missingInTree).toEqual({ ok: false, error: { kind: "missingTarget", issue: ref(619, configRepo) } });
	});
});
