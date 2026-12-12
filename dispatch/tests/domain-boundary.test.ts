import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import {
	type BoundaryFailure,
	type BoundaryReport,
	checkDomainBoundary,
	checkViewBoundary,
	domainScope,
	viewScope,
} from "./structure/domain-boundary.ts";
import { openTsProjects, relativePosix } from "./structure/ts-project.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURES = path.join(ROOT, ".domain-boundary-fixtures");

type Case = { readonly name: string; readonly files: Readonly<Record<string, readonly string[]>>; readonly expected: readonly string[] };

const DOMAIN_CASES: readonly Case[] = [
	{
		name: "pure domain code, pure meerkat helpers, local shadows and allowed modules pass",
		files: {
			"src/domain/pure.ts": [
				'import { createHash } from "node:crypto";',
				'import { z } from "@oh-my-pi/omptype/zod";',
				'import type { Helper } from "../meerkat/markers.ts";',
				'import { helper } from "../meerkat/settlement.ts";',
				"function getBuiltinModule(name: string): string {",
				"\treturn name;",
				"}",
				"function fetch(input: string): string {",
				"\treturn input;",
				"}",
				"const local = { spawn: (cmd: string) => cmd, exit: (code: number) => code };",
				"export const shape = z.object({ id: z.string() });",
				'export const digest = (text: string): Helper => helper(createHash("sha256").update(getBuiltinModule(fetch(local.spawn(text)))).digest("hex"), local.exit(0));',
			],
			"src/meerkat/markers.ts": ["export type Helper = { readonly value: string; readonly code: number };"],
			"src/meerkat/settlement.ts": [
				'import type { Helper } from "./markers.ts";',
				"export const helper = (value: string, code: number): Helper => ({ value, code });",
			],
		},
		expected: [],
	},
	{
		name: "a static named import of node:fs fails on its line",
		files: {
			"src/domain/static.ts": [
				'import { z } from "@oh-my-pi/omptype/zod";',
				'import { readFileSync } from "node:fs";',
				"export { readFileSync, z };",
			],
		},
		expected: ["banned-module src/domain/static.ts:2 import node:fs"],
	},
	{
		name: "the bare builtin names, subpaths and namespace imports fail like node: forms",
		files: {
			"src/domain/builtins.ts": [
				'import fs from "fs";',
				'import { readFile } from "node:fs/promises";',
				'import * as cp from "node:child_process";',
				'import http from "http";',
				'import https from "node:https";',
				'import net from "net";',
				'import os from "os";',
				'import { YAML } from "bun";',
				'import { dlopen } from "bun:ffi";',
				"export { cp, dlopen, fs, http, https, net, os, readFile, YAML };",
			],
		},
		expected: [
			"banned-module src/domain/builtins.ts:1 import node:fs",
			"banned-module src/domain/builtins.ts:2 import node:fs",
			"banned-module src/domain/builtins.ts:3 import node:child_process",
			"banned-module src/domain/builtins.ts:4 import node:http",
			"banned-module src/domain/builtins.ts:5 import node:https",
			"banned-module src/domain/builtins.ts:6 import node:net",
			"banned-module src/domain/builtins.ts:7 import node:os",
			"banned-module src/domain/builtins.ts:8 import bun",
			"banned-module src/domain/builtins.ts:9 import bun:ffi",
		],
	},
	{
		name: "all banned external host and runtime packages fail in src/domain",
		files: {
			"src/domain/packages.ts": [
				'import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";',
				'import "@oh-my-pi/pi-coding-agent";',
				'import { validateToolArguments } from "@oh-my-pi/pi-ai";',
				'import { jsx } from "@oh-my-pi/pi-tui";',
				'import { sanitizeText } from "@oh-my-pi/pi-utils";',
				'import type { IR } from "@oh-my-pi/omptype";',
				'import { defaultRuntimes } from "@botiverse/oar";',
				"export type Types = [AgentSession, IR];",
				"export const values = [validateToolArguments, jsx, sanitizeText, defaultRuntimes];",
			],
		},
		expected: [
			"banned-module src/domain/packages.ts:1 import @oh-my-pi/pi-coding-agent",
			"banned-module src/domain/packages.ts:2 import @oh-my-pi/pi-coding-agent",
			"banned-module src/domain/packages.ts:3 import @oh-my-pi/pi-ai",
			"banned-module src/domain/packages.ts:4 import @oh-my-pi/pi-tui",
			"banned-module src/domain/packages.ts:5 import @oh-my-pi/pi-utils",
			"banned-module src/domain/packages.ts:6 import @oh-my-pi/omptype",
			"banned-module src/domain/packages.ts:7 import @botiverse/oar",
		],
	},
	{
		name: "repository layers outside pure domain fail directly",
		files: {
			"src/domain/layers.ts": [
				'import { portVal } from "../ports/p.ts";',
				'import { runVal } from "../runtime/r.ts";',
				'import { launchVal } from "../launcher/l.ts";',
				'import { viewVal } from "../view/v.ts";',
				'import { cfgVal } from "../meerkat/config.ts";',
				'import { sharedVal } from "../../omomp-shared/s.ts";',
				"export const all = [portVal, runVal, launchVal, viewVal, cfgVal, sharedVal];",
			],
			"src/ports/p.ts": ["export const portVal = 1;"],
			"src/runtime/r.ts": ["export const runVal = 2;"],
			"src/launcher/l.ts": ["export const launchVal = 3;"],
			"src/view/v.ts": ["export const viewVal = 4;"],
			"src/meerkat/config.ts": ["export const cfgVal = 5;"],
			"omomp-shared/s.ts": ["export const sharedVal = 6;"],
		},
		expected: [
			"banned-module src/domain/layers.ts:1 import src/ports",
			"banned-module src/domain/layers.ts:2 import src/runtime",
			"banned-module src/domain/layers.ts:3 import src/launcher",
			"banned-module src/domain/layers.ts:4 import src/view",
			"banned-module src/domain/layers.ts:5 import src/meerkat/config.ts",
			"banned-module src/domain/layers.ts:6 import omomp-shared",
		],
	},
	{
		name: "re-exports, star re-exports and type re-exports fail",
		files: {
			"src/domain/reexport.ts": [
				'export { createAgentSession } from "@oh-my-pi/pi-coding-agent";',
				'export * from "node:child_process";',
				'export type { Stats } from "node:fs";',
			],
		},
		expected: [
			"banned-module src/domain/reexport.ts:1 export-from @oh-my-pi/pi-coding-agent",
			"banned-module src/domain/reexport.ts:2 export-from node:child_process",
			"banned-module src/domain/reexport.ts:3 export-from node:fs",
		],
	},
	{
		name: "dynamic imports fail, and a computed specifier is unprovable",
		files: {
			"src/domain/dynamic.ts": [
				"export async function load(name: string): Promise<unknown> {",
				'\tconst cp = await import("node:child_process");',
				"\tconst fs = await import(`node:fs`);",
				"\tconst other = await import(name);",
				"\treturn [cp, fs, other];",
				"}",
			],
		},
		expected: [
			"banned-module src/domain/dynamic.ts:2 dynamic-import node:child_process",
			"banned-module src/domain/dynamic.ts:3 dynamic-import node:fs",
			"unresolvable-reference src/domain/dynamic.ts:4 dynamic-import import(name)",
		],
	},
	{
		name: "import type nodes and import-equals declarations fail",
		files: {
			"src/domain/typeof.ts": [
				'export type Fs = typeof import("node:fs");',
				'export type Session = import("@oh-my-pi/pi-coding-agent").AgentSession;',
				'import cp = require("node:child_process");',
				"export const spawn = cp.spawn;",
			],
		},
		expected: [
			"banned-module src/domain/typeof.ts:1 import-type-node node:fs",
			"banned-module src/domain/typeof.ts:2 import-type-node @oh-my-pi/pi-coding-agent",
			"banned-module src/domain/typeof.ts:3 import-equals node:child_process",
		],
	},
	{
		name: "require, an aliased require, createRequire and process.getBuiltinModule are module loaders",
		files: {
			"src/domain/loaders.ts": [
				'import { createRequire } from "node:module";',
				'const direct = require("node:child_process");',
				"const load = require;",
				'const aliased = load("node:fs");',
				'const created = createRequire(import.meta.url)("node:child_process");',
				'const builtin = process.getBuiltinModule("node:fs");',
				"export const loaded = [direct, aliased, created, builtin];",
			],
		},
		expected: [
			"banned-module src/domain/loaders.ts:2 module-loader-call node:child_process",
			"banned-module src/domain/loaders.ts:4 module-loader-call node:fs",
			"banned-module src/domain/loaders.ts:5 module-loader-call node:child_process",
			"banned-module src/domain/loaders.ts:6 module-loader-call node:fs",
		],
	},
	{
		name: "a relative path into the installed host package resolves to it and fails",
		files: {
			"src/domain/relative.ts": [
				'export { createAgentSession } from "../../../../../node_modules/@oh-my-pi/pi-coding-agent/src/index.ts";',
			],
		},
		expected: ["banned-module src/domain/relative.ts:1 export-from @oh-my-pi/pi-coding-agent"],
	},
	{
		name: "banned modules and globals laundered through allowed helpers fail with the chain from the domain",
		files: {
			"src/domain/laundered.ts": [
				'import { fetchIt } from "../meerkat/helper.ts";',
				'import { spawnIt } from "../shared/index.ts";',
				"export const use = () => [fetchIt, spawnIt];",
			],
			"src/meerkat/helper.ts": ['export const fetchIt = () => fetch("https://example.invalid");'],
			"src/shared/index.ts": ['export * from "./io.ts";'],
			"src/shared/io.ts": ['import { spawn } from "node:child_process";', "export const spawnIt = spawn;"],
		},
		expected: [
			"banned-global src/meerkat/helper.ts:1 identifier fetch via src/domain/laundered.ts:1",
			"banned-module src/shared/io.ts:1 import node:child_process via src/domain/laundered.ts:2 > src/shared/index.ts:1",
		],
	},
	{
		name: "global I/O calls, destructuring, aliasing and element accesses fail in src/domain",
		files: {
			"src/domain/globals.ts": [
				'export const a = () => Bun.spawn(["ls"]);',
				'export const b = () => Bun.spawnSync(["ls"]);',
				'export const c = () => Bun.file("/tmp/a");',
				'export const d = () => Bun.write("/tmp/a", "x");',
				'export const e = () => Bun.serve({ fetch: () => new Response("ok") });',
				"export const sh = () => Bun.$`echo hi`;",
				'export const g = () => fetch("https://example.invalid");',
				"export const h = () => process.exit(1);",
				"const { spawn } = Bun;",
				"const bAlias = Bun;",
				'export const aliasedSpawn = () => bAlias.spawn(["ls"]);',
				"const fAlias = fetch;",
				"const pAlias = process;",
				"export const aliasedExit = () => pAlias.exit(2);",
				"const { exit: die } = process;",
				"const { fetch: netFetch } = globalThis;",
				'export const elem = () => Bun["write"]("/tmp/b", "y");',
				"export const keep = [spawn, fAlias, die, netFetch];",
			],
		},
		expected: [
			"banned-global src/domain/globals.ts:1 property-access Bun.spawn",
			"banned-global src/domain/globals.ts:2 property-access Bun.spawnSync",
			"banned-global src/domain/globals.ts:3 property-access Bun.file",
			"banned-global src/domain/globals.ts:4 property-access Bun.write",
			"banned-global src/domain/globals.ts:5 property-access Bun.serve",
			"banned-global src/domain/globals.ts:6 property-access Bun.$",
			"banned-global src/domain/globals.ts:7 identifier fetch",
			"banned-global src/domain/globals.ts:8 property-access process.exit",
			"banned-global src/domain/globals.ts:9 destructuring Bun.spawn",
			"banned-global src/domain/globals.ts:11 property-access Bun.spawn",
			"banned-global src/domain/globals.ts:12 identifier fetch",
			"banned-global src/domain/globals.ts:14 property-access process.exit",
			"banned-global src/domain/globals.ts:15 destructuring process.exit",
			"banned-global src/domain/globals.ts:16 destructuring fetch",
			"banned-global src/domain/globals.ts:17 element-access Bun.write",
		],
	},
	{
		name: "the boundary is a hard red line: an exemption-looking annotation changes nothing",
		files: {
			"src/domain/annotated.ts": [
				"// domain-boundary-exempt: the parser needs the file system",
				'import { readFileSync } from "node:fs";',
				"export { readFileSync };",
			],
		},
		expected: ["banned-module src/domain/annotated.ts:2 import node:fs"],
	},
];

