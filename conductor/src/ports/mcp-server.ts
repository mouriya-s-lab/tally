import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { SeatRole } from "../domain/types.ts";
import { dispatchSeatTool, type SeatToolHandlers, seatToolDefinitions } from "./seat-tools.ts";

export type McpRegistration = {
	readonly id: string;
	readonly url: string;
	readonly name: string;
};

export type ConductorMcpServer = {
	readonly port: number;
	register(role: SeatRole, handlers: SeatToolHandlers): McpRegistration;
	unregister(id: string): void;
	close(): Promise<void>;
};

type RegistrationEntry = {
	readonly role: SeatRole;
	readonly handlers: SeatToolHandlers;
};

const MAX_BODY_BYTES = 1_048_576;

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buf = chunk as Buffer;
		size += buf.length;
		if (size > MAX_BODY_BYTES) throw new Error("Request body too large");
		chunks.push(buf);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function writeJsonRpc(response: ServerResponse, status: number, payload: unknown): void {
	response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	response.end(JSON.stringify(payload));
}

export async function startConductorMcpServer(): Promise<ConductorMcpServer> {
	const entries = new Map<string, RegistrationEntry>();

	const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		const match = /^\/mcp\/([a-zA-Z0-9-]+)$/.exec(url.pathname);
		const entry = match === null ? undefined : entries.get(match[1] ?? "");
		if (entry === undefined) {
			writeJsonRpc(response, 404, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unknown seat MCP endpoint" } });
			return;
		}
		if (request.method === "GET") {
			writeJsonRpc(response, 200, { status: "ok" });
			return;
		}
		if (request.method !== "POST") {
			writeJsonRpc(response, 405, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "POST required" } });
			return;
		}
		let raw: unknown;
		try {
			raw = await readJsonBody(request);
		} catch (error) {
			writeJsonRpc(response, 400, {
				jsonrpc: "2.0",
				id: null,
				error: { code: -32700, message: error instanceof Error ? error.message : String(error) },
			});
			return;
		}
		if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
			writeJsonRpc(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid JSON-RPC request" } });
			return;
		}
		const msg = raw as Record<string, unknown>;
		const id = msg.id ?? null;
		const method = typeof msg.method === "string" ? msg.method : "";
		if (method === "notifications/initialized") {
			response.writeHead(204);
			response.end();
			return;
		}
		if (method === "initialize") {
			writeJsonRpc(response, 200, {
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: "2024-11-05",
					capabilities: { tools: {} },
					serverInfo: { name: "tally-conductor", version: "1.0.0" },
				},
			});
			return;
		}
		if (method === "tools/list") {
			const tools = seatToolDefinitions(entry.role).map((t) => ({
				name: t.name,
				description: t.description,
				inputSchema: t.parameters,
			}));
			writeJsonRpc(response, 200, { jsonrpc: "2.0", id, result: { tools } });
			return;
		}
		if (method === "tools/call") {
			const params = typeof msg.params === "object" && msg.params !== null ? (msg.params as Record<string, unknown>) : {};
			const toolName = typeof params.name === "string" ? params.name : "";
			const toolArgs =
				typeof params.arguments === "object" && params.arguments !== null && !Array.isArray(params.arguments)
					? (params.arguments as Record<string, unknown>)
					: {};
			const result = await dispatchSeatTool(toolName, toolArgs, entry.role, entry.handlers);
			writeJsonRpc(response, 200, {
				jsonrpc: "2.0",
				id,
				result: {
					content: [{ type: "text", text: result.ok ? result.value : result.error }],
					isError: !result.ok,
				},
			});
			return;
		}
		writeJsonRpc(response, 200, {
			jsonrpc: "2.0",
			id,
			error: { code: -32601, message: `Unsupported method: ${method}` },
		});
	};

	const server = createServer((req, res) => {
		handle(req, res).catch((error) => {
			if (!res.headersSent) {
				writeJsonRpc(res, 500, {
					jsonrpc: "2.0",
					id: null,
					error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
				});
			}
		});
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", () => {
		server.off("error", listening.reject);
		listening.resolve();
	});
	await listening.promise;
	const port = (server.address() as AddressInfo).port;

	return {
		port,
		register(role, handlers) {
			const id = randomUUID();
			entries.set(id, { role, handlers });
			return { id, name: "tally", url: `http://127.0.0.1:${port}/mcp/${id}` };
		},
		unregister(id) {
			entries.delete(id);
		},
		close() {
			const closed = Promise.withResolvers<void>();
			server.closeAllConnections();
			server.close((error) => (error ? closed.reject(error) : closed.resolve()));
			return closed.promise;
		},
	};
}
