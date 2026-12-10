import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { type ZodLikeSchema, z } from "@oh-my-pi/omptype/zod";
import {
	dispatchStepParametersSchema,
	dispatchTicketParametersSchema,
	type ParseError,
	type PortInput,
	type Result,
	type SeatBinding,
	seatEscalateParametersSchema,
	seatSubmitParametersSchema,
	seatVerdictParametersSchema,
	text,
} from "../domain/model.ts";
import {
	parseDispatchStepParameters,
	parseDispatchTicketParameters,
	parseSeatEscalateParameters,
	parseSeatSubmitParameters,
	parseSeatVerdictParameters,
} from "../domain/parse.ts";

export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const HUB_TOOLS = [
	"dispatch_status",
	"dispatch_tickets",
	"dispatch_read",
	"dispatch_ticket",
	"dispatch_step",
	"dispatch_answer_ask",
] as const;
export const WORK_SEAT_TOOLS = ["dispatch_seat", "dispatch_submit", "dispatch_escalate"] as const;
export const JUDGE_SEAT_TOOLS = ["dispatch_seat", "dispatch_verdict", "dispatch_escalate"] as const;
export type DispatchMcpToolName = (typeof HUB_TOOLS)[number] | (typeof WORK_SEAT_TOOLS)[number] | (typeof JUDGE_SEAT_TOOLS)[number];

export type ToolReply = Result<string, string>;
export type AskAnswer = { readonly askId: string; readonly answer: string };
export type HubTools = {
	readonly status: () => Promise<ToolReply>;
	readonly tickets: () => Promise<ToolReply>;
	readonly read: (ticketId: string) => Promise<ToolReply>;
	readonly execute: (input: PortInput) => Promise<ToolReply>;
	readonly answerAsk: (answer: AskAnswer) => Promise<ToolReply>;
};
export type SeatTools = {
	readonly seat: () => Promise<ToolReply>;
	readonly execute: (input: PortInput) => Promise<ToolReply>;
};
export type McpBinding =
	| { readonly kind: "hub"; readonly tools: HubTools }
	| { readonly kind: "work"; readonly seat: SeatBinding; readonly tools: SeatTools }
	| { readonly kind: "judge"; readonly seat: SeatBinding; readonly tools: SeatTools };
export type McpBindingKind = McpBinding["kind"];
export type DispatchMcpEntry = { readonly name: string; readonly type: "http"; readonly url: string };
export type McpRegistration = {
	readonly id: string;
	readonly kind: McpBindingKind;
	readonly token: string;
	readonly url: string;
	readonly entry: DispatchMcpEntry;
};
export type DispatchMcpOptions = { readonly name?: string; readonly log?: (entry: Readonly<Record<string, unknown>>) => void };
export type DispatchMcpServer = {
	readonly origin: string;
	register(binding: McpBinding): McpRegistration;
	unregister(id: string): boolean;
	close(): Promise<void>;
};

type ToolArgs = Readonly<Record<string, unknown>>;
type ToolSpec = {
	readonly name: DispatchMcpToolName;
	readonly description: string;
	readonly schema: ZodLikeSchema<unknown>;
	readonly call: (args: ToolArgs) => Promise<ToolReply>;
};
type ListedTool = { readonly name: string; readonly description: string; readonly inputSchema: Readonly<Record<string, unknown>> };
type Bound = {
	readonly registration: McpRegistration;
	readonly tools: ReadonlyMap<string, ToolSpec>;
	readonly listed: readonly ListedTool[];
};
type RpcId = string | number;
type RpcError = { readonly code: number; readonly message: string };
type RpcMessage =
	| { readonly kind: "request"; readonly id: RpcId; readonly method: string; readonly params: ToolArgs }
	| { readonly kind: "notification"; readonly method: string }
	| { readonly kind: "response" };
type RpcReply =
	| { readonly kind: "result"; readonly value: Readonly<Record<string, unknown>> }
	| { readonly kind: "error"; readonly error: RpcError };

const MAX_BODY = 1024 * 1024;
const TOKEN_PATH = /^\/mcp\/([A-Za-z0-9_-]{43})$/;
const LOOPBACK_HOSTS: Readonly<Record<string, true>> = { "127.0.0.1": true, localhost: true, "[::1]": true };
const DECORATIONS: Readonly<Record<string, true>> = { toolSummary: true };
const argsSchema = z.record(z.string(), z.unknown());
const requestSchema = z.object({
	jsonrpc: z.literal("2.0"),
	id: z.union([z.string(), z.number()]),
	method: z.string(),
	params: argsSchema.optional(),
});
const notificationSchema = z.object({ jsonrpc: z.literal("2.0"), method: z.string(), params: argsSchema.optional() });
const callSchema = z.object({ name: z.string(), arguments: argsSchema.optional() });
const emptySchema = z.object({}).strict();
const readSchema = z
	.object({ ticketId: text.describe("The ticket id or the closure id, as listed by dispatch_status or dispatch_tickets.") })
	.strict();
