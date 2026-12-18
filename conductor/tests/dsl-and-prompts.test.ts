import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	DEFAULT_OMP_PROFILE,
	DEFAULT_POLICY,
	harnessForRole,
	parseHarnessSpec,
	parsePolicyYaml,
	parseResourceSpec,
	TRANSIT_STAGE_KINDS,
} from "../src/domain/dsl.ts";
import { applyMetaToLaunch, mergeAgendaLaunch, parseIssueConductorMeta } from "../src/domain/issue-meta.ts";
import { loadPromptTemplate, renderTemplate } from "../src/domain/prompts.ts";
import { EMPTY_LAUNCH } from "../src/domain/types.ts";
import { loadConductorConfig } from "../src/runtime/config.ts";
import { formatConductorMetaYaml } from "../src/runtime/daemon.ts";

const tempRoot = mkdtempSync("/tmp/tally-conductor-dsl-");
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

describe("semantic DSL, config, and prompt templates", () => {
	test("parses shorthand and structured harnesses and rejects oar overrides", () => {
		expect(parseHarnessSpec("omp", "h")).toEqual({ ok: true, value: { kind: "omp", profile: DEFAULT_OMP_PROFILE } });
		expect(parseHarnessSpec("omp:custom-clean", "h")).toEqual({ ok: true, value: { kind: "omp", profile: "custom-clean" } });
		expect(parseHarnessSpec("agy", "h")).toEqual({ ok: true, value: { kind: "oar", runtime: "antigravity" } });
		expect(parseHarnessSpec("oar:antigravity", "h")).toEqual({ ok: true, value: { kind: "oar", runtime: "antigravity" } });
		const refused = parseHarnessSpec({ kind: "oar", runtime: "antigravity", model: "x" }, "h");
		expect(refused.ok).toBe(false);
	});

	test("parses concise YAML policy and resolves role overrides", () => {
		expect(DEFAULT_POLICY.waitStallTimeoutSeconds).toBe(1200);
		expect(DEFAULT_POLICY.queueWaitStallTimeoutSeconds).toBe(7200);
		expect(DEFAULT_POLICY.seatToolTimeoutSeconds).toBe(1800);
		expect(DEFAULT_POLICY.seatMaxRuntimeSeconds).toBe(7200);
		const yaml = `
maxConcurrentSeats: 4
seatToolTimeoutSeconds: 2400
seatMaxRuntimeSeconds: 5400
waitStallTimeoutSeconds: 900
queueWaitStallTimeoutSeconds: 3600
maxReviewCycles: 2
maxConflictFixCycles: 4
autoReplayEvidence: true
routing:
  default: omp:tally
  roles:
    review: agy
    ci_fix: omp:fixer
    conflict_fix: omp:rebaser
    acceptance:
      kind: omp
      profile: tally
  promptsDir: ~/custom-prompts
`;
		const parsed = parsePolicyYaml(yaml);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.value.maxConcurrentSeats).toBe(4);
		expect(parsed.value.seatToolTimeoutSeconds).toBe(2400);
		expect(parsed.value.seatMaxRuntimeSeconds).toBe(5400);
		expect(parsed.value.waitStallTimeoutSeconds).toBe(900);
		expect(parsed.value.queueWaitStallTimeoutSeconds).toBe(3600);
		expect(parsed.value.maxConflictFixCycles).toBe(4);
		expect(harnessForRole(parsed.value, "deliver")).toEqual({ kind: "omp", profile: "tally" });
		expect(harnessForRole(parsed.value, "review")).toEqual({ kind: "oar", runtime: "antigravity" });
		expect(harnessForRole(parsed.value, "ci_fix")).toEqual({ kind: "omp", profile: "fixer" });
		expect(harnessForRole(parsed.value, "conflict_fix")).toEqual({ kind: "omp", profile: "rebaser" });
		expect(harnessForRole(parsed.value, "acceptance")).toEqual({ kind: "omp", profile: "tally" });
		expect(parsePolicyYaml("waitStallTimeoutSeconds: 0").ok).toBe(false);
		expect(parsePolicyYaml("queueWaitStallTimeoutSeconds: 0").ok).toBe(false);
		expect(parsePolicyYaml("seatToolTimeoutSeconds: 0").ok).toBe(false);
		expect(parsePolicyYaml("seatToolTimeoutSeconds: -5").ok).toBe(false);
		expect(parsePolicyYaml("seatToolTimeoutSeconds: 1.5").ok).toBe(false);
		expect(parsePolicyYaml("seatMaxRuntimeSeconds: 0").ok).toBe(false);
		expect(parsePolicyYaml("seatMaxRuntimeSeconds: -1").ok).toBe(false);
		expect(parsePolicyYaml("seatMaxRuntimeSeconds: 3.14").ok).toBe(false);
	});

	test("parses resource specs from domain dsl including waiting_external_deps stage", () => {
		expect(TRANSIT_STAGE_KINDS).toContain("waiting_external_deps");
		expect(parseResourceSpec(" testbed ")).toEqual({ ok: true, value: { raw: "testbed", name: "testbed", mode: "whole" } });
		expect(parseResourceSpec("testbed:acceptance")).toEqual({
			ok: true,
			value: { raw: "testbed:acceptance", name: "testbed", mode: "acceptance" },
		});
		expect(parseResourceSpec("testbed:transit")).toEqual({
			ok: true,
			value: { raw: "testbed:transit", name: "testbed", mode: "transit" },
		});
		expect(parseResourceSpec("testbed:waiting_external_deps")).toEqual({
			ok: true,
			value: { raw: "testbed:waiting_external_deps", name: "testbed", mode: "stage", stage: "waiting_external_deps" },
		});
		expect(parseResourceSpec("").ok).toBe(false);
		expect(parseResourceSpec("testbed:bogus").ok).toBe(false);
		expect(parseResourceSpec("bad tag").ok).toBe(false);
	});

	test("issue conductor meta accepts normalized resources, optional autoReplayEvidence, and explicitly rejects after", () => {
		const body = [
			"<!-- tally-conductor",
			"workspace: /Users/dev/acme",
			"resources:",
			"  - ' testbed:acceptance '",
			"  - gpu-node",
			"  - testbed:acceptance",
			"-->",
			'<!-- tally-conductor {"resources": ["gpu-node", "ci:transit"]} -->',
		].join("\n");
		const parsed = parseIssueConductorMeta(body);
		expect(parsed).toEqual({
			ok: true,
			value: {
				workspace: "/Users/dev/acme",
				repos: {},
				env: {},
				harness: null,
				promptsDir: null,
				resources: ["testbed:acceptance", "gpu-node", "ci:transit"],
			},
		});

		const omitted = parseIssueConductorMeta("<!-- tally-conductor\nworkspace: /tmp/ws\n-->");
		expect(omitted.ok).toBe(true);
		if (omitted.ok) {
			expect(omitted.value?.resources).toEqual([]);
			expect("autoReplayEvidence" in (omitted.value ?? {})).toBe(false);
		}

		const withReplay = parseIssueConductorMeta("<!-- tally-conductor\nautoReplayEvidence: false\n-->");
		expect(withReplay).toEqual({
			ok: true,
			value: {
				workspace: null,
				repos: {},
				env: {},
				harness: null,
				promptsDir: null,
				resources: [],
				autoReplayEvidence: false,
			},
		});
		if (withReplay.ok) {
			const merged = applyMetaToLaunch(EMPTY_LAUNCH, withReplay.value);
			expect(merged.autoReplayEvidence).toBe(false);
			expect(mergeAgendaLaunch(merged, { autoReplayEvidence: true }).autoReplayEvidence).toBe(true);
			expect("autoReplayEvidence" in mergeAgendaLaunch(EMPTY_LAUNCH, {})).toBe(false);
		}
		const formatted = `<!-- tally-conductor\n${formatConductorMetaYaml({ autoReplayEvidence: false, resources: ["testbed:acceptance"] })}\n-->`;
		const roundTripped = parseIssueConductorMeta(formatted);
		expect(roundTripped.ok).toBe(true);
		if (roundTripped.ok) {
			expect(roundTripped.value?.autoReplayEvidence).toBe(false);
			expect(roundTripped.value?.resources).toEqual(["testbed:acceptance"]);
		}

		expect(parseIssueConductorMeta("<!-- tally-conductor\nautoReplayEvidence: 'no'\n-->").ok).toBe(false);
		expect(parseIssueConductorMeta("<!-- tally-conductor\nresources: testbed:acceptance\n-->").ok).toBe(false);
		expect(parseIssueConductorMeta("<!-- tally-conductor\nresources:\n  - 123\n-->").ok).toBe(false);
		expect(parseIssueConductorMeta("<!-- tally-conductor\nresources:\n  - testbed:unknown\n-->").ok).toBe(false);

		const rejectedAfter = parseIssueConductorMeta("<!-- tally-conductor\nafter:\n  - acme/app#459\n-->");
		expect(rejectedAfter.ok).toBe(false);
		if (!rejectedAfter.ok) {
			expect(rejectedAfter.error).toContain("after");
			expect(rejectedAfter.error).toContain("依赖关系");
			expect(rejectedAfter.error).toContain("Depends on:");
		}
	});

	test("rejects the retired integration role and unknown roles in routing", () => {
		const retired = parsePolicyYaml("routing:\n  roles:\n    integration: omp\n");
		expect(retired.ok).toBe(false);
		if (!retired.ok) expect(retired.error).toContain("routing.roles.integration");
	});

	test("loads conductor.yml independently of omp-plugins.lock.json", async () => {
		const cfgPath = join(tempRoot, "conductor.yml");
		writeFileSync(
			cfgPath,
			`
dataDir: ${join(tempRoot, "state")}
policy:
  maxConcurrentSeats: 2
  routing:
    default: agy
launcher:
  webhookHost: 127.0.0.1
  webhookPort: 48592
  githubTrigger: label
  githubTriggerLabels: [ready]
`,
		);
		const loaded = await loadConductorConfig(cfgPath);
		expect(loaded.ok).toBe(true);
		if (!loaded.ok) return;
		expect(loaded.value.dataDir).toBe(join(tempRoot, "state"));
		expect(loaded.value.policy.routing.defaultHarness).toEqual({ kind: "oar", runtime: "antigravity" });
		expect(loaded.value.launcher.githubTrigger).toBe("label");
		expect(loaded.value.launcher.githubTriggerLabels).toEqual(["ready"]);
	});

	test("an empty config file still takes the data directory from TALLY_CONDUCTOR_DATA_DIR", async () => {
		const cfgPath = join(tempRoot, "empty.yml");
		writeFileSync(cfgPath, "");
		const previous = process.env.TALLY_CONDUCTOR_DATA_DIR;
		process.env.TALLY_CONDUCTOR_DATA_DIR = join(tempRoot, "from-env");
		try {
			const loaded = await loadConductorConfig(cfgPath);
			expect(loaded.ok && loaded.value.dataDir).toBe(join(tempRoot, "from-env"));
		} finally {
			if (previous === undefined) delete process.env.TALLY_CONDUCTOR_DATA_DIR;
			else process.env.TALLY_CONDUCTOR_DATA_DIR = previous;
		}
	});

	test("loads built-in prompt templates and lets promptsDir override individual roles", async () => {
		const builtin = await loadPromptTemplate("review", null);
		expect(builtin).toContain("tally_verdict");
		const rendered = renderTemplate(builtin, { issueKey: "acme/app#7", prKey: "acme/app#12", reviewMode: "incremental" });
		expect(rendered).toContain("acme/app#7");
		expect(rendered).toContain("incremental");

		const overrideDir = join(tempRoot, "prompts");
		mkdirSync(overrideDir, { recursive: true });
		writeFileSync(join(overrideDir, "deliver.md"), "CUSTOM {{issueKey}} {{targetBase}}");
		const custom = await loadPromptTemplate("deliver", overrideDir);
		expect(renderTemplate(custom, { issueKey: "acme/app#9", targetBase: "tree/acme-app-1" })).toBe("CUSTOM acme/app#9 tree/acme-app-1");
		const fallbackReview = await loadPromptTemplate("review", overrideDir);
		expect(fallbackReview).toContain("tally_verdict");
	});

	test("every seat role resolves to its own built-in template, with ci_fix reading ci-fix.md", async () => {
		const ciFix = await loadPromptTemplate("ci_fix", null);
		expect(ciFix).toContain("{{failedChecks}}");
		expect(ciFix).toContain("{{head}}");
		const conflictFix = await loadPromptTemplate("conflict_fix", null);
		expect(conflictFix).toContain("{{baseBranch}}");
		expect(conflictFix).toContain("{{headRefName}}");
		expect(conflictFix).toContain("{{prKey}}");
		const acceptance = await loadPromptTemplate("acceptance", null);
		expect(acceptance).toContain("{{recordIssueKey}}");
		expect(acceptance).toContain("{{targetKey}}");
		const deliver = await loadPromptTemplate("deliver", null);
		expect(deliver).toContain("{{targetBase}}");

		const overrideDir = join(tempRoot, "ci-fix-prompts");
		mkdirSync(overrideDir, { recursive: true });
		writeFileSync(join(overrideDir, "ci-fix.md"), "FIX {{head}}");
		expect(renderTemplate(await loadPromptTemplate("ci_fix", overrideDir), { head: "acme/app@abc" })).toBe("FIX acme/app@abc");
		expect(await loadPromptTemplate("acceptance", overrideDir)).toBe(acceptance);
	});
});
