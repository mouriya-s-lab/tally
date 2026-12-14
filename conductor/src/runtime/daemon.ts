import {
	type LandOutcome,
	type Ref,
	refKey,
	repoKey,
	type TallyGraph,
	type TreeLandOutcome,
} from "../../../skills/gh-contract/src/contract/index.ts";
import { harnessForRole } from "../domain/dsl.ts";
import {
	applyResult,
	closureReady,
	deriveAgendaStatus,
	initAgenda,
	itemNodes,
	planEffects,
	reconcileClosure,
	reconcileIntegration,
	reconcileItem,
	syncGraph,
	unsatisfiedDependencies,
} from "../domain/machine.ts";
import { loadPromptTemplate, renderTemplate } from "../domain/prompts.ts";
import type { ActiveSeat, AgendaState, ConductorEffect, ConductorPolicy, EffectResult, Millis, Result, SeatRole } from "../domain/types.ts";
import type { SeatHost, SeatLaunchRequest, SeatOutcome } from "../ports/seat-host.ts";
import type { TallyContractPort } from "../ports/tally-contract.ts";
import type { WorktreeSpec } from "../ports/worktrees.ts";
import { acquireAgendaLock, agendaIdForRef, appendAgendaEvent, loadAgendaState, saveAgendaState } from "./store.ts";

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

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function describeLand(outcome: LandOutcome): string | null {
	switch (outcome.kind) {
		case "merged":
			return null;
		case "conflict":
			return `rebase 冲突：${outcome.files.join(", ")}`;
		case "patch_changed":
			return `rebase 后补丁变化（${outcome.oldPatch.slice(0, 7)} -> ${outcome.newPatch.slice(0, 7)}），需增量复核`;
		case "checks_failed":
			return `落盘前检查失败：${outcome.detail}`;
		case "not_merge_ready":
			return `不满足合并前提：${outcome.diagnostics.map((d) => `${d.where}: ${d.message}`).join("；")}`;
		case "merge_refused":
		case "readback_failed":
			return `落盘失败：${outcome.detail}`;
	}
}

function describeTreeLand(outcome: TreeLandOutcome): string | null {
	switch (outcome.kind) {
		case "merged":
			return null;
		case "not_merge_ready":
			return `树不满足合并前提：${outcome.diagnostics.map((d) => `${d.where}: ${d.message}`).join("；")}`;
		case "pr_blocked":
			return `tree PR ${refKey(outcome.pr)} 落盘受阻：${describeLand(outcome.outcome) ?? outcome.outcome.kind}`;
		case "readback_failed":
			return `树落盘读回失败：${outcome.detail}`;
	}
}

function seatResult(outcome: SeatOutcome): Extract<EffectResult, { readonly kind: "seat_finished" }>["result"] {
	switch (outcome.kind) {
		case "handed_off":
			return {
				kind: "handed_off",
				submittedPr: outcome.handoff.kind === "submit" ? outcome.handoff.prRef : null,
				sessionId: outcome.sessionId,
			};
		case "escalated":
			return { kind: "escalated", reason: outcome.reason, sessionId: outcome.sessionId };
		case "aborted":
			return { kind: "aborted", reason: outcome.reason };
	}
}