const answerSchema = z
	.object({
		askId: text.describe("The ask id named by the escalation that woke the hub."),
		answer: text.describe("The complete answer the asking seat continues with."),
	})
	.strict();

function parsed<T>(schema: ZodLikeSchema<T>, value: unknown): Result<T, ParseError> {
	const result = schema.safeParse(value);
	if (result.success) return { ok: true, value: result.data };
	const first = result.error.issues[0];
	return { ok: false, error: { path: first?.path.join(".") ?? "", reason: first?.message ?? "Invalid input" } };
}

function refused(error: Readonly<Record<string, unknown>>): ToolReply {
	return { ok: false, error: JSON.stringify({ ok: false, error }) };
}

function plain<T>(
	name: DispatchMcpToolName,
	description: string,
	schema: ZodLikeSchema<T>,
	run: (value: T) => Promise<ToolReply>,
): ToolSpec {
	return {
		name,
		description,
		schema,
		call: async (args) => {
			const value = parsed(schema, args);
			return value.ok ? run(value.value) : refused({ kind: "parse", error: value.error });
		},
	};
}

function ported(
	name: DispatchMcpToolName,
	description: string,
	schema: ZodLikeSchema<unknown>,
	parse: (args: ToolArgs) => Result<PortInput, ParseError>,
	execute: (input: PortInput) => Promise<ToolReply>,
): ToolSpec {
	return {
		name,
		description,
		schema,
		call: async (args) => {
			const input = parse(args);
			return input.ok ? execute(input.value) : refused({ kind: "parse", error: input.error });
		},
	};
}

function hubSpecs(tools: HubTools): readonly ToolSpec[] {
	return [
		plain("dispatch_status", "Read the live Dispatch agenda status, the same view as read dispatch://status.", emptySchema, () =>
			tools.status(),
		),
		plain("dispatch_tickets", "Read every ticket of the agenda, the same view as read dispatch://tickets.", emptySchema, () =>
			tools.tickets(),
		),
		plain(
			"dispatch_read",
			"Read one ticket or the parent closure in full, the same view as read dispatch://<ticketId>.",
			readSchema,
			(value) => tools.read(value.ticketId),
		),
		ported(
			"dispatch_ticket",
			"Manage Dispatch agenda lifecycle (convene a new ticket graph, resume a saved active agenda, or finish a completed agenda). Read live state with dispatch_status, dispatch_tickets, or dispatch_read.",
			dispatchTicketParametersSchema,
			parseDispatchTicketParameters,
			tools.execute,
		),
		ported(
			"dispatch_step",
			"Launch a Dispatch ticket once (Dispatch relays its seats automatically), resolve a ticket/closure with an operational or normative ruling, topology edit, effect disposition, or GitHub write actions, or declare an exhausted Escalated ticket unimplemented. Read state with dispatch_status or dispatch_read.",
			dispatchStepParametersSchema,
			parseDispatchStepParameters,
			tools.execute,
		),
		plain(
			"dispatch_answer_ask",
			"Answer a seat question that Dispatch escalated to the hub, by its ask id; the asking seat continues with the answer.",
			answerSchema,
			(value) => tools.answerAsk(value),
		),
	];
}

