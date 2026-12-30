import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { continuableConversation, DEFAULT_POLICY, harnessForRole, parsePolicyYaml } from "../src/domain/dsl.ts";
import { applyMetaToLaunch, launchToCliArgs, mergeAgendaLaunch, parseIssueConductorMeta } from "../src/domain/issue-meta.ts";
import { loadPromptTemplate, renderTemplate } from "../src/domain/prompts.ts";
import { parseResourceSpec, TRANSIT_STAGE_KINDS } from "../src/domain/resources.ts";
import { EMPTY_LAUNCH, type HarnessSpec } from "../src/domain/types.ts";
import { parseHarnessSpec } from "../src/harness/index.ts";
import type { HarnessKind, HarnessSpecOf } from "../src/harness/strategy.ts";
import { loadConductorConfig, loadWorkspaceConductorConfig } from "../src/runtime/config.ts";
import { formatConductorMetaYaml } from "../src/runtime/daemon.ts";
import { conversation } from "./fixtures.ts";

const tempRoot = mkdtempSync("/tmp/tally-conductor-dsl-");
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

describe("semantic DSL, config, and prompt templates", () => {
	test("every accepted form reads to its harness, and an unsupported name gives one error that lists the supported ones", () => {
		const accepted: readonly (readonly [unknown, HarnessSpec])[] = [
			["omp", { kind: "omp", profile: "tally" }],
			["omp:custom-clean", { kind: "omp", profile: "custom-clean" }],
			[{ kind: "omp" }, { kind: "omp", profile: "tally" }],
			["agy", { kind: "agy" }],
			[{ kind: "agy" }, { kind: "agy" }],
			[
				{ kind: "agy", model: "gemini-4-hydrogen", effort: "high" },
				{ kind: "agy", model: "gemini-4-hydrogen", effort: "high" },
			],
			["dim", { kind: "dim" }],
			[
				{ kind: "dim", model: "anthropic/m", effort: "high" },
				{ kind: "dim", model: "anthropic/m", effort: "high" },
			],
		];
		for (const [value, harness] of accepted) expect(parseHarnessSpec(value, "h")).toEqual({ ok: true, value: harness });
		for (const name of ["claude", "oar:dim", "oar:codex", "antigravity", "toString", ""]) {
			expect(parseHarnessSpec(name, "routing.default")).toEqual({
				ok: false,
				error: `routing.default: unknown harness "${name}" (use omp, omp:<profile>, agy, dim)`,
			});
		}
		expect(parseHarnessSpec({ kind: "oar", runtime: "dim" }, "h")).toEqual({
			ok: false,
			error: 'h: unknown harness kind "oar" (use omp, omp:<profile>, agy, dim)',
		});
		for (const refused of [
			{ kind: "agy", systemPrompt: "x" },
			{ kind: "dim", systemPrompt: "x" },
			"dim:fast",
			"agy:x",
			"omp:a/b",
			{ kind: "omp", profile: 3 },
		]) {
			expect(parseHarnessSpec(refused, "h").ok).toBe(false);
		}
	});

	test("a dim effort outside dim's levels is refused wherever a harness is parsed", async () => {
		const bad = { kind: "dim", effort: "banana" };
		const entries = [
			parseHarnessSpec(bad, "h"),
			parseHarnessSpec(JSON.stringify(bad), "--harness"),
			parsePolicyYaml("routing:\n  default: { kind: dim, effort: banana }\n"),
			parsePolicyYaml("routing:\n  roles:\n    review: { kind: dim, effort: banana }\n"),
			parseIssueConductorMeta("<!-- tally-conductor\nharness: { kind: dim, effort: banana }\n-->"),
		];
		const workspace = join(tempRoot, "bad-effort");
		mkdirSync(join(workspace, ".tally"), { recursive: true });
		writeFileSync(join(workspace, ".tally", "conductor.yml"), "harness: { kind: dim, effort: banana }\n");
		for (const parsed of [...entries, await loadWorkspaceConductorConfig(workspace)]) {
			expect(parsed.ok).toBe(false);
			if (!parsed.ok) expect(parsed.error).toContain('dim accepts none, minimal, low, medium, high, xhigh, max, got "banana"');
		}
		for (const effort of ["none", "minimal", "low", "medium", "high", "xhigh", "max"]) {
			expect(parseHarnessSpec({ ...bad, effort }, "h").ok).toBe(true);
		}
	});

	test("dim is accepted in every place a harness is configured, with a model and effort per role", async () => {
		const dim: HarnessSpec = { kind: "dim" };
		const tuned: HarnessSpec = { kind: "dim", model: "anthropic/claude-opus-5-6", effort: "medium" };
		const policy = parsePolicyYaml(`
routing:
  default: dim
  roles:
    review:
      kind: dim
      model: anthropic/claude-opus-5-6
      effort: medium
`);
		expect(policy.ok).toBe(true);
		if (!policy.ok) return;
		for (const role of ["deliver", "ci_fix", "conflict_fix", "acceptance"] as const) {
			expect(harnessForRole(policy.value, role)).toEqual(dim);
		}
		expect(harnessForRole(policy.value, "review")).toEqual(tuned);

		const meta = parseIssueConductorMeta("<!-- tally-conductor\nharness: dim\n-->");
		expect(meta.ok && meta.value?.harness).toEqual(dim);

		const workspace = join(tempRoot, "dim-workspace");
		mkdirSync(join(workspace, ".tally"), { recursive: true });
		writeFileSync(join(workspace, ".tally", "conductor.yml"), "harness: dim\n");
		const ws = await loadWorkspaceConductorConfig(workspace);
		expect(ws.ok && ws.value?.harness).toEqual(dim);
	});

	test("the README's configuration examples load", async () => {
		const readme = readFileSync(join(import.meta.dir, "../README.md"), "utf8");
		const [host, workspaceYaml] = [...readme.matchAll(/^```yaml\n([\s\S]*?)^```/gm)].map((match) => match[1] ?? "");
		const path = join(tempRoot, "readme.yml");
		writeFileSync(path, host ?? "");
		const loaded = await loadConductorConfig(path);
		if (!loaded.ok) throw new Error(loaded.error);
		expect(harnessForRole(loaded.value.policy, "review")).toEqual({ kind: "agy", model: "gemini-4-hydrogen", effort: "high" });
		expect(harnessForRole(loaded.value.policy, "ci_fix")).toEqual({ kind: "dim" });
		expect(harnessForRole(loaded.value.policy, "acceptance")).toEqual({ kind: "dim", effort: "medium" });

		const workspace = join(tempRoot, "readme-workspace");
		mkdirSync(join(workspace, ".tally"), { recursive: true });
		writeFileSync(join(workspace, ".tally", "conductor.yml"), workspaceYaml ?? "");
		const ws = await loadWorkspaceConductorConfig(workspace);
		expect(ws.ok && ws.value?.harness).toEqual({ kind: "omp", profile: "tally" });
	});

	test("the --harness argument written for a restarted daemon reads back to the same harness", () => {
		const specs: { readonly [K in HarnessKind]: readonly HarnessSpecOf<K>[] } = {
			omp: [
				{ kind: "omp", profile: "tally" },
				{ kind: "omp", profile: "other", model: "anthropic/claude-sonnet-5-6", effort: "low" },
			],
			agy: [{ kind: "agy" }, { kind: "agy", model: "gemini-4-hydrogen", effort: "high" }],
			dim: [{ kind: "dim" }, { kind: "dim", model: "openrouter/some:free", effort: "high" }],
		};
		for (const harness of Object.values(specs).flat()) {
			const [flag, value] = launchToCliArgs({ ...EMPTY_LAUNCH, harness });
			expect(flag).toBe("--harness");
			expect(parseHarnessSpec(value, "--harness")).toEqual({ ok: true, value: harness });
		}
	});

	test("a conversation continues only for the same role, harness and repository, and never for omp", () => {
		const dim: HarnessSpec = { kind: "dim" };
		const review = conversation("r", { harness: dim });
		const conversations = { review, deliver: conversation("omp-session") };
		expect(continuableConversation(conversations, "review", { ...dim, effort: "high" }, "acme/app")).toEqual(review);
		expect(continuableConversation(conversations, "review", dim, "acme/lib")).toBeNull();
		expect(continuableConversation(conversations, "review", { kind: "agy" }, "acme/app")).toBeNull();
		expect(continuableConversation(conversations, "deliver", dim, "acme/app")).toBeNull();
		expect(continuableConversation(conversations, "deliver", { kind: "omp", profile: "tally" }, "acme/app")).toBeNull();
		expect(continuableConversation(conversations, "acceptance", dim, "acme/app")).toBeNull();
	});

	test("the gateway is configured on the host only, by address and token file", async () => {
		const load = async (name: string, text: string) => {
			const path = join(tempRoot, `${name}.yml`);
			writeFileSync(path, text);
			return loadConductorConfig(path);
		};
		const defaults = await load("gw-default", "");
		expect(defaults.ok && defaults.value.gateway).toEqual({
			url: "http://127.0.0.1:4000",
			tokenFile: join(homedir(), ".omp", "auth-gateway.token"),
		});
		const custom = await load("gw-custom", "gateway:\n  url: http://10.0.0.5:4100/\n  tokenFile: ~/gw.token\n");
		expect(custom.ok && custom.value.gateway).toEqual({ url: "http://10.0.0.5:4100", tokenFile: join(homedir(), "gw.token") });
		const inline = await load("gw-token", "gateway:\n  token: hunter2\n");
		expect(inline.ok).toBe(false);
		if (!inline.ok) {
			expect(inline.error).toContain("gateway.tokenFile");
			expect(inline.error).not.toContain("hunter2");
		}
		expect((await load("gw-userinfo", "gateway:\n  url: http://user:pass@127.0.0.1:4000\n")).ok).toBe(false);
		expect((await load("gw-scheme", "gateway:\n  url: 127.0.0.1:4000\n")).ok).toBe(false);

		const workspace = join(tempRoot, "gw-workspace");
		mkdirSync(join(workspace, ".tally"), { recursive: true });
		writeFileSync(join(workspace, ".tally", "conductor.yml"), "gateway:\n  url: http://127.0.0.1:1\n");
		const ws = await loadWorkspaceConductorConfig(workspace);
		expect(ws.ok).toBe(false);
		if (!ws.ok) expect(ws.error).toContain('host-level key "gateway"');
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
		expect(harnessForRole(parsed.value, "review")).toEqual({ kind: "agy" });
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
		expect(loaded.value.policy.routing.defaultHarness).toEqual({ kind: "agy" });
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
