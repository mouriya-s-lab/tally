import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRuntimeRegistry, type TurnOutcome } from "@botiverse/oar";
import { z } from "@oh-my-pi/omptype/zod";
import { SUSPENDED_MANIFEST, SUSPENDED_OVERLAY_PATCH } from "../../src/domain/collision.ts";
import { exactClosingBody, parseIssueReference, refKey } from "../../src/domain/identity.ts";
import type { ClosureGate, Ticket } from "../../src/domain/model.ts";
import { type AskBroker, startAskBroker } from "../../src/ports/ask-broker.ts";
import { createGitHubPort } from "../../src/ports/github.ts";
import { createProcessPort } from "../../src/ports/process.ts";
import { packageAgentProfiles } from "../../src/ports/seat-router.ts";
import { createAgendaFiles } from "../../src/ports/state.ts";
import { createTernOmpHost } from "../../src/ports/tern-omp-host.ts";
import { loadWorkflow } from "../../src/ports/workflow.ts";
import { bareCacheWorkspaces } from "../../src/ports/worktrees.ts";
import { CoordinatorDaemon, oarHub } from "../../src/runtime/coordinator-daemon.ts";
import { fakeRuntime, type McpReply, mcpCall, mcpUrl, type Turn } from "../oar-fixture.ts";
import { branchHead, type CiState, ciStateOf, type GitHubSeed, git, remotePath, type SimPr, type SimState } from "./github-sim.ts";

export const ISSUE_TREE_618_FIXTURE_SCRIPT = fileURLToPath(import.meta.url);
const GITHUB_SIM_SCRIPT = fileURLToPath(new URL("./github-sim.ts", import.meta.url));

export async function bundleSimShims(binDir: string, simDir: string, distDir: string): Promise<void> {
	mkdirSync(distDir, { recursive: true });
	const built = await Bun.build({
		entrypoints: [GITHUB_SIM_SCRIPT],
		outdir: distDir,
		target: "bun",
	});
	if (!built.success) {
		throw new Error(`Failed to bundle sim shims: ${built.logs.map((entry) => entry.message).join("; ")}`);
	}
	const ghBundle = join(distDir, "github-sim.js");
	const rawGh = readFileSync(ghBundle, "utf8");
	const headRefExpr = `\`refs/heads/$\x7bbranch}^{commit}\``;
	const pullRefExpr = `\`refs/pull/$\x7bpr.number}/head\``;
	const optimizedGh = rawGh
		.replace(
			`function branchHead(dir, repo, branch) {\n  const result = git(remoteOf(dir, repo), ["rev-parse", "--verify", "--quiet", ${headRefExpr}], true);\n  return result.code === 0 ? result.stdout : null;\n}`,
			`function branchHead(dir, repo, branch) {\n  const refFile = join(remoteOf(dir, repo), "refs", "heads", ...branch.split("/"));\n  if (existsSync(refFile)) return readFileSync(refFile, "utf8").trim();\n  const result = git(remoteOf(dir, repo), ["rev-parse", "--verify", "--quiet", ${headRefExpr}], true);\n  return result.code === 0 ? result.stdout : null;\n}`,
		)
		.replace(
			`if (headRepo === pr.repo)\n      git(remoteOf(dir, pr.repo), ["update-ref", ${pullRefExpr}, pr.lastHead]);`,
			`if (headRepo === pr.repo) {\n      const pullRef = join(remoteOf(dir, pr.repo), "refs", "pull", String(pr.number), "head");\n      if (!existsSync(pullRef) || readFileSync(pullRef, "utf8").trim() !== pr.lastHead)\n        git(remoteOf(dir, pr.repo), ["update-ref", ${pullRefExpr}, pr.lastHead]);\n    }`,
		);
	writeFileSync(ghBundle, optimizedGh);
	const ghShim = join(binDir, "gh");
	writeFileSync(ghShim, `#!/bin/sh\nSIM_GITHUB_DIR='${simDir}' exec '${process.execPath}' '${ghBundle}' "$@"\n`);
	chmodSync(ghShim, 0o755);
}

export const ISSUE_TREE_618_OWNER = "oh-my-omp";
export const ISSUE_TREE_618_ROOT = { repo: { owner: ISSUE_TREE_618_OWNER, name: "omp-config" }, number: 618 } as const;
export const ISSUE_TREE_618_ROOT_REF = "oh-my-omp/omp-config#618";
export const ISSUE_TREE_618_INTERMEDIATE_BRANCH = "integration/epic-618";
export const ISSUE_TREE_618_CI_FAIL_MARKER = "CI_BROKEN";

export const HERMETIC_GIT_ENV = {
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	XDG_CONFIG_HOME: "/dev/null",
} as const;

export type IssueTree618CodeSpec = {
	readonly ticketId: string;
	readonly issueRepo: string;
	readonly issueNumber: number;
	readonly issueRef: string;
	readonly targetRepo: string;
	readonly wave: 1 | 2;
	readonly deliveredFile: string;
	readonly title: string;
};

export const ISSUE_TREE_618_REPOS = [
	"oh-my-omp/omp-config",
	"oh-my-omp/shared",
	"oh-my-omp/omp-ask-ng",
	"oh-my-omp/omp-todo-ng",
	"oh-my-omp/omp-actual-terminal",
	"oh-my-omp/omp-sessions",
	"oh-my-omp/omp-dispatch",
	"oh-my-omp/omp-playbooks",
	"oh-my-omp/omp-remote-build",
	"oh-my-omp/omp-subagent-ng",
] as const;

export const ISSUE_TREE_618_CODE_SPECS: readonly IssueTree618CodeSpec[] = [
	{
		ticketId: "omp-config-619",
		issueRepo: "oh-my-omp/omp-config",
		issueNumber: 619,
		issueRef: "oh-my-omp/omp-config#619",
		targetRepo: "oh-my-omp/shared",
		wave: 1,
		deliveredFile: "src/delivered-619.ts",
		title: "Wave 1 shared foundation",
	},
	{
		ticketId: "omp-ask-ng-74",
		issueRepo: "oh-my-omp/omp-ask-ng",
		issueNumber: 74,
		issueRef: "oh-my-omp/omp-ask-ng#74",
		targetRepo: "oh-my-omp/omp-ask-ng",
		wave: 2,
		deliveredFile: "src/delivered-74.ts",
		title: "Wave 2 omp-ask-ng adoption",
	},
	{
		ticketId: "omp-todo-ng-162",
		issueRepo: "oh-my-omp/omp-todo-ng",
		issueNumber: 162,
		issueRef: "oh-my-omp/omp-todo-ng#162",
		targetRepo: "oh-my-omp/omp-todo-ng",
		wave: 2,
		deliveredFile: "src/delivered-162.ts",
		title: "Wave 2 omp-todo-ng adoption",
	},
	{
		ticketId: "omp-actual-terminal-100",
		issueRepo: "oh-my-omp/omp-actual-terminal",
		issueNumber: 100,
		issueRef: "oh-my-omp/omp-actual-terminal#100",
		targetRepo: "oh-my-omp/omp-actual-terminal",
		wave: 2,
		deliveredFile: "src/delivered-100.ts",
		title: "Wave 2 omp-actual-terminal adoption",
	},
	{
		ticketId: "omp-sessions-99",
		issueRepo: "oh-my-omp/omp-sessions",
		issueNumber: 99,
		issueRef: "oh-my-omp/omp-sessions#99",
		targetRepo: "oh-my-omp/omp-sessions",
		wave: 2,
		deliveredFile: "src/delivered-99.ts",
		title: "Wave 2 omp-sessions adoption",
	},
	{
		ticketId: "omp-dispatch-284",
		issueRepo: "oh-my-omp/omp-dispatch",
		issueNumber: 284,
		issueRef: "oh-my-omp/omp-dispatch#284",
		targetRepo: "oh-my-omp/omp-dispatch",
		wave: 2,
		deliveredFile: "src/delivered-284.ts",
		title: "Wave 2 omp-dispatch adoption",
	},
	{
		ticketId: "omp-playbooks-89",
		issueRepo: "oh-my-omp/omp-playbooks",
		issueNumber: 89,
		issueRef: "oh-my-omp/omp-playbooks#89",
		targetRepo: "oh-my-omp/omp-playbooks",
		wave: 2,
		deliveredFile: "src/delivered-89.ts",
		title: "Wave 2 omp-playbooks adoption",
	},
	{
		ticketId: "omp-remote-build-72",
		issueRepo: "oh-my-omp/omp-remote-build",
		issueNumber: 72,
		issueRef: "oh-my-omp/omp-remote-build#72",
		targetRepo: "oh-my-omp/omp-remote-build",
		wave: 2,
		deliveredFile: "src/delivered-72.ts",
		title: "Wave 2 omp-remote-build adoption",
	},
	{
		ticketId: "omp-subagent-ng-130",
		issueRepo: "oh-my-omp/omp-subagent-ng",
		issueNumber: 130,
		issueRef: "oh-my-omp/omp-subagent-ng#130",
		targetRepo: "oh-my-omp/omp-subagent-ng",
		wave: 2,
		deliveredFile: "src/delivered-130.ts",
		title: "Wave 2 omp-subagent-ng adoption",
	},
	{
		ticketId: "omp-config-620",
		issueRepo: "oh-my-omp/omp-config",
		issueNumber: 620,
		issueRef: "oh-my-omp/omp-config#620",
		targetRepo: "oh-my-omp/omp-config",
		wave: 2,
		deliveredFile: "src/delivered-620.ts",
		title: "Wave 2 omp-config adoption",
	},
];

export const ISSUE_TREE_618_ACCEPTANCE = {
	ticketId: "omp-config-621",
	issueRepo: "oh-my-omp/omp-config",
	issueNumber: 621,
	issueRef: "oh-my-omp/omp-config#621",
	targetRepo: "oh-my-omp/omp-config",
	wave: 3,
} as const;

export const ISSUE_TREE_618_WAVE1 = ISSUE_TREE_618_CODE_SPECS[0]!;
export const ISSUE_TREE_618_WAVE2 = ISSUE_TREE_618_CODE_SPECS.slice(1);

