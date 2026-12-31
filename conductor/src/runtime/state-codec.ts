import { dirname } from "node:path";
import type { Ref, Repo } from "../../../skills/gh-contract/src/contract/index.ts";
import { newLead } from "../domain/machine.ts";
import { EMPTY_ORDER } from "../domain/order.ts";
import {
	type ActiveSeat,
	AGENDA_STATE_VERSION,
	type AgendaLaunch,
	type AgendaState,
	type AgendaStatus,
	type ClaimWait,
	type EnvironmentRecord,
	type HarnessSpec,
	type Hold,
	type ItemRecord,
	type ItemStage,
	type KnownWait,
	type LeadDecision,
	type LeadNotice,
	type LeadRecord,
	type OrderRecord,
	type PlannedWait,
	type ReleasedIssue,
	type Result,
	type RunMark,
	SEAT_ROLES,
	type SeatConversation,
	type SeatConversations,
	type SeatRole,
	type StepAttempt,
	type StuckSteps,
	type TransitRecord,
	type TransitStage,
	WAIT_STEPS,
	type WaitPair,
	type WaitSource,
	type WaitStep,
} from "../domain/types.ts";
import { decodeHarnessSpec } from "./harness-codec.ts";

class CodecError extends Error {}

type Raw = Readonly<Record<string, unknown>>;

function fail(path: string, expected: string): never {
	throw new CodecError(`${path}: expected ${expected}`);
}

function rec(v: unknown, path: string): Raw {
	return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Raw) : fail(path, "object");
}

function str(v: unknown, path: string): string {
	return typeof v === "string" ? v : fail(path, "string");
}

function strOrNull(v: unknown, path: string): string | null {
	return v === null ? null : str(v, path);
}

function bool(v: unknown, path: string): boolean {
	return typeof v === "boolean" ? v : fail(path, "boolean");
}

function int(v: unknown, path: string): number {
	return typeof v === "number" && Number.isInteger(v) ? v : fail(path, "integer");
}

function nonNegInt(v: unknown, path: string): number {
	const n = int(v, path);
	return n >= 0 ? n : fail(path, "non-negative integer");
}

function intOrNull(v: unknown, path: string): number | null {
	return v === null ? null : int(v, path);
}

function list<T>(v: unknown, path: string, item: (x: unknown, p: string) => T): readonly T[] {
	return Array.isArray(v) ? v.map((x, i) => item(x, `${path}[${i}]`)) : fail(path, "array");
}

function oneOf<T extends string>(v: unknown, path: string, options: readonly T[]): T {
	const s = str(v, path);
	return options.find((o) => o === s) ?? fail(path, options.join(" | "));
}

function repo(v: unknown, path: string): Repo {
	const r = rec(v, path);
	return { owner: str(r.owner, `${path}.owner`), name: str(r.name, `${path}.name`) };
}

function ref(v: unknown, path: string): Ref {
	const r = rec(v, path);
	return { repo: repo(r.repo, `${path}.repo`), number: int(r.number, `${path}.number`) };
}

function runs(v: unknown, path: string): RunMark | null {
	if (v === null) return null;
	const r = rec(v, path);
	return { mark: str(r.mark, `${path}.mark`), count: int(r.count, `${path}.count`) };
}

function strings(v: unknown, path: string): readonly string[] {
	return list(v, path, str);
}

function waitStep(v: unknown, path: string): WaitStep {
	return oneOf(v, path, WAIT_STEPS);
}

function heldStep(v: unknown, path: string, before: WaitStep): WaitStep {
	return v === undefined ? before : waitStep(v, path);
}

