import type { CheckResult } from "../evidence/check.ts";
import type { Verdict } from "../gate.ts";
import { type Check, type Comment, KEEPALIVE_MARKER, type PrData } from "../github.ts";
import type { Diagnostic, Face } from "../model.ts";
import type { PatchId } from "../patch.ts";
import type { Ref, Repo } from "../ref.ts";

export { KEEPALIVE_MARKER };

export type TallyNodeKind = "standard" | "no_code" | "integration";

export type TallyNodeSpec = {
  readonly ref: Ref;
  readonly key: string;
  readonly title: string;
  readonly state: "OPEN" | "CLOSED";
  readonly kind: TallyNodeKind;
  readonly parent: Ref | null;
  readonly codeRepo: Repo;
  readonly targetBase: string;
  readonly dependsOn: readonly Ref[];
  readonly composed: readonly Ref[];
  readonly faces: readonly Face[];
  readonly hasExternalFace: boolean;
  readonly bodyRev: string;
  readonly body?: string;
  readonly comments?: readonly Comment[];
  readonly url: string;
};

export type TallyGraph = {
  readonly root: Ref;
  readonly rootKey: string;
  readonly rootTitle: string;
  readonly rootState: "OPEN" | "CLOSED";
  readonly rootLabels?: readonly string[];
  readonly rootBody?: string;
  readonly rootComments?: readonly Comment[];
  readonly rootDependsOn?: readonly Ref[];
  readonly isTree: boolean;
  readonly transitBranch: string;
  readonly repos: readonly Repo[];
  readonly plannedRepos: readonly Repo[];
  readonly nodes: readonly TallyNodeSpec[];
  readonly integrationNode: TallyNodeSpec | null;
  readonly lintErrors: readonly string[];
};

export type SubjectFingerprint = {
  readonly head: string;
  readonly treeOid: string | null;
  readonly patchId: PatchId;
  readonly patchIdU0: PatchId;
  readonly base: string;
  readonly issueRev: string;
};

export type ChecksSummary = "success" | "pending" | "failure" | "none";

export type PrSnapshot = {
  readonly ref: Ref;
  readonly key: string;
  readonly url: string;
  readonly state: PrData["state"];
  readonly isDraft: boolean;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly headTreeOid: string | null;
  readonly baseRefName: string;
  readonly mergeable: PrData["mergeable"];
  readonly checks: readonly Check[];
  readonly nonEvChecksState: ChecksSummary;
  readonly pendingChecks: readonly string[];
  readonly failedChecks: readonly string[];
  readonly hasTestCheck: boolean;
  readonly fingerprint: SubjectFingerprint;
  readonly lintErrors: readonly string[];
};

export type ReviewAssessment =
  | { readonly kind: "passed"; readonly verdictUrl: string; readonly patch: PatchId }
  | { readonly kind: "failed"; readonly verdictText: string; readonly verdictUrl: string; readonly gate: number | null; readonly verdict: Verdict }
  | { readonly kind: "missing"; readonly reason: string }
  | { readonly kind: "stale"; readonly previousVerdict: string; readonly previousUrl: string; readonly staleReasons: readonly string[]; readonly mode: "incremental" | "full" };

export type ItemAssessment =
  | { readonly kind: "closed" }
  | { readonly kind: "merged_to_transit"; readonly mergeCommit: string; readonly prNumber: number; readonly mergedAt: string }
  | { readonly kind: "needs_implementation"; readonly pr: PrSnapshot | null; readonly reason: string }
  | { readonly kind: "needs_publish"; readonly pr: PrSnapshot; readonly reasons: readonly string[] }
  | { readonly kind: "needs_review"; readonly pr: PrSnapshot; readonly review: ReviewAssessment; readonly mode: "full" | "incremental" }
  | { readonly kind: "review_failed"; readonly pr: PrSnapshot; readonly review: Extract<ReviewAssessment, { readonly kind: "failed" }> }
  | { readonly kind: "waiting_mergeable"; readonly pr: PrSnapshot }
  | { readonly kind: "ready_to_land"; readonly pr: PrSnapshot };

