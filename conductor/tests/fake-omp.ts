#!/usr/bin/env bun
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type FakeRole = "deliver" | "review" | "ci_fix" | "acceptance";
export type FakeLogEntry = {
	readonly pid: number;
	readonly role: FakeRole;
	readonly cwd: string;
	readonly head: string;
	readonly argv: readonly string[];
	readonly brief: string;
	readonly prompt: string;
	readonly plan: "calls" | "stall";
};
export type FakeScenario = "submit" | "push" | "stall_once" | "acceptance_evidence";

type FakeCall = { readonly tool: string; readonly args: Readonly<Record<string, unknown>> };
type FakePlan = { readonly kind: "calls"; readonly calls: readonly FakeCall[] } | { readonly kind: "stall" };

function git(cwd: string, ...args: string[]): string {
	const r = Bun.spawnSync(["git", "-C", cwd, ...args]);
	if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
	return r.stdout.toString().trim();
}

function plan(scenario: FakeScenario, role: FakeRole, cwd: string, argv: readonly string[]): FakePlan {
	if (role === "review") return { kind: "calls", calls: [{ tool: "tally_verdict", args: { result: "PASS", body: "Looks right" } }] };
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
		case "stall_once":
			return argv.includes("--resume")
				? { kind: "calls", calls: [{ tool: "tally_submit", args: { summary: "resumed" } }] }
				: { kind: "stall" };
		case "acceptance_evidence":
			return {
				kind: "calls",
				calls: [
					{ tool: "tally_record_evidence", args: { results: [1], shows: "transit head", quotes: ["a"], command: "git rev-parse HEAD" } },
					{ tool: "tally_submit", args: { summary: "accepted" } },
				],
			};
	}
}

if (import.meta.main) {
	const scenario = (process.env.FAKE_OMP_SCENARIO ?? "submit") as FakeScenario;
	const logPath = process.env.FAKE_OMP_LOG ?? join(process.cwd(), "fake-omp.log");
	const argv = process.argv.slice(2);
	const sessionDir = argv[argv.indexOf("--session-dir") + 1] ?? process.cwd();
	const sessionFile = join(sessionDir, `fake-${process.pid}.jsonl`);
	writeFileSync(sessionFile, "");
	const write = (frame: unknown): void => {
		process.stdout.write(`${JSON.stringify(frame)}\n`);
	};
	const toolResults = new Map<string, () => void>();
	let brief: string | null = null;
	let pendingPrompt: string | null = null;
	let nextTool = 0;

	const roleOf = (text: string): FakeRole =>
		text.includes("Review Seat")
			? "review"
			: text.includes("CI Fix Seat")
				? "ci_fix"
				: text.includes("Acceptance Seat")
					? "acceptance"
					: "deliver";

	const runPrompt = async (id: string, text: string): Promise<void> => {
		brief ??= text;
		const role = roleOf(brief);
		const cwd = process.cwd();
		const head = git(cwd, "rev-parse", "HEAD");
		const next = plan(scenario, role, cwd, argv);
		const entry: FakeLogEntry = { pid: process.pid, role, cwd, head, argv, brief, prompt: text, plan: next.kind };
		appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
		if (next.kind === "stall") return;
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
					write({ id, type: "response", command: "get_state", success: true, data: { sessionId: `fake-${process.pid}`, sessionFile } });
					break;
				case "prompt":
					write({ id, type: "response", command: "prompt", success: true });
					pendingPrompt = id;
					void runPrompt(id, String(msg.message ?? ""));
					break;
				case "host_tool_result":
					toolResults.get(id)?.();
					break;
			}
		}
	}
}
