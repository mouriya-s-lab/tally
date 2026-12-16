import {
	assessItem,
	assessTransit,
	beginTransitTransaction,
	evAttach,
	evRun,
	type ItemAssessment,
	type LandOutcome,
	landIssueTree,
	landItemPr,
	loadTallyGraph,
	type OpenedTreePr,
	openHeldTransitPrs,
	openMissingTreePrs,
	type PostedVerdict,
	type PublishEvidenceResult,
	postReviewVerdict,
	publishTargetEvidence,
	type Ref,
	type ReplayOptions,
	type ReplayReport,
	type Repo,
	releaseTransitTransaction,
	replayTargetEvidence,
	type SyncedTreePrCloses,
	syncOpenTreePrCloses,
	type TallyGraph,
	type TallyNodeSpec,
	type TransitAssessment,
	type TreeLandOutcome,
	type Verdict,
} from "../../../skills/gh-contract/src/contract/index.ts";

export type TallyContractPort = {
	loadGraph(rootRef: Ref): Promise<TallyGraph>;
	assessItem(node: TallyNodeSpec, knownPr?: Ref | null): Promise<ItemAssessment>;
	assessTransit(graph: TallyGraph): Promise<TransitAssessment>;
	replayEvidence(target: Ref, opts?: ReplayOptions): Promise<ReplayReport>;
	publishEvidence(target: Ref): Promise<PublishEvidenceResult>;
	postVerdict(prRef: Ref, verdict: Verdict, body: string, design?: string | null): Promise<PostedVerdict>;
	landPr(
		prRef: Ref,
		issueRef: Ref,
		opts?: { readonly checkout?: string | null; readonly pollSeconds?: number; readonly timeoutSeconds?: number },
	): Promise<LandOutcome>;
	landTree(
		rootRef: Ref,
		opts?: { readonly pollSeconds?: number; readonly timeoutSeconds?: number; readonly enqueueOnly?: boolean },
	): Promise<TreeLandOutcome>;
	openTreePrs(rootRef: Ref, repos: readonly Repo[]): Promise<readonly OpenedTreePr[]>;
	syncTreePrCloses(rootRef: Ref, prs: readonly Ref[]): Promise<readonly SyncedTreePrCloses[]>;
	beginTransitTransaction(prs: readonly Ref[]): Promise<void>;
	releaseTransitTransaction(prs: readonly Ref[]): Promise<void>;
	openHeldTransitPrs(graph: TallyGraph): Promise<readonly Ref[]>;
	recordRunEvidence: typeof evRun;
	recordAttachEvidence: typeof evAttach;
};

export function createLiveTallyContractPort(): TallyContractPort {
	return {
		loadGraph: loadTallyGraph,
		assessItem,
		assessTransit,
		replayEvidence: replayTargetEvidence,
		publishEvidence: publishTargetEvidence,
		postVerdict: postReviewVerdict,
		landPr: landItemPr,
		landTree: landIssueTree,
		openTreePrs: openMissingTreePrs,
		syncTreePrCloses: syncOpenTreePrCloses,
		beginTransitTransaction,
		releaseTransitTransaction,
		openHeldTransitPrs,
		recordRunEvidence: evRun,
		recordAttachEvidence: evAttach,
	};
}
