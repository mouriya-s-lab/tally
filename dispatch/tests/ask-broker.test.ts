import { afterEach, describe, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { SeatBinding } from "../src/domain/model.ts";
import type { AskSource } from "../src/domain/triage.ts";
import { type AskBroker, type AskHandle, type AskHandler, startAskBroker } from "../src/ports/ask-broker.ts";

const SEAT: SeatBinding = { ticketId: "T1", role: "owner", revision: 2 };
const WORK: AskSource = { seat: SEAT, seatKind: "work", guardians: true };
const JUDGE: AskSource = { seat: { ...SEAT, role: "reviewer" }, seatKind: "judge", guardians: false };
const SSE = "text/event-stream, application/json";
const opened: AskBroker[] = [];

afterEach(async () => {
	await Promise.all(opened.splice(0).map((broker) => broker.close()));
});

async function open(onAsk?: AskHandler, source: AskSource = WORK): Promise<AskBroker> {
	const started = await startAskBroker({ source, onAsk, keepaliveMs: 40 });
	if (!started.ok) throw new Error(started.error.message);
	opened.push(started.value);
	return started.value;
}

type CallInit = {
	readonly method?: string;
	readonly body?: string;
	readonly headers?: Record<string, string>;
	readonly token?: string | null;
};

function call(broker: AskBroker, path: string, init: CallInit = {}): Promise<Response> {
	const { token = broker.token, headers = {}, method = "GET", body } = init;
	return fetch(`${broker.url}${path}`, {
		method,
		body,
		headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...headers },
	});
}

function ask(broker: AskBroker, body: Record<string, unknown>, accept = SSE): Promise<Response> {
	return call(broker, "/v1/asks", {
		method: "POST",
		headers: { "content-type": "application/json", accept },
		body: JSON.stringify({ protocolVersion: 1, sessionId: "omp-session-1", cwd: "/work/T1", ...body }),
	});
}

type SseBlock = { readonly kind: "keepalive" } | { readonly kind: "event"; readonly event: string; readonly data: unknown };

function sseReader(response: Response): () => Promise<SseBlock | null> {
	const reader = response.body?.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	return async () => {
		for (;;) {
			const end = buffer.indexOf("\n\n");
			if (end >= 0) {
				const block = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				if (block.startsWith(":")) return { kind: "keepalive" };
				const lines = block.split("\n");
				const field = (name: string) => lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2) ?? "";
				return { kind: "event", event: field("event"), data: JSON.parse(field("data")) };
			}
			if (!reader) return null;
			const chunk = await reader.read();
			if (chunk.done) return null;
			buffer += decoder.decode(chunk.value, { stream: true });
		}
	};
}

async function sseEvents(response: Response): Promise<readonly SseBlock[]> {
	const next = sseReader(response);
	const events: SseBlock[] = [];
	for (let block = await next(); block !== null; block = await next()) if (block.kind === "event") events.push(block);
	return events;
}

function handles(): { readonly seen: readonly AskHandle[]; readonly next: () => Promise<AskHandle>; readonly onAsk: AskHandler } {
	const seen: AskHandle[] = [];
	const waiters = new Map<number, (handle: AskHandle) => void>();
	let taken = 0;
	return {
		seen,
		next: () => {
			const index = taken++;
			const ready = seen[index];
			if (ready) return Promise.resolve(ready);
			const { promise, resolve } = Promise.withResolvers<AskHandle>();
			waiters.set(index, resolve);
			return promise;
		},
		onAsk: (handle) => {
			const waiter = waiters.get(seen.length);
			waiters.delete(seen.length);
			seen.push(handle);
			waiter?.(handle);
		},
	};
}

