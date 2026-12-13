import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeRegistry, type Runtime } from "@botiverse/oar";
import { DEFAULT_CACHE_POLICIES } from "../src/domain/harness.ts";
import { bodyHash } from "../src/domain/identity.ts";
import type { Caller, PortInput, SeatBinding, Ticket } from "../src/domain/model.ts";
import type { ResolvedSeatProfile } from "../src/domain/profile.ts";
import { DEFAULT_RECOVERY_POLICY, planSeatStep, type SeatAttempts } from "../src/domain/recovery.ts";
import { routeSeat } from "../src/domain/routing.ts";
import type { SeatStop } from "../src/domain/seat-stop.ts";
import type { SeatOptions } from "../src/domain/workflow.ts";
import type { HostPort, SeatEnd, SeatLaunch, SeatMonitor, SeatTelemetry } from "../src/ports/contracts.ts";
import { type DispatchMcpServer, serveDispatchMcp } from "../src/ports/mcp-server.ts";
import { EMPTY_OBSERVATION, type OmpObservation, type PendingJob, type SeatStatus } from "../src/ports/omp-jsonl.ts";
import {
	createSeatRouter,
	EXTERNAL_SEAT_NOTE,
	type SeatRouter,
	type SeatRouterOptions,
	sessionIdOf,
	ternFailure,
} from "../src/ports/seat-router.ts";
import type { SeatLaunch as TernLaunch, TernOmpError, TernOmpHost, TernOmpSeat } from "../src/ports/tern-omp-host.ts";
import { callMcp, fakeRuntime, mcpCall, mcpUrl } from "./oar-fixture.ts";

const SHA = "e".repeat(40);
const repo = { owner: "acme", name: "dispatch" };
const nudge: SeatStop = { kind: "nudge", text: "Hand off with dispatch_submit or dispatch_escalate." };
const defaultProfile: ResolvedSeatProfile = { profile: { kind: "minimal" }, source: "workflow" };
let server: DispatchMcpServer;

beforeAll(async () => {
	server = await serveDispatchMcp();
});

afterAll(async () => {
	await server.close();
});

function meta(value: Readonly<Record<string, unknown>>): string {
	return `Deliver it.\n\n<!-- dispatch:meta ${JSON.stringify(value)} -->`;
}

function ticket(body: string, state = "Coding"): Ticket {
	return {
		id: "dispatch-7",
		revision: 3,
		issue: { repo, number: 7 },
		target: { repo, base: "main" },
		dependsOn: [],
		contract: { revision: 1, bodyHash: bodyHash(body), body },
		state,
		sessions: {},
		visits: { [state]: 1 },
		attempts: 0,
		started: true,
		pr: null,
		gates: {},
		checkGates: {},
		rulings: [],
		notes: [],
		terminal: null,
		ask: null,
		resumeMessage: null,
		suspension: null,
	};
}

function launch(body: string, seat: "work" | "judge", options: SeatOptions = {}): SeatLaunch {
	const subject = ticket(body, seat === "work" ? "Coding" : "Reviewing");
	return {
		agendaId: "agenda-1",
		ticketId: subject.id,
		revision: subject.revision,
		role: seat === "work" ? "owner" : "review",
		seat,
		agent: seat === "work" ? "dispatch-owner" : "dispatch-reviewer",
		cwd: tmpdir(),
		prompt: `You hold the ${seat} seat of dispatch-7.`,
		resume: null,
		ticket: subject,
		workspace: { kind: "base", target: subject.target },
		options,
		defaultProfile,
		overlay: null,
	};
}

