import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join, resolve } from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { type Subprocess, YAML } from "bun";
import { belongsTo } from "../../src/domain/engine.ts";
import type { Agenda } from "../../src/domain/model.ts";
import {
	encodeWorkflow,
	type ParentState,
	parentSeatRoles,
	parseWorkflow,
	type TicketState,
	type Workflow,
	workflowAgents,
} from "../../src/domain/workflow.ts";
import { parseMarker } from "../../src/meerkat/markers.ts";
import { createAgendaFiles } from "../../src/ports/state.ts";
import { askCases } from "./ask.ts";
import { git, remotePath, type SimState, seedGitHub, withState } from "./github-sim.ts";
import type { Expect, Scenario, TicketSpec } from "./scenario.ts";
import { concernName, describeEntry, REGISTER, SUBSTITUTIONS } from "./witnesses.ts";

const ROOT = resolve(import.meta.dir, "../..");
const MEERKAT_CONFIG = join(ROOT, "tests/sim/meerkat-config");
const REPO = { owner: "sim", name: "arena" };
const KEY = `${REPO.owner}/${REPO.name}`;
const DEADLINE_MS = 420_000;
const OMP = join(ROOT, "node_modules", ".bin", "omp");

function workflowOf(source: unknown): Workflow {
	const parsed = parseWorkflow(source);
	if (!parsed.ok) throw new Error(`Invalid sim workflow at ${parsed.error.path}: ${parsed.error.reason}`);
	return parsed.value;
}
function playedBy(workflow: Workflow, agent: string): Workflow {
	const seat = <S extends TicketState | ParentState>(state: S): S =>
		state.kind === "work"
			? { ...state, agent }
			: state.kind === "judge"
				? { ...state, judges: state.judges.map((item) => ({ ...item, agent })) }
				: state;
	return {
		ticket: {
			...workflow.ticket,
			states: Object.fromEntries(Object.entries(workflow.ticket.states).map(([key, state]) => [key, seat(state)])),
		},
		parent: {
			...workflow.parent,
			states: Object.fromEntries(Object.entries(workflow.parent.states).map(([key, state]) => [key, seat(state)])),
		},
	};
}
const DEFAULT_WORKFLOW = workflowOf(YAML.parse(readFileSync(join(ROOT, "src/default-workflow.yml"), "utf8")));
const SIM_WORKFLOW = playedBy(DEFAULT_WORKFLOW, "sim-seat");
function judgeSubjects(workflow: Workflow): Map<string, "pullRequest" | "mergeCommit" | "parent"> {
	const subjects = new Map<string, "pullRequest" | "mergeCommit" | "parent">();
	for (const state of Object.values(workflow.ticket.states))
		if (state.kind === "judge") for (const item of state.judges) subjects.set(item.role, state.subject);
	for (const role of parentSeatRoles(workflow)) subjects.set(role, "parent");
	return subjects;
}
const workRoles = (workflow: Workflow) => [
	...new Set(Object.values(workflow.ticket.states).flatMap((state) => (state.kind === "work" ? [state.role] : []))),
];

export type Run = {
	name: string;
	dir: string;
	github: string;
	bin: string;
	work: string;
	data: string;
	mainSessions: string;
	scenarioFile: string;
	scenario: Scenario;
	workflow: Workflow;
	rootIssue: number;
	meerkat: string | null;
	proc: Subprocess<"pipe", number, number> | null;
	starts: number;
	mcp: boolean;
	maxRecursionDepth: number;
	packagedAgents: boolean;
	deadlineMs: number;
};
export type Case = {
	name: string;
	workflow?: Workflow;
	saved?: string[];
	meerkat?: { holdComment: Pick<NonNullable<SimState["commentHold"]>, "skip" | "at"> | null; guardiansURL?: string };
	mcp?: boolean;
	maxRecursionDepth?: number;
	packagedAgents?: boolean;
	files: Record<string, string>;
	issues: { title: string; children?: number[] }[];
	requiredChecks: string[];
	ci: { default: SimState["ciDefault"]; failMarker: string | null };
	mergeFailures?: number;
	scenario: (markers: string) => Omit<Scenario, "log" | "repo" | "name" | "parentRoles" | "workRoles">;
	rootIssue: number;
	drive?: (run: Run) => Promise<void>;
	check: (run: Run) => Promise<string[]>;
};

function agentDirOf(dir: string): string {
	return join(dir, "home", ".omp", "agent");
}

function setup(spec: Case, deadlineMs: number): Run {
	const dir = mkdtempSync(`/tmp/dispatch-sim-${spec.name.replaceAll("/", "-")}-`);
	const github = join(dir, "github"),
		work = join(dir, "work"),
		markers = join(dir, "markers"),
		data = join(dir, "data");
	for (const path of [github, join(work, ".omp", "agents"), markers, data, join(dir, "main-sessions"), agentDirOf(dir)])
		mkdirSync(path, { recursive: true });
	const bin = seedGitHub(github, {
		viewer: "sim",
		ciDefault: spec.ci.default,
		ciFailMarker: spec.ci.failMarker,
		mergeFailures: spec.mergeFailures ?? 0,
		repos: [{ ...REPO, defaultBranch: "main", requiredChecks: spec.requiredChecks, files: spec.files }],
		issues: spec.issues.map((issue) => ({
			repo: KEY,
			title: issue.title,
			body: `Simulated ${issue.title}.`,
			...(issue.children ? { children: issue.children } : {}),
		})),
		commentHold: spec.meerkat?.holdComment
			? {
					...spec.meerkat.holdComment,
					arrived: join(markers, "comment-arrived"),
					release: join(markers, "release-comment"),
					drop: join(markers, "drop-comment"),
				}
			: null,
	});
	const workflow = spec.workflow ?? (spec.packagedAgents ? DEFAULT_WORKFLOW : SIM_WORKFLOW);
	for (const agent of workflowAgents(workflow))
		if (spec.packagedAgents) cpSync(join(ROOT, "agents", `${agent}.md`), join(work, ".omp", "agents", `${agent}.md`));
		else
			writeFileSync(
				join(work, ".omp", "agents", `${agent}.md`),
				`---\nname: ${agent}\ndescription: Scripted dispatch seat for the state-flow simulation\nmodel: sim/seat\n---\n\nFollow the dispatch brief.\n`,
			);
	writeFileSync(join(data, "workflow.yml"), JSON.stringify(encodeWorkflow(workflow), null, 1));
	for (const file of spec.saved ?? []) {
		mkdirSync(join(data, "state"), { recursive: true, mode: 0o700 });
		cpSync(file, join(data, "state", basename(file)));
	}
	const scenario: Scenario = {
		name: spec.name,
		repo: REPO,
		log: join(dir, "model.jsonl"),
		parentRoles: parentSeatRoles(workflow),
		workRoles: workRoles(workflow),
		...spec.scenario(markers),
	};
	const scenarioFile = join(dir, "scenario.json");
	writeFileSync(scenarioFile, JSON.stringify(scenario, null, 1));
	writeFileSync(scenario.log, "");
	let meerkat: string | null = spec.meerkat ? MEERKAT_CONFIG : null;
	if (spec.meerkat?.guardiansURL) {
		meerkat = join(dir, "meerkat-config");
		cpSync(MEERKAT_CONFIG, meerkat, { recursive: true });
		const delivery = join(meerkat, "dispatch", "delivery.yaml");
		writeFileSync(delivery, readFileSync(delivery, "utf8").replace(/^guardiansURL: .*$/m, `guardiansURL: ${spec.meerkat.guardiansURL}`));
	}
	writeFileSync(
		join(work, ".omp", "plugin-overrides.json"),
		JSON.stringify(
			{ settings: { "omp-dispatch": { dataDir: data, recomputeIntervalSeconds: "1", meerkatConfigDir: meerkat ?? "" } } },
			null,
			1,
		),
	);
	if (spec.mcp)
		writeFileSync(
			join(work, ".omp", "mcp.json"),
			JSON.stringify(
				{
					mcpServers: {
						fx: {
							command: "bun",
							args: [join(ROOT, "tests/sim/mcp-fixture.ts")],
							env: { FX_LOADED: join(markers, "fx-loaded") },
						},
					},
				},
				null,
				1,
			),
		);
	return {
		name: spec.name,
		dir,
		github,
		bin,
		work,
		data,
		mainSessions: join(dir, "main-sessions"),
		scenarioFile,
		scenario,
		workflow,
		rootIssue: spec.rootIssue,
		meerkat,
		proc: null,
		starts: 0,
		mcp: spec.mcp ?? false,
		maxRecursionDepth: spec.maxRecursionDepth ?? 1,
		packagedAgents: spec.packagedAgents ?? false,
		deadlineMs,
	};
}

function start(run: Run): void {
	run.starts++;
	const stdout = openSync(join(run.dir, `omp-${run.starts}.stdout.jsonl`), "a"),
		stderr = openSync(join(run.dir, `omp-${run.starts}.stderr.log`), "a");
	const config = join(run.dir, "omp-config.yml");
	writeFileSync(
		config,
		`retry:\n  enabled: false\ntask:\n  maxRecursionDepth: ${run.maxRecursionDepth}\n${
			run.packagedAgents
				? `  agentModelOverrides:\n${workflowAgents(run.workflow)
						.map((agent) => `    ${agent}: sim/seat\n`)
						.join("")}`
				: ""
		}${run.mcp ? "tools:\n  commands: false\n" : ""}`,
	);
	const {
		OMP_DISPATCH_DIR: _dir,
		OMP_DISPATCH_RECOMPUTE_SECONDS: _interval,
		OMP_DISPATCH_MEERKAT_CONFIG: _meerkat,
		...inherited
	} = process.env;
	run.proc = Bun.spawn(
		[
			OMP,
			"--mode",
			"rpc",
			"--no-ui",
			"--no-extensions",
			"-e",
			join(ROOT, "index.ts"),
			"-e",
			join(ROOT, "tests/sim/extension.ts"),
			"--model",
			"sim/main",
			"--session-dir",
			run.mainSessions,
			"--dispatch",
			`${KEY}#${run.rootIssue}`,
			"--config",
			config,
		],
		{
			cwd: run.work,
			stdin: "pipe",
			stdout,
			stderr,
			env: {
				...inherited,
				HOME: join(run.dir, "home"),
				PI_CODING_AGENT_DIR: agentDirOf(run.dir),
				OMP_DAEMON_DIR: join(agentDirOf(run.dir), "daemon"),
				PATH: `${run.bin}:${process.env.PATH}`,
				SIM_SCENARIO: run.scenarioFile,
			},
		},
	);
	closeSync(stdout);
	closeSync(stderr);
}

