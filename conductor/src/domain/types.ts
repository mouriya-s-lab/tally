import type { Ref, Repo } from "../../../skills/gh-contract/src/contract/index.ts";

export type Millis = number;

export type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

export type SeatRole = "deliver" | "review" | "integration";

export type HarnessSpec =
	| { readonly kind: "omp"; readonly profile: string; readonly model?: string; readonly effort?: string }
	| { readonly kind: "oar"; readonly runtime: string };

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
	readonly maxReviewCycles: number;
	readonly maxReplayAttempts: number;
	readonly maxCiFixCycles: number;
	readonly maxRunsWithoutProgress: number;
	readonly autoReplayEvidence: boolean;
	readonly autoPublishEvidence: boolean;
	readonly autoLand: boolean;
	readonly routing: RoutingConfig;
};

export type RunMark = { readonly mark: string; readonly count: number };

export type ItemStage =
	| { readonly kind: "pending_deps"; readonly waitingOn: readonly string[] }
	| { readonly kind: "implementing"; readonly prKey: string | null; readonly reason: string }
	| { readonly kind: "publishing"; readonly prKey: string; readonly reasons: readonly string[] }
	| { readonly kind: "waiting_ci"; readonly prKey: string; readonly pendingChecks: readonly string[] }
	| { readonly kind: "replaying_evidence"; readonly prKey: string; readonly runnableCount: number }
	| {
			readonly kind: "collecting_evidence";
			readonly prKey: string;
			readonly reasons: readonly string[];
			readonly nextActions: readonly string[];
	  }
	| { readonly kind: "publishing_evidence"; readonly prKey: string; readonly reason: string }
	| { readonly kind: "reviewing"; readonly prKey: string; readonly mode: "full" | "incremental"; readonly cycle: number }
	| { readonly kind: "landing"; readonly prKey: string }
	| { readonly kind: "merged_to_buffer"; readonly mergeCommit: string; readonly prNumber: number }
	| { readonly kind: "done" }
	| { readonly kind: "awaiting_human"; readonly reason: string }
	| { readonly kind: "blocked"; readonly reason: string };

export type IntegrationStage =
	| { readonly kind: "waiting_children"; readonly unmergedChildren: readonly string[] }
	| { readonly kind: "replaying_evidence"; readonly runnableCount: number }
	| { readonly kind: "collecting_evidence"; readonly reasons: readonly string[]; readonly nextActions: readonly string[] }
	| { readonly kind: "publishing_evidence" }
	| { readonly kind: "published"; readonly packUrl: string }
	| { readonly kind: "done" }
	| { readonly kind: "awaiting_human"; readonly reason: string }
	| { readonly kind: "blocked"; readonly reason: string };

export type ClosureStage =
	| { readonly kind: "waiting_items" }
	| { readonly kind: "opening_tree_prs"; readonly missingRepos: readonly Repo[] }
	| { readonly kind: "waiting_tree_prs"; readonly reasons: readonly string[] }
	| { readonly kind: "landing_tree"; readonly treePrs: readonly string[] }
	| { readonly kind: "done" }
	| { readonly kind: "awaiting_human"; readonly reason: string }
	| { readonly kind: "blocked"; readonly reason: string };

export type ItemRecord = {
	readonly key: string;
	readonly stage: ItemStage;
	readonly prRef: Ref | null;
	readonly prUrl: string | null;
	readonly prHead: string | null;
	readonly prBranch: string | null;
	readonly revision: number;
	readonly reviewCycles: number;
	readonly lastFailVerdict: string | null;
	readonly ciFixCycles: number;
	readonly lastFailedHead: string | null;
	readonly runs: RunMark | null;
	readonly lastError: string | null;
	readonly lastSessionId: string | null;
	readonly updatedAt: Millis;
};

export type IntegrationRecord = {
	readonly key: string;
	readonly stage: IntegrationStage;
	readonly revision: number;
	readonly runs: RunMark | null;
	readonly lastError: string | null;
	readonly lastSessionId: string | null;
	readonly updatedAt: Millis;
};

export type ClosureRecord = {
	readonly stage: ClosureStage;
	readonly runs: RunMark | null;
	readonly lastError: string | null;
	readonly updatedAt: Millis;
};

export type ActiveSeat = {
	readonly seatId: string;
	readonly targetKey: string;
	readonly role: SeatRole;
	readonly harness: HarnessSpec;
	readonly worktree: string;
	readonly sessionId: string | null;
	readonly revision: number;
	readonly startedAt: Millis;
};

export type AgendaStatus = "running" | "completed" | "blocked" | "stopped";

export type AgendaState = {
	readonly version: 2;
	readonly agendaId: string;
	readonly rootKey: string;
	readonly status: AgendaStatus;
	readonly graphErrors: readonly string[];
	readonly items: Readonly<Record<string, ItemRecord>>;
	readonly integration: IntegrationRecord | null;
	readonly closure: ClosureRecord | null;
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
	  }
	| {
			readonly kind: "replay_evidence";
			readonly targetKey: string;
			readonly ref: Ref;
			readonly isIntegration: boolean;
			readonly mark: string;
	  }
	| {
			readonly kind: "publish_evidence";
			readonly targetKey: string;
			readonly ref: Ref;
			readonly isIntegration: boolean;
			readonly mark: string;
	  }
	| { readonly kind: "land_pr"; readonly targetKey: string; readonly prRef: Ref; readonly issueRef: Ref; readonly mark: string }
	| {
			readonly kind: "open_tree_prs";
			readonly targetKey: string;
			readonly rootRef: Ref;
			readonly repos: readonly Repo[];
			readonly mark: string;
	  }
	| { readonly kind: "land_tree"; readonly targetKey: string; readonly rootRef: Ref; readonly mark: string };

export type SeatResult =
	| { readonly kind: "handed_off"; readonly submittedPr: Ref | null; readonly sessionId: string | null }
	| { readonly kind: "escalated"; readonly reason: string; readonly sessionId: string | null }
	| { readonly kind: "aborted"; readonly reason: string };

export type EffectResult =
	| {
			readonly kind: "seat_finished";
			readonly targetKey: string;
			readonly seatId: string;
			readonly mark: string;
			readonly result: SeatResult;
	  }
	| { readonly kind: "launch_failed"; readonly targetKey: string; readonly mark: string; readonly error: string }
	| { readonly kind: "action_finished"; readonly targetKey: string; readonly mark: string; readonly note: string | null }
	| { readonly kind: "action_blocked"; readonly targetKey: string; readonly reason: string };
