import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineRuntime, type Runtime, type RuntimeEventBody, type SessionOptions, type TurnOutcome } from "@botiverse/oar";
import { createSessionKernel, sealSession } from "@botiverse/oar/kernel";

export type Turn = {
	readonly input: string;
	readonly options: SessionOptions;
	readonly signal: AbortSignal;
	readonly emit: (events: readonly RuntimeEventBody[]) => void;
};
export type Fake = { readonly runtime: Runtime; readonly opened: SessionOptions[]; readonly inputs: string[] };
export type McpReply = { readonly isError: boolean; readonly text: string };

const AGY_CONFIG = [
	"settings.json",
	"trustedFolders.json",
	"projects.json",
	"antigravity-cli/settings.json",
	"antigravity-cli/keybindings.json",
	"config/config.json",
	"config/mcp_config.json",
	"config/hooks.json",
].map((file) => join(homedir(), ".gemini", file));

export function agyConfigDigest(): Readonly<Record<string, string | null>> {
	return Object.fromEntries(
		AGY_CONFIG.map((file) => [file, existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : null]),
	);
}

export function fakeRuntime(script: (turn: Turn) => Promise<TurnOutcome>, refuse?: (options: SessionOptions) => void): Fake {
	const opened: SessionOptions[] = [];
	const inputs: string[] = [];
	const runtime = defineRuntime(
		{
			id: "fake",
			installation: async () => ({ kind: "available", via: "bundled" }),
			session: async (_installation, options, context) => {
				refuse?.(options);
				opened.push(options);
				const kernel = createSessionKernel(options.resume);
				kernel.opened(context ?? { requested: "auto", placement: "in_process" });
				let active: AbortController | null = null;
				const finish = (controller: AbortController, outcome: TurnOutcome): void => {
					if (active !== controller) return;
					active = null;
					kernel.frame({ type: "fake/end", native: {}, events: [{ kind: "turn_ended", outcome }] });
				};
				return sealSession({
					id: kernel.sessionId,
					capabilities: { queue: { durable: false }, attribution: "none", images: false },
					prompt: (input, inputOptions) =>
						kernel.control({ kind: "prompt", input, ...inputOptions }, () => {
							if (active !== null) return { kind: "rejected", code: "busy", reason: "a turn is running" };
							const controller = new AbortController();
							active = controller;
							inputs.push(input);
							const emit = (events: readonly RuntimeEventBody[]): void => {
								if (active === controller) kernel.frame({ type: "fake/frame", native: {}, events });
							};
							setImmediate(() => {
								script({ input, options, signal: controller.signal, emit })
									.catch((error: unknown): TurnOutcome => ({ kind: "failed", failure: "unknown", reason: String(error) }))
									.then((outcome) => finish(controller, outcome));
							});
							return { kind: "accepted" };
						}),
					queue: (input) => kernel.control({ kind: "queue", input }, () => ({ kind: "rejected", code: "unsupported", reason: "no queue" })),
					abort: () =>
						kernel.control({ kind: "abort" }, () => {
							const controller = active;
							if (controller === null) return { kind: "rejected", code: "no_active_turn", reason: "idle" };
							controller.abort();
							finish(controller, { kind: "aborted" });
							return { kind: "accepted" };
						}),
					rawEvents: (observer, cursor) => kernel.rawEvents(observer, cursor),
					records: () => kernel.records(),
					graph: () => kernel.graph(),
					dispose: () =>
						kernel.dispose(() => {
							const controller = active;
							if (controller !== null) {
								controller.abort();
								finish(controller, { kind: "aborted" });
							}
							kernel.processExited(0);
						}),
				});
			},
		},
		{ execution: "in_process" },
	);
	return { runtime, opened, inputs };
}

export async function mcpCall(url: string, name: string, args: Readonly<Record<string, unknown>>): Promise<McpReply> {
	const response = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: { ...args, toolSummary: `calling ${name}` } },
		}),
	});
	const body = (await response.json()) as { result: { isError: boolean; content: { text: string }[] } };
	return { isError: body.result.isError, text: body.result.content.map((part) => part.text).join("") };
}

export function mcpUrl(options: SessionOptions): string {
	const entry = options.mcpServers?.[0];
	if (entry === undefined || !("url" in entry)) throw new Error("no http MCP server attached");
	return entry.url;
}

export async function callMcp(turn: Turn, name: string, args: Readonly<Record<string, unknown>>): Promise<string> {
	const entry = turn.options.mcpServers?.[0];
	if (entry === undefined || !("url" in entry)) throw new Error("no http MCP server attached");
	const callId = `call-${name}`;
	turn.emit([{ kind: "tool_call_started", callId, tool: `mcp_${entry.name}_${name}`, server: entry.name, toolName: name }]);
	const reply = await mcpCall(entry.url, name, args);
	turn.emit([{ kind: "tool_call_ended", callId, result: reply.isError ? "failed" : "ok" }]);
	return reply.text;
}
