import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import { type BoundaryFailure, type BoundaryReport, checkDomainBoundary, domainScope } from "./structure/domain-boundary.ts";
import { openTsProjects, relativePosix } from "./structure/ts-project.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURES = path.join(ROOT, ".domain-boundary-fixtures");

type Case = { readonly name: string; readonly files: Readonly<Record<string, readonly string[]>>; readonly expected: readonly string[] };

const CASES: readonly Case[] = [
	{
		name: "pure domain code, sibling helpers and allowed modules pass",
		files: {
			"src/domain/pure.ts": [
				'import { createHash } from "node:crypto";',
				'import { z } from "@oh-my-pi/omptype/zod";',
				'import type { Helper } from "../meerkat/helper.ts";',
				'import { helper } from "../meerkat/helper.ts";',
				"function getBuiltinModule(name: string): string {",
				"\treturn name;",
				"}",
				"export const shape = z.object({ id: z.string() });",
				'export const digest = (text: string): Helper => helper(createHash("sha256").update(getBuiltinModule(text)).digest("hex"));',
			],
			"src/meerkat/helper.ts": [
				"export type Helper = { readonly value: string };",
				"export const helper = (value: string): Helper => ({ value });",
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
		name: "the bare builtin name, a builtin subpath and a namespace import fail like the node: form",
		files: {
			"src/domain/builtins.ts": [
				'import fs from "fs";',
				'import { readFile } from "node:fs/promises";',
				'import * as cp from "node:child_process";',
				"export { cp, fs, readFile };",
			],
		},
		expected: [
			"banned-module src/domain/builtins.ts:1 import node:fs",
			"banned-module src/domain/builtins.ts:2 import node:fs",
			"banned-module src/domain/builtins.ts:3 import node:child_process",
		],
	},
	{
		name: "type-only and side-effect imports of the host session package fail",
		files: {
			"src/domain/types.ts": [
				'import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";',
				'import "@oh-my-pi/pi-coding-agent";',
				"export type Session = AgentSession;",
			],
		},
		expected: [
			"banned-module src/domain/types.ts:1 import @oh-my-pi/pi-coding-agent",
			"banned-module src/domain/types.ts:2 import @oh-my-pi/pi-coding-agent",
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
			"src/domain/relative.ts": ['export { createAgentSession } from "../../../../node_modules/@oh-my-pi/pi-coding-agent/src/index.ts";'],
		},
		expected: ["banned-module src/domain/relative.ts:1 export-from @oh-my-pi/pi-coding-agent"],
	},
	{
		name: "a banned module laundered through repository files fails where it is imported, with the chain from the domain",
		files: {
			"src/domain/laundered.ts": [
				'import type { Disk } from "../ports/disk.ts";',
				'import { spawnIt } from "../shared/index.ts";',
				"export const use = (disk: Disk) => [disk, spawnIt];",
			],
			"src/ports/disk.ts": ['import type { Stats } from "node:fs";', "export type Disk = { readonly stats: Stats };"],
			"src/shared/index.ts": ['export * from "./io.ts";'],
			"src/shared/io.ts": ['import { spawn } from "node:child_process";', "export const spawnIt = spawn;"],
		},
		expected: [
			"banned-module src/ports/disk.ts:1 import node:fs via src/domain/laundered.ts:1",
			"banned-module src/shared/io.ts:1 import node:child_process via src/domain/laundered.ts:2 > src/shared/index.ts:1",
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

function caseDir(name: string): string {
	return path.join(FIXTURES, name.replace(/[^a-z0-9]+/gi, "-").toLowerCase());
}

function describeFailure(dir: string, failure: BoundaryFailure): string {
	const local = (file: string) => relativePosix(dir, path.join(ROOT, file));
	const subject = failure.kind === "banned-module" ? failure.banned : failure.text;
	const via = failure.via.length === 0 ? "" : ` via ${failure.via.map((hop) => `${local(hop.file)}:${hop.line}`).join(" > ")}`;
	return `${failure.kind} ${local(failure.file)}:${failure.line} ${failure.form} ${subject}${via}`;
}

const virtualFiles = new Map(
	CASES.flatMap((fixture) =>
		Object.entries(fixture.files).map(([file, lines]) => [path.join(caseDir(fixture.name), file), lines.join("\n")] as const),
	),
);
const projects = openTsProjects(ROOT, virtualFiles);
let fixtureReport: BoundaryReport;

beforeAll(async () => {
	fixtureReport = await checkDomainBoundary(
		projects,
		ROOT,
		[...virtualFiles.keys()].filter((file) => file.includes(`${path.sep}src${path.sep}domain${path.sep}`)),
	);
});

afterAll(async () => {
	await projects.close();
});

test("no src/domain file reaches the host session package, node:fs or node:child_process, directly or through repository files", async () => {
	const scope = domainScope(ROOT);
	const report = await checkDomainBoundary(projects, ROOT, scope);
	expect(report.failures).toEqual([]);
	expect(report.scanned).toEqual(expect.arrayContaining(scope.map((file) => relativePosix(ROOT, file))));
});

describe("domain boundary gate against adversarial fixtures", () => {
	for (const fixture of CASES) {
		test(fixture.name, () => {
			const dir = caseDir(fixture.name);
			const prefix = `${relativePosix(ROOT, dir)}/`;
			const failures = fixtureReport.failures.filter((failure) => failure.file.startsWith(prefix));
			expect(failures.map((failure) => describeFailure(dir, failure))).toEqual([...fixture.expected]);
		});
	}
});
