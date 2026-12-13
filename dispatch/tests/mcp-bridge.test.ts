import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import {
	type DispatchMcpServer,
	type DispatchMcpToolName,
	HUB_TOOLS,
	type HubTools,
	JUDGE_SEAT_TOOLS,
	type McpRegistration,
	type SeatTools,
	serveDispatchMcp,
	WORK_SEAT_TOOLS,
} from "../src/ports/mcp-server.ts";
import { bridgeCatalog, mcpClient, registerMcpBridge } from "../src/runtime/mcp-bridge.ts";

const BRIDGE_SYMBOL = Symbol.for("omp-dispatch.mcp-bridge.v1");

let server: DispatchMcpServer;
let hub: McpRegistration;
let work: McpRegistration;
let judge: McpRegistration;
let shouldFailStatus = false;

function resetBridgeGuard(): void {
	const slots = globalThis as typeof globalThis & { [BRIDGE_SYMBOL]?: string };
	delete slots[BRIDGE_SYMBOL];
}

function makeHubTools(): HubTools {
	return {
		status: async () => (shouldFailStatus ? { ok: false, error: "agenda offline" } : { ok: true, value: "live status" }),
		tickets: async () => ({ ok: true, value: "all tickets" }),
		read: async (ticketId) => ({ ok: true, value: `read:${ticketId}` }),
		execute: async (input) => ({ ok: true, value: `exec:${input.op}` }),
		answerAsk: async ({ askId, answer }) => ({ ok: true, value: `${askId}=${answer}` }),
	};
}

function makeSeatTools(label: string): SeatTools {
	return {
		seat: async () => ({ ok: true, value: `seat:${label}` }),
		execute: async (input) => ({ ok: true, value: `${label}:${input.op}` }),
	};
}

async function withRawServer(
	handler: (body: string) => { readonly status: number; readonly body: string },
	run: (url: string) => Promise<void>,
): Promise<void> {
	const raw = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk);
		const reply = handler(Buffer.concat(chunks).toString("utf8"));
		response.writeHead(reply.status, { "content-type": "application/json" });
		response.end(reply.body);
	});
	const listening = Promise.withResolvers<void>();
	raw.listen(0, "127.0.0.1", () => listening.resolve());
	await listening.promise;
	const url = `http://127.0.0.1:${(raw.address() as AddressInfo).port}/mcp`;
	try {
		await run(url);
	} finally {
		raw.closeAllConnections();
		const closed = Promise.withResolvers<void>();
		raw.close(() => closed.resolve());
		await closed.promise;
	}
}

beforeAll(async () => {
	server = await serveDispatchMcp();
	hub = server.register({ kind: "hub", tools: makeHubTools() });
	work = server.register({ kind: "work", seat: { ticketId: "T1", role: "owner", revision: 2 }, tools: makeSeatTools("work") });
	judge = server.register({ kind: "judge", seat: { ticketId: "T2", role: "review", revision: 4 }, tools: makeSeatTools("judge") });
});

afterEach(() => {
	shouldFailStatus = false;
	resetBridgeGuard();
});

afterAll(async () => {
	await server.close();
});

describe("mcp-bridge catalog and client", () => {
	test("bridgeCatalog deduplicates shared tools across hub, work, and judge", () => {
		const catalog = bridgeCatalog();
		const names = catalog.map((tool) => tool.name);
		const expected = new Set<DispatchMcpToolName>([...HUB_TOOLS, ...WORK_SEAT_TOOLS, ...JUDGE_SEAT_TOOLS]);
		expect(names.length).toBe(expected.size);
		expect(new Set(names)).toEqual(expected);
		expect(names.filter((name) => name === "dispatch_seat")).toHaveLength(1);
		expect(names.filter((name) => name === "dispatch_escalate")).toHaveLength(1);
	});

	test("mcpClient discovers binding tools and forwards calls and isError replies against real serveDispatchMcp", async () => {
		const hubClient = mcpClient(hub.url);
		const workClient = mcpClient(work.url);
		const judgeClient = mcpClient(judge.url);

		expect(await hubClient.list()).toEqual({ ok: true, value: [...HUB_TOOLS] });
		expect(await workClient.list()).toEqual({ ok: true, value: [...WORK_SEAT_TOOLS] });
		expect(await judgeClient.list()).toEqual({ ok: true, value: [...JUDGE_SEAT_TOOLS] });

		expect(await hubClient.call("dispatch_status", {})).toEqual({ ok: true, value: "live status" });
		expect(await hubClient.call("dispatch_read", { ticketId: "T9" })).toEqual({ ok: true, value: "read:T9" });
		expect(await workClient.call("dispatch_seat", {})).toEqual({ ok: true, value: "seat:work" });
		expect(await judgeClient.call("dispatch_seat", {})).toEqual({ ok: true, value: "seat:judge" });

		shouldFailStatus = true;
		expect(await hubClient.call("dispatch_status", {})).toEqual({ ok: false, error: "agenda offline" });

		const forbidden = await workClient.call("dispatch_verdict", { revision: 2, verdict: "approve", summary: "ok" });
		expect(forbidden).toEqual({ ok: false, error: "Unknown tool: dispatch_verdict" });
	});

	test("mcpClient surfaces HTTP 404, malformed RPC payloads, non-JSON bodies, and unreachable endpoints", async () => {
		const missing = mcpClient(`${server.origin}/mcp/${"a".repeat(43)}`);
		expect(await missing.list()).toEqual({ ok: false, error: "Dispatch MCP answered HTTP 404" });

		await withRawServer(
			() => ({ status: 200, body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { nope: true } }) }),
			async (url) => {
				const client = mcpClient(url);
				expect(await client.list()).toEqual({ ok: false, error: "Dispatch MCP returned a malformed tool list" });
				expect(await client.call("dispatch_status", {})).toEqual({ ok: false, error: "Dispatch MCP returned a malformed tool result" });
			},
		);

		await withRawServer(
			() => ({ status: 200, body: "not-json" }),
			async (url) => {
				const result = await mcpClient(url).list();
				expect(result.ok).toBe(false);
				if (!result.ok) expect(result.error).toStartWith("Dispatch MCP is unreachable: ");
			},
		);

		const ephemeral = await serveDispatchMcp();
		const deadUrl = `${ephemeral.origin}/mcp/${"b".repeat(43)}`;
		await ephemeral.close();
		const unreachable = await mcpClient(deadUrl).list();
		expect(unreachable.ok).toBe(false);
		if (!unreachable.ok) expect(unreachable.error).toStartWith("Dispatch MCP is unreachable: ");
	});
});

