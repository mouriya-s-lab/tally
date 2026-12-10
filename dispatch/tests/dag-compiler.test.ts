import { describe, expect, test } from "bun:test";
import {
	type AgendaIssue,
	type AgendaSource,
	type CompiledAgendaGraph,
	compileAgendaDAG,
	conveneOutcome,
	type GraphDiagnostic,
	issueKey,
	type OutsideIssue,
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
});