function itemStage(v: unknown, path: string): ItemStage {
	const r = rec(v, path);
	const kind = oneOf(r.kind, `${path}.kind`, [
		"pending_deps",
		"implementing",
		"publishing",
		"reviewing",
		"waiting_mergeable",
		"waiting_external_deps",
		"landing",
		"merged_to_transit",
		"done",
		"blocked",
	]);
	switch (kind) {
		case "pending_deps":
			return {
				kind,
				waitingOn: strings(r.waitingOn, `${path}.waitingOn`),
				...(r.step === undefined ? {} : { step: oneOf(r.step, `${path}.step`, ["merge"] as const) }),
			};
		case "implementing":
			return { kind, prKey: strOrNull(r.prKey, `${path}.prKey`), reason: str(r.reason, `${path}.reason`) };
		case "publishing":
			return { kind, prKey: str(r.prKey, `${path}.prKey`), reasons: strings(r.reasons, `${path}.reasons`) };
		case "reviewing":
			return {
				kind,
				prKey: str(r.prKey, `${path}.prKey`),
				mode: oneOf(r.mode, `${path}.mode`, ["full", "incremental"]),
				cycle: int(r.cycle, `${path}.cycle`),
			};
		case "waiting_mergeable":
		case "landing":
			return { kind, prKey: str(r.prKey, `${path}.prKey`) };
		case "waiting_external_deps":
			return {
				kind,
				waitingOn: strings(r.waitingOn, `${path}.waitingOn`),
				reason: str(r.reason, `${path}.reason`),
				step: heldStep(r.step, `${path}.step`, "implement"),
			};
		case "merged_to_transit":
			return { kind, mergeCommit: str(r.mergeCommit, `${path}.mergeCommit`), prNumber: int(r.prNumber, `${path}.prNumber`) };
		case "done":
			return { kind };
		case "blocked":
			return { kind, reason: str(r.reason, `${path}.reason`) };
	}
}

function transitStage(v: unknown, path: string): TransitStage {
	const r = rec(v, path);
	const kind = oneOf(r.kind, `${path}.kind`, [
		"waiting_items",
		"opening_transit_prs",
		"syncing_transit_prs",
		"beginning_queue_transaction",
		"releasing_queue_transaction",
		"resolving_conflicts",
		"waiting_ci",
		"fixing_ci",
		"preparing_environment",
		"replaying_evidence",
		"collecting_evidence",
		"publishing_evidence",
		"reviewing_evidence",
		"landing",
		"waiting_merge_queue",
		"waiting_external_deps",
		"done",
		"blocked",
	]);
	switch (kind) {
		case "waiting_items":
			return { kind, unmerged: strings(r.unmerged, `${path}.unmerged`) };
		case "opening_transit_prs":
			return { kind, missingRepos: list(r.missingRepos, `${path}.missingRepos`, repo) };
		case "syncing_transit_prs":
			return { kind, prs: list(r.prs, `${path}.prs`, ref), missing: strings(r.missing, `${path}.missing`) };
		case "beginning_queue_transaction":
			return { kind, prs: list(r.prs, `${path}.prs`, ref) };
		case "releasing_queue_transaction":
			return { kind, prs: list(r.prs, `${path}.prs`, ref), reason: str(r.reason, `${path}.reason`) };
		case "resolving_conflicts":
			return {
				kind,
				pr: ref(r.pr, `${path}.pr`),
				repo: repo(r.repo, `${path}.repo`),
				baseBranch: str(r.baseBranch, `${path}.baseBranch`),
				headRefName: str(r.headRefName, `${path}.headRefName`),
				head: str(r.head, `${path}.head`),
				detail: str(r.detail, `${path}.detail`),
				remainingCount: int(r.remainingCount, `${path}.remainingCount`),
				cycle: int(r.cycle, `${path}.cycle`),
			};
		case "waiting_ci":
			return { kind, reasons: strings(r.reasons, `${path}.reasons`) };
		case "fixing_ci":
			return {
				kind,
				head: str(r.head, `${path}.head`),
				failedChecks: strings(r.failedChecks, `${path}.failedChecks`),
				prs: strings(r.prs, `${path}.prs`),
				cycle: int(r.cycle, `${path}.cycle`),
			};
		case "preparing_environment":
			return { kind, target: str(r.target, `${path}.target`) };
		case "replaying_evidence":
			return { kind, target: str(r.target, `${path}.target`), runnableCount: int(r.runnableCount, `${path}.runnableCount`) };
		case "collecting_evidence":
			return {
				kind,
				target: str(r.target, `${path}.target`),
				reasons: strings(r.reasons, `${path}.reasons`),
				nextActions: strings(r.nextActions, `${path}.nextActions`),
			};
		case "publishing_evidence":
			return { kind, target: str(r.target, `${path}.target`), reason: str(r.reason, `${path}.reason`) };
		case "reviewing_evidence":
			return {
				kind,
				target: str(r.target, `${path}.target`),
				packUrl: str(r.packUrl, `${path}.packUrl`),
				cycle: int(r.cycle, `${path}.cycle`),
			};
		case "landing":
			return { kind, treePrs: strings(r.treePrs, `${path}.treePrs`) };
		case "waiting_merge_queue":
			return { kind, prs: strings(r.prs, `${path}.prs`), ...(r.submitted === true ? { submitted: true as const } : {}) };
		case "waiting_external_deps":
			return {
				kind,
				waitingOn: strings(r.waitingOn, `${path}.waitingOn`),
				reason: str(r.reason, `${path}.reason`),
				step: heldStep(r.step, `${path}.step`, "evidence"),
			};
		case "done":
			return { kind };
		case "blocked":
			return { kind, reason: str(r.reason, `${path}.reason`) };
	}
}

