import {
	type LandOutcome,
	parseRef,
	type Ref,
	type Repo,
	refKey,
	repoKey,
	sameRepo,
	type TallyGraph,
	type TransitAssessment,
	type TreeLandOutcome,
} from "../../../skills/gh-contract/src/contract/index.ts";
import { harnessForRole } from "../domain/dsl.ts";
import { applyMetaToLaunch, mergeAgendaLaunch, parseIssueConductorMeta } from "../domain/issue-meta.ts";
import {
	applyResult,
	deriveAgendaStatus,
	detectWaitStall,
	escalateWaitStall,
	initPendingAgenda,
	itemNodes,
	pauseAgenda,
	planEffects,
	reconcileItem,
	reconcileTransit,
	resumeWaitTimestamps,
	syncGraph,
	unsatisfiedDependencies,
	unsettledItems,
} from "../domain/machine.ts";
import { loadPromptTemplate, renderTemplate } from "../domain/prompts.ts";
import {
	type ActiveSeat,
	type AgendaLaunch,
	type AgendaState,
	type ConductorEffect,
	type ConductorPolicy,
	type EffectResult,
	EMPTY_LAUNCH,
	type ItemRecord,
	type Millis,
	type Result,
	type SeatRole,
} from "../domain/types.ts";
import type { EvidenceInput, SeatHost, SeatLaunchRequest, SeatOutcome } from "../ports/seat-host.ts";
import type { TallyContractPort } from "../ports/tally-contract.ts";
import type { WorktreeSpec } from "../ports/worktrees.ts";
import { expandPath } from "./config.ts";
import {
	type AgendaEvent,
	acquireAgendaLock,
	agendaIdForRef,
	appendAgendaEvent,
	loadAgendaState,
	purgeAgenda,
	saveAgendaState,
} from "./store.ts";