export type SeatTraceRecord = {
	readonly ticketId: string;
	readonly issueRef: string | null;
	readonly role: string;
	readonly seatKind: "work" | "judge";
	readonly revision: number;
	readonly cwd: string;
	readonly repo: string | null;
	readonly headSha: string | null;
	readonly startedAt: string;
	readonly finishedAt: string;
	readonly outcome: string;
	readonly handoffTool: string | null;
	readonly verdictOk: boolean | null;
};

export type CiCheckRecord = {
	readonly repo: string;
	readonly head: string;
	readonly state: CiState;
};

export type ClosureEscalationRecord = {
	readonly wokeAt: string;
	readonly reason: string;
};

const githubRequestLogSchema = z.object({
	at: z.string(),
	argv: z.array(z.string()),
	method: z.string().optional(),
	endpoint: z.string().optional(),
	status: z.number().optional(),
	query: z.string().optional(),
	problem: z.string().nullable().optional(),
	unhandled: z.boolean().optional(),
});

export type GitHubRequestLog = z.infer<typeof githubRequestLogSchema>;

export type RepoMainSnapshot = {
	readonly head: string | null;
	readonly files: readonly string[];
	readonly intermediateHead: string | null;
};

export type IssueTree618Trace = {
	readonly seats: readonly SeatTraceRecord[];
	readonly ciChecks: readonly CiCheckRecord[];
	readonly closureEscalation: ClosureEscalationRecord | null;
	readonly githubRequests: readonly GitHubRequestLog[];
	readonly githubState: SimState;
	readonly repoMains: Readonly<Record<string, RepoMainSnapshot>>;
};

export type TraceViolationCode =
	| "sub_issues_pagination"
	| "unhandled_github_request"
	| "wave_ordering"
	| "cross_repo_delivery"
	| "child_targets_intermediate_branch"
	| "child_open_until_landing"
	| "landing_pr_per_touched_repo"
	| "landing_order"
	| "ci_gate_before_review"
	| "reject_then_rework"
	| "dual_approval"
	| "at_most_once_merge"
	| "bare_repo_delivery"
	| "parent_closure";

export type TraceViolation = {
	readonly code: TraceViolationCode;
	readonly message: string;
	readonly subject?: string;
};

export type DriftBlindSpot = {
	readonly id: string;
	readonly boundary: string;
	readonly substituted: string;
	readonly blindSpot: string;
	readonly mitigation: string;
};

export type LiveAskVerification = {
	readonly tier1Answer: string;
	readonly tier2Answer: string;
	readonly tokenMode: number;
	readonly tokenFileRemoved: boolean;
	readonly seatActiveAfterAsks: boolean;
};

export type Full618ScenarioReport = {
	readonly preCrashAgendaId: string | null;
	readonly finalAgendaId: string | null;
	readonly finalLifecycle: string | null;
	readonly driverPhaseKind: string;
	readonly ticketCount: number;
	readonly contractRevision284: number | null;
	readonly terminalKind621: string | null;
	readonly restartTriggered: boolean;
	readonly daemonErrors: readonly string[];
	readonly hubWakes: readonly string[];
	readonly closureEscalation: ClosureEscalationRecord | null;
	readonly mcpToolsOk: readonly string[];
	readonly recovery100: {
		readonly transientDone: boolean;
		readonly resumedTransientPrompt: boolean;
		readonly nudgeDone: boolean;
		readonly nudgedPrompt: boolean;
	};
	readonly liveAsk: LiveAskVerification | null;
	readonly seats: readonly SeatTraceRecord[];
};

export type CollisionScenarioReport = {
	readonly finalLifecycle: string | null;
	readonly tickets: readonly (readonly [string, string, string | null])[];
	readonly daemonErrors: readonly string[];
	readonly observedSuspension: {
		readonly leader: string;
		readonly conflictPaths: readonly string[];
		readonly overlayPatchHasFollowerLine: boolean;
		readonly manifestMatches: boolean;
	} | null;
	readonly overlayPreservedOnResume: boolean;
};

export const DRIFT_BLIND_SPOTS: readonly DriftBlindSpot[] = [
	{
		id: "oar-llm-runtime",
		boundary: "OAR Runtime session boundary (in-process scripted Runtime)",
		substituted: "Real LLM model turns and external ACP/OAR child-process transport",
		blindSpot:
			"Prompt comprehension drift, tool-argument hallucination, context-window compaction, provider rate-limit headers, and real ACP framing or placement issues",
		mitigation: "Periodic real-model smoke tests (OMP_DISPATCH_AGY_E2E=1) and manual pre-release verification",
	},
	{
		id: "github-cli-sim",
		boundary: "gh CLI process boundary (tests/sim/github-sim.ts)",
		substituted: "Live GitHub GraphQL/REST API and branch-protection rulesets",
		blindSpot:
			"GitHub API schema changes, secondary rate limits, mergeable/check-suite eventual consistency lag, and cross-repo closing-keyword indexing delays",
		mitigation: "Live GitHub smoke checks on real repositories and periodic gh API contract audits",
	},
	{
		id: "ci-status-sim",
		boundary: "Required status check rollup boundary (tests/sim/github-sim.ts)",
		substituted: "Real GitHub Actions workflow runs and check-suite conclusions",
		blindSpot: "Asynchronous workflow queuing, flaky runner cancellations, and check-run vs status-context schema divergence",
		mitigation: "Live GitHub repository CI smoke runs covering real check-suite transitions",
	},
	{
		id: "ask-broker-client",
		boundary: "HTTP/SSE AskBroker loopback boundary (src/ports/ask-broker.ts)",
		substituted: "Real omp extension ask-tool client and Tern pane host",
		blindSpot: "omp extension loading order, client-side SSE reconnection behavior, and Tern PTY lifecycle quirks",
		mitigation: "Tern/omp integration tests and real desktop smoke runs",
	},
];

export function twelveLineSharedFile(overrides: Readonly<Record<number, string>> = {}): string {
	return `${Array.from({ length: 12 }, (_, index) => overrides[index + 1] ?? `line ${index + 1}`).join("\n")}\n`;
}

function targetMetaLine(targetRepo: string, branch: string = ISSUE_TREE_618_INTERMEDIATE_BRANCH): string {
	return `<!-- dispatch:meta ${JSON.stringify({ target: `${targetRepo}@${branch}` })} -->`;
}

