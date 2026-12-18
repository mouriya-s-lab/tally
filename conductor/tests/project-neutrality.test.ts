import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

export type ProjectCouplingRule = "private_project_identifier" | "cluster_scheduler_coupling" | "host_os_test_ban";

export type ProjectCouplingViolation = {
	readonly file: string;
	readonly line: number;
	readonly rule: ProjectCouplingRule;
	readonly match: string;
};

type RuleSpec = {
	readonly name: ProjectCouplingRule;
	readonly pattern: RegExp;
};

const w = (...parts: readonly string[]): string => parts.join("");

const capitalize = (word: string): string => `${word[0]!.toUpperCase()}${word.slice(1)}`;

const boundaryTokenPattern = (lower: string): string => {
	const upper = lower.toUpperCase();
	const pascal = capitalize(lower);
	const nonUpperWordTail = "(?![A-Z](?![a-z])|[a-z])";
	return [
		`(?<![A-Za-z0-9])(?:${lower}|${pascal})(?![a-z])`,
		`(?<![A-Za-z0-9])${upper}${nonUpperWordTail}`,
		`(?<=[a-z0-9])${pascal}(?![a-z])`,
		`(?<=[a-z0-9])${upper}${nonUpperWordTail}`,
	].join("|");
};

const compoundCamelPattern = (firstLower: string, secondLower: string): string => {
	const firstUpper = firstLower.toUpperCase();
	const firstPascal = capitalize(firstLower);
	const secondPascal = capitalize(secondLower);
	return `(?:(?<![A-Za-z0-9])(?:${firstLower}|${firstPascal}|${firstUpper})|(?<=[a-z0-9])(?:${firstPascal}|${firstUpper}))${secondPascal}(?![a-z])`;
};

const MAC_OS = w("mac", "os");
const WORK_STATION = w("work", "station");

const RULES: readonly RuleSpec[] = [
	{
		name: "private_project_identifier",
		pattern: new RegExp(
			[
				w("pep", "gent"),
				w("sor", "oic"),
				`${w("sor", "oi")}[-_]?store`,
				w("bio", "mni"),
				w("duck", "lake"),
				w("omp", "[-_]?", "rpc", "[-_]?", "mux"),
				w("remote", "[-_]?", "step"),
				`(?<![A-Za-z0-9])${w("omp", "[-_]", "agent")}(?![a-z])`,
				`(?<![A-Za-z0-9])${w("lab", "[-_]", "web")}(?![a-z])`,
				`(?<![A-Za-z0-9])${w("bb", "[-_]", "reference")}(?![a-z])`,
				`(?<![A-Za-z0-9])${w("cen", "tral")}\\.py(?![a-z])`,
				`(?<![A-Za-z0-9])${w("pipe", "line")}\\.py(?![a-z])`,
			].join("|"),
			"gi",
		),
	},
	{
		name: "private_project_identifier",
		pattern: new RegExp(
			[
				compoundCamelPattern("omp", "agent"),
				compoundCamelPattern("lab", "web"),
				compoundCamelPattern("bb", "reference"),
				`(?<=[a-z0-9])(?:${w("Cen", "tral")}|${w("Pipe", "line")})\\.py(?![a-z])`,
			].join("|"),
			"g",
		),
	},
	{
		name: "cluster_scheduler_coupling",
		pattern: new RegExp(w("kom", "odo"), "gi"),
	},
	{
		name: "cluster_scheduler_coupling",
		pattern: new RegExp(boundaryTokenPattern(w("sl", "urm")), "g"),
	},
	{
		name: "host_os_test_ban",
		pattern: new RegExp(
			[
				`never\\*{0,2}\\s+run\\s+test[^\\n]{0,120}\\b(?:local|${MAC_OS}|${WORK_STATION})\\b`,
				`never\\*{0,2}\\s+(?:fall\\s+back|downgrade)[^\\n]{0,120}\\b(?:local|${MAC_OS}|${WORK_STATION})\\b`,
				`\\b(?:local\\s+${MAC_OS}\\s+${WORK_STATION}|local\\s+${WORK_STATION}\\s+tests?)\\b`,
			].join("|"),
			"gi",
		),
	},
];

const SKIP_DIRS = new Set([".git", "node_modules"]);
const SKIP_FILES = new Set(["bun.lock"]);
const SELF_REL_PATH = "conductor/tests/project-neutrality.test.ts";

