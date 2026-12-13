import { describe, expect, test } from "bun:test";
import type { BrokerAskView } from "../src/ports/ask-broker.ts";
import {
	type BrokerAsks,
	EMPTY_OBSERVATION,
	heartbeat,
	type JudgeInput,
	judgeSeat,
	type OmpObservation,
	observeOmpSession,
	type SeatClock,
	summarizeSeat,
} from "../src/ports/omp-jsonl.ts";

const T0 = Date.UTC(2026, 11, 11, 0, 0, 0);
const at = (second: number) => new Date(T0 + second * 1_000).toISOString();
const say = (text: string) => ({ type: "text", text });
const call = (name: string, id: string, args: Record<string, unknown> = {}) => ({ type: "toolCall", name, id, arguments: args });
const user = (second: number, text = "go") => ({ type: "message", timestamp: at(second), message: { role: "user", content: [say(text)] } });
const assistant = (second: number, stopReason: string, content: unknown[], extra: Record<string, unknown> = {}) => ({
	type: "message",
	timestamp: at(second),
	message: { role: "assistant", stopReason, content, ...extra },
});
const result = (
	second: number,
	toolCallId: string | null,
	toolName: string,
	details: Record<string, unknown>,
	content: unknown[] = [],
) => ({
	type: "message",
	timestamp: at(second),
	message: { role: "toolResult", toolCallId, toolName, content, details },
});
const custom = (second: number, customType: string, data: unknown) => ({ type: "custom", customType, data, timestamp: at(second) });
const note = (second: number, customType: string, details: unknown, content: unknown = []) => ({
	type: "custom_message",
	customType,
	details,
	content,
	timestamp: at(second),
});
const jsonl = (...entries: unknown[]) => entries.map((entry) => JSON.stringify(entry)).join("\n");
const observe = (...entries: unknown[]) => observeOmpSession(jsonl(...entries));
const clock = (observation: OmpObservation, stallSeconds = 900, plus = 5): SeatClock => ({
	now: (observation.lastEventAt ?? T0) + plus * 1_000,
	since: T0,
	stallSeconds,
});
const NO_ASKS: BrokerAsks = { kind: "reachable", pending: [] };
const judge = (observation: OmpObservation, input: Partial<JudgeInput> = {}) =>
	judgeSeat({
		pane: { working: false, quietMs: 0, exited: null },
		observation,
		broker: NO_ASKS,
		baselineUsers: 0,
		clock: clock(observation),
		...input,
	});
const brokerAsk: BrokerAskView = {
	record: {
		id: "ask-1",
		seat: { ticketId: "T1", role: "owner", revision: 1 },
		seatKind: "work",
		question: "Which flag name does the contract mean?",
		constraint: "contract",
		tier: "tier1_contract",
		resolution: { kind: "live_reply" },
		askedAt: T0,
		state: { kind: "pending" },
	},
	meta: { sessionId: "s", cwd: "/w", objective: null },
};

