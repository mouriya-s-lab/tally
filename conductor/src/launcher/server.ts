import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { spawnDetachedConductor } from "../runtime/cli.ts";
import { agendaIdForRef, loadAgendaState } from "../runtime/store.ts";
import { isUserNavigation, LAUNCHER_PORT, type LaunchTarget, resolveTarget } from "./link.ts";

export type DaemonLauncher = (
	target: LaunchTarget,
) => Promise<
	| { readonly kind: "started"; readonly pid: number; readonly logPath: string }
	| { readonly kind: "existing"; readonly pid: number; readonly logPath: string }
	| { readonly kind: "paused" }
	| { readonly kind: "failed"; readonly error: string }
>;

export type LinkServerOptions = {
	readonly port?: number;
	readonly dataDir: string;
	readonly configPath?: string;
	readonly launch?: DaemonLauncher;
	readonly log?: (entry: Readonly<Record<string, unknown>>) => void;
};

export type LinkServer = {
	readonly port: number;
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

export async function serveLauncher(options: LinkServerOptions): Promise<LinkServer> {
	const port = options.port ?? LAUNCHER_PORT;
	const launch = options.launch ?? createDaemonLauncher(options.dataDir, options.configPath);
	const log = options.log ?? ((entry) => process.stdout.write(`${JSON.stringify(entry)}\n`));

	const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
		const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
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
				} else if (launched.kind === "existing") {
					title = "existing";
					body = `<p>Daemon for <code>${escapeHtml(reference)}</code> is already running (PID ${launched.pid}).</p><p>Log: <code>${escapeHtml(launched.logPath)}</code></p>`;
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
		close: () => {
			const closed = Promise.withResolvers<void>();
			server.closeAllConnections();
			server.close((error) => (error ? closed.reject(error) : closed.resolve()));
			return closed.promise;
		},
	};
}
