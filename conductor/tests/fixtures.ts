import { join } from "node:path";
import {
	type CheckResult,
	type IssueData,
	type PrSnapshot,
	type Ref,
	type Repo,
	sameRepo,
	type TallyGraph,
	type TallyNodeSpec,
	treeBranch,
} from "../../skills/gh-contract/src/contract/index.ts";
import { initAgenda } from "../src/domain/machine.ts";
import { applyHolds, dropNotices, recordWaits, refreshOrder } from "../src/domain/order.ts";
import type { ActiveSeat, AgendaState, GatewayConfig, SeatConversation } from "../src/domain/types.ts";
import { HARNESSES } from "../src/harness/index.ts";
import { createOmpStrategy } from "../src/harness/omp.ts";
import type { HarnessTable } from "../src/harness/strategy.ts";
import type { SeatHost } from "../src/ports/seat-host.ts";
import type { TallyContractPort } from "../src/ports/tally-contract.ts";
import { type AgendaEvent, agendaIdForRef, saveAgendaState } from "../src/runtime/store.ts";
import { configDirEnv, dropProviderKeys, removeAtExit, startFakeGateway, writeOmpProfile } from "./fake-gateway.ts";

export const repo = { owner: "acme", name: "app" };
export const P1 = "1".repeat(40);
export const H1 = "a".repeat(40);
export const H2 = "b".repeat(40);

export const ref = (number: number): Ref => ({ repo, number });

export const noClaim = async (): Promise<null> => null;

const fakeGateway = startFakeGateway();
removeAtExit(fakeGateway.dir);
export const gateway: GatewayConfig = fakeGateway.config;
const ompRoot = join(fakeGateway.dir, "omp");
writeOmpProfile(ompRoot, "tally", { config: "modelRoles:\n  default: anthropic/claude-sonnet-5-6:low\n" });
export const ompConfigDir = configDirEnv(ompRoot);
process.env.PI_CONFIG_DIR = ompConfigDir;
dropProviderKeys();

export const pauseAtProblem = (event: AgendaEvent): void => {
	if (event.kind === "problem_opened") process.emit("SIGUSR1");
};

export const withOmp = (bin: string): HarnessTable => ({ ...HARNESSES, omp: createOmpStrategy({ bin }) });

export const conversation = (sessionId: string, over: Partial<SeatConversation> = {}): SeatConversation => ({
	harness: { kind: "omp", profile: "tally" },
	sessionId,
	repo: "acme/app",
	folder: "/data/seats/a/seat-1",
	worktree: "/data/seats/a/seat-1/app",
	...over,
});

export function node(number: number, over: Partial<TallyNodeSpec> = {}): TallyNodeSpec {
	return {
		ref: ref(number),
		key: `acme/app#${number}`,
		title: `Issue ${number}`,
		state: "OPEN",
		kind: "standard",
		parent: null,
		codeRepo: repo,
		targetBase: `tree/acme-app-${number}`,
		dependsOn: [],
		composed: [],
		faces: ["cli"],
		hasExternalFace: false,
		bodyRev: "2026-11-01T00:00:00Z",
		url: `https://github.com/acme/app/issues/${number}`,
		...over,
	};
}

export function standaloneGraph(spec: TallyNodeSpec, lintErrors: readonly string[] = []): TallyGraph {
	return {
		root: spec.ref,
		rootKey: spec.key,
		rootTitle: spec.title,
		rootState: "OPEN",
		isTree: false,
		transitBranch: treeBranch(spec.ref),
		repos: [spec.codeRepo],
		plannedRepos: [spec.codeRepo],
		nodes: [spec],
		integrationNode: null,
		lintErrors,
	};
}

function uniqueRepos(repos: readonly Repo[]): readonly Repo[] {
	const out: Repo[] = [];
	for (const r of repos) {
		if (!out.some((existing) => sameRepo(existing, r))) out.push(r);
	}
	return out;
}

export function treeGraph(children: readonly TallyNodeSpec[], integration: TallyNodeSpec | null): TallyGraph {
	const plannedRepos = uniqueRepos([repo, ...children.map((c) => c.codeRepo), ...(integration !== null ? [integration.codeRepo] : [])]);
	return {
		root: ref(1),
		rootKey: "acme/app#1",
		rootTitle: "Tree",
		rootState: "OPEN",
		isTree: true,
		transitBranch: "tree/acme-app-1",
		repos: plannedRepos,
		plannedRepos,
		nodes: integration === null ? children : [...children, integration],
		integrationNode: integration,
		lintErrors: [],
	};
}

export function child(number: number, over: Partial<TallyNodeSpec> = {}): TallyNodeSpec {
	return node(number, { parent: ref(1), targetBase: "tree/acme-app-1", ...over });
}

export function prSnap(number: number, head: string = H1, over: Partial<PrSnapshot> = {}): PrSnapshot {
	return {
		ref: ref(number),
		key: `acme/app#${number}`,
		url: `https://github.com/acme/app/pull/${number}`,
		state: "OPEN",
		isDraft: false,
		headRefName: `tally/acme-app-${number}`,
		headRefOid: head,
		headTreeOid: null,
		baseRefName: "main",
		mergeable: "MERGEABLE",
		checks: [{ name: "test", state: "success" }],
		nonEvChecksState: "success",
		pendingChecks: [],
		failedChecks: [],
		hasTestCheck: true,
		fingerprint: { head, treeOid: null, patchId: P1, patchIdU0: P1, base: "main", issueRev: "r" },
		lintErrors: [],
		...over,
	};
}