describe("four-condition stop judgement", () => {
	test("a finished turn is done only when idle, past the baseline, terminally stopped, with no pending jobs or asks", () => {
		const finished = observe(user(1), assistant(2, "stop", [say("All tests pass.")]));
		expect(finished).toMatchObject({ userCount: 1, lastRole: "assistant", lastStopReason: "stop", lastEventAt: T0 + 2_000 });
		expect(judge(finished)).toEqual({ kind: "done", stopReason: "stop", text: "All tests pass." });
		expect(judge(observe(user(1), assistant(2, "length", [say("Truncated.")])))).toEqual({
			kind: "done",
			stopReason: "length",
			text: "Truncated.",
		});

		expect(judge(finished, { pane: { working: true, quietMs: 0, exited: null } })).toEqual({ kind: "working", pendingJobs: [] });
		expect(judge(finished, { baselineUsers: 1 })).toEqual({ kind: "idle" });
		expect(judge(finished, { broker: { kind: "reachable", pending: [brokerAsk] } })).toEqual({
			kind: "asking",
			asks: [{ source: "broker", ask: brokerAsk }],
		});
		const withJob = observe(
			user(1),
			assistant(2, "toolUse", [call("task", "t1", { i: "Run the suite" })]),
			result(3, "t1", "task", { async: { state: "running", jobId: "job-1", type: "task" } }),
			assistant(4, "stop", [say("Started the suite in the background.")]),
		);
		expect(judge(withJob)).toMatchObject({
			kind: "waiting_async",
			pendingJobs: [{ kind: "async", jobId: "job-1", summary: "Run the suite" }],
		});
		expect(judge(observe(user(1), assistant(2, "toolUse", [call("read", "r1")])))).toEqual({ kind: "idle" });
	});

	test("gone and exited panes take precedence over every other signal", () => {
		const finished = observe(user(1), assistant(2, "stop", [say("done")]));
		expect(judge(finished, { pane: null })).toEqual({ kind: "gone" });
		expect(
			judge(finished, { pane: { working: true, quietMs: 0, exited: 2 }, broker: { kind: "reachable", pending: [brokerAsk] } }),
		).toEqual({
			kind: "exited",
			code: 2,
		});
		expect(judge(EMPTY_OBSERVATION)).toEqual({ kind: "idle" });
	});

	test("TTSR aborted turns never finish, never error, and never replace the last reply", () => {
		const aborted = observe(
			user(1),
			assistant(2, "stop", [say("First answer.")]),
			user(3),
			assistant(4, "error", [], { errorMessage: "overloaded" }),
			assistant(5, "aborted", [say("partial text the rule cut off"), call("ask", "q1", { questions: [{ question: "Which?" }] })]),
		);
		expect(aborted).toMatchObject({ lastStopReason: "aborted", stopError: null, lastAssistantText: "First answer.", openAsks: [] });
		expect(judge(aborted)).toEqual({ kind: "idle_aborted" });
		const resumed = observeOmpSession(
			`${jsonl(user(1), assistant(2, "aborted", [say("cut")]))}\n${jsonl(assistant(3, "stop", [say("Final.")]))}`,
		);
		expect(judge(resumed)).toEqual({ kind: "done", stopReason: "stop", text: "Final." });
	});
});

