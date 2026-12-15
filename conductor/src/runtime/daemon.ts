import {
	type LandOutcome,
	type Ref,
	refKey,
	repoKey,
	type TallyGraph,
	type TransitAssessment,
	type TreeLandOutcome,
} from "../../../skills/gh-contract/src/contract/index.ts";
import { harnessForRole } from "../domain/dsl.ts";
import {
	applyResult,
	deriveAgendaStatus,
	initAgenda,
	itemNodes,
	planEffects,
	reconcileItem,
	reconcileTransit,
	syncGraph,
	unsatisfiedDependencies,
	unsettledItems,
} from "../domain/machine.ts";
import { loadPromptTemplate, renderTemplate } from "../domain/prompts.ts";
import type {
	ActiveSeat,
	AgendaState,
	ConductorEffect,
	ConductorPolicy,
	EffectResult,
	ItemRecord,
	Millis,
	Result,
	SeatRole,
} from "../domain/types.ts";
import type { EvidenceInput, SeatHost, SeatLaunchRequest, SeatOutcome } from "../ports/seat-host.ts";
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

function refuse(error: string): () => Promise<Result<string, string>> {
	return async () => ({ ok: false, error });
}

function describeLand(outcome: LandOutcome): string | null {
	switch (outcome.kind) {
		case "merged":
		case "queued":
			return null;
		case "queue_evicted":
			return `merge queue 移出：${outcome.detail}`;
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

function describeTransitLand(outcome: TreeLandOutcome): string | null {
	switch (outcome.kind) {
		case "merged":
		case "queued":
			return null;
		case "not_merge_ready":
			return `中转分支不满足合并前提：${outcome.diagnostics.map((d) => `${d.where}: ${d.message}`).join("；")}`;
		case "pr_blocked":
			return `中转 PR ${refKey(outcome.pr)} 落盘受阻：${describeLand(outcome.outcome) ?? outcome.outcome.kind}`;
		case "readback_failed":
			return `中转落盘读回失败：${outcome.detail}`;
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
			return { kind: "aborted", reason: outcome.reason, sessionId: outcome.sessionId };
	}
}

function deliveredLabel(item: ItemRecord): string | null {
	switch (item.stage.kind) {
		case "merged_to_transit":
			return `${item.key} (PR #${item.stage.prNumber})`;
		case "done":
			return item.key;
		case "pending_deps":
		case "implementing":
		case "publishing":
		case "reviewing":
		case "waiting_mergeable":
		case "landing":
		case "awaiting_human":
		case "blocked":
			return null;
	}
}

function deliveredItems(state: AgendaState): string {
	const delivered = Object.values(state.items)
		.map(deliveredLabel)
		.filter((label): label is string => label !== null);
	return delivered.length === 0 ? "none" : delivered.join(", ");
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
			const unmerged = unsettledItems(next);
			try {
				const assessment: TransitAssessment = unmerged.length > 0 ? { kind: "waiting_items", unmerged } : await contract.assessTransit(g);
				next = { ...next, transit: reconcileTransit(next.transit, assessment, policy, now()) };
			} catch (error) {
				unreadable += 1;
				await emit("assess_error", message(error), next.transit.key);
			}
			return { next, unreadable };
		};

		const recordEvidenceOn =
			(issue: Ref) =>
			async (input: EvidenceInput, checkouts: readonly string[]): Promise<Result<string, string>> => {
				try {
					const code = await contract.recordRunEvidence({
						issue,
						results: input.results,
						face: input.face,
						kind: input.kind,
						step: input.step,
						shows: input.shows,
						quotes: input.quotes,
						checkouts,
						artifacts: null,
						timeoutSeconds: input.timeoutSeconds,
						cwd: checkouts[0] ?? process.cwd(),
						argv: [input.command],
						json: false,
					});
					return code === 0 ? { ok: true, value: "Evidence recorded (exit 0)" } : { ok: false, error: `Command exited with code ${code}` };
				} catch (error) {
					return { ok: false, error: message(error) };
				}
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

			if (role === "ci_fix" || role === "acceptance") {
				const transit = s.transit;
				if (targetKey !== transit.key) return { ok: false, error: `Unknown transit target ${targetKey}` };
				const context = transit.lastError === null ? reason : `${reason}\n\n上一轮：${transit.lastError}`;
				const rootUrl = `https://github.com/${repoKey(g.root.repo)}/issues/${g.root.number}`;

				if (role === "ci_fix") {
					const failing = transit.stage;
					if (failing.kind !== "fixing_ci") return { ok: false, error: `Transit stage ${failing.kind} has no CI failure to fix` };
					const transitPrs = failing.prs.join(", ");
					return {
						ok: true,
						value: {
							agendaId,
							targetKey,
							role,
							revision,
							harness,
							worktreeSpec: { kind: "base_readonly", repo: g.repos[0] ?? g.root.repo, targetBase: g.transitBranch },
							brief: (worktree) =>
								renderTemplate(template, {
									rootKey: g.rootKey,
									rootUrl,
									transitBranch: g.transitBranch,
									transitPrs,
									head: failing.head,
									failedChecks: failing.failedChecks.join(", "),
									cycle: String(failing.cycle),
									context,
									worktree,
								}),
							priorSessionId: transit.lastSessionId,
							seatContext: async () =>
								JSON.stringify({
									role,
									targetKey,
									rootKey: g.rootKey,
									transitBranch: g.transitBranch,
									transitPrs,
									stage: state?.transit.stage,
								}),
							onVerdict: refuse("CI fix seat cannot submit review verdicts"),
							onRecordEvidence: refuse("CI fix seat does not record evidence"),
						},
					};
				}

				const collecting = transit.stage;
				if (collecting.kind !== "collecting_evidence") {
					return { ok: false, error: `Transit stage ${collecting.kind} is not collecting evidence` };
				}
				const recordIssue = g.integrationNode ?? g.nodes.find((n) => n.key === g.rootKey);
				if (recordIssue === undefined) return { ok: false, error: `No issue records evidence for ${g.rootKey}` };
				const items = deliveredItems(s);
				return {
					ok: true,
					value: {
						agendaId,
						targetKey,
						role,
						revision,
						harness,
						worktreeSpec: { kind: "base_readonly", repo: recordIssue.codeRepo, targetBase: g.transitBranch },
						brief: (worktree) =>
							renderTemplate(template, {
								rootKey: g.rootKey,
								targetKey: collecting.target,
								recordIssueKey: recordIssue.key,
								transitBranch: g.transitBranch,
								items,
								context,
								worktree,
							}),
						priorSessionId: transit.lastSessionId,
						seatContext: async () =>
							JSON.stringify({
								role,
								targetKey,
								rootKey: g.rootKey,
								evidenceTarget: collecting.target,
								recordIssueKey: recordIssue.key,
								transitBranch: g.transitBranch,
								items,
								stage: state?.transit.stage,
							}),
						onVerdict: refuse("Acceptance seat cannot submit review verdicts"),
						onRecordEvidence: recordEvidenceOn(recordIssue.ref),
					},
				};
			}

			const spec = g.nodes.find((n) => n.key === targetKey);
			if (spec === undefined) return { ok: false, error: `Unknown target ${targetKey}` };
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
						onRecordEvidence: refuse("Review seat is read-only and does not record evidence"),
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
					onVerdict: refuse("Deliver seat cannot submit review verdicts"),
					onRecordEvidence: refuse("Deliver seat does not record evidence; evidence is collected on the transit branch"),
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
				case "open_transit_prs": {
					const opened = await contract.openTreePrs(effect.rootRef, effect.repos);
					await emit("transit_prs_opened", opened.map((o) => o.url).join(", "), effect.targetKey);
					return done(null);
				}
				case "begin_queue_transaction": {
					await contract.beginTransitTransaction(effect.prs);
					await emit("transit_transaction_begun", effect.prs.map(refKey).join(", "), effect.targetKey);
					return done(null);
				}
				case "land_transit": {
					const outcome = await contract.landTree(effect.rootRef, {
						pollSeconds: policy.ciPollSeconds,
						timeoutSeconds: policy.landTimeoutSeconds,
						enqueueOnly: true,
					});
					if (outcome.kind === "queued") {
						await emit("transit_queued", outcome.queuedPrs.map((q) => `${refKey(q.pr)} (${q.mode})`).join(", "), effect.targetKey);
						return done(null);
					}
					return done(describeTransitLand(outcome));
				}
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