async function stop(run: Run): Promise<void> {
	const proc = run.proc;
	if (!proc) return;
	proc.stdin.end();
	const exited = await Promise.race([proc.exited, Bun.sleep(30_000).then(() => null)]);
	if (exited === null) proc.kill("SIGKILL");
	await proc.exited;
	run.proc = null;
}

async function kill(run: Run): Promise<void> {
	run.proc?.kill("SIGKILL");
	await run.proc?.exited;
	run.proc = null;
}

async function agenda(run: Run): Promise<Agenda | null> {
	const files = createAgendaFiles(run.data);
	const list = await files.list();
	if (!list.ok) throw new Error(`Cannot read agendas: ${list.error.message}`);
	for (const entry of list.value) {
		const state = await files.load(entry.id);
		if (!state.ok) throw new Error(`Cannot read agenda ${entry.id}: ${state.error.message}`);
		if (belongsTo(state.value, { repo: REPO, number: run.rootIssue })) return state.value;
	}
	return null;
}

const ticketOf = (state: Agenda | null, id: string) => state?.tickets.find((ticket) => ticket.id === id);

async function waitUntil(run: Run, label: string, ready: (state: Agenda | null) => boolean | Promise<boolean>): Promise<void> {
	const deadline = Date.now() + run.deadlineMs;
	for (;;) {
		const state = await agenda(run);
		if (await ready(state)) return;
		if (run.proc && run.proc.exitCode !== null) throw new Error(`omp exited (${run.proc.exitCode}) while waiting for ${label}`);
		if (Date.now() > deadline)
			throw new Error(
				`Timed out waiting for ${label}; agenda: ${JSON.stringify(state?.tickets.map((ticket) => ({ id: ticket.id, state: ticket.state, revision: ticket.revision, notes: ticket.notes.map((note) => note.text) })))}`,
			);
		await Bun.sleep(300);
	}
}

const completed = (state: Agenda | null) => state?.lifecycle === "completed";

const logSchema = z.object({
	at: z.number(),
	session: z.string().nullable(),
	kind: z.enum(["main", "seat"]),
	role: z.string().optional(),
	ticket: z.string().optional(),
	note: z.string(),
	tools: z.array(z.string()),
	step: z.object({ name: z.string().optional(), args: z.record(z.string(), z.unknown()).optional(), text: z.string().optional() }),
});
export type LogEntry = z.infer<typeof logSchema>;
type NormalizedDispatchAction = {
	op: string;
	ticketId?: string;
	role?: string;
	revision?: number;
	kind?: string;
	agenda?: string;
	effects?: unknown;
};

function normalizeDispatchCall(name: string | undefined, args: Record<string, unknown> | undefined): NormalizedDispatchAction | null {
	if (!args) return null;
	if (name === "dispatch_ticket") {
		if (typeof args.convene === "object" && args.convene !== null) return { op: "convene" };
		if (typeof args.resume === "object" && args.resume !== null) {
			const agenda = (args.resume as { agenda?: unknown }).agenda;
			return { op: "resume", ...(typeof agenda === "string" ? { agenda } : {}) };
		}
		if (typeof args.finish === "object" && args.finish !== null) return { op: "finish" };
	}
	if (name === "dispatch_step") {
		const ticketId = typeof args.ticketId === "string" ? args.ticketId : undefined;
		if (args.launch === true) {
			const role = args.role;
			return {
				op: "launch",
				...(ticketId !== undefined ? { ticketId } : {}),
				...(typeof role === "string" ? { role } : {}),
			};
		}
		if (typeof args.resolve === "object" && args.resolve !== null) {
			const resolve = args.resolve as { revision?: unknown; kind?: unknown; effects?: unknown };
			return {
				op: "resolve",
				...(ticketId !== undefined ? { ticketId } : {}),
				...(typeof resolve.revision === "number" ? { revision: resolve.revision } : {}),
				...(typeof resolve.kind === "string" ? { kind: resolve.kind } : {}),
				...(resolve.effects !== undefined ? { effects: resolve.effects } : {}),
			};
		}
		if (typeof args.unimplemented === "object" && args.unimplemented !== null) {
			const declared = args.unimplemented as { revision?: unknown; cause?: unknown };
			return {
				op: "unimplemented",
				...(ticketId !== undefined ? { ticketId } : {}),
				...(typeof declared.revision === "number" ? { revision: declared.revision } : {}),
				...(typeof declared.cause === "string" ? { kind: declared.cause } : {}),
			};
		}
	}
	return null;
}

function modelLog(run: Run): LogEntry[] {
	return readFileSync(run.scenario.log, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => logSchema.parse(JSON.parse(line)));
}

function dispatchInput(entry: LogEntry): NormalizedDispatchAction | null {
	return normalizeDispatchCall(entry.step.name, entry.step.args);
}

const sessionLineSchema = z.object({ type: z.string() }).passthrough();
export type SeatSession = {
	file: string;
	id: string;
	parent: string | null;
	role: string;
	ticket: string;
	lines: z.infer<typeof sessionLineSchema>[];
};

function seatSessions(run: Run, agendaId: string): SeatSession[] {
	const dir = join(run.data, "sessions", agendaId);
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((name) => name.endsWith(".jsonl"))
		.sort()
		.map((name) => {
			const raw = readFileSync(join(dir, name), "utf8");
			const lines = raw
				.split("\n")
				.filter(Boolean)
				.map((line) => sessionLineSchema.parse(JSON.parse(line)));
			const header = lines.find((line) => line.type === "session");
			const seat = /You are the ([\w-]+) seat for dispatch ticket (\S+?)\. /.exec(raw);
			return {
				file: join(dir, name),
				id: typeof header?.id === "string" ? header.id : "",
				parent: typeof header?.parentSession === "string" ? header.parentSession : null,
				role: seat?.[1] ?? "?",
				ticket: seat?.[2] ?? "?",
				lines,
			};
		});
}

const callSchema = z
	.object({
		type: z.literal("toolCall"),
		id: z.string(),
		name: z.string(),
		arguments: z.record(z.string(), z.unknown()),
	})
	.passthrough();
const messageLineSchema = z
	.object({ message: z.object({ role: z.string(), content: z.unknown(), toolCallId: z.string().optional() }).passthrough() })
	.passthrough();

function acceptedVerdicts(sessions: SeatSession[]): { ticket: string; role: string; note: string }[] {
	const out: { ticket: string; role: string; note: string }[] = [];
	for (const session of sessions) {
		const messages = seatMessages(session);
		for (const message of messages) {
			if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
			for (const block of message.content) {
				const call = callSchema.safeParse(block);
				if (!call.success || call.data.name !== "dispatch_verdict") continue;
				const result = messages.find((item) => item.role === "toolResult" && item.toolCallId === call.data.id);
				const note = typeof call.data.arguments.note === "string" ? call.data.arguments.note : "";
				if (result && JSON.stringify(result.content).includes('\\"ok\\":true'))
					out.push({ ticket: session.ticket, role: session.role, note });
			}
		}
	}
	return out;
}

function seatMessages(session: SeatSession) {
	return session.lines.flatMap((line) => {
		const parsed = messageLineSchema.safeParse(line);
		return parsed.success ? [parsed.data.message] : [];
	});
}

function seatResults(session: SeatSession, tool: string): string[] {
	const messages = seatMessages(session);
	return messages.flatMap((message) =>
		message.role !== "assistant" || !Array.isArray(message.content)
			? []
			: message.content.flatMap((block) => {
					const call = callSchema.safeParse(block);
					if (!call.success || call.data.name !== tool) return [];
					const result = messages.find((item) => item.role === "toolResult" && item.toolCallId === call.data.id);
					return [JSON.stringify(result?.content ?? null)];
				}),
	);
}

const REMINDER = "Dispatch kept this ";
const reminders = (session: SeatSession) =>
	seatMessages(session).filter((message) => message.role === "user" && JSON.stringify(message.content).includes(REMINDER)).length;
const rulingNotes = (state: Agenda | null, id: string) => ticketOf(state, id)?.notes.filter((note) => note.kind === "ruling") ?? [];
const wokenFor = (run: Run, key: string) => modelLog(run).some((entry) => entry.kind === "main" && entry.note.includes(key));

const resultTextSchema = z.array(z.object({ type: z.literal("text"), text: z.string() }));
const dispatchReplySchema = z
	.object({
		ok: z.boolean(),
		error: z
			.object({ error: z.object({ kind: z.string(), message: z.string() }).optional() })
			.passthrough()
			.optional(),
	})
	.passthrough();
type MainCall = { input: NormalizedDispatchAction; reply: z.infer<typeof dispatchReplySchema> | null };

function mainCalls(run: Run): MainCall[] {
	const replyOf = (content: unknown): MainCall["reply"] => {
		const text = resultTextSchema.safeParse(content);
		if (!text.success) return null;
		try {
			const reply = dispatchReplySchema.safeParse(JSON.parse(text.data.map((item) => item.text).join("")));
			return reply.success ? reply.data : null;
		} catch {
			return null;
		}
	};
	return readdirSync(run.mainSessions)
		.filter((name) => name.endsWith(".jsonl"))
		.sort()
		.flatMap((name) => {
			const messages = readFileSync(join(run.mainSessions, name), "utf8")
				.split("\n")
				.filter(Boolean)
				.flatMap((line) => {
					const parsed = messageLineSchema.safeParse(JSON.parse(line));
					return parsed.success ? [parsed.data.message] : [];
				});
			return messages.flatMap((message) =>
				message.role !== "assistant" || !Array.isArray(message.content)
					? []
					: message.content.flatMap((block) => {
							const call = callSchema.safeParse(block);
							if (!call.success) return [];
							const normalized = normalizeDispatchCall(call.data.name, call.data.arguments);
							if (!normalized) return [];
							return [
								{
									input: normalized,
									reply: replyOf(messages.find((item) => item.role === "toolResult" && item.toolCallId === call.data.id)?.content),
								},
							];
						}),
			);
		});
}

