import type { Millis } from "../domain/model.ts";
import type { BrokerAskView } from "./ask-broker.ts";

type Raw = Record<string, unknown>;

export const STOP_REASONS = ["stop", "length", "error", "toolUse", "aborted"] as const;
export type StopReason = (typeof STOP_REASONS)[number];
export type LastRole = "user" | "assistant" | "toolResult" | "async_result" | "terminal_notice";
export type StopErrorKind = "provider_refusal" | "assistant_error";
export type StopError = { readonly kind: StopErrorKind; readonly message: string };
export type RecentTool = { readonly name: string; readonly id: string | null };
export type JsonlAsk = { readonly toolCallId: string | null; readonly intent: string | null; readonly questions: readonly string[] };
export type PendingJob =
	| {
			readonly kind: "async";
			readonly key: string;
			readonly toolCallId: string | null;
			readonly toolName: string | null;
			readonly jobId: string | null;
			readonly asyncType: string | null;
			readonly agent: string | null;
			readonly summary: string | null;
			readonly startedAt: Millis | null;
	  }
	| { readonly kind: "restored"; readonly key: string; readonly agentId: string; readonly startedAt: Millis | null }
	| {
			readonly kind: "terminal";
			readonly key: string;
			readonly jobId: string;
			readonly toolCallId: string | null;
			readonly toolName: string;
			readonly summary: string | null;
			readonly startedAt: Millis | null;
			readonly monitored: boolean;
			readonly wakeArmed: boolean;
	  };
export type OmpObservation = {
	readonly userCount: number;
	readonly lastRole: LastRole | null;
	readonly lastStopReason: StopReason | null;
	readonly stopError: StopError | null;
	readonly pendingJobs: readonly PendingJob[];
	readonly openAsks: readonly JsonlAsk[];
	readonly recentTools: readonly RecentTool[];
	readonly lastAssistantText: string;
	readonly lastEventAt: Millis | null;
};
export const EMPTY_OBSERVATION: OmpObservation = {
	userCount: 0,
	lastRole: null,
	lastStopReason: null,
	stopError: null,
	pendingJobs: [],
	openAsks: [],
	recentTools: [],
	lastAssistantText: "",
	lastEventAt: null,
};

const DONE_ASYNC_STATES: readonly unknown[] = ["completed", "failed", "cancelled", "canceled", "done", "error", "stopped"];
const DONE_TERMINAL_NOTICES: readonly unknown[] = ["monitor_end", "exit_wake", "abnormal_return", "reclaimed", "unread"];
const WAKING_TERMINAL_NOTICES: readonly unknown[] = ["monitor_end", "exit_wake", "abnormal_return"];
const MONITOR_GONE_CODES: readonly unknown[] = ["unknown_job", "job_not_running", "not_running", "exited"];
const MONITOR_LIMIT = "limit reached, monitor ended";
const RECENT_TOOLS = 5;
const SUMMARY_LIMIT = 160;
const HTML_LIMIT = 1_000;

type TerminalTrack = {
	readonly jobId: string;
	readonly toolCallId: string | null;
	readonly toolName: string;
	readonly summary: string | null;
	readonly startedAt: Millis | null;
	readonly terminalUrl: string | null;
	readonly monitored: boolean;
	readonly wakeArmed: boolean;
};
type Fold = {
	userCount: number;
	lastRole: LastRole | null;
	lastStopReason: StopReason | null;
	stopError: StopError | null;
	lastAssistantText: string;
	lastEventAt: Millis | null;
	readonly pending: Map<string, PendingJob>;
	readonly terminals: Map<string, TerminalTrack>;
	readonly openWaits: Set<string>;
	readonly openAsks: Map<string, JsonlAsk>;
	readonly summaries: Map<string, string>;
	readonly recentTools: RecentTool[];
};