describe("ask broker authentication and lifecycle", () => {
	test("every endpoint demands the bearer token kept in a 0600 token file, and health reports protocol 1", async () => {
		const broker = await open();
		expect(broker.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		expect((await stat(broker.tokenFile)).mode & 0o777).toBe(0o600);
		expect(await Bun.file(broker.tokenFile).text()).toBe(broker.token);
		expect(broker.token.length).toBeGreaterThanOrEqual(40);

		const missing = await call(broker, "/v1/health", { token: null });
		expect(missing.status).toBe(401);
		expect(missing.headers.get("www-authenticate")).toBe("Bearer");
		expect((await call(broker, "/v1/health", { token: `${broker.token}x` })).status).toBe(401);
		expect((await call(broker, "/v1/pending", { token: "short" })).status).toBe(401);
		const forged = await call(broker, "/v1/asks", {
			token: "forged",
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ prompt: "Which flag name does the contract mean?" }),
		});
		expect(forged.status).toBe(401);
		expect(broker.pending()).toEqual([]);

		const health = await call(broker, "/v1/health");
		expect(health.status).toBe(200);
		expect(await health.json()).toEqual({ ok: true, protocolVersion: 1, broker: "omp-dispatch" });
		expect(broker.stats()).toEqual({ healthChecks: 1, unauthorized: 4, asks: 0 });
		expect((await call(broker, "/v1/nowhere")).status).toBe(404);
		expect((await call(broker, "/v1/health", { method: "POST" })).status).toBe(405);
	});

	test("POST /v1/shutdown ends open streams and long polls, stops the server and deletes the token file", async () => {
		const broker = await open();
		const poll = call(broker, "/v1/pending?wait=30");
		const stream = await ask(broker, { askId: "held", prompt: "May I drop the requirement for Windows paths?" });
		const next = sseReader(stream);
		expect(await next()).toEqual({ kind: "keepalive" });
		const shutdown = await call(broker, "/v1/shutdown", { method: "POST" });
		expect(await shutdown.json()).toEqual({ ok: true, shuttingDown: true });
		let block = await next();
		while (block?.kind === "keepalive") block = await next();
		expect(block).toEqual({
			kind: "event",
			event: "error",
			data: { ok: false, id: "held", askId: "held", status: "error", error: "omp-dispatch broker is shutting down" },
		});
		expect(await next()).toBeNull();
		expect(await (await poll).json()).toMatchObject({ ok: true });
		expect(await broker.closed).toEqual({ tokenFileRemoved: true });
		expect(broker.isClosed()).toBe(true);
		expect(await Bun.file(broker.tokenFile).exists()).toBe(false);
		expect(await Bun.file(dirname(broker.tokenFile)).exists()).toBe(false);
		await expect(call(broker, "/v1/health")).rejects.toThrow();
		expect(await broker.close()).toEqual({ tokenFileRemoved: true });
	});

	test("close() cancels pending asks, removes the token file and is idempotent", async () => {
		const broker = await open();
		const pending = ask(broker, { askId: "sync", prompt: "Which flag name does the contract mean?" }, "application/json");
		await broker.waitPending(5_000);
		const report = await broker.close();
		expect(report).toEqual({ tokenFileRemoved: true });
		const response = await pending;
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({ status: "error", askId: "sync" });
		expect(broker.get("sync")?.record.state).toMatchObject({ kind: "cancelled", reason: "broker shutdown" });
		expect(await Bun.file(broker.tokenFile).exists()).toBe(false);
		expect(await broker.close()).toEqual(report);
		expect(broker.answer("sync", "late")).toEqual({ ok: false, error: { kind: "closed" } });
	});
});

