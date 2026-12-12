import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "@oh-my-pi/omptype/zod";
import { exactClosingBody, parseIssueReference } from "../../src/domain/identity.ts";
import { branchHead, git, readState, remotePath, type SimPr, type SimState } from "./github-sim.ts";

const ghcCheckSchema = z.enum(["lint", "evidence", "mergeReady"]);
export type GhcSimCheck = z.infer<typeof ghcCheckSchema>;

export const ghcDiagnosticSchema = z.object({
	severity: z.enum(["error", "warning"]),
	where: z.string(),
	message: z.string(),
});
export type GhcSimDiagnostic = z.infer<typeof ghcDiagnosticSchema>;

export const ghcScriptedResultSchema = z.object({
	exitCode: z.union([z.literal(0), z.literal(1), z.literal(2)]),
	summary: z.string(),
	reasons: z.array(z.string()).optional(),
	diagnostics: z.array(ghcDiagnosticSchema).optional(),
});
export type GhcScriptedResult = z.infer<typeof ghcScriptedResultSchema>;

export const ghcRuleSchema = z.object({
	check: ghcCheckSchema.optional(),
	repo: z.string().optional(),
	pr: z.string().optional(),
	issue: z.string().optional(),
	head: z.string().optional(),
	filePresent: z.string().optional(),
	fileMissing: z.string().optional(),
	bodyMissing: z.string().optional(),
	bodyContains: z.string().optional(),
	result: ghcScriptedResultSchema,
});
export type GhcRule = z.infer<typeof ghcRuleSchema>;

export const ghcPolicySchema = z.object({
	ghcFailMarker: z.string().nullable().optional(),
	lintFailMarker: z.string().nullable().optional(),
	evidenceFailMarker: z.string().nullable().optional(),
	requireEvidenceMarker: z.string().nullable().optional(),
	requireExactClosing: z.boolean().optional(),
	requireHeadMatch: z.boolean().optional(),
	unknownChecks: z.array(ghcCheckSchema).optional(),
	unknownReason: z.string().optional(),
	rules: z.array(ghcRuleSchema).optional(),
});
export type GhcPolicy = z.infer<typeof ghcPolicySchema>;

export const ghcRequestLogSchema = z.object({
	at: z.string(),
	argv: z.array(z.string()),
	subcommand: z.string(),
	pr: z.string().nullable(),
	issue: z.string().nullable(),
	head: z.string().nullable(),
	exitCode: z.number(),
	result: z.enum(["pass", "fail", "unknown"]),
	summary: z.string(),
	diagnostics: z.array(ghcDiagnosticSchema),
});
export type GhcRequestLog = z.infer<typeof ghcRequestLogSchema>;

const SCRIPT = fileURLToPath(import.meta.url);
const POLICY_FILE = "ghc-policy.json";
const REQUESTS_FILE = "ghc-requests.jsonl";

const now = () => new Date().toISOString();

export function writeGhcPolicy(simDir: string, policy: GhcPolicy): void {
	mkdirSync(simDir, { recursive: true });
	writeFileSync(join(simDir, POLICY_FILE), JSON.stringify(policy, null, 1));
}

export function readGhcPolicy(simDir: string): GhcPolicy {
	const file = join(simDir, POLICY_FILE);
	if (!existsSync(file)) return {};
	return ghcPolicySchema.parse(JSON.parse(readFileSync(file, "utf8")));
}

export function readGhcRequests(simDir: string): GhcRequestLog[] {
	const file = join(simDir, REQUESTS_FILE);
	if (!existsSync(file)) return [];
	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => ghcRequestLogSchema.parse(JSON.parse(line)));
}

