import { appendFile, mkdir, open, readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseRef, parseRepo, repoKey } from "../../../skills/gh-contract/src/contract/index.ts";
import type { AgendaState, Millis, Result, SeatRole } from "../domain/types.ts";
import { lockExclusive } from "../ports/flock.ts";
import { type AgendaEvent, historyFilePath, historyLockFilePath, readAllAgendaEvents, sessionAgendaDir } from "./store.ts";

export { historyFilePath };

export const AGENDA_HISTORY_VERSION = 1 as const;

export type AgendaHistoryOutcome = "completed" | "blocked" | "awaiting_human" | "stopped";

export type AgendaHistoryCycles = {
	readonly review: number;
	readonly ciFix: number;
	readonly conflictFix: number;
	readonly acceptance: number;
	readonly evidenceReview: number;
	readonly dynamicFindings: number;
	readonly upstreamIssuesFiled: number;
};

export type AgendaHistoryDurationsMs = {
	readonly seatActiveMs: number;
	readonly resourceWaitMs: number;
	readonly externalWaitMs: number;
	readonly queueAndCiWaitMs: number;
};

export type SeatRoleTokenStats = {
	readonly seatRuns: number;
	readonly turns: number;
	readonly totalTokens: number;
	readonly costUsd: number;
};

export type AgendaHistoryTokens = {
	readonly seatRuns: number;
	readonly turns: number;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly cacheWriteTokens: number;
	readonly totalTokens: number;
	readonly costUsd: number;
	readonly byRole: Readonly<Partial<Record<SeatRole, SeatRoleTokenStats>>>;
};

export type AgendaHistoryRecord = {
	readonly version: typeof AGENDA_HISTORY_VERSION;
	readonly recordedAt: string;
	readonly agendaId: string;
	readonly rootKey: string;
	readonly repos: readonly string[];
	readonly outcome: AgendaHistoryOutcome;
	readonly reason: string | null;
	readonly createdAt: Millis;
	readonly finishedAt: Millis;
	readonly wallClockMs: number;
	readonly itemCount: number;
	readonly cycles: AgendaHistoryCycles;
	readonly durationsMs: AgendaHistoryDurationsMs;
	readonly tokens: AgendaHistoryTokens;
	readonly stopFailures?: readonly string[];
};

export type RecordAgendaHistoryOptions = {
	readonly dataDir: string;
	readonly state: AgendaState;
	readonly outcome: AgendaHistoryOutcome;
	readonly reason: string | null;
	readonly finishedAt: Millis;
	readonly knownRepos?: readonly string[];
	readonly stopFailures?: readonly string[];
	readonly recordedAt?: string;
};

export type ConductorHistoryFilter = {
	readonly sinceMs?: number | null;
	readonly repo?: string | null;
};

export type WallClockStats = {
	readonly totalMs: number;
	readonly medianMs: number | null;
	readonly p90Ms: number | null;
};

export type ConductorHistorySummary = {
	readonly total: number;
	readonly outcomes: {
		readonly completed: number;
		readonly blocked: number;
		readonly awaiting_human: number;
		readonly stopped: number;
	};
	readonly completionRate: number | null;
	readonly cycles: AgendaHistoryCycles;
	readonly durationsMs: AgendaHistoryDurationsMs;
	readonly wallClockMs: WallClockStats;
	readonly tokens: AgendaHistoryTokens;
	readonly records: readonly AgendaHistoryRecord[];
};

const SEAT_ROLES: readonly SeatRole[] = ["deliver", "review", "ci_fix", "conflict_fix", "acceptance"];
const OUTCOMES: readonly AgendaHistoryOutcome[] = ["completed", "blocked", "awaiting_human", "stopped"];
const QUEUE_AND_CI_STAGES = new Set<string>(["waiting_ci", "waiting_merge_queue", "beginning_queue_transaction"]);
const TERMINAL_OR_PAUSE_EVENTS = new Set<string>([
	"daemon_completed",
	"daemon_blocked",
	"daemon_stopped",
	"daemon_paused",
	"daemon_waiting_external_deps",
	"resource_deferred",
	"wait_stalled",
]);
const SEAT_END_EVENTS = new Set<string>(["seat_handed_off", "seat_aborted", "seat_escalated", "seat_unpublished"]);
const RELATIVE_SINCE_RE = /^(\d+(?:\.\d+)?)([smhdw])$/i;
const UNIT_MS: Readonly<Record<string, number>> = {
	s: 1_000,
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
	w: 7 * 86_400_000,
};

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSeatRole(value: unknown): value is SeatRole {
	return typeof value === "string" && (SEAT_ROLES as readonly string[]).includes(value);
}

function isOutcome(value: unknown): value is AgendaHistoryOutcome {
	return typeof value === "string" && (OUTCOMES as readonly string[]).includes(value);
}

function nonNegNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function nonNegInt(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function roundCost(value: number): number {
	if (!Number.isFinite(value) || value <= 0) return 0;
	return Number(value.toFixed(8));
}

function historyDedupKey(agendaId: string, outcome: AgendaHistoryOutcome, finishedAt: Millis): string {
	return `${agendaId}\0${outcome}\0${finishedAt}`;
}

export function classifyTerminalBlockedOutcome(state: AgendaState): {
	readonly outcome: "blocked" | "awaiting_human";
	readonly reason: string | null;
} {
	const blockedReasons: string[] = [];
	const awaitingHumanReasons: string[] = [];

	if (state.graphErrors.length > 0) {
		blockedReasons.push(state.graphErrors.join("；"));
	}
	for (const item of Object.values(state.items)) {
		if (item.stage.kind === "blocked") {
			blockedReasons.push(`${item.key}: ${item.stage.reason}`);
		} else if (item.stage.kind === "awaiting_human") {
			awaitingHumanReasons.push(`${item.key}: ${item.stage.reason}`);
		}
	}
	if (state.transit.stage.kind === "blocked") {
		blockedReasons.push(state.transit.stage.reason);
	} else if (state.transit.stage.kind === "awaiting_human") {
		awaitingHumanReasons.push(state.transit.stage.reason);
	}

	if (awaitingHumanReasons.length > 0 && blockedReasons.length === 0) {
		return { outcome: "awaiting_human", reason: awaitingHumanReasons.join("；") };
	}
	if (blockedReasons.length > 0) {
		return { outcome: "blocked", reason: blockedReasons.join("；") };
	}
	const fallback =
		state.transit.lastError ??
		Object.values(state.items)
			.map((i) => i.lastError)
			.find((e): e is string => e !== null && e.trim() !== "") ??
		"blocked with no runnable work";
	return { outcome: "blocked", reason: fallback };
}

export function collectAgendaRepos(state: AgendaState, knownRepos?: readonly string[]): readonly string[] {
	const byLower = new Map<string, string>();
	const addRepo = (raw: string): void => {
		const trimmed = raw.trim();
		if (trimmed === "") return;
		const parsedRepo = parseRepo(trimmed);
		if (parsedRepo !== null) {
			const key = repoKey(parsedRepo);
			const lower = key.toLowerCase();
			if (!byLower.has(lower)) byLower.set(lower, key);
			return;
		}
		const parsedRef = parseRef(trimmed);
		if (parsedRef !== null) {
			const key = repoKey(parsedRef.repo);
			const lower = key.toLowerCase();
			if (!byLower.has(lower)) byLower.set(lower, key);
		}
	};

	if (knownRepos !== undefined) {
		for (const r of knownRepos) addRepo(r);
	}
	for (const key of Object.keys(state.launch.repos)) addRepo(key);
	for (const item of Object.values(state.items)) {
		addRepo(item.key);
		if (item.prRef !== null) addRepo(repoKey(item.prRef.repo));
	}
	for (const key of Object.keys(state.transit.dynamicFindingsByRepo)) addRepo(key);
	addRepo(state.rootKey);

	return [...byLower.values()].sort((a, b) => a.localeCompare(b));
}

function parseRoleFromEvent(event: AgendaEvent): SeatRole | null {
	if (isRecord(event.data) && isSeatRole(event.data.role)) return event.data.role;
	if (event.kind === "seat_launched") {
		const viaIndex = event.detail.indexOf(" via ");
		const head = (viaIndex >= 0 ? event.detail.slice(0, viaIndex) : event.detail).trim();
		if (isSeatRole(head)) return head;
	}
	return null;
}

function sortedTimedEvents(events: readonly AgendaEvent[]): readonly { readonly event: AgendaEvent; readonly ts: number }[] {
	const indexed: { readonly event: AgendaEvent; readonly ts: number; readonly idx: number }[] = [];
	for (let i = 0; i < events.length; i += 1) {
		const ev = events[i]!;
		const ts = Date.parse(ev.at);
		if (!Number.isFinite(ts)) continue;
		indexed.push({ event: ev, ts, idx: i });
	}
	indexed.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.idx - b.idx));
	return indexed;
}