describe("background jobs", () => {
	test("subagent_swarm jobs stay pending until a terminal fleet receipt, async-result or job_result settles them", () => {
		const swarm = [
			user(1),
			assistant(2, "toolUse", [call("subagent_swarm", "s1", { goal: "Refactor the parser" })]),
			result(3, "s1", "subagent_swarm", {
				async: { state: "running", jobId: "job-1", type: "task" },
				progress: [{ agent: "swarm:orchestrator" }],
			}),
			assistant(4, "stop", [say("The swarm is running.")]),
		];
		expect(observe(...swarm).pendingJobs).toEqual([
			{
				kind: "async",
				key: "s1",
				toolCallId: "s1",
				toolName: "subagent_swarm",
				jobId: "job-1",
				asyncType: "task",
				agent: "swarm:orchestrator",
				summary: "Refactor the parser",
				startedAt: T0 + 3_000,
			},
		]);
		expect(judge(observe(...swarm)).kind).toBe("waiting_async");
		expect(observe(...swarm, note(5, "fleet-receipt", { ref: "job-1", status: "running" })).pendingJobs).toHaveLength(1);
		expect(observe(...swarm, note(5, "fleet-receipt", { ref: "job-1", status: "done" })).pendingJobs).toEqual([]);

		const delivered = observe(...swarm, note(5, "async-result", { jobs: [{ jobId: "job-1", status: "completed" }] }));
		expect(delivered).toMatchObject({ pendingJobs: [], lastRole: "async_result", lastStopReason: null });
		expect(judge(delivered)).toEqual({ kind: "idle" });
		expect(
			judge(observe(...swarm, note(5, "async-result", { jobId: "job-1" }), assistant(6, "stop", [say("Merged the swarm output.")]))),
		).toEqual({
			kind: "done",
			stopReason: "stop",
			text: "Merged the swarm output.",
		});
		expect(observe(...swarm, custom(5, "job_result", { toolCallId: "s1" })).pendingJobs).toEqual([]);
		expect(observe(...swarm, custom(5, "job_result", { result: { details: { async: { jobId: "job-1" } } } })).pendingJobs).toEqual([]);
		expect(observe(...swarm, result(5, "w1", "wait", { jobs: [{ jobId: "job-1", status: "failed" }] })).pendingJobs).toEqual([]);
	});

	test("omp-actual-terminal PTY jobs count only while monitored or wake-armed, and notices settle them", () => {
		const started = [
			user(1),
			assistant(2, "toolUse", [call("bash", "b1", { command: "bun test --watch" })]),
			result(3, "b1", "bash", {
				operation: "bash",
				status: "running",
				running: true,
				job_id: "pty-1",
				on_exit: "none",
				command: "bun test --watch",
			}),
		];
		expect(observe(...started).pendingJobs).toEqual([]);
		const monitored = [...started, result(4, "m1", "monitor", { job_id: "pty-1", status: "started" })];
		expect(observe(...monitored).pendingJobs).toEqual([
			{
				kind: "terminal",
				key: "pty:pty-1",
				jobId: "pty-1",
				toolCallId: "b1",
				toolName: "bash",
				summary: "bun test --watch",
				startedAt: T0 + 3_000,
				monitored: true,
				wakeArmed: false,
			},
		]);
		const match = (returns: number) =>
			note(5, "omp-actual-terminal-notice", {
				notices: [{ job_id: "pty-1", kind: "monitor_match", body: { monitor: { returns, maxReturns: 3 } } }],
			});
		expect(observe(...monitored, match(0)).pendingJobs).toHaveLength(1);
		expect(observe(...monitored, match(2))).toMatchObject({ pendingJobs: [], lastRole: "terminal_notice", lastStopReason: null });
		const limitText = note(
			5,
			"omp-actual-terminal-notice",
			{
				notices: [
					{ job_id: "pty-1", kind: "monitor_match" },
					{ job_id: "pty-9", kind: "monitor_match" },
				],
			},
			[say("- job_id=pty-1 matched, limit reached, monitor ended\n- job_id=pty-9 matched")],
		);
		expect(observe(...monitored, limitText).pendingJobs).toEqual([]);
		expect(observe(...monitored, result(5, "m2", "monitor", { job_id: "pty-1", status: "error", code: "exited" })).pendingJobs).toEqual([]);
		expect(
			observe(...monitored, result(5, "k1", "kill_session", { operation: "kill_session", status: "killed", job_id: "pty-1" })).pendingJobs,
		).toEqual([]);
		expect(
			observe(...monitored, result(5, "l1", "list_sessions", { sessions: [{ job_id: "pty-1", running: false }] })).pendingJobs,
		).toEqual([]);

		const armed = [...started, result(4, "o1", "set_on_exit", { job_id: "pty-1", wake_armed: true })];
		expect(observe(...armed).pendingJobs).toMatchObject([{ kind: "terminal", jobId: "pty-1", wakeArmed: true, monitored: false }]);
		expect(observe(...armed, result(5, "o2", "set_on_exit", { job_id: "pty-1", on_exit: "none" })).pendingJobs).toEqual([]);
		const woke = observe(
			...armed,
			assistant(5, "stop", [say("Waiting for the build.")]),
			note(6, "omp-actual-terminal-notice", { notices: [{ job_id: "pty-1", kind: "exit_wake" }] }),
		);
		expect(woke).toMatchObject({ pendingJobs: [], lastRole: "terminal_notice", lastStopReason: null });
		expect(judge(woke)).toEqual({ kind: "idle" });
		expect(observe(...started, assistant(4, "toolUse", [call("wait", "w1")])).pendingJobs).toMatchObject([
			{ kind: "terminal", jobId: "pty-1" },
		]);
	});

	test("session_exit and session_activation drop the previous process's jobs and asks; only top-level subagents are reactivated", () => {
		const before = [
			user(1),
			assistant(2, "toolUse", [call("task", "t1"), call("ask", "q1", { questions: [{ question: "Which DB?" }] })]),
			result(3, "t1", "task", { async: { state: "running", jobId: "job-1" } }),
		];
		expect(observe(...before)).toMatchObject({ pendingJobs: [{ jobId: "job-1" }], openAsks: [{ toolCallId: "q1" }] });
		for (const boundary of ["session_exit", "session_activation"])
			expect(observe(...before, custom(4, boundary, {}))).toMatchObject({ pendingJobs: [], openAsks: [] });
		const restored = observe(
			...before,
			custom(4, "session_exit", {}),
			custom(5, "session_activation", {}),
			custom(6, "subagent_reactivation", "0-Orchestrator"),
			custom(6, "subagent_reactivation", "0-Orchestrator.1-Worker"),
		);
		expect(restored.pendingJobs).toEqual([{ kind: "restored", key: "0-Orchestrator", agentId: "0-Orchestrator", startedAt: T0 + 6_000 }]);
		expect(
			observe(
				...before,
				custom(4, "session_activation", {}),
				custom(5, "subagent_reactivation", "0-Orchestrator"),
				note(6, "fleet-receipt", { ref: "0-Orchestrator", status: "stopped" }),
			).pendingJobs,
		).toEqual([]);
	});
});

