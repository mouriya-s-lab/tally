import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RuntimeRegistry } from "@botiverse/oar";
import type { HubHarnessSpec } from "../domain/harness.ts";
import type {
	Caller,
	DeepReadonly,
	IssueRef,
	MeerkatContext,
	PortInput,
	ReadonlyAgenda,
	Result,
	Ticket,
	Workflow,
} from "../domain/model.ts";
import type { SeatRouting } from "../domain/routing.ts";
import type { CollisionEvidence } from "../ports/collision.ts";
import { createCommandPort } from "../ports/command.ts";
import type { AgendaFiles, CommandPort, GitHubPort, GuardiansPort, ProcessPort, WorkflowError } from "../ports/contracts.ts";
import { type DispatchMcpEntry, type DispatchMcpServer, serveDispatchMcp, type ToolReply } from "../ports/mcp-server.ts";
import { openOarHub } from "../ports/oar-host.ts";
import { type AgentProfiles, createSeatRouter, describeOarOpenError, type SeatRouter } from "../ports/seat-router.ts";
import { type CommandRunner, MCP_URL_ENV, spawnCommand, type TernOmpHost } from "../ports/tern-omp-host.ts";
import type { SeatWorkspacePort } from "../ports/worktrees.ts";
import { AskDesk } from "./asks.ts";
import { Fresh, type HubItem, hubKey } from "./attention.ts";
import { DispatchController, type RuntimeError } from "./controller.ts";
import { type AgendaReader, type DriverPhase, githubAgendaReader, ProgrammaticDriver } from "./driver.ts";
import { runtimeErrorText } from "./error-text.ts";
import { agendaTransitions, type HubStatus, renderPane, type Transition } from "./pane.ts";

export type HubRunner = { wake(prompt: string): Promise<Result<string, string>>; dispose(): Promise<void> };
export type HubFactory = (mcp: DispatchMcpEntry) => Promise<Result<HubRunner, string>>;
export type CoordinatorDaemonOptions = {
	readonly reference: string;
	readonly issue: IssueRef;
	readonly cwd: string;
	readonly dataDir: string;
	readonly intervalSeconds: number;
	readonly routing: SeatRouting;
	readonly hubLabel: string;
	readonly hub: HubFactory;
	readonly github: GitHubPort;
	readonly command?: CommandPort;
	readonly files: AgendaFiles;
	readonly process: ProcessPort;
	readonly workflow: () => Promise<Result<Workflow, WorkflowError>>;
	readonly tern: TernOmpHost;
	readonly workspaces: SeatWorkspacePort;
	readonly profiles: AgentProfiles;
	readonly extension: string;
	readonly meerkat: { readonly context: MeerkatContext; readonly guardians: GuardiansPort } | null;
	readonly render: (text: string) => void;
	readonly oarRegistry?: RuntimeRegistry;
	readonly read?: AgendaReader;
	readonly collisions?: CollisionEvidence;
	readonly tickMs?: number;
	readonly seatPollMs?: number;
	readonly now?: () => number;
	readonly onError?: (text: string) => void;
	readonly mcpLog?: (entry: Readonly<Record<string, unknown>>) => void;
};

const MAX_TRANSITIONS = 50;

function hubLine(reference: string, item: HubItem): string {
	switch (item.kind) {
		case "escalated":
			return `- escalated:${item.ticket}:${item.revision} — ticket ${item.ticket} is Escalated at revision ${item.revision}. Read it with dispatch_read {"ticketId":"${item.ticket}"}, then rule with dispatch_step {"ticketId":"${item.ticket}","resolve":{"revision":${item.revision},"kind":"operational" or "normative","ruling":"<your ruling>","to":"<workflow state to continue in>"}}. Once its attempts are exhausted you may instead call dispatch_step {"ticketId":"${item.ticket}","unimplemented":{"revision":${item.revision},"cause":"contract" or "external","reason":"<evidence>"}}.`;
		case "failed":
			return `- failed:${item.ticket}:${item.effect} — the ${item.action} effect ${item.effect} of ticket ${item.ticket} failed. Read the ticket with dispatch_read {"ticketId":"${item.ticket}"} for its revision and state, then settle the effect with dispatch_step {"ticketId":"${item.ticket}","resolve":{"revision":<its revision>,"kind":"operational","ruling":"<your ruling>","to":"<its state>","effects":[{"effectId":"${item.effect}","disposition":"retry" or "adopt" or "cancel"}]}}.`;
		case "suspended":
			return `- suspended:${item.ticket}:${item.revision} — ticket ${item.ticket} is SuspendedOnGraph at revision ${item.revision}: its worktree collided with the running leader ${item.leader}, and its overlay patch and manifest are saved on disk. Read it with dispatch_read {"ticketId":"${item.ticket}"}; once the leader has landed or the overlay can replay, call dispatch_step {"ticketId":"${item.ticket}","resolve":{"revision":${item.revision},"kind":"operational","ruling":"<your ruling>","to":"<the work state named in its suspension record>"}}.`;
		case "convene":
			return `- convene:${item.digest} — the GitHub agenda graph of ${reference} does not compile, so no seat started:\n${item.diagnostics.map((line) => `    ${line}`).join("\n")}\n  Repair the GitHub source of truth (sub-issues, dependency prose, dispatch:meta blocks) with your own GitHub tools; Dispatch recompiles after your turn and convenes once the graph is clean.`;
		case "ask":
			return `- ask:${item.id} — ${item.ticket}/${item.role} asks: ${JSON.stringify(item.question)}. Answer with dispatch_answer_ask {"askId":"${item.id}","answer":"<your answer>"}.`;
	}
}