function record(value: unknown): Raw | null {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Raw) : null;
}
function text(value: unknown): string | null {
	return typeof value === "string" && value !== "" ? value : null;
}
function idOf(value: unknown): string | null {
	if (typeof value === "string") return value === "" ? null : value;
	return typeof value === "number" && Number.isFinite(value) ? String(value) : null;
}
function list(value: unknown): readonly unknown[] {
	return Array.isArray(value) ? value : [];
}
function millis(value: unknown): Millis | null {
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (typeof value !== "string") return null;
	const parsed = Date.parse(value);
	return Number.isNaN(parsed) ? null : parsed;
}
function inline(value: unknown, limit = SUMMARY_LIMIT): string | null {
	if (typeof value !== "string") return null;
	const compact = value.split(/\s+/).filter(Boolean).join(" ");
	if (!compact) return null;
	return compact.length <= limit ? compact : `${compact.slice(0, limit - 1)}…`;
}
function contentText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	return list(content)
		.map((item) => record(item))
		.filter((item) => item?.type === "text")
		.map((item) => text(item?.text))
		.filter((part) => part !== null)
		.join("\n")
		.trim();
}
function toolSummary(name: string, args: unknown): string | null {
	const fields =
		name === "subagent_swarm"
			? ["goal", "i", "name", "request"]
			: name === "bash"
				? ["i", "title", "command"]
				: ["i", "goal", "command", "path"];
	const source = record(args);
	if (!source) return null;
	for (const field of fields) {
		const summary = inline(source[field]);
		if (summary) return summary;
	}
	return null;
}
function askSummary(toolCallId: string | null, args: unknown): JsonlAsk {
	const source = record(args);
	const intent = inline(source?.i);
	const questions = list(source?.questions)
		.map((item) => record(item))
		.map((item) => inline(item?.question, Number.MAX_SAFE_INTEGER) ?? inline(item?.header, Number.MAX_SAFE_INTEGER))
		.filter((question) => question !== null);
	const html = typeof source?.html === "string" ? source.html.trim() : "";
	if (questions.length || !html) return { toolCallId, intent, questions };
	return { toolCallId, intent, questions: [html.length > HTML_LIMIT ? `${html.slice(0, HTML_LIMIT)}…` : html] };
}
function jobIdOf(job: PendingJob): string | null {
	switch (job.kind) {
		case "async":
			return job.jobId;
		case "restored":
			return job.agentId;
		case "terminal":
			return job.jobId;
	}
}
function terminalJob(track: TerminalTrack): PendingJob {
	return {
		kind: "terminal",
		key: `pty:${track.jobId}`,
		jobId: track.jobId,
		toolCallId: track.toolCallId,
		toolName: track.toolName,
		summary: track.summary,
		startedAt: track.startedAt,
		monitored: track.monitored,
		wakeArmed: track.wakeArmed,
	};
}

function dropPending(fold: Fold, key: string | null, jobId: string | null): boolean {
	let dropped = key !== null && fold.pending.delete(key);
	if (jobId === null) return dropped;
	for (const [entryKey, job] of [...fold.pending])
		if (entryKey === jobId || entryKey === `pty:${jobId}` || jobIdOf(job) === jobId) dropped = fold.pending.delete(entryKey) || dropped;
	return dropped;
}
function syncTerminal(fold: Fold, jobId: string): void {
	const track = fold.terminals.get(jobId);
	if (track && (track.monitored || track.wakeArmed)) fold.pending.set(`pty:${jobId}`, terminalJob(track));
	else fold.pending.delete(`pty:${jobId}`);
}
function terminalsAt(fold: Fold, jobId: string | null, terminalUrl: string | null): Set<string> {
	const ids = new Set<string>(jobId === null ? [] : [jobId]);
	if (terminalUrl !== null) for (const [id, track] of fold.terminals) if (track.terminalUrl === terminalUrl) ids.add(id);
	return ids;
}
function dropTerminal(fold: Fold, jobId: string | null, terminalUrl: string | null): boolean {
	let dropped = false;
	for (const id of terminalsAt(fold, jobId, terminalUrl)) {
		fold.terminals.delete(id);
		dropped = dropPending(fold, null, id) || dropped;
	}
	return dropped;
}
function clearMonitor(fold: Fold, jobId: string | null, terminalUrl: string | null): boolean {
	let dropped = false;
	for (const id of terminalsAt(fold, jobId, terminalUrl)) {
		const key = `pty:${id}`;
		const was = fold.pending.has(key);
		const track = fold.terminals.get(id);
		if (track) {
			fold.terminals.set(id, { ...track, monitored: false });
			syncTerminal(fold, id);
		} else fold.pending.delete(key);
		if (was && !fold.pending.has(key)) dropped = true;
	}
	return dropped;
}
function settleTerminalJob(fold: Fold, job: unknown, delivered: boolean): void {
	const entry = record(job);
	if (!entry || (!delivered && !DONE_ASYNC_STATES.includes(entry.status))) return;
	const jobId = idOf(entry.jobId) ?? idOf(entry.id);
	if (jobId === null) return;
	dropPending(fold, null, jobId);
	fold.terminals.delete(jobId);
}
function settleFromDetails(fold: Fold, value: unknown, delivered: boolean): void {
	const details = record(value);
	if (!details) return;
	for (const job of list(details.jobs)) settleTerminalJob(fold, job, delivered);
	if (delivered) settleTerminalJob(fold, details, true);
	const proc = record(details.proc);
	for (const job of list(proc?.jobs)) settleTerminalJob(fold, job, false);
	settleTerminalJob(fold, proc?.job, false);
}
function monitorEndedInText(content: string, jobId: string | null, total: number): boolean {
	if (!content.includes(MONITOR_LIMIT)) return false;
	if (total === 1 || jobId === null) return true;
	const marker = `job_id=${jobId}`;
	const start = content.indexOf(marker);
	if (start < 0) return false;
	const next = content.indexOf("\n- job_id=", start + marker.length);
	return content.slice(start, next < 0 ? undefined : next).includes(MONITOR_LIMIT);
}
function noticeEndedMonitor(notice: Raw, content: string, total: number): boolean {
	if (notice.kind === "monitor_judge_failed") return true;
	if (notice.kind !== "monitor_match" && notice.kind !== "monitor_judge_match") return false;
	const monitor = record(record(notice.body)?.monitor);
	const returns = monitor?.returns;
	const maxReturns = monitor?.maxReturns ?? monitor?.max_returns;
	if (
		Number.isInteger(returns) &&
		Number.isInteger(maxReturns) &&
		typeof returns === "number" &&
		typeof maxReturns === "number" &&
		maxReturns > 0
	)
		return returns + 1 >= maxReturns;
	if (typeof notice.reason === "string" && notice.reason.includes(MONITOR_LIMIT)) return true;
	return monitorEndedInText(content, idOf(notice.job_id), total);
}