describe("seat routing", () => {
	const routed = (seat: "work" | "judge", contract: string | null, options: SeatOptions = {}) =>
		routeSeat({
			seat,
			agent: seat === "work" ? "dispatch-owner" : "dispatch-reviewer",
			options,
			contract,
			defaults: { seat: { kind: "omp-tern" } },
			defaultProfile,
		});

	test("dispatch:meta outranks the workflow, which outranks the coordinator default, separately for work and judge seats", () => {
		const body = meta({
			harness: "oar",
			runtime: "antigravity",
			model: "gemini-4-hydrogen",
			agent: "careful-owner",
			tier: "critical",
			judge: { harness: "omp-inproc", cacheTtl: "1h" },
		});
		const workflow: SeatOptions = { harness: { kind: "omp-tern" }, model: "workflow-model", effort: "high" };
		expect(routed("work", body, workflow)).toEqual({
			ok: true,
			value: {
				seat: "work",
				agent: "careful-owner",
				harness: { kind: "oar", runtime: "antigravity", model: "gemini-4-hydrogen", effort: "high" },
				model: "gemini-4-hydrogen",
				effort: "high",
				tier: "critical",
				source: "meta",
				cachePolicy: DEFAULT_CACHE_POLICIES.work,
				profile: defaultProfile,
			},
		});
		expect(routed("judge", body, workflow)).toEqual({
			ok: true,
			value: {
				seat: "judge",
				agent: "dispatch-reviewer",
				harness: { kind: "omp-inproc" },
				model: "workflow-model",
				effort: "high",
				tier: "critical",
				source: "meta",
				cachePolicy: { ...DEFAULT_CACHE_POLICIES.judge, cacheTtl: "1h" },
				profile: defaultProfile,
			},
		});
		const plain = routed("judge", "Deliver it.", workflow);
		expect(plain.ok && [plain.value.source, plain.value.harness.kind, plain.value.tier]).toEqual(["workflow", "omp-tern", "standard"]);
		const bare = routed("work", null);
		expect(bare.ok && [bare.value.source, bare.value.harness.kind]).toEqual(["default", "omp-tern"]);
	});

	test("judge seats default to the 5-minute cache and work seats to the 1-hour cache", () => {
		const judge = routed("judge", "Deliver it.");
		const work = routed("work", "Deliver it.");
		expect(judge.ok && judge.value.cachePolicy).toEqual({
			cacheTtl: "5m",
			heartbeatSeconds: 120,
			stallSeconds: 600,
			contextBudgetTokens: 120_000,
		});
		expect(work.ok && work.value.cachePolicy).toEqual({
			cacheTtl: "1h",
			heartbeatSeconds: 240,
			stallSeconds: 900,
			contextBudgetTokens: 180_000,
		});
	});

	test("an invalid dispatch:meta routes no seat", () => {
		const invalid = routed("work", meta({ harness: "wezterm" }));
		expect(invalid.ok).toBe(false);
		if (!invalid.ok) expect(invalid.error.kind).toBe("invalidMeta");
	});
});

describe("seat recovery steps", () => {
	test("a provider refusal isolates the seat at once and never produces a stop reminder", () => {
		let attempts: SeatAttempts = {};
		for (let round = 0; round < 4; round++) {
			const plan = planSeatStep(nudge, { kind: "provider_refusal", message: "declined" }, attempts, 0);
			expect(plan.step.kind).toBe("isolate");
			attempts = plan.attempts;
		}
	});

	test("transient errors back off with doubling delays and escalate once the retry bound is spent", () => {
		let attempts: SeatAttempts = {};
		const delays: number[] = [];
		for (let round = 0; round < DEFAULT_RECOVERY_POLICY.maxTransientRetries; round++) {
			const plan = planSeatStep(nudge, { kind: "transient_error", message: "503" }, attempts, 0);
			if (plan.step.kind !== "recover" || plan.step.decision.kind !== "backoff_retry") throw new Error(JSON.stringify(plan.step));
			expect(plan.step.prompt).toContain("Dispatch resumed this seat in the same session after transient error");
			delays.push(plan.step.decision.delaySeconds);
			attempts = plan.attempts;
		}
		expect(delays).toEqual([5, 10, 20, 40, 80]);
		const spent = planSeatStep(nudge, { kind: "transient_error", message: "503" }, attempts, 0);
		expect(spent.step).toMatchObject({ kind: "escalate", failure: "transient_error" });
	});

	test("a rate limit waits for its reset and keeps the same session", () => {
		const plan = planSeatStep(nudge, { kind: "rate_limit", resetAt: 90_000 }, { rate_limit: 9 }, 0);
		expect(plan.step).toMatchObject({ kind: "recover", decision: { kind: "backoff_retry", failure: "rate_limit", delaySeconds: 90 } });
	});

	test("a plain exit without handoff is steered with the stop reminder until the stop policy abandons it", () => {
		const steered = planSeatStep(nudge, null, {}, 0);
		expect(steered.step).toMatchObject({ kind: "recover", decision: { kind: "steer" }, prompt: nudge.text });
		expect(planSeatStep({ kind: "abandon", reason: "three reminders spent" }, null, { no_handoff: 3 }, 0).step).toEqual({
			kind: "escalate",
			failure: "no_handoff",
			reason: "three reminders spent",
		});
		expect(planSeatStep({ kind: "release" }, { kind: "transient_error", message: "late" }, {}, 0).step).toEqual({ kind: "release" });
	});
});

