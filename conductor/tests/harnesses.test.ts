import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ActiveSeat, SeatRole } from "../src/domain/types.ts";
import { startConductorMcpServer } from "../src/ports/mcp-server.ts";
import { buildOarSessionOptions } from "../src/ports/oar-host.ts";
import { buildOmpRpcArgv, openOmpRpcSession, parseOmpWorktreeOutput } from "../src/ports/omp-rpc-host.ts";
import { createSeatHost, type SeatOutcome } from "../src/ports/seat-host.ts";
import type { SeatToolHandlers } from "../src/ports/seat-tools.ts";
import { createWorktreeManager } from "../src/ports/worktrees.ts";

const tempRoot = realpathSync(mkdtempSync("/tmp/tally-conductor-harness-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const gitIdentity = {
	GIT_AUTHOR_NAME: "seat",
	GIT_AUTHOR_EMAIL: "seat@example.com",
	GIT_COMMITTER_NAME: "seat",
	GIT_COMMITTER_EMAIL: "seat@example.com",
};

function gitSync(cwd: string, ...args: string[]): string {
	const res = Bun.spawnSync(["git", "-C", cwd, ...args], { env: { ...process.env, ...gitIdentity } });
	if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr.toString()}`);
	return res.stdout.toString().trim();
}

function makeHandlers(calls: string[]): SeatToolHandlers {
	return {
		async seat() {
			calls.push("seat");
			return { ok: true, value: JSON.stringify({ targetKey: "acme/app#7", role: "deliver" }) };
		},
		async openPr(input) {
			calls.push(`openPr:${input.title}`);
			return { ok: true, value: JSON.stringify({ prKey: "acme/app#12", url: "https://github.com/acme/app/pull/12" }) };
		},
		async fileIssue(input) {
			calls.push(`fileIssue:${input.title}`);
			return { ok: true, value: JSON.stringify({ issueKey: "acme/app#99", url: "https://github.com/acme/app/issues/99" }) };
		},
		async submit(input) {
			calls.push(`submit:${input.summary}`);
			return { ok: true, value: JSON.stringify({ ok: true }) };
		},
		async verdict(input) {
			calls.push(`verdict:${input.verdict.kind}`);
			return { ok: true, value: JSON.stringify({ ok: true }) };
		},
		async recordEvidence() {
			calls.push("recordEvidence");
			return { ok: true, value: "ok" };
		},
		async escalate(input) {
			calls.push(`escalate:${input.reason}`);
			return { ok: true, value: JSON.stringify({ ok: true }) };
		},
	};
}

describe("dual harness adapters (omp-rpc & oar:antigravity)", () => {
	test("omp seats never override the profile's extensions, skills, rules or tools", () => {
		const variants = [
			buildOmpRpcArgv({ harness: { kind: "omp", profile: "tally" }, sessionDir: "/tmp/sessions" }),
			buildOmpRpcArgv({
				harness: { kind: "omp", profile: "tally", model: "m", effort: "high" },
				sessionDir: "/tmp/sessions",
				resume: "/tmp/s.jsonl",
			}),
		];
		for (const argv of variants) {
			for (const flag of [
				"--no-extensions",
				"--no-skills",
				"--no-rules",
				"--no-tools",
				"--extension",
				"-e",
				"--skills",
				"--rules",
				"--tools",
			]) {
				expect(argv).not.toContain(flag);
			}
		}
	});

	test("parseOmpWorktreeOutput parses both linked git worktrees and ovnfs checkouts, including paths with spaces", () => {
		expect(
			parseOmpWorktreeOutput(
				[
					"Warning: hook note",
					"Moved to worktree /tmp/my worktrees/tally-acme-7-a1b2c3d on branch tally/acme-app-7 (cloned via apfs, started from clean HEAD).",
				],
				"tally/acme-app-7",
			),
		).toEqual({
			path: "/tmp/my worktrees/tally-acme-7-a1b2c3d",
			branch: "tally/acme-app-7",
			backend: { kind: "git" },
		});

		expect(
			parseOmpWorktreeOutput(
				[
					"Moved to ovnfs checkout tally-wt-seat-1-a1b2c3d at /tmp/ovnfs mounts/seat 1 on branch tally-wt/seat-1 (started from clean HEAD; `ovnfs land tally-wt-seat-1-a1b2c3d` lands its commits).",
				],
				"tally-wt/seat-1",
			),
		).toEqual({
			path: "/tmp/ovnfs mounts/seat 1",
			branch: "tally-wt/seat-1",
			backend: { kind: "ovnfs", checkout: "tally-wt-seat-1-a1b2c3d" },
		});

		expect(parseOmpWorktreeOutput(["Worktree creation failed: Branch already exists"], "tally/acme-app-7")).toBeNull();
	});

	test("buildOarSessionOptions passes only cwd and credential-free loopback MCP URL", () => {
		const opts = buildOarSessionOptions("/tmp/worktree", { id: "abc", name: "tally", url: "http://127.0.0.1:41234/mcp/abc" }, null);
		expect(opts).toEqual({
			cwd: "/tmp/worktree",
			mcpServers: [{ name: "tally", type: "http", url: "http://127.0.0.1:41234/mcp/abc" }],
		});
		expect("model" in opts).toBe(false);
		expect("effort" in opts).toBe(false);
		expect("systemPrompt" in opts).toBe(false);
	});

	test("openOmpRpcSession enters built-in /wt before get_state, executes host_tool_call, and skips /wt on resumed sessions", async () => {
		const fakeOmp = join(tempRoot, "fake-omp");
		writeFileSync(
			fakeOmp,
			`#!/usr/bin/env bun
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
let wtSeen = 0;
let sessionFile = "/tmp/initial.jsonl";
const dec = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
	buf += dec.decode(chunk, { stream: true });
	for (;;) {
		const idx = buf.indexOf("\\n");
		if (idx === -1) break;
		const line = buf.slice(0, idx).trim();
		buf = buf.slice(idx + 1);
		if (!line) continue;
		const msg = JSON.parse(line);
		if (msg.type === "set_host_tools") {
			write({ id: msg.id, type: "response", command: "set_host_tools", success: true, data: { toolNames: msg.tools.map((t: { name: string }) => t.name) } });
		} else if (msg.type === "get_state") {
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-1", sessionFile } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			wtSeen += 1;
			const branch = msg.message.slice(4).trim();
			if (branch === "fail-branch") {
				write({ type: "command_output", text: "Worktree creation failed: simulated refusal" });
			} else {
				const wtPath = (process.env.OMP_WORKTREE_DIR ?? "/tmp") + "/" + branch.replace(/[^A-Za-z0-9._-]+/g, "-");
				sessionFile = "/tmp/relocated-" + wtSeen + ".jsonl";
				write({ type: "command_output", text: "Moved to worktree " + wtPath + " on branch " + branch + " (cloned via apfs, started from clean HEAD)." });
			}
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			write({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Confirm", message: "?" });
			write({ type: "host_tool_call", id: "tc-1", toolCallId: "c1", toolName: "tally_seat", arguments: {} });
			write({ type: "host_tool_call", id: "tc-2", toolCallId: "c2", toolName: "tally_submit", arguments: { summary: "done:" + wtSeen } });
			globalThis.__promptId = msg.id;
		} else if (msg.type === "host_tool_result" && msg.id === "tc-2") {
			write({ type: "prompt_result", id: globalThis.__promptId, agentInvoked: true, status: "completed", sessionSettled: true });
		}
	}
}
`,
		);
		chmodSync(fakeOmp, 0o755);

		const wtDir = join(tempRoot, "wt-dir");
		const calls: string[] = [];
		const opened = await openOmpRpcSession({
			harness: { kind: "omp", profile: "tally" },
			role: "deliver",
			cwd: tempRoot,
			sessionDir: join(tempRoot, "sessions"),
			handlers: makeHandlers(calls),
			worktree: { kind: "enter_wt", branch: "tally/acme-app-7", worktreeDir: wtDir },
			ompBin: fakeOmp,
		});
		expect(opened.ok).toBe(true);
		if (!opened.ok) return;
		expect(opened.value.sessionId()).toBe("sess-1");
		expect(opened.value.sessionFile()).toBe("/tmp/relocated-1.jsonl");
		expect(opened.value.worktree()).toEqual({
			path: `${wtDir}/tally-acme-app-7`,
			branch: "tally/acme-app-7",
			backend: { kind: "git" },
		});
		const outcome = await opened.value.prompt("Implement issue");
		expect(outcome).toEqual({ kind: "completed" });
		expect(calls).toEqual(["seat", "submit:done:1"]);
		await opened.value.dispose();

		const failed = await openOmpRpcSession({
			harness: { kind: "omp", profile: "tally" },
			role: "review",
			cwd: tempRoot,
			sessionDir: join(tempRoot, "sessions"),
			handlers: makeHandlers([]),
			worktree: { kind: "enter_wt", branch: "fail-branch", worktreeDir: wtDir },
			ompBin: fakeOmp,
		});
		expect(failed.ok).toBe(false);
		if (!failed.ok) expect(failed.error).toContain("simulated refusal");

		const resumedCalls: string[] = [];
		const resumed = await openOmpRpcSession({
			harness: { kind: "omp", profile: "tally" },
			role: "deliver",
			cwd: tempRoot,
			sessionDir: join(tempRoot, "sessions"),
			handlers: makeHandlers(resumedCalls),
			worktree: { kind: "resumed", worktreeDir: wtDir, resume: "/tmp/relocated-1.jsonl" },
			ompBin: fakeOmp,
		});
		expect(resumed.ok).toBe(true);
		if (!resumed.ok) return;
		expect(resumed.value.worktree()).toBeNull();
		const resumedOutcome = await resumed.value.prompt("Continue");
		expect(resumedOutcome).toEqual({ kind: "completed" });
		expect(resumedCalls).toEqual(["seat", "submit:done:0"]);
		await resumed.value.dispose();
	});

	test("loopback MCP server serves tools/list without tally_ask across all 5 roles and executes tally_verdict", async () => {
		const server = await startConductorMcpServer();
		try {
			const roles: readonly SeatRole[] = ["deliver", "review", "ci_fix", "conflict_fix", "acceptance"];
			for (const role of roles) {
				const reg = server.register(role, makeHandlers([]));
				const listRes = await fetch(reg.url, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
				});
				const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
				const names = listJson.result.tools.map((t) => t.name);
				expect(names).not.toContain("tally_ask");
				expect(names).toContain("tally_escalate");
				const askRes = await fetch(reg.url, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 2,
						method: "tools/call",
						params: { name: "tally_ask", arguments: { question: "hello?" } },
					}),
				});
				const askJson = (await askRes.json()) as { result: { isError: boolean } };
				expect(askJson.result.isError).toBe(true);
				server.unregister(reg.id);
			}

			const calls: string[] = [];
			const reg = server.register("review", makeHandlers(calls));
			const listRes = await fetch(reg.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
			});
			const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
			expect(listJson.result.tools.map((t) => t.name)).toEqual(["tally_seat", "tally_verdict", "tally_escalate"]);

			const callRes = await fetch(reg.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "tally_verdict", arguments: { result: "PASS", body: "Looks solid" } },
				}),
			});
			const callJson = (await callRes.json()) as { result: { isError: boolean } };
			expect(callJson.result.isError).toBe(false);
			expect(calls).toEqual(["verdict:pass"]);
		} finally {
			await server.close();
		}
	});
});

type LifecycleEvent = {
	readonly pid: number;
	readonly resumed: boolean;
	readonly kind: string;
	readonly atMs: number;
	readonly detail?: unknown;
};

function createLifecycleFixture(name: string) {
	const dir = join(tempRoot, `lifecycle-${name}`);
	const remote = join(dir, "origin.git");
	const seed = join(dir, "seed");
	const reposDir = join(dir, "repos");
	const primaryRepo = join(reposDir, "acme__app");
	const dataDir = join(dir, "data");
	const eventLog = join(dir, "events.jsonl");
	mkdirSync(remote, { recursive: true });
	mkdirSync(seed, { recursive: true });
	mkdirSync(reposDir, { recursive: true });
	gitSync(remote, "init", "--quiet", "--bare", "-b", "main");
	gitSync(seed, "init", "--quiet", "-b", "main");
	writeFileSync(join(seed, "README.md"), "app\n");
	gitSync(seed, "add", "-A");
	gitSync(seed, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "init");
	gitSync(seed, "remote", "add", "origin", remote);
	gitSync(seed, "push", "--quiet", "origin", "main");
	gitSync(dir, "clone", "--quiet", remote, primaryRepo);

	const scriptPath = join(dir, "lifecycle-omp.ts");
	writeFileSync(
		scriptPath,
		`#!/usr/bin/env bun
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const argv = process.argv.slice(2);
const resumed = argv.includes("--resume");
const mode = process.env.LIFECYCLE_MODE ?? "submit_trailing";
const eventLog = process.env.LIFECYCLE_LOG ?? "";
const sessionDir = argv[argv.indexOf("--session-dir") + 1] ?? process.cwd();
const sessionFile = join(sessionDir, "sess-" + process.pid + ".jsonl");
writeFileSync(sessionFile, "");
const startedAt = Date.now();
const record = (kind: string, detail?: unknown): void => {
	if (!eventLog) return;
	appendFileSync(eventLog, JSON.stringify({ pid: process.pid, resumed, kind, atMs: Date.now() - startedAt, detail }) + "\\n");
};
const write = (frame: unknown): void => {
	process.stdout.write(JSON.stringify(frame) + "\\n");
};
let currentCwd = realpathSync(process.cwd());
let pendingPrompt: string | null = null;
let aborted = false;
let trailingTimer: ReturnType<typeof setTimeout> | null = null;
const toolWaiters = new Map<string, (frame: Record<string, unknown>) => void>();

const callHostTool = async (id: string, toolName: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
	const waiter = Promise.withResolvers<Record<string, unknown>>();
	toolWaiters.set(id, waiter.resolve);
	write({ type: "host_tool_call", id, toolCallId: id, toolName, arguments: args });
	return waiter.promise;
};

const waitForTrailingOrAbort = (promptId: string, delayMs: number): void => {
	trailingTimer = setTimeout(() => {
		trailingTimer = null;
		if (aborted || pendingPrompt !== promptId) return;
		record("trailing_completed");
		pendingPrompt = null;
		write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
	}, delayMs);
};

const runPrompt = async (promptId: string): Promise<void> => {
	record("prompt_start", { mode });
	if (mode === "active_tool_ok") {
		write({ type: "tool_execution_start", toolCallId: "wait-1", toolName: "wait" });
		await Bun.sleep(Number(process.env.LIFECYCLE_TOOL_MS ?? "500"));
		if (aborted) return;
		write({ type: "tool_execution_end", toolCallId: "wait-1", toolName: "wait" });
		await callHostTool("tc-1", "tally_submit", { summary: "after-long-tool" });
		if (aborted || pendingPrompt !== promptId) return;
		pendingPrompt = null;
		write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
		return;
	}
	if (mode === "active_tool_hung") {
		if (!resumed) {
			write({ type: "tool_execution_start", toolCallId: "hung-1", toolName: "wait" });
			return;
		}
		await callHostTool("tc-1", "tally_submit", { summary: "recovered-hung-tool" });
		if (aborted || pendingPrompt !== promptId) return;
		pendingPrompt = null;
		write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
		return;
	}
	if (mode === "silent_stall") {
		if (!resumed) return;
		await callHostTool("tc-1", "tally_submit", { summary: "recovered-idle-stall" });
		if (aborted || pendingPrompt !== promptId) return;
		pendingPrompt = null;
		write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
		return;
	}
	if (mode === "submit_trailing") {
		await callHostTool("tc-1", "tally_submit", { summary: "fast-handoff" });
		waitForTrailingOrAbort(promptId, 10_000);
		return;
	}
	if (mode === "verdict_trailing") {
		await callHostTool("tc-1", "tally_verdict", { result: "PASS", body: "Looks clean" });
		waitForTrailingOrAbort(promptId, 10_000);
		return;
	}
	if (mode === "verdict_retry_then_trailing") {
		const first = await callHostTool("tc-1", "tally_verdict", { result: "PASS", body: "First attempt" });
		record("first_verdict_result", { isError: first.isError === true });
		await Bun.sleep(150);
		if (aborted) return;
		record("no_abort_after_failed_verdict");
		await callHostTool("tc-2", "tally_verdict", { result: "PASS", body: "Second attempt" });
		waitForTrailingOrAbort(promptId, 10_000);
		return;
	}
	if (mode === "escalate_trailing") {
		await callHostTool("tc-1", "tally_escalate", { reason: "contract conflict" });
		waitForTrailingOrAbort(promptId, 10_000);
	}
};

let buf = "";
const dec = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
	buf += dec.decode(chunk, { stream: true });
	for (let idx = buf.indexOf("\\n"); idx !== -1; idx = buf.indexOf("\\n")) {
		const line = buf.slice(0, idx).trim();
		buf = buf.slice(idx + 1);
		if (line === "") continue;
		const msg = JSON.parse(line) as Record<string, unknown>;
		const id = String(msg.id ?? "");
		if (msg.type === "set_host_tools") {
			const names = Array.isArray(msg.tools) ? msg.tools.map((t: Record<string, unknown>) => String(t.name ?? "")) : [];
			record("set_host_tools", { names });
			write({ id, type: "response", command: "set_host_tools", success: true });
		} else if (msg.type === "get_state") {
			write({ id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-" + process.pid, sessionFile } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const branch = msg.message.slice(4).trim();
			const wtBase = process.env.OMP_WORKTREE_DIR ?? currentCwd;
			mkdirSync(wtBase, { recursive: true });
			const wtPath = join(wtBase, branch.replace(/[^A-Za-z0-9._-]+/g, "-") + "-" + process.pid);
			const res = Bun.spawnSync(["git", "-C", currentCwd, "worktree", "add", "-b", branch, "--quiet", wtPath, "HEAD"]);
			if (res.exitCode !== 0) {
				write({ type: "command_output", text: "Worktree creation failed: " + res.stderr.toString() });
			} else {
				currentCwd = realpathSync(wtPath);
				process.chdir(currentCwd);
				write({ type: "command_output", text: "Moved to worktree " + currentCwd + " on branch " + branch + " (cloned via apfs, started from clean HEAD)." });
			}
			write({ id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			write({ id, type: "response", command: "prompt", success: true });
			pendingPrompt = id;
			aborted = false;
			void runPrompt(id);
		} else if (msg.type === "host_tool_result") {
			record("host_tool_result", { id, isError: msg.isError === true });
			const resolve = toolWaiters.get(id);
			if (resolve !== undefined) {
				toolWaiters.delete(id);
				resolve(msg);
			}
		} else if (msg.type === "abort") {
			aborted = true;
			record("abort");
			if (trailingTimer !== null) {
				clearTimeout(trailingTimer);
				trailingTimer = null;
			}
			write({ id, type: "response", command: "abort", success: true });
			if (pendingPrompt !== null) {
				write({ type: "prompt_result", id: pendingPrompt, agentInvoked: true, status: "aborted", sessionSettled: true });
				pendingPrompt = null;
			}
		}
	}
}
`,
	);
	chmodSync(scriptPath, 0o755);

	const worktrees = createWorktreeManager(reposDir, { ompBin: scriptPath, ovnfsBin: null });
	const readEvents = (): readonly LifecycleEvent[] => {
		if (!existsSync(eventLog)) return [];
		return readFileSync(eventLog, "utf8")
			.split("\n")
			.filter((line) => line !== "")
			.map((line) => JSON.parse(line) as LifecycleEvent);
	};
	return { dir, dataDir, scriptPath, eventLog, worktrees, readEvents };
}

describe("seat lifecycle e2e (active tools, idle stall, immediate handoff stop, no tally_ask)", () => {
	test("active tool execution exceeding idleTimeoutMs but under toolTimeoutMs completes without stalling", async () => {
		const fx = createLifecycleFixture("active-tool-ok");
		const host = createSeatHost({
			dataDir: fx.dataDir,
			worktrees: fx.worktrees,
			idleTimeoutMs: 250,
			toolTimeoutMs: 2_000,
			ompBin: fx.scriptPath,
			abortGraceMs: 500,
		});
		try {
			const finished = Promise.withResolvers<SeatOutcome>();
			const launched = await host.launch(
				{
					agendaId: "acme__app__11",
					targetKey: "acme/app#11",
					role: "acceptance",
					revision: 1,
					harness: { kind: "omp", profile: "tally" },
					worktreeSpec: { kind: "base_readonly", repo: { owner: "acme", name: "app" }, targetBase: "main" },
					env: { LIFECYCLE_MODE: "active_tool_ok", LIFECYCLE_LOG: fx.eventLog, LIFECYCLE_TOOL_MS: "650" },
					brief: () => "Run wait tool and submit",
					seatContext: async () => "{}",
					onVerdict: async () => ({ ok: false, error: "unused" }),
					onRecordEvidence: async () => ({ ok: false, error: "unused" }),
				},
				(_seat: ActiveSeat, outcome) => finished.resolve(outcome),
			);
			expect(launched.ok).toBe(true);
			const outcome = await finished.promise;
			expect(outcome.kind).toBe("handed_off");
			if (outcome.kind === "handed_off") {
				expect(outcome.handoff).toEqual({ kind: "submit", prRef: null, summary: "after-long-tool" });
			}
			const events = fx.readEvents();
			expect(events.filter((e) => e.kind === "prompt_start")).toHaveLength(1);
			expect(events.some((e) => e.resumed)).toBe(false);
		} finally {
			await host.dispose();
		}
	}, 20_000);

	test("active tool stuck beyond toolTimeoutMs aborts as stalled and recovers on resume", async () => {
		const fx = createLifecycleFixture("active-tool-hung");
		const host = createSeatHost({
			dataDir: fx.dataDir,
			worktrees: fx.worktrees,
			idleTimeoutMs: 180,
			toolTimeoutMs: 600,
			ompBin: fx.scriptPath,
			abortGraceMs: 500,
		});
		try {
			const finished = Promise.withResolvers<SeatOutcome>();
			const launched = await host.launch(
				{
					agendaId: "acme__app__12",
					targetKey: "acme/app#12",
					role: "deliver",
					revision: 1,
					harness: { kind: "omp", profile: "tally" },
					worktreeSpec: { kind: "branch", repo: { owner: "acme", name: "app" }, targetBase: "main", branchName: "tally/acme-app-12" },
					env: { LIFECYCLE_MODE: "active_tool_hung", LIFECYCLE_LOG: fx.eventLog },
					brief: () => "Run hung tool",
					seatContext: async () => "{}",
					onVerdict: async () => ({ ok: false, error: "unused" }),
					onRecordEvidence: async () => ({ ok: false, error: "unused" }),
				},
				(_seat: ActiveSeat, outcome) => finished.resolve(outcome),
			);
			expect(launched.ok).toBe(true);
			const outcome = await finished.promise;
			expect(outcome.kind).toBe("handed_off");
			if (outcome.kind === "handed_off") {
				expect(outcome.handoff).toEqual({ kind: "submit", prRef: null, summary: "recovered-hung-tool" });
			}
			const events = fx.readEvents();
			const firstStart = events.find((e) => !e.resumed && e.kind === "prompt_start");
			const firstAbort = events.find((e) => !e.resumed && e.kind === "abort");
			expect(firstStart).toBeDefined();
			expect(firstAbort).toBeDefined();
			expect((firstAbort?.atMs ?? 0) - (firstStart?.atMs ?? 0)).toBeGreaterThanOrEqual(500);
			expect(events.some((e) => e.resumed && e.kind === "prompt_start")).toBe(true);
		} finally {
			await host.dispose();
		}
	}, 20_000);

	test("silent stall with no active tool still aborts at idleTimeoutMs and recovers", async () => {
		const fx = createLifecycleFixture("silent-stall");
		const host = createSeatHost({
			dataDir: fx.dataDir,
			worktrees: fx.worktrees,
			idleTimeoutMs: 250,
			toolTimeoutMs: 5_000,
			ompBin: fx.scriptPath,
			abortGraceMs: 500,
		});
		try {
			const finished = Promise.withResolvers<SeatOutcome>();
			const launched = await host.launch(
				{
					agendaId: "acme__app__13",
					targetKey: "acme/app#13",
					role: "deliver",
					revision: 1,
					harness: { kind: "omp", profile: "tally" },
					worktreeSpec: { kind: "branch", repo: { owner: "acme", name: "app" }, targetBase: "main", branchName: "tally/acme-app-13" },
					env: { LIFECYCLE_MODE: "silent_stall", LIFECYCLE_LOG: fx.eventLog },
					brief: () => "Go silent without active tool",
					seatContext: async () => "{}",
					onVerdict: async () => ({ ok: false, error: "unused" }),
					onRecordEvidence: async () => ({ ok: false, error: "unused" }),
				},
				(_seat: ActiveSeat, outcome) => finished.resolve(outcome),
			);
			expect(launched.ok).toBe(true);
			const outcome = await finished.promise;
			expect(outcome.kind).toBe("handed_off");
			if (outcome.kind === "handed_off") {
				expect(outcome.handoff).toEqual({ kind: "submit", prRef: null, summary: "recovered-idle-stall" });
			}
			const events = fx.readEvents();
			const firstStart = events.find((e) => !e.resumed && e.kind === "prompt_start");
			const firstAbort = events.find((e) => !e.resumed && e.kind === "abort");
			expect(firstStart).toBeDefined();
			expect(firstAbort).toBeDefined();
			const stallDelta = (firstAbort?.atMs ?? 0) - (firstStart?.atMs ?? 0);
			expect(stallDelta).toBeGreaterThanOrEqual(200);
			expect(stallDelta).toBeLessThan(2_000);
			expect(events.some((e) => e.resumed && e.kind === "prompt_start")).toBe(true);
		} finally {
			await host.dispose();
		}
	}, 20_000);

	test("terminal handoffs (submit, verdict, escalate) deliver host_tool_result then abort immediately without waiting for trailing generation", async () => {
		const cases: ReadonlyArray<{
			readonly name: string;
			readonly role: SeatRole;
			readonly mode: string;
			readonly expectOutcomeKind: SeatOutcome["kind"];
		}> = [
			{ name: "submit", role: "deliver", mode: "submit_trailing", expectOutcomeKind: "handed_off" },
			{ name: "verdict", role: "review", mode: "verdict_trailing", expectOutcomeKind: "handed_off" },
			{ name: "escalate", role: "ci_fix", mode: "escalate_trailing", expectOutcomeKind: "escalated" },
		];
		for (const item of cases) {
			const fx = createLifecycleFixture(`immediate-${item.name}`);
			const host = createSeatHost({
				dataDir: fx.dataDir,
				worktrees: fx.worktrees,
				idleTimeoutMs: 5_000,
				ompBin: fx.scriptPath,
				abortGraceMs: 500,
			});
			try {
				const startedAt = Date.now();
				const finished = Promise.withResolvers<SeatOutcome>();
				const launched = await host.launch(
					{
						agendaId: `acme__app__${item.name}`,
						targetKey: `acme/app#${item.name}`,
						role: item.role,
						revision: 1,
						harness: { kind: "omp", profile: "tally" },
						worktreeSpec: { kind: "base_readonly", repo: { owner: "acme", name: "app" }, targetBase: "main" },
						env: { LIFECYCLE_MODE: item.mode, LIFECYCLE_LOG: fx.eventLog },
						brief: () => `Run ${item.mode}`,
						seatContext: async () => "{}",
						onVerdict: async () => ({ ok: true, value: JSON.stringify({ ok: true, posted: true }) }),
						onRecordEvidence: async () => ({ ok: false, error: "unused" }),
					},
					(_seat: ActiveSeat, outcome) => finished.resolve(outcome),
				);
				expect(launched.ok).toBe(true);
				const outcome = await finished.promise;
				const elapsedMs = Date.now() - startedAt;
				expect(outcome.kind).toBe(item.expectOutcomeKind);
				expect(elapsedMs).toBeLessThan(4_000);
				const events = fx.readEvents();
				const resultIdx = events.findIndex((e) => e.kind === "host_tool_result");
				const abortIdx = events.findIndex((e) => e.kind === "abort");
				expect(resultIdx).toBeGreaterThanOrEqual(0);
				expect(abortIdx).toBeGreaterThan(resultIdx);
				expect(events.some((e) => e.kind === "trailing_completed")).toBe(false);
			} finally {
				await host.dispose();
			}
		}
	}, 30_000);

	test("rejected tally_verdict does not abort the turn until a subsequent verdict succeeds", async () => {
		const fx = createLifecycleFixture("verdict-retry");
		const host = createSeatHost({
			dataDir: fx.dataDir,
			worktrees: fx.worktrees,
			idleTimeoutMs: 5_000,
			ompBin: fx.scriptPath,
			abortGraceMs: 500,
		});
		let attempts = 0;
		try {
			const startedAt = Date.now();
			const finished = Promise.withResolvers<SeatOutcome>();
			const launched = await host.launch(
				{
					agendaId: "acme__app__14",
					targetKey: "acme/app#14",
					role: "review",
					revision: 1,
					harness: { kind: "omp", profile: "tally" },
					worktreeSpec: { kind: "base_readonly", repo: { owner: "acme", name: "app" }, targetBase: "main" },
					env: { LIFECYCLE_MODE: "verdict_retry_then_trailing", LIFECYCLE_LOG: fx.eventLog },
					brief: () => "Retry verdict",
					seatContext: async () => "{}",
					onVerdict: async () => {
						attempts += 1;
						if (attempts === 1) return { ok: false, error: "gate check rejected" };
						return { ok: true, value: JSON.stringify({ ok: true, posted: true }) };
					},
					onRecordEvidence: async () => ({ ok: false, error: "unused" }),
				},
				(_seat: ActiveSeat, outcome) => finished.resolve(outcome),
			);
			expect(launched.ok).toBe(true);
			const outcome = await finished.promise;
			expect(Date.now() - startedAt).toBeLessThan(4_000);
			expect(attempts).toBe(2);
			expect(outcome.kind).toBe("handed_off");
			const events = fx.readEvents();
			expect(events.some((e) => e.kind === "no_abort_after_failed_verdict")).toBe(true);
			expect(events.some((e) => e.kind === "trailing_completed")).toBe(false);
			const secondResultIdx = events.findIndex(
				(e) => e.kind === "host_tool_result" && (e.detail as { id?: string } | undefined)?.id === "tc-2",
			);
			const abortIdx = events.findIndex((e) => e.kind === "abort");
			expect(secondResultIdx).toBeGreaterThanOrEqual(0);
			expect(abortIdx).toBeGreaterThan(secondResultIdx);
		} finally {
			await host.dispose();
		}
	}, 20_000);

	test("openOmpRpcSession tracks telemetry.activeTools and registers set_host_tools without tally_ask across all 5 roles", async () => {
		const fx = createLifecycleFixture("roles-and-telemetry");
		const roles: readonly SeatRole[] = ["deliver", "review", "ci_fix", "conflict_fix", "acceptance"];
		for (const role of roles) {
			const opened = await openOmpRpcSession({
				harness: { kind: "omp", profile: "tally" },
				role,
				cwd: fx.dir,
				sessionDir: join(fx.dataDir, "sessions", role),
				handlers: makeHandlers([]),
				worktree: { kind: "resumed", worktreeDir: join(fx.dataDir, "wt", role) },
				env: { LIFECYCLE_MODE: "active_tool_ok", LIFECYCLE_LOG: fx.eventLog, LIFECYCLE_TOOL_MS: "250" },
				ompBin: fx.scriptPath,
			});
			expect(opened.ok).toBe(true);
			if (!opened.ok) continue;
			try {
				if (role === "acceptance") {
					expect(opened.value.telemetry().activeTools).toBe(0);
					const turn = opened.value.prompt("Run tool");
					let observedActive = false;
					for (let i = 0; i < 40; i += 1) {
						if (opened.value.telemetry().activeTools > 0) {
							observedActive = true;
							break;
						}
						await Bun.sleep(20);
					}
					expect(observedActive).toBe(true);
					expect(await turn).toEqual({ kind: "completed" });
					expect(opened.value.telemetry().activeTools).toBe(0);
				}
			} finally {
				await opened.value.dispose();
			}
		}
		const registrations = fx.readEvents().filter((e) => e.kind === "set_host_tools");
		expect(registrations).toHaveLength(5);
		for (const reg of registrations) {
			const names = (reg.detail as { names: readonly string[] }).names;
			expect(names).not.toContain("tally_ask");
			expect(names).toContain("tally_escalate");
		}
	}, 20_000);
});
