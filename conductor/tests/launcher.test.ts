import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { initPendingAgenda, parkAgendaForExternalDeps, pauseAgenda } from "../src/domain/machine.ts";
import { buildLauncherStatusReport, fetchLauncherCodeRev } from "../src/launcher/cli.ts";
import { LAUNCHER_ORIGIN, resolveTarget } from "../src/launcher/link.ts";
import { createDaemonLauncher, serveLauncher } from "../src/launcher/server.ts";
import { decideIssuesEvent } from "../src/launcher/trigger.ts";
import { serveWebhook } from "../src/launcher/webhook.ts";
import { enqueuePoolEntry, setPoolMaxParallel } from "../src/runtime/pool.ts";
import { acquireAgendaLock, agendaIdForRef, currentConductorCodeRev, loadAgendaState, saveAgendaState } from "../src/runtime/store.ts";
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

	test("issues.closed webhook notifies pool scheduler and wakes waiting_external_deps entry without polling GitHub", async () => {
		const dataDir = `${tempRoot}/webhook-issue-closed`;
		const secret = "closed-webhook-secret";
		const checked: string[] = [];
		const spawned: string[] = [];
		const depRef = { repo: { owner: "ext", name: "dep" }, number: 42 };
		const rootRef = { repo, number: 15 };
		const rootId = agendaIdForRef(rootRef);

		await setPoolMaxParallel({ dataDir, maxParallel: 2 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#15", after: ["ext/dep#42"] });
		await saveAgendaState(
			dataDir,
			parkAgendaForExternalDeps(initPendingAgenda(rootId, "acme/app#15", 10), ["ext/dep#42"], "waiting on dep", 20),
		);

		const decision = decideIssuesEvent(
			{
				action: "closed",
				issue: { number: 42, state: "closed", body: "", author_association: "NONE", labels: [] },
				repository: { name: "dep", owner: { login: "ext" } },
			},
			{ mode: "link", labels: [], associations: ["OWNER"] },
		);
		expect(decision).toEqual({ kind: "issue_closed", issue: depRef });

		const locks: { release(): Promise<void> }[] = [];
		const linkServer = await serveLauncher({
			port: 0,
			dataDir,
			log: () => {},
			pool: {
				isIssueClosed: async (r) => {
					checked.push(`${r.repo.owner}/${r.repo.name}#${r.number}`);
					return false;
				},
				spawn: async (opts) => {
					const lock = await acquireAgendaLock(dataDir, rootId, opts.reference);
					if (lock.ok) locks.push(lock.value);
					spawned.push(opts.reference);
					return { kind: "started", pid: process.pid, logPath: "/tmp/w.log" };
				},
				pause: async () => {},
				fallbackIntervalMs: 60_000,
				pidWatchIntervalMs: 50,
				debounceMs: 10,
			},
		});
		const webhook = await serveWebhook({
			host: "127.0.0.1",
			port: 0,
			log: () => {},
			launch: async () => ({ kind: "started", pid: 1, logPath: "/tmp/x.log" }),
			onIssueClosed: (issue) => linkServer.notifyIssueClosed(issue),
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
			await linkServer.triggerPool();
			expect(spawned).toEqual([]);
			checked.length = 0;

			const payload = JSON.stringify({
				action: "closed",
				issue: { number: 42, state: "closed", body: "", author_association: "COLLABORATOR", labels: [] },
				repository: { name: "dep", owner: { login: "ext" } },
			});
			const sig = `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
			const res = await fetch(`http://127.0.0.1:${webhook.port}/github/webhook`, {
				method: "POST",
				headers: { "x-github-event": "issues", "x-hub-signature-256": sig },
				body: payload,
			});
			expect(res.status).toBe(202);
			expect(await res.json()).toEqual({ outcome: "issue_closed", detail: "ext/dep#42" });

			const deadline = Date.now() + 3_000;
			while (Date.now() < deadline && spawned.length === 0) {
				await Bun.sleep(25);
			}
			expect(spawned).toEqual(["acme/app#15"]);
			expect(checked).toEqual([]);

			const stateAfter = await loadAgendaState(dataDir, rootId);
			expect(stateAfter.ok && stateAfter.value?.status).toBe("running");
			expect(stateAfter.ok && stateAfter.value?.waitingOn).toEqual([]);
		} finally {
			await webhook.close();
			await linkServer.close();
			for (const l of locks) await l.release().catch(() => {});
		}
	});

	test("/pool/status exposes startup codeRev and launcher status reports codeDrift with install advice", async () => {
		const dataDir = `${tempRoot}/code-rev-drift`;
		const staleRev = "aaaaaaa111111122222223333333444444455555";
		const diskRev = currentConductorCodeRev() ?? "bbbbbbb111111122222223333333444444455555";
		const server = await serveLauncher({
			port: 0,
			dataDir,
			log: () => {},
			codeRev: staleRev,
			pool: { enabled: false },
		});
		try {
			const liveRev = await fetchLauncherCodeRev(server.port);
			expect(liveRev).toBe(staleRev);

			const drifted = buildLauncherStatusReport(
				{ plist: "/tmp/p.plist", installed: true, loaded: true, responding: true },
				liveRev,
				diskRev,
			);
			expect(drifted.daemonCodeRev).toBe(staleRev);
			expect(drifted.currentCodeRev).toBe(diskRev);
			expect(drifted.codeDrift).toBe(true);
			expect(drifted.advice).toContain("bun src/launcher/cli.ts install");

			const aligned = buildLauncherStatusReport(
				{ plist: "/tmp/p.plist", installed: true, loaded: true, responding: true },
				diskRev,
				diskRev,
			);
			expect(aligned.codeDrift).toBe(false);
			expect(aligned.advice).toBeUndefined();
		} finally {
			await server.close();
		}
	});
});
