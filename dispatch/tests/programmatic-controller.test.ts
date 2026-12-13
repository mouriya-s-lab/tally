import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GUARDIAN_REDIRECT, MAIN_REDIRECT } from "../src/domain/briefs.ts";
import { SUSPENDED_MANIFEST, SUSPENDED_OVERLAY_PATCH } from "../src/domain/collision.ts";
import { DEFAULT_CACHE_POLICIES } from "../src/domain/harness.ts";
import type { Caller, Facts, Ticket } from "../src/domain/model.ts";
import type { AskSource } from "../src/domain/triage.ts";
import { type AskBroker, startAskBroker } from "../src/ports/ask-broker.ts";
import type { HostPort, SeatLaunch, SeatMonitor, SeatTelemetry } from "../src/ports/contracts.ts";
import { createAgendaFiles } from "../src/ports/state.ts";
import { AskDesk } from "../src/runtime/asks.ts";
import type { HubItem } from "../src/runtime/attention.ts";
import { DispatchController, type RuntimeError } from "../src/runtime/controller.ts";
import { type DriverPhase, ProgrammaticDriver } from "../src/runtime/driver.ts";
import { agendaFacts, agendaGitHub, agendaReader, DELIVERY_WORKFLOW, pushBranch, ref, setBody, submission } from "./agenda-fixture.ts";
import { ProcessTable } from "./process-fixture.ts";

type Placed = { readonly worktree: string; readonly startedAt: number };

function scriptedHost(root: string, source: Facts, submits: boolean) {
	const launches: SeatLaunch[] = [];
	const seen: string[][] = [];
	const live = new Map<string, SeatLaunch>();
	const placed = new Map<string, Placed>();
	const pending: Promise<void>[] = [];
	let controller: DispatchController | null = null;
	const key = (input: { ticketId: string; role: string }) => `${input.ticketId}/${input.role}`;
	const submit = async (input: SeatLaunch): Promise<void> => {
		const dispatch = controller!;
		const caller: Caller = {
			kind: "seat",
			agentId: `seat-${launches.indexOf(input)}`,
			sessionId: `session-${launches.indexOf(input)}`,
			sessionFile: join(root, `${input.ticketId}-${input.revision}.jsonl`),
			ticketId: input.ticketId,
			role: input.role,
			revision: input.revision,
		};
		const handoff = submission(input.ticketId, (input.ticket as Ticket).issue.number);
		pushBranch(source, handoff.branch, handoff.head);
		const result = await dispatch.execute(caller, { op: "submit", ticketId: input.ticketId, revision: input.revision, ...handoff });
		live.delete(key(input));
		dispatch.seatExited(
			{ ticketId: input.ticketId, role: input.role, revision: input.revision },
			result.ok ? { kind: "handedOff", cleanupError: null } : { kind: "abandoned", reason: JSON.stringify(result.error) },
		);
	};
	const host: HostPort & SeatMonitor = {
		bind: () => ({ ok: false, error: { kind: "precondition", message: "the programmatic controller binds no native session" } }),
		agents: async () => ({ ok: true, value: null }),
		active: (ticketId, role) => live.has(key({ ticketId, role })),
		seated: (ticketId, role, revision) =>
			launches.some((input) => input.ticketId === ticketId && input.role === role && input.revision === revision),
		finish: async () => ({ ok: true, value: null }),
		dispose: async () => {},
		launch: async (input) => {
			launches.push(input);
			seen.push(controller!.snapshot()!.tickets.map((ticket) => `${ticket.id}:${ticket.state}`));
			live.set(key(input), input);
			if (submits) pending.push(Promise.resolve().then(() => submit(input)));
			const index = launches.length;
			return {
				ok: true,
				value: {
					agentId: `seat-${index}`,
					sessionId: `session-${index}`,
					sessionFile: join(root, `seat-${index}.jsonl`),
					jobId: `job-${index}`,
				},
			};
		},
		seats: (): SeatTelemetry[] =>
			[...live.values()].map((input) => ({
				ticketId: input.ticketId,
				role: input.role,
				revision: input.revision,
				seat: input.seat,
				harness: { kind: "omp-tern" },
				runtime: "omp-tern",
				source: "default",
				cachePolicy: DEFAULT_CACHE_POLICIES.work,
				startedAt: placed.get(input.ticketId)?.startedAt ?? 0,
				lastEventAt: null,
				pendingJobs: 0,
				ask: null,
				contextTokens: null,
				worktree: placed.get(input.ticketId)?.worktree ?? null,
				base: placed.has(input.ticketId) ? "main" : null,
				state: "Coding",
			})),
	};
	return {
		host,
		launches,
		seen,
		pending,
		attach: (dispatch: DispatchController) => {
			controller = dispatch;
		},
		place: (ticketId: string, worktree: string, startedAt: number) => placed.set(ticketId, { worktree, startedAt }),
	};
}