function seatSpecs(binding: Extract<McpBinding, { kind: "work" | "judge" }>): readonly ToolSpec[] {
	const { seat, tools } = binding;
	const bound =
		(parse: (args: ToolArgs, seat: SeatBinding) => Result<PortInput, ParseError>) =>
		async (args: ToolArgs): Promise<ToolReply> => {
			if (args.revision !== undefined && args.revision !== seat.revision)
				return refused({ kind: "seat", reason: "revisionBound", message: `This seat is bound to revision ${seat.revision}.` });
			const input = parse(args, seat);
			return input.ok ? tools.execute(input.value) : refused({ kind: "parse", error: input.error });
		};
	const seatTool = plain(
		"dispatch_seat",
		"Read this seat's bound ticket, revision, role, and brief, the same view as read dispatch://seat.",
		emptySchema,
		() => tools.seat(),
	);
	const escalate: ToolSpec = {
		name: "dispatch_escalate",
		description:
			"Escalate a question, blocker, proposed split, or no-code finding for your bound ticket (use dispatch_seat for context). A successful call ends this seat.",
		schema: seatEscalateParametersSchema,
		call: bound(parseSeatEscalateParameters),
	};
	switch (binding.kind) {
		case "work":
			return [
				seatTool,
				{
					name: "dispatch_submit",
					description:
						"Hand off your pushed branch for the bound ticket (use dispatch_seat for context). A successful submit ends this seat.",
					schema: seatSubmitParametersSchema,
					call: bound(parseSeatSubmitParameters),
				},
				escalate,
			];
		case "judge":
			return [
				seatTool,
				{
					name: "dispatch_verdict",
					description:
						"Hand off your independent gate verdict for the bound ticket or closure (use dispatch_seat for context). A successful verdict ends this seat.",
					schema: seatVerdictParametersSchema,
					call: bound(parseSeatVerdictParameters),
				},
				escalate,
			];
	}
}

function specsOf(binding: McpBinding): readonly ToolSpec[] {
	switch (binding.kind) {
		case "hub":
			return hubSpecs(binding.tools);
		case "work":
		case "judge":
			return seatSpecs(binding);
	}
}

export type McpToolInfo = { readonly name: DispatchMcpToolName; readonly description: string; readonly schema: ZodLikeSchema<unknown> };

export function mcpToolCatalog(kind: McpBindingKind): readonly McpToolInfo[] {
	const unbound = async (): Promise<ToolReply> => ({ ok: false, error: "This catalog entry is not bound to a Dispatch binding" });
	const binding: McpBinding =
		kind === "hub"
			? { kind, tools: { status: unbound, tickets: unbound, read: unbound, execute: unbound, answerAsk: unbound } }
			: { kind, seat: { ticketId: "catalog", role: "catalog", revision: 1 }, tools: { seat: unbound, execute: unbound } };
	return specsOf(binding).map(({ name, description, schema }) => ({ name, description, schema }));
}

function readMessage(value: unknown): Result<RpcMessage, RpcError> {
	const request = requestSchema.safeParse(value);
	if (request.success)
		return { ok: true, value: { kind: "request", id: request.data.id, method: request.data.method, params: request.data.params ?? {} } };
	const notification = notificationSchema.safeParse(value);
	if (notification.success) return { ok: true, value: { kind: "notification", method: notification.data.method } };
	const record = argsSchema.safeParse(value);
	if (record.success && record.data.jsonrpc === "2.0" && ("result" in record.data || "error" in record.data))
		return { ok: true, value: { kind: "response" } };
	return { ok: false, error: { code: -32600, message: "Invalid Request" } };
}

function undecorated(args: ToolArgs): { readonly args: ToolArgs; readonly stripped: readonly string[] } {
	const entries = Object.entries(args);
	return {
		args: Object.fromEntries(entries.filter(([key]) => DECORATIONS[key] !== true)),
		stripped: entries.filter(([key]) => DECORATIONS[key] === true).map(([key]) => key),
	};
}

function loopbackOrigin(origin: string | undefined): boolean {
	if (origin === undefined) return true;
	try {
		return LOOPBACK_HOSTS[new URL(origin).hostname] === true;
	} catch {
		return false;
	}
}

async function readBody(request: IncomingMessage): Promise<Buffer | null> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		size += chunk.length;
		if (size > MAX_BODY) return null;
		chunks.push(chunk);
	}
	return Buffer.concat(chunks);
}

