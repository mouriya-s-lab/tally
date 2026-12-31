import type { Ref, Repo } from "../../../skills/gh-contract/src/contract/index.ts";

export type Millis = number;

export type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

export const SEAT_ROLES = ["lead", "deliver", "review", "ci_fix", "conflict_fix", "env_prep", "acceptance"] as const;

export type SeatRole = (typeof SEAT_ROLES)[number];

export type HarnessSpec =
	| { readonly kind: "omp"; readonly profile: string; readonly model?: string; readonly effort?: string }
	| { readonly kind: "agy"; readonly model?: string; readonly effort?: string }
	| { readonly kind: "dim"; readonly model?: string; readonly effort?: string };

export type GatewayConfig = {
	readonly url: string;
	readonly tokenFile: string;
};

export type SeatConversation = {
	readonly harness: HarnessSpec;
	readonly sessionId: string;
	readonly repo: string;
	readonly folder: string;
	readonly worktree: string;
};

export type SeatConversations = Readonly<Partial<Record<SeatRole, SeatConversation>>>;

export type RoutingConfig = {
	readonly defaultHarness: HarnessSpec;
	readonly roleOverrides: Readonly<Partial<Record<SeatRole, HarnessSpec>>>;
	readonly promptsDir: string | null;
};

export type ConductorPolicy = {
	readonly maxConcurrentSeats: number;
	readonly recomputeIntervalSeconds: number;
	readonly ciPollSeconds: number;
	readonly landTimeoutSeconds: number;
	readonly seatIdleTimeoutSeconds: number;
	readonly seatToolTimeoutSeconds?: number;
	readonly seatMaxRuntimeSeconds?: number;
	readonly waitStallTimeoutSeconds: number;
	readonly queueWaitStallTimeoutSeconds?: number;
	readonly maxReviewCycles: number;
	readonly maxReplayAttempts: number;
	readonly maxCiFixCycles: number;
	readonly maxConflictFixCycles: number;
	readonly maxRunsWithoutProgress: number;
	readonly warnResourceHoldSeconds: number;
	readonly maxAcceptanceCycles: number;
	readonly maxBugAcceptanceCycles: number;
	readonly maxDynamicFindingsPerRepo: number;
	readonly autoReplayEvidence: boolean;
	readonly routing: RoutingConfig;
};

export type RunMark = { readonly mark: string; readonly count: number };

export const WAIT_STEPS = ["implement", "merge", "evidence", "land"] as const;

export type WaitStep = (typeof WAIT_STEPS)[number];

export type WaitSource =
	{ readonly kind: "issue" } | { readonly kind: "queue" } | { readonly kind: "seat"; readonly role: SeatRole; readonly reason: string };

export type WaitPair = { readonly issue: string; readonly on: string; readonly step: WaitStep };

export type KnownWait = WaitPair & { readonly root: string; readonly source: WaitSource; readonly at: Millis };

export type PlannedWait = WaitPair & { readonly root: string; readonly note: string; readonly at: Millis };

export type Hold = {
	readonly step: WaitStep;
	readonly on: readonly string[];
	readonly done: readonly string[];
	readonly since: Millis;
};

export type ReleasedIssue = { readonly issue: string; readonly step: WaitStep; readonly closed: readonly string[] };

export type NoticeBody =
	| { readonly kind: "arrange" }
	| { readonly kind: "must_wait"; readonly waits: readonly WaitPair[] }
	| { readonly kind: "unblocked"; readonly released: readonly ReleasedIssue[] };

export type LeadNotice = NoticeBody & { readonly id: string; readonly at: Millis };

export type Attendance = "attended" | "unattended";

export type OrderRecord = {
	readonly sequence: readonly string[];
	readonly waits: readonly KnownWait[];
	readonly plan: readonly PlannedWait[];
	readonly holds: Readonly<Record<string, Hold>>;
	readonly told: Readonly<Record<string, Attendance>>;
	readonly cycles: readonly (readonly string[])[];
	readonly notices: readonly LeadNotice[];
	readonly nextNotice: number;
};

export type ItemStage =
	| { readonly kind: "pending_deps"; readonly waitingOn: readonly string[]; readonly step?: "merge" }
	| { readonly kind: "implementing"; readonly prKey: string | null; readonly reason: string }
	| { readonly kind: "publishing"; readonly prKey: string; readonly reasons: readonly string[] }
	| { readonly kind: "reviewing"; readonly prKey: string; readonly mode: "full" | "incremental"; readonly cycle: number }
	| { readonly kind: "waiting_mergeable"; readonly prKey: string }
	| {
			readonly kind: "waiting_external_deps";
			readonly waitingOn: readonly string[];
			readonly reason: string;
			readonly step: WaitStep;
	  }
	| { readonly kind: "landing"; readonly prKey: string }
	| { readonly kind: "merged_to_transit"; readonly mergeCommit: string; readonly prNumber: number }
	| { readonly kind: "done" }
	| { readonly kind: "blocked"; readonly reason: string };