function item(v: unknown, path: string): ItemRecord {
	const r = rec(v, path);
	return {
		key: str(r.key, `${path}.key`),
		stage: itemStage(r.stage, `${path}.stage`),
		...(r.unpublished === undefined ? {} : { unpublished: str(r.unpublished, `${path}.unpublished`) }),
		...(r.guidance === undefined ? {} : { guidance: str(r.guidance, `${path}.guidance`) }),
		prRef: r.prRef === null ? null : ref(r.prRef, `${path}.prRef`),
		prUrl: strOrNull(r.prUrl, `${path}.prUrl`),
		prHead: strOrNull(r.prHead, `${path}.prHead`),
		prBranch: strOrNull(r.prBranch, `${path}.prBranch`),
		revision: int(r.revision, `${path}.revision`),
		reviewCycles: int(r.reviewCycles, `${path}.reviewCycles`),
		lastFailVerdict: strOrNull(r.lastFailVerdict, `${path}.lastFailVerdict`),
		stuck: stuck(r.stuck, `${path}.stuck`),
		attempt: attempt(r.attempt, `${path}.attempt`),
		runs: runs(r.runs, `${path}.runs`),
		lastError: strOrNull(r.lastError, `${path}.lastError`),
		conversations: conversations(r.conversations, `${path}.conversations`),
		updatedAt: int(r.updatedAt, `${path}.updatedAt`),
	};
}

function environment(v: unknown, path: string): EnvironmentRecord {
	const r = rec(v, path);
	return { head: strOrNull(r.head, `${path}.head`), ready: bool(r.ready, `${path}.ready`) };
}

function attempt(v: unknown, path: string): StepAttempt | null {
	if (v === undefined || v === null) return null;
	const r = rec(v, path);
	return { role: oneOf<SeatRole>(r.role, `${path}.role`, SEAT_ROLES), subject: str(r.subject, `${path}.subject`) };
}

function stuck(v: unknown, path: string): StuckSteps {
	if (v === undefined) return {};
	const out: Partial<Record<SeatRole, StuckSteps[SeatRole]>> = {};
	for (const [key, value] of Object.entries(rec(v, path))) {
		const role = oneOf<SeatRole>(key, path, SEAT_ROLES);
		const r = rec(value, `${path}.${role}`);
		out[role] = { count: int(r.count, `${path}.${role}.count`), reasons: strings(r.reasons, `${path}.${role}.reasons`) };
	}
	return out;
}