const simState = (run: Run): SimState => withState(run.github, (state) => structuredClone(state));
const gitIn = (run: Run, args: string[]) => git(remotePath(run.github, KEY), args, true);

async function commonChecks(run: Run, expectOnMain: Expect, expected?: Record<string, string[]>): Promise<string[]> {
	const failures: string[] = [];
	const state = await agenda(run);
	if (!completed(state)) failures.push(`agenda is ${state?.lifecycle ?? "missing"}, not completed`);
	const unhandled = readFileSync(join(run.github, "requests.jsonl"), "utf8")
		.split("\n")
		.filter((line) => line.includes('"unhandled":true'));
	if (unhandled.length)
		failures.push(`simulated GitHub got ${unhandled.length} unmodelled requests, first: ${unhandled[0]!.slice(0, 400)}`);
	const log = modelLog(run);
	const launches = log
		.filter((entry) => entry.kind === "main")
		.map(dispatchInput)
		.filter((input) => input?.op === "launch");
	for (const ticket of run.scenario.tickets) {
		const count = launches.filter((input) => input?.ticketId === ticket.id).length;
		if (count !== 1) failures.push(`Main launched ${ticket.id} ${count} times`);
	}
	if (launches.some((input) => input?.role !== undefined)) failures.push("Main named a role in launch");
	const launched = new Set<string>(),
		resolved = new Set<string>();
	const groups = new Map<string, LogEntry[]>();
	for (const entry of log.filter((item) => item.kind === "main"))
		groups.set(`${entry.session}:${entry.note}`, [...(groups.get(`${entry.session}:${entry.note}`) ?? []), entry]);
	for (const [, entries] of groups) {
		const keys = entries[0]!.note.slice(entries[0]!.note.indexOf(":") + 1);
		if (keys !== "start")
			for (const key of keys.split(", ")) {
				if (key.startsWith("launch:") && launched.has(key.slice(7))) failures.push(`Main was woken for ${key} after launching it`);
				if (key.startsWith("escalated:") && resolved.has(key.slice(10))) failures.push(`Main was woken for ${key} after resolving it`);
			}
		for (const input of entries.map(dispatchInput)) {
			if (input?.op === "launch" && input.ticketId) launched.add(input.ticketId);
			if ((input?.op === "resolve" || input?.op === "unimplemented") && input.ticketId) resolved.add(`${input.ticketId}:${input.revision}`);
		}
	}
	const sim = simState(run);
	const verdicts = acceptedVerdicts(seatSessions(run, state?.id ?? ""));
	const subjects = judgeSubjects(run.workflow);
	const enteredJudges = (id: string) =>
		Object.keys(ticketOf(state, id)?.visits ?? {}).flatMap((name) => {
			const definition = run.workflow.ticket.states[name];
			return definition?.kind === "judge" ? definition.judges.map((judge) => judge.role) : [];
		});
	for (const ticket of run.scenario.tickets.filter((item) => Object.keys(item.gate).length > 0)) {
		const roles = expected?.[ticket.id] ?? enteredJudges(ticket.id);
		if (!roles.length) failures.push(`${ticket.id} entered no judge state`);
		for (const role of roles)
			if (!verdicts.some((verdict) => verdict.ticket === ticket.id && verdict.role === role))
				failures.push(`${ticket.id} has no accepted ${role} verdict in its transcripts`);
	}
	if (run.scenario.parent !== null)
		for (const role of parentSeatRoles(run.workflow))
			if (!verdicts.some((verdict) => verdict.role === role)) failures.push(`no accepted ${role} closure verdict in the transcripts`);
	for (const verdict of verdicts) {
		const head = /HEAD ([0-9a-f]{40})/.exec(verdict.note)?.[1];
		if (!head) {
			failures.push(`${verdict.ticket} ${verdict.role} verdict has no observed HEAD`);
			continue;
		}
		if (subjects.get(verdict.role) === "parent") {
			if (gitIn(run, ["merge-base", "--is-ancestor", head, "main"]).code !== 0)
				failures.push(`${verdict.role} sat on ${head}, which is not on main`);
			continue;
		}
		const spec = run.scenario.tickets.find((ticket) => ticket.id === verdict.ticket);
		const pr = sim.prs.find((item) => item.state === "MERGED" && spec && item.body.includes(`#${spec.issue}`));
		if (!pr?.mergeCommit) {
			failures.push(`${verdict.ticket} has no merged PR`);
			continue;
		}
		if (subjects.get(verdict.role) === "mergeCommit") {
			if (head !== pr.mergeCommit) failures.push(`${verdict.ticket} ${verdict.role} sat on ${head}, not merge ${pr.mergeCommit}`);
		} else if (
			gitIn(run, ["merge-base", "--is-ancestor", head, pr.lastHead]).code !== 0 ||
			gitIn(run, ["merge-base", "--is-ancestor", head, `${pr.mergeCommit}^1`]).code === 0
		) {
			failures.push(`${verdict.ticket} ${verdict.role} sat on ${head}, which is not a commit of its PR`);
		}
	}
	for (const issue of sim.issues) if (issue.state !== "CLOSED") failures.push(`issue #${issue.number} is still open`);
	if (!run.meerkat) {
		const marked = sim.issues.flatMap((issue) =>
			issue.comments.filter((comment) => comment.body.includes("<!-- meerkat:")).map(() => issue.number),
		);
		if (marked.length) failures.push(`Meerkat is off, but issues ${marked.join(", ")} carry meerkat: comments`);
		if (sim.project.items.length) failures.push(`Meerkat is off, but the Project holds items ${JSON.stringify(sim.project.items)}`);
	}
	for (const [path, content] of Object.entries(expectOnMain)) {
		const actual = gitIn(run, ["show", `main:${path}`]);
		if (actual.code !== 0 || (`${actual.stdout}\n` !== content && actual.stdout !== content.trimEnd()))
			failures.push(`main:${path} is ${JSON.stringify(actual.stdout)}, expected ${JSON.stringify(content)}`);
	}
	return failures;
}

function owners(sessions: SeatSession[], ticket: string, role = "owner"): SeatSession[] {
	return sessions.filter((session) => session.role === role && session.ticket === ticket);
}

async function meerkatChecks(run: Run): Promise<string[]> {
	const failures: string[] = [];
	const state = await agenda(run),
		sim = simState(run);
	if (!state) return ["no agenda"];
	const sessions = seatSessions(run, state.id);
	for (const spec of run.scenario.tickets) {
		const issue = sim.issues.find((item) => item.number === spec.issue);
		const impls = (issue?.comments ?? []).flatMap((comment) => {
			const read = parseMarker(comment.id, comment.body);
			return read.kind === "marker" && read.fact.kind === "impl" ? [read.fact.json] : [];
		});
		const workers = sessions.filter((session) => session.ticket === spec.id && run.scenario.workRoles.includes(session.role));
		if (!workers.length) failures.push(`${spec.id} has no work seat session`);
		if (impls.length !== workers.length) failures.push(`${spec.id} has ${impls.length} impl markers for ${workers.length} work sessions`);
		for (const worker of workers) {
			const own = impls.filter((impl) => impl.session === worker.id);
			if (own.length !== 1) failures.push(`${spec.id} session ${worker.id} has ${own.length} impl markers`);
			for (const impl of own)
				if (impl.file !== worker.file || impl.host !== hostname() || impl.agenda !== state.id)
					failures.push(
						`${spec.id} impl marker ${JSON.stringify(impl)} does not name ${worker.file} on ${hostname()} in agenda ${state.id}`,
					);
		}
		const item = sim.project.items.find((entry) => entry.number === spec.issue);
		if (JSON.stringify(item?.history) !== JSON.stringify(["In Progress", "Done"]))
			failures.push(`${spec.id} Project Status went ${JSON.stringify(item?.history)}, not In Progress then Done`);
	}
	if (run.scenario.parent !== null && sim.project.items.some((item) => item.number === run.scenario.parent))
		failures.push("the parent issue was given a Project Status");
	const unconfirmed = state.effects.filter(
		(effect) => (effect.action.kind === "comment" || effect.action.kind === "setProjectField") && effect.state.kind !== "confirmed",
	);
	if (unconfirmed.length)
		failures.push(
			`Meerkat effects not source-confirmed: ${JSON.stringify(unconfirmed.map((effect) => ({ id: effect.id, kind: effect.action.kind, state: effect.state.kind })))}`,
		);
	return failures;
}

const commit = (write: Record<string, string>) => ({ kind: "commit" as const, write });
const ticket = (id: string, issue: number, owner: TicketSpec["owner"], gate: Expect, extra: Partial<TicketSpec> = {}): TicketSpec => ({
	id,
	issue,
	dependsOn: [],
	owner,
	gate,
	...extra,
});

const TREE_FILES = { "a1.txt": "0\n", "a2.txt": "0\n", "shared.txt": "L1=0\nL2=0\n", "c.txt": "0\n", "d.txt": "0\n", "e.txt": "1\n" };
const TREE_DONE = {
	"a1.txt": "1\n",
	"a2.txt": "1\n",
	"shared.txt": "L1=1\nL2=1\n",
	"c.txt": "1\n",
	"c.verify": "1\n",
	"d.txt": "1\n",
	"e.txt": "1\n",
};

const FOREIGN_AGENDA = join(ROOT, "tests/sim/fixtures/9c825bdb-049d-4098-8836-0559bfd96760.json");

const RESTART_MEERKAT = {
	files: { "m.txt": "0\n" },
	issues: [{ title: "M" }],
	requiredChecks: [],
	ci: { default: "SUCCESS" as const, failMarker: null },
	rootIssue: 1,
};
const RESTART_MEERKAT_TICKET = ticket("M", 1, [commit({ "m.txt": "1\n" }), commit({ "m.verify": "1\n" })], {
	"m.txt": "1\n",
	"m.verify": "1\n",
});
const heldComment = (state: Agenda | null) => state?.effects.filter((effect) => effect.action.kind === "comment")[1];
const commentCount = (run: Run) => simState(run).issues.reduce((count, issue) => count + issue.comments.length, 0);
const heldBody = (state: Agenda | null) => {
	const held = heldComment(state);
	return held?.action.kind === "comment" ? held.action.body : null;
};

