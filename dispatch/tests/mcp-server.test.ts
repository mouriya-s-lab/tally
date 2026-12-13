import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { PortInput, SeatBinding } from "../src/domain/model.ts";
import {
	type AskAnswer,
	type DispatchMcpServer,
	HUB_TOOLS,
	type HubTools,
	JUDGE_SEAT_TOOLS,
	type McpRegistration,
	type SeatTools,
	serveDispatchMcp,
	WORK_SEAT_TOOLS,
} from "../src/ports/mcp-server.ts";

type Call =
	| { readonly tool: "status" | "tickets" | "seat" }
	| { readonly tool: "read"; readonly ticketId: string }
	| { readonly tool: "execute"; readonly input: PortInput }
	| { readonly tool: "answerAsk"; readonly answer: AskAnswer };
type Rpc = { readonly status: number; readonly body: unknown };

const SHA = "a".repeat(40);
const workSeat: SeatBinding = { ticketId: "T1", role: "coder", revision: 3 };
const judgeSeat: SeatBinding = { ticketId: "T2", role: "review", revision: 5 };

let server: DispatchMcpServer;
let hub: McpRegistration;
let work: McpRegistration;
let judge: McpRegistration;
const hubCalls: Call[] = [];
const workCalls: Call[] = [];
const judgeCalls: Call[] = [];

function hubTools(calls: Call[]): HubTools {
	return {
		status: async () => {
			calls.push({ tool: "status" });
			return { ok: true, value: "status view" };
		},
		tickets: async () => {
			calls.push({ tool: "tickets" });
			return { ok: true, value: "tickets view" };
		},
		read: async (ticketId) => {
			calls.push({ tool: "read", ticketId });
			return { ok: true, value: `ticket ${ticketId}` };
		},
		execute: async (input) => {
			calls.push({ tool: "execute", input });
			return { ok: true, value: JSON.stringify({ ok: true, value: input.op }) };
		},
		answerAsk: async (answer) => {
			calls.push({ tool: "answerAsk", answer });
			if (answer.askId === "boom") throw new Error("ask store unavailable");
			return { ok: true, value: "answered" };
		},
	};
}

function seatTools(calls: Call[]): SeatTools {
	return {
		seat: async () => {
			calls.push({ tool: "seat" });
			return { ok: true, value: "seat view" };
		},
		execute: async (input) => {
			calls.push({ tool: "execute", input });
			return { ok: true, value: JSON.stringify({ ok: true }) };
		},
	};
}

async function post(url: string, body: unknown, headers: Readonly<Record<string, string>> = {}): Promise<Rpc> {
	const response = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
	const text = await response.text();
	return { status: response.status, body: text.length === 0 ? null : JSON.parse(text) };
}

async function rpc(url: string, method: string, params: Readonly<Record<string, unknown>> = {}): Promise<Rpc> {
	return post(url, { jsonrpc: "2.0", id: 7, method, params });
}

async function callTool(registration: McpRegistration, name: string, args: Readonly<Record<string, unknown>>): Promise<Rpc> {
	return rpc(registration.url, "tools/call", { name, arguments: args });
}

function toolResult(response: Rpc): { readonly isError: boolean; readonly text: string } {
	const body = response.body as { result: { isError: boolean; content: { type: string; text: string }[] } };
	return { isError: body.result.isError, text: body.result.content.map((part) => part.text).join("") };
}

beforeAll(async () => {
	server = await serveDispatchMcp();
	hub = server.register({ kind: "hub", tools: hubTools(hubCalls) });
	work = server.register({ kind: "work", seat: workSeat, tools: seatTools(workCalls) });
	judge = server.register({ kind: "judge", seat: judgeSeat, tools: seatTools(judgeCalls) });
});

afterAll(async () => {
	await server.close();
});