export function hubPrompt(reference: string, items: readonly HubItem[]): string {
	return [
		`You are the Dispatch hub for ${reference}. Dispatch runs the agenda programmatically and wakes you only for the open items below. Use the dispatch MCP tools (dispatch_status, dispatch_tickets, dispatch_read, dispatch_ticket, dispatch_step, dispatch_answer_ask); call dispatch_status first for the live agenda.`,
		...items.map((item) => hubLine(reference, item)),
		"Handle every item, then end your turn with a one-line summary.",
	].join("\n");
}

function reply(result: Result<unknown, RuntimeError>): ToolReply {
	return result.ok ? { ok: true, value: JSON.stringify(result.value) } : { ok: false, error: runtimeErrorText(result.error) };
}

export function oarHub(harness: Extract<HubHarnessSpec, { kind: "oar" }>, cwd: string, registry?: RuntimeRegistry): HubFactory {
	return async (mcp) => {
		const opened = await openOarHub({ ...(registry ? { registry } : {}), harness, cwd, mcp });
		if (!opened.ok) return { ok: false, error: describeOarOpenError(opened.error) };
		const runner = opened.value;
		return {
			ok: true,
			value: {
				async wake(prompt) {
					const report = await runner.wake(prompt);
					switch (report.kind) {
						case "completed":
							return { ok: true, value: report.text };
						case "aborted":
							return { ok: false, error: "the hub turn was interrupted" };
						case "failed":
							return { ok: false, error: `${report.failure.failureClass}: ${report.failure.reason}` };
						case "rejected":
							return { ok: false, error: `the hub runtime rejected the prompt (${report.code}): ${report.reason}` };
					}
				},
				dispose: () => runner.dispose(),
			},
		};
	};
}

export type TernHubOptions = {
	readonly cwd: string;
	readonly dataDir: string;
	readonly extension: string;
	readonly model: string | null;
	readonly effort: string | null;
	readonly run?: CommandRunner;
	readonly tern?: string;
	readonly omp?: string;
	readonly ompProfile?: string | undefined;
};

export function ternOmpHub(options: TernHubOptions): HubFactory {
	const run = options.run ?? spawnCommand;
	const tern = options.tern ?? "tern";
	return async (mcp) => {
		let block: string | null = null,
			turns = 0;
		const send = async (argv: readonly string[]): Promise<Result<string, string>> => {
			const output = await run(argv);
			return output.exitCode === 0 ? { ok: true, value: output.stdout } : { ok: false, error: (output.stderr || output.stdout).trim() };
		};
		return {
			ok: true,
			value: {
				async wake(prompt) {
					const directory = join(options.dataDir, "hub");
					await mkdir(directory, { recursive: true, mode: 0o700 });
					const file = join(directory, `wake-${++turns}.md`);
					await writeFile(file, prompt, { mode: 0o600 });
					if (block === null) {
						const started = await send([
							tern,
							"new",
							"session",
							"dispatch-hub",
							"--cwd",
							options.cwd,
							"--keep-open",
							"--json",
							"--",
							"env",
							`${MCP_URL_ENV}=${mcp.url}`,
							options.omp ?? "omp",
							...(options.ompProfile === undefined ? [] : [`--profile=${options.ompProfile}`]),
							"--no-title",
							"--extension",
							options.extension,
							...(options.model ? ["--model", options.model] : []),
							...(options.effort ? ["--thinking", options.effort] : []),
							`@${file}`,
						]);
						if (!started.ok) return started;
						try {
							const parsed: unknown = JSON.parse(started.value);
							const raw = typeof parsed === "object" && parsed !== null && "block" in parsed ? parsed.block : null;
							block = typeof raw === "string" || typeof raw === "number" ? String(raw) : null;
						} catch {
							block = null;
						}
						return block === null
							? { ok: false, error: "tern new session returned no block for the hub" }
							: { ok: true, value: `hub started in ${block}` };
					}
					const pasted = await send([tern, "send", block, "paste", `Read the hub task file ${file} in full and carry it out.`, "--json"]);
					if (!pasted.ok) return pasted;
					return send([tern, "send", block, "keys", "Return", "--json"]);
				},
				async dispose() {
					if (block !== null) await send([tern, "close", block]);
				},
			},
		};
	};
}

