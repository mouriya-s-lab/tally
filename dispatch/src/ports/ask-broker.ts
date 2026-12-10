import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import type { Millis, Result } from "../domain/model.ts";
import {
	ASK_CONSTRAINTS,
	type AskSource,
	answerBrokerAsk,
	type BrokerAskError,
	type BrokerAskRecord,
	cancelBrokerAsk,
	openBrokerAsk,
} from "../domain/triage.ts";

type Raw = Record<string, unknown>;

export const BROKER_PROTOCOL_VERSION = 1;
export const BROKER_NAME = "omp-dispatch";
export const DEFAULT_KEEPALIVE_MS = 15_000;
export const PENDING_WAIT_MAX_SECONDS = 60;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const CLIENT_CANCEL_REASON = "cancelled by client";
const SHUTDOWN_REASON = "broker shutdown";
const SHUTDOWN_ERROR = "omp-dispatch broker is shutting down";
const KEEPALIVE = ": keepalive\n\n";

export type AskMeta = { readonly sessionId: string | null; readonly cwd: string | null; readonly objective: string | null };
export type BrokerAskView = { readonly record: BrokerAskRecord; readonly meta: AskMeta };
export type BrokerOpError = BrokerAskError | { readonly kind: "unknownAsk"; readonly id: string } | { readonly kind: "closed" };
export type AskHandle = {
	readonly ask: BrokerAskView;
	readonly payload: unknown;
	reply(answer: string): Result<BrokerAskView, BrokerOpError>;
	cancel(reason: string): Result<BrokerAskView, BrokerOpError>;
};
export type AskHandler = (handle: AskHandle) => void | Promise<void>;
export type AskBrokerOptions = {
	readonly source: AskSource;
	readonly onAsk?: AskHandler;
	readonly host?: string;
	readonly port?: number;
	readonly keepaliveMs?: number;
	readonly tokenDir?: string;
};
export type BrokerStats = { readonly healthChecks: number; readonly unauthorized: number; readonly asks: number };
export type BrokerCloseReport = { readonly tokenFileRemoved: boolean };
export type BrokerStartError = { readonly kind: "startFailed"; readonly message: string };
export type AskBroker = {
	readonly url: string;
	readonly token: string;
	readonly tokenFile: string;
	readonly source: AskSource;
	readonly closed: Promise<BrokerCloseReport>;
	pending(): readonly BrokerAskView[];
	get(id: string): BrokerAskView | null;
	answer(id: string, answer: string): Result<BrokerAskView, BrokerOpError>;
	cancel(id: string, reason: string): Result<BrokerAskView, BrokerOpError>;
	waitPending(timeoutMs: number, signal?: AbortSignal): Promise<readonly BrokerAskView[]>;
	stats(): BrokerStats;
	isClosed(): boolean;
	close(): Promise<BrokerCloseReport>;
};

type AskEnd =
	| { readonly kind: "answered"; readonly id: string; readonly answer: string }
	| { readonly kind: "cancelled"; readonly id: string; readonly reason: string }
	| { readonly kind: "shutdown"; readonly id: string };
type Entry = { view: BrokerAskView; readonly listeners: Set<(end: AskEnd) => void> };
type Route =
	| { readonly kind: "health" }
	| { readonly kind: "pending" }
	| { readonly kind: "asks" }
	| { readonly kind: "shutdown" }
	| { readonly kind: "ask"; readonly id: string }
	| { readonly kind: "answer"; readonly id: string };
