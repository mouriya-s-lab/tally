import { type Ref, refKey, repoKey } from "../../../skills/gh-contract/src/contract/index.ts";
import { harnessForRole } from "../domain/dsl.ts";
import {
	applyLandPrOutcome,
	applyLandTreeOutcome,
	applyPublishOutcome,
	applyReplayOutcome,
	applySeatEscalation,
	deriveAgendaStatus,
	initAgenda,
	planEffects,
	reconcileIntegration,
	reconcileItem,
	reconcileTreeClosure,
	unsatisfiedDependencies,
} from "../domain/machine.ts";
import { loadPromptTemplate, renderTemplate } from "../domain/prompts.ts";
import type { ActiveSeat, AgendaState, ConductorEffect, ConductorPolicy, Millis, Result, SeatRole } from "../domain/types.ts";
import type { SeatHost, SeatLaunchRequest, SeatOutcome } from "../ports/seat-host.ts";
import type { TallyContractPort } from "../ports/tally-contract.ts";
import type { WorktreeSpec } from "../ports/worktrees.ts";
import { acquirePidLock, agendaIdForRef, appendAgendaEvent, loadAgendaState, releasePidLock, saveAgendaState } from "./store.ts";

export type DaemonOptions = {
	readonly rootRef: Ref;
	readonly dataDir: string;
	readonly policy: ConductorPolicy;
	readonly contract: TallyContractPort;
	readonly seatHost: SeatHost;
	readonly once?: boolean;
	readonly now?: () => Millis;
	readonly log?: (line: string) => void;
};

export type DaemonResult = {
	readonly state: AgendaState;
	readonly exitCode: number;
};

function slugifyBranch(key: string): string {
	return `tally/${key
		.replace(/[^A-Za-z0-9]+/g, "-")
		.replace(/^-|-$/g, "")
		.toLowerCase()}`;
}

