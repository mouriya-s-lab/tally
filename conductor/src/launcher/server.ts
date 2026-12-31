import { type FSWatcher, watch } from "node:fs";
import { mkdir, open, readdir, readFile, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { type RadarAnomaly, type RadarAnomalyKind, type Ref, scanInFlightRadar } from "../../../skills/gh-contract/src/contract/index.ts";
import { type AlertSeverity, createWebhookNotifier, type WebhookNotifier } from "../ports/notifier.ts";
import { haltAgenda, spawnDetachedConductor } from "../runtime/cli.ts";
import type { NotificationsConfig } from "../runtime/config.ts";
import type { EnvironmentConfigs } from "../runtime/environments.ts";
import { loadPoolState, type PoolPauser, type PoolReconcileResult, type PoolSpawner, startPoolScheduler } from "../runtime/pool.ts";
import { agendaIdForRef, currentConductorCodeRev, loadAgendaState } from "../runtime/store.ts";
import { isUserNavigation, LAUNCHER_PORT, type LaunchTarget, resolveTarget } from "./link.ts";

export type DaemonLauncher = (
	target: LaunchTarget,
) => Promise<
	| { readonly kind: "started"; readonly pid: number; readonly logPath: string }
	| { readonly kind: "existing"; readonly pid: number; readonly logPath: string }
	| { readonly kind: "paused" }
	| { readonly kind: "failed"; readonly error: string }
>;

export type LinkServerPoolOptions = {
	readonly enabled?: boolean;
	readonly fallbackIntervalMs?: number;
	readonly pidWatchIntervalMs?: number;
	readonly debounceMs?: number;
	readonly rootClosedCheckIntervalMs?: number;
	readonly externalAfterCheckIntervalMs?: number;
	readonly isIssueClosed?: (ref: Ref) => Promise<boolean>;
	readonly spawn?: PoolSpawner;
	readonly pause?: PoolPauser;
	readonly environments?: EnvironmentConfigs;
};

export type LinkServerOptions = {
	readonly port?: number;
	readonly dataDir: string;
	readonly configPath?: string;
	readonly launch?: DaemonLauncher;
	readonly log?: (entry: Readonly<Record<string, unknown>>) => void;
	readonly pool?: LinkServerPoolOptions;
	readonly codeRev?: string | null;
	readonly notifications?: NotificationsConfig;
	readonly radarScanner?: typeof scanInFlightRadar;
	readonly notifierFetch?: typeof fetch;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly eventPollIntervalMs?: number;
};

export type LinkServer = {
	readonly port: number;
	triggerPool(opts?: { readonly forceRootClosedCheck?: boolean }): Promise<PoolReconcileResult | null>;
	notifyIssueClosed(issue: Ref): void;
	close(): Promise<void>;
};

export function createDaemonLauncher(dataDir: string, configPath?: string, options?: { readonly respectPaused?: boolean }): DaemonLauncher {
	const inflight = new Map<string, ReturnType<DaemonLauncher>>();
	const respectPaused = options?.respectPaused ?? false;
	return (target) => {
		const prev = inflight.get(target.reference);
		if (prev !== undefined) return prev;
		const run: ReturnType<DaemonLauncher> = (async () => {
			if (respectPaused) {
				const loaded = await loadAgendaState(dataDir, agendaIdForRef(target.issue));
				if (loaded.ok && loaded.value?.status === "paused") return { kind: "paused" as const };
			}
			return spawnDetachedConductor({
				reference: target.reference,
				dataDir,
				...(configPath !== undefined ? { configPath } : {}),
			});
		})().catch((error) => ({ kind: "failed" as const, error: error instanceof Error ? error.message : String(error) }));
		inflight.set(target.reference, run);
		void run.finally(() => {
			if (inflight.get(target.reference) === run) inflight.delete(target.reference);
		});
		return run;
	};
}

function escapeHtml(value: string): string {
	return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch);
}

