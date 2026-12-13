import { z } from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { applyActiveTools } from "../../omomp-shared/active-tools.ts";
import { omompTool } from "../../omomp-shared/tool-entry.ts";
import type { Result } from "../domain/model.ts";
import { type DispatchMcpToolName, type McpToolInfo, mcpToolCatalog } from "../ports/mcp-server.ts";

const BRIDGE = Symbol.for("omp-dispatch.mcp-bridge.v1");
const listSchema = z.object({ result: z.object({ tools: z.array(z.object({ name: z.string() })) }) });
const callSchema = z.object({
	result: z.object({ content: z.array(z.object({ type: z.string(), text: z.string().optional() })), isError: z.boolean().optional() }),
});
const errorSchema = z.object({ error: z.object({ message: z.string() }) });
const argsSchema = z.record(z.string(), z.unknown());

export type McpClient = {
	list(): Promise<Result<readonly string[], string>>;
	call(name: string, args: Readonly<Record<string, unknown>>): Promise<Result<string, string>>;
};

export function mcpClient(url: string): McpClient {
	let id = 0;
	const rpc = async (method: string, params: Readonly<Record<string, unknown>>): Promise<Result<unknown, string>> => {
		try {
			const response = await fetch(url, {
				method: "POST",
				headers: { "content-type": "application/json", accept: "application/json" },
				body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
			});
			const body: unknown = await response.json();
			const failed = errorSchema.safeParse(body);
			if (failed.success) return { ok: false, error: failed.data.error.message };
			return response.ok ? { ok: true, value: body } : { ok: false, error: `Dispatch MCP answered HTTP ${response.status}` };
		} catch (error) {
			return { ok: false, error: `Dispatch MCP is unreachable: ${error instanceof Error ? error.message : String(error)}` };
		}
	};
	return {
		async list() {
			const answered = await rpc("tools/list", {});
			if (!answered.ok) return answered;
			const parsed = listSchema.safeParse(answered.value);
			return parsed.success
				? { ok: true, value: parsed.data.result.tools.map((tool) => tool.name) }
				: { ok: false, error: "Dispatch MCP returned a malformed tool list" };
		},
		async call(name, args) {
			const answered = await rpc("tools/call", { name, arguments: args });
			if (!answered.ok) return answered;
			const parsed = callSchema.safeParse(answered.value);
			if (!parsed.success) return { ok: false, error: "Dispatch MCP returned a malformed tool result" };
			const text = parsed.data.result.content.map((item) => item.text ?? "").join("\n");
			return parsed.data.result.isError ? { ok: false, error: text } : { ok: true, value: text };
		},
	};
}

export function bridgeCatalog(): readonly McpToolInfo[] {
	const seen = new Map<DispatchMcpToolName, McpToolInfo>();
	for (const kind of ["hub", "work", "judge"] as const)
		for (const tool of mcpToolCatalog(kind)) if (!seen.has(tool.name)) seen.set(tool.name, tool);
	return [...seen.values()];
}

export function registerMcpBridge(pi: ExtensionAPI, url: string): void {
	const slots = globalThis as typeof globalThis & { [BRIDGE]?: string };
	if (slots[BRIDGE] === url) return;
	slots[BRIDGE] = url;
	const client = mcpClient(url);
	for (const tool of bridgeCatalog())
		pi.registerTool(
			omompTool({
				name: tool.name,
				label: tool.name,
				description: tool.description,
				loadMode: "essential",
				parameters: tool.schema,
				defaultInactive: true,
				async execute(_id, params) {
					const args = argsSchema.safeParse(params);
					const called = args.success
						? await client.call(tool.name, args.data)
						: { ok: false as const, error: "Tool arguments must be an object" };
					const text = called.ok ? called.value : called.error;
					return { content: [{ type: "text", text }], details: called, isError: !called.ok };
				},
			}),
		);
	pi.on("session_start", async (_event, ctx) => {
		const listed = await client.list();
		if (!listed.ok) {
			ctx.ui.notify(`Dispatch MCP bridge: ${listed.error}`, "error");
			return;
		}
		await applyActiveTools(pi, [...pi.getActiveTools(), ...listed.value]);
	});
}
