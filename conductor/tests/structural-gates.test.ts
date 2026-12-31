import { describe, expect, test } from "bun:test";
import { join, relative, resolve } from "node:path";
import { HARNESSES } from "../src/harness/index.ts";
import { checkGates, type GateConfig, type GateViolation, overlayFileSystem, type SpawnHome } from "./structural-gates.ts";

const CONDUCTOR = resolve(import.meta.dir, "..");
const CONTRACT_ROOT = resolve(CONDUCTOR, "../skills/gh-contract/src");
const CONTRACT_ENTRY = join(CONTRACT_ROOT, "contract/index.ts");
const FIXTURE_DIR = join(CONDUCTOR, "gate-fixture");
const gh = (path: string): string => JSON.stringify(`../../skills/gh-contract/src/${path}`);

const FIXTURES: Record<string, string> = {
	"contract-legal.ts": `import { refKey } from ${gh("contract/index.ts")};\nexport const key = refKey;\n`,
	"contract-direct.ts": `import { run } from ${gh("proc.ts")};\nexport const r = run;\n`,
	"contract-type.ts": `import type { Diagnostic } from ${gh("model.ts")};\nexport type D = Diagnostic;\n`,
	"contract-reexport.ts": `export type { Diagnostic } from ${gh("model.ts")};\nexport * from ${gh("tree-pr.ts")};\n`,
	"contract-dynamic.ts": `export const land = await import(${gh("land.ts")});\nexport type Land = typeof import(${gh("land.ts")});\nconst name = "x";\nexport const any = await import(name);\n`,
	"omp-home.ts": `export function buildOmpRpcArgv(): string[] {\n\treturn ["omp"];\n}\nconst argv = buildOmpRpcArgv();\nBun.spawn(argv);\nBun.spawn(["omp", "--mode", "rpc"]);\nconst alias = Bun.spawn;\nexport { alias };\n`,
	"spawn-direct.ts": `export const p = Bun.spawn(["omp"]);\n`,
	"spawn-alias.ts": `const s = Bun.spawn;\nexport const p = s(["omp"]);\n`,
	"spawn-destructure.ts": `const { spawnSync: run } = Bun;\nexport const p = run(["omp"]);\n`,
	"spawn-renamed-import.ts": `import { execFile as ef } from "node:child_process";\nexport const p = ef("omp", []);\n`,
	"spawn-namespace.ts": `import * as cp from "node:child_process";\nexport const p = cp.spawn("omp");\n`,
	"spawn-dynamic.ts": `const cp = await import("node:child_process");\nexport const p = cp.spawnSync("omp");\n`,
	"spawn-promisify.ts": `import { execFile } from "node:child_process";\nimport { promisify } from "node:util";\nexport const run = promisify(execFile);\n`,
	"spawn-shell.ts": `export const out = await Bun.$\`omp --version\`;\n`,
	"spawn-type-only.ts": `import type { ChildProcess } from "node:child_process";\nexport type P = ChildProcess;\n`,
	"orphan-home.ts": `export const nothing = 1;\n`,
	"one-harness.ts": `export const port = 1;\n`,
	"neutral.ts": `import { port } from "./one-harness.ts";\nexport const isDim = (kind: string): boolean => kind === "dim" && port === 1;\n`,
	"not-neutral.ts": `import { port } from "./one-harness.ts";\nexport const own = { kind: "dim", port };\n`,
};

const FIXTURE_TSCONFIG = JSON.stringify({ extends: "../tsconfig.json", files: Object.keys(FIXTURES), include: [] });

const homes = (entries: readonly (readonly [string, SpawnHome])[]): ReadonlyMap<string, SpawnHome> => new Map(entries);

const byFile = (violations: readonly GateViolation[]): Record<string, string[]> => {
	const out: Record<string, string[]> = {};
	for (const v of violations) {
		const name = v.file.slice(FIXTURE_DIR.length + 1);
		out[name] = [...(out[name] ?? []), `${v.gate}:${v.line}`].sort();
	}
	return out;
};