function header(request: IncomingMessage, name: string): string | undefined {
	const value = request.headers[name];
	return Array.isArray(value) ? value[0] : value;
}

async function readJsonBody(request: IncomingMessage): Promise<Readonly<Record<string, unknown>> | null> {
	const chunks: Buffer[] = [];
	let total = 0;
	for await (const chunk of request) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		total += buf.length;
		if (total > 65_536) return null;
		chunks.push(buf);
	}
	const raw = Buffer.concat(chunks).toString("utf8").trim();
	if (raw === "") return {};
	try {
		const parsed = JSON.parse(raw) as unknown;
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
	response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	response.end(`${JSON.stringify(payload)}\n`);
}

const DEFAULT_EVENT_POLL_INTERVAL_MS = 2_000;
const EVENT_SCAN_DEBOUNCE_MS = 50;

const AGENDA_ALERT_EVENTS: Readonly<Record<string, AlertSeverity>> = {
	lead_stuck: "critical",
	seat_unpublished: "warning",
	acceptance_circuit_broken: "warning",
	wait_stalled: "warning",
	resource_hold_warning: "warning",
};

const RADAR_CRITICAL_KINDS = new Set<RadarAnomalyKind>([
	"conflicting_pr",
	"failed_or_cancelled_checks",
	"queue_action_required",
	"queue_lease_expiring",
]);

function fallbackTargetForAgendaId(agendaId: string): string {
	const match = /^(.+)__(.+)__(\d+)$/.exec(agendaId);
	if (match === null) return agendaId;
	return `${match[1]}/${match[2]}#${match[3]}`;
}

async function readAppendedRange(
	filePath: string,
	offset: number,
	size: number,
): Promise<{ readonly text: string; readonly bytesRead: number }> {
	const length = size - offset;
	if (length <= 0) return { text: "", bytesRead: 0 };
	const handle = await open(filePath, "r");
	try {
		const buffer = Buffer.alloc(length);
		let totalRead = 0;
		while (totalRead < length) {
			const res = await handle.read(buffer, totalRead, length - totalRead, offset + totalRead);
			if (res.bytesRead <= 0) break;
			totalRead += res.bytesRead;
		}
		return { text: buffer.subarray(0, totalRead).toString("utf8"), bytesRead: totalRead };
	} finally {
		await handle.close();
	}
}

function enqueuePoolAlert(notifier: WebhookNotifier, entry: Readonly<Record<string, unknown>>): void {
	if (entry.source !== "pool") return;
	if (entry.kind === "dependency_cycle" && typeof entry.rootKey === "string") {
		const cycle = Array.isArray(entry.cycle) ? entry.cycle.filter((x): x is string => typeof x === "string") : [];
		const cyclePath = cycle.length > 0 ? cycle.join(" -> ") : entry.rootKey;
		notifier.enqueue({
			event: "dependency_cycle",
			severity: "critical",
			groupKey: "dependency_cycle",
			dedupeKey: `dependency_cycle:${entry.rootKey}:${cyclePath}`,
			target: entry.rootKey,
			title: `[tally] dependency cycle: ${entry.rootKey}`,
			detail: `dependency cycle: ${cyclePath}`,
		});
		return;
	}
	if (entry.kind === "error" && typeof entry.rootKey === "string") {
		const detail = typeof entry.detail === "string" && entry.detail.trim() !== "" ? entry.detail.trim() : "pool scheduler error";
		notifier.enqueue({
			event: "pool_error",
			severity: "critical",
			groupKey: "pool_error",
			dedupeKey: `pool_error:${entry.rootKey}:${detail}`,
			target: entry.rootKey,
			title: `[tally] pool error: ${entry.rootKey}`,
			detail,
		});
	}
}

