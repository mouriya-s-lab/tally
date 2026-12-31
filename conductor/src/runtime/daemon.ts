import { randomUUID } from "node:crypto";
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
	declareWaits,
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
	takeQueuedWaits,
	waitingIssue,
	waitsOf,
	withoutPairs,
} from "../domain/order.ts";
import { loadPromptTemplate, renderTemplate } from "../domain/prompts.ts";
import {
	isAcceptanceScoped,
	isAnyOfSpec,
	normalizeResources,
	parseResourceSpec,
	type ResourceSpec,
	singleSpecForCandidate,
	specCandidates,
	usesResourceShared,
	validateResourceScopesAcrossPool,
} from "../domain/resources.ts";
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
	type Result,
	type SeatRole,
} from "../domain/types.ts";
import { DEFAULT_HARNESS, harnessOf } from "../harness/index.ts";
import { describeBlocked, describeUnpublished, type FolderReport } from "../ports/kept-seats.ts";
import type {
	AcquireResourceOutcome,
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
import {
	applyWorkspaceConfigToLaunch,
	defaultResourcesForRepo,
	expandPath,
	loadEffectiveEnvironments,
	loadWorkspaceConductorConfig,
	mergeRepoResources,
	type WorkspaceConductorConfig,
} from "./config.ts";
import type { EnvironmentConfigs } from "./environments.ts";
import { type AgendaHistoryOutcome, recordAgendaHistory } from "./history.ts";
import {
	describeNotices,
	describeSeatWaits,
	describeWaits,
	type IssueReading,
	type OrderSight,
	rankOf,
	reportWaits,
	sightOrder,
	type WaitReport,
} from "./order-view.ts";
import {
	activeReservedResourceSpecsForRoot,
	clearQueuedPrerequisites,
	enqueuePoolEntry,
	isHoldingResource,
	loadPoolSnapshot,
	loadPoolState,
	markPoolEntryPausedForResource,
	notifyLauncherPoolTick,
	type PoolSnapshot,
	peekActiveResourceHolder,
	releaseUnavailableEnvironment,
	resourceWaiters,
	tryAcquireDynamicResources,
	tryClaimOrDeferResources,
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
	readonly configPath?: string;
	readonly environments?: EnvironmentConfigs;
	readonly resources?: readonly string[];
	readonly repoResources?: Readonly<Record<string, readonly string[]>>;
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

export function formatWaitUpstreamResponse(resolved: readonly ResolvedUpstreamIssue[], resources?: readonly string[]): string {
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
		...(resources !== undefined ? { resources } : {}),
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
			if (outcome.handoff.kind === "acquire_resource_wait") {
				return { kind: "aborted", reason: "" };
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
		case "aborted":
			return { kind: "aborted", reason: outcome.reason };
	}
}

function mergeNormalizedResources(...lists: readonly (readonly string[] | undefined)[]): readonly string[] {
	const valid = lists.flatMap((list) => list ?? []).filter((raw) => parseResourceSpec(raw).ok);
	const merged = normalizeResources(valid);
	return merged.ok ? merged.value : valid;
}

function mergeResourceNames(...lists: readonly (readonly string[] | undefined)[]): readonly string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const list of lists) {
		if (list === undefined) continue;
		for (const raw of list) {
			const parsed = parseResourceSpec(raw);
			const name = parsed.ok ? parsed.value.name : raw.trim();
			if (name === "" || seen.has(name)) continue;
			seen.add(name);
			out.push(name);
		}
	}
	return out;
}

function parseResourcesSilent(resources: readonly string[]): readonly ResourceSpec[] {
	const out: ResourceSpec[] = [];
	for (const raw of resources) {
		const parsed = parseResourceSpec(raw);
		if (parsed.ok) out.push(parsed.value);
	}
	return out;
}

function formatSharedUse(resources: readonly string[], heldNames: readonly string[]): string {
	const shared = heldNames.filter((name) => usesResourceShared(resources, name));
	if (shared.length === 0) return "";
	const alone = heldNames.filter((name) => !shared.includes(name));
	const owned =
		alone.length === 0
			? ""
			: ` This seat alone holds ${alone.map((name) => `\`${name}\``).join(", ")}: do what that name covers, its common variables included, without acquiring anything more, and restore those variables as soon as that step is done.`;
	return `\n\n## Shared use of ${shared.join(", ")}\n\nOther trees use ${shared.map((name) => `\`${name}\``).join(", ")} at the same time as this seat. Work only in instances that belong to this tree alone, and only read what the trees have in common. Take images you depend on by an immutable tag or digest and check the commit it was built from, because \`latest\` can hold another tree's branch.${owned} Before you change anything else that other trees also use (a common variable, a \`latest\` image, the ingress, a central service), call \`tally_acquire_resource\` with ${shared.map((name) => `\`${name}:acceptance\``).join(", ")}: it grants exclusive use, or parks this seat until the other trees are done.`;
}