export async function runAgendaDaemon(options: DaemonOptions): Promise<Result<DaemonResult, string>> {
	const now = options.now ?? Date.now;
	const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
	const rootKey = refKey(options.rootRef);
	const agendaId = agendaIdForRef(options.rootRef);

	const lock = await acquirePidLock(options.dataDir, agendaId, rootKey);
	if (!lock.ok) {
		return {
			ok: false,
			error: `Agenda ${rootKey} is already managed by running daemon PID ${lock.error.pid} (log: ${lock.error.logPath})`,
		};
	}

	let wakeup = Promise.withResolvers<void>();
	let wakePending = false;
	let stopping = false;
	const triggerWake = (): void => {
		wakePending = true;
		wakeup.resolve();
		wakeup = Promise.withResolvers<void>();
	};

	const onSignal = (): void => {
		stopping = true;
		triggerWake();
	};
	process.on("SIGINT", onSignal);
	process.on("SIGTERM", onSignal);

	const emit = async (kind: string, detail: string, target?: string, data?: Readonly<Record<string, unknown>>): Promise<void> => {
		await appendAgendaEvent(options.dataDir, agendaId, { kind, detail, ...(target ? { target } : {}), ...(data ? { data } : {}) });
		log(`[${new Date().toISOString()}] ${kind}${target ? ` (${target})` : ""}: ${detail}`);
	};

	try {
		const graph = await options.contract.loadGraph(options.rootRef);
		const existing = await loadAgendaState(options.dataDir, agendaId);
		let state: AgendaState =
			existing !== null ? { ...existing, activeSeats: {}, status: "running", updatedAt: now() } : initAgenda(agendaId, graph, now());
		for (const node of graph.nodes) {
			if (node.kind === "integration") continue;
			if (state.items[node.key] === undefined) {
				state = {
					...state,
					items: {
						...state.items,
						[node.key]: {
							spec: node,
							stage: { kind: "pending_deps", waitingOn: node.dependsOn.map(refKey) },
							prRef: null,
							prUrl: null,
							revision: 1,
							reviewCycles: 0,
							ciFixCycles: 0,
							replayAttempts: 0,
							lastError: null,
							lastSessionId: null,
							updatedAt: now(),
						},
					},
				};
			}
		}
		await saveAgendaState(options.dataDir, state);
		await emit("daemon_started", `root=${rootKey} tree=${graph.isTree} items=${Object.keys(state.items).length}`);

		const inflightEffects = new Set<string>();
		const pendingSeatFinishes: Array<{ readonly seat: ActiveSeat; readonly outcome: SeatOutcome }> = [];

		const reconcile = async (): Promise<void> => {
			for (const finished of pendingSeatFinishes.splice(0)) {
				const remainingSeats = { ...state.activeSeats };
				delete remainingSeats[finished.seat.seatId];
				state = { ...state, activeSeats: remainingSeats, updatedAt: now() };
				if (finished.outcome.kind === "escalated") {
					state = applySeatEscalation(state, finished.seat.targetKey, finished.outcome.reason, now());
					await emit("seat_escalated", finished.outcome.reason, finished.seat.targetKey, { role: finished.seat.role });
				} else if (finished.outcome.kind === "handed_off") {
					if (finished.outcome.handoff.kind === "submit" && finished.outcome.handoff.prRef !== null) {
						const item = state.items[finished.seat.targetKey];
						if (item !== undefined) {
							state = {
								...state,
								items: {
									...state.items,
									[finished.seat.targetKey]: {
										...item,
										prRef: finished.outcome.handoff.prRef,
										lastSessionId: finished.outcome.sessionId,
									},
								},
							};
						}
					}
					await emit("seat_handed_off", finished.outcome.handoff.kind, finished.seat.targetKey, { role: finished.seat.role });
				} else {
					await emit("seat_aborted", finished.outcome.reason, finished.seat.targetKey, { role: finished.seat.role });
				}
			}

			const updatedItems = { ...state.items };
			for (const item of Object.values(state.items)) {
				const waitingOn = unsatisfiedDependencies(item, updatedItems);
				if (waitingOn.length > 0) {
					updatedItems[item.spec.key] = reconcileItem(
						item,
						{ kind: "needs_implementation", pr: null, reason: `等待依赖：${waitingOn.join(", ")}` },
						waitingOn,
						options.policy,
						now(),
					);
					continue;
				}
				const assessment = await options.contract.assessItem(item.spec, item.prRef);
				updatedItems[item.spec.key] = reconcileItem(item, assessment, [], options.policy, now());
			}
			state = { ...state, items: updatedItems, updatedAt: now() };

			if (state.integration !== null) {
				const intAssessment = await options.contract.assessIntegration(state.integration.spec);
				state = {
					...state,
					integration: reconcileIntegration(state.integration, intAssessment, options.policy, now()),
					updatedAt: now(),
				};
			}

			if (state.isTree) {
				const closureAssessment = await options.contract.assessTreeClosure(state.root);
				state = {
					...state,
					closure: reconcileTreeClosure(state.integration, closureAssessment, options.policy),
					updatedAt: now(),
				};
			}

			state = { ...state, status: deriveAgendaStatus(state, options.policy), updatedAt: now() };
			await saveAgendaState(options.dataDir, state);
		};

		const buildLaunchRequest = async (
			targetKey: string,
			role: SeatRole,
			revision: number,
			reason: string,
		): Promise<Result<SeatLaunchRequest, string>> => {
			const harness = harnessForRole(options.policy, role);
			const template = await loadPromptTemplate(role, options.policy.routing.promptsDir);

			if (role === "integration") {
				const integration = state.integration;
				if (integration === null) return { ok: false, error: "Integration record missing" };
				const bufferBranch = state.bufferBranch ?? integration.spec.targetBase;
				const worktreeSpec: WorktreeSpec = {
					kind: "branch",
					repo: integration.spec.codeRepo,
					targetBase: bufferBranch,
					branchName: slugifyBranch(`${integration.spec.key}-integration`),
				};
				const brief = renderTemplate(template, {
					issueKey: integration.spec.key,
					rootKey: state.rootKey,
					issueUrl: integration.spec.url,
					bufferBranch,
					composed: integration.spec.composed.map(refKey).join(", "),
					context: reason,
					worktree: "(bound seat cwd)",
				});
				return {
					ok: true,
					value: {
						agendaId,
						targetKey,
						role,
						revision,
						harness,
						worktreeSpec,
						brief,
						priorSessionId: integration.lastSessionId,
						seatContext: async () =>
							JSON.stringify({
								role,
								targetKey,
								rootKey: state.rootKey,
								bufferBranch,
								stage: state.integration?.stage,
								spec: integration.spec,
							}),
						onVerdict: async () => ({ ok: false, error: "Integration seat cannot submit review verdicts" }),
						onRecordEvidence: async (input) => {
							try {
								const code = await options.contract.recordRunEvidence({
									issue: integration.spec.ref,
									results: input.results,
									face: input.face,
									kind: input.kind,
									step: input.step,
									shows: input.shows,
									quotes: input.quotes,
									checkouts: [process.cwd()],
									artifacts: null,
									timeoutSeconds: input.timeoutSeconds,
									argv: [input.command],
									json: false,
								});
								return code === 0
									? { ok: true, value: "Evidence recorded (exit 0)" }
									: { ok: false, error: `Command exited with code ${code}` };
							} catch (error) {
								return { ok: false, error: error instanceof Error ? error.message : String(error) };
							}
						},
					},
				};
			}

			const item = state.items[targetKey];
			if (item === undefined) return { ok: false, error: `Unknown item ${targetKey}` };
			const prKey = item.prRef !== null ? refKey(item.prRef) : "none";
			const prUrl = item.prUrl ?? "none";

			if (role === "review") {
				if (item.prRef === null) return { ok: false, error: `Cannot launch review seat for ${targetKey} without PR` };
				const prRef = item.prRef;
				const mode = item.stage.kind === "reviewing" ? item.stage.mode : "full";
				const worktreeSpec: WorktreeSpec = {
					kind: "pr_readonly",
					repo: item.spec.codeRepo,
					targetBase: item.spec.targetBase,
					prNumber: prRef.number,
				};
				const brief = renderTemplate(template, {
					issueKey: item.spec.key,
					prKey,
					prUrl,
					reviewMode: mode,
					context: reason,
					worktree: "(bound read-only PR HEAD cwd)",
				});
				return {
					ok: true,
					value: {
						agendaId,
						targetKey,
						role,
						revision,
						harness,
						worktreeSpec,
						brief,
						seatContext: async () =>
							JSON.stringify({
								role,
								targetKey,
								prKey,
								prUrl,
								mode,
								stage: state.items[targetKey]?.stage,
								spec: item.spec,
							}),
						onVerdict: async (input) => {
							try {
								const posted = await options.contract.postVerdict(prRef, input.verdict, input.body, input.design);
								return { ok: true, value: JSON.stringify(posted) };
							} catch (error) {
								return { ok: false, error: error instanceof Error ? error.message : String(error) };
							}
						},
						onRecordEvidence: async () => ({ ok: false, error: "Review seat is read-only and does not record evidence" }),
					},
				};
			}

			const worktreeSpec: WorktreeSpec = {
				kind: "branch",
				repo: item.spec.codeRepo,
				targetBase: item.spec.targetBase,
				branchName: slugifyBranch(item.spec.key),
			};
			const brief = renderTemplate(template, {
				issueKey: item.spec.key,
				issueTitle: item.spec.title,
				issueUrl: item.spec.url,
				codeRepo: repoKey(item.spec.codeRepo),
				targetBase: item.spec.targetBase,
				stage: item.stage.kind,
				prSummary: item.prRef !== null ? `${prKey} (${prUrl})` : "none yet",
				context: reason,
				worktree: "(bound seat cwd)",
			});
			return {
				ok: true,
				value: {
					agendaId,
					targetKey,
					role,
					revision,
					harness,
					worktreeSpec,
					brief,
					priorSessionId: item.lastSessionId,
					seatContext: async () =>
						JSON.stringify({
							role,
							targetKey,
							prKey,
							prUrl,
							targetBase: item.spec.targetBase,
							stage: state.items[targetKey]?.stage,
							spec: item.spec,
						}),
					onVerdict: async () => ({ ok: false, error: "Deliver seat cannot submit review verdicts" }),
					onRecordEvidence: async (input) => {
						try {
							const activeSeat = Object.values(state.activeSeats).find((s) => s.targetKey === targetKey);
							const coPath = activeSeat?.worktree ?? process.cwd();
							const code = await options.contract.recordRunEvidence({
								issue: item.spec.ref,
								results: input.results,
								face: input.face,
								kind: input.kind,
								step: input.step,
								shows: input.shows,
								quotes: input.quotes,
								checkouts: [coPath],
								artifacts: null,
								timeoutSeconds: input.timeoutSeconds,
								cwd: coPath,
								argv: [input.command],
								json: false,
							});
							return code === 0
								? { ok: true, value: "Evidence recorded (exit 0)" }
								: { ok: false, error: `Command exited with code ${code}` };
						} catch (error) {
							return { ok: false, error: error instanceof Error ? error.message : String(error) };
						}
					},
				},
			};
		};

		const executeEffect = async (effect: ConductorEffect): Promise<void> => {
			const effectKey = `${effect.kind}:${"targetKey" in effect ? effect.targetKey : state.rootKey}`;
			if (inflightEffects.has(effectKey)) return;
			inflightEffects.add(effectKey);
			try {
				switch (effect.kind) {
					case "replay_evidence": {
						await emit("evidence_replay_started", `replaying stale run records`, effect.targetKey);
						try {
							const report = await options.contract.replayEvidence(effect.ref, { staleOnly: true });
							const failed = report.replayed.filter((r) => !r.ok);
							const ok = report.check.complete && failed.length === 0;
							const errMsg = ok
								? null
								: [
										...failed.map((f) => `${f.sourceRecordId}: ${f.error}`),
										...report.manual.map((m) => `结果 ${m.outcomeId} 需人工重采：${m.reason}`),
									].join("；") || "回放后证据仍不齐全";
							state = applyReplayOutcome(state, effect.targetKey, effect.isIntegration, ok, errMsg, now());
							await emit("evidence_replay_done", ok ? "complete" : (errMsg ?? "incomplete"), effect.targetKey);
						} catch (error) {
							const msg = error instanceof Error ? error.message : String(error);
							state = applyReplayOutcome(state, effect.targetKey, effect.isIntegration, false, msg, now());
							await emit("evidence_replay_error", msg, effect.targetKey);
						}
						await saveAgendaState(options.dataDir, state);
						triggerWake();
						break;
					}
					case "publish_evidence": {
						await emit("evidence_publish_started", `publishing evidence pack`, effect.targetKey);
						const published = await options.contract.publishEvidence(effect.ref);
						state = applyPublishOutcome(state, effect.targetKey, effect.isIntegration, published, now());
						await emit("evidence_publish_done", published.kind, effect.targetKey);
						await saveAgendaState(options.dataDir, state);
						triggerWake();
						break;
					}
					case "land_pr": {
						await emit("land_pr_started", `landing ${refKey(effect.prRef)}`, effect.targetKey);
						const outcome = await options.contract.landPr(effect.prRef, effect.issueRef, {
							pollSeconds: options.policy.ciPollSeconds,
							timeoutSeconds: options.policy.landTimeoutSeconds,
						});
						state = applyLandPrOutcome(state, effect.targetKey, outcome, now());
						await emit("land_pr_done", outcome.kind, effect.targetKey);
						await saveAgendaState(options.dataDir, state);
						triggerWake();
						break;
					}
					case "land_tree": {
						await emit("land_tree_started", `landing tree ${refKey(effect.rootRef)}`);
						const outcome = await options.contract.landTree(effect.rootRef, {
							pollSeconds: options.policy.ciPollSeconds,
							timeoutSeconds: options.policy.landTimeoutSeconds,
						});
						state = applyLandTreeOutcome(state, outcome, now());
						await emit("land_tree_done", outcome.kind);
						await saveAgendaState(options.dataDir, state);
						triggerWake();
						break;
					}
					case "launch_seat": {
						const built = await buildLaunchRequest(effect.targetKey, effect.role, effect.revision, effect.reason);
						if (!built.ok) {
							state = applySeatEscalation(state, effect.targetKey, built.error, now());
							await emit("seat_launch_failed", built.error, effect.targetKey, { role: effect.role });
							await saveAgendaState(options.dataDir, state);
							return;
						}
						const launched = await options.seatHost.launch(built.value, (seat, outcome) => {
							pendingSeatFinishes.push({ seat, outcome });
							triggerWake();
						});
						if (!launched.ok) {
							state = applySeatEscalation(state, effect.targetKey, launched.error, now());
							await emit("seat_launch_failed", launched.error, effect.targetKey, { role: effect.role });
							await saveAgendaState(options.dataDir, state);
							return;
						}
						state = {
							...state,
							activeSeats: { ...state.activeSeats, [launched.value.seatId]: launched.value },
							updatedAt: now(),
						};
						await saveAgendaState(options.dataDir, state);
						await emit(
							"seat_launched",
							`${effect.role} via ${launched.value.harness.kind === "omp" ? `omp:${launched.value.harness.profile}` : `oar:${launched.value.harness.runtime}`}`,
							effect.targetKey,
							{ seatId: launched.value.seatId, worktree: launched.value.worktree },
						);
						break;
					}
				}
			} finally {
				inflightEffects.delete(effectKey);
			}
		};

		for (;;) {
			await reconcile();
			if (stopping) {
				await options.seatHost.cancelAll("daemon received stop signal");
				state = { ...state, status: "stopped", activeSeats: {}, updatedAt: now() };
				await saveAgendaState(options.dataDir, state);
				await emit("daemon_stopped", "received signal");
				return { ok: true, value: { state, exitCode: 0 } };
			}
			if (state.status === "completed") {
				await emit("daemon_completed", `agenda ${rootKey} completed`);
				return { ok: true, value: { state, exitCode: 0 } };
			}
			if (state.status === "blocked") {
				await emit("daemon_blocked", `agenda ${rootKey} blocked with no runnable work`);
				return { ok: true, value: { state, exitCode: 1 } };
			}
			const effects = planEffects(state, options.policy);
			for (const effect of effects) {
				await executeEffect(effect);
			}
			if (options.once) {
				await options.seatHost.cancelAll("single pass complete");
				return { ok: true, value: { state, exitCode: 0 } };
			}
			if (wakePending || pendingSeatFinishes.length > 0) {
				wakePending = false;
				continue;
			}
			await Promise.race([wakeup.promise, Bun.sleep(options.policy.recomputeIntervalSeconds * 1000)]);
			wakePending = false;
		}
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		await options.seatHost.dispose().catch(() => {});
		await releasePidLock(options.dataDir, agendaId).catch(() => {});
	}
}