function transit(v: unknown, path: string): TransitRecord {
	const r = rec(v, path);
	return {
		key: str(r.key, `${path}.key`),
		stage: transitStage(r.stage, `${path}.stage`),
		...(r.unpublished === undefined ? {} : { unpublished: str(r.unpublished, `${path}.unpublished`) }),
		...(r.guidance === undefined ? {} : { guidance: str(r.guidance, `${path}.guidance`) }),
		revision: int(r.revision, `${path}.revision`),
		ciFixCycles: int(r.ciFixCycles, `${path}.ciFixCycles`),
		lastFailedHead: strOrNull(r.lastFailedHead, `${path}.lastFailedHead`),
		conflictFixCycles: r.conflictFixCycles === undefined ? 0 : int(r.conflictFixCycles, `${path}.conflictFixCycles`),
		conflictHeadsByPr: r.conflictHeadsByPr === undefined ? {} : keyed(r.conflictHeadsByPr, `${path}.conflictHeadsByPr`, strings),
		openPrHeads: r.openPrHeads === undefined ? null : strOrNull(r.openPrHeads, `${path}.openPrHeads`),
		acceptanceCycles: r.acceptanceCycles === undefined ? 0 : nonNegInt(r.acceptanceCycles, `${path}.acceptanceCycles`),
		evidenceReviewCycles: r.evidenceReviewCycles === undefined ? 0 : nonNegInt(r.evidenceReviewCycles, `${path}.evidenceReviewCycles`),
		lastEvidenceFailVerdict:
			r.lastEvidenceFailVerdict === undefined ? null : strOrNull(r.lastEvidenceFailVerdict, `${path}.lastEvidenceFailVerdict`),
		dynamicFindings: r.dynamicFindings === undefined ? 0 : nonNegInt(r.dynamicFindings, `${path}.dynamicFindings`),
		dynamicFindingsByRepo:
			r.dynamicFindingsByRepo === undefined ? {} : keyed(r.dynamicFindingsByRepo, `${path}.dynamicFindingsByRepo`, nonNegInt),
		upstreamIssuesFiled: r.upstreamIssuesFiled === undefined ? 0 : nonNegInt(r.upstreamIssuesFiled, `${path}.upstreamIssuesFiled`),
		resourceHeldSince: r.resourceHeldSince === undefined ? null : intOrNull(r.resourceHeldSince, `${path}.resourceHeldSince`),
		heldResources: r.heldResources === undefined ? [] : strings(r.heldResources, `${path}.heldResources`),
		...(r.environment === undefined ? {} : { environment: environment(r.environment, `${path}.environment`) }),
		stuck: stuck(r.stuck, `${path}.stuck`),
		attempt: attempt(r.attempt, `${path}.attempt`),
		runs: runs(r.runs, `${path}.runs`),
		lastError: strOrNull(r.lastError, `${path}.lastError`),
		conversations: conversations(r.conversations, `${path}.conversations`),
		updatedAt: int(r.updatedAt, `${path}.updatedAt`),
	};
}

function harness(v: unknown, path: string): HarnessSpec {
	const decoded = decodeHarnessSpec(v, path);
	if (!decoded.ok) throw new CodecError(decoded.error);
	return decoded.value;
}

function conversation(v: unknown, path: string): SeatConversation {
	const r = rec(v, path);
	return {
		harness: harness(r.harness, `${path}.harness`),
		sessionId: str(r.sessionId, `${path}.sessionId`),
		repo: str(r.repo, `${path}.repo`),
		folder: str(r.folder, `${path}.folder`),
		worktree: str(r.worktree, `${path}.worktree`),
	};
}

function conversations(v: unknown, path: string): SeatConversations {
	if (v === undefined) return {};
	const out: Partial<Record<SeatRole, SeatConversation>> = {};
	for (const [key, value] of Object.entries(rec(v, path))) {
		const role = oneOf<SeatRole>(key, path, SEAT_ROLES);
		out[role] = conversation(value, `${path}.${role}`);
	}
	return out;
}

function decision(v: unknown, path: string): LeadDecision {
	const r = rec(v, path);
	return {
		at: int(r.at, `${path}.at`),
		targetKey: str(r.targetKey, `${path}.targetKey`),
		problem: str(r.problem, `${path}.problem`),
		instruction: str(r.instruction, `${path}.instruction`),
	};
}

function lead(v: unknown, path: string): LeadRecord {
	const r = rec(v, path);
	return {
		key: str(r.key, `${path}.key`),
		conversations: conversations(r.conversations, `${path}.conversations`),
		revision: int(r.revision, `${path}.revision`),
		rounds: nonNegInt(r.rounds, `${path}.rounds`),
		roundMark: strOrNull(r.roundMark, `${path}.roundMark`),
		retryAt: intOrNull(r.retryAt, `${path}.retryAt`),
		lastError: strOrNull(r.lastError, `${path}.lastError`),
		decisions: list(r.decisions, `${path}.decisions`, decision),
	};
}

function waitPair(v: unknown, path: string): WaitPair {
	const r = rec(v, path);
	return { issue: str(r.issue, `${path}.issue`), on: str(r.on, `${path}.on`), step: waitStep(r.step, `${path}.step`) };
}

