import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { refKey } from "../../skills/gh-contract/src/contract/index.ts";
import { startConductorMcpServer } from "../src/ports/mcp-server.ts";
import { buildOarSessionOptions } from "../src/ports/oar-host.ts";
import { buildOmpRpcArgv, openOmpRpcSession, parseOmpWorktreeOutput } from "../src/ports/omp-rpc-host.ts";
import { createSeatHost, type SeatOutcome } from "../src/ports/seat-host.ts";
import type { SeatToolHandlers } from "../src/ports/seat-tools.ts";
import type { WorktreeManager } from "../src/ports/worktrees.ts";

const tempRoot = mkdtempSync("/tmp/tally-conductor-harness-");
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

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
		async fileUpstreamIssue(input) {
			calls.push(`fileUpstreamIssue:${input.repo.owner}/${input.repo.name}:${input.title}:[${input.resources.join(",")}]`);
			return {
				ok: true,
				value: JSON.stringify({
					issueKey: `${input.repo.owner}/${input.repo.name}#42`,
					url: `https://github.com/${input.repo.owner}/${input.repo.name}/issues/42`,
				}),
			};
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
		async ask(input) {
			calls.push(`ask:${input.question}`);
			return { ok: true, value: "resolve from repo" };
		},
		async waitUpstream(input) {
			const resPart = input.resources !== undefined ? `:[${input.resources.join(",")}]` : "";
			calls.push(`waitUpstream:${input.issues.map(refKey).join(",")}:${input.reason}${resPart}`);
			return { ok: true, value: JSON.stringify({ ok: true }) };
		},
		async acquireResource(input) {
			calls.push(`acquireResource:[${input.resources.join(",")}]:${input.reason}`);
			return { ok: true, value: JSON.stringify({ ok: true, status: "granted", resources: input.resources }) };
		},
		async escalate(input) {
			calls.push(`escalate:${input.reason}`);
			return { ok: true, value: JSON.stringify({ ok: true }) };
		},
	};
}

