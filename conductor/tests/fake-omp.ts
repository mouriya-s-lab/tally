#!/usr/bin/env bun
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeCall = { readonly tool: string; readonly args: Readonly<Record<string, unknown>> };
export type FakePlan = { readonly kind: "calls"; readonly calls: readonly FakeCall[] } | { readonly kind: "stall" };
export type FakeContext = {
	readonly role: "deliver" | "review" | "integration";
	readonly cwd: string;
	readonly prompt: string;
	readonly brief: string;
	readonly argv: readonly string[];
	readonly pid: number;
};
export type FakeBehavior = { onPrompt(ctx: FakeContext): Promise<FakePlan> };

if (import.meta.main) {
	const behavior: FakeBehavior = await import(process.env.FAKE_OMP_BEHAVIOR ?? "");
	const logPath = process.env.FAKE_OMP_LOG ?? "";
	const argv = process.argv.slice(2);
	const sessionDir = argv[argv.indexOf("--session-dir") + 1] ?? process.cwd();
	const sessionFile = join(sessionDir, `fake-${process.pid}.jsonl`);
	writeFileSync(sessionFile, "");
	const write = (frame: unknown): void => {
		process.stdout.write(`${JSON.stringify(frame)}\n`);
	};
	const toolResults = new Map<string, (frame: Record<string, unknown>) => void>();
	let brief: string | null = null;
	let pendingPrompt: string | null = null;
	let nextTool = 0;

	const roleOf = (text: string): FakeContext["role"] =>
		text.includes("Review Seat") ? "review" : text.includes("Integration Acceptance Seat") ? "integration" : "deliver";

	const runPrompt = async (id: string, text: string): Promise<void> => {
		brief ??= text;
		const ctx: FakeContext = { role: roleOf(brief), cwd: process.cwd(), prompt: text, brief, argv, pid: process.pid };
		const plan = await behavior.onPrompt(ctx);
		appendFileSync(logPath, `${JSON.stringify({ ...ctx, plan: plan.kind })}\n`);
		if (plan.kind === "stall") return;
		for (const call of plan.calls) {
			const toolId = `tc-${++nextTool}`;
			const { promise: answered, resolve } = Promise.withResolvers<Record<string, unknown>>();
			toolResults.set(toolId, resolve);
			write({ type: "host_tool_call", id: toolId, toolCallId: toolId, toolName: call.tool, arguments: call.args });
			await answered;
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
				case "abort":
					write({ id, type: "response", command: msg.type, success: true });
					if (msg.type === "abort" && pendingPrompt !== null) {
						write({ type: "prompt_result", id: pendingPrompt, agentInvoked: true, status: "aborted", sessionSettled: true });
						pendingPrompt = null;
					}
					break;
				case "get_state":
					write({ id, type: "response", command: "get_state", success: true, data: { sessionId: `fake-${process.pid}`, sessionFile } });
					break;
				case "prompt":
					write({ id, type: "response", command: "prompt", success: true });
					pendingPrompt = id;
					void runPrompt(id, String(msg.message ?? ""));
					break;
				case "host_tool_result":
					toolResults.get(id)?.(msg);
					break;
			}
		}
	}
}