export type QueueEvictReason =
  | "conflict"
  | "patch_changed"
  | "checks_failed"
  | "checks_cancelled"
  | "stale"
  | "stale-transaction"
  | "fork_pr"
  | "review_blocked"
  | "update_failed";

export type PrMergeQueueState =
  | { readonly kind: "idle" }
  | { readonly kind: "queued_for_turn"; readonly mode: "label" }
  | {
      readonly kind: "transaction_active";
      readonly mode: "label";
      readonly conflict: string | null;
      readonly rebasing: boolean;
      readonly unsettledCache: boolean;
    }
  | { readonly kind: "in_queue"; readonly mode: "native" | "label"; readonly state: string }
  | {
      readonly kind: "evicted";
      readonly detail: string;
      readonly reason: QueueEvictReason | null;
      readonly attemptsAtHead: number;
    };

export type TransitConflict = {
  readonly pr: Ref;
  readonly repo: Repo;
  readonly baseBranch: string;
  readonly headRefName: string;
  readonly headRefOid: string;
  readonly detail: string;
};

export type TransitAssessment =
  | { readonly kind: "closed" }
  | { readonly kind: "waiting_items"; readonly unmerged: readonly string[] }
  | { readonly kind: "needs_transit_prs"; readonly missingRepos: readonly Repo[] }
  | { readonly kind: "needs_transit_pr_sync"; readonly prs: readonly { readonly pr: Ref; readonly missing: readonly Ref[] }[]; readonly openPrHeads?: string }
  | {
      readonly kind: "needs_conflict_resolution";
      readonly head: string;
      readonly conflicts: readonly TransitConflict[];
      readonly openPrHeads?: string;
    }
  | { readonly kind: "needs_queue_release"; readonly prs: readonly Ref[]; readonly reason: string; readonly openPrHeads?: string }
  | { readonly kind: "needs_queue_begin"; readonly prs: readonly Ref[]; readonly openPrHeads?: string }
  | { readonly kind: "waiting_merge_queue"; readonly prs: readonly { readonly pr: Ref; readonly mode: "native" | "label"; readonly state: string }[]; readonly openPrHeads?: string }
  | { readonly kind: "waiting_ci"; readonly reasons: readonly string[]; readonly openPrHeads?: string }
  | { readonly kind: "ci_failed"; readonly head: string; readonly failedChecks: readonly string[]; readonly prs: readonly Ref[]; readonly openPrHeads?: string }
  | { readonly kind: "evidence_replayable"; readonly target: Ref; readonly runnableCount: number; readonly manualCount: number; readonly check: CheckResult; readonly openPrHeads?: string }
  | { readonly kind: "needs_evidence"; readonly target: Ref; readonly reasons: readonly string[]; readonly nextActions: readonly string[]; readonly check: CheckResult; readonly openPrHeads?: string }
  | { readonly kind: "needs_evidence_publish"; readonly target: Ref; readonly reason: string; readonly openPrHeads?: string }
  | { readonly kind: "needs_evidence_review"; readonly target: Ref; readonly packUrl: string; readonly openPrHeads?: string }
  | {
      readonly kind: "evidence_review_failed";
      readonly target: Ref;
      readonly packUrl: string;
      readonly verdictUrl: string;
      readonly findings: string;
      readonly openPrHeads?: string;
    }
  | { readonly kind: "blocked"; readonly problems: readonly Diagnostic[]; readonly releaseQueuePrs?: readonly Ref[]; readonly openPrHeads?: string }
  | { readonly kind: "ready_to_land"; readonly treePrs: readonly { readonly repo: Repo; readonly pr: Ref }[]; readonly repos: readonly Repo[]; readonly openPrHeads?: string };

export type PublishEvidenceResult =
  | { readonly kind: "published"; readonly ok: boolean; readonly url: string; readonly reasons: readonly string[] }
  | { readonly kind: "skipped_test_only" }
  | { readonly kind: "blocked_secrets"; readonly reasons: readonly string[] };

export type PostedVerdict = {
  readonly header: string;
  readonly url: string;
  readonly patchId: PatchId;
  readonly patchIdU0: PatchId;
};

export type PostedEvidenceVerdict = {
  readonly header: string;
  readonly url: string;
  readonly pack: string;
  readonly records: string;
};
