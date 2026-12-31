import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoKey } from "../../skills/gh-contract/src/contract/index.ts";
import { DEFAULT_POLICY } from "../src/domain/dsl.ts";
import { initPendingAgenda } from "../src/domain/machine.ts";
import { type ActiveSeat, type AgendaState, type ConductorPolicy, EMPTY_LAUNCH } from "../src/domain/types.ts";
import type { SeatHost, SeatLaunchRequest, SeatOutcome } from "../src/ports/seat-host.ts";
import { haltAgenda } from "../src/runtime/cli.ts";
import { runAgendaDaemon } from "../src/runtime/daemon.ts";
import {
	type AgendaHistoryRecord,
	computeDurationsFromEvents,
	extractAgendaTokens,
	formatConductorStatsText,
	historyFilePath,
	loadAgendaHistory,
	parseSinceOption,
	recordAgendaHistory,
	summarizeConductorHistory,
} from "../src/runtime/history.ts";
import { enqueuePoolEntry } from "../src/runtime/pool.ts";
import { type AgendaEvent, agendaDir, agendaIdForRef, saveAgendaState, sessionAgendaDir, worktreeAgendaDir } from "../src/runtime/store.ts";
import { answersNotices, contract, node, prSnap, ref, saveArranged, standaloneGraph } from "./fixtures.ts";

setDefaultTimeout(60_000);