function programmatic(source: Facts, submits: boolean) {
	const root = mkdtempSync(join(tmpdir(), "programmatic-"));
	const seats = scriptedHost(root, source, submits);
	const errors: RuntimeError[] = [];
	const transitions: string[] = [];
	const controller = new DispatchController({
		issue: ref(1),
		files: createAgendaFiles(root),
		github: agendaGitHub(source),
		host: seats.host,
		process: new ProcessTable().spawn(301, "Fri Dec 11 02:00:00 2026"),
		cwd: root,
		workflow: async () => ({ ok: true, value: DELIVERY_WORKFLOW }),
		intervalSeconds: 3600,
		meerkat: null,
		onChange: () => {},
		onError: (error) => errors.push(error),
	});
	seats.attach(controller);
	const caller: Extract<Caller, { kind: "main" }> = {
		kind: "main",
		agentId: "dispatch-coordinator",
		sessionId: controller.runId,
		sessionFile: null,
	};
	controller.setMain(caller);
	const driver = new ProgrammaticDriver({
		controller,
		issue: ref(1),
		caller,
		read: agendaReader(source),
		host: seats.host,
		suspendedDir: join(root, "suspended"),
		collisions: "merge-probes",
		onTransition: (text) => transitions.push(text),
	});
	const hubSeen: HubItem[] = [];
	const drive = async (rounds: number): Promise<DriverPhase> => {
		for (let round = 0; round < rounds; round++) {
			const phase = await driver.tick();
			hubSeen.push(...driver.hubItems());
			await Promise.all(seats.pending.splice(0));
			await controller.run();
			if (phase.kind === "finished") break;
		}
		return driver.current();
	};
	return { root, seats, controller, driver, transitions, errors, hubSeen, drive };
}