export function createIssueTree618Seed(): GitHubSeed {
	const wave2Depends = "- Depends on: oh-my-omp/omp-config#619：需要共享模块先行落地";
	const wave3Depends = `- Depends on: ${ISSUE_TREE_618_CODE_SPECS.map((spec) => spec.issueRef).join(" ")}`;

	return {
		viewer: "sim",
		repos: {
			"oh-my-omp/omp-config": {
				defaultBranch: "main",
				requiredChecks: ["ci/test"],
				ciDefault: "SUCCESS",
				files: { "README.md": "# omp-config\n", "src/index.ts": 'export const pkg = "omp-config";\n' },
				issues: [
					{
						number: 618,
						title: "Epic: #618 Cross-repo 3-wave rollout",
						body: "Coordinate Wave 1 shared foundation, Wave 2 9-repo rollout, and Wave 3 acceptance.",
						children: [
							619,
							{ owner: "oh-my-omp", name: "omp-ask-ng", number: 74 },
							{ owner: "oh-my-omp", name: "omp-todo-ng", number: 162 },
							{ owner: "oh-my-omp", name: "omp-actual-terminal", number: 100 },
							{ owner: "oh-my-omp", name: "omp-sessions", number: 99 },
							{ owner: "oh-my-omp", name: "omp-dispatch", number: 284 },
							{ owner: "oh-my-omp", name: "omp-playbooks", number: 89 },
							{ owner: "oh-my-omp", name: "omp-remote-build", number: 72 },
							{ owner: "oh-my-omp", name: "omp-subagent-ng", number: 130 },
							620,
							621,
						],
					},
					{
						number: 619,
						title: "Wave 1 shared foundation",
						body: [
							targetMetaLine("oh-my-omp/shared"),
							"- **Repo**: `oh-my-omp/shared`",
							"- Depends on: 无",
							"",
							"Deliver shared contracts in oh-my-omp/shared before Wave 2 followers start.",
						].join("\n"),
					},
					{
						number: 620,
						title: "Wave 2 omp-config adoption",
						body: [
							targetMetaLine("oh-my-omp/omp-config"),
							"- **Repo**: `oh-my-omp/omp-config`",
							wave2Depends,
							"",
							"Adopt shared foundation in omp-config.",
						].join("\n"),
					},
					{
						number: 621,
						title: "Wave 3 总体验收",
						body: [
							targetMetaLine("oh-my-omp/omp-config"),
							"类型：总体验收",
							"- **Repo**: `oh-my-omp/omp-config`",
							wave3Depends,
							"",
							"Verify all 10 deliveries end-to-end; no code changes required.",
						].join("\n"),
					},
				],
			},
			"oh-my-omp/shared": {
				defaultBranch: "main",
				requiredChecks: ["ci/test"],
				ciDefault: "SUCCESS",
				files: { "README.md": "# shared\n", "src/index.ts": 'export const pkg = "shared";\n' },
			},
			"oh-my-omp/omp-ask-ng": {
				defaultBranch: "main",
				requiredChecks: ["ci/test"],
				ciDefault: "SUCCESS",
				ciFailMarker: ISSUE_TREE_618_CI_FAIL_MARKER,
				files: { "README.md": "# omp-ask-ng\n", "src/index.ts": 'export const pkg = "omp-ask-ng";\n' },
				issues: [
					{
						number: 74,
						title: "Wave 2 omp-ask-ng adoption",
						body: [
							targetMetaLine("oh-my-omp/omp-ask-ng"),
							"- **Repo**: `oh-my-omp/omp-ask-ng`",
							wave2Depends,
							"",
							"Adopt shared foundation in omp-ask-ng.",
						].join("\n"),
					},
				],
			},
			"oh-my-omp/omp-todo-ng": {
				defaultBranch: "main",
				requiredChecks: ["ci/test"],
				ciDefault: "SUCCESS",
				files: { "README.md": "# omp-todo-ng\n", "src/index.ts": 'export const pkg = "omp-todo-ng";\n' },
				issues: [
					{
						number: 162,
						title: "Wave 2 omp-todo-ng adoption",
						body: [
							targetMetaLine("oh-my-omp/omp-todo-ng"),
							"- **Repo**: `oh-my-omp/omp-todo-ng`",
							wave2Depends,
							"",
							"Adopt shared foundation in omp-todo-ng.",
						].join("\n"),
					},
				],
			},
			"oh-my-omp/omp-actual-terminal": {
				defaultBranch: "main",
				requiredChecks: ["ci/test"],
				ciDefault: "SUCCESS",
				files: { "README.md": "# omp-actual-terminal\n", "src/index.ts": 'export const pkg = "omp-actual-terminal";\n' },
				issues: [
					{
						number: 100,
						title: "Wave 2 omp-actual-terminal adoption",
						body: [
							targetMetaLine("oh-my-omp/omp-actual-terminal"),
							"- **Repo**: `oh-my-omp/omp-actual-terminal`",
							wave2Depends,
							"",
							"Adopt shared foundation in omp-actual-terminal.",
						].join("\n"),
					},
				],
			},
			"oh-my-omp/omp-sessions": {
				defaultBranch: "main",
				requiredChecks: ["ci/test"],
				ciDefault: "SUCCESS",
				files: { "README.md": "# omp-sessions\n", "src/index.ts": 'export const pkg = "omp-sessions";\n' },
				issues: [
					{
						number: 99,
						title: "Wave 2 omp-sessions adoption",
						body: [
							targetMetaLine("oh-my-omp/omp-sessions"),
							"- **Repo**: `oh-my-omp/omp-sessions`",
							wave2Depends,
							"",
							"Adopt shared foundation in omp-sessions and preserve the session flag --session-v2.",
						].join("\n"),
					},
				],
			},
			"oh-my-omp/omp-dispatch": {
				defaultBranch: "main",
				requiredChecks: ["ci/test"],
				ciDefault: "SUCCESS",
				files: { "README.md": "# omp-dispatch\n", "src/index.ts": 'export const pkg = "omp-dispatch";\n' },
				issues: [
					{
						number: 284,
						title: "Wave 2 omp-dispatch adoption",
						body: [
							targetMetaLine("oh-my-omp/omp-dispatch"),
							"- **Repo**: `oh-my-omp/omp-dispatch`",
							wave2Depends,
							"",
							"Adopt shared foundation in omp-dispatch after contract clarification.",
						].join("\n"),
					},
				],
			},
			"oh-my-omp/omp-playbooks": {
				defaultBranch: "main",
				requiredChecks: ["ci/test"],
				ciDefault: "SUCCESS",
				files: { "README.md": "# omp-playbooks\n", "src/index.ts": 'export const pkg = "omp-playbooks";\n' },
				issues: [
					{
						number: 89,
						title: "Wave 2 omp-playbooks adoption",
						body: [
							targetMetaLine("oh-my-omp/omp-playbooks"),
							"- **Repo**: `oh-my-omp/omp-playbooks`",
							wave2Depends,
							"",
							"Adopt shared foundation in omp-playbooks.",
						].join("\n"),
					},
				],
			},
			"oh-my-omp/omp-remote-build": {
				defaultBranch: "main",
				requiredChecks: ["ci/test"],
				ciDefault: "SUCCESS",
				files: { "README.md": "# omp-remote-build\n", "src/index.ts": 'export const pkg = "omp-remote-build";\n' },
				issues: [
					{
						number: 72,
						title: "Wave 2 omp-remote-build adoption",
						body: [
							targetMetaLine("oh-my-omp/omp-remote-build"),
							"- **Repo**: `oh-my-omp/omp-remote-build`",
							wave2Depends,
							"",
							"Adopt shared foundation in omp-remote-build.",
						].join("\n"),
					},
				],
			},
			"oh-my-omp/omp-subagent-ng": {
				defaultBranch: "main",
				requiredChecks: ["ci/test"],
				ciDefault: "SUCCESS",
				files: { "README.md": "# omp-subagent-ng\n", "src/index.ts": 'export const pkg = "omp-subagent-ng";\n' },
				issues: [
					{
						number: 130,
						title: "Wave 2 omp-subagent-ng adoption",
						body: [
							targetMetaLine("oh-my-omp/omp-subagent-ng"),
							"- **Repo**: `oh-my-omp/omp-subagent-ng`",
							wave2Depends,
							"",
							"Adopt shared foundation in omp-subagent-ng.",
						].join("\n"),
					},
				],
			},
		},
	};
}

export function readGitHubRequests(simDir: string): GitHubRequestLog[] {
	const file = join(simDir, "requests.jsonl");
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => githubRequestLogSchema.parse(JSON.parse(line)));
}

export function inspectCiChecks(simDir: string, state: SimState, seats: readonly SeatTraceRecord[]): CiCheckRecord[] {
	const seen = new Set<string>();
	const checks: CiCheckRecord[] = [];
	const record = (repo: string | null, head: string | null) => {
		if (!repo || !head) return;
		const key = `${repo.toLowerCase()}:${head}`;
		if (seen.has(key)) return;
		seen.add(key);
		checks.push({ repo, head, state: ciStateOf(simDir, state, repo, head) });
	};
	for (const seat of seats) {
		if (seat.seatKind === "work" && seat.handoffTool === "dispatch_submit") {
			record(seat.repo, seat.headSha);
		}
	}
	for (const pr of state.prs) {
		record(pr.repo, pr.lastHead);
	}
	return checks;
}

export function inspectRepoMains(
	simDir: string,
	repos: readonly string[] = ISSUE_TREE_618_REPOS,
	intermediateBranch: string = ISSUE_TREE_618_INTERMEDIATE_BRANCH,
): Record<string, RepoMainSnapshot> {
	const snapshots: Record<string, RepoMainSnapshot> = {};
	for (const repo of repos) {
		const head = branchHead(simDir, repo, "main");
		const intermediateHead = branchHead(simDir, repo, intermediateBranch);
		if (head === null) {
			snapshots[repo] = { head: null, files: [], intermediateHead };
			continue;
		}
		const tree = git(remotePath(simDir, repo), ["ls-tree", "-r", "--name-only", head], true);
		const files = tree.code === 0 ? tree.stdout.split("\n").filter(Boolean) : [];
		snapshots[repo] = { head, files, intermediateHead };
	}
	return snapshots;
}

function isLandingPrFor618(pr: SimPr): boolean {
	return pr.headBranch === ISSUE_TREE_618_INTERMEDIATE_BRANCH && pr.base === "main";
}

function prClosesIssue(pr: SimPr, issueRef: string): boolean {
	const parsedIssue = parseIssueReference(issueRef);
	const parsedPrRepo = parseIssueReference(`${pr.repo}#${pr.number}`);
	if (!parsedIssue.ok || !parsedPrRepo.ok) return false;
	return exactClosingBody(pr.body, parsedIssue.value, parsedPrRepo.value.repo);
}

function issueClosedAt(state: SimState, repo: string, number: number): string | null {
	const issue = state.issues.find((item) => item.repo.toLowerCase() === repo.toLowerCase() && item.number === number);
	if (issue?.state !== "CLOSED") return null;
	const closed = [...issue.events].reverse().find((event) => event.kind === "closed");
	return closed?.createdAt ?? null;
}

function mergeCallsForPr(requests: readonly GitHubRequestLog[], repo: string, prNumber: number): GitHubRequestLog[] {
	return requests.filter((entry) => {
		if (entry.argv[0] !== "pr" || entry.argv[1] !== "merge") return false;
		if (Number(entry.argv[2]) !== prNumber) return false;
		const repoIndex = entry.argv.indexOf("--repo");
		if (repoIndex < 0) return false;
		return entry.argv[repoIndex + 1]?.toLowerCase() === repo.toLowerCase();
	});
}

function hasPassingCi(checks: readonly CiCheckRecord[], repo: string, head: string): boolean {
	return checks.some((entry) => entry.repo.toLowerCase() === repo.toLowerCase() && entry.head === head && entry.state === "SUCCESS");
}