export function computeDurationsFromEvents(events: readonly AgendaEvent[], finishedAt: Millis): AgendaHistoryDurationsMs {
	const timed = sortedTimedEvents(events);
	const openSeatsById = new Map<string, number>();
	const closedSeatIds = new Set<string>();
	const openSeatsByTarget = new Map<string, number[]>();
	let seatActiveMs = 0;
	let resourceWaitMs = 0;
	let externalWaitMs = 0;
	let queueAndCiWaitMs = 0;

	let resourceWaitStart: number | null = null;
	let externalWaitStart: number | null = null;
	let queueCiWaitStart: number | null = null;
	let queueCiWaitSource: "stage" | "begin_queue" | "queued" | null = null;

	const closeAllOpenSeats = (endTs: number): void => {
		for (const startTs of openSeatsById.values()) {
			seatActiveMs += Math.max(0, endTs - startTs);
		}
		openSeatsById.clear();
		for (const list of openSeatsByTarget.values()) {
			for (const startTs of list) seatActiveMs += Math.max(0, endTs - startTs);
		}
		openSeatsByTarget.clear();
	};

	const closeResourceWait = (endTs: number): void => {
		if (resourceWaitStart === null) return;
		resourceWaitMs += Math.max(0, endTs - resourceWaitStart);
		resourceWaitStart = null;
	};

	const closeExternalWait = (endTs: number): void => {
		if (externalWaitStart === null) return;
		externalWaitMs += Math.max(0, endTs - externalWaitStart);
		externalWaitStart = null;
	};

	const closeQueueCiWait = (endTs: number): void => {
		if (queueCiWaitStart === null) return;
		queueAndCiWaitMs += Math.max(0, endTs - queueCiWaitStart);
		queueCiWaitStart = null;
		queueCiWaitSource = null;
	};

	for (const { event, ts } of timed) {
		const data = isRecord(event.data) ? event.data : null;
		const seatId = typeof data?.seatId === "string" && data.seatId !== "" ? data.seatId : null;
		const target = event.target ?? "__seat__";

		if (event.kind === "seat_launched") {
			if (seatId !== null) {
				if (!closedSeatIds.has(seatId)) openSeatsById.set(seatId, ts);
			} else {
				const list = openSeatsByTarget.get(target) ?? [];
				list.push(ts);
				openSeatsByTarget.set(target, list);
			}
			continue;
		}
		if (SEAT_END_EVENTS.has(event.kind) && (event.kind !== "seat_unpublished" || seatId !== null)) {
			if (seatId !== null) {
				closedSeatIds.add(seatId);
			}
			if (seatId !== null && openSeatsById.has(seatId)) {
				seatActiveMs += Math.max(0, ts - openSeatsById.get(seatId)!);
				openSeatsById.delete(seatId);
			} else if (seatId === null) {
				const list = openSeatsByTarget.get(target);
				if (list !== undefined && list.length > 0) {
					seatActiveMs += Math.max(0, ts - list.shift()!);
					if (list.length === 0) openSeatsByTarget.delete(target);
				} else if (openSeatsById.size === 1) {
					const only = openSeatsById.entries().next().value;
					if (only !== undefined) {
						seatActiveMs += Math.max(0, ts - only[1]);
						openSeatsById.delete(only[0]);
					}
				}
			}
			continue;
		}
		if (event.kind === "resource_deferred") {
			closeQueueCiWait(ts);
			if (resourceWaitStart === null) resourceWaitStart = ts;
			continue;
		}
		if (event.kind === "resource_acquired") {
			closeResourceWait(ts);
			continue;
		}
		if (event.kind === "daemon_waiting_external_deps") {
			closeQueueCiWait(ts);
			if (externalWaitStart === null) externalWaitStart = ts;
			continue;
		}
		if (event.kind === "daemon_started") {
			closeResourceWait(ts);
			closeExternalWait(ts);
			continue;
		}
		if (event.kind === "transit_stage_changed") {
			const toStage = typeof data?.to === "string" ? data.to : typeof data?.stage === "string" ? data.stage : "";
			if (QUEUE_AND_CI_STAGES.has(toStage)) {
				if (queueCiWaitStart === null) queueCiWaitStart = ts;
				queueCiWaitSource = "stage";
			} else {
				closeQueueCiWait(ts);
			}
			continue;
		}
		if (event.kind === "begin_queue_transaction_started") {
			if (queueCiWaitStart === null) {
				queueCiWaitStart = ts;
				queueCiWaitSource = "begin_queue";
			}
			continue;
		}
		if (event.kind === "begin_queue_transaction_done" || event.kind === "transit_transaction_begun") {
			if (queueCiWaitSource === "begin_queue") closeQueueCiWait(ts);
			continue;
		}
		if (event.kind === "transit_queued") {
			if (queueCiWaitStart === null) {
				queueCiWaitStart = ts;
				queueCiWaitSource = "queued";
			}
			continue;
		}
		if (TERMINAL_OR_PAUSE_EVENTS.has(event.kind)) {
			closeAllOpenSeats(ts);
			closeQueueCiWait(ts);
			if (event.kind !== "daemon_paused") {
				closeResourceWait(ts);
				closeExternalWait(ts);
			}
		}
	}

	closeAllOpenSeats(finishedAt);
	closeResourceWait(finishedAt);
	closeExternalWait(finishedAt);
	closeQueueCiWait(finishedAt);

	return {
		seatActiveMs: Math.max(0, Math.round(seatActiveMs)),
		resourceWaitMs: Math.max(0, Math.round(resourceWaitMs)),
		externalWaitMs: Math.max(0, Math.round(externalWaitMs)),
		queueAndCiWaitMs: Math.max(0, Math.round(queueAndCiWaitMs)),
	};
}

async function listJsonlFilesRecursive(dir: string): Promise<readonly string[]> {
	const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
	const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
	const out: string[] = [];
	for (const entry of sorted) {
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			const nested = await listJsonlFilesRecursive(fullPath);
			out.push(...nested);
		} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
			out.push(fullPath);
		}
	}
	return out;
}

function extractCostUsd(usage: Readonly<Record<string, unknown>>): number {
	if (typeof usage.cost === "number") return nonNegNumber(usage.cost);
	if (isRecord(usage.cost)) {
		if (typeof usage.cost.total === "number") return nonNegNumber(usage.cost.total);
		if (typeof usage.cost.totalUsd === "number") return nonNegNumber(usage.cost.totalUsd);
		return (
			nonNegNumber(usage.cost.input) +
			nonNegNumber(usage.cost.output) +
			nonNegNumber(usage.cost.cacheRead) +
			nonNegNumber(usage.cost.cacheWrite)
		);
	}
	if (typeof usage.costUsd === "number") return nonNegNumber(usage.costUsd);
	return 0;
}

type ExtractedTurnUsage = {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly total: number;
	readonly costUsd: number;
};