type TernCalls = {
	starts: TernLaunch[];
	steers: string[];
	stops: string[];
	interrupts: string[];
	restores: { worktree: string; sessionFile: string; resumePromptFile: string | null | undefined }[];
};

function fakeTern(
	sessionFile: string,
	behavior: {
		interruptError?: TernOmpError;
		restoreOk?: boolean;
	} = {},
): {
	host: TernOmpHost;
	calls: TernCalls;
	steered: Promise<string>;
	set: (status: SeatStatus, observation?: OmpObservation) => void;
} {
	const calls: TernCalls = { starts: [], steers: [], stops: [], interrupts: [], restores: [] };
	const steered = Promise.withResolvers<string>();
	let current: SeatStatus = { kind: "working", pendingJobs: [] };
	let currentObservation: OmpObservation = EMPTY_OBSERVATION;
	let nextBlock = 41;
	const seat = (block: string): TernOmpSeat => ({
		block,
		sessionId: "tern-session",
		name: "seat",
		cwd: tmpdir(),
		brokerUrl: "http://127.0.0.1:1/ask",
		tokenFile: join(tmpdir(), "token"),
		brokerOwned: true,
		baselineUsers: 1,
		startedAt: 0,
		command: [],
	});
	const host: TernOmpHost = {
		start: async (input) => {
			calls.starts.push(input);
			return { ok: true, value: seat(String(nextBlock++)) };
		},
		seat: () => null,
		broker: () => null,
		inspect: async (block) => ({
			ok: true,
			value: { block, working: true, quietMs: 0, exited: null, keepOpen: true, sessionFile, cwd: tmpdir() },
		}),
		status: async (block) => ({
			ok: true,
			value: {
				seat: seat(block),
				pane: null,
				sessionFile,
				observation: currentObservation,
				status: current,
				heartbeat: {
					kind: "pulse",
					healthy: true,
					status: current.kind,
					stalledSec: 0,
					pendingJobs: currentObservation.pendingJobs.length,
					openAsks: 0,
					lastEventAt: null,
				},
			},
		}),
		steer: async (_block, file) => {
			calls.steers.push(file);
			steered.resolve(file);
			return { ok: true, value: { mode: "paste", bytes: 1, baselineUsers: 1 } };
		},
		interruptSubprocess: async (block) => {
			calls.interrupts.push(block);
			return { ok: false, error: behavior.interruptError ?? { kind: "unknownSeat", block } };
		},
		restoreSession: async (worktree, file, resumePromptFile) => {
			calls.restores.push({ worktree, sessionFile: file, resumePromptFile });
			return behavior.restoreOk
				? { ok: true, value: seat(String(nextBlock++)) }
				: { ok: false, error: { kind: "unknownSeat", block: "41" } };
		},
		stop: async (block) => {
			calls.stops.push(block);
			return { ok: true, value: { action: "kill_session", broker: { kind: "detached" } } };
		},
	};
	return {
		host,
		calls,
		steered: steered.promise,
		set: (status, observation = currentObservation) => {
			current = status;
			currentObservation = observation;
		},
	};
}

