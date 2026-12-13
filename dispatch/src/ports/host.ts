import { randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent";
import { resolveAgentModelSelection } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { MAX_THINKING_SUFFIX_OPTIONS, parseThinkingSuffix } from "@oh-my-pi/pi-coding-agent/config/model-selector";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { PreparedExtension, ToolDefinition } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { filterSkillsByAllowlist, type Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { discoverAgents, getAgent } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { cacheRetentionSettings, followMCPTools, type MCPToolFollower } from "@oh-my-pi/pi-coding-agent/task/executor";
import { cfgTaskAgentModelOverrides, cfgTaskDisabledAgents, cfgTaskMaxRecursionDepth } from "@oh-my-pi/pi-coding-agent/task/settings";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { expandTilde, getProfileRootDir } from "@oh-my-pi/pi-utils";
import { omompTool } from "../../omomp-shared/tool-entry.ts";
import { type CachePolicy, DEFAULT_CACHE_POLICIES, DEFAULT_HARNESS } from "../domain/harness.ts";
import type { Caller, ParseError, PortInput, Result, SeatBinding } from "../domain/model.ts";
import { parseSeatEscalateParameters, parseSeatSubmitParameters, parseSeatVerdictParameters } from "../domain/parse.ts";
import type { SeatProfile } from "../domain/profile.ts";
import { buildPublicGrammar } from "../domain/public-grammar.ts";
import { planSeatStep, type SeatAttempts, type SeatFailure } from "../domain/recovery.ts";
import type { SeatRoute } from "../domain/routing.ts";
import type { SeatStop } from "../domain/seat-stop.ts";
import { ASKING } from "../domain/workflow.ts";
import type { ControllerOutput, RuntimeError } from "../runtime/controller.ts";
import { type ToolResponse, toolCard, toolLabel } from "../view/tool-cards.ts";
import type { HostPort, SeatEnd, SeatLaunch, SeatMonitor, SeatTelemetry } from "./contracts.ts";
import { modelFailure, pause } from "./failures.ts";
import { registerSeatJob, seatJobs } from "./host-jobs.ts";
import { launchRoute, seatBase } from "./seat-launch.ts";
import { bareCacheWorkspaces, type PreparedWorkspace } from "./worktrees.ts";

const contractSchema = z
	.object({ systemPrompt: z.array(z.string()), tools: z.array(z.string()), mountedTools: z.array(z.string()) })
	.strict();
const handoffSchema = z
	.object({ ticketId: z.string(), notes: z.number().int().nonnegative(), rulings: z.number().int().nonnegative() })
	.strict();
const refusalSchema = z.object({
	errorMessage: z.string().optional(),
	explanation: z.string().optional(),
	stopType: z.string().optional(),
});
export const CACHE_POLICY_ENTRY = "dispatch-cache-policy";
export type SeatSessionInputs = {
	readonly agentTools: string[] | undefined;
	readonly handoffTools: readonly string[];
	readonly skills: readonly Skill[];
	readonly extensions: readonly PreparedExtension[];
	readonly extensionPaths: readonly string[];
};
export type SeatSessionProfile = {
	readonly toolNames: string[] | undefined;
	readonly options: Pick<CreateAgentSessionOptions, "skills" | "preloadedPreparedExtensions" | "preloadedExtensionPaths">;
};
export type SeatSettingsSource =
	| { readonly kind: "coordinator" }
	| { readonly kind: "named"; readonly agentDir: string; readonly configFiles: string[] };

export function profileSession(profile: SeatProfile, seat: SeatSessionInputs): Result<SeatSessionProfile, string> {
	const narrowed = profile.kind === "default" ? null : profile;
	const toolNames = narrowed?.tools ? [...new Set([...narrowed.tools, ...seat.handoffTools])] : seat.agentTools;
	const skills = narrowed?.skills ? { skills: [...filterSkillsByAllowlist(seat.skills, narrowed.skills)] } : {};
	if (profile.kind !== "minimal" || !profile.extensions)
		return {
			ok: true,
			value: {
				toolNames,
				options: {
					...skills,
					...(seat.extensions.length ? { preloadedPreparedExtensions: seat.extensions } : {}),
					...(seat.extensionPaths.length ? { preloadedExtensionPaths: [...seat.extensionPaths] } : {}),
				},
			},
		};
	const wanted = profile.extensions.map((path) => resolve(expandTilde(path)));
	const sources = (item: PreparedExtension) => [resolve(item.path), resolve(item.resolvedPath)];
	const missing = wanted.filter((path) => !seat.extensions.some((item) => sources(item).includes(path)));
	if (missing.length)
		return {
			ok: false,
			error: `omp-inproc seats keep only extensions the coordinator already loaded; ${missing.join(", ")} is not loaded, so run this seat on omp-tern`,
		};
	return {
		ok: true,
		value: {
			toolNames,
			options: {
				...skills,
				preloadedPreparedExtensions: seat.extensions.filter((item) => sources(item).some((path) => wanted.includes(path))),
			},
		},
	};
}

export async function seatSettingsSource(
	profile: SeatProfile,
	profileRoot: (name: string) => string = getProfileRootDir,
): Promise<SeatSettingsSource> {
	if (profile.kind !== "named") return { kind: "coordinator" };
	const root = profileRoot(profile.name);
	const present = await stat(root).then(
		(entry) => entry.isDirectory(),
		() => false,
	);
	if (!present)
		throw new Error(`The named seat profile ${profile.name} does not exist at ${root}; create it with omp --profile=${profile.name}`);
	return { kind: "named", agentDir: join(root, "agent"), configFiles: (profile.config ?? []).map((entry) => resolve(expandTilde(entry))) };
}
function refused(text: string, error: Extract<ToolResponse, { ok: false }>["error"]) {
	const details: ToolResponse = { ok: false, error };
	return { content: [{ type: "text" as const, text }], details, isError: true };
}
type LiveSeat = {
	input: SeatLaunch;
	session: AgentSession | null;
	done: Promise<void>;
	cache: CachePolicy;
	route: SeatRoute | null;
	startedAt: number;
	lastEventAt: number | null;
	worktree: string | null;
};
export type HostOptions = {
	dataDir: string;
	ticketRevision: (ticketId: string) => number | null;
	execute: (caller: Caller, input: PortInput) => Promise<Result<ControllerOutput, RuntimeError>>;
	stopping: (seat: SeatBinding, handedOff: boolean, reminders: number) => SeatStop;
	onExit: (seat: SeatBinding, end: SeatEnd) => void;
	onSeatError: (ticketId: string, message: string) => void;
};

export function workSeatRecursionDepth(configured: number): number {
	return configured <= 0 ? configured : configured + 1;
}

export function inprocSeatFailure(entries: readonly SessionEntry[], messages: AgentSession["messages"]): SeatFailure | null {
	const refusal = entries.find((entry) => entry.type === "custom" && entry.customType === PROVIDER_REFUSAL_CUSTOM_TYPE);
	if (refusal?.type === "custom") {
		const data = refusalSchema.safeParse(refusal.data);
		const detail = data.success ? (data.data.errorMessage ?? data.data.explanation ?? data.data.stopType) : undefined;
		return { kind: "provider_refusal", message: detail ?? "the provider refused the turn" };
	}
	const last = messages.filter((message) => message.role === "assistant").at(-1);
	return last?.role === "assistant" && last.stopReason === "error" ? modelFailure(last) : null;
}

export function createHostPort(options: HostOptions): HostPort & SeatMonitor {
	const registry = AgentRegistry.global();
	const seats = new Map<string, LiveSeat>();
	const seatedRevisions = new Set<string>();
	const sessionsDir = join(options.dataDir, "sessions"),
		workspaces = bareCacheWorkspaces(options.dataDir);
	let disposed = false;
	function liveMain(): AgentSession | null {
		const root = registry.get(MAIN_AGENT_ID);
		const session = root?.session;
		return session && isLocalAgentSession(session) && root.kind === "main" && root.status !== "aborted" ? session : null;
	}
	function main(): AgentSession {
		const session = liveMain();
		if (!session) throw new Error("The native Main session is unavailable");
		return session;
	}
	async function seatAgent(parent: AgentSession, cwd: string, name: string) {
		const discovery = await discoverAgents(cwd, undefined, parent.effectiveExtensionRoots);
		const agent = getAgent([...discovery.agents, ...parent.getSessionAgents()], name);
		if (!agent || cfgTaskDisabledAgents.get(parent.settings).includes(name))
			throw new Error(`Configured seat agent is unavailable: ${name}`);
		if (agent.blocking) throw new Error(`Dispatch requires a nonblocking seat agent: ${name}`);
		return agent;
	}
	return {
		bind(ctx) {
			const ref = registry.get(ctx.agent.id);
			if (!ref?.session || !isLocalAgentSession(ref.session) || ref.session.sessionManager !== ctx.sessionManager)
				return { ok: false, error: { kind: "precondition", message: "Caller is not the current native session" } };
			if (ref.id === MAIN_AGENT_ID && ref.kind === "main")
				return {
					ok: true,
					value: {
						kind: "main",
						agentId: ref.id,
						sessionId: ctx.sessionManager.getSessionId(),
						sessionFile: ctx.sessionManager.getSessionFile() ?? null,
					},
				};
			const seat = seats.get(ref.id),
				file = ctx.sessionManager.getSessionFile();
			if (!seat || seat.session !== ref.session || !file)
				return { ok: false, error: { kind: "precondition", message: "Caller is not a one-shot ticket seat" } };
			return {
				ok: true,
				value: {
					kind: "seat",
					agentId: ref.id,
					sessionId: ctx.sessionManager.getSessionId(),
					sessionFile: file,
					ticketId: seat.input.ticketId,
					revision: seat.input.revision,
					role: seat.input.role,
				},
			};
		},
		resolveCaller(context) {
			const sessionId = context?.sessionId ?? context?.session?.getSessionId?.();
			const sessionFile = context?.sessionFile ?? context?.session?.getSessionFile?.() ?? undefined;
			if (!sessionId && !sessionFile) return { ok: false, error: { kind: "precondition", message: "Caller session identity is missing" } };
			const root = liveMain();
			if (root) {
				const mainId = root.sessionManager.getSessionId();
				const mainFile = root.sessionManager.getSessionFile() ?? null;
				if ((sessionId && sessionId === mainId) || (sessionFile && mainFile && sessionFile === mainFile))
					return {
						ok: true,
						value: {
							kind: "main",
							caller: { kind: "main", agentId: MAIN_AGENT_ID, sessionId: mainId, sessionFile: mainFile },
						},
					};
			}
			for (const [agentId, live] of seats) {
				const liveSession = live.session;
				if (!liveSession) continue;
				const liveId = liveSession.sessionManager.getSessionId();
				const liveFile = liveSession.sessionManager.getSessionFile();
				if (!liveFile) continue;
				if ((sessionId && sessionId === liveId) || (sessionFile && sessionFile === liveFile)) {
					return {
						ok: true,
						value: {
							kind: "seat",
							seat: {
								caller: {
									kind: "seat",
									agentId,
									sessionId: liveId,
									sessionFile: liveFile,
									ticketId: live.input.ticketId,
									revision: live.input.revision,
									role: live.input.role,
								},
								brief: live.input.prompt,
							},
						},
					};
				}
			}
			return { ok: false, error: { kind: "precondition", message: "Caller is not a Dispatch coordinator or bound ticket seat" } };
		},
		async agents(cwd, names) {
			try {
				const parent = main();
				for (const name of new Set(names)) await seatAgent(parent, cwd, name);
				return { ok: true, value: null };
			} catch (error) {
				return { ok: false, error: { kind: "precondition", message: error instanceof Error ? error.message : String(error) } };
			}
		},
		active(ticketId, role) {
			return [...seats.values()].some((seat) => seat.input.ticketId === ticketId && seat.input.role === role);
		},
		seated(ticketId, role, revision) {
			return seatedRevisions.has(JSON.stringify([ticketId, role, revision]));
		},
		seats() {
			const parent = liveMain();
			return [...seats.entries()].map(([id, seat]): SeatTelemetry => {
				const usage = seat.session?.getContextUsage();
				return {
					ticketId: seat.input.ticketId,
					role: seat.input.role,
					revision: seat.input.revision,
					seat: seat.input.seat,
					harness: DEFAULT_HARNESS,
					runtime: "omp-inproc",
					source: seat.route?.source ?? "default",
					cachePolicy: seat.cache,
					startedAt: seat.startedAt,
					lastEventAt: seat.lastEventAt,
					pendingJobs: parent?.asyncJobManager?.getRunningJobs({ ownerId: id }).length ?? 0,
					ask: null,
					contextTokens: usage?.tokens ?? null,
					worktree: seat.worktree,
					base: seatBase(seat.input),
					state: seat.input.ticket.state,
				};
			});
		},
		async launch(input) {
			if (disposed) return { ok: false, error: { kind: "precondition", message: "Seat host has shut down" } };
			if ([...seats.values()].some((seat) => seat.input.ticketId === input.ticketId && seat.input.role === input.role))
				return { ok: false, error: { kind: "precondition", message: "Ticket role already has a live session" } };
			const id = `Rt${randomUUID().replaceAll("-", "")}`;
			const routed = launchRoute(input, { seat: DEFAULT_HARNESS }),
				route = routed.ok ? routed.value : null;
			const cache = route?.cachePolicy ?? DEFAULT_CACHE_POLICIES[input.seat];
			const seat: LiveSeat = {
				input,
				session: null,
				done: Promise.resolve(),
				cache,
				route,
				startedAt: Date.now(),
				lastEventAt: null,
				worktree: null,
			};
			seats.set(id, seat);
			seatedRevisions.add(JSON.stringify([input.ticketId, input.role, input.revision]));
			let manager: SessionManager | undefined,
				prepared: PreparedWorkspace | null = null,
				mcpFollower: MCPToolFollower | undefined;
			const fork = input.workspace.kind === "fork" ? input.workspace.sessionFile : null;
			try {
				const parent = main();
				const jobs = seatJobs(parent);
				if (parent.getPlanModeState()?.enabled) throw new Error("Dispatch seats require an executing Main");
				const profile = route?.profile.profile ?? input.defaultProfile.profile;
				const settingsSource = await seatSettingsSource(profile);
				const agent = await seatAgent(parent, input.cwd, input.agent);
				const seatToolNames = input.seat === "work" ? ["dispatch_submit", "dispatch_escalate"] : ["dispatch_verdict", "dispatch_escalate"];
				const narrowed = profileSession(profile, {
					agentTools: agent.tools && [...new Set([...agent.tools, "task", "wait", ...seatToolNames])],
					handoffTools: seatToolNames,
					skills: parent.skills,
					extensions: parent.preparedExtensions ?? [],
					extensionPaths: parent.extensionPaths ?? [],
				});
				if (!narrowed.ok) throw new Error(narrowed.error);
				const sessionDir = join(sessionsDir, input.agendaId);
				await mkdir(sessionDir, { recursive: true, mode: 0o700 });
				let workspace: string;
				if (input.workspace.kind === "fork") {
					if (input.seat !== "work") throw new Error("Judge sessions must never inherit history");
					const prior = await SessionManager.peekSessionInit(input.workspace.sessionFile);
					if (!prior) throw new Error("Owner fork source has no native session contract");
					workspace = prior.cwd;
					manager = await SessionManager.forkFrom(input.workspace.sessionFile, workspace, sessionDir, undefined, {
						copyArtifacts: false,
						suppressBreadcrumb: true,
						resetInheritedCost: true,
						repairInterruptedTail: true,
					});
				} else {
					const ready = await workspaces.prepare(input, id);
					if (!ready.ok) throw new Error(ready.error);
					prepared = ready.value;
					workspace = prepared.path;
					manager = SessionManager.create(workspace, sessionDir);
					await manager.ensureOnDisk();
				}
				seat.worktree = workspace;
				const sessionFile = manager.getSessionFile();
				if (!sessionFile) throw new Error("Native seat session must be persistent");
				let inheritedContract: unknown, previousHandoff: unknown;
				for (const entry of manager.getEntries())
					if (entry.type === "custom") {
						if (entry.customType === "dispatch-session-contract") inheritedContract = entry.data;
						if (entry.customType === "dispatch-handoff") previousHandoff = entry.data;
					}
				const savedContract = contractSchema.safeParse(inheritedContract);
				if (fork && !savedContract.success) throw new Error("Owner session is missing its original prompt/tool contract");
				const handoff = handoffSchema.safeParse(previousHandoff);
				if (fork && (!handoff?.success || handoff.data.ticketId !== input.ticketId))
					throw new Error("Owner fork source does not contain this ticket’s accepted handoff");
				let handedOff = false,
					asked = false;
				const caller: Caller = {
					kind: "seat",
					agentId: id,
					sessionId: manager.getSessionId(),
					sessionFile,
					ticketId: input.ticketId,
					revision: input.revision,
					role: input.role,
				};
				const nativeManager = manager;
				const grammar = buildPublicGrammar(z);
				const runHandoff = async (parsed: Result<PortInput, ParseError>) => {
					if (handedOff) return refused("This seat has already handed off.", { kind: "seat", reason: "handedOff" });
					const current = registry.get(id);
					if (!current?.session || current.session !== seat.session)
						return refused("Native seat identity changed.", { kind: "seat", reason: "identityChanged" });
					if (!parsed.ok) return refused(JSON.stringify(parsed.error), { kind: "parse", error: parsed.error });
					const response = await options.execute(caller, parsed.value);
					if (response.ok) {
						handedOff = true;
						if (input.seat === "work" && "ticket" in response.value && "sessions" in response.value.ticket) {
							nativeManager.appendCustomEntry("dispatch-handoff", {
								ticketId: input.ticketId,
								notes: response.value.ticket.notes.length,
								rulings: response.value.ticket.rulings.length,
							});
							asked = response.value.ticket.state === ASKING;
						}
					}
					return { content: [{ type: "text" as const, text: JSON.stringify(response) }], details: response, isError: !response.ok };
				};
				const escalateDefinition: ToolDefinition = {
					name: "dispatch_escalate",
					label: toolLabel("dispatch_escalate"),
					description:
						"Escalate a question, blocker, proposed split, or no-code finding for your bound ticket (use read dispatch://seat for context). A successful call ends this seat.",
					loadMode: "essential",
					parameters: grammar.seatEscalateParametersSchema,
					async execute(_id, params) {
						return runHandoff(parseSeatEscalateParameters(params, { ticketId: input.ticketId, revision: input.revision }));
					},
					...toolCard("dispatch_escalate"),
				};
				const submitDefinition: ToolDefinition = {
					name: "dispatch_submit",
					label: toolLabel("dispatch_submit"),
					description:
						"Hand off your pushed branch for the bound ticket (use read dispatch://seat for context). A successful submit ends this seat.",
					loadMode: "essential",
					parameters: grammar.seatSubmitParametersSchema,
					async execute(_id, params) {
						return runHandoff(parseSeatSubmitParameters(params, { ticketId: input.ticketId, revision: input.revision }));
					},
					...toolCard("dispatch_submit"),
				};
				const verdictDefinition: ToolDefinition = {
					name: "dispatch_verdict",
					label: toolLabel("dispatch_verdict"),
					description:
						"Hand off your independent gate verdict for the bound ticket or closure (use read dispatch://seat for context). A successful verdict ends this seat.",
					loadMode: "essential",
					parameters: grammar.seatVerdictParametersSchema,
					async execute(_id, params) {
						return runHandoff(parseSeatVerdictParameters(params, { ticketId: input.ticketId, revision: input.revision, role: input.role }));
					},
					...toolCard("dispatch_verdict"),
				};
				const cloned =
					settingsSource.kind === "named"
						? await Settings.loadReadOnly({ cwd: workspace, agentDir: settingsSource.agentDir, configFiles: settingsSource.configFiles })
						: await parent.settings.cloneForCwd(workspace);
				const settings = cloned.overlay({
					"tools.approvalMode": "yolo",
					"compaction.midTurnEnabled": true,
					"compaction.thresholdTokens": cache.contextBudgetTokens,
					...cacheRetentionSettings(cache.cacheTtl === "5m" ? "short" : "long"),
					...(input.seat === "work" ? { "task.maxRecursionDepth": workSeatRecursionDepth(cfgTaskMaxRecursionDepth.get(cloned)) } : {}),
				});
				const spawns = agent.spawns === undefined || agent.spawns === "*" ? "*" : agent.spawns.join(",");
				const override = cfgTaskAgentModelOverrides.get(settings)[input.agent];
				const modelPattern = parent.model ? `${parent.model.provider}/${parent.model.id}` : undefined;
				const modelSelection = resolveAgentModelSelection({
					settings,
					...(route?.model ? { requestModel: route.model } : {}),
					...(override !== undefined ? { settingsOverride: override } : {}),
					...(agent.model !== undefined ? { agentModel: agent.model } : {}),
					...(modelPattern !== undefined ? { activeModelPattern: modelPattern, fallbackModelPattern: modelPattern } : {}),
				});
				const thinkingLevel = route?.effort ? parseThinkingSuffix(route.effort, MAX_THINKING_SUFFIX_OPTIONS) : undefined;
				const cacheKey = manager.getHeader()?.providerPromptCacheKey ?? manager.getHeader()?.id;
				const mcpManager = MCPManager.instance();
				mcpFollower = mcpManager ? followMCPTools(mcpManager, { scope: manager.getSessionId() }, new Set(seatToolNames)) : undefined;
				const mcpTools = mcpFollower?.proxyTools() ?? [];
				const sessionBase: CreateAgentSessionOptions = {
					cwd: workspace,
					sessionManager: manager,
					authStorage: parent.modelRegistry.authStorage,
					modelRegistry: parent.modelRegistry,
					credentialSourceSessionId: parent.sessionManager.getSessionId(),
					settings,
					...(!fork && modelSelection.patterns ? { modelPattern: modelSelection.patterns } : {}),
					...(thinkingLevel ? { thinkingLevel } : {}),
					...(fork && cacheKey ? { providerPromptCacheKey: cacheKey, providerPromptCacheKeySource: "fork" as const } : {}),
					...(savedContract.success
						? {
								systemPrompt: savedContract.data.systemPrompt,
								toolNames: savedContract.data.tools,
								mountedToolNames: savedContract.data.mountedTools,
							}
						: { appendSystemPrompt: agent.systemPrompt, ...(narrowed.value.toolNames ? { toolNames: narrowed.value.toolNames } : {}) }),
					...narrowed.value.options,
					enableMCP: true,
					...(mcpManager ? { mcpManager, ...(mcpTools.length ? { mcpTools } : {}) } : {}),
					...(mcpFollower ? { mcpToolScope: mcpFollower.scope } : {}),
					extensionRoots: () => parent.effectiveExtensionRoots,
					hasUI: false,
					bindProcessState: false,
					cacheWarming: "off",
					enableIrc: false,
					agentId: id,
					agentName: agent.name,
					agentDisplayName: `${input.role}: ${input.ticketId}`,
					parentAgentId: MAIN_AGENT_ID,
					parentTaskPrefix: id,
					taskDepth: 1,
					expectedAgentRef: null,
					spawns,
					inheritedSessionAgents: parent.getSessionAgents(),
				};
				const created = await createAgentSession(
					input.seat === "work"
						? { ...sessionBase, customTools: [omompTool(submitDefinition), omompTool(escalateDefinition)] }
						: { ...sessionBase, customTools: [omompTool(verdictDefinition), omompTool(escalateDefinition)] },
				);
				seat.session = created.session;
				mcpFollower?.bind(created.session);
				if (mcpFollower)
					created.session.addDisposer(
						created.session.agent.addBeforeModelCallHook((signal) => created.session.runToolRegistryMutation(async () => {}, signal)),
					);
				const extensionSends: Promise<unknown>[] = [];
				await initializeExtensions(created.session, {
					reportSendError: (_action, error) => options.onSeatError(input.ticketId, error.message),
					reportRuntimeError: (error) => options.onSeatError(input.ticketId, error.error),
					trackExtensionSend: (send) => {
						extensionSends.push(send.catch(() => {}));
					},
				});
				while (extensionSends.length) await Promise.all(extensionSends.splice(0));
				const tools = created.session.getEnabledToolNames();
				for (const name of seatToolNames) if (!tools.includes(name)) throw new Error(`Seat session did not enable its ${name} tool`);
				if (fork) {
					created.session.setTodoPhases([]);
					manager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases: [] });
				} else {
					manager.appendCustomEntry("dispatch-session-contract", {
						systemPrompt: created.session.systemPrompt,
						tools,
						mountedTools: created.session.getMountedToolCommandNames(),
					});
					manager.appendSessionInit({
						systemPrompt: created.session.systemPrompt,
						task: input.prompt,
						tools,
						agent: agent.name,
						readOnly: input.seat !== "work",
						spawns,
					});
				}
				manager.appendCustomEntry(CACHE_POLICY_ENTRY, { role: input.seat, ...cache });
				const opening =
					fork && handoff?.success
						? `Continue ticket ${input.ticketId} at revision ${input.revision}. Only the incremental handoff follows. Use read dispatch://seat if the current contract or PR is needed.\n${JSON.stringify({ notes: input.ticket.notes.slice(handoff.data.notes), rulings: input.ticket.rulings.slice(handoff.data.rulings) })}`
						: input.prompt;
				const prompt = input.resume === null ? opening : `${input.resume}\n\n${opening}`;
				const session = created.session,
					disposable = input.seat === "work" ? null : prepared;
				const unsubscribe = session.subscribe((event) => {
					seat.lastEventAt = Date.now();
					if (event.type !== "tool_execution_end") return;
					if (asked) {
						session.agent.abort("Dispatch handed this question to the intent guardians");
						return;
					}
					if (handedOff) return;
					const revision = options.ticketRevision(input.ticketId);
					if (revision !== null && revision !== input.revision) session.agent.abort("Dispatch seat revision was superseded");
				});
				const completion = Promise.withResolvers<void>();
				seat.done = completion.promise;
				const jobId = registerSeatJob(
					jobs,
					`${input.role}: ${input.ticketId}`,
					async ({ signal }) => {
						const abort = () => {
							void session.abort();
						};
						signal.addEventListener("abort", abort, { once: true });
						let end: SeatEnd | null = null,
							failed: string | null = null;
						const binding: SeatBinding = { ticketId: input.ticketId, role: input.role, revision: input.revision };
						let attempts: SeatAttempts = {},
							entryMark = 0,
							messageMark = 0;
						const turn = async (text: string) => {
							entryMark = nativeManager.getEntries().length;
							messageMark = session.messages.length;
							await session.prompt(text);
							await session.waitForRunEnd();
						};
						try {
							if (signal.aborted) throw new Error("Seat was cancelled before dispatch");
							await turn(prompt);
							for (;;) {
								if (signal.aborted) throw new Error("Seat was cancelled while descendant work settled");
								const failure = handedOff
									? null
									: inprocSeatFailure(nativeManager.getEntries().slice(entryMark), session.messages.slice(messageMark));
								const plan = planSeatStep(options.stopping(binding, handedOff, attempts.no_handoff ?? 0), failure, attempts, Date.now());
								attempts = plan.attempts;
								const step = plan.step;
								if (step.kind === "release") break;
								if (step.kind === "isolate") {
									end = { kind: "providerRefusal", reason: step.reason };
									break;
								}
								if (step.kind === "escalate") {
									end = { kind: "abandoned", reason: step.reason };
									break;
								}
								if (step.decision.kind === "backoff_retry") await pause(step.decision.delaySeconds * 1_000, signal);
								if (signal.aborted) throw new Error("Seat was cancelled during recovery backoff");
								await turn(step.prompt);
							}
							return handedOff ? `Ticket ${input.ticketId} handed off.` : `Ticket ${input.ticketId} exited without handoff.`;
						} catch (cause) {
							failed = cause instanceof Error ? cause.message : String(cause);
							throw cause;
						} finally {
							signal.removeEventListener("abort", abort);
							unsubscribe();
							try {
								await session.dispose();
							} catch (cause) {
								failed ??= cause instanceof Error ? cause.message : String(cause);
							}
							seats.delete(id);
							if (disposable) {
								const released = await workspaces.release(disposable);
								if (!released.ok) failed ??= released.error;
							}
							options.onExit(
								binding,
								handedOff ? { kind: "handedOff", cleanupError: failed } : (end ?? { kind: "abandoned", reason: failed }),
							);
							completion.resolve();
						}
					},
					{ ownerId: MAIN_AGENT_ID, agentId: id },
				);
				return { ok: true, value: { agentId: id, sessionId: caller.sessionId, sessionFile, jobId } };
			} catch (error) {
				seats.delete(id);
				if (seat.session) await seat.session.dispose();
				else {
					mcpFollower?.dispose();
					if (manager) await manager.close();
				}
				let detail = error instanceof Error ? error.message : String(error);
				if (prepared) {
					const released = await workspaces.release(prepared);
					if (!released.ok) detail += `; worktree cleanup failed: ${released.error}`;
				}
				return { ok: false, error: { kind: "unavailable", message: detail } };
			}
		},
		async finish(agendaId) {
			const cleaned = await workspaces.finish(agendaId);
			return cleaned.ok ? cleaned : { ok: false, error: { kind: "unavailable", message: cleaned.error } };
		},
		async dispose() {
			disposed = true;
			const live = [...seats.values()];
			for (const seat of live) if (seat.session) await seat.session.abort();
			await Promise.all(live.map((seat) => seat.done));
			seats.clear();
		},
	};
}
