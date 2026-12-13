import { hostname } from "node:os";
import { fileURLToPath } from "node:url";
import { z } from "@oh-my-pi/omptype/zod";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { getActiveProfile, logger } from "@oh-my-pi/pi-utils";
import { applyActiveTools } from "./omomp-shared/active-tools.ts";
import { tr } from "./omomp-shared/i18n.ts";
import { registerInternalScheme } from "./omomp-shared/internal-url.ts";
import { omompTool } from "./omomp-shared/tool-entry.ts";
import { DEFAULT_HARNESS } from "./src/domain/harness.ts";
import type { Caller, DeepReadonly, ParseError, PortInput, Result, SeatBinding, Ticket } from "./src/domain/model.ts";
import { parseDispatchStepParameters, parseDispatchTicketParameters } from "./src/domain/parse.ts";
import { buildPublicGrammar } from "./src/domain/public-grammar.ts";
import { launcherCommand } from "./src/launcher/commands.ts";
import { loadMeerkatConfig, type MeerkatConfig } from "./src/meerkat/config.ts";
import { createCommandPort } from "./src/ports/command.ts";
import type { HostPort, SeatEnd } from "./src/ports/contracts.ts";
import { createGitHubPort } from "./src/ports/github.ts";
import { createGuardiansPort } from "./src/ports/guardians.ts";
import { createHostPort } from "./src/ports/host.ts";
import { type DispatchMcpServer, serveDispatchMcp } from "./src/ports/mcp-server.ts";
import { createProcessPort } from "./src/ports/process.ts";
import { readCoordinatorSettings, readRuntimeSettings } from "./src/ports/runtime-settings.ts";
import { createSeatRouter, packageAgentProfiles } from "./src/ports/seat-router.ts";
import { createAgendaFiles } from "./src/ports/state.ts";
import { createTernOmpHost, MCP_URL_ENV } from "./src/ports/tern-omp-host.ts";
import { configuredWorkflow } from "./src/ports/workflow-settings.ts";
import { bareCacheWorkspaces } from "./src/ports/worktrees.ts";
import { AskDesk } from "./src/runtime/asks.ts";
import { Attention, type AttentionDetails, attentionKey } from "./src/runtime/attention.ts";
import { DispatchController, type RuntimeError } from "./src/runtime/controller.ts";
import {
	type CoordinatorIdentity,
	coordinatorBriefing,
	parseCoordinatorFlag,
	type StartupCheck,
	type StartupDetails,
	startupDetails,
} from "./src/runtime/coordinator.ts";
import { createDispatchProtocolHandler, type DispatchUrlRuntime } from "./src/runtime/dispatch-url.ts";
import { runtimeErrorText } from "./src/runtime/error-text.ts";
import { RuntimeExit } from "./src/runtime/exit.ts";
import { registerMcpBridge } from "./src/runtime/mcp-bridge.ts";
import { ATTENTION_MESSAGE, renderAttentionMessage, renderStartMessage, START_MESSAGE } from "./src/view/messages.ts";
import { type ToolResponse, toolCard, toolLabel } from "./src/view/tool-cards.ts";

const SLOT = Symbol.for("omp-dispatch.runtime.v4");
type Identity = { kind: "absent" } | { kind: "invalid"; message: string } | ({ kind: "coordinator" } & CoordinatorIdentity);