export function check(complete: boolean, reasons: readonly string[] = complete ? [] : ["stale record"]): CheckResult {
	return {
		issue: {
			ref: ref(7),
			nodeId: "I",
			title: "t",
			state: "OPEN",
			stateReason: null,
			body: "",
			createdAt: "2026-11-01T00:00:00Z",
			bodyRev: "2026-11-01T00:00:00Z",
			url: "u",
			parent: null,
			subIssues: [],
			comments: [],
		},
		modeKind: "pr",
		declaredFaces: ["cli"],
		expectedOutcomeCount: 1,
		skippedOutcomes: [],
		recordsLoaded: 1,
		outcomes: [],
		acceptances: [],
		unseenFaces: [],
		complete,
		reasons,
		warnings: [],
		nextActions: [],
		patch: P1,
		heads: [],
		base: "c".repeat(40),
	};
}

export function issueData(r: Ref, over: Partial<IssueData> = {}): IssueData {
	return {
		ref: r,
		nodeId: `I_${r.repo.owner}_${r.repo.name}_${r.number}`,
		title: `Issue ${r.number}`,
		state: "OPEN",
		stateReason: null,
		body: "",
		createdAt: "2026-11-01T00:00:00Z",
		bodyRev: "2026-11-01T00:00:00Z",
		url: `https://github.com/${r.repo.owner}/${r.repo.name}/issues/${r.number}`,
		parent: null,
		subIssues: [],
		comments: [],
		...over,
	};
}

export function contract(over: Partial<TallyContractPort>): TallyContractPort {
	const unexpected = (name: string) => async (): Promise<never> => {
		throw new Error(`unexpected contract call ${name}`);
	};
	return {
		loadGraph: unexpected("loadGraph"),
		readClaim: async () => null,
		acquireClaim: async (root, holder) => ({ kind: "acquired", claim: { root, id: P1, holder, claimedAt: "2026-12-01T00:00:00Z" } }),
		takeOverClaim: unexpected("takeOverClaim"),
		releaseClaim: async () => ({ kind: "none" }),
		clearClosedClaim: async () => ({ kind: "none" }),
		getIssue: async (r) => issueData(r),
		issueState: async () => "OPEN",
		assessItem: unexpected("assessItem"),
		assessTransit: unexpected("assessTransit"),
		createChildIssue: unexpected("createChildIssue"),
		createStandaloneIssue: unexpected("createStandaloneIssue"),
		openDeliveryPr: unexpected("openDeliveryPr"),
		prLabels: async () => [],
		prMergeable: async () => "MERGEABLE",
		replayEvidence: unexpected("replayEvidence"),
		publishEvidence: unexpected("publishEvidence"),
		postVerdict: unexpected("postVerdict"),
		postEvidenceVerdict: unexpected("postEvidenceVerdict"),
		postComment: unexpected("postComment"),
		landPr: unexpected("landPr"),
		landTree: unexpected("landTree"),
		openTreePrs: unexpected("openTreePrs"),
		syncTreePrCloses: unexpected("syncTreePrCloses"),
		beginTransitTransaction: unexpected("beginTransitTransaction"),
		releaseTransitTransaction: unexpected("releaseTransitTransaction"),
		transitWaits: async () => [],
		leaveTransitQueue: async () => {},
		openHeldTransitPrs: async () => [],
		landingStarted: async () => false,
		renewTransitLeases: async () => [],
		recordRunEvidence: unexpected("recordRunEvidence"),
		recordAttachEvidence: unexpected("recordAttachEvidence"),
		...over,
	};
}

export function parked(state: AgendaState, keys: readonly string[], now: number, issue: string = state.rootKey): AgendaState {
	const known = recordWaits(
		state,
		keys.map((on) => ({ issue, on, root: on, source: { kind: "queue" }, at: now })),
	);
	const told = refreshOrder(known, { closed: new Set(), attended: () => false, cycles: [] }, now);
	const quiet = dropNotices(
		told,
		told.order.notices.map((notice) => notice.id),
	);
	return { ...applyHolds(quiet, new Set(), new Set(), now), status: "waiting_external_deps", updatedAt: now };
}

export const saveArranged = (dataDir: string, graph: TallyGraph): Promise<void> =>
	saveAgendaState(dataDir, initAgenda(agendaIdForRef(graph.root), graph, 1));

export function answersNotices(inner: SeatHost): SeatHost {
	return {
		...inner,
		async launch(req, onDone) {
			if (req.role !== "lead" || JSON.parse(await req.seatContext()).problems.length > 0) return inner.launch(req, onDone);
			const seat: ActiveSeat = {
				seatId: `notice-lead-${req.revision}`,
				targetKey: req.targetKey,
				role: req.role,
				harness: req.harness,
				repo: "acme/app",
				folder: "/lead",
				worktree: "/lead/app",
				sessionId: null,
				pid: null,
				revision: req.revision,
				startedAt: Date.now(),
			};
			setImmediate(() =>
				onDone(seat, { kind: "handed_off", handoff: { kind: "submit", prRef: null, summary: "read the notices" }, sessionId: null }),
			);
			return { ok: true, value: seat };
		},
	};
}