function extractUsageFromEntry(obj: Readonly<Record<string, unknown>>): ExtractedTurnUsage | null {
	let usageObj: Readonly<Record<string, unknown>> | null = null;
	if (isRecord(obj.message)) {
		const msg = obj.message;
		const role = typeof msg.role === "string" ? msg.role : null;
		if ((role === "assistant" || role === null) && isRecord(msg.usage)) {
			usageObj = msg.usage;
		}
	}
	if (usageObj === null && isRecord(obj.usage)) {
		const role = typeof obj.role === "string" ? obj.role : null;
		const type = typeof obj.type === "string" ? obj.type : null;
		if (
			role === "assistant" ||
			type === "assistant" ||
			(role === null && (type === null || type === "message" || type === "assistant_message"))
		) {
			usageObj = obj.usage;
		}
	}
	if (usageObj === null) return null;

	const input = nonNegInt(usageObj.input ?? usageObj.inputTokens ?? usageObj.input_tokens);
	const output = nonNegInt(usageObj.output ?? usageObj.outputTokens ?? usageObj.output_tokens);
	const cacheRead = nonNegInt(usageObj.cacheRead ?? usageObj.cacheReadTokens ?? usageObj.cache_read_input_tokens);
	const cacheWrite = nonNegInt(usageObj.cacheWrite ?? usageObj.cacheWriteTokens ?? usageObj.cache_creation_input_tokens);
	const rawTotal = usageObj.totalTokens ?? usageObj.total_tokens;
	const total =
		typeof rawTotal === "number" && Number.isFinite(rawTotal) && rawTotal >= 0
			? Math.round(rawTotal)
			: input + output + cacheRead + cacheWrite;
	const costUsd = extractCostUsd(usageObj);

	return { input, output, cacheRead, cacheWrite, total, costUsd };
}

function inferRoleFromPromptText(text: string): SeatRole | null {
	if (text.includes("Review Seat") || text.includes("Evidence Review")) return "review";
	if (text.includes("CI Fix Seat")) return "ci_fix";
	if (text.includes("Conflict Resolution Seat")) return "conflict_fix";
	if (text.includes("Acceptance Seat")) return "acceptance";
	if (text.includes("Deliver Seat")) return "deliver";
	return null;
}

function extractFirstTextContent(content: unknown): string | null {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		for (const part of content) {
			if (isRecord(part) && typeof part.text === "string" && part.text.trim() !== "") return part.text;
		}
	}
	return null;
}

function inferRoleFromFilePath(filePath: string, seatRoleBySeatId: ReadonlyMap<string, SeatRole>): SeatRole | null {
	const segments = filePath.split(/[\\/]+/);
	for (const seg of segments) {
		if (isSeatRole(seg)) return seg;
	}
	for (const [seatId, role] of seatRoleBySeatId.entries()) {
		if (filePath.includes(seatId)) return role;
	}
	return null;
}

function candidateSessionIds(filePath: string, headerSessionId: string | null): readonly string[] {
	const out: string[] = [];
	const push = (id: string | null): void => {
		if (id !== null && id !== "" && !out.includes(id)) out.push(id);
	};
	push(headerSessionId);
	const stem = basename(filePath, ".jsonl");
	push(stem);
	const lastUnderscore = stem.lastIndexOf("_");
	if (lastUnderscore > 0 && lastUnderscore < stem.length - 1) {
		push(stem.slice(lastUnderscore + 1));
	}
	return out;
}

