import { afterAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CheckResult, ItemAssessment, PrSnapshot, TallyGraph, TallyNodeSpec } from "../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY } from "../src/domain/dsl.ts";
import type { ActiveSeat } from "../src/domain/types.ts";
import { LAUNCHER_ORIGIN, resolveTarget } from "../src/launcher/link.ts";
import { serveLauncher } from "../src/launcher/server.ts";
import { decideIssuesEvent } from "../src/launcher/trigger.ts";
import { serveWebhook } from "../src/launcher/webhook.ts";
import type { SeatHost, SeatLaunchRequest, SeatOutcome } from "../src/ports/seat-host.ts";
import type { TallyContractPort } from "../src/ports/tally-contract.ts";
import { runAgendaDaemon } from "../src/runtime/daemon.ts";
import { agendaIdForRef, loadAgendaState, readAgendaEvents } from "../src/runtime/store.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "tally-conductor-daemon-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const repo = { owner: "acme", name: "app" };
const P1 = "1".repeat(40);
const H1 = "a".repeat(40);

const makePr = (num: number): PrSnapshot => ({
	ref: { repo, number: num },
	key: `acme/app#${num}`,
	url: `https://github.com/acme/app/pull/${num}`,
	state: "OPEN",
	isDraft: false,
	headRefName: `tally-pr-${num}`,
	headRefOid: H1,
	headTreeOid: "c".repeat(40),
	baseRefName: "main",
	mergeable: "MERGEABLE",
	checks: [{ name: "test", state: "success" }],
	nonEvChecksState: "success",
	pendingChecks: [],
	failedChecks: [],
	hasTestCheck: true,
	fingerprint: { head: H1, treeOid: "c".repeat(40), patchId: P1, patchIdU0: P1, base: "main", issueRev: "rev1" },
	lintErrors: [],
});

const dummyCheck = (complete: boolean): CheckResult => ({
	issue: {
		ref: { repo, number: 7 },
		nodeId: "I",
		title: "t",
		state: "OPEN",
		stateReason: null,
		body: "",
		createdAt: "2026-11-01T00:00:00Z",
		bodyRev: "2026-11-01T00:00:00Z",
		url: "u",
		parent: null,
		subIssues: [],
		comments: [],
	},
	modeKind: "pr",
	testState: "absent",
	declaredFaces: ["cli"],
	expectedOutcomeCount: 1,
	skippedOutcomes: [],
	recordsLoaded: 1,
	outcomes: [],
	unseenFaces: [],
	complete,
	reasons: complete ? [] : ["stale"],
	warnings: [],
	nextActions: [],
	patch: P1,
	heads: [],
	base: "b".repeat(40),
});