function enqueueRadarAnomaly(notifier: WebhookNotifier, anomaly: RadarAnomaly): void {
	const event = `radar:${anomaly.kind}`;
	notifier.enqueue({
		event,
		severity: RADAR_CRITICAL_KINDS.has(anomaly.kind) ? "critical" : "warning",
		groupKey: event,
		dedupeKey: `${event}:${anomaly.ref}`,
		target: anomaly.ref,
		title: `[tally] radar ${anomaly.kind}: ${anomaly.ref}`,
		detail: anomaly.url !== "" ? `${anomaly.summary} (${anomaly.url})` : anomaly.summary,
	});
}

type AlertMonitorHandle = {
	close(): Promise<void>;
};

async function startAlertMonitor(options: {
	readonly dataDir: string;
	readonly notifications: NotificationsConfig;
	readonly notifier: WebhookNotifier;
	readonly radarScanner: typeof scanInFlightRadar;
	readonly log: (entry: Readonly<Record<string, unknown>>) => void;
	readonly eventPollIntervalMs: number;
}): Promise<AlertMonitorHandle> {
	const agendasDir = join(options.dataDir, "agendas");
	const cursors = new Map<string, number>();
	const remainders = new Map<string, string>();
	const rootKeyCache = new Map<string, string>();
	const watchers: FSWatcher[] = [];
	let closed = false;
	let scanDebounceTimer: ReturnType<typeof setTimeout> | null = null;
	let scanInFlight: Promise<void> | null = null;
	let rescanPending = false;
	let radarInFlight: Promise<void> | null = null;
	let radarTimer: ReturnType<typeof setInterval> | null = null;

	const resolveAgendaTarget = async (agendaId: string): Promise<string> => {
		const cached = rootKeyCache.get(agendaId);
		if (cached !== undefined) return cached;
		const raw = await readFile(join(agendasDir, agendaId, "state.json"), "utf8").catch(() => null);
		if (raw !== null) {
			try {
				const parsed = JSON.parse(raw) as unknown;
				if (typeof parsed === "object" && parsed !== null && typeof (parsed as Record<string, unknown>).rootKey === "string") {
					const rootKey = ((parsed as Record<string, unknown>).rootKey as string).trim();
					if (rootKey !== "") {
						rootKeyCache.set(agendaId, rootKey);
						return rootKey;
					}
				}
			} catch {}
		}
		return fallbackTargetForAgendaId(agendaId);
	};

	const initCursors = async (): Promise<void> => {
		const entries = await readdir(agendasDir, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const st = await stat(join(agendasDir, entry.name, "events.jsonl")).catch(() => null);
			if (st?.isFile()) {
				cursors.set(entry.name, st.size);
			}
		}
	};

	const handleEventLine = async (agendaId: string, line: string): Promise<void> => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
		const rec = parsed as Record<string, unknown>;
		const kind = typeof rec.kind === "string" ? rec.kind : null;
		if (kind === null) return;
		const severity = AGENDA_ALERT_EVENTS[kind];
		if (severity === undefined) return;
		const target = typeof rec.target === "string" && rec.target.trim() !== "" ? rec.target.trim() : await resolveAgendaTarget(agendaId);
		const detail = typeof rec.detail === "string" && rec.detail.trim() !== "" ? rec.detail.trim() : kind;
		options.notifier.enqueue({
			event: kind,
			severity,
			groupKey: kind,
			dedupeKey: `${kind}:${target}`,
			target,
			title: `[tally] ${kind}: ${target}`,
			detail,
		});
	};

	const scanEventsOnce = async (): Promise<void> => {
		const entries = await readdir(agendasDir, { withFileTypes: true }).catch(() => null);
		if (entries === null) {
			cursors.clear();
			remainders.clear();
			rootKeyCache.clear();
			return;
		}
		const seenIds = new Set<string>();
		for (const entry of entries) {
			if (closed) return;
			if (!entry.isDirectory()) continue;
			const agendaId = entry.name;
			seenIds.add(agendaId);
			const filePath = join(agendasDir, agendaId, "events.jsonl");
			const st = await stat(filePath).catch(() => null);
			if (st === null || !st.isFile()) continue;
			let offset = cursors.get(agendaId) ?? 0;
			if (st.size < offset) {
				offset = 0;
				remainders.delete(agendaId);
			}
			if (st.size === offset) {
				cursors.set(agendaId, offset);
				continue;
			}
			const chunk = await readAppendedRange(filePath, offset, st.size).catch(() => null);
			if (chunk === null) continue;
			cursors.set(agendaId, offset + chunk.bytesRead);
			if (chunk.text === "") continue;
			const combined = `${remainders.get(agendaId) ?? ""}${chunk.text}`;
			const parts = combined.split("\n");
			const tail = parts.pop() ?? "";
			if (tail !== "") {
				remainders.set(agendaId, tail);
			} else {
				remainders.delete(agendaId);
			}
			for (const rawLine of parts) {
				const trimmed = rawLine.trim();
				if (trimmed === "") continue;
				await handleEventLine(agendaId, trimmed);
			}
		}
		for (const agendaId of [...cursors.keys()]) {
			if (!seenIds.has(agendaId)) {
				cursors.delete(agendaId);
				remainders.delete(agendaId);
				rootKeyCache.delete(agendaId);
			}
		}
	};

	const triggerEventScan = (): void => {
		if (closed) return;
		if (scanInFlight !== null) {
			rescanPending = true;
			return;
		}
		const run = (async (): Promise<void> => {
			for (;;) {
				rescanPending = false;
				await scanEventsOnce();
				if (closed || !rescanPending) break;
			}
		})();
		scanInFlight = run;
		void run.finally(() => {
			if (scanInFlight === run) scanInFlight = null;
		});
	};

	const scheduleEventScan = (): void => {
		if (closed || scanDebounceTimer !== null) return;
		scanDebounceTimer = setTimeout(() => {
			scanDebounceTimer = null;
			triggerEventScan();
		}, EVENT_SCAN_DEBOUNCE_MS);
	};

	await initCursors();
	await mkdir(agendasDir, { recursive: true, mode: 0o700 }).catch(() => {});
	if (!closed) {
		try {
			const watcher = watch(agendasDir, { recursive: process.platform === "darwin" }, () => {
				scheduleEventScan();
			});
			watcher.on("error", () => {});
			watchers.push(watcher);
		} catch {}
	}

	const pollTimer = setInterval(() => {
		triggerEventScan();
	}, options.eventPollIntervalMs);

	const hasRadarTargets =
		options.notifications.radarIntervalSeconds !== null &&
		(options.notifications.radarOwners.length > 0 || options.notifications.radarRepos.length > 0);

	if (hasRadarTargets && options.notifications.radarIntervalSeconds !== null) {
		const runRadarSweep = (): void => {
			if (closed || radarInFlight !== null) return;
			const run = (async (): Promise<void> => {
				try {
					const report = await options.radarScanner({
						owners: options.notifications.radarOwners,
						repos: options.notifications.radarRepos,
						staleMinutes: options.notifications.radarStaleMinutes,
						conductorDir: options.dataDir,
					});
					if (closed) return;
					for (const anomaly of report.anomalies) {
						enqueueRadarAnomaly(options.notifier, anomaly);
					}
				} catch (error) {
					options.log({
						at: new Date().toISOString(),
						source: "radar",
						outcome: "error",
						detail: error instanceof Error ? error.message : String(error),
					});
				}
			})();
			radarInFlight = run;
			void run.finally(() => {
				if (radarInFlight === run) radarInFlight = null;
			});
		};
		runRadarSweep();
		radarTimer = setInterval(runRadarSweep, options.notifications.radarIntervalSeconds * 1000);
	}

	return {
		close: async () => {
			closed = true;
			clearInterval(pollTimer);
			if (radarTimer !== null) {
				clearInterval(radarTimer);
				radarTimer = null;
			}
			if (scanDebounceTimer !== null) {
				clearTimeout(scanDebounceTimer);
				scanDebounceTimer = null;
			}
			for (const watcher of watchers.splice(0)) {
				try {
					watcher.close();
				} catch {}
			}
			if (scanInFlight !== null) {
				await scanInFlight.catch(() => {});
			}
			if (radarInFlight !== null) {
				await radarInFlight.catch(() => {});
			}
		},
	};
}

