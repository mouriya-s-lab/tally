import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { availableRoles, currentSeat } from "../src/domain/engine.ts";
import { WORKFLOW_PRESETS } from "../src/domain/profile.ts";
import { encodeWorkflow, parseWorkflow } from "../src/domain/workflow.ts";
import { parseWorkflowSelection } from "../src/ports/runtime-settings.ts";
import { loadWorkflow } from "../src/ports/workflow.ts";
import { configuredWorkflow } from "../src/ports/workflow-settings.ts";
import { confirm, convene, facts, HEAD, MERGE, PR, preset, submitAndPublish, TICKET, ticketOf } from "./preset-fixture.ts";

async function collectFiles(dir: string): Promise<string[]> {
	const entries = await readdir(dir, { withFileTypes: true });
	const found: string[] = [];
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) found.push(...(await collectFiles(full)));
		else found.push(full);
	}
	return found;
}

describe("built-in workflow presets", () => {
	test("WORKFLOW_PRESETS is role-split and single-node, each passes strict validation, round-trips, and missing dataDir workflow is role-split", async () => {
		expect(WORKFLOW_PRESETS).toEqual(["role-split", "single-node"]);
		const [roleSplit, singleNode] = await Promise.all([preset("role-split"), preset("single-node")]);
		for (const workflow of [roleSplit, singleNode]) expect(parseWorkflow(encodeWorkflow(workflow))).toEqual({ ok: true, value: workflow });
		expect([roleSplit.workflowPreset, roleSplit.seatProfile]).toEqual(["role-split", { kind: "minimal" }]);
		expect([singleNode.workflowPreset, singleNode.seatProfile]).toEqual(["single-node", { kind: "default" }]);
		const root = await mkdtemp("/tmp/dispatch-presets-");
		try {
			expect(await loadWorkflow({ kind: "dataDir", path: join(root, "workflow.yml") })).toEqual({ ok: true, value: roleSplit });
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	test("the CLI preset outranks environment, environment outranks settings, a file outranks a preset at the same level, and unknown presets are rejected", () => {
		const settings = { workflowFile: "team.yml", workflowPreset: "single-node" };
		expect(parseWorkflowSelection(settings, { OMP_DISPATCH_WORKFLOW: "env.yml" }, "role-split")).toEqual({
			ok: true,
			value: { kind: "preset", preset: "role-split" },
		});
		expect(
			parseWorkflowSelection(settings, { OMP_DISPATCH_WORKFLOW: "env.yml", OMP_DISPATCH_WORKFLOW_PRESET: "single-node" }, null),
		).toEqual({
			ok: true,
			value: { kind: "file", file: "env.yml" },
		});
		expect(parseWorkflowSelection(settings, { OMP_DISPATCH_WORKFLOW_PRESET: "role-split" }, null)).toEqual({
			ok: true,
			value: { kind: "preset", preset: "role-split" },
		});
		expect(parseWorkflowSelection(settings, {}, null)).toEqual({ ok: true, value: { kind: "file", file: "team.yml" } });
		expect(parseWorkflowSelection({ workflowPreset: "single-node" }, { OMP_DISPATCH_WORKFLOW_PRESET: "" }, null)).toEqual({
			ok: true,
			value: { kind: "preset", preset: "single-node" },
		});
		expect(parseWorkflowSelection({ workflowPreset: "" }, {}, null)).toEqual({ ok: true, value: { kind: "dataDir" } });
		expect(parseWorkflowSelection({ workflowPreset: "ghc-pr" }, {}, null)).toEqual({
			ok: false,
			error: {
				source: "omp-dispatch.workflowPreset",
				reason: 'Dispatch workflowPreset must be one of role-split, single-node, not "ghc-pr"',
			},
		});
		expect(parseWorkflowSelection({ workflowPreset: "swarm" }, {}, null)).toEqual({
			ok: false,
			error: {
				source: "omp-dispatch.workflowPreset",
				reason: 'Dispatch workflowPreset must be one of role-split, single-node, not "swarm"',
			},
		});
	});

	test("the workflowPreset plugin setting and OMP_DISPATCH_WORKFLOW_PRESET select a built-in preset and reject unknown presets", async () => {
		const root = await mkdtemp("/tmp/dispatch-preset-settings-"),
			saved = { file: process.env.OMP_DISPATCH_WORKFLOW, preset: process.env.OMP_DISPATCH_WORKFLOW_PRESET };
		try {
			delete process.env.OMP_DISPATCH_WORKFLOW;
			delete process.env.OMP_DISPATCH_WORKFLOW_PRESET;
			await mkdir(join(root, ".omp"));
			const overrides = join(root, ".omp", "plugin-overrides.json");
			await writeFile(overrides, JSON.stringify({ settings: { "omp-dispatch": { workflowPreset: "single-node" } } }));
			expect(await configuredWorkflow(root, join(root, "data"))).toEqual({ ok: true, value: await preset("single-node") });
			process.env.OMP_DISPATCH_WORKFLOW_PRESET = "role-split";
			expect(await configuredWorkflow(root, join(root, "data"))).toEqual({ ok: true, value: await preset("role-split") });
			expect(await configuredWorkflow(root, join(root, "data"), "single-node")).toEqual({
				ok: true,
				value: await preset("single-node"),
			});
			process.env.OMP_DISPATCH_WORKFLOW_PRESET = "ghc-pr";
			expect(await configuredWorkflow(root, join(root, "data"))).toMatchObject({
				ok: false,
				error: { source: "omp-dispatch.workflowPreset" },
			});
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

	test("strict workflow parser rejects removed preset, deliveryMode, mergeStrategy, inTree, ghc, and landTree fields", async () => {
		const base = encodeWorkflow(await preset("role-split")) as Record<string, unknown>;

		expect(parseWorkflow({ ...structuredClone(base), workflowPreset: "ghc-pr" })).toMatchObject({
			ok: false,
			error: { path: "workflowPreset" },
		});
		expect(parseWorkflow({ ...structuredClone(base), deliveryMode: "tree" })).toMatchObject({
			ok: false,
			error: { path: "workflow.deliveryMode" },
		});
		expect(parseWorkflow({ ...structuredClone(base), mergeStrategy: "squash" })).toMatchObject({
			ok: false,
			error: { path: "workflow.mergeStrategy" },
		});

		const withGhcCondition = structuredClone(base) as {
			ticket: { states: Record<string, Record<string, unknown>> };
		};
		withGhcCondition.ticket.states.AwaitingChecks = {
			...withGhcCondition.ticket.states.AwaitingChecks,
			branches: [{ when: { ghc: "passing" }, to: "Reviewing" }],
		};
		expect(parseWorkflow(withGhcCondition)).toMatchObject({
			ok: false,
			error: { path: "ticket.states.AwaitingChecks.branches[0].when.ghc" },
		});

		const withInTree = structuredClone(base) as {
			ticket: { states: Record<string, Record<string, unknown>> };
		};
		withInTree.ticket.states.Verifying = {
			...withInTree.ticket.states.Verifying,
			on: {
				passed: [{ when: { inTree: true }, to: "Done" }, { to: "Closing" }],
				rejected: "escalate",
				escalated: "escalate",
			},
		};
		expect(parseWorkflow(withInTree)).toMatchObject({
			ok: false,
			error: { path: "ticket.states.Verifying.on.passed[0].when.inTree" },
		});

		const withLandTree = structuredClone(base) as {
			parent: { states: Record<string, Record<string, unknown>> };
		};
		withLandTree.parent.states.Closing = {
			kind: "action",
			action: "landTree",
			requires: ["Reviewing"],
			on: { done: "Done" },
		};
		expect(parseWorkflow(withLandTree)).toMatchObject({
			ok: false,
			error: { path: "parent.states.Closing.action" },
		});
	});

	test("production src/ contains zero ghc references", async () => {
		const srcDir = fileURLToPath(new URL("../src", import.meta.url));
		const files = await collectFiles(srcDir);
		expect(files.length).toBeGreaterThan(0);
		const matches: string[] = [];
		for (const file of files) {
			const relative = file.slice(srcDir.length + 1);
			if (/ghc/i.test(relative)) matches.push(`path:${relative}`);
			const text = await readFile(file, "utf8");
			if (/ghc/i.test(text)) matches.push(`content:${relative}`);
		}
		expect(matches).toEqual([]);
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