describe("standalone agenda daemon & launcher", () => {
	test("runs standalone issue from implementation -> evidence replay -> publish -> review -> land -> completed", async () => {
		const dataDir = join(tempRoot, "daemon-data");
		const node: TallyNodeSpec = {
			ref: { repo, number: 7 },
			key: "acme/app#7",
			title: "Fix bug",
			state: "OPEN",
			kind: "standard",
			parent: null,
			codeRepo: repo,
			targetBase: "main",
			dependsOn: [],
			composed: [],
			faces: ["cli"],
			hasExternalFace: false,
			bodyRev: "rev1",
			url: "https://github.com/acme/app/issues/7",
		};
		const graph: TallyGraph = {
			root: node.ref,
			rootKey: node.key,
			rootTitle: node.title,
			rootState: "OPEN",
			isTree: false,
			bufferBranch: null,
			repos: [repo],
			nodes: [node],
			integrationNode: null,
			lintErrors: [],
		};

		let phase: "open" | "pr_stale_ev" | "pr_ready_review" | "pr_passed" | "closed" = "open";
		const launchedRoles: string[] = [];

		const contract: TallyContractPort = {
			loadGraph: async () => graph,
			async assessItem(): Promise<ItemAssessment> {
				switch (phase) {
					case "open":
						return { kind: "needs_implementation", pr: null, reason: "no PR yet" };
					case "pr_stale_ev":
						return { kind: "evidence_replayable", pr: makePr(12), runnableCount: 1, manualCount: 0, check: dummyCheck(false) };
					case "pr_ready_review":
						return {
							kind: "needs_review",
							pr: makePr(12),
							review: { kind: "missing", reason: "no review" },
							mode: "full",
						};
					case "pr_passed":
						return { kind: "ready_to_land", pr: makePr(12) };
					case "closed":
						return { kind: "closed" };
				}
			},
			assessIntegration: async () => ({ kind: "closed" }),
			assessTreeClosure: async () => ({ kind: "closed" }),
			async replayEvidence() {
				phase = "pr_ready_review";
				return {
					targetRef: "acme/app#12",
					issueRef: "acme/app#7",
					replayed: [{ sourceRecordId: "r1", ok: true, exitCode: 0, command: "bun test" }],
					manual: [],
					unpushed: [],
					check: dummyCheck(true),
				};
			},
			async publishEvidence() {
				return { kind: "published", ok: true, url: "https://gh/pack", reasons: [] };
			},
			async postVerdict() {
				phase = "pr_passed";
				return { header: "Gate 结论 ...", url: "https://gh/review", patchId: P1, patchIdU0: P1 };
			},
			async landPr() {
				phase = "closed";
				return { kind: "merged", head: H1, rebased: false, patchId: P1 };
			},
			landTree: async () => ({ kind: "merged", landedPrs: [] }),
			recordRunEvidence: async () => 0,
			recordAttachEvidence: async () => 0,
		};

		const seatHost: SeatHost = {
			async launch(req: SeatLaunchRequest, onDone: (seat: ActiveSeat, outcome: SeatOutcome) => void) {
				launchedRoles.push(req.role);
				const seat: ActiveSeat = {
					seatId: `fake-${launchedRoles.length}`,
					targetKey: req.targetKey,
					role: req.role,
					harness: req.harness,
					worktree: tempRoot,
					sessionId: `sess-${launchedRoles.length}`,
					revision: req.revision,
					startedAt: Date.now(),
				};
				queueMicrotask(async () => {
					if (req.role === "deliver") {
						phase = "pr_stale_ev";
						onDone(seat, {
							kind: "handed_off",
							handoff: { kind: "submit", prRef: { repo, number: 12 }, summary: "opened PR" },
							sessionId: seat.sessionId,
						});
					} else if (req.role === "review") {
						await req.onVerdict({ verdict: { kind: "pass" }, body: "LGTM", design: null });
						onDone(seat, {
							kind: "handed_off",
							handoff: { kind: "verdict", verdict: { kind: "pass" }, body: "LGTM", design: null },
							sessionId: seat.sessionId,
						});
					}
				});
				return { ok: true, value: seat };
			},
			activeSeats: () => [],
			cancelAll: async () => {},
			dispose: async () => {},
		};

		const res = await runAgendaDaemon({
			rootRef: node.ref,
			dataDir,
			policy: { ...DEFAULT_POLICY, recomputeIntervalSeconds: 1 },
			contract,
			seatHost,
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.exitCode).toBe(0);
		expect(res.value.state.status).toBe("completed");
		expect(launchedRoles).toEqual(["deliver", "review"]);

		const saved = await loadAgendaState(dataDir, agendaIdForRef(node.ref));
		expect(saved?.status).toBe("completed");
		const events = await readAgendaEvents(dataDir, agendaIdForRef(node.ref));
		expect(events.map((e) => e.kind)).toContain("evidence_replay_done");
		expect(events.map((e) => e.kind)).toContain("land_pr_done");
		expect(events.map((e) => e.kind)).toContain("daemon_completed");
	});

	test("launcher resolves daemon and legacy tern links, serves HTTP link, and validates webhook HMAC", async () => {
		const spec = encodeURIComponent(JSON.stringify({ cwd: tempRoot, frontend: { kind: "tern" } }));
		const resolved = await resolveTarget({ pathname: "/acme/app/issues/7", search: `?spec=${spec}` });
		expect(resolved.ok).toBe(true);

		const started: string[] = [];
		const linkServer = await serveLauncher({
			port: 0,
			dataDir: tempRoot,
			log: () => {},
			launch: async (target) => {
				started.push(target.reference);
				return { kind: "started", pid: 4242, logPath: "/tmp/daemon.log" };
			},
		});
		try {
			const rejected = await fetch(`http://127.0.0.1:${linkServer.port}/acme/app/issues/7?spec=${spec}`);
			expect(rejected.status).toBe(400);

			const ok = await fetch(`http://127.0.0.1:${linkServer.port}/acme/app/issues/7?spec=${spec}`, {
				headers: { "sec-fetch-mode": "navigate", "sec-fetch-user": "?1" },
			});
			expect(ok.status).toBe(200);
			expect(await ok.text()).toContain("PID 4242");
			expect(started).toEqual(["acme/app#7"]);
		} finally {
			await linkServer.close();
		}

		const linkUrl = `${LAUNCHER_ORIGIN}/acme/app/issues/7?spec=${spec}`;
		const decision = await decideIssuesEvent(
			{
				action: "opened",
				issue: { number: 7, state: "open", body: `Start here: ${linkUrl}`, author_association: "OWNER", labels: [] },
				repository: { name: "app", owner: { login: "acme" } },
			},
			{ mode: "link", labels: [], associations: ["OWNER"], workspaces: [] },
		);
		expect(decision.kind).toBe("launch");

		const secret = "test-webhook-secret";
		const webhookLaunched: string[] = [];
		const webhook = await serveWebhook({
			host: "127.0.0.1",
			port: 0,
			log: () => {},
			launch: async (target) => {
				webhookLaunched.push(target.reference);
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
			settings: async () => ({ ok: true, value: { mode: "link", labels: [], associations: ["OWNER"], workspaces: [] } }),
		});
		try {
			const body = JSON.stringify({
				action: "opened",
				issue: { number: 7, state: "open", body: `Start: ${linkUrl}`, author_association: "OWNER", labels: [] },
				repository: { name: "app", owner: { login: "acme" } },
			});
			const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
			const bad = await fetch(`http://127.0.0.1:${webhook.port}/github/webhook`, {
				method: "POST",
				headers: { "x-github-event": "issues", "x-hub-signature-256": "sha256=deadbeef" },
				body,
			});
			expect(bad.status).toBe(401);

			const good = await fetch(`http://127.0.0.1:${webhook.port}/github/webhook`, {
				method: "POST",
				headers: { "x-github-event": "issues", "x-hub-signature-256": sig },
				body,
			});
			expect(good.status).toBe(202);
			await Bun.sleep(50);
			expect(webhookLaunched).toEqual(["acme/app#7"]);
		} finally {
			await webhook.close();
		}
	});
});
