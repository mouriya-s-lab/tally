import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { RadarOptions, RadarReport } from "../../skills/gh-contract/src/contract/index.ts";
import { initPendingAgenda } from "../src/domain/machine.ts";
import { serveLauncher } from "../src/launcher/server.ts";
import { createWebhookNotifier, type WebhookAlertPayload } from "../src/ports/notifier.ts";
import {
	DEFAULT_NOTIFICATIONS_CONFIG,
	loadConductorConfig,
	loadWorkspaceConductorConfig,
	type NotificationsConfig,
} from "../src/runtime/config.ts";
import { enqueuePoolEntry, setPoolMaxParallel } from "../src/runtime/pool.ts";
import { appendAgendaEvent, saveAgendaState } from "../src/runtime/store.ts";

const tempRoot = mkdtempSync("/tmp/tally-conductor-notifier-");
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

type CapturedWebhook = {
	readonly method: string;
	readonly url: string;
	readonly headers: Readonly<Record<string, string | undefined>>;
	readonly rawBody: string;
	readonly payload: WebhookAlertPayload;
};

type WebhookReceiver = {
	readonly url: string;
	readonly requests: CapturedWebhook[];
	close(): Promise<void>;
};

async function startWebhookReceiver(statusCode = 200, responseBody = "ok"): Promise<WebhookReceiver> {
	const requests: CapturedWebhook[] = [];
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		});
		req.on("end", () => {
			const rawBody = Buffer.concat(chunks).toString("utf8");
			const headers: Record<string, string | undefined> = {};
			for (const [k, v] of Object.entries(req.headers)) {
				headers[k] = Array.isArray(v) ? v[0] : v;
			}
			let payload: WebhookAlertPayload;
			try {
				payload = JSON.parse(rawBody) as WebhookAlertPayload;
			} catch {
				payload = {
					event: "",
					severity: "warning",
					title: "",
					text: rawBody,
					count: 0,
					targets: [],
					at: "",
				};
			}
			requests.push({
				method: req.method ?? "",
				url: req.url ?? "",
				headers,
				rawBody,
				payload,
			});
			res.writeHead(statusCode, { "content-type": "text/plain; charset=utf-8" });
			res.end(responseBody);
		});
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(0, "127.0.0.1", () => {
		server.off("error", listening.reject);
		listening.resolve();
	});
	await listening.promise;
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/webhook`,
		requests,
		close: async () => {
			const closed = Promise.withResolvers<void>();
			server.closeAllConnections();
			server.close((error) => (error ? closed.reject(error) : closed.resolve()));
			return closed.promise;
		},
	};
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(25);
	}
}

describe("notifications config", () => {
	test("loadConductorConfig parses host-level notifications with defaults, validates fields, and workspace config rejects notifications", async () => {
		const dir = join(tempRoot, "cfg");
		mkdirSync(dir, { recursive: true });

		const emptyCfg = join(dir, "empty.yml");
		writeFileSync(emptyCfg, "dataDir: /tmp/tally-empty\n", "utf8");
		const emptyLoaded = await loadConductorConfig(emptyCfg);
		expect(emptyLoaded.ok).toBe(true);
		if (emptyLoaded.ok) {
			expect(emptyLoaded.value.notifications).toEqual(DEFAULT_NOTIFICATIONS_CONFIG);
		}

		const fullCfg = join(dir, "full.yml");
		writeFileSync(
			fullCfg,
			[
				"notifications:",
				"  webhookUrl: https://alerts.example.com/hook",
				"  secretEnv: TALLY_WEBHOOK_SECRET",
				"  headers:",
				"    X-Team: platform",
				"  coalesceWindowSeconds: 10",
				"  cooldownSeconds: 600",
				"  radarIntervalSeconds: 300",
				"  radarOwners:",
				"    - acme",
				"  radarRepos:",
				"    - acme/app",
				"  radarStaleMinutes: 45",
				"",
			].join("\n"),
			"utf8",
		);
		const fullLoaded = await loadConductorConfig(fullCfg);
		expect(fullLoaded.ok).toBe(true);
		if (fullLoaded.ok) {
			expect(fullLoaded.value.notifications).toEqual({
				enabled: true,
				webhookUrl: "https://alerts.example.com/hook",
				secretEnv: "TALLY_WEBHOOK_SECRET",
				headers: { "X-Team": "platform" },
				coalesceWindowSeconds: 10,
				cooldownSeconds: 600,
				radarIntervalSeconds: 300,
				radarOwners: ["acme"],
				radarRepos: ["acme/app"],
				radarStaleMinutes: 45,
			});
		}

		const invalidCases: readonly (readonly [string, string])[] = [
			["enabled-no-url.yml", "notifications:\n  enabled: true\n"],
			["bad-url.yml", "notifications:\n  webhookUrl: ftp://alerts.example.com/hook\n"],
			["bad-secret-env.yml", "notifications:\n  webhookUrl: http://127.0.0.1:9999/h\n  secretEnv: 123-BAD\n"],
			["neg-coalesce.yml", "notifications:\n  webhookUrl: http://127.0.0.1:9999/h\n  coalesceWindowSeconds: -1\n"],
			["neg-cooldown.yml", "notifications:\n  webhookUrl: http://127.0.0.1:9999/h\n  cooldownSeconds: -5\n"],
			["zero-radar-interval.yml", "notifications:\n  webhookUrl: http://127.0.0.1:9999/h\n  radarIntervalSeconds: 0\n"],
			["bad-radar-repo.yml", "notifications:\n  webhookUrl: http://127.0.0.1:9999/h\n  radarRepos:\n    - bad-repo\n"],
			["zero-stale.yml", "notifications:\n  webhookUrl: http://127.0.0.1:9999/h\n  radarStaleMinutes: 0\n"],
		];
		for (const [name, yaml] of invalidCases) {
			const path = join(dir, name);
			writeFileSync(path, yaml, "utf8");
			const res = await loadConductorConfig(path);
			expect(res.ok).toBe(false);
		}

		const wsDir = join(dir, "ws");
		mkdirSync(join(wsDir, ".tally"), { recursive: true });
		writeFileSync(
			join(wsDir, ".tally", "conductor.yml"),
			"notifications:\n  enabled: true\n  webhookUrl: http://127.0.0.1:9999/hook\n",
			"utf8",
		);
		const wsRes = await loadWorkspaceConductorConfig(wsDir);
		expect(wsRes.ok).toBe(false);
		if (!wsRes.ok) {
			expect(wsRes.error).toContain('host-level key "notifications" is not allowed in workspace config');
		}
	});
});

describe("webhook notifier", () => {
	test("delivers HMAC-SHA256 V2 signed JSON POST to local loopback receiver and omits signature when secret env is unset", async () => {
		const receiver = await startWebhookReceiver();
		try {
			const secret = "super-secret-signing-key";
			const fixedNow = 1_700_000_123_456;
			const logs: Readonly<Record<string, unknown>>[] = [];
			const config: NotificationsConfig = {
				...DEFAULT_NOTIFICATIONS_CONFIG,
				enabled: true,
				webhookUrl: receiver.url,
				secretEnv: "TALLY_ALERT_SECRET",
				headers: { "X-Custom-Source": "tally-test" },
				coalesceWindowSeconds: 0,
				cooldownSeconds: 60,
			};
			const signedNotifier = createWebhookNotifier({
				config,
				env: { TALLY_ALERT_SECRET: secret },
				now: () => fixedNow,
				onLog: (entry) => logs.push(entry),
			});
			signedNotifier.enqueue({
				event: "daemon_blocked",
				severity: "critical",
				groupKey: "daemon_blocked",
				dedupeKey: "daemon_blocked:acme/app#1",
				target: "acme/app#1",
				title: "[tally] daemon_blocked: acme/app#1",
				detail: "agenda acme/app#1 blocked with no runnable work",
			});
			await signedNotifier.close();

			expect(receiver.requests).toHaveLength(1);
			const req = receiver.requests[0]!;
			expect(req.method).toBe("POST");
			expect(req.headers["content-type"]).toContain("application/json");
			expect(req.headers["x-custom-source"]).toBe("tally-test");
			expect(typeof req.headers["x-request-id"]).toBe("string");
			expect((req.headers["x-request-id"] ?? "").length).toBeGreaterThan(10);

			const expectedTs = String(Math.floor(fixedNow / 1000));
			expect(req.headers["x-webhook-timestamp"]).toBe(expectedTs);
			const expectedSig = createHmac("sha256", secret).update(`${expectedTs}.${req.rawBody}`).digest("hex");
			expect(req.headers["x-webhook-signature-v2"]).toBe(expectedSig);

			expect(req.payload).toEqual({
				event: "daemon_blocked",
				severity: "critical",
				title: "[tally] daemon_blocked: acme/app#1",
				text: "acme/app#1: agenda acme/app#1 blocked with no runnable work",
				count: 1,
				targets: ["acme/app#1"],
				at: new Date(fixedNow).toISOString(),
			});
			expect(logs.some((l) => l.source === "notifier" && l.outcome === "delivered" && l.status === 200)).toBe(true);

			const unsignedNotifier = createWebhookNotifier({
				config,
				env: {},
				now: () => fixedNow,
			});
			unsignedNotifier.enqueue({
				event: "wait_stalled",
				severity: "warning",
				groupKey: "wait_stalled",
				dedupeKey: "wait_stalled:acme/app#2",
				target: "acme/app#2",
				title: "[tally] wait_stalled: acme/app#2",
				detail: "waiting_ci stalled for 1200s",
			});
			await unsignedNotifier.close();

			expect(receiver.requests).toHaveLength(2);
			const unsignedReq = receiver.requests[1]!;
			expect(unsignedReq.headers["x-webhook-timestamp"]).toBeUndefined();
			expect(unsignedReq.headers["x-webhook-signature-v2"]).toBeUndefined();
			expect(typeof unsignedReq.headers["x-request-id"]).toBe("string");
		} finally {
			await receiver.close();
		}
	});

	test("coalesces 5 concurrent daemon_blocked signals into 1 delivery and suppresses duplicates within cooldown", async () => {
		const receiver = await startWebhookReceiver();
		try {
			let clock = 1_700_000_000_000;
			const notifier = createWebhookNotifier({
				config: {
					...DEFAULT_NOTIFICATIONS_CONFIG,
					enabled: true,
					webhookUrl: receiver.url,
					coalesceWindowSeconds: 0.08,
					cooldownSeconds: 1800,
				},
				now: () => clock,
			});

			for (let i = 1; i <= 5; i += 1) {
				notifier.enqueue({
					event: "daemon_blocked",
					severity: "critical",
					groupKey: "daemon_blocked",
					dedupeKey: `daemon_blocked:acme/app#${i}`,
					target: `acme/app#${i}`,
					title: `[tally] daemon_blocked: acme/app#${i}`,
					detail: `upstream outage on acme/app#${i}`,
				});
			}
			notifier.enqueue({
				event: "daemon_blocked",
				severity: "critical",
				groupKey: "daemon_blocked",
				dedupeKey: "daemon_blocked:acme/app#1",
				target: "acme/app#1",
				title: "[tally] daemon_blocked: acme/app#1",
				detail: "duplicate within cooldown",
			});

			await waitFor(() => receiver.requests.length >= 1, 2_000);
			await Bun.sleep(120);
			expect(receiver.requests).toHaveLength(1);
			const batch = receiver.requests[0]!.payload;
			expect(batch.event).toBe("daemon_blocked");
			expect(batch.severity).toBe("critical");
			expect(batch.count).toBe(5);
			expect(batch.targets).toEqual(["acme/app#1", "acme/app#2", "acme/app#3", "acme/app#4", "acme/app#5"]);
			expect(batch.text).toContain("5 daemon_blocked alerts");
			expect(batch.text).toContain("acme/app#5");

			clock += 300_000;
			notifier.enqueue({
				event: "daemon_blocked",
				severity: "critical",
				groupKey: "daemon_blocked",
				dedupeKey: "daemon_blocked:acme/app#1",
				target: "acme/app#1",
				title: "[tally] daemon_blocked: acme/app#1",
				detail: "still within 1800s cooldown",
			});
			await notifier.flush();
			expect(receiver.requests).toHaveLength(1);

			clock += 1_800_001;
			notifier.enqueue({
				event: "daemon_blocked",
				severity: "critical",
				groupKey: "daemon_blocked",
				dedupeKey: "daemon_blocked:acme/app#1",
				target: "acme/app#1",
				title: "[tally] daemon_blocked: acme/app#1",
				detail: "cooldown expired",
			});
			await notifier.flush();
			expect(receiver.requests).toHaveLength(2);
			expect(receiver.requests[1]!.payload.targets).toEqual(["acme/app#1"]);

			await notifier.close();
		} finally {
			await receiver.close();
		}
	});

	test("logs HTTP errors and network failures without throwing", async () => {
		const failingReceiver = await startWebhookReceiver(503, "downstream unavailable");
		const logs: Readonly<Record<string, unknown>>[] = [];
		try {
			const notifier = createWebhookNotifier({
				config: {
					...DEFAULT_NOTIFICATIONS_CONFIG,
					enabled: true,
					webhookUrl: failingReceiver.url,
					coalesceWindowSeconds: 0,
					cooldownSeconds: 0,
				},
				onLog: (entry) => logs.push(entry),
			});
			notifier.enqueue({
				event: "daemon_blocked",
				severity: "critical",
				groupKey: "daemon_blocked",
				dedupeKey: "daemon_blocked:acme/app#99",
				target: "acme/app#99",
				title: "[tally] daemon_blocked: acme/app#99",
				detail: "blocked",
			});
			await notifier.close();
			expect(logs.some((l) => l.source === "notifier" && l.outcome === "error" && l.status === 503)).toBe(true);
		} finally {
			await failingReceiver.close();
		}

		const netLogs: Readonly<Record<string, unknown>>[] = [];
		const deadNotifier = createWebhookNotifier({
			config: {
				...DEFAULT_NOTIFICATIONS_CONFIG,
				enabled: true,
				webhookUrl: failingReceiver.url,
				coalesceWindowSeconds: 0,
				cooldownSeconds: 0,
			},
			onLog: (entry) => netLogs.push(entry),
			requestTimeoutMs: 1_000,
		});
		deadNotifier.enqueue({
			event: "daemon_blocked",
			severity: "critical",
			groupKey: "daemon_blocked",
			dedupeKey: "daemon_blocked:acme/app#100",
			target: "acme/app#100",
			title: "[tally] daemon_blocked: acme/app#100",
			detail: "blocked",
		});
		await deadNotifier.close();
		expect(netLogs.some((l) => l.source === "notifier" && l.outcome === "error")).toBe(true);
	});
});