function onCustom(fold: Fold, entry: Raw, at: Millis | null): void {
	switch (entry.customType) {
		case "provider_refusal": {
			fold.stopError = { kind: "provider_refusal", message: text(record(entry.data)?.errorMessage) ?? "provider_refusal" };
			return;
		}
		case "session_exit":
		case "session_activation":
			fold.pending.clear();
			fold.terminals.clear();
			fold.openWaits.clear();
			fold.openAsks.clear();
			return;
		case "subagent_reactivation": {
			const agentId = text(entry.data);
			if (agentId !== null && !agentId.includes(".")) fold.pending.set(agentId, { kind: "restored", key: agentId, agentId, startedAt: at });
			return;
		}
		case "job_result": {
			const data = record(entry.data);
			if (!data) return;
			const jobId = idOf(data.jobId) ?? idOf(record(record(record(data.result)?.details)?.async)?.jobId);
			dropPending(fold, idOf(data.toolCallId), jobId);
			return;
		}
	}
}
function onAsyncResult(fold: Fold, details: unknown): void {
	settleFromDetails(fold, details, true);
	fold.lastRole = "async_result";
	fold.lastStopReason = null;
}
function onTerminalNotice(fold: Fold, entry: Raw, details: Raw): void {
	const notices = Array.isArray(details.notices) ? details.notices : null;
	if (!notices) return;
	const content = contentText(entry.content);
	let woke = false;
	for (const item of notices) {
		const notice = record(item);
		if (!notice) continue;
		const jobId = idOf(notice.job_id);
		const terminalUrl = text(notice.terminal_url);
		if (jobId === null && terminalUrl === null) continue;
		if (DONE_TERMINAL_NOTICES.includes(notice.kind)) {
			if (dropTerminal(fold, jobId, terminalUrl) && WAKING_TERMINAL_NOTICES.includes(notice.kind)) woke = true;
		} else if (noticeEndedMonitor(notice, content, notices.length) && clearMonitor(fold, jobId, terminalUrl)) woke = true;
	}
	if (woke) {
		fold.lastRole = "terminal_notice";
		fold.lastStopReason = null;
	}
}
function onCustomMessage(fold: Fold, entry: Raw): void {
	const details = record(entry.details);
	switch (entry.customType) {
		case "fleet-receipt":
			if (details && DONE_ASYNC_STATES.includes(details.status)) {
				const ref = idOf(details.ref) ?? idOf(details.name);
				if (ref !== null) dropPending(fold, null, ref);
			}
			return;
		case "async-result":
			onAsyncResult(fold, entry.details);
			return;
		case "omp-actual-terminal-notice":
			if (details) onTerminalNotice(fold, entry, details);
			return;
	}
}
function onAssistant(fold: Fold, message: Raw, index: number): void {
	fold.lastRole = "assistant";
	const reason = STOP_REASONS.find((candidate) => candidate === message.stopReason) ?? null;
	fold.lastStopReason = reason;
	if (message.stopReason === "error") {
		const previous = fold.stopError;
		fold.stopError = {
			kind: previous?.kind ?? "assistant_error",
			message: text(message.errorMessage) ?? previous?.message ?? "assistant_error",
		};
	} else fold.stopError = null;
	const reply = contentText(message.content);
	if (reply && reason !== "aborted") fold.lastAssistantText = reply;
	for (const item of list(message.content)) {
		const call = record(item);
		if (call?.type !== "toolCall") continue;
		const name = text(call.name);
		const id = idOf(call.id);
		if (name !== null) {
			fold.recentTools.push({ name, id });
			const summary = id === null ? null : toolSummary(name, call.arguments);
			if (id !== null && summary !== null) fold.summaries.set(id, summary);
		}
		if (reason === "aborted") continue;
		if (name === "wait") fold.openWaits.add(id ?? `wait-${index}`);
		if (name === "ask") fold.openAsks.set(id ?? `ask-${index}`, askSummary(id, call.arguments));
	}
}
function onStopErrorResult(fold: Fold, message: Raw, details: Raw): void {
	const upstream = typeof details.upstreamError === "string" ? details.upstreamError.trim() : "";
	const fallback = contentText(message.content);
	const previous = fold.stopError;
	fold.stopError = {
		kind: previous?.kind === "provider_refusal" ? "provider_refusal" : "assistant_error",
		message: upstream || fallback || previous?.message || "assistant_stop_error",
	};
}
function onAsyncDetails(
	fold: Fold,
	details: Raw,
	toolCallId: string | null,
	toolName: string | null,
	index: number,
	at: Millis | null,
): void {
	const info = record(details.async);
	if (!info) return;
	const jobId = idOf(info.jobId);
	const key = toolCallId ?? jobId ?? `async-${index}`;
	if (info.state === "running") {
		const progress = record(list(details.progress)[0]);
		fold.pending.set(key, {
			kind: "async",
			key,
			toolCallId,
			toolName,
			jobId,
			asyncType: text(info.type),
			agent: text(progress?.agent),
			summary: toolCallId === null ? null : (fold.summaries.get(toolCallId) ?? null),
			startedAt: at,
		});
	} else if (DONE_ASYNC_STATES.includes(info.state)) dropPending(fold, key, jobId);
}
function onTerminalRun(
	fold: Fold,
	details: Raw,
	toolCallId: string | null,
	toolName: string | null,
	operation: string,
	at: Millis | null,
): void {
	const jobId = text(details.job_id);
	const terminalUrl = text(details.terminal_url);
	if (details.status === "running" && details.running === true && jobId !== null) {
		const existing = fold.terminals.get(jobId);
		const monitor = details.monitor;
		fold.terminals.set(jobId, {
			jobId,
			toolCallId: existing ? existing.toolCallId : toolCallId,
			toolName: existing ? existing.toolName : (toolName ?? operation),
			startedAt: existing ? existing.startedAt : at,
			summary: existing?.summary || (toolCallId === null ? null : fold.summaries.get(toolCallId)) || inline(details.command),
			terminalUrl: terminalUrl ?? existing?.terminalUrl ?? null,
			monitored: (existing?.monitored ?? false) || (typeof monitor === "string" && monitor.startsWith("started ")),
			wakeArmed: (existing?.wakeArmed ?? false) || details.on_exit === "wake" || details.completion_notification === "armed",
		});
		syncTerminal(fold, jobId);
	} else if (details.status === "exited" || details.running === false) dropTerminal(fold, idOf(details.job_id), terminalUrl);
}
function onMonitor(fold: Fold, details: Raw, toolCallId: string | null, at: Millis | null): void {
	const jobId = text(details.job_id);
	if (jobId === null) return;
	if (details.status === "started") {
		const existing = fold.terminals.get(jobId);
		const summary = toolCallId === null ? null : (fold.summaries.get(toolCallId) ?? null);
		fold.terminals.set(
			jobId,
			existing
				? { ...existing, monitored: true, summary: existing.summary || summary }
				: { jobId, toolCallId, toolName: "monitor", startedAt: at, summary, terminalUrl: null, monitored: true, wakeArmed: false },
		);
		syncTerminal(fold, jobId);
	} else if (details.status === "cancelled" || (details.status === "error" && details.code === "monitor_cancelled"))
		clearMonitor(fold, jobId, null);
	else if (details.status === "error" && MONITOR_GONE_CODES.includes(details.code)) dropTerminal(fold, jobId, null);
}
function onSetOnExit(fold: Fold, details: Raw, toolCallId: string | null, at: Millis | null): void {
	const jobId = text(details.job_id);
	if (jobId === null) return;
	const existing = fold.terminals.get(jobId);
	if (details.found === false || details.running === false) dropTerminal(fold, jobId, null);
	else if (details.wake_armed === true || details.on_exit === "wake") {
		fold.terminals.set(
			jobId,
			existing
				? { ...existing, wakeArmed: true }
				: {
						jobId,
						toolCallId,
						toolName: "bash",
						startedAt: at,
						summary: inline(details.command),
						terminalUrl: null,
						monitored: false,
						wakeArmed: true,
					},
		);
		syncTerminal(fold, jobId);
	} else if ((details.wake_armed === false || details.on_exit === "none") && existing) {
		fold.terminals.set(jobId, { ...existing, wakeArmed: false });
		syncTerminal(fold, jobId);
	}
}
function onListSessions(fold: Fold, sessions: readonly unknown[]): void {
	const running = new Set(
		sessions
			.map((item) => record(item))
			.filter((session) => session?.running === true)
			.map((session) => idOf(session?.job_id))
			.filter((id) => id !== null),
	);
	for (const id of [...fold.terminals.keys()]) if (!running.has(id)) dropTerminal(fold, id, null);
}
function onToolResult(fold: Fold, message: Raw, index: number, at: Millis | null): void {
	fold.lastRole = "toolResult";
	fold.lastStopReason = null;
	const toolCallId = idOf(message.toolCallId);
	const toolName = text(message.toolName);
	if (toolCallId !== null) {
		fold.openAsks.delete(toolCallId);
		fold.openWaits.delete(toolCallId);
	} else if (toolName === "ask") fold.openAsks.clear();
	else if (toolName === "wait") fold.openWaits.clear();
	const details = record(message.details);
	if (!details) return;
	if (details.source === "assistant_stop_error") onStopErrorResult(fold, message, details);
	onAsyncDetails(fold, details, toolCallId, toolName, index, at);
	const operation = text(details.operation);
	if (operation === "bash" || operation === "write_stdin") onTerminalRun(fold, details, toolCallId, toolName, operation, at);
	else if (operation === "kill_session" && details.status === "killed")
		dropTerminal(fold, idOf(details.job_id), text(details.terminal_url));
	else if (toolName === "monitor") onMonitor(fold, details, toolCallId, at);
	else if (toolName === "set_on_exit") onSetOnExit(fold, details, toolCallId, at);
	else if (toolName === "list_sessions" && Array.isArray(details.sessions)) onListSessions(fold, details.sessions);
	settleFromDetails(fold, details, false);
	if (details.op === "wait" && Array.isArray(details.jobs) && details.jobs.length === 0 && !details.interrupted)
		for (const [id, track] of [...fold.terminals]) if (!track.monitored && !track.wakeArmed) fold.terminals.delete(id);
}
function onMessage(fold: Fold, message: Raw, index: number, at: Millis | null): void {
	switch (message.role) {
		case "user":
			fold.userCount += 1;
			fold.lastRole = "user";
			fold.lastStopReason = null;
			fold.stopError = null;
			fold.openAsks.clear();
			fold.openWaits.clear();
			return;
		case "custom":
			if (message.customType === "async-result") onAsyncResult(fold, message.details);
			return;
		case "assistant":
			onAssistant(fold, message, index);
			return;
		case "toolResult":
			onToolResult(fold, message, index, at);
			return;
	}
}
function eventTime(entry: Raw): Millis | null {
	const message = entry.type === "message" ? record(entry.message) : null;
	return millis(entry.timestamp ?? record(entry.data)?.recordedAt ?? message?.timestamp);
}
function parseLine(line: string): Raw | null {
	const trimmed = line.trim();
	if (!trimmed) return null;
	try {
		return record(JSON.parse(trimmed));
	} catch {
		return null;
	}
}