class ProcessRuntime {
	private identity: Identity | null = null;
	private binding: { pi: ExtensionAPI; ctx: ExtensionContext } | null = null;
	private controller: DispatchController | null = null;
	private host: HostPort | null = null;
	private meerkatProjectRef: { owner: string; number: number } | null = null;
	private mcp: Promise<DispatchMcpServer> | null = null;
	private readonly attention = new Attention();
	private readonly exit = new RuntimeExit();
	private started = false;
	private deferred = false;
	readIdentity(pi: ExtensionAPI): Identity {
		if (this.identity) return this.identity;
		const flag = pi.getFlag("dispatch");
		if (flag === undefined) {
			this.identity = { kind: "absent" };
		} else {
			const parsed = parseCoordinatorFlag(flag);
			this.identity = parsed.ok ? { kind: "coordinator", ...parsed.value } : { kind: "invalid", message: parsed.error };
		}
		return this.identity;
	}
	private report(error: RuntimeError): void {
		logger.error("Dispatch runtime error", { error: JSON.stringify(error) });
		this.binding?.ctx.ui.notify(runtimeErrorText(error), "error");
	}
	private changed(turnEnded = false): void {
		const agenda = this.controller?.snapshot(),
			binding = this.binding,
			host = this.host;
		if (!agenda || !binding || !host) return;
		if (!turnEnded && !binding.ctx.isIdle()) {
			this.deferred = true;
			return;
		}
		this.deferred = false;
		const fresh = this.attention.observe(agenda, (ticketId, role) => host.active(ticketId, role));
		this.exit.commit(agenda.lifecycle === "completed", agenda);
		if (!fresh.length) return;
		binding.pi.sendMessage<AttentionDetails>(
			{
				customType: ATTENTION_MESSAGE,
				display: true,
				details: { items: fresh },
				content: `Dispatch needs Main: ${fresh.map(attentionKey).join(", ")}. launch:<ticket> may be launched with dispatch_step; escalated:<ticket>:<revision> awaits read dispatch://<ticket> and dispatch_step resolve, or unimplemented once its attempts are exhausted; failed:<ticket>:<effect> is a failed Meerkat effect (a record write, or the request asking the intent guardians to settle a worker question) that blocks finish until dispatch_step resolve settles it with retry, adopt or cancel, and a failed guardians request is sent again by resolve to Asking with retry on it; suspended:<ticket>:<revision> is a follower whose worktree collided with a running leader, parked in SuspendedOnGraph with its overlay saved, and resumes when dispatch_step resolve sends it back to its work state; finish means every ticket is Done or Unimplemented and the closure is Done unless a ticket is Unimplemented (call dispatch_ticket finish). Use read dispatch://status for the source-confirmed agenda; this notification is not a ticket snapshot.`,
			},
			{ triggerTurn: true, deliverAs: "nextTurn" },
		);
	}
	mainTurnEnded(ctx: ExtensionContext): void {
		if (this.deferred && this.binding?.ctx.sessionManager === ctx.sessionManager) this.changed(true);
	}
	urlRuntime(): DispatchUrlRuntime | null {
		const host = this.host,
			controller = this.controller;
		if (!host || !controller || !host.resolveCaller) return null;
		const resolveCaller = host.resolveCaller.bind(host);
		return {
			resolveCaller,
			execute: (caller, operation) => controller.execute(caller, operation),
			meerkatProject: () => this.meerkatProjectRef,
		};
	}
	async start(pi: ExtensionAPI, ctx: ExtensionContext, identity: CoordinatorIdentity): Promise<void> {
		if (this.started) return;
		const root = AgentRegistry.global().get(MAIN_AGENT_ID)?.session;
		if (
			ctx.agent.id !== MAIN_AGENT_ID ||
			ctx.agent.kind !== "main" ||
			!root ||
			!isLocalAgentSession(root) ||
			root.sessionManager !== ctx.sessionManager
		)
			throw new Error("Dispatch requires the actual native Main");
		this.started = true;
		this.binding = { pi, ctx };
		this.exit.grant(() => ctx.shutdown());
		const settings = await readRuntimeSettings(ctx.cwd);
		if (!settings.ok) {
			const message = `${tr("Dispatch settings are invalid; the coordinator does not start", "调度设置无效，协调者不启动")}:\n${settings.error}`;
			ctx.ui.notify(message, "error");
			throw new Error(message);
		}
		const directory = settings.value.dataDir;
		let meerkat: MeerkatConfig | null = null;
		if (settings.value.meerkat) {
			const loaded = await loadMeerkatConfig(settings.value.meerkat);
			if (!loaded.ok) {
				const message = `${tr("Dispatch Meerkat configuration is invalid; the coordinator does not start", "调度 Meerkat 配置无效，协调者不启动")}:\n${loaded.error}`;
				ctx.ui.notify(message, "error");
				throw new Error(message);
			}
			meerkat = loaded.value;
		}
		this.meerkatProjectRef = meerkat ? { owner: meerkat.repos.agenda.project.owner, number: meerkat.repos.agenda.project.number } : null;
		const coordinator = await readCoordinatorSettings(ctx.cwd);
		if (!coordinator.ok) {
			const message = `${tr("Dispatch settings are invalid; the coordinator does not start", "调度设置无效，协调者不启动")}:\n${coordinator.error}`;
			ctx.ui.notify(message, "error");
			throw new Error(message);
		}
		const seatCallbacks = {
			ticketRevision: (ticketId: string) => this.controller?.ticketRevision(ticketId) ?? null,
			execute: async (caller: Caller, input: PortInput) => {
				if (!this.controller)
					return {
						ok: false as const,
						error: { kind: "domain" as const, error: { kind: "ownershipBlocked" as const, message: "Coordinator has not started" } },
					};
				return this.controller.execute(caller, input);
			},
			stopping: (seat: SeatBinding, handedOff: boolean, reminders: number) =>
				this.controller?.seatStopping(seat, handedOff, reminders) ?? { kind: "release" as const },
			onExit: (seat: SeatBinding, end: SeatEnd) => {
				if (end.kind === "handedOff" && end.cleanupError)
					this.report({
						kind: "host",
						error: { kind: "unavailable", message: `Ticket ${seat.ticketId} ${seat.role} seat cleanup: ${end.cleanupError}` },
					});
				this.controller?.seatExited(seat, end);
				this.changed();
			},
			onSeatError: (ticketId: string, message: string) =>
				this.report({ kind: "host", error: { kind: "unavailable", message: `Ticket ${ticketId} seat: ${message}` } }),
		};
		const desk = new AskDesk({
			ticket: (ticketId): DeepReadonly<Ticket> | null => this.controller?.snapshot()?.tickets.find((item) => item.id === ticketId) ?? null,
			hub: { kind: "escalate" },
		});
		this.host = createSeatRouter({
			...seatCallbacks,
			dataDir: directory,
			routing: { seat: coordinator.value.seat ?? DEFAULT_HARNESS },
			inproc: createHostPort({ dataDir: directory, ...seatCallbacks }),
			tern: createTernOmpHost({ ompProfile: getActiveProfile() }),
			mcp: () => {
				this.mcp ??= serveDispatchMcp({ name: "dispatch" });
				return this.mcp;
			},
			asks: (handle, current) => desk.handle(handle, current),
			askPending: (ticketId) => desk.pendingFor(ticketId),
			guardians: meerkat !== null,
			extension: fileURLToPath(import.meta.url),
			workspaces: bareCacheWorkspaces(directory),
			profiles: packageAgentProfiles(),
		});
		this.controller = new DispatchController({
			issue: identity.issue,
			files: createAgendaFiles(directory),
			github: createGitHubPort({
				meerkat: meerkat
					? {
							owner: meerkat.repos.agenda.project.owner,
							number: meerkat.repos.agenda.project.number,
							statusField: meerkat.project.fields.status.name,
						}
					: null,
			}),
			host: this.host,
			process: createProcessPort(),
			cwd: ctx.cwd,
			dataDir: directory,
			command: createCommandPort({ cwd: ctx.cwd, dataDir: directory }),
			meerkat: meerkat
				? {
						context: {
							host: hostname(),
							pid: process.pid,
							status: { inProgress: meerkat.project.fields.status.options.inProgress, done: meerkat.project.fields.status.options.done },
							ask: {
								defaultTier: meerkat.delivery.defaultTier,
								tierHelp: meerkat.delivery.tierHelp,
								resumePrompt: meerkat.delivery.resumePrompt,
							},
						},
						guardians: createGuardiansPort(meerkat.delivery.guardiansURL),
					}
				: null,
			workflow: () => configuredWorkflow(ctx.cwd, directory),
			intervalSeconds: settings.value.intervalSeconds,
			onChange: () => this.changed(),
			onError: (error) => this.report(error),
		});
		const caller = this.host.bind(ctx);
		if (!caller.ok || caller.value.kind !== "main") throw new Error("Cannot bind Main to the coordinator");
		this.controller.setMain(caller.value);
		await applyActiveTools(pi, [...pi.getActiveTools(), "dispatch_ticket", "dispatch_step"]);
		const saved = await this.controller.startup(caller.value);
		if (!saved.ok) this.report(saved.error);
		const check: StartupCheck = {
			reference: identity.reference,
			saved: saved.ok ? { kind: "listed", active: saved.value } : { kind: "unreadable", error: saved.error },
		};
		pi.sendMessage<StartupDetails>(
			{
				customType: START_MESSAGE,
				display: true,
				details: startupDetails(check),
				content: coordinatorBriefing(check),
			},
			{ triggerTurn: true, deliverAs: "nextTurn" },
		);
	}
	async execute(ctx: ExtensionContext, parsed: Result<PortInput, ParseError>): Promise<ToolResponse> {
		if (!parsed.ok) return { ok: false, error: { kind: "parse", error: parsed.error } };
		if (!this.host || !this.controller)
			return { ok: false, error: { kind: "inactive", message: "This process is not a Dispatch coordinator" } };
		const caller = this.host.bind(ctx);
		if (!caller.ok) return { ok: false, error: { kind: "host", error: caller.error } };
		const result = await this.controller.execute(caller.value, parsed.value);
		this.changed();
		return result;
	}
	async shutdown(ctx: ExtensionContext): Promise<void> {
		if (this.binding?.ctx.sessionManager !== ctx.sessionManager) return;
		await this.controller?.shutdown();
		if (this.mcp) await (await this.mcp).close();
	}
}
const slots = globalThis as typeof globalThis & { [SLOT]?: ProcessRuntime };