describe("serveLauncher resident alert monitor", () => {
	test("does not replay historical events.jsonl on startup, alerts newly appended events and pool dependency_cycle actions", async () => {
		const receiver = await startWebhookReceiver();
		const dataDir = join(tempRoot, "launcher-alerts");
		const secret = "launcher-hmac-secret";

		await saveAgendaState(dataDir, initPendingAgenda("acme__app__1", "acme/app#1", 10));
		await appendAgendaEvent(dataDir, "acme__app__1", {
			kind: "daemon_blocked",
			detail: "HISTORICAL pre-startup failure that must never be replayed",
		});
		await appendAgendaEvent(dataDir, "acme__app__1", {
			kind: "acceptance_circuit_broken",
			target: "acme/app#1",
			detail: "HISTORICAL circuit break that must never be replayed",
		});

		await setPoolMaxParallel({ dataDir, maxParallel: 2 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#10", after: ["acme/app#11"] });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#11", after: ["acme/app#10"] });

		const server = await serveLauncher({
			port: 0,
			dataDir,
			log: () => {},
			eventPollIntervalMs: 50,
			env: { TALLY_TEST_SECRET: secret },
			notifications: {
				...DEFAULT_NOTIFICATIONS_CONFIG,
				enabled: true,
				webhookUrl: receiver.url,
				secretEnv: "TALLY_TEST_SECRET",
				coalesceWindowSeconds: 0.06,
				cooldownSeconds: 600,
			},
			pool: {
				isIssueClosed: async () => false,
				spawn: async () => ({ kind: "started", pid: process.pid, logPath: "/tmp/p.log" }),
				pause: async () => {},
				fallbackIntervalMs: 60_000,
				pidWatchIntervalMs: 60_000,
				debounceMs: 10,
			},
		});

		try {
			await server.triggerPool();

			await Bun.sleep(150);
			const preAppendText = receiver.requests.map((r) => r.rawBody).join("\n");
			expect(preAppendText).not.toContain("HISTORICAL");

			await appendAgendaEvent(dataDir, "acme__app__1", {
				kind: "daemon_blocked",
				detail: "LIVE block after launcher boot",
			});
			await appendAgendaEvent(dataDir, "acme__app__2", {
				kind: "wait_stalled",
				target: "acme/app#2",
				detail: "LIVE wait stall on waiting_ci",
			});
			await appendAgendaEvent(dataDir, "acme__app__2", {
				kind: "resource_hold_warning",
				target: "acme/app#2",
				detail: "LIVE resource hold exceeded threshold",
			});
			await appendAgendaEvent(dataDir, "acme__app__3", {
				kind: "acceptance_circuit_broken",
				target: "acme/app#3",
				detail: "LIVE acceptance circuit broken",
			});
			await appendAgendaEvent(dataDir, "acme__app__4", {
				kind: "seat_unpublished",
				target: "acme/app#4",
				detail: "LIVE work kept in a folder",
			});
			await appendAgendaEvent(dataDir, "acme__app__3", {
				kind: "daemon_completed",
				target: "acme/app#3",
				detail: "completed normally",
			});

			const expectedEvents = new Set([
				"dependency_cycle",
				"daemon_blocked",
				"wait_stalled",
				"resource_hold_warning",
				"acceptance_circuit_broken",
				"seat_unpublished",
			]);
			await waitFor(() => {
				const seen = new Set(receiver.requests.map((r) => r.payload.event));
				return [...expectedEvents].every((ev) => seen.has(ev));
			}, 4_000);

			const byEvent = new Map(receiver.requests.map((r) => [r.payload.event, r]));
			expect(byEvent.has("daemon_completed")).toBe(false);

			const blocked = byEvent.get("daemon_blocked");
			expect(blocked).toBeDefined();
			expect(blocked!.payload.severity).toBe("critical");
			expect(blocked!.payload.targets).toEqual(["acme/app#1"]);
			expect(blocked!.payload.text).toContain("LIVE block after launcher boot");
			expect(blocked!.payload.text).not.toContain("HISTORICAL");

			const cycle = byEvent.get("dependency_cycle");
			expect(cycle).toBeDefined();
			expect(cycle!.payload.severity).toBe("critical");
			expect(cycle!.payload.targets).toContain("acme/app#10");
			expect(cycle!.payload.targets).toContain("acme/app#11");

			expect(byEvent.get("wait_stalled")?.payload.severity).toBe("warning");
			expect(byEvent.get("resource_hold_warning")?.payload.severity).toBe("warning");
			expect(byEvent.get("acceptance_circuit_broken")?.payload.severity).toBe("critical");
			expect(byEvent.get("seat_unpublished")?.payload.severity).toBe("critical");

			for (const req of receiver.requests) {
				const ts = req.headers["x-webhook-timestamp"];
				const sig = req.headers["x-webhook-signature-v2"];
				expect(typeof ts).toBe("string");
				expect(sig).toBe(createHmac("sha256", secret).update(`${ts}.${req.rawBody}`).digest("hex"));
			}
		} finally {
			await server.close();
			await receiver.close();
		}
	});

	test("runs periodic radarScanner sweep and pushes anomalies through webhook notifier", async () => {
		const receiver = await startWebhookReceiver();
		const dataDir = join(tempRoot, "launcher-radar");
		const scanCalls: RadarOptions[] = [];

		const fakeReport: RadarReport = {
			scannedAt: "2026-12-20T16:00:00.000Z",
			repos: ["acme/app"],
			openManagedIssues: 2,
			openManagedPrs: 2,
			activeConductorRoots: [],
			claims: [],
			anomalies: [
				{
					kind: "conflicting_pr",
					repo: "acme/app",
					ref: "acme/app#42",
					url: "https://github.com/acme/app/pull/42",
					title: "Transit PR #42",
					summary: "PR has merge conflicts with main",
					ageMinutes: 90,
				},
				{
					kind: "queued_check_stalled",
					repo: "acme/app",
					ref: "acme/app#43",
					url: "https://github.com/acme/app/pull/43",
					title: "Transit PR #43",
					summary: "check ci/build queued for 75m",
					ageMinutes: 75,
				},
			],
		};

		const server = await serveLauncher({
			port: 0,
			dataDir,
			log: () => {},
			pool: { enabled: false },
			notifications: {
				...DEFAULT_NOTIFICATIONS_CONFIG,
				enabled: true,
				webhookUrl: receiver.url,
				coalesceWindowSeconds: 0,
				cooldownSeconds: 600,
				radarIntervalSeconds: 1,
				radarOwners: ["acme"],
				radarRepos: ["acme/app"],
				radarStaleMinutes: 45,
			},
			radarScanner: async (opts) => {
				scanCalls.push(opts ?? {});
				return fakeReport;
			},
		});

		try {
			await waitFor(() => receiver.requests.length >= 2, 3_000);
			expect(scanCalls.length).toBeGreaterThanOrEqual(1);
			expect(scanCalls[0]).toEqual({
				owners: ["acme"],
				repos: ["acme/app"],
				staleMinutes: 45,
				conductorDir: dataDir,
			});

			const events = new Map(receiver.requests.map((r) => [r.payload.event, r.payload]));
			expect(events.get("radar:conflicting_pr")).toMatchObject({
				event: "radar:conflicting_pr",
				severity: "critical",
				count: 1,
				targets: ["acme/app#42"],
			});
			expect(events.get("radar:conflicting_pr")?.text).toContain("https://github.com/acme/app/pull/42");
			expect(events.get("radar:queued_check_stalled")).toMatchObject({
				event: "radar:queued_check_stalled",
				severity: "warning",
				count: 1,
				targets: ["acme/app#43"],
			});
		} finally {
			await server.close();
			await receiver.close();
		}
	});

	test("performs zero webhook requests or radar scans when notifications are disabled", async () => {
		const receiver = await startWebhookReceiver();
		const dataDir = join(tempRoot, "launcher-disabled");
		let fetchCalls = 0;
		let radarCalls = 0;

		await setPoolMaxParallel({ dataDir, maxParallel: 2 });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#20", after: ["acme/app#21"] });
		await enqueuePoolEntry({ dataDir, reference: "acme/app#21", after: ["acme/app#20"] });

		const server = await serveLauncher({
			port: 0,
			dataDir,
			log: () => {},
			eventPollIntervalMs: 30,
			notifications: {
				...DEFAULT_NOTIFICATIONS_CONFIG,
				enabled: false,
				webhookUrl: receiver.url,
				radarIntervalSeconds: 1,
				radarRepos: ["acme/app"],
			},
			notifierFetch: (async (...args: Parameters<typeof fetch>) => {
				fetchCalls += 1;
				return fetch(...args);
			}) as typeof fetch,
			radarScanner: async () => {
				radarCalls += 1;
				return {
					scannedAt: new Date().toISOString(),
					repos: [],
					openManagedIssues: 0,
					openManagedPrs: 0,
					activeConductorRoots: [],
					claims: [],
					anomalies: [],
				};
			},
			pool: {
				isIssueClosed: async () => false,
				spawn: async () => ({ kind: "started", pid: process.pid, logPath: "/tmp/d.log" }),
				pause: async () => {},
				fallbackIntervalMs: 60_000,
				pidWatchIntervalMs: 60_000,
				debounceMs: 10,
			},
		});

		try {
			await server.triggerPool();
			await appendAgendaEvent(dataDir, "acme__app__20", {
				kind: "daemon_blocked",
				detail: "blocked while notifications disabled",
			});
			await Bun.sleep(150);
			expect(fetchCalls).toBe(0);
			expect(radarCalls).toBe(0);
			expect(receiver.requests).toHaveLength(0);
		} finally {
			await server.close();
			await receiver.close();
		}
	});
});
