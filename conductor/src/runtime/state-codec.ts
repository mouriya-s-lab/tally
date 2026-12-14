import type { Ref, Repo } from "../../../skills/gh-contract/src/contract/index.ts";
import type {
	ActiveSeat,
	AgendaState,
	AgendaStatus,
	ClosureRecord,
	ClosureStage,
	HarnessSpec,
	IntegrationRecord,
	IntegrationStage,
	ItemRecord,
	ItemStage,
	Result,
	RunMark,
	SeatRole,
} from "../domain/types.ts";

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

function int(v: unknown, path: string): number {
	return typeof v === "number" && Number.isInteger(v) ? v : fail(path, "integer");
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

function itemStage(v: unknown, path: string): ItemStage {
	const r = rec(v, path);
	const kind = oneOf(r.kind, `${path}.kind`, [
		"pending_deps",
		"implementing",
		"publishing",
		"waiting_ci",
		"replaying_evidence",
		"collecting_evidence",
		"publishing_evidence",
		"reviewing",
		"landing",
		"merged_to_buffer",
		"done",
		"awaiting_human",
		"blocked",
	]);
	switch (kind) {
		case "pending_deps":
			return { kind, waitingOn: strings(r.waitingOn, `${path}.waitingOn`) };
		case "implementing":
			return { kind, prKey: strOrNull(r.prKey, `${path}.prKey`), reason: str(r.reason, `${path}.reason`) };
		case "publishing":
			return { kind, prKey: str(r.prKey, `${path}.prKey`), reasons: strings(r.reasons, `${path}.reasons`) };
		case "waiting_ci":
			return { kind, prKey: str(r.prKey, `${path}.prKey`), pendingChecks: strings(r.pendingChecks, `${path}.pendingChecks`) };
		case "replaying_evidence":
			return { kind, prKey: str(r.prKey, `${path}.prKey`), runnableCount: int(r.runnableCount, `${path}.runnableCount`) };
		case "collecting_evidence":
			return {
				kind,
				prKey: str(r.prKey, `${path}.prKey`),
				reasons: strings(r.reasons, `${path}.reasons`),
				nextActions: strings(r.nextActions, `${path}.nextActions`),
			};
		case "publishing_evidence":
			return { kind, prKey: str(r.prKey, `${path}.prKey`), reason: str(r.reason, `${path}.reason`) };
		case "reviewing":
			return {
				kind,
				prKey: str(r.prKey, `${path}.prKey`),
				mode: oneOf(r.mode, `${path}.mode`, ["full", "incremental"]),
				cycle: int(r.cycle, `${path}.cycle`),
			};
		case "landing":
			return { kind, prKey: str(r.prKey, `${path}.prKey`) };
		case "merged_to_buffer":
			return { kind, mergeCommit: str(r.mergeCommit, `${path}.mergeCommit`), prNumber: int(r.prNumber, `${path}.prNumber`) };
		case "done":
			return { kind };
		case "awaiting_human":
		case "blocked":
			return { kind, reason: str(r.reason, `${path}.reason`) };
	}
}

function integrationStage(v: unknown, path: string): IntegrationStage {
	const r = rec(v, path);
	const kind = oneOf(r.kind, `${path}.kind`, [
		"waiting_children",
		"replaying_evidence",
		"collecting_evidence",
		"publishing_evidence",
		"published",
		"done",
		"awaiting_human",
		"blocked",
	]);
	switch (kind) {
		case "waiting_children":
			return { kind, unmergedChildren: strings(r.unmergedChildren, `${path}.unmergedChildren`) };
		case "replaying_evidence":
			return { kind, runnableCount: int(r.runnableCount, `${path}.runnableCount`) };
		case "collecting_evidence":
			return { kind, reasons: strings(r.reasons, `${path}.reasons`), nextActions: strings(r.nextActions, `${path}.nextActions`) };
		case "publishing_evidence":
		case "done":
			return { kind };
		case "published":
			return { kind, packUrl: str(r.packUrl, `${path}.packUrl`) };
		case "awaiting_human":
		case "blocked":
			return { kind, reason: str(r.reason, `${path}.reason`) };
	}
}

function closureStage(v: unknown, path: string): ClosureStage {
	const r = rec(v, path);
	const kind = oneOf(r.kind, `${path}.kind`, [
		"waiting_items",
		"opening_tree_prs",
		"waiting_tree_prs",
		"landing_tree",
		"done",
		"awaiting_human",
		"blocked",
	]);
	switch (kind) {
		case "waiting_items":
		case "done":
			return { kind };
		case "opening_tree_prs":
			return { kind, missingRepos: list(r.missingRepos, `${path}.missingRepos`, repo) };
		case "waiting_tree_prs":
			return { kind, reasons: strings(r.reasons, `${path}.reasons`) };
		case "landing_tree":
			return { kind, treePrs: strings(r.treePrs, `${path}.treePrs`) };
		case "awaiting_human":
		case "blocked":
			return { kind, reason: str(r.reason, `${path}.reason`) };
	}
}

function item(v: unknown, path: string): ItemRecord {
	const r = rec(v, path);
	return {
		key: str(r.key, `${path}.key`),
		stage: itemStage(r.stage, `${path}.stage`),
		prRef: r.prRef === null ? null : ref(r.prRef, `${path}.prRef`),
		prUrl: strOrNull(r.prUrl, `${path}.prUrl`),
		prHead: strOrNull(r.prHead, `${path}.prHead`),
		prBranch: strOrNull(r.prBranch, `${path}.prBranch`),
		revision: int(r.revision, `${path}.revision`),
		reviewCycles: int(r.reviewCycles, `${path}.reviewCycles`),
		lastFailVerdict: strOrNull(r.lastFailVerdict, `${path}.lastFailVerdict`),
		ciFixCycles: int(r.ciFixCycles, `${path}.ciFixCycles`),
		lastFailedHead: strOrNull(r.lastFailedHead, `${path}.lastFailedHead`),
		runs: runs(r.runs, `${path}.runs`),
		lastError: strOrNull(r.lastError, `${path}.lastError`),
		lastSessionId: strOrNull(r.lastSessionId, `${path}.lastSessionId`),
		updatedAt: int(r.updatedAt, `${path}.updatedAt`),
	};
}

function integration(v: unknown, path: string): IntegrationRecord {
	const r = rec(v, path);
	return {
		key: str(r.key, `${path}.key`),
		stage: integrationStage(r.stage, `${path}.stage`),
		revision: int(r.revision, `${path}.revision`),
		runs: runs(r.runs, `${path}.runs`),
		lastError: strOrNull(r.lastError, `${path}.lastError`),
		lastSessionId: strOrNull(r.lastSessionId, `${path}.lastSessionId`),
		updatedAt: int(r.updatedAt, `${path}.updatedAt`),
	};
}

function closure(v: unknown, path: string): ClosureRecord {
	const r = rec(v, path);
	return {
		stage: closureStage(r.stage, `${path}.stage`),
		runs: runs(r.runs, `${path}.runs`),
		lastError: strOrNull(r.lastError, `${path}.lastError`),
		updatedAt: int(r.updatedAt, `${path}.updatedAt`),
	};
}

function harness(v: unknown, path: string): HarnessSpec {
	const r = rec(v, path);
	const kind = oneOf(r.kind, `${path}.kind`, ["omp", "oar"]);
	if (kind === "oar") return { kind, runtime: str(r.runtime, `${path}.runtime`) };
	return {
		kind,
		profile: str(r.profile, `${path}.profile`),
		...(r.model === undefined ? {} : { model: str(r.model, `${path}.model`) }),
		...(r.effort === undefined ? {} : { effort: str(r.effort, `${path}.effort`) }),
	};
}

function seat(v: unknown, path: string): ActiveSeat {
	const r = rec(v, path);
	return {
		seatId: str(r.seatId, `${path}.seatId`),
		targetKey: str(r.targetKey, `${path}.targetKey`),
		role: oneOf<SeatRole>(r.role, `${path}.role`, ["deliver", "review", "integration"]),
		harness: harness(r.harness, `${path}.harness`),
		worktree: str(r.worktree, `${path}.worktree`),
		sessionId: strOrNull(r.sessionId, `${path}.sessionId`),
		revision: int(r.revision, `${path}.revision`),
		startedAt: int(r.startedAt, `${path}.startedAt`),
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
		if (r.version !== 2) return { ok: false, error: `state.version: expected 2, found ${JSON.stringify(r.version)}` };
		return {
			ok: true,
			value: {
				version: 2,
				agendaId: str(r.agendaId, "state.agendaId"),
				rootKey: str(r.rootKey, "state.rootKey"),
				status: oneOf<AgendaStatus>(r.status, "state.status", ["running", "completed", "blocked", "stopped"]),
				graphErrors: strings(r.graphErrors, "state.graphErrors"),
				items: keyed(r.items, "state.items", item),
				integration: r.integration === null ? null : integration(r.integration, "state.integration"),
				closure: r.closure === null ? null : closure(r.closure, "state.closure"),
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