export function observeOmpSession(jsonl: string, maxChars = 0): OmpObservation {
	const fold: Fold = {
		userCount: 0,
		lastRole: null,
		lastStopReason: null,
		stopError: null,
		lastAssistantText: "",
		lastEventAt: null,
		pending: new Map(),
		terminals: new Map(),
		openWaits: new Set(),
		openAsks: new Map(),
		summaries: new Map(),
		recentTools: [],
	};
	jsonl.split("\n").forEach((line, index) => {
		const entry = parseLine(line);
		if (!entry) return;
		const at = eventTime(entry);
		if (at !== null) fold.lastEventAt = at;
		if (entry.type === "custom") onCustom(fold, entry, at);
		else if (entry.type === "custom_message") onCustomMessage(fold, entry);
		else if (entry.type === "message") {
			const message = record(entry.message);
			if (message) onMessage(fold, message, index, at);
		}
	});
	const pendingJobs = [...fold.pending.values()];
	if (fold.openWaits.size && fold.terminals.size) {
		const seen = new Set(pendingJobs.map(jobIdOf));
		for (const [id, track] of fold.terminals) if (!seen.has(id)) pendingJobs.push(terminalJob(track));
	}
	return {
		userCount: fold.userCount,
		lastRole: fold.lastRole,
		lastStopReason: fold.lastStopReason,
		stopError: fold.stopError,
		pendingJobs,
		openAsks: [...fold.openAsks.values()],
		recentTools: fold.recentTools.slice(-RECENT_TOOLS),
		lastAssistantText:
			maxChars > 0 && fold.lastAssistantText.length > maxChars ? fold.lastAssistantText.slice(-maxChars) : fold.lastAssistantText,
		lastEventAt: fold.lastEventAt,
	};
}