export function writeGhcShim(binDir: string, simDir: string, policy?: GhcPolicy): string {
	mkdirSync(binDir, { recursive: true });
	mkdirSync(simDir, { recursive: true });
	if (policy !== undefined) writeGhcPolicy(simDir, policy);
	const requests = join(simDir, REQUESTS_FILE);
	if (!existsSync(requests)) writeFileSync(requests, "");
	const shim = join(binDir, "ghc");
	const source = [
		"#!/usr/bin/env bun",
		`process.env.SIM_GHC_DIR = process.env.SIM_GHC_DIR ?? ${JSON.stringify(simDir)};`,
		`const { runGhcCli } = await import(${JSON.stringify(SCRIPT)});`,
		"process.exit(await runGhcCli(process.argv.slice(2)));",
		"",
	].join("\n");
	writeFileSync(shim, source);
	chmodSync(shim, 0o755);
	return shim;
}

type ParsedInvocation =
	| { ok: true; check: GhcSimCheck; subcommand: string; pr: string; issue: string | null; head: string | null }
	| { ok: false; subcommand: string; pr: string | null; issue: string | null; head: string | null; reason: string };

function parseInvocation(argv: readonly string[]): ParsedInvocation {
	const flag = (name: string): string | null => {
		const index = argv.indexOf(name);
		return index >= 0 && index + 1 < argv.length ? (argv[index + 1] ?? null) : null;
	};
	if (argv[0] === "lint" && argv[1]) {
		return { ok: true, check: "lint", subcommand: "lint", pr: argv[1], issue: null, head: null };
	}
	if (argv[0] === "ev" && argv[1] === "check" && argv[2]) {
		return { ok: true, check: "evidence", subcommand: "ev check", pr: argv[2], issue: null, head: null };
	}
	if (argv[0] === "merge-ready" && argv[1]) {
		return {
			ok: true,
			check: "mergeReady",
			subcommand: "merge-ready",
			pr: argv[1],
			issue: flag("--issue"),
			head: flag("--head"),
		};
	}
	return {
		ok: false,
		subcommand: argv.slice(0, 2).join(" ") || "unknown",
		pr: null,
		issue: flag("--issue"),
		head: flag("--head"),
		reason: `Unsupported ghc command: ${argv.join(" ")}`,
	};
}

function hasFileAtCommit(simDir: string, repo: string, sha: string, path: string): boolean {
	return git(remotePath(simDir, repo), ["cat-file", "-e", `${sha}:${path}`], true).code === 0;
}

function liveHeadOf(simDir: string, pr: SimPr): string {
	if (pr.state !== "OPEN") return pr.lastHead;
	const headRepo = pr.headRepo ?? pr.repo;
	return branchHead(simDir, headRepo, pr.headBranch) ?? pr.lastHead;
}

function findPr(state: SimState, prArg: string): SimPr | null {
	const parsed = parseIssueReference(prArg);
	if (!parsed.ok) return null;
	const repoLower = `${parsed.value.repo.owner}/${parsed.value.repo.name}`.toLowerCase();
	return state.prs.find((item) => item.repo.toLowerCase() === repoLower && item.number === parsed.value.number) ?? null;
}

function ruleMatches(
	rule: GhcRule,
	context: {
		simDir: string;
		check: GhcSimCheck;
		prArg: string;
		issueArg: string | null;
		headArg: string | null;
		pr: SimPr | null;
		liveHead: string | null;
	},
): boolean {
	if (rule.check !== undefined && rule.check !== context.check) return false;
	if (rule.pr !== undefined && rule.pr.toLowerCase() !== context.prArg.toLowerCase()) return false;
	if (rule.issue !== undefined && (context.issueArg === null || rule.issue.toLowerCase() !== context.issueArg.toLowerCase())) return false;
	const head = context.headArg ?? context.liveHead;
	if (rule.head !== undefined && rule.head !== head) return false;
	if (rule.repo !== undefined) {
		const repo = context.pr?.repo ?? context.prArg.split("#")[0] ?? "";
		if (rule.repo.toLowerCase() !== repo.toLowerCase()) return false;
	}
	if (rule.filePresent !== undefined) {
		if (!context.pr || !context.liveHead) return false;
		if (!hasFileAtCommit(context.simDir, context.pr.headRepo ?? context.pr.repo, context.liveHead, rule.filePresent)) return false;
	}
	if (rule.fileMissing !== undefined) {
		if (!context.pr || !context.liveHead) return false;
		if (hasFileAtCommit(context.simDir, context.pr.headRepo ?? context.pr.repo, context.liveHead, rule.fileMissing)) return false;
	}
	if (rule.bodyMissing !== undefined) {
		if (!context.pr || context.pr.body.includes(rule.bodyMissing)) return false;
	}
	if (rule.bodyContains !== undefined) {
		if (!context.pr?.body.includes(rule.bodyContains)) return false;
	}
	return true;
}

