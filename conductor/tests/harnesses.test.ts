import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startConductorMcpServer } from "../src/ports/mcp-server.ts";
import { buildOarSessionOptions } from "../src/ports/oar-host.ts";
import { buildOmpRpcArgv, openOmpRpcSession, parseOmpWorktreeOutput } from "../src/ports/omp-rpc-host.ts";
import type { SeatToolHandlers } from "../src/ports/seat-tools.ts";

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
		} finally {
			await server.close();
		}
	});
});