export function scanTextForProjectCoupling(relPath: string, content: string): readonly ProjectCouplingViolation[] {
	const violations: ProjectCouplingViolation[] = [];
	const lines = content.split(/\r?\n/);
	for (let i = 0; i < lines.length; i += 1) {
		const text = lines[i]!;
		for (const rule of RULES) {
			rule.pattern.lastIndex = 0;
			for (let m = rule.pattern.exec(text); m !== null; m = rule.pattern.exec(text)) {
				violations.push({
					file: relPath,
					line: i + 1,
					rule: rule.name,
					match: m[0],
				});
			}
		}
	}
	return violations;
}

function normalizeRelPath(rootDir: string, fullPath: string): string {
	return relative(rootDir, fullPath).split(sep).join("/");
}

function collectTextFiles(rootDir: string, dir: string, out: string[]): void {
	const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		if (SKIP_DIRS.has(entry.name)) continue;
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			collectTextFiles(rootDir, fullPath, out);
			continue;
		}
		if (!entry.isFile()) continue;
		if (SKIP_FILES.has(entry.name)) continue;
		const relPath = normalizeRelPath(rootDir, fullPath);
		if (relPath === SELF_REL_PATH) continue;
		out.push(fullPath);
	}
}

export function scanRepositoryForProjectCoupling(rootDir: string): readonly ProjectCouplingViolation[] {
	const files: string[] = [];
	collectTextFiles(rootDir, rootDir, files);
	const violations: ProjectCouplingViolation[] = [];
	for (const fullPath of files) {
		const raw = readFileSync(fullPath);
		if (raw.includes(0)) continue;
		const relPath = normalizeRelPath(rootDir, fullPath);
		violations.push(...scanTextForProjectCoupling(relPath, raw.toString("utf8")));
	}
	return violations;
}