type Evaluation = {
	exitCode: 0 | 1 | 2;
	summary: string;
	reasons: string[];
	diagnostics: GhcSimDiagnostic[];
};

function evaluateInvocation(
	simDir: string,
	state: SimState | null,
	policy: GhcPolicy,
	invocation: Extract<ParsedInvocation, { ok: true }>,
): { evaluation: Evaluation; liveHead: string | null } {
	const pr = state ? findPr(state, invocation.pr) : null;
	const liveHead = pr ? liveHeadOf(simDir, pr) : null;
	if (policy.unknownChecks?.includes(invocation.check)) {
		return {
			liveHead,
			evaluation: {
				exitCode: 2,
				summary: policy.unknownReason ?? `ghc ${invocation.check} unavailable`,
				reasons: [policy.unknownReason ?? `ghc ${invocation.check} unavailable`],
				diagnostics: [],
			},
		};
	}
	for (const rule of policy.rules ?? []) {
		if (
			ruleMatches(rule, {
				simDir,
				check: invocation.check,
				prArg: invocation.pr,
				issueArg: invocation.issue,
				headArg: invocation.head,
				pr,
				liveHead,
			})
		) {
			return {
				liveHead,
				evaluation: {
					exitCode: rule.result.exitCode,
					summary: rule.result.summary,
					reasons: rule.result.reasons ?? [],
					diagnostics: rule.result.diagnostics ?? [],
				},
			};
		}
	}
	if (!state) {
		return {
			liveHead,
			evaluation: {
				exitCode: 2,
				summary: `Simulated GitHub state missing in ${simDir}`,
				reasons: [`Simulated GitHub state missing in ${simDir}`],
				diagnostics: [],
			},
		};
	}
	if (!pr || !liveHead) {
		return {
			liveHead,
			evaluation: {
				exitCode: 2,
				summary: `PR ${invocation.pr} not found`,
				reasons: [`PR ${invocation.pr} not found`],
				diagnostics: [],
			},
		};
	}
	const headRepo = pr.headRepo ?? pr.repo;
	if (invocation.check === "lint") {
		const marker = policy.lintFailMarker !== undefined ? policy.lintFailMarker : (policy.ghcFailMarker ?? null);
		if (marker && hasFileAtCommit(simDir, headRepo, liveHead, marker)) {
			const diagnostic: GhcSimDiagnostic = {
				severity: "error",
				where: "lint",
				message: `Lint failed: ${marker} present at ${liveHead}`,
			};
			return {
				liveHead,
				evaluation: { exitCode: 1, summary: "1 lint error", reasons: [diagnostic.message], diagnostics: [diagnostic] },
			};
		}
		return { liveHead, evaluation: { exitCode: 0, summary: "lint passed", reasons: [], diagnostics: [] } };
	}
	if (invocation.check === "evidence") {
		const diagnostics: GhcSimDiagnostic[] = [];
		if (policy.evidenceFailMarker && hasFileAtCommit(simDir, headRepo, liveHead, policy.evidenceFailMarker)) {
			diagnostics.push({
				severity: "error",
				where: "evidence",
				message: `Evidence failed: ${policy.evidenceFailMarker} present at ${liveHead}`,
			});
		}
		if (policy.requireEvidenceMarker && !pr.body.includes(policy.requireEvidenceMarker)) {
			diagnostics.push({
				severity: "error",
				where: "evidence",
				message: `PR body missing evidence marker ${policy.requireEvidenceMarker}`,
			});
		}
		if (diagnostics.length) {
			return {
				liveHead,
				evaluation: {
					exitCode: 1,
					summary: `${diagnostics.length} evidence error(s)`,
					reasons: diagnostics.map((item) => item.message),
					diagnostics,
				},
			};
		}
		return { liveHead, evaluation: { exitCode: 0, summary: "evidence complete", reasons: [], diagnostics: [] } };
	}
	const diagnostics: GhcSimDiagnostic[] = [];
	if (policy.requireHeadMatch !== false && invocation.head && invocation.head !== liveHead) {
		diagnostics.push({
			severity: "error",
			where: "head",
			message: `Expected PR head ${invocation.head}, observed ${liveHead}`,
		});
	}
	if (policy.requireExactClosing !== false && invocation.issue) {
		const parsedIssue = parseIssueReference(invocation.issue);
		const parsedPr = parseIssueReference(invocation.pr);
		if (!parsedIssue.ok || !parsedPr.ok || !exactClosingBody(pr.body, parsedIssue.value, parsedPr.value.repo)) {
			diagnostics.push({
				severity: "error",
				where: "identity",
				message: `PR body must contain exactly one closing reference for ${invocation.issue}`,
			});
		}
	}
	if (diagnostics.length) {
		return {
			liveHead,
			evaluation: {
				exitCode: 1,
				summary: "not merge-ready",
				reasons: diagnostics.map((item) => item.message),
				diagnostics,
			},
		};
	}
	return { liveHead, evaluation: { exitCode: 0, summary: "merge-ready", reasons: [], diagnostics: [] } };
}

