import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
	createRuntimeRegistry,
	defineRuntime,
	type Event,
	type FailedTurn,
	type Runtime,
	type RuntimeEventBody,
	RuntimeFailureError,
	type SessionOptions,
	type TurnOutcome,
	UnsupportedOptionError,
	utcInstantFromDate,
} from "@botiverse/oar";
import { createSessionKernel, sealSession } from "@botiverse/oar/kernel";
import type { PortInput } from "../src/domain/model.ts";
import type { SeatStop } from "../src/domain/seat-stop.ts";
import { type DispatchMcpServer, type HubTools, type McpRegistration, serveDispatchMcp } from "../src/ports/mcp-server.ts";
import { type OarSeatOptions, openOarHub, openOarSeat, seatFailureOf } from "../src/ports/oar-host.ts";

type Turn = {
	readonly input: string;
	readonly options: SessionOptions;
	readonly signal: AbortSignal;
	readonly emit: (events: readonly RuntimeEventBody[]) => void;
};
type Fake = { readonly runtime: Runtime; readonly opened: SessionOptions[]; readonly inputs: string[] };

const SHA = "b".repeat(40);
const cwd = mkdtempSync(join(tmpdir(), "oar-host-"));
let server: DispatchMcpServer;

function fakeRuntime(script: (turn: Turn) => Promise<TurnOutcome>, refuse?: (options: SessionOptions) => void): Fake {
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

async function callMcp(turn: Turn, name: string, args: Readonly<Record<string, unknown>>): Promise<string> {
	const entry = turn.options.mcpServers?.[0];
	if (entry === undefined || !("url" in entry)) throw new Error("no http MCP server attached");
	const callId = `call-${name}`;
	turn.emit([{ kind: "tool_call_started", callId, tool: `mcp_${entry.name}_${name}`, server: entry.name, toolName: name }]);
	const response = await fetch(entry.url, {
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
	turn.emit([{ kind: "tool_call_ended", callId, result: body.result.isError ? "failed" : "ok" }]);
	return body.result.content.map((part) => part.text).join("");
}

function hubTools(statusCalls: string[]): HubTools {
	return {
		status: async () => {
			statusCalls.push("status");
			return { ok: true, value: JSON.stringify({ lifecycle: "active", tickets: [] }) };
		},
		tickets: async () => ({ ok: true, value: "[]" }),
		read: async (ticketId) => ({ ok: true, value: ticketId }),
		execute: async () => ({ ok: true, value: "{}" }),
		answerAsk: async () => ({ ok: true, value: "answered" }),
	};
}

type SeatFixture = {
	readonly registration: McpRegistration;
	readonly submitted: PortInput[];
	readonly stop: (reminders: number) => SeatStop;
	readonly options: (fake: Fake) => OarSeatOptions;
};

function seatFixture(): SeatFixture {
	const submitted: PortInput[] = [];
	const registration = server.register({
		kind: "work",
		seat: { ticketId: "T1", role: "coder", revision: 2 },
		tools: {
			seat: async () => ({ ok: true, value: "seat" }),
			execute: async (input) => {
				submitted.push(input);
				return { ok: true, value: JSON.stringify({ ok: true }) };
			},
		},
	});
	const stop = (reminders: number): SeatStop =>
		submitted.length > 0
			? { kind: "release" }
			: reminders >= 3
				? { kind: "abandon", reason: "reminders spent" }
				: { kind: "nudge", text: `continue, reminder ${reminders + 1}` };
	return {
		registration,
		submitted,
		stop,
		options: (fake) => ({
			registry: createRuntimeRegistry([fake.runtime]),
			harness: { kind: "oar", runtime: "fake" },
			cwd,
			mcp: registration.entry,
			brief: "Implement ticket T1 and hand off with dispatch_submit.",
			stop,
		}),
	};
}

beforeAll(async () => {
	server = await serveDispatchMcp();
});

afterAll(async () => {
	await server.close();
});

describe("session options", () => {
	test("open, reopen, and resume attach only the credential-free MCP entry and send the brief as a plain user prompt", async () => {
		const registration = server.register({ kind: "hub", tools: hubTools([]) });
		const fake = fakeRuntime(async (turn) => {
			turn.emit([{ kind: "text_delta", text: "ack" }]);
			return { kind: "completed" };
		});
		const registry = createRuntimeRegistry([fake.runtime]);
		const mcpServers: SessionOptions["mcpServers"] = [{ name: "dispatch", type: "http", url: registration.url }];
		const opened = await openOarHub({
			registry,
			harness: { kind: "oar", runtime: "fake", control: "userPromptMcp" },
			cwd,
			mcp: registration.entry,
		});
		if (!opened.ok) throw new Error(JSON.stringify(opened.error));
		const hub = opened.value;
		expect(await hub.wake("Dispatch woke you: read dispatch_status.")).toEqual({ kind: "completed", text: "ack" });
		const first = hub.sessionId();
		expect(await hub.reopen()).toEqual({ ok: true, value: null });
		expect(hub.sessionId()).toBe(first);
		await hub.dispose();
		const resumed = await openOarHub({
			registry,
			harness: { kind: "oar", runtime: "fake", control: "userPromptMcp", model: "m-low", effort: "low" },
			cwd,
			mcp: registration.entry,
			resume: "saved-session",
		});
		if (!resumed.ok) throw new Error(JSON.stringify(resumed.error));
		await resumed.value.dispose();
		expect(fake.opened).toEqual([
			{ cwd, mcpServers },
			{ cwd, mcpServers, resume: first },
			{ cwd, mcpServers, resume: "saved-session", model: "m-low", effort: "low" },
		]);
		expect(fake.inputs).toEqual(["Dispatch woke you: read dispatch_status."]);
		server.unregister(registration.id);
	});

	test("open failures surface as typed errors", async () => {
		const registration = server.register({ kind: "hub", tools: hubTools([]) });
		const harness = { kind: "oar", runtime: "fake", control: "userPromptMcp" } as const;
		const open = (refuse: (options: SessionOptions) => void) =>
			openOarHub({
				registry: createRuntimeRegistry([fakeRuntime(async () => ({ kind: "completed" }), refuse).runtime]),
				harness,
				cwd,
				mcp: registration.entry,
			});
		expect(await open(() => {})).toMatchObject({ ok: true });
		expect(
			await open(() => {
				throw new RuntimeFailureError("auth", "not signed in", { credential: "missing" });
			}),
		).toEqual({
			ok: false,
			error: {
				kind: "runtimeFailure",
				failure: { failureClass: "auth", reason: "not signed in", failure: { kind: "provider_refusal", message: "auth: not signed in" } },
			},
		});
		expect(
			await open(() => {
				throw new UnsupportedOptionError("mcpServers", "no session MCP");
			}),
		).toEqual({ ok: false, error: { kind: "refusedOption", option: "mcpServers", message: "no session MCP" } });
		expect(
			await openOarHub({ registry: createRuntimeRegistry([]), harness: { ...harness, runtime: "claude" }, cwd, mcp: registration.entry }),
		).toEqual({ ok: false, error: { kind: "unknownRuntime", runtime: "claude", known: [] } });
		server.unregister(registration.id);
	});
});

describe("failure mapping", () => {
	const now = Date.parse("2026-12-11T00:00:00.000Z");
	const failed = (failure: Exclude<FailedTurn["failure"], "quota" | "auth">, reason: string): FailedTurn => ({
		kind: "failed",
		failure,
		reason,
	});

	test("quota and rate limits back off on the reset time when it lies ahead", () => {
		const ahead = utcInstantFromDate(new Date(now + 3_600_000));
		const behind = utcInstantFromDate(new Date(now - 60_000));
		if (ahead === null || behind === null) throw new Error("instant");
		expect(seatFailureOf({ kind: "failed", failure: "quota", reason: "Individual quota reached", resetsAt: ahead }, null, now)).toEqual({
			kind: "rate_limit",
			resetAt: now + 3_600_000,
		});
		expect(seatFailureOf({ kind: "failed", failure: "quota", reason: "q", resetsAt: behind }, null, now)).toEqual({
			kind: "rate_limit",
			resetAt: null,
		});
		expect(seatFailureOf({ kind: "failed", failure: "quota", reason: "q" }, null, now)).toEqual({ kind: "rate_limit", resetAt: null });
		expect(seatFailureOf(failed("rate_limited", "slow down"), null, now)).toEqual({ kind: "rate_limit", resetAt: null });
	});

	test("auth, model availability, and refusals are provider refusals; provider hiccups are transient; exits keep their code", () => {
		expect(seatFailureOf({ kind: "failed", failure: "auth", reason: "token expired", credential: "rejected" }, null, now)).toEqual({
			kind: "provider_refusal",
			message: "auth: token expired",
		});
		for (const failure of ["model_unavailable", "model_refused", "input_too_large", "invalid_request", "billing"] as const)
			expect(seatFailureOf(failed(failure, "no"), null, now)).toEqual({ kind: "provider_refusal", message: `${failure}: no` });
		for (const failure of ["overloaded", "provider", "unknown", "limit_reached"] as const)
			expect(seatFailureOf(failed(failure, "hiccup"), null, now)).toEqual({ kind: "transient_error", message: `${failure}: hiccup` });
		expect(seatFailureOf(failed("runtime_exited", "gone"), 137, now)).toEqual({ kind: "process_exited", code: 137, signal: null });
	});
});

describe("hub runner", () => {
	test("a wake turn calls dispatch_status through the bound MCP server and reports telemetry", async () => {
		const statusCalls: string[] = [];
		const registration = server.register({ kind: "hub", tools: hubTools(statusCalls) });
		const events: Event["kind"][] = [];
		const fake = fakeRuntime(async (turn) => {
			const status = await callMcp(turn, "dispatch_status", {});
			turn.emit([
				{ kind: "usage", usage: { context: { tokens: 1200, contextWindow: 200_000, percent: 0.6 } } },
				{ kind: "text_delta", text: status },
			]);
			return { kind: "completed" };
		});
		const opened = await openOarHub({
			registry: createRuntimeRegistry([fake.runtime]),
			harness: { kind: "oar", runtime: "fake", control: "userPromptMcp" },
			cwd,
			mcp: registration.entry,
			observe: (event) => events.push(event.kind),
		});
		if (!opened.ok) throw new Error(JSON.stringify(opened.error));
		const hub = opened.value;
		const before = Date.now();
		expect(await hub.wake("Call dispatch_status.")).toEqual({
			kind: "completed",
			text: JSON.stringify({ lifecycle: "active", tickets: [] }),
		});
		expect(statusCalls).toEqual(["status"]);
		const telemetry = hub.telemetry();
		expect(telemetry).toMatchObject({
			runtime: "fake",
			status: "idle",
			context: { tokens: 1200, contextWindow: 200_000, percent: 0.6 },
			tools: [{ state: "ended", callId: "call-dispatch_status", tool: "mcp_dispatch_dispatch_status", result: "ok" }],
			exit: null,
		});
		expect(telemetry.lastEventAt).toBeGreaterThanOrEqual(before);
		expect(events).toContain("tool_call_started");
		expect(events).toContain("turn_ended");
		await hub.dispose();
		expect(hub.telemetry().exit).toEqual({ code: 0 });
		expect(await hub.wake("again")).toMatchObject({ kind: "rejected", code: "runtime_exited" });
		server.unregister(registration.id);
	});

	test("a failed wake turn reports the mapped seat failure", async () => {
		const registration = server.register({ kind: "hub", tools: hubTools([]) });
		const resetsAt = utcInstantFromDate(new Date(Date.now() + 600_000));
		if (resetsAt === null) throw new Error("instant");
		const fake = fakeRuntime(async () => ({ kind: "failed", failure: "quota", reason: "Individual quota reached", resetsAt }));
		const opened = await openOarHub({
			registry: createRuntimeRegistry([fake.runtime]),
			harness: { kind: "oar", runtime: "fake", control: "userPromptMcp" },
			cwd,
			mcp: registration.entry,
		});
		if (!opened.ok) throw new Error(JSON.stringify(opened.error));
		expect(await opened.value.wake("wake")).toEqual({
			kind: "failed",
			text: "",
			failure: {
				failureClass: "quota",
				reason: "Individual quota reached",
				failure: { kind: "rate_limit", resetAt: Date.parse(resetsAt) },
			},
		});
		await opened.value.dispose();
		server.unregister(registration.id);
	});
});

describe("seat runner", () => {
	test("a turn that ends without handoff is nudged until the seat submits through MCP", async () => {
		const seat = seatFixture();
		const fake = fakeRuntime(async (turn) => {
			if (turn.input.startsWith("continue"))
				await callMcp(turn, "dispatch_submit", { branch: "t1", head: SHA, title: "T1", body: "Closes #1" });
			return { kind: "completed" };
		});
		const opened = await openOarSeat(seat.options(fake));
		if (!opened.ok) throw new Error(JSON.stringify(opened.error));
		expect(await opened.value.run()).toEqual({ kind: "released", reminders: 1 });
		expect(fake.inputs).toEqual(["Implement ticket T1 and hand off with dispatch_submit.", "continue, reminder 1"]);
		expect(seat.submitted).toEqual([
			{ op: "submit", ticketId: "T1", revision: 2, branch: "t1", head: SHA, title: "T1", body: "Closes #1" },
		]);
		await opened.value.dispose();
		server.unregister(seat.registration.id);
	});

	test("a seat that never hands off is abandoned once the reminders are spent", async () => {
		const seat = seatFixture();
		const fake = fakeRuntime(async () => ({ kind: "completed" }));
		const opened = await openOarSeat(seat.options(fake));
		if (!opened.ok) throw new Error(JSON.stringify(opened.error));
		expect(await opened.value.run()).toEqual({ kind: "abandoned", reason: "reminders spent", reminders: 3 });
		expect(fake.inputs.slice(1)).toEqual(["continue, reminder 1", "continue, reminder 2", "continue, reminder 3"]);
		await opened.value.dispose();
		server.unregister(seat.registration.id);
	});

	test("a provider refusal is never nudged, and a handoff before a failure still releases the seat", async () => {
		const refusing = seatFixture();
		const refused = fakeRuntime(async () => ({ kind: "failed", failure: "model_refused", reason: "declined" }));
		const first = await openOarSeat(refusing.options(refused));
		if (!first.ok) throw new Error(JSON.stringify(first.error));
		expect(await first.value.run()).toEqual({
			kind: "failed",
			reminders: 0,
			failure: {
				failureClass: "model_refused",
				reason: "declined",
				failure: { kind: "provider_refusal", message: "model_refused: declined" },
			},
		});
		expect(refused.inputs).toHaveLength(1);
		await first.value.dispose();
		server.unregister(refusing.registration.id);

		const handing = seatFixture();
		const late = fakeRuntime(async (turn) => {
			await callMcp(turn, "dispatch_submit", { branch: "t1", head: SHA, title: "T1", body: "Closes #1" });
			return { kind: "failed", failure: "overloaded", reason: "503" };
		});
		const second = await openOarSeat(handing.options(late));
		if (!second.ok) throw new Error(JSON.stringify(second.error));
		expect(await second.value.run()).toEqual({ kind: "released", reminders: 0 });
		await second.value.dispose();
		server.unregister(handing.registration.id);
	});

	test("interrupt aborts the running turn and the seat reports it was interrupted", async () => {
		const seat = seatFixture();
		const started = Promise.withResolvers<void>();
		const fake = fakeRuntime(async (turn) => {
			const aborted = Promise.withResolvers<void>();
			turn.signal.addEventListener("abort", () => aborted.resolve());
			await aborted.promise;
			return { kind: "completed" };
		});
		const opened = await openOarSeat({ ...seat.options(fake), observe: (event) => event.kind === "turn_started" && started.resolve() });
		if (!opened.ok) throw new Error(JSON.stringify(opened.error));
		const running = opened.value.run();
		await started.promise;
		expect(opened.value.telemetry().status).toBe("running");
		expect(await opened.value.interrupt()).toEqual({ ok: true, value: null });
		expect(await running).toEqual({ kind: "interrupted", reminders: 0 });
		expect(opened.value.telemetry().status).toBe("idle");
		expect(await opened.value.interrupt()).toMatchObject({ ok: false, error: { code: "no_active_turn" } });
		await opened.value.dispose();
		server.unregister(seat.registration.id);
	});
});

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

function configDigest(): Readonly<Record<string, string | null>> {
	return Object.fromEntries(
		AGY_CONFIG.map((file) => [file, existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : null]),
	);
}

test.skipIf(process.env.OMP_DISPATCH_AGY_E2E !== "1")(
	"real agy acp through OAR calls dispatch_status on the hub binding without touching AGY configuration",
	async () => {
		const before = configDigest();
		const log: Readonly<Record<string, unknown>>[] = [];
		const live = await serveDispatchMcp({ log: (entry) => log.push(entry) });
		const statusCalls: string[] = [];
		const registration = live.register({ kind: "hub", tools: hubTools(statusCalls) });
		const workspace = mkdtempSync(join(tmpdir(), "oar-agy-e2e-"));
		const kinds: string[] = [];
		const opened = await openOarHub({
			harness: { kind: "oar", runtime: "antigravity", control: "userPromptMcp", model: "gemini-4-hydrogen", effort: "low" },
			cwd: workspace,
			mcp: registration.entry,
			observe: (event) => kinds.push(event.kind),
		});
		if (!opened.ok) throw new Error(JSON.stringify(opened.error));
		const hub = opened.value;
		try {
			const report = await hub.wake(
				"You are the Dispatch hub. Call the dispatch_status tool of the dispatch MCP server exactly once, with no arguments. After it returns, reply with the single word DONE.",
			);
			const telemetry = hub.telemetry();
			console.log(JSON.stringify({ report, telemetry, log }, null, 1));
			expect(report.kind).toBe("completed");
			expect(statusCalls.length).toBeGreaterThanOrEqual(1);
			expect(log).toContainEqual(expect.objectContaining({ tool: "dispatch_status", outcome: "ok", binding: registration.id }));
			expect(telemetry.lastEventAt).not.toBeNull();
			expect(kinds).toContain("turn_ended");
		} finally {
			await hub.dispose();
			await live.close();
		}
		expect(hub.telemetry().exit).not.toBeNull();
		expect(configDigest()).toEqual(before);
	},
	300_000,
);