export type TransitStage =
	| { readonly kind: "waiting_items"; readonly unmerged: readonly string[] }
	| { readonly kind: "opening_transit_prs"; readonly missingRepos: readonly Repo[] }
	| { readonly kind: "syncing_transit_prs"; readonly prs: readonly Ref[]; readonly missing: readonly string[] }
	| { readonly kind: "beginning_queue_transaction"; readonly prs: readonly Ref[] }
	| { readonly kind: "releasing_queue_transaction"; readonly prs: readonly Ref[]; readonly reason: string }
	| {
			readonly kind: "resolving_conflicts";
			readonly pr: Ref;
			readonly repo: Repo;
			readonly baseBranch: string;
			readonly headRefName: string;
			readonly head: string;
			readonly detail: string;
			readonly remainingCount: number;
			readonly cycle: number;
	  }
	| { readonly kind: "waiting_ci"; readonly reasons: readonly string[] }
	| {
			readonly kind: "fixing_ci";
			readonly head: string;
			readonly failedChecks: readonly string[];
			readonly prs: readonly string[];
			readonly cycle: number;
	  }
	| { readonly kind: "preparing_environment"; readonly target: string }
	| { readonly kind: "replaying_evidence"; readonly target: string; readonly runnableCount: number }
	| {
			readonly kind: "collecting_evidence";
			readonly target: string;
			readonly reasons: readonly string[];
			readonly nextActions: readonly string[];
	  }
	| { readonly kind: "publishing_evidence"; readonly target: string; readonly reason: string }
	| { readonly kind: "reviewing_evidence"; readonly target: string; readonly packUrl: string; readonly cycle: number }
	| { readonly kind: "landing"; readonly treePrs: readonly string[] }
	| { readonly kind: "waiting_merge_queue"; readonly prs: readonly string[]; readonly submitted?: true }
	| {
			readonly kind: "waiting_external_deps";
			readonly waitingOn: readonly string[];
			readonly reason: string;
			readonly step: WaitStep;
	  }
	| { readonly kind: "done" }
	| { readonly kind: "blocked"; readonly reason: string };

export type StepAttempt = { readonly role: SeatRole; readonly subject: string };

export type StuckSteps = Readonly<Partial<Record<SeatRole, { readonly count: number; readonly reasons: readonly string[] }>>>;

export type ItemRecord = {
	readonly key: string;
	readonly stage: ItemStage;
	readonly unpublished?: string;
	readonly guidance?: string;
	readonly prRef: Ref | null;
	readonly prUrl: string | null;
	readonly prHead: string | null;
	readonly prBranch: string | null;
	readonly revision: number;
	readonly reviewCycles: number;
	readonly lastFailVerdict: string | null;
	readonly stuck: StuckSteps;
	readonly attempt: StepAttempt | null;
	readonly runs: RunMark | null;
	readonly lastError: string | null;
	readonly conversations: SeatConversations;
	readonly updatedAt: Millis;
};

export type EnvironmentRecord = { readonly head: string | null; readonly ready: boolean };

export type TransitRecord = {
	readonly key: string;
	readonly stage: TransitStage;
	readonly unpublished?: string;
	readonly guidance?: string;
	readonly revision: number;
	readonly ciFixCycles: number;
	readonly lastFailedHead: string | null;
	readonly conflictFixCycles?: number;
	readonly conflictHeadsByPr?: Readonly<Record<string, readonly string[]>>;
	readonly openPrHeads?: string | null;
	readonly acceptanceCycles: number;
	readonly evidenceReviewCycles: number;
	readonly lastEvidenceFailVerdict: string | null;
	readonly dynamicFindings: number;
	readonly dynamicFindingsByRepo: Readonly<Record<string, number>>;
	readonly upstreamIssuesFiled: number;
	readonly resourceHeldSince: Millis | null;
	readonly heldResources: readonly string[];
	readonly environment?: EnvironmentRecord;
	readonly stuck: StuckSteps;
	readonly attempt: StepAttempt | null;
	readonly runs: RunMark | null;
	readonly lastError: string | null;
	readonly conversations: SeatConversations;
	readonly updatedAt: Millis;
};

export type LeadDecision = {
	readonly at: Millis;
	readonly targetKey: string;
	readonly problem: string;
	readonly instruction: string;
};

export type LeadRecord = {
	readonly key: string;
	readonly conversations: SeatConversations;
	readonly revision: number;
	readonly rounds: number;
	readonly roundMark: string | null;
	readonly retryAt: Millis | null;
	readonly lastError: string | null;
	readonly decisions: readonly LeadDecision[];
};

export const AGENDA_STATE_VERSION = 3 as const;

export type AgendaLaunch = {
	readonly configPath: string | null;
	readonly harness: HarnessSpec | null;
	readonly promptsDir: string | null;
	readonly workspace: string | null;
	readonly repos: Readonly<Record<string, string>>;
	readonly env: Readonly<Record<string, string>>;
	readonly autoReplayEvidence?: boolean;
};

