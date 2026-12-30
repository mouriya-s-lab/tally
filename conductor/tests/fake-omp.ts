#!/usr/bin/env bun
import { appendFileSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type FakeRole = "lead" | "deliver" | "review" | "ci_fix" | "conflict_fix" | "env_prep" | "acceptance";
export type FakeLogEntry = {
	readonly pid: number;
	readonly role: FakeRole;
	readonly cwd: string;
	readonly head: string;
	readonly argv: readonly string[];
	readonly wtCommands: readonly string[];
	readonly brief: string;
	readonly prompt: string;
	readonly plan: "calls" | "stall";
	readonly env?: Readonly<Record<string, string | null>>;
	readonly envHoldingToken?: readonly string[];
	readonly siblings?: readonly string[];
};
export type FakeScenario =
	| "submit"
	| "push"
	| "slow_submit"
	| "open_pr_and_submit"
	| "file_issue_and_submit"
	| "stall_once"
	| "stall_forever"
	| "acceptance_evidence"
	| "resolve_conflict"
	| "escalate"
	| "escalate_until_led";

type FakeCall = { readonly tool: string; readonly args: Readonly<Record<string, unknown>> };
type FakePlan = { readonly kind: "calls"; readonly calls: readonly FakeCall[]; readonly delayMs?: number } | { readonly kind: "stall" };

function git(cwd: string, ...args: string[]): string {
	const r = Bun.spawnSync(["git", "-C", cwd, ...args]);
	if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
	return r.stdout.toString().trim();
}

function runWorktreeAddCli(argv: readonly string[]): number {
	let repoCwd = process.cwd();
	let branchFlag: "-b" | "-B" | null = null;
	let branchName: string | null = null;
	let detach = false;
	const positionals: string[] = [];
	for (let i = 2; i < argv.length; i += 1) {
		const token = argv[i]!;
		if (token === "-C" || token === "--cwd") {
			repoCwd = argv[++i] ?? repoCwd;
		} else if (token === "-b" || token === "--branch") {
			branchFlag = "-b";
			branchName = argv[++i] ?? null;
		} else if (token === "-B" || token === "--force-branch") {
			branchFlag = "-B";
			branchName = argv[++i] ?? null;
		} else if (token === "-d" || token === "--detach") {
			detach = true;
		} else if (token === "-q" || token === "--quiet") {
		} else if (token === "--") {
			positionals.push(...argv.slice(i + 1));
			break;
		} else {
			positionals.push(token);
		}
	}
	const wtPath = positionals[0];
	const commit = positionals[1] ?? "HEAD";
	if (wtPath === undefined) {
		process.stderr.write("Error: Missing required argument: path\n");
		return 1;
	}
	mkdirSync(dirname(wtPath), { recursive: true });
	const gitArgs = ["worktree", "add", "--quiet"];
	if (branchFlag !== null && branchName !== null) gitArgs.push(branchFlag, branchName);
	else if (detach) gitArgs.push("--detach");
	gitArgs.push(wtPath, commit);
	const res = Bun.spawnSync(["git", "-C", repoCwd, ...gitArgs]);
	if (res.exitCode !== 0) {
		process.stderr.write(res.stderr);
		return res.exitCode;
	}
	const wtLog = process.env.FAKE_OMP_WT_LOG;
	if (wtLog !== undefined && wtLog !== "") {
		appendFileSync(
			wtLog,
			`${JSON.stringify({ argv, cwd: repoCwd, wtPath: realpathSync(wtPath), commit, branchFlag, branchName, detach, ompWorktreeDir: process.env.OMP_WORKTREE_DIR ?? null })}\n`,
		);
	}
	return 0;
}

function startedModel(argv: readonly string[]): { readonly provider: string; readonly id: string } {
	const overlay = Bun.YAML.parse(readFileSync(argv[argv.indexOf("--config") + 1]!, "utf8")) as {
		readonly modelRoles: Readonly<Record<string, string>>;
	};
	const selector =
		process.env.FAKE_OMP_MODEL ?? (argv.includes("--model") ? argv[argv.indexOf("--model") + 1]! : overlay.modelRoles.default!);
	const slash = selector.indexOf("/");
	return { provider: selector.slice(0, slash), id: selector.slice(slash + 1).replace(/:[a-z]+$/, "") };
}

function envHolding(tokenFile: string | undefined): readonly string[] {
	if (tokenFile === undefined) return [];
	const token = readFileSync(tokenFile, "utf8").trim();
	return Object.keys(process.env).filter((name) => process.env[name]?.includes(token));
}

function plan(scenario: FakeScenario, role: FakeRole, cwd: string, argv: readonly string[], brief: string): FakePlan {
	if (role === "lead") {
		const problems = brief.slice(brief.indexOf("## Open Problems"), brief.indexOf("## Tree State"));
		const targets = [...problems.matchAll(/^- `([^`]+)`：/gm)].map((match) => match[1]!);
		return {
			kind: "calls",
			calls: [
				...targets.map((target) => ({ tool: "tally_direct", args: { target, instruction: `lead decision for ${target}` } })),
				{ tool: "tally_submit", args: { summary: "every problem decided" } },
			],
		};
	}
	if (role === "review") return { kind: "calls", calls: [{ tool: "tally_verdict", args: { result: "PASS", body: "Looks right" } }] };
	if (role === "env_prep") return { kind: "calls", calls: [{ tool: "tally_submit", args: { summary: "testbed answers on port 8080" } }] };
	switch (scenario) {
		case "submit":
			return { kind: "calls", calls: [{ tool: "tally_submit", args: { summary: "no change" } }] };
		case "push": {
			const branch = git(cwd, "symbolic-ref", "--short", "HEAD");
			writeFileSync(join(cwd, `change-${process.pid}.txt`), `${process.pid}\n`);
			git(cwd, "add", "-A");
			git(cwd, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", `seat ${process.pid}`);
			git(cwd, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
			return { kind: "calls", calls: [{ tool: "tally_submit", args: { summary: "pushed", pr: "acme/app#12" } }] };
		}
		case "slow_submit":
			return {
				kind: "calls",
				delayMs: Number(process.env.FAKE_OMP_DELAY_MS ?? "250"),
				calls: [{ tool: "tally_submit", args: { summary: "slow done" } }],
			};
		case "open_pr_and_submit": {
			const branch = git(cwd, "symbolic-ref", "--short", "HEAD");
			writeFileSync(join(cwd, `change-${process.pid}.txt`), `${process.pid}\n`);
			git(cwd, "add", "-A");
			git(cwd, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", `seat ${process.pid}`);
			git(cwd, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
			return {
				kind: "calls",
				calls: [
					{
						tool: "tally_open_pr",
						args: {
							title: "Deliver issue via ghc",
							body: "Closes acme/app#3\n\n## 摘要\n\nImplemented\n\n## 实现说明\n\nAdded change",
						},
					},
					{ tool: "tally_submit", args: { summary: "opened pr and handed off" } },
				],
			};
		}
		case "file_issue_and_submit":
			if (role === "ci_fix" || role === "acceptance") {
				return {
					kind: "calls",
					calls: [
						{ tool: "tally_file_issue", args: { title: "Fix CI check", body: "child body" } },
						{ tool: "tally_submit", args: { summary: "filed fix sub-issue" } },
					],
				};
			}
			return { kind: "calls", calls: [{ tool: "tally_submit", args: { summary: "delivered filed child" } }] };
		case "stall_once":
			return argv.includes("--resume")
				? { kind: "calls", calls: [{ tool: "tally_submit", args: { summary: "resumed" } }] }
				: { kind: "stall" };
		case "stall_forever":
			return { kind: "stall" };
		case "acceptance_evidence":
			return {
				kind: "calls",
				calls: [
					{
						tool: "tally_record_evidence",
						args: {
							results: [1],
							shows: "transit head",
							operated: "ran git in the seat shell",
							quotes: ["a"],
							command: "git rev-parse HEAD",
						},
					},
					{ tool: "tally_submit", args: { summary: "accepted" } },
				],
			};
		case "resolve_conflict": {
			const branch = git(cwd, "symbolic-ref", "--short", "HEAD");
			const rebase = Bun.spawnSync(["git", "-C", cwd, "rebase", "origin/main"]);
			if (rebase.exitCode !== 0) {
				const unmerged = git(cwd, "diff", "--name-only", "--diff-filter=U")
					.split("\n")
					.map((s) => s.trim())
					.filter(Boolean);
				for (const f of unmerged) {
					writeFileSync(join(cwd, f), "resolved-both-sides\n");
					git(cwd, "add", f);
				}
				const cont = Bun.spawnSync(["git", "-C", cwd, "-c", "commit.gpgsign=false", "rebase", "--continue"], {
					env: { ...process.env, GIT_EDITOR: "true" },
				});
				if (cont.exitCode !== 0) {
					throw new Error(`git rebase --continue: ${cont.stderr.toString()}`);
				}
			}
			git(cwd, "push", "--quiet", "--force-with-lease", "origin", `HEAD:refs/heads/${branch}`);
			return { kind: "calls", calls: [{ tool: "tally_submit", args: { summary: "rebased and resolved conflict" } }] };
		}
		case "escalate_until_led":
			return brief.includes("lead decision for") ? plan("push", role, cwd, argv, brief) : plan("escalate", role, cwd, argv, brief);
		case "escalate":
			return {
				kind: "calls",
				calls: [{ tool: "tally_escalate", args: { reason: "cannot proceed in this seat" } }],
			};
	}
}

if (import.meta.main) {
	const argv = process.argv.slice(2);
	if ((argv[0] === "worktree" || argv[0] === "wt") && argv[1] === "add") {
		process.exit(runWorktreeAddCli(argv));
	}

	const scenario = (process.env.FAKE_OMP_SCENARIO ?? "submit") as FakeScenario;
	const logPath = process.env.FAKE_OMP_LOG ?? join(process.cwd(), "fake-omp.log");
	const sessionDir = argv[argv.indexOf("--session-dir") + 1] ?? process.cwd();
	const sessionFile = join(sessionDir, `fake-${process.pid}.jsonl`);
	writeFileSync(sessionFile, "");
	if (process.env.FAKE_OMP_STDERR !== undefined) process.stderr.write(`${process.env.FAKE_OMP_STDERR}\n`);
	const write = (frame: unknown): void => {
		process.stdout.write(`${JSON.stringify(frame)}\n`);
	};
	const toolResults = new Map<string, () => void>();
	const wtCommands: string[] = [];
	let currentCwd = realpathSync(process.cwd());
	let brief: string | null = null;
	let pendingPrompt: string | null = null;
	let nextTool = 0;

	const roleOf = (text: string): FakeRole =>
		text.includes("Tally Lead Seat")
			? "lead"
			: text.includes("Review Seat")
				? "review"
				: text.includes("CI Fix Seat")
					? "ci_fix"
					: text.includes("Conflict Resolution Seat")
						? "conflict_fix"
						: text.includes("Environment Preparation Seat")
							? "env_prep"
							: text.includes("Acceptance Seat")
								? "acceptance"
								: "deliver";

	const handleBuiltinWt = (id: string, branch: string): void => {
		const wtBase = process.env.OMP_WORKTREE_DIR;
		if (wtBase === undefined || wtBase === "") {
			write({ type: "command_output", text: "Worktree creation failed: OMP_WORKTREE_DIR is not set" });
			write({ id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
			return;
		}
		try {
			mkdirSync(wtBase, { recursive: true });
			const slug = branch.replace(/[^A-Za-z0-9._-]+/g, "-");
			const targetPath = join(wtBase, `${slug}-${process.pid}`);
			git(currentCwd, "worktree", "add", "-b", branch, "--quiet", targetPath, "HEAD");
			const realWt = realpathSync(targetPath);
			process.chdir(realWt);
			currentCwd = realWt;
			wtCommands.push(branch);
			write({
				type: "command_output",
				text: `Moved to worktree ${realWt} on branch ${branch} (cloned via apfs, started from clean HEAD).`,
			});
		} catch (error) {
			write({ type: "command_output", text: `Worktree creation failed: ${error instanceof Error ? error.message : String(error)}` });
		}
		write({ id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
	};

	const runPrompt = async (id: string, text: string): Promise<void> => {
		brief ??= text;
		const role = roleOf(brief);
		const cwd = currentCwd;
		const head = git(cwd, "rev-parse", "HEAD");
		const next = plan(scenario, role, cwd, argv, brief);
		const parentEntries = (() => {
			try {
				return readdirSync(dirname(cwd)).sort();
			} catch {
				return [];
			}
		})();
		const entry: FakeLogEntry = {
			pid: process.pid,
			role,
			cwd,
			head,
			argv,
			wtCommands: [...wtCommands],
			brief,
			prompt: text,
			plan: next.kind,
			env: {
				ACME_DESIGN_DIR: process.env.ACME_DESIGN_DIR ?? null,
				ACME_LAB_DIR: process.env.ACME_LAB_DIR ?? null,
				CLAUDE_CODE_USE_FOUNDRY: process.env.CLAUDE_CODE_USE_FOUNDRY ?? null,
				PI_CONFIG_FILES: process.env.PI_CONFIG_FILES ?? null,
				TALLY_GATEWAY_URL: process.env.TALLY_GATEWAY_URL ?? null,
				TALLY_GATEWAY_TOKEN_FILE: process.env.TALLY_GATEWAY_TOKEN_FILE ?? null,
				ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL ?? null,
				OMP_AUTH_BROKER_ACCOUNT_POOL_FILE: process.env.OMP_AUTH_BROKER_ACCOUNT_POOL_FILE ?? null,
			},
			envHoldingToken: envHolding(process.env.TALLY_GATEWAY_TOKEN_FILE),
			siblings: parentEntries,
		};
		appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
		if (next.kind === "stall") {
			if (process.env.FAKE_OMP_SPAWN_GRANDCHILD_PID_FILE) {
				const child = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
				writeFileSync(process.env.FAKE_OMP_SPAWN_GRANDCHILD_PID_FILE, String(child.pid));
			}
			return;
		}
		if (next.delayMs !== undefined && next.delayMs > 0) {
			await Bun.sleep(next.delayMs);
		}
		for (const call of next.calls) {
			const toolId = `tc-${++nextTool}`;
			const answered = Promise.withResolvers<void>();
			toolResults.set(toolId, answered.resolve);
			write({ type: "host_tool_call", id: toolId, toolCallId: toolId, toolName: call.tool, arguments: call.args });
			await answered.promise;
		}
		pendingPrompt = null;
		write({ type: "prompt_result", id, agentInvoked: true, status: "completed", sessionSettled: true });
	};

	let buf = "";
	const dec = new TextDecoder();
	for await (const chunk of Bun.stdin.stream()) {
		buf += dec.decode(chunk, { stream: true });
		for (let idx = buf.indexOf("\n"); idx !== -1; idx = buf.indexOf("\n")) {
			const line = buf.slice(0, idx).trim();
			buf = buf.slice(idx + 1);
			if (line === "") continue;
			const msg = JSON.parse(line) as Record<string, unknown>;
			const id = String(msg.id ?? "");
			switch (msg.type) {
				case "set_host_tools":
					write({ id, type: "response", command: "set_host_tools", success: true });
					break;
				case "abort":
					write({ id, type: "response", command: "abort", success: true });
					if (pendingPrompt !== null) {
						write({ type: "prompt_result", id: pendingPrompt, agentInvoked: true, status: "aborted", sessionSettled: true });
						pendingPrompt = null;
					}
					break;
				case "get_state":
					write({
						id,
						type: "response",
						command: "get_state",
						success: true,
						data: { sessionId: `fake-${process.pid}`, sessionFile, model: startedModel(argv) },
					});
					break;
				case "prompt": {
					const text = String(msg.message ?? "");
					if (text.startsWith("/wt ")) {
						handleBuiltinWt(id, text.slice(4).trim());
						break;
					}
					write({ id, type: "response", command: "prompt", success: true });
					pendingPrompt = id;
					void runPrompt(id, text);
					break;
				}
				case "host_tool_result":
					toolResults.get(id)?.();
					break;
			}
		}
	}
}
