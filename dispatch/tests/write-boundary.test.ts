import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";
import { openTsProjects, relativePosix } from "./structure/ts-project.ts";
import { checkWriteBoundary, productionScope, type WriteBoundaryFailure, type WriteBoundaryReport } from "./structure/write-boundary.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURES = path.join(ROOT, ".write-boundary-fixtures");

type Case = { readonly name: string; readonly files: Readonly<Record<string, readonly string[]>>; readonly expected: readonly string[] };

const CONTRACTS_IMPORT = "../../../../src/ports/contracts.ts";
const MODEL_IMPORT = "../../../../src/domain/model.ts";
const OAR_HOST_IMPORT = "../../../../src/ports/oar-host.ts";
const TOOL_ENTRY_IMPORT = "../../../../omomp-shared/tool-entry.ts";

const CASES: readonly Case[] = [
	{
		name: "calls inside authoritative homes, read-only github calls and unrelated methods pass",
		files: {
			"src/runtime/controller.ts": [
				`import type { Agenda, IssueRef, IssueWrite, PrRef, PrWrite, Repo, Sha } from "${MODEL_IMPORT}";`,
				`import type { AgendaFiles, AskRequest, GitHubPort, GuardiansPort } from "${CONTRACTS_IMPORT}";`,
				"export async function run(",
				"\tfiles: AgendaFiles,",
				"\tgithub: GitHubPort,",
				"\tguardians: GuardiansPort,",
				"\tagenda: Agenda,",
				"\tissue: IssueRef,",
				"\tpr: PrRef,",
				"\trepo: Repo,",
				"\tsha: Sha,",
				"\tissueWrite: IssueWrite,",
				"\tprWrite: PrWrite,",
				"\task: AskRequest,",
				") {",
				"\tawait files.save(null, agenda);",
				"\tawait github.createIssue(issueWrite);",
				"\tawait github.addSubIssue(issue, issue);",
				'\tawait github.editIssueBody(issue, "hash", "body");',
				"\tawait github.setIssueOpen(issue, false);",
				"\tawait github.createPr(prWrite);",
				"\tawait github.editPr(pr, prWrite);",
				"\tawait github.mergePr(pr, sha);",
				'\tawait github.createBranch?.(repo, "tree/octo-app-1", sha);',
				"\tawait github.rerunCheck(repo, 1);",
				'\tawait github.comment(issue, "ok");',
				'\tawait github.setProjectField(issue, "status", "Done");',
				"\tawait guardians.requestAnswer(ask);",
				"}",
			],
			"src/ports/host.ts": [
				'import { z } from "@oh-my-pi/omptype/zod";',
				'import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent";',
				`import { omompTool } from "${TOOL_ENTRY_IMPORT}";`,
				'const def = { name: "ok", label: "ok", description: "ok", parameters: z.object({}), execute: async () => ({ content: [] }) };',
				"const wrapped = omompTool(def);",
				"export function start(base: CreateAgentSessionOptions, work: boolean) {",
				"\treturn createAgentSession(work ? { ...base, customTools: [omompTool(def)] } : { ...base, customTools: [wrapped] });",
				"}",
			],
			"src/ports/seat-router.ts": [
				`import { type OarSeatOptions, openOarSeat } from "${OAR_HOST_IMPORT}";`,
				"export const runSeat = (opts: OarSeatOptions) => openOarSeat(opts);",
			],
			"src/runtime/coordinator-daemon.ts": [
				`import { type OarHubOptions, openOarHub } from "${OAR_HOST_IMPORT}";`,
				"export const runHub = (opts: OarHubOptions) => openOarHub(opts);",
			],
			"omomp-shared/active-tools.ts": [
				'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
				'export const apply = (pi: Pick<ExtensionAPI, "getAllTools" | "setActiveTools">) => pi.setActiveTools(["bash"]);',
			],
			"omomp-shared/internal-url.ts": [
				'import type { InternalUrlRouter, ProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls";',
				"export const reg = (router: InternalUrlRouter, handler: ProtocolHandler) => router.register(handler);",
			],
			"src/runtime/reader.ts": [
				'import { z } from "@oh-my-pi/omptype/zod";',
				'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
				`import type { IssueRef, SourceScope } from "${MODEL_IMPORT}";`,
				`import type { GitHubPort } from "${CONTRACTS_IMPORT}";`,
				`import { omompTool } from "${TOOL_ENTRY_IMPORT}";`,
				'const def = { name: "ok", label: "ok", description: "ok", parameters: z.object({}), execute: async () => ({ content: [] }) };',
				"const wrapped = omompTool(def);",
				"export async function read(github: GitHubPort, scope: SourceScope, issue: IssueRef, pi: ExtensionAPI) {",
				'\tawait github.facts(scope, "read");',
				"\tawait github.issue(issue);",
				"\tpi.registerTool(omompTool(def));",
				"\tpi.registerTool(wrapped);",
				"\tconst cache = { save: (key: string) => key, register: (name: string) => name };",
				'\treturn [cache.save("k"), cache.register("r")];',
				"}",
			],
		},
		expected: [],
	},
	{
		name: "direct violations of agenda save, github mutators and guardians writes outside controller fail on exact lines",
		files: {
			"src/runtime/rogue.ts": [
				`import type { Agenda, IssueRef, IssueWrite, PrRef, PrWrite, Repo, Sha } from "${MODEL_IMPORT}";`,
				`import type { AgendaFiles, AskRequest, GitHubPort, GuardiansPort } from "${CONTRACTS_IMPORT}";`,
				"export async function rogue(",
				"\tfiles: AgendaFiles,",
				"\tgithub: GitHubPort,",
				"\tguardians: GuardiansPort,",
				"\tagenda: Agenda,",
				"\tissue: IssueRef,",
				"\tpr: PrRef,",
				"\trepo: Repo,",
				"\tsha: Sha,",
				"\tissueWrite: IssueWrite,",
				"\tprWrite: PrWrite,",
				"\task: AskRequest,",
				") {",
				"\tawait files.save(null, agenda);",
				"\tawait github.createIssue(issueWrite);",
				"\tawait github.addSubIssue(issue, issue);",
				'\tawait github.editIssueBody(issue, "hash", "body");',
				"\tawait github.setIssueOpen(issue, false);",
				"\tawait github.createPr(prWrite);",
				"\tawait github.editPr(pr, prWrite);",
				"\tawait github.mergePr(pr, sha);",
				'\tawait github.createBranch?.(repo, "tree/octo-app-1", sha);',
				"\tawait github.rerunCheck(repo, 1);",
				'\tawait github.comment(issue, "ok");',
				'\tawait github.setProjectField(issue, "status", "Done");',
				"\tawait guardians.requestAnswer(ask);",
				"}",
			],
		},
		expected: [
			"agenda-save-home src/runtime/rogue.ts:16 AgendaFiles.save",
			"github-write-home src/runtime/rogue.ts:17 GitHubPort.createIssue",
			"github-write-home src/runtime/rogue.ts:18 GitHubPort.addSubIssue",
			"github-write-home src/runtime/rogue.ts:19 GitHubPort.editIssueBody",
			"github-write-home src/runtime/rogue.ts:20 GitHubPort.setIssueOpen",
			"github-write-home src/runtime/rogue.ts:21 GitHubPort.createPr",
			"github-write-home src/runtime/rogue.ts:22 GitHubPort.editPr",
			"github-write-home src/runtime/rogue.ts:23 GitHubPort.mergePr",
			"github-write-home src/runtime/rogue.ts:24 GitHubPort.createBranch",
			"github-write-home src/runtime/rogue.ts:25 GitHubPort.rerunCheck",
			"github-write-home src/runtime/rogue.ts:26 GitHubPort.comment",
			"github-write-home src/runtime/rogue.ts:27 GitHubPort.setProjectField",
			"guardians-write-home src/runtime/rogue.ts:28 GuardiansPort.requestAnswer",
		],
	},
	{
		name: "seat launch homes and host hook homes fail when called from unauthorized files",
		files: {
			"src/runtime/sneaky-launch.ts": [
				'import { type CreateAgentSessionOptions, createAgentSession, type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
				'import type { InternalUrlRouter, ProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls";',
				`import { type OarHubOptions, type OarSeatOptions, openOarHub, openOarSeat } from "${OAR_HOST_IMPORT}";`,
				"export async function bad(",
				"\tsessionOpts: CreateAgentSessionOptions,",
				"\toarSeat: OarSeatOptions,",
				"\toarHub: OarHubOptions,",
				"\tpi: ExtensionAPI,",
				"\trouter: InternalUrlRouter,",
				"\thandler: ProtocolHandler,",
				") {",
				"\tawait createAgentSession(sessionOpts);",
				"\tawait openOarSeat(oarSeat);",
				"\tawait openOarHub(oarHub);",
				'\tpi.setActiveTools(["bash"]);',
				"\trouter.register(handler);",
				"}",
			],
		},
		expected: [
			"create-agent-session-home src/runtime/sneaky-launch.ts:12 createAgentSession",
			"oar-launch-home src/runtime/sneaky-launch.ts:13 openOarSeat",
			"oar-launch-home src/runtime/sneaky-launch.ts:14 openOarHub",
			"active-tools-home src/runtime/sneaky-launch.ts:15 ExtensionAPI.setActiveTools",
			"internal-url-register-home src/runtime/sneaky-launch.ts:16 InternalUrlRouter.register",
		],
	},
	{
		name: "unwrapped registerTool and customTools elements fail even inside allowed launch home",
		files: {
			"src/ports/host.ts": [
				'import { z } from "@oh-my-pi/omptype/zod";',
				'import { type CreateAgentSessionOptions, createAgentSession, type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
				`import { omompTool } from "${TOOL_ENTRY_IMPORT}";`,
				'const raw = { name: "raw", label: "raw", description: "raw", parameters: z.object({}), execute: async () => ({ content: [] }) };',
				"export async function bad(pi: ExtensionAPI, base: CreateAgentSessionOptions, flag: boolean) {",
				"\tpi.registerTool(raw);",
				"\tconst { registerTool } = pi;",
				"\tregisterTool(raw);",
				"\tawait createAgentSession({ ...base, customTools: [omompTool(raw), raw] });",
				"\tconst customTools = [raw];",
				"\tawait createAgentSession(flag ? { ...base, customTools } : { ...base, customTools: [omompTool(raw)] });",
				"}",
			],
		},
		expected: [
			"unwrapped-register-tool src/ports/host.ts:6 ExtensionAPI.registerTool",
			"unwrapped-register-tool src/ports/host.ts:8 ExtensionAPI.registerTool",
			"unwrapped-custom-tool src/ports/host.ts:9 createAgentSession.customTools",
			"unwrapped-custom-tool src/ports/host.ts:11 createAgentSession.customTools",
		],
	},
	{
		name: "destructuring, renamed destructuring, aliasing, bind, call and element access bypasses all fail",
		files: {
			"src/runtime/bypasses.ts": [
				`import type { Agenda, IssueRef, PrRef, Sha } from "${MODEL_IMPORT}";`,
				`import type { AgendaFiles, AskRequest, GitHubPort, GuardiansPort } from "${CONTRACTS_IMPORT}";`,
				"export async function sneaky(",
				"\tfiles: AgendaFiles,",
				"\tgithub: GitHubPort,",
				"\t{ requestAnswer }: GuardiansPort,",
				"\tagenda: Agenda,",
				"\tissue: IssueRef,",
				"\tpr: PrRef,",
				"\tsha: Sha,",
				"\task: AskRequest,",
				") {",
				"\tconst { mergePr } = github;",
				"\tawait mergePr(pr, sha);",
				"\tconst { save: persist } = files;",
				"\tawait persist(null, agenda);",
				"\tconst commentFn = github.comment;",
				'\tawait commentFn(issue, "hi");',
				"\tconst boundMerge = github.mergePr.bind(github);",
				"\tawait boundMerge(pr, sha);",
				"\tawait github.mergePr.call(github, pr, sha);",
				'\tawait github["setIssueOpen"](issue, false);',
				"\tawait requestAnswer(ask);",
				"}",
			],
		},
		expected: [
			"github-write-home src/runtime/bypasses.ts:14 GitHubPort.mergePr",
			"agenda-save-home src/runtime/bypasses.ts:16 AgendaFiles.save",
			"github-write-home src/runtime/bypasses.ts:18 GitHubPort.comment",
			"github-write-home src/runtime/bypasses.ts:20 GitHubPort.mergePr",
			"github-write-home src/runtime/bypasses.ts:21 GitHubPort.mergePr",
			"github-write-home src/runtime/bypasses.ts:22 GitHubPort.setIssueOpen",
			"guardians-write-home src/runtime/bypasses.ts:23 GuardiansPort.requestAnswer",
		],
	},
	{
		name: "Pick subtypes, structural subtype parameters and aliased imports fail",
		files: {
			"src/runtime/subtypes.ts": [
				'import { type CreateAgentSessionOptions, createAgentSession as bootSession, type ExtensionAPI } from "@oh-my-pi/pi-coding-agent";',
				'import * as agentPkg from "@oh-my-pi/pi-coding-agent";',
				`import type { Agenda, PortError, PrRef, Result, Sha } from "${MODEL_IMPORT}";`,
				`import type { GitHubPort, StateError } from "${CONTRACTS_IMPORT}";`,
				`import { type OarSeatOptions, openOarSeat as launchOar } from "${OAR_HOST_IMPORT}";`,
				"export async function viaPick(",
				'\tgh: Pick<GitHubPort, "mergePr">,",',
				'\tpi: Pick<ExtensionAPI, "setActiveTools">,",',
				"\tpr: PrRef,",
				"\tsha: Sha,",
				") {",
				"\tawait gh.mergePr(pr, sha);",
				'\tpi.setActiveTools(["bash"]);',
				"}",
				"export async function viaStructural(",
				"\tgh: { mergePr(pr: PrRef, head: Sha): Promise<Result<null, PortError>> },",
				"\tfiles: { save(expectedVersion: number | null, state: Agenda): Promise<Result<null, StateError>> },",
				"\tpr: PrRef,",
				"\tsha: Sha,",
				"\tagenda: Agenda,",
				") {",
				"\tawait gh.mergePr(pr, sha);",
				"\tawait files.save(null, agenda);",
				"}",
				"export async function viaAliasedImports(opts: CreateAgentSessionOptions, oar: OarSeatOptions) {",
				"\tawait bootSession(opts);",
				"\tawait agentPkg.createAgentSession(opts);",
				"\tawait launchOar(oar);",
				"}",
			],
		},
		expected: [
			"github-write-home src/runtime/subtypes.ts:12 GitHubPort.mergePr",
			"active-tools-home src/runtime/subtypes.ts:13 ExtensionAPI.setActiveTools",
			"github-write-home src/runtime/subtypes.ts:22 GitHubPort.mergePr",
			"agenda-save-home src/runtime/subtypes.ts:23 AgendaFiles.save",
			"create-agent-session-home src/runtime/subtypes.ts:26 createAgentSession",
			"create-agent-session-home src/runtime/subtypes.ts:27 createAgentSession",
			"oar-launch-home src/runtime/subtypes.ts:28 openOarSeat",
		],
	},
	{
		name: "write boundaries are hard red lines: fake exemption comments are ignored",
		files: {
			"src/runtime/fake-exempt.ts": [
				`import type { Agenda, PrRef, Sha } from "${MODEL_IMPORT}";`,
				`import type { AgendaFiles, GitHubPort } from "${CONTRACTS_IMPORT}";`,
				"export async function exemptAttempt(files: AgendaFiles, github: GitHubPort, agenda: Agenda, pr: PrRef, sha: Sha) {",
				"\t// WRITE-BOUNDARY-EXEMPT(agenda-save-home): emergency migration",
				"\tawait files.save(null, agenda);",
				"\t// write-boundary-exempt: trusted merge",
				"\tawait github.mergePr(pr, sha);",
				"}",
			],
		},
		expected: [
			"agenda-save-home src/runtime/fake-exempt.ts:5 AgendaFiles.save",
			"github-write-home src/runtime/fake-exempt.ts:7 GitHubPort.mergePr",
		],
	},
	{
		name: "github.createBranch outside src/runtime/controller.ts is caught by github-write-home",
		files: {
			"src/runtime/rogue-branch.ts": [
				`import type { Repo, Sha } from "${MODEL_IMPORT}";`,
				`import type { GitHubPort } from "${CONTRACTS_IMPORT}";`,
				"export async function rogueCreateBranch(github: GitHubPort, repo: Repo, sha: Sha) {",
				'\tawait github.createBranch?.(repo, "tree/octo-app-1", sha);',
				'\tawait github.createBranch!(repo, "tree/octo-app-2", sha);',
				"\tconst { createBranch } = github;",
				'\tawait createBranch?.(repo, "tree/octo-app-3", sha);',
				"}",
				'export async function roguePick(gh: Pick<GitHubPort, "createBranch">, repo: Repo, sha: Sha) {',
				'\tawait gh.createBranch?.(repo, "tree/octo-app-4", sha);',
				"}",
			],
		},
		expected: [
			"github-write-home src/runtime/rogue-branch.ts:4 GitHubPort.createBranch",
			"github-write-home src/runtime/rogue-branch.ts:5 GitHubPort.createBranch",
			"github-write-home src/runtime/rogue-branch.ts:7 GitHubPort.createBranch",
			"github-write-home src/runtime/rogue-branch.ts:10 GitHubPort.createBranch",
		],
	},
];