function waitSource(v: unknown, path: string): WaitSource {
	const r = rec(v, path);
	const kind = oneOf(r.kind, `${path}.kind`, ["issue", "queue", "seat"]);
	switch (kind) {
		case "issue":
		case "queue":
			return { kind };
		case "seat":
			return { kind, role: oneOf<SeatRole>(r.role, `${path}.role`, SEAT_ROLES), reason: str(r.reason, `${path}.reason`) };
	}
}

function knownWait(v: unknown, path: string): KnownWait {
	const r = rec(v, path);
	return {
		...waitPair(r, path),
		root: str(r.root, `${path}.root`),
		source: waitSource(r.source, `${path}.source`),
		at: int(r.at, `${path}.at`),
	};
}

function plannedWait(v: unknown, path: string): PlannedWait {
	const r = rec(v, path);
	return { ...waitPair(r, path), root: str(r.root, `${path}.root`), note: str(r.note, `${path}.note`), at: int(r.at, `${path}.at`) };
}

function hold(v: unknown, path: string): Hold {
	const r = rec(v, path);
	return {
		step: waitStep(r.step, `${path}.step`),
		on: strings(r.on, `${path}.on`),
		done: strings(r.done, `${path}.done`),
		since: int(r.since, `${path}.since`),
	};
}

function releasedIssue(v: unknown, path: string): ReleasedIssue {
	const r = rec(v, path);
	return {
		issue: str(r.issue, `${path}.issue`),
		step: waitStep(r.step, `${path}.step`),
		closed: strings(r.closed, `${path}.closed`),
	};
}

function notice(v: unknown, path: string): LeadNotice {
	const r = rec(v, path);
	const base = { id: str(r.id, `${path}.id`), at: int(r.at, `${path}.at`) };
	const kind = oneOf(r.kind, `${path}.kind`, ["arrange", "must_wait", "unblocked"]);
	switch (kind) {
		case "arrange":
			return { ...base, kind };
		case "must_wait":
			return { ...base, kind, waits: list(r.waits, `${path}.waits`, waitPair) };
		case "unblocked":
			return { ...base, kind, released: list(r.released, `${path}.released`, releasedIssue) };
	}
}

function order(v: unknown, path: string): OrderRecord {
	const r = rec(v, path);
	return {
		sequence: strings(r.sequence, `${path}.sequence`),
		waits: list(r.waits, `${path}.waits`, knownWait),
		plan: list(r.plan, `${path}.plan`, plannedWait),
		holds: keyed(r.holds, `${path}.holds`, hold),
		told: keyed(r.told, `${path}.told`, (x, p) => oneOf(x, p, ["attended", "unattended"])),
		cycles: list(r.cycles, `${path}.cycles`, strings),
		notices: list(r.notices, `${path}.notices`, notice),
		nextNotice: int(r.nextNotice, `${path}.nextNotice`),
	};
}

function orderFromStages(state: Raw): OrderRecord {
	const items = Object.values(keyed(state.items, "state.items", item));
	const { stage: transitNow } = transit(state.transit, "state.transit");
	const rootKey = str(state.rootKey, "state.rootKey");
	const at = int(state.updatedAt, "state.updatedAt");
	const waitOf = (issue: string, on: string, step: WaitStep): KnownWait => ({ issue, on, root: on, step, source: { kind: "queue" }, at });
	const held = items.flatMap(({ key, stage }) =>
		stage.kind === "waiting_external_deps" ? stage.waitingOn.map((on) => waitOf(key, on, "implement")) : [],
	);
	const seen = new Set(held.map(({ on }) => on));
	const rest = [
		...(transitNow.kind === "waiting_external_deps" ? transitNow.waitingOn : []),
		...(state.waitingOn === undefined ? [] : strings(state.waitingOn, "state.waitingOn")),
	].filter((on) => !seen.has(on));
	return { ...EMPTY_ORDER, waits: [...held, ...[...new Set(rest)].map((on) => waitOf(rootKey, on, "evidence"))] };
}

function claimWait(v: unknown, path: string): ClaimWait {
	const r = rec(v, path);
	return {
		id: str(r.id, `${path}.id`),
		holder: str(r.holder, `${path}.holder`),
		since: int(r.since, `${path}.since`),
		checkAt: int(r.checkAt, `${path}.checkAt`),
	};
}