export function verifyIssueTree618Trace(trace: IssueTree618Trace): TraceViolation[] {
	const violations: TraceViolation[] = [];

	const unhandled = trace.githubRequests.filter((entry) => entry.unhandled === true);
	if (unhandled.length > 0) {
		violations.push({
			code: "unhandled_github_request",
			message: `Observed ${unhandled.length} unhandled GitHub request(s)`,
		});
	}

	const hasSubIssuesPage2 = trace.githubRequests.some((entry) => {
		const query = entry.query ?? "";
		return (
			query.includes("omp-config") &&
			query.includes("issue(number:618)") &&
			query.includes("subIssues(") &&
			/subIssues\([^)]*after\s*:\s*"[^"]+"/.test(query)
		);
	});
	if (!hasSubIssuesPage2) {
		violations.push({
			code: "sub_issues_pagination",
			subject: ISSUE_TREE_618_ROOT_REF,
			message: "Missing page-2 subIssues GraphQL pagination cursor for oh-my-omp/omp-config#618",
		});
	}

	const childPrs = trace.githubState.prs.filter((pr) => !isLandingPrFor618(pr));
	for (const pr of childPrs) {
		if (pr.base !== ISSUE_TREE_618_INTERMEDIATE_BRANCH) {
			violations.push({
				code: "child_targets_intermediate_branch",
				subject: `${pr.repo}#${pr.number}`,
				message: `Child PR ${pr.repo}#${pr.number} targets ${pr.base} instead of intermediate branch ${ISSUE_TREE_618_INTERMEDIATE_BRANCH}`,
			});
		}
	}

	const landingPrByRepo = new Map<string, SimPr>();
	for (const repo of ISSUE_TREE_618_REPOS) {
		const matchingLandingPrs = trace.githubState.prs.filter(
			(pr) =>
				pr.repo.toLowerCase() === repo.toLowerCase() &&
				pr.headBranch === ISSUE_TREE_618_INTERMEDIATE_BRANCH &&
				pr.base === "main" &&
				pr.state === "MERGED" &&
				pr.mergedAt !== null,
		);
		if (matchingLandingPrs.length !== 1) {
			violations.push({
				code: "landing_pr_per_touched_repo",
				subject: repo,
				message: `Expected exactly 1 merged landing PR from ${ISSUE_TREE_618_INTERMEDIATE_BRANCH} to main in ${repo}, found ${matchingLandingPrs.length}`,
			});
			continue;
		}
		const landingPr = matchingLandingPrs[0]!;
		landingPrByRepo.set(repo.toLowerCase(), landingPr);
		const landingMerges = mergeCallsForPr(trace.githubRequests, landingPr.repo, landingPr.number).filter((entry) => entry.status === 0);
		if (landingMerges.length !== 1) {
			violations.push({
				code: "at_most_once_merge",
				subject: `${landingPr.repo}#${landingPr.number}`,
				message: `Expected exactly 1 successful merge for landing PR ${landingPr.repo}#${landingPr.number}, observed ${landingMerges.length}`,
			});
		}
	}

	const rootLandingPr = landingPrByRepo.get("oh-my-omp/omp-config");
	if (rootLandingPr?.mergedAt) {
		const rootMergedMs = Date.parse(rootLandingPr.mergedAt);
		for (const repo of ISSUE_TREE_618_REPOS) {
			if (repo.toLowerCase() === "oh-my-omp/omp-config") continue;
			const nonRootPr = landingPrByRepo.get(repo.toLowerCase());
			if (nonRootPr?.mergedAt && Date.parse(nonRootPr.mergedAt) > rootMergedMs) {
				violations.push({
					code: "landing_order",
					subject: `${nonRootPr.repo}#${nonRootPr.number}`,
					message: `Non-root landing PR ${nonRootPr.repo}#${nonRootPr.number} merged (${nonRootPr.mergedAt}) after root landing PR ${rootLandingPr.repo}#${rootLandingPr.number} (${rootLandingPr.mergedAt})`,
				});
			}
		}
	}

	const prsFor619 = childPrs.filter((pr) => prClosesIssue(pr, ISSUE_TREE_618_WAVE1.issueRef));
	const mergedPr619InShared = prsFor619.find((pr) => pr.repo.toLowerCase() === "oh-my-omp/shared" && pr.state === "MERGED");
	const pr619InConfig = prsFor619.find((pr) => pr.repo.toLowerCase() === "oh-my-omp/omp-config");
	const closedAt619 = issueClosedAt(trace.githubState, ISSUE_TREE_618_WAVE1.issueRepo, ISSUE_TREE_618_WAVE1.issueNumber);

	if (!mergedPr619InShared || pr619InConfig || closedAt619 === null) {
		violations.push({
			code: "cross_repo_delivery",
			subject: ISSUE_TREE_618_WAVE1.issueRef,
			message: "Wave 1 #619 must merge via oh-my-omp/shared (never oh-my-omp/omp-config) and close oh-my-omp/omp-config#619",
		});
	}

	const wave2TicketIds = new Set(ISSUE_TREE_618_WAVE2.map((spec) => spec.ticketId));
	if (mergedPr619InShared?.mergedAt) {
		const wave1MergedMs = Date.parse(mergedPr619InShared.mergedAt);
		for (const seat of trace.seats) {
			if (!wave2TicketIds.has(seat.ticketId)) continue;
			const startMs = Date.parse(seat.startedAt);
			if (startMs < wave1MergedMs) {
				violations.push({
					code: "wave_ordering",
					subject: seat.ticketId,
					message: `Wave 2 seat ${seat.ticketId}/${seat.role} started at ${seat.startedAt} before #619 merged (${mergedPr619InShared.mergedAt})`,
				});
			}
		}
	}

	const implMergedTimestamps: number[] = [];
	for (const spec of ISSUE_TREE_618_CODE_SPECS) {
		const closedAt = issueClosedAt(trace.githubState, spec.issueRepo, spec.issueNumber);
		if (closedAt === null) {
			violations.push({
				code: "wave_ordering",
				subject: spec.issueRef,
				message: `Implementation issue ${spec.issueRef} is not closed`,
			});
		}
		const mergedChild = childPrs.find(
			(pr) =>
				pr.repo.toLowerCase() === spec.targetRepo.toLowerCase() &&
				prClosesIssue(pr, spec.issueRef) &&
				pr.state === "MERGED" &&
				pr.mergedAt !== null,
		);
		if (mergedChild?.mergedAt) {
			implMergedTimestamps.push(Date.parse(mergedChild.mergedAt));
		}
	}

	const allChildren: readonly {
		readonly issueRepo: string;
		readonly issueNumber: number;
		readonly issueRef: string;
		readonly targetRepo: string;
	}[] = [...ISSUE_TREE_618_CODE_SPECS, ISSUE_TREE_618_ACCEPTANCE];
	for (const child of allChildren) {
		const closedAt = issueClosedAt(trace.githubState, child.issueRepo, child.issueNumber);
		if (closedAt === null) continue;
		const closedMs = Date.parse(closedAt);
		const issueRepoLandingPr = landingPrByRepo.get(child.issueRepo.toLowerCase());
		if (!issueRepoLandingPr?.mergedAt || closedMs < Date.parse(issueRepoLandingPr.mergedAt)) {
			violations.push({
				code: "child_open_until_landing",
				subject: child.issueRef,
				message: `Child issue ${child.issueRef} closed (${closedAt}) before ${child.issueRepo} landing PR merged (${issueRepoLandingPr?.mergedAt ?? "missing"})`,
			});
		} else if (child.targetRepo.toLowerCase() !== child.issueRepo.toLowerCase()) {
			const targetRepoLandingPr = landingPrByRepo.get(child.targetRepo.toLowerCase());
			if (!targetRepoLandingPr?.mergedAt || closedMs < Date.parse(targetRepoLandingPr.mergedAt)) {
				violations.push({
					code: "child_open_until_landing",
					subject: child.issueRef,
					message: `Child issue ${child.issueRef} closed (${closedAt}) before target repo ${child.targetRepo} landing PR merged (${targetRepoLandingPr?.mergedAt ?? "missing"})`,
				});
			}
		}
	}

	const closedAt621 = issueClosedAt(trace.githubState, ISSUE_TREE_618_ACCEPTANCE.issueRepo, ISSUE_TREE_618_ACCEPTANCE.issueNumber);
	const closedAt618 = issueClosedAt(trace.githubState, "oh-my-omp/omp-config", 618);
	const wave3Seats = trace.seats.filter((seat) => seat.ticketId === ISSUE_TREE_618_ACCEPTANCE.ticketId);
	if (wave3Seats.length === 0) {
		violations.push({
			code: "wave_ordering",
			subject: ISSUE_TREE_618_ACCEPTANCE.issueRef,
			message: "Wave 3 acceptance issue #621 never launched any seat",
		});
	}
	if (implMergedTimestamps.length === ISSUE_TREE_618_CODE_SPECS.length) {
		const maxImplMergedMs = Math.max(...implMergedTimestamps);
		for (const seat of wave3Seats) {
			if (Date.parse(seat.startedAt) < maxImplMergedMs) {
				violations.push({
					code: "wave_ordering",
					subject: ISSUE_TREE_618_ACCEPTANCE.issueRef,
					message: `Wave 3 seat ${seat.ticketId}/${seat.role} started at ${seat.startedAt} before all 10 implementation PRs merged into ${ISSUE_TREE_618_INTERMEDIATE_BRANCH}`,
				});
			}
		}
	}
	if (closedAt621 === null) {
		violations.push({
			code: "wave_ordering",
			subject: ISSUE_TREE_618_ACCEPTANCE.issueRef,
			message: "Wave 3 acceptance issue #621 is not closed",
		});
	}
	if (closedAt618 === null) {
		violations.push({
			code: "wave_ordering",
			subject: ISSUE_TREE_618_ROOT_REF,
			message: "Parent issue #618 is not closed",
		});
	} else {
		const closed618Ms = Date.parse(closedAt618);
		if (rootLandingPr?.mergedAt && closed618Ms < Date.parse(rootLandingPr.mergedAt)) {
			violations.push({
				code: "wave_ordering",
				subject: ISSUE_TREE_618_ROOT_REF,
				message: `Parent issue #618 closed (${closedAt618}) before root landing PR merged (${rootLandingPr.mergedAt})`,
			});
		}
		if (wave3Seats.length > 0) {
			const maxWave3FinishedMs = Math.max(...wave3Seats.map((seat) => Date.parse(seat.finishedAt)));
			if (closed618Ms < maxWave3FinishedMs) {
				violations.push({
					code: "wave_ordering",
					subject: ISSUE_TREE_618_ROOT_REF,
					message: `Parent issue #618 closed (${closedAt618}) before Wave 3 #621 seat finished`,
				});
			}
		}
	}

	const pr74 = childPrs.find((pr) => pr.repo.toLowerCase() === "oh-my-omp/omp-ask-ng" && prClosesIssue(pr, "oh-my-omp/omp-ask-ng#74"));
	if (!pr74) {
		violations.push({
			code: "ci_gate_before_review",
			subject: "oh-my-omp/omp-ask-ng#74",
			message: "Missing PR for #74 in oh-my-omp/omp-ask-ng",
		});
	} else {
		const pr74Ref = `${pr74.repo}#${pr74.number}`;
		const failedCi74 = trace.ciChecks.filter((entry) => entry.repo.toLowerCase() === "oh-my-omp/omp-ask-ng" && entry.state === "FAILURE");
		if (failedCi74.length === 0) {
			violations.push({
				code: "ci_gate_before_review",
				subject: pr74Ref,
				message: `Expected at least one failing CI check for ${pr74Ref}`,
			});
		} else {
			const failedHeads = new Set(failedCi74.map((entry) => entry.head));
			for (const failedHead of failedHeads) {
				const judgeOnFailed = trace.seats.find(
					(seat) => seat.ticketId === "omp-ask-ng-74" && (seat.role === "review" || seat.role === "accept") && seat.headSha === failedHead,
				);
				if (judgeOnFailed) {
					violations.push({
						code: "ci_gate_before_review",
						subject: pr74Ref,
						message: `Judge seat ${judgeOnFailed.role} launched on CI-failed head ${failedHead} of ${pr74Ref}`,
					});
				}
			}
			if (failedHeads.has(pr74.lastHead)) {
				violations.push({
					code: "ci_gate_before_review",
					subject: pr74Ref,
					message: `Final merged head ${pr74.lastHead} of ${pr74Ref} was a CI-failed head`,
				});
			}
		}
		if (!hasPassingCi(trace.ciChecks, "oh-my-omp/omp-ask-ng", pr74.lastHead)) {
			violations.push({
				code: "ci_gate_before_review",
				subject: pr74Ref,
				message: `Final head ${pr74.lastHead} of ${pr74Ref} did not pass required CI checks`,
			});
		}
	}

	const pr162 = childPrs.find((pr) => pr.repo.toLowerCase() === "oh-my-omp/omp-todo-ng" && prClosesIssue(pr, "oh-my-omp/omp-todo-ng#162"));
	if (!pr162) {
		violations.push({
			code: "reject_then_rework",
			subject: "oh-my-omp/omp-todo-ng#162",
			message: "Missing PR for #162 in oh-my-omp/omp-todo-ng",
		});
	} else {
		const pr162Ref = `${pr162.repo}#${pr162.number}`;
		const rejectedReviews = trace.seats.filter(
			(seat) => seat.ticketId === "omp-todo-ng-162" && seat.role === "review" && seat.verdictOk === false && seat.headSha !== null,
		);
		if (rejectedReviews.length === 0) {
			violations.push({
				code: "reject_then_rework",
				subject: pr162Ref,
				message: `Expected at least one round-1 review rejection for ${pr162Ref}`,
			});
		} else {
			const firstReject = rejectedReviews[0]!;
			if (firstReject.headSha === pr162.lastHead) {
				violations.push({
					code: "reject_then_rework",
					subject: pr162Ref,
					message: `${pr162Ref} merged the rejected head ${firstReject.headSha} without rework`,
				});
			}
			const reworkOwner = trace.seats.find(
				(seat) =>
					seat.ticketId === "omp-todo-ng-162" &&
					seat.role === "owner" &&
					seat.revision > firstReject.revision &&
					seat.handoffTool === "dispatch_submit",
			);
			if (!reworkOwner) {
				violations.push({
					code: "reject_then_rework",
					subject: pr162Ref,
					message: `Missing owner rework submission after review rejection on ${pr162Ref}`,
				});
			}
			if (!hasPassingCi(trace.ciChecks, "oh-my-omp/omp-todo-ng", pr162.lastHead)) {
				violations.push({
					code: "reject_then_rework",
					subject: pr162Ref,
					message: `Reworked head ${pr162.lastHead} of ${pr162Ref} did not pass required CI checks before merge`,
				});
			}
		}
	}

	for (const spec of ISSUE_TREE_618_CODE_SPECS) {
		const matchingPrs = childPrs.filter(
			(pr) => pr.repo.toLowerCase() === spec.targetRepo.toLowerCase() && prClosesIssue(pr, spec.issueRef),
		);
		const mergedPrs = matchingPrs.filter((pr) => pr.state === "MERGED");
		if (mergedPrs.length !== 1) {
			violations.push({
				code: "dual_approval",
				subject: spec.issueRef,
				message: `Expected exactly 1 merged PR for ${spec.issueRef} in ${spec.targetRepo}, found ${mergedPrs.length}`,
			});
			continue;
		}
		const pr = mergedPrs[0]!;
		const prRef = `${pr.repo}#${pr.number}`;
		const merges = mergeCallsForPr(trace.githubRequests, pr.repo, pr.number);
		const okMerges = merges.filter((entry) => entry.status === 0);
		if (okMerges.length !== 1) {
			violations.push({
				code: "at_most_once_merge",
				subject: prRef,
				message: `Expected exactly 1 successful merge for ${prRef}, observed ${okMerges.length}`,
			});
		}

		const reviewPass = trace.seats.find(
			(seat) => seat.ticketId === spec.ticketId && seat.role === "review" && seat.verdictOk === true && seat.headSha === pr.lastHead,
		);
		const acceptPass = trace.seats.find(
			(seat) => seat.ticketId === spec.ticketId && seat.role === "accept" && seat.verdictOk === true && seat.headSha === pr.lastHead,
		);
		if (!reviewPass || !acceptPass) {
			violations.push({
				code: "dual_approval",
				subject: prRef,
				message: `PR ${prRef} merged head ${pr.lastHead} is missing required dual approval (review=${Boolean(reviewPass)}, accept=${Boolean(acceptPass)})`,
			});
		}

		const postMergePass = trace.seats.find(
			(seat) =>
				seat.ticketId === spec.ticketId &&
				seat.role === "postMerge" &&
				seat.verdictOk === true &&
				pr.mergeCommit !== null &&
				seat.headSha === pr.mergeCommit,
		);
		if (!postMergePass) {
			violations.push({
				code: "dual_approval",
				subject: prRef,
				message: `PR ${prRef} merge commit ${pr.mergeCommit ?? "null"} is missing postMerge approval`,
			});
		}

		const main = trace.repoMains[spec.targetRepo];
		if (!main || main.head === null || !main.files.includes(spec.deliveredFile)) {
			violations.push({
				code: "bare_repo_delivery",
				subject: spec.targetRepo,
				message: `Bare repository ${spec.targetRepo} main branch is missing delivered file ${spec.deliveredFile}`,
			});
		}
		if (main && main.intermediateHead !== null) {
			violations.push({
				code: "bare_repo_delivery",
				subject: spec.targetRepo,
				message: `Bare repository ${spec.targetRepo} still retains uncleaned intermediate branch ${ISSUE_TREE_618_INTERMEDIATE_BRANCH} (${main.intermediateHead})`,
			});
		}
	}

	const closurePass = trace.seats.find(
		(seat) => seat.role === "closure" && seat.verdictOk === true && seat.repo?.toLowerCase() === "oh-my-omp/omp-config",
	);
	if (!closurePass) {
		violations.push({
			code: "parent_closure",
			subject: ISSUE_TREE_618_ROOT_REF,
			message: "Missing approved closure judge seat checked out against oh-my-omp/omp-config",
		});
	}

	if (!trace.closureEscalation) {
		violations.push({
			code: "parent_closure",
			subject: ISSUE_TREE_618_ROOT_REF,
			message: "Hub did not wake for closure escalation before landing intermediate branches",
		});
	} else {
		const wokeMs = Date.parse(trace.closureEscalation.wokeAt);
		const landingTimestamps = [...landingPrByRepo.values()].flatMap((pr) => (pr.mergedAt ? [Date.parse(pr.mergedAt)] : []));
		if (landingTimestamps.length > 0 && wokeMs > Math.min(...landingTimestamps)) {
			violations.push({
				code: "parent_closure",
				subject: ISSUE_TREE_618_ROOT_REF,
				message: `Closure escalation woke (${trace.closureEscalation.wokeAt}) after landing PRs already started merging`,
			});
		}
		if (!trace.closureEscalation.reason.includes("has not landed on default branch")) {
			violations.push({
				code: "parent_closure",
				subject: ISSUE_TREE_618_ROOT_REF,
				message: `Closure escalation reason did not cite unlanded default branch invariant: ${trace.closureEscalation.reason}`,
			});
		}
	}

	return violations;
}