function writeOutput(target: string, evaluation: Evaluation): void {
	const status = evaluation.exitCode === 0 ? "pass" : evaluation.exitCode === 1 ? "fail" : "unknown";
	const payload = {
		ok: evaluation.exitCode === 0,
		command: "ghc",
		status,
		target,
		summary: evaluation.summary,
		reasons: evaluation.reasons,
		warnings: [],
		nextSteps: [],
		data: { diagnostics: evaluation.diagnostics },
	};
	process.stdout.write(`${JSON.stringify(payload)}\n`);
}

export async function runGhcCli(argv: readonly string[]): Promise<number> {
	const simDir = process.env.SIM_GHC_DIR ?? process.env.SIM_GITHUB_DIR;
	if (!simDir) {
		writeOutput("", { exitCode: 2, summary: "SIM_GHC_DIR is required", reasons: ["SIM_GHC_DIR is required"], diagnostics: [] });
		return 2;
	}
	const parsed = parseInvocation(argv);
	if (!parsed.ok) {
		const evaluation: Evaluation = { exitCode: 2, summary: parsed.reason, reasons: [parsed.reason], diagnostics: [] };
		appendFileSync(
			join(simDir, REQUESTS_FILE),
			`${JSON.stringify({
				at: now(),
				argv: [...argv],
				subcommand: parsed.subcommand,
				pr: parsed.pr,
				issue: parsed.issue,
				head: parsed.head,
				exitCode: 2,
				result: "unknown",
				summary: evaluation.summary,
				diagnostics: [],
			})}\n`,
		);
		writeOutput(parsed.pr ?? "", evaluation);
		return 2;
	}
	const policy = readGhcPolicy(simDir);
	const state = existsSync(join(simDir, "state.json")) ? readState(simDir) : null;
	const { evaluation, liveHead } = evaluateInvocation(simDir, state, policy, parsed);
	const result = evaluation.exitCode === 0 ? "pass" : evaluation.exitCode === 1 ? "fail" : "unknown";
	appendFileSync(
		join(simDir, REQUESTS_FILE),
		`${JSON.stringify({
			at: now(),
			argv: [...argv],
			subcommand: parsed.subcommand,
			pr: parsed.pr,
			issue: parsed.issue,
			head: parsed.head ?? liveHead,
			exitCode: evaluation.exitCode,
			result,
			summary: evaluation.summary,
			diagnostics: evaluation.diagnostics,
		})}\n`,
	);
	writeOutput(parsed.pr, evaluation);
	return evaluation.exitCode;
}

if (import.meta.main) process.exit(await runGhcCli(process.argv.slice(2)));
