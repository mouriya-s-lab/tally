import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	parseCoordinatorSettings,
	parseRepoWorkspaces,
	parseRuntimeSettings,
	parseSeatHarness,
	readCoordinatorSettings,
	readRuntimeSettings,
	workspaceFor,
} from "../src/ports/runtime-settings.ts";

const VARIABLES = ["OMP_DISPATCH_DIR", "OMP_DISPATCH_RECOMPUTE_SECONDS", "OMP_DISPATCH_MEERKAT_CONFIG"] as const;

describe("dispatch runtime settings", () => {
	test("unset settings keep the defaults", () => {
		expect(parseRuntimeSettings({}, {}, "/work", "/agent/omp-dispatch")).toEqual({
			ok: true,
			value: { dataDir: "/agent/omp-dispatch", intervalSeconds: 120, meerkat: null },
		});
	});

	test("plugin settings resolve against the working directory and accept stored strings", () => {
		expect(
			parseRuntimeSettings(
				{ dataDir: "data", recomputeIntervalSeconds: "30", meerkatConfigDir: " ../meerkat " },
				{},
				"/work",
				"/agent/omp-dispatch",
			),
		).toEqual({ ok: true, value: { dataDir: "/work/data", intervalSeconds: 30, meerkat: "/meerkat" } });
		expect(parseRuntimeSettings({ recomputeIntervalSeconds: 45, meerkatConfigDir: "  " }, {}, "/work", "/d")).toEqual({
			ok: true,
			value: { dataDir: "/d", intervalSeconds: 45, meerkat: null },
		});
	});

	test("environment variables, empty included, take precedence over plugin settings", () => {
		expect(
			parseRuntimeSettings(
				{ dataDir: "plug", recomputeIntervalSeconds: 30, meerkatConfigDir: "meerkat" },
				{ OMP_DISPATCH_DIR: "envdata", OMP_DISPATCH_RECOMPUTE_SECONDS: "7", OMP_DISPATCH_MEERKAT_CONFIG: "" },
				"/work",
				"/d",
			),
		).toEqual({ ok: true, value: { dataDir: "/work/envdata", intervalSeconds: 7, meerkat: null } });
	});

	test("invalid values are refused naming their source", () => {
		const refused = (raw: Record<string, unknown>, env: Record<string, string>, source: string) => {
			const result = parseRuntimeSettings(raw, env, "/work", "/d");
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toStartWith(`${source} must be `);
		};
		for (const value of ["  ", "", 42]) refused({ dataDir: value }, {}, "omp-dispatch.dataDir");
		for (const value of [0, -1, 1.5, 2_147_484, "0", "1.5", "+3", "2147484", "12s", ""])
			refused({ recomputeIntervalSeconds: value }, {}, "omp-dispatch.recomputeIntervalSeconds");
		for (const value of [42, true, {}]) refused({ meerkatConfigDir: value }, {}, "omp-dispatch.meerkatConfigDir");
		refused({}, { OMP_DISPATCH_DIR: " " }, "OMP_DISPATCH_DIR");
		refused({ recomputeIntervalSeconds: 30 }, { OMP_DISPATCH_RECOMPUTE_SECONDS: "abc" }, "OMP_DISPATCH_RECOMPUTE_SECONDS");
		expect(parseRuntimeSettings({ recomputeIntervalSeconds: 2_147_483 }, {}, "/work", "/d")).toMatchObject({
			ok: true,
			value: { intervalSeconds: 2_147_483 },
		});
	});

	test("the coordinator reads project plugin overrides, and the environment overrides them", async () => {
		const root = await mkdtemp("/tmp/dispatch-runtime-settings-"),
			saved = VARIABLES.map((name) => process.env[name]);
		try {
			for (const name of VARIABLES) delete process.env[name];
			await mkdir(join(root, ".omp"));
			const overrides = join(root, ".omp", "plugin-overrides.json");
			await writeFile(
				overrides,
				JSON.stringify({ settings: { "omp-dispatch": { dataDir: "plug", recomputeIntervalSeconds: "30", meerkatConfigDir: "meerkat" } } }),
			);
			expect(await readRuntimeSettings(root)).toEqual({
				ok: true,
				value: { dataDir: join(root, "plug"), intervalSeconds: 30, meerkat: join(root, "meerkat") },
			});
			process.env.OMP_DISPATCH_MEERKAT_CONFIG = "";
			process.env.OMP_DISPATCH_DIR = "envdata";
			process.env.OMP_DISPATCH_RECOMPUTE_SECONDS = "7";
			expect(await readRuntimeSettings(root)).toEqual({
				ok: true,
				value: { dataDir: join(root, "envdata"), intervalSeconds: 7, meerkat: null },
			});
			for (const name of VARIABLES) delete process.env[name];
			await writeFile(overrides, JSON.stringify({ settings: { "omp-dispatch": { recomputeIntervalSeconds: "0" } } }));
			expect(await readRuntimeSettings(root)).toMatchObject({
				ok: false,
				error: 'omp-dispatch.recomputeIntervalSeconds must be whole seconds from 1 to 2147483, not "0"',
			});
		} finally {
			VARIABLES.forEach((name, index) => {
				const value = saved[index];
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			});
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe("dispatch coordinator settings", () => {
	test("parseSeatHarness parses omp-inproc, omp-tern, and oar:<runtime>, and refuses malformed inputs", () => {
		expect(parseSeatHarness("omp-inproc")).toEqual({ ok: true, value: { kind: "omp-inproc" } });
		expect(parseSeatHarness("omp-tern")).toEqual({ ok: true, value: { kind: "omp-tern" } });
		expect(parseSeatHarness("oar:antigravity")).toEqual({ ok: true, value: { kind: "oar", runtime: "antigravity" } });

		for (const bad of ["", "oar", "oar:BadName", "oar:a:b", "omp-tern:extra", "unknown"]) {
			expect(parseSeatHarness(bad).ok).toBe(false);
		}
	});

	test("parseRepoWorkspaces and workspaceFor expand ~, validate absolute paths, reject duplicates, and match case-insensitively", () => {
		const parsed = parseRepoWorkspaces("Acme/App=~/code/app, , org/lib=/opt/lib , solo/root=~", "/Users/dev");
		expect(parsed).toEqual({
			ok: true,
			value: [
				{ repo: { owner: "Acme", name: "App" }, path: "/Users/dev/code/app" },
				{ repo: { owner: "org", name: "lib" }, path: "/opt/lib" },
				{ repo: { owner: "solo", name: "root" }, path: "/Users/dev" },
			],
		});
		if (parsed.ok) {
			expect(workspaceFor(parsed.value, { owner: "acme", name: "app" })).toBe("/Users/dev/code/app");
			expect(workspaceFor(parsed.value, { owner: "ORG", name: "LIB" })).toBe("/opt/lib");
			expect(workspaceFor(parsed.value, { owner: "other", name: "repo" })).toBeNull();
		}

		expect(parseRepoWorkspaces("acme/app=relative/path", "/Users/dev").ok).toBe(false);
		expect(parseRepoWorkspaces("not-a-repo=/abs", "/Users/dev").ok).toBe(false);
		expect(parseRepoWorkspaces("acme/app=", "/Users/dev").ok).toBe(false);
		expect(parseRepoWorkspaces("acme/app=/a, ACME/APP=/b", "/Users/dev")).toEqual({
			ok: false,
			error: "repoWorkspaces names ACME/APP twice",
		});
	});

	test("parseCoordinatorSettings validates hubHarness, hubRuntime, hubModel, hubEffort, defaultSeatHarness, and repoWorkspaces", () => {
		expect(parseCoordinatorSettings({}, "/Users/dev")).toEqual({
			ok: true,
			value: { hub: null, seat: null, workspaces: [] },
		});

		expect(
			parseCoordinatorSettings(
				{
					hubHarness: "omp",
					hubModel: "claude-sonnet",
					hubEffort: "high",
					defaultSeatHarness: "omp-tern",
					repoWorkspaces: "acme/app=~/app",
				},
				"/Users/dev",
			),
		).toEqual({
			ok: true,
			value: {
				hub: { harness: { kind: "omp" }, model: "claude-sonnet", effort: "high" },
				seat: { kind: "omp-tern" },
				workspaces: [{ repo: { owner: "acme", name: "app" }, path: "/Users/dev/app" }],
			},
		});

		expect(
			parseCoordinatorSettings(
				{
					hubHarness: "oar",
					hubRuntime: "antigravity",
					hubModel: "gemini-pro",
					hubEffort: "medium",
					defaultSeatHarness: "oar:codex",
				},
				"/Users/dev",
			),
		).toEqual({
			ok: true,
			value: {
				hub: {
					harness: { kind: "oar", runtime: "antigravity", control: "userPromptMcp", model: "gemini-pro", effort: "medium" },
					model: "gemini-pro",
					effort: "medium",
				},
				seat: { kind: "oar", runtime: "codex" },
				workspaces: [],
			},
		});

		for (const orphan of [{ hubRuntime: "antigravity" }, { hubModel: "m" }, { hubEffort: "high" }]) {
			expect(parseCoordinatorSettings(orphan, "/Users/dev")).toEqual({
				ok: false,
				error: "omp-dispatch.hubRuntime, hubModel and hubEffort need omp-dispatch.hubHarness",
			});
		}

		expect(parseCoordinatorSettings({ hubHarness: "omp", hubRuntime: "codex" }, "/Users/dev").ok).toBe(false);
		expect(parseCoordinatorSettings({ hubHarness: "oar" }, "/Users/dev").ok).toBe(false);
		expect(parseCoordinatorSettings({ hubHarness: "oar", hubRuntime: "Bad" }, "/Users/dev").ok).toBe(false);
		expect(parseCoordinatorSettings({ hubHarness: "unknown" }, "/Users/dev").ok).toBe(false);
		expect(parseCoordinatorSettings({ defaultSeatHarness: "bad" }, "/Users/dev").ok).toBe(false);
		expect(parseCoordinatorSettings({ repoWorkspaces: "acme/app=relative" }, "/Users/dev").ok).toBe(false);
		for (const field of ["hubHarness", "hubRuntime", "hubModel", "hubEffort", "defaultSeatHarness", "repoWorkspaces"]) {
			const invalid = parseCoordinatorSettings({ [field]: 123 }, "/Users/dev");
			expect(invalid).toEqual({ ok: false, error: `omp-dispatch.${field} must be a string, not 123` });
		}
	});

	test("readCoordinatorSettings reads project plugin overrides and rejects invalid hub configuration", async () => {
		const root = await mkdtemp("/tmp/dispatch-coord-settings-");
		try {
			await mkdir(join(root, ".omp"));
			const overrides = join(root, ".omp", "plugin-overrides.json");
			await writeFile(
				overrides,
				JSON.stringify({
					settings: {
						"omp-dispatch": {
							hubHarness: "oar",
							hubRuntime: "antigravity",
							defaultSeatHarness: "omp-tern",
							repoWorkspaces: "acme/dispatch=/tmp",
						},
					},
				}),
			);
			expect(await readCoordinatorSettings(root)).toEqual({
				ok: true,
				value: {
					hub: { harness: { kind: "oar", runtime: "antigravity", control: "userPromptMcp" }, model: null, effort: null },
					seat: { kind: "omp-tern" },
					workspaces: [{ repo: { owner: "acme", name: "dispatch" }, path: "/tmp" }],
				},
			});

			await writeFile(overrides, JSON.stringify({ settings: { "omp-dispatch": { hubHarness: "", hubRuntime: "antigravity" } } }));
			expect(await readCoordinatorSettings(root)).toEqual({
				ok: false,
				error: "omp-dispatch.hubRuntime, hubModel and hubEffort need omp-dispatch.hubHarness",
			});
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});