export async function extractAgendaTokens(dataDir: string, agendaId: string, events: readonly AgendaEvent[]): Promise<AgendaHistoryTokens> {
	const seatRoleBySeatId = new Map<string, SeatRole>();
	const seatRoleBySessionId = new Map<string, SeatRole>();
	const launchedByRole = new Map<SeatRole, number>();
	let totalLaunched = 0;

	for (const ev of events) {
		const data = isRecord(ev.data) ? ev.data : null;
		const seatId = typeof data?.seatId === "string" && data.seatId !== "" ? data.seatId : null;
		const sessionId = typeof data?.sessionId === "string" && data.sessionId !== "" ? data.sessionId : null;
		const explicitRole = parseRoleFromEvent(ev);
		const resolvedRole = explicitRole ?? (seatId !== null ? (seatRoleBySeatId.get(seatId) ?? null) : null);

		if (seatId !== null && resolvedRole !== null) {
			seatRoleBySeatId.set(seatId, resolvedRole);
		}
		if (sessionId !== null && resolvedRole !== null) {
			seatRoleBySessionId.set(sessionId, resolvedRole);
		}
		if (ev.kind === "seat_launched") {
			totalLaunched += 1;
			if (resolvedRole !== null) {
				launchedByRole.set(resolvedRole, (launchedByRole.get(resolvedRole) ?? 0) + 1);
			}
		}
	}

	const files = await listJsonlFilesRecursive(sessionAgendaDir(dataDir, agendaId));
	let turns = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let cacheWriteTokens = 0;
	let totalTokens = 0;
	let costUsd = 0;

	type MutableRoleAgg = { seatRuns: number; turns: number; totalTokens: number; costUsd: number };
	const roleAggs = new Map<SeatRole, MutableRoleAgg>();
	const ensureRole = (role: SeatRole): MutableRoleAgg => {
		let cur = roleAggs.get(role);
		if (cur === undefined) {
			cur = { seatRuns: 0, turns: 0, totalTokens: 0, costUsd: 0 };
			roleAggs.set(role, cur);
		}
		return cur;
	};

	for (const filePath of files) {
		const raw = await readFile(filePath, "utf8").catch(() => null);
		if (raw === null) continue;
		let headerSessionId: string | null = null;
		let headerRole: SeatRole | null = null;
		let promptRole: SeatRole | null = null;
		let fileTurns = 0;
		let fileTotalTokens = 0;
		let fileCostUsd = 0;

		for (const rawLine of raw.split("\n")) {
			const line = rawLine.trim();
			if (line === "") continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				continue;
			}
			if (!isRecord(parsed)) continue;

			if (parsed.type === "session") {
				if (typeof parsed.id === "string" && parsed.id !== "") headerSessionId = parsed.id;
				if (isSeatRole(parsed.seatRole)) headerRole = parsed.seatRole;
				else if (isSeatRole(parsed.role)) headerRole = parsed.role;
			} else if (headerSessionId === null && typeof parsed.sessionId === "string" && parsed.sessionId !== "") {
				headerSessionId = parsed.sessionId;
			}

			if (promptRole === null) {
				const msg = isRecord(parsed.message) ? parsed.message : parsed;
				if (msg.role === "user") {
					const text = extractFirstTextContent(msg.content);
					if (text !== null) promptRole = inferRoleFromPromptText(text);
				}
			}

			const usage = extractUsageFromEntry(parsed);
			if (usage !== null) {
				turns += 1;
				inputTokens += usage.input;
				outputTokens += usage.output;
				cacheReadTokens += usage.cacheRead;
				cacheWriteTokens += usage.cacheWrite;
				totalTokens += usage.total;
				costUsd += usage.costUsd;
				fileTurns += 1;
				fileTotalTokens += usage.total;
				fileCostUsd += usage.costUsd;
			}
		}

		let resolvedFileRole: SeatRole | null = null;
		for (const candidate of candidateSessionIds(filePath, headerSessionId)) {
			const hit = seatRoleBySessionId.get(candidate);
			if (hit !== undefined) {
				resolvedFileRole = hit;
				break;
			}
		}
		if (resolvedFileRole === null) resolvedFileRole = headerRole;
		if (resolvedFileRole === null) resolvedFileRole = inferRoleFromFilePath(filePath, seatRoleBySeatId);
		if (resolvedFileRole === null) resolvedFileRole = promptRole;

		if (resolvedFileRole !== null) {
			const agg = ensureRole(resolvedFileRole);
			agg.seatRuns += 1;
			agg.turns += fileTurns;
			agg.totalTokens += fileTotalTokens;
			agg.costUsd += fileCostUsd;
		}
	}

	for (const [role, launched] of launchedByRole.entries()) {
		const agg = ensureRole(role);
		if (launched > agg.seatRuns) agg.seatRuns = launched;
	}

	const byRole: Partial<Record<SeatRole, SeatRoleTokenStats>> = {};
	for (const role of SEAT_ROLES) {
		const agg = roleAggs.get(role);
		if (agg === undefined) continue;
		byRole[role] = {
			seatRuns: agg.seatRuns,
			turns: agg.turns,
			totalTokens: agg.totalTokens,
			costUsd: roundCost(agg.costUsd),
		};
	}

	return {
		seatRuns: Math.max(totalLaunched, files.length),
		turns,
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		totalTokens,
		costUsd: roundCost(costUsd),
		byRole,
	};
}

export async function buildAgendaHistoryRecord(options: RecordAgendaHistoryOptions): Promise<AgendaHistoryRecord> {
	const { dataDir, state, outcome, reason, finishedAt, knownRepos, stopFailures = [] } = options;
	const events = await readAllAgendaEvents(dataDir, state.agendaId);
	const durationsMs = computeDurationsFromEvents(events, finishedAt);
	const tokens = await extractAgendaTokens(dataDir, state.agendaId, events);
	const reviewCycles = Object.values(state.items).reduce((sum, item) => sum + nonNegInt(item.reviewCycles), 0);

	return {
		version: AGENDA_HISTORY_VERSION,
		recordedAt: options.recordedAt ?? new Date().toISOString(),
		agendaId: state.agendaId,
		rootKey: state.rootKey,
		repos: collectAgendaRepos(state, knownRepos),
		outcome,
		reason,
		createdAt: state.createdAt,
		finishedAt,
		wallClockMs: Math.max(0, Math.round(finishedAt - state.createdAt)),
		itemCount: Object.keys(state.items).length,
		cycles: {
			review: reviewCycles,
			ciFix: nonNegInt(state.transit.ciFixCycles),
			conflictFix: nonNegInt(state.transit.conflictFixCycles ?? 0),
			acceptance: nonNegInt(state.transit.acceptanceCycles),
			evidenceReview: nonNegInt(state.transit.evidenceReviewCycles),
			dynamicFindings: nonNegInt(state.transit.dynamicFindings),
			upstreamIssuesFiled: nonNegInt(state.transit.upstreamIssuesFiled),
		},
		durationsMs,
		tokens,
		...(stopFailures.length > 0 ? { stopFailures } : {}),
	};
}

