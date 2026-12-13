import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeRegistry, type TurnOutcome } from "@botiverse/oar";
import { DEFAULT_CACHE_POLICIES } from "../src/domain/harness.ts";
import type { Agenda, Facts, Ticket } from "../src/domain/model.ts";
import { decideIssuesEvent, type TriggerSettings } from "../src/launcher/trigger.ts";
import { createAgendaFiles } from "../src/ports/state.ts";
import { createTernOmpHost } from "../src/ports/tern-omp-host.ts";
import { CoordinatorDaemon, type HubFactory, hubPrompt, oarHub } from "../src/runtime/coordinator-daemon.ts";
import { renderPane } from "../src/runtime/pane.ts";
import { agendaFacts, agendaGitHub, agendaReader, DELIVERY_WORKFLOW, pushBranch, ref, submission } from "./agenda-fixture.ts";
import { agyConfigDigest, callMcp, fakeRuntime, type Turn } from "./oar-fixture.ts";
import { ProcessTable } from "./process-fixture.ts";

const REFERENCE = "acme/dispatch#1";
const AT = Date.UTC(2026, 11, 11, 2, 0, 0);

function ticket(id: string, state: string, dependsOn: string[] = []): Ticket {
	const number = Number(id.split("-")[1]);
	return {
		id,
		revision: 2,
		issue: ref(number),
		target: { repo: ref(number).repo, base: "main" },
		dependsOn,
		contract: { revision: 1, bodyHash: "0".repeat(64), body: "Deliver it." },
		state,
		sessions: {},
		visits: {},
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

describe("dispatch pane", () => {
	test("renders the DAG, every seat's harness, runtime, liveness and cache policy, the hub and recent transitions", () => {
		const agenda: Agenda = {
			id: "aaaabbbb-1111-4111-8111-111111111111",
			version: 4,
			nextId: 1,
			convenedAt: AT,
			lifecycle: "active",
			parent: ref(1),
			workflow: DELIVERY_WORKFLOW,
			closure: null,
			effects: [],
			run: { kind: "detached" },
			summary: null,
			tickets: [ticket("dispatch-2", "Coding"), ticket("dispatch-3", "SuspendedOnGraph", ["dispatch-2"])],
		};
		const pane = renderPane({
			reference: REFERENCE,
			phase: { kind: "running", agenda: agenda.id },
			agenda,
			seats: [
				{
					ticketId: "dispatch-2",
					role: "owner",
					revision: 2,
					seat: "work",
					harness: { kind: "oar", runtime: "antigravity" },
					runtime: "oar:antigravity",
					source: "meta",
					cachePolicy: DEFAULT_CACHE_POLICIES.work,
					startedAt: AT - 600_000,
					lastEventAt: AT - 75_000,
					pendingJobs: 2,
					ask: "Which flag name does the contract mean for the tenant switch?",
					contextTokens: 64_200,
					worktree: "/data/worktrees/dispatch-2",
					base: "refs/remotes/origin/main",
					state: "Coding",
				},
			],
			hub: { harness: "oar:antigravity", state: "idle", wakes: 1, lastWakeAt: AT - 3_700_000, detail: "resolved dispatch-3" },
			items: [{ kind: "suspended", ticket: "dispatch-3", revision: 2, leader: "dispatch-2" }],
			transitions: [
				{ at: AT - 120_000, text: "launched dispatch-2" },
				{ at: AT - 60_000, text: "dispatch-3 SuspendedOnGraph behind dispatch-2 on shared.txt" },
			],
			now: AT,
		});
		expect(pane).toBe(
			[
				"Dispatch acme/dispatch#1 · running aaaabbbb-1111-4111-8111-111111111111",
				"",
				"Agenda",
				"ticket      state             rev  depends     terminal",
				"----------  ----------------  ---  ----------  --------",
				"dispatch-2  Coding            2    -           -",
				"dispatch-3  SuspendedOnGraph  2    dispatch-2  -",
				"",
				"Seats",
				"seat                harness    runtime          last event  jobs  ask                               context   cache",
				"------------------  ---------  ---------------  ----------  ----  --------------------------------  --------  ---------",
				"dispatch-2/owner@2  oar(meta)  oar:antigravity  1m15s       2     Which flag name does the contra…  64k/180k  1h hb240s",
				"",
				"Hub oar:antigravity: idle · wakes 1 · last 1h1m · resolved dispatch-3",
				"Attention: suspended:dispatch-3:2",
				"",
				"Recent transitions",
				"01:58:00 launched dispatch-2",
				"01:59:00 dispatch-3 SuspendedOnGraph behind dispatch-2 on shared.txt",
				"",
			].join("\n"),
		);
	});

	test("the hub prompt names every open item with the MCP tool that settles it", () => {
		const prompt = hubPrompt(REFERENCE, [
			{ kind: "escalated", ticket: "dispatch-2", revision: 3 },
			{
				kind: "convene",
				digest: "0123456789abcdef",
				diagnostics: ["dependency cycle acme/dispatch#2 -> acme/dispatch#3 -> acme/dispatch#2"],
			},
			{ kind: "ask", id: "h1", ticket: "dispatch-3", role: "review", question: "Can we relax the criteria?" },
		]);
		expect(prompt).toContain(
			'- escalated:dispatch-2:3 — ticket dispatch-2 is Escalated at revision 3. Read it with dispatch_read {"ticketId":"dispatch-2"}, then rule with dispatch_step {"ticketId":"dispatch-2","resolve":{"revision":3,',
		);
		expect(prompt).toContain("    dependency cycle acme/dispatch#2 -> acme/dispatch#3 -> acme/dispatch#2");
		expect(prompt).toContain(
			'- ask:h1 — dispatch-3/review asks: "Can we relax the criteria?". Answer with dispatch_answer_ask {"askId":"h1","answer":"<your answer>"}.',
		);
	});
});

describe("label trigger without a launcher link", () => {
	const workspace = mkdtempSync(join(tmpdir(), "dispatch-workspace-"));
	const labelled = (action: string, labels: readonly string[], extra: Readonly<Record<string, unknown>> = {}) => ({
		action,
		repository: { name: "dispatch", owner: { login: "Acme" } },
		sender: { login: "someone" },
		issue: { number: 7, state: "open", body: "Plan the release.", author_association: "MEMBER", labels: labels.map((name) => ({ name })) },
		...extra,
	});
	const settings = (workspaces: TriggerSettings["workspaces"]): TriggerSettings => ({
		mode: "label",
		labels: ["dispatch"],
		associations: ["OWNER", "MEMBER"],
		workspaces,
	});

	test("a labelled issue starts in the repoWorkspaces checkout of its repository; edits and other repositories start nothing", async () => {
		const mapped = settings([{ repo: { owner: "acme", name: "dispatch" }, path: workspace }]);
		expect(await decideIssuesEvent(labelled("labeled", ["dispatch"], { label: { name: "dispatch" } }), mapped)).toEqual({
			kind: "launch",
			target: {
				issue: { repo: { owner: "Acme", name: "dispatch" }, number: 7 },
				reference: "Acme/dispatch#7",
				cwd: workspace,
				frontend: { kind: "tern" },
			},
		});
		expect(await decideIssuesEvent(labelled("edited", ["dispatch"], { changes: { body: { from: "Plan." } } }), mapped)).toMatchObject({
			kind: "ignored",
			reason: "the trigger already held for Acme/dispatch#7 before this edited event",
		});
		const closed = labelled("labeled", ["dispatch"], { label: { name: "dispatch" } });
		expect(await decideIssuesEvent({ ...closed, issue: { ...closed.issue, state: "closed" } }, mapped)).toEqual({
			kind: "ignored",
			reason: "Acme/dispatch#7 is closed",
		});
		expect(await decideIssuesEvent(labelled("labeled", ["dispatch"], { label: { name: "dispatch" } }), settings([]))).toEqual({
			kind: "ignored",
			reason: "no launcher link for Acme/dispatch#7; no repoWorkspaces entry for Acme/dispatch",
		});
		const missing = settings([{ repo: { owner: "acme", name: "dispatch" }, path: join(workspace, "absent") }]);
		expect(await decideIssuesEvent(labelled("labeled", ["dispatch"], { label: { name: "dispatch" } }), missing)).toEqual({
			kind: "ignored",
			reason: `no launcher link for Acme/dispatch#7; repoWorkspaces maps Acme/dispatch to ${join(workspace, "absent")}, which is not a directory`,
		});
	});
});

type Seat = (turn: Turn, round: number) => Promise<TurnOutcome>;

async function coordinator(
	source: Facts,
	seat: Seat,
	hub: HubFactory,
	mcpLog?: (entry: Readonly<Record<string, unknown>>) => void,
	hubLabel = "oar:fake",
) {
	const root = mkdtempSync(join(tmpdir(), "coordinator-daemon-"));
	const dataDir = join(root, "data");
	mkdirSync(dataDir);
	const frames: string[] = [];
	const errors: string[] = [];
	let rounds = 0;
	const seats = fakeRuntime((turn) => seat(turn, rounds++));
	const daemon = await CoordinatorDaemon.start({
		reference: REFERENCE,
		issue: ref(1),
		cwd: root,
		dataDir,
		intervalSeconds: 1,
		routing: { seat: { kind: "oar", runtime: "fake" } },
		hubLabel,
		hub,
		github: agendaGitHub(source),
		files: createAgendaFiles(dataDir),
		process: new ProcessTable().spawn(401, "Fri Dec 11 02:00:00 2026"),
		workflow: async () => ({ ok: true, value: DELIVERY_WORKFLOW }),
		tern: createTernOmpHost({ run: async () => ({ exitCode: 1, stdout: "", stderr: "tern is not part of this test" }) }),
		workspaces: {
			prepare: async () => ({ ok: true, value: { path: root, base: null, prior: null, tree: null } }),
			release: async () => ({ ok: true, value: null }),
			finish: async () => ({ ok: true, value: null }),
		},
		profiles: async (_cwd, name) => ({ ok: true, value: `PROFILE ${name}` }),
		extension: "/opt/omp-dispatch/index.ts",
		meerkat: null,
		render: (text) => frames.push(text),
		oarRegistry: createRuntimeRegistry([seats.runtime]),
		read: agendaReader(source),
		tickMs: 20,
		seatPollMs: 10,
		onError: (text) => errors.push(text),
		...(mcpLog ? { mcpLog } : {}),
	});
	return { daemon, frames, errors, seats, root };
}

function seatTicket(turn: Turn): { id: string; number: number } {
	const id = /seat for dispatch ticket (\S+?)\. /.exec(turn.input)?.[1] ?? "";
	return { id, number: Number(id.split("-")[1]) };
}

function delivering(source: Facts): Seat {
	return async (turn) => {
		const { id, number } = seatTicket(turn);
		const handoff = submission(id, number);
		pushBranch(source, handoff.branch, handoff.head);
		await callMcp(turn, "dispatch_submit", handoff);
		return { kind: "completed" };
	};
}

function escalatingOnce(source: Facts): Seat {
	const deliver = delivering(source);
	return async (turn, round) => {
		if (round > 0) return deliver(turn, round);
		await callMcp(turn, "dispatch_escalate", {
			kind: "blocked",
			cause: "contract",
			reason: "The contract does not name the CLI flag. A ruling that the flag is --tenant lets the Coding work resume.",
		});
		return { kind: "completed" };
	};
}

const tree = () =>
	agendaFacts([
		{ number: 1, body: "Ship the parser and its CLI.", children: [2, 3] },
		{ number: 2, body: "Ship the parser." },
		{ number: 3, body: "Ship the CLI. Depends on #2." },
	]);

describe("standalone coordinator daemon", () => {
	test("delivers a clean agenda through OAR seats and never wakes the hub", async () => {
		const source = tree();
		let opened = 0;
		const run = await coordinator(source, delivering(source), async () => {
			opened++;
			return { ok: false, error: "the hub must stay asleep" };
		});
		run.daemon.run();
		await run.daemon.whenFinished();
		await run.daemon.stop();
		expect(opened).toBe(0);
		expect(run.daemon.hubStatus()).toMatchObject({ state: "idle", wakes: 0 });
		expect(run.errors).toEqual([]);
		expect(run.seats.opened).toHaveLength(2);
		expect(source.issues.map((issue) => issue.state)).toEqual(["closed", "closed", "closed"]);
		expect(run.frames.at(-1)).toStartWith(`Dispatch ${REFERENCE} · finished `);
		expect(run.frames.at(-1)).toContain("Hub oar:fake: idle · wakes 0 · last -");
	}, 30_000);

	test("an escalated ticket wakes the OAR hub once over its credential-free MCP, which reads and resolves it", async () => {
		const source = tree();
		const hubInputs: string[] = [];
		const calls: string[] = [];
		const hubRuntime = fakeRuntime(async (turn) => {
			hubInputs.push(turn.input);
			const status = JSON.parse(await callMcp(turn, "dispatch_status", {}));
			const [, ticketId] = /escalated:([\w-]+):\d+/.exec(turn.input) ?? [];
			const read = JSON.parse(await callMcp(turn, "dispatch_read", { ticketId }));
			const stepped = await callMcp(turn, "dispatch_step", {
				ticketId,
				resolve: { revision: read.ticket.revision, kind: "operational", ruling: "Name the flag --tenant.", to: "Coding" },
			});
			const resolved = JSON.parse(stepped).agenda.tickets.find((item: Ticket) => item.id === ticketId);
			calls.push(`status:${status.attention.join(",")}`, `read:${read.ticket.state}`, `step:${resolved.state}`);
			turn.emit([{ kind: "text_delta", text: `resolved ${ticketId}` }]);
			return { kind: "completed" };
		});
		const log: Readonly<Record<string, unknown>>[] = [];
		const run = await coordinator(
			source,
			escalatingOnce(source),
			oarHub({ kind: "oar", runtime: "fake", control: "userPromptMcp" }, tmpdir(), createRuntimeRegistry([hubRuntime.runtime])),
			(entry) => log.push(entry),
		);
		run.daemon.run();
		await run.daemon.whenFinished();
		await run.daemon.stop();
		expect(hubInputs).toHaveLength(1);
		expect(hubInputs[0]).toMatch(/^You are the Dispatch hub for acme\/dispatch#1\./);
		expect(hubInputs[0]).toMatch(
			/- escalated:dispatch-2:\d+ — ticket dispatch-2 is Escalated at revision \d+\. Read it with dispatch_read/,
		);
		expect(calls).toEqual([expect.stringMatching(/^status:escalated:dispatch-2:\d+$/), "read:Escalated", "step:Coding"]);
		const url = hubRuntime.opened[0]?.mcpServers?.[0];
		expect(url && "url" in url ? url.url : "").toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[A-Za-z0-9_-]{43}$/);
		expect(JSON.stringify(hubRuntime.opened[0]?.mcpServers)).not.toMatch(/authorization|headers/i);
		expect(log.filter((entry) => entry.outcome === "ok").map((entry) => entry.tool)).toEqual(
			expect.arrayContaining(["dispatch_status", "dispatch_read", "dispatch_step", "dispatch_escalate", "dispatch_submit"]),
		);
		expect(run.daemon.hubStatus()).toMatchObject({ state: "idle", wakes: 1, detail: "resolved dispatch-2" });
		const agenda = run.daemon.controller.snapshot();
		expect(agenda?.lifecycle).toBe("completed");
		const resolved = agenda?.tickets.find((item) => item.id === "dispatch-2");
		expect(resolved?.notes.filter((note) => note.kind === "ruling").map((note) => note.text)).toEqual([
			"operational: Name the flag --tenant.",
		]);
		expect(resolved?.terminal?.kind).toBe("merged");
		expect(run.seats.opened).toHaveLength(3);
		expect(run.errors).toEqual([]);
	}, 30_000);

	test("a graph diagnostic escalates the convene, starts no seat and wakes the hub with the diagnostics", async () => {
		const source = agendaFacts([
			{ number: 1, body: "Ship the parser and its CLI.", children: [2, 3] },
			{ number: 2, body: "Ship the parser. Depends on #3." },
			{ number: 3, body: "Ship the CLI. Depends on #2." },
		]);
		const woke = Promise.withResolvers<string>();
		const run = await coordinator(source, delivering(source), async () => ({
			ok: true,
			value: {
				wake: async (prompt) => {
					woke.resolve(prompt);
					return { ok: true, value: "repaired nothing yet" };
				},
				dispose: async () => {},
			},
		}));
		run.daemon.run();
		const prompt = await woke.promise;
		await run.daemon.stop();
		expect(prompt).toContain(
			"does not compile, so no seat started:\n    dependency cycle acme/dispatch#2 -> acme/dispatch#3 -> acme/dispatch#2",
		);
		expect(run.seats.opened).toEqual([]);
		expect(run.daemon.driver.current().kind).toBe("ConveneEscalated");
		expect(run.daemon.hubStatus().wakes).toBe(1);
	}, 30_000);
});

test.skipIf(process.env.OMP_DISPATCH_AGY_E2E !== "1")(
	"real agy acp hub resolves an escalated ticket with dispatch_status, dispatch_read and dispatch_step without touching AGY configuration",
	async () => {
		const before = agyConfigDigest();
		const source = tree();
		const log: Readonly<Record<string, unknown>>[] = [];
		const workspace = mkdtempSync(join(tmpdir(), "coordinator-agy-e2e-"));
		const run = await coordinator(
			source,
			escalatingOnce(source),
			oarHub({ kind: "oar", runtime: "antigravity", control: "userPromptMcp", model: "gemini-4-hydrogen", effort: "low" }, workspace),
			(entry) => log.push(entry),
			"oar:antigravity",
		);
		run.daemon.run();
		try {
			await run.daemon.whenFinished();
		} finally {
			await run.daemon.stop();
			console.log(JSON.stringify({ hub: run.daemon.hubStatus(), transitions: run.daemon.recent(), log, errors: run.errors }, null, 1));
		}
		const used = log.filter((entry) => entry.outcome === "ok").map((entry) => entry.tool);
		expect(used).toEqual(expect.arrayContaining(["dispatch_status", "dispatch_read", "dispatch_step"]));
		expect(run.daemon.hubStatus().wakes).toBeGreaterThanOrEqual(1);
		const agenda = run.daemon.controller.snapshot();
		expect(agenda?.lifecycle).toBe("completed");
		expect(agenda?.tickets.find((item) => item.id === "dispatch-2")?.notes.some((note) => note.kind === "ruling")).toBe(true);
		expect(agyConfigDigest()).toEqual(before);
	},
	300_000,
);
