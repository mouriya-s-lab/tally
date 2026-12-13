import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "@oh-my-pi/omptype/zod";
import { exactClosingBody, parseIssueReference } from "../../src/domain/identity.ts";
import {
	branchHead,
	ciStateOf,
	closedIssues,
	git,
	type RepoIssueRef,
	readState,
	remotePath,
	type SimChildInput,
	type SimIssue,
	type SimPr,
	type SimState,
} from "./github-sim.ts";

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
	| {
			ok: true;
			check: GhcSimCheck;
			subcommand: string;
			pr: string | null;
			issue: string | null;
			head: string | null;
			target: string;
			tree: boolean;
	  }
	| { ok: false; subcommand: string; pr: string | null; issue: string | null; head: string | null; reason: string };

function flagArg(argv: readonly string[], name: string): string | null {
	const index = argv.indexOf(name);
	return index >= 0 && index + 1 < argv.length ? (argv[index + 1] ?? null) : null;
}

function firstPositional(argv: readonly string[], startIndex: number, valueFlags: ReadonlySet<string>): string | null {
	for (let index = startIndex; index < argv.length; index++) {
		const token = argv[index]!;
		if (valueFlags.has(token)) {
			index++;
			continue;
		}
		if (token.startsWith("-")) continue;
		return token;
	}
	return null;
}

function parseInvocation(argv: readonly string[]): ParsedInvocation {
	if (argv[0] === "lint") {
		const target = firstPositional(argv, 1, new Set());
		if (target) return { ok: true, check: "lint", subcommand: "lint", pr: target, issue: null, head: null, target, tree: false };
	}
	if (argv[0] === "ev" && argv[1] === "check") {
		const target = firstPositional(argv, 2, new Set(["--checkout"]));
		if (target) return { ok: true, check: "evidence", subcommand: "ev check", pr: target, issue: null, head: null, target, tree: false };
	}
	if (argv[0] === "merge-ready") {
		const target = firstPositional(argv, 1, new Set(["--issue", "--head"]));
		const tree = argv.includes("--tree");
		if (target) {
			if (tree) {
				return {
					ok: true,
					check: "mergeReady",
					subcommand: "merge-ready --tree",
					pr: null,
					issue: target,
					head: null,
					target,
					tree: true,
				};
			}
			return {
				ok: true,
				check: "mergeReady",
				subcommand: "merge-ready",
				pr: target,
				issue: flagArg(argv, "--issue"),
				head: flagArg(argv, "--head"),
				target,
				tree: false,
			};
		}
	}
	return {
		ok: false,
		subcommand: argv.slice(0, 2).join(" ") || "unknown",
		pr: null,
		issue: flagArg(argv, "--issue"),
		head: flagArg(argv, "--head"),
		reason: `Unsupported ghc command: ${argv.join(" ")}`,
	};
}

function sameRepo(left: string, right: string): boolean {
	return left.toLowerCase() === right.toLowerCase();
}

function sameIssueRef(left: RepoIssueRef, right: RepoIssueRef): boolean {
	return sameRepo(left.repo, right.repo) && left.number === right.number;
}

function canonicalRepoKey(state: SimState, repo: string): string {
	return Object.keys(state.repos).find((key) => sameRepo(key, repo)) ?? repo;
}

function normalizeChildRef(state: SimState, parentRepo: string, child: SimChildInput): RepoIssueRef {
	if (typeof child === "number") return { repo: canonicalRepoKey(state, parentRepo), number: child };
	return { repo: canonicalRepoKey(state, `${child.owner}/${child.name}`), number: child.number };
}

function findIssue(state: SimState, repo: string, number: number): SimIssue | null {
	return state.issues.find((item) => sameRepo(item.repo, repo) && item.number === number) ?? null;
}

function findIssueByRef(state: SimState, ref: string): SimIssue | null {
	const parsed = parseIssueReference(ref);
	if (!parsed.ok) return null;
	return findIssue(state, `${parsed.value.repo.owner}/${parsed.value.repo.name}`, parsed.value.number);
}

