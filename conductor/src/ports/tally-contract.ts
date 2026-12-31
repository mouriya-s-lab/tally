import {
	acquireClaim,
	assessItem,
	assessTransit,
	beginTransitTransaction,
	type Claim,
	type ClaimHolder,
	type ClaimOutcome,
	type CreateChildIssueInput,
	clearClosedClaim,
	createChildIssue,
	createManagedIssue,
	createPrLightProbeCache,
	type EvidenceVerdict,
	evAttach,
	evRun,
	getIssue,
	type IssueData,
	type ItemAssessment,
	issueState,
	type LandOutcome,
	landIssueTree,
	landItemPr,
	landingStarted,
	latestRateLimit,
	leaveTransitQueue,
	loadTallyGraph,
	type MaterializedIssueContext,
	type MaterializeIssueInput,
	materializeIssueContext,
	type OpenDeliveryPrInput,
	type OpenedTreePr,
	openDeliveryPr,
	openHeldTransitPrs,
	openMissingTreePrs,
	type PostedEvidenceVerdict,
	type PostedVerdict,
	type PrData,
	type PrLightProbeDelta,
	type PrQueueWatch,
	type PublishEvidenceResult,
	postComment,
	postEvidenceVerdict,
	postReviewVerdict,
	prLabelsRest,
	prMergeableRest,
	probePrLight,
	promoteStandaloneIssueToBug,
	prQueueWatchRest,
	publishTargetEvidence,
	type Ref,
	type ReleaseOutcome,
	type ReplayOptions,
	type ReplayReport,
	type Repo,
	readClaim,
	releaseClaim,
	releaseTransitTransaction,
	renewTransitLeases,
	replayTargetEvidence,
	type SyncedTreePrCloses,
	syncOpenTreePrCloses,
	type TallyGraph,
	type TallyNodeSpec,
	type TickCache,
	type TransitAssessment,
	type TransitTurn,
	type TreeLandOutcome,
	takeOverClaim,
	transitWaits,
	type Verdict,
} from "../../../skills/gh-contract/src/contract/index.ts";

export type TallyContractPort = {
	loadGraph(rootRef: Ref, cache?: TickCache): Promise<TallyGraph>;
	readClaim(root: Ref): Promise<Claim | null>;
	acquireClaim(root: Ref, holder: ClaimHolder): Promise<ClaimOutcome>;
	takeOverClaim(root: Ref, holder: ClaimHolder, expected: string): Promise<ClaimOutcome>;
	releaseClaim(root: Ref, holder: ClaimHolder): Promise<ReleaseOutcome>;
	clearClosedClaim(root: Ref): Promise<ReleaseOutcome>;
	getIssue(ref: Ref): Promise<IssueData>;
	issueState(ref: Ref): Promise<"OPEN" | "CLOSED">;
	assessItem(node: TallyNodeSpec, knownPr?: Ref | null, cache?: TickCache): Promise<ItemAssessment>;
	assessTransit(graph: TallyGraph, cache?: TickCache): Promise<TransitAssessment>;
	createChildIssue(input: CreateChildIssueInput): Promise<{ readonly issue: IssueData; readonly node: TallyNodeSpec }>;
	createStandaloneIssue(input: {
		readonly repo: Repo;
		readonly title: string;
		readonly body: string;
		readonly forbidDependsOn?: ReadonlySet<string>;
		readonly bug?: boolean;
	}): Promise<{ readonly issue: IssueData; readonly node: TallyNodeSpec | null }>;
	promoteStandaloneBug(ref: Ref): Promise<boolean>;
	openDeliveryPr(input: OpenDeliveryPrInput): Promise<{ readonly ref: Ref; readonly url: string }>;
	prLabels(ref: Ref): Promise<readonly string[]>;
	prQueueWatch?(ref: Ref): Promise<PrQueueWatch>;
	prLightProbe?(ref: Ref, opts?: { readonly includeChecks?: boolean }): Promise<PrLightProbeDelta>;
	rateLimitRemaining?(): number | null;
	prMergeable(ref: Ref): Promise<PrData["mergeable"]>;
	replayEvidence(target: Ref, opts?: ReplayOptions): Promise<ReplayReport>;
	publishEvidence(target: Ref): Promise<PublishEvidenceResult>;
	postVerdict(prRef: Ref, verdict: Verdict, body: string, design?: string | null): Promise<PostedVerdict>;
	postEvidenceVerdict(target: Ref, verdict: EvidenceVerdict, body: string): Promise<PostedEvidenceVerdict>;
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
	beginTransitTransaction(root: Ref, prs: readonly Ref[]): Promise<void>;
	releaseTransitTransaction(root: Ref, prs: readonly Ref[]): Promise<void>;
	transitWaits(graph: TallyGraph): Promise<readonly TransitTurn[]>;
	leaveTransitQueue(graph: TallyGraph): Promise<void>;
	openHeldTransitPrs(graph: TallyGraph): Promise<readonly Ref[]>;
	landingStarted(graph: TallyGraph): Promise<boolean>;
	renewTransitLeases(graph: TallyGraph): Promise<readonly Ref[]>;
	postComment(target: Ref, body: string): Promise<string>;
	recordRunEvidence: typeof evRun;
	recordAttachEvidence: typeof evAttach;
	materializeIssue?: (input: MaterializeIssueInput) => Promise<MaterializedIssueContext>;
};

export function createLiveTallyContractPort(): TallyContractPort {
	const prLightCache = createPrLightProbeCache();
	return {
		loadGraph: (rootRef, cache) => loadTallyGraph(rootRef, undefined, cache),
		readClaim: (root) => readClaim(root),
		acquireClaim: (root, holder) => acquireClaim(root, holder),
		takeOverClaim: (root, holder, expected) => takeOverClaim(root, holder, expected),
		releaseClaim: (root, holder) => releaseClaim(root, holder),
		clearClosedClaim: (root) => clearClosedClaim(root),
		getIssue: (ref) => getIssue(ref),
		issueState: (ref) => issueState(ref),
		assessItem: (node, knownPr, cache) => assessItem(node, knownPr, undefined, cache),
		assessTransit: (graph, cache) => assessTransit(graph, undefined, cache),
		createChildIssue: (input) => createChildIssue(input),
		createStandaloneIssue: (input) => createManagedIssue({ ...input, parent: null }),
		promoteStandaloneBug: (ref) => promoteStandaloneIssueToBug(ref),
		openDeliveryPr: (input) => openDeliveryPr(input),
		prLabels: (ref) => prLabelsRest(ref),
		prQueueWatch: (ref) => prQueueWatchRest(ref),
		prLightProbe: (ref, opts) => probePrLight(ref, { cache: prLightCache, includeChecks: opts?.includeChecks }),
		rateLimitRemaining: () => latestRateLimit()?.remaining ?? null,
		prMergeable: (ref) => prMergeableRest(ref),
		replayEvidence: replayTargetEvidence,
		publishEvidence: publishTargetEvidence,
		postVerdict: postReviewVerdict,
		postEvidenceVerdict,
		landPr: landItemPr,
		landTree: landIssueTree,
		openTreePrs: openMissingTreePrs,
		syncTreePrCloses: syncOpenTreePrCloses,
		beginTransitTransaction,
		releaseTransitTransaction,
		transitWaits,
		leaveTransitQueue,
		openHeldTransitPrs,
		landingStarted: (graph) => landingStarted(graph),
		renewTransitLeases: (graph) => renewTransitLeases(graph),
		postComment,
		recordRunEvidence: evRun,
		recordAttachEvidence: evAttach,
		materializeIssue: (input) => materializeIssueContext(input),
	};
}