export type PaneState = { readonly working: boolean; readonly quietMs: number | null; readonly exited: number | null };
export type BrokerAsks =
	| { readonly kind: "none" }
	| { readonly kind: "reachable"; readonly pending: readonly BrokerAskView[] }
	| { readonly kind: "unreachable"; readonly error: string };
export type OpenAsk = { readonly source: "broker"; readonly ask: BrokerAskView } | { readonly source: "jsonl"; readonly ask: JsonlAsk };
export type SeatStatus =
	| { readonly kind: "gone" }
	| { readonly kind: "exited"; readonly code: number }
	| { readonly kind: "asking"; readonly asks: readonly OpenAsk[] }
	| { readonly kind: "broker_down"; readonly error: string; readonly asks: readonly JsonlAsk[] }
	| { readonly kind: "working"; readonly pendingJobs: readonly PendingJob[] }
	| { readonly kind: "waiting_async"; readonly pendingJobs: readonly PendingJob[] }
	| { readonly kind: "stalled"; readonly stalledSeconds: number; readonly working: boolean; readonly pendingJobs: readonly PendingJob[] }
	| { readonly kind: "error"; readonly error: StopError }
	| { readonly kind: "idle_aborted" }
	| { readonly kind: "done"; readonly stopReason: "stop" | "length"; readonly text: string }
	| { readonly kind: "idle" };