describe("ask broker triage and answers", () => {
	test("tier 1 and tier 2 asks of one session are answered live over SSE between keepalives", async () => {
		const seen = handles();
		const broker = await open(seen.onAsk);
		const asks = [
			{ askId: "a1", body: { prompt: "Which flag name does the contract mean?" }, tier: "tier1_contract" },
			{ askId: "a2", body: { question: "The build fails on a compiler error in parse.ts." }, tier: "tier2_local_defect" },
		];
		for (const [index, item] of asks.entries()) {
			const response = await ask(broker, { askId: item.askId, ...item.body });
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("text/event-stream");
			expect(response.headers.get("cache-control")).toBe("no-cache");
			const next = sseReader(response);
			const handle = await seen.next();
			expect(handle.ask.record).toMatchObject({ id: item.askId, tier: item.tier, resolution: { kind: "live_reply" } });
			for (let count = 0; count < 3; count++) expect(await next()).toEqual({ kind: "keepalive" });
			expect(handle.reply(`Answer ${index + 1}`).ok).toBe(true);
			expect(await next()).toEqual({
				kind: "event",
				event: "answer",
				data: { ok: true, id: item.askId, askId: item.askId, status: "answered", answer: `Answer ${index + 1}` },
			});
			expect(await next()).toBeNull();
		}
		expect(broker.pending()).toEqual([]);
		expect(broker.get("a2")?.meta).toEqual({ sessionId: "omp-session-1", cwd: "/work/T1", objective: null });
		expect(broker.stats().asks).toBe(2);
		expect(await (await call(broker, "/v1/asks/a1")).json()).toMatchObject({
			ok: true,
			askId: "a1",
			status: "answered",
			answer: "Answer 1",
			tier: "tier1_contract",
		});
	});

	test("tier 3 asks reach the escalation callback, stay pending, and guardian asks refuse broker answers", async () => {
		const work = handles();
		const broker = await open(work.onAsk);
		const stream = ask(broker, { askId: "g1", prompt: "May I drop the requirement for Windows paths?", objective: "ship T1" });
		const handle = await work.next();
		expect(handle.ask.record).toMatchObject({ id: "g1", tier: "tier3_escalate", resolution: { kind: "escalate_asking" } });
		expect(handle.payload).toMatchObject({ askId: "g1", objective: "ship T1" });

		expect(await (await call(broker, "/v1/pending")).json()).toEqual({
			ok: true,
			pending: [
				expect.objectContaining({
					askId: "g1",
					status: "pending",
					prompt: "May I drop the requirement for Windows paths?",
					tier: "tier3_escalate",
					resolution: "escalate_asking",
					sessionId: "omp-session-1",
					objective: "ship T1",
				}),
			],
		});
		const refused = await call(broker, "/v1/asks/g1/answer", { method: "POST", body: JSON.stringify({ answer: "Sure." }) });
		expect(refused.status).toBe(409);
		expect(handle.reply("Sure.")).toEqual({ ok: false, error: { kind: "guardiansAnswer" } });
		expect(handle.cancel("the seat entered Asking").ok).toBe(true);
		expect(await sseEvents(await stream)).toEqual([
			{
				kind: "event",
				event: "cancelled",
				data: { ok: true, id: "g1", askId: "g1", status: "cancelled", reason: "the seat entered Asking" },
			},
		]);

		const hub = handles();
		const judge = await open(hub.onAsk, JUDGE);
		const hubStream = ask(judge, { askId: "h1", prompt: "Can we relax the acceptance criteria?" });
		expect((await hub.next()).ask.record.resolution).toEqual({ kind: "escalate_hub" });
		const answered = await call(judge, "/v1/asks/h1/answer", { method: "POST", body: JSON.stringify({ answer: "Keep them." }) });
		expect(await answered.json()).toEqual({ ok: true, id: "h1", askId: "h1", status: "answered" });
		expect(await sseEvents(await hubStream)).toEqual([
			{ kind: "event", event: "answer", data: { ok: true, id: "h1", askId: "h1", status: "answered", answer: "Keep them." } },
		]);
	});

	test("the declared constraint can only raise the tier", async () => {
		const seen = handles();
		const broker = await open(seen.onAsk);
		void ask(broker, { askId: "d1", prompt: "Which flag name does the contract mean?", declared: "scope" });
		expect((await seen.next()).ask.record).toMatchObject({ constraint: "scope", tier: "tier3_escalate" });
		void ask(broker, { askId: "d2", prompt: "The lint error persists.", declared: "contract" });
		expect((await seen.next()).ask.record).toMatchObject({ constraint: "localDefect", tier: "tier2_local_defect" });
	});

	test("pending asks are long-polled: a waiter wakes on arrival, answers at once when one is pending, and times out empty", async () => {
		const broker = await open();
		expect(await (await call(broker, "/v1/pending")).json()).toEqual({ ok: true, pending: [] });
		expect((await call(broker, "/v1/pending?wait=soon")).status).toBe(400);

		const emptyStart = performance.now();
		expect(await (await call(broker, "/v1/pending?wait=0.2")).json()).toEqual({ ok: true, pending: [] });
		expect(performance.now() - emptyStart).toBeGreaterThanOrEqual(150);

		const waiting = broker.waitPending(20_000);
		const polled = call(broker, "/v1/pending?wait=20");
		const arrivalStart = performance.now();
		void ask(broker, { askId: "p1", questions: [{ header: "Storage", question: "Which database does the contract mean?" }] });
		expect((await waiting).map((view) => view.record.id)).toEqual(["p1"]);
		expect(await (await polled).json()).toEqual({
			ok: true,
			pending: [expect.objectContaining({ askId: "p1", prompt: "Storage\nWhich database does the contract mean?" })],
		});
		expect(performance.now() - arrivalStart).toBeLessThan(5_000);

		const quickStart = performance.now();
		expect(await (await call(broker, "/v1/pending?wait=20")).json()).toEqual({
			ok: true,
			pending: [expect.objectContaining({ askId: "p1" })],
		});
		expect(performance.now() - quickStart).toBeLessThan(1_000);
	});

	test("DELETE cancels a pending ask and wakes its synchronous request; later answers conflict", async () => {
		const broker = await open();
		const waiting = ask(broker, { askId: "c1", prompt: "Which flag name does the contract mean?" }, "application/json");
		await broker.waitPending(5_000);
		const deleted = await call(broker, "/v1/asks/c1", { method: "DELETE" });
		expect(await deleted.json()).toEqual({ ok: true, id: "c1", askId: "c1", status: "cancelled" });
		const settled = await waiting;
		expect(settled.status).toBe(200);
		expect(await settled.json()).toEqual({ ok: true, id: "c1", askId: "c1", status: "cancelled", reason: "cancelled by client" });
		expect((await call(broker, "/v1/asks/c1/answer", { method: "POST", body: JSON.stringify({ answer: "late" }) })).status).toBe(409);
		expect(await (await call(broker, "/v1/asks/c1", { method: "DELETE" })).json()).toMatchObject({ status: "cancelled" });
		expect((await call(broker, "/v1/asks/ghost", { method: "DELETE" })).status).toBe(404);
		expect((await call(broker, "/v1/asks/ghost/answer", { method: "POST", body: JSON.stringify({ answer: "x" }) })).status).toBe(404);

		const answering = ask(broker, { askId: "c2", prompt: "Which flag name does the contract mean?" }, "application/json");
		await broker.waitPending(5_000);
		expect((await call(broker, "/v1/asks/c2/answer", { method: "POST", body: JSON.stringify({ answer: "  " }) })).status).toBe(400);
		expect((await call(broker, "/v1/asks/c2/answer", { method: "POST", body: "{" })).status).toBe(400);
		expect(broker.answer("c2", "Use --strict.").ok).toBe(true);
		expect(await (await answering).json()).toEqual({ ok: true, id: "c2", askId: "c2", status: "answered", answer: "Use --strict." });
	});

	test("asks without question text or with another protocol version are refused", async () => {
		const broker = await open();
		expect((await ask(broker, { askId: "e1", prompt: "   " })).status).toBe(400);
		expect((await ask(broker, { askId: "e2", questions: [] })).status).toBe(400);
		expect((await ask(broker, { askId: "e3", prompt: "Which flag?", protocolVersion: 2 })).status).toBe(400);
		expect((await call(broker, "/v1/asks", { method: "POST", body: "nope" })).status).toBe(400);
		expect(broker.stats().asks).toBe(0);
	});

	test("resubmitting an askId attaches to the same ask, and a settled ask replays its outcome", async () => {
		const seen = handles();
		const broker = await open(seen.onAsk);
		const first = await ask(broker, { askId: "r1", prompt: "Which flag name does the contract mean?" });
		await seen.next();
		const second = await ask(broker, { askId: "r1", prompt: "Which flag name does the contract mean?" });
		expect(seen.seen).toHaveLength(1);
		expect(broker.answer("r1", "Use --strict.").ok).toBe(true);
		const answer: SseBlock = { kind: "event", event: "answer", data: expect.objectContaining({ answer: "Use --strict." }) };
		expect(await sseEvents(first)).toEqual([answer]);
		expect(await sseEvents(second)).toEqual([answer]);
		expect(await sseEvents(await ask(broker, { askId: "r1", prompt: "Which flag name does the contract mean?" }))).toEqual([answer]);
		expect(broker.stats().asks).toBe(1);
	});

	test("an ask without an askId gets a generated one, and a failing handler cancels it instead of leaving the seat waiting", async () => {
		const broker = await open(() => {
			throw new Error("hub offline");
		});
		expect(await sseEvents(await ask(broker, { prompt: "Which flag name does the contract mean?" }))).toEqual([
			{
				kind: "event",
				event: "cancelled",
				data: expect.objectContaining({
					askId: expect.stringMatching(/^ask-[0-9a-f-]{36}$/),
					status: "cancelled",
					reason: "the ask handler failed: hub offline",
				}),
			},
		]);
	});
});