describe("programmatic controller", () => {
	test("a clean GitHub graph convenes, launches as dependencies release and finishes without a model turn", async () => {
		const source = agendaFacts([
			{ number: 1, body: "Ship the parser and its CLI.", children: [2, 3] },
			{ number: 2, body: "Ship the parser." },
			{ number: 3, body: "Ship the CLI. Depends on #2." },
		]);
		const run = programmatic(source, true);
		const phase = await run.drive(40);
		expect(phase.kind).toBe("finished");
		expect(run.seats.launches.map((input) => [input.ticketId, input.seat])).toEqual([
			["dispatch-2", "work"],
			["dispatch-3", "work"],
		]);
		expect(run.seats.seen).toEqual([
			["dispatch-2:Coding", "dispatch-3:Coding"],
			["dispatch-2:Done", "dispatch-3:Coding"],
		]);
		const agenda = run.controller.snapshot();
		expect(agenda?.lifecycle).toBe("completed");
		expect(agenda?.summary).toBe("Dispatch finished acme/dispatch#1 without a model turn: dispatch-2 merged, dispatch-3 merged.");
		expect(source.issues.map((issue) => [issue.ref.number, issue.state])).toEqual([
			[1, "closed"],
			[2, "closed"],
			[3, "closed"],
		]);
		expect(source.prs.map((pr) => [pr.ref.number, pr.state.kind])).toEqual([
			[101, "merged"],
			[102, "merged"],
		]);
		expect(run.hubSeen).toEqual([]);
		expect(run.errors).toEqual([]);
		await run.controller.shutdown();
	});

	test("a graph diagnostic escalates the convene with no seat and wakes the hub until GitHub is repaired", async () => {
		const source = agendaFacts([
			{ number: 1, body: "Ship the parser and its CLI.", children: [2, 3] },
			{ number: 2, body: "Ship the parser. Depends on #3." },
			{ number: 3, body: "Ship the CLI. Depends on #2." },
		]);
		const run = programmatic(source, false);
		const escalated = await run.driver.tick();
		expect(escalated).toMatchObject({
			kind: "ConveneEscalated",
			diagnostics: ["dependency cycle acme/dispatch#2 -> acme/dispatch#3 -> acme/dispatch#2"],
		});
		if (escalated.kind !== "ConveneEscalated") throw new Error("expected ConveneEscalated");
		expect(run.seats.launches).toEqual([]);
		expect(run.controller.snapshot()).toBeNull();
		expect(run.driver.hubItems()).toEqual([{ kind: "convene", digest: escalated.digest, diagnostics: escalated.diagnostics }]);
		const noted = run.transitions.length;
		expect(await run.driver.tick()).toEqual(escalated);
		expect(run.transitions).toHaveLength(noted);

		setBody(source, 2, "Ship the parser.");
		expect((await run.driver.tick()).kind).toBe("running");
		expect(run.seats.launches.map((input) => input.ticketId)).toEqual(["dispatch-2"]);
		expect(run.driver.hubItems()).toEqual([]);
		await run.controller.shutdown();
	});
});

const HERMETIC = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", XDG_CONFIG_HOME: "/dev/null" };
const gitEnv: Record<string, string> = {};
for (const [name, value] of Object.entries(process.env)) if (value !== undefined) gitEnv[name] = value;
Object.assign(gitEnv, HERMETIC, {
	GIT_AUTHOR_NAME: "test",
	GIT_AUTHOR_EMAIL: "test@local",
	GIT_COMMITTER_NAME: "test",
	GIT_COMMITTER_EMAIL: "test@local",
});

function git(cwd: string, ...args: string[]): string {
	const run = Bun.spawnSync(["git", "-C", cwd, ...args], { env: gitEnv });
	if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
	return run.stdout.toString().trim();
}

const shared = (line4: string) => `${Array.from({ length: 8 }, (_, line) => (line === 3 ? line4 : `line ${line + 1}`)).join("\n")}\n`;