const ROUTE_METHODS: { readonly [Kind in Route["kind"]]: readonly string[] } = {
	health: ["GET"],
	pending: ["GET"],
	asks: ["POST"],
	shutdown: ["POST"],
	ask: ["GET", "DELETE"],
	answer: ["POST"],
};

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
function record(value: unknown): Raw | null {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Raw) : null;
}
function optionalText(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value : null;
}
function failure(status: number, error: string, headers?: Record<string, string>): Response {
	return Response.json({ ok: false, error }, headers ? { status, headers } : { status });
}
function routeOf(pathname: string): Route | null {
	let parts: string[];
	try {
		parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
	} catch {
		return null;
	}
	const [version, resource, id, action, ...rest] = parts;
	if (version !== "v1" || rest.length) return null;
	if (id === undefined)
		switch (resource) {
			case "health":
			case "pending":
			case "asks":
			case "shutdown":
				return { kind: resource };
			default:
				return null;
		}
	if (resource !== "asks") return null;
	if (action === undefined) return { kind: "ask", id };
	return action === "answer" ? { kind: "answer", id } : null;
}
function askText(payload: Raw): string | null {
	const direct = optionalText(payload.prompt) ?? optionalText(payload.question);
	if (direct !== null) return direct;
	const questions = Array.isArray(payload.questions) ? payload.questions : [];
	const lines = questions.flatMap((item) => {
		const question = record(item);
		if (!question) return optionalText(item) ?? [];
		return [optionalText(question.header), optionalText(question.question)].filter((part) => part !== null);
	});
	return lines.length ? lines.join("\n") : null;
}
function endOf(ask: BrokerAskRecord): AskEnd | null {
	switch (ask.state.kind) {
		case "pending":
			return null;
		case "answered":
			return { kind: "answered", id: ask.id, answer: ask.state.answer };
		case "cancelled":
			return { kind: "cancelled", id: ask.id, reason: ask.state.reason };
	}
}
function endReply(end: AskEnd): { readonly event: string; readonly status: number; readonly body: Raw } {
	const ids = { id: end.id, askId: end.id };
	switch (end.kind) {
		case "answered":
			return { event: "answer", status: 200, body: { ok: true, ...ids, status: "answered", answer: end.answer } };
		case "cancelled":
			return { event: "cancelled", status: 200, body: { ok: true, ...ids, status: "cancelled", reason: end.reason } };
		case "shutdown":
			return { event: "error", status: 503, body: { ok: false, ...ids, status: "error", error: SHUTDOWN_ERROR } };
	}
}
function wire({ record: ask, meta }: BrokerAskView): Raw {
	const { state } = ask;
	return {
		id: ask.id,
		askId: ask.id,
		status: state.kind,
		...(state.kind === "answered" ? { answer: state.answer } : state.kind === "cancelled" ? { reason: state.reason } : {}),
		prompt: ask.question,
		constraint: ask.constraint,
		tier: ask.tier,
		resolution: ask.resolution.kind,
		seat: ask.seat,
		seatKind: ask.seatKind,
		sessionId: meta.sessionId,
		cwd: meta.cwd,
		objective: meta.objective,
		receivedAt: new Date(ask.askedAt).toISOString(),
	};
}
function opFailure(error: BrokerOpError): Response {
	switch (error.kind) {
		case "unknownAsk":
			return failure(404, `unknown askId: ${error.id}`);
		case "notPending":
			return failure(409, `the ask is already ${error.state}`);
		case "guardiansAnswer":
			return failure(409, "this ask escalates to the guardians; it is answered through the Asking flow, not the broker");
		case "emptyText":
			return failure(400, "the text must not be empty");
		case "closed":
			return failure(503, SHUTDOWN_ERROR);
	}
}
async function readJson(request: Request): Promise<Result<Raw, string>> {
	let value: unknown;
	try {
		value = JSON.parse(await request.text());
	} catch {
		return { ok: false, error: "request body is not valid JSON" };
	}
	const body = record(value);
	return body ? { ok: true, value: body } : { ok: false, error: "request body must be a JSON object" };
}

