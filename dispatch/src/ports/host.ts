import { randomUUID } from "node:crypto";
import { access, mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
// Compiled omp 19.1.0 exposes createAgentSession via the root shim, not a virtual @oh-my-pi/pi-coding-agent/sdk entry.
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent";
import { resolveAgentModelSelection } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import type { ToolDefinition } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { discoverAgents, getAgent } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { followMCPTools, type MCPToolFollower } from "@oh-my-pi/pi-coding-agent/task/executor";
import { cfgTaskAgentModelOverrides, cfgTaskDisabledAgents } from "@oh-my-pi/pi-coding-agent/task/settings";
import { USER_TODO_EDIT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { omompTool } from "../../omomp-shared/tool-entry.ts";
import type { Caller, ParseError, PortInput, Result, SeatBinding } from "../domain/model.ts";
import { parseSeatEscalateParameters, parseSeatSubmitParameters, parseSeatVerdictParameters } from "../domain/parse.ts";
import { buildPublicGrammar } from "../domain/public-grammar.ts";
import type { SeatStop } from "../domain/seat-stop.ts";
import { ASKING } from "../domain/workflow.ts";
import type { ControllerOutput, RuntimeError } from "../runtime/controller.ts";
import { type ToolResponse, toolCard, toolLabel } from "../view/tool-cards.ts";
import { checkout, git, lockBare, type Worktree } from "./bare-cache.ts";
import type { HostPort, SeatLaunch } from "./contracts.ts";
import { registerSeatJob, seatJobs } from "./host-jobs.ts";

const contractSchema = z
	.object({ systemPrompt: z.array(z.string()), tools: z.array(z.string()), mountedTools: z.array(z.string()) })
	.strict();
const handoffSchema = z
	.object({ ticketId: z.string(), notes: z.number().int().nonnegative(), rulings: z.number().int().nonnegative() })
	.strict();
function refused(text: string, error: Extract<ToolResponse, { ok: false }>["error"]) {
	const details: ToolResponse = { ok: false, error };
	return { content: [{ type: "text" as const, text }], details, isError: true };
}
type LiveSeat = { input: SeatLaunch; session: AgentSession | null; done: Promise<void> };
export type HostOptions = {
	dataDir: string;
	ticketRevision: (ticketId: string) => number | null;
	execute: (caller: Caller, input: PortInput) => Promise<Result<ControllerOutput, RuntimeError>>;
	stopping: (seat: SeatBinding, handedOff: boolean, reminders: number) => SeatStop;
	onExit: (seat: SeatBinding, handedOff: boolean, error: string | null) => void;
	onSeatError: (ticketId: string, message: string) => void;
};

export function createHostPort(options: HostOptions): HostPort {
	const registry = AgentRegistry.global();
	const seats = new Map<string, LiveSeat>();
	// A seat that ends without a handoff is escalated asynchronously; until then its revision must not be seated again.
	const seatedRevisions = new Set<string>();
	const reposDir = join(options.dataDir, "repos"),
		worktreesDir = join(options.dataDir, "worktrees"),
		sessionsDir = join(options.dataDir, "sessions");
	let disposed = false;
	function main(): AgentSession {
		const root = registry.get(MAIN_AGENT_ID);
		const session = root?.session;
		if (!session || !isLocalAgentSession(session) || root.kind !== "main" || root.status === "aborted")
			throw new Error("The native Main session is unavailable");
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
			try {
				const root = main();
				const mainId = root.sessionManager.getSessionId();
				const mainFile = root.sessionManager.getSessionFile() ?? null;
				if ((sessionId && sessionId === mainId) || (sessionFile && mainFile && sessionFile === mainFile)) {
					return {
						ok: true,
						value: {
							kind: "main",
							caller: { kind: "main", agentId: MAIN_AGENT_ID, sessionId: mainId, sessionFile: mainFile },
						},
					};
				}
			} catch {
				// Fall through to check live seat sessions.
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
		async launch(input) {
			if (disposed) return { ok: false, error: { kind: "precondition", message: "Seat host has shut down" } };
			if ([...seats.values()].some((seat) => seat.input.ticketId === input.ticketId && seat.input.role === input.role))
				return { ok: false, error: { kind: "precondition", message: "Ticket role already has a live session" } };
			const id = `Rt${randomUUID().replaceAll("-", "")}`;
			const seat: LiveSeat = { input, session: null, done: Promise.resolve() };
			seats.set(id, seat);
			seatedRevisions.add(JSON.stringify([input.ticketId, input.role, input.revision]));
			let manager: SessionManager | undefined,
				tree: Worktree | null = null,
				mcpFollower: MCPToolFollower | undefined;
			const fork = input.workspace.kind === "fork" ? input.workspace.sessionFile : null;
			try {
				const parent = main();
				const jobs = seatJobs(parent);
				if (parent.getPlanModeState()?.enabled) throw new Error("Dispatch seats require an executing Main");
				const agent = await seatAgent(parent, input.cwd, input.agent);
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
					tree = await checkout(reposDir, join(worktreesDir, input.agendaId, id), input.cwd, input.workspace);
					workspace = tree.path;
					manager = SessionManager.create(workspace, sessionDir);
					await manager.ensureOnDisk();
				}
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
				const seatToolNames = input.seat === "work" ? ["dispatch_submit", "dispatch_escalate"] : ["dispatch_verdict", "dispatch_escalate"];
				const settings = (await parent.settings.cloneForCwd(workspace)).overlay({
					"tools.approvalMode": "yolo",
					"compaction.midTurnEnabled": true,
				});
				const spawns = agent.spawns === undefined || agent.spawns === "*" ? "*" : agent.spawns.join(",");
				const agentTools = agent.tools && [...new Set([...agent.tools, "task", "wait", ...seatToolNames])];
				const override = cfgTaskAgentModelOverrides.get(settings)[input.agent];
				const modelPattern = parent.model ? `${parent.model.provider}/${parent.model.id}` : undefined;
				const modelSelection = resolveAgentModelSelection({
					settings,
					...(override !== undefined ? { settingsOverride: override } : {}),
					...(agent.model !== undefined ? { agentModel: agent.model } : {}),
					...(modelPattern !== undefined ? { activeModelPattern: modelPattern, fallbackModelPattern: modelPattern } : {}),
				});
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
					...(fork && cacheKey ? { providerPromptCacheKey: cacheKey, providerPromptCacheKeySource: "fork" as const } : {}),
					...(savedContract.success
						? {
								systemPrompt: savedContract.data.systemPrompt,
								toolNames: savedContract.data.tools,
								mountedToolNames: savedContract.data.mountedTools,
							}
						: { appendSystemPrompt: agent.systemPrompt, ...(agentTools ? { toolNames: agentTools } : {}) }),
					enableMCP: true,
					...(mcpManager ? { mcpManager, ...(mcpTools.length ? { mcpTools } : {}) } : {}),
					...(mcpFollower ? { mcpToolScope: mcpFollower.scope } : {}),
					// An empty list would bind no extensions and prune Main's extension-provided model sources.
					...(parent.preparedExtensions?.length ? { preloadedPreparedExtensions: parent.preparedExtensions } : {}),
					...(parent.extensionPaths?.length ? { preloadedExtensionPaths: [...parent.extensionPaths] } : {}),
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
					// Like a native fork, the rework seat must not inherit its predecessor's finished todo list.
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
				const opening =
					fork && handoff?.success
						? `Continue ticket ${input.ticketId} at revision ${input.revision}. Only the incremental handoff follows. Use read dispatch://seat if the current contract or PR is needed.\n${JSON.stringify({ notes: input.ticket.notes.slice(handoff.data.notes), rulings: input.ticket.rulings.slice(handoff.data.rulings) })}`
						: input.prompt;
				const prompt = input.resume === null ? opening : `${input.resume}\n\n${opening}`;
				const session = created.session,
					disposable = input.seat === "work" ? null : tree;
				// Accepted handoffs have already saved their checkpoint and must finish normally, even if their transition bumped revision.
				const unsubscribe = session.subscribe((event) => {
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
						let error: string | null = null;
						const binding: SeatBinding = { ticketId: input.ticketId, role: input.role, revision: input.revision };
						try {
							if (signal.aborted) throw new Error("Seat was cancelled before dispatch");
							await session.prompt(prompt);
							await session.waitForRunEnd();
							for (let reminders = 0; ; reminders++) {
								if (signal.aborted) throw new Error("Seat was cancelled while descendant work settled");
								if (!handedOff) {
									const last = session.messages.filter((message) => message.role === "assistant").at(-1);
									if (last?.role === "assistant" && last.stopReason === "error") {
										error = `the model request failed: ${last.errorMessage || "unknown error"}`;
										break;
									}
								}
								const stop = options.stopping(binding, handedOff, reminders);
								if (stop.kind === "release") break;
								if (stop.kind === "abandon") {
									error = stop.reason;
									break;
								}
								await session.prompt(stop.text);
								await session.waitForRunEnd();
							}
							return handedOff ? `Ticket ${input.ticketId} handed off.` : `Ticket ${input.ticketId} exited without handoff.`;
						} catch (cause) {
							error = cause instanceof Error ? cause.message : String(cause);
							throw cause;
						} finally {
							signal.removeEventListener("abort", abort);
							unsubscribe();
							try {
								await session.dispose();
							} catch (cause) {
								error ??= cause instanceof Error ? cause.message : String(cause);
							}
							seats.delete(id);
							try {
								if (disposable)
									await lockBare(disposable.bare, () => git(["-C", disposable.bare, "worktree", "remove", "--force", disposable.path]));
							} catch (cause) {
								error ??= cause instanceof Error ? cause.message : String(cause);
							} finally {
								options.onExit({ ticketId: input.ticketId, role: input.role, revision: input.revision }, handedOff, error);
								completion.resolve();
							}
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
				if (tree) {
					const created = tree;
					try {
						await lockBare(created.bare, () => git(["-C", created.bare, "worktree", "remove", "--force", created.path]));
					} catch (cause) {
						detail += `; worktree cleanup failed: ${cause instanceof Error ? cause.message : String(cause)}`;
					}
				}
				return { ok: false, error: { kind: "unavailable", message: detail } };
			}
		},
		async finish(agendaId) {
			try {
				const root = join(worktreesDir, agendaId);
				if (dirname(resolve(root)) !== resolve(worktreesDir)) throw new Error("Invalid agenda worktree directory");
				if (
					!(await access(root).then(
						() => true,
						() => false,
					))
				)
					return { ok: true, value: null };
				await rm(root, { recursive: true, force: true });
				for (const name of await readdir(reposDir))
					if (name.endsWith(".git")) {
						const bare = join(reposDir, name);
						await lockBare(bare, () => git(["-C", bare, "worktree", "prune"]));
					}
				return { ok: true, value: null };
			} catch (error) {
				return { ok: false, error: { kind: "unavailable", message: error instanceof Error ? error.message : String(error) } };
			}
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
