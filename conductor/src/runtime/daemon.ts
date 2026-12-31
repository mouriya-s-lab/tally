import { randomUUID } from "node:crypto";
import { watch } from "node:fs";
import { join } from "node:path";
import {
	type Claim,
	codeRepo,
	conductorHolder,
	createTickCache,
	describeClaim,
	hasBugLabel,
	hasGhcLabel,
	type IssueData,
	isRootText,
	type LandOutcome,
	type MaterializedIssueContext,
	type MaterializeIssueSlice,
	MERGE_QUEUE_LABELS,
	parseIssue,
	parseRef,
	parseRoot,
	type Ref,
	type ReplayOptions,
	type Repo,
	refKey,
	repoKey,
	sameHolder,
	sameRef,
	sameRepo,
	type TallyGraph,
	type TallyNodeSpec,
	type TickCache,
	type TransitAssessment,
	type TreeLandOutcome,
	treeBranch,
} from "../../../skills/gh-contract/src/contract/index.ts";
import { continuableConversation, harnessForRole, slugifyBranch } from "../domain/dsl.ts";
import { applyMetaToLaunch, type IssueConductorMeta, mergeAgendaLaunch, parseIssueConductorMeta } from "../domain/issue-meta.ts";
import {
	acceptanceCircuitBreakReason,
	applyDirection,
	applyResult,
	applyUnpublishedFolders,
	blockTarget,
	continuesIn,
	deriveAgendaStatus,
	detectWaitStall,
	escalateWaitStall,
	graphKey,
	initPendingAgenda,
	itemNodes,
	type LeadDirection,
	lastProgressAt,
	markItemConflict,
	markUnpublished,
	newItem,
	openProblems,
	orderKey,
	pauseAgenda,
	planEffects,
	reconcileItem,
	reconcileTransit,
	recordDynamicFinding,
	recordUpstreamFiled,
	resumeWaitTimestamps,
	seatConversation,
	stopAgenda,
	syncGraph,
	unsettledItems,
	withActiveSeats,
} from "../domain/machine.ts";
import {
	applyHolds,
	applyOrder,
	askForOrder,
	awaitsArrangement,
	childPrerequisites,
	cyclesThrough,
	declareWaits,
	displacedTargets,
	dropNeedlessArrangement,
	externalWaits,
	isAttended,
	isSettled,
	isSubmitted,
	type OrderChange,
	openPrerequisites,
	parkedOn,
	recordWaits,
	refreshOrder,
	resolveRoots,
	sameKey,
	takeQueuedWaits,
	treesBehind,
	waitingIssue,
	waitsOf,
	withoutPairs,
} from "../domain/order.ts";
import { loadPromptTemplate, renderTemplate } from "../domain/prompts.ts";
import { describeTakeover, leadTakesOver, planTakeover, type TakeoverStep } from "../domain/takeover.ts";
import {
	type ActiveSeat,
	type AgendaLaunch,
	type AgendaState,
	type ClaimWait,
	type ConductorEffect,
	type ConductorPolicy,
	type EffectResult,
	EMPTY_LAUNCH,
	type ItemRecord,
	type KnownWait,
	type Millis,
	type PlannedWait,
	type QueuedChange,
	type Result,
	type SeatRole,
	type WaitPair,
} from "../domain/types.ts";
import { harnessOf } from "../harness/index.ts";
import { describeBlocked, describeUnpublished, type FolderReport } from "../ports/kept-seats.ts";
import type {
	EvidenceInput,
	SeatHost,
	SeatLaunchRequest,
	SeatLaunchResult,
	SeatOutcome,
	WaitUpstreamCallbackResult,
} from "../ports/seat-host.ts";
import { type DirectInput, type OrderInput, seatToolDefinitions } from "../ports/seat-tools.ts";
import type { TallyContractPort } from "../ports/tally-contract.ts";
import { type BranchCheckout, type PreparedWorktree, repoLower, type WorktreeManager, type WorktreeSpec } from "../ports/worktrees.ts";
import { applyWorkspaceConfigToLaunch, expandPath, loadWorkspaceConductorConfig, type WorkspaceConductorConfig } from "./config.ts";
import { type AgendaHistoryOutcome, recordAgendaHistory } from "./history.ts";
import {
	describeNotices,
	describeWaits,
	type IssueReading,
	type OrderSight,
	reportWaits,
	sightOrder,
	type WaitReport,
} from "./order-view.ts";
import {
	clearQueuedOrder,
	enqueuePoolEntry,
	loadPoolSnapshot,
	loadPoolState,
	notifyLauncherPoolTick,
	type PoolEntry,
	type PoolSnapshot,
	queueOrderChanges,
	withChanges,
} from "./pool.ts";
import { appendSharedNote, describeSharedNotes, publishSharedNotes, readSharedNotes, visibleNotes } from "./shared-notes.ts";
import {
	type AgendaEvent,
	acquireAgendaLock,
	agendaDir,
	agendaIdForRef,
	agendaLockHolder,
	appendAgendaEvent,
	daemonLogPath,
	eventsFilePath,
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
	readonly worktrees?: WorktreeManager;
	readonly launch?: AgendaLaunch;
	readonly configLaunch?: AgendaLaunch;
	readonly launcherLinkPort?: number | null;
	readonly once?: boolean;
	readonly now?: () => Millis;
	readonly rateLimitBaseBackoffMs?: number;
	readonly rateLimitMaxBackoffMs?: number;
	readonly rateLimitRemaining?: () => number | null;
	readonly lowRateLimitThreshold?: number;
	readonly queueAcquisitionPollScheduleMs?: readonly number[];
	readonly log?: (line: string) => void;
	readonly onEvent?: (event: AgendaEvent) => void;
};

export type DaemonResult = {
	readonly state: AgendaState;
	readonly exitCode: number;
};

const DEFAULT_RATE_LIMIT_BASE_MS = 120_000;
const DEFAULT_RATE_LIMIT_MAX_MS = 900_000;
const DEFAULT_LOW_RATE_LIMIT_THRESHOLD = 400;
const DEFAULT_QUEUE_ACQUISITION_POLL_MS: readonly number[] = [2_000, 4_000, 8_000, 15_000];
const MAX_PARENT_CHAIN_DEPTH = 16;
const LEAD_STUCK_ROUNDS = 3;
const LEADING_PR_REF_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+)\b/;
const MERGEABLE_UNSETTLED_REASON_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+):\s*mergeable\s*=\s*([A-Z_]+)/;
const PENDING_CHECK_REASON_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+)(?::\s*|\s+)(.+?)：pending(?:\b|（|$)/;
const DEPENDS_ON_LINE_RE = /^\s*(?:[-*]\s*)?Depends on\s*[：:]\s*(.*)$/i;
const INLINE_REF_RE = /(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+/g;

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function isGitHubRateLimitError(error: unknown): boolean {
	return /rate\s*limit|rate_limited|API rate limit exceeded|secondary rate limit|HTTP 429|429 Too Many Requests|abuse detection|submitted too quickly|x-ratelimit-remaining:\s*0\b|\bremaining[=:]\s*0\b/i.test(
		message(error),
	);
}

export type RateLimitHint = {
	readonly retryAfterMs: number | null;
	readonly remaining: number | null;
};

export function parseRateLimitHint(error: unknown, nowMs: Millis): RateLimitHint {
	const text = message(error);
	let retryAfterMs: number | null = null;
	const retryAfterMatch = /retry-after\s*[:=]\s*(\d+)/i.exec(text);
	if (retryAfterMatch?.[1] !== undefined) {
		const seconds = Number(retryAfterMatch[1]);
		if (Number.isFinite(seconds) && seconds > 0) retryAfterMs = seconds * 1000;
	}
	if (retryAfterMs === null) {
		const epochMatch = /(?:x-ratelimit-reset|reset)\s*[:=]\s*(\d{9,11})\b/i.exec(text);
		if (epochMatch?.[1] !== undefined) {
			const resetMs = Number(epochMatch[1]) * 1000;
			if (Number.isFinite(resetMs) && resetMs > nowMs) retryAfterMs = resetMs - nowMs;
		}
	}
	if (retryAfterMs === null) {
		const isoMatch = /resets?\s+at\s+(\d{4}-\d{2}-\d{2}T[0-9:.+-]+Z?)/i.exec(text);
		if (isoMatch?.[1] !== undefined) {
			const resetMs = Date.parse(isoMatch[1]);
			if (Number.isFinite(resetMs) && resetMs > nowMs) retryAfterMs = resetMs - nowMs;
		}
	}
	let remaining: number | null = null;
	const remMatch = /(?:x-ratelimit-remaining|remaining)\s*[:=]\s*(\d+)\b/i.exec(text);
	if (remMatch?.[1] !== undefined) {
		const parsed = Number(remMatch[1]);
		if (Number.isFinite(parsed) && parsed >= 0) remaining = parsed;
	}
	return { retryAfterMs, remaining };
}

function parseLeadingPrRef(text: string): Ref | null {
	const match = LEADING_PR_REF_RE.exec(text);
	return match?.[1] !== undefined ? parseRef(match[1]) : null;
}

export type WaitingCiReasonClassification = {
	readonly mergeablePrs: readonly { readonly pr: Ref; readonly expected: string }[];
	readonly ciPrs: readonly Ref[];
	readonly pendingByPr: ReadonlyMap<string, ReadonlySet<string>>;
	readonly hasUnrecognized: boolean;
};

export function classifyWaitingCiReasons(reasons: readonly string[]): WaitingCiReasonClassification {
	if (reasons.length === 0) {
		return { mergeablePrs: [], ciPrs: [], pendingByPr: new Map(), hasUnrecognized: true };
	}
	const mergeablePrs: { readonly pr: Ref; readonly expected: string }[] = [];
	const seenMergeable = new Set<string>();
	const ciPrs: Ref[] = [];
	const seenCi = new Set<string>();
	const pendingByPr = new Map<string, Set<string>>();
	let hasUnrecognized = false;
	for (const reason of reasons) {
		const mergeableMatch = MERGEABLE_UNSETTLED_REASON_RE.exec(reason);
		if (mergeableMatch?.[1] !== undefined && mergeableMatch[2] !== undefined) {
			const parsed = parseRef(mergeableMatch[1]);
			if (parsed === null) {
				hasUnrecognized = true;
				continue;
			}
			const lower = refKey(parsed).toLowerCase();
			if (!seenMergeable.has(lower)) {
				seenMergeable.add(lower);
				mergeablePrs.push({ pr: parsed, expected: mergeableMatch[2] });
			}
			continue;
		}
		const pendingMatch = PENDING_CHECK_REASON_RE.exec(reason);
		if (pendingMatch?.[1] !== undefined && pendingMatch[2] !== undefined) {
			const parsed = parseRef(pendingMatch[1]);
			if (parsed === null) {
				hasUnrecognized = true;
				continue;
			}
			const lower = refKey(parsed).toLowerCase();
			if (!seenCi.has(lower)) {
				seenCi.add(lower);
				ciPrs.push(parsed);
			}
			const names = pendingByPr.get(lower) ?? new Set<string>();
			names.add(pendingMatch[2]);
			pendingByPr.set(lower, names);
			continue;
		}
		hasUnrecognized = true;
	}
	return { mergeablePrs, ciPrs, pendingByPr, hasUnrecognized };
}

function extractIssueDependsOnKeys(issue: IssueData): readonly string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const selfLower = refKey(issue.ref).toLowerCase();
	const addRef = (r: Ref): void => {
		const key = refKey(r);
		const lower = key.toLowerCase();
		if (lower === selfLower || seen.has(lower)) return;
		seen.add(lower);
		out.push(key);
	};
	const structured = isRootText(issue.body)
		? (parseRoot(issue.body, issue.ref.repo).value?.deps.dependsOn ?? [])
		: (parseIssue(issue.body, { repo: issue.ref.repo, hasParent: issue.parent !== null }).value?.deps.dependsOn ?? []);
	for (const r of structured) addRef(r);
	for (const line of issue.body.split(/\r?\n/)) {
		const match = DEPENDS_ON_LINE_RE.exec(line);
		if (match?.[1] === undefined) continue;
		for (const tokenMatch of match[1].matchAll(INLINE_REF_RE)) {
			const parsed = parseRef(tokenMatch[0], issue.ref.repo);
			if (parsed !== null) addRef(parsed);
		}
	}
	return out;
}

function upstreamDependencies({ issue, requestedIssue }: ResolvedUpstreamIssue): readonly string[] {
	const own = requestedIssue === undefined || requestedIssue === issue ? [] : extractIssueDependsOnKeys(requestedIssue);
	return mergeWaitingKeys(extractIssueDependsOnKeys(issue), own);
}

export type ResolvedUpstreamIssue = {
	readonly requestedKey: string;
	readonly requestedIssue?: IssueData;
	readonly resolvedRef: Ref;
	readonly resolvedKey: string;
	readonly issue: IssueData;
	readonly resolvedToRoot: string | null;
};

export async function resolveUpstreamIssueToRoot(
	depRef: Ref,
	currentGraph: TallyGraph,
	inTreeLower: ReadonlySet<string>,
	getIssue: (ref: Ref) => Promise<IssueData>,
): Promise<Result<ResolvedUpstreamIssue, string>> {
	const requestedKey = refKey(depRef);
	let initial: IssueData;
	try {
		initial = await getIssue(depRef);
	} catch (error) {
		return { ok: false, error: `Failed to verify upstream issue ${requestedKey}: ${message(error)}` };
	}
	if (initial.parent !== null && sameRef(initial.parent, currentGraph.root)) {
		return {
			ok: false,
			error: `Issue ${requestedKey} belongs to the current tree; use tally_file_issue or wait for in-tree items instead`,
		};
	}
	if (initial.state !== "OPEN") {
		return {
			ok: false,
			error: `Issue ${requestedKey} is already CLOSED on GitHub; pull/redeploy latest default branch and continue`,
		};
	}
	if (initial.parent === null) {
		return {
			ok: true,
			value: {
				requestedKey,
				requestedIssue: initial,
				resolvedRef: depRef,
				resolvedKey: requestedKey,
				issue: initial,
				resolvedToRoot: null,
			},
		};
	}
	const visited = new Set<string>([requestedKey.toLowerCase()]);
	let cur = initial;
	for (let depth = 0; depth < MAX_PARENT_CHAIN_DEPTH && cur.parent !== null; depth += 1) {
		const parentRef = cur.parent;
		const parentKey = refKey(parentRef);
		const parentLower = parentKey.toLowerCase();
		if (sameRef(parentRef, currentGraph.root) || inTreeLower.has(parentLower)) {
			return {
				ok: false,
				error: `Issue ${requestedKey} belongs to the current tree; use tally_file_issue or wait for in-tree items instead`,
			};
		}
		if (visited.has(parentLower)) {
			return {
				ok: false,
				error: `Upstream issue ${requestedKey} has a cyclic parent chain at ${parentKey}`,
			};
		}
		visited.add(parentLower);
		try {
			cur = await getIssue(parentRef);
		} catch (error) {
			return {
				ok: false,
				error: `Failed to resolve parent ${parentKey} for upstream issue ${requestedKey}: ${message(error)}`,
			};
		}
	}
	if (cur.parent !== null) {
		return {
			ok: false,
			error: `Upstream issue ${requestedKey} parent chain exceeded max depth ${MAX_PARENT_CHAIN_DEPTH}`,
		};
	}
	const rootOwnerKey = refKey(cur.ref);
	if (cur.state !== "OPEN") {
		return {
			ok: false,
			error: `Upstream issue ${requestedKey} is OPEN but its root owner ${rootOwnerKey} is already CLOSED; refusing to wait on stale child issue`,
		};
	}
	return {
		ok: true,
		value: {
			requestedKey,
			requestedIssue: initial,
			resolvedRef: cur.ref,
			resolvedKey: rootOwnerKey,
			issue: cur,
			resolvedToRoot: rootOwnerKey,
		},
	};
}

export function formatWaitUpstreamResponse(resolved: readonly ResolvedUpstreamIssue[]): string {
	const issues: string[] = [];
	const seen = new Set<string>();
	const resolvedMap: Record<string, string> = {};
	for (const item of resolved) {
		const lower = item.resolvedKey.toLowerCase();
		if (!seen.has(lower)) {
			seen.add(lower);
			issues.push(item.resolvedKey);
		}
		if (item.resolvedToRoot !== null) {
			resolvedMap[item.requestedKey] = item.resolvedToRoot;
		}
	}
	const resolvedKeys = Object.keys(resolvedMap);
	const singleRoot = resolvedKeys.length === 1 ? resolvedMap[resolvedKeys[0]!] : null;
	return JSON.stringify({
		ok: true,
		accepted: "wait_upstream",
		issues,
		...(singleRoot !== null ? { resolvedToRoot: singleRoot } : resolvedKeys.length > 1 ? { resolvedToRoot: resolvedMap } : {}),
	});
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
	return {
		...policy,
		...(launch.autoReplayEvidence !== undefined ? { autoReplayEvidence: launch.autoReplayEvidence } : {}),
		routing,
	};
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
			if (outcome.handoff.kind === "wait_upstream") {
				return {
					kind: "waiting_external_deps",
					waitingOn: outcome.handoff.issues.map(refKey),
					reason: outcome.handoff.reason,
				};
			}
			if (outcome.handoff.kind === "request_environment") {
				return { kind: "environment_rejected", reason: outcome.handoff.reason };
			}
			return {
				kind: "handed_off",
				submittedPr: outcome.handoff.kind === "submit" ? outcome.handoff.prRef : null,
			};
		case "escalated":
			return { kind: "escalated", reason: outcome.reason };
		case "unpublished":
			return { kind: "unpublished", reason: outcome.reason };
		case "displaced":
			return { kind: "displaced", unpublished: outcome.unpublished };
		case "aborted":
			return { kind: "aborted", reason: outcome.reason };
	}
}

function evidencePrOf(graph: TallyGraph, { stage }: AgendaState["transit"]): Ref | null {
	if (graph.isTree || (stage.kind !== "preparing_environment" && stage.kind !== "collecting_evidence")) return null;
	return parseRef(stage.target);
}

const LEASE_CHECK_INTERVAL_MS = 10 * 60 * 1000;

const LOCKED_WORK: ReadonlySet<AgendaState["transit"]["stage"]["kind"]> = new Set([
	"preparing_environment",
	"replaying_evidence",
	"collecting_evidence",
	"publishing_evidence",
	"reviewing_evidence",
]);

const DISPLACED_REASON = "前面插入了未完成的前置，前置完成后在原会话继续";

function inTreeKeySet(g: TallyGraph): ReadonlySet<string> {
	const keys = new Set<string>([g.rootKey]);
	for (const n of g.nodes) keys.add(n.key);
	if (g.integrationNode !== null) keys.add(g.integrationNode.key);
	return keys;
}

function mergeWaitingKeys(a: readonly string[], b: readonly string[]): readonly string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const key of [...a, ...b]) {
		if (key === "" || seen.has(key)) continue;
		seen.add(key);
		out.push(key);
	}
	return out;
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
		case "waiting_external_deps":
		case "landing":
		case "blocked":
			return null;
	}
}

function unreadableGraph(root: Ref): TallyGraph {
	return {
		root,
		rootKey: refKey(root),
		rootTitle: "",
		rootState: "OPEN",
		isTree: false,
		transitBranch: treeBranch(root),
		repos: [],
		plannedRepos: [],
		nodes: [],
		integrationNode: null,
		lintErrors: [],
	};
}