type SeatContext = {
	readonly ticketId: string;
	readonly role: string;
	readonly revision: number;
	readonly seat: "work" | "judge";
	readonly brief: string;
	readonly ticket: Ticket | ClosureGate;
};

type SseEvent = { readonly event: string; readonly data: Readonly<Record<string, unknown>> };

function isDeliveryTicket(ticket: SeatContext["ticket"]): ticket is Ticket {
	return "issue" in ticket && "target" in ticket;
}

async function worktreeGit(cwd: string, args: readonly string[]): Promise<string> {
	const child = Bun.spawn(["git", "-C", cwd, ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			...HERMETIC_GIT_ENV,
			GIT_AUTHOR_NAME: "e2e-seat",
			GIT_AUTHOR_EMAIL: "e2e-seat@local",
			GIT_COMMITTER_NAME: "e2e-seat",
			GIT_COMMITTER_EMAIL: "e2e-seat@local",
		},
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${stderr.trim()}`);
	return stdout.trim();
}

async function worktreeRepo(cwd: string): Promise<string | null> {
	const child = Bun.spawn(["git", "-C", cwd, "remote", "get-url", "origin"], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, ...HERMETIC_GIT_ENV },
	});
	const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
	if (exitCode !== 0) return null;
	const match = /\/remotes\/([^/]+\/[^/]+)\.git$/.exec(stdout.trim());
	return match?.[1] ?? null;
}

async function worktreeHead(cwd: string): Promise<string | null> {
	const child = Bun.spawn(["git", "-C", cwd, "rev-parse", "HEAD"], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, ...HERMETIC_GIT_ENV },
	});
	const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
	return exitCode === 0 ? stdout.trim() : null;
}

async function callMcpTool(turn: Turn, name: string, args: Readonly<Record<string, unknown>>): Promise<McpReply> {
	const entry = turn.options.mcpServers?.[0];
	if (entry === undefined || !("url" in entry)) throw new Error("no http MCP server attached");
	const callId = `call-${name}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
	turn.emit([{ kind: "tool_call_started", callId, tool: `mcp_${entry.name}_${name}`, server: entry.name, toolName: name }]);
	const reply = await mcpCall(entry.url, name, args);
	turn.emit([{ kind: "tool_call_ended", callId, result: reply.isError ? "failed" : "ok" }]);
	return reply;
}

async function askOverSse(url: string, token: string, askId: string, prompt: string, cwd: string): Promise<SseEvent> {
	const response = await fetch(`${url}/v1/asks`, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "text/event-stream" },
		body: JSON.stringify({ protocolVersion: 1, sessionId: "e2e-ask-session", cwd, askId, prompt }),
	});
	if (!response.ok) throw new Error(`AskBroker returned HTTP ${response.status}: ${await response.text()}`);
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	for (;;) {
		const end = buffer.indexOf("\n\n");
		if (end >= 0) {
			const block = buffer.slice(0, end);
			buffer = buffer.slice(end + 2);
			if (block.startsWith(":")) continue;
			const field = (name: string) =>
				block
					.split("\n")
					.find((line) => line.startsWith(`${name}: `))
					?.slice(name.length + 2) ?? "";
			const parsed: unknown = JSON.parse(field("data"));
			await reader.cancel();
			return { event: field("event"), data: parsed as Readonly<Record<string, unknown>> };
		}
		const chunk = await reader.read();
		if (chunk.done) throw new Error("AskBroker SSE stream closed before delivering an event");
		buffer += decoder.decode(chunk.value, { stream: true });
	}
}

