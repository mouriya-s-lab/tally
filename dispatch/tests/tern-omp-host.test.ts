import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { SeatBinding } from "../src/domain/model.ts";
import type { AskSource } from "../src/domain/triage.ts";
import { startAskBroker } from "../src/ports/ask-broker.ts";
import { type CommandRunner, createTernOmpHost, type SeatLaunch, spawnCommand, type TernOmpHost } from "../src/ports/tern-omp-host.ts";

const SEAT: SeatBinding = { ticketId: "T1", role: "owner", revision: 1 };
const SOURCE: AskSource = { seat: SEAT, seatKind: "work", guardians: true };
const MODEL = "futureppo-pool/nemotron-3-ultra-550b-a55b";
const ALLOWED_FLAGS = ["--cwd", "--keep-open", "--json", "--no-title", "--afk-solver", "--extension", "--model", "--restore"];
const everyCall: string[][] = [];

type FakePane = {
	pane: number;
	cwd: string;
	working: boolean;
	quiet_ms: number;
	exited: number | null;
	keep_open: boolean;
	omp_session_file: string | null;
};
type FakeProcess = { pid: number; name: string; argv: string[] } | null;

function fakeTern() {
	const calls: string[][] = [];
	const panes = new Map<string, FakePane>();
	const sessions = new Map<string, string>();
	const failing = new Set<string>();
	const tree: { child: FakeProcess; foreground: FakeProcess } = { child: null, foreground: null };
	let onKey: (key: string) => void = () => undefined;
	let nextId = 7_001;
	const out = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
	const run: CommandRunner = async (argv) => {
		calls.push([...argv]);
		everyCall.push([...argv]);
		const [, command = "", ...rest] = argv;
		if (failing.has(command)) return { exitCode: 1, stdout: "", stderr: `${command} failed` };
		switch (command) {
			case "new": {
				const session = String(nextId++);
				const block = String(nextId++);
				panes.set(block, {
					pane: Number(block),
					cwd: rest[3] ?? "",
					working: false,
					quiet_ms: 0,
					exited: null,
					keep_open: true,
					omp_session_file: null,
				});
				sessions.set(session, block);
				return out({ session: Number(session), tab: nextId++, block: Number(block) });
			}
			case "inspect":
				return out({ panes: [...panes.values()], sessions: [...sessions.keys()].map((id) => ({ id: Number(id), tabs: [] })) });
			case "process":
				return out({ pane: Number(rest[0]), child: tree.child, group: tree.foreground?.pid ?? 0, foreground: tree.foreground });
			case "send":
				if (rest[1] === "keys") onKey(rest[2] ?? "");
				return out({ block: Number(rest[0]) });
			case "close":
				panes.delete(rest[0] ?? "");
				for (const [session, block] of sessions) if (block === rest[0]) sessions.delete(session);
				return out({});
			case "kill": {
				const block = sessions.get(rest[1] ?? "");
				sessions.delete(rest[1] ?? "");
				if (block) panes.delete(block);
				return out({ session: Number(rest[1]) });
			}
			default:
				return { exitCode: 2, stdout: "", stderr: `unknown command ${command}` };
		}
	};
	return {
		calls,
		panes,
		sessions,
		tree,
		run,
		fail: (command: string) => failing.add(command),
		keys: (handler: (key: string) => void) => {
			onKey = handler;
		},
		pane: (block: string) => panes.get(block)!,
		named: (command: string) => calls.filter((argv) => argv[1] === command),
	};
}

const omp = (pid: number) => ({ pid, name: "19.4.11", argv: ["omp", "--no-title"] });
const health = async (url: string, tokenFile: string) =>
	(await fetch(`${url}/v1/health`, { headers: { authorization: `Bearer ${await Bun.file(tokenFile).text()}` } })).status;
const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const userLine = (text: string) => line({ type: "message", timestamp: new Date().toISOString(), message: { role: "user", content: text } });
const stopLine = (text: string) =>
	line({
		type: "message",
		timestamp: new Date().toISOString(),
		message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
	});
const runningJobLines = () =>
	line({
		type: "message",
		message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "task", id: "t1", arguments: {} }] },
	}) +
	line({
		type: "message",
		message: {
			role: "toolResult",
			toolCallId: "t1",
			toolName: "task",
			content: [],
			details: { async: { state: "running", jobId: "job-1" } },
		},
	});