export async function serveDispatchMcp(options: DispatchMcpOptions = {}): Promise<DispatchMcpServer> {
	const name = options.name ?? "dispatch";
	const log = options.log ?? (() => {});
	const byToken = new Map<string, Bound>();
	const tokens = new Map<string, string>();

	const callTool = async (bound: Bound, params: ToolArgs): Promise<RpcReply> => {
		const call = callSchema.safeParse(params);
		if (!call.success) return { kind: "error", error: { code: -32602, message: "tools/call needs a tool name and object arguments" } };
		const requested = call.data.name;
		const prefix = `mcp_${name}_`;
		const spec = bound.tools.get(requested) ?? (requested.startsWith(prefix) ? bound.tools.get(requested.slice(prefix.length)) : undefined);
		const { registration } = bound;
		if (spec === undefined) {
			log({
				at: new Date().toISOString(),
				source: "dispatch-mcp",
				binding: registration.id,
				kind: registration.kind,
				requested,
				outcome: "unknownTool",
			});
			return { kind: "error", error: { code: -32602, message: `Unknown tool: ${requested}` } };
		}
		const { args, stripped } = undecorated(call.data.arguments ?? {});
		const reply: ToolReply = await spec
			.call(args)
			.catch((error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
		log({
			at: new Date().toISOString(),
			source: "dispatch-mcp",
			binding: registration.id,
			kind: registration.kind,
			requested,
			tool: spec.name,
			stripped,
			...(reply.ok ? { outcome: "ok" } : { outcome: "refused", detail: reply.error }),
		});
		return { kind: "result", value: { content: [{ type: "text", text: reply.ok ? reply.value : reply.error }], isError: !reply.ok } };
	};

	const answer = async (bound: Bound, message: Extract<RpcMessage, { kind: "request" }>): Promise<RpcReply> => {
		switch (message.method) {
			case "initialize":
				return {
					kind: "result",
					value: {
						protocolVersion:
							MCP_PROTOCOL_VERSIONS.find((version) => version === message.params.protocolVersion) ?? MCP_PROTOCOL_VERSIONS[0],
						capabilities: { tools: { listChanged: false } },
						serverInfo: { name: "omp-dispatch", version: "1" },
					},
				};
			case "ping":
				return { kind: "result", value: {} };
			case "tools/list":
				return { kind: "result", value: { tools: bound.listed } };
			case "tools/call":
				return callTool(bound, message.params);
			default:
				return { kind: "error", error: { code: -32601, message: `Method not found: ${message.method}` } };
		}
	};

	const server = createServer((request, response) => {
		const send = (status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): void => {
			response.writeHead(status, { ...(body === null ? {} : { "content-type": "application/json" }), ...headers });
			response.end(body === null ? undefined : JSON.stringify(body));
		};
		const handle = async (): Promise<void> => {
			if (!loopbackOrigin(request.headers.origin)) {
				send(403, { error: "Origin is not a loopback origin" });
				return;
			}
			const token = TOKEN_PATH.exec(new URL(request.url ?? "/", "http://127.0.0.1").pathname)?.[1];
			const bound = token === undefined ? undefined : byToken.get(token);
			if (bound === undefined) {
				send(404, { error: "Unknown Dispatch MCP binding" });
				return;
			}
			if (request.method !== "POST") {
				send(405, { error: `${request.method ?? "This method"} is not allowed` }, { allow: "POST" });
				return;
			}
			const body = await readBody(request);
			if (body === null) {
				send(413, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request body is too large" } });
				return;
			}
			let json: unknown;
			try {
				json = JSON.parse(body.toString("utf8"));
			} catch {
				send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
				return;
			}
			const message = readMessage(json);
			if (!message.ok) {
				send(400, { jsonrpc: "2.0", id: null, error: message.error });
				return;
			}
			switch (message.value.kind) {
				case "notification":
				case "response":
					send(202, null);
					return;
				case "request": {
					const reply = await answer(bound, message.value);
					const { id } = message.value;
					send(200, reply.kind === "result" ? { jsonrpc: "2.0", id, result: reply.value } : { jsonrpc: "2.0", id, error: reply.error });
					return;
				}
			}
		};
		handle().catch((error: unknown) => {
			const detail = error instanceof Error ? error.message : String(error);
			log({ at: new Date().toISOString(), source: "dispatch-mcp", outcome: "failed", detail });
			if (!response.headersSent) send(500, { error: detail });
		});
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", () => {
		server.off("error", listening.reject);
		listening.resolve();
	});
	await listening.promise;
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

	return {
		origin,
		register(binding) {
			const id = randomUUID();
			const token = randomBytes(32).toString("base64url");
			const url = `${origin}/mcp/${token}`;
			const specs = specsOf(binding);
			const registration: McpRegistration = { id, kind: binding.kind, token, url, entry: { name, type: "http", url } };
			byToken.set(token, {
				registration,
				tools: new Map(specs.map((spec) => [spec.name, spec])),
				listed: specs.map((spec) => ({
					name: spec.name,
					description: spec.description,
					inputSchema: spec.schema.toJsonSchema({ target: "draft-07", dialect: null, io: "input" }),
				})),
			});
			tokens.set(id, token);
			return registration;
		},
		unregister(id) {
			const token = tokens.get(id);
			if (token === undefined) return false;
			tokens.delete(id);
			byToken.delete(token);
			return true;
		},
		close() {
			byToken.clear();
			tokens.clear();
			const closed = Promise.withResolvers<void>();
			server.close((error) => (error ? closed.reject(error) : closed.resolve()));
			server.closeAllConnections();
			return closed.promise;
		},
	};
}
