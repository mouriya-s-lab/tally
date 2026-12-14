import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startConductorMcpServer } from "../src/ports/mcp-server.ts";
import { buildOarSessionOptions } from "../src/ports/oar-host.ts";
import { buildOmpRpcArgv, openOmpRpcSession } from "../src/ports/omp-rpc-host.ts";
import type { SeatToolHandlers } from "../src/ports/seat-tools.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "tally-conductor-harness-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

function makeHandlers(calls: string[]): SeatToolHandlers {
	return {
		async seat() {
			calls.push("seat");
			return { ok: true, value: JSON.stringify({ targetKey: "acme/app#7", role: "deliver" }) };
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
	test("buildOmpRpcArgv keeps profile vanilla with zero extension/skill/rule/tool overrides", () => {
		const argv = buildOmpRpcArgv({
			harness: { kind: "omp", profile: "tally" },
			sessionDir: "/tmp/sessions",
		});
		expect(argv).toEqual([
			"omp",
			"--profile",
			"tally",
			"--mode",
			"rpc",
			"--no-ui",
			"--no-title",
			"--approval-mode",
			"yolo",
			"--session-dir",
			"/tmp/sessions",
		]);
		expect(argv).not.toContain("--no-extensions");
		expect(argv).not.toContain("--no-skills");
		expect(argv).not.toContain("--no-rules");
		expect(argv).not.toContain("--extension");
		expect(argv).not.toContain("-e");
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

	test("openOmpRpcSession negotiates set_host_tools, executes host_tool_call, and cancels interactive UI requests", async () => {
		const fakeOmp = join(tempRoot, "fake-omp");
		writeFileSync(
			fakeOmp,
			`#!/usr/bin/env bun
const write = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
write({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1, 2], maxFrameBytes: 1048576, maxReassembledFrameBytes: 1048576 });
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
			write({ id: msg.id, type: "response", command: "set_host_tools", success: true, data: { toolNames: msg.tools.map((t: { name: string }) => t.name) } });
		} else if (msg.type === "get_state") {
			write({ id: msg.id, type: "response", command: "get_state", success: true, data: { sessionId: "sess-1", sessionFile: "/tmp/s.jsonl" } });
		} else if (msg.type === "prompt") {
			write({ id: msg.id, type: "response", command: "prompt", success: true });
			write({ type: "extension_ui_request", id: "ui-1", method: "confirm", title: "Confirm", message: "?" });
			write({ type: "host_tool_call", id: "tc-1", toolCallId: "c1", toolName: "tally_seat", arguments: {} });
			write({ type: "host_tool_call", id: "tc-2", toolCallId: "c2", toolName: "tally_submit", arguments: { summary: "done!" } });
			globalThis.__promptId = msg.id;
		} else if (msg.type === "host_tool_result" && msg.id === "tc-2") {
			write({ type: "prompt_result", id: globalThis.__promptId, agentInvoked: true, status: "completed", sessionSettled: true });
		}
	}
}
`,
		);
		chmodSync(fakeOmp, 0o755);

		const calls: string[] = [];
		const opened = await openOmpRpcSession({
			harness: { kind: "omp", profile: "tally" },
			role: "deliver",
			cwd: tempRoot,
			sessionDir: join(tempRoot, "sessions"),
			handlers: makeHandlers(calls),
			ompBin: fakeOmp,
		});
		expect(opened.ok).toBe(true);
		if (!opened.ok) return;
		expect(opened.value.sessionId()).toBe("sess-1");
		const outcome = await opened.value.prompt("Implement issue");
		expect(outcome).toEqual({ kind: "completed" });
		expect(calls).toEqual(["seat", "submit:done!"]);
		await opened.value.dispose();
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
