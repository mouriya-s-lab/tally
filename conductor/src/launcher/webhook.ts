import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type Ref, refKey } from "../../../skills/gh-contract/src/contract/index.ts";
import type { Result } from "../domain/types.ts";
import { type AppRegistration, WEBHOOK_PATH } from "./github-app.ts";
import type { DaemonLauncher } from "./server.ts";
import { decideIssuesEvent, type TriggerSettings } from "./trigger.ts";

export type WebhookOptions = {
	readonly host: string;
	readonly port: number;
	readonly launch: DaemonLauncher;
	readonly onIssueClosed?: (issue: Ref) => void | Promise<void>;
	readonly registration: () => Promise<Result<AppRegistration, string>>;
	readonly settings: () => Promise<Result<TriggerSettings, string>>;
	readonly log: (entry: Readonly<Record<string, unknown>>) => void;
};

export type WebhookListener = {
	readonly host: string;
	readonly port: number;
	close(): Promise<void>;
};

const MAX_BODY = 5 * 1024 * 1024;

export function validSignature(secret: string, body: Uint8Array, signatureHeader: string | undefined): boolean {
	if (!signatureHeader?.startsWith("sha256=")) return false;
	const expected = createHmac("sha256", secret).update(body).digest();
	const given = Buffer.from(signatureHeader.slice("sha256=".length), "hex");
	return given.length === expected.length && timingSafeEqual(given, expected);
}

async function readBody(request: IncomingMessage): Promise<Buffer | null> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		const buf = chunk as Buffer;
		size += buf.length;
		if (size > MAX_BODY) return null;
		chunks.push(buf);
	}
	return Buffer.concat(chunks);
}

function header(request: IncomingMessage, name: string): string | undefined {
	const val = request.headers[name];
	return Array.isArray(val) ? val[0] : val;
}

export async function serveWebhook(options: WebhookOptions): Promise<WebhookListener> {
	const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
		const delivery = header(request, "x-github-delivery") ?? null;
		const event = header(request, "x-github-event") ?? null;
		const answer = (status: number, outcome: string, detail: string | null): void => {
			options.log({ at: new Date().toISOString(), source: "webhook", delivery, event, outcome, detail });
			response.writeHead(status, { "content-type": "application/json" });
			response.end(JSON.stringify({ outcome, detail }));
		};
		const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
		if (request.method !== "POST" || path !== WEBHOOK_PATH) {
			answer(404, "notFound", `${request.method} ${path}`);
			return;
		}
		const body = await readBody(request);
		if (body === null) {
			answer(413, "rejected", "payload too large");
			return;
		}
		const reg = await options.registration();
		if (!reg.ok) {
			answer(500, "unavailable", reg.error);
			return;
		}
		if (reg.value.kind === "absent") {
			answer(503, "unavailable", "no GitHub App credentials registered");
			return;
		}
		if (!validSignature(reg.value.app.webhookSecret, body, header(request, "x-hub-signature-256"))) {
			answer(401, "rejected", "invalid signature");
			return;
		}
		if (event === "ping") {
			answer(200, "pong", null);
			return;
		}
		if (event !== "issues") {
			answer(202, "ignored", `event ${event} ignored`);
			return;
		}
		let payload: unknown;
		try {
			payload = JSON.parse(body.toString("utf8"));
		} catch {
			answer(400, "rejected", "invalid JSON");
			return;
		}
		const settings = await options.settings();
		if (!settings.ok) {
			answer(500, "unavailable", settings.error);
			return;
		}
		const decision = decideIssuesEvent(payload, settings.value);
		if (decision.kind === "ignored") {
			answer(202, "ignored", decision.reason);
			return;
		}
		if (decision.kind === "issue_closed") {
			answer(202, "issue_closed", refKey(decision.issue));
			await options.onIssueClosed?.(decision.issue);
			return;
		}
		answer(202, "launching", decision.target.reference);
		const launched = await options.launch(decision.target);
		options.log({
			at: new Date().toISOString(),
			source: "webhook",
			delivery,
			reference: decision.target.reference,
			outcome: launched.kind,
			detail: launched.kind === "failed" ? launched.error : launched.kind === "paused" ? "agenda is paused" : `pid=${launched.pid}`,
		});
	};

	const server = createServer((req, res) => {
		handle(req, res).catch((error) => {
			const msg = error instanceof Error ? error.message : String(error);
			options.log({ at: new Date().toISOString(), source: "webhook", outcome: "error", detail: msg });
			if (!res.headersSent) {
				res.writeHead(500, { "content-type": "application/json" });
				res.end(JSON.stringify({ outcome: "error", detail: msg }));
			}
		});
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(options.port, options.host, () => {
		server.off("error", listening.reject);
		listening.resolve();
	});
	await listening.promise;
	const port = (server.address() as AddressInfo).port;
	options.log({ at: new Date().toISOString(), source: "webhook", outcome: "listening", host: options.host, port });
	return {
		host: options.host,
		port,
		close: () => {
			const closed = Promise.withResolvers<void>();
			server.closeAllConnections();
			server.close((error) => (error ? closed.reject(error) : closed.resolve()));
			return closed.promise;
		},
	};
}