describe("failures, asks and heartbeats", () => {
	test("provider refusals and assistant stop errors exit early ahead of done and clear the stale reply", () => {
		const refused = observe(
			user(1),
			assistant(2, "stop", [say("Old reply.")]),
			custom(3, "provider_refusal", { errorMessage: "blocked by policy", recordedAt: T0 + 3_000 }),
		);
		expect(refused.stopError).toEqual({ kind: "provider_refusal", message: "blocked by policy" });
		const status = judge(refused);
		expect(status).toEqual({ kind: "error", error: { kind: "provider_refusal", message: "blocked by policy" } });
		expect(summarizeSeat(refused, NO_ASKS, status)).toMatchObject({
			lastAssistantText: "",
			stopErrorKind: "provider_refusal",
			errorMessage: "blocked by policy",
		});
		expect(heartbeat({ status, observation: refused, broker: NO_ASKS, clock: clock(refused), surfaceTail: "tail" })).toMatchObject({
			kind: "diagnostic",
			healthy: false,
			lastAssistantText: "",
			surfaceTail: "tail",
		});
		expect(observe(custom(1, "provider_refusal", {})).stopError).toEqual({ kind: "provider_refusal", message: "provider_refusal" });

		const stopError = observe(
			user(1),
			assistant(2, "stop", [say("Old reply.")]),
			result(3, "x", "bash", { source: "assistant_stop_error", upstreamError: " overloaded_error: 529 " }),
		);
		expect(judge(stopError)).toEqual({ kind: "error", error: { kind: "assistant_error", message: "overloaded_error: 529" } });
		expect(
			observe(
				custom(1, "provider_refusal", { errorMessage: "refused" }),
				result(2, "x", "bash", { source: "assistant_stop_error" }, [say("upstream text")]),
			).stopError,
		).toEqual({
			kind: "provider_refusal",
			message: "upstream text",
		});
		expect(judge(observe(user(1), assistant(2, "error", [say("partial")], { errorMessage: "rate limited" })))).toEqual({
			kind: "error",
			error: { kind: "assistant_error", message: "rate limited" },
		});
		expect(judge(stopError, { pane: { working: true, quietMs: 0, exited: null } }).kind).toBe("working");
		expect(observe(custom(1, "provider_refusal", {}), user(2)).stopError).toBeNull();
	});

	test("JSONL ask cards block only seats without a broker; an unreachable broker with an open JSONL ask is broker_down", () => {
		const asking = observe(
			user(1),
			assistant(2, "toolUse", [
				call("ask", "q1", { i: "Pick a database", questions: [{ id: "db", question: "Which DB?", options: [{ label: "pg" }] }] }),
			]),
		);
		const card = { toolCallId: "q1", intent: "Pick a database", questions: ["Which DB?"] };
		expect(asking.openAsks).toEqual([card]);
		expect(judge(asking, { broker: { kind: "none" } })).toEqual({ kind: "asking", asks: [{ source: "jsonl", ask: card }] });
		expect(judge(asking, { broker: { kind: "none" }, pane: { working: true, quietMs: 6_000, exited: null } }).kind).toBe("asking");
		expect(judge(asking, { broker: { kind: "none" }, pane: { working: true, quietMs: 100, exited: null } }).kind).toBe("working");
		expect(judge(asking, { pane: { working: true, quietMs: 6_000, exited: null } }).kind).toBe("working");
		expect(judge(asking, { broker: { kind: "unreachable", error: "connection refused" } })).toEqual({
			kind: "broker_down",
			error: "connection refused",
			asks: [card],
		});
		expect(judge(observe(user(1), assistant(2, "stop", [say("ok")])), { broker: { kind: "unreachable", error: "down" } }).kind).toBe(
			"done",
		);
		expect(observe(user(1), assistant(2, "toolUse", [call("ask", "q1", { html: "<form>x</form>" })])).openAsks).toEqual([
			{ toolCallId: "q1", intent: null, questions: ["<form>x</form>"] },
		]);
		expect(observe(user(1), assistant(2, "toolUse", [call("ask", "q1")]), result(3, "q1", "ask", {})).openAsks).toEqual([]);
	});

	test("healthy heartbeats are small pulses without surface or reply text; stalls and failures carry the full diagnosis", () => {
		const busy = observe(
			user(1),
			assistant(2, "toolUse", [call("task", "t1", { i: "Run the full suite" }), say("x".repeat(10_000))]),
			result(3, "t1", "task", { async: { state: "running", jobId: "job-1" } }),
		);
		const pane = { working: true, quietMs: 0, exited: null };
		const fresh = clock(busy, 900, 10);
		const working = judge(busy, { pane, clock: fresh });
		expect(working.kind).toBe("working");
		const pulse = heartbeat({ status: working, observation: busy, broker: NO_ASKS, clock: fresh, surfaceTail: "y".repeat(5_000) });
		expect(pulse).toEqual({
			kind: "pulse",
			healthy: true,
			status: "working",
			stalledSec: 10,
			pendingJobs: 1,
			openAsks: 0,
			lastEventAt: T0 + 3_000,
		});
		expect(JSON.stringify(pulse).length).toBeLessThanOrEqual(300);
		expect(Object.keys(pulse)).not.toContain("surfaceTail");
		expect(Object.keys(pulse)).not.toContain("lastAssistantText");

		const late = clock(busy, 900, 901);
		const stillWorking = judge(busy, { pane, clock: late });
		expect(stillWorking).toMatchObject({ kind: "working", pendingJobs: [{ jobId: "job-1" }] });
		expect(heartbeat({ status: stillWorking, observation: busy, broker: NO_ASKS, clock: late, surfaceTail: "last screen" })).toMatchObject({
			kind: "diagnostic",
			healthy: true,
			status: "working",
			stalledSec: 901,
			pendingJobs: [{ jobId: "job-1" }],
		});

		const hungForeground = observe(
			user(1),
			assistant(2, "toolUse", [call("bash", "b1", { command: "sleep 9999" }), say("x".repeat(10_000))]),
		);
		const lateForeground = clock(hungForeground, 900, 901);
		const stalled = judge(hungForeground, { pane, clock: lateForeground });
		expect(stalled).toMatchObject({ kind: "stalled", stalledSeconds: 901, working: true, pendingJobs: [] });
		const diagnosis = heartbeat({
			status: stalled,
			observation: hungForeground,
			broker: NO_ASKS,
			clock: lateForeground,
			surfaceTail: "last screen",
		});
		expect(diagnosis).toMatchObject({
			kind: "diagnostic",
			healthy: false,
			status: "stalled",
			stalledSec: 901,
			surfaceTail: "last screen",
			lastAssistantText: "x".repeat(10_000),
			pendingJobs: [],
			recentTools: [{ name: "bash", id: "b1" }],
			stopErrorKind: null,
			errorMessage: null,
		});
		const quiet = observe(user(1), assistant(2, "stop", [say("done")]));
		const idleLate = heartbeat({
			status: judge(quiet),
			observation: quiet,
			broker: NO_ASKS,
			clock: clock(quiet, 900, 1_000),
			surfaceTail: null,
		});
		expect(idleLate).toMatchObject({ kind: "diagnostic", healthy: true, status: "done" });
		expect(judge(EMPTY_OBSERVATION, { pane, clock: { now: T0 + 2_000_000, since: T0, stallSeconds: 900 } })).toMatchObject({
			kind: "stalled",
		});
	});

	test("long-running async wait jobs never stall past stallSeconds while pendingJobs is non-empty, whereas hung foreground bash still stalls", () => {
		const waitingOnBuild = observe(
			user(1),
			assistant(2, "toolUse", [call("bash", "b1", { command: "bun run engine:build" })]),
			result(3, "b1", "bash", {
				operation: "bash",
				status: "running",
				running: true,
				job_id: "pty-build",
				on_exit: "none",
				command: "bun run engine:build",
			}),
			assistant(4, "toolUse", [call("wait", "w1")]),
		);
		expect(waitingOnBuild.pendingJobs).toMatchObject([{ kind: "terminal", jobId: "pty-build" }]);
		const pastWindow = clock(waitingOnBuild, 600, 650);
		expect(judge(waitingOnBuild, { pane: { working: true, quietMs: 650_000, exited: null }, clock: pastWindow })).toMatchObject({
			kind: "working",
			pendingJobs: [{ kind: "terminal", jobId: "pty-build" }],
		});
		expect(judge(waitingOnBuild, { pane: { working: false, quietMs: 650_000, exited: null }, clock: pastWindow })).toMatchObject({
			kind: "waiting_async",
			pendingJobs: [{ kind: "terminal", jobId: "pty-build" }],
		});

		const hungForegroundBash = observe(user(1), assistant(2, "toolUse", [call("bash", "b1", { command: "bun run hang" })]));
		expect(hungForegroundBash.pendingJobs).toEqual([]);
		expect(
			judge(hungForegroundBash, {
				pane: { working: true, quietMs: 601_000, exited: null },
				clock: clock(hungForegroundBash, 600, 601),
			}),
		).toEqual({
			kind: "stalled",
			stalledSeconds: 601,
			working: true,
			pendingJobs: [],
		});
	});

	test("event times come from timestamp, recordedAt or message.timestamp; malformed lines are skipped", () => {
		const observation = observeOmpSession(
			[
				"not json",
				JSON.stringify({ type: "custom", customType: "other", data: { recordedAt: T0 + 7_000 } }),
				"",
				JSON.stringify({ type: "message", message: { role: "user", timestamp: T0 + 9_000, content: "hi" } }),
				"[1,2]",
			].join("\n"),
		);
		expect(observation).toMatchObject({ userCount: 1, lastEventAt: T0 + 9_000 });
		expect(observeOmpSession(jsonl(custom(1, "other", {}))).lastEventAt).toBe(T0 + 1_000);
		expect(observeOmpSession(jsonl(user(1), assistant(2, "stop", [say("abcdef")])), 3).lastAssistantText).toBe("def");
	});
});