describe("project neutrality static gate", () => {
	test("flags private project identifiers, cluster schedulers, and host OS test bans case-insensitively with line numbers", () => {
		const sample = [
			`repo: ${w("Pep", "gent")}/deploy`,
			`env: ${w("PEP", "GENT")}_DESIGN_DIR=/tmp/${w("pep", "gent")}-design`,
			`resource: ${w("sor", "oic")}:acceptance and ${w("sor", "oic")}-ci`,
			`store: ${w("sor", "oi")}-store and ${w("sor", "oi")}_store`,
			`tools: ${w("Bio", "mni")}, ${w("Duck", "Lake")}, ${w("omp-", "rpc-", "mux")}, ${w("remote-", "step")}`,
			`services: ${w("omp-", "agent")}, ${w("lab-", "web")}, ${w("bb-", "reference")}`,
			`scripts: ${w("cen", "tral")}.py and ${w("pipe", "line")}.py`,
			`schedulers: ${w("Kom", "odo")} and ${w("Sl", "urm")}`,
			`NEVER run tests on the local ${w("mac", "OS")} ${WORK_STATION}`,
			`**NEVER** run test suites (cargo test, bun test) on the local ${w("mac", "OS")} ${WORK_STATION}`,
			`NEVER fall back to local ${w("mac", "OS")} ${WORK_STATION} tests`,
			`NEVER downgrade verification to local ${WORK_STATION} runs`,
			`Avoid local ${WORK_STATION} tests here`,
			`Do not touch the local ${w("mac", "OS")} ${WORK_STATION}`,
		].join("\n");

		const violations = scanTextForProjectCoupling("sample.md", sample);
		const byLine = (line: number): readonly ProjectCouplingViolation[] => violations.filter((v) => v.line === line);

		expect(byLine(1).map((v) => v.rule)).toEqual(["private_project_identifier"]);
		expect(byLine(2).map((v) => v.rule)).toEqual(["private_project_identifier", "private_project_identifier"]);
		expect(byLine(3).map((v) => v.rule)).toEqual(["private_project_identifier", "private_project_identifier"]);
		expect(byLine(4).map((v) => v.rule)).toEqual(["private_project_identifier", "private_project_identifier"]);
		expect(byLine(5).map((v) => v.rule)).toEqual([
			"private_project_identifier",
			"private_project_identifier",
			"private_project_identifier",
			"private_project_identifier",
		]);
		expect(byLine(6).map((v) => v.rule)).toEqual([
			"private_project_identifier",
			"private_project_identifier",
			"private_project_identifier",
		]);
		expect(byLine(7).map((v) => v.rule)).toEqual(["private_project_identifier", "private_project_identifier"]);
		expect(byLine(8).map((v) => v.rule)).toEqual(["cluster_scheduler_coupling", "cluster_scheduler_coupling"]);
		expect(byLine(9).some((v) => v.rule === "host_os_test_ban")).toBe(true);
		expect(byLine(10).some((v) => v.rule === "host_os_test_ban")).toBe(true);
		expect(byLine(11).some((v) => v.rule === "host_os_test_ban")).toBe(true);
		expect(byLine(12).some((v) => v.rule === "host_os_test_ban")).toBe(true);
		expect(byLine(13).some((v) => v.rule === "host_os_test_ban")).toBe(true);
		expect(byLine(14).some((v) => v.rule === "host_os_test_ban")).toBe(true);
		expect(violations.every((v) => v.file === "sample.md")).toBe(true);
	});

	test("flags SNAKE_CASE and camelCase coupling identifiers across proprietary, scheduler, and compound terms", () => {
		const cases: readonly (readonly [string, ProjectCouplingRule])[] = [
			[w("OMP_", "PEP", "GENT"), "private_project_identifier"],
			[w("ENV_", "SOR", "OIC"), "private_project_identifier"],
			[w("USE_", "BIO", "MNI"), "private_project_identifier"],
			[w("LOCAL_", "DUCK", "LAKE"), "private_project_identifier"],
			[w("ENV_", "KOM", "ODO"), "cluster_scheduler_coupling"],
			[w("RUN_", "SL", "URM"), "cluster_scheduler_coupling"],
			[w("MY_", "SOR", "OI", "_STORE"), "private_project_identifier"],
			[w("is", "Pep", "gent"), "private_project_identifier"],
			[w("pep", "gent", "Config"), "private_project_identifier"],
			[w("sor", "oic", "Cluster"), "private_project_identifier"],
			[w("runOn", "Sor", "oic"), "private_project_identifier"],
			[w("kom", "odo", "Stack"), "cluster_scheduler_coupling"],
			[w("sl", "urm", "Job"), "cluster_scheduler_coupling"],
			[w("bio", "mni", "Pack"), "private_project_identifier"],
			[w("duck", "lake", "Store"), "private_project_identifier"],
			[w("sor", "oi", "Store"), "private_project_identifier"],
			[w("run", "Sl", "urm"), "cluster_scheduler_coupling"],
			[w("run", "SL", "URM"), "cluster_scheduler_coupling"],
			[w("ENV_", "OMP_", "RPC_", "MUX"), "private_project_identifier"],
			[w("omp", "Rpc", "Mux"), "private_project_identifier"],
			[w("ENV_", "REMOTE_", "STEP"), "private_project_identifier"],
			[w("run", "Remote", "Step"), "private_project_identifier"],
			[w("ENV_", "OMP_", "AGENT"), "private_project_identifier"],
			[w("run", "Omp", "Agent"), "private_project_identifier"],
			[w("ENV_", "LAB_", "WEB"), "private_project_identifier"],
			[w("start", "Lab", "Web"), "private_project_identifier"],
			[w("ENV_", "BB_", "REFERENCE"), "private_project_identifier"],
			[w("use", "Bb", "Reference"), "private_project_identifier"],
			[w("run_", "cen", "tral", ".py"), "private_project_identifier"],
			[w("run", "Cen", "tral", ".py"), "private_project_identifier"],
			[w("my_", "pipe", "line", ".py"), "private_project_identifier"],
			[w("my", "Pipe", "line", ".py"), "private_project_identifier"],
		];

		for (const [token, expectedRule] of cases) {
			const hits = scanTextForProjectCoupling("identifiers.ts", `const x = ${token};`);
			expect(hits.map((v) => v.rule)).toEqual([expectedRule]);
		}
	});

	test("allows legitimate macOS LaunchAgent messages, CI runner targets, boundary non-matches, and generic fixtures", () => {
		const allowed = [
			`if (process.platform !== "darwin") return { ok: false, error: "LaunchAgent install is only supported on macOS" };`,
			"runs-on: macos-latest",
			"# 安装与管理本机 LaunchAgent 启动器（macOS）",
			"repo: acme/app#7",
			"env: ACME_DESIGN_DIR=/tmp/acme-design",
			"resources: [testbed:acceptance]",
			"local --after deps never hit GitHub while local dep remains in pool.json",
			"services: gitlab-web, collabWeb, labWebhook, comp-agent, compAgent, stompAgent, omp-rpc-host, OmpRpcSession",
			`words: ${w("sl", "urmed")}, ${w("mysl", "urm")}, ${w("runSl", "urmy")}, ${w("SL", "URMED")}`,
		].join("\n");

		expect(scanTextForProjectCoupling("allowed.ts", allowed)).toEqual([]);
	});

	test("repository contains zero project-specific contamination", () => {
		const repoRoot = join(import.meta.dir, "../..");
		const violations = scanRepositoryForProjectCoupling(repoRoot);
		const formatted = violations.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.match}`);
		expect(formatted).toEqual([]);
	});
});
