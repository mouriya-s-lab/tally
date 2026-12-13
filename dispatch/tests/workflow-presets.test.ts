import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { availableRoles, currentSeat } from "../src/domain/engine.ts";
import { ESCALATED, encodeWorkflow, parseWorkflow, workflowUsesGhc } from "../src/domain/workflow.ts";
import { parseWorkflowSelection } from "../src/ports/runtime-settings.ts";
import { loadWorkflow } from "../src/ports/workflow.ts";
import { configuredWorkflow } from "../src/ports/workflow-settings.ts";
import { AT, confirm, convene, facts, HEAD, MERGE, PR, preset, submitAndPublish, TICKET, ticketOf } from "./preset-fixture.ts";
import { checkedReconcile as reconcile } from "./reconcile-check.ts";

describe("built-in workflow presets", () => {
	test("each preset passes strict validation, round-trips, carries its seat profile default, and a missing dataDir workflow is role-split", async () => {
		const [roleSplit, ghcPr, singleNode] = await Promise.all([preset("role-split"), preset("ghc-pr"), preset("single-node")]);
		for (const workflow of [roleSplit, ghcPr, singleNode])
			expect(parseWorkflow(encodeWorkflow(workflow))).toEqual({ ok: true, value: workflow });
		expect([roleSplit.workflowPreset, roleSplit.seatProfile]).toEqual(["role-split", { kind: "minimal" }]);
		expect([ghcPr.workflowPreset, ghcPr.seatProfile]).toEqual(["ghc-pr", { kind: "minimal" }]);
		expect([singleNode.workflowPreset, singleNode.seatProfile]).toEqual(["single-node", { kind: "default" }]);
		expect([roleSplit, ghcPr, singleNode].map(workflowUsesGhc)).toEqual([false, true, false]);
		const root = await mkdtemp("/tmp/dispatch-presets-");
		try {
			expect(await loadWorkflow({ kind: "dataDir", path: join(root, "workflow.yml") })).toEqual({ ok: true, value: roleSplit });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("the CLI preset outranks environment, environment outranks settings, and a file outranks a preset at the same level", () => {
		const settings = { workflowFile: "team.yml", workflowPreset: "single-node" };
		expect(parseWorkflowSelection(settings, { OMP_DISPATCH_WORKFLOW: "env.yml" }, "ghc-pr")).toEqual({
			ok: true,
			value: { kind: "preset", preset: "ghc-pr" },
		});
		expect(parseWorkflowSelection(settings, { OMP_DISPATCH_WORKFLOW: "env.yml", OMP_DISPATCH_WORKFLOW_PRESET: "ghc-pr" }, null)).toEqual({
			ok: true,
			value: { kind: "file", file: "env.yml" },
		});
		expect(parseWorkflowSelection(settings, { OMP_DISPATCH_WORKFLOW_PRESET: "ghc-pr" }, null)).toEqual({
			ok: true,
			value: { kind: "preset", preset: "ghc-pr" },
		});
		expect(parseWorkflowSelection(settings, {}, null)).toEqual({ ok: true, value: { kind: "file", file: "team.yml" } });
		expect(parseWorkflowSelection({ workflowPreset: "single-node" }, { OMP_DISPATCH_WORKFLOW_PRESET: "" }, null)).toEqual({
			ok: true,
			value: { kind: "preset", preset: "single-node" },
		});
		expect(parseWorkflowSelection({ workflowPreset: "" }, {}, null)).toEqual({ ok: true, value: { kind: "dataDir" } });
		expect(parseWorkflowSelection({ workflowPreset: "swarm" }, {}, null)).toEqual({
			ok: false,
			error: {
				source: "omp-dispatch.workflowPreset",
				reason: 'Dispatch workflowPreset must be one of role-split, ghc-pr, single-node, not "swarm"',
			},
		});
	});

	test("the workflowPreset plugin setting and OMP_DISPATCH_WORKFLOW_PRESET select a built-in preset for the coordinator", async () => {
		const root = await mkdtemp("/tmp/dispatch-preset-settings-"),
			saved = { file: process.env.OMP_DISPATCH_WORKFLOW, preset: process.env.OMP_DISPATCH_WORKFLOW_PRESET };
		try {
			delete process.env.OMP_DISPATCH_WORKFLOW;
			delete process.env.OMP_DISPATCH_WORKFLOW_PRESET;
			await mkdir(join(root, ".omp"));
			const overrides = join(root, ".omp", "plugin-overrides.json");
			await writeFile(overrides, JSON.stringify({ settings: { "omp-dispatch": { workflowPreset: "ghc-pr" } } }));
			expect(await configuredWorkflow(root, join(root, "data"))).toEqual({ ok: true, value: await preset("ghc-pr") });
			process.env.OMP_DISPATCH_WORKFLOW_PRESET = "single-node";
			expect(await configuredWorkflow(root, join(root, "data"))).toEqual({ ok: true, value: await preset("single-node") });
			expect(await configuredWorkflow(root, join(root, "data"), "role-split")).toEqual({ ok: true, value: await preset("role-split") });
			process.env.OMP_DISPATCH_WORKFLOW_PRESET = "swarm";
			expect(await configuredWorkflow(root, join(root, "data"))).toMatchObject({
				ok: false,
				error: { source: "omp-dispatch.workflowPreset" },
			});
		} finally {
			for (const [key, value] of [
				["OMP_DISPATCH_WORKFLOW", saved.file],
				["OMP_DISPATCH_WORKFLOW_PRESET", saved.preset],
			] as const)
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			await rm(root, { recursive: true, force: true });
		}
	});

	test("workflowFile loads project-relative files, refuses missing or invalid values, and yields to OMP_DISPATCH_WORKFLOW", async () => {
		const source = await Bun.file(new URL("../src/default-workflow.yml", import.meta.url)).text();
		const root = await mkdtemp("/tmp/dispatch-workflow-file-settings-"),
			saved = { file: process.env.OMP_DISPATCH_WORKFLOW, preset: process.env.OMP_DISPATCH_WORKFLOW_PRESET };
		try {
			delete process.env.OMP_DISPATCH_WORKFLOW;
			delete process.env.OMP_DISPATCH_WORKFLOW_PRESET;
			await mkdir(join(root, ".omp"));
			await writeFile(join(root, "selected.yml"), source.replace("agent: dispatch-owner", "agent: project-owner"));
			const overrides = join(root, ".omp", "plugin-overrides.json");
			await writeFile(overrides, JSON.stringify({ settings: { "omp-dispatch": { workflowFile: "selected.yml" } } }));
			const selected = await configuredWorkflow(root, join(root, "data"));
			expect(selected).toMatchObject({ ok: true, value: { ticket: { states: { Coding: { agent: "project-owner" } } } } });

			await writeFile(overrides, JSON.stringify({ settings: { "omp-dispatch": { workflowFile: "missing.yml" } } }));
			expect(await configuredWorkflow(root, join(root, "data"))).toMatchObject({
				ok: false,
				error: { source: join(root, "missing.yml") },
			});

			process.env.OMP_DISPATCH_WORKFLOW = "selected.yml";
			expect(await configuredWorkflow(root, join(root, "data"))).toEqual(selected);

			process.env.OMP_DISPATCH_WORKFLOW = " ";
			expect(await configuredWorkflow(root, join(root, "data"))).toMatchObject({
				ok: false,
				error: { source: "omp-dispatch.workflowFile" },
			});

			delete process.env.OMP_DISPATCH_WORKFLOW;
			await writeFile(overrides, JSON.stringify({ settings: { "omp-dispatch": { workflowFile: 42 } } }));
			expect(await configuredWorkflow(root, join(root, "data"))).toMatchObject({
				ok: false,
				error: { source: "omp-dispatch.workflowFile" },
			});

			await writeFile(overrides, JSON.stringify({ settings: { "omp-dispatch": {} } }));
			expect(await configuredWorkflow(root, join(root, "data"))).toMatchObject({
				ok: true,
				value: { ticket: { states: { Coding: { agent: "dispatch-owner" } } } },
			});
		} finally {
			for (const [key, value] of [
				["OMP_DISPATCH_WORKFLOW", saved.file],
				["OMP_DISPATCH_WORKFLOW_PRESET", saved.preset],
			] as const)
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			await rm(root, { recursive: true, force: true });
		}
	});

	test("ghc-pr preset configures tree delivery, squash merge, inTree Verifying route, and ordered parent landTree states", async () => {
		const ghcPr = await preset("ghc-pr");
		expect(ghcPr.deliveryMode).toBe("tree");
		expect(ghcPr.mergeStrategy).toBe("squash");
		const verifying = ghcPr.ticket.states.Verifying;
		expect(verifying).toMatchObject({
			kind: "judge",
			subject: "mergeCommit",
			on: {
				passed: {
					branches: [{ when: { kind: "inTree", is: true }, to: "Done" }],
					otherwise: "Closing",
				},
			},
		});
		expect(ghcPr.parent.initial).toBe("Reviewing");
		expect(ghcPr.parent.states.Reviewing).toMatchObject({
			kind: "judge",
			on: { passed: { branches: [], otherwise: "LandingNonRoot" } },
		});
		expect(ghcPr.parent.states.LandingNonRoot).toMatchObject({
			kind: "action",
			action: { kind: "landTree", phase: "nonRoot", requires: ["Reviewing"] },
			on: { done: { branches: [], otherwise: "LandingRoot" } },
		});
		expect(ghcPr.parent.states.LandingRoot).toMatchObject({
			kind: "action",
			action: { kind: "landTree", phase: "root", requires: ["Reviewing"] },
			on: { done: { branches: [], otherwise: "Done" } },
		});
		expect(ghcPr.parent.states.Done).toMatchObject({ kind: "final" });
		expect(parseWorkflow(encodeWorkflow(ghcPr))).toEqual({ ok: true, value: ghcPr });
	});

	test("parent machine rejects inTree condition and validates landTree requires and phase", async () => {
		const base = encodeWorkflow(await preset("ghc-pr")) as Record<string, unknown>;
		const withParentInTree = structuredClone(base) as {
			parent: { states: Record<string, Record<string, unknown>> };
		};
		withParentInTree.parent.states.Reviewing = {
			...withParentInTree.parent.states.Reviewing,
			when: { inTree: true },
			otherwise: "Done",
		};
		expect(parseWorkflow(withParentInTree)).toEqual({
			ok: false,
			error: {
				path: "parent.states.Reviewing",
				reason: "the parent machine has no ticket target; use visits, all, any or not",
			},
		});

		const withBadRequires = structuredClone(base) as {
			parent: { states: Record<string, Record<string, unknown>> };
		};
		withBadRequires.parent.states.LandingNonRoot = {
			...withBadRequires.parent.states.LandingNonRoot,
			requires: ["Done"],
		};
		expect(parseWorkflow(withBadRequires)).toEqual({
			ok: false,
			error: {
				path: "parent.states.LandingNonRoot.requires",
				reason: "requires Done, which is not a parent judge state",
			},
		});

		const withBadPhase = structuredClone(base) as {
			parent: { states: Record<string, Record<string, unknown>> };
		};
		withBadPhase.parent.states.LandingRoot = {
			...withBadPhase.parent.states.LandingRoot,
			phase: "both",
		};
		expect(parseWorkflow(withBadPhase)).toMatchObject({
			ok: false,
			error: { path: "parent.states.LandingRoot.phase" },
		});

		const withNonBooleanInTree = structuredClone(base) as {
			ticket: { states: Record<string, Record<string, unknown>> };
		};
		withNonBooleanInTree.ticket.states.Verifying = {
			...withNonBooleanInTree.ticket.states.Verifying,
			on: {
				passed: [{ when: { inTree: "yes" }, to: "Done" }, { to: "Closing" }],
				rejected: "escalate",
				escalated: "escalate",
			},
		};
		expect(parseWorkflow(withNonBooleanInTree)).toEqual({
			ok: false,
			error: {
				path: "ticket.states.Verifying.on.passed[0].when.inTree",
				reason: "must be a boolean",
			},
		});

		const customTreeParent = encodeWorkflow(await preset("role-split")) as {
			workflowPreset?: string;
			parent: { initial: string; states: Record<string, unknown> };
		};
		delete customTreeParent.workflowPreset;
		customTreeParent.parent.states.Reviewing = {
			...(customTreeParent.parent.states.Reviewing as Record<string, unknown>),
			on: { passed: "Landing", rejected: "escalate", escalated: "escalate" },
		};
		delete customTreeParent.parent.states.Closing;
		customTreeParent.parent.states.Landing = {
			kind: "action",
			action: "landTree",
			phase: "root",
			requires: ["Reviewing"],
			on: { done: "Done" },
		};
		const parsedCustom = parseWorkflow(customTreeParent);
		expect(parsedCustom.ok).toBe(true);
		if (parsedCustom.ok) expect(workflowUsesGhc(parsedCustom.value)).toBe(true);
	});
});

describe("preset state flow", () => {
	test("role-split publishes the Owner's branch, waits for green CI, and seats review and accept on the PR head", async () => {
		const agenda = convene(await preset("role-split"));
		expect(currentSeat(agenda, TICKET, "owner")).toMatchObject({ kind: "work", state: "Coding", agent: "dispatch-owner" });
		const published = submitAndPublish(agenda, "owner");
		expect(ticketOf(published).state).toBe("Reviewing");
		expect(availableRoles(published, ticketOf(published))).toEqual(["review", "accept"]);
	});

	test("ghc-pr ignores a ghc verdict for another head, and the fifth Coding round escalates instead of gating again", async () => {
		let agenda = submitAndPublish(convene(await preset("ghc-pr")), "owner");
		const stale = facts({ pr: { kind: "open" } });
		stale.ghc = [
			{ pr: PR, head: "9".repeat(40), result: { kind: "failing", diagnostics: [{ check: "lint", where: "body", message: "old" }] } },
		];
		reconcile(agenda, stale, AT + 10);
		expect(ticketOf(agenda).state).toBe("GhcChecks");

		const failing = facts({
			pr: { kind: "open" },
			ghc: { kind: "failing", diagnostics: [{ check: "evidence", where: "evidence", message: "缺证据" }] },
		});
		for (let round = 1; round <= 4; round++) {
			reconcile(agenda, failing, AT + 10 * round);
			expect([round, ticketOf(agenda).state, ticketOf(agenda).visits.Coding]).toEqual([round, "Coding", round + 1]);
			if (round < 4) {
				agenda = submitAndPublish(agenda, "owner");
				expect(ticketOf(agenda).state).toBe("GhcChecks");
			}
		}
		agenda = submitAndPublish(agenda, "owner");
		expect(ticketOf(agenda).state).toBe(ESCALATED);
	});

	test("single-node runs one default-profile Tern seat, then zero-token publish, merge and close effects land the ticket in Done", async () => {
		const agenda = convene(await preset("single-node"));
		expect(currentSeat(agenda, TICKET, "lead")).toMatchObject({
			kind: "work",
			state: "Deliver",
			harness: { kind: "omp-tern" },
			profile: { kind: "default" },
		});
		const published = submitAndPublish(agenda, "lead");
		expect(ticketOf(published).state).toBe("Landing");
		expect(availableRoles(published, ticketOf(published))).toEqual([]);

		const merged = facts({ pr: { kind: "merged", sha: MERGE, at: 3_000 }, baseHead: MERGE });
		confirm(published, "merge", merged);
		expect(ticketOf(published)).toMatchObject({ state: "Closing", terminal: { kind: "merged", pr: PR, mergeSha: MERGE } });

		confirm(published, "setIssueState", facts({ pr: { kind: "merged", sha: MERGE, at: 3_000 }, baseHead: MERGE, issue: "closed" }));
		expect(ticketOf(published).state).toBe("Done");
		expect(ticketOf(published).pr?.head).toBe(HEAD);
	});
});