const VIEW_CASES: readonly Case[] = [
	{
		name: "pure view code with type-only runtime imports and allowed UI packages passes",
		files: {
			"src/view/pure.ts": [
				'import { z } from "@oh-my-pi/omptype/zod";',
				'import type { JSXNode } from "@oh-my-pi/pi-tui";',
				'import { sanitizeText } from "@oh-my-pi/pi-utils";',
				'import type { RuntimeNote } from "../runtime/note.ts";',
				"export const schema = z.object({ text: z.string() });",
				"export const render = (note: RuntimeNote): { text: string; node: JSXNode | null } => ({ text: sanitizeText(note.text), node: null });",
			],
			"src/runtime/note.ts": [
				'import { readFileSync } from "node:fs";',
				"export type RuntimeNote = { readonly text: string };",
				"export const read = () => readFileSync('/tmp/x', 'utf8');",
			],
		},
		expected: [],
	},
	{
		name: "view importing ports, launcher, runtime values or I/O builtins fails",
		files: {
			"src/view/bad.ts": [
				'import { p } from "../ports/port.ts";',
				'import { l } from "../launcher/launch.ts";',
				'import { r } from "../runtime/run.ts";',
				'import { readFile } from "node:fs/promises";',
				'import { spawn } from "node:child_process";',
				'import http from "http";',
				'import https from "node:https";',
				'import net from "net";',
				'import { dlopen } from "bun:ffi";',
				"export const bad = [p, l, r, readFile, spawn, http, https, net, dlopen];",
			],
			"src/ports/port.ts": ["export const p = 1;"],
			"src/launcher/launch.ts": ["export const l = 2;"],
			"src/runtime/run.ts": ["export const r = 3;"],
		},
		expected: [
			"banned-module src/view/bad.ts:1 import src/ports",
			"banned-module src/view/bad.ts:2 import src/launcher",
			"banned-module src/view/bad.ts:3 import src/runtime",
			"banned-module src/view/bad.ts:4 import node:fs",
			"banned-module src/view/bad.ts:5 import node:child_process",
			"banned-module src/view/bad.ts:6 import node:http",
			"banned-module src/view/bad.ts:7 import node:https",
			"banned-module src/view/bad.ts:8 import node:net",
			"banned-module src/view/bad.ts:9 import bun:ffi",
		],
	},
	{
		name: "view calling, destructuring or aliasing banned global I/O fails",
		files: {
			"src/view/globals.ts": [
				"// view-boundary-exempt: urgent telemetry",
				'export const a = () => Bun.spawn(["ls"]);',
				'export const b = () => Bun.spawnSync(["ls"]);',
				'export const c = () => Bun.write("/tmp/a", "x");',
				'export const d = () => Bun.serve({ fetch: () => new Response("ok") });',
				'export const e = () => fetch("https://example.invalid");',
				"export const f = () => process.exit(1);",
				"const { spawnSync } = Bun;",
				"const fAlias = fetch;",
				"export const keep = [spawnSync, fAlias];",
			],
		},
		expected: [
			"banned-global src/view/globals.ts:2 property-access Bun.spawn",
			"banned-global src/view/globals.ts:3 property-access Bun.spawnSync",
			"banned-global src/view/globals.ts:4 property-access Bun.write",
			"banned-global src/view/globals.ts:5 property-access Bun.serve",
			"banned-global src/view/globals.ts:6 identifier fetch",
			"banned-global src/view/globals.ts:7 property-access process.exit",
			"banned-global src/view/globals.ts:8 destructuring Bun.spawnSync",
			"banned-global src/view/globals.ts:9 identifier fetch",
		],
	},
];