let dir = "";
beforeEach(async () => {
	dir = await mkdtemp("/tmp/omp-dispatch-host-");
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

async function started(host: TernOmpHost, overrides: Partial<SeatLaunch> = {}) {
	const result = await host.start({ name: "T1-owner", cwd: dir, promptFile: null, source: SOURCE, ...overrides });
	if (!result.ok) throw new Error(JSON.stringify(result.error));
	return result.value;
}

describe("tern omp seat launch", () => {
	test("start runs native omp in its own Tern session, bound to a dedicated broker, with no restriction on the seat", async () => {
		const fake = fakeTern();
		const host = createTernOmpHost({ run: fake.run, settleMs: 0 });
		const prompt = join(dir, "brief.md");
		await Bun.write(prompt, "Implement T1.");
		const seat = await started(host, {
			promptFile: prompt,
			ompArgs: ["--model", MODEL],
			extensions: ["/opt/bridge/dispatch-bridge.ts"],
			mcpServerUrl: "http://127.0.0.1:7777/mcp/binding",
		});
		const [launch = []] = fake.calls;
		expect(launch).toEqual([
			"tern",
			"new",
			"session",
			"T1-owner",
			"--cwd",
			dir,
			"--keep-open",
			"--json",
			"--",
			"env",
			"-u",
			"OMP_AFK_SOLVER_TOKEN",
			`OMP_AFK_SOLVER_TOKEN_FILE=${seat.tokenFile}`,
			"OMP_DISPATCH_MCP_URL=http://127.0.0.1:7777/mcp/binding",
			"omp",
			"--no-title",
			"--afk-solver",
			seat.brokerUrl,
			"--extension",
			"/opt/bridge/dispatch-bridge.ts",
			"--model",
			MODEL,
			`@${prompt}`,
		]);
		expect(launch.filter((arg) => arg.startsWith("--") && arg !== "--").every((flag) => ALLOWED_FLAGS.includes(flag))).toBe(true);
		expect(seat).toMatchObject({ block: "7002", sessionId: "7001", cwd: dir, brokerOwned: true, baselineUsers: 0 });
		expect(seat.brokerUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		expect(await health(seat.brokerUrl, seat.tokenFile)).toBe(200);
		expect(host.broker(seat.block)?.url).toBe(seat.brokerUrl);

		const plain = await started(host, { name: "T1-reviewer" });
		expect(fake.calls[1]?.slice(9)).toEqual([
			"env",
			"-u",
			"OMP_AFK_SOLVER_TOKEN",
			`OMP_AFK_SOLVER_TOKEN_FILE=${plain.tokenFile}`,
			"omp",
			"--no-title",
			"--afk-solver",
			plain.brokerUrl,
		]);
		expect(plain.tokenFile).not.toBe(seat.tokenFile);
		for (const block of [seat.block, plain.block]) expect((await host.stop(block, { killSession: true, force: true })).ok).toBe(true);
	});

	test("a failed launch closes the broker it started, and a missing brief never reaches tern", async () => {
		const fake = fakeTern();
		fake.fail("new");
		const host = createTernOmpHost({ run: fake.run, settleMs: 0 });
		const failed = await host.start({ name: "T1-owner", cwd: dir, promptFile: null, source: SOURCE });
		expect(failed).toMatchObject({ ok: false, error: { kind: "ternFailed", exitCode: 1, output: "new failed" } });
		const tokenFile = fake.calls[0]?.find((arg) => arg.startsWith("OMP_AFK_SOLVER_TOKEN_FILE="))?.split("=")[1] ?? "";
		expect(tokenFile).not.toBe("");
		expect(await Bun.file(tokenFile).exists()).toBe(false);

		const missing = await host.start({ name: "T1-owner", cwd: dir, promptFile: join(dir, "absent.md"), source: SOURCE });
		expect(missing).toEqual({ ok: false, error: { kind: "promptMissing", path: join(dir, "absent.md") } });
		expect(fake.calls).toHaveLength(1);
	});
});

describe("tern omp seat observation", () => {
	test("every status poll re-reads omp_session_file from tern inspect, across a cold start and a session-move", async () => {
		const fake = fakeTern();
		const host = createTernOmpHost({ run: fake.run, settleMs: 0 });
		const seat = await started(host);
		const pane = fake.pane(seat.block);
		const status = async () => {
			const report = await host.status(seat.block, { stallSeconds: 900 });
			if (!report.ok) throw new Error(JSON.stringify(report.error));
			return report.value;
		};
		expect(await status()).toMatchObject({ sessionFile: null, status: { kind: "idle" }, observation: { userCount: 0 } });

		const first = join(dir, "first.jsonl");
		pane.omp_session_file = first;
		expect(await status()).toMatchObject({ sessionFile: first, status: { kind: "idle" } });
		await Bun.write(first, userLine("go") + stopLine("Answer from the first file."));
		expect((await status()).status).toEqual({ kind: "done", stopReason: "stop", text: "Answer from the first file." });

		const moved = join(dir, "moved", "session.jsonl");
		await Bun.write(moved, userLine("go") + runningJobLines());
		pane.omp_session_file = moved;
		const report = await status();
		expect(report).toMatchObject({
			sessionFile: moved,
			status: { kind: "waiting_async" },
			heartbeat: { kind: "pulse", status: "waiting_async", pendingJobs: 1 },
		});
		expect(fake.named("inspect")).toHaveLength(4);

		const ask = await fetch(`${seat.brokerUrl}/v1/asks`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${await Bun.file(seat.tokenFile).text()}`,
				"content-type": "application/json",
				accept: "text/event-stream",
			},
			body: JSON.stringify({
				protocolVersion: 1,
				askId: "a1",
				sessionId: "s",
				cwd: dir,
				prompt: "Which flag name does the contract mean?",
			}),
		});
		expect((await status()).status).toMatchObject({ kind: "asking", asks: [{ source: "broker", ask: { record: { id: "a1" } } }] });
		expect(host.broker(seat.block)?.answer("a1", "Use --strict.").ok).toBe(true);
		expect(await ask.text()).toContain("event: answer");

		pane.exited = 3;
		expect((await status()).status).toEqual({ kind: "exited", code: 3 });
		expect((await host.stop(seat.block, { killSession: true })).ok).toBe(true);
	});
});

describe("tern omp seat recovery and stop", () => {
	test("stop refuses a working seat or one with pending jobs unless forced, then closes the pane before the broker", async () => {
		const fake = fakeTern();
		const host = createTernOmpHost({ run: fake.run, settleMs: 0 });
		const seat = await started(host);
		const pane = fake.pane(seat.block);
		pane.working = true;
		expect(await host.stop(seat.block)).toEqual({
			ok: false,
			error: { kind: "activeSeat", block: seat.block, working: true, pendingJobs: [] },
		});
		pane.working = false;
		pane.omp_session_file = join(dir, "busy.jsonl");
		await Bun.write(pane.omp_session_file, userLine("go") + runningJobLines());
		expect(await host.stop(seat.block, { killSession: true })).toMatchObject({
			ok: false,
			error: { kind: "activeSeat", working: false, pendingJobs: [{ kind: "async", jobId: "job-1" }] },
		});
		expect([...fake.named("close"), ...fake.named("kill")]).toEqual([]);
		expect(await health(seat.brokerUrl, seat.tokenFile)).toBe(200);

		expect(await host.stop(seat.block, { killSession: true, force: true })).toEqual({
			ok: true,
			value: { action: "kill_session", broker: { kind: "closed", report: { tokenFileRemoved: true } } },
		});
		expect(fake.named("kill")).toEqual([["tern", "kill", "session", seat.sessionId]]);
		expect(await Bun.file(seat.tokenFile).exists()).toBe(false);
		expect(host.seat(seat.block)).toBeNull();
		expect(await host.status(seat.block, { stallSeconds: 900 })).toEqual({ ok: false, error: { kind: "unknownSeat", block: seat.block } });

		const idle = await started(host);
		expect(await host.stop(idle.block)).toMatchObject({ ok: true, value: { action: "close" } });
		expect(fake.named("close")).toEqual([["tern", "close", idle.block]]);

		const vanished = await started(host);
		fake.panes.delete(vanished.block);
		fake.sessions.clear();
		expect(await host.stop(vanished.block, { killSession: true })).toMatchObject({
			ok: true,
			value: { action: "already_gone", broker: { kind: "closed" } },
		});

		const shared = await startAskBroker({ source: SOURCE });
		if (!shared.ok) throw new Error(shared.error.message);
		const bound = await started(host, { broker: shared.value });
		expect(bound).toMatchObject({ brokerOwned: false, brokerUrl: shared.value.url });
		expect(await host.stop(bound.block)).toMatchObject({ ok: true, value: { broker: { kind: "detached" } } });
		expect(await health(shared.value.url, shared.value.tokenFile)).toBe(200);
		await shared.value.close();
	});

	test("steer pastes the brief, presses Return and moves the stop baseline past the stale reply", async () => {
		const fake = fakeTern();
		const host = createTernOmpHost({ run: fake.run, settleMs: 0 });
		const seat = await started(host);
		const pane = fake.pane(seat.block);
		pane.omp_session_file = join(dir, "session.jsonl");
		await Bun.write(pane.omp_session_file, userLine("go") + stopLine("Stopped without a handoff."));
		const steerFile = join(dir, "steer.md");
		await Bun.write(steerFile, "Submit the handoff now.");
		expect(await host.steer(seat.block, steerFile)).toEqual({ ok: true, value: { mode: "paste", bytes: 23, baselineUsers: 1 } });
		expect(fake.named("send")).toEqual([
			["tern", "send", seat.block, "paste", "Submit the handoff now.", "--json"],
			["tern", "send", seat.block, "keys", "Return", "--json"],
		]);
		const before = await host.status(seat.block, { stallSeconds: 900 });
		expect(before).toMatchObject({ ok: true, value: { status: { kind: "idle" } } });
		await Bun.write(
			pane.omp_session_file,
			userLine("go") + stopLine("Stopped without a handoff.") + userLine("Submit the handoff now.") + stopLine("Handoff submitted."),
		);
		expect(await host.status(seat.block, { stallSeconds: 900 })).toMatchObject({
			ok: true,
			value: { status: { kind: "done", text: "Handoff submitted." } },
		});

		const large = join(dir, "large.md");
		await Bun.write(large, "x".repeat(5_000));
		expect(await host.steer(seat.block, large)).toMatchObject({ ok: true, value: { mode: "file_pointer", bytes: 5_000 } });
		expect(fake.named("send").at(-2)?.[4]).toContain(large);
		pane.exited = 1;
		expect(await host.steer(seat.block, steerFile)).toEqual({ ok: false, error: { kind: "paneExited", block: seat.block, code: 1 } });
		expect((await host.stop(seat.block, { killSession: true })).ok).toBe(true);
	});

	test("interruptSubprocess checks the process tree and only interrupts a stuck external subprocess, never omp", async () => {
		const fake = fakeTern();
		const host = createTernOmpHost({ run: fake.run, settleMs: 0 });
		const seat = await started(host);
		const keys = () => fake.named("send").map((argv) => argv[4]);

		fake.tree.child = omp(10);
		fake.tree.foreground = omp(10);
		expect(await host.interruptSubprocess(seat.block)).toMatchObject({
			ok: false,
			error: { kind: "interruptRefused", reason: "omp_foreground" },
		});
		fake.tree.foreground = { pid: 11, name: "19.4.11", argv: ["/usr/local/bin/omp", "--print"] };
		expect(await host.interruptSubprocess(seat.block)).toMatchObject({ ok: false, error: { reason: "omp_foreground" } });
		fake.tree.foreground = null;
		expect(await host.interruptSubprocess(seat.block)).toMatchObject({ ok: false, error: { reason: "no_foreground" } });
		expect(keys()).toEqual([]);

		const stuck = { pid: 20, name: "bun", argv: ["bun", "test"] };
		fake.tree.foreground = stuck;
		fake.keys((key) => {
			if (key === "Ctrl-c") fake.tree.foreground = fake.tree.child;
		});
		expect(await host.interruptSubprocess(seat.block)).toEqual({
			ok: true,
			value: { foreground: stuck, sent: ["Escape", "Ctrl-c"], cleared: true },
		});
		fake.tree.foreground = stuck;
		fake.keys((key) => {
			if (key === "Escape") fake.tree.foreground = fake.tree.child;
		});
		expect(await host.interruptSubprocess(seat.block)).toEqual({ ok: true, value: { foreground: stuck, sent: ["Escape"], cleared: true } });
		fake.tree.foreground = stuck;
		fake.keys(() => undefined);
		expect(await host.interruptSubprocess(seat.block)).toEqual({
			ok: true,
			value: { foreground: stuck, sent: ["Escape", "Ctrl-c"], cleared: false },
		});
		expect(keys()).toEqual(["Escape", "Ctrl-c", "Escape", "Escape", "Ctrl-c"]);
		expect((await host.stop(seat.block, { killSession: true, force: true })).ok).toBe(true);
	});

	test("restoreSession retires the old session and restores in the same worktree on the same broker without passing a prompt", async () => {
		const fake = fakeTern();
		const host = createTernOmpHost({ run: fake.run, settleMs: 0 });
		const first = await started(host, { ompArgs: ["--model", MODEL] });
		const sessionFile = join(dir, "session.jsonl");
		await Bun.write(sessionFile, userLine("go") + userLine("continue") + stopLine("Crashed after this."));
		const pane = fake.pane(first.block);
		pane.omp_session_file = sessionFile;
		pane.exited = 137;

		const restored = await host.restoreSession(dir, sessionFile);
		if (!restored.ok) throw new Error(JSON.stringify(restored.error));
		expect(fake.named("kill")).toEqual([["tern", "kill", "session", first.sessionId]]);
		expect(fake.calls.at(-1)?.slice(13)).toEqual([
			"omp",
			"--no-title",
			"--afk-solver",
			first.brokerUrl,
			"--model",
			MODEL,
			"--restore",
			sessionFile,
		]);
		expect(restored.value).toMatchObject({
			cwd: dir,
			brokerUrl: first.brokerUrl,
			tokenFile: first.tokenFile,
			brokerOwned: true,
			baselineUsers: 2,
		});
		expect(host.seat(first.block)).toBeNull();
		expect(await health(first.brokerUrl, first.tokenFile)).toBe(200);
		fake.pane(restored.value.block).omp_session_file = sessionFile;
		expect(await host.status(restored.value.block, { stallSeconds: 900 })).toMatchObject({ ok: true, value: { status: { kind: "idle" } } });

		expect(await host.restoreSession(join(dir, "elsewhere"), sessionFile)).toMatchObject({
			ok: false,
			error: { kind: "unknownWorktree" },
		});
		expect((await host.stop(restored.value.block, { killSession: true, force: true })).ok).toBe(true);
		expect(await Bun.file(first.tokenFile).exists()).toBe(false);
	});

	test("restoreSession strips --fork and omits @prompt while keeping seat flags and profile args", async () => {
		const fake = fakeTern();
		const host = createTernOmpHost({
			run: fake.run,
			settleMs: 0,
			askSolverExtensions: async () => ({ ok: true, value: ["/opt/ask-ng/index.ts"] }),
			allowedTools: async () => ({ ok: true, value: ["read", "bash"] }),
		});
		const brief = join(dir, "brief.md");
		await Bun.write(brief, "Initial brief.");
		const priorFile = join(dir, "prior.jsonl");
		const sessionFile = join(dir, "session.jsonl");
		await Bun.write(sessionFile, userLine("go"));
		const first = await started(host, {
			promptFile: brief,
			extensions: ["/opt/bridge/dispatch-bridge.ts"],
			profile: { profile: { kind: "minimal" }, seat: "work" },
			ompArgs: [
				"--approval-mode",
				"yolo",
				"--session-dir",
				join(dir, "sessions"),
				"--agent-name",
				"dispatch-owner",
				"--append-system-prompt",
				join(dir, "profile.md"),
				"--model",
				MODEL,
				"--fork",
				priorFile,
				`--fork=${priorFile}`,
			],
		});

		const restored = await host.restoreSession(dir, sessionFile, join(dir, "missing-resume.md"));
		if (!restored.ok) throw new Error(JSON.stringify(restored.error));
		const restoredArgv = fake.calls.at(-1) ?? [];
		const ompSlice = restoredArgv.slice(restoredArgv.indexOf("omp"));
		expect(ompSlice).toEqual([
			"omp",
			"--no-title",
			"--no-extensions",
			"--extension",
			"/opt/ask-ng/index.ts",
			"--no-skills",
			"--tools=read,bash,dispatch_seat,dispatch_submit,dispatch_escalate",
			"--afk-solver",
			first.brokerUrl,
			"--extension",
			"/opt/bridge/dispatch-bridge.ts",
			"--approval-mode",
			"yolo",
			"--session-dir",
			join(dir, "sessions"),
			"--agent-name",
			"dispatch-owner",
			"--append-system-prompt",
			join(dir, "profile.md"),
			"--model",
			MODEL,
			"--restore",
			sessionFile,
		]);
		expect(ompSlice.some((arg) => arg === "--fork" || arg.startsWith("--fork="))).toBe(false);
		expect(ompSlice.some((arg) => arg.startsWith("@"))).toBe(false);
		expect((await host.stop(restored.value.block, { killSession: true, force: true })).ok).toBe(true);

		const directRestore = await started(host, {
			promptFile: join(dir, "missing-brief.md"),
			restore: sessionFile,
			ompArgs: ["--fork", priorFile, "--model", MODEL],
		});
		const directArgv = fake.calls.at(-1) ?? [];
		const directOmp = directArgv.slice(directArgv.indexOf("omp"));
		expect(directOmp).toEqual(["omp", "--no-title", "--afk-solver", directRestore.brokerUrl, "--model", MODEL, "--restore", sessionFile]);
		expect((await host.stop(directRestore.block, { killSession: true, force: true })).ok).toBe(true);
	});
});

const realTern =
	process.env.OMP_DISPATCH_TERN_SMOKE === "1" &&
	Bun.which("tern") !== null &&
	Bun.which("omp") !== null &&
	(await spawnCommand(["tern", "inspect", "--json"])).exitCode === 0;

describe("real tern smoke", () => {
	test.skipIf(!realTern)(
		"a real Tern seat runs omp against its own broker, passes the start health check, and stops without leftovers",
		async () => {
			const work = await mkdtemp("/tmp/omp-dispatch-smoke-");
			const host = createTernOmpHost({
				run: (argv) => {
					everyCall.push([...argv]);
					return spawnCommand(argv);
				},
			});
			const launched = await host.start({
				name: "omp-dispatch-smoke",
				cwd: work,
				promptFile: null,
				source: SOURCE,
				ompArgs: ["--session-dir", join(work, "sessions"), "--model", MODEL],
			});
			if (!launched.ok) throw new Error(JSON.stringify(launched.error));
			const seat = launched.value;
			const broker = host.broker(seat.block);
			try {
				const poll = () => host.status(seat.block, { stallSeconds: 900 });
				const deadline = Date.now() + 60_000;
				let report = await poll();
				while (Date.now() < deadline && (broker?.stats().healthChecks === 0 || !report.ok || report.value.sessionFile === null)) {
					await Bun.sleep(250);
					report = await poll();
				}
				expect(broker?.stats()).toMatchObject({ unauthorized: 0 });
				expect(broker?.stats().healthChecks).toBeGreaterThanOrEqual(1);
				if (!report.ok) throw new Error(JSON.stringify(report.error));
				expect(report.value.pane).toMatchObject({ exited: null, keepOpen: true });
				expect(report.value.sessionFile).toContain("omp-dispatch-smoke-");
				expect(report.value.status.kind).toBe("idle");
				expect(report.value.heartbeat.kind).toBe("pulse");
				expect(await host.interruptSubprocess(seat.block)).toMatchObject({ ok: false, error: { reason: "omp_foreground" } });
			} finally {
				const stopped = await host.stop(seat.block, { killSession: true, force: true });
				const after: unknown = JSON.parse((await spawnCommand(["tern", "inspect", "--json"])).stdout);
				const sessions =
					typeof after === "object" && after !== null && "sessions" in after && Array.isArray(after.sessions) ? after.sessions : [];
				await rm(work, { recursive: true, force: true });
				expect(stopped).toEqual({
					ok: true,
					value: { action: "kill_session", broker: { kind: "closed", report: { tokenFileRemoved: true } } },
				});
				expect(
					sessions.some(
						(session) => typeof session === "object" && session !== null && "id" in session && String(session.id) === seat.sessionId,
					),
				).toBe(false);
				expect(await Bun.file(seat.tokenFile).exists()).toBe(false);
				expect(broker?.isClosed()).toBe(true);
			}
		},
		120_000,
	);
});

afterAll(() => {
	expect(everyCall.length).toBeGreaterThan(0);
	expect(everyCall.filter((argv) => argv[1] === "session" && argv[2] === "kill")).toEqual([]);
	expect(everyCall.filter((argv) => argv[1] === "kill").every((argv) => argv[2] === "session" && argv.length === 4)).toBe(true);
});