export async function runAgendaDaemon(options: DaemonOptions): Promise<Result<DaemonResult, string>> {
	const now = options.now ?? Date.now;
	const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
	const policy = options.policy;
	const contract = options.contract;
	const rootKey = refKey(options.rootRef);
	const agendaId = agendaIdForRef(options.rootRef);

	const lock = await acquireAgendaLock(options.dataDir, agendaId, rootKey);
	if (!lock.ok) {
		const holder = lock.error.holder;
		return {
			ok: false,
			error: `Agenda ${rootKey} is already managed by a running daemon${holder === null ? "" : ` (PID ${holder.pid}, log: ${holder.logPath})`}`,
		};
	}

	let wakeup = Promise.withResolvers<void>();
	let stopping = false;
	const triggerWake = (): void => {
		wakeup.resolve();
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

	const results: EffectResult[] = [];
	const inflight = new Map<string, ConductorEffect["kind"]>();
	const seats = new Map<string, ActiveSeat>();
	const report = (result: EffectResult): void => {
		results.push(result);
		triggerWake();
	};

	let state: AgendaState | null = null;
	let graph: TallyGraph | null = null;

	try {
		await options.seatHost.discardStale(agendaId);
		const loaded = await loadAgendaState(options.dataDir, agendaId);
		if (loaded.ok) {
			state = loaded.value === null ? null : { ...loaded.value, status: "running", activeSeats: {}, updatedAt: now() };
		} else {
			await emit("state_reset", loaded.error);
		}
		await emit("daemon_started", `root=${rootKey} pid=${process.pid}`);

		const assess = async (s: AgendaState, g: TallyGraph): Promise<{ readonly next: AgendaState; readonly unreadable: number }> => {
			let unreadable = 0;
			const items = { ...s.items };
			for (const node of itemNodes(g)) {
				const item = items[node.key];
				if (item === undefined) continue;
				const waitingOn = unsatisfiedDependencies(node, items);
				if (waitingOn.length > 0) {
					items[node.key] = reconcileItem(item, { kind: "waiting", waitingOn }, policy, now());
					continue;
				}
				try {
					const assessment = await contract.assessItem(node, item.prRef);
					items[node.key] = reconcileItem(item, { kind: "assessed", assessment }, policy, now());
				} catch (error) {
					unreadable += 1;
					await emit("assess_error", message(error), node.key);
				}
			}
			let next: AgendaState = { ...s, items };
			const integration = next.integration;
			if (integration !== null && g.integrationNode !== null) {
				try {
					const assessment = await contract.assessIntegration(g.integrationNode);
					next = { ...next, integration: reconcileIntegration(integration, assessment, policy, now()) };
				} catch (error) {
					unreadable += 1;
					await emit("assess_error", message(error), integration.key);
				}
			}
			if (next.closure !== null) {
				if (!closureReady(next)) {
					next = { ...next, closure: reconcileClosure(next.closure, null, policy, now()) };
				} else {
					try {
						const assessment = await contract.assessTreeClosure(g.root);
						next = { ...next, closure: reconcileClosure(next.closure, assessment, policy, now()) };
					} catch (error) {
						unreadable += 1;
						await emit("assess_error", message(error), rootKey);
					}
				}
			}
			return { next, unreadable };
		};

		const buildLaunchRequest = async (
			g: TallyGraph,
			targetKey: string,
			role: SeatRole,
			revision: number,
			reason: string,
		): Promise<Result<SeatLaunchRequest, string>> => {
			const s = state;
			if (s === null) return { ok: false, error: "Agenda state missing" };
			const harness = harnessForRole(policy, role);
			const template = await loadPromptTemplate(role, policy.routing.promptsDir);
			const spec = g.nodes.find((n) => n.key === targetKey);
			if (spec === undefined) return { ok: false, error: `Unknown target ${targetKey}` };

			if (role === "integration") {
				const integration = s.integration;
				if (integration === null) return { ok: false, error: "Integration record missing" };
				const bufferBranch = g.bufferBranch ?? spec.targetBase;
				const context = integration.lastError === null ? reason : `${reason}\n\n上一轮：${integration.lastError}`;
				return {
					ok: true,
					value: {
						agendaId,
						targetKey,
						role,
						revision,
						harness,
						worktreeSpec: { kind: "base_readonly", repo: spec.codeRepo, targetBase: bufferBranch },
						brief: (worktree) =>
							renderTemplate(template, {
								issueKey: spec.key,
								rootKey: g.rootKey,
								issueUrl: spec.url,
								bufferBranch,
								composed: spec.composed.map(refKey).join(", "),
								context,
								worktree,
							}),
						priorSessionId: integration.lastSessionId,
						seatContext: async () =>
							JSON.stringify({ role, targetKey, rootKey: g.rootKey, bufferBranch, stage: state?.integration?.stage, spec }),
						onVerdict: async () => ({ ok: false, error: "Integration seat cannot submit review verdicts" }),
						onRecordEvidence: async (input, worktree) => {
							try {
								const code = await contract.recordRunEvidence({
									issue: spec.ref,
									results: input.results,
									face: input.face,
									kind: input.kind,
									step: input.step,
									shows: input.shows,
									quotes: input.quotes,
									checkouts: [worktree],
									artifacts: null,
									timeoutSeconds: input.timeoutSeconds,
									cwd: worktree,
									argv: [input.command],
									json: false,
								});
								return code === 0
									? { ok: true, value: "Evidence recorded (exit 0)" }
									: { ok: false, error: `Command exited with code ${code}` };
							} catch (error) {
								return { ok: false, error: message(error) };
							}
						},
					},
				};
			}

			const item = s.items[targetKey];
			if (item === undefined) return { ok: false, error: `Unknown item ${targetKey}` };
			const prKey = item.prRef !== null ? refKey(item.prRef) : "none";
			const prUrl = item.prUrl ?? "none";
			const context = item.lastError === null ? reason : `${reason}\n\n上一轮：${item.lastError}`;

			if (role === "review") {
				if (item.prRef === null) return { ok: false, error: `Cannot launch review seat for ${targetKey} without PR` };
				const prRef = item.prRef;
				const mode = item.stage.kind === "reviewing" ? item.stage.mode : "full";
				return {
					ok: true,
					value: {
						agendaId,
						targetKey,
						role,
						revision,
						harness,
						worktreeSpec: { kind: "pr_readonly", repo: spec.codeRepo, targetBase: spec.targetBase, prNumber: prRef.number },
						brief: (worktree) => renderTemplate(template, { issueKey: spec.key, prKey, prUrl, reviewMode: mode, context, worktree }),
						seatContext: async () => JSON.stringify({ role, targetKey, prKey, prUrl, mode, stage: state?.items[targetKey]?.stage, spec }),
						onVerdict: async (input) => {
							try {
								const posted = await contract.postVerdict(prRef, input.verdict, input.body, input.design);
								return { ok: true, value: JSON.stringify(posted) };
							} catch (error) {
								return { ok: false, error: message(error) };
							}
						},
						onRecordEvidence: async () => ({ ok: false, error: "Review seat is read-only and does not record evidence" }),
					},
				};
			}

			const worktreeSpec: WorktreeSpec = {
				kind: "branch",
				repo: spec.codeRepo,
				targetBase: spec.targetBase,
				branchName: item.prBranch ?? slugifyBranch(spec.key),
			};
			return {
				ok: true,
				value: {
					agendaId,
					targetKey,
					role,
					revision,
					harness,
					worktreeSpec,
					brief: (worktree) =>
						renderTemplate(template, {
							issueKey: spec.key,
							issueTitle: spec.title,
							issueUrl: spec.url,
							codeRepo: repoKey(spec.codeRepo),
							targetBase: spec.targetBase,
							stage: item.stage.kind,
							prSummary: item.prRef !== null ? `${prKey} (${prUrl})` : "none yet",
							context,
							worktree,
						}),
					priorSessionId: item.lastSessionId,
					seatContext: async () =>
						JSON.stringify({
							role,
							targetKey,
							prKey,
							prUrl,
							targetBase: spec.targetBase,
							stage: state?.items[targetKey]?.stage,
							spec,
						}),
					onVerdict: async () => ({ ok: false, error: "Deliver seat cannot submit review verdicts" }),
					onRecordEvidence: async (input, worktree) => {
						try {
							const code = await contract.recordRunEvidence({
								issue: spec.ref,
								results: input.results,
								face: input.face,
								kind: input.kind,
								step: input.step,
								shows: input.shows,
								quotes: input.quotes,
								checkouts: [worktree],
								artifacts: null,
								timeoutSeconds: input.timeoutSeconds,
								cwd: worktree,
								argv: [input.command],
								json: false,
							});
							return code === 0
								? { ok: true, value: "Evidence recorded (exit 0)" }
								: { ok: false, error: `Command exited with code ${code}` };
						} catch (error) {
							return { ok: false, error: message(error) };
						}
					},
				},
			};
		};

		const runAction = async (effect: Exclude<ConductorEffect, { readonly kind: "launch_seat" }>): Promise<EffectResult> => {
			const done = (note: string | null): EffectResult => ({
				kind: "action_finished",
				targetKey: effect.targetKey,
				mark: effect.mark,
				note,
			});
			switch (effect.kind) {
				case "replay_evidence": {
					const report = await contract.replayEvidence(effect.ref, { staleOnly: true });
					const failed = report.replayed.filter((r) => !r.ok);
					if (report.check.complete && failed.length === 0) return done(null);
					return done(
						[
							...failed.map((f) => `${f.sourceRecordId}: ${f.error}`),
							...report.manual.map((m) => `结果 ${m.outcomeId} 需人工重采：${m.reason}`),
						].join("；") || "回放后证据仍不齐全",
					);
				}
				case "publish_evidence": {
					const published = await contract.publishEvidence(effect.ref);
					if (published.kind === "blocked_secrets") {
						return { kind: "action_blocked", targetKey: effect.targetKey, reason: `证据含疑似凭据：${published.reasons.join("；")}` };
					}
					return done(published.kind === "published" && !published.ok ? `证据包已发布但不齐全：${published.reasons.join("；")}` : null);
				}
				case "land_pr":
					return done(
						describeLand(
							await contract.landPr(effect.prRef, effect.issueRef, {
								pollSeconds: policy.ciPollSeconds,
								timeoutSeconds: policy.landTimeoutSeconds,
							}),
						),
					);
				case "open_tree_prs": {
					const opened = await contract.openTreePrs(effect.rootRef, effect.repos);
					await emit("tree_prs_opened", opened.map((o) => o.url).join(", "), effect.targetKey);
					return done(null);
				}
				case "land_tree":
					return done(
						describeTreeLand(
							await contract.landTree(effect.rootRef, { pollSeconds: policy.ciPollSeconds, timeoutSeconds: policy.landTimeoutSeconds }),
						),
					);
			}
		};

		const dispatch = async (g: TallyGraph, effect: ConductorEffect): Promise<void> => {
			inflight.set(effect.targetKey, effect.kind);
			if (effect.kind !== "launch_seat") {
				await emit(`${effect.kind}_started`, effect.mark, effect.targetKey);
				const result = await runAction(effect).catch(
					(error): EffectResult => ({
						kind: "action_finished",
						targetKey: effect.targetKey,
						mark: effect.mark,
						note: `${effect.kind} 失败：${message(error)}`,
					}),
				);
				inflight.delete(effect.targetKey);
				await emit(
					`${effect.kind}_done`,
					result.kind === "action_finished" ? (result.note ?? "ok") : result.kind === "action_blocked" ? result.reason : result.kind,
					effect.targetKey,
				);
				report(result);
				return;
			}
			const failed = (error: string): void => {
				inflight.delete(effect.targetKey);
				report({ kind: "launch_failed", targetKey: effect.targetKey, mark: effect.mark, error });
			};
			const built = await buildLaunchRequest(g, effect.targetKey, effect.role, effect.revision, effect.reason).catch(
				(error): Result<SeatLaunchRequest, string> => ({ ok: false, error: message(error) }),
			);
			if (!built.ok) {
				await emit("seat_launch_failed", built.error, effect.targetKey, { role: effect.role });
				failed(built.error);
				return;
			}
			const launched = await options.seatHost
				.launch(built.value, (seat, outcome) => {
					seats.delete(seat.seatId);
					inflight.delete(effect.targetKey);
					void emit(`seat_${outcome.kind}`, outcome.kind === "handed_off" ? outcome.handoff.kind : outcome.reason, seat.targetKey, {
						role: seat.role,
						seatId: seat.seatId,
					});
					report({
						kind: "seat_finished",
						targetKey: effect.targetKey,
						seatId: seat.seatId,
						mark: effect.mark,
						result: seatResult(outcome),
					});
				})
				.catch((error): Result<ActiveSeat, string> => ({ ok: false, error: message(error) }));
			if (!launched.ok) {
				await emit("seat_launch_failed", launched.error, effect.targetKey, { role: effect.role });
				failed(launched.error);
				return;
			}
			seats.set(launched.value.seatId, launched.value);
			const h = launched.value.harness;
			await emit("seat_launched", `${effect.role} via ${h.kind === "omp" ? `omp:${h.profile}` : `oar:${h.runtime}`}`, effect.targetKey, {
				seatId: launched.value.seatId,
				worktree: launched.value.worktree,
			});
		};

		for (;;) {
			wakeup = Promise.withResolvers<void>();
			try {
				graph = await contract.loadGraph(options.rootRef);
			} catch (error) {
				await emit("graph_error", message(error));
			}
			if (graph !== null) {
				let s: AgendaState = state === null ? initAgenda(agendaId, graph, now()) : syncGraph(state, graph, now());
				for (const result of results.splice(0)) s = applyResult(s, result, now());
				const assessed = await assess(s, graph);
				s = assessed.next;
				s = { ...s, activeSeats: Object.fromEntries(seats), updatedAt: now() };
				const status = deriveAgendaStatus(s, graph, policy, inflight);
				const unsettled = assessed.unreadable > 0 || results.length > 0;
				s = { ...s, status: status === "blocked" && unsettled && s.graphErrors.length === 0 ? "running" : status };
				state = s;
				await saveAgendaState(options.dataDir, s);
				if (s.graphErrors.length > 0) await emit("graph_invalid", s.graphErrors.join("；"));
			}
			if (stopping) {
				await options.seatHost.cancelAll("daemon received stop signal");
				if (state !== null) {
					state = { ...state, status: "stopped", activeSeats: {}, updatedAt: now() };
					await saveAgendaState(options.dataDir, state);
				}
				await emit("daemon_stopped", "received signal");
				return state === null ? { ok: false, error: "stopped before the first graph load" } : { ok: true, value: { state, exitCode: 0 } };
			}
			if (state !== null && graph !== null) {
				if (state.status === "completed") {
					await emit("daemon_completed", `agenda ${rootKey} completed`);
					return { ok: true, value: { state, exitCode: 0 } };
				}
				if (state.status === "blocked") {
					await emit("daemon_blocked", `agenda ${rootKey} blocked with no runnable work`);
					return { ok: true, value: { state, exitCode: 1 } };
				}
				if (options.once) return { ok: true, value: { state, exitCode: 0 } };
				const stale = new Set(results.map((r) => r.targetKey));
				for (const effect of planEffects(state, graph, policy, inflight)) {
					if (!stale.has(effect.targetKey)) void dispatch(graph, effect);
				}
			}
			if (results.length === 0 && !stopping) {
				await Promise.race([wakeup.promise, Bun.sleep(policy.recomputeIntervalSeconds * 1000)]);
			}
		}
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		await options.seatHost.dispose().catch(() => {});
		await lock.value.release().catch(() => {});
	}
}