function parseHistoryRecord(raw: unknown): AgendaHistoryRecord | null {
	if (!isRecord(raw)) return null;
	if (raw.version !== AGENDA_HISTORY_VERSION) return null;
	if (typeof raw.recordedAt !== "string" || typeof raw.agendaId !== "string" || typeof raw.rootKey !== "string") return null;
	if (!isOutcome(raw.outcome)) return null;
	if (raw.reason !== null && typeof raw.reason !== "string") return null;
	if (typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt)) return null;
	if (typeof raw.finishedAt !== "number" || !Number.isFinite(raw.finishedAt)) return null;
	if (!Array.isArray(raw.repos) || !raw.repos.every((r) => typeof r === "string")) return null;
	if (!isRecord(raw.cycles) || !isRecord(raw.durationsMs) || !isRecord(raw.tokens)) return null;

	const stopFailures = Array.isArray(raw.stopFailures) ? raw.stopFailures.filter((entry) => typeof entry === "string") : [];
	const rawByRole = isRecord(raw.tokens.byRole) ? raw.tokens.byRole : {};
	const byRole: Partial<Record<SeatRole, SeatRoleTokenStats>> = {};
	for (const role of SEAT_ROLES) {
		const entry = rawByRole[role];
		if (!isRecord(entry)) continue;
		byRole[role] = {
			seatRuns: nonNegInt(entry.seatRuns),
			turns: nonNegInt(entry.turns),
			totalTokens: nonNegInt(entry.totalTokens),
			costUsd: roundCost(nonNegNumber(entry.costUsd)),
		};
	}

	return {
		version: AGENDA_HISTORY_VERSION,
		recordedAt: raw.recordedAt,
		agendaId: raw.agendaId,
		rootKey: raw.rootKey,
		repos: [...raw.repos],
		outcome: raw.outcome,
		reason: raw.reason,
		createdAt: raw.createdAt,
		finishedAt: raw.finishedAt,
		wallClockMs: nonNegInt(raw.wallClockMs),
		itemCount: nonNegInt(raw.itemCount),
		cycles: {
			review: nonNegInt(raw.cycles.review),
			ciFix: nonNegInt(raw.cycles.ciFix),
			conflictFix: nonNegInt(raw.cycles.conflictFix),
			acceptance: nonNegInt(raw.cycles.acceptance),
			evidenceReview: nonNegInt(raw.cycles.evidenceReview),
			dynamicFindings: nonNegInt(raw.cycles.dynamicFindings),
			upstreamIssuesFiled: nonNegInt(raw.cycles.upstreamIssuesFiled),
		},
		durationsMs: {
			seatActiveMs: nonNegInt(raw.durationsMs.seatActiveMs),
			resourceWaitMs: nonNegInt(raw.durationsMs.resourceWaitMs),
			externalWaitMs: nonNegInt(raw.durationsMs.externalWaitMs),
			queueAndCiWaitMs: nonNegInt(raw.durationsMs.queueAndCiWaitMs),
		},
		tokens: {
			seatRuns: nonNegInt(raw.tokens.seatRuns),
			turns: nonNegInt(raw.tokens.turns),
			inputTokens: nonNegInt(raw.tokens.inputTokens),
			outputTokens: nonNegInt(raw.tokens.outputTokens),
			cacheReadTokens: nonNegInt(raw.tokens.cacheReadTokens),
			cacheWriteTokens: nonNegInt(raw.tokens.cacheWriteTokens),
			totalTokens: nonNegInt(raw.tokens.totalTokens),
			costUsd: roundCost(nonNegNumber(raw.tokens.costUsd)),
			byRole,
		},
		...(stopFailures.length > 0 ? { stopFailures } : {}),
	};
}

function parseHistoryLines(content: string): readonly AgendaHistoryRecord[] {
	const out: AgendaHistoryRecord[] = [];
	const seen = new Set<string>();
	for (const rawLine of content.split("\n")) {
		const line = rawLine.trim();
		if (line === "") continue;
		let json: unknown;
		try {
			json = JSON.parse(line);
		} catch {
			continue;
		}
		const record = parseHistoryRecord(json);
		if (record === null) continue;
		const key = historyDedupKey(record.agendaId, record.outcome, record.finishedAt);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(record);
	}
	return out;
}

export async function loadAgendaHistory(dataDir: string): Promise<readonly AgendaHistoryRecord[]> {
	const raw = await readFile(historyFilePath(dataDir), "utf8").catch(() => null);
	if (raw === null) return [];
	return parseHistoryLines(raw);
}