export const EMPTY_LAUNCH: AgendaLaunch = {
	configPath: null,
	harness: null,
	promptsDir: null,
	workspace: null,
	repos: {},
	env: {},
};

export type ActiveSeat = {
	readonly seatId: string;
	readonly targetKey: string;
	readonly role: SeatRole;
	readonly harness: HarnessSpec;
	readonly repo: string;
	readonly folder: string;
	readonly worktree: string;
	readonly sessionId: string | null;
	readonly pid: number | null;
	readonly revision: number;
	readonly startedAt: Millis;
	readonly heldResources?: readonly string[];
	readonly takeover?: true;
};

export type AgendaEventKind =
	| "dynamic_findings_warning"
	| "repeated_repo_rework_warning"
	| "resource_hold_warning"
	| "resource_acquired"
	| "resource_deferred"
	| "evidence_outdated"
	| "acceptance_circuit_broken";

export type AgendaStatus = "running" | "paused" | "completed" | "stopped" | "waiting_external_deps";

export type ClaimWait = { readonly id: string; readonly holder: string; readonly since: Millis; readonly checkAt: Millis };

export type AgendaState = {
	readonly version: typeof AGENDA_STATE_VERSION;
	readonly agendaId: string;
	readonly rootKey: string;
	readonly status: AgendaStatus;
	readonly launch: AgendaLaunch;
	readonly cliLaunch?: AgendaLaunch;
	readonly resources: readonly string[];
	readonly pausedAt: Millis | null;
	readonly pausedForResource: string | null;
	readonly graphErrors: readonly string[];
	readonly heldBy?: ClaimWait | undefined;
	readonly order: OrderRecord;
	readonly items: Readonly<Record<string, ItemRecord>>;
	readonly transit: TransitRecord;
	readonly lead: LeadRecord;
	readonly activeSeats: Readonly<Record<string, ActiveSeat>>;
	readonly createdAt: Millis;
	readonly updatedAt: Millis;
};

export type ConductorEffect =
	| {
			readonly kind: "launch_seat";
			readonly targetKey: string;
			readonly role: SeatRole;
			readonly revision: number;
			readonly reason: string;
			readonly mark: string;
			readonly takeover?: true;
	  }
	| {
			readonly kind: "replay_evidence";
			readonly targetKey: string;
			readonly ref: Ref;
			readonly mark: string;
	  }
	| {
			readonly kind: "publish_evidence";
			readonly targetKey: string;
			readonly ref: Ref;
			readonly mark: string;
	  }
	| { readonly kind: "land_pr"; readonly targetKey: string; readonly prRef: Ref; readonly issueRef: Ref; readonly mark: string }
	| {
			readonly kind: "open_transit_prs";
			readonly targetKey: string;
			readonly rootRef: Ref;
			readonly repos: readonly Repo[];
			readonly mark: string;
	  }
	| {
			readonly kind: "sync_transit_prs";
			readonly targetKey: string;
			readonly rootRef: Ref;
			readonly prs: readonly Ref[];
			readonly mark: string;
	  }
	| {
			readonly kind: "begin_queue_transaction";
			readonly targetKey: string;
			readonly prs: readonly Ref[];
			readonly mark: string;
	  }
	| {
			readonly kind: "release_queue_transaction";
			readonly targetKey: string;
			readonly prs: readonly Ref[];
			readonly mark: string;
	  }
	| { readonly kind: "land_transit"; readonly targetKey: string; readonly rootRef: Ref; readonly mark: string };

export type SeatResult =
	| {
			readonly kind: "handed_off";
			readonly submittedPr: Ref | null;
			readonly filedUpstream?: readonly string[];
			readonly seenNotices?: readonly string[];
	  }
	| {
			readonly kind: "waiting_external_deps";
			readonly waitingOn: readonly string[];
			readonly reason: string;
	  }
	| { readonly kind: "environment_rejected"; readonly reason: string }
	| { readonly kind: "escalated"; readonly reason: string }
	| { readonly kind: "unpublished"; readonly reason: string }
	| { readonly kind: "aborted"; readonly reason: string };

export type EffectResult =
	| {
			readonly kind: "seat_finished";
			readonly targetKey: string;
			readonly seatId: string;
			readonly mark: string;
			readonly role: SeatRole;
			readonly conversation: SeatConversation | null;
			readonly result: SeatResult;
	  }
	| {
			readonly kind: "launch_failed";
			readonly targetKey: string;
			readonly role: SeatRole;
			readonly mark: string;
			readonly error: string;
	  }
	| {
			readonly kind: "action_finished";
			readonly targetKey: string;
			readonly mark: string;
			readonly note: string | null;
			readonly action?: Exclude<ConductorEffect["kind"], "launch_seat">;
			readonly landed?: { readonly mergeCommit: string; readonly prNumber: number };
			readonly conflictFiles?: readonly string[];
			readonly landTransitMerged?: boolean;
	  }
	| { readonly kind: "action_blocked"; readonly targetKey: string; readonly reason: string };