export type SeatStatusKind = SeatStatus["kind"];
export type SeatClock = { readonly now: Millis; readonly since: Millis; readonly stallSeconds: number };
export type JudgeInput = {
	readonly pane: PaneState | null;
	readonly observation: OmpObservation;
	readonly broker: BrokerAsks;
	readonly baselineUsers: number;
	readonly clock: SeatClock;
};

const ASK_CARD_QUIET_MS = 5_000;
const UNHEALTHY: readonly SeatStatusKind[] = ["gone", "exited", "broker_down", "stalled", "error"];

export function stalledSeconds(observation: OmpObservation, clock: SeatClock): number {
	return Math.max(0, Math.floor((clock.now - (observation.lastEventAt ?? clock.since)) / 1_000));
}

export function judgeSeat(input: JudgeInput): SeatStatus {
	const { pane, observation, broker } = input;
	if (pane === null) return { kind: "gone" };
	if (pane.exited !== null) return { kind: "exited", code: pane.exited };
	const jsonlAsks = observation.openAsks;
	switch (broker.kind) {
		case "reachable":
			if (broker.pending.length) return { kind: "asking", asks: broker.pending.map((ask) => ({ source: "broker", ask })) };
			break;
		case "unreachable":
			if (jsonlAsks.length) return { kind: "broker_down", error: broker.error, asks: jsonlAsks };
			break;
		case "none":
			if (jsonlAsks.length && (!pane.working || (pane.quietMs ?? 0) >= ASK_CARD_QUIET_MS))
				return { kind: "asking", asks: jsonlAsks.map((ask) => ({ source: "jsonl", ask })) };
			break;
	}
	const { pendingJobs } = observation;
	const stalled = stalledSeconds(observation, input.clock);
	if (pendingJobs.length) return pane.working ? { kind: "working", pendingJobs } : { kind: "waiting_async", pendingJobs };
	if (pane.working) {
		if (stalled >= input.clock.stallSeconds) return { kind: "stalled", stalledSeconds: stalled, working: pane.working, pendingJobs };
		return { kind: "working", pendingJobs };
	}
	if (observation.stopError) return { kind: "error", error: observation.stopError };
	if (observation.lastRole !== "assistant") return { kind: "idle" };
	if (observation.lastStopReason === "aborted") return { kind: "idle_aborted" };
	if (observation.userCount > input.baselineUsers && (observation.lastStopReason === "stop" || observation.lastStopReason === "length"))
		return { kind: "done", stopReason: observation.lastStopReason, text: observation.lastAssistantText };
	return { kind: "idle" };
}

