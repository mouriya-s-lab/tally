import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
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
				[join(CONDUCTOR, "src/launcher/launch-agent.ts"), { kind: "reviewed", purpose: "LaunchAgent install and the bun probe" }],
				[join(CONDUCTOR, "src/runtime/cli.ts"), { kind: "reviewed", purpose: "detached daemon start" }],
			]),
		};
		expect(await checkGates(config)).toEqual([]);
	}, 60_000);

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
		});
	}, 60_000);
});