export default function dispatch(pi: ExtensionAPI): void {
	const bridge = process.env[MCP_URL_ENV]?.trim();
	if (bridge) {
		registerMcpBridge(pi, bridge);
		return;
	}
	if (!slots[SLOT]) slots[SLOT] = new ProcessRuntime();
	const runtime = slots[SLOT];
	const grammar = buildPublicGrammar(z);
	const schemeResult = registerInternalScheme(
		InternalUrlRouter.instance(),
		"omp-dispatch",
		createDispatchProtocolHandler(() => runtime.urlRuntime()),
	);
	if (schemeResult.kind !== "registered") {
		pi.logger.warn(`omp-dispatch: dispatch:// registration skipped: ${schemeResult.reason}`);
	}
	pi.registerMessageRenderer(ATTENTION_MESSAGE, renderAttentionMessage);
	pi.registerMessageRenderer(START_MESSAGE, renderStartMessage);
	pi.registerFlag("dispatch", {
		description: tr("Start Main as coordinator for <owner>/<repo>#<number>", "将 Main 启动为 <owner>/<repo>#<number> 的协调者"),
		type: "string",
	});
	pi.registerTool(
		omompTool({
			name: "dispatch_ticket",
			label: toolLabel("dispatch_ticket"),
			description:
				"Manage Dispatch agenda lifecycle (convene a new ticket graph, resume a saved active agenda, or finish a completed agenda). Read live state via read dispatch://status, dispatch://tickets, or dispatch://<ticketId>.",
			loadMode: "essential",
			parameters: grammar.dispatchTicketParametersSchema,
			defaultInactive: true,
			async execute(_id, params, _signal, _update, ctx) {
				const response = await runtime.execute(ctx, parseDispatchTicketParameters(params));
				return { content: [{ type: "text", text: JSON.stringify(response) }], details: response, isError: !response.ok };
			},
			...toolCard("dispatch_ticket"),
		}),
	);
	pi.registerTool(
		omompTool({
			name: "dispatch_step",
			label: toolLabel("dispatch_step"),
			description:
				"Launch a Dispatch ticket once (Dispatch relays its seats automatically), resolve a ticket/closure with an operational or normative ruling, topology edit, effect disposition, or GitHub write actions, or declare an exhausted Escalated ticket unimplemented. Read state via read dispatch://status or dispatch://<ticketId>.",
			loadMode: "essential",
			parameters: grammar.dispatchStepParametersSchema,
			defaultInactive: true,
			async execute(_id, params, _signal, _update, ctx) {
				const response = await runtime.execute(ctx, parseDispatchStepParameters(params));
				return { content: [{ type: "text", text: JSON.stringify(response) }], details: response, isError: !response.ok };
			},
			...toolCard("dispatch_step"),
		}),
	);
	pi.registerCommand("dispatch-launcher", {
		description: tr(
			"Install, uninstall, or inspect the local Dispatch launcher, or register its GitHub App (install|uninstall|status|github-app register --webhook-url <url>)",
			"安装、卸载或查看本地调度启动器，或注册其 GitHub App（install|uninstall|status|github-app register --webhook-url <url>）",
		),
		async handler(args, ctx) {
			const result = await launcherCommand(
				args
					.trim()
					.split(/\s+/)
					.filter((part) => part.length > 0),
			);
			ctx.ui.notify(result.ok ? result.value : result.error, result.ok ? "info" : "error");
		},
	});
	pi.on("session_start", async (_event, ctx) => {
		const identity = runtime.readIdentity(pi);
		if (identity.kind === "absent") return;
		if (identity.kind === "invalid") {
			ctx.ui.notify(
				tr("--dispatch must carry a value of the form <owner>/<repo>#<number>", "--dispatch 的值必须为 <owner>/<repo>#<number> 格式"),
				"error",
			);
			return;
		}
		if (ctx.agent.id === MAIN_AGENT_ID && ctx.agent.kind === "main") await runtime.start(pi, ctx, identity);
	});
	pi.on("agent_end", (_event, ctx) => runtime.mainTurnEnded(ctx));
	pi.on("session_shutdown", async (_event, ctx) => runtime.shutdown(ctx));
}