export async function startAskBroker(options: AskBrokerOptions): Promise<Result<AskBroker, BrokerStartError>> {
	const host = options.host ?? "127.0.0.1";
	const keepaliveMs = options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS;
	const token = randomBytes(32).toString("base64url");
	const tokenDigest = createHash("sha256").update(token).digest();
	const entries = new Map<string, Entry>();
	const pendingWaiters = new Set<() => void>();
	const counts = { healthChecks: 0, unauthorized: 0, asks: 0 };
	const closed = Promise.withResolvers<BrokerCloseReport>();
	let closing = false;
	let closeRun: Promise<BrokerCloseReport> | null = null;

	const pendingViews = (): readonly BrokerAskView[] =>
		[...entries.values()].filter((entry) => entry.view.record.state.kind === "pending").map((entry) => entry.view);
	const wakePending = (): void => {
		for (const waiter of [...pendingWaiters]) waiter();
	};
	const notify = (entry: Entry, next: BrokerAskRecord, end: AskEnd | null): void => {
		entry.view = { ...entry.view, record: next };
		if (end === null) return;
		for (const listener of [...entry.listeners]) listener(end);
		entry.listeners.clear();
	};
	const transition = (
		id: string,
		text: string,
		step: (ask: BrokerAskRecord, text: string, at: Millis) => Result<BrokerAskRecord, BrokerAskError>,
	): Result<BrokerAskView, BrokerOpError> => {
		if (closing) return { ok: false, error: { kind: "closed" } };
		const entry = entries.get(id);
		if (!entry) return { ok: false, error: { kind: "unknownAsk", id } };
		const next = step(entry.view.record, text, Date.now());
		if (!next.ok) return next;
		notify(entry, next.value, endOf(next.value));
		return { ok: true, value: entry.view };
	};
	const answer = (id: string, text: string) => transition(id, text, answerBrokerAsk);
	const cancel = (id: string, reason: string) => transition(id, reason, cancelBrokerAsk);
	const authorized = (header: string | null): boolean => {
		const match = /^Bearer\s+(\S+)\s*$/i.exec(header?.trim() ?? "");
		return match?.[1] !== undefined && timingSafeEqual(createHash("sha256").update(match[1]).digest(), tokenDigest);
	};
	const waitPending = (timeoutMs: number, signal?: AbortSignal): Promise<readonly BrokerAskView[]> => {
		const current = pendingViews();
		if (current.length || timeoutMs <= 0 || closing || signal?.aborted) return Promise.resolve(current);
		const { promise, resolve } = Promise.withResolvers<readonly BrokerAskView[]>();
		const finish = (): void => {
			clearTimeout(timer);
			pendingWaiters.delete(finish);
			signal?.removeEventListener("abort", finish);
			resolve(pendingViews());
		};
		const timer = setTimeout(finish, timeoutMs);
		pendingWaiters.add(finish);
		signal?.addEventListener("abort", finish, { once: true });
		return promise;
	};
	const settlement = (entry: Entry, signal: AbortSignal): Promise<AskEnd | null> => {
		const end = endOf(entry.view.record);
		if (end !== null || signal.aborted) return Promise.resolve(end);
		const { promise, resolve } = Promise.withResolvers<AskEnd | null>();
		const finish = (result: AskEnd | null): void => {
			entry.listeners.delete(finish);
			signal.removeEventListener("abort", aborted);
			resolve(result);
		};
		const aborted = (): void => finish(null);
		entry.listeners.add(finish);
		signal.addEventListener("abort", aborted, { once: true });
		return promise;
	};
	const eventStream = (entry: Entry): Response => {
		const encoder = new TextEncoder();
		let stop = (): void => undefined;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				const send = (chunk: string): void => controller.enqueue(encoder.encode(chunk));
				const finish = (end: AskEnd): void => {
					stop();
					const reply = endReply(end);
					send(`event: ${reply.event}\ndata: ${JSON.stringify(reply.body)}\n\n`);
					controller.close();
				};
				send(KEEPALIVE);
				const end = endOf(entry.view.record);
				if (end !== null) return finish(end);
				const timer = setInterval(() => send(KEEPALIVE), keepaliveMs);
				entry.listeners.add(finish);
				stop = () => {
					clearInterval(timer);
					entry.listeners.delete(finish);
				};
			},
			cancel() {
				stop();
			},
		});
		return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
	};
	const runHandler = async (id: string, payload: unknown): Promise<void> => {
		const entry = entries.get(id);
		if (!options.onAsk || !entry) return;
		try {
			await options.onAsk({ ask: entry.view, payload, reply: (text) => answer(id, text), cancel: (reason) => cancel(id, reason) });
		} catch (error) {
			cancel(id, `the ask handler failed: ${errorText(error)}`);
		}
	};
	const submit = async (request: Request): Promise<Response> => {
		const body = await readJson(request);
		if (!body.ok) return failure(400, body.error);
		const payload = body.value;
		if (payload.protocolVersion !== undefined && payload.protocolVersion !== BROKER_PROTOCOL_VERSION)
			return failure(400, `unsupported protocolVersion ${JSON.stringify(payload.protocolVersion)}; expected ${BROKER_PROTOCOL_VERSION}`);
		const question = askText(payload);
		if (question === null) return failure(400, "the ask carries no prompt, question or questions text");
		const id = optionalText(payload.askId)?.trim() ?? `ask-${randomUUID()}`;
		const known = entries.get(id);
		const declared = ASK_CONSTRAINTS.find((constraint) => constraint === (payload.declared ?? payload.constraint)) ?? null;
		let entry: Entry;
		if (known) entry = known;
		else {
			const opened = openBrokerAsk(id, { question, declared, source: options.source }, Date.now());
			if (!opened.ok) return opFailure(opened.error);
			const meta = {
				sessionId: optionalText(payload.sessionId),
				cwd: optionalText(payload.cwd),
				objective: optionalText(payload.objective),
			};
			entry = { view: { record: opened.value, meta }, listeners: new Set() };
			entries.set(id, entry);
			counts.asks += 1;
			wakePending();
		}
		if ((request.headers.get("accept") ?? "").includes("text/event-stream")) {
			const response = eventStream(entry);
			if (!known) void runHandler(id, payload);
			return response;
		}
		const settled = settlement(entry, request.signal);
		if (!known) void runHandler(id, payload);
		const end = await settled;
		if (end === null) return failure(499, "the client went away before the ask settled");
		const reply = endReply(end);
		return Response.json(reply.body, { status: reply.status });
	};
	const shutdown = async (): Promise<BrokerCloseReport> => {
		closing = true;
		const at = Date.now();
		for (const entry of entries.values()) {
			const cancelled = cancelBrokerAsk(entry.view.record, SHUTDOWN_REASON, at);
			if (cancelled.ok) notify(entry, cancelled.value, { kind: "shutdown", id: cancelled.value.id });
		}
		wakePending();
		await server.stop();
		await rm(dir, { recursive: true, force: true });
		return { tokenFileRemoved: !(await Bun.file(tokenFile).exists()) };
	};
	const close = (): Promise<BrokerCloseReport> => {
		closeRun ??= shutdown().then((report) => {
			closed.resolve(report);
			return report;
		});
		return closeRun;
	};
	const handle = async (request: Request): Promise<Response> => {
		if (!authorized(request.headers.get("authorization"))) {
			counts.unauthorized += 1;
			return failure(401, "missing or invalid bearer token", { "www-authenticate": "Bearer" });
		}
		const url = new URL(request.url);
		const route = routeOf(url.pathname);
		if (route === null) return failure(404, `no such endpoint: ${url.pathname}`);
		const methods = ROUTE_METHODS[route.kind];
		if (!methods.includes(request.method))
			return failure(405, `${request.method} is not allowed on ${url.pathname}`, { allow: methods.join(", ") });
		switch (route.kind) {
			case "health":
				counts.healthChecks += 1;
				return Response.json({ ok: true, protocolVersion: BROKER_PROTOCOL_VERSION, broker: BROKER_NAME });
			case "pending": {
				const seconds = Number(url.searchParams.get("wait") ?? 0);
				if (!Number.isFinite(seconds)) return failure(400, "wait must be a number of seconds");
				const asks = await waitPending(Math.min(Math.max(seconds, 0), PENDING_WAIT_MAX_SECONDS) * 1_000, request.signal);
				return Response.json({ ok: true, pending: asks.map(wire) });
			}
			case "asks":
				return closing ? failure(503, SHUTDOWN_ERROR) : await submit(request);
			case "shutdown":
				queueMicrotask(() => void close());
				return Response.json({ ok: true, shuttingDown: true });
			case "ask": {
				const entry = entries.get(route.id);
				if (!entry) return failure(404, `unknown askId: ${route.id}`);
				if (request.method === "GET") return Response.json({ ok: true, ...wire(entry.view) });
				if (entry.view.record.state.kind === "pending") {
					const cancelled = cancel(route.id, url.searchParams.get("reason")?.trim() || CLIENT_CANCEL_REASON);
					if (!cancelled.ok) return opFailure(cancelled.error);
				}
				return Response.json({ ok: true, id: route.id, askId: route.id, status: entry.view.record.state.kind });
			}
			case "answer": {
				const body = await readJson(request);
				if (!body.ok) return failure(400, body.error);
				if (typeof body.value.answer !== "string") return failure(400, "answer must be a string");
				const answered = answer(route.id, body.value.answer);
				if (!answered.ok) return opFailure(answered.error);
				return Response.json({ ok: true, id: route.id, askId: route.id, status: "answered" });
			}
		}
	};

	let dir: string;
	try {
		dir = await mkdtemp(join(options.tokenDir ?? tmpdir(), "omp-dispatch-broker-"));
	} catch (error) {
		return { ok: false, error: { kind: "startFailed", message: `cannot create the token directory: ${errorText(error)}` } };
	}
	const tokenFile = join(dir, "token");
	let server: Server<undefined>;
	try {
		await writeFile(tokenFile, token, { mode: 0o600 });
		server = Bun.serve({ hostname: host, port: options.port ?? 0, idleTimeout: 0, maxRequestBodySize: MAX_BODY_BYTES, fetch: handle });
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		return { ok: false, error: { kind: "startFailed", message: errorText(error) } };
	}
	return {
		ok: true,
		value: {
			url: `http://${host.includes(":") ? `[${host}]` : host}:${server.port}`,
			token,
			tokenFile,
			source: options.source,
			closed: closed.promise,
			pending: pendingViews,
			get: (id) => entries.get(id)?.view ?? null,
			answer,
			cancel,
			waitPending,
			stats: () => ({ ...counts }),
			isClosed: () => closing,
			close,
		},
	};
}