export type SeatSummary = {
	readonly lastEventAt: Millis | null;
	readonly pendingJobs: readonly PendingJob[];
	readonly recentTools: readonly RecentTool[];
	readonly lastAssistantText: string;
	readonly stopErrorKind: StopErrorKind | null;
	readonly errorMessage: string | null;
	readonly openAsks: readonly OpenAsk[];
};

export function openAsksOf(observation: OmpObservation, broker: BrokerAsks): readonly OpenAsk[] {
	return broker.kind === "reachable"
		? broker.pending.map((ask) => ({ source: "broker", ask }))
		: observation.openAsks.map((ask) => ({ source: "jsonl", ask }));
}

export function summarizeSeat(observation: OmpObservation, broker: BrokerAsks, status: SeatStatus): SeatSummary {
	return {
		lastEventAt: observation.lastEventAt,
		pendingJobs: observation.pendingJobs,
		recentTools: observation.recentTools,
		lastAssistantText: status.kind === "error" ? "" : observation.lastAssistantText,
		stopErrorKind: observation.stopError?.kind ?? null,
		errorMessage: observation.stopError?.message ?? null,
		openAsks: openAsksOf(observation, broker),
	};
}

export type Heartbeat =
	| {
			readonly kind: "pulse";
			readonly healthy: true;
			readonly status: SeatStatusKind;
			readonly stalledSec: number;
			readonly pendingJobs: number;
			readonly openAsks: number;
			readonly lastEventAt: Millis | null;
	  }
	| ({
			readonly kind: "diagnostic";
			readonly healthy: boolean;
			readonly status: SeatStatusKind;
			readonly stalledSec: number;
			readonly surfaceTail: string | null;
	  } & SeatSummary);
export type HeartbeatInput = {
	readonly status: SeatStatus;
	readonly observation: OmpObservation;
	readonly broker: BrokerAsks;
	readonly clock: SeatClock;
	readonly surfaceTail: string | null;
};

export function heartbeat(input: HeartbeatInput): Heartbeat {
	const { status, observation, broker, clock } = input;
	const stalledSec = stalledSeconds(observation, clock);
	const healthy = !UNHEALTHY.includes(status.kind);
	if (healthy && stalledSec < clock.stallSeconds)
		return {
			kind: "pulse",
			healthy,
			status: status.kind,
			stalledSec,
			pendingJobs: observation.pendingJobs.length,
			openAsks: openAsksOf(observation, broker).length,
			lastEventAt: observation.lastEventAt,
		};
	return {
		kind: "diagnostic",
		healthy,
		status: status.kind,
		stalledSec,
		surfaceTail: input.surfaceTail,
		...summarizeSeat(observation, broker, status),
	};
}