function caseDir(group: string, name: string): string {
	return path.join(FIXTURES, group, name.replace(/[^a-z0-9]+/gi, "-").toLowerCase());
}

function describeFailure(dir: string, failure: BoundaryFailure): string {
	const local = (file: string) => relativePosix(dir, path.join(ROOT, file));
	const subject = failure.kind === "banned-module" ? failure.banned : failure.kind === "banned-global" ? failure.global : failure.text;
	const via = failure.via.length === 0 ? "" : ` via ${failure.via.map((hop) => `${local(hop.file)}:${hop.line}`).join(" > ")}`;
	return `${failure.kind} ${local(failure.file)}:${failure.line} ${failure.form} ${subject}${via}`;
}

const virtualFiles = new Map([
	...DOMAIN_CASES.flatMap((fixture) =>
		Object.entries(fixture.files).map(([file, lines]) => [path.join(caseDir("domain", fixture.name), file), lines.join("\n")] as const),
	),
	...VIEW_CASES.flatMap((fixture) =>
		Object.entries(fixture.files).map(([file, lines]) => [path.join(caseDir("view", fixture.name), file), lines.join("\n")] as const),
	),
]);
const projects = openTsProjects(ROOT, virtualFiles);
let domainFixtureReport: BoundaryReport;
let viewFixtureReport: BoundaryReport;