function findParent(state: SimState, repo: string, number: number): SimIssue | null {
	const target: RepoIssueRef = { repo, number };
	return (
		state.issues.find((issue) => issue.children.some((child) => sameIssueRef(normalizeChildRef(state, issue.repo, child), target))) ?? null
	);
}

function treeBranchOf(root: SimIssue): string {
	const slash = root.repo.indexOf("/");
	const owner = root.repo.slice(0, slash);
	const name = root.repo.slice(slash + 1);
	return `tree/${owner}-${name}-${root.number}`;
}

function parseRefToken(state: SimState, token: string, defaultRepo: string): RepoIssueRef | null {
	const trimmed = token.trim();
	const full = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9][0-9]*)$/.exec(trimmed);
	if (full) return { repo: canonicalRepoKey(state, `${full[1]}/${full[2]}`), number: Number(full[3]) };
	const url = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(?:issues|pull)\/([1-9][0-9]*)(?:[/?#].*)?$/.exec(trimmed);
	if (url) return { repo: canonicalRepoKey(state, `${url[1]}/${url[2]}`), number: Number(url[3]) };
	const short = /^#([1-9][0-9]*)$/.exec(trimmed);
	if (short) return { repo: canonicalRepoKey(state, defaultRepo), number: Number(short[1]) };
	return null;
}

function firstNonEmptyLine(body: string): string {
	return (
		body
			.split(/\r?\n/)
			.find((line) => line.trim() !== "")
			?.trim() ?? ""
	);
}

function parseTreeHeader(state: SimState, pr: SimPr): RepoIssueRef | null {
	const match = /^Tree\s+(\S+)$/.exec(firstNonEmptyLine(pr.body));
	if (!match) return null;
	return parseRefToken(state, match[1]!, pr.repo);
}

function parseFirstLineIssue(state: SimState, pr: SimPr): RepoIssueRef | null {
	const match = /^(?:Closes|Fixes|Resolves)\s+(\S+)$/i.exec(firstNonEmptyLine(pr.body));
	if (!match) return null;
	return parseRefToken(state, match[1]!, pr.repo);
}

function targetIssueOfPr(state: SimState, pr: SimPr): RepoIssueRef | null {
	const firstLine = parseFirstLineIssue(state, pr);
	if (firstLine) return firstLine;
	const closed = closedIssues(state, pr);
	return closed.length === 1 ? closed[0]! : null;
}

function isNoCodeText(text: string): boolean {
	return (
		/^\s*类型\s*[：:]\s*(?:无代码变更|no-code)\s*$/im.test(text) ||
		/<!--\s*ghc:no-code\s*-->/i.test(text) ||
		/^\s*-\s*\*?\*?kind\*?\*?\s*:\s*no-code\s*$/im.test(text)
	);
}

function isIntegrationIssue(issue: SimIssue): boolean {
	return (
		/^\s*类型\s*[：:]\s*(?:总体验收|integration)\s*$/im.test(issue.body) ||
		/总体验收/.test(issue.title) ||
		/<!--\s*ghc:integration\s*-->/i.test(issue.body) ||
		/\bintegration\b/i.test(issue.title)
	);
}

function checkPlacement(state: SimState, pr: SimPr, issue: SimIssue): GhcSimDiagnostic[] {
	if (isIntegrationIssue(issue)) {
		return [{ severity: "error", where: "pr", message: "总体验收 issue 不经 PR 关闭：证据发在 issue 上" }];
	}
	const parent = findParent(state, issue.repo, issue.number);
	if (parent !== null) {
		const buffer = treeBranchOf(parent);
		if (pr.base !== buffer) {
			return [
				{
					severity: "error",
					where: "pr",
					message: `${issue.repo}#${issue.number} 属于 ${parent.repo}#${parent.number} 的树：PR 的 base 必须是缓冲分支 ${buffer}，现在是 ${pr.base}`,
				},
			];
		}
		return [];
	}
	const defaultBranch = state.repos[pr.repo]?.defaultBranch ?? "main";
	if (pr.base !== defaultBranch) {
		return [
			{
				severity: "error",
				where: "pr",
				message: `独立 issue 的 PR 合入默认分支 ${defaultBranch}，现在 base 是 ${pr.base}`,
			},
		];
	}
	return [];
}

function checkTreePr(state: SimState, pr: SimPr, root: SimIssue): GhcSimDiagnostic[] {
	const diagnostics: GhcSimDiagnostic[] = [];
	const rootKey = `${root.repo}#${root.number}`;
	const buffer = treeBranchOf(root);
	const rootParent = findParent(state, root.repo, root.number);
	if (rootParent !== null) {
		diagnostics.push({
			severity: "error",
			where: rootKey,
			message: `${rootKey} 自身挂在 ${rootParent.repo}#${rootParent.number} 下：嵌套树不经 tree PR 交付`,
		});
	}
	if (root.children.length === 0) {
		diagnostics.push({ severity: "error", where: rootKey, message: `${rootKey} 没有 sub-issue，不是树根` });
	}
	if (pr.headBranch !== buffer) {
		diagnostics.push({
			severity: "error",
			where: "pr",
			message: `tree PR 的 head 必须是缓冲分支 ${buffer}，现在是 ${pr.headBranch}`,
		});
	}
	const defaultBranch = state.repos[pr.repo]?.defaultBranch ?? "";
	if (!defaultBranch) {
		diagnostics.push({
			severity: "error",
			where: "pr",
			message: `仓库 ${pr.repo} 没有默认分支，无法校验 tree PR 的合入分支`,
		});
	} else if (pr.base !== defaultBranch) {
		diagnostics.push({
			severity: "error",
			where: "pr",
			message: `tree PR 合入默认分支 ${defaultBranch}，现在 base 是 ${pr.base}`,
		});
	}
	const expected: RepoIssueRef[] = [];
	if (sameRepo(root.repo, pr.repo)) expected.push({ repo: root.repo, number: root.number });
	for (const rawChild of root.children) {
		const childRef = normalizeChildRef(state, root.repo, rawChild);
		const childIssue = findIssue(state, childRef.repo, childRef.number);
		if (childIssue && childIssue.state === "OPEN" && sameRepo(childIssue.repo, pr.repo)) {
			if (!expected.some((item) => sameIssueRef(item, childRef))) expected.push({ repo: childIssue.repo, number: childIssue.number });
		}
	}
	const closes = closedIssues(state, pr);
	for (const target of expected) {
		if (!closes.some((item) => sameIssueRef(item, target))) {
			diagnostics.push({
				severity: "error",
				where: "closingIssuesReferences",
				message: `tree PR 没有关闭 ${target.repo}#${target.number}：正文写一行 \`Closes ${target.repo}#${target.number}\``,
			});
		}
	}
	for (const target of closes) {
		if (!expected.some((item) => sameIssueRef(item, target))) {
			diagnostics.push({
				severity: "error",
				where: "closingIssuesReferences",
				message: `tree PR 关闭了树外或别的 repo 的 ${target.repo}#${target.number}`,
			});
		}
	}
	return diagnostics;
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
	stderr?: string;
	extraData?: Record<string, unknown>;
};

function evaluateTreeMergeReady(simDir: string, state: SimState, policy: GhcPolicy, rootArg: string): Evaluation {
	const root = findIssueByRef(state, rootArg);
	if (!root) {
		return {
			exitCode: 2,
			summary: `Issue ${rootArg} not found`,
			reasons: [`Issue ${rootArg} not found`],
			diagnostics: [],
		};
	}
	const rootKey = `${root.repo}#${root.number}`;
	if (root.children.length === 0) {
		const diagnostic: GhcSimDiagnostic = { severity: "error", where: rootKey, message: "没有 sub-issue，不是树根" };
		return {
			exitCode: 1,
			summary: `NOT READY ${rootKey} (tree)：1 个错误`,
			reasons: [`${diagnostic.where}: ${diagnostic.message}`],
			diagnostics: [diagnostic],
			extraData: { repos: [], treePrs: [] },
		};
	}
	const buffer = treeBranchOf(root);
	const diagnostics: GhcSimDiagnostic[] = [];
	const integrations: SimIssue[] = [];
	const others: SimIssue[] = [];
	for (const rawChild of root.children) {
		const childRef = normalizeChildRef(state, root.repo, rawChild);
		const child = findIssue(state, childRef.repo, childRef.number);
		if (!child) continue;
		if (isIntegrationIssue(child)) integrations.push(child);
		else others.push(child);
	}
	for (const integration of integrations) {
		const hasEvidence = integration.comments.some(
			(comment) =>
				comment.body.includes("<!-- evidence:ok -->") ||
				comment.body.includes("## 证据包") ||
				(policy.requireEvidenceMarker ? comment.body.includes(policy.requireEvidenceMarker) : false),
		);
		if (!hasEvidence) {
			diagnostics.push({
				severity: "error",
				where: `${integration.repo}#${integration.number}`,
				message: "总体验收 issue 上没有证据包：先 ghc ev publish 该 issue",
			});
		}
	}
	const touchedRepos: string[] = [];
	const addTouchedRepo = (repo: string): void => {
		const canonical = canonicalRepoKey(state, repo);
		if (!touchedRepos.some((item) => sameRepo(item, canonical))) touchedRepos.push(canonical);
	};
	addTouchedRepo(root.repo);
	for (const child of others) {
		if (child.state === "CLOSED") continue;
		const childRef: RepoIssueRef = { repo: child.repo, number: child.number };
		const mergedChildPrs = state.prs.filter(
			(pr) =>
				pr.state === "MERGED" &&
				pr.base === buffer &&
				((targetIssueOfPr(state, pr) !== null && sameIssueRef(targetIssueOfPr(state, pr)!, childRef)) ||
					closedIssues(state, pr).some((item) => sameIssueRef(item, childRef))),
		);
		if (mergedChildPrs.length === 0) {
			diagnostics.push({
				severity: "error",
				where: `${child.repo}#${child.number}`,
				message: `还没有合入 ${buffer} 的 PR`,
			});
		} else {
			for (const pr of mergedChildPrs) addTouchedRepo(pr.repo);
		}
	}
	for (const repoKey of Object.keys(state.repos)) {
		if (branchHead(simDir, repoKey, buffer) !== null) {
			addTouchedRepo(repoKey);
			continue;
		}
		if (state.prs.some((pr) => sameRepo(pr.repo, repoKey) && pr.headBranch === buffer && (pr.state === "OPEN" || pr.state === "MERGED"))) {
			addTouchedRepo(repoKey);
		}
	}
	const orderedRepos = [
		...touchedRepos.filter((repoKey) => !sameRepo(repoKey, root.repo)),
		...touchedRepos.filter((repoKey) => sameRepo(repoKey, root.repo)),
	];
	const treePrsInRepo = (repoKey: string, prState: SimPr["state"]): SimPr[] =>
		state.prs.filter((pr) => sameRepo(pr.repo, repoKey) && pr.headBranch === buffer && pr.state === prState);
	const pendingTreePrs: { repo: string; pr: string }[] = [];
	for (const repoKey of orderedRepos) {
		const isRoot = sameRepo(repoKey, root.repo);
		const tip = branchHead(simDir, repoKey, buffer);
		const open = treePrsInRepo(repoKey, "OPEN");
		const merged = treePrsInRepo(repoKey, "MERGED");
		if (tip === null) {
			if (merged.length === 0) {
				diagnostics.push({ severity: "error", where: repoKey, message: `没有缓冲分支 ${buffer}` });
			}
			continue;
		}
		if (open.length === 0) {
			if (merged.length === 0) {
				diagnostics.push({ severity: "error", where: repoKey, message: `没有从 ${buffer} 合入默认分支的 tree PR` });
			}
			continue;
		}
		if (open.length > 1) {
			diagnostics.push({
				severity: "error",
				where: repoKey,
				message: `${buffer} 有 ${open.length} 个 open tree PR：${open.map((pr) => `${pr.repo}#${pr.number}`).join(", ")}`,
			});
		}
		for (const pr of open) {
			const prKey = `${pr.repo}#${pr.number}`;
			const header = parseTreeHeader(state, pr);
			if (!header || !sameIssueRef(header, { repo: root.repo, number: root.number })) {
				diagnostics.push({ severity: "error", where: prKey, message: `第一行必须是 \`Tree ${rootKey}\`` });
			}
			for (const item of checkTreePr(state, pr, root)) {
				diagnostics.push({ ...item, where: `${prKey} ${item.where}` });
			}
			const prLiveHead = liveHeadOf(simDir, pr);
			if (state.mergeableUnknown.includes(prLiveHead)) {
				diagnostics.push({ severity: "error", where: prKey, message: "mergeable = UNKNOWN（GitHub 正在计算可合并性，稍后重试）" });
			} else {
				const base = branchHead(simDir, pr.repo, pr.base);
				if (base && git(remotePath(simDir, pr.repo), ["merge-tree", "--write-tree", base, prLiveHead], true).code === 1) {
					diagnostics.push({ severity: "error", where: prKey, message: "mergeable = CONFLICTING（存在合并冲突，先解决冲突）" });
				}
			}
			const requiredChecks = state.repos[pr.repo]?.requiredChecks ?? [];
			if (requiredChecks.length > 0) {
				const ci = ciStateOf(simDir, state, pr.repo, prLiveHead);
				for (const checkName of requiredChecks) {
					if (ci === "PENDING") {
						diagnostics.push({ severity: "error", where: prKey, message: `${checkName}：pending（检查仍在运行，等待完成）` });
					} else if (ci !== "SUCCESS") {
						diagnostics.push({ severity: "error", where: prKey, message: `${checkName}：failure（先修复失败检查）` });
					}
				}
			}
			if (isRoot && orderedRepos.length > 1) {
				for (const other of orderedRepos.filter((candidate) => !sameRepo(candidate, root.repo))) {
					if (treePrsInRepo(other, "OPEN").length > 0) {
						diagnostics.push({
							severity: "error",
							where: prKey,
							message: `先合并 ${other} 的 tree PR，根 repo 的 tree PR 关闭树根，最后合并`,
						});
					}
				}
			}
			pendingTreePrs.push({ repo: repoKey, pr: prKey });
		}
	}
	if (diagnostics.length > 0) {
		return {
			exitCode: 1,
			summary: `NOT READY ${rootKey} (tree)：${diagnostics.length} 个错误`,
			reasons: diagnostics.map((item) => `${item.where}: ${item.message}`),
			diagnostics,
			extraData: { repos: orderedRepos, treePrs: pendingTreePrs },
		};
	}
	return {
		exitCode: 0,
		summary: `READY ${rootKey} (tree)：满足全部合并前提`,
		reasons: [],
		diagnostics: [],
		extraData: { repos: orderedRepos, treePrs: pendingTreePrs },
	};
}

function evaluateInvocation(
	simDir: string,
	state: SimState | null,
	policy: GhcPolicy,
	invocation: Extract<ParsedInvocation, { ok: true }>,
): { evaluation: Evaluation; liveHead: string | null } {
	const pr = state && invocation.pr ? findPr(state, invocation.pr) : null;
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
				prArg: invocation.pr ?? invocation.target,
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
	if (invocation.tree) {
		return {
			liveHead: null,
			evaluation: evaluateTreeMergeReady(simDir, state, policy, invocation.target),
		};
	}
	if (!pr || !liveHead || !invocation.pr) {
		return {
			liveHead,
			evaluation: {
				exitCode: 2,
				summary: `PR ${invocation.target} not found`,
				reasons: [`PR ${invocation.target} not found`],
				diagnostics: [],
			},
		};
	}
	const headRepo = pr.headRepo ?? pr.repo;
	const treeHeader = parseTreeHeader(state, pr);
	if (invocation.check === "lint") {
		const diagnostics: GhcSimDiagnostic[] = [];
		const marker = policy.lintFailMarker !== undefined ? policy.lintFailMarker : (policy.ghcFailMarker ?? null);
		if (marker && hasFileAtCommit(simDir, headRepo, liveHead, marker)) {
			diagnostics.push({
				severity: "error",
				where: "lint",
				message: `Lint failed: ${marker} present at ${liveHead}`,
			});
		}
		if (treeHeader) {
			const root = findIssue(state, treeHeader.repo, treeHeader.number);
			if (!root) {
				diagnostics.push({
					severity: "error",
					where: `${treeHeader.repo}#${treeHeader.number}`,
					message: `Tree root ${treeHeader.repo}#${treeHeader.number} not found`,
				});
			} else {
				diagnostics.push(...checkTreePr(state, pr, root));
			}
		} else {
			const targetRef = targetIssueOfPr(state, pr);
			const issue = targetRef ? findIssue(state, targetRef.repo, targetRef.number) : null;
			if (issue) diagnostics.push(...checkPlacement(state, pr, issue));
		}
		if (diagnostics.length) {
			return {
				liveHead,
				evaluation: {
					exitCode: 1,
					summary: `${diagnostics.length} lint error`,
					reasons: diagnostics.map((item) => item.message),
					diagnostics,
				},
			};
		}
		return { liveHead, evaluation: { exitCode: 0, summary: "lint passed", reasons: [], diagnostics: [] } };
	}
	if (invocation.check === "evidence") {
		if (treeHeader) {
			const message = `${invocation.pr} 是 tree PR：证据在总体验收 issue 上发布`;
			return {
				liveHead,
				evaluation: {
					exitCode: 2,
					summary: message,
					reasons: [message],
					diagnostics: [],
					stderr: `ghc ev check: ${message}\n`,
				},
			};
		}
		const targetRef = targetIssueOfPr(state, pr);
		const issue = targetRef ? findIssue(state, targetRef.repo, targetRef.number) : null;
		if (issue && isIntegrationIssue(issue)) {
			const message = "总体验收 issue 不经 PR 关闭";
			return {
				liveHead,
				evaluation: {
					exitCode: 2,
					summary: message,
					reasons: [message],
					diagnostics: [],
					stderr: `ghc ev check: ${message}\n`,
				},
			};
		}
		if ((issue && isNoCodeText(issue.body)) || isNoCodeText(pr.body)) {
			const issueLabel = issue ? `${issue.repo}#${issue.number}` : targetRef ? `${targetRef.repo}#${targetRef.number}` : invocation.pr;
			const message = `${issueLabel} 是无代码变更 issue：用 ghc lint ${invocation.pr} 检查`;
			return {
				liveHead,
				evaluation: {
					exitCode: 2,
					summary: message,
					reasons: [message],
					diagnostics: [],
					stderr: `ghc ev check: ${message}\n`,
				},
			};
		}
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
	const issueForPlacement = invocation.issue
		? findIssueByRef(state, invocation.issue)
		: (() => {
				const ref = targetIssueOfPr(state, pr);
				return ref ? findIssue(state, ref.repo, ref.number) : null;
			})();
	if (issueForPlacement) {
		diagnostics.push(...checkPlacement(state, pr, issueForPlacement));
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

function writeOutput(target: string, command: string, evaluation: Evaluation): void {
	const status = evaluation.exitCode === 0 ? "pass" : evaluation.exitCode === 1 ? "fail" : "unknown";
	const payload = {
		ok: evaluation.exitCode === 0,
		command,
		status,
		target,
		summary: evaluation.summary,
		reasons: evaluation.reasons,
		warnings: [],
		nextSteps: [],
		data: { ...(evaluation.extraData ?? {}), diagnostics: evaluation.diagnostics },
	};
	process.stdout.write(`${JSON.stringify(payload)}\n`);
	if (evaluation.stderr) process.stderr.write(evaluation.stderr);
}

export async function runGhcCli(argv: readonly string[]): Promise<number> {
	const simDir = process.env.SIM_GHC_DIR ?? process.env.SIM_GITHUB_DIR;
	if (!simDir) {
		writeOutput("", "ghc", { exitCode: 2, summary: "SIM_GHC_DIR is required", reasons: ["SIM_GHC_DIR is required"], diagnostics: [] });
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
		writeOutput(parsed.pr ?? "", "ghc", evaluation);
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
	writeOutput(parsed.target, parsed.tree ? "merge-ready --tree" : "ghc", evaluation);
	return evaluation.exitCode;
}

if (import.meta.main) process.exit(await runGhcCli(process.argv.slice(2)));