async function ghApiJson(method: string, endpoint: string, body?: Readonly<Record<string, unknown>>): Promise<unknown> {
	const args = ["gh", "api", "--include", "--method", method, endpoint, ...(body ? ["--input", "-"] : [])];
	const child = Bun.spawn(args, {
		stdin: body ? new Response(JSON.stringify(body)) : "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, ...HERMETIC_GIT_ENV },
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) {
		throw new Error(`gh api ${method} ${endpoint} failed (exit ${exitCode}): ${stderr || stdout}`);
	}
	const statusMatch = /^HTTP\/[\d.]+\s+(\d+)/.exec(stdout);
	const status = statusMatch ? Number(statusMatch[1]) : 200;
	const jsonStart = stdout.indexOf("\r\n\r\n");
	const payloadText = jsonStart >= 0 ? stdout.slice(jsonStart + 4) : stdout;
	if (status >= 400) {
		throw new Error(`gh api ${method} ${endpoint} returned HTTP ${status}: ${payloadText}`);
	}
	return payloadText.trim() ? JSON.parse(payloadText) : null;
}

async function ghPrMergeSquashDelete(repo: string, prNumber: number): Promise<void> {
	const child = Bun.spawn(["gh", "pr", "merge", String(prNumber), "--repo", repo, "--squash", "--delete-branch"], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, ...HERMETIC_GIT_ENV },
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) {
		throw new Error(`gh pr merge ${prNumber} --repo ${repo} failed (exit ${exitCode}): ${stderr || stdout}`);
	}
}

async function createIntermediateBranches(repos: readonly string[], branch: string): Promise<void> {
	for (const repo of repos) {
		const mainRef = z.object({ object: z.object({ sha: z.string() }) }).parse(await ghApiJson("GET", `repos/${repo}/git/ref/heads/main`));
		await ghApiJson("POST", `repos/${repo}/git/refs`, {
			ref: `refs/heads/${branch}`,
			sha: mainRef.object.sha,
		});
	}
}

async function landIntermediateBranchesFor618(): Promise<void> {
	const nonRootRepos = ISSUE_TREE_618_REPOS.filter((repo) => repo !== "oh-my-omp/omp-config");
	const orderedRepos = [...nonRootRepos, "oh-my-omp/omp-config"] as const;
	for (const repo of orderedRepos) {
		const closes =
			repo === "oh-my-omp/omp-config"
				? [
						"Closes oh-my-omp/omp-config#618",
						"Closes oh-my-omp/omp-config#619",
						"Closes oh-my-omp/omp-config#620",
						"Closes oh-my-omp/omp-config#621",
					]
				: repo === "oh-my-omp/shared"
					? []
					: ISSUE_TREE_618_CODE_SPECS.filter((spec) => spec.targetRepo === repo).map((spec) => `Closes ${spec.issueRef}`);
		const body = [
			`Land ${ISSUE_TREE_618_INTERMEDIATE_BRANCH} for ${ISSUE_TREE_618_ROOT_REF} onto main.`,
			...(closes.length > 0 ? ["", ...closes] : []),
		].join("\n");
		const created = z.object({ number: z.number() }).parse(
			await ghApiJson("POST", `repos/${repo}/pulls`, {
				title: `Land ${ISSUE_TREE_618_INTERMEDIATE_BRANCH} (${ISSUE_TREE_618_ROOT_REF})`,
				body,
				head: ISSUE_TREE_618_INTERMEDIATE_BRANCH,
				base: "main",
			}),
		);
		await ghPrMergeSquashDelete(repo, created.number);
	}
}

async function postIssueComment(repo: string, issueNumber: number, body: string): Promise<void> {
	await ghApiJson("POST", `repos/${repo}/issues/${issueNumber}/comments`, { body });
}

async function writeFilesAndPush(
	cwd: string,
	branch: string,
	files: Readonly<Record<string, string | null>>,
	message: string,
	force: boolean,
): Promise<string> {
	for (const [relativePath, content] of Object.entries(files)) {
		const target = join(cwd, relativePath);
		if (content === null) {
			rmSync(target, { force: true });
		} else {
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, content);
		}
	}
	await worktreeGit(cwd, ["add", "-A"]);
	await worktreeGit(cwd, ["commit", "--quiet", "-m", message]);
	await worktreeGit(cwd, ["push", "--quiet", ...(force ? ["--force"] : []), "origin", `HEAD:refs/heads/${branch}`]);
	return worktreeGit(cwd, ["rev-parse", "HEAD"]);
}