describe("structural gates", () => {
	test("conductor production code reaches gh-contract only through its contract entry and spawns processes only in the reviewed homes", async () => {
		const config: GateConfig = {
			tsconfig: join(CONDUCTOR, "tsconfig.json"),
			productionDir: join(CONDUCTOR, "src"),
			contractRoot: CONTRACT_ROOT,
			contractEntry: CONTRACT_ENTRY,
			spawnHomes: homes([
				[join(CONDUCTOR, "src/ports/omp-rpc-host.ts"), { kind: "omp_argv", builder: "buildOmpRpcArgv" }],
				[
					join(CONDUCTOR, "src/ports/worktrees.ts"),
					{ kind: "reviewed", purpose: "git, gh, omp worktree and ovnfs for the primary repo cache and worktree isolation" },
				],
				[join(CONDUCTOR, "src/ports/published-work.ts"), { kind: "reviewed", purpose: "committing and pushing a seat's own branch" }],
				[join(CONDUCTOR, "src/launcher/launch-agent.ts"), { kind: "reviewed", purpose: "LaunchAgent install and the bun probe" }],
				[join(CONDUCTOR, "src/ports/dim-app-server.ts"), { kind: "reviewed", purpose: "starting and stopping a seat's dim App Server" }],
				[join(CONDUCTOR, "src/runtime/cli.ts"), { kind: "reviewed", purpose: "detached daemon start" }],
				[
					join(CONDUCTOR, "src/runtime/environments.ts"),
					{ kind: "reviewed", purpose: "configured environment load and health probe command" },
				],
			]),
			harnessNeutral: {
				files: [
					"domain/dsl.ts",
					"domain/issue-meta.ts",
					"domain/machine.ts",
					"ports/seat-host.ts",
					"ports/seat-workspace.ts",
					"ports/kept-seats.ts",
					"ports/oar-host.ts",
					"ports/gateway.ts",
					"runtime/daemon.ts",
					"runtime/cli.ts",
					"runtime/pool.ts",
					"runtime/store.ts",
					"runtime/state-codec.ts",
					"runtime/config.ts",
				].map((file) => join(CONDUCTOR, "src", file)),
				names: Object.keys(HARNESSES),
				modules: ["harness/omp.ts", "harness/agy.ts", "harness/dim.ts", "ports/dim-app-server.ts", "ports/omp-rpc-host.ts"].map((file) =>
					join(CONDUCTOR, "src", file),
				),
			},
		};
		expect(await checkGates(config)).toEqual([]);
	}, 60_000);

	test("source modules have no runtime import cycle, so the domain can read the harness table", async () => {
		const src = join(CONDUCTOR, "src");
		const transpiler = new Bun.Transpiler({ loader: "ts" });
		const imports = new Map<string, readonly string[]>();
		for (const file of new Bun.Glob("**/*.ts").scanSync(src)) {
			const path = join(src, file);
			const found = transpiler
				.scanImports((await Bun.file(path).text()).replace(/^#!.*/, ""))
				.filter((entry) => entry.path.startsWith("."));
			imports.set(
				path,
				found.map((entry) => resolve(path, "..", entry.path)),
			);
		}
		expect(imports.get(join(src, "domain/dsl.ts"))).toContain(join(src, "harness/index.ts"));
		const cycles: string[] = [];
		const done = new Set<string>();
		const visit = (path: string, trail: readonly string[]): void => {
			if (trail.includes(path)) {
				cycles.push([...trail.slice(trail.indexOf(path)), path].map((entry) => relative(src, entry)).join(" -> "));
				return;
			}
			if (done.has(path)) return;
			for (const next of imports.get(path) ?? []) visit(next, [...trail, path]);
			done.add(path);
		};
		for (const path of imports.keys()) visit(path, []);
		expect(cycles).toEqual([]);
	});

	test("the gates catch direct, renamed, destructured, dynamic, re-exported and promisified bypasses without flagging type-only use", async () => {
		const config: GateConfig = {
			tsconfig: join(FIXTURE_DIR, "tsconfig.json"),
			productionDir: FIXTURE_DIR,
			contractRoot: CONTRACT_ROOT,
			contractEntry: CONTRACT_ENTRY,
			spawnHomes: homes([
				[join(FIXTURE_DIR, "omp-home.ts"), { kind: "omp_argv", builder: "buildOmpRpcArgv" }],
				[join(FIXTURE_DIR, "orphan-home.ts"), { kind: "reviewed", purpose: "nothing" }],
			]),
			harnessNeutral: { files: [join(FIXTURE_DIR, "neutral.ts")], names: ["dim"], modules: [join(FIXTURE_DIR, "one-harness.ts")] },
			fs: overlayFileSystem(FIXTURE_DIR, { ...FIXTURES, "tsconfig.json": FIXTURE_TSCONFIG }),
		};
		expect(byFile(await checkGates(config))).toEqual({
			"contract-direct.ts": ["contract_boundary:1"],
			"contract-type.ts": ["contract_boundary:1"],
			"contract-reexport.ts": ["contract_boundary:1", "contract_boundary:2"],
			"contract-dynamic.ts": ["contract_boundary:1", "contract_boundary:2", "contract_boundary:4"],
			"omp-home.ts": ["process_spawn:6", "process_spawn:7"],
			"spawn-direct.ts": ["process_spawn:1"],
			"spawn-alias.ts": ["process_spawn:1"],
			"spawn-destructure.ts": ["process_spawn:1"],
			"spawn-renamed-import.ts": ["process_spawn:1", "process_spawn:2"],
			"spawn-namespace.ts": ["process_spawn:2"],
			"spawn-dynamic.ts": ["process_spawn:2"],
			"spawn-promisify.ts": ["process_spawn:1", "process_spawn:3"],
			"spawn-shell.ts": ["process_spawn:1"],
			"orphan-home.ts": ["process_spawn:1"],
			"neutral.ts": ["harness_neutrality:1", "harness_neutrality:2"],
		});
	}, 60_000);
});