type Harness = {
	readonly router: SeatRouter;
	readonly executed: { caller: Caller; input: PortInput }[];
	readonly ended: Promise<{ seat: SeatBinding; end: SeatEnd }>;
	readonly inprocLaunches: SeatLaunch[];
	readonly tern: ReturnType<typeof fakeTern>;
};

function harness(
	overrides: {
		inproc?: boolean;
		runtime?: Runtime;
		stopping?: SeatRouterOptions["stopping"];
		sessionContent?: string;
		interruptError?: TernOmpError;
		restoreOk?: boolean;
	} = {},
): Harness {
	const dataDir = mkdtempSync(join(tmpdir(), "seat-router-"));
	const sessionFile = join(dataDir, "seat.jsonl");
	writeFileSync(sessionFile, overrides.sessionContent ?? `${JSON.stringify({ type: "session", id: "omp-session-1", cwd: dataDir })}\n`);
	const tern = fakeTern(sessionFile, {
		...(overrides.interruptError ? { interruptError: overrides.interruptError } : {}),
		...(overrides.restoreOk !== undefined ? { restoreOk: overrides.restoreOk } : {}),
	});
	const executed: { caller: Caller; input: PortInput }[] = [];
	const inprocLaunches: SeatLaunch[] = [];
	const ended = Promise.withResolvers<{ seat: SeatBinding; end: SeatEnd }>();
	const inproc: HostPort & SeatMonitor = {
		bind: () => ({ ok: false, error: { kind: "precondition", message: "fake" } }),
		launch: async (input) => {
			inprocLaunches.push(input);
			return { ok: true, value: { agentId: "Inproc1", sessionId: "inproc", sessionFile: join(dataDir, "inproc.jsonl"), jobId: "job" } };
		},
		agents: async () => ({ ok: true, value: null }),
		active: () => false,
		seated: () => false,
		finish: async () => ({ ok: true, value: null }),
		dispose: async () => {},
		seats: (): SeatTelemetry[] => [],
	};
	const router = createSeatRouter({
		dataDir,
		routing: { seat: { kind: "omp-tern" } },
		inproc: overrides.inproc ? inproc : null,
		tern: tern.host,
		...(overrides.runtime ? { oarRegistry: createRuntimeRegistry([overrides.runtime]) } : {}),
		mcp: async () => server,
		asks: () => {},
		askPending: () => null,
		guardians: false,
		extension: "/opt/omp-dispatch/index.ts",
		workspaces: {
			prepare: async () => ({ ok: true, value: { path: dataDir, base: "refs/remotes/origin/main", prior: null, tree: null } }),
			release: async () => ({ ok: true, value: null }),
			finish: async () => ({ ok: true, value: null }),
		},
		profiles: async (_cwd, name) => ({ ok: true, value: `PROFILE ${name}` }),
		execute: async (caller, input) => {
			executed.push({ caller, input });
			return { ok: true, value: { ticket: ticket("Deliver it.", "Reviewing") } };
		},
		ticketRevision: () => 3,
		stopping:
			overrides.stopping ??
			((_seat, handedOff, reminders) =>
				handedOff ? { kind: "release" } : reminders >= 3 ? { kind: "abandon", reason: "reminders spent" } : nudge),
		onExit: (seat, end) => ended.resolve({ seat, end }),
		onSeatError: () => {},
		pollMs: 10,
		sessionWaitMs: 2_000,
		recovery: { ...DEFAULT_RECOVERY_POLICY, backoffBaseSeconds: 0 },
	});
	return { router, executed, ended: ended.promise, inprocLaunches, tern };
}