describe("registerMcpBridge", () => {
	function makeHarness() {
		const tools: ToolDefinition[] = [];
		const handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => Promise<void> | void>>();
		const activeSets: string[][] = [];
		const notifications: Array<{ message: string; level: string }> = [];
		const active = ["read", "bash"];
		const pi = stubExtensionApi({
			registerTool: ((tool: ToolDefinition) => {
				tools.push(tool);
			}) as ExtensionAPI["registerTool"],
			on: ((event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void) => {
				const existing = handlers.get(event) ?? [];
				existing.push(handler);
				handlers.set(event, existing);
			}) as ExtensionAPI["on"],
			getActiveTools() {
				return [...active];
			},
			getAllTools() {
				return [
					{ name: "read", sourceInfo: { source: "builtin" } },
					{ name: "bash", sourceInfo: { source: "builtin" } },
					...tools.map((tool) => ({ name: tool.name, sourceInfo: { source: "extension" } })),
				] as ReturnType<ExtensionAPI["getAllTools"]>;
			},
			async setActiveTools(names: string[]) {
				activeSets.push(names);
			},
		});
		const ctx = stubExtensionContext({
			ui: {
				notify(message: string, level = "info") {
					notifications.push({ message, level });
				},
			} as ExtensionContext["ui"],
		});
		return { pi, ctx, tools, handlers, activeSets, notifications };
	}

	test("enforces Symbol.for idempotency per URL, executes bridged tools, and activates discovered tools on session_start", async () => {
		const harness = makeHarness();
		registerMcpBridge(harness.pi, hub.url);
		registerMcpBridge(harness.pi, hub.url);

		expect(harness.tools).toHaveLength(bridgeCatalog().length);
		expect(harness.handlers.get("session_start")).toHaveLength(1);
		for (const tool of harness.tools) {
			expect(tool.defaultInactive).toBe(true);
			expect(tool.loadMode).toBe("essential");
		}

		const readTool = harness.tools.find((tool) => tool.name === "dispatch_read");
		expect(readTool).toBeDefined();
		const okReply = await readTool!.execute("c1", { ticketId: "T42" } as never, undefined, undefined, harness.ctx);
		expect(okReply).toEqual({
			content: [{ type: "text", text: "read:T42" }],
			details: { ok: true, value: "read:T42" },
			isError: false,
		});

		await expect(async () => readTool!.execute("c2", "not-an-object" as never, undefined, undefined, harness.ctx)).toThrow(
			"must be an object",
		);

		shouldFailStatus = true;
		const statusTool = harness.tools.find((tool) => tool.name === "dispatch_status");
		const failedReply = await statusTool!.execute("c3", {} as never, undefined, undefined, harness.ctx);
		expect(failedReply).toEqual({
			content: [{ type: "text", text: "agenda offline" }],
			details: { ok: false, error: "agenda offline" },
			isError: true,
		});

		for (const handler of harness.handlers.get("session_start") ?? []) await handler({}, harness.ctx);
		expect(harness.notifications).toEqual([]);
		expect(harness.activeSets).toEqual([["read", "bash", ...[...HUB_TOOLS].sort()]]);

		registerMcpBridge(harness.pi, work.url);
		expect(harness.tools).toHaveLength(bridgeCatalog().length * 2);
		expect(harness.handlers.get("session_start")).toHaveLength(2);
	});

	test("session_start notifies UI on discovery error without changing active tools", async () => {
		const harness = makeHarness();
		registerMcpBridge(harness.pi, `${server.origin}/mcp/${"c".repeat(43)}`);
		for (const handler of harness.handlers.get("session_start") ?? []) await handler({}, harness.ctx);
		expect(harness.activeSets).toEqual([]);
		expect(harness.notifications).toEqual([{ message: "Dispatch MCP bridge: Dispatch MCP answered HTTP 404", level: "error" }]);
	});
});
