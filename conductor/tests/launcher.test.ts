import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { initPendingAgenda, pauseAgenda } from "../src/domain/machine.ts";
import { LAUNCHER_ORIGIN, resolveTarget } from "../src/launcher/link.ts";
import { createDaemonLauncher, serveLauncher } from "../src/launcher/server.ts";
import { serveWebhook } from "../src/launcher/webhook.ts";
import { saveAgendaState } from "../src/runtime/store.ts";
import { repo } from "./fixtures.ts";

const tempRoot = mkdtempSync("/tmp/tally-conductor-launcher-");
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

describe("launcher", () => {
	test("a link names an issue by its path alone and rejects anything else", () => {
		expect(resolveTarget("/acme/app/issues/7")).toEqual({ ok: true, value: { issue: { repo, number: 7 }, reference: "acme/app#7" } });
		expect(resolveTarget("/acme/app/pull/7").ok).toBe(false);
		expect(resolveTarget("/acme/app/issues/7/comments").ok).toBe(false);
	});

	test("the link server starts the daemon only for a user navigation", async () => {
		const started: string[] = [];
		const server = await serveLauncher({
			port: 0,
			dataDir: tempRoot,
			log: () => {},
			launch: async (target) => {
				started.push(target.reference);
				return { kind: "started", pid: 4242, logPath: "/tmp/daemon.log" };
			},
		});
		try {
			expect((await fetch(`http://127.0.0.1:${server.port}/acme/app/issues/7`)).status).toBe(400);
			const ok = await fetch(`http://127.0.0.1:${server.port}/acme/app/issues/7`, {
				headers: { "sec-fetch-mode": "navigate", "sec-fetch-user": "?1" },
			});
			expect(ok.status).toBe(200);
			expect(await ok.text()).toContain("PID 4242");
			expect(started).toEqual(["acme/app#7"]);
		} finally {
			await server.close();
		}
	});

	test("the webhook starts the daemon only for a correctly signed issues event", async () => {
		const secret = "test-webhook-secret";
		const launched: string[] = [];
		const webhook = await serveWebhook({
			host: "127.0.0.1",
			port: 0,
			log: () => {},
			launch: async (target) => {
				launched.push(target.reference);
				return { kind: "started", pid: 5555, logPath: "/tmp/w.log" };
			},
			registration: async () => ({
				ok: true,
				value: {
					kind: "present",
					path: "/tmp/app.json",
					app: {
						id: 1,
						slug: "s",
						name: "n",
						owner: "o",
						htmlUrl: "u",
						webhookSecret: secret,
						pem: "p",
						clientId: "c",
						clientSecret: "cs",
					},
				},
			}),
			settings: async () => ({ ok: true, value: { mode: "link", labels: [], associations: ["OWNER"] } }),
		});
		try {
			const body = JSON.stringify({
				action: "opened",
				issue: { number: 7, state: "open", body: `Start: ${LAUNCHER_ORIGIN}/acme/app/issues/7`, author_association: "OWNER", labels: [] },
				repository: { name: "app", owner: { login: "acme" } },
			});
			const post = (signature: string) =>
				fetch(`http://127.0.0.1:${webhook.port}/github/webhook`, {
					method: "POST",
					headers: { "x-github-event": "issues", "x-hub-signature-256": signature },
					body,
				});
			expect((await post("sha256=deadbeef")).status).toBe(401);
			expect((await post(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`)).status).toBe(202);
			await Bun.sleep(50);
			expect(launched).toEqual(["acme/app#7"]);
		} finally {
			await webhook.close();
		}
	});

	test("webhook launcher does not wake a paused agenda", async () => {
		const dataDir = `${tempRoot}/paused-webhook`;
		await saveAgendaState(dataDir, pauseAgenda(initPendingAgenda("acme__app__9", "acme/app#9", 10), 20));
		const launch = createDaemonLauncher(dataDir, undefined, { respectPaused: true });
		expect(await launch({ issue: { repo, number: 9 }, reference: "acme/app#9" })).toEqual({ kind: "paused" });
	});
});
