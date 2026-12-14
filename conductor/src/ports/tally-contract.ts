import {
	assessIntegration,
	assessItem,
	assessTreeClosure,
	evAttach,
	evRun,
	type IntegrationAssessment,
	type ItemAssessment,
	type LandOutcome,
	landIssueTree,
	landItemPr,
	loadTallyGraph,
	type OpenedTreePr,
	openMissingTreePrs,
	type PostedVerdict,
	type PublishEvidenceResult,
	postReviewVerdict,
	publishTargetEvidence,
	type Ref,
	type ReplayOptions,
	type ReplayReport,
	type Repo,
	replayTargetEvidence,
	type TallyGraph,
	type TallyNodeSpec,
	type TreeClosureAssessment,
	type TreeLandOutcome,
	type Verdict,
} from "../../../skills/gh-contract/src/contract/index.ts";

export type TallyContractPort = {
	loadGraph(rootRef: Ref): Promise<TallyGraph>;
	assessItem(node: TallyNodeSpec, knownPr?: Ref | null): Promise<ItemAssessment>;
	assessIntegration(node: TallyNodeSpec): Promise<IntegrationAssessment>;
	assessTreeClosure(rootRef: Ref): Promise<TreeClosureAssessment>;
	replayEvidence(ref: Ref, opts?: ReplayOptions): Promise<ReplayReport>;
	publishEvidence(ref: Ref): Promise<PublishEvidenceResult>;
	postVerdict(prRef: Ref, verdict: Verdict, body: string, design?: string | null): Promise<PostedVerdict>;
	landPr(
		prRef: Ref,
		issueRef: Ref,
		opts?: { readonly checkout?: string | null; readonly pollSeconds?: number; readonly timeoutSeconds?: number },
	): Promise<LandOutcome>;
	landTree(rootRef: Ref, opts?: { readonly pollSeconds?: number; readonly timeoutSeconds?: number }): Promise<TreeLandOutcome>;
	openTreePrs(rootRef: Ref, repos: readonly Repo[]): Promise<readonly OpenedTreePr[]>;
	recordRunEvidence: typeof evRun;
	recordAttachEvidence: typeof evAttach;
};

export function createLiveTallyContractPort(): TallyContractPort {
	return {
		loadGraph: loadTallyGraph,
		assessItem,
		assessIntegration,
		assessTreeClosure,
		replayEvidence: replayTargetEvidence,
		publishEvidence: publishTargetEvidence,
		postVerdict: postReviewVerdict,
		landPr: landItemPr,
		landTree: landIssueTree,
		openTreePrs: openMissingTreePrs,
		recordRunEvidence: evRun,
		recordAttachEvidence: evAttach,
	};
}