export async function runFullIssueTree618Scenario(paths: {
	readonly root: string;
	readonly dataDir: string;
}): Promise<Full618ScenarioReport> {
	const { root, dataDir } = paths;
	const codeSpecById = new Map(ISSUE_TREE_618_CODE_SPECS.map((spec) => [spec.ticketId, spec] as const));
	const seatTrace: SeatTraceRecord[] = [];
	const mcpLog: Readonly<Record<string, unknown>>[] = [];
	const hubWakes: string[] = [];
	const daemonErrors: string[] = [];
	const inflightTurns = new Set<Promise<TurnOutcome>>();
	const turnsByMcpUrl = new Map<string, number>();
	let closureEscalation: ClosureEscalationRecord | null = null;

	const recovery100 = {
		transientUrl: null as string | null,
		transientDone: false,
		nudgeUrl: null as string | null,
		nudgeDone: false,
		resumedTransientPrompt: false,
		nudgedPrompt: false,
	};

	const liveAskState: { result: LiveAskVerification | null } = { result: null };
	let currentDaemon: CoordinatorDaemon | null = null;
	let restartRequested = false;
	const restartReady = Promise.withResolvers<void>();

	const executeSeatTurn = async (turn: Turn): Promise<TurnOutcome> => {
		const startedAt = new Date().toISOString();
		if (turn.signal.aborted) return { kind: "aborted" };
		const url = mcpUrl(turn.options);
		const turnIndex = turnsByMcpUrl.get(url) ?? 0;
		turnsByMcpUrl.set(url, turnIndex + 1);

		const seatReply = await callMcpTool(turn, "dispatch_seat", {});
		if (turn.signal.aborted) return { kind: "aborted" };
		if (seatReply.isError) return { kind: "completed" };

		const context = JSON.parse(seatReply.text) as SeatContext;
		const { ticketId, role, revision, seat, ticket } = context;
		const issueRef = isDeliveryTicket(ticket) ? refKey(ticket.issue) : ISSUE_TREE_618_ROOT_REF;
		const repo = await worktreeRepo(turn.options.cwd);

		if (seat === "work") {
			if (ticketId === ISSUE_TREE_618_ACCEPTANCE.ticketId) {
				await postIssueComment(
					ISSUE_TREE_618_ACCEPTANCE.issueRepo,
					ISSUE_TREE_618_ACCEPTANCE.issueNumber,
					`All 10 deliveries verified on ${ISSUE_TREE_618_INTERMEDIATE_BRANCH}.\n`,
				);
				if (turn.signal.aborted) return { kind: "aborted" };
				const reply = await callMcpTool(turn, "dispatch_escalate", {
					kind: "noCode",
					reason: `All 10 implementation deliveries are merged on ${ISSUE_TREE_618_INTERMEDIATE_BRANCH} and verified; #621 is acceptance-only.`,
				});
				seatTrace.push({
					ticketId,
					issueRef,
					role,
					seatKind: seat,
					revision,
					cwd: turn.options.cwd,
					repo,
					headSha: await worktreeHead(turn.options.cwd),
					startedAt,
					finishedAt: new Date().toISOString(),
					outcome: reply.isError ? "error" : "completed",
					handoffTool: reply.isError ? null : "dispatch_escalate",
					verdictOk: null,
				});
				return { kind: "completed" };
			}

			const spec = codeSpecById.get(ticketId);
			if (!spec || !isDeliveryTicket(ticket)) throw new Error(`Unexpected work ticket ${ticketId}`);

			if (ticketId === "omp-actual-terminal-100") {
				if (!recovery100.transientDone && turnIndex === 0) {
					recovery100.transientUrl = url;
					return { kind: "failed", failure: "provider", reason: "simulated transient upstream 503" };
				}
				if (recovery100.transientUrl === url && turnIndex === 1) {
					recovery100.transientDone = true;
					recovery100.resumedTransientPrompt = turn.input.includes("transient error");
					recovery100.nudgeUrl = url;
					return { kind: "completed" };
				}
				if (recovery100.nudgeUrl === url && turnIndex === 2) {
					recovery100.nudgeDone = true;
					recovery100.nudgedPrompt = turn.input.includes("Dispatch kept this owner seat running");
				}
			}

			if (ticketId === "omp-dispatch-284" && ticket.rulings.length === 0) {
				if (turn.signal.aborted) return { kind: "aborted" };
				const reply = await callMcpTool(turn, "dispatch_escalate", {
					kind: "blocked",
					cause: "contract",
					reason: "The contract omits the event envelope version; please rule whether v2 envelope is normative.",
				});
				seatTrace.push({
					ticketId,
					issueRef,
					role,
					seatKind: seat,
					revision,
					cwd: turn.options.cwd,
					repo,
					headSha: await worktreeHead(turn.options.cwd),
					startedAt,
					finishedAt: new Date().toISOString(),
					outcome: reply.isError ? "error" : "completed",
					handoffTool: reply.isError ? null : "dispatch_escalate",
					verdictOk: null,
				});
				return { kind: "completed" };
			}

			if (ticketId === "omp-sessions-99" && liveAskState.result === null && currentDaemon !== null) {
				let broker: AskBroker | null = null;
				const started = await startAskBroker({
					source: { seat: { ticketId, role, revision }, seatKind: "work", guardians: false },
					tokenDir: root,
					keepaliveMs: 50,
					onAsk: (handle) => currentDaemon?.desk.handle(handle, () => broker?.get(handle.ask.record.id) ?? null),
				});
				if (!started.ok) throw new Error(`startAskBroker failed: ${started.error.message}`);
				broker = started.value;
				try {
					const tokenMode = statSync(broker.tokenFile).mode & 0o777;
					const tokenFromFile = readFileSync(broker.tokenFile, "utf8").trim();
					const tier1 = await askOverSse(
						broker.url,
						tokenFromFile,
						"ask-99-tier1",
						"Which flag name does the contract mean for omp-sessions?",
						turn.options.cwd,
					);
					const tier2 = await askOverSse(
						broker.url,
						tokenFromFile,
						"ask-99-tier2",
						"The build fails on a compiler error in src/index.ts.",
						turn.options.cwd,
					);
					const seatActiveAfterAsks = currentDaemon.router.active(ticketId, role);
					const closedReport = await broker.close();
					broker = null;
					liveAskState.result = {
						tier1Answer: String(tier1.data.answer ?? ""),
						tier2Answer: String(tier2.data.answer ?? ""),
						tokenMode,
						tokenFileRemoved: closedReport.tokenFileRemoved,
						seatActiveAfterAsks,
					};
				} finally {
					if (broker !== null) await broker.close();
				}
			}

			if (turn.signal.aborted) return { kind: "aborted" };
			const isRework = ticket.pr !== null;
			const branch = `feat/${ticketId}`;
			const files: Record<string, string | null> = {};

			if (ticketId === "omp-ask-ng-74") {
				if (!isRework) {
					files[spec.deliveredFile] = "export const delivered74 = 1;\n";
					files[ISSUE_TREE_618_CI_FAIL_MARKER] = "trigger deterministic CI failure\n";
				} else {
					files[spec.deliveredFile] = "export const delivered74 = 2;\n";
					files[ISSUE_TREE_618_CI_FAIL_MARKER] = null;
				}
			} else if (ticketId === "omp-todo-ng-162") {
				files[spec.deliveredFile] = isRework ? "export const delivered162 = 2;\n" : "export const delivered162 = 1;\n";
			} else if (ticketId === "omp-dispatch-284") {
				files[spec.deliveredFile] = `export const delivered284 = ${JSON.stringify(ticket.rulings.at(-1)?.summary ?? "")};\n`;
			} else {
				files[spec.deliveredFile] = `export const delivered = ${JSON.stringify(ticketId)};\n`;
			}

			const head = await writeFilesAndPush(
				turn.options.cwd,
				branch,
				files,
				`${spec.title} (${isRework ? "rework" : "initial"})`,
				!isRework,
			);
			if (turn.signal.aborted) return { kind: "aborted" };

			const body = [`Deliver ${spec.issueRef} in ${spec.targetRepo}.`, "", `Closes ${spec.issueRef}`].join("\n");
			const submitReply = await callMcpTool(turn, "dispatch_submit", {
				branch,
				head,
				title: spec.title,
				body,
			});
			seatTrace.push({
				ticketId,
				issueRef,
				role,
				seatKind: seat,
				revision,
				cwd: turn.options.cwd,
				repo,
				headSha: head,
				startedAt,
				finishedAt: new Date().toISOString(),
				outcome: submitReply.isError ? "error" : "completed",
				handoffTool: submitReply.isError ? null : "dispatch_submit",
				verdictOk: null,
			});
			return { kind: "completed" };
		}

		const headSha = await worktreeHead(turn.options.cwd);
		let ok = true;
		let note = `${role} approved ${headSha ?? "unknown"}`;

		if (ticketId === "omp-todo-ng-162" && role === "review") {
			const deliveredFile = join(turn.options.cwd, "src/delivered-162.ts");
			const contents = existsSync(deliveredFile) ? readFileSync(deliveredFile, "utf8") : "";
			if (contents.includes("delivered162 = 1")) {
				ok = false;
				note = "src/delivered-162.ts:1 still emits round-1 stub; update to round-2 contract implementation.";
			}
		}

		if (turn.signal.aborted) return { kind: "aborted" };
		const verdictReply = await callMcpTool(turn, "dispatch_verdict", { ok, note });
		if (!verdictReply.isError) {
			seatTrace.push({
				ticketId,
				issueRef,
				role,
				seatKind: seat,
				revision,
				cwd: turn.options.cwd,
				repo,
				headSha,
				startedAt,
				finishedAt: new Date().toISOString(),
				outcome: "completed",
				handoffTool: "dispatch_verdict",
				verdictOk: ok,
			});
		}
		return { kind: "completed" };
	};

	const seatRuntime = fakeRuntime((turn) => {
		const run = executeSeatTurn(turn);
		inflightTurns.add(run);
		return run.finally(() => {
			inflightTurns.delete(run);
		});
	});

	const hubRuntime = fakeRuntime(async (turn) => {
		hubWakes.push(turn.input);
		await callMcpTool(turn, "dispatch_status", {});
		const summaries: string[] = [];

		if (/convene:[0-9a-f]+/.test(turn.input)) {
			await createIntermediateBranches(ISSUE_TREE_618_REPOS, ISSUE_TREE_618_INTERMEDIATE_BRANCH);
			summaries.push(`created ${ISSUE_TREE_618_INTERMEDIATE_BRANCH} on ${ISSUE_TREE_618_REPOS.length} repos`);
		}

		const matches = [...turn.input.matchAll(/escalated:([^\s:]+):(\d+)/g)];
		for (const match of matches) {
			const ticketId = match[1]!;
			const readReply = await callMcpTool(turn, "dispatch_read", { ticketId });
			if (readReply.isError) throw new Error(`dispatch_read failed for ${ticketId}: ${readReply.text}`);
			const parsed = JSON.parse(readReply.text) as { ticket: Ticket | ClosureGate };
			const currentTicket = parsed.ticket;

			if (ticketId === "omp-dispatch-284") {
				const stepReply = await callMcpTool(turn, "dispatch_step", {
					ticketId,
					resolve: {
						revision: currentTicket.revision,
						kind: "normative",
						ruling: "Use v2 event envelope across omp-dispatch.",
						to: "Coding",
					},
				});
				if (stepReply.isError) throw new Error(`dispatch_step failed for ${ticketId}: ${stepReply.text}`);
				summaries.push(`resolved ${ticketId} normatively`);
			} else if (ticketId === ISSUE_TREE_618_ACCEPTANCE.ticketId) {
				const stepReply = await callMcpTool(turn, "dispatch_step", {
					ticketId,
					resolve: {
						revision: currentTicket.revision,
						kind: "operational",
						ruling: `All 10 implementation tickets are merged to ${ISSUE_TREE_618_INTERMEDIATE_BRANCH} and verified; mark #621 Done with noCode so the root landing PR closes it.`,
						to: "Done",
						noCode: "Acceptance ticket verified all 10 deliveries with no code changes required.",
					},
				});
				if (stepReply.isError) throw new Error(`dispatch_step failed for ${ticketId}: ${stepReply.text}`);
				summaries.push(`resolved ${ticketId} noCode`);
			} else if (ticketId.endsWith("/closure")) {
				const closureNotes = (currentTicket as ClosureGate).notes;
				const reason = closureNotes.at(-1) ?? "";
				closureEscalation = { wokeAt: new Date().toISOString(), reason };
				await landIntermediateBranchesFor618();
				const stepReply = await callMcpTool(turn, "dispatch_step", {
					ticketId,
					resolve: {
						revision: currentTicket.revision,
						kind: "operational",
						ruling: `Landed ${ISSUE_TREE_618_INTERMEDIATE_BRANCH} onto main across all 10 repos (9 non-root first, root oh-my-omp/omp-config last) and closed all 12 issues.`,
						to: "Done",
					},
				});
				if (stepReply.isError) throw new Error(`dispatch_step failed for ${ticketId}: ${stepReply.text}`);
				summaries.push(`landed ${ISSUE_TREE_618_INTERMEDIATE_BRANCH} and resolved ${ticketId}`);
			} else {
				throw new Error(`Unexpected hub escalation for ${ticketId}: ${JSON.stringify(currentTicket.notes)}`);
			}
		}
		const line = summaries.join("; ") || "no items";
		turn.emit([{ kind: "text_delta", text: line }]);
		return { kind: "completed" };
	});

	const startDaemon = async (): Promise<CoordinatorDaemon> => {
		const daemon = await CoordinatorDaemon.start({
			reference: ISSUE_TREE_618_ROOT_REF,
			issue: ISSUE_TREE_618_ROOT,
			cwd: root,
			dataDir,
			intervalSeconds: 10,
			routing: { seat: { kind: "oar", runtime: "fake" } },
			hubLabel: "oar:fake",
			hub: oarHub({ kind: "oar", runtime: "fake", control: "userPromptMcp" }, root, createRuntimeRegistry([hubRuntime.runtime])),
			github: createGitHubPort(),
			files: createAgendaFiles(dataDir),
			process: createProcessPort(),
			workflow: () => loadWorkflow({ kind: "preset", preset: "role-split" }),
			tern: createTernOmpHost({ run: async () => ({ exitCode: 1, stdout: "", stderr: "tern unused in oar tier-1 e2e" }) }),
			workspaces: bareCacheWorkspaces(dataDir),
			profiles: packageAgentProfiles(),
			extension: join(import.meta.dir, "../../index.ts"),
			meerkat: null,
			render: () => {
				const agenda = currentDaemon?.controller.snapshot();
				if (!restartRequested) {
					const wave2Merged =
						agenda?.tickets.filter((ticket) => ticket.id !== ISSUE_TREE_618_WAVE1.ticketId && ticket.terminal?.kind === "merged").length ??
						0;
					if (wave2Merged >= 2) {
						restartRequested = true;
						restartReady.resolve();
					}
				}
			},
			oarRegistry: createRuntimeRegistry([seatRuntime.runtime]),
			tickMs: 120,
			seatPollMs: 40,
			onError: (text) => daemonErrors.push(text),
			mcpLog: (entry) => mcpLog.push(entry),
		});
		return daemon;
	};

	const daemon1 = await startDaemon();
	currentDaemon = daemon1;
	daemon1.run();

	await Promise.race([restartReady.promise, daemon1.whenFinished()]);
	const preCrashAgendaId = daemon1.controller.snapshot()?.id ?? null;

	await daemon1.stop();
	await Promise.allSettled([...inflightTurns]);
	currentDaemon = null;

	const daemon2 = await startDaemon();
	currentDaemon = daemon2;
	daemon2.run();
	try {
		await daemon2.whenFinished();
	} finally {
		await daemon2.stop();
		await Promise.allSettled([...inflightTurns]);
		currentDaemon = null;
	}

	const finalAgenda = daemon2.controller.snapshot();
	return {
		preCrashAgendaId,
		finalAgendaId: finalAgenda?.id ?? null,
		finalLifecycle: finalAgenda?.lifecycle ?? null,
		driverPhaseKind: daemon2.driver.current().kind,
		ticketCount: finalAgenda?.tickets.length ?? 0,
		contractRevision284: finalAgenda?.tickets.find((item) => item.id === "omp-dispatch-284")?.contract.revision ?? null,
		terminalKind621: finalAgenda?.tickets.find((item) => item.id === "omp-config-621")?.terminal?.kind ?? null,
		restartTriggered: restartRequested,
		daemonErrors,
		hubWakes,
		closureEscalation,
		mcpToolsOk: mcpLog.filter((entry) => entry.outcome === "ok").map((entry) => String(entry.tool ?? "")),
		recovery100: {
			transientDone: recovery100.transientDone,
			resumedTransientPrompt: recovery100.resumedTransientPrompt,
			nudgeDone: recovery100.nudgeDone,
			nudgedPrompt: recovery100.nudgedPrompt,
		},
		liveAsk: liveAskState.result,
		seats: seatTrace,
	};
}