function describeTree(state: AgendaState): string {
	const describe = (key: string, stage: string, pr: string | null, error: string | null): string =>
		`- ${key} [${stage}]${pr === null ? "" : ` ${pr}`}${error === null ? "" : `：${error}`}`;
	return [
		...Object.values(state.items).map((i) => describe(i.key, i.stage.kind, i.prUrl, i.lastError)),
		describe(state.transit.key, state.transit.stage.kind, null, state.transit.lastError),
	].join("\n");
}

function describeProblems(state: AgendaState): string {
	const problems = openProblems(state);
	return problems.length === 0 ? "none" : problems.map((p) => `- \`${p.targetKey}\`：${p.reason}`).join("\n");
}

function describeDecisions(state: AgendaState): string {
	const { decisions, lastError } = state.lead;
	const lines = decisions.map(
		(d) => `- ${new Date(d.at).toISOString()} \`${d.targetKey}\`\n  - 问题：${d.problem}\n  - 指示：${d.instruction}`,
	);
	if (lastError !== null) lines.push(`- 上一轮主席位没有正常结束：${lastError}`);
	return lines.length === 0 ? "none" : lines.join("\n");
}

function withGuidance(context: string, guidance: string | undefined): string {
	return guidance === undefined ? context : `${context}\n\n主席位对本目标的指示：${guidance}`;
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

function issueSlug(ref: Ref): string {
	return `${ref.repo.owner}-${ref.repo.name}-${ref.number}`.replace(/[^A-Za-z0-9._-]+/g, "-");
}

function parentIssuesFor(g: TallyGraph, spec: TallyNodeSpec): readonly MaterializeIssueSlice[] {
	const out: MaterializeIssueSlice[] = [];
	const seen = new Set<string>([spec.key]);
	let cur = spec.parent;
	for (let depth = 0; depth < 5 && cur !== null; depth += 1) {
		const key = refKey(cur);
		if (seen.has(key)) break;
		seen.add(key);
		const node = g.nodes.find((n) => sameRef(n.ref, cur!));
		if (node !== undefined) {
			out.push({
				ref: node.ref,
				body: node.body ?? "",
				parent: node.parent,
				comments: node.comments ?? [],
			});
			cur = node.parent;
			continue;
		}
		if (sameRef(cur, g.root)) {
			out.push({
				ref: g.root,
				body: g.rootBody ?? "",
				parent: null,
				comments: g.rootComments ?? [],
			});
		}
		break;
	}
	return out;
}

function formatMaterialized(materialized: MaterializedIssueContext | null, warning: string | null): string {
	const items: string[] = [];
	if (materialized !== null) {
		items.push(...materialized.lines);
		for (const w of materialized.warnings) items.push(`WARN ${w}`);
	} else if (warning !== null) {
		items.push(`WARN ${warning}`);
	}
	if (items.length === 0) return "";
	return `\n\nMaterialized local context:\n${items.map((l) => `- ${l}`).join("\n")}`;
}

function materializedSeatFields(materialized: MaterializedIssueContext | null): Readonly<Record<string, unknown>> {
	if (materialized === null) return {};
	return {
		fetchedDir: materialized.dir,
		sceneDir: materialized.scene?.outcome.kind === "extracted" ? materialized.scene.outcome.dir : null,
		attachments: materialized.attachments,
		contractRefs: materialized.contractRefs,
		intent: materialized.intent,
		sessions: materialized.sessions,
	};
}

function seatSpecSummary(spec: TallyNodeSpec): Omit<TallyNodeSpec, "body" | "comments"> {
	return {
		ref: spec.ref,
		key: spec.key,
		title: spec.title,
		state: spec.state,
		kind: spec.kind,
		parent: spec.parent,
		codeRepo: spec.codeRepo,
		targetBase: spec.targetBase,
		dependsOn: spec.dependsOn,
		composed: spec.composed,
		faces: spec.faces,
		hasExternalFace: spec.hasExternalFace,
		bodyRev: spec.bodyRev,
		url: spec.url,
	};
}

function companionSpecsFor(repos: readonly Repo[], primary: Repo, transitBranch: string): readonly WorktreeSpec[] {
	return repos.filter((r) => !sameRepo(r, primary)).map((r) => ({ kind: "base_readonly" as const, repo: r, targetBase: transitBranch }));
}

function insertNodeIntoGraph(g: TallyGraph, newNode: TallyNodeSpec): TallyGraph {
	if (g.nodes.some((n) => n.key === newNode.key)) return g;
	const allowedInTree = g.plannedRepos.some((r) => sameRepo(r, newNode.codeRepo));
	const repos = !allowedInTree || g.repos.some((r) => sameRepo(r, newNode.codeRepo)) ? g.repos : [...g.repos, newNode.codeRepo];
	return {
		...g,
		repos,
		nodes: [...g.nodes, newNode],
		integrationNode: g.integrationNode ?? (newNode.kind === "integration" ? newNode : null),
	};
}

function rootCodeRepoOf(g: TallyGraph): Repo {
	const rootNode = g.nodes.find((n) => n.key === g.rootKey);
	return rootNode?.codeRepo ?? g.plannedRepos[0] ?? g.root.repo;
}

function labelsStillMatchQueueState(queueState: string, labels: readonly string[]): boolean {
	const hasPreparing = labels.includes(MERGE_QUEUE_LABELS.preparing);
	const hasReady = labels.includes(MERGE_QUEUE_LABELS.ready);
	const hasProcessing = labels.includes(MERGE_QUEUE_LABELS.processing);
	const hasActionRequired = labels.includes(MERGE_QUEUE_LABELS.actionRequired);
	if (hasActionRequired) return false;
	if (queueState === "queued_for_turn") return hasPreparing && hasReady && !hasProcessing;
	if (queueState === "ready") return hasReady && !hasProcessing && !hasPreparing;
	return false;
}

function shiftWaitTimestamps(state: AgendaState, deltaMs: number): AgendaState {
	if (deltaMs <= 0) return state;
	const items: Record<string, ItemRecord> = {};
	for (const item of Object.values(state.items)) {
		items[item.key] = item.stage.kind === "waiting_mergeable" ? { ...item, updatedAt: item.updatedAt + deltaMs } : item;
	}
	const transitWaiting = state.transit.stage.kind === "waiting_ci" || state.transit.stage.kind === "waiting_merge_queue";
	return {
		...state,
		items,
		transit: transitWaiting ? { ...state.transit, updatedAt: state.transit.updatedAt + deltaMs } : state.transit,
	};
}

type PendingPrOpen = {
	readonly targetKey: string;
	readonly prRef: Ref;
	readonly prUrl: string;
	readonly prBranch: string;
};

type PendingFiledNode = {
	readonly node: TallyNodeSpec;
	readonly repo: string;
	readonly fromAcceptance: boolean;
};

type DynamicFindingWarning =
	| {
			readonly kind: "dynamic_findings_warning";
			readonly detail: string;
			readonly data: Readonly<Record<string, unknown>>;
	  }
	| {
			readonly kind: "repeated_repo_rework_warning";
			readonly detail: string;
			readonly data: Readonly<Record<string, unknown>>;
	  };

type WaitingQueuePr = {
	readonly pr: Ref;
	readonly mode: "native" | "label";
	readonly state: string;
};

export async function runAgendaDaemon(options: DaemonOptions): Promise<Result<DaemonResult, string>> {
	const now = options.now ?? Date.now;
	const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
	const basePolicy = options.policy;
	const contract = options.contract;
	const rootKey = refKey(options.rootRef);
	const agendaId = agendaIdForRef(options.rootRef);
	const cliLaunch = options.launch ?? EMPTY_LAUNCH;
	const configLaunch = options.configLaunch ?? EMPTY_LAUNCH;
	const rateLimitBaseMs = options.rateLimitBaseBackoffMs ?? DEFAULT_RATE_LIMIT_BASE_MS;
	const rateLimitMaxMs = options.rateLimitMaxBackoffMs ?? DEFAULT_RATE_LIMIT_MAX_MS;
	const lowRateLimitThreshold = options.lowRateLimitThreshold ?? DEFAULT_LOW_RATE_LIMIT_THRESHOLD;
	const queueAcquisitionSchedule = options.queueAcquisitionPollScheduleMs ?? DEFAULT_QUEUE_ACQUISITION_POLL_MS;

	const lock = await acquireAgendaLock(options.dataDir, agendaId, rootKey);
	if (!lock.ok) {
		const holder = lock.error.holder;
		return {
			ok: false,
			error: `Agenda ${rootKey} is already managed by a running daemon${holder === null ? "" : ` (PID ${holder.pid}, log: ${holder.logPath})`}`,
		};
	}

	const claimHolder = conductorHolder(options.dataDir);
	let ownsClaim = false;
	let wakeup = Promise.withResolvers<void>();
	let stopMode: "none" | "pause" | "stop" = "none";
	let completed = false;
	let purging = false;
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
		const save = saveChain.then(async () => {
			if (!purging) await saveAgendaState(options.dataDir, next);
		});
		saveChain = save.catch(() => {});
		return save;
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
		log(`[${entry.at}] ${kind}${target ? ` (${target})` : ""}: ${detail}`);
		saveChain = saveChain.then(async () => {
			if (purging) return;
			await appendAgendaEvent(options.dataDir, agendaId, {
				kind,
				detail,
				...(target ? { target } : {}),
				...(data ? { data } : {}),
			}).catch((error) => log(`[${entry.at}] ${kind} was not written to events.jsonl: ${message(error)}`));
		});
		await saveChain;
	};
	const reportStopFailures = async (failures: readonly string[], target?: string): Promise<void> => {
		for (const failure of failures) await emit("harness_stop_failed", failure, target);
	};

	const results: EffectResult[] = [];
	const pendingPrOpens: PendingPrOpen[] = [];
	const pendingFiledNodes: PendingFiledNode[] = [];
	const pendingDirections: LeadDirection[] = [];
	const pendingOrders: OrderChange[] = [];
	const seenNotices = new Set<string>();
	const announcedProblems = new Map<string, string>();
	const readFailures = new Map<string, number>();
	const unreadableTargets: { readonly targetKey: string; readonly reason: string }[] = [];
	let locksReleasedFor: string | null = null;
	let graphUnverified = false;
	let reloadGraphNextTick = false;
	let leadTimer: { readonly at: Millis; readonly timer: ReturnType<typeof setTimeout> } | null = null;
	let discarded: FolderReport = { unpublished: [], failures: [] };
	let notesFailure: string | null = null;
	const knownPrByTarget = new Map<string, { readonly prRef: Ref; readonly prUrl: string; readonly prBranch: string }>();
	const landConflictDispatchedHead = new Map<string, string>();
	const seatFiledIssue = new Set<string>();
	const pendingUpstreamByTarget = new Map<string, readonly string[]>();
	const filedUpstreamByKey = new Map<string, { readonly issueKey: string; readonly url: string; readonly title: string }>();
	const inflight = new Map<string, ConductorEffect["kind"]>();
	const seats = new Map<string, ActiveSeat>();
	let displacing: ReadonlySet<string> = new Set();
	let landUnderway = false;
	let partlyLanded = false;
	let leasesCheckedAt: Millis = 0;
	let pendingUpstreamFiledCount = 0;
	let circuitBreakEmittedForKey: string | null = null;
	let exitedWaitingExternalDeps = false;
	let terminalHistory: { readonly state: AgendaState; readonly outcome: AgendaHistoryOutcome; readonly reason: string | null } | null =
		null;
	const report = (result: EffectResult): void => {
		results.push(result);
		triggerWake();
	};

	let state: AgendaState;
	let baseConfigLaunch = configLaunch;
	let effectiveCliLaunch = cliLaunch;
	let activeWorkspaceConfig: WorkspaceConductorConfig | null = null;
	let transitAutoReplayOverride: boolean | undefined;
	let rootEffectiveLaunch = expandLaunchPaths(mergeAgendaLaunch(configLaunch, cliLaunch));
	let graph: TallyGraph | null = null;
	let lastMetaError: string | null = null;

	let needInitialSync = true;
	let needGraphReload = false;
	const dirtyItems = new Set<string>();
	let dirtyTransit = false;
	const readings = new Map<string, IssueReading>();
	const upstreams = new Map<string, { readonly root: string; readonly dependsOn: readonly string[] }>();
	let waitingQueuePrs: readonly WaitingQueuePr[] = [];
	let rateLimitStreak = 0;
	let rateLimitedSince: Millis | null = null;
	let rateLimitUntilMs = 0;
	let pendingRateLimitedActionTarget: string | null = null;
	let lowRateLimitWarned = false;
	let lastWaitingCiKey: string | null = null;
	let unchangedWaitingCiPolls = 0;
	let queueAcquisitionStep: number | null = null;
	let wokeFromExternalTimer = false;
	let lastTickUnreadable = 0;

	const currentRateLimitRemaining = (): number | null => {
		const reader = options.rateLimitRemaining ?? contract.rateLimitRemaining;
		if (reader === undefined) return null;
		try {
			const val = reader();
			return typeof val === "number" && Number.isFinite(val) && val >= 0 ? val : null;
		} catch {
			return null;
		}
	};

	const closedKeys = (): ReadonlySet<string> =>
		new Set([...readings].filter(([, reading]) => reading.state === "CLOSED").map(([key]) => key));

	const outsideDependencies = (): ReadonlyMap<string, readonly string[]> => {
		const closed = closedKeys();
		const open = (key: string): boolean => !closed.has(key.toLowerCase());
		return new Map([...upstreams.values()].filter(({ root }) => open(root)).map(({ root, dependsOn }) => [root, dependsOn.filter(open)]));
	};

	const sight = (s: AgendaState, snapshot: PoolSnapshot): OrderSight => sightOrder(s, snapshot, closedKeys(), outsideDependencies());

	const withPendingOrders = (): AgendaState => pendingOrders.reduce(applyOrder, state);

	const sightAcrossTrees = async (s: AgendaState, snapshot: PoolSnapshot): Promise<OrderSight> => {
		const seen = sight(s, snapshot);
		const children = childPrerequisites(seen.graph, outsideDependencies());
		for (const on of children) {
			const key = on.toLowerCase();
			const reading = readings.get(key);
			const child = parseRef(on);
			if (child === null || reading?.state === "CLOSED") continue;
			if (reading !== undefined && now() - reading.at < basePolicy.recomputeIntervalSeconds * 1000) continue;
			readings.set(key, { state: await contract.issueState(child), at: now() });
		}
		return children.length === 0 ? seen : sight(s, snapshot);
	};

	const readPrerequisites = async (s: AgendaState, snapshot: PoolSnapshot, mode: "due" | "all", cache?: TickCache): Promise<void> => {
		for (const { on } of externalWaits(s)) {
			const key = on.toLowerCase();
			const reading = readings.get(key);
			const waited = parseRef(on);
			if (waited === null || reading?.state === "CLOSED") continue;
			const pooled = snapshot.entries.some((entry) => entry.rootKey.toLowerCase() === key);
			const recent = reading !== undefined && now() - reading.at < basePolicy.recomputeIntervalSeconds * 1000;
			if (mode === "due" && reading !== undefined && (recent || pooled)) continue;
			const read = cache?.issues.get(refKey(waited))?.state ?? (await contract.issueState(waited));
			readings.set(key, { state: read, at: now() });
		}
	};

	const learnUpstreams = async (s: AgendaState, g: TallyGraph, snapshot: PoolSnapshot): Promise<AgendaState> => {
		const { graph: known } = sight(s, snapshot);
		const inTreeLower = new Set([...inTreeKeySet(g)].map((key) => key.toLowerCase()));
		for (const wait of openPrerequisites(s, closedKeys())) {
			const key = wait.on.toLowerCase();
			const waited = parseRef(wait.on);
			if (waited === null || upstreams.has(key) || isAttended(known, wait.on, wait.on)) continue;
			const resolved = await resolveUpstreamIssueToRoot(waited, g, inTreeLower, contract.getIssue);
			if (resolved.ok) upstreams.set(key, { root: resolved.value.resolvedKey, dependsOn: upstreamDependencies(resolved.value) });
		}
		return resolveRoots(s, (on) => upstreams.get(on.toLowerCase())?.root);
	};

	const queuedOrder = async (): Promise<PoolEntry | null> => {
		const pool = await loadPoolState(options.dataDir, now);
		const own = pool.ok ? pool.value.entries.find((entry) => sameKey(entry.rootKey, rootKey)) : undefined;
		return own === undefined || own.after.length + own.changes.length === 0 ? null : own;
	};

	const takeQueued = async (s: AgendaState): Promise<AgendaState> => {
		const queued = await queuedOrder();
		if (queued === null) return s;
		state = takeQueuedWaits(s, queued.after, queued.changes, now());
		await persist(state);
		await clearQueuedOrder(options.dataDir, rootKey, queued);
		return state;
	};

	const wakeForQueuedOrder = (): void => {
		void queuedOrder().then(
			(queued) => {
				if (queued !== null) triggerWake();
			},
			(error) => log(`pool.json was not read: ${message(error)}`),
		);
	};
	const poolWatcher =
		options.once === true
			? null
			: watch(options.dataDir, (_event, name) => {
					if (name === "pool.json") wakeForQueuedOrder();
				});
	const poolTimer = options.once === true ? undefined : setInterval(wakeForQueuedOrder, basePolicy.recomputeIntervalSeconds * 1000);
	poolWatcher?.on("error", (error) => log(`watching ${options.dataDir} failed: ${message(error)}`));

	const reviewOrder = async (s: AgendaState, g: TallyGraph, cache?: TickCache): Promise<AgendaState> => {
		let next = await takeQueued(s);
		const snapshot: PoolSnapshot =
			externalWaits(next).length > 0 ? await loadPoolSnapshot(options.dataDir) : { entries: [], stateFor: () => null };
		await readPrerequisites(next, snapshot, "due", cache);
		next = await learnUpstreams(next, g, snapshot);
		const known = sight(next, snapshot);
		const seen = known.cycles.length === 0 ? known : await sightAcrossTrees(next, snapshot);
		const before = new Set(next.order.notices.map((notice) => notice.id));
		next = refreshOrder(
			next,
			{ closed: closedKeys(), attended: (wait) => isAttended(seen.graph, wait.on, wait.root), cycles: seen.cycles },
			now(),
		);
		const added = next.order.notices.filter((notice) => !before.has(notice.id));
		if (added.length > 0) {
			const reports = reportWaits(next, seen, closedKeys(), readings, partlyLanded);
			for (const notice of added) {
				await emit("lead_notice", describeNotices(rootKey, [notice], reports), next.lead.key, { id: notice.id, notice: notice.kind });
			}
		}
		return next;
	};

	const declaredWaits = (g: TallyGraph, nodes: readonly TallyNodeSpec[], rootDependsOn: readonly Ref[]): readonly KnownWait[] => {
		const inTree = inTreeKeySet(g);
		const itemKeys = new Set(itemNodes(g).map((node) => node.key));
		const at = now();
		const from = (issue: string, dependsOn: readonly Ref[]): readonly KnownWait[] =>
			dependsOn
				.map(refKey)
				.filter((on) => on !== issue && (itemKeys.has(on) || !inTree.has(on)))
				.map((on) => ({
					issue,
					on,
					root: itemKeys.has(on) ? g.rootKey : (upstreams.get(on.toLowerCase())?.root ?? on),
					source: { kind: "issue" },
					at,
				}));
		return [
			...(nodes.some((node) => node.key === g.rootKey) ? [] : from(g.rootKey, rootDependsOn)),
			...nodes.filter((node) => node.state === "OPEN").flatMap((node) => from(node.key, node.dependsOn)),
		];
	};

	const triggerLauncherPoolTick = async (): Promise<void> => {
		const port = options.launcherLinkPort;
		if (port === undefined || port === null || port <= 0) return;
		await notifyLauncherPoolTick(port, options.dataDir).catch(() => {});
	};

	const armLeadTimer = (retryAt: Millis | null): void => {
		if (leadTimer?.at === retryAt) return;
		if (leadTimer !== null) clearTimeout(leadTimer.timer);
		leadTimer = retryAt === null ? null : { at: retryAt, timer: setTimeout(triggerWake, Math.max(0, retryAt - now())) };
	};

	const registerInPool = async (): Promise<void> => {
		const poolLoaded = await loadPoolState(options.dataDir, now).catch(() => null);
		if (poolLoaded === null || !poolLoaded.ok) return;
		if (poolLoaded.value.entries.some((entry) => sameKey(entry.rootKey, rootKey))) return;
		const registered = await enqueuePoolEntry({
			dataDir: options.dataDir,
			reference: rootKey,
			launch: rootEffectiveLaunch,
			cliLaunch: effectiveCliLaunch,
			now,
		}).catch((error): Result<never, string> => ({ ok: false, error: message(error) }));
		if (!registered.ok) await emit("pool_register_failed", registered.error);
	};

	const recordGitHubError = async (error: unknown, kind: "graph_error" | "assess_error", target?: string): Promise<boolean> => {
		if (isGitHubRateLimitError(error)) {
			const at = now();
			if (rateLimitedSince === null) rateLimitedSince = at;
			rateLimitStreak += 1;
			const hint = parseRateLimitHint(error, at);
			const expBackoffMs = Math.min(rateLimitBaseMs * 2 ** (rateLimitStreak - 1), rateLimitMaxMs);
			const backoffMs =
				hint.retryAfterMs !== null && hint.retryAfterMs > 0
					? Math.min(Math.max(expBackoffMs, hint.retryAfterMs), rateLimitMaxMs)
					: expBackoffMs;
			rateLimitUntilMs = Math.max(rateLimitUntilMs, at + backoffMs);
			await emit("rate_limited", message(error), target, {
				streak: rateLimitStreak,
				backoffSeconds: Math.round(backoffMs / 1000),
				backoffMs,
				...(hint.retryAfterMs !== null ? { retryAfterMs: hint.retryAfterMs } : {}),
			});
			return true;
		}
		await emit(kind, message(error), target);
		const failing = target ?? graphKey(rootKey);
		const failures = (readFailures.get(failing) ?? 0) + 1;
		readFailures.set(failing, failures);
		if (failures === basePolicy.maxRunsWithoutProgress) {
			unreadableTargets.push({ targetKey: failing, reason: `连续 ${failures} 次读取 GitHub 失败：${message(error)}` });
		}
		return false;
	};

	const applyUnreadableTargets = (s: AgendaState): AgendaState => {
		let next = s;
		for (const { targetKey, reason } of unreadableTargets.splice(0)) {
			if (targetKey === graphKey(rootKey)) next = { ...next, graphErrors: [...next.graphErrors, reason] };
			else next = blockTarget(next, targetKey, reason, now());
		}
		return next;
	};

	const applyPendingPrOpens = (s: AgendaState): AgendaState => {
		if (pendingPrOpens.length === 0) return s;
		const items = { ...s.items };
		for (const open of pendingPrOpens.splice(0)) {
			const item = items[open.targetKey];
			if (item === undefined) continue;
			items[open.targetKey] = {
				...item,
				prRef: open.prRef,
				prUrl: open.prUrl,
				prBranch: open.prBranch,
				updatedAt: now(),
			};
		}
		return { ...s, items };
	};

	const applyPendingFiledNodes = (
		s: AgendaState,
		g: TallyGraph,
		activePolicy: ConductorPolicy,
	): { readonly state: AgendaState; readonly graph: TallyGraph; readonly warnings: readonly DynamicFindingWarning[] } => {
		if (pendingFiledNodes.length === 0) return { state: s, graph: g, warnings: [] };
		let nextGraph = g;
		let nextState = s;
		const items = { ...s.items };
		const warnings: DynamicFindingWarning[] = [];
		for (const entry of pendingFiledNodes.splice(0)) {
			nextGraph = insertNodeIntoGraph(nextGraph, entry.node);
			if (entry.node.kind === "integration") continue;
			const recorded = recordDynamicFinding(nextState, entry.repo, entry.fromAcceptance, now());
			nextState = recorded.state;
			const isStandaloneBug = hasBugLabel(nextGraph.rootLabels) && !nextGraph.isTree;
			const findingsThreshold = isStandaloneBug ? 2 : 3;
			if (nextState.transit.dynamicFindings >= findingsThreshold) {
				warnings.push({
					kind: "dynamic_findings_warning",
					detail: `dynamic findings reached ${nextState.transit.dynamicFindings} (threshold ${findingsThreshold} for ${isStandaloneBug ? "standalone bug" : "plan tree"}) via ${entry.node.key}`,
					data: {
						dynamicFindings: nextState.transit.dynamicFindings,
						threshold: findingsThreshold,
						isStandaloneBug,
						repo: entry.repo,
						issueKey: entry.node.key,
					},
				});
			}
			if (recorded.isRepeatedRepoRework) {
				warnings.push({
					kind: "repeated_repo_rework_warning",
					detail: `repeated dynamic findings in ${entry.repo}: count=${recorded.repoCount} via ${entry.node.key}`,
					data: {
						repo: entry.repo,
						repoCount: recorded.repoCount,
						dynamicFindingsByRepo: nextState.transit.dynamicFindingsByRepo,
						issueKey: entry.node.key,
					},
				});
			}
			if (items[entry.node.key] !== undefined) continue;
			const created = newItem(entry.node.key, now());
			items[entry.node.key] = created;
			nextState = recordWaits(nextState, declaredWaits(nextGraph, [entry.node], []));
			const held = applyHolds({ ...nextState, items }, closedKeys(), new Set(inflight.keys()), now()).items[entry.node.key] ?? created;
			items[entry.node.key] =
				held.stage.kind === "pending_deps" && held.stage.waitingOn.length === 0
					? reconcileItem(created, { kind: "needs_implementation", pr: null, reason: "尚未创建对应 PR" }, activePolicy, now())
					: held;
		}
		nextState = { ...nextState, items };
		const unmerged = unsettledItems(nextState);
		if (unmerged.length > 0) {
			nextState = {
				...nextState,
				transit: reconcileTransit(nextState.transit, { kind: "waiting_items", unmerged }, activePolicy, now()),
			};
			waitingQueuePrs = [];
			dirtyTransit = false;
		}
		return { state: nextState, graph: nextGraph, warnings };
	};

	try {
		const leftovers = await options.seatHost.reclaim(agendaId);
		await reportStopFailures(leftovers.failures);
		const loaded = await loadAgendaState(options.dataDir, agendaId);
		const initialPool = await loadPoolState(options.dataDir, now).catch(() => null);
		const initialPoolEntry = initialPool?.ok
			? initialPool.value.entries.find((e) => e.rootKey.toLowerCase() === rootKey.toLowerCase())
			: undefined;
		if (loaded.ok && loaded.value !== null) {
			effectiveCliLaunch = mergeAgendaLaunch(loaded.value.cliLaunch ?? loaded.value.launch, cliLaunch);
		}
		if (baseConfigLaunch.workspace === null && initialPoolEntry !== undefined && initialPoolEntry.launch.workspace !== null) {
			baseConfigLaunch = { ...baseConfigLaunch, workspace: initialPoolEntry.launch.workspace };
		}
		const initialWorkspace = effectiveCliLaunch.workspace ?? baseConfigLaunch.workspace;
		if (initialWorkspace !== null) {
			const wsLoaded = await loadWorkspaceConductorConfig(initialWorkspace);
			if (wsLoaded.ok) activeWorkspaceConfig = wsLoaded.value;
		}
		rootEffectiveLaunch = expandLaunchPaths(
			mergeAgendaLaunch(applyWorkspaceConfigToLaunch(baseConfigLaunch, activeWorkspaceConfig), effectiveCliLaunch),
		);
		if (loaded.ok && loaded.value !== null) {
			const startedAt = now();
			const baseState = loaded.value.status === "paused" ? resumeWaitTimestamps(loaded.value, startedAt) : loaded.value;
			state = {
				...baseState,
				status: "running",
				pausedAt: null,
				launch: rootEffectiveLaunch,
				cliLaunch: effectiveCliLaunch,
				activeSeats: {},
				updatedAt: startedAt,
			};
		} else {
			if (!loaded.ok) await emit("state_reset", loaded.error);
			state = initPendingAgenda(agendaId, rootKey, now(), rootEffectiveLaunch, effectiveCliLaunch);
		}
		const items = Object.values(state.items);
		const ownsBranch = (item: ItemRecord, { repo, branch }: BranchCheckout): boolean =>
			[item.prBranch, slugifyBranch(item.key)].includes(branch) && (item.prRef === null || repoLower(item.prRef.repo) === repo);
		const unpublished = applyUnpublishedFolders(
			state,
			(items.length === 0 ? [] : leftovers.unpublished).map((kept) => {
				const owner =
					items.find((item) => continuesIn(state, item.key, kept.folder)) ??
					(continuesIn(state, state.transit.key, kept.folder) ? null : items.find((item) => ownsBranch(item, kept)));
				const targetKey = owner?.key ?? state.transit.key;
				return { targetKey, folder: kept.folder, reason: describeBlocked(kept, continuesIn(state, targetKey, kept.folder)) };
			}),
			now(),
		);
		state = unpublished.state;
		await persist(state);
		await emit("daemon_started", `root=${rootKey} pid=${process.pid}`);
		if (!options.once) await registerInPool();
		for (const { targetKey, reason } of unpublished.blocked) await emit("seat_unpublished", reason, targetKey);
		let lastRecordedTransitStage = state.transit.stage.kind;

		const recordEvidenceOn =
			(issue: Ref, baseEnv: Readonly<Record<string, string>>) =>
			async (
				input: EvidenceInput,
				checkouts: readonly string[],
				liveEnv?: Readonly<Record<string, string>>,
			): Promise<Result<string, string>> => {
				const env: Readonly<Record<string, string>> =
					liveEnv !== undefined ? { ...baseEnv, ...liveEnv } : { ...baseEnv, TALLY_AGENDA_ROOT: rootKey };
				try {
					const code = await contract.recordRunEvidence({
						issue,
						results: input.results,
						accept: input.accept,
						face: input.face,
						kind: input.kind,
						step: input.step,
						shows: input.shows,
						operated: input.operated,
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

		const fileIssueFor =
			(seatTargetKey: string, role: SeatRole, defaultRepo: Repo, allowedRepos: readonly Repo[], rootRef: Ref, g: TallyGraph) =>
			async (input: { readonly repo: Repo | null; readonly title: string; readonly body: string }): Promise<Result<string, string>> => {
				const targetRepo = input.repo ?? defaultRepo;
				const currentGraph = graph ?? g;
				const plannedRepos = currentGraph.plannedRepos;
				if (!allowedRepos.some((r) => sameRepo(r, targetRepo))) {
					const inPlanned = plannedRepos.some((r) => sameRepo(r, targetRepo));
					if (!inPlanned) {
						return {
							ok: false,
							error: `Repository ${repoKey(targetRepo)} is outside this task's planned scope (${plannedRepos.map(repoKey).join(", ")}); never attach cross-repo bugs under ${refKey(rootRef)}. Use tally_file_upstream_issue for a newly discovered bug or tally_wait_upstream if an open upstream issue already exists.`,
						};
					}
					return {
						ok: false,
						error: `Repository ${repoKey(targetRepo)} is already in this tree's planned repositories (${plannedRepos.map(repoKey).join(", ")}), but this single-repo seat (${repoKey(defaultRepo)}) cannot file child issues into another repository. Rely on in-tree dependencies or call tally_escalate for cross-unit contract gaps.`,
					};
				}
				const declaredRepo = codeRepo(input.body, targetRepo);
				if (!sameRepo(declaredRepo, targetRepo)) {
					return {
						ok: false,
						error: `Issue body ## 上下文 **Repo** (${repoKey(declaredRepo)}) must match target repository ${repoKey(targetRepo)}; do not target another repository via tally_file_issue.`,
					};
				}
				try {
					const created = await contract.createChildIssue({
						parent: rootRef,
						repo: targetRepo,
						title: input.title,
						body: input.body,
					});
					seatFiledIssue.add(seatTargetKey);
					pendingFiledNodes.push({
						node: created.node,
						repo: repoKey(targetRepo),
						fromAcceptance: role === "env_prep" || role === "acceptance",
					});
					await emit("child_issue_filed", created.node.key, seatTargetKey, {
						url: created.node.url,
						title: created.node.title,
					});
					triggerWake();
					return {
						ok: true,
						value: JSON.stringify({
							issueKey: created.node.key,
							url: created.node.url,
							title: created.node.title,
						}),
					};
				} catch (error) {
					return { ok: false, error: message(error) };
				}
			};

		const UPSTREAM_WAIT_NOTICE = "严禁在 shell 内轮询等待上游单关闭，请立即调用 tally_wait_upstream 挂起。";

		const fileUpstreamIssueFor =
			(seatTargetKey: string, role: SeatRole, seatRepo: Repo, g: TallyGraph) =>
			async (input: { readonly repo: Repo; readonly title: string; readonly body: string }): Promise<Result<string, string>> => {
				const currentGraph = graph ?? g;
				const plannedRepos = currentGraph.plannedRepos;
				if (sameRepo(input.repo, seatRepo)) {
					return {
						ok: false,
						error: `Repository ${repoKey(input.repo)} is the current seat repository; same-repo defects belong on this transit branch via tally_file_issue, not tally_file_upstream_issue.`,
					};
				}
				if (plannedRepos.some((r) => sameRepo(r, input.repo))) {
					const guidance =
						role === "ci_fix" || role === "env_prep" || role === "acceptance" || role === "lead"
							? "file a same-tree finding via tally_file_issue instead of tally_file_upstream_issue"
							: "wait on in-tree sibling dependencies or call tally_escalate for cross-unit contract gaps instead of tally_file_upstream_issue";
					return {
						ok: false,
						error: `Repository ${repoKey(input.repo)} is already in this tree's planned repositories (${plannedRepos.map(repoKey).join(", ")}); ${guidance}.`,
					};
				}
				const declaredRepo = codeRepo(input.body, input.repo);
				if (!sameRepo(declaredRepo, input.repo)) {
					return {
						ok: false,
						error: `Standalone upstream issue body ## 上下文 **Repo** (${repoKey(declaredRepo)}) must match target repository ${repoKey(input.repo)}.`,
					};
				}
				const parsedInputMeta = parseIssueConductorMeta(input.body);
				if (!parsedInputMeta.ok) {
					return { ok: false, error: `Invalid tally-conductor metadata in upstream issue body: ${parsedInputMeta.error}` };
				}
				const targetWs =
					parsedInputMeta.value !== null && parsedInputMeta.value.workspace !== null
						? expandPath(parsedInputMeta.value.workspace)
						: rootEffectiveLaunch.workspace;
				const targetWsLoaded = targetWs !== null ? await loadWorkspaceConductorConfig(targetWs) : { ok: true as const, value: null };
				if (!targetWsLoaded.ok) {
					return { ok: false, error: `Invalid target workspace config for upstream issue: ${targetWsLoaded.error}` };
				}
				const dedupKey = `${repoKey(input.repo).toLowerCase()}\0${input.title.trim()}`;
				const existing = filedUpstreamByKey.get(dedupKey);
				if (existing !== undefined) {
					const prevPending = pendingUpstreamByTarget.get(seatTargetKey) ?? [];
					pendingUpstreamByTarget.set(seatTargetKey, mergeWaitingKeys(prevPending, [existing.issueKey]));
					return {
						ok: true,
						value: JSON.stringify({
							issueKey: existing.issueKey,
							url: existing.url,
							title: existing.title,
							deduplicated: true,
							enqueued: true,
							notice: UPSTREAM_WAIT_NOTICE,
						}),
					};
				}
				const inTreeKeysLower = new Set<string>([
					currentGraph.rootKey.toLowerCase(),
					...currentGraph.nodes.map((n) => n.key.toLowerCase()),
					...(currentGraph.integrationNode !== null ? [currentGraph.integrationNode.key.toLowerCase()] : []),
				]);
				let created: { readonly issue: IssueData; readonly node: TallyNodeSpec | null };
				try {
					created = await contract.createStandaloneIssue({
						repo: input.repo,
						title: input.title,
						body: input.body,
						forbidDependsOn: inTreeKeysLower,
						bug: true,
					});
				} catch (error) {
					const detail = message(error);
					const isPermissionFailure = /403|404|permission|forbidden|not accessible|push access|write access|read-only|ensureLabel/i.test(
						detail,
					);
					return {
						ok: false,
						error: isPermissionFailure
							? `Failed to create standalone upstream issue in ${repoKey(input.repo)} (target repository may be read-only or lack write permission): ${detail}. Call tally_escalate to report this external blocker.`
							: detail,
					};
				}
				const newKey = refKey(created.issue.ref);
				const newAfter = (created.node?.dependsOn ?? []).map(refKey).filter((k) => k.toLowerCase() !== newKey.toLowerCase());
				const parsedNewMeta = parseIssueConductorMeta(created.issue.body);
				const newMeta = parsedNewMeta.ok ? parsedNewMeta.value : null;
				const targetBaseLaunch: AgendaLaunch = {
					...EMPTY_LAUNCH,
					configPath: configLaunch.configPath,
					workspace: targetWs,
				};
				const upstreamLaunch = expandLaunchPaths(
					applyMetaToLaunch(applyWorkspaceConfigToLaunch(targetBaseLaunch, targetWsLoaded.value), newMeta),
				);
				const enqueuedRes = await enqueuePoolEntry({
					dataDir: options.dataDir,
					reference: newKey,
					...(newAfter.length > 0 ? { after: newAfter } : {}),
					launch: upstreamLaunch,
					cliLaunch: EMPTY_LAUNCH,
					now,
				});
				const enqueued = enqueuedRes.ok;
				pendingUpstreamFiledCount += 1;
				await triggerLauncherPoolTick();
				filedUpstreamByKey.set(dedupKey, {
					issueKey: newKey,
					url: created.issue.url,
					title: created.issue.title,
				});
				const prevPending = pendingUpstreamByTarget.get(seatTargetKey) ?? [];
				pendingUpstreamByTarget.set(seatTargetKey, mergeWaitingKeys(prevPending, [newKey]));
				readings.set(newKey.toLowerCase(), { state: "OPEN", at: now() });
				await emit("upstream_issue_filed", newKey, seatTargetKey, {
					url: created.issue.url,
					title: created.issue.title,
					enqueued,
				});
				triggerWake();
				return {
					ok: true,
					value: JSON.stringify({
						issueKey: newKey,
						url: created.issue.url,
						title: created.issue.title,
						enqueued,
						notice: UPSTREAM_WAIT_NOTICE,
					}),
				};
			};

		const closesCycle = async (
			waits: readonly PlannedWait[],
			drop: readonly WaitPair[] = [],
			changesByRoot: ReadonlyMap<string, readonly QueuedChange[]> = new Map(),
		): Promise<readonly string[] | null> => {
			const snapshot = await loadPoolSnapshot(options.dataDir);
			const changed: PoolSnapshot = { ...snapshot, entries: withChanges(snapshot.entries, changesByRoot) };
			const without = withoutPairs(withPendingOrders(), waits);
			const planned = applyOrder(without, { sequence: null, waits, drop });
			await sightAcrossTrees(planned, changed).catch(() => {});
			const cyclesIn = (s: AgendaState, pool: PoolSnapshot): readonly (readonly string[])[] => {
				const { graph: merged } = sight(s, pool);
				return [rootKey, ...changesByRoot.keys()].flatMap((root) => cyclesThrough(merged, root));
			};
			const known = new Set(cyclesIn(without, snapshot).map((cycle) => cycle.join(" ")));
			return cyclesIn(planned, changed).find((cycle) => !known.has(cycle.join(" "))) ?? null;
		};

		const admitUpstream =
			(g: TallyGraph) =>
			async (input: {
				readonly waiter: string | null;
				readonly issues: readonly Ref[];
			}): Promise<Result<readonly ResolvedUpstreamIssue[], string>> => {
				const currentGraph = graph ?? g;
				const inTreeLower = new Set([...inTreeKeySet(currentGraph)].map((key) => key.toLowerCase()));
				const inTree = input.issues.map(refKey).find((key) => inTreeLower.has(key.toLowerCase()));
				if (inTree !== undefined) {
					return {
						ok: false,
						error: `Issue ${inTree} belongs to the current tree; use tally_file_issue or wait for in-tree items instead`,
					};
				}
				const resolvedList: ResolvedUpstreamIssue[] = [];
				for (const depRef of input.issues) {
					const resolved = await resolveUpstreamIssueToRoot(depRef, currentGraph, inTreeLower, contract.getIssue);
					if (!resolved.ok) return resolved;
					const { requestedKey, resolvedKey } = resolved.value;
					const dependsOn = upstreamDependencies(resolved.value);
					for (const key of [requestedKey, resolvedKey]) upstreams.set(key.toLowerCase(), { root: resolvedKey, dependsOn });
					resolvedList.push(resolved.value);
				}
				const { waiter } = input;
				const cycle =
					waiter === null
						? null
						: await closesCycle(
								resolvedList.map(({ resolvedKey }) => ({ issue: waiter, on: resolvedKey, root: resolvedKey, note: "", at: now() })),
							);
				if (cycle !== null) return { ok: false, error: `Circular upstream dependency detected: ${cycle.join(" -> ")}; refusing to wait` };
				for (const item of resolvedList) {
					if (item.resolvedToRoot !== null) {
						await emit("upstream_resolved_to_root", `${item.requestedKey} -> ${item.resolvedToRoot}`, undefined, {
							requested: item.requestedKey,
							resolvedToRoot: item.resolvedToRoot,
						});
					}
				}
				const roots = new Map(resolvedList.map((item) => [item.resolvedKey.toLowerCase(), item]));
				let promotedAny = false;
				for (const { resolvedRef: depRef, resolvedKey: key, issue } of roots.values()) {
					if (!hasGhcLabel(issue.labels) || issue.parent !== null) continue;
					const isTreeRoot = isRootText(issue.body);
					let promoted = false;
					if (!isTreeRoot) {
						try {
							promoted = await contract.promoteStandaloneBug(depRef);
						} catch (error) {
							await emit("upstream_promote_error", message(error), key);
						}
					}
					const depAfter = extractIssueDependsOnKeys(issue).filter((k) => k.toLowerCase() !== key.toLowerCase());
					const parsedDepMeta = parseIssueConductorMeta(issue.body);
					const depMeta = parsedDepMeta.ok ? parsedDepMeta.value : null;
					const poolLoaded = await loadPoolState(options.dataDir, now).catch(() => null);
					const existingEntry = poolLoaded?.ok
						? poolLoaded.value.entries.find((e) => e.rootKey.toLowerCase() === key.toLowerCase())
						: undefined;
					const targetWs =
						depMeta !== null && depMeta.workspace !== null
							? expandPath(depMeta.workspace)
							: existingEntry !== undefined
								? existingEntry.launch.workspace
								: rootEffectiveLaunch.workspace;
					const targetWsLoaded = targetWs !== null ? await loadWorkspaceConductorConfig(targetWs) : { ok: true as const, value: null };
					if (!targetWsLoaded.ok) {
						return { ok: false, error: `Invalid target workspace config for upstream issue ${key}: ${targetWsLoaded.error}` };
					}
					const mergedAfter =
						existingEntry !== undefined
							? depAfter.length > 0
								? mergeWaitingKeys(existingEntry.after, depAfter)
								: undefined
							: depAfter.length > 0
								? depAfter
								: undefined;
					const targetBaseLaunch: AgendaLaunch = {
						...EMPTY_LAUNCH,
						configPath: configLaunch.configPath,
						workspace: targetWs,
					};
					const depLaunch = expandLaunchPaths(
						applyMetaToLaunch(applyWorkspaceConfigToLaunch(targetBaseLaunch, targetWsLoaded.value), depMeta),
					);
					const enqueuedRes = await enqueuePoolEntry({
						dataDir: options.dataDir,
						reference: key,
						...(mergedAfter !== undefined ? { after: mergedAfter } : {}),
						...(existingEntry === undefined ? { launch: depLaunch, cliLaunch: EMPTY_LAUNCH } : {}),
						now,
					});
					promotedAny = true;
					await emit("upstream_issue_promoted", key, undefined, {
						promoted,
						enqueued: enqueuedRes.ok,
					});
				}
				if (promotedAny) {
					await triggerLauncherPoolTick();
				}
				return { ok: true, value: resolvedList };
			};

		const waitUpstreamFor =
			(targetKey: string, g: TallyGraph) =>
			async (input: { readonly issues: readonly Ref[]; readonly reason: string }): Promise<Result<WaitUpstreamCallbackResult, string>> => {
				const admitted = await admitUpstream(g)({ waiter: waitingIssue(state, targetKey), issues: input.issues });
				if (!admitted.ok) return admitted;
				const roots = new Map(admitted.value.map((item) => [item.resolvedKey.toLowerCase(), item.resolvedRef]));
				return {
					ok: true,
					value: {
						responseJson: formatWaitUpstreamResponse(admitted.value),
						resolvedIssues: [...roots.values()],
					},
				};
			};

		const reportOrder = async (s: AgendaState): Promise<{ readonly seen: OrderSight; readonly waits: readonly WaitReport[] }> => {
			const snapshot = await loadPoolSnapshot(options.dataDir);
			const seen = await sightAcrossTrees(s, snapshot).catch(() => sight(s, snapshot));
			return { seen, waits: reportWaits(s, seen, closedKeys(), readings, partlyLanded) };
		};

		const orderFor =
			(g: TallyGraph) =>
			async (input: OrderInput): Promise<Result<string, string>> => {
				const currentGraph = graph ?? g;
				const current = withPendingOrders();
				const treeKeys = new Map([...inTreeKeySet(currentGraph)].map((key) => [key.toLowerCase(), key]));
				const at = now();
				const sequence: string[] = [];
				for (const issue of input.sequence ?? []) {
					const key = treeKeys.get(refKey(issue).toLowerCase());
					if (key === undefined || current.items[key] === undefined) {
						return { ok: false, error: `sequence: ${refKey(issue)} is not a deliverable issue of this tree` };
					}
					sequence.push(key);
				}
				const snapshot = await loadPoolSnapshot(options.dataDir);
				const { owners } = sight(current, snapshot).graph;
				const poolEntryOf = (root: string): PoolEntry | undefined => snapshot.entries.find((entry) => sameKey(entry.rootKey, root));
				const changesByRoot = new Map<string, QueuedChange[]>();
				const queueChange = (root: string, change: QueuedChange): void => {
					const queued = changesByRoot.get(root);
					if (queued === undefined) changesByRoot.set(root, [change]);
					else queued.push(change);
				};
				const otherTreeOf = async (issue: Ref): Promise<Result<PoolEntry, string>> => {
					const key = refKey(issue);
					let root = owners.get(key.toLowerCase());
					if (root === undefined) {
						const resolved = await resolveUpstreamIssueToRoot(issue, currentGraph, new Set(treeKeys.keys()), contract.getIssue);
						if (!resolved.ok) return resolved;
						root = resolved.value.resolvedKey;
					}
					const entry = poolEntryOf(root);
					return entry === undefined
						? { ok: false, error: `${key} belongs to no tree in the pool; wait for it or queue its tree first` }
						: { ok: true, value: entry };
				};
				const waits: PlannedWait[] = [];
				for (const entry of input.waits) {
					const issue = treeKeys.get(refKey(entry.issue).toLowerCase());
					if (issue === undefined) {
						const key = refKey(entry.issue);
						const tree = await otherTreeOf(entry.issue);
						if (!tree.ok) return tree;
						const root = tree.value.rootKey;
						const other = snapshot.stateFor(root);
						const itemIn = (wanted: string): ItemRecord | undefined =>
							Object.values(other?.items ?? {}).find((item) => sameKey(item.key, wanted));
						const waiting = itemIn(key);
						if (other !== null && isSubmitted(other)) {
							return { ok: false, error: `The transit PRs of ${root} are already in the merge queue, so ${key} can not wait any more` };
						}
						if (waiting !== undefined && isSettled(waiting) && !sameKey(key, root)) {
							return { ok: false, error: `${key} is already merged into the transit branch of ${root}` };
						}
						for (const waited of entry.waitsFor) {
							const on = refKey(waited);
							const owner = treeKeys.has(on.toLowerCase()) ? rootKey : owners.get(on.toLowerCase());
							let onRoot = owner === undefined ? undefined : (poolEntryOf(owner)?.rootKey ?? rootKey);
							if (onRoot === undefined) {
								const admitted = await admitUpstream(g)({ waiter: null, issues: [waited] });
								if (!admitted.ok) return admitted;
								onRoot = admitted.value[0]!.resolvedKey;
							}
							if (sameKey(onRoot, root)) {
								const prerequisite = itemIn(on);
								if (prerequisite === undefined || sameKey(on, key)) {
									return { ok: false, error: `${key} cannot wait for ${on}: name another deliverable issue of ${root}` };
								}
								if (isSettled(prerequisite)) return { ok: false, error: `${on} is already merged into the transit branch of ${root}` };
							}
							queueChange(root, { kind: "wait", issue: key, on, root: onRoot, by: rootKey, note: entry.note, at });
						}
						continue;
					}
					const waiting = current.items[issue];
					if (waiting !== undefined && isSettled(waiting) && issue !== rootKey) {
						return { ok: false, error: `${issue} is already merged into the transit branch` };
					}
					for (const waited of entry.waitsFor) {
						const on = refKey(waited);
						const inTree = treeKeys.get(on.toLowerCase());
						if (inTree !== undefined) {
							const prerequisite = current.items[inTree];
							if (prerequisite === undefined || inTree === issue) {
								return { ok: false, error: `${issue} cannot wait for ${on}: name another deliverable issue of this tree` };
							}
							if (isSettled(prerequisite)) return { ok: false, error: `${on} is already merged into the transit branch` };
							if (waiting === undefined && issue !== rootKey) {
								return { ok: false, error: `${issue} is the integration issue and starts after every other issue of this tree anyway` };
							}
							waits.push({ issue, on: inTree, root: rootKey, note: entry.note, at });
							continue;
						}
						const known = waitsOf(current).find((wait) => wait.issue === issue && wait.on.toLowerCase() === on.toLowerCase());
						if (known === undefined) {
							const admitted = await admitUpstream(g)({ waiter: null, issues: [waited] });
							if (!admitted.ok) return admitted;
						}
						const root = known?.root ?? upstreams.get(on.toLowerCase())?.root ?? on;
						waits.push({ issue, on: known?.on ?? on, root, note: entry.note, at });
					}
				}
				const drop: WaitPair[] = [];
				for (const entry of input.drop) {
					const key = refKey(entry.issue);
					const tree = treeKeys.has(key.toLowerCase()) ? null : await otherTreeOf(entry.issue);
					if (tree !== null && !tree.ok) return tree;
					const other = tree === null ? null : tree.value;
					const waiting = other === null ? current : snapshot.stateFor(other.rootKey);
					const known =
						waiting === null ? [] : waitsOf(other === null ? waiting : takeQueuedWaits(waiting, other.after, other.changes, at));
					for (const on of entry.waitsFor.map(refKey)) {
						if (other !== null && waiting === null && other.after.some((after) => sameKey(after, on)) && sameKey(key, other.rootKey)) {
							queueChange(other.rootKey, { kind: "drop", issue: key, on });
							continue;
						}
						const wait = known.find((candidate) => sameKey(candidate.issue, key) && sameKey(candidate.on, on));
						if (wait === undefined) return { ok: false, error: `${key} does not wait for ${on}` };
						if (wait.sources.some((source) => source.kind === "issue")) {
							let inBody: readonly string[];
							try {
								inBody = extractIssueDependsOnKeys(await contract.getIssue(entry.issue));
							} catch (error) {
								return { ok: false, error: `${wait.issue} could not be read, so nothing was changed: ${message(error)}` };
							}
							if (inBody.some((declared) => sameKey(declared, on))) {
								return {
									ok: false,
									error: `${wait.issue} waits for ${wait.on} because its issue body says so; remove the Depends on line there first if it is not a real prerequisite, then drop the wait again`,
								};
							}
						}
						if (other === null) drop.push({ issue: wait.issue, on: wait.on });
						else queueChange(other.rootKey, { kind: "drop", issue: wait.issue, on: wait.on });
					}
				}
				const cycle = await closesCycle(waits, drop, changesByRoot);
				if (cycle !== null) {
					return { ok: false, error: `This order closes a dependency cycle: ${cycle.join(" -> ")}; nothing was changed` };
				}
				if (waits.length > 0 && (landUnderway || isSubmitted(state) || (await contract.landingStarted(g)))) {
					return {
						ok: false,
						error:
							"The transit PRs of this tree are already in the merge queue, being landed or partly merged, so no wait can hold them any more; nothing was changed",
					};
				}
				if (changesByRoot.size > 0) {
					const queued = await queueOrderChanges(options.dataDir, changesByRoot, at);
					if (!queued.ok) return queued;
					await triggerLauncherPoolTick();
				}
				pendingOrders.push({ sequence: input.sequence === null ? null : sequence, waits, drop });
				triggerWake();
				const next = withPendingOrders();
				const order = await reportOrder(next);
				const otherTrees = Object.fromEntries(changesByRoot);
				await emit("lead_ordered", describeWaits(order.waits), next.lead.key, { sequence: next.order.sequence, otherTrees });
				return { ok: true, value: JSON.stringify({ ok: true, sequence: next.order.sequence, waits: order.waits, otherTrees }) };
			};

		const decideProblem = async ({ target, instruction, takeOverClaim }: DirectInput): Promise<Result<string, string>> => {
			const problems = openProblems(state);
			const problem = problems.find((p) => p.targetKey.toLowerCase() === target.toLowerCase());
			if (problem === undefined) {
				return {
					ok: false,
					error: `${target} is not an open problem. Open problems: ${problems.map((p) => p.targetKey).join(", ") || "none"}`,
				};
			}
			const { targetKey } = problem;
			if (takeOverClaim) {
				if (targetKey !== graphKey(rootKey) || state.heldBy === undefined) {
					return { ok: false, error: `take_over_claim applies only to ${graphKey(rootKey)} while somebody else holds the claim` };
				}
				try {
					const outcome = await contract.takeOverClaim(options.rootRef, claimHolder, state.heldBy.id);
					if (outcome.kind !== "acquired") {
						return {
							ok: false,
							error: `The claim changed and was not taken over: ${outcome.claim === null ? "it was released; decide the target without take_over_claim" : describeClaim(outcome.claim)}`,
						};
					}
					await emit("claim_taken_over", `${describeClaim(outcome.claim)}；原持有者：${state.heldBy.holder}`, rootKey);
				} catch (error) {
					return { ok: false, error: message(error) };
				}
			}
			pendingDirections.push({ targetKey, instruction });
			triggerWake();
			await emit("lead_directed", instruction, targetKey, { problem: problem.reason });
			return { ok: true, value: JSON.stringify({ ok: true, target: targetKey }) };
		};

		const resolveLaunchForBody = async (body: string | undefined, targetKey: string): Promise<Result<AgendaLaunch, string>> => {
			if (body === undefined || body === "") return { ok: true, value: rootEffectiveLaunch };
			const parsed = parseIssueConductorMeta(body);
			if (!parsed.ok) {
				await emit("meta_error", parsed.error, targetKey);
				return { ok: false, error: `invalid tally-conductor metadata on ${targetKey}: ${parsed.error}` };
			}
			const meta = parsed.value;
			let base = rootEffectiveLaunch;
			if (meta !== null && meta.workspace !== null && expandPath(meta.workspace) !== rootEffectiveLaunch.workspace) {
				const wsLoaded = await loadWorkspaceConductorConfig(meta.workspace);
				if (!wsLoaded.ok) {
					await emit("meta_error", wsLoaded.error, targetKey);
					return { ok: false, error: wsLoaded.error };
				}
				if (wsLoaded.value !== null) {
					base = applyWorkspaceConfigToLaunch(base, wsLoaded.value);
				}
			}
			return { ok: true, value: expandLaunchPaths(mergeAgendaLaunch(applyMetaToLaunch(base, meta), effectiveCliLaunch)) };
		};

		const materializeForSeat = async (
			g: TallyGraph,
			spec: TallyNodeSpec,
			targetKey: string,
			worktree: string,
			companions: Readonly<Record<string, string>>,
		): Promise<{
			readonly body: string;
			readonly materialized: MaterializedIssueContext | null;
			readonly warning: string | null;
		}> => {
			const rawBody = spec.body ?? "";
			if (contract.materializeIssue === undefined) {
				return {
					body: rawBody,
					materialized: null,
					warning: "issue materialization unavailable; injected raw issue body",
				};
			}
			try {
				const result = await contract.materializeIssue({
					issue: {
						ref: spec.ref,
						body: rawBody,
						parent: spec.parent,
						comments: spec.comments ?? [],
					},
					parentIssues: parentIssuesFor(g, spec),
					outDir: join(agendaDir(options.dataDir, agendaId), "fetched", issueSlug(spec.ref)),
					checkouts: [worktree, ...Object.values(companions)],
				});
				return { body: result.rewrittenBody, materialized: result, warning: null };
			} catch (error) {
				const detail = message(error);
				await emit("materialize_error", detail, targetKey);
				return {
					body: rawBody,
					materialized: null,
					warning: `issue materialization failed (${detail}); injected raw issue body`,
				};
			}
		};

		const buildLaunchRequest = async (
			g: TallyGraph,
			targetKey: string,
			role: SeatRole,
			revision: number,
			reason: string,
			takeover = false,
		): Promise<Result<SeatLaunchRequest, string>> => {
			const s = state;
			const leadHarness = harnessForRole(policyWithLaunch(basePolicy, rootEffectiveLaunch), "lead");
			if (role === "lead") {
				const seatPolicy = policyWithLaunch(basePolicy, rootEffectiveLaunch);
				const harness = leadHarness;
				const template = await loadPromptTemplate(role, seatPolicy.routing.promptsDir);
				const primaryRepo = rootCodeRepoOf(g);
				const eventsPath = eventsFilePath(options.dataDir, agendaId);
				seenNotices.clear();
				const handled = new Set<string>();
				const showNotices = (current: AgendaState): AgendaState["order"]["notices"] => {
					for (const { id } of current.order.notices) seenNotices.add(id);
					return current.order.notices;
				};
				return {
					ok: true,
					value: {
						agendaId,
						agendaRootKey: rootKey,
						targetKey,
						role,
						revision,
						harness,
						priorConversation: continuableConversation(s.lead.conversations, role, harness, repoKey(primaryRepo)),
						worktreeSpec: { kind: "base_readonly", repo: primaryRepo, targetBase: g.transitBranch },
						workspace: rootEffectiveLaunch.workspace,
						repos: rootEffectiveLaunch.repos,
						env: rootEffectiveLaunch.env,
						brief: async (worktree) => {
							const current = withPendingOrders();
							const { waits } = await reportOrder(current);
							return renderTemplate(template, {
								notices: describeNotices(rootKey, showNotices(current), waits),
								order: describeWaits(waits),
								rootKey: g.rootKey,
								rootUrl: `https://github.com/${repoKey(g.root.repo)}/issues/${g.root.number}`,
								transitBranch: g.transitBranch,
								worktree,
								eventsPath,
								daemonLogPath: daemonLogPath(options.dataDir, agendaId),
								problems: describeProblems(state),
								items: describeTree(state),
								decisions: describeDecisions(state),
								rootBody: g.rootBody ?? "",
							});
						},
						seatContext: async () => {
							const current = withPendingOrders();
							const { seen, waits } = await reportOrder(current);
							return JSON.stringify({
								role,
								rootKey: g.rootKey,
								transitBranch: g.transitBranch,
								problems: openProblems(state),
								notices: describeNotices(rootKey, showNotices(current), waits),
								order: {
									sequence: current.order.sequence,
									waits,
									treesWaitingForThisTree: treesBehind(seen.graph, rootKey),
								},
								otherTrees: seen.snapshot.entries
									.filter((entry) => entry.rootKey.toLowerCase() !== rootKey.toLowerCase())
									.map(({ rootKey: root, status, lastReason }) => ({
										root,
										status,
										reason: lastReason,
										transit: seen.snapshot.stateFor(root)?.transit.stage.kind ?? null,
										issues: Object.keys(seen.snapshot.stateFor(root)?.items ?? {}),
									})),
								items: Object.values(state.items).map(({ key, stage, prUrl, lastError, guidance }) => ({
									key,
									stage,
									prUrl,
									lastError,
									guidance,
								})),
								transit: { key: state.transit.key, stage: state.transit.stage, lastError: state.transit.lastError },
								decisions: state.lead.decisions,
								workspace: rootEffectiveLaunch.workspace,
								eventsPath,
							});
						},
						onDirect: async (input) => {
							const directed = await decideProblem(input);
							if (directed.ok && input.target.toLowerCase() === orderKey(rootKey).toLowerCase()) handled.add(orderKey(rootKey));
							return directed;
						},
						onOrder: orderFor(g),
						submitRefusal: () => {
							const undecided = openProblems(state).filter(
								(p) => !handled.has(p.targetKey) && !pendingDirections.some((d) => d.targetKey === p.targetKey),
							);
							if (undecided.length === 0) {
								const unseen = state.order.notices.filter((notice) => !seenNotices.has(notice.id));
								return unseen.length === 0
									? null
									: `${unseen.length} new notice(s) arrived; call tally_seat to read them, then submit again`;
							}
							return `These problems are still undecided; call tally_direct for each: ${undecided.map((p) => `${p.targetKey} (${p.reason})`).join("; ")}`;
						},
						onFileIssue: fileIssueFor(targetKey, role, primaryRepo, g.isTree ? g.plannedRepos : [primaryRepo], g.root, g),
						onFileUpstreamIssue: fileUpstreamIssueFor(targetKey, role, primaryRepo, g),
						onVerdict: refuse("Lead seat cannot submit review verdicts"),
						onRecordEvidence: refuse("Lead seat does not record evidence"),
					},
				};
			}
			if (role === "review" && targetKey === s.transit.key) {
				const reviewing = s.transit.stage;
				if (reviewing.kind !== "reviewing_evidence") {
					return { ok: false, error: `Transit stage ${reviewing.kind} has no evidence pack to review` };
				}
				const evidenceRef = parseRef(reviewing.target);
				if (evidenceRef === null) return { ok: false, error: `Invalid evidence target ${reviewing.target}` };
				const recordIssue = g.integrationNode ?? g.nodes.find((n) => n.key === g.rootKey);
				if (recordIssue === undefined) return { ok: false, error: `No issue records evidence for ${g.rootKey}` };
				const seatLaunchRes = await resolveLaunchForBody(recordIssue.body, targetKey);
				if (!seatLaunchRes.ok) return seatLaunchRes;
				const seatLaunch = seatLaunchRes.value;
				const seatPolicy = policyWithLaunch(basePolicy, seatLaunch);
				const harness = takeover ? leadHarness : harnessForRole(seatPolicy, role);
				const template = await loadPromptTemplate("evidence_review", seatPolicy.routing.promptsDir);
				const context = s.transit.lastError === null ? reason : `${reason}\n\n上一轮：${s.transit.lastError}`;
				const items = deliveredItems(s);
				let materialized: MaterializedIssueContext | null = null;
				return {
					ok: true,
					value: {
						agendaId,
						agendaRootKey: rootKey,
						targetKey,
						role,
						revision,
						harness,
						priorConversation: continuableConversation(s.transit.conversations, role, harness, repoKey(recordIssue.codeRepo)),
						worktreeSpec: { kind: "base_readonly", repo: recordIssue.codeRepo, targetBase: g.transitBranch },
						workspace: seatLaunch.workspace,
						repos: seatLaunch.repos,
						env: seatLaunch.env,
						brief: async (worktree, companions) => {
							const mat = await materializeForSeat(g, recordIssue, targetKey, worktree, companions);
							materialized = mat.materialized;
							return renderTemplate(template, {
								rootKey: g.rootKey,
								targetKey: reviewing.target,
								packUrl: reviewing.packUrl,
								recordIssueKey: recordIssue.key,
								transitBranch: g.transitBranch,
								cycle: String(reviewing.cycle),
								items,
								issueBody: mat.body,
								context: `${context}${formatMaterialized(mat.materialized, mat.warning)}`,
								worktree,
							});
						},
						seatContext: async () =>
							JSON.stringify({
								role,
								mode: "evidence",
								targetKey,
								rootKey: g.rootKey,
								evidenceTarget: reviewing.target,
								packUrl: reviewing.packUrl,
								recordIssueKey: recordIssue.key,
								transitBranch: g.transitBranch,
								items,
								...materializedSeatFields(materialized),
								workspace: seatLaunch.workspace,
								stage: state.transit.stage,
							}),
						onVerdict: async (input) => {
							if (input.design !== null) return { ok: false, error: "Evidence review verdicts take no design reference" };
							if (input.verdict.kind === "fail" && input.verdict.gate !== null) {
								return { ok: false, error: "Evidence review verdict must be PASS or FAIL" };
							}
							try {
								const verdict = input.verdict.kind === "pass" ? ({ kind: "pass" } as const) : ({ kind: "fail" } as const);
								const posted = await contract.postEvidenceVerdict(evidenceRef, verdict, input.body);
								return { ok: true, value: JSON.stringify(posted) };
							} catch (error) {
								return { ok: false, error: message(error) };
							}
						},
						onRecordEvidence: refuse("Evidence review seat is read-only and does not record evidence"),
					},
				};
			}
			if (role === "ci_fix" || role === "conflict_fix" || role === "env_prep" || role === "acceptance") {
				const transit = s.transit;
				if (targetKey !== transit.key) return { ok: false, error: `Unknown transit target ${targetKey}` };
				const targetBody = role === "env_prep" || role === "acceptance" ? g.integrationNode?.body : undefined;
				const seatLaunchRes = await resolveLaunchForBody(targetBody, targetKey);
				if (!seatLaunchRes.ok) return seatLaunchRes;
				const seatLaunch = seatLaunchRes.value;
				const seatPolicy = policyWithLaunch(basePolicy, seatLaunch);
				const harness = takeover ? leadHarness : harnessForRole(seatPolicy, role);
				const template = await loadPromptTemplate(role, seatPolicy.routing.promptsDir);
				const context = withGuidance(transit.lastError === null ? reason : `${reason}\n\n上一轮：${transit.lastError}`, transit.guidance);
				const rootUrl = `https://github.com/${repoKey(g.root.repo)}/issues/${g.root.number}`;

				if (role === "conflict_fix") {
					const resolving = transit.stage;
					if (resolving.kind !== "resolving_conflicts") {
						return { ok: false, error: `Transit stage ${resolving.kind} has no conflict to resolve` };
					}
					const prKey = refKey(resolving.pr);
					const prUrl = `https://github.com/${repoKey(resolving.repo)}/pull/${resolving.pr.number}`;
					const items = deliveredItems(s);
					return {
						ok: true,
						value: {
							agendaId,
							agendaRootKey: rootKey,
							targetKey,
							role,
							revision,
							harness,
							worktreeSpec: {
								kind: "branch",
								repo: resolving.repo,
								targetBase: resolving.baseBranch,
								branchName: resolving.headRefName,
							},
							companionSpecs: companionSpecsFor(g.repos, resolving.repo, g.transitBranch),
							workspace: seatLaunch.workspace,
							repos: seatLaunch.repos,
							env: seatLaunch.env,
							brief: (worktree, companions) =>
								renderTemplate(template, {
									rootKey: g.rootKey,
									rootUrl,
									prKey,
									prNumber: String(resolving.pr.number),
									prUrl,
									repoKey: repoKey(resolving.repo),
									baseBranch: resolving.baseBranch,
									headRefName: resolving.headRefName,
									head: resolving.head,
									detail: resolving.detail,
									remainingCount: String(resolving.remainingCount),
									cycle: String(resolving.cycle),
									items,
									rootBody: g.rootBody ?? "",
									context: `${context}${formatCompanions(companions)}`,
									worktree,
								}),
							priorConversation: continuableConversation(transit.conversations, role, harness, repoKey(resolving.repo)),
							seatContext: async () =>
								JSON.stringify({
									role,
									targetKey,
									rootKey: g.rootKey,
									prKey,
									prUrl,
									repo: repoKey(resolving.repo),
									baseBranch: resolving.baseBranch,
									headRefName: resolving.headRefName,
									head: resolving.head,
									detail: resolving.detail,
									remainingCount: resolving.remainingCount,
									items,
									workspace: seatLaunch.workspace,
									stage: state.transit.stage,
								}),
							onFileIssue: fileIssueFor(targetKey, role, resolving.repo, [resolving.repo], g.root, g),
							onFileUpstreamIssue: fileUpstreamIssueFor(targetKey, role, resolving.repo, g),
							onVerdict: refuse("Conflict resolution seat cannot submit review verdicts"),
							onRecordEvidence: refuse("Conflict resolution seat does not record evidence"),
							onWaitUpstream: waitUpstreamFor(targetKey, g),
						},
					};
				}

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
							agendaRootKey: rootKey,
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
							priorConversation: continuableConversation(transit.conversations, role, harness, repoKey(failingRepo)),
							seatContext: async () =>
								JSON.stringify({
									role,
									targetKey,
									rootKey: g.rootKey,
									transitBranch: g.transitBranch,
									transitPrs,
									body: g.rootBody ?? "",
									workspace: seatLaunch.workspace,
									stage: state.transit.stage,
								}),
							onFileIssue: fileIssueFor(targetKey, role, failingRepo, g.isTree ? g.plannedRepos : [rootCodeRepoOf(g)], g.root, g),
							onFileUpstreamIssue: fileUpstreamIssueFor(targetKey, role, failingRepo, g),
							onVerdict: refuse("CI fix seat cannot submit review verdicts"),
							onRecordEvidence: refuse("CI fix seat does not record evidence"),
							onWaitUpstream: waitUpstreamFor(targetKey, g),
						},
					};
				}

				const collecting = transit.stage;
				if (
					(collecting.kind !== "preparing_environment" && collecting.kind !== "collecting_evidence") ||
					(collecting.kind === "preparing_environment") !== (role === "env_prep")
				) {
					return { ok: false, error: `Transit stage ${collecting.kind} has no work for a ${role} seat` };
				}
				const recordIssue = g.integrationNode ?? g.nodes.find((n) => n.key === g.rootKey);
				if (recordIssue === undefined) return { ok: false, error: `No issue records evidence for ${g.rootKey}` };
				const items = deliveredItems(s);
				const primaryRepo = recordIssue.codeRepo;
				let materialized: MaterializedIssueContext | null = null;
				return {
					ok: true,
					value: {
						agendaId,
						agendaRootKey: rootKey,
						targetKey,
						role,
						revision,
						harness,
						worktreeSpec: { kind: "base_readonly", repo: primaryRepo, targetBase: g.transitBranch },
						companionSpecs: companionSpecsFor(g.repos, primaryRepo, g.transitBranch),
						workspace: seatLaunch.workspace,
						repos: seatLaunch.repos,
						env: seatLaunch.env,
						brief: async (worktree, companions) => {
							const mat = await materializeForSeat(g, recordIssue, targetKey, worktree, companions);
							materialized = mat.materialized;
							return renderTemplate(template, {
								rootKey: g.rootKey,
								targetKey: collecting.target,
								recordIssueKey: recordIssue.key,
								transitBranch: g.transitBranch,
								items,
								issueBody: mat.body,
								context: `${context}${formatCompanions(companions)}${formatMaterialized(mat.materialized, mat.warning)}`,
								worktree,
							});
						},
						priorConversation: continuableConversation(transit.conversations, role, harness, repoKey(primaryRepo)),
						seatContext: async () =>
							JSON.stringify({
								role,
								targetKey,
								rootKey: g.rootKey,
								evidenceTarget: collecting.target,
								recordIssueKey: recordIssue.key,
								transitBranch: g.transitBranch,
								items,
								...materializedSeatFields(materialized),
								workspace: seatLaunch.workspace,
								stage: state.transit.stage,
							}),
						onFileIssue: fileIssueFor(targetKey, role, primaryRepo, g.isTree ? g.plannedRepos : [rootCodeRepoOf(g)], g.root, g),
						onFileUpstreamIssue: fileUpstreamIssueFor(targetKey, role, primaryRepo, g),
						onVerdict: refuse(`${role} seat cannot submit review verdicts`),
						onRecordEvidence:
							role === "acceptance"
								? recordEvidenceOn(recordIssue.ref, seatLaunch.env)
								: refuse("Environment preparation seat does not record evidence; the acceptance seat does"),
						onWaitUpstream: waitUpstreamFor(targetKey, g),
					},
				};
			}

			const spec = g.nodes.find((n) => n.key === targetKey);
			if (spec === undefined) return { ok: false, error: `Unknown target ${targetKey}` };
			const item = s.items[targetKey];
			if (item === undefined) return { ok: false, error: `Unknown item ${targetKey}` };
			const seatLaunchRes = await resolveLaunchForBody(spec.body, targetKey);
			if (!seatLaunchRes.ok) return seatLaunchRes;
			const seatLaunch = seatLaunchRes.value;
			const seatPolicy = policyWithLaunch(basePolicy, seatLaunch);
			const harness = takeover ? leadHarness : harnessForRole(seatPolicy, role);
			const template = await loadPromptTemplate(role, seatPolicy.routing.promptsDir);
			const prKey = item.prRef !== null ? refKey(item.prRef) : "none";
			const prUrl = item.prUrl ?? "none";
			const context = item.lastError === null ? reason : `${reason}\n\n上一轮：${item.lastError}`;

			if (role === "review") {
				if (item.prRef === null) return { ok: false, error: `Cannot launch review seat for ${targetKey} without PR` };
				const prRef = item.prRef;
				const mode = item.stage.kind === "reviewing" ? item.stage.mode : "full";
				let materialized: MaterializedIssueContext | null = null;
				return {
					ok: true,
					value: {
						agendaId,
						agendaRootKey: rootKey,
						targetKey,
						role,
						revision,
						harness,
						priorConversation: continuableConversation(item.conversations, role, harness, repoKey(spec.codeRepo)),
						worktreeSpec: { kind: "pr_readonly", repo: spec.codeRepo, targetBase: spec.targetBase, prNumber: prRef.number },
						workspace: seatLaunch.workspace,
						repos: seatLaunch.repos,
						env: seatLaunch.env,
						brief: async (worktree, companions) => {
							const mat = await materializeForSeat(g, spec, targetKey, worktree, companions);
							materialized = mat.materialized;
							return renderTemplate(template, {
								issueKey: spec.key,
								prKey,
								prUrl,
								reviewMode: mode,
								issueBody: mat.body,
								context: `${context}${formatMaterialized(mat.materialized, mat.warning)}`,
								worktree,
							});
						},
						seatContext: async () =>
							JSON.stringify({
								role,
								targetKey,
								prKey,
								prUrl,
								mode,
								...materializedSeatFields(materialized),
								workspace: seatLaunch.workspace,
								stage: state.items[targetKey]?.stage,
								spec: seatSpecSummary(spec),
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

			const branchName = item.prBranch ?? slugifyBranch(spec.key);
			const worktreeSpec: WorktreeSpec = {
				kind: "branch",
				repo: spec.codeRepo,
				targetBase: spec.targetBase,
				branchName,
			};
			let materialized: MaterializedIssueContext | null = null;
			return {
				ok: true,
				value: {
					agendaId,
					agendaRootKey: rootKey,
					targetKey,
					role,
					revision,
					harness,
					worktreeSpec,
					workspace: seatLaunch.workspace,
					repos: seatLaunch.repos,
					env: seatLaunch.env,
					brief: async (worktree, companions) => {
						const mat = await materializeForSeat(g, spec, targetKey, worktree, companions);
						materialized = mat.materialized;
						return renderTemplate(template, {
							issueKey: spec.key,
							issueTitle: spec.title,
							issueUrl: spec.url,
							codeRepo: repoKey(spec.codeRepo),
							targetBase: spec.targetBase,
							stage: item.stage.kind,
							prSummary: item.prRef !== null ? `${prKey} (${prUrl})` : "none yet",
							issueBody: mat.body,
							context: `${withGuidance(context, item.guidance)}${formatMaterialized(mat.materialized, mat.warning)}`,
							worktree,
						});
					},
					priorConversation: continuableConversation(item.conversations, role, harness, repoKey(spec.codeRepo)),
					seatContext: async () => {
						const livePr = knownPrByTarget.get(targetKey);
						const currentItem = state.items[targetKey];
						const currentPrRef = livePr?.prRef ?? currentItem?.prRef ?? item.prRef;
						const currentPrUrl = livePr?.prUrl ?? currentItem?.prUrl ?? item.prUrl;
						return JSON.stringify({
							role,
							targetKey,
							prKey: currentPrRef !== null ? refKey(currentPrRef) : "none",
							prUrl: currentPrUrl ?? "none",
							targetBase: spec.targetBase,
							...materializedSeatFields(materialized),
							workspace: seatLaunch.workspace,
							stage: currentItem?.stage,
							spec: seatSpecSummary(spec),
						});
					},
					onOpenPr: async (input) => {
						try {
							const existingPr = knownPrByTarget.get(targetKey)?.prRef ?? state.items[targetKey]?.prRef ?? item.prRef;
							const opened = await contract.openDeliveryPr({
								issue: spec.ref,
								repo: spec.codeRepo,
								head: branchName,
								base: spec.targetBase,
								title: input.title,
								body: input.body,
								existingPr,
								issueBody: spec.body ?? null,
								issueParent: spec.parent,
							});
							knownPrByTarget.set(targetKey, { prRef: opened.ref, prUrl: opened.url, prBranch: branchName });
							pendingPrOpens.push({ targetKey, prRef: opened.ref, prUrl: opened.url, prBranch: branchName });
							await emit("pr_opened", refKey(opened.ref), targetKey, { url: opened.url });
							triggerWake();
							return { ok: true, value: JSON.stringify({ prKey: refKey(opened.ref), url: opened.url }) };
						} catch (error) {
							return { ok: false, error: message(error) };
						}
					},
					onFileIssue: fileIssueFor(targetKey, role, spec.codeRepo, [spec.codeRepo], g.root, g),
					onFileUpstreamIssue: fileUpstreamIssueFor(targetKey, role, spec.codeRepo, g),
					onVerdict: refuse("Deliver seat cannot submit review verdicts"),
					onRecordEvidence: refuse("Deliver seat does not record evidence; evidence is collected on the transit branch"),
					onWaitUpstream: waitUpstreamFor(targetKey, g),
				},
			};
		};

		const runAction = async (
			g: TallyGraph,
			effect: Exclude<ConductorEffect, { readonly kind: "launch_seat" }>,
			activePolicy: ConductorPolicy,
		): Promise<EffectResult> => {
			const done = (
				note: string | null,
				extra: Partial<Extract<EffectResult, { readonly kind: "action_finished" }>> = {},
			): EffectResult => ({
				kind: "action_finished",
				targetKey: effect.targetKey,
				mark: effect.mark,
				note,
				action: effect.kind,
				...extra,
			});
			switch (effect.kind) {
				case "replay_evidence": {
					const targetNode =
						(g.integrationNode !== null && sameRef(effect.ref, g.integrationNode.ref)
							? g.integrationNode
							: g.nodes.find((n) => sameRef(n.ref, effect.ref))) ?? null;
					const targetRepo = targetNode?.codeRepo ?? effect.ref.repo;
					const seatLaunchRes = await resolveLaunchForBody(targetNode?.body, effect.targetKey);
					if (!seatLaunchRes.ok) {
						return { kind: "action_blocked", targetKey: effect.targetKey, reason: seatLaunchRes.error };
					}
					const seatLaunch = seatLaunchRes.value;
					const timeoutSeconds = activePolicy.seatToolTimeoutSeconds ?? activePolicy.seatIdleTimeoutSeconds * 3;
					const runReplay = async (checkouts?: readonly string[]): Promise<EffectResult> => {
						const replayOpts: ReplayOptions = {
							staleOnly: true,
							timeoutSeconds,
							env: { ...seatLaunch.env, TALLY_AGENDA_ROOT: rootKey },
							...(checkouts !== undefined && checkouts.length > 0 ? { checkout: checkouts[0], checkouts } : {}),
						};
						const report = await contract.replayEvidence(effect.ref, replayOpts);
						const failed = report.replayed.filter((r) => !r.ok);
						if (report.check.complete && failed.length === 0) return done(null);
						return done(
							[
								...failed.map((f) => `${f.sourceRecordId}: ${f.error}`),
								...report.manual.map((m) => `${m.item} 不能回放，需重新采集：${m.reason}`),
							].join("；") || "回放后证据仍不齐全",
						);
					};
					if (options.worktrees === undefined) {
						return await runReplay();
					}
					const worktrees = options.worktrees;
					const replayDir = join(options.dataDir, "worktrees", agendaId, `replay-${randomUUID().slice(0, 8)}`);
					const checkoutPath = join(replayDir, "checkout");
					const prepared = await worktrees.prepare(
						checkoutPath,
						{ kind: "base_readonly", repo: targetRepo, targetBase: g.transitBranch },
						{ worktreeDir: replayDir },
					);
					if (!prepared.ok) {
						await worktrees.discardStale(replayDir).catch(() => {});
						return done(`回放证据检出失败：${prepared.error}`);
					}
					const companions: PreparedWorktree[] = [];
					const companionPaths: Record<string, string> = {};
					const companionSpecs = companionSpecsFor(g.repos, targetRepo, g.transitBranch);
					const companionBase = companionSpecs.length > 0 ? join(replayDir, "companions") : null;
					try {
						for (const compSpec of companionSpecs) {
							const key = repoKey(compSpec.repo);
							const compPath = join(companionBase!, `${compSpec.repo.owner}__${compSpec.repo.name}`.toLowerCase());
							const preparedComp = await worktrees.prepare(compPath, compSpec, { worktreeDir: companionBase! });
							if (!preparedComp.ok) {
								return done(`回放证据伴随仓库检出失败（${key}）：${preparedComp.error}`);
							}
							companions.push(preparedComp.value);
							companionPaths[key] = preparedComp.value.path;
						}
						await worktrees
							.linkWorkspaceSiblings(replayDir, {
								currentRepo: targetRepo,
								workspace: seatLaunch.workspace,
								explicitRepos: seatLaunch.repos,
								companions: companionPaths,
							})
							.catch(() => {});
						return await runReplay([prepared.value.path, ...companions.map((c) => c.path)]);
					} finally {
						await worktrees.release(prepared.value).catch(() => {});
						for (const comp of companions) {
							await worktrees.release(comp).catch(() => {});
						}
						if (companionBase !== null) await worktrees.discardStale(companionBase).catch(() => {});
						await worktrees.discardStale(replayDir).catch(() => {});
					}
				}
				case "publish_evidence": {
					const published = await contract.publishEvidence(effect.ref);
					if (published.kind === "blocked_secrets") {
						return { kind: "action_blocked", targetKey: effect.targetKey, reason: `证据含疑似凭据：${published.reasons.join("；")}` };
					}
					return done(published.kind === "published" && !published.ok ? `证据包已发布但不齐全：${published.reasons.join("；")}` : null);
				}
				case "land_pr": {
					const outcome = await contract.landPr(effect.prRef, effect.issueRef, {
						pollSeconds: activePolicy.ciPollSeconds,
						timeoutSeconds: activePolicy.landTimeoutSeconds,
					});
					if (outcome.kind === "merged") {
						return done(null, { landed: { mergeCommit: outcome.head, prNumber: effect.prRef.number } });
					}
					if (outcome.kind === "conflict") {
						return done(describeLand(outcome), { conflictFiles: outcome.files });
					}
					return done(describeLand(outcome));
				}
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
						return done(null, { landTransitMerged: false });
					}
					if (outcome.kind === "merged") {
						return done(null, { landTransitMerged: true });
					}
					return done(describeTransitLand(outcome), { landTransitMerged: false });
				}
			}
		};

		const asTakeover = (request: SeatLaunchRequest): SeatLaunchRequest => {
			const { role, targetKey, worktreeSpec } = request;
			if (role === "lead") return request;
			const record = state.items[targetKey] ?? state.transit;
			const step: TakeoverStep = role === "review" ? { role, of: targetKey === state.transit.key ? "evidence" : "pull_request" } : { role };
			const takeover = planTakeover({
				step,
				targetKey,
				writableBranch: worktreeSpec.kind === "branch" ? worktreeSpec.branchName : null,
				tools: seatToolDefinitions(role).map((tool) => tool.name),
				stuck: record.stuck,
				executorOf: (next) => (leadTakesOver(record, next) ? "the lead agent, in a new session" : "a separate seat"),
			});
			const interrupted = record.takeover?.role === role ? { [role]: record.takeover.conversation } : {};
			return {
				...request,
				priorConversation: continuableConversation(interrupted, role, request.harness, repoKey(worktreeSpec.repo)),
				brief: async (worktree, companions) => `${await request.brief(worktree, companions)}\n\n${describeTakeover(takeover)}\n`,
				seatContext: async () => JSON.stringify({ ...(JSON.parse(await request.seatContext()) as Record<string, unknown>), takeover }),
			};
		};

		const withSharedNotes = (request: SeatLaunchRequest): SeatLaunchRequest => ({
			...request,
			brief: async (worktree, companions) =>
				`${await request.brief(worktree, companions)}\n\n${describeSharedNotes(await readSharedNotes(options.dataDir, agendaId), request.role)}\n`,
			seatContext: async () =>
				JSON.stringify({
					...(JSON.parse(await request.seatContext()) as Record<string, unknown>),
					sharedNotes: visibleNotes(await readSharedNotes(options.dataDir, agendaId), request.role),
				}),
			onShare: async (text) => {
				const { role, targetKey } = request;
				const saved = await appendSharedNote(options.dataDir, agendaId, { at: now(), role, targetKey, text });
				if (saved.ok) await emit("note_shared", text, targetKey, { role });
				return saved;
			},
		});

		const dispatch = async (g: TallyGraph, effect: ConductorEffect, activePolicy: ConductorPolicy): Promise<void> => {
			if (stopMode !== "none") return;
			inflight.set(effect.targetKey, effect.kind);
			if (effect.kind !== "launch_seat") {
				await emit(`${effect.kind}_started`, effect.mark, effect.targetKey);
				let rateLimited = false;
				const result = await runAction(g, effect, activePolicy).catch(async (error): Promise<EffectResult> => {
					if (isGitHubRateLimitError(error)) {
						rateLimited = true;
						pendingRateLimitedActionTarget = effect.targetKey;
						await recordGitHubError(error, "assess_error", effect.targetKey);
						if (effect.targetKey === state.transit.key) dirtyTransit = true;
						else dirtyItems.add(effect.targetKey);
						return {
							kind: "action_finished",
							targetKey: effect.targetKey,
							mark: effect.mark,
							note: null,
							action: effect.kind,
						};
					}
					return {
						kind: "action_finished",
						targetKey: effect.targetKey,
						mark: effect.mark,
						note: `${effect.kind} 失败：${message(error)}`,
						action: effect.kind,
					};
				});
				if (rateLimited) {
					inflight.delete(effect.targetKey);
					triggerWake();
					return;
				}
				if (pendingRateLimitedActionTarget === effect.targetKey) {
					pendingRateLimitedActionTarget = null;
				}
				await emit(
					`${effect.kind}_done`,
					result.kind === "action_finished" ? (result.note ?? "ok") : result.kind === "action_blocked" ? result.reason : result.kind,
					effect.targetKey,
				);
				inflight.delete(effect.targetKey);
				report(result);
				return;
			}
			const notLaunched = (result: EffectResult): void => {
				inflight.delete(effect.targetKey);
				report(result);
			};
			const failed = (error: string): void =>
				notLaunched({ kind: "launch_failed", targetKey: effect.targetKey, role: effect.role, mark: effect.mark, error });
			const takeover = effect.takeover === true;
			const built = await buildLaunchRequest(g, effect.targetKey, effect.role, effect.revision, effect.reason, takeover).catch(
				(error): Result<SeatLaunchRequest, string> => ({ ok: false, error: message(error) }),
			);
			if (!built.ok) {
				await emit("seat_launch_failed", built.error, effect.targetKey, { role: effect.role });
				failed(built.error);
				return;
			}
			const launched = await options.seatHost
				.launch(withSharedNotes(takeover ? asTakeover(built.value) : built.value), (seat, outcome, stopFailures = []) => {
					seats.delete(seat.seatId);
					inflight.delete(effect.targetKey);
					void emit(`seat_${outcome.kind}`, outcome.kind === "handed_off" ? outcome.handoff.kind : outcome.reason, seat.targetKey, {
						role: seat.role,
						seatId: seat.seatId,
						...(outcome.sessionId !== null ? { sessionId: outcome.sessionId } : {}),
					});
					void reportStopFailures(stopFailures, seat.targetKey);
					report({
						kind: "seat_finished",
						targetKey: effect.targetKey,
						seatId: seat.seatId,
						mark: effect.mark,
						role: seat.role,
						conversation: seatConversation(seat, outcome.sessionId),
						...(takeover ? { takeover: true as const } : {}),
						result: seatResult(outcome),
					});
				})
				.catch((error): SeatLaunchResult => ({ ok: false, error: message(error) }));
			if ("unpublished" in launched) {
				await emit("seat_unpublished", launched.error, effect.targetKey, { role: effect.role });
				notLaunched({ kind: "action_blocked", targetKey: effect.targetKey, reason: launched.error });
				return;
			}
			if (!launched.ok) {
				await emit("seat_launch_failed", launched.error, effect.targetKey, { role: effect.role });
				failed(launched.error);
				return;
			}
			if (displacing.has(effect.targetKey)) options.seatHost.displace(effect.targetKey, DISPLACED_REASON);
			const trackedSeat: ActiveSeat = { ...launched.value, ...(takeover ? { takeover: true as const } : {}) };
			seats.set(trackedSeat.seatId, trackedSeat);
			if (stopMode === "none") {
				state = withActiveSeats(state, seats, now());
				await persist(state);
			}
			const executor = `${takeover ? "lead takeover " : ""}via ${harnessOf(trackedSeat.harness).label(trackedSeat.harness)}`;
			await emit("seat_launched", `${effect.role} ${executor}`, effect.targetKey, {
				role: effect.role,
				...(takeover ? { takeover: true } : {}),
				seatId: trackedSeat.seatId,
				pid: trackedSeat.pid,
				worktree: trackedSeat.worktree,
				...(trackedSeat.sessionId !== null ? { sessionId: trackedSeat.sessionId } : {}),
			});
		};

		const releaseHeldTransitLocks = async (s: AgendaState, g: TallyGraph): Promise<void> => {
			if (!ownsClaim || s.transit.stage.kind === "done") return;
			try {
				const heldPrs = await contract.openHeldTransitPrs(g);
				if (heldPrs.length === 0) return;
				await contract.releaseTransitTransaction(heldPrs);
				await emit("transit_locks_released", heldPrs.map(refKey).join(", "), s.transit.key);
			} catch (error) {
				await emit("transit_locks_release_failed", message(error), s.transit.key);
			}
		};

		const findActiveLocalMergeQueueHolder = async (
			waitedPrs: readonly Ref[],
		): Promise<{ readonly rootKey: string; readonly prKey: string } | null> => {
			const waitedRepos = new Set<string>(waitedPrs.map((pr) => repoKey(pr.repo).toLowerCase()));
			if (waitedRepos.size === 0) return null;
			const poolLoaded = await loadPoolState(options.dataDir, now).catch(() => null);
			if (poolLoaded === null || !poolLoaded.ok) return null;
			for (const entry of poolLoaded.value.entries) {
				if (entry.status !== "running") continue;
				if (entry.rootKey.toLowerCase() === rootKey.toLowerCase()) continue;
				const otherRef = parseRef(entry.rootKey);
				if (otherRef === null) continue;
				const otherAgendaId = agendaIdForRef(otherRef);
				const lockHolder = await agendaLockHolder(options.dataDir, otherAgendaId).catch(() => null);
				if (lockHolder === null) continue;
				const otherStateLoaded = await loadAgendaState(options.dataDir, otherAgendaId).catch(() => null);
				const otherState = otherStateLoaded?.ok ? otherStateLoaded.value : null;
				if (otherState !== null && otherState.status !== "running") continue;
				const candidatePrs: Ref[] = [];
				const seenPrs = new Set<string>();
				const addCandidate = (pr: Ref): void => {
					if (!waitedRepos.has(repoKey(pr.repo).toLowerCase())) return;
					const key = refKey(pr).toLowerCase();
					if (seenPrs.has(key)) return;
					seenPrs.add(key);
					candidatePrs.push(pr);
				};
				if (otherState !== null) {
					if (otherState.transit.stage.kind === "waiting_merge_queue") {
						for (const entryText of otherState.transit.stage.prs) {
							const pr = parseLeadingPrRef(entryText);
							if (pr !== null) addCandidate(pr);
						}
					} else if (otherState.transit.stage.kind === "landing") {
						for (const prText of otherState.transit.stage.treePrs) {
							const pr = parseRef(prText);
							if (pr !== null) addCandidate(pr);
						}
					}
				}
				try {
					const otherGraph = await contract.loadGraph(otherRef);
					if (otherGraph.repos.some((r) => waitedRepos.has(repoKey(r).toLowerCase()))) {
						const held = await contract.openHeldTransitPrs(otherGraph);
						for (const pr of held) addCandidate(pr);
					}
				} catch {}
				for (const candidate of candidatePrs) {
					try {
						const watch =
							contract.prQueueWatch !== undefined
								? await contract.prQueueWatch(candidate)
								: { open: true, labels: await contract.prLabels(candidate) };
						if (watch.open && watch.labels.includes(MERGE_QUEUE_LABELS.processing)) {
							return { rootKey: entry.rootKey, prKey: refKey(candidate) };
						}
					} catch {}
				}
			}
			return null;
		};

		const normalizeEffectResult = (result: EffectResult): EffectResult => {
			if (result.kind !== "seat_finished") return result;
			const filedUpstream = pendingUpstreamByTarget.get(result.targetKey) ?? [];
			pendingUpstreamByTarget.delete(result.targetKey);
			if (result.role === "lead" && result.result.kind === "handed_off") {
				return { ...result, result: { ...result.result, seenNotices: [...seenNotices] } };
			}
			if (result.result.kind === "waiting_external_deps") {
				return { ...result, result: { ...result.result, waitingOn: mergeWaitingKeys(result.result.waitingOn, filedUpstream) } };
			}
			if (filedUpstream.length > 0 && result.result.kind === "handed_off") {
				return {
					...result,
					result: {
						...result.result,
						filedUpstream: filedUpstream.map((on) => ({ issue: graph?.integrationNode?.key ?? rootKey, on })),
					},
				};
			}
			return result;
		};

		const handleStopOrPause = async (): Promise<Result<DaemonResult, string>> => {
			const isPause = stopMode === "pause";
			state = pendingOrders.splice(0).reduce(applyOrder, state);
			await options.seatHost.cancelAll(isPause ? "" : "daemon received stop signal");
			state = applyPendingPrOpens(state);
			for (const direction of pendingDirections.splice(0)) state = applyDirection(state, direction, now());
			for (const result of results.splice(0)) state = applyResult(state, normalizeEffectResult(result), now());
			if (graph !== null) {
				await releaseHeldTransitLocks(state, graph);
			}
			if (!isPause && ownsClaim) {
				try {
					await contract.releaseClaim(options.rootRef, claimHolder);
					ownsClaim = false;
				} catch (error) {
					await emit("claim_release_failed", message(error), rootKey);
				}
			}
			state = { ...(isPause ? pauseAgenda(state, now()) : stopAgenda(state, now())), heldBy: undefined };
			await persist(state);
			await emit(isPause ? "daemon_paused" : "daemon_stopped", isPause ? "received pause signal" : "received signal");
			if (!isPause) {
				terminalHistory = { state, outcome: "stopped", reason: "received stop signal" };
			}
			return { ok: true, value: { state, exitCode: 0 } };
		};

		const applyLoadedGraph = (
			prevState: AgendaState,
			loadedGraph: TallyGraph,
			activePolicy: ConductorPolicy,
			isBootSync: boolean,
		): AgendaState => {
			const prevItemKeys = new Set(Object.keys(prevState.items));
			const treeKeys = new Set([...inTreeKeySet(loadedGraph)].map((key) => key.toLowerCase()));
			let next = declareWaits(
				syncGraph(prevState, loadedGraph, now()),
				declaredWaits(loadedGraph, loadedGraph.nodes, loadedGraph.rootDependsOn ?? []),
				treeKeys,
			);
			if (prevItemKeys.size === 0 && itemNodes(loadedGraph).some((node) => node.state === "OPEN")) {
				next = askForOrder(next, now());
			}
			const syncedItems = { ...next.items };
			for (const node of itemNodes(loadedGraph)) {
				const item = syncedItems[node.key];
				if (item === undefined) continue;
				const isNew = !prevItemKeys.has(node.key);
				if (node.state === "CLOSED" && (loadedGraph.rootState === "CLOSED" || item.stage.kind === "merged_to_transit")) {
					syncedItems[node.key] = reconcileItem(item, { kind: "closed" }, activePolicy, now());
					dirtyItems.delete(node.key);
					continue;
				}
				if (item.stage.kind === "merged_to_transit") {
					continue;
				}
				if (item.stage.kind === "done") {
					if (node.state === "OPEN") dirtyItems.add(node.key);
					continue;
				}
				if (isBootSync || isNew) {
					dirtyItems.add(node.key);
				}
			}
			next = { ...next, items: syncedItems };
			if (loadedGraph.rootState === "CLOSED") {
				next = {
					...next,
					graphErrors: [],
					transit: reconcileTransit(next.transit, { kind: "closed" }, activePolicy, now()),
				};
				waitingQueuePrs = [];
				dirtyTransit = false;
			} else if (isBootSync && unsettledItems(next).length === 0) {
				dirtyTransit = true;
			}
			return next;
		};

		const claimRecheckMs = (basePolicy.queueWaitStallTimeoutSeconds ?? 7200) * 1000;

		const noteHolder = async (claim: Claim): Promise<ClaimWait> => {
			if (state.heldBy?.id === claim.id) return state.heldBy;
			const at = now();
			const heldBy: ClaimWait = { id: claim.id, holder: describeClaim(claim), since: at, checkAt: at };
			state = { ...state, heldBy };
			await persist(state);
			await emit("claim_held", heldBy.holder, rootKey);
			return heldBy;
		};

		const recheckHolder = async (): Promise<void> => {
			try {
				const claim = await contract.readClaim(options.rootRef);
				if (claim !== null && !sameHolder(claim.holder, claimHolder) && (await contract.issueState(options.rootRef)) !== "CLOSED") {
					await noteHolder(claim);
					return;
				}
				state = { ...state, heldBy: undefined };
				needGraphReload = true;
			} catch (error) {
				await emit("claim_check_failed", message(error), rootKey);
			}
		};

		for (;;) {
			wakeup = Promise.withResolvers<void>();
			if (stopMode !== "none") return await handleStopOrPause();
			state = pendingOrders.splice(0).reduce(applyOrder, state);
			for (const direction of pendingDirections.splice(0)) {
				state = applyDirection(state, direction, now());
				readFailures.delete(direction.targetKey);
				reloadGraphNextTick = true;
				if (direction.targetKey === graphKey(rootKey)) {
					graphUnverified = true;
					if (state.heldBy !== undefined) state = { ...state, heldBy: { ...state.heldBy, checkAt: now() + claimRecheckMs } };
				}
				if (!(direction.targetKey in state.items)) dirtyTransit = true;
			}
			if (reloadGraphNextTick) needGraphReload = true;
			reloadGraphNextTick = false;
			if (state.heldBy !== undefined && !options.once) await recheckHolder();
			if (state.heldBy !== undefined && !options.once && now() < state.heldBy.checkAt) {
				await Promise.race([wakeup.promise, Bun.sleep(basePolicy.recomputeIntervalSeconds * 1000)]);
				continue;
			}
			if (state.lead.retryAt !== null && state.lead.retryAt <= now()) state = { ...state, lead: { ...state.lead, retryAt: null } };

			const fromExternalTimer = wokeFromExternalTimer;
			wokeFromExternalTimer = false;
			const deferForRateLimit = Math.max(0, rateLimitUntilMs - now()) > 0;
			let unreadable = deferForRateLimit ? 1 : 0;
			let rateLimitHitThisTick = deferForRateLimit;
			let tickCache: TickCache | undefined;

			const shouldLoadGraph = !rateLimitHitThisTick && (graph === null || needInitialSync || needGraphReload);
			if (shouldLoadGraph) {
				const isBootSync = needInitialSync;
				tickCache = createTickCache();
				try {
					const loadedGraph = await contract.loadGraph(options.rootRef, tickCache);
					const claimErrors: string[] = [];
					if (!options.once && loadedGraph.rootState !== "CLOSED") {
						const outcome = await contract.acquireClaim(options.rootRef, claimHolder);
						ownsClaim = outcome.kind === "acquired" || outcome.kind === "already";
						if (outcome.kind === "acquired") await emit("claim_acquired", describeClaim(outcome.claim), loadedGraph.rootKey);
						if (outcome.kind === "held") {
							const { checkAt } = await noteHolder(outcome.claim);
							if (now() < checkAt) {
								reloadGraphNextTick = true;
								continue;
							}
							claimErrors.push(`中转根由他人持有，需要核实持有者是否仍在工作：${describeClaim(outcome.claim)}`);
						}
						if (outcome.kind === "changed") throw new Error(`claim on ${rootKey} changed while acquiring it`);
					}
					let parsedRootMetaValue: IssueConductorMeta | null = null;
					const configErrors: string[] = [];
					if (loadedGraph.rootBody !== undefined) {
						const parsedRootMeta = parseIssueConductorMeta(loadedGraph.rootBody);
						if (!parsedRootMeta.ok) {
							configErrors.push(`invalid tally-conductor metadata on ${loadedGraph.rootKey}: ${parsedRootMeta.error}`);
						} else {
							parsedRootMetaValue = parsedRootMeta.value;
						}
					}
					const targetWorkspace = effectiveCliLaunch.workspace ?? parsedRootMetaValue?.workspace ?? baseConfigLaunch.workspace;
					let nextWorkspaceConfig: WorkspaceConductorConfig | null = null;
					if (targetWorkspace !== null) {
						const wsLoaded = await loadWorkspaceConductorConfig(targetWorkspace);
						if (wsLoaded.ok) nextWorkspaceConfig = wsLoaded.value;
						else configErrors.push(wsLoaded.error);
					}
					let nextTransitAutoReplayOverride: boolean | undefined;
					if (loadedGraph.integrationNode?.body !== undefined) {
						const parsedIntMeta = parseIssueConductorMeta(loadedGraph.integrationNode.body);
						if (!parsedIntMeta.ok) {
							configErrors.push(`invalid tally-conductor metadata on ${loadedGraph.integrationNode.key}: ${parsedIntMeta.error}`);
						} else if (effectiveCliLaunch.autoReplayEvidence === undefined) {
							let intWsAutoReplay: boolean | undefined;
							if (
								parsedIntMeta.value !== null &&
								parsedIntMeta.value.workspace !== null &&
								expandPath(parsedIntMeta.value.workspace) !== (targetWorkspace !== null ? expandPath(targetWorkspace) : null)
							) {
								const intWsLoaded = await loadWorkspaceConductorConfig(parsedIntMeta.value.workspace);
								if (!intWsLoaded.ok) {
									configErrors.push(intWsLoaded.error);
								} else {
									intWsAutoReplay = intWsLoaded.value?.autoReplayEvidence;
								}
							}
							if (parsedIntMeta.value?.autoReplayEvidence !== undefined) {
								nextTransitAutoReplayOverride = parsedIntMeta.value.autoReplayEvidence;
							} else if (intWsAutoReplay !== undefined) {
								nextTransitAutoReplayOverride = intWsAutoReplay;
							}
						}
					}
					if (configErrors.length > 0) {
						const joinedError = configErrors.join("；");
						if (lastMetaError !== joinedError) {
							lastMetaError = joinedError;
							await emit("meta_error", joinedError, loadedGraph.rootKey);
						}
					} else {
						lastMetaError = null;
						activeWorkspaceConfig = nextWorkspaceConfig;
						transitAutoReplayOverride = nextTransitAutoReplayOverride;
						rootEffectiveLaunch = expandLaunchPaths(
							mergeAgendaLaunch(
								applyMetaToLaunch(applyWorkspaceConfigToLaunch(baseConfigLaunch, activeWorkspaceConfig), parsedRootMetaValue),
								effectiveCliLaunch,
							),
						);
					}
					const addedErrors = [...claimErrors, ...configErrors];
					const effectiveGraph: TallyGraph =
						addedErrors.length > 0 ? { ...loadedGraph, lintErrors: [...loadedGraph.lintErrors, ...addedErrors] } : loadedGraph;
					graph = effectiveGraph;
					needInitialSync = false;
					needGraphReload = false;
					graphUnverified = false;
					const activePolicy = policyWithLaunch(basePolicy, rootEffectiveLaunch);
					if (isBootSync) state = await takeQueued(state);
					state = applyLoadedGraph(
						{ ...state, launch: rootEffectiveLaunch, cliLaunch: effectiveCliLaunch },
						effectiveGraph,
						activePolicy,
						isBootSync,
					);
				} catch (error) {
					unreadable += 1;
					if (await recordGitHubError(error, "graph_error")) rateLimitHitThisTick = true;
					if (graph === null && unreadableTargets.length > 0) graph = unreadableGraph(options.rootRef);
				}
			}

			if (stopMode !== "none") return await handleStopOrPause();

			if (graph !== null) {
				const activePolicy = policyWithLaunch(basePolicy, rootEffectiveLaunch);
				let s: AgendaState = applyPendingPrOpens({ ...state, launch: rootEffectiveLaunch });

				const filed = applyPendingFiledNodes(s, graph, activePolicy);
				s = filed.state;
				graph = filed.graph;
				for (const warning of filed.warnings) {
					await emit(warning.kind, warning.detail, s.transit.key, warning.data);
				}
				while (pendingUpstreamFiledCount > 0) {
					s = recordUpstreamFiled(s, now());
					pendingUpstreamFiledCount -= 1;
				}

				const drained = results.splice(0);
				for (const result of drained) {
					const effectiveResult = normalizeEffectResult(result);
					const arranging = awaitsArrangement(s);
					s = applyResult(s, effectiveResult, now());
					if (result.targetKey === s.lead.key) {
						if (arranging && !awaitsArrangement(s)) graphUnverified = true;
						seatFiledIssue.delete(result.targetKey);
						reloadGraphNextTick = true;
						triggerWake();
						if (s.lead.rounds >= LEAD_STUCK_ROUNDS) {
							const next = s.lead.retryAt === null ? "" : `，${new Date(s.lead.retryAt).toISOString()} 再次处理`;
							await emit(
								"lead_stuck",
								`主席位已连续处理 ${s.lead.rounds} 轮，同样的问题仍未解决${next}：${openProblems(s)
									.map((p) => `${p.targetKey}：${p.reason}`)
									.join("；")}`,
								s.lead.key,
							);
						}
						continue;
					}
					if (result.kind === "seat_finished") {
						const filedViaTool = seatFiledIssue.delete(result.targetKey);
						if (result.targetKey === s.transit.key) {
							if (result.result.kind === "handed_off") {
								if (!filedViaTool) {
									if (result.role === "ci_fix") needGraphReload = true;
									dirtyTransit = true;
								}
							} else if (result.result.kind !== "waiting_external_deps" && s.transit.stage.kind !== "blocked") {
								dirtyTransit = true;
							} else if (result.result.kind === "waiting_external_deps") {
								dirtyTransit = false;
								waitingQueuePrs = [];
							}
						} else if (result.result.kind === "waiting_external_deps") {
							dirtyItems.delete(result.targetKey);
						} else if (s.items[result.targetKey]?.stage.kind !== "blocked") {
							dirtyItems.add(result.targetKey);
						}
					} else if (result.kind === "launch_failed") {
						if (result.targetKey === s.transit.key) dirtyTransit = true;
						else dirtyItems.add(result.targetKey);
					} else if (result.kind === "action_finished") {
						if (result.action === "land_pr") {
							if (result.landed !== undefined) {
								const item = s.items[result.targetKey];
								if (item !== undefined) {
									s = {
										...s,
										items: {
											...s.items,
											[result.targetKey]: reconcileItem(
												item,
												{
													kind: "merged_to_transit",
													mergeCommit: result.landed.mergeCommit,
													prNumber: result.landed.prNumber,
													mergedAt: new Date(now()).toISOString(),
												},
												activePolicy,
												now(),
											),
										},
									};
								}
								if (unsettledItems(s).length === 0) dirtyTransit = true;
							} else if (result.conflictFiles !== undefined) {
								const item = s.items[result.targetKey];
								const headKey = item?.prHead ?? "-";
								if (item !== undefined && landConflictDispatchedHead.get(result.targetKey) !== headKey) {
									landConflictDispatchedHead.set(result.targetKey, headKey);
									s = {
										...s,
										items: {
											...s.items,
											[result.targetKey]: markItemConflict(item, result.conflictFiles, activePolicy, now()),
										},
									};
								} else {
									dirtyItems.add(result.targetKey);
								}
							} else {
								dirtyItems.add(result.targetKey);
							}
						} else if (result.action === "land_transit") {
							if (result.landTransitMerged === true) needGraphReload = true;
							dirtyTransit = true;
						} else if (result.action === "release_queue_transaction") {
							const isStandaloneBug = hasBugLabel(graph.rootLabels) && !graph.isTree;
							const breakReason =
								result.note === null && s.transit.stage.kind !== "done"
									? acceptanceCircuitBreakReason(s.transit, activePolicy, { isStandaloneBug })
									: null;
							if (breakReason !== null) {
								s = {
									...s,
									transit: {
										...s.transit,
										stage: { kind: "blocked", reason: breakReason },
										revision: s.transit.revision + 1,
										updatedAt: now(),
									},
								};
								dirtyTransit = false;
							} else {
								dirtyTransit = true;
							}
						} else if (result.action === "begin_queue_transaction") {
							if (result.note === null) queueAcquisitionStep = 0;
							dirtyTransit = true;
						} else if (result.targetKey === s.transit.key) {
							dirtyTransit = true;
						}
					}
				}

				if (needGraphReload && !rateLimitHitThisTick) {
					tickCache = createTickCache();
					try {
						const loadedGraph = await contract.loadGraph(options.rootRef, tickCache);
						graph = loadedGraph;
						needGraphReload = false;
						graphUnverified = false;
						s = applyLoadedGraph(s, graph, activePolicy, false);
					} catch (error) {
						unreadable += 1;
						if (await recordGitHubError(error, "graph_error")) rateLimitHitThisTick = true;
					}
				}

				if (fromExternalTimer && drained.length === 0 && !rateLimitHitThisTick) {
					const pausedSoFarMs = rateLimitedSince !== null ? Math.max(0, now() - rateLimitedSince) : 0;
					const effectiveElapsedMs = Math.max(0, now() - lastProgressAt(s) - pausedSoFarMs);
					const itemDeadlineReached = effectiveElapsedMs >= activePolicy.waitStallTimeoutSeconds * 1000;
					const queueThresholdMs = (activePolicy.queueWaitStallTimeoutSeconds ?? 7200) * 1000;
					const queueDeadlineReached = effectiveElapsedMs >= queueThresholdMs;

					for (const item of Object.values(s.items)) {
						if (rateLimitHitThisTick) break;
						if (item.stage.kind !== "waiting_mergeable" || item.prRef === null || inflight.has(item.key)) continue;
						try {
							const mergeable = await contract.prMergeable(item.prRef);
							if (mergeable !== "UNKNOWN" || itemDeadlineReached) {
								dirtyItems.add(item.key);
							}
						} catch (error) {
							unreadable += 1;
							if (await recordGitHubError(error, "assess_error", item.key)) rateLimitHitThisTick = true;
						}
					}

					if (!rateLimitHitThisTick && s.transit.stage.kind === "waiting_ci" && !inflight.has(s.transit.key)) {
						if (itemDeadlineReached) {
							dirtyTransit = true;
						} else {
							const classified = classifyWaitingCiReasons(s.transit.stage.reasons);
							if (classified.hasUnrecognized || (classified.mergeablePrs.length === 0 && classified.ciPrs.length === 0)) {
								dirtyTransit = true;
							} else {
								for (const entry of classified.mergeablePrs) {
									if (entry.expected === "MERGEABLE") {
										dirtyTransit = true;
										break;
									}
									try {
										const mergeable = await contract.prMergeable(entry.pr);
										if (mergeable !== entry.expected) {
											dirtyTransit = true;
											break;
										}
									} catch (error) {
										unreadable += 1;
										if (await recordGitHubError(error, "assess_error", s.transit.key)) rateLimitHitThisTick = true;
										break;
									}
								}
								if (!dirtyTransit && !rateLimitHitThisTick && classified.ciPrs.length > 0) {
									if (contract.prLightProbe === undefined) {
										dirtyTransit = true;
									} else {
										for (const prRef of classified.ciPrs) {
											try {
												const delta = await contract.prLightProbe(prRef, { includeChecks: true });
												const snap = delta.snapshot;
												const waitedPending = classified.pendingByPr.get(refKey(prRef).toLowerCase());
												const missingWaitedPending =
													waitedPending !== undefined &&
													snap !== null &&
													snap.checks !== null &&
													[...waitedPending].some((name) => !snap.checks!.pendingChecks.includes(name));
												if (
													delta.kind === "changed" ||
													snap === null ||
													snap.state !== "OPEN" ||
													snap.mergeable === "CONFLICTING" ||
													snap.checks === null ||
													snap.checks.failedChecks.length > 0 ||
													snap.checks.pendingChecks.length === 0 ||
													missingWaitedPending
												) {
													dirtyTransit = true;
													break;
												}
											} catch (error) {
												unreadable += 1;
												if (await recordGitHubError(error, "assess_error", s.transit.key)) rateLimitHitThisTick = true;
												break;
											}
										}
									}
								}
							}
						}
					} else if (!rateLimitHitThisTick && s.transit.stage.kind === "waiting_merge_queue" && !inflight.has(s.transit.key)) {
						if (queueDeadlineReached) {
							dirtyTransit = true;
						} else if (
							waitingQueuePrs.length > 0 &&
							waitingQueuePrs.every((p) => p.mode === "label" && (p.state === "queued_for_turn" || p.state === "ready"))
						) {
							for (const waited of waitingQueuePrs) {
								try {
									if (contract.prLightProbe !== undefined) {
										const delta = await contract.prLightProbe(waited.pr, { includeChecks: false });
										const snap = delta.snapshot;
										if (snap === null || snap.state !== "OPEN" || !labelsStillMatchQueueState(waited.state, snap.labels)) {
											dirtyTransit = true;
											break;
										}
									} else {
										const watch =
											contract.prQueueWatch !== undefined
												? await contract.prQueueWatch(waited.pr)
												: { open: true, labels: await contract.prLabels(waited.pr) };
										if (!watch.open || !labelsStillMatchQueueState(waited.state, watch.labels)) {
											dirtyTransit = true;
											break;
										}
									}
								} catch (error) {
									unreadable += 1;
									if (await recordGitHubError(error, "assess_error", s.transit.key)) rateLimitHitThisTick = true;
									break;
								}
							}
						} else {
							dirtyTransit = true;
						}
					}

					if (
						!rateLimitHitThisTick &&
						LOCKED_WORK.has(s.transit.stage.kind) &&
						inflight.has(s.transit.key) &&
						now() - leasesCheckedAt >= LEASE_CHECK_INTERVAL_MS
					) {
						try {
							const renewed = await contract.renewTransitLeases(graph);
							leasesCheckedAt = now();
							if (renewed.length > 0) await emit("transit_leases_renewed", renewed.map(refKey).join(", "), s.transit.key);
						} catch (error) {
							unreadable += 1;
							if (await recordGitHubError(error, "assess_error", s.transit.key)) rateLimitHitThisTick = true;
						}
					}

					const evidencePr = evidencePrOf(graph, s.transit);
					const evidenceSeatRunning = [...seats.values()].some((seat) => seat.targetKey === s.transit.key);
					if (evidencePr !== null && evidenceSeatRunning && !rateLimitHitThisTick) {
						try {
							if ((await contract.prMergeable(evidencePr)) === "CONFLICTING") {
								const reason = `中转 PR ${refKey(evidencePr)} 已与目标分支冲突，解决冲突会改变补丁，本轮证据将失效；先解决冲突再采证`;
								await emit("evidence_outdated", reason, s.transit.key);
								await options.seatHost.cancelAll(reason, s.transit.key);
							}
						} catch (error) {
							unreadable += 1;
							if (await recordGitHubError(error, "assess_error", s.transit.key)) rateLimitHitThisTick = true;
						}
					}
				}

				const activeGraph = graph;
				const gated = activeGraph.rootState !== "CLOSED" && s.graphErrors.length === 0;
				if (gated && !rateLimitHitThisTick) {
					try {
						s = await reviewOrder(s, activeGraph, tickCache);
					} catch (error) {
						unreadable += 1;
						if (await recordGitHubError(error, "assess_error")) rateLimitHitThisTick = true;
					}
				}
				let landAssessed = false;
				let landingUnread = false;
				const readLanding = async (): Promise<void> => {
					if (partlyLanded || landingUnread) return;
					try {
						partlyLanded = await contract.landingStarted(activeGraph);
					} catch (error) {
						landingUnread = true;
						unreadable += 1;
						if (await recordGitHubError(error, "assess_error", s.transit.key)) rateLimitHitThisTick = true;
					}
				};
				const heldNow = async (current: AgendaState): Promise<AgendaState> => {
					if (!gated) return current;
					const closedNodes = activeGraph.nodes.filter((node) => node.state === "CLOSED").map((node) => node.key);
					const landing = landUnderway && !landAssessed ? [current.transit.key] : [];
					const busy = new Set([...inflight.keys(), ...closedNodes, ...landing]);
					const held = applyHolds(current, closedKeys(), busy, now());
					if (held.transit.stage.kind !== "waiting_external_deps" || busy.has(current.transit.key)) return held;
					await readLanding();
					return partlyLanded ? applyHolds(current, closedKeys(), busy, now(), true) : held;
				};
				const running = [...inflight].flatMap(([key, kind]) => (kind === "launch_seat" && key !== s.lead.key ? [key] : []));
				let displaced = gated ? displacedTargets(s, closedKeys(), running) : [];
				if (displaced.includes(s.transit.key)) {
					await readLanding();
					if (partlyLanded || landingUnread) displaced = displaced.filter((key) => key !== s.transit.key);
				}
				displacing = new Set(displaced);
				for (const key of displaced) options.seatHost.displace(key, DISPLACED_REASON);
				const assessedItems = new Set<string>();
				for (;;) {
					s = await heldNow(s);
					for (const { key, stage } of Object.values(s.items)) {
						if (stage.kind === "waiting_external_deps" || (stage.kind === "pending_deps" && stage.waitingOn.length > 0))
							dirtyItems.delete(key);
						else if (stage.kind === "pending_deps") dirtyItems.add(key);
					}
					if (s.graphErrors.length > 0 || rateLimitHitThisTick) break;
					const toAssess = itemNodes(activeGraph).filter((n) => dirtyItems.has(n.key) && !assessedItems.has(n.key));
					if (toAssess.length === 0) break;
					tickCache ??= createTickCache();
					const items = { ...s.items };
					for (const node of toAssess) {
						if (rateLimitHitThisTick) break;
						assessedItems.add(node.key);
						const item = items[node.key];
						if (item === undefined) {
							dirtyItems.delete(node.key);
							continue;
						}
						try {
							const assessment = await contract.assessItem(node, item.prRef, tickCache);
							items[node.key] = reconcileItem(item, assessment, activePolicy, now());
							dirtyItems.delete(node.key);
						} catch (error) {
							unreadable += 1;
							if (await recordGitHubError(error, "assess_error", node.key)) rateLimitHitThisTick = true;
						}
					}
					s = { ...s, items };
				}
				s = dropNeedlessArrangement(s);

				const unmerged = unsettledItems(s);
				if (unmerged.length > 0) {
					s = { ...s, transit: reconcileTransit(s.transit, { kind: "waiting_items", unmerged }, activePolicy, now()) };
					waitingQueuePrs = [];
					queueAcquisitionStep = null;
					lastWaitingCiKey = null;
					unchangedWaitingCiPolls = 0;
					dirtyTransit = false;
				} else if (s.graphErrors.length === 0) {
					if (s.transit.stage.kind === "waiting_items") {
						s = await heldNow({
							...s,
							transit: reconcileTransit(s.transit, { kind: "waiting_items", unmerged: [] }, activePolicy, now()),
						});
					}
					if (s.transit.stage.kind === "waiting_external_deps") {
						waitingQueuePrs = [];
						dirtyTransit = false;
					} else {
						if (s.transit.stage.kind === "waiting_items") dirtyTransit = true;
						if (dirtyTransit && !rateLimitHitThisTick) {
							try {
								const assessment: TransitAssessment = await contract.assessTransit(graph, tickCache);
								dirtyTransit = false;
								landAssessed = results.length === 0 && !inflight.has(s.transit.key);
								waitingQueuePrs = assessment.kind === "waiting_merge_queue" ? assessment.prs : [];
								const isStandaloneBug = hasBugLabel(graph.rootLabels) && !graph.isTree;
								const mayBreak = assessment.kind === "needs_evidence" || assessment.kind === "evidence_replayable";
								const breakReason =
									mayBreak && s.transit.stage.kind !== "done"
										? acceptanceCircuitBreakReason(s.transit, activePolicy, { isStandaloneBug })
										: null;
								const openHeld = breakReason !== null ? await contract.openHeldTransitPrs(graph).catch(() => []) : [];
								const transitPolicy =
									transitAutoReplayOverride !== undefined
										? { ...activePolicy, autoReplayEvidence: transitAutoReplayOverride }
										: activePolicy;
								const nextTransit = reconcileTransit(s.transit, assessment, transitPolicy, now(), {
									isStandaloneBug,
									...(breakReason !== null ? { releaseQueuePrs: openHeld } : {}),
								});
								if (nextTransit.stage.kind === "waiting_ci") {
									const ciKey = `${nextTransit.openPrHeads ?? "-"}|${nextTransit.stage.reasons.join("|")}`;
									if (ciKey === lastWaitingCiKey) {
										unchangedWaitingCiPolls += 1;
									} else {
										lastWaitingCiKey = ciKey;
										unchangedWaitingCiPolls = 0;
									}
								} else {
									lastWaitingCiKey = null;
									unchangedWaitingCiPolls = 0;
								}
								if (nextTransit.stage.kind !== "waiting_merge_queue" && nextTransit.stage.kind !== "beginning_queue_transaction") {
									queueAcquisitionStep = null;
								}
								s = { ...s, transit: nextTransit };
								if (
									breakReason !== null &&
									(nextTransit.stage.kind === "blocked" || nextTransit.stage.kind === "releasing_queue_transaction")
								) {
									const breakKey = `${s.transit.acceptanceCycles}:${s.transit.dynamicFindings}:${breakReason}`;
									if (circuitBreakEmittedForKey !== breakKey) {
										circuitBreakEmittedForKey = breakKey;
										await emit("acceptance_circuit_broken", breakReason, s.transit.key, {
											acceptanceCycles: s.transit.acceptanceCycles,
											dynamicFindings: s.transit.dynamicFindings,
											dynamicFindingsByRepo: s.transit.dynamicFindingsByRepo,
											isStandaloneBug,
											releasingPrs: openHeld.map(refKey),
										});
									}
								}
							} catch (error) {
								unreadable += 1;
								if (await recordGitHubError(error, "assess_error", s.transit.key)) rateLimitHitThisTick = true;
							}
							const assessed = s;
							s = await heldNow(assessed);
							if (s.transit !== assessed.transit) {
								waitingQueuePrs = [];
								queueAcquisitionStep = null;
								if (!options.once && !landingUnread) await releaseHeldTransitLocks(s, graph);
							}
						}
					}
				}

				if (!rateLimitHitThisTick && unreadable === 0 && rateLimitedSince !== null && pendingRateLimitedActionTarget === null) {
					const pausedMs = Math.max(0, now() - rateLimitedSince);
					s = shiftWaitTimestamps(s, pausedMs);
					rateLimitedSince = null;
					rateLimitStreak = 0;
				}

				lastTickUnreadable = unreadable;
				if (s.transit.stage.kind !== lastRecordedTransitStage) {
					const prevStage = lastRecordedTransitStage;
					lastRecordedTransitStage = s.transit.stage.kind;
					await emit("transit_stage_changed", `${prevStage} -> ${s.transit.stage.kind}`, s.transit.key, {
						from: prevStage,
						to: s.transit.stage.kind,
					});
				}
				s = withActiveSeats(s, seats, now());
				if (unreadable === 0) readFailures.clear();
				s = applyUnreadableTargets(s);
				let status = deriveAgendaStatus(s, graph, activePolicy, inflight);
				const unsettled =
					unreadable > 0 || results.length > 0 || pendingFiledNodes.length > 0 || pendingPrOpens.length > 0 || pendingDirections.length > 0;
				if (!unsettled && !options.once) {
					if (status === "waiting_external_deps") {
						const closedBefore = closedKeys().size;
						await readPrerequisites(s, await loadPoolSnapshot(options.dataDir), "all").catch(() => {});
						if (closedKeys().size > closedBefore) {
							status = "running";
							triggerWake();
						}
					} else if (status === "idle") {
						s = blockTarget(s, s.transit.key, "没有任何可执行的步骤，也没有正在等待的对象", now());
					}
				}
				s = { ...s, status: status === "idle" || (status === "waiting_external_deps" && unsettled) ? "running" : status };
				if (s.status === "running" && !unsettled && !options.once) {
					const stall = detectWaitStall(s, graph, activePolicy, inflight, now());
					if (stall !== null) {
						let deferredByActiveHolder = false;
						if (stall.stage === "waiting_merge_queue") {
							const waitedRefs: Ref[] =
								waitingQueuePrs.length > 0
									? waitingQueuePrs.map((p) => p.pr)
									: stall.prs.flatMap((text) => {
											const parsed = parseLeadingPrRef(text);
											return parsed !== null ? [parsed] : [];
										});
							const activeHolder = await findActiveLocalMergeQueueHolder(waitedRefs);
							if (activeHolder !== null) {
								deferredByActiveHolder = true;
								s = resumeWaitTimestamps(s, now());
								state = s;
								await emit(
									"wait_stall_deferred",
									`deferred wait_stalled for waiting_merge_queue: ${activeHolder.prKey} holds ${MERGE_QUEUE_LABELS.processing} for active local agenda ${activeHolder.rootKey}`,
									stall.targetKey,
									{
										stage: stall.stage,
										holderAgenda: activeHolder.rootKey,
										holderPr: activeHolder.prKey,
										stalledSeconds: stall.stalledSeconds,
										thresholdSeconds: stall.thresholdSeconds,
									},
								);
								await persist(s);
							}
						}
						if (!deferredByActiveHolder) {
							s = escalateWaitStall(s, stall, now());
							await emit("wait_stalled", stall.reason, stall.targetKey, {
								stage: stall.stage,
								prs: stall.prs,
								reasons: stall.reasons,
								stalledSeconds: stall.stalledSeconds,
								thresholdSeconds: stall.thresholdSeconds,
								lastProgressAt: stall.lastProgressAt,
							});
						}
					}
				}
				state = s;
				if (landAssessed || (results.length === 0 && !dirtyTransit && !inflight.has(s.transit.key))) landUnderway = false;
				armLeadTimer(s.lead.retryAt);
				const problems = openProblems(s);
				for (const key of [...announcedProblems.keys()]) {
					if (!problems.some((p) => p.targetKey === key)) announcedProblems.delete(key);
				}
				for (const { targetKey, reason } of problems) {
					if (announcedProblems.get(targetKey) === reason) continue;
					announcedProblems.set(targetKey, reason);
					await emit("problem_opened", reason, targetKey);
				}
				const problemKeys = problems.length === 0 ? null : problems.map((p) => p.targetKey).join(",");
				if (problemKeys !== null && problemKeys !== locksReleasedFor && !options.once) await releaseHeldTransitLocks(s, graph);
				locksReleasedFor = problemKeys;
				if (stopMode !== "none") return await handleStopOrPause();
				if (s.status === "completed") {
					await options.seatHost.cancelAll("agenda completed");
					discarded = await options.seatHost.discardAgenda(agendaId).catch((error) => ({ unpublished: [], failures: [message(error)] }));
					if (discarded.unpublished.length > 0) {
						for (const kept of discarded.unpublished) await emit("seat_unpublished", describeUnpublished(kept));
						await reportStopFailures(discarded.failures);
						const reason = discarded.unpublished.map((kept) => describeBlocked(kept, false)).join("；");
						state = { ...markUnpublished(s, s.transit.key, reason), status: "running" };
						await persist(state);
						if (options.once) return { ok: true, value: { state, exitCode: 1 } };
						continue;
					}
					notesFailure = await publishSharedNotes({
						dataDir: options.dataDir,
						agendaId,
						root: options.rootRef,
						post: contract.postComment,
					});
					if (notesFailure !== null) await emit("shared_notes_unpublished", notesFailure, rootKey);
					try {
						await contract.clearClosedClaim(options.rootRef);
					} catch (error) {
						await emit("claim_release_failed", message(error), rootKey);
					}
					await emit("daemon_completed", `agenda ${rootKey} completed`);
					completed = true;
					terminalHistory = { state: s, outcome: "completed", reason: null };
					return { ok: true, value: { state: s, exitCode: 0 } };
				}
				if (s.status === "waiting_external_deps") {
					if (!options.once) {
						await releaseHeldTransitLocks(s, graph);
					}
					await persist(s);
					await emit(
						"daemon_waiting_external_deps",
						`agenda ${rootKey} waiting on external dependencies: ${parkedOn(s).join(", ")}`,
						undefined,
						{ waitingOn: parkedOn(s) },
					);
					exitedWaitingExternalDeps = !options.once;
					return { ok: true, value: { state: s, exitCode: 0 } };
				}
				if (options.once) {
					await persist(s);
					return { ok: true, value: { state: s, exitCode: problems.length > 0 ? 1 : 0 } };
				}
				const stale = new Set(results.map((r) => r.targetKey));
				const plannedEffects =
					rateLimitHitThisTick || graphUnverified
						? []
						: planEffects(s, graph, activePolicy, inflight).filter((e) => !stale.has(e.targetKey));
				await persist(s);
				for (const effect of plannedEffects) {
					if (effect.kind === "land_transit") {
						if (pendingOrders.length > 0) continue;
						landUnderway = true;
					}
					void dispatch(graph, effect, activePolicy);
				}
			} else {
				lastTickUnreadable = unreadable;
			}

			if (results.length === 0 && pendingFiledNodes.length === 0 && pendingPrOpens.length === 0 && stopMode === "none") {
				const activePolicy = policyWithLaunch(basePolicy, rootEffectiveLaunch);
				const hasWaitingMergeable = Object.values(state.items).some(
					(item) => item.stage.kind === "waiting_mergeable" && !inflight.has(item.key),
				);
				const hasTransitExternalWait =
					(state.transit.stage.kind === "waiting_ci" || state.transit.stage.kind === "waiting_merge_queue") &&
					!inflight.has(state.transit.key);
				const needRetry = graph === null || needInitialSync || needGraphReload || lastTickUnreadable > 0 || state.heldBy !== undefined;
				const rateLimitRemainingMs = Math.max(0, rateLimitUntilMs - now());
				if (rateLimitRemainingMs > 0) {
					const sleepTargetUntil = rateLimitUntilMs;
					const winner = await Promise.race([
						wakeup.promise.then(() => "wake" as const),
						Bun.sleep(rateLimitRemainingMs).then(() => "timer" as const),
					]);
					if (winner === "timer" && rateLimitUntilMs === sleepTargetUntil) {
						rateLimitUntilMs = 0;
					}
					wokeFromExternalTimer = winner === "timer";
				} else if (needRetry) {
					const winner = await Promise.race([
						wakeup.promise.then(() => "wake" as const),
						Bun.sleep(activePolicy.recomputeIntervalSeconds * 1000).then(() => "timer" as const),
					]);
					wokeFromExternalTimer = winner === "timer";
				} else if (hasWaitingMergeable || hasTransitExternalWait) {
					const thresholdMs =
						!hasWaitingMergeable && state.transit.stage.kind === "waiting_merge_queue"
							? (activePolicy.queueWaitStallTimeoutSeconds ?? 7200) * 1000
							: activePolicy.waitStallTimeoutSeconds * 1000;
					const elapsedMs = Math.max(0, now() - lastProgressAt(state));
					const remainingWaitStallMs = Math.max(10, thresholdMs - elapsedMs);
					const pollSeconds = Math.min(activePolicy.ciPollSeconds, activePolicy.recomputeIntervalSeconds);
					const rem = currentRateLimitRemaining();
					const lowQuota = rem !== null && rem <= lowRateLimitThreshold;
					let baseSleepMs = pollSeconds * 1000;
					if (lowQuota) {
						if (!lowRateLimitWarned) {
							lowRateLimitWarned = true;
							await emit(
								"rate_limit_low",
								`GitHub API remaining quota low (${rem} <= ${lowRateLimitThreshold}); throttling poll interval`,
								undefined,
								{ remaining: rem, threshold: lowRateLimitThreshold },
							);
						}
						const throttleMs =
							rem === 0
								? rateLimitBaseMs
								: Math.max(
										activePolicy.recomputeIntervalSeconds * 1000,
										Math.min(rateLimitBaseMs, activePolicy.recomputeIntervalSeconds * 2000),
									);
						baseSleepMs = Math.max(baseSleepMs, throttleMs);
					} else {
						lowRateLimitWarned = false;
						if (
							!hasWaitingMergeable &&
							state.transit.stage.kind === "waiting_merge_queue" &&
							queueAcquisitionStep !== null &&
							rateLimitStreak === 0
						) {
							if (queueAcquisitionStep < queueAcquisitionSchedule.length) {
								const fastMs = queueAcquisitionSchedule[queueAcquisitionStep]!;
								queueAcquisitionStep += 1;
								baseSleepMs = Math.min(baseSleepMs, fastMs);
							} else {
								queueAcquisitionStep = null;
							}
						} else if (!hasWaitingMergeable && state.transit.stage.kind === "waiting_ci" && unchangedWaitingCiPolls > 0) {
							const scaledSeconds = Math.min(
								pollSeconds * (1 + Math.min(unchangedWaitingCiPolls, 2)),
								activePolicy.recomputeIntervalSeconds,
							);
							baseSleepMs = scaledSeconds * 1000;
						}
					}
					const sleepMs = Math.min(baseSleepMs, remainingWaitStallMs);
					const winner = await Promise.race([wakeup.promise.then(() => "wake" as const), Bun.sleep(sleepMs).then(() => "timer" as const)]);
					wokeFromExternalTimer = winner === "timer";
				} else if (
					graph !== null &&
					(openPrerequisites(state, closedKeys()).length > 0 ||
						state.order.cycles.length > 0 ||
						(inflight.has(state.transit.key) && LOCKED_WORK.has(state.transit.stage.kind)))
				) {
					const winner = await Promise.race([
						wakeup.promise.then(() => "wake" as const),
						Bun.sleep(activePolicy.recomputeIntervalSeconds * 1000).then(() => "timer" as const),
					]);
					wokeFromExternalTimer = winner === "timer";
				} else {
					wokeFromExternalTimer = false;
					await wakeup.promise;
				}
			}
		}
	} finally {
		process.off("SIGUSR1", onPauseSignal);
		process.off("SIGINT", onStopSignal);
		process.off("SIGTERM", onStopSignal);
		poolWatcher?.close();
		clearInterval(poolTimer);
		armLeadTimer(null);
		await options.seatHost.dispose().catch(() => {});
		await saveChain.catch(() => {});
		if (completed) await reportStopFailures(discarded.failures);
		purging = completed;
		if (terminalHistory !== null) {
			const knownRepos = graph !== null ? [...(graph.repos ?? []), ...(graph.plannedRepos ?? [])].map(repoKey) : undefined;
			await recordAgendaHistory({
				dataDir: options.dataDir,
				state: terminalHistory.state,
				outcome: terminalHistory.outcome,
				reason: terminalHistory.reason,
				finishedAt: terminalHistory.state.updatedAt,
				...(knownRepos !== undefined ? { knownRepos } : {}),
				stopFailures: completed ? [...discarded.failures, ...(notesFailure === null ? [] : [notesFailure])] : [],
			}).catch(() => {});
		}
		if (purging) await purgeAgenda(options.dataDir, agendaId).catch(() => {});
		await lock.value.release().catch(() => {});
		if (exitedWaitingExternalDeps) await triggerLauncherPoolTick();
	}
}