export async function recordAgendaHistory(options: RecordAgendaHistoryOptions): Promise<AgendaHistoryRecord> {
	await mkdir(options.dataDir, { recursive: true, mode: 0o700 });
	const lockPath = historyLockFilePath(options.dataDir);
	const handle = await open(lockPath, "a", 0o600);
	try {
		await lockExclusive(handle.fd, lockPath);
		const filePath = historyFilePath(options.dataDir);
		const existingRaw = await readFile(filePath, "utf8").catch(() => null);
		if (existingRaw !== null) {
			const existing = parseHistoryLines(existingRaw);
			const targetKey = historyDedupKey(options.state.agendaId, options.outcome, options.finishedAt);
			const match = existing.find((r) => historyDedupKey(r.agendaId, r.outcome, r.finishedAt) === targetKey);
			if (match !== undefined) return match;
		}
		const record = await buildAgendaHistoryRecord(options);
		await appendFile(filePath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
		return record;
	} finally {
		await handle.close();
	}
}

export function parseSinceOption(raw: string, nowMs: Millis = Date.now()): Result<Millis, string> {
	const trimmed = raw.trim();
	if (trimmed === "") return { ok: false, error: "--since value must not be empty" };
	const relMatch = RELATIVE_SINCE_RE.exec(trimmed);
	if (relMatch !== null) {
		const amount = Number(relMatch[1]);
		const unit = relMatch[2]!.toLowerCase();
		const unitMs = UNIT_MS[unit];
		if (!Number.isFinite(amount) || amount <= 0 || unitMs === undefined) {
			return { ok: false, error: `Invalid --since duration: ${raw}` };
		}
		return { ok: true, value: Math.round(nowMs - amount * unitMs) };
	}
	const parsedDate = Date.parse(trimmed);
	if (Number.isFinite(parsedDate)) {
		return { ok: true, value: parsedDate };
	}
	return { ok: false, error: `Invalid --since value "${raw}"; expected duration like 7d, 24h or ISO-8601 timestamp` };
}

function percentileMs(sortedAsc: readonly number[], p: number): number | null {
	if (sortedAsc.length === 0) return null;
	if (sortedAsc.length === 1) return sortedAsc[0]!;
	const idx = p * (sortedAsc.length - 1);
	const lo = Math.floor(idx);
	const hi = Math.ceil(idx);
	const loVal = sortedAsc[lo]!;
	const hiVal = sortedAsc[hi]!;
	return Math.round(loVal + (hiVal - loVal) * (idx - lo));
}

function recordMatchesRepo(record: AgendaHistoryRecord, repoFilterLower: string): boolean {
	if (record.repos.some((r) => r.toLowerCase() === repoFilterLower)) return true;
	const rootRef = parseRef(record.rootKey);
	if (rootRef !== null && repoKey(rootRef.repo).toLowerCase() === repoFilterLower) return true;
	return record.rootKey.toLowerCase().startsWith(`${repoFilterLower}#`);
}

export function summarizeConductorHistory(
	records: readonly AgendaHistoryRecord[],
	filter: ConductorHistoryFilter = {},
): ConductorHistorySummary {
	const seen = new Set<string>();
	const deduped: AgendaHistoryRecord[] = [];
	for (const r of records) {
		const key = historyDedupKey(r.agendaId, r.outcome, r.finishedAt);
		if (seen.has(key)) continue;
		seen.add(key);
		deduped.push(r);
	}

	const sinceMs = filter.sinceMs ?? null;
	const repoFilter =
		filter.repo !== undefined && filter.repo !== null && filter.repo.trim() !== "" ? filter.repo.trim().toLowerCase() : null;

	const matched = deduped.filter((r) => {
		if (sinceMs !== null && r.finishedAt < sinceMs) return false;
		if (repoFilter !== null && !recordMatchesRepo(r, repoFilter)) return false;
		return true;
	});

	const outcomes = { completed: 0, blocked: 0, awaiting_human: 0, stopped: 0 };
	const cycles = {
		review: 0,
		ciFix: 0,
		conflictFix: 0,
		acceptance: 0,
		evidenceReview: 0,
		dynamicFindings: 0,
		upstreamIssuesFiled: 0,
	};
	const durationsMs = {
		seatActiveMs: 0,
		resourceWaitMs: 0,
		externalWaitMs: 0,
		queueAndCiWaitMs: 0,
	};
	let totalWallClockMs = 0;
	const wallClocks: number[] = [];

	let seatRuns = 0;
	let turns = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let cacheWriteTokens = 0;
	let totalTokens = 0;
	let costUsd = 0;

	const roleTotals = new Map<SeatRole, { seatRuns: number; turns: number; totalTokens: number; costUsd: number }>();

	for (const r of matched) {
		outcomes[r.outcome] += 1;
		cycles.review += r.cycles.review;
		cycles.ciFix += r.cycles.ciFix;
		cycles.conflictFix += r.cycles.conflictFix;
		cycles.acceptance += r.cycles.acceptance;
		cycles.evidenceReview += r.cycles.evidenceReview;
		cycles.dynamicFindings += r.cycles.dynamicFindings;
		cycles.upstreamIssuesFiled += r.cycles.upstreamIssuesFiled;

		durationsMs.seatActiveMs += r.durationsMs.seatActiveMs;
		durationsMs.resourceWaitMs += r.durationsMs.resourceWaitMs;
		durationsMs.externalWaitMs += r.durationsMs.externalWaitMs;
		durationsMs.queueAndCiWaitMs += r.durationsMs.queueAndCiWaitMs;

		totalWallClockMs += r.wallClockMs;
		wallClocks.push(r.wallClockMs);

		seatRuns += r.tokens.seatRuns;
		turns += r.tokens.turns;
		inputTokens += r.tokens.inputTokens;
		outputTokens += r.tokens.outputTokens;
		cacheReadTokens += r.tokens.cacheReadTokens;
		cacheWriteTokens += r.tokens.cacheWriteTokens;
		totalTokens += r.tokens.totalTokens;
		costUsd += r.tokens.costUsd;

		for (const role of SEAT_ROLES) {
			const entry = r.tokens.byRole[role];
			if (entry === undefined) continue;
			const cur = roleTotals.get(role) ?? { seatRuns: 0, turns: 0, totalTokens: 0, costUsd: 0 };
			cur.seatRuns += entry.seatRuns;
			cur.turns += entry.turns;
			cur.totalTokens += entry.totalTokens;
			cur.costUsd += entry.costUsd;
			roleTotals.set(role, cur);
		}
	}

	wallClocks.sort((a, b) => a - b);

	const byRole: Partial<Record<SeatRole, SeatRoleTokenStats>> = {};
	for (const role of SEAT_ROLES) {
		const agg = roleTotals.get(role);
		if (agg === undefined) continue;
		byRole[role] = {
			seatRuns: agg.seatRuns,
			turns: agg.turns,
			totalTokens: agg.totalTokens,
			costUsd: roundCost(agg.costUsd),
		};
	}

	return {
		total: matched.length,
		outcomes,
		completionRate: matched.length > 0 ? Number((outcomes.completed / matched.length).toFixed(4)) : null,
		cycles,
		durationsMs,
		wallClockMs: {
			totalMs: totalWallClockMs,
			medianMs: percentileMs(wallClocks, 0.5),
			p90Ms: percentileMs(wallClocks, 0.9),
		},
		tokens: {
			seatRuns,
			turns,
			inputTokens,
			outputTokens,
			cacheReadTokens,
			cacheWriteTokens,
			totalTokens,
			costUsd: roundCost(costUsd),
			byRole,
		},
		records: matched,
	};
}

function formatDurationMs(ms: number | null): string {
	if (ms === null) return "-";
	if (ms < 1_000) return `${ms}ms`;
	const totalSec = Math.round(ms / 1_000);
	if (totalSec < 60) return `${totalSec}s`;
	const minutes = Math.floor(totalSec / 60);
	const sec = totalSec % 60;
	if (minutes < 60) return sec > 0 ? `${minutes}m${sec}s` : `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const remMin = minutes % 60;
	return remMin > 0 ? `${hours}h${remMin}m` : `${hours}h`;
}

export function formatConductorStatsText(
	summary: ConductorHistorySummary,
	filter?: { readonly since?: string | null; readonly repo?: string | null },
): string {
	const filterParts: string[] = [];
	if (filter?.since !== undefined && filter.since !== null && filter.since !== "") filterParts.push(`since=${filter.since}`);
	if (filter?.repo !== undefined && filter.repo !== null && filter.repo !== "") filterParts.push(`repo=${filter.repo}`);
	const header = filterParts.length > 0 ? `Conductor Stats (${filterParts.join(", ")})` : "Conductor Stats";
	const lines: string[] = [header];

	if (summary.total === 0) {
		lines.push("No archived agenda history records matched.");
		return `${lines.join("\n")}\n`;
	}

	const ratePct = summary.completionRate !== null ? ` (${(summary.completionRate * 100).toFixed(1)}% completed)` : "";
	lines.push(
		`Agendas: total=${summary.total} completed=${summary.outcomes.completed} blocked=${summary.outcomes.blocked} awaiting_human=${summary.outcomes.awaiting_human} stopped=${summary.outcomes.stopped}${ratePct}`,
	);
	lines.push(
		`Cycles: review=${summary.cycles.review} ciFix=${summary.cycles.ciFix} conflictFix=${summary.cycles.conflictFix} acceptance=${summary.cycles.acceptance} evidenceReview=${summary.cycles.evidenceReview} dynamicFindings=${summary.cycles.dynamicFindings} upstreamIssuesFiled=${summary.cycles.upstreamIssuesFiled}`,
	);
	lines.push(
		`Durations: seatActive=${formatDurationMs(summary.durationsMs.seatActiveMs)} resourceWait=${formatDurationMs(summary.durationsMs.resourceWaitMs)} externalWait=${formatDurationMs(summary.durationsMs.externalWaitMs)} queueAndCiWait=${formatDurationMs(summary.durationsMs.queueAndCiWaitMs)}`,
	);
	lines.push(
		`Wall-clock: median=${formatDurationMs(summary.wallClockMs.medianMs)} p90=${formatDurationMs(summary.wallClockMs.p90Ms)} total=${formatDurationMs(summary.wallClockMs.totalMs)}`,
	);
	lines.push(
		`Tokens: seatRuns=${summary.tokens.seatRuns} turns=${summary.tokens.turns} total=${summary.tokens.totalTokens} (input=${summary.tokens.inputTokens} output=${summary.tokens.outputTokens} cacheRead=${summary.tokens.cacheReadTokens} cacheWrite=${summary.tokens.cacheWriteTokens}) cost=$${summary.tokens.costUsd.toFixed(4)}`,
	);
	const roleLines: string[] = [];
	for (const role of SEAT_ROLES) {
		const stats = summary.tokens.byRole[role];
		if (stats === undefined) continue;
		roleLines.push(
			`  ${role}: seatRuns=${stats.seatRuns} turns=${stats.turns} totalTokens=${stats.totalTokens} cost=$${stats.costUsd.toFixed(4)}`,
		);
	}
	if (roleLines.length > 0) {
		lines.push("By role:");
		lines.push(...roleLines);
	}
	const stopFailureLines = summary.records.flatMap((record) =>
		(record.stopFailures ?? []).map((failure) => `  ${record.rootKey}: ${failure}`),
	);
	if (stopFailureLines.length > 0) lines.push("Left running after completion:", ...stopFailureLines);
	return `${lines.join("\n")}\n`;
}