function usesReservedResources(role: SeatRole): boolean {
	return role !== "review" && role !== "conflict_fix" && role !== "ci_fix";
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

function resolvedResourceSpecs(
	resources: readonly string[],
	grants: Readonly<Record<string, string>> | undefined,
): readonly ResourceSpec[] {
	const out: ResourceSpec[] = [];
	for (const parsed of parseResourcesSilent(resources)) {
		if (!isAnyOfSpec(parsed)) {
			out.push(parsed);
			continue;
		}
		const grant = grants?.[parsed.raw];
		if (grant === undefined || !specCandidates(parsed).includes(grant)) continue;
		out.push(singleSpecForCandidate(parsed, grant));
	}
	return out;
}

function holdingResourceSpecs(
	resources: readonly string[],
	currentState: AgendaState,
	grants?: Readonly<Record<string, string>>,
): readonly ResourceSpec[] {
	return resolvedResourceSpecs(resources, grants).filter((spec) => isHoldingResource(spec, currentState));
}

function projectStateForEffect(currentState: AgendaState, effect: ConductorEffect): AgendaState {
	if (effect.kind !== "launch_seat") return currentState;
	return {
		...currentState,
		activeSeats: {
			__projected__: {
				seatId: "__projected__",
				targetKey: effect.targetKey,
				role: effect.role,
				harness: DEFAULT_HARNESS,
				repo: "",
				folder: "",
				worktree: "",
				sessionId: null,
				pid: null,
				revision: effect.revision,
				startedAt: currentState.updatedAt,
			},
		},
	};
}

function matchingResourceSpecsForEffect(
	resources: readonly string[],
	currentState: AgendaState,
	effect: ConductorEffect,
): readonly ResourceSpec[] {
	const projected = projectStateForEffect(currentState, effect);
	return parseResourcesSilent(resources).filter((spec) => isHoldingResource(spec, projected));
}

const META_FENCE_RE = /^\s*(```|~~~)/;

export function formatYamlScalar(value: string): string {
	return JSON.stringify(value);
}

export function formatConductorMetaYaml(rec: Readonly<Record<string, unknown>>): string {
	const lines: string[] = [];
	for (const [k, v] of Object.entries(rec)) {
		if (v === undefined || v === null) continue;
		if (typeof v === "string") {
			lines.push(`${k}: ${formatYamlScalar(v)}`);
		} else if (Array.isArray(v)) {
			if (v.length === 0) {
				lines.push(`${k}: []`);
			} else {
				lines.push(`${k}:`);
				for (const item of v) {
					lines.push(`  - ${typeof item === "string" ? formatYamlScalar(item) : JSON.stringify(item)}`);
				}
			}
		} else if (typeof v === "object") {
			const entries = Object.entries(v as Record<string, unknown>);
			if (entries.length === 0) {
				lines.push(`${k}: {}`);
			} else {
				lines.push(`${k}:`);
				for (const [subK, subV] of entries) {
					const keyOut = JSON.stringify(subK);
					lines.push(`  ${keyOut}: ${JSON.stringify(subV)}`);
				}
			}
		} else {
			lines.push(`${k}: ${JSON.stringify(v)}`);
		}
	}
	return lines.join("\n");
}

function injectConductorResourcesIntoBody(body: string, resources: readonly string[]): string {
	if (resources.length === 0) return body;
	const parts = body.split(/(\r?\n)/);
	const spans: { readonly start: number; readonly end: number; readonly payload: string }[] = [];
	let offset = 0;
	let fence: string | null = null;
	const openOutside: { readonly start: number; readonly end: number }[] = [];
	let segStart = 0;
	let inOutside = true;
	for (let i = 0; i < parts.length; i += 2) {
		const line = parts[i] ?? "";
		const eol = parts[i + 1] ?? "";
		const lineEnd = offset + line.length + eol.length;
		const m = META_FENCE_RE.exec(line);
		if (m !== null) {
			const marker = m[1]!;
			if (fence === null) {
				if (inOutside && offset > segStart) openOutside.push({ start: segStart, end: offset });
				fence = marker;
				inOutside = false;
			} else if (fence === marker) {
				fence = null;
				inOutside = true;
				segStart = lineEnd;
			}
		}
		offset = lineEnd;
	}
	if (inOutside && offset > segStart) openOutside.push({ start: segStart, end: offset });

	const re = /<!--\s*tally-conductor\b([\s\S]*?)-->/g;
	for (const seg of openOutside) {
		const slice = body.slice(seg.start, seg.end);
		for (const match of slice.matchAll(re)) {
			const idx = match.index ?? 0;
			spans.push({
				start: seg.start + idx,
				end: seg.start + idx + match[0].length,
				payload: (match[1] ?? "").trim(),
			});
		}
	}

	if (spans.length === 0) {
		const yamlBlock = formatConductorMetaYaml({ resources });
		const trimmed = body.trimEnd();
		return `${trimmed === "" ? "" : `${trimmed}\n\n`}<!-- tally-conductor\n${yamlBlock}\n-->`;
	}

	const last = spans[spans.length - 1]!;
	let parsed: unknown = {};
	if (last.payload !== "") {
		try {
			parsed = Bun.YAML.parse(last.payload);
		} catch {
			parsed = {};
		}
	}
	const baseRec: Record<string, unknown> =
		typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? { ...(parsed as Record<string, unknown>) } : {};
	const mergedBlock = { ...baseRec, resources: [...resources] };
	const replacement = `<!-- tally-conductor\n${formatConductorMetaYaml(mergedBlock)}\n-->`;
	return `${body.slice(0, last.start)}${replacement}${body.slice(last.end)}`;
}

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
	const currentlyHeldResourceNames = new Set<string>();
	const dynamicHeldByTarget = new Map<string, readonly string[]>();
	const deferredResourceByTarget = new Map<string, { readonly resourceRaw: string; readonly holder: string }>();
	let landUnderway = false;
	let partlyLanded = false;
	let leasesCheckedAt: Millis = 0;
	let pendingUpstreamFiledCount = 0;
	let resourceHoldWarnedAt: Millis | null = null;
	let circuitBreakEmittedForKey: string | null = null;
	let deferredResourceWait: {
		readonly targetKey: string;
		readonly resources: readonly string[];
		readonly reason: string;
		readonly sessionId: string | null;
	} | null = null;
	let exitedWaitingExternalDeps = false;
	let terminalHistory: { readonly state: AgendaState; readonly outcome: AgendaHistoryOutcome; readonly reason: string | null } | null =
		null;
	let exitedForResource: {
		readonly resourceRaw: string;
		readonly holder: string | null;
		readonly resources: readonly string[];
		readonly priority: boolean;
	} | null = null;
	const takeDeferredResourceWait = (): typeof deferredResourceWait => {
		const current = deferredResourceWait;
		deferredResourceWait = null;
		return current;
	};
	const report = (result: EffectResult): void => {
		results.push(result);
		triggerWake();
	};

	let state: AgendaState;
	let baseConfigLaunch = configLaunch;
	let effectiveCliLaunch = cliLaunch;
	let activeWorkspaceConfig: WorkspaceConductorConfig | null = null;
	let effectiveRepoResources: Readonly<Record<string, readonly string[]>> | undefined = options.repoResources;
	let transitAutoReplayOverride: boolean | undefined;
	let rootEffectiveLaunch = expandLaunchPaths(mergeAgendaLaunch(configLaunch, cliLaunch));
	let activeGrants: Readonly<Record<string, string>> = {};
	let effectiveEnvironments: EnvironmentConfigs = options.environments ?? {};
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

	const readForQueue = async (): Promise<ReadonlySet<string>> => {
		await sightAcrossTrees(state, await loadPoolSnapshot(options.dataDir)).catch(() => {});
		return closedKeys();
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

	const takeQueued = async (s: AgendaState): Promise<AgendaState> => {
		const pool = await loadPoolState(options.dataDir, now);
		const own = pool.ok ? pool.value.entries.find((entry) => entry.rootKey.toLowerCase() === rootKey.toLowerCase()) : undefined;
		const after = own?.after ?? [];
		if (after.length === 0) return s;
		state = takeQueuedWaits(s, after, now());
		await persist(state);
		await clearQueuedPrerequisites(options.dataDir, rootKey, after);
		return state;
	};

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
		const from = (issue: string, dependsOn: readonly Ref[], step: KnownWait["step"]): readonly KnownWait[] =>
			dependsOn
				.map(refKey)
				.filter((on) => on !== issue && (itemKeys.has(on) || !inTree.has(on)))
				.map((on) => ({
					issue,
					on,
					root: itemKeys.has(on) ? g.rootKey : (upstreams.get(on.toLowerCase())?.root ?? on),
					step,
					source: { kind: "issue" },
					at,
				}));
		return [
			...(nodes.some((node) => node.key === g.rootKey) ? [] : from(g.rootKey, rootDependsOn, "implement")),
			...nodes
				.filter((node) => node.state === "OPEN")
				.flatMap((node) => from(node.key, node.dependsOn, node.kind === "integration" ? "evidence" : "implement")),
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
		const existing = poolLoaded.value.entries.find((e) => e.rootKey.toLowerCase() === rootKey.toLowerCase());
		const missingResources = state.resources.filter((spec) => existing?.resources.includes(spec) !== true);
		if (existing !== undefined && missingResources.length === 0) return;
		const rootMetaParsed = graph?.rootBody !== undefined ? parseIssueConductorMeta(graph.rootBody) : null;
		const rootResources = mergeNormalizedResources(
			state.resources,
			rootMetaParsed?.ok && rootMetaParsed.value !== null ? rootMetaParsed.value.resources : undefined,
		);
		const registered = await enqueuePoolEntry({
			dataDir: options.dataDir,
			reference: rootKey,
			...(existing !== undefined
				? { resources: missingResources }
				: {
						...(rootResources.length > 0 ? { resources: rootResources } : {}),
						...(effectiveRepoResources !== undefined ? { repoResources: effectiveRepoResources } : {}),
						launch: rootEffectiveLaunch,
						cliLaunch: effectiveCliLaunch,
					}),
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
		activeGrants = initialPoolEntry?.grants ?? {};
		if (loaded.ok && loaded.value !== null) {
			effectiveCliLaunch = mergeAgendaLaunch(loaded.value.cliLaunch ?? loaded.value.launch, cliLaunch);
		}
		if (baseConfigLaunch.workspace === null && initialPoolEntry !== undefined && initialPoolEntry.launch.workspace !== null) {
			baseConfigLaunch = { ...baseConfigLaunch, workspace: initialPoolEntry.launch.workspace };
		}
		const initialWorkspace = effectiveCliLaunch.workspace ?? baseConfigLaunch.workspace;
		if (initialWorkspace !== null) {
			const wsLoaded = await loadWorkspaceConductorConfig(initialWorkspace);
			const mergedRR = wsLoaded.ok ? mergeRepoResources(options.repoResources, wsLoaded.value?.repoResources) : wsLoaded;
			if (wsLoaded.ok && mergedRR.ok) {
				activeWorkspaceConfig = wsLoaded.value;
				effectiveRepoResources = mergedRR.value;
			}
		}
		rootEffectiveLaunch = expandLaunchPaths(
			mergeAgendaLaunch(applyWorkspaceConfigToLaunch(baseConfigLaunch, activeWorkspaceConfig), effectiveCliLaunch),
		);
		const envLoaded = await loadEffectiveEnvironments({
			environments: options.environments,
			configPath: options.configPath ?? rootEffectiveLaunch.configPath ?? null,
			workspaces: initialWorkspace !== null ? [initialWorkspace] : [],
		});
		if (!envLoaded.ok) return envLoaded;
		effectiveEnvironments = envLoaded.value;
		if (loaded.ok && loaded.value !== null) {
			const startedAt = now();
			const baseState = loaded.value.status === "paused" ? resumeWaitTimestamps(loaded.value, startedAt) : loaded.value;
			const initialRepoDefaults =
				initialWorkspace !== null ? defaultResourcesForRepo(effectiveRepoResources, repoKey(options.rootRef.repo)) : [];
			const mergedResources = mergeNormalizedResources(
				baseState.resources,
				options.resources,
				initialPoolEntry?.resources,
				initialRepoDefaults,
			);
			state = {
				...baseState,
				status: "running",
				pausedAt: null,
				pausedForResource: null,
				launch: rootEffectiveLaunch,
				cliLaunch: effectiveCliLaunch,
				resources: mergedResources,
				activeSeats: {},
				updatedAt: startedAt,
			};
		} else {
			if (!loaded.ok) await emit("state_reset", loaded.error);
			const initialResources = mergeNormalizedResources(options.resources, initialPoolEntry?.resources);
			state = initPendingAgenda(agendaId, rootKey, now(), rootEffectiveLaunch, initialResources, effectiveCliLaunch);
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
					liveEnv !== undefined
						? { ...baseEnv, ...liveEnv }
						: {
								...baseEnv,
								TALLY_AGENDA_ROOT: rootKey,
								TALLY_HELD_RESOURCES: [...currentlyHeldResourceNames].join(","),
							};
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

		const UPSTREAM_WAIT_NOTICE = "严禁在 shell 内轮询等待上游单关闭，请立即调用 tally_wait_upstream 挂起放锁。";

		const fileUpstreamIssueFor =
			(seatTargetKey: string, role: SeatRole, seatRepo: Repo, g: TallyGraph) =>
			async (input: {
				readonly repo: Repo;
				readonly title: string;
				readonly body: string;
				readonly resources: readonly string[];
			}): Promise<Result<string, string>> => {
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
				const targetMergedRR = mergeRepoResources(options.repoResources, targetWsLoaded.value?.repoResources);
				if (!targetMergedRR.ok) {
					return { ok: false, error: `Invalid target workspace repoResources for upstream issue: ${targetMergedRR.error}` };
				}
				const targetRepoResources = targetMergedRR.value;
				const combinedRes = normalizeResources([
					...input.resources,
					...defaultResourcesForRepo(targetRepoResources, repoKey(input.repo)),
					...(parsedInputMeta.value?.resources ?? []),
				]);
				if (!combinedRes.ok) return combinedRes;
				const effectiveResources = combinedRes.value;
				if (effectiveResources.length > 0) {
					const currentPool = await loadPoolState(options.dataDir, now).catch(() => null);
					const poolRes = currentPool?.ok ? currentPool.value.entries.flatMap((e) => e.resources) : [];
					const scopeCheck = validateResourceScopesAcrossPool([...poolRes, ...effectiveResources]);
					if (!scopeCheck.ok) return scopeCheck;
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
							resources: effectiveResources,
							deduplicated: true,
							enqueued: true,
							notice: UPSTREAM_WAIT_NOTICE,
						}),
					};
				}
				const effectiveBody = effectiveResources.length > 0 ? injectConductorResourcesIntoBody(input.body, effectiveResources) : input.body;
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
						body: effectiveBody,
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
				const finalUpstreamResources = mergeNormalizedResources(effectiveResources, newMeta?.resources);
				const enqueuedRes = await enqueuePoolEntry({
					dataDir: options.dataDir,
					reference: newKey,
					priority: true,
					...(newAfter.length > 0 ? { after: newAfter } : {}),
					...(finalUpstreamResources.length > 0 ? { resources: finalUpstreamResources } : {}),
					repoResources: targetRepoResources,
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
					resources: finalUpstreamResources,
					enqueued,
				});
				triggerWake();
				return {
					ok: true,
					value: JSON.stringify({
						issueKey: newKey,
						url: created.issue.url,
						title: created.issue.title,
						resources: finalUpstreamResources,
						enqueued,
						notice: UPSTREAM_WAIT_NOTICE,
					}),
				};
			};

		const closesCycle = async (added: readonly PlannedWait[]): Promise<readonly string[] | null> => {
			const current = withPendingOrders();
			const snapshot = await loadPoolSnapshot(options.dataDir);
			const without = withoutPairs(current, added);
			await sightAcrossTrees(applyOrder(without, { sequence: null, waits: added, drop: [] }), snapshot).catch(() => {});
			const known = new Set(sight(without, snapshot).cycles.map((cycle) => cycle.join(" ")));
			const { cycles } = sight(applyOrder(without, { sequence: null, waits: added, drop: [] }), snapshot);
			return cycles.find((cycle) => !known.has(cycle.join(" "))) ?? null;
		};

		const admitUpstream =
			(g: TallyGraph) =>
			async (input: {
				readonly waiter: string;
				readonly issues: readonly Ref[];
				readonly resources: readonly string[];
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
				const cycle = await closesCycle(
					resolvedList.map(({ resolvedKey }) => ({
						issue: input.waiter,
						on: resolvedKey,
						root: resolvedKey,
						step: "implement",
						note: "",
						at: now(),
					})),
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
					const targetMergedRR = mergeRepoResources(options.repoResources, targetWsLoaded.value?.repoResources);
					if (!targetMergedRR.ok) {
						return { ok: false, error: `Invalid target workspace repoResources for upstream issue ${key}: ${targetMergedRR.error}` };
					}
					const targetRepoResources = targetMergedRR.value;
					const depRepoDefaults = defaultResourcesForRepo(targetRepoResources, repoKey(depRef.repo));
					const mergedAfter =
						existingEntry !== undefined
							? depAfter.length > 0
								? mergeWaitingKeys(existingEntry.after, depAfter)
								: undefined
							: depAfter.length > 0
								? depAfter
								: undefined;
					const combinedResources = normalizeResources([
						...(existingEntry?.resources ?? []),
						...(depMeta?.resources ?? []),
						...depRepoDefaults,
						...input.resources,
					]);
					if (!combinedResources.ok) return combinedResources;
					const mergedResources = combinedResources.value.length > 0 ? combinedResources.value : undefined;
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
						priority: true,
						...(mergedAfter !== undefined ? { after: mergedAfter } : {}),
						...(mergedResources !== undefined ? { resources: mergedResources } : {}),
						repoResources: targetRepoResources,
						...(existingEntry === undefined ? { launch: depLaunch, cliLaunch: EMPTY_LAUNCH } : {}),
						now,
					});
					if (!enqueuedRes.ok && input.resources.length > 0) {
						return { ok: false, error: enqueuedRes.error };
					}
					promotedAny = true;
					await emit("upstream_issue_promoted", key, undefined, {
						promoted,
						enqueued: enqueuedRes.ok,
						...(mergedResources !== undefined ? { resources: mergedResources } : {}),
					});
				}
				if (promotedAny) {
					await triggerLauncherPoolTick();
				}
				return { ok: true, value: resolvedList };
			};

		const waitUpstreamFor =
			(targetKey: string, g: TallyGraph) =>
			async (input: {
				readonly issues: readonly Ref[];
				readonly reason: string;
				readonly resources?: readonly string[];
			}): Promise<Result<WaitUpstreamCallbackResult, string>> => {
				const resources = normalizeResources(input.resources ?? []);
				if (!resources.ok) return resources;
				const waiter = waitingIssue(state, targetKey);
				const admitted = await admitUpstream(g)({ waiter, issues: input.issues, resources: resources.value });
				if (!admitted.ok) return admitted;
				const roots = new Map(admitted.value.map((item) => [item.resolvedKey.toLowerCase(), item.resolvedRef]));
				return {
					ok: true,
					value: {
						responseJson: formatWaitUpstreamResponse(admitted.value, resources.value.length > 0 ? resources.value : undefined),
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
				const waits: PlannedWait[] = [];
				for (const entry of input.waits) {
					const issue = treeKeys.get(refKey(entry.issue).toLowerCase());
					if (issue === undefined) return { ok: false, error: `${refKey(entry.issue)} is not an issue of this tree` };
					const step = entry.fromStep;
					const early = step === "implement" || step === "merge";
					const waiting = current.items[issue];
					if (early && issue !== rootKey && (waiting === undefined || isSettled(waiting))) {
						return {
							ok: false,
							error: `${issue} ${waiting === undefined ? "is the integration issue and starts at evidence" : "is already merged into the transit branch"}; use from_step evidence or land`,
						};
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
							if (!early)
								return { ok: false, error: `Every issue of this tree is merged before ${step}; ${issue} need not wait for ${on} there` };
							waits.push({ issue, on: inTree, root: rootKey, step, note: entry.note, at });
							continue;
						}
						const known = waitsOf(current).find((wait) => wait.issue === issue && wait.on.toLowerCase() === on.toLowerCase());
						if (known === undefined) {
							const admitted = await admitUpstream(g)({ waiter: issue, issues: [waited], resources: [] });
							if (!admitted.ok) return admitted;
						}
						const root = known?.root ?? upstreams.get(on.toLowerCase())?.root ?? on;
						waits.push({ issue, on: known?.on ?? on, root, step, note: entry.note, at });
					}
				}
				const drop: { readonly issue: string; readonly on: string }[] = [];
				for (const entry of input.drop) {
					for (const on of entry.waitsFor.map(refKey)) {
						const known = waitsOf(current).find(
							(wait) => wait.issue.toLowerCase() === refKey(entry.issue).toLowerCase() && wait.on.toLowerCase() === on.toLowerCase(),
						);
						if (known === undefined) return { ok: false, error: `${refKey(entry.issue)} does not wait for ${on}` };
						if (known.sources.some((source) => source.kind === "issue")) {
							return {
								ok: false,
								error: `${known.issue} waits for ${known.on} because its issue body says so; remove the Depends on line there if it is not a real prerequisite, or move the wait to a later step`,
							};
						}
						drop.push({ issue: known.issue, on: known.on });
					}
				}
				const cycle = await closesCycle(waits);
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
				pendingOrders.push({ sequence: input.sequence === null ? null : sequence, waits, drop });
				triggerWake();
				const next = withPendingOrders();
				const order = await reportOrder(next);
				await emit("lead_ordered", describeWaits(order.waits), next.lead.key, { sequence: next.order.sequence });
				return { ok: true, value: JSON.stringify({ ok: true, sequence: next.order.sequence, waits: order.waits }) };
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

		const acquireResourceFor =
			(seatTargetKey: string, g: TallyGraph) =>
			async (input: {
				readonly resources: readonly string[];
				readonly reason: string;
				readonly mayPause: boolean;
			}): Promise<Result<AcquireResourceOutcome, string>> => {
				const at = now();
				const currentGraph = graph ?? g;
				const acquired = await tryAcquireDynamicResources(options.dataDir, rootKey, input.resources, rootEffectiveLaunch, at, {
					existingResources: state.resources,
					cliLaunch: effectiveCliLaunch,
					priority: hasBugLabel(currentGraph.rootLabels),
					closed: await readForQueue(),
					mayDefer: input.mayPause,
					environments: effectiveEnvironments,
					onGranted: async (effectiveResources, heldResourceNames, grantedResources) => {
						activeGrants = grantedResources;
						for (const name of heldResourceNames) currentlyHeldResourceNames.add(name);
						const mergedTargetHeld = mergeResourceNames(dynamicHeldByTarget.get(seatTargetKey), heldResourceNames);
						dynamicHeldByTarget.set(seatTargetKey, mergedTargetHeld);
						for (const [sid, active] of seats) {
							if (active.targetKey !== seatTargetKey) continue;
							seats.set(sid, {
								...active,
								heldResources: mergeResourceNames(active.heldResources, heldResourceNames),
							});
						}
						state = {
							...state,
							resources: effectiveResources,
							activeSeats: Object.fromEntries(seats),
							transit: {
								...state.transit,
								resourceHeldSince: state.transit.resourceHeldSince ?? at,
								heldResources: mergeResourceNames(state.transit.heldResources, heldResourceNames),
							},
							updatedAt: at,
						};
						await persist(state);
					},
				});
				if (!acquired.ok) return acquired;
				if (acquired.value.kind === "would_defer") return { ok: true, value: { kind: "would_pause" } };
				if (acquired.value.kind === "granted") {
					if (acquired.value.grantedResources !== undefined) activeGrants = acquired.value.grantedResources;
					for (const name of acquired.value.heldResourceNames) currentlyHeldResourceNames.add(name);
					const heldResources = [...currentlyHeldResourceNames];
					await emit("resource_acquired", `acquired ${input.resources.join(", ")}: ${input.reason}`, seatTargetKey, {
						resources: input.resources,
						effectiveResources: acquired.value.effectiveResources,
						heldResources,
						reason: input.reason,
					});
					return {
						ok: true,
						value: {
							kind: "granted",
							heldResources,
							message: `Resource lock granted for ${acquired.value.heldResourceNames.join(", ")}. You may now proceed with shared testbed operations.`,
						},
					};
				}
				deferredResourceByTarget.set(seatTargetKey, {
					resourceRaw: acquired.value.resourceRaw,
					holder: acquired.value.holder,
				});
				state = {
					...state,
					resources: acquired.value.effectiveResources,
					updatedAt: at,
				};
				await persist(state);
				await emit(
					"resource_deferred",
					`deferred for resource ${acquired.value.resourceRaw} (held by ${acquired.value.holder}): ${input.reason}`,
					seatTargetKey,
					{
						resource: acquired.value.resourceRaw,
						resourceName: acquired.value.resourceName,
						holder: acquired.value.holder,
						resources: input.resources,
						reason: input.reason,
					},
				);
				return {
					ok: true,
					value: {
						kind: "paused_for_resource",
						message: `Resource ${acquired.value.resourceRaw} is currently held by ${acquired.value.holder}. Stopping seat and parking in paused_for_resource until released.`,
					},
				};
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

		const heldResourcesForSeat = (
			s: AgendaState,
			targetKey: string,
			role: SeatRole,
			revision: number,
			reason: string,
			extraHeldNames: readonly string[] = [],
		): readonly string[] => {
			if (role === "review") return [];
			const matched = matchingResourceSpecsForEffect(s.resources, s, {
				kind: "launch_seat",
				targetKey,
				role,
				revision,
				reason,
				mark: "",
			});
			const names: string[] = [];
			const seen = new Set<string>();
			for (const spec of resolvedResourceSpecs(
				matched.map((item) => item.raw),
				activeGrants,
			)) {
				if (currentlyHeldResourceNames.has(spec.name) && !seen.has(spec.name)) {
					seen.add(spec.name);
					names.push(spec.name);
				}
			}
			for (const name of extraHeldNames) {
				if (currentlyHeldResourceNames.has(name) && !seen.has(name)) {
					seen.add(name);
					names.push(name);
				}
			}
			return names;
		};

		const buildLaunchRequest = async (
			g: TallyGraph,
			targetKey: string,
			role: SeatRole,
			revision: number,
			reason: string,
			extraHeldNames: readonly string[] = [],
			takeover = false,
		): Promise<Result<SeatLaunchRequest, string>> => {
			const s = state;
			const leadHarness = harnessForRole(policyWithLaunch(basePolicy, rootEffectiveLaunch), "lead");
			const seatHeldResources = heldResourcesForSeat(s, targetKey, role, revision, reason, extraHeldNames);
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
						heldResources: seatHeldResources,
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
							const rank = rankOf(seen, rootKey);
							return JSON.stringify({
								role,
								rootKey: g.rootKey,
								transitBranch: g.transitBranch,
								problems: openProblems(state),
								notices: describeNotices(rootKey, showNotices(current), waits),
								order: {
									sequence: current.order.sequence,
									waits,
									treesWaitingForThisTree: rank.blocks,
									longestChainBehindThisTree: rank.path,
									urgent: rank.urgent,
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
								resources: state.resources,
								heldResources: [...currentlyHeldResourceNames],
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
						onAcquireResource: acquireResourceFor(targetKey, g),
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
						heldResources: [],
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
				const context = `${withGuidance(transit.lastError === null ? reason : `${reason}\n\n上一轮：${transit.lastError}`, transit.guidance)}${describeSeatWaits(s, targetKey, closedKeys())}`;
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
							heldResources: seatHeldResources,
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
									resources: state.resources,
									heldResources: [...currentlyHeldResourceNames],
									workspace: seatLaunch.workspace,
									stage: state.transit.stage,
								}),
							onFileIssue: fileIssueFor(targetKey, role, resolving.repo, [resolving.repo], g.root, g),
							onFileUpstreamIssue: fileUpstreamIssueFor(targetKey, role, resolving.repo, g),
							onVerdict: refuse("Conflict resolution seat cannot submit review verdicts"),
							onRecordEvidence: refuse("Conflict resolution seat does not record evidence"),
							onWaitUpstream: waitUpstreamFor(targetKey, g),
							onAcquireResource: acquireResourceFor(targetKey, g),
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
							heldResources: seatHeldResources,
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
									resources: state.resources,
									heldResources: [...currentlyHeldResourceNames],
									workspace: seatLaunch.workspace,
									stage: state.transit.stage,
								}),
							onFileIssue: fileIssueFor(targetKey, role, failingRepo, g.isTree ? g.plannedRepos : [rootCodeRepoOf(g)], g.root, g),
							onFileUpstreamIssue: fileUpstreamIssueFor(targetKey, role, failingRepo, g),
							onVerdict: refuse("CI fix seat cannot submit review verdicts"),
							onRecordEvidence: refuse("CI fix seat does not record evidence"),
							onWaitUpstream: waitUpstreamFor(targetKey, g),
							onAcquireResource: acquireResourceFor(targetKey, g),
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
						heldResources: seatHeldResources,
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
								context: `${context}${formatSharedUse(s.resources, seatHeldResources)}${formatCompanions(companions)}${formatMaterialized(mat.materialized, mat.warning)}`,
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
								resources: state.resources,
								heldResources: [...currentlyHeldResourceNames],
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
						onAcquireResource: acquireResourceFor(targetKey, g),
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
						heldResources: [],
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
								resources: state.resources,
								heldResources: [...currentlyHeldResourceNames],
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
					heldResources: seatHeldResources,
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
							context: `${withGuidance(context, item.guidance)}${describeSeatWaits(state, targetKey, closedKeys())}${formatMaterialized(mat.materialized, mat.warning)}`,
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
							resources: state.resources,
							heldResources: [...currentlyHeldResourceNames],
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
					onAcquireResource: acquireResourceFor(targetKey, g),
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
							env: {
								...seatLaunch.env,
								TALLY_AGENDA_ROOT: rootKey,
								TALLY_HELD_RESOURCES: [...currentlyHeldResourceNames].join(","),
							},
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
			return {
				...request,
				priorConversation: null,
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

		const dispatch = async (
			g: TallyGraph,
			effect: ConductorEffect,
			activePolicy: ConductorPolicy,
			extraHeldNames: readonly string[] = [],
		): Promise<void> => {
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
				dynamicHeldByTarget.delete(effect.targetKey);
				report(result);
			};
			const failed = (error: string): void =>
				notLaunched({ kind: "launch_failed", targetKey: effect.targetKey, role: effect.role, mark: effect.mark, error });
			const takeover = effect.takeover === true;
			const built = await buildLaunchRequest(
				g,
				effect.targetKey,
				effect.role,
				effect.revision,
				effect.reason,
				extraHeldNames,
				takeover,
			).catch((error): Result<SeatLaunchRequest, string> => ({ ok: false, error: message(error) }));
			if (!built.ok) {
				await emit("seat_launch_failed", built.error, effect.targetKey, { role: effect.role });
				failed(built.error);
				return;
			}
			const launched = await options.seatHost
				.launch(withSharedNotes(takeover ? asTakeover(built.value) : built.value), (seat, outcome, stopFailures = []) => {
					seats.delete(seat.seatId);
					dynamicHeldByTarget.delete(effect.targetKey);
					inflight.delete(effect.targetKey);
					if (outcome.kind === "handed_off" && outcome.handoff.kind === "acquire_resource_wait") {
						deferredResourceWait = {
							targetKey: effect.targetKey,
							resources: outcome.handoff.resources,
							reason: outcome.handoff.reason,
							sessionId: outcome.sessionId,
						};
					}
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
						conversation: takeover ? null : seatConversation(seat, outcome.sessionId),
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
			const initialHeld = mergeResourceNames(
				launched.value.heldResources,
				built.value.heldResources,
				dynamicHeldByTarget.get(effect.targetKey),
			);
			const trackedSeat: ActiveSeat = {
				...launched.value,
				...(initialHeld.length > 0 ? { heldResources: initialHeld } : {}),
				...(takeover ? { takeover: true as const } : {}),
			};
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
						filedUpstream,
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
			currentlyHeldResourceNames.clear();
			dynamicHeldByTarget.clear();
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
					let rootMetaResources: readonly string[] = [];
					let parsedRootMetaValue: IssueConductorMeta | null = null;
					const configErrors: string[] = [];
					if (loadedGraph.rootBody !== undefined) {
						const parsedRootMeta = parseIssueConductorMeta(loadedGraph.rootBody);
						if (!parsedRootMeta.ok) {
							configErrors.push(`invalid tally-conductor metadata on ${loadedGraph.rootKey}: ${parsedRootMeta.error}`);
						} else {
							parsedRootMetaValue = parsedRootMeta.value;
							rootMetaResources = parsedRootMeta.value?.resources ?? [];
						}
					}
					const targetWorkspace = effectiveCliLaunch.workspace ?? parsedRootMetaValue?.workspace ?? baseConfigLaunch.workspace;
					let nextWorkspaceConfig: WorkspaceConductorConfig | null = null;
					let nextRepoResources: Readonly<Record<string, readonly string[]>> | undefined = options.repoResources;
					if (targetWorkspace !== null) {
						const wsLoaded = await loadWorkspaceConductorConfig(targetWorkspace);
						if (!wsLoaded.ok) {
							configErrors.push(wsLoaded.error);
						} else {
							const mergedRR = mergeRepoResources(options.repoResources, wsLoaded.value?.repoResources);
							if (!mergedRR.ok) {
								configErrors.push(mergedRR.error);
							} else {
								nextWorkspaceConfig = wsLoaded.value;
								nextRepoResources = mergedRR.value;
							}
						}
					} else {
						const mergedRR = mergeRepoResources(options.repoResources, undefined);
						if (!mergedRR.ok) {
							configErrors.push(mergedRR.error);
						} else {
							nextRepoResources = mergedRR.value;
						}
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
						effectiveRepoResources = nextRepoResources;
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
					const graphRepoDefaults =
						configErrors.length === 0
							? mergeNormalizedResources(
									defaultResourcesForRepo(effectiveRepoResources, repoKey(effectiveGraph.root.repo)),
									defaultResourcesForRepo(effectiveRepoResources, repoKey(rootCodeRepoOf(effectiveGraph))),
								)
							: [];
					const nextResources =
						configErrors.length === 0
							? mergeNormalizedResources(state.resources, options.resources, rootMetaResources, graphRepoDefaults)
							: state.resources;
					const activePolicy = policyWithLaunch(basePolicy, rootEffectiveLaunch);
					const learnedResources = nextResources.some((spec) => !state.resources.includes(spec));
					if (isBootSync) state = await takeQueued(state);
					state = applyLoadedGraph(
						{ ...state, launch: rootEffectiveLaunch, cliLaunch: effectiveCliLaunch, resources: nextResources },
						effectiveGraph,
						activePolicy,
						isBootSync,
					);
					if (learnedResources && !options.once) await registerInPool();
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
						if (result.result.kind === "environment_rejected") {
							const rejectedReason = result.result.reason;
							for (const candidate of [...currentlyHeldResourceNames]) {
								const groups = parseResourcesSilent(s.resources).filter(
									(spec) => isAnyOfSpec(spec) && specCandidates(spec).includes(candidate) && activeGrants[spec.raw] === candidate,
								);
								if (groups.length === 0) continue;
								const released = await releaseUnavailableEnvironment(
									options.dataDir,
									rootKey,
									candidate,
									`rejected: ${rejectedReason}`,
									now(),
								);
								if (!released.ok) await emit("resource_claim_error", released.error, s.transit.key, { candidate });
								activeGrants = Object.fromEntries(
									Object.entries(activeGrants).filter(([raw, value]) => value !== candidate || !groups.some((g) => g.raw === raw)),
								);
								currentlyHeldResourceNames.delete(candidate);
								for (const [sid, seat] of seats) {
									if (seat.heldResources?.includes(candidate) !== true) continue;
									seats.set(sid, {
										...seat,
										heldResources: seat.heldResources.filter((name) => name !== candidate),
									});
								}
								s = {
									...s,
									activeSeats: Object.fromEntries(seats),
									transit: {
										...s.transit,
										heldResources: s.transit.heldResources.filter((name) => name !== candidate),
									},
								};
								state = s;
							}
							await persist(s);
						}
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
										resourceHeldSince: null,
										heldResources: [],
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

				const pendingDeferredWait = takeDeferredResourceWait();
				if (pendingDeferredWait !== null) {
					const deferredInfo = deferredResourceByTarget.get(pendingDeferredWait.targetKey) ?? null;
					deferredResourceByTarget.delete(pendingDeferredWait.targetKey);
					const pausedForResourceSpec = deferredInfo?.resourceRaw ?? pendingDeferredWait.resources[0] ?? "resource";
					await options.seatHost.cancelAll("paused for resource");
					await releaseHeldTransitLocks(s, graph);
					currentlyHeldResourceNames.clear();
					dynamicHeldByTarget.clear();
					s = pauseAgenda(s, now(), pausedForResourceSpec);
					state = s;
					await persist(s);
					exitedForResource = {
						resourceRaw: pausedForResourceSpec,
						holder: deferredInfo?.holder ?? null,
						resources: s.resources,
						priority: hasBugLabel(graph.rootLabels),
					};
					return { ok: true, value: { state: s, exitCode: 0 } };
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
				const heldNow = async (current: AgendaState): Promise<AgendaState> => {
					if (!gated) return current;
					const closedNodes = activeGraph.nodes.filter((node) => node.state === "CLOSED").map((node) => node.key);
					const landing = landUnderway && !landAssessed ? [current.transit.key] : [];
					const busy = new Set([...inflight.keys(), ...closedNodes, ...landing]);
					const held = applyHolds(current, closedKeys(), busy, now());
					if (held.transit.stage.kind !== "waiting_external_deps" || busy.has(current.transit.key)) return held;
					if (!partlyLanded && !landingUnread) {
						try {
							partlyLanded = await contract.landingStarted(activeGraph);
						} catch (error) {
							landingUnread = true;
							unreadable += 1;
							if (await recordGitHubError(error, "assess_error", current.transit.key)) rateLimitHitThisTick = true;
						}
					}
					return partlyLanded ? applyHolds(current, closedKeys(), busy, now(), true) : held;
				};
				s = await heldNow(s);
				for (const { key, stage } of Object.values(s.items)) {
					if (stage.kind === "waiting_external_deps" || (stage.kind === "pending_deps" && stage.waitingOn.length > 0))
						dirtyItems.delete(key);
					else if (stage.kind === "pending_deps") dirtyItems.add(key);
				}
				const items = { ...s.items };

				if (s.graphErrors.length === 0 && !rateLimitHitThisTick) {
					const toAssess = itemNodes(graph).filter((n) => dirtyItems.has(n.key));
					if (toAssess.length > 0) {
						tickCache ??= createTickCache();
						for (const node of toAssess) {
							if (rateLimitHitThisTick) break;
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
					}
				}

				s = dropNeedlessArrangement(await heldNow({ ...s, items }));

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
				if (inflight.size === seats.size) {
					const stillHeld = new Set<string>();
					for (const sp of holdingResourceSpecs(s.resources, s, activeGrants)) stillHeld.add(sp.name);
					for (const seat of seats.values()) {
						for (const name of seat.heldResources ?? []) stillHeld.add(name);
					}
					for (const name of [...currentlyHeldResourceNames]) {
						if (!stillHeld.has(name)) currentlyHeldResourceNames.delete(name);
					}
					if (stillHeld.size === 0 && s.transit.resourceHeldSince !== null) {
						s = { ...s, transit: { ...s.transit, resourceHeldSince: null, heldResources: [] } };
						resourceHoldWarnedAt = null;
					} else if (s.transit.heldResources.some((name) => !stillHeld.has(name))) {
						s = { ...s, transit: { ...s.transit, heldResources: s.transit.heldResources.filter((name) => stillHeld.has(name)) } };
					}
				}
				if (s.transit.resourceHeldSince !== null && resourceHoldWarnedAt !== s.transit.resourceHeldSince) {
					const heldMs = now() - s.transit.resourceHeldSince;
					if (heldMs >= activePolicy.warnResourceHoldSeconds * 1000) {
						const heldNames = [
							...new Set([...currentlyHeldResourceNames, ...holdingResourceSpecs(s.resources, s, activeGrants).map((sp) => sp.name)]),
						];
						if (heldNames.length > 0) {
							const waiters = await resourceWaiters(options.dataDir, heldNames, rootKey);
							if (waiters.length > 0) {
								resourceHoldWarnedAt = s.transit.resourceHeldSince;
								await emit(
									"resource_hold_warning",
									`holding shared resource ${heldNames.join(", ")} for ${Math.round(heldMs / 1000)}s while waiters are blocked: ${waiters.join(", ")}`,
									s.transit.key,
									{
										resources: heldNames,
										heldSeconds: Math.round(heldMs / 1000),
										thresholdSeconds: activePolicy.warnResourceHoldSeconds,
										waiters,
									},
								);
							}
						}
					}
				}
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
							s = {
								...s,
								transit: { ...s.transit, resourceHeldSince: null, heldResources: [] },
							};
							currentlyHeldResourceNames.clear();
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
				if (results.length === 0 && !dirtyTransit && !inflight.has(s.transit.key)) landUnderway = false;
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
					currentlyHeldResourceNames.clear();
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
					currentlyHeldResourceNames.clear();
					s = {
						...s,
						transit: { ...s.transit, resourceHeldSince: null, heldResources: [] },
					};
					state = s;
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
				const hasBeginQueueTx = plannedEffects.some((e) => e.kind === "begin_queue_transaction");
				let peekFailed = false;
				if (
					hasBeginQueueTx &&
					Object.values(s.items).length > 0 &&
					unsettledItems(s).length === 0 &&
					parseResourcesSilent(s.resources).some(isAcceptanceScoped)
				) {
					const closed = await readForQueue();
					const peek = await peekActiveResourceHolder(
						options.dataDir,
						rootKey,
						s.resources,
						isAcceptanceScoped,
						now(),
						undefined,
						closed,
						effectiveEnvironments,
					);
					if (!peek.ok) {
						peekFailed = true;
						await emit("resource_claim_error", peek.error, s.transit.key, {
							resources: s.resources,
						});
						lastTickUnreadable += 1;
					} else if (peek.value !== null) {
						if (seats.size > 0) await options.seatHost.cancelAll("paused for resource");
						await releaseHeldTransitLocks(s, graph);
						currentlyHeldResourceNames.clear();
						dynamicHeldByTarget.clear();
						s = pauseAgenda(s, now(), peek.value.resourceRaw);
						state = s;
						await persist(s);
						await emit(
							"resource_deferred",
							`deferred before queue transaction for resource ${peek.value.resourceRaw} (held by ${peek.value.holder})`,
							s.transit.key,
							{
								resource: peek.value.resourceRaw,
								resourceName: peek.value.resourceName,
								holder: peek.value.holder,
							},
						);
						exitedForResource = {
							resourceRaw: peek.value.resourceRaw,
							holder: peek.value.holder,
							resources: s.resources,
							priority: hasBugLabel(graph.rootLabels),
						};
						return { ok: true, value: { state: s, exitCode: 0 } };
					}
				}
				const neededSpecs: ResourceSpec[] = [];
				const seenNeeded = new Set<string>();
				const resourceGatedEffects = new Set<ConductorEffect>();
				for (const effect of plannedEffects) {
					if (peekFailed && effect.kind === "begin_queue_transaction") resourceGatedEffects.add(effect);
					const matchedSpecs = matchingResourceSpecsForEffect(s.resources, s, effect);
					if (matchedSpecs.length > 0) resourceGatedEffects.add(effect);
					for (const spec of matchedSpecs) {
						if (!seenNeeded.has(spec.raw)) {
							seenNeeded.add(spec.raw);
							neededSpecs.push(spec);
						}
					}
				}
				const reservingSeatEffects = plannedEffects.filter((e) => e.kind === "launch_seat" && usesReservedResources(e.role));
				const reservedNamesForSeats: string[] = [];
				let claimFailed = peekFailed;
				if (reservingSeatEffects.length > 0) {
					const reservedRes = await activeReservedResourceSpecsForRoot(options.dataDir, rootKey, s.resources, now());
					if (!reservedRes.ok) {
						claimFailed = true;
						for (const eff of reservingSeatEffects) resourceGatedEffects.add(eff);
						await emit("resource_claim_error", reservedRes.error, s.transit.key, {
							resources: s.resources,
						});
						lastTickUnreadable += 1;
					} else if (reservedRes.value.length > 0) {
						for (const eff of reservingSeatEffects) resourceGatedEffects.add(eff);
						for (const spec of reservedRes.value) {
							if (!seenNeeded.has(spec.raw)) {
								seenNeeded.add(spec.raw);
								neededSpecs.push(spec);
							}
							for (const effective of resolvedResourceSpecs([spec.raw], activeGrants)) {
								if (!reservedNamesForSeats.includes(effective.name)) {
									reservedNamesForSeats.push(effective.name);
								}
							}
						}
					}
				}
				if (!claimFailed && neededSpecs.length > 0) {
					const closed = await readForQueue();
					const claimAt = now();
					const claim = await tryClaimOrDeferResources(
						options.dataDir,
						rootKey,
						neededSpecs.map((sp) => sp.raw),
						claimAt,
						{
							launch: rootEffectiveLaunch,
							cliLaunch: effectiveCliLaunch,
							priority: hasBugLabel(graph.rootLabels),
							heldNames: s.transit.heldResources,
							closed,
							environments: effectiveEnvironments,
							onClaimed: async (info) => {
								const heldNames = info?.heldResourceNames ?? neededSpecs.map((sp) => sp.name);
								if (info !== undefined) activeGrants = info.grantedResources;
								for (const name of heldNames) currentlyHeldResourceNames.add(name);
								s = {
									...s,
									transit: {
										...s.transit,
										resourceHeldSince: s.transit.resourceHeldSince ?? claimAt,
										heldResources: mergeResourceNames(s.transit.heldResources, heldNames),
									},
								};
								state = s;
								await persist(s);
							},
						},
					);
					if (claim.ok && claim.value.kind === "deferred") {
						if (seats.size > 0) await options.seatHost.cancelAll("paused for resource");
						await releaseHeldTransitLocks(s, graph);
						currentlyHeldResourceNames.clear();
						dynamicHeldByTarget.clear();
						s = pauseAgenda(s, now(), claim.value.resourceRaw);
						state = s;
						await persist(s);
						await emit(
							"resource_deferred",
							`deferred for resource ${claim.value.resourceRaw} (held by ${claim.value.holder})`,
							s.transit.key,
							{
								resource: claim.value.resourceRaw,
								resourceName: claim.value.resourceName,
								holder: claim.value.holder,
							},
						);
						exitedForResource = {
							resourceRaw: claim.value.resourceRaw,
							holder: claim.value.holder,
							resources: s.resources,
							priority: hasBugLabel(graph.rootLabels),
						};
						return { ok: true, value: { state: s, exitCode: 0 } };
					}
					if (claim.ok && claim.value.kind === "claimed") {
						for (const name of claim.value.heldResourceNames) currentlyHeldResourceNames.add(name);
					} else if (!claim.ok) {
						claimFailed = true;
						await emit("resource_claim_error", claim.error, s.transit.key, {
							resources: neededSpecs.map((sp) => sp.raw),
						});
						lastTickUnreadable += 1;
						await persist(s);
					}
				} else {
					await persist(s);
				}
				for (const effect of plannedEffects) {
					if (claimFailed && resourceGatedEffects.has(effect)) continue;
					if (effect.kind === "land_transit") {
						if (pendingOrders.length > 0) continue;
						landUnderway = true;
					}
					const extraHeld = effect.kind === "launch_seat" && usesReservedResources(effect.role) ? reservedNamesForSeats : [];
					void dispatch(graph, effect, activePolicy, extraHeld);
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
				const needsHoldWarnWatch = state.transit.resourceHeldSince !== null && resourceHoldWarnedAt !== state.transit.resourceHeldSince;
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
				} else if (needsHoldWarnWatch && state.transit.resourceHeldSince !== null) {
					const thresholdMs = activePolicy.warnResourceHoldSeconds * 1000;
					const elapsedMs = Math.max(0, now() - state.transit.resourceHeldSince);
					const remainingMs =
						elapsedMs >= thresholdMs ? activePolicy.recomputeIntervalSeconds * 1000 : Math.max(10, thresholdMs - elapsedMs);
					const winner = await Promise.race([
						wakeup.promise.then(() => "wake" as const),
						Bun.sleep(remainingMs).then(() => "timer" as const),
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
		if (exitedForResource !== null) {
			await markPoolEntryPausedForResource(
				options.dataDir,
				rootKey,
				exitedForResource.resourceRaw,
				exitedForResource.holder,
				exitedForResource.resources,
				rootEffectiveLaunch,
				now(),
				{ priority: exitedForResource.priority, cliLaunch: effectiveCliLaunch },
			).catch(() => {});
		}
		if (exitedWaitingExternalDeps || exitedForResource !== null) {
			await triggerLauncherPoolTick();
		}
	}
}