beforeAll(async () => {
	domainFixtureReport = await checkDomainBoundary(
		projects,
		ROOT,
		[...virtualFiles.keys()].filter(
			(file) => file.includes(`${path.sep}domain${path.sep}`) && file.includes(`${path.sep}src${path.sep}domain${path.sep}`),
		),
	);
	viewFixtureReport = await checkViewBoundary(
		projects,
		ROOT,
		[...virtualFiles.keys()].filter(
			(file) => file.includes(`${path.sep}view${path.sep}`) && file.includes(`${path.sep}src${path.sep}view${path.sep}`),
		),
	);
});

afterAll(async () => {
	await projects.close();
});

test("no src/domain file reaches banned packages, builtins, outer repository layers or global I/O", async () => {
	const scope = domainScope(ROOT);
	const report = await checkDomainBoundary(projects, ROOT, scope);
	expect(report.failures).toEqual([]);
	expect(report.scanned).toEqual(expect.arrayContaining(scope.map((file) => relativePosix(ROOT, file))));
});

test("no src/view file reaches ports, launcher, runtime values, I/O builtins or global I/O", async () => {
	const scope = viewScope(ROOT);
	const report = await checkViewBoundary(projects, ROOT, scope);
	expect(report.failures).toEqual([]);
	expect(report.scanned).toEqual(expect.arrayContaining(scope.map((file) => relativePosix(ROOT, file))));
});

describe("domain boundary gate against adversarial fixtures", () => {
	for (const fixture of DOMAIN_CASES) {
		test(fixture.name, () => {
			const dir = caseDir("domain", fixture.name);
			const prefix = `${relativePosix(ROOT, dir)}/`;
			const failures = domainFixtureReport.failures.filter((failure) => failure.file.startsWith(prefix));
			expect(failures.map((failure) => describeFailure(dir, failure))).toEqual([...fixture.expected]);
		});
	}
});

describe("view boundary gate against adversarial fixtures", () => {
	for (const fixture of VIEW_CASES) {
		test(fixture.name, () => {
			const dir = caseDir("view", fixture.name);
			const prefix = `${relativePosix(ROOT, dir)}/`;
			const failures = viewFixtureReport.failures.filter((failure) => failure.file.startsWith(prefix));
			expect(failures.map((failure) => describeFailure(dir, failure))).toEqual([...fixture.expected]);
		});
	}
});