function makeStubWorktrees(repoRoot: string): WorktreeManager {
	mkdirSync(repoRoot, { recursive: true });
	return {
		async withPrimaryCheckout(_spec, branch, work) {
			return work({ repoRoot, head: "a".repeat(40), baseRef: "origin/main", branch });
		},
		async prepare(worktreePath, spec) {
			mkdirSync(worktreePath, { recursive: true });
			return {
				ok: true,
				value: {
					repoRoot,
					path: worktreePath,
					head: "a".repeat(40),
					baseRef: `origin/${spec.targetBase}`,
					localBranch: spec.kind === "branch" ? spec.branchName : null,
					isolation: { kind: "omp_git" },
				},
			};
		},
		async linkWorkspaceSiblings() {
			return [];
		},
		async resolveOvnfsCommand() {
			return "ovnfs";
		},
		async release() {
			return { ok: true, value: null };
		},
		async discardStale() {},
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

	test("loopback MCP server serves tools/list and executes tally_verdict for review seat", async () => {
		const server = await startConductorMcpServer();
		try {
			const calls: string[] = [];
			const reg = server.register("review", makeHandlers(calls));
			const listRes = await fetch(reg.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
			});
			const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
			expect(listJson.result.tools.map((t) => t.name)).toEqual(["tally_seat", "tally_verdict", "tally_ask", "tally_escalate"]);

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

			const deliverCalls: string[] = [];
			const deliverReg = server.register("deliver", makeHandlers(deliverCalls));
			const deliverListRes = await fetch(deliverReg.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
			});
			const deliverListJson = (await deliverListRes.json()) as { result: { tools: Array<{ name: string }> } };
			expect(deliverListJson.result.tools.map((t) => t.name)).toContain("tally_file_upstream_issue");
			expect(deliverListJson.result.tools.map((t) => t.name)).toContain("tally_acquire_resource");

			const missingResCall = await fetch(deliverReg.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 4,
					method: "tools/call",
					params: {
						name: "tally_file_upstream_issue",
						arguments: { repo: "other/lib", title: "Missing resources", body: "standalone body" },
					},
				}),
			});
			const missingResJson = (await missingResCall.json()) as { result: { isError: boolean } };
			expect(missingResJson.result.isError).toBe(true);

			const upstreamCallRes = await fetch(deliverReg.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 5,
					method: "tools/call",
					params: {
						name: "tally_file_upstream_issue",
						arguments: { repo: "other/lib", title: "Fix upstream 404", body: "standalone body", resources: ["soroic:acceptance"] },
					},
				}),
			});
			const upstreamCallJson = (await upstreamCallRes.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
			expect(upstreamCallJson.result.isError).toBe(false);
			expect(JSON.parse(upstreamCallJson.result.content[0]!.text)).toEqual({
				issueKey: "other/lib#42",
				url: "https://github.com/other/lib/issues/42",
			});

			const acquireEmptyRes = await fetch(deliverReg.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 6,
					method: "tools/call",
					params: {
						name: "tally_acquire_resource",
						arguments: { resources: [], reason: "empty" },
					},
				}),
			});
			expect(((await acquireEmptyRes.json()) as { result: { isError: boolean } }).result.isError).toBe(true);

			const acquireCallRes = await fetch(deliverReg.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 7,
					method: "tools/call",
					params: {
						name: "tally_acquire_resource",
						arguments: { resources: ["soroic:acceptance"], reason: "need live E2E" },
					},
				}),
			});
			const acquireCallJson = (await acquireCallRes.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
			expect(acquireCallJson.result.isError).toBe(false);
			expect(JSON.parse(acquireCallJson.result.content[0]!.text)).toEqual({
				ok: true,
				status: "granted",
				resources: ["soroic:acceptance"],
			});
			expect(deliverCalls).toEqual([
				"fileUpstreamIssue:other/lib:Fix upstream 404:[soroic:acceptance]",
				"acquireResource:[soroic:acceptance]:need live E2E",
			]);
		} finally {
			await server.close();
		}
	});

	test("omp-rpc dispose does not hang when a grandchild inherits stdout and stderr pipes", async () => {
		const pidFile = join(tempRoot, "grandchild.pid");
		const fakeOmp = join(tempRoot, "fake-omp-grandchild");
		writeFileSync(
			fakeOmp,
			`#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
const grandchild = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "inherit", stderr: "inherit" });
writeFileSync(${JSON.stringify(pidFile)}, String(grandchild.pid));
let buf = "";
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
			write({ id: msg.id, type: "response", command: "set_host_tools", success: true });
		} else if (msg.type === "get_state") {
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-gc", sessionFile: "/tmp/gc.jsonl" } });
		}
	}
}
`,
		);
		chmodSync(fakeOmp, 0o755);

		const opened = await openOmpRpcSession({
			harness: { kind: "omp", profile: "tally" },
			role: "deliver",
			cwd: tempRoot,
			sessionDir: join(tempRoot, "sessions-gc"),
			handlers: makeHandlers([]),
			worktree: { kind: "resumed", worktreeDir: join(tempRoot, "wt-gc"), resume: null },
			ompBin: fakeOmp,
		});
		expect(opened.ok).toBe(true);
		if (!opened.ok) return;

		let grandchildPid: number | null = null;
		try {
			grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
			expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
			const startedAt = Date.now();
			await opened.value.dispose();
			const elapsedMs = Date.now() - startedAt;
			expect(elapsedMs).toBeLessThan(2_500);
		} finally {
			if (grandchildPid !== null && Number.isInteger(grandchildPid) && grandchildPid > 0) {
				try {
					process.kill(grandchildPid, "SIGKILL");
				} catch {}
			}
		}
	});

	test("seat host verifies onWaitUpstream before committing wait_upstream handoff and aborts trailing generation", async () => {
		const fakeOmp = join(tempRoot, "fake-omp-wait-upstream");
		const tracePath = join(tempRoot, "wait-upstream-trace.json");
		writeFileSync(
			fakeOmp,
			`#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
const trace: Array<Record<string, unknown>> = [];
let buf = "";
let promptId = "";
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
			write({ id: msg.id, type: "response", command: "set_host_tools", success: true });
		} else if (msg.type === "get_state") {
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-wu", sessionFile: "/tmp/wu.jsonl" } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const branch = msg.message.slice(4).trim();
			const wtPath = (process.env.OMP_WORKTREE_DIR ?? "/tmp") + "/wt-wu";
			write({ type: "command_output", text: "Moved to worktree " + wtPath + " on branch " + branch + " (started)." });
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			write({
				type: "host_tool_call",
				id: "tc-1",
				toolCallId: "c1",
				toolName: "tally_wait_upstream",
				arguments: { issues: ["acme/app#1"], reason: "closed or in-tree" },
			});
		} else if (msg.type === "host_tool_result" && msg.id === "tc-1") {
			trace.push({ id: msg.id, isError: msg.isError });
			write({
				type: "host_tool_call",
				id: "tc-2",
				toolCallId: "c2",
				toolName: "tally_wait_upstream",
				arguments: {
					issues: ["other/lib#7", "other/lib#7", "other/api#3"],
					reason: "upstream bug open",
					resources: ["soroic:acceptance", "soroic:acceptance"],
				},
			});
		} else if (msg.type === "host_tool_result" && msg.id === "tc-2") {
			trace.push({ id: msg.id, isError: msg.isError });
			writeFileSync(${JSON.stringify(tracePath)}, JSON.stringify(trace));
		} else if (msg.type === "abort") {
			trace.push({ aborted: true });
			writeFileSync(${JSON.stringify(tracePath)}, JSON.stringify(trace));
			write({ id: msg.id, type: "response", command: "abort", success: true });
			if (promptId !== "") {
				write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true });
				promptId = "";
			}
		}
	}
}
`,
		);
		chmodSync(fakeOmp, 0o755);

		const dataDir = join(tempRoot, "seat-host-wu");
		const host = createSeatHost({
			dataDir,
			worktrees: makeStubWorktrees(join(dataDir, "repo")),
			idleTimeoutMs: 5_000,
			ompBin: fakeOmp,
			abortGraceMs: 500,
		});
		const seenCalls: Array<{ readonly issues: readonly string[]; readonly reason: string; readonly resources?: readonly string[] }> = [];
		const done = Promise.withResolvers<SeatOutcome>();
		try {
			const launched = await host.launch(
				{
					agendaId: "agenda-wu",
					targetKey: "acme/app#2",
					role: "deliver",
					revision: 1,
					harness: { kind: "omp", profile: "tally" },
					worktreeSpec: { kind: "branch", repo: { owner: "acme", name: "app" }, targetBase: "main", branchName: "tally/wu" },
					brief: () => "deliver",
					seatContext: async () => "{}",
					onVerdict: async () => ({ ok: false, error: "unused" }),
					onRecordEvidence: async () => ({ ok: false, error: "unused" }),
					onWaitUpstream: async (input) => {
						seenCalls.push({
							issues: input.issues.map(refKey),
							reason: input.reason,
							...(input.resources !== undefined ? { resources: input.resources } : {}),
						});
						if (input.issues.some((r) => refKey(r) === "acme/app#1")) {
							return { ok: false, error: "Issue acme/app#1 is inside the current tree" };
						}
						return { ok: true, value: undefined };
					},
				},
				(_seat, outcome) => done.resolve(outcome),
			);
			expect(launched.ok).toBe(true);
			const outcome = await done.promise;
			expect(outcome).toEqual({
				kind: "handed_off",
				handoff: {
					kind: "wait_upstream",
					issues: [
						{ repo: { owner: "other", name: "lib" }, number: 7 },
						{ repo: { owner: "other", name: "api" }, number: 3 },
					],
					reason: "upstream bug open",
					resources: ["soroic:acceptance"],
				},
				sessionId: "sess-wu",
			});
			expect(seenCalls).toEqual([
				{ issues: ["acme/app#1"], reason: "closed or in-tree" },
				{ issues: ["other/lib#7", "other/api#3"], reason: "upstream bug open", resources: ["soroic:acceptance"] },
			]);
			const trace = JSON.parse(readFileSync(tracePath, "utf8")) as Array<Record<string, unknown>>;
			expect(trace).toEqual([{ id: "tc-1", isError: true }, { id: "tc-2", isError: false }, { aborted: true }]);
		} finally {
			await host.dispose();
		}
	});

	test("seat host rejects tally_wait_upstream cleanly when onWaitUpstream is absent and lets seat continue", async () => {
		const fakeOmp = join(tempRoot, "fake-omp-wu-absent");
		writeFileSync(
			fakeOmp,
			`#!/usr/bin/env bun
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
let promptId = "";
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
			write({ id: msg.id, type: "response", command: "set_host_tools", success: true });
		} else if (msg.type === "get_state") {
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-wua", sessionFile: "/tmp/wua.jsonl" } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const branch = msg.message.slice(4).trim();
			const wtPath = (process.env.OMP_WORKTREE_DIR ?? "/tmp") + "/wt-wua";
			write({ type: "command_output", text: "Moved to worktree " + wtPath + " on branch " + branch + " (started)." });
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			write({
				type: "host_tool_call",
				id: "tc-1",
				toolCallId: "c1",
				toolName: "tally_wait_upstream",
				arguments: { issues: ["other/lib#7"], reason: "blocked" },
			});
		} else if (msg.type === "host_tool_result" && msg.id === "tc-1") {
			const text = msg.result?.content?.[0]?.text ?? "";
			write({
				type: "host_tool_call",
				id: "tc-2",
				toolCallId: "c2",
				toolName: "tally_submit",
				arguments: { summary: "recovered:" + String(msg.isError) + ":" + text },
			});
		} else if (msg.type === "host_tool_result" && msg.id === "tc-2") {
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
		}
	}
}
`,
		);
		chmodSync(fakeOmp, 0o755);

		const dataDir = join(tempRoot, "seat-host-wua");
		const host = createSeatHost({
			dataDir,
			worktrees: makeStubWorktrees(join(dataDir, "repo")),
			idleTimeoutMs: 5_000,
			ompBin: fakeOmp,
			abortGraceMs: 500,
		});
		const done = Promise.withResolvers<SeatOutcome>();
		try {
			const launched = await host.launch(
				{
					agendaId: "agenda-wua",
					targetKey: "acme/app#2",
					role: "deliver",
					revision: 1,
					harness: { kind: "omp", profile: "tally" },
					worktreeSpec: { kind: "branch", repo: { owner: "acme", name: "app" }, targetBase: "main", branchName: "tally/wua" },
					brief: () => "deliver",
					seatContext: async () => "{}",
					onVerdict: async () => ({ ok: false, error: "unused" }),
					onRecordEvidence: async () => ({ ok: false, error: "unused" }),
				},
				(_seat, outcome) => done.resolve(outcome),
			);
			expect(launched.ok).toBe(true);
			const outcome = await done.promise;
			expect(outcome).toEqual({
				kind: "handed_off",
				handoff: {
					kind: "submit",
					prRef: null,
					summary: "recovered:true:tally_wait_upstream is not available for this seat",
				},
				sessionId: "sess-wua",
			});
		} finally {
			await host.dispose();
		}
	});

	test("seat host bridges onFileUpstreamIssue cleanly and rejects when absent without ending the seat", async () => {
		const fakeOmp = join(tempRoot, "fake-omp-file-upstream");
		writeFileSync(
			fakeOmp,
			`#!/usr/bin/env bun
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
let promptId = "";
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
			write({ id: msg.id, type: "response", command: "set_host_tools", success: true });
		} else if (msg.type === "get_state") {
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-fu", sessionFile: "/tmp/fu.jsonl" } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const branch = msg.message.slice(4).trim();
			const wtPath = (process.env.OMP_WORKTREE_DIR ?? "/tmp") + "/wt-fu";
			write({ type: "command_output", text: "Moved to worktree " + wtPath + " on branch " + branch + " (started)." });
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			write({
				type: "host_tool_call",
				id: "tc-1",
				toolCallId: "c1",
				toolName: "tally_file_upstream_issue",
				arguments: { repo: "other/lib", title: "Fix upstream 404", body: "standalone body", resources: ["soroic:acceptance"] },
			});
		} else if (msg.type === "host_tool_result" && msg.id === "tc-1") {
			const text = msg.result?.content?.[0]?.text ?? "";
			write({
				type: "host_tool_call",
				id: "tc-2",
				toolCallId: "c2",
				toolName: "tally_submit",
				arguments: { summary: "upstream:" + String(msg.isError) + ":" + text },
			});
		} else if (msg.type === "host_tool_result" && msg.id === "tc-2") {
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
		}
	}
}
`,
		);
		chmodSync(fakeOmp, 0o755);

		const dataDir = join(tempRoot, "seat-host-fu");
		const host = createSeatHost({
			dataDir,
			worktrees: makeStubWorktrees(join(dataDir, "repo")),
			idleTimeoutMs: 5_000,
			ompBin: fakeOmp,
			abortGraceMs: 500,
		});
		const seen: Array<{ readonly repo: string; readonly title: string; readonly body: string; readonly resources: readonly string[] }> = [];
		try {
			const wiredDone = Promise.withResolvers<SeatOutcome>();
			const wiredLaunch = await host.launch(
				{
					agendaId: "agenda-fu-wired",
					targetKey: "acme/app#2",
					role: "deliver",
					revision: 1,
					harness: { kind: "omp", profile: "tally" },
					worktreeSpec: { kind: "branch", repo: { owner: "acme", name: "app" }, targetBase: "main", branchName: "tally/fu-wired" },
					brief: () => "deliver",
					seatContext: async () => "{}",
					onFileUpstreamIssue: async (input) => {
						seen.push({
							repo: `${input.repo.owner}/${input.repo.name}`,
							title: input.title,
							body: input.body,
							resources: input.resources,
						});
						return { ok: true, value: JSON.stringify({ issueKey: "other/lib#42" }) };
					},
					onVerdict: async () => ({ ok: false, error: "unused" }),
					onRecordEvidence: async () => ({ ok: false, error: "unused" }),
				},
				(_seat, outcome) => wiredDone.resolve(outcome),
			);
			expect(wiredLaunch.ok).toBe(true);
			expect(await wiredDone.promise).toEqual({
				kind: "handed_off",
				handoff: {
					kind: "submit",
					prRef: null,
					summary: 'upstream:false:{"issueKey":"other/lib#42"}',
				},
				sessionId: "sess-fu",
			});
			expect(seen).toEqual([{ repo: "other/lib", title: "Fix upstream 404", body: "standalone body", resources: ["soroic:acceptance"] }]);

			const absentDone = Promise.withResolvers<SeatOutcome>();
			const absentLaunch = await host.launch(
				{
					agendaId: "agenda-fu-absent",
					targetKey: "acme/app#2",
					role: "deliver",
					revision: 2,
					harness: { kind: "omp", profile: "tally" },
					worktreeSpec: { kind: "branch", repo: { owner: "acme", name: "app" }, targetBase: "main", branchName: "tally/fu-absent" },
					brief: () => "deliver",
					seatContext: async () => "{}",
					onVerdict: async () => ({ ok: false, error: "unused" }),
					onRecordEvidence: async () => ({ ok: false, error: "unused" }),
				},
				(_seat, outcome) => absentDone.resolve(outcome),
			);
			expect(absentLaunch.ok).toBe(true);
			expect(await absentDone.promise).toEqual({
				kind: "handed_off",
				handoff: {
					kind: "submit",
					prRef: null,
					summary: "upstream:true:tally_file_upstream_issue is not available for this seat",
				},
				sessionId: "sess-fu",
			});
		} finally {
			await host.dispose();
		}
	});

	test("seat host escalates when maxRuntimeMs wall-clock cap is exceeded even while events keep arriving", async () => {
		const fakeOmp = join(tempRoot, "fake-omp-chatter");
		writeFileSync(
			fakeOmp,
			`#!/usr/bin/env bun
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
let promptId = "";
let ticker: ReturnType<typeof setInterval> | null = null;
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
			write({ id: msg.id, type: "response", command: "set_host_tools", success: true });
		} else if (msg.type === "get_state") {
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-cap", sessionFile: "/tmp/cap.jsonl" } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const branch = msg.message.slice(4).trim();
			const wtPath = (process.env.OMP_WORKTREE_DIR ?? "/tmp") + "/wt-cap";
			write({ type: "command_output", text: "Moved to worktree " + wtPath + " on branch " + branch + " (started)." });
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			ticker = setInterval(() => {
				write({ type: "message_update", text: "still spinning" });
			}, 25);
		} else if (msg.type === "abort") {
			if (ticker !== null) {
				clearInterval(ticker);
				ticker = null;
			}
			write({ id: msg.id, type: "response", command: "abort", success: true });
			if (promptId !== "") {
				write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true });
				promptId = "";
			}
		}
	}
}
`,
		);
		chmodSync(fakeOmp, 0o755);

		const dataDir = join(tempRoot, "seat-host-cap");
		const host = createSeatHost({
			dataDir,
			worktrees: makeStubWorktrees(join(dataDir, "repo")),
			idleTimeoutMs: 10_000,
			maxRuntimeMs: 180,
			ompBin: fakeOmp,
			abortGraceMs: 500,
		});
		const done = Promise.withResolvers<SeatOutcome>();
		const startedAt = Date.now();
		try {
			const launched = await host.launch(
				{
					agendaId: "agenda-cap",
					targetKey: "acme/app#3",
					role: "deliver",
					revision: 1,
					harness: { kind: "omp", profile: "tally" },
					worktreeSpec: { kind: "branch", repo: { owner: "acme", name: "app" }, targetBase: "main", branchName: "tally/cap" },
					brief: () => "deliver",
					seatContext: async () => "{}",
					onVerdict: async () => ({ ok: false, error: "unused" }),
					onRecordEvidence: async () => ({ ok: false, error: "unused" }),
				},
				(_seat, outcome) => done.resolve(outcome),
			);
			expect(launched.ok).toBe(true);
			const outcome = await done.promise;
			const elapsedMs = Date.now() - startedAt;
			expect(elapsedMs).toBeLessThan(2_500);
			expect(outcome.kind).toBe("escalated");
			if (outcome.kind === "escalated") {
				expect(outcome.reason).toContain("Seat exceeded maximum wall-clock runtime");
				expect(outcome.sessionId).toBe("sess-cap");
			}
		} finally {
			await host.dispose();
		}
	});

	test("seat host grants toolTimeoutMs while an RPC tool is executing without tripping shorter idleTimeoutMs", async () => {
		const fakeOmp = join(tempRoot, "fake-omp-tool-timeout");
		writeFileSync(
			fakeOmp,
			`#!/usr/bin/env bun
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
let promptId = "";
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
			write({ id: msg.id, type: "response", command: "set_host_tools", success: true });
		} else if (msg.type === "get_state") {
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-tt", sessionFile: "/tmp/tt.jsonl" } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const branch = msg.message.slice(4).trim();
			const wtPath = (process.env.OMP_WORKTREE_DIR ?? "/tmp") + "/wt-tt";
			write({ type: "command_output", text: "Moved to worktree " + wtPath + " on branch " + branch + " (started)." });
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			write({ type: "tool_execution_start", toolCallId: "tool-long", toolName: "bash" });
			setTimeout(() => {
				write({ type: "tool_execution_end", toolCallId: "tool-long", toolName: "bash" });
				write({ type: "host_tool_call", id: "tc-1", toolCallId: "c1", toolName: "tally_submit", arguments: { summary: "tool-finished" } });
			}, 260);
		} else if (msg.type === "host_tool_result" && msg.id === "tc-1") {
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
		}
	}
}
`,
		);
		chmodSync(fakeOmp, 0o755);

		const dataDir = join(tempRoot, "seat-host-tt");
		const host = createSeatHost({
			dataDir,
			worktrees: makeStubWorktrees(join(dataDir, "repo")),
			idleTimeoutMs: 120,
			toolTimeoutMs: 2_000,
			ompBin: fakeOmp,
			abortGraceMs: 500,
		});
		const done = Promise.withResolvers<SeatOutcome>();
		try {
			const launched = await host.launch(
				{
					agendaId: "agenda-tt",
					targetKey: "acme/app#4",
					role: "deliver",
					revision: 1,
					harness: { kind: "omp", profile: "tally" },
					worktreeSpec: { kind: "branch", repo: { owner: "acme", name: "app" }, targetBase: "main", branchName: "tally/tt" },
					brief: () => "deliver",
					seatContext: async () => "{}",
					onVerdict: async () => ({ ok: false, error: "unused" }),
					onRecordEvidence: async () => ({ ok: false, error: "unused" }),
				},
				(_seat, outcome) => done.resolve(outcome),
			);
			expect(launched.ok).toBe(true);
			const outcome = await done.promise;
			expect(outcome).toEqual({
				kind: "handed_off",
				handoff: { kind: "submit", prRef: null, summary: "tool-finished" },
				sessionId: "sess-tt",
			});
		} finally {
			await host.dispose();
		}
	});

	test("seat host bridges tally_acquire_resource (granted, paused_for_resource, absent) and injects authoritative resource fence env", async () => {
		const fakeOmp = join(tempRoot, "fake-omp-acquire-resource");
		writeFileSync(
			fakeOmp,
			`#!/usr/bin/env bun
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buf = "";
let promptId = "";
let mode = "granted";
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
			write({ id: msg.id, type: "response", command: "set_host_tools", success: true });
		} else if (msg.type === "get_state") {
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-ar", sessionFile: "/tmp/ar.jsonl" } });
		} else if (msg.type === "prompt" && typeof msg.message === "string" && msg.message.startsWith("/wt ")) {
			const branch = msg.message.slice(4).trim();
			const wtPath = (process.env.OMP_WORKTREE_DIR ?? "/tmp") + "/wt-ar";
			write({ type: "command_output", text: "Moved to worktree " + wtPath + " on branch " + branch + " (started)." });
			write({ id: msg.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } });
		} else if (msg.type === "prompt") {
			promptId = msg.id;
			mode = String(msg.message);
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			write({
				type: "host_tool_call",
				id: "tc-1",
				toolCallId: "c1",
				toolName: "tally_acquire_resource",
				arguments: { resources: ["soroic:acceptance"], reason: "need live testbed" },
			});
		} else if (msg.type === "host_tool_result" && msg.id === "tc-1") {
			const text = msg.result?.content?.[0]?.text ?? "";
			const envSummary = JSON.stringify({
				seatId: process.env.TALLY_SEAT_ID ?? null,
				root: process.env.TALLY_AGENDA_ROOT ?? null,
				held: process.env.TALLY_HELD_RESOURCES ?? null,
			});
			if (mode !== "wait") {
				write({
					type: "host_tool_call",
					id: "tc-2",
					toolCallId: "c2",
					toolName: "tally_submit",
					arguments: { summary: "ar:" + String(msg.isError) + ":" + text + "|env:" + envSummary },
				});
			}
		} else if (msg.type === "host_tool_result" && msg.id === "tc-2") {
			write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
		} else if (msg.type === "abort") {
			write({ id: msg.id, type: "response", command: "abort", success: true });
			if (promptId !== "") {
				write({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true });
				promptId = "";
			}
		}
	}
}
`,
		);
		chmodSync(fakeOmp, 0o755);

		const dataDir = join(tempRoot, "seat-host-ar");
		const host = createSeatHost({
			dataDir,
			worktrees: makeStubWorktrees(join(dataDir, "repo")),
			idleTimeoutMs: 5_000,
			ompBin: fakeOmp,
			abortGraceMs: 500,
		});
		try {
			const grantedDone = Promise.withResolvers<SeatOutcome>();
			const grantedCalls: Array<{ readonly resources: readonly string[]; readonly reason: string }> = [];
			const grantedLaunch = await host.launch(
				{
					agendaId: "agenda-ar-granted",
					agendaRootKey: "acme/app#1",
					targetKey: "acme/app#1",
					role: "acceptance",
					revision: 1,
					harness: { kind: "omp", profile: "tally" },
					worktreeSpec: { kind: "branch", repo: { owner: "acme", name: "app" }, targetBase: "main", branchName: "tally/ar-granted" },
					env: { TALLY_HELD_RESOURCES: "spoofed", TALLY_SEAT_ID: "spoofed-seat" },
					heldResources: ["soroic:acceptance"],
					brief: () => "granted",
					seatContext: async () => "{}",
					onAcquireResource: async (input) => {
						grantedCalls.push(input);
						return { ok: true, value: { kind: "granted", message: "soroic acquired" } };
					},
					onVerdict: async () => ({ ok: false, error: "unused" }),
					onRecordEvidence: async () => ({ ok: false, error: "unused" }),
				},
				(_seat, outcome) => grantedDone.resolve(outcome),
			);
			expect(grantedLaunch.ok).toBe(true);
			const grantedOutcome = await grantedDone.promise;
			expect(grantedOutcome.kind).toBe("handed_off");
			if (grantedOutcome.kind === "handed_off" && grantedOutcome.handoff.kind === "submit") {
				const [arPart, envPart] = grantedOutcome.handoff.summary.split("|env:");
				expect(arPart).toBe(
					'ar:false:{"ok":true,"status":"granted","resources":["soroic:acceptance"],"heldResources":["soroic:acceptance"],"message":"soroic acquired"}',
				);
				const envObj = JSON.parse(envPart!) as { seatId: string; root: string; held: string };
				expect(envObj.seatId).toStartWith("seat-");
				expect(envObj.root).toBe("acme/app#1");
				expect(envObj.held).toBe("soroic");
			}
			expect(grantedCalls).toEqual([{ resources: ["soroic:acceptance"], reason: "need live testbed" }]);

			const waitDone = Promise.withResolvers<SeatOutcome>();
			const waitLaunch = await host.launch(
				{
					agendaId: "agenda-ar-wait",
					agendaRootKey: "acme/app#2",
					targetKey: "acme/app#2",
					role: "acceptance",
					revision: 1,
					harness: { kind: "omp", profile: "tally" },
					worktreeSpec: { kind: "branch", repo: { owner: "acme", name: "app" }, targetBase: "main", branchName: "tally/ar-wait" },
					brief: () => "wait",
					seatContext: async () => "{}",
					onAcquireResource: async () => ({
						ok: true,
						value: { kind: "paused_for_resource", message: "soroic held by other agenda" },
					}),
					onVerdict: async () => ({ ok: false, error: "unused" }),
					onRecordEvidence: async () => ({ ok: false, error: "unused" }),
				},
				(_seat, outcome) => waitDone.resolve(outcome),
			);
			expect(waitLaunch.ok).toBe(true);
			expect(await waitDone.promise).toEqual({
				kind: "handed_off",
				handoff: {
					kind: "acquire_resource_wait",
					resources: ["soroic:acceptance"],
					reason: "need live testbed",
				},
				sessionId: "sess-ar",
			});

			const absentDone = Promise.withResolvers<SeatOutcome>();
			const absentLaunch = await host.launch(
				{
					agendaId: "agenda-ar-absent",
					targetKey: "acme/app#3",
					role: "deliver",
					revision: 1,
					harness: { kind: "omp", profile: "tally" },
					worktreeSpec: { kind: "branch", repo: { owner: "acme", name: "app" }, targetBase: "main", branchName: "tally/ar-absent" },
					env: { TALLY_HELD_RESOURCES: "soroic" },
					brief: () => "absent",
					seatContext: async () => "{}",
					onVerdict: async () => ({ ok: false, error: "unused" }),
					onRecordEvidence: async () => ({ ok: false, error: "unused" }),
				},
				(_seat, outcome) => absentDone.resolve(outcome),
			);
			expect(absentLaunch.ok).toBe(true);
			const absentOutcome = await absentDone.promise;
			expect(absentOutcome.kind).toBe("handed_off");
			if (absentOutcome.kind === "handed_off" && absentOutcome.handoff.kind === "submit") {
				const [arPart, envPart] = absentOutcome.handoff.summary.split("|env:");
				expect(arPart).toBe("ar:true:tally_acquire_resource is not available for this seat");
				const envObj = JSON.parse(envPart!) as { seatId: string; root: string; held: string };
				expect(envObj.root).toBe("agenda-ar-absent");
				expect(envObj.held).toBe("");
			}
		} finally {
			await host.dispose();
		}
	});
});