export type DaemonOptions = {
	readonly rootRef: Ref;
	readonly dataDir: string;
	readonly policy: ConductorPolicy;
	readonly contract: TallyContractPort;
	readonly seatHost: SeatHost;
	readonly launch?: AgendaLaunch;
	readonly configLaunch?: AgendaLaunch;
	readonly once?: boolean;
	readonly now?: () => Millis;
	readonly log?: (line: string) => void;
	readonly onEvent?: (event: AgendaEvent) => void;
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

function expandLaunchPaths(launch: AgendaLaunch): AgendaLaunch {
	const repos: Record<string, string> = {};
	for (const [k, v] of Object.entries(launch.repos)) repos[k] = expandPath(v);
	return {
		...launch,
		configPath: launch.configPath !== null ? expandPath(launch.configPath) : null,
		promptsDir: launch.promptsDir !== null ? expandPath(launch.promptsDir) : null,
		workspace: launch.workspace !== null ? expandPath(launch.workspace) : null,
		repos,
	};
}

function policyWithLaunch(policy: ConductorPolicy, launch: AgendaLaunch): ConductorPolicy {
	const routing = {
		...policy.routing,
		...(launch.harness !== null ? { defaultHarness: launch.harness } : {}),
		...(launch.promptsDir !== null ? { promptsDir: launch.promptsDir } : {}),
	};
	return { ...policy, routing };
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

function formatCompanions(companions: Readonly<Record<string, string>>): string {
	const entries = Object.entries(companions);
	if (entries.length === 0) return "";
	return `\n\nCompanion transit checkouts:\n${entries.map(([r, p]) => `- ${r}: \`${p}\``).join("\n")}`;
}

function companionSpecsFor(repos: readonly Repo[], primary: Repo, transitBranch: string): readonly WorktreeSpec[] {
	return repos.filter((r) => !sameRepo(r, primary)).map((r) => ({ kind: "base_readonly" as const, repo: r, targetBase: transitBranch }));
}

export async function runAgendaDaemon(options: DaemonOptions): Promise<Result<DaemonResult, string>> {
	const now = options.now ?? Date.now;
	const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
	const basePolicy = options.policy;
	const contract = options.contract;
	const rootKey = refKey(options.rootRef);
	const agendaId = agendaIdForRef(options.rootRef);
	const cliLaunch = options.launch ?? EMPTY_LAUNCH;
	const configLaunch = options.configLaunch ?? EMPTY_LAUNCH;

	const lock = await acquireAgendaLock(options.dataDir, agendaId, rootKey);
	if (!lock.ok) {
		const holder = lock.error.holder;
		return {
			ok: false,
			error: `Agenda ${rootKey} is already managed by a running daemon${holder === null ? "" : ` (PID ${holder.pid}, log: ${holder.logPath})`}`,
		};
	}

	let wakeup = Promise.withResolvers<void>();
	let stopMode: "none" | "pause" | "stop" = "none";
	let completed = false;
	const triggerWake = (): void => {
		wakeup.resolve();
	};
	const onPauseSignal = (): void => {
		if (stopMode === "none") stopMode = "pause";
		triggerWake();
	};
	const onStopSignal = (): void => {
		stopMode = "stop";
		triggerWake();
	};
	process.on("SIGUSR1", onPauseSignal);
	process.on("SIGINT", onStopSignal);
	process.on("SIGTERM", onStopSignal);

	let saveChain = Promise.resolve();
	const persist = (next: AgendaState): Promise<void> => {
		saveChain = saveChain.then(async () => {
			if (!completed) await saveAgendaState(options.dataDir, next);
		});
		return saveChain;
	};

	const emit = async (kind: string, detail: string, target?: string, data?: Readonly<Record<string, unknown>>): Promise<void> => {
		const entry: AgendaEvent = {
			at: new Date().toISOString(),
			kind,
			detail,
			...(target ? { target } : {}),
			...(data ? { data } : {}),
		};
		options.onEvent?.(entry);
		if (!completed) {
			await appendAgendaEvent(options.dataDir, agendaId, { kind, detail, ...(target ? { target } : {}), ...(data ? { data } : {}) });
		}
		log(`[${entry.at}] ${kind}${target ? ` (${target})` : ""}: ${detail}`);
	};

	const results: EffectResult[] = [];
	const inflight = new Map<string, ConductorEffect["kind"]>();
	const seats = new Map<string, ActiveSeat>();
	const report = (result: EffectResult): void => {
		results.push(result);
		triggerWake();
	};

	let state: AgendaState;
	let persistedBaseLaunch = configLaunch;
	let rootEffectiveLaunch = expandLaunchPaths(mergeAgendaLaunch(configLaunch, cliLaunch));
	let graph: TallyGraph | null = null;
	let lastMetaError: string | null = null;

	try {
		await options.seatHost.discardStale(agendaId);
		const loaded = await loadAgendaState(options.dataDir, agendaId);
		if (loaded.ok && loaded.value !== null) {
			persistedBaseLaunch = mergeAgendaLaunch(configLaunch, loaded.value.launch);
			rootEffectiveLaunch = expandLaunchPaths(mergeAgendaLaunch(persistedBaseLaunch, cliLaunch));
			const startedAt = now();
			const baseState = loaded.value.status === "paused" ? resumeWaitTimestamps(loaded.value, startedAt) : loaded.value;
			state = {
				...baseState,
				status: "running",
				pausedAt: null,
				launch: rootEffectiveLaunch,
				activeSeats: {},
				updatedAt: startedAt,
			};
		} else {
			if (!loaded.ok) await emit("state_reset", loaded.error);
			state = initPendingAgenda(agendaId, rootKey, now(), rootEffectiveLaunch);
		}
		await persist(state);
		await emit("daemon_started", `root=${rootKey} pid=${process.pid}`);

		const assess = async (
			s: AgendaState,
			g: TallyGraph,
			activePolicy: ConductorPolicy,
		): Promise<{ readonly next: AgendaState; readonly unreadable: number }> => {
			let unreadable = 0;
			const items = { ...s.items };
			for (const node of itemNodes(g)) {
				const item = items[node.key];
				if (item === undefined) continue;
				const waitingOn = unsatisfiedDependencies(node, items);
				if (waitingOn.length > 0) {
					items[node.key] = reconcileItem(item, { kind: "waiting", waitingOn }, activePolicy, now());
					continue;
				}
				try {
					const assessment = await contract.assessItem(node, item.prRef);
					items[node.key] = reconcileItem(item, { kind: "assessed", assessment }, activePolicy, now());
				} catch (error) {
					unreadable += 1;
					await emit("assess_error", message(error), node.key);
				}
			}
			let next: AgendaState = { ...s, items };
			const unmerged = unsettledItems(next);
			try {
				const assessment: TransitAssessment = unmerged.length > 0 ? { kind: "waiting_items", unmerged } : await contract.assessTransit(g);
				next = { ...next, transit: reconcileTransit(next.transit, assessment, activePolicy, now()) };
			} catch (error) {
				unreadable += 1;
				await emit("assess_error", message(error), next.transit.key);
			}
			return { next, unreadable };
		};

		const recordEvidenceOn =
			(issue: Ref, env: Readonly<Record<string, string>>) =>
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
						...(Object.keys(env).length > 0 ? { env } : {}),
						argv: [input.command],
						json: false,
					});
					return code === 0 ? { ok: true, value: "Evidence recorded (exit 0)" } : { ok: false, error: `Command exited with code ${code}` };
				} catch (error) {
					return { ok: false, error: message(error) };
				}
			};

		const resolveLaunchForBody = async (body: string | undefined, targetKey: string): Promise<AgendaLaunch> => {
			if (body === undefined || body === "") return rootEffectiveLaunch;
			const parsed = parseIssueConductorMeta(body);
			if (!parsed.ok) {
				await emit("meta_error", parsed.error, targetKey);
				return rootEffectiveLaunch;
			}
			return expandLaunchPaths(mergeAgendaLaunch(applyMetaToLaunch(rootEffectiveLaunch, parsed.value), cliLaunch));
		};

		const buildLaunchRequest = async (
			g: TallyGraph,
			targetKey: string,
			role: SeatRole,
			revision: number,
			reason: string,
		): Promise<Result<SeatLaunchRequest, string>> => {
			const s = state;
			if (role === "ci_fix" || role === "acceptance") {
				const transit = s.transit;
				if (targetKey !== transit.key) return { ok: false, error: `Unknown transit target ${targetKey}` };
				const targetBody = role === "acceptance" ? g.integrationNode?.body : undefined;
				const seatLaunch = await resolveLaunchForBody(targetBody, targetKey);
				const seatPolicy = policyWithLaunch(basePolicy, seatLaunch);
				const harness = harnessForRole(seatPolicy, role);
				const template = await loadPromptTemplate(role, seatPolicy.routing.promptsDir);
				const context = transit.lastError === null ? reason : `${reason}\n\n上一轮：${transit.lastError}`;
				const rootUrl = `https://github.com/${repoKey(g.root.repo)}/issues/${g.root.number}`;

				if (role === "ci_fix") {
					const failing = transit.stage;
					if (failing.kind !== "fixing_ci") return { ok: false, error: `Transit stage ${failing.kind} has no CI failure to fix` };
					const failingRepo =
						failing.prs.map((k) => parseRef(k)?.repo ?? null).find((r): r is Repo => r !== null) ?? g.repos[0] ?? g.root.repo;
					const transitPrs = failing.prs.join(", ");
					return {
						ok: true,
						value: {
							agendaId,
							targetKey,
							role,
							revision,
							harness,
							worktreeSpec: { kind: "base_readonly", repo: failingRepo, targetBase: g.transitBranch },
							companionSpecs: companionSpecsFor(g.repos, failingRepo, g.transitBranch),
							workspace: seatLaunch.workspace,
							repos: seatLaunch.repos,
							env: seatLaunch.env,
							brief: (worktree, companions) =>
								renderTemplate(template, {
									rootKey: g.rootKey,
									rootUrl,
									transitBranch: g.transitBranch,
									transitPrs,
									head: failing.head,
									failedChecks: failing.failedChecks.join(", "),
									cycle: String(failing.cycle),
									context: `${context}${formatCompanions(companions)}`,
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
									workspace: seatLaunch.workspace,
									stage: state.transit.stage,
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
				const primaryRepo = recordIssue.codeRepo;
				return {
					ok: true,
					value: {
						agendaId,
						targetKey,
						role,
						revision,
						harness,
						worktreeSpec: { kind: "base_readonly", repo: primaryRepo, targetBase: g.transitBranch },
						companionSpecs: companionSpecsFor(g.repos, primaryRepo, g.transitBranch),
						workspace: seatLaunch.workspace,
						repos: seatLaunch.repos,
						env: seatLaunch.env,
						brief: (worktree, companions) =>
							renderTemplate(template, {
								rootKey: g.rootKey,
								targetKey: collecting.target,
								recordIssueKey: recordIssue.key,
								transitBranch: g.transitBranch,
								items,
								context: `${context}${formatCompanions(companions)}`,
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
								workspace: seatLaunch.workspace,
								stage: state.transit.stage,
							}),
						onVerdict: refuse("Acceptance seat cannot submit review verdicts"),
						onRecordEvidence: recordEvidenceOn(recordIssue.ref, seatLaunch.env),
					},
				};
			}

			const spec = g.nodes.find((n) => n.key === targetKey);
			if (spec === undefined) return { ok: false, error: `Unknown target ${targetKey}` };
			const item = s.items[targetKey];
			if (item === undefined) return { ok: false, error: `Unknown item ${targetKey}` };
			const seatLaunch = await resolveLaunchForBody(spec.body, targetKey);
			const seatPolicy = policyWithLaunch(basePolicy, seatLaunch);
			const harness = harnessForRole(seatPolicy, role);
			const template = await loadPromptTemplate(role, seatPolicy.routing.promptsDir);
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
						workspace: seatLaunch.workspace,
						repos: seatLaunch.repos,
						env: seatLaunch.env,
						brief: (worktree) => renderTemplate(template, { issueKey: spec.key, prKey, prUrl, reviewMode: mode, context, worktree }),
						seatContext: async () =>
							JSON.stringify({
								role,
								targetKey,
								prKey,
								prUrl,
								mode,
								workspace: seatLaunch.workspace,
								stage: state.items[targetKey]?.stage,
								spec,
							}),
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
					workspace: seatLaunch.workspace,
					repos: seatLaunch.repos,
					env: seatLaunch.env,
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
							workspace: seatLaunch.workspace,
							stage: state.items[targetKey]?.stage,
							spec,
						}),
					onVerdict: refuse("Deliver seat cannot submit review verdicts"),
					onRecordEvidence: refuse("Deliver seat does not record evidence; evidence is collected on the transit branch"),
				},
			};
		};

		const runAction = async (
			effect: Exclude<ConductorEffect, { readonly kind: "launch_seat" }>,
			activePolicy: ConductorPolicy,
		): Promise<EffectResult> => {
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
								pollSeconds: activePolicy.ciPollSeconds,
								timeoutSeconds: activePolicy.landTimeoutSeconds,
							}),
						),
					);
				case "open_transit_prs": {
					const opened = await contract.openTreePrs(effect.rootRef, effect.repos);
					await emit("transit_prs_opened", opened.map((o) => o.url).join(", "), effect.targetKey);
					return done(null);
				}
				case "sync_transit_prs": {
					const synced = await contract.syncTreePrCloses(effect.rootRef, effect.prs);
					if (synced.length > 0) {
						await emit(
							"transit_prs_synced",
							synced.map((s) => `${refKey(s.pr)} (+${s.added.map(refKey).join(", ")})`).join("；"),
							effect.targetKey,
						);
					}
					return done(null);
				}
				case "begin_queue_transaction": {
					await contract.beginTransitTransaction(effect.prs);
					await emit("transit_transaction_begun", effect.prs.map(refKey).join(", "), effect.targetKey);
					return done(null);
				}
				case "release_queue_transaction": {
					await contract.releaseTransitTransaction(effect.prs);
					await emit("transit_locks_released", effect.prs.map(refKey).join(", "), effect.targetKey);
					return done(null);
				}
				case "land_transit": {
					const outcome = await contract.landTree(effect.rootRef, {
						pollSeconds: activePolicy.ciPollSeconds,
						timeoutSeconds: activePolicy.landTimeoutSeconds,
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

		const dispatch = async (g: TallyGraph, effect: ConductorEffect, activePolicy: ConductorPolicy): Promise<void> => {
			if (stopMode !== "none") return;
			inflight.set(effect.targetKey, effect.kind);
			if (effect.kind !== "launch_seat") {
				await emit(`${effect.kind}_started`, effect.mark, effect.targetKey);
				const result = await runAction(effect, activePolicy).catch(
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
			if (stopMode === "none") {
				state = {
					...state,
					activeSeats: Object.fromEntries(seats),
					updatedAt: now(),
				};
				await persist(state);
			}
			const h = launched.value.harness;
			await emit("seat_launched", `${effect.role} via ${h.kind === "omp" ? `omp:${h.profile}` : `oar:${h.runtime}`}`, effect.targetKey, {
				seatId: launched.value.seatId,
				pid: launched.value.pid,
				worktree: launched.value.worktree,
			});
		};

		const releaseHeldTransitLocks = async (s: AgendaState, g: TallyGraph): Promise<void> => {
			if (s.transit.stage.kind === "waiting_items" || s.transit.stage.kind === "done") return;
			try {
				const heldPrs = await contract.openHeldTransitPrs(g);
				if (heldPrs.length === 0) return;
				await contract.releaseTransitTransaction(heldPrs);
				await emit("transit_locks_released", heldPrs.map(refKey).join(", "), s.transit.key);
			} catch (error) {
				await emit("transit_locks_release_failed", message(error), s.transit.key);
			}
		};

		const handleStopOrPause = async (): Promise<Result<DaemonResult, string>> => {
			const isPause = stopMode === "pause";
			await options.seatHost.cancelAll(isPause ? "" : "daemon received stop signal");
			for (const result of results.splice(0)) state = applyResult(state, result, now());
			state = isPause ? pauseAgenda(state, now()) : { ...state, status: "stopped", activeSeats: {}, updatedAt: now() };
			await persist(state);
			await emit(isPause ? "daemon_paused" : "daemon_stopped", isPause ? "received pause signal" : "received signal");
			return { ok: true, value: { state, exitCode: 0 } };
		};

		for (;;) {
			wakeup = Promise.withResolvers<void>();
			if (stopMode !== "none") return await handleStopOrPause();
			try {
				graph = await contract.loadGraph(options.rootRef);
			} catch (error) {
				await emit("graph_error", message(error));
			}
			if (stopMode !== "none") return await handleStopOrPause();

			if (graph !== null) {
				if (graph.rootBody !== undefined) {
					const parsedRootMeta = parseIssueConductorMeta(graph.rootBody);
					if (!parsedRootMeta.ok) {
						if (lastMetaError !== parsedRootMeta.error) {
							lastMetaError = parsedRootMeta.error;
							await emit("meta_error", parsedRootMeta.error, graph.rootKey);
						}
					} else {
						lastMetaError = null;
						rootEffectiveLaunch = expandLaunchPaths(
							mergeAgendaLaunch(applyMetaToLaunch(persistedBaseLaunch, parsedRootMeta.value), cliLaunch),
						);
					}
				}
				const activePolicy = policyWithLaunch(basePolicy, rootEffectiveLaunch);
				let s: AgendaState = syncGraph({ ...state, launch: rootEffectiveLaunch }, graph, now());
				for (const result of results.splice(0)) s = applyResult(s, result, now());
				const assessed = await assess(s, graph, activePolicy);
				s = assessed.next;
				s = { ...s, activeSeats: Object.fromEntries(seats), updatedAt: now() };
				const status = deriveAgendaStatus(s, graph, activePolicy, inflight);
				const unsettled = assessed.unreadable > 0 || results.length > 0;
				s = { ...s, status: status === "blocked" && unsettled && s.graphErrors.length === 0 ? "running" : status };
				if (s.status === "running" && !unsettled && !options.once) {
					const stall = detectWaitStall(s, graph, activePolicy, inflight, now());
					if (stall !== null) {
						s = escalateWaitStall(s, stall, now());
						state = s;
						await emit("wait_stalled", stall.reason, stall.targetKey, {
							stage: stall.stage,
							prs: stall.prs,
							reasons: stall.reasons,
							stalledSeconds: stall.stalledSeconds,
							thresholdSeconds: stall.thresholdSeconds,
							lastProgressAt: stall.lastProgressAt,
						});
						await releaseHeldTransitLocks(s, graph);
						await persist(s);
						await emit("daemon_blocked", `agenda ${rootKey} blocked after wait stall (${stall.stage})`);
						return { ok: true, value: { state: s, exitCode: 1 } };
					}
				}
				state = s;
				if (stopMode !== "none") return await handleStopOrPause();
				if (s.status === "completed") {
					completed = true;
					await emit("daemon_completed", `agenda ${rootKey} completed`);
					return { ok: true, value: { state: s, exitCode: 0 } };
				}
				if (s.graphErrors.length > 0) await emit("graph_invalid", s.graphErrors.join("；"));
				if (s.status === "blocked") {
					if (!options.once) await releaseHeldTransitLocks(s, graph);
					await persist(s);
					await emit("daemon_blocked", `agenda ${rootKey} blocked with no runnable work`);
					return { ok: true, value: { state: s, exitCode: 1 } };
				}
				await persist(s);
				if (options.once) return { ok: true, value: { state: s, exitCode: 0 } };
				const stale = new Set(results.map((r) => r.targetKey));
				for (const effect of planEffects(s, graph, activePolicy, inflight)) {
					if (!stale.has(effect.targetKey)) void dispatch(graph, effect, activePolicy);
				}
			}
			if (results.length === 0 && stopMode === "none") {
				const activePolicy = policyWithLaunch(basePolicy, rootEffectiveLaunch);
				await Promise.race([wakeup.promise, Bun.sleep(activePolicy.recomputeIntervalSeconds * 1000)]);
			}
		}
	} finally {
		process.off("SIGUSR1", onPauseSignal);
		process.off("SIGINT", onStopSignal);
		process.off("SIGTERM", onStopSignal);
		await saveChain.catch(() => {});
		await options.seatHost.dispose().catch(() => {});
		if (completed) {
			await purgeAgenda(options.dataDir, agendaId).catch(() => {});
		}
		await lock.value.release().catch(() => {});
	}
}