describe("seat router", () => {
	test("omp-inproc seats run in the in-process host with the routed agent; the standalone router refuses them", async () => {
		const body = meta({ harness: "omp-inproc", agent: "careful-owner" });
		const inproc = harness({ inproc: true });
		expect((await inproc.router.launch(launch(body, "work"))).ok).toBe(true);
		expect(inproc.inprocLaunches.map((input) => input.agent)).toEqual(["careful-owner"]);
		expect(inproc.router.routed("dispatch-7", "owner")).toMatchObject({ harness: { kind: "omp-inproc" }, source: "meta" });
		const standalone = harness();
		const refused = await standalone.router.launch(launch(body, "work"));
		expect(refused).toEqual({
			ok: false,
			error: {
				kind: "unavailable",
				message: "omp-inproc seats run inside the omp --dispatch coordinator; route this seat to omp-tern or an OAR runtime",
			},
		});
		await inproc.router.dispose();
		await standalone.router.dispose();
	});

	test("an omp-tern seat starts a top-level omp with its route and Seat MCP, hands off through MCP and is released", async () => {
		const seat = harness();
		const launched = await seat.router.launch(launch(meta({ model: "sonnet", effort: "low" }), "work"));
		expect(launched.ok).toBe(true);
		const start = seat.tern.calls.starts[0]!;
		expect(start.ompArgs).toEqual(expect.arrayContaining(["--agent-name", "dispatch-owner", "--model", "sonnet", "--thinking", "low"]));
		expect(start.extensions).toEqual(["/opt/omp-dispatch/index.ts"]);
		expect(start.mcpServerUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[A-Za-z0-9_-]{43}$/);
		expect(seat.router.seats()).toEqual([
			expect.objectContaining({
				runtime: "omp-tern",
				source: "default",
				cachePolicy: DEFAULT_CACHE_POLICIES.work,
				worktree: expect.any(String),
			}),
		]);
		const reply = await mcpCall(start.mcpServerUrl!, "dispatch_submit", { branch: "dispatch-7", head: SHA, title: "T", body: "Closes #7" });
		expect(reply.isError).toBe(false);
		expect(seat.executed).toEqual([
			{
				caller: expect.objectContaining({ kind: "seat", ticketId: "dispatch-7", role: "owner", revision: 3, sessionId: "omp-session-1" }),
				input: { op: "submit", ticketId: "dispatch-7", revision: 3, branch: "dispatch-7", head: SHA, title: "T", body: "Closes #7" },
			},
		]);
		seat.tern.set({ kind: "done", stopReason: "stop", text: "submitted" });
		expect(await seat.ended).toEqual({
			seat: { ticketId: "dispatch-7", role: "owner", revision: 3 },
			end: { kind: "handedOff", cleanupError: null },
		});
		expect(seat.tern.calls.steers).toEqual([]);
		expect(seat.tern.calls.stops).toEqual(["41"]);
	});

	test("an omp-tern provider refusal ends the seat without any steer or reminder", async () => {
		const seat = harness();
		expect((await seat.router.launch(launch("Deliver it.", "work"))).ok).toBe(true);
		seat.tern.set({ kind: "error", error: { kind: "provider_refusal", message: "content policy" } });
		const { end } = await seat.ended;
		expect(end.kind).toBe("providerRefusal");
		expect(seat.tern.calls.steers).toEqual([]);
		expect(seat.tern.calls.stops).toEqual(["41"]);
	});

	test("an omp-tern turn that stops without a handoff is steered with the stop reminder", async () => {
		const seat = harness();
		expect((await seat.router.launch(launch("Deliver it.", "work"))).ok).toBe(true);
		seat.tern.set({ kind: "done", stopReason: "stop", text: "I think it is done." });
		expect(await Bun.file(await seat.tern.steered).text()).toBe(nudge.text);
		await seat.router.dispose();
		expect((await seat.ended).end).toEqual({ kind: "abandoned", reason: "the seat host shut down" });
	});

	test("one ticket routes its work seat to an OAR runtime and its judge seat to Tern through dispatch:meta", async () => {
		const seen: SeatTelemetry[][] = [];
		let router: SeatRouter | null = null;
		const fake = fakeRuntime(async (turn) => {
			seen.push([...(router?.seats() ?? [])]);
			await callMcp(turn, "dispatch_submit", { branch: "dispatch-7", head: SHA, title: "T", body: "Closes #7" });
			return { kind: "completed" };
		});
		const seat = harness({ runtime: fake.runtime });
		router = seat.router;
		const body = meta({ harness: "oar", runtime: "fake", judge: { harness: "omp-tern" } });
		expect((await seat.router.launch(launch(body, "work"))).ok).toBe(true);
		expect(await seat.ended).toEqual({
			seat: { ticketId: "dispatch-7", role: "owner", revision: 3 },
			end: { kind: "handedOff", cleanupError: null },
		});
		const url = mcpUrl(fake.opened[0]!);
		expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[A-Za-z0-9_-]{43}$/);
		expect(JSON.stringify(fake.opened[0]!.mcpServers)).not.toMatch(/authorization|token|headers/i);
		expect(fake.inputs[0]).toStartWith("PROFILE dispatch-owner\n\nYou hold the work seat of dispatch-7.");
		expect(fake.inputs[0]).toContain(EXTERNAL_SEAT_NOTE);
		expect(seen[0]).toEqual([expect.objectContaining({ runtime: "oar:fake", source: "meta", seat: "work" })]);
		expect(seat.executed[0]?.input).toMatchObject({ op: "submit", ticketId: "dispatch-7", revision: 3 });
		expect((await seat.router.launch(launch(body, "judge"))).ok).toBe(true);
		expect(seat.tern.calls.starts).toHaveLength(1);
		expect(seat.router.routed("dispatch-7", "review")).toMatchObject({
			harness: { kind: "omp-tern" },
			source: "meta",
			cachePolicy: DEFAULT_CACHE_POLICIES.judge,
		});
		await seat.router.dispose();
	});

	test("an OAR provider refusal is isolated without a reminder; a transient failure resumes the same session", async () => {
		const refused = fakeRuntime(async () => ({ kind: "failed", failure: "model_refused", reason: "declined" }));
		const refusing = harness({ runtime: refused.runtime });
		expect((await refusing.router.launch(launch(meta({ harness: "oar", runtime: "fake" }), "work"))).ok).toBe(true);
		expect((await refusing.ended).end).toMatchObject({ kind: "providerRefusal" });
		expect(refused.inputs).toHaveLength(1);

		let turns = 0;
		const flaky = fakeRuntime(async (turn) => {
			if (turns++ === 0) return { kind: "failed", failure: "overloaded", reason: "503" };
			await callMcp(turn, "dispatch_submit", { branch: "dispatch-7", head: SHA, title: "T", body: "Closes #7" });
			return { kind: "completed" };
		});
		const recovering = harness({ runtime: flaky.runtime });
		expect((await recovering.router.launch(launch(meta({ harness: "oar", runtime: "fake" }), "work"))).ok).toBe(true);
		expect((await recovering.ended).end).toEqual({ kind: "handedOff", cleanupError: null });
		expect(flaky.opened).toHaveLength(1);
		expect(flaky.inputs).toHaveLength(2);
		expect(flaky.inputs[1]).toStartWith("Dispatch resumed this seat in the same session after transient error");
	});

	test("sessionIdOf and omp-tern launch extract session id past omp 19.5.1 leading title header lines", async () => {
		const dataDir = mkdtempSync(join(tmpdir(), "seat-router-title-"));
		const titleFirst = [
			JSON.stringify({ type: "title", v: 1, title: "Dispatch rework" }),
			JSON.stringify({
				type: "session",
				version: 3,
				id: "019d8000-0000-7000-8000-000000000999",
				timestamp: "2026-12-12T12:08:53.000Z",
				cwd: dataDir,
			}),
			JSON.stringify({ type: "message", timestamp: "2026-12-12T12:08:54.000Z", message: { role: "user", content: "go" } }),
		].join("\n");
		const file = join(dataDir, "title-first.jsonl");
		writeFileSync(file, `${titleFirst}\n`);
		expect(await sessionIdOf(file)).toBe("019d8000-0000-7000-8000-000000000999");

		const badFile = join(dataDir, "bad.jsonl");
		writeFileSync(badFile, `not-json\n${JSON.stringify({ type: "session", id: "ignored" })}\n`);
		expect(await sessionIdOf(badFile)).toBeNull();

		const lateFile = join(dataDir, "late.jsonl");
		writeFileSync(
			lateFile,
			`${JSON.stringify({ type: "message", message: { role: "user", content: "go" } })}\n${JSON.stringify({ type: "session", id: "late" })}\n`,
		);
		expect(await sessionIdOf(lateFile)).toBeNull();

		const seat = harness({ sessionContent: `${titleFirst}\n` });
		const launched = await seat.router.launch(launch("Deliver it.", "work"));
		if (!launched.ok) throw new Error(JSON.stringify(launched.error));
		expect(launched.value.sessionId).toBe("019d8000-0000-7000-8000-000000000999");
		const start = seat.tern.calls.starts[0]!;
		const reply = await mcpCall(start.mcpServerUrl!, "dispatch_submit", { branch: "dispatch-7", head: SHA, title: "T", body: "Closes #7" });
		expect(reply.isError).toBe(false);
		expect(seat.executed[0]?.caller).toMatchObject({ kind: "seat", sessionId: "019d8000-0000-7000-8000-000000000999" });
		await seat.router.dispose();
	});

	test("ternFailure treats stalled status with pendingJobs as running, and omp_foreground refusal with pendingJobs never escalates to restoreSession", async () => {
		const buildJob: PendingJob = {
			kind: "terminal",
			key: "pty:pty-build",
			jobId: "pty-build",
			toolCallId: "b1",
			toolName: "bash",
			summary: "bun run engine:build",
			startedAt: 1_000,
			monitored: false,
			wakeArmed: false,
		};
		expect(ternFailure({ kind: "stalled", stalledSeconds: 650, working: true, pendingJobs: [buildJob] }, 650_000, 600)).toBe("running");
		expect(ternFailure({ kind: "stalled", stalledSeconds: 650, working: true, pendingJobs: [] }, 650_000, 600)).toEqual({
			kind: "stalled_process",
			stalledSeconds: 650,
		});

		const ompForeground: TernOmpError = {
			kind: "interruptRefused",
			block: "41",
			reason: "omp_foreground",
			foreground: { pid: 100, name: "19.5.1", argv: ["omp", "--no-title"] },
		};
		const waiting = harness({ interruptError: ompForeground, restoreOk: true });
		expect((await waiting.router.launch(launch("Deliver it.", "work"))).ok).toBe(true);
		waiting.tern.set(
			{ kind: "stalled", stalledSeconds: 650, working: true, pendingJobs: [] },
			{ ...EMPTY_OBSERVATION, pendingJobs: [buildJob] },
		);
		await Bun.sleep(60);
		expect(waiting.tern.calls.interrupts.length).toBeGreaterThanOrEqual(2);
		expect(waiting.tern.calls.restores).toEqual([]);
		await waiting.router.dispose();

		const trulyStalled = harness({ interruptError: ompForeground, restoreOk: true });
		expect((await trulyStalled.router.launch(launch("Deliver it.", "work"))).ok).toBe(true);
		trulyStalled.tern.set({ kind: "stalled", stalledSeconds: 650, working: true, pendingJobs: [] }, EMPTY_OBSERVATION);
		const deadline = Date.now() + 2_000;
		while (trulyStalled.tern.calls.restores.length === 0 && Date.now() < deadline) await Bun.sleep(10);
		expect(trulyStalled.tern.calls.interrupts).toHaveLength(1);
		expect(trulyStalled.tern.calls.restores).toHaveLength(1);
		expect(trulyStalled.tern.calls.restores[0]?.resumePromptFile).toBeUndefined();
		await trulyStalled.router.dispose();
	});
});