describe("MCP handshake", () => {
	test("initialize negotiates the requested protocol version and falls back to the latest one", async () => {
		const known = await rpc(hub.url, "initialize", {
			protocolVersion: "2025-03-26",
			capabilities: {},
			clientInfo: { name: "t", version: "1" },
		});
		expect(known.status).toBe(200);
		expect(known.body).toMatchObject({
			jsonrpc: "2.0",
			id: 7,
			result: { protocolVersion: "2025-03-26", capabilities: { tools: { listChanged: false } }, serverInfo: { name: "omp-dispatch" } },
		});
		const unknown = await rpc(hub.url, "initialize", { protocolVersion: "1999-01-01" });
		expect(unknown.body).toMatchObject({ result: { protocolVersion: "2025-06-18" } });
	});

	test("notifications are accepted with 202 and no body, ping answers an empty result", async () => {
		const initialized = await post(hub.url, { jsonrpc: "2.0", method: "notifications/initialized" });
		expect(initialized).toEqual({ status: 202, body: null });
		const ping = await rpc(work.url, "ping");
		expect(ping.body).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
	});

	test("malformed traffic gets JSON-RPC errors", async () => {
		expect(await post(hub.url, "{not json")).toEqual({
			status: 400,
			body: { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
		});
		expect((await post(hub.url, { jsonrpc: "1.0", id: 1, method: "ping" })).body).toMatchObject({ error: { code: -32600 } });
		expect((await rpc(hub.url, "resources/list")).body).toMatchObject({ id: 7, error: { code: -32601 } });
		expect((await rpc(hub.url, "tools/call", { arguments: {} })).body).toMatchObject({ error: { code: -32602 } });
	});
});

describe("binding isolation", () => {
	test("each binding lists exactly its own tools with object input schemas", async () => {
		const names = async (registration: McpRegistration) => {
			const listed = (await rpc(registration.url, "tools/list")).body as {
				result: { tools: { name: string; inputSchema: { type: string; properties: Record<string, unknown> } }[] };
			};
			for (const tool of listed.result.tools) expect(tool.inputSchema.type).toBe("object");
			return listed.result.tools;
		};
		expect((await names(hub)).map((tool) => tool.name)).toEqual([...HUB_TOOLS]);
		const workTools = await names(work);
		expect(workTools.map((tool) => tool.name)).toEqual([...WORK_SEAT_TOOLS]);
		expect((await names(judge)).map((tool) => tool.name)).toEqual([...JUDGE_SEAT_TOOLS]);
		const submit = workTools.find((tool) => tool.name === "dispatch_submit");
		expect(Object.keys(submit?.inputSchema.properties ?? {}).sort()).toEqual(["body", "branch", "head", "revision", "title"]);
		expect(new Set([hub.token, work.token, judge.token]).size).toBe(3);
		expect(hub.entry).toEqual({ name: "dispatch", type: "http", url: hub.url });
	});

	test("a tool outside the binding is an unknown tool and never reaches a handler", async () => {
		const before = [hubCalls.length, workCalls.length, judgeCalls.length];
		expect((await callTool(work, "dispatch_verdict", { ok: true, note: "n" })).body).toMatchObject({
			error: { code: -32602, message: "Unknown tool: dispatch_verdict" },
		});
		expect((await callTool(work, "dispatch_step", { ticketId: "T1", launch: true })).body).toMatchObject({ error: { code: -32602 } });
		expect((await callTool(judge, "dispatch_submit", { branch: "b", head: SHA, title: "t", body: "b" })).body).toMatchObject({
			error: { code: -32602 },
		});
		expect((await callTool(hub, "dispatch_submit", { branch: "b", head: SHA, title: "t", body: "b" })).body).toMatchObject({
			error: { code: -32602 },
		});
		expect([hubCalls.length, workCalls.length, judgeCalls.length]).toEqual(before);
	});
});

describe("hub tools", () => {
	test("read tools reach their handlers, with the toolSummary decoration stripped and the runtime prefix accepted", async () => {
		hubCalls.length = 0;
		expect(toolResult(await callTool(hub, "dispatch_status", { toolSummary: "check status" }))).toEqual({
			isError: false,
			text: "status view",
		});
		expect(toolResult(await callTool(hub, "mcp_dispatch_dispatch_tickets", {}))).toEqual({ isError: false, text: "tickets view" });
		expect(toolResult(await callTool(hub, "dispatch_read", { ticketId: "T9", toolSummary: "read it" }))).toEqual({
			isError: false,
			text: "ticket T9",
		});
		expect(hubCalls).toEqual([{ tool: "status" }, { tool: "tickets" }, { tool: "read", ticketId: "T9" }]);
	});

	test("a non-decoration extra argument is refused by the strict schema", async () => {
		hubCalls.length = 0;
		const refused = toolResult(await callTool(hub, "dispatch_status", { verbose: true }));
		expect(refused.isError).toBe(true);
		expect(JSON.parse(refused.text)).toMatchObject({ ok: false, error: { kind: "parse", error: { path: "verbose" } } });
		expect(hubCalls).toEqual([]);
	});

	test("dispatch_step and dispatch_ticket hand the parsed port input to execute", async () => {
		hubCalls.length = 0;
		expect(toolResult(await callTool(hub, "dispatch_step", { ticketId: "T1", launch: true, toolSummary: "launch" })).isError).toBe(false);
		expect(toolResult(await callTool(hub, "dispatch_ticket", { finish: { summary: "done" } })).isError).toBe(false);
		const invalid = toolResult(await callTool(hub, "dispatch_step", { ticketId: "T1", launch: true, unimplemented: {} }));
		expect(invalid.isError).toBe(true);
		expect(hubCalls).toEqual([
			{ tool: "execute", input: { op: "launch", ticketId: "T1" } },
			{ tool: "execute", input: { op: "finish", summary: "done" } },
		]);
	});

	test("dispatch_answer_ask passes the answer through and a throwing handler becomes a tool error", async () => {
		hubCalls.length = 0;
		expect(toolResult(await callTool(hub, "dispatch_answer_ask", { askId: "A1", answer: "use the v2 API" }))).toEqual({
			isError: false,
			text: "answered",
		});
		expect(toolResult(await callTool(hub, "dispatch_answer_ask", { askId: "boom", answer: "x" }))).toEqual({
			isError: true,
			text: "ask store unavailable",
		});
		expect(hubCalls).toEqual([
			{ tool: "answerAsk", answer: { askId: "A1", answer: "use the v2 API" } },
			{ tool: "answerAsk", answer: { askId: "boom", answer: "x" } },
		]);
	});
});

describe("seat bindings are bound server-side", () => {
	const submission = { branch: "feature", head: SHA, title: "Fix", body: "Closes #1" };

	test("dispatch_submit carries the bound ticket and revision", async () => {
		workCalls.length = 0;
		expect(toolResult(await callTool(work, "dispatch_submit", { ...submission, toolSummary: "submit" })).isError).toBe(false);
		expect(toolResult(await callTool(work, "dispatch_submit", { ...submission, revision: 3 })).isError).toBe(false);
		expect(workCalls).toEqual([
			{ tool: "execute", input: { op: "submit", ticketId: "T1", revision: 3, ...submission } },
			{ tool: "execute", input: { op: "submit", ticketId: "T1", revision: 3, ...submission } },
		]);
	});

	test("forged ticketId, role, or revision is refused before execute", async () => {
		workCalls.length = 0;
		judgeCalls.length = 0;
		const forgedTicket = toolResult(await callTool(work, "dispatch_submit", { ...submission, ticketId: "T7" }));
		expect(forgedTicket.isError).toBe(true);
		expect(JSON.parse(forgedTicket.text)).toMatchObject({ error: { kind: "parse", error: { path: "ticketId" } } });
		const forgedRevision = toolResult(await callTool(work, "dispatch_escalate", { kind: "question", reason: "why", revision: 4 }));
		expect(JSON.parse(forgedRevision.text)).toMatchObject({ ok: false, error: { kind: "seat", reason: "revisionBound" } });
		const forgedRole = toolResult(await callTool(judge, "dispatch_verdict", { ok: true, note: "fine", role: "coder" }));
		expect(JSON.parse(forgedRole.text)).toMatchObject({ error: { kind: "parse", error: { path: "role" } } });
		expect(workCalls).toEqual([]);
		expect(judgeCalls).toEqual([]);
	});

	test("dispatch_verdict and dispatch_escalate carry the judge binding", async () => {
		judgeCalls.length = 0;
		expect(toolResult(await callTool(judge, "dispatch_verdict", { ok: false, note: "missing test", toolSummary: "verdict" })).isError).toBe(
			false,
		);
		expect(
			toolResult(await callTool(judge, "dispatch_escalate", { kind: "blocked", cause: "contract", reason: "contradiction" })).isError,
		).toBe(false);
		expect(toolResult(await callTool(judge, "dispatch_seat", {}))).toEqual({ isError: false, text: "seat view" });
		expect(judgeCalls).toEqual([
			{ tool: "execute", input: { op: "verdict", ticketId: "T2", revision: 5, role: "review", ok: false, note: "missing test" } },
			{
				tool: "execute",
				input: { op: "escalate", ticketId: "T2", revision: 5, kind: "blocked", cause: "contract", reason: "contradiction" },
			},
			{ tool: "seat" },
		]);
	});
});

describe("HTTP boundary", () => {
	test("unknown and unregistered tokens answer 404", async () => {
		expect((await rpc(`${server.origin}/mcp/${"x".repeat(43)}`, "ping")).status).toBe(404);
		expect((await rpc(`${server.origin}/mcp/short`, "ping")).status).toBe(404);
		const temporary = server.register({ kind: "work", seat: workSeat, tools: seatTools([]) });
		expect((await rpc(temporary.url, "ping")).status).toBe(200);
		expect(server.unregister(temporary.id)).toBe(true);
		expect((await rpc(temporary.url, "ping")).status).toBe(404);
		expect(server.unregister(temporary.id)).toBe(false);
		expect((await rpc(work.url, "ping")).status).toBe(200);
	});

	test("non-loopback origins are refused and only POST is served", async () => {
		expect((await post(hub.url, { jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "https://evil.example" })).status).toBe(403);
		expect((await post(hub.url, { jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "http://localhost:3000" })).status).toBe(200);
		const get = await fetch(hub.url, { method: "GET", headers: { accept: "text/event-stream" } });
		expect(get.status).toBe(405);
		expect(get.headers.get("allow")).toBe("POST");
		await get.body?.cancel();
	});

	test("close drops every binding", async () => {
		const closing = await serveDispatchMcp();
		const registration = closing.register({ kind: "hub", tools: hubTools([]) });
		expect((await rpc(registration.url, "ping")).status).toBe(200);
		await closing.close();
		await expect(fetch(registration.url, { method: "POST", body: "{}" })).rejects.toThrow();
	});
});
