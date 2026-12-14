import type { CheckResult } from "../evidence/check.ts";
import type { Verdict } from "../gate.ts";
import type { Check, PrData } from "../github.ts";
import type { Diagnostic, Face } from "../model.ts";
import type { PatchId } from "../patch.ts";
import type { Ref, Repo } from "../ref.ts";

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
  readonly url: string;
};

export type TallyGraph = {
  readonly root: Ref;
  readonly rootKey: string;
  readonly rootTitle: string;
  readonly rootState: "OPEN" | "CLOSED";
  readonly isTree: boolean;
  readonly bufferBranch: string | null;
  readonly repos: readonly Repo[];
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

export type EvidenceAssessment =
  | { readonly kind: "satisfied"; readonly viaTestOnly: boolean; readonly check: CheckResult }
  | { readonly kind: "awaiting_ci"; readonly pendingChecks: readonly string[]; readonly check: CheckResult }
  | { readonly kind: "ci_failed"; readonly failedChecks: readonly string[]; readonly check: CheckResult }
  | { readonly kind: "unpushed_local_head"; readonly localHead: string; readonly prHead: string; readonly check: CheckResult }
  | { readonly kind: "replayable"; readonly runnableCount: number; readonly manualCount: number; readonly check: CheckResult }
  | { readonly kind: "incomplete"; readonly reasons: readonly string[]; readonly nextActions: readonly string[]; readonly check: CheckResult };

export type ReviewAssessment =
  | { readonly kind: "passed"; readonly verdictUrl: string; readonly patch: PatchId }
  | { readonly kind: "failed"; readonly verdictText: string; readonly verdictUrl: string; readonly gate: number | null; readonly verdict: Verdict }
  | { readonly kind: "missing"; readonly reason: string }
  | { readonly kind: "stale"; readonly previousVerdict: string; readonly previousUrl: string; readonly staleReasons: readonly string[]; readonly mode: "incremental" | "full" };

export type PrPackStatus =
  | { readonly kind: "current"; readonly url: string }
  | { readonly kind: "missing" }
  | { readonly kind: "outdated"; readonly url: string; readonly reason: string };

export type ItemAssessment =
  | { readonly kind: "closed" }
  | { readonly kind: "merged_to_buffer"; readonly mergeCommit: string; readonly prNumber: number; readonly mergedAt: string }
  | { readonly kind: "needs_implementation"; readonly pr: PrSnapshot | null; readonly reason: string }
  | { readonly kind: "needs_publish"; readonly pr: PrSnapshot; readonly reasons: readonly string[] }
  | { readonly kind: "waiting_ci"; readonly pr: PrSnapshot; readonly pendingChecks: readonly string[] }
  | { readonly kind: "ci_failed"; readonly pr: PrSnapshot; readonly failedChecks: readonly string[] }
  | { readonly kind: "evidence_replayable"; readonly pr: PrSnapshot; readonly runnableCount: number; readonly manualCount: number; readonly check: CheckResult }
  | { readonly kind: "needs_evidence"; readonly pr: PrSnapshot; readonly assessment: EvidenceAssessment }
  | { readonly kind: "needs_evidence_publish"; readonly pr: PrSnapshot; readonly reason: string }
  | { readonly kind: "needs_review"; readonly pr: PrSnapshot; readonly review: ReviewAssessment; readonly mode: "full" | "incremental" }
  | { readonly kind: "review_failed"; readonly pr: PrSnapshot; readonly review: Extract<ReviewAssessment, { readonly kind: "failed" }> }
  | { readonly kind: "ready_to_land"; readonly pr: PrSnapshot };

export type IntegrationAssessment =
  | { readonly kind: "closed" }
  | { readonly kind: "waiting_children"; readonly unmergedChildren: readonly string[] }
  | { readonly kind: "evidence_replayable"; readonly runnableCount: number; readonly manualCount: number; readonly check: CheckResult }
  | { readonly kind: "needs_evidence"; readonly reasons: readonly string[]; readonly nextActions: readonly string[]; readonly check: CheckResult }
  | { readonly kind: "published"; readonly packUrl: string };

export type TreeClosureAssessment =
  | { readonly kind: "closed" }
  | { readonly kind: "needs_tree_prs"; readonly missingRepos: readonly Repo[]; readonly problems: readonly Diagnostic[] }
  | { readonly kind: "waiting"; readonly reasons: readonly string[] }
  | { readonly kind: "blocked"; readonly problems: readonly Diagnostic[] }
  | { readonly kind: "ready_to_land"; readonly treePrs: readonly { readonly repo: Repo; readonly pr: Ref }[]; readonly repos: readonly Repo[] };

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
