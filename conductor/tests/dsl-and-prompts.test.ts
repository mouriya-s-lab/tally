import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_OMP_PROFILE, DEFAULT_POLICY, harnessForRole, parseHarnessSpec, parsePolicyYaml } from "../src/domain/dsl.ts";
import { loadPromptTemplate, renderTemplate } from "../src/domain/prompts.ts";
import { loadConductorConfig } from "../src/runtime/config.ts";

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
		const yaml = `
maxConcurrentSeats: 4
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