export async function serveLauncher(options: LinkServerOptions): Promise<LinkServer> {
	const port = options.port ?? LAUNCHER_PORT;
	const bootCodeRev = options.codeRev !== undefined ? options.codeRev : currentConductorCodeRev();
	const launch = options.launch ?? createDaemonLauncher(options.dataDir, options.configPath);
	const log = options.log ?? ((entry) => process.stdout.write(`${JSON.stringify(entry)}\n`));
	const resolvedDataDir = resolve(options.dataDir);
	const activeNotifications =
		options.notifications?.enabled === true && options.notifications.webhookUrl !== null ? options.notifications : null;
	const notifier =
		activeNotifications !== null
			? createWebhookNotifier({
					config: activeNotifications,
					fetch: options.notifierFetch,
					env: options.env,
					onLog: log,
				})
			: null;
	const alertMonitor =
		activeNotifications !== null && notifier !== null
			? await startAlertMonitor({
					dataDir: options.dataDir,
					notifications: activeNotifications,
					notifier,
					radarScanner: options.radarScanner ?? scanInFlightRadar,
					log,
					eventPollIntervalMs: options.eventPollIntervalMs ?? DEFAULT_EVENT_POLL_INTERVAL_MS,
				})
			: null;
	const poolLog =
		notifier === null
			? log
			: (entry: Readonly<Record<string, unknown>>): void => {
					log(entry);
					enqueuePoolAlert(notifier, entry);
				};
	const poolScheduler =
		options.pool?.enabled === false
			? null
			: startPoolScheduler({
					dataDir: options.dataDir,
					configPath: options.configPath,
					spawn: options.pool?.spawn ?? spawnDetachedConductor,
					pause:
						options.pool?.pause ??
						((ref) => haltAgenda({ dataDir: options.dataDir, ref, mode: "pause", force: false, graceMs: 5_000, releaseLocks: true })),
					isIssueClosed: options.pool?.isIssueClosed,
					fallbackIntervalMs: options.pool?.fallbackIntervalMs,
					pidWatchIntervalMs: options.pool?.pidWatchIntervalMs,
					debounceMs: options.pool?.debounceMs,
					rootClosedCheckIntervalMs: options.pool?.rootClosedCheckIntervalMs,
					externalAfterCheckIntervalMs: options.pool?.externalAfterCheckIntervalMs,
					...(options.pool?.environments !== undefined ? { environments: options.pool.environments } : {}),
					log: poolLog,
				});

	const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
		const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
		if (url.pathname === "/pool/tick" && request.method === "POST") {
			if (header(request, "x-tally-cli") !== "1") {
				sendJson(response, 400, { ok: false, error: "x-tally-cli header required" });
				return;
			}
			const body = await readJsonBody(request);
			if (body === null) {
				sendJson(response, 400, { ok: false, error: "invalid JSON body" });
				return;
			}
			if (typeof body.dataDir === "string" && resolve(body.dataDir) !== resolvedDataDir) {
				sendJson(response, 409, { ok: false, error: "dataDir_mismatch" });
				return;
			}
			if (poolScheduler === null) {
				sendJson(response, 503, { ok: false, error: "pool_disabled" });
				return;
			}
			const result = await poolScheduler.trigger({ forceRootClosedCheck: true });
			if (result === null) {
				sendJson(response, 500, { ok: false, error: "pool_reconcile_failed" });
				return;
			}
			sendJson(response, 200, { ok: true, result });
			return;
		}
		if (url.pathname === "/pool/status" && request.method === "GET") {
			if (header(request, "x-tally-cli") !== "1") {
				sendJson(response, 400, { ok: false, error: "x-tally-cli header required" });
				return;
			}
			const reqDataDir = url.searchParams.get("dataDir");
			if (reqDataDir !== null && resolve(reqDataDir) !== resolvedDataDir) {
				sendJson(response, 409, { ok: false, error: "dataDir_mismatch" });
				return;
			}
			const loaded = await loadPoolState(options.dataDir);
			if (!loaded.ok) {
				sendJson(response, 500, { ok: false, error: loaded.error });
				return;
			}
			sendJson(response, 200, { ok: true, state: loaded.value, codeRev: bootCodeRev });
			return;
		}
		const nav = { mode: header(request, "sec-fetch-mode"), user: header(request, "sec-fetch-user") };
		let status = 200;
		let title = "started";
		let body = "";
		let outcome = "started";
		let reference: string | null = null;

		if (request.method !== "GET") {
			status = 400;
			title = "rejected";
			outcome = "rejected";
			body = "<p>GET required.</p>";
		} else if (!isUserNavigation(nav)) {
			status = 400;
			title = "rejected";
			outcome = "rejected";
			body = "<p>Direct user navigation required.</p>";
		} else {
			const target = resolveTarget(url.pathname);
			if (!target.ok) {
				status = 400;
				title = "rejected";
				outcome = "rejected";
				body = `<p>${escapeHtml(target.error.reason)}</p>`;
			} else {
				reference = target.value.reference;
				const launched = await launch(target.value);
				outcome = launched.kind;
				if (launched.kind === "started") {
					title = "started";
					body = `<p>Started standalone tally-conductor daemon for <code>${escapeHtml(reference)}</code> (PID ${launched.pid}).</p><p>Log: <code>${escapeHtml(launched.logPath)}</code></p>`;
					poolScheduler?.notifyChange();
				} else if (launched.kind === "existing") {
					title = "existing";
					body = `<p>Daemon for <code>${escapeHtml(reference)}</code> is already running (PID ${launched.pid}).</p><p>Log: <code>${escapeHtml(launched.logPath)}</code></p>`;
					poolScheduler?.notifyChange();
				} else if (launched.kind === "paused") {
					title = "paused";
					body = `<p>Agenda <code>${escapeHtml(reference)}</code> is paused. Run <code>tally-conductor resume ${escapeHtml(reference)}</code> to resume.</p>`;
				} else {
					status = 502;
					title = "failed";
					body = `<p>Failed to start daemon:</p><pre>${escapeHtml(launched.error)}</pre>`;
				}
			}
		}

		log({ at: new Date().toISOString(), source: "link", url: request.url ?? null, reference, outcome });
		response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
		response.end(
			`<!doctype html><html><head><meta charset="utf-8"><title>tally-conductor: ${escapeHtml(title)}</title></head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`,
		);
	};

	const server = createServer((req, res) => {
		handle(req, res).catch((error) => {
			const msg = error instanceof Error ? error.message : String(error);
			log({ at: new Date().toISOString(), source: "link", outcome: "error", detail: msg });
			if (!res.headersSent) {
				res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
				res.end(msg);
			}
		});
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(port, "127.0.0.1", () => {
		server.off("error", listening.reject);
		listening.resolve();
	});
	await listening.promise;
	const boundPort = (server.address() as AddressInfo).port;
	log({ at: new Date().toISOString(), source: "link", outcome: "listening", port: boundPort });
	return {
		port: boundPort,
		triggerPool: (opts) => (poolScheduler === null ? Promise.resolve(null) : poolScheduler.trigger(opts)),
		notifyIssueClosed: (issue) => {
			poolScheduler?.notifyIssueClosed(issue);
		},
		close: async () => {
			await poolScheduler?.close();
			await alertMonitor?.close();
			await notifier?.close();
			const closed = Promise.withResolvers<void>();
			server.closeAllConnections();
			server.close((error) => (error ? closed.reject(error) : closed.resolve()));
			return closed.promise;
		},
	};
}