function caseDir(name: string): string {
	return path.join(FIXTURES, name.replace(/[^a-z0-9]+/gi, "-").toLowerCase());
}

function describeFailure(dir: string, failure: WriteBoundaryFailure): string {
	const local = relativePosix(dir, path.join(ROOT, failure.file));
	return `${failure.rule} ${local}:${failure.line} ${failure.target}`;
}

const virtualFiles = new Map(
	CASES.flatMap((fixture) =>
		Object.entries(fixture.files).map(([file, lines]) => [path.join(caseDir(fixture.name), file), lines.join("\n")] as const),
	),
);
const projects = openTsProjects(ROOT, virtualFiles);
let fixtureReport: WriteBoundaryReport;

beforeAll(async () => {
	fixtureReport = await checkWriteBoundary(projects, ROOT, [...virtualFiles.keys()]);
});

afterAll(async () => {
	await projects.close();
});

test("all production code respects authoritative write homes, seat launch homes and tool-entry wrappers", async () => {
	const scope = productionScope(ROOT);
	const report = await checkWriteBoundary(projects, ROOT, scope);
	expect(report.failures).toEqual([]);
	expect(report.scanned).toEqual(
		expect.arrayContaining([
			"index.ts",
			"src/runtime/controller.ts",
			"src/ports/host.ts",
			"omomp-shared/active-tools.ts",
			"omomp-shared/internal-url.ts",
		]),
	);
});

describe("write boundary gate against adversarial fixtures", () => {
	for (const fixture of CASES) {
		test(fixture.name, () => {
			const dir = caseDir(fixture.name);
			const prefix = `${relativePosix(ROOT, dir)}/`;
			const failures = fixtureReport.failures.filter((failure) => failure.file.startsWith(prefix));
			expect(failures.map((failure) => describeFailure(dir, failure))).toEqual([...fixture.expected]);
		});
	}
});