const mainNotifications = (run: Run) =>
	modelLog(run)
		.filter((entry) => entry.kind === "main")
		.map((entry) => entry.note.slice(entry.note.indexOf(":") + 1).split(", "));

async function restartMeerkatChecks(run: Run, attempts: number): Promise<string[]> {
	const failures = [...(await commonChecks(run, { "m.txt": "1\n", "m.verify": "1\n" })), ...(await meerkatChecks(run))];
	const state = await agenda(run);
	const held = heldComment(state);
	const m = ticketOf(state, "M");
	if (m?.notes.some((note) => note.kind === "escalation")) failures.push(`the interrupted comment escalated M: ${JSON.stringify(m.notes)}`);
	if (held?.state.kind !== "confirmed") failures.push(`the interrupted comment effect is ${held?.state.kind}, not source-confirmed`);
	if (held?.attempt !== attempts) failures.push(`the interrupted comment effect was sent ${held?.attempt} times, not ${attempts}`);
	const sessions = owners(seatSessions(run, state!.id), "M");
	const posts = readFileSync(join(run.github, "requests.jsonl"), "utf8")
		.split("\n")
		.filter((line) => line.includes('"method":"POST"') && /\/issues\/\d+\/comments"/.test(line) && !line.includes('"dropped":true'));
	if (sessions.length !== 3 || posts.length !== sessions.length)
		failures.push(
			`${posts.length} recorded comment POSTs for ${sessions.length} Owner sessions; expected one each for the first, the interrupted and the resumed Owner`,
		);
	return failures;
}

async function killBeforeWrite(run: Run, outcome: "release" | "drop"): Promise<void> {
	const markers = join(run.dir, "markers");
	await waitUntil(run, "the held impl comment request", () => existsSync(join(markers, "comment-arrived")));
	if (commentCount(run) !== 1)
		throw new Error(`the held comment reached the simulated GitHub before the kill: ${commentCount(run)} comments`);
	await kill(run);
	start(run);
	await waitUntil(run, "the interrupted comment failed", (state) => heldComment(state)?.state.kind === "failed");
	const body = heldBody(await agenda(run));
	writeFileSync(join(markers, `${outcome}-comment`), "");
	if (outcome === "release")
		await waitUntil(run, "the late comment on the simulated GitHub", () =>
			simState(run).issues.some((issue) => issue.comments.some((comment) => comment.body === body)),
		);
	else
		await waitUntil(run, "the held request dropped", () =>
			readFileSync(join(run.github, "requests.jsonl"), "utf8").includes('"dropped":true'),
		);
	await waitUntil(
		run,
		"M delivered with the comment still failed",
		(state) => ticketOf(state, "M")?.state === "Done" && heldComment(state)?.state.kind === "failed",
	);
	writeFileSync(join(markers, "retry-failed"), "");
	await waitUntil(run, "completion after the retry", completed);
}

async function retriedChecks(run: Run, attempts: number): Promise<string[]> {
	const failures = await restartMeerkatChecks(run, attempts);
	const state = await agenda(run);
	const held = heldComment(state)!;
	const key = `failed:M:${held.id}`;
	if (!mainNotifications(run).some((keys) => keys.includes(key))) failures.push(`Main was not woken for ${key}`);
	const calls = mainCalls(run);
	const resolved = calls.findIndex((call) => call.input.op === "resolve" && call.reply?.ok === true);
	const finishes = calls.slice(0, resolved < 0 ? calls.length : resolved).filter((call) => call.input.op === "finish");
	if (!finishes.some((call) => call.reply?.ok === false && call.reply.error?.error?.kind === "invalidTransition"))
		failures.push(`finish was not refused before the retry: ${JSON.stringify(finishes.map((call) => call.reply))}`);
	if (resolved < 0 || JSON.stringify(calls[resolved]!.input.effects) !== JSON.stringify([{ effectId: held.id, disposition: "retry" }]))
		failures.push(
			`Main did not settle ${held.id} with an accepted retry: ${JSON.stringify(calls.filter((call) => call.input.op === "resolve"))}`,
		);
	if (rulingNotes(state, "M").length !== 1) failures.push(`M took ${rulingNotes(state, "M").length} rulings, not the one retry`);
	const body = heldBody(state);
	const copies = simState(run).issues.flatMap((issue) => issue.comments.filter((comment) => comment.body === body)).length;
	if (copies !== 1) failures.push(`the simulated GitHub holds ${copies} comments with the held body, not one`);
	return failures;
}

export const cases: Case[] = [
	{
		name: "tree",
		files: TREE_FILES,
		issues: [
			{ title: "Parent", children: [2, 3, 4, 5, 6, 7, 8] },
			{ title: "A1" },
			{ title: "A2" },
			{ title: "B1" },
			{ title: "B2" },
			{ title: "C" },
			{ title: "D" },
			{ title: "E" },
		],
		requiredChecks: [],
		ci: { default: "SUCCESS", failMarker: null },
		rootIssue: 1,
		scenario: () => ({
			parent: 1,
			closure: TREE_DONE,
			tickets: [
				ticket("A1", 2, [commit({ "a1.txt": "1\n" })], { "a1.txt": "1\n" }),
				ticket("A2", 3, [commit({ "a2.txt": "1\n" })], { "a2.txt": "1\n" }),
				ticket("B1", 4, [commit({ "shared.txt": "L1=1\nL2=0\n" })], { "shared.txt": "L1=1\nL2=0\n" }),
				ticket("B2", 5, [commit({ "shared.txt": "L1=1\nL2=1\n" })], { "shared.txt": "L1=1\nL2=1\n" }, { dependsOn: ["B1"] }),
				ticket("C", 6, [commit({ "c.txt": "1\n" }), commit({ "c.verify": "1\n" })], { "c.txt": "1\n", "c.verify": "1\n" }),
				ticket(
					"D",
					7,
					[
						{ kind: "escalate", escalation: "blocked", cause: "contract", reason: "Clauses demand d.txt=1 and d.txt=2." },
						commit({ "d.txt": "1\n" }),
					],
					{ "d.txt": "1\n" },
					{ rulings: [{ kind: "normative", to: "Coding", ruling: "Clause 1 governs: d.txt must be 1." }] },
				),
				ticket(
					"E",
					8,
					[{ kind: "escalate", escalation: "noCode", reason: "e.txt is already 1." }],
					{},
					{
						rulings: [
							{ kind: "normative", to: "Closing", ruling: "e.txt already satisfies the contract.", noCode: "e.txt is already 1 on main." },
						],
					},
				),
			],
		}),
		async check(run) {
			const failures = await commonChecks(run, TREE_DONE);
			const state = await agenda(run);
			const sessions = seatSessions(run, state!.id);
			for (const id of ["C", "D"]) {
				const [first, second] = owners(sessions, id);
				if (!first || !second || second.parent !== first.id)
					failures.push(
						`${id} rework Owner is not a fork of its first Owner (${owners(sessions, id)
							.map((item) => `${item.id}<-${item.parent}`)
							.join(", ")})`,
					);
				if (!first || !second) continue;
				const header = (session: SeatSession) => session.lines.find((line) => line.type === "session");
				const firstKey = header(first)?.providerPromptCacheKey ?? first.id;
				if (header(second)?.providerPromptCacheKey !== firstKey)
					failures.push(
						`${id} rework Owner prompt cache key is ${String(header(second)?.providerPromptCacheKey)}, not ${String(firstKey)}`,
					);
				const reset = (session: SeatSession) =>
					session.lines.some(
						(line) => line.type === "custom" && line.customType === "user_todo_edit" && JSON.stringify(line.data) === '{"phases":[]}',
					);
				if (reset(first) || !reset(second)) failures.push(`${id} rework Owner did not reset its inherited todo list`);
			}
			for (const gate of sessions.filter((session) => session.role !== "owner"))
				if (gate.parent) failures.push(`${gate.ticket} ${gate.role} session inherited history`);
			for (const session of sessions) {
				const init = session.lines.find((line) => line.type === "session_init");
				const tools = Array.isArray(init?.tools) ? init.tools : [];
				const expectedTools =
					session.role === "owner" ? ["dispatch_submit", "dispatch_escalate"] : ["dispatch_verdict", "dispatch_escalate"];
				for (const name of expectedTools)
					if (!tools.includes(name)) failures.push(`${session.ticket} ${session.role} seat lacks ${name}: ${JSON.stringify(tools)}`);
				const seatsSpawn = session.role === "owner" ? run.maxRecursionDepth !== 0 : run.maxRecursionDepth < 0 || run.maxRecursionDepth > 1;
				if (tools.includes("task") !== seatsSpawn)
					failures.push(
						`${session.ticket} ${session.role} seat ${seatsSpawn ? "lacks" : "has"} task at task.maxRecursionDepth ${run.maxRecursionDepth}: ${JSON.stringify(tools)}`,
					);
				if (init?.spawns !== "*") failures.push(`${session.ticket} ${session.role} seat spawns ${JSON.stringify(init?.spawns)}, not "*"`);
				const cache = session.lines.find((line) => line.type === "custom" && line.customType === "dispatch-cache-policy");
				const ttl = session.role === "owner" ? "1h" : "5m";
				if (!JSON.stringify(cache?.data ?? null).includes(`"cacheTtl":"${ttl}"`))
					failures.push(`${session.ticket} ${session.role} seat recorded cache policy ${JSON.stringify(cache?.data ?? null)}, not ${ttl}`);
			}
			if (ticketOf(state, "E")?.terminal?.kind !== "noCode") failures.push("E did not finish as noCode");
			const d = ticketOf(state, "D");
			if (d?.terminal?.kind !== "merged" || d.contract.revision !== 2 || d.rulings.length !== 1)
				failures.push(
					`D did not merge on the contract its normative ruling revised: ${JSON.stringify({ terminal: d?.terminal, contract: d?.contract.revision, rulings: d?.rulings })}`,
				);
			if (state?.closure?.state !== "Done") failures.push("closure is not Done");
			return failures;
		},
	},
	{
		name: "ci",
		files: { "p.txt": "0\n", "f.txt": "0\n" },
		issues: [{ title: "P" }, { title: "F" }],
		requiredChecks: ["ci/sim"],
		ci: { default: "PENDING", failMarker: "BROKEN" },
		rootIssue: 1,
		scenario: () => ({
			parent: null,
			closure: {},
			tickets: [
				ticket("P", 1, [commit({ "p.txt": "1\n" })], { "p.txt": "1\n" }),
				ticket("F", 2, [commit({ "f.txt": "1\n", BROKEN: "x\n" }), { kind: "commit", write: { "f.txt": "1\n" }, remove: ["BROKEN"] }], {
					"f.txt": "1\n",
				}),
			],
		}),
		async drive(run) {
			const seen = new Map<string, number>(),
				flips: { sha: string; at: number }[] = [];
			await waitUntil(run, "completion with CI", async (state) => {
				withState(run.github, (sim) => {
					for (const pr of sim.prs.filter((item) => item.state === "OPEN")) {
						if (sim.ci[pr.lastHead] || gitIn(run, ["cat-file", "-e", `${pr.lastHead}:BROKEN`]).code === 0) continue;
						const first = seen.get(pr.lastHead) ?? Date.now();
						seen.set(pr.lastHead, first);
						if (Date.now() - first >= 3000) {
							sim.ci[pr.lastHead] = "SUCCESS";
							flips.push({ sha: pr.lastHead, at: Date.now() });
						}
					}
				});
				return completed(state);
			});
			writeFileSync(join(run.dir, "ci-flips.json"), JSON.stringify(flips));
		},
		async check(run) {
			const failures = await commonChecks(run, { "p.txt": "1\n", "f.txt": "1\n" });
			const flips = z
				.array(z.object({ sha: z.string(), at: z.number() }))
				.parse(JSON.parse(readFileSync(join(run.dir, "ci-flips.json"), "utf8")));
			for (const entry of modelLog(run).filter(
				(item) =>
					item.kind === "seat" &&
					item.role !== undefined &&
					judgeSubjects(run.workflow).get(item.role) === "pullRequest" &&
					item.note === "inspect",
			)) {
				const flipped = flips.filter((flip) => flip.at <= entry.at);
				if (!flipped.length) failures.push(`${entry.ticket} ${entry.role} started before any required check passed`);
			}
			const state = await agenda(run);
			if (!ticketOf(state, "F")?.notes.some((note) => note.kind === "checks"))
				failures.push("F was never returned to Coding by failing CI");
			const [first, second] = owners(seatSessions(run, state!.id), "F");
			if (!first || second?.parent !== first.id) failures.push("F rework Owner is not a fork");
			return failures;
		},
	},
	{
		name: "head",
		files: { "h.txt": "0\n" },
		issues: [{ title: "H" }],
		requiredChecks: [],
		ci: { default: "SUCCESS", failMarker: null },
		rootIssue: 1,
		scenario: (markers) => ({
			parent: null,
			closure: {},
			tickets: [
				ticket(
					"H",
					1,
					[
						{
							kind: "commit",
							write: { "h.txt": "1\n" },
							after: { kind: "push", waitFor: join(markers, "move-head"), write: { "h.txt": "2\n" } },
						},
					],
					{ "h.txt": "2\n" },
					{ hold: { roles: ["review", "accept"], marker: join(markers, "release-gates") } },
				),
			],
		}),
		async drive(run) {
			const markers = join(run.dir, "markers");
			await waitUntil(run, "both gates seated on the first head", () => {
				const inspecting = modelLog(run)
					.filter((entry) => entry.ticket === "H" && entry.note === "inspect")
					.map((entry) => entry.role);
				return inspecting.includes("review") && inspecting.includes("accept");
			});
			writeFileSync(join(markers, "move-head"), "");
			await waitUntil(
				run,
				"the new head to restart the gates",
				(state) => ticketOf(state, "H")?.notes.some((note) => note.text.startsWith("Open PR changed to head")) ?? false,
			);
			writeFileSync(join(markers, "release-gates"), "");
			await waitUntil(run, "completion", completed);
		},
		async check(run) {
			const failures = await commonChecks(run, { "h.txt": "2\n" });
			const state = await agenda(run);
			const notes = ticketOf(state, "H")?.notes ?? [];
			if (notes.some((note) => note.kind === "escalation" || note.text.includes("changed after approval")))
				failures.push(`H escalated on a legitimate PR update: ${JSON.stringify(notes)}`);
			const sessions = seatSessions(run, state!.id);
			if (acceptedVerdicts(sessions).some((verdict) => verdict.ticket === "H" && verdict.note.includes('h.txt="1\\n"')))
				failures.push("a gate on the superseded head had its verdict accepted");
			const reviews = sessions.filter((session) => session.ticket === "H" && session.role === "review");
			if (reviews.length < 2) failures.push(`expected a fresh review seat for the new head, found ${reviews.length}`);
			return failures;
		},
	},
	{
		name: "abandon",
		files: { "q.txt": "0\n" },
		issues: [{ title: "Q" }],
		requiredChecks: [],
		ci: { default: "SUCCESS", failMarker: null },
		rootIssue: 1,
		scenario: () => ({
			parent: null,
			closure: {},
			tickets: [
				ticket(
					"Q",
					1,
					[{ kind: "quit" }, commit({ "q.txt": "1\n" })],
					{ "q.txt": "1\n" },
					{
						judgeFailure: { role: "review", message: "sim rate limit" },
						rulings: [{ kind: "operational", to: "Coding", ruling: "Try again." }],
					},
				),
			],
		}),
		async check(run) {
			const failures = await commonChecks(run, { "q.txt": "1\n" });
			const state = await agenda(run);
			const notes = ticketOf(state, "Q")?.notes ?? [];
			if (!notes.some((note) => note.text.endsWith("the session ended without submit, verdict, or escalate after 3 continue reminders")))
				failures.push(`the abandoned Owner's escalation note is wrong: ${JSON.stringify(notes)}`);
			if (notes.some((note) => note.kind === "escalation" && note.text.includes("sim rate limit")))
				failures.push(`the rate-limited review seat escalated instead of backing off: ${JSON.stringify(notes)}`);
			const reviews = seatSessions(run, state!.id).filter((session) => session.ticket === "Q" && session.role === "review");
			const resumed = (session: SeatSession) =>
				seatMessages(session).some(
					(message) =>
						message.role === "user" && JSON.stringify(message.content).includes("Dispatch resumed this seat in the same session after"),
				);
			if (reviews.length !== 1 || !resumed(reviews[0]!) || seatResults(reviews[0]!, "dispatch_verdict").length !== 1)
				failures.push(`the rate-limited review seat did not resume its own session to one verdict (${reviews.length} review sessions)`);
			if (!modelLog(run).some((entry) => entry.kind === "main" && entry.note.includes("escalated:Q:")))
				failures.push("Main was not woken for the abandoned seat");
			const seats = owners(seatSessions(run, state!.id), "Q");
			const [abandoned, round1] = seats;
			if (seats.length !== 2 || abandoned?.parent || round1?.parent)
				failures.push(`expected two fresh Owner sessions, found ${seats.map((seat) => `${seat.id}<-${seat.parent}`).join(", ")}`);
			if (abandoned && reminders(abandoned) !== 3)
				failures.push(`the quitting Owner got ${reminders(abandoned)} continue reminders before Dispatch escalated, not 3`);
			if (seatSessions(run, state!.id).some((session) => session.ticket === "Q" && session.role === "review" && reminders(session) > 0))
				failures.push("a Q review seat got continue reminders although its model request failed or it handed off");
			return failures;
		},
	},
	{
		name: "stall",
		files: { "s.txt": "0\n" },
		issues: [{ title: "S" }],
		requiredChecks: [],
		ci: { default: "SUCCESS", failMarker: null },
		rootIssue: 1,
		scenario: () => ({
			parent: null,
			closure: {},
			tickets: [ticket("S", 1, [{ kind: "commit", stopFirst: true, write: { "s.txt": "1\n" } }], { "s.txt": "1\n" })],
		}),
		async check(run) {
			const failures = await commonChecks(run, { "s.txt": "1\n" });
			const state = await agenda(run);
			const sessions = owners(seatSessions(run, state!.id), "S");
			if (sessions.length !== 1 || reminders(sessions[0]!) !== 1)
				failures.push(
					`the stalled Owner should finish in its one session after one continue reminder: ${sessions.map(reminders).join(", ")} reminders over ${sessions.length} sessions`,
				);
			if (ticketOf(state, "S")?.notes.some((note) => note.kind === "escalation"))
				failures.push(`the stalled Owner escalated S: ${JSON.stringify(ticketOf(state, "S")?.notes)}`);
			if (wokenFor(run, "escalated:S:")) failures.push("Main was woken for the stalled Owner");
			return failures;
		},
	},
	{
		name: "infra",
		files: { "i.txt": "0\n" },
		issues: [{ title: "I" }],
		requiredChecks: [],
		ci: { default: "SUCCESS", failMarker: null },
		rootIssue: 1,
		scenario: () => ({
			parent: null,
			closure: {},
			tickets: [
				ticket(
					"I",
					1,
					[
						{
							kind: "commit",
							before: [
								{
									kind: "call",
									name: "dispatch_escalate",
									args: { kind: "blocked", cause: "infrastructure", reason: "The CI runner image fails to boot." },
								},
							],
							write: { "i.txt": "1\n" },
						},
					],
					{ "i.txt": "1\n" },
				),
			],
		}),
		async check(run) {
			const failures = await commonChecks(run, { "i.txt": "1\n" });
			const state = await agenda(run);
			const sessions = owners(seatSessions(run, state!.id), "I");
			const refused = sessions.flatMap((session) => seatResults(session, "dispatch_escalate"));
			if (refused.length !== 1 || !refused[0]!.includes("infrastructureFault"))
				failures.push(`the infrastructure escalation was not refused at the seat: ${JSON.stringify(refused)}`);
			if (sessions.length !== 1) failures.push(`I took ${sessions.length} Owner sessions, not one`);
			if (ticketOf(state, "I")?.notes.some((note) => note.kind === "escalation"))
				failures.push(`the infrastructure fault escalated I: ${JSON.stringify(ticketOf(state, "I")?.notes)}`);
			if (wokenFor(run, "escalated:I:")) failures.push("Main was woken for an infrastructure fault");
			return failures;
		},
	},
	{
		name: "merge-retry",
		files: { "r.txt": "0\n" },
		issues: [{ title: "R" }],
		requiredChecks: [],
		ci: { default: "SUCCESS", failMarker: null },
		mergeFailures: 1,
		rootIssue: 1,
		scenario: () => ({
			parent: null,
			closure: {},
			tickets: [
				ticket(
					"R",
					1,
					[commit({ "r.txt": "1\n" })],
					{ "r.txt": "1\n" },
					{
						rulings: [
							{
								kind: "operational",
								to: "Merging",
								ruling: "The merge request failed transiently; merge the approved head again.",
								retryEffects: true,
							},
						],
					},
				),
			],
		}),
		async check(run) {
			const failures = await commonChecks(run, { "r.txt": "1\n" });
			const state = await agenda(run);
			const r = ticketOf(state, "R");
			const sessions = seatSessions(run, state!.id);
			for (const role of ["review", "accept"]) {
				const seated = sessions.filter((session) => session.ticket === "R" && session.role === role).length;
				if (seated !== 1) failures.push(`R seated ${role} ${seated} times; the operational retry should keep its approval`);
			}
			if (!wokenFor(run, "escalated:R:")) failures.push("Main was not woken for the failed merge");
			const ruled = rulingNotes(state, "R");
			if (ruled.length !== 1 || !ruled[0]!.text.startsWith("operational: ") || r?.rulings.length || r?.contract.revision !== 1)
				failures.push(
					`R was not retried by one operational ruling on its first contract: ${JSON.stringify({ notes: ruled, rulings: r?.rulings, contract: r?.contract.revision })}`,
				);
			const merges = readFileSync(join(run.github, "requests.jsonl"), "utf8")
				.split("\n")
				.filter((line) => line.includes('"merge"'))
				.map((line) => z.object({ status: z.number() }).passthrough().parse(JSON.parse(line)).status);
			if (JSON.stringify(merges) !== "[1,0]") failures.push(`gh pr merge exited ${JSON.stringify(merges)}, not a failure then a merge`);
			return failures;
		},
	},
	{
		name: "unimplemented",
		files: { "u.txt": "0\n" },
		issues: [{ title: "U" }],
		requiredChecks: [],
		ci: { default: "SUCCESS", failMarker: null },
		rootIssue: 1,
		scenario: () => ({
			parent: null,
			closure: {},
			tickets: [
				ticket(
					"U",
					1,
					[
						commit({ "u.txt": "2\n" }),
						commit({ "u.txt": "3\n" }),
						{
							kind: "escalate",
							escalation: "blocked",
							cause: "external",
							reason: "The contract needs u.txt=1, which the retired vendor endpoint must issue; both reviewed attempts failed.",
						},
					],
					{ "u.txt": "1\n" },
					{
						rulings: [
							{
								kind: "unimplemented",
								cause: "external",
								reason: "The vendor endpoint the contract depends on was retired; two reviewed attempts could not deliver it.",
							},
						],
					},
				),
			],
		}),
		async check(run) {
			const failures: string[] = [];
			const state = await agenda(run);
			if (!completed(state)) failures.push(`agenda is ${state?.lifecycle ?? "missing"}, not completed`);
			const u = ticketOf(state, "U");
			if (u?.state !== "Unimplemented" || u.terminal?.kind !== "unimplemented" || u.terminal.cause !== "external" || u.attempts !== 2)
				failures.push(
					`U was not declared unimplemented after two attempts: ${JSON.stringify({ state: u?.state, terminal: u?.terminal, attempts: u?.attempts })}`,
				);
			const declared = mainCalls(run).filter((call) => call.input.op === "unimplemented");
			if (declared.length !== 1 || declared[0]!.reply?.ok !== true || declared[0]!.input.kind !== "external")
				failures.push(`Main's unimplemented declaration was not accepted once: ${JSON.stringify(declared)}`);
			const sessions = owners(seatSessions(run, state!.id), "U");
			if (sessions.length !== 3 || sessions.slice(1).some((session, index) => session.parent !== sessions[index]!.id))
				failures.push(
					`U should take a fresh Owner then two forks: ${sessions.map((session) => `${session.id}<-${session.parent}`).join(", ")}`,
				);
			const sim = simState(run);
			if (sim.issues.find((issue) => issue.number === 1)?.state !== "OPEN") failures.push("the unimplemented issue was closed");
			if (sim.prs.some((pr) => pr.state === "MERGED")) failures.push("an unimplemented ticket merged a PR");
			if (!wokenFor(run, "finish")) failures.push("Main was not woken to finish after the declaration");
			return failures;
		},
	},
	{
		name: "restart",
		files: { "k.txt": "0\n" },
		issues: [{ title: "K" }],
		requiredChecks: [],
		ci: { default: "SUCCESS", failMarker: null },
		rootIssue: 1,
		scenario: (markers) => ({
			parent: null,
			closure: {},
			tickets: [
				ticket(
					"K",
					1,
					[
						{ kind: "commit", write: { "k.txt": "1\n" }, after: { kind: "block", marker: join(markers, "never") } },
						commit({ "k.verify": "1\n" }),
					],
					{ "k.txt": "1\n", "k.verify": "1\n" },
				),
			],
		}),
		async drive(run) {
			await waitUntil(run, "K back in Coding with its Owner mid-tool", (state) => {
				const ticket = ticketOf(state, "K");
				return (
					ticket?.state === "Coding" &&
					ticket.revision >= 2 &&
					modelLog(run).some((entry) => entry.ticket === "K" && entry.role === "owner" && entry.note.startsWith("round 0 step 2"))
				);
			});
			await kill(run);
			const reviewing = SIM_WORKFLOW.ticket.states.Reviewing!;
			const audited: Workflow = {
				...SIM_WORKFLOW,
				ticket: {
					...SIM_WORKFLOW.ticket,
					states: {
						...SIM_WORKFLOW.ticket.states,
						Reviewing: {
							...reviewing,
							kind: "judge",
							judges: [{ role: "audit", agent: "sim-seat", brief: "Audit the PR." }],
						} as TicketState,
					},
				},
			};
			writeFileSync(join(run.data, "workflow.yml"), JSON.stringify(encodeWorkflow(audited)));
			start(run);
			await waitUntil(run, "completion after resume", completed);
		},
		async check(run) {
			const failures = await commonChecks(run, { "k.txt": "1\n", "k.verify": "1\n" });
			if (!modelLog(run).some((entry) => entry.kind === "main" && dispatchInput(entry)?.op === "resume"))
				failures.push("Main did not resume the saved agenda");
			const state = await agenda(run);
			const sessions = seatSessions(run, state!.id);
			if (sessions.some((session) => session.role === "audit"))
				failures.push("the resumed agenda seated a role from the rewritten workflow file");
			if (!Bun.deepEquals(state?.workflow, SIM_WORKFLOW, true))
				failures.push(`the agenda workflow changed after resume: ${JSON.stringify(state?.workflow)}`);
			const [source, fork] = owners(sessions, "K");
			if (!source || !fork || fork.parent !== source.id) return [...failures, "K rework Owner is not a fork of the interrupted Owner"];
			const message = (line: SeatSession["lines"][number]) =>
				z
					.object({
						message: z
							.object({
								role: z.string(),
								content: z.unknown(),
								toolCallId: z.string().optional(),
								usage: z.object({ cost: z.object({ total: z.number() }) }).optional(),
							})
							.passthrough(),
					})
					.safeParse(line);
			const sourceMessages = source.lines
				.filter((line) => line.type === "message")
				.map(message)
				.flatMap((item) => (item.success ? [item.data.message] : []));
			const forkMessages = fork.lines
				.filter((line) => line.type === "message")
				.map(message)
				.flatMap((item) => (item.success ? [item.data.message] : []));
			const callIds = (messages: typeof sourceMessages) =>
				messages.flatMap((item) =>
					item.role === "assistant" && Array.isArray(item.content)
						? item.content.flatMap((block) =>
								typeof block === "object" &&
								block !== null &&
								"type" in block &&
								block.type === "toolCall" &&
								"id" in block &&
								typeof block.id === "string"
									? [block.id]
									: [],
							)
						: [],
				);
			const answered = (messages: typeof sourceMessages) =>
				new Set(messages.flatMap((item) => (item.role === "toolResult" && item.toolCallId ? [item.toolCallId] : [])));
			const dangling = callIds(sourceMessages).filter((id) => !answered(sourceMessages).has(id));
			if (!dangling.length) failures.push("the killed Owner session has no interrupted tool call, so tail repair was not exercised");
			for (const id of dangling) if (!answered(forkMessages).has(id)) failures.push(`fork left tool call ${id} unanswered`);
			const continueAt = forkMessages.findIndex(
				(item) => item.role === "user" && JSON.stringify(item.content).includes("Continue ticket K"),
			);
			const inherited = forkMessages.slice(0, continueAt).filter((item) => item.role === "assistant");
			if (!inherited.length || inherited.some((item) => item.usage?.cost.total !== 0))
				failures.push(`inherited assistant cost not reset: ${inherited.map((item) => item.usage?.cost.total).join(",")}`);
			if (!sourceMessages.some((item) => item.role === "assistant" && (item.usage?.cost.total ?? 0) > 0))
				failures.push("source Owner had no cost to reset");
			return failures;
		},
	},
	{
		name: "restart-meerkat/arrived",
		meerkat: { holdComment: { skip: 1, at: "afterWrite" } },
		...RESTART_MEERKAT,
		scenario: () => ({ parent: null, closure: {}, tickets: [RESTART_MEERKAT_TICKET] }),
		async drive(run) {
			await waitUntil(run, "the held impl comment recorded", () => existsSync(join(run.dir, "markers", "comment-arrived")));
			if (commentCount(run) !== 2)
				throw new Error(`the held comment is not on the simulated GitHub before the kill: ${commentCount(run)} comments`);
			await kill(run);
			writeFileSync(join(run.dir, "markers", "release-comment"), "");
			start(run);
			await waitUntil(run, "completion after resume", completed);
		},
		async check(run) {
			const failures = await restartMeerkatChecks(run, 1);
			const ruled = rulingNotes(await agenda(run), "M");
			if (ruled.length) failures.push(`M took rulings: ${JSON.stringify(ruled)}`);
			const failed = mainNotifications(run)
				.flat()
				.filter((key) => key.startsWith("failed:"));
			if (failed.length) failures.push(`Main was woken for ${failed.join(", ")}`);
			return failures;
		},
	},
	{
		name: "restart-meerkat/lost",
		meerkat: { holdComment: { skip: 1, at: "beforeWrite" } },
		...RESTART_MEERKAT,
		scenario: (markers) => ({ parent: null, closure: {}, retryFailed: join(markers, "retry-failed"), tickets: [RESTART_MEERKAT_TICKET] }),
		drive: (run) => killBeforeWrite(run, "release"),
		check: (run) => retriedChecks(run, 1),
	},
	{
		name: "restart-meerkat/dropped",
		meerkat: { holdComment: { skip: 1, at: "beforeWrite" } },
		...RESTART_MEERKAT,
		scenario: (markers) => ({ parent: null, closure: {}, retryFailed: join(markers, "retry-failed"), tickets: [RESTART_MEERKAT_TICKET] }),
		drive: (run) => killBeforeWrite(run, "drop"),
		check: (run) => retriedChecks(run, 2),
	},
	{
		name: "flow",
		workflow: workflowOf({
			ticket: {
				initial: "Build",
				adopted: { pullRequest: "WaitCi", mergeCommit: "Close" },
				states: {
					Build: {
						kind: "work",
						role: "builder",
						agent: "sim-builder",
						brief: "BUILD-DUTY deliver the ticket.",
						on: { submitted: "Open", escalated: "escalate" },
					},
					Open: { kind: "action", action: "publishPr", on: { done: "WaitCi" } },
					WaitCi: {
						kind: "decision",
						branches: [{ when: { all: [{ checks: "passing" }, { mergeable: "yes" }] }, to: "Security" }],
						observe: { checksFailed: "Build", conflict: "Build", behind: "Build", drift: "WaitCi" },
					},
					Security: {
						kind: "judge",
						subject: "pullRequest",
						when: { not: { visits: { state: "Build", atLeast: 2 } } },
						otherwise: "Quality",
						judges: [{ role: "security", agent: "sim-security", brief: "SECURITY-DUTY judge the PR." }],
						observe: { checksFailed: "Build", conflict: "Build", behind: "Build", drift: "WaitCi" },
						on: { passed: "Quality", rejected: "escalate", escalated: "escalate" },
					},
					Quality: {
						kind: "judge",
						subject: "pullRequest",
						judges: [{ role: "quality", agent: "sim-quality", brief: "QUALITY-DUTY judge the PR." }],
						observe: { checksFailed: "Build", conflict: "Build", behind: "Build", drift: "WaitCi" },
						on: { passed: "Ship", rejected: "Build", escalated: "escalate" },
					},
					Ship: {
						kind: "action",
						action: "merge",
						requires: ["Quality"],
						observe: { checksFailed: "Build", conflict: "Build", behind: "Build" },
						on: { done: [{ when: { visits: { state: "Build", atLeast: 2 } }, to: "Deploy" }, { to: "Close" }] },
					},
					Deploy: {
						kind: "judge",
						subject: "mergeCommit",
						judges: [{ role: "deploy", agent: "sim-deploy", brief: "DEPLOY-DUTY verify the merge." }],
						on: { passed: "Close", rejected: "escalate", escalated: "escalate" },
					},
					Close: { kind: "action", action: "closeIssue", on: { done: "Delivered" } },
					Delivered: { kind: "final" },
				},
			},
			parent: {
				initial: "Release",
				states: {
					Release: {
						kind: "judge",
						judges: [
							{ role: "release", agent: "sim-release", brief: "RELEASE-DUTY judge the parent." },
							{ role: "compliance", agent: "sim-compliance", brief: "COMPLIANCE-DUTY judge the parent." },
						],
						on: { passed: "CloseParent", rejected: "escalate", escalated: "escalate" },
					},
					CloseParent: { kind: "action", action: "closeParent", requires: ["Release"], on: { done: "Finished" } },
					Finished: { kind: "final" },
				},
			},
		}),
		files: { "f1.txt": "0\n", "f2.txt": "0\n", "f3.txt": "0\n" },
		issues: [{ title: "Parent", children: [2, 3, 4] }, { title: "F1" }, { title: "F2" }, { title: "F3" }],
		requiredChecks: [],
		ci: { default: "SUCCESS", failMarker: null },
		rootIssue: 1,
		scenario: () => ({
			parent: 1,
			closure: { "f1.txt": "1\n", "f2.txt": "1\n", "f2.verify": "1\n", "f3.txt": "1\n" },
			tickets: [
				ticket("F1", 2, [commit({ "f1.txt": "1\n" })], { "f1.txt": "1\n" }),
				ticket(
					"F2",
					3,
					[commit({ "f2.txt": "1\n" }), commit({ "f2.verify": "1\n" })],
					{ "f2.txt": "1\n", "f2.verify": "1\n" },
					{ judgeExpect: { security: { "f2.txt": "1\n" } } },
				),
				ticket(
					"F3",
					4,
					[commit({ "f3.txt": "bad\n" }), commit({ "f3.txt": "1\n" })],
					{ "f3.txt": "1\n" },
					{ rulings: [{ kind: "normative", to: "Build", ruling: "The security finding stands: f3.txt must be 1." }] },
				),
			],
		}),
		async check(run) {
			const failures = await commonChecks(
				run,
				{ "f1.txt": "1\n", "f2.txt": "1\n", "f2.verify": "1\n", "f3.txt": "1\n" },
				{ F1: ["security", "quality"], F2: ["security", "quality", "deploy"], F3: ["security", "quality", "deploy"] },
			);
			const state = await agenda(run);
			const sessions = seatSessions(run, state!.id);
			const visits = (id: string) => ticketOf(state, id)?.visits ?? {};
			const seats = (id: string, role: string) => sessions.filter((session) => session.ticket === id && session.role === role).length;
			for (const id of ["F1", "F2", "F3"])
				if (ticketOf(state, id)?.state !== "Delivered") failures.push(`${id} ended in ${ticketOf(state, id)?.state}, not Delivered`);
			for (const id of ["F2", "F3"])
				if (visits(id).Security !== 1 || seats(id, "security") !== 1)
					failures.push(`${id} entered Security ${visits(id).Security} times with ${seats(id, "security")} seats, not once`);
			if (visits("F2").Quality !== 2 || seats("F2", "quality") !== 2)
				failures.push(`F2 entered Quality ${visits("F2").Quality} times, not twice`);
			const f3 = ticketOf(state, "F3");
			const finding =
				f3?.notes.findIndex((item) => item.kind === "finding" && item.author.kind === "seat" && item.author.role === "security") ?? -1;
			if (
				finding < 0 ||
				f3?.notes[finding + 1]?.text !== "The workflow routed this ticket to Main." ||
				f3.notes[finding + 2]?.kind !== "ruling"
			)
				failures.push(`F3 security rejection did not go straight to Main: ${JSON.stringify(f3?.notes)}`);
			if (!modelLog(run).some((entry) => entry.kind === "main" && entry.note.includes("escalated:F3:")))
				failures.push("Main was not woken for F3");
			if (visits("F1").Deploy !== undefined || seats("F1", "deploy") !== 0)
				failures.push("F1 passed Deploy although it was never reworked");
			for (const id of ["F2", "F3"]) if (visits(id).Deploy !== 1) failures.push(`${id} did not pass Deploy after its rework`);
			const duties: Record<string, { agent: string; duty: string }> = {
				builder: { agent: "sim-builder", duty: "BUILD-DUTY" },
				security: { agent: "sim-security", duty: "SECURITY-DUTY" },
				quality: { agent: "sim-quality", duty: "QUALITY-DUTY" },
				deploy: { agent: "sim-deploy", duty: "DEPLOY-DUTY" },
				release: { agent: "sim-release", duty: "RELEASE-DUTY" },
				compliance: { agent: "sim-compliance", duty: "COMPLIANCE-DUTY" },
			};
			for (const session of sessions) {
				const seat = duties[session.role];
				if (!seat) {
					failures.push(`${session.ticket} seated unconfigured role ${session.role}`);
					continue;
				}
				const init = session.lines.find((line) => line.type === "session_init");
				if (init?.agent !== seat.agent)
					failures.push(`${session.ticket} ${session.role} ran agent ${JSON.stringify(init?.agent)}, not ${seat.agent}`);
				const raw = JSON.stringify(session.lines);
				for (const [role, other] of Object.entries(duties))
					if (raw.includes(other.duty) !== (role === session.role))
						failures.push(`${session.ticket} ${session.role} brief ${role === session.role ? "lacks its" : "carries the"} ${other.duty}`);
			}
			const closure = state?.closure;
			if (
				closure?.state !== "Finished" ||
				closure.gates.Release?.verdicts.map((item) => `${item.role}:${item.status}`).join(",") !== "release:passed,compliance:passed"
			)
				failures.push(`the parent machine did not finish through both Release judges: ${JSON.stringify(closure)}`);
			return failures;
		},
	},
	{
		name: "foreign",
		saved: [FOREIGN_AGENDA],
		files: { "g.txt": "0\n" },
		issues: [{ title: "G" }],
		requiredChecks: [],
		ci: { default: "SUCCESS", failMarker: null },
		rootIssue: 1,
		scenario: () => ({
			parent: null,
			closure: {},
			resumeFirst: basename(FOREIGN_AGENDA, ".json"),
			tickets: [ticket("G", 1, [commit({ "g.txt": "1\n" })], { "g.txt": "1\n" })],
		}),
		async check(run) {
			const failures = await commonChecks(run, { "g.txt": "1\n" });
			const foreign = basename(FOREIGN_AGENDA, ".json");
			const left = join(run.data, "state", basename(FOREIGN_AGENDA));
			if (!existsSync(left) || readFileSync(left, "utf8") !== readFileSync(FOREIGN_AGENDA, "utf8"))
				failures.push("the leftover agenda file changed");
			const start = readdirSync(run.mainSessions)
				.filter((name) => name.endsWith(".jsonl"))
				.map((name) => readFileSync(join(run.mainSessions, name), "utf8"))
				.join("\n");
			if (!start.includes("Saved agendas: no saved active agenda."))
				failures.push("the startup message does not say no saved active agenda");
			if (start.includes(`Saved agendas: active: ${foreign}`)) failures.push("the startup message offers the leftover agenda");
			const [resume, convene] = mainCalls(run);
			if (resume?.input.op !== "resume" || resume.input.agenda !== foreign || resume.reply?.error?.error?.kind !== "ownershipBlocked")
				failures.push(`resuming the leftover was not refused with ownershipBlocked: ${JSON.stringify(resume)}`);
			if (convene?.input.op !== "convene" || !convene.reply?.ok)
				failures.push(`Main did not convene #1 after the refusal: ${JSON.stringify(convene)}`);
			console.log(
				`  ${run.name}: resume ${foreign} -> ${JSON.stringify(resume?.reply?.error)}; convene ok ${convene?.reply?.ok}; own agenda ${(await agenda(run))?.id}`,
			);
			return failures;
		},
	},
	{
		name: "mcp-scope",
		mcp: true,
		files: { "a.txt": "0\n", "b.txt": "0\n" },
		issues: [{ title: "A" }, { title: "B" }],
		requiredChecks: [],
		ci: { default: "SUCCESS", failMarker: null },
		rootIssue: 1,
		scenario: (markers) => ({
			parent: null,
			closure: {},
			tickets: [
				ticket(
					"A",
					1,
					[
						{
							kind: "commit",
							before: [
								{ kind: "call", name: "mcp__fx_load", args: {} },
								{ kind: "call", name: "mcp__fx_added", args: {} },
							],
							write: { "a.txt": "1\n" },
						},
					],
					{ "a.txt": "1\n" },
				),
				ticket("B", 2, [{ kind: "commit", before: [{ kind: "wait", marker: join(markers, "fx-loaded") }], write: { "b.txt": "1\n" } }], {
					"b.txt": "1\n",
				}),
			],
		}),
		async check(run) {
			const failures = await commonChecks(run, { "a.txt": "1\n", "b.txt": "1\n" });
			const log = modelLog(run);
			const isOwner = (entry: LogEntry, ticketId: string) => entry.kind === "seat" && entry.ticket === ticketId && entry.role === "owner";
			const load = log.find((entry) => isOwner(entry, "A") && entry.step.name === "mcp__fx_load");
			if (!load) return [...failures, "A never called mcp__fx_load"];
			const later = log.filter((entry) => entry.at > load.at);
			const who = (entry: LogEntry) => (entry.kind === "main" ? "Main" : `${entry.ticket} ${entry.role}`);
			console.log(`  ${run.name}: +0ms ${who(load)} request answered with mcp__fx_load`);
			for (const entry of later)
				console.log(
					`  ${run.name}: +${entry.at - load.at}ms ${who(entry)} request answered with ${entry.step.name ?? "text"} presents mcp__fx_added ${entry.tools.includes("mcp__fx_added")}`,
				);
			const aNext = later.find((entry) => isOwner(entry, "A"));
			if (aNext?.step.name !== "mcp__fx_added" || !aNext.tools.includes("mcp__fx_added"))
				failures.push(
					`A's next request after load does not present and call mcp__fx_added: ${JSON.stringify({ step: aNext?.step.name, tools: aNext?.tools })}`,
				);
			const others = later.filter((entry) => !isOwner(entry, "A"));
			const leaked = others.filter((entry) => entry.tools.includes("mcp__fx_added"));
			if (leaked.length) failures.push(`mcp__fx_added reached ${leaked.map(who).join(", ")}`);
			if (!others.some((entry) => entry.kind === "main")) failures.push("Main sent no request after the load");
			if (!others.some((entry) => isOwner(entry, "B"))) failures.push("B sent no request after the load");
			const state = await agenda(run);
			const sessions = seatSessions(run, state!.id);
			const aOwner = owners(sessions, "A")[0];
			const added = aOwner?.lines
				.flatMap((line) => {
					const parsed = messageLineSchema.safeParse(line);
					return parsed.success ? [parsed.data.message] : [];
				})
				.find((message) => message.role === "toolResult" && JSON.stringify(message.content).includes("fx added ran"));
			console.log(`  ${run.name}: A owner mcp__fx_added result ${JSON.stringify(added?.content)} isError ${added?.isError === true}`);
			if (!added || added.isError === true) failures.push(`A's mcp__fx_added call returned no server result: ${JSON.stringify(added)}`);
			for (const session of sessions) {
				const first = log.find((entry) => entry.kind === "seat" && entry.session === session.id);
				if (!first?.tools.includes("mcp__fx_load"))
					failures.push(`${session.ticket} ${session.role} first request lacks mcp__fx_load: ${JSON.stringify(first?.tools)}`);
				const contract = session.lines.find((line) => line.type === "custom" && line.customType === "dispatch-session-contract");
				const tools = z.object({ data: z.object({ tools: z.array(z.string()) }) }).safeParse(contract);
				const seatTool = session.role === "owner" ? "dispatch_submit" : "dispatch_verdict";
				const count = tools.success ? tools.data.data.tools.filter((name) => name === seatTool).length : 0;
				console.log(
					`  ${run.name}: seat ${session.ticket} ${session.role} first request presents mcp__fx_load ${first?.tools.includes("mcp__fx_load")}; contract tools list ${seatTool} ${count} times`,
				);
				if (count !== 1) failures.push(`${session.ticket} ${session.role} contract lists ${seatTool} ${count} times`);
			}
			return failures;
		},
	},
];
const tree = cases.find((item) => item.name === "tree")!;
cases.push({ ...tree, name: "tree-nested", maxRecursionDepth: 2 });
cases.push({
	...tree,
	name: "tree-meerkat",
	meerkat: { holdComment: null },
	check: async (run) => [...(await tree.check(run)), ...(await meerkatChecks(run))],
});
const head = cases.find((item) => item.name === "head")!;
cases.push({
	...head,
	name: "head-packaged",
	packagedAgents: true,
	check: async (run) => {
		const failures = await head.check(run);
		const bodies = workflowAgents(run.workflow).map((agent) =>
			readFileSync(join(ROOT, "agents", `${agent}.md`), "utf8")
				.replace(/^---\n[\s\S]*?\n---\n/, "")
				.trim(),
		);
		for (const session of seatSessions(run, (await agenda(run))?.id ?? "")) {
			const contract = session.lines.find((line) => line.type === "custom" && line.customType === "dispatch-session-contract");
			const prompt = z.object({ data: z.object({ systemPrompt: z.array(z.string()) }) }).safeParse(contract);
			if (!prompt.success || !bodies.some((body) => prompt.data.data.systemPrompt.some((part) => part.includes(body))))
				failures.push(`${session.ticket} ${session.role} seat prompt lacks its packaged agent`);
		}
		return failures;
	},
});
const ROLE_LAUNCH = "Main named a role in launch";
cases.push({
	...head,
	name: "launch-role",
	scenario: (markers) => ({ ...head.scenario(markers), launchRole: "owner" }),
	check: async (run) => {
		const failures = await head.check(run);
		return failures.includes(ROLE_LAUNCH)
			? failures.filter((failure) => failure !== ROLE_LAUNCH)
			: [...failures, `${ROLE_LAUNCH} went unreported`];
	},
});
cases.push(...askCases({ agenda, waitUntil, start, kill, modelLog, seatSessions, simState, commonChecks }));

const known = new Set(cases.map((item) => item.name));
for (const entry of REGISTER)
	if (entry.kind === "scenario")
		for (const name of entry.cases)
			if (!known.has(name)) throw new Error(`The witness register maps ${concernName(entry.concern)} to the missing sim case ${name}`);
for (const [model, ports] of Object.entries(SUBSTITUTIONS))
	for (const [port, substitution] of Object.entries(ports))
		for (const channel of substitution.channels)
			if (channel.kind === "scenario")
				for (const name of channel.cases)
					if (!known.has(name))
						throw new Error(`The substitution register watches the ${model} ${port} port with the missing sim case ${name}`);

export type CaseOutcome = { readonly failures: readonly string[]; readonly dir: string; readonly seconds: number };

export async function runCase(spec: Case, deadlineMs = DEADLINE_MS): Promise<CaseOutcome> {
	const run = setup(spec, deadlineMs);
	const began = Date.now();
	let failures: string[];
	try {
		start(run);
		await (spec.drive ?? (async () => waitUntil(run, "completion", completed)))(run);
		await stop(run);
		failures = await spec.check(run);
	} catch (error) {
		await kill(run);
		failures = [error instanceof Error ? error.message : String(error)];
	}
	return { failures, dir: run.dir, seconds: (Date.now() - began) / 1000 };
}

if (import.meta.main) {
	const requested = process.argv.slice(2);
	const selected = requested.flatMap((name) => {
		const concerned = REGISTER.filter((entry) => concernName(entry.concern) === name);
		for (const entry of concerned) console.log(`${name} ${describeEntry(entry)}`);
		const mapped = concerned.flatMap((entry) => (entry.kind === "scenario" ? entry.cases : []));
		return concerned.length ? mapped : [name];
	});
	let failed = false;
	for (const spec of cases.filter(
		(item) => !requested.length || selected.some((name) => item.name === name || item.name.startsWith(`${name}/`)),
	)) {
		const outcome = await runCase(spec);
		failed ||= outcome.failures.length > 0;
		console.log(`${outcome.failures.length ? "FAIL" : "PASS"} ${spec.name} (${outcome.seconds.toFixed(1)}s) ${outcome.dir}`);
		for (const failure of outcome.failures) console.log(`  - ${failure}`);
	}
	process.exit(failed ? 1 : 0);
}