describe("worktree collisions", () => {
	const saved = Object.fromEntries(Object.keys(HERMETIC).map((name) => [name, process.env[name]]));
	beforeAll(() => {
		Object.assign(process.env, HERMETIC);
	});
	afterAll(() => {
		for (const [name, previous] of Object.entries(saved))
			if (previous === undefined) delete process.env[name];
			else process.env[name] = previous;
	});

	test("the later seat on a conflicting worktree is suspended with its overlay while the leader keeps running", async () => {
		const source = agendaFacts([
			{ number: 1, body: "Ship the parser and its CLI.", children: [2, 3] },
			{ number: 2, body: "Ship the parser." },
			{ number: 3, body: "Ship the CLI." },
		]);
		const run = programmatic(source, false);
		const repo = join(run.root, "repo");
		const bare = join(run.root, "repo.git");
		try {
			await mkdir(repo);
			await writeFile(join(repo, "shared.txt"), shared("line 4"));
			git(repo, "init", "--quiet", "-b", "main");
			git(repo, "add", "--all");
			git(repo, "commit", "--quiet", "-m", "seed");
			git(run.root, "clone", "--bare", "--quiet", repo, bare);
			const base = git(bare, "rev-parse", "refs/heads/main");
			expect((await run.driver.tick()).kind).toBe("running");
			expect(run.seats.launches.map((input) => input.ticketId)).toEqual(["dispatch-2", "dispatch-3"]);
			for (const [ticketId, startedAt, edit] of [
				["dispatch-2", 1, "line 4 from the parser"],
				["dispatch-3", 2, "line 4 from the CLI"],
			] as const) {
				const worktree = join(run.root, "seats", ticketId);
				git(bare, "worktree", "add", "--detach", "--quiet", worktree, base);
				await writeFile(join(worktree, "shared.txt"), shared(edit));
				run.seats.place(ticketId, worktree, startedAt);
			}
			const follower = run.controller.snapshot()!.tickets.find((ticket) => ticket.id === "dispatch-3")!;
			await run.driver.tick();
			const agenda = run.controller.snapshot()!;
			const suspended = agenda.tickets.find((ticket) => ticket.id === "dispatch-3")!;
			const overlay = join(run.root, "suspended", agenda.id, `dispatch-3-r${follower.revision}`);
			expect(agenda.tickets.find((ticket) => ticket.id === "dispatch-2")?.state).toBe("Coding");
			expect(suspended.state).toBe("SuspendedOnGraph");
			expect(suspended.revision).toBe(follower.revision + 1);
			expect(suspended.suspension).toMatchObject({
				from: "Coding",
				role: "owner",
				leader: "dispatch-2",
				conflictPaths: ["shared.txt"],
				overlay,
			});
			expect(await readFile(join(overlay, SUSPENDED_OVERLAY_PATCH), "utf8")).toContain("+line 4 from the CLI");
			expect(JSON.parse(await readFile(join(overlay, SUSPENDED_MANIFEST), "utf8"))).toMatchObject({
				ticketId: "dispatch-3",
				leader: "dispatch-2",
				conflictPaths: ["shared.txt"],
			});
			expect(run.transitions).toContain("dispatch-3 SuspendedOnGraph behind dispatch-2 on shared.txt");
			expect(run.driver.hubItems()).toEqual([
				{ kind: "suspended", ticket: "dispatch-3", revision: follower.revision + 1, leader: "dispatch-2" },
			]);
		} finally {
			await run.controller.shutdown();
			await rm(run.root, { recursive: true, force: true });
		}
	}, 60_000);
});

const WORK: AskSource = { seat: { ticketId: "dispatch-2", role: "owner", revision: 4 }, seatKind: "work", guardians: false };
const GUARDED: AskSource = { ...WORK, guardians: true };
const JUDGE: AskSource = { seat: { ticketId: "dispatch-2", role: "review", revision: 4 }, seatKind: "judge", guardians: false };

type SseEvent = { readonly event: string; readonly data: Readonly<Record<string, unknown>> };
type SseStream = { readonly next: () => Promise<SseEvent | "keepalive" | null>; readonly event: () => Promise<SseEvent | null> };

async function askOver(broker: AskBroker, askId: string, prompt: string): Promise<SseStream> {
	const response = await fetch(`${broker.url}/v1/asks`, {
		method: "POST",
		headers: { authorization: `Bearer ${broker.token}`, "content-type": "application/json", accept: "text/event-stream" },
		body: JSON.stringify({ protocolVersion: 1, sessionId: "omp-session-1", cwd: "/work/dispatch-2", askId, prompt }),
	});
	expect(response.headers.get("content-type")).toBe("text/event-stream");
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	const next = async (): Promise<SseEvent | "keepalive" | null> => {
		for (;;) {
			const end = buffer.indexOf("\n\n");
			if (end >= 0) {
				const block = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				if (block.startsWith(":")) return "keepalive";
				const field = (name: string) =>
					block
						.split("\n")
						.find((line) => line.startsWith(`${name}: `))
						?.slice(name.length + 2) ?? "";
				return { event: field("event"), data: JSON.parse(field("data")) };
			}
			const chunk = await reader.read();
			if (chunk.done) return null;
			buffer += decoder.decode(chunk.value, { stream: true });
		}
	};
	const event = async (): Promise<SseEvent | null> => {
		for (;;) {
			const block = await next();
			if (block !== "keepalive") return block;
		}
	};
	return { next, event };
}