export class CoordinatorDaemon {
	readonly caller: Extract<Caller, { kind: "main" }>;
	readonly controller: DispatchController;
	readonly router: SeatRouter;
	readonly desk: AskDesk;
	readonly driver: ProgrammaticDriver;
	private readonly transitions: Transition[] = [];
	private readonly fresh = new Fresh<HubItem>(hubKey);
	private hubRunner: HubRunner | null = null;
	private hubBinding: string | null = null;
	private hub: HubStatus;
	private hubFailures = 0;
	private retryAt = 0;
	private previous: ReadonlyAgenda | null = null;
	private stepping: Promise<DriverPhase> | null = null;
	private waking: Promise<void> | null = null;
	private timer: ReturnType<typeof setInterval> | null = null;
	private stopped = false;
	private readonly finished = Promise.withResolvers<void>();
	private constructor(
		private readonly options: CoordinatorDaemonOptions,
		private readonly mcp: DispatchMcpServer,
	) {
		const now = options.now ?? Date.now;
		this.hub = { harness: options.hubLabel, state: "idle", wakes: 0, lastWakeAt: null, detail: null };
		let controller: DispatchController | null = null;
		this.desk = new AskDesk({
			ticket: (ticketId): DeepReadonly<Ticket> | null => controller?.snapshot()?.tickets.find((item) => item.id === ticketId) ?? null,
			hub: { kind: "wake", onHub: () => void this.step() },
		});
		this.router = createSeatRouter({
			dataDir: options.dataDir,
			routing: options.routing,
			inproc: null,
			tern: options.tern,
			...(options.oarRegistry ? { oarRegistry: options.oarRegistry } : {}),
			mcp: async () => mcp,
			asks: (handle, current) => this.desk.handle(handle, current),
			askPending: (ticketId) => this.desk.pendingFor(ticketId),
			guardians: options.meerkat !== null,
			extension: options.extension,
			workspaces: options.workspaces,
			profiles: options.profiles,
			execute: async (caller, input) =>
				controller
					? controller.execute(caller, input)
					: { ok: false, error: { kind: "domain", error: { kind: "ownershipBlocked", message: "Coordinator has not started" } } },
			ticketRevision: (ticketId) => controller?.ticketRevision(ticketId) ?? null,
			stopping: (seat, handedOff, reminders) => controller?.seatStopping(seat, handedOff, reminders) ?? { kind: "release" },
			onExit: (seat, end) => {
				controller?.seatExited(seat, end);
				this.note(`${seat.ticketId}/${seat.role}@${seat.revision} seat ended: ${end.kind}`);
			},
			onSeatError: (ticketId, message) => this.error(`Ticket ${ticketId} seat: ${message}`),
			...(options.seatPollMs === undefined ? {} : { pollMs: options.seatPollMs }),
			now,
		});
		controller = new DispatchController({
			issue: options.issue,
			files: options.files,
			github: options.github,
			host: this.router,
			process: options.process,
			cwd: options.cwd,
			dataDir: options.dataDir,
			command: options.command ?? createCommandPort({ cwd: options.cwd, dataDir: options.dataDir }),
			workflow: options.workflow,
			intervalSeconds: options.intervalSeconds,
			meerkat: options.meerkat,
			onChange: () => this.changed(),
			onError: (error) => this.error(runtimeErrorText(error)),
		});
		this.controller = controller;
		this.caller = { kind: "main", agentId: "dispatch-coordinator", sessionId: controller.runId, sessionFile: null };
		controller.setMain(this.caller);
		this.driver = new ProgrammaticDriver({
			controller,
			issue: options.issue,
			caller: this.caller,
			read: options.read ?? githubAgendaReader(options.github),
			host: this.router,
			suspendedDir: join(options.dataDir, "suspended"),
			collisions: options.collisions ?? "merge-probes",
			onTransition: (text) => this.note(text),
			now,
		});
	}
	static async start(options: CoordinatorDaemonOptions): Promise<CoordinatorDaemon> {
		const mcp = await serveDispatchMcp({ name: "dispatch", ...(options.mcpLog ? { log: options.mcpLog } : {}) });
		return new CoordinatorDaemon(options, mcp);
	}
	private now(): number {
		return (this.options.now ?? Date.now)();
	}
	private note(text: string): void {
		this.transitions.push({ at: this.now(), text });
		if (this.transitions.length > MAX_TRANSITIONS) this.transitions.splice(0, this.transitions.length - MAX_TRANSITIONS);
		this.render();
	}
	private error(text: string): void {
		this.note(`error: ${text}`);
		this.options.onError?.(text);
	}
	private changed(): void {
		const agenda = this.controller.snapshot();
		if (agenda) for (const change of agendaTransitions(this.previous, agenda)) this.note(change);
		this.previous = agenda;
		if (!this.stopped) setTimeout(() => void this.step(), 0).unref();
	}
	hubStatus(): HubStatus {
		return this.hub;
	}
	recent(): readonly Transition[] {
		return this.transitions;
	}
	items(): HubItem[] {
		return [...this.driver.hubItems(), ...this.desk.items()];
	}
	pane(): string {
		return renderPane({
			reference: this.options.reference,
			phase: this.driver.current(),
			agenda: this.controller.snapshot(),
			seats: this.router.seats(),
			hub: this.hub,
			items: this.items(),
			transitions: this.transitions,
			now: this.now(),
		});
	}
	private render(): void {
		this.options.render(this.pane());
	}
	whenFinished(): Promise<void> {
		return this.finished.promise;
	}
	private hubTools() {
		const execute = (input: PortInput) => this.controller.execute(this.caller, input);
		return {
			status: async (): Promise<ToolReply> => {
				const view = this.controller.snapshot() ? await execute({ op: "status" }) : null;
				return {
					ok: true,
					value: JSON.stringify({
						phase: this.driver.current(),
						attention: this.items().map(hubKey),
						agenda: view === null ? null : view.ok ? view.value : { error: runtimeErrorText(view.error) },
					}),
				};
			},
			tickets: async () => reply(await execute({ op: "tickets" })),
			read: async (ticketId: string) => reply(await execute({ op: "read", ticketId })),
			execute: async (input: PortInput) => {
				const result = reply(await execute(input));
				setTimeout(() => void this.step(), 0).unref();
				return result;
			},
			answerAsk: async (answer: { readonly askId: string; readonly answer: string }): Promise<ToolReply> => {
				const answered = this.desk.answer(answer.askId, answer.answer);
				return answered.ok ? { ok: true, value: JSON.stringify(answered.value.record) } : { ok: false, error: answered.error };
			},
		};
	}
	private async wake(items: readonly HubItem[]): Promise<void> {
		if (!this.hubRunner) {
			const registration = this.mcp.register({ kind: "hub", tools: this.hubTools() });
			this.hubBinding = registration.id;
			const opened = await this.options.hub(registration.entry);
			if (!opened.ok) {
				this.mcp.unregister(registration.id);
				this.hubBinding = null;
				this.hubFailed(`the hub could not open: ${opened.error}`);
				return;
			}
			this.hubRunner = opened.value;
		}
		this.hub = { ...this.hub, state: "waking", wakes: this.hub.wakes + 1, lastWakeAt: this.now(), detail: items.map(hubKey).join(", ") };
		this.note(`hub woken for ${items.map(hubKey).join(", ")}`);
		const turn = await this.hubRunner.wake(hubPrompt(this.options.reference, items));
		if (!turn.ok) {
			this.hubFailed(turn.error);
			return;
		}
		this.hubFailures = 0;
		this.hub = { ...this.hub, state: "idle", detail: turn.value.trim().split("\n").at(-1)?.slice(0, 120) ?? null };
		this.note("hub turn ended");
	}
	private hubFailed(detail: string): void {
		this.hubFailures++;
		this.retryAt = this.now() + Math.min(300, 5 * 2 ** this.hubFailures) * 1_000;
		this.fresh.observe([]);
		this.hub = { ...this.hub, state: "failed", detail };
		this.error(`hub: ${detail}`);
	}
	step(): Promise<DriverPhase> {
		if (this.stepping) return this.stepping;
		this.stepping = (async () => {
			try {
				const phase = await this.driver.tick();
				if (this.waking === null && !this.stopped && this.now() >= this.retryAt && this.fresh.observe(this.items()).length)
					this.waking = this.wake(this.items()).finally(() => {
						this.waking = null;
						if (!this.stopped) void this.step();
					});
				if (phase.kind === "finished") this.finished.resolve();
				this.render();
				return phase;
			} finally {
				this.stepping = null;
			}
		})();
		return this.stepping;
	}
	run(): void {
		if (this.timer || this.stopped) return;
		void this.step();
		this.timer = setInterval(() => void this.step(), this.options.tickMs ?? 2_000);
	}
	async stop(): Promise<void> {
		this.stopped = true;
		clearInterval(this.timer ?? undefined);
		this.timer = null;
		await this.stepping;
		await this.waking;
		await this.controller.shutdown();
		await this.hubRunner?.dispose();
		if (this.hubBinding) this.mcp.unregister(this.hubBinding);
		await this.mcp.close();
	}
}
