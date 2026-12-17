import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import type { Ref } from "../../../skills/gh-contract/src/contract/index.ts";
import { haltAgenda, spawnDetachedConductor } from "../runtime/cli.ts";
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
};

export type LinkServerOptions = {
	readonly port?: number;
	readonly dataDir: string;
	readonly configPath?: string;
	readonly launch?: DaemonLauncher;
	readonly log?: (entry: Readonly<Record<string, unknown>>) => void;
	readonly pool?: LinkServerPoolOptions;
	readonly codeRev?: string | null;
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

export async function serveLauncher(options: LinkServerOptions): Promise<LinkServer> {
	const port = options.port ?? LAUNCHER_PORT;
	const bootCodeRev = options.codeRev !== undefined ? options.codeRev : currentConductorCodeRev();
	const launch = options.launch ?? createDaemonLauncher(options.dataDir, options.configPath);
	const log = options.log ?? ((entry) => process.stdout.write(`${JSON.stringify(entry)}\n`));
	const resolvedDataDir = resolve(options.dataDir);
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
					log,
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
			const closed = Promise.withResolvers<void>();
			server.closeAllConnections();
			server.close((error) => (error ? closed.reject(error) : closed.resolve()));
			return closed.promise;
		},
	};
}