describe("three-tier asks", () => {
	const brokers: AskBroker[] = [];
	afterAll(async () => {
		await Promise.all(brokers.map((broker) => broker.close()));
	});
	const contract: Ticket = {
		id: "dispatch-2",
		revision: 4,
		issue: ref(2),
		target: { repo: ref(2).repo, base: "main" },
		dependsOn: [],
		contract: { revision: 2, bodyHash: "0".repeat(64), body: "Name the flag --tenant." },
		state: "Coding",
		sessions: {},
		visits: { Coding: 1 },
		attempts: 0,
		started: true,
		pr: null,
		gates: {},
		checkGates: {},
		rulings: [{ at: 1, summary: "Keep the flag lowercase." }],
		notes: [],
		terminal: null,
		ask: null,
		resumeMessage: null,
		suspension: null,
	};
	const open = async (desk: AskDesk, source: AskSource): Promise<AskBroker> => {
		let broker: AskBroker | null = null;
		const started = await startAskBroker({
			source,
			keepaliveMs: 20,
			onAsk: (handle) => desk.handle(handle, () => broker?.get(handle.ask.record.id) ?? null),
		});
		if (!started.ok) throw new Error(started.error.message);
		broker = started.value;
		brokers.push(broker);
		return broker;
	};

	test("tier 1 and tier 2 are answered live over the open stream; tier 3 goes to the guardians or waits for the hub", async () => {
		let wakes = 0;
		const desk = new AskDesk({ ticket: () => contract, hub: { kind: "wake", onHub: () => wakes++ } });
		const work = await open(desk, WORK);
		const tier1 = await askOver(work, "a1", "Which flag name does the contract mean?");
		const contractAnswer = await tier1.event();
		expect(contractAnswer).toMatchObject({ event: "answer", data: { askId: "a1", status: "answered" } });
		const answer1 = String(contractAnswer?.data.answer);
		expect(answer1).toContain("Contract revision 2:\nName the flag --tenant.");
		expect(answer1).toContain("- Keep the flag lowercase.");
		expect(await tier1.next()).toBeNull();
		const tier2 = await askOver(work, "a2", "The build fails on a compiler error in parse.ts.");
		expect(await tier2.event()).toMatchObject({
			event: "answer",
			data: { askId: "a2", answer: expect.stringContaining("Fix it and continue") },
		});

		const guarded = await open(desk, GUARDED);
		const tier3 = await askOver(guarded, "g1", "May I drop the requirement for Windows paths?");
		expect(await tier3.event()).toMatchObject({ event: "cancelled", data: { askId: "g1", reason: GUARDIAN_REDIRECT } });

		const judge = await open(desk, JUDGE);
		const hubAsk = await askOver(judge, "h1", "Can we relax the acceptance criteria?");
		for (let count = 0; count < 3; count++) expect(await hubAsk.next()).toBe("keepalive");
		expect(wakes).toBe(1);
		expect(desk.items()).toEqual([
			{ kind: "ask", id: "h1", ticket: "dispatch-2", role: "review", question: "Can we relax the acceptance criteria?" },
		]);
		expect(desk.pendingFor("dispatch-2")).toBe("Can we relax the acceptance criteria?");
		expect(desk.answer("h1", "Keep them.").ok).toBe(true);
		expect(await hubAsk.event()).toMatchObject({ event: "answer", data: { askId: "h1", answer: "Keep them." } });
		expect(desk.items()).toEqual([]);
		expect(desk.log().map((entry) => [entry.id, entry.route.kind])).toEqual([
			["a1", "liveReply"],
			["a2", "liveReply"],
			["g1", "guardians"],
			["h1", "hub"],
		]);
	});

	test("without a hub to wake, a tier 3 ask is redirected to a Main escalation", async () => {
		const desk = new AskDesk({ ticket: () => contract, hub: { kind: "escalate" } });
		const judge = await open(desk, JUDGE);
		const hubAsk = await askOver(judge, "m1", "Can we relax the acceptance criteria?");
		expect(await hubAsk.event()).toMatchObject({ event: "cancelled", data: { askId: "m1", reason: MAIN_REDIRECT } });
		expect(desk.items()).toEqual([]);
	});
});