function seat(v: unknown, path: string): ActiveSeat {
	const r = rec(v, path);
	const worktree = str(r.worktree, `${path}.worktree`);
	return {
		seatId: str(r.seatId, `${path}.seatId`),
		targetKey: str(r.targetKey, `${path}.targetKey`),
		role: oneOf<SeatRole>(r.role, `${path}.role`, SEAT_ROLES),
		harness: harness(r.harness, `${path}.harness`),
		repo: r.repo === undefined ? "" : str(r.repo, `${path}.repo`),
		folder: r.folder === undefined ? dirname(worktree) : str(r.folder, `${path}.folder`),
		worktree,
		sessionId: strOrNull(r.sessionId, `${path}.sessionId`),
		pid: intOrNull(r.pid, `${path}.pid`),
		revision: int(r.revision, `${path}.revision`),
		startedAt: int(r.startedAt, `${path}.startedAt`),
		...(r.heldResources === undefined ? {} : { heldResources: strings(r.heldResources, `${path}.heldResources`) }),
		...(r.takeover === true ? { takeover: true as const } : {}),
	};
}

function launch(v: unknown, path: string): AgendaLaunch {
	const r = rec(v, path);
	return {
		configPath: strOrNull(r.configPath, `${path}.configPath`),
		harness: r.harness === null ? null : harness(r.harness, `${path}.harness`),
		promptsDir: strOrNull(r.promptsDir, `${path}.promptsDir`),
		workspace: strOrNull(r.workspace, `${path}.workspace`),
		repos: keyed(r.repos, `${path}.repos`, str),
		env: keyed(r.env, `${path}.env`, str),
		...(r.autoReplayEvidence === undefined ? {} : { autoReplayEvidence: bool(r.autoReplayEvidence, `${path}.autoReplayEvidence`) }),
	};
}

function keyed<T>(v: unknown, path: string, parse: (x: unknown, p: string) => T): Readonly<Record<string, T>> {
	const out: Record<string, T> = {};
	for (const [k, x] of Object.entries(rec(v, path))) out[k] = parse(x, `${path}.${k}`);
	return out;
}

export function parseAgendaState(raw: unknown): Result<AgendaState, string> {
	try {
		const r = rec(raw, "state");
		if (r.version !== AGENDA_STATE_VERSION) {
			return { ok: false, error: `state.version: expected ${AGENDA_STATE_VERSION}, found ${JSON.stringify(r.version)}` };
		}
		return {
			ok: true,
			value: {
				version: AGENDA_STATE_VERSION,
				agendaId: str(r.agendaId, "state.agendaId"),
				rootKey: str(r.rootKey, "state.rootKey"),
				status: oneOf<AgendaStatus>(r.status, "state.status", ["running", "paused", "completed", "stopped", "waiting_external_deps"]),
				launch: launch(r.launch, "state.launch"),
				...(r.cliLaunch === undefined ? {} : { cliLaunch: launch(r.cliLaunch, "state.cliLaunch") }),
				resources: r.resources === undefined ? [] : strings(r.resources, "state.resources"),
				pausedAt: intOrNull(r.pausedAt, "state.pausedAt"),
				pausedForResource: r.pausedForResource === undefined ? null : strOrNull(r.pausedForResource, "state.pausedForResource"),
				graphErrors: strings(r.graphErrors, "state.graphErrors"),
				...(r.heldBy === undefined ? {} : { heldBy: claimWait(r.heldBy, "state.heldBy") }),
				order: r.order === undefined ? orderFromStages(r) : order(r.order, "state.order"),
				items: keyed(r.items, "state.items", item),
				transit: transit(r.transit, "state.transit"),
				lead: r.lead === undefined ? newLead(str(r.rootKey, "state.rootKey")) : lead(r.lead, "state.lead"),
				activeSeats: keyed(r.activeSeats, "state.activeSeats", seat),
				createdAt: int(r.createdAt, "state.createdAt"),
				updatedAt: int(r.updatedAt, "state.updatedAt"),
			},
		};
	} catch (error) {
		if (error instanceof CodecError) return { ok: false, error: error.message };
		throw error;
	}
}