export async function runCollisionScenario(paths: { readonly root: string; readonly dataDir: string }): Promise<CollisionScenarioReport> {
	const { root, dataDir } = paths;
	const followerSuspended = Promise.withResolvers<void>();
	const daemonErrors: string[] = [];
	const suspensionState: {
		observed: CollisionScenarioReport["observedSuspension"];
	} = { observed: null };
	let overlayPreservedOnResume = false;

	const seatRuntime = fakeRuntime(async (turn) => {
		if (turn.signal.aborted) return { kind: "aborted" };
		const seatReply = await callMcpTool(turn, "dispatch_seat", {});
		if (turn.signal.aborted || seatReply.isError) return { kind: "aborted" };
		const context = JSON.parse(seatReply.text) as SeatContext;
		const { ticketId, role, seat } = context;

		if (seat === "work") {
			const sharedPath = join(turn.options.cwd, "shared.txt");
			if (ticketId === "omp-config-10") {
				writeFileSync(sharedPath, twelveLineSharedFile({ 1: "line 1 from leader", 10: "line 10 conflict probe" }));
				await Promise.race([
					followerSuspended.promise,
					new Promise<void>((resolve) => turn.signal.addEventListener("abort", () => resolve(), { once: true })),
				]);
				if (turn.signal.aborted) return { kind: "aborted" };
				const head = await writeFilesAndPush(
					turn.options.cwd,
					"feat/omp-config-10",
					{ "shared.txt": twelveLineSharedFile({ 1: "line 1 from leader" }) },
					"leader change on line 1",
					true,
				);
				await callMcpTool(turn, "dispatch_submit", {
					branch: "feat/omp-config-10",
					head,
					title: "Leader edit",
					body: "Leader edit.\n\nCloses oh-my-omp/omp-config#10\n",
				});
				return { kind: "completed" };
			}

			if (ticketId === "omp-config-11") {
				const currentShared = readFileSync(sharedPath, "utf8");
				if (!currentShared.includes("line 10 from follower")) {
					writeFileSync(sharedPath, twelveLineSharedFile({ 10: "line 10 from follower" }));
					writeFileSync(join(turn.options.cwd, "follower-only.txt"), "from follower overlay\n");
					await new Promise<void>((resolve) => {
						if (turn.signal.aborted) return resolve();
						turn.signal.addEventListener("abort", () => resolve(), { once: true });
					});
					return { kind: "aborted" };
				}
				const hasLeaderLine = currentShared.includes("line 1 from leader");
				const hasFollowerLine = currentShared.includes("line 10 from follower");
				const hasOverlayFile = existsSync(join(turn.options.cwd, "follower-only.txt"));
				overlayPreservedOnResume = hasLeaderLine && hasFollowerLine && hasOverlayFile;
				await worktreeGit(turn.options.cwd, ["add", "-A"]);
				await worktreeGit(turn.options.cwd, ["commit", "--quiet", "-m", "follower change from overlay"]);
				await worktreeGit(turn.options.cwd, ["push", "--quiet", "--force", "origin", "HEAD:refs/heads/feat/omp-config-11"]);
				const head = await worktreeGit(turn.options.cwd, ["rev-parse", "HEAD"]);
				await callMcpTool(turn, "dispatch_submit", {
					branch: "feat/omp-config-11",
					head,
					title: "Follower edit",
					body: "Follower edit.\n\nCloses oh-my-omp/omp-config#11\n",
				});
				return { kind: "completed" };
			}
		}

		await callMcpTool(turn, "dispatch_verdict", { ok: true, note: `${role} approved` });
		return { kind: "completed" };
	});

	const hubRuntime = fakeRuntime(async (turn) => {
		await callMcpTool(turn, "dispatch_status", {});
		const match = /suspended:([\w-]+):(\d+)/.exec(turn.input);
		if (!match) throw new Error(`Expected suspended item in hub prompt: ${turn.input}`);
		const ticketId = match[1]!;
		const readReply = await callMcpTool(turn, "dispatch_read", { ticketId });
		const { ticket } = JSON.parse(readReply.text) as { ticket: Ticket };
		if (!ticket.suspension) throw new Error("Expected suspension record on suspended ticket");
		const patchText = readFileSync(join(ticket.suspension.overlay, SUSPENDED_OVERLAY_PATCH), "utf8");
		const manifest = JSON.parse(readFileSync(join(ticket.suspension.overlay, SUSPENDED_MANIFEST), "utf8")) as {
			ticketId: string;
			leader: string;
			conflictPaths: string[];
		};
		suspensionState.observed = {
			leader: ticket.suspension.leader,
			conflictPaths: [...ticket.suspension.conflictPaths],
			overlayPatchHasFollowerLine: patchText.includes("+line 10 from follower"),
			manifestMatches:
				manifest.ticketId === "omp-config-11" &&
				manifest.leader === "omp-config-10" &&
				manifest.conflictPaths.length === 1 &&
				manifest.conflictPaths[0] === "shared.txt",
		};
		const stepReply = await callMcpTool(turn, "dispatch_step", {
			ticketId,
			resolve: {
				revision: ticket.revision,
				kind: "operational",
				ruling: "Serialize omp-config-11 behind omp-config-10 and replay saved overlay after leader merges.",
				to: ticket.suspension.from,
				dependsOn: [ticket.suspension.leader],
			},
		});
		if (stepReply.isError) throw new Error(`dispatch_step failed: ${stepReply.text}`);
		followerSuspended.resolve();
		turn.emit([{ kind: "text_delta", text: `serialized ${ticketId} behind ${ticket.suspension.leader}` }]);
		return { kind: "completed" };
	});

	const daemon = await CoordinatorDaemon.start({
		reference: "oh-my-omp/omp-config#1",
		issue: { repo: { owner: "oh-my-omp", name: "omp-config" }, number: 1 },
		cwd: root,
		dataDir,
		intervalSeconds: 10,
		routing: { seat: { kind: "oar", runtime: "fake" } },
		hubLabel: "oar:fake",
		hub: oarHub({ kind: "oar", runtime: "fake", control: "userPromptMcp" }, root, createRuntimeRegistry([hubRuntime.runtime])),
		github: createGitHubPort(),
		files: createAgendaFiles(dataDir),
		process: createProcessPort(),
		workflow: () => loadWorkflow({ kind: "preset", preset: "role-split" }),
		tern: createTernOmpHost({ run: async () => ({ exitCode: 1, stdout: "", stderr: "tern unused" }) }),
		workspaces: bareCacheWorkspaces(dataDir),
		profiles: packageAgentProfiles(),
		extension: join(import.meta.dir, "../../index.ts"),
		meerkat: null,
		render: () => {},
		oarRegistry: createRuntimeRegistry([seatRuntime.runtime]),
		collisions: "merge-probes",
		tickMs: 60,
		seatPollMs: 25,
		onError: (text) => daemonErrors.push(text),
	});
	daemon.run();
	try {
		await daemon.whenFinished();
	} finally {
		await daemon.stop();
	}

	const agenda = daemon.controller.snapshot();
	return {
		finalLifecycle: agenda?.lifecycle ?? null,
		tickets: (agenda?.tickets ?? []).map((ticket) => [ticket.id, ticket.state, ticket.terminal?.kind ?? null] as const),
		daemonErrors,
		observedSuspension: suspensionState.observed,
		overlayPreservedOnResume,
	};
}

async function runCli(argv: readonly string[]): Promise<number> {
	const [scenario, root, dataDir, reportPath] = argv;
	if (!scenario || !root || !dataDir || !reportPath) {
		process.stderr.write("Usage: issue-tree-618-fixture.ts <full-618|collision> <root> <dataDir> <reportPath>\n");
		return 2;
	}
	if (scenario === "full-618") {
		const report = await runFullIssueTree618Scenario({ root, dataDir });
		writeFileSync(reportPath, JSON.stringify(report));
		return 0;
	}
	if (scenario === "collision") {
		const report = await runCollisionScenario({ root, dataDir });
		writeFileSync(reportPath, JSON.stringify(report));
		return 0;
	}
	process.stderr.write(`Unknown scenario: ${scenario}\n`);
	return 2;
}

if (import.meta.main) process.exit(await runCli(process.argv.slice(2)));