const root = realpathSync(mkdtempSync("/tmp/tally-conductor-history-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const CLI_PATH = join(import.meta.dir, "../src/runtime/cli.ts");
const fastPolicy: ConductorPolicy = { ...DEFAULT_POLICY, recomputeIntervalSeconds: 0.05, ciPollSeconds: 1, landTimeoutSeconds: 5 };

function writeTempConfig(dir: string, dataDir: string): string {
	mkdirSync(dir, { recursive: true });
	const cfgPath = join(dir, "conductor.yml");
	writeFileSync(cfgPath, `dataDir: ${JSON.stringify(dataDir)}\n`);
	return cfgPath;
}

function runCli(args: readonly string[]): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } {
	const proc = Bun.spawnSync([process.execPath, CLI_PATH, ...args], {
		stdout: "pipe",
		stderr: "pipe",
		env: process.env,
	});
	return {
		exitCode: proc.exitCode,
		stdout: proc.stdout.toString(),
		stderr: proc.stderr.toString(),
	};
}

function makeFakeSeatHost(
	dataDir: string,
	onLaunch: (req: SeatLaunchRequest, seatId: string, sessionDir: string) => SeatOutcome,
): SeatHost {
	let seq = 0;
	return {
		async launch(req, onDone) {
			seq += 1;
			const seatId = `seat-test-${seq}`;
			const sessionDir = sessionAgendaDir(dataDir, req.agendaId);
			mkdirSync(sessionDir, { recursive: true });
			const outcome = onLaunch(req, seatId, sessionDir);
			const seat: ActiveSeat = {
				seatId,
				targetKey: req.targetKey,
				role: req.role,
				harness: req.harness,
				repo: repoKey(req.worktreeSpec.repo),
				folder: worktreeAgendaDir(dataDir, req.agendaId),
				worktree: join(worktreeAgendaDir(dataDir, req.agendaId), seatId),
				sessionId: outcome.sessionId,
				pid: null,
				revision: req.revision,
				startedAt: Date.now(),
			};
			setTimeout(() => onDone(seat, outcome), 250);
			return { ok: true, value: seat };
		},
		async reclaim() {
			return { unpublished: [], failures: [] };
		},
		async discardAgenda() {
			return { unpublished: [], failures: [] };
		},
		async cancelAll() {},
		async dispose() {},
	};
}

function makeSampleRecord(over: Partial<AgendaHistoryRecord> = {}): AgendaHistoryRecord {
	const createdAt = over.createdAt ?? 1_700_000_000_000;
	const finishedAt = over.finishedAt ?? createdAt + 60_000;
	return {
		version: 1,
		recordedAt: new Date(finishedAt).toISOString(),
		agendaId: "acme__app__10",
		rootKey: "acme/app#10",
		repos: ["acme/app"],
		outcome: "completed",
		reason: null,
		createdAt,
		finishedAt,
		wallClockMs: finishedAt - createdAt,
		itemCount: 1,
		cycles: {
			review: 1,
			ciFix: 0,
			conflictFix: 0,
			acceptance: 1,
			evidenceReview: 0,
			dynamicFindings: 0,
			upstreamIssuesFiled: 0,
		},
		durationsMs: {
			seatActiveMs: 25_000,
			resourceWaitMs: 5_000,
			externalWaitMs: 0,
			queueAndCiWaitMs: 10_000,
		},
		tokens: {
			seatRuns: 2,
			turns: 5,
			inputTokens: 1_000,
			outputTokens: 400,
			cacheReadTokens: 200,
			cacheWriteTokens: 100,
			totalTokens: 1_700,
			costUsd: 0.125,
			byRole: {
				deliver: { seatRuns: 1, turns: 3, totalTokens: 1_200, costUsd: 0.09 },
				review: { seatRuns: 1, turns: 2, totalTokens: 500, costUsd: 0.035 },
			},
		},
		...over,
	};
}

describe("conductor history ledger & stats", () => {
	test("completed daemon archives AgendaHistoryRecord v1 with session tokens before purgeAgenda deletes agenda directories", async () => {
		const dir = join(root, "completed-archive");
		const dataDir = join(dir, "data");
		const issueRef = ref(11);
		const agendaId = agendaIdForRef(issueRef);
		const spec = node(11);
		const g = standaloneGraph(spec);
		let itemStage: "need_deliver" | "need_review" | "done" = "need_deliver";
		let transitStage: "waiting_ci" | "done" = "waiting_ci";
		let nowMs = 1_735_000_000_000;
		const tickNow = (): number => {
			nowMs += 2_000;
			return nowMs;
		};

		const seatHost = makeFakeSeatHost(dataDir, (req, _seatId, sessionDir) => {
			if (req.role === "deliver") {
				const sid = "sess-deliver-11";
				writeFileSync(
					join(sessionDir, `2026-12-20T00-00-00Z_${sid}.jsonl`),
					`${[
						JSON.stringify({ type: "session", version: 3, id: sid, timestamp: "2026-12-20T00:00:00Z", cwd: "/tmp" }),
						JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "Deliver Seat" }] } }),
						JSON.stringify({
							type: "message",
							message: {
								role: "assistant",
								usage: { input: 1200, output: 300, cacheRead: 500, cacheWrite: 100, totalTokens: 2100, cost: { total: 0.042 } },
							},
						}),
						JSON.stringify({
							type: "message",
							message: {
								role: "assistant",
								usage: { input: 800, output: 200, cacheRead: 400, cacheWrite: 0, totalTokens: 1400, cost: { total: 0.028 } },
							},
						}),
					].join("\n")}\n`,
				);
				itemStage = "need_review";
				return { kind: "handed_off", handoff: { kind: "submit", prRef: ref(101), summary: "done" }, sessionId: sid };
			}
			const sid = "sess-review-11";
			const nested = join(sessionDir, "nested");
			mkdirSync(nested, { recursive: true });
			writeFileSync(
				join(nested, `${sid}.jsonl`),
				`${[
					JSON.stringify({ type: "session", version: 3, id: sid, timestamp: "2026-12-20T00:01:00Z", cwd: "/tmp" }),
					JSON.stringify({
						role: "assistant",
						usage: { input: 600, output: 150, cacheRead: 250, cacheWrite: 50, totalTokens: 1050, cost: { total: 0.015 } },
					}),
				].join("\n")}\n`,
			);
			itemStage = "done";
			return {
				kind: "handed_off",
				handoff: { kind: "verdict", verdict: { kind: "pass" }, body: "ok", design: null },
				sessionId: sid,
			};
		});

		const port = contract({
			loadGraph: async () => (transitStage === "done" ? { ...g, rootState: "CLOSED", nodes: [{ ...spec, state: "CLOSED" }] } : g),
			assessItem: async () => {
				if (itemStage === "need_deliver") return { kind: "needs_implementation", pr: null, reason: "no PR" };
				if (itemStage === "need_review") {
					return { kind: "needs_review", pr: prSnap(101), review: { kind: "missing", reason: "no review" }, mode: "full" };
				}
				return { kind: "merged_to_transit", prNumber: 101, mergeCommit: "c".repeat(40), mergedAt: "2026-12-20T00:02:00Z" };
			},
			assessTransit: async () => {
				if (transitStage === "waiting_ci") {
					transitStage = "done";
					return { kind: "waiting_ci", reasons: ["acme/app#201 test：pending"], prs: [ref(201)] };
				}
				return { kind: "closed" };
			},
		});

		await saveArranged(dataDir, g);
		const res = await runAgendaDaemon({
			rootRef: issueRef,
			dataDir,
			policy: fastPolicy,
			contract: port,
			seatHost: { ...seatHost, discardAgenda: async () => ({ unpublished: [], failures: ["App Server of seat 1 left running"] }) },
			now: tickNow,
		});
		expect(res.ok).toBe(true);
		if (!res.ok) return;
		expect(res.value.exitCode).toBe(0);
		expect(res.value.state.status).toBe("completed");
		expect(existsSync(agendaDir(dataDir, agendaId))).toBe(false);
		expect(existsSync(worktreeAgendaDir(dataDir, agendaId))).toBe(false);
		expect(existsSync(sessionAgendaDir(dataDir, agendaId))).toBe(false);

		const history = await loadAgendaHistory(dataDir);
		expect(history).toHaveLength(1);
		const rec = history[0]!;
		expect(rec.version).toBe(1);
		expect(rec.agendaId).toBe(agendaId);
		expect(rec.rootKey).toBe("acme/app#11");
		expect(rec.repos).toEqual(["acme/app"]);
		expect(rec.outcome).toBe("completed");
		expect(rec.reason).toBeNull();
		expect(rec.itemCount).toBe(1);
		expect(rec.wallClockMs).toBeGreaterThanOrEqual(0);
		expect(rec.durationsMs.seatActiveMs).toBeGreaterThan(0);
		expect(rec.durationsMs.queueAndCiWaitMs).toBeGreaterThan(0);
		expect(rec.tokens.seatRuns).toBe(2);
		expect(rec.tokens.turns).toBe(3);
		expect(rec.tokens.inputTokens).toBe(2600);
		expect(rec.tokens.outputTokens).toBe(650);
		expect(rec.tokens.cacheReadTokens).toBe(1150);
		expect(rec.tokens.cacheWriteTokens).toBe(150);
		expect(rec.tokens.totalTokens).toBe(4550);
		expect(rec.tokens.costUsd).toBe(0.085);
		expect(rec.tokens.byRole.deliver).toEqual({ seatRuns: 1, turns: 2, totalTokens: 3500, costUsd: 0.07 });
		expect(rec.tokens.byRole.review).toEqual({ seatRuns: 1, turns: 1, totalTokens: 1050, costUsd: 0.015 });
		expect(rec.stopFailures).toEqual(["App Server of seat 1 left running"]);
		expect(formatConductorStatsText(summarizeConductorHistory(history))).toContain("  acme/app#11: App Server of seat 1 left running\n");
	});

	test("a stopped agenda archives while paused and waiting_external_deps do not", async () => {
		const dir = join(root, "terminal-outcomes");
		const dataDir = join(dir, "data");

		await enqueuePoolEntry({ dataDir, reference: "acme/app#999" });
		const extRef = ref(23);
		const extSpec = node(23, { dependsOn: [ref(999)] });
		const extGraph = standaloneGraph(extSpec);
		const extRes = await runAgendaDaemon({
			rootRef: extRef,
			dataDir,
			policy: fastPolicy,
			contract: contract({
				loadGraph: async () => extGraph,
				issueState: async () => "OPEN",
			}),
			seatHost: answersNotices(makeFakeSeatHost(dataDir, () => ({ kind: "aborted", reason: "unused", sessionId: null }))),
		});
		expect(extRes.ok).toBe(true);
		if (extRes.ok) expect(extRes.value.state.status).toBe("waiting_external_deps");

		const pausedRef = ref(24);
		const pausedId = agendaIdForRef(pausedRef);
		await saveAgendaState(dataDir, initPendingAgenda(pausedId, "acme/app#24", 1_735_000_000_000, EMPTY_LAUNCH));
		const pausedOutcome = await haltAgenda({
			dataDir,
			ref: pausedRef,
			mode: "pause",
			force: false,
			graceMs: 100,
			releaseLocks: false,
		});
		expect(pausedOutcome.kind).toBe("paused");

		const stoppedRef = ref(25);
		const stoppedId = agendaIdForRef(stoppedRef);
		await saveAgendaState(dataDir, initPendingAgenda(stoppedId, "acme/app#25", 1_735_000_000_000, EMPTY_LAUNCH));
		const stoppedOutcome = await haltAgenda({
			dataDir,
			ref: stoppedRef,
			mode: "stop",
			force: false,
			graceMs: 100,
			releaseLocks: false,
		});
		expect(stoppedOutcome.kind).toBe("stopped");

		const history = await loadAgendaHistory(dataDir);
		expect(history.map((r) => ({ rootKey: r.rootKey, outcome: r.outcome }))).toEqual([{ rootKey: "acme/app#25", outcome: "stopped" }]);
		expect(history[0]?.reason).toContain("stopped");
	});

	test("daemon SIGTERM archives stopped history while SIGUSR1 pause does not", async () => {
		const dir = join(root, "signal-outcomes");
		const dataDir = join(dir, "data");

		const pauseRef = ref(26);
		const pauseGraph = standaloneGraph(node(26));
		const pauseSeatHost: SeatHost = {
			async launch(req) {
				setTimeout(() => process.emit("SIGUSR1"), 20);
				return {
					ok: true,
					value: {
						seatId: "seat-pause",
						targetKey: req.targetKey,
						role: req.role,
						harness: req.harness,
						repo: repoKey(req.worktreeSpec.repo),
						folder: worktreeAgendaDir(dataDir, req.agendaId),
						worktree: join(worktreeAgendaDir(dataDir, req.agendaId), "seat-pause"),
						sessionId: null,
						pid: null,
						revision: req.revision,
						startedAt: Date.now(),
					},
				};
			},
			async reclaim() {
				return { unpublished: [], failures: [] };
			},
			async discardAgenda() {
				return { unpublished: [], failures: [] };
			},
			async cancelAll() {},
			async dispose() {},
		};
		const pauseRes = await runAgendaDaemon({
			rootRef: pauseRef,
			dataDir,
			policy: fastPolicy,
			contract: contract({
				loadGraph: async () => pauseGraph,
				assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "no PR" }),
			}),
			seatHost: pauseSeatHost,
		});
		expect(pauseRes.ok).toBe(true);
		if (pauseRes.ok) expect(pauseRes.value.state.status).toBe("paused");
		expect(await loadAgendaHistory(dataDir)).toHaveLength(0);

		const stopRef = ref(27);
		const stopGraph = standaloneGraph(node(27));
		const events: string[] = [];
		let discards = 0;
		const stopSeatHost: SeatHost = {
			async launch(req) {
				setTimeout(() => process.emit("SIGTERM"), 20);
				return {
					ok: true,
					value: {
						seatId: "seat-stop",
						targetKey: req.targetKey,
						role: req.role,
						harness: req.harness,
						repo: repoKey(req.worktreeSpec.repo),
						folder: worktreeAgendaDir(dataDir, req.agendaId),
						worktree: join(worktreeAgendaDir(dataDir, req.agendaId), "seat-stop"),
						sessionId: "sess-stop",
						pid: null,
						revision: req.revision,
						startedAt: Date.now(),
					},
				};
			},
			async reclaim() {
				return { unpublished: [], failures: [] };
			},
			async discardAgenda() {
				return { unpublished: [], failures: [] };
			},
			async cancelAll() {},
			async dispose() {},
		};
		await saveArranged(dataDir, stopGraph);
		const stopRes = await runAgendaDaemon({
			rootRef: stopRef,
			dataDir,
			policy: fastPolicy,
			launch: { ...EMPTY_LAUNCH, harness: { kind: "dim" } },
			contract: contract({
				loadGraph: async () => stopGraph,
				assessItem: async () => ({ kind: "needs_implementation", pr: null, reason: "no PR" }),
			}),
			seatHost: {
				...stopSeatHost,
				reclaim: async () => ({ unpublished: [], failures: ["App Server left running"] }),
				discardAgenda: async () => {
					discards += 1;
					return { unpublished: [], failures: [] };
				},
			},
			onEvent: (ev) => events.push(`${ev.kind}: ${ev.detail}`),
		});
		expect(stopRes.ok).toBe(true);
		if (stopRes.ok) {
			expect(stopRes.value.state.status).toBe("stopped");
			expect(stopRes.value.state.items["acme/app#27"]?.conversations.deliver?.sessionId).toBe("sess-stop");
		}
		expect(discards).toBe(0);
		expect(events).toContain("harness_stop_failed: App Server left running");
		const history = await loadAgendaHistory(dataDir);
		expect(history).toHaveLength(1);
		expect(history[0]?.rootKey).toBe("acme/app#27");
		expect(history[0]?.outcome).toBe("stopped");
		expect(history[0]?.reason).toBe("received stop signal");
	});

	test("recordAgendaHistory is idempotent for identical (agendaId, outcome, finishedAt) even under concurrent writes", async () => {
		const dir = join(root, "idempotent");
		const dataDir = join(dir, "data");
		const state: AgendaState = {
			...initPendingAgenda("acme__app__30", "acme/app#30", 1_735_000_000_000, EMPTY_LAUNCH),
			status: "completed",
			updatedAt: 1_735_000_050_000,
		};

		const [first, second, third] = await Promise.all([
			recordAgendaHistory({ dataDir, state, outcome: "completed", reason: null, finishedAt: 1_735_000_050_000 }),
			recordAgendaHistory({ dataDir, state, outcome: "completed", reason: null, finishedAt: 1_735_000_050_000 }),
			recordAgendaHistory({ dataDir, state, outcome: "completed", reason: null, finishedAt: 1_735_000_050_000 }),
		]);
		expect(first.agendaId).toBe("acme__app__30");
		expect(second).toEqual(first);
		expect(third).toEqual(first);

		const lines = readFileSync(historyFilePath(dataDir), "utf8")
			.split("\n")
			.filter((l) => l.trim() !== "");
		expect(lines).toHaveLength(1);

		const distinct = await recordAgendaHistory({
			dataDir,
			state,
			outcome: "completed",
			reason: null,
			finishedAt: 1_735_000_090_000,
		});
		expect(distinct.finishedAt).toBe(1_735_000_090_000);
		expect(await loadAgendaHistory(dataDir)).toHaveLength(2);
	});

	test("computeDurationsFromEvents deterministically extracts seat, resource, external, and queue/CI waits without double counting", () => {
		const t0 = 1_735_000_000_000;
		const at = (sec: number): string => new Date(t0 + sec * 1_000).toISOString();
		const events: AgendaEvent[] = [
			{ at: at(0), kind: "daemon_started", detail: "boot" },
			{ at: at(10), kind: "seat_launched", target: "acme/app#1", detail: "deliver via omp:tally", data: { seatId: "s1", role: "deliver" } },
			{ at: at(40), kind: "seat_handed_off", target: "acme/app#1", detail: "submit", data: { seatId: "s1", role: "deliver" } },
			{ at: at(50), kind: "resource_deferred", target: "transit:acme/app#1", detail: "held by other" },
			{ at: at(80), kind: "daemon_started", detail: "resumed" },
			{ at: at(85), kind: "daemon_waiting_external_deps", detail: "waiting on acme/lib#2" },
			{ at: at(145), kind: "daemon_started", detail: "resumed" },
			{
				at: at(150),
				kind: "transit_stage_changed",
				target: "transit:acme/app#1",
				detail: "waiting_items -> beginning_queue_transaction",
				data: { from: "waiting_items", to: "beginning_queue_transaction" },
			},
			{ at: at(151), kind: "begin_queue_transaction_started", target: "transit:acme/app#1", detail: "m" },
			{ at: at(155), kind: "begin_queue_transaction_done", target: "transit:acme/app#1", detail: "ok" },
			{
				at: at(156),
				kind: "transit_stage_changed",
				target: "transit:acme/app#1",
				detail: "beginning_queue_transaction -> waiting_ci",
				data: { from: "beginning_queue_transaction", to: "waiting_ci" },
			},
			{
				at: at(190),
				kind: "transit_stage_changed",
				target: "transit:acme/app#1",
				detail: "waiting_ci -> collecting_evidence",
				data: { from: "waiting_ci", to: "collecting_evidence" },
			},
			{ at: at(200), kind: "transit_queued", target: "transit:acme/app#1", detail: "acme/app#99 (label)" },
			{ at: at(225), kind: "daemon_completed", detail: "completed" },
		];

		const d = computeDurationsFromEvents(events, t0 + 230_000);
		expect(d).toEqual({
			seatActiveMs: 30_000,
			resourceWaitMs: 30_000,
			externalWaitMs: 60_000,
			queueAndCiWaitMs: 65_000,
		});
	});

	test("extractAgendaTokens maps roles via sessionId, seatId, and prompt fallback across nested .jsonl files", async () => {
		const dir = join(root, "tokens");
		const dataDir = join(dir, "data");
		const agendaId = "acme__app__40";
		const sessRoot = sessionAgendaDir(dataDir, agendaId);
		mkdirSync(join(sessRoot, "sub"), { recursive: true });

		writeFileSync(
			join(sessRoot, "2026-12-20_ci-sess.jsonl"),
			`${[
				JSON.stringify({ type: "session", id: "ci-sess" }),
				JSON.stringify({ type: "message", message: { role: "user", content: "ignored" } }),
				JSON.stringify({
					type: "message",
					message: {
						role: "assistant",
						usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 600, cost: { total: 0.01 } },
					},
				}),
			].join("\n")}\n`,
		);
		writeFileSync(
			join(sessRoot, "sub", "fallback.jsonl"),
			`${[
				JSON.stringify({ type: "message", message: { role: "user", content: "Acceptance Seat for acme/app#40" } }),
				JSON.stringify({
					role: "assistant",
					usage: { input: 300, output: 50, cacheRead: 50, cacheWrite: 0, cost: { input: 0.002, output: 0.003 } },
				}),
			].join("\n")}\n`,
		);

		const events: AgendaEvent[] = [
			{
				at: "2026-12-20T00:00:00Z",
				kind: "seat_launched",
				detail: "ci_fix via omp:tally",
				data: { seatId: "seat-1", role: "ci_fix", sessionId: "ci-sess" },
			},
			{
				at: "2026-12-20T00:02:00Z",
				kind: "seat_launched",
				detail: "conflict_fix via omp:tally",
				data: { seatId: "seat-2", role: "conflict_fix" },
			},
		];

		const tokens = await extractAgendaTokens(dataDir, agendaId, events);
		expect(tokens.seatRuns).toBe(2);
		expect(tokens.turns).toBe(2);
		expect(tokens.inputTokens).toBe(800);
		expect(tokens.outputTokens).toBe(150);
		expect(tokens.cacheReadTokens).toBe(50);
		expect(tokens.cacheWriteTokens).toBe(0);
		expect(tokens.totalTokens).toBe(1000);
		expect(tokens.costUsd).toBe(0.015);
		expect(tokens.byRole.ci_fix).toEqual({ seatRuns: 1, turns: 1, totalTokens: 600, costUsd: 0.01 });
		expect(tokens.byRole.acceptance).toEqual({ seatRuns: 1, turns: 1, totalTokens: 400, costUsd: 0.005 });
		expect(tokens.byRole.conflict_fix).toEqual({ seatRuns: 1, turns: 0, totalTokens: 0, costUsd: 0 });
	});

	test("archived tokens include agy conversations once each, alongside omp sessions", async () => {
		const dir = join(root, "agy-tokens");
		const dataDir = join(dir, "data");
		const agyHome = join(dir, "agy");
		const agendaId = "acme__app__41";
		const state = initPendingAgenda(agendaId, "acme/app#41", 1_000);
		const ompDir = sessionAgendaDir(dataDir, agendaId);
		mkdirSync(ompDir, { recursive: true });
		writeFileSync(
			join(ompDir, "2026-12-20_omp-sess.jsonl"),
			`${JSON.stringify({ type: "session", id: "omp-sess" })}\n${JSON.stringify({
				type: "message",
				message: {
					role: "assistant",
					usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 20, totalTokens: 135, cost: { total: 0.02 } },
				},
			})}\n`,
		);
		const writeAgy = (sessionId: string, lines: readonly string[]): void => {
			const logs = join(agyHome, "brain", sessionId, ".system_generated", "logs");
			mkdirSync(logs, { recursive: true });
			writeFileSync(join(logs, "transcript.jsonl"), lines.join("\n"));
		};
		const step = (step_index: number, input_tokens: number, cache_read_tokens: number, output_tokens: number): string =>
			JSON.stringify({ step_index, source: "MODEL", type: "PLANNER_RESPONSE", input_tokens, cache_read_tokens, output_tokens });
		writeAgy("agy-deliver", [
			JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "Deliver Seat" }),
			step(1, 40_000, 0, 400),
			JSON.stringify({ step_index: 2, source: "MODEL", type: "GENERIC", content: "tool output" }),
			step(3, 2_000, 40_000, 600),
			'{"step_index":4,"input_tok',
		]);
		writeAgy("agy-accept", [step(1, 1_000, 0, 100)]);
		writeAgy("not-this-tree", [step(1, 9_000_000, 0, 1)]);

		const launched = (role: string, via: string, seatId: string, sessionId: string): AgendaEvent => ({
			at: "2026-12-20T00:00:00Z",
			kind: "seat_launched",
			detail: `${role} via ${via}`,
			data: { seatId, role, sessionId },
		});
		mkdirSync(agendaDir(dataDir, agendaId), { recursive: true });
		writeFileSync(
			join(agendaDir(dataDir, agendaId), "events.jsonl"),
			`${[
				launched("deliver", "agy", "seat-1", "agy-deliver"),
				launched("review", "omp:tally", "seat-2", "omp-sess"),
				launched("deliver", "agy", "seat-3", "agy-deliver"),
				launched("acceptance", "agy", "seat-4", "agy-accept"),
				launched("env_prep", "agy", "seat-5", "agy-transcript-gone"),
			]
				.map((event) => JSON.stringify(event))
				.join("\n")}\n`,
		);

		const { tokens } = await recordAgendaHistory({ dataDir, agyHome, state, outcome: "completed", reason: null, finishedAt: 2_000 });
		expect(tokens).toEqual({
			seatRuns: 5,
			turns: 4,
			inputTokens: 43_010,
			outputTokens: 1_105,
			cacheReadTokens: 40_100,
			cacheWriteTokens: 20,
			totalTokens: 84_235,
			costUsd: 0.02,
			byRole: {
				deliver: { seatRuns: 2, turns: 2, totalTokens: 83_000, costUsd: 0 },
				review: { seatRuns: 1, turns: 1, totalTokens: 135, costUsd: 0.02 },
				env_prep: { seatRuns: 1, turns: 0, totalTokens: 0, costUsd: 0 },
				acceptance: { seatRuns: 1, turns: 1, totalTokens: 1_100, costUsd: 0 },
			},
		});
	});

	test("tally-conductor stats CLI supports --since, --repo, --config, --json, text summary, and preserves existing commands", () => {
		const dir = join(root, "cli-stats");
		const dataDir = join(dir, "data");
		mkdirSync(dataDir, { recursive: true });
		const cfgPath = writeTempConfig(dir, dataDir);
		const nowMs = Date.now();
		const dayMs = 86_400_000;

		const r1 = makeSampleRecord({
			agendaId: "acme__app__1",
			rootKey: "acme/app#1",
			repos: ["acme/app"],
			outcome: "completed",
			createdAt: nowMs - 2 * dayMs - 10_000,
			finishedAt: nowMs - 2 * dayMs,
			wallClockMs: 10_000,
			cycles: { review: 1, ciFix: 1, conflictFix: 0, acceptance: 1, evidenceReview: 0, dynamicFindings: 1, upstreamIssuesFiled: 0 },
			durationsMs: { seatActiveMs: 4_000, resourceWaitMs: 1_000, externalWaitMs: 0, queueAndCiWaitMs: 2_000 },
			tokens: {
				seatRuns: 2,
				turns: 4,
				inputTokens: 1_000,
				outputTokens: 300,
				cacheReadTokens: 200,
				cacheWriteTokens: 50,
				totalTokens: 1_550,
				costUsd: 0.1,
				byRole: {
					deliver: { seatRuns: 1, turns: 2, totalTokens: 1_000, costUsd: 0.07 },
					review: { seatRuns: 1, turns: 2, totalTokens: 550, costUsd: 0.03 },
				},
			},
		});
		const r2 = makeSampleRecord({
			agendaId: "acme__lib__2",
			rootKey: "acme/lib#2",
			repos: ["acme/app", "acme/lib"],
			outcome: "awaiting_human",
			reason: "autoLand=false",
			createdAt: nowMs - 1 * dayMs - 30_000,
			finishedAt: nowMs - 1 * dayMs,
			wallClockMs: 30_000,
			cycles: { review: 2, ciFix: 0, conflictFix: 1, acceptance: 2, evidenceReview: 1, dynamicFindings: 0, upstreamIssuesFiled: 1 },
			durationsMs: { seatActiveMs: 12_000, resourceWaitMs: 3_000, externalWaitMs: 5_000, queueAndCiWaitMs: 6_000 },
			tokens: {
				seatRuns: 3,
				turns: 6,
				inputTokens: 2_000,
				outputTokens: 600,
				cacheReadTokens: 400,
				cacheWriteTokens: 100,
				totalTokens: 3_100,
				costUsd: 0.2,
				byRole: {
					deliver: { seatRuns: 1, turns: 3, totalTokens: 1_600, costUsd: 0.1 },
					acceptance: { seatRuns: 2, turns: 3, totalTokens: 1_500, costUsd: 0.1 },
				},
			},
		});
		const r3Old = makeSampleRecord({
			agendaId: "acme__app__3",
			rootKey: "acme/app#3",
			repos: ["acme/app"],
			outcome: "blocked",
			reason: "review limit exceeded",
			createdAt: nowMs - 20 * dayMs - 50_000,
			finishedAt: nowMs - 20 * dayMs,
			wallClockMs: 50_000,
			cycles: { review: 3, ciFix: 0, conflictFix: 0, acceptance: 0, evidenceReview: 0, dynamicFindings: 0, upstreamIssuesFiled: 0 },
			durationsMs: { seatActiveMs: 20_000, resourceWaitMs: 0, externalWaitMs: 0, queueAndCiWaitMs: 0 },
			tokens: {
				seatRuns: 1,
				turns: 2,
				inputTokens: 500,
				outputTokens: 100,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				totalTokens: 600,
				costUsd: 0.05,
				byRole: {
					review: { seatRuns: 1, turns: 2, totalTokens: 600, costUsd: 0.05 },
				},
			},
		});

		writeFileSync(
			historyFilePath(dataDir),
			`${[JSON.stringify(r1), JSON.stringify(r1), JSON.stringify(r2), JSON.stringify(r3Old)].join("\n")}\n`,
		);

		const allJson = runCli(["stats", "--config", cfgPath, "--json"]);
		expect(allJson.exitCode).toBe(0);
		const parsedAll = JSON.parse(allJson.stdout) as {
			readonly ok: boolean;
			readonly total: number;
			readonly outcomes: Record<string, number>;
			readonly cycles: Record<string, number>;
			readonly durationsMs: Record<string, number>;
			readonly wallClockMs: { readonly totalMs: number; readonly medianMs: number; readonly p90Ms: number };
			readonly tokens: { readonly totalTokens: number; readonly costUsd: number; readonly byRole: Record<string, unknown> };
		};
		expect(parsedAll.ok).toBe(true);
		expect(parsedAll.total).toBe(3);
		expect(parsedAll.outcomes).toEqual({ completed: 1, blocked: 1, awaiting_human: 1, stopped: 0 });
		expect(parsedAll.cycles).toEqual({
			review: 6,
			ciFix: 1,
			conflictFix: 1,
			acceptance: 3,
			evidenceReview: 1,
			dynamicFindings: 1,
			upstreamIssuesFiled: 1,
		});
		expect(parsedAll.durationsMs).toEqual({
			seatActiveMs: 36_000,
			resourceWaitMs: 4_000,
			externalWaitMs: 5_000,
			queueAndCiWaitMs: 8_000,
		});
		expect(parsedAll.wallClockMs).toEqual({ totalMs: 90_000, medianMs: 30_000, p90Ms: 46_000 });
		expect(parsedAll.tokens.totalTokens).toBe(5_250);
		expect(parsedAll.tokens.costUsd).toBe(0.35);
		expect(parsedAll.tokens.byRole).toEqual({
			deliver: { seatRuns: 2, turns: 5, totalTokens: 2_600, costUsd: 0.17 },
			review: { seatRuns: 2, turns: 4, totalTokens: 1_150, costUsd: 0.08 },
			acceptance: { seatRuns: 2, turns: 3, totalTokens: 1_500, costUsd: 0.1 },
		});

		const since7d = runCli(["stats", "--config", cfgPath, "--since", "7d", "--json"]);
		expect(since7d.exitCode).toBe(0);
		const parsed7d = JSON.parse(since7d.stdout) as { readonly total: number; readonly outcomes: Record<string, number> };
		expect(parsed7d.total).toBe(2);
		expect(parsed7d.outcomes).toEqual({ completed: 1, blocked: 0, awaiting_human: 1, stopped: 0 });

		const byRepo = runCli(["stats", "--config", cfgPath, "--repo", "ACME/LIB", "--json"]);
		expect(byRepo.exitCode).toBe(0);
		const parsedRepo = JSON.parse(byRepo.stdout) as { readonly total: number; readonly records: readonly AgendaHistoryRecord[] };
		expect(parsedRepo.total).toBe(1);
		expect(parsedRepo.records[0]?.rootKey).toBe("acme/lib#2");

		const textRes = runCli(["stats", "--config", cfgPath, "--since", "7d"]);
		expect(textRes.exitCode).toBe(0);
		expect(textRes.stdout).toContain("Conductor Stats (since=7d)");
		expect(textRes.stdout).toContain("Agendas: total=2 completed=1 blocked=0 awaiting_human=1 stopped=0");
		expect(textRes.stdout).toContain("By role:");
		expect(textRes.stdout).toContain("deliver:");
		expect(textRes.stdout).toContain("acceptance:");

		const badSince = runCli(["stats", "--config", cfgPath, "--since", "not-a-duration"]);
		expect(badSince.exitCode).toBe(2);
		expect(badSince.stderr).toContain("--since");

		const badRepo = runCli(["stats", "--config", cfgPath, "--repo", "invalid"]);
		expect(badRepo.exitCode).toBe(2);
		expect(badRepo.stderr).toContain("--repo");

		const helpRes = runCli(["--help"]);
		expect(helpRes.exitCode).toBe(0);
		expect(helpRes.stdout).toContain("tally-conductor stats");
		expect(helpRes.stdout).toContain("tally-conductor queue add");

		const lsRes = runCli(["ls", "--config", cfgPath, "--json"]);
		expect(lsRes.exitCode).toBe(0);
		expect(JSON.parse(lsRes.stdout)).toEqual([]);
	});

	test("parseSinceOption, summarizeConductorHistory, and formatConductorStatsText handle edge cases", () => {
		const now = 1_735_000_000_000;
		const d7 = parseSinceOption("7d", now);
		expect(d7).toEqual({ ok: true, value: now - 7 * 86_400_000 });
		const h24 = parseSinceOption("24h", now);
		expect(h24).toEqual({ ok: true, value: now - 24 * 3_600_000 });
		const iso = parseSinceOption("2026-12-01T00:00:00Z", now);
		expect(iso).toEqual({ ok: true, value: Date.parse("2026-12-01T00:00:00Z") });
		expect(parseSinceOption("", now).ok).toBe(false);

		const empty = summarizeConductorHistory([]);
		expect(empty.total).toBe(0);
		expect(empty.completionRate).toBeNull();
		expect(empty.wallClockMs).toEqual({ totalMs: 0, medianMs: null, p90Ms: null });
		expect(formatConductorStatsText(empty)).toContain("No archived agenda history records matched.");
	});
});
