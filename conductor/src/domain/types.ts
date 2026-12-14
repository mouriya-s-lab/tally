import type { Ref, TallyNodeSpec } from "../../../skills/gh-contract/src/contract/index.ts";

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
	readonly autoReplayEvidence: boolean;
	readonly autoPublishEvidence: boolean;
	readonly autoLand: boolean;
	readonly routing: RoutingConfig;
};

export type ItemStage =
	| { readonly kind: "pending_deps"; readonly waitingOn: readonly string[] }
	| { readonly kind: "implementing"; readonly prKey: string | null; readonly reason: string; readonly attempt: number }
	| { readonly kind: "publishing"; readonly prKey: string; readonly reasons: readonly string[] }
	| { readonly kind: "waiting_ci"; readonly prKey: string; readonly pendingChecks: readonly string[] }
	| { readonly kind: "replaying_evidence"; readonly prKey: string; readonly runnableCount: number }
	| {
			readonly kind: "collecting_evidence";
			readonly prKey: string;
			readonly reasons: readonly string[];
			readonly nextActions: readonly string[];
	  }
	| { readonly kind: "publishing_evidence"; readonly prKey: string }
	| { readonly kind: "reviewing"; readonly prKey: string; readonly mode: "full" | "incremental"; readonly cycle: number }
	| { readonly kind: "landing"; readonly prKey: string }
	| { readonly kind: "merged_to_buffer"; readonly mergeCommit: string; readonly prNumber: number }
	| { readonly kind: "done" }
	| { readonly kind: "blocked"; readonly reason: string; readonly recoverable: boolean };

export type IntegrationStage =
	| { readonly kind: "waiting_children"; readonly unmergedChildren: readonly string[] }
	| { readonly kind: "replaying_evidence"; readonly runnableCount: number }
	| { readonly kind: "collecting_evidence"; readonly reasons: readonly string[]; readonly nextActions: readonly string[] }
	| { readonly kind: "publishing_evidence" }
	| { readonly kind: "published"; readonly packUrl: string }
	| { readonly kind: "done" }
	| { readonly kind: "blocked"; readonly reason: string };

export type TreeClosureStage =
	| { readonly kind: "waiting_integration" }
	| { readonly kind: "waiting_tree_prs"; readonly missingRepos: readonly string[]; readonly problems: readonly string[] }
	| { readonly kind: "landing_tree"; readonly treePrs: readonly string[] }
	| { readonly kind: "done" }
	| { readonly kind: "blocked"; readonly reason: string };

export type ItemRecord = {
	readonly spec: TallyNodeSpec;
	readonly stage: ItemStage;
	readonly prRef: Ref | null;
	readonly prUrl: string | null;
	readonly revision: number;
	readonly reviewCycles: number;
	readonly ciFixCycles: number;
	readonly replayAttempts: number;
	readonly lastError: string | null;
	readonly lastSessionId: string | null;
	readonly updatedAt: Millis;
};

export type IntegrationRecord = {
	readonly spec: TallyNodeSpec;
	readonly stage: IntegrationStage;
	readonly revision: number;
	readonly replayAttempts: number;
	readonly lastError: string | null;
	readonly lastSessionId: string | null;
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
	readonly version: 1;
	readonly agendaId: string;
	readonly root: Ref;
	readonly rootKey: string;
	readonly rootTitle: string;
	readonly isTree: boolean;
	readonly bufferBranch: string | null;
	readonly status: AgendaStatus;
	readonly items: Readonly<Record<string, ItemRecord>>;
	readonly integration: IntegrationRecord | null;
	readonly closure: TreeClosureStage | null;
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
	  }
	| { readonly kind: "replay_evidence"; readonly targetKey: string; readonly ref: Ref; readonly isIntegration: boolean }
	| { readonly kind: "publish_evidence"; readonly targetKey: string; readonly ref: Ref; readonly isIntegration: boolean }
	| { readonly kind: "land_pr"; readonly targetKey: string; readonly prRef: Ref; readonly issueRef: Ref }
	| { readonly kind: "land_tree"; readonly rootRef: Ref };
