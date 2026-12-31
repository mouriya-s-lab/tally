import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { initAgenda, newItem } from "../src/domain/machine.ts";
import type { AgendaState, ItemStage, SeatRole, TransitStage } from "../src/domain/types.ts";
import { tryLockExclusive } from "../src/ports/flock.ts";
import { parseAgendaState } from "../src/runtime/state-codec.ts";
import {
	acquireAgendaLock,
	currentConductorCodeRev,
	listAgendas,
	loadAgendaState,
	pidFilePath,
	readPidLock,
	saveAgendaState,
	stateFilePath,
} from "../src/runtime/store.ts";
import { child, conversation, repo, treeGraph } from "./fixtures.ts";

const root = mkdtempSync("/tmp/tally-conductor-codec-");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ITEM_STAGES: Record<ItemStage["kind"], ItemStage> = {
	pending_deps: { kind: "pending_deps", waitingOn: ["acme/app#2"] },
	implementing: { kind: "implementing", prKey: "acme/app#12", reason: "按 review 修复" },
	publishing: { kind: "publishing", prKey: "acme/app#12", reasons: ["正文缺少 ## 实现说明"] },
	reviewing: { kind: "reviewing", prKey: "acme/app#12", mode: "incremental", cycle: 2 },
	waiting_mergeable: { kind: "waiting_mergeable", prKey: "acme/app#12" },
	waiting_external_deps: { kind: "waiting_external_deps", waitingOn: ["acme/upstream#9"], reason: "waiting upstream", step: "merge" },
	landing: { kind: "landing", prKey: "acme/app#12" },
	merged_to_transit: { kind: "merged_to_transit", mergeCommit: "f".repeat(40), prNumber: 12 },
	done: { kind: "done" },
	blocked: { kind: "blocked", reason: "no progress" },
};

const TRANSIT_STAGES: Record<TransitStage["kind"], TransitStage> = {
	waiting_items: { kind: "waiting_items", unmerged: ["acme/app#2", "acme/app#3"] },
	opening_transit_prs: { kind: "opening_transit_prs", missingRepos: [repo, { owner: "acme", name: "lib" }] },
	syncing_transit_prs: { kind: "syncing_transit_prs", prs: [{ repo, number: 30 }], missing: ["acme/app#21"] },
	beginning_queue_transaction: { kind: "beginning_queue_transaction", prs: [{ repo, number: 30 }] },
	releasing_queue_transaction: { kind: "releasing_queue_transaction", prs: [{ repo, number: 30 }], reason: "conflict" },
	resolving_conflicts: {
		kind: "resolving_conflicts",
		pr: { repo, number: 30 },
		repo,
		baseBranch: "main",
		headRefName: "tree/acme-app-1",
		head: "a".repeat(40),
		detail: "conflict in src/a.ts",
		remainingCount: 2,
		cycle: 1,
	},
	waiting_ci: { kind: "waiting_ci", reasons: ["acme/app#30 check：pending"] },
	fixing_ci: { kind: "fixing_ci", head: `acme/app@${"a".repeat(40)}`, failedChecks: ["check", "lint"], prs: ["acme/app#30"], cycle: 2 },
	preparing_environment: { kind: "preparing_environment", target: "acme/app#4" },
	replaying_evidence: { kind: "replaying_evidence", target: "acme/app#30", runnableCount: 3 },
	collecting_evidence: {
		kind: "collecting_evidence",
		target: "acme/app#4",
		reasons: ["结果 1 缺少证据"],
		nextActions: ["ghc ev run acme/app#4"],
	},
	publishing_evidence: { kind: "publishing_evidence", target: "acme/app#30", reason: "证据包缺失" },
	reviewing_evidence: {
		kind: "reviewing_evidence",
		target: "acme/app#30",
		packUrl: "https://github.com/acme/app/pull/30#issuecomment-5",
		cycle: 2,
	},
	landing: { kind: "landing", treePrs: ["acme/app#30"] },
	waiting_merge_queue: {
		kind: "waiting_merge_queue",
		prs: ["acme/app#30 (native:QUEUED)", "acme/lib#31 (label:processing)"],
		submitted: true,
	},
	waiting_external_deps: {
		kind: "waiting_external_deps",
		waitingOn: ["acme/upstream#9", "acme/lib#4"],
		reason: "upstream open",
		step: "land",
	},
	done: { kind: "done" },
	blocked: { kind: "blocked", reason: "no progress" },
};

const ROLES: Record<SeatRole, null> = {
	lead: null,
	deliver: null,
	review: null,
	ci_fix: null,
	conflict_fix: null,
	env_prep: null,
	acceptance: null,
};

function base(): AgendaState {
	return initAgenda("acme__app__1", treeGraph([child(2)], null), 1);
}

describe("state.json through the store", () => {
	test("every item stage, transit stage and seat role survives a save and load", async () => {
		const items = Object.fromEntries(
			Object.entries(ITEM_STAGES).map(([kind, stage], i) => {
				const key = `acme/app#${i + 2}`;
				return [
					key,
					{
						...newItem(key, 1),
						stage,
						prRef: { repo, number: 12 },
						prUrl: "https://github.com/acme/app/pull/12",
						lastError: kind,
						stuck: { deliver: { count: 6, reasons: ["timed out", "hook failed"] } },
						attempt: { role: "deliver" as const, subject: "" },
					},
				];
			}),
		);
		const seats = Object.fromEntries(
			Object.keys(ROLES).map((role, i) => [
				`s${i}`,
				{
					seatId: `s${i}`,
					targetKey: role === "ci_fix" || role === "conflict_fix" || role === "acceptance" ? "transit:acme/app#1" : "acme/app#2",
					role: role as SeatRole,
					harness: { kind: "omp" as const, profile: "tally" },
					repo: "acme/app",
					folder: "/w",
					worktree: `/w/${role}`,
					sessionId: null,
					pid: 1234 + i,
					revision: 1,
					startedAt: 2,
					...(role === "deliver" ? { takeover: true as const } : {}),
				},
			]),
		);
		const dataDir = join(root, "round-trip");
		for (const stage of Object.values(TRANSIT_STAGES)) {
			const b = base();
			const state: AgendaState = {
				...b,
				status: stage.kind === "done" ? "completed" : stage.kind === "waiting_external_deps" ? "waiting_external_deps" : "paused",
				pausedAt: stage.kind === "done" || stage.kind === "waiting_external_deps" ? null : 42,
				pausedForResource: stage.kind === "collecting_evidence" ? "testbed:acceptance" : null,
				resources: ["testbed:acceptance"],
				launch: {
					configPath: "/tmp/conductor.yml",
					harness: { kind: "omp", profile: "tally" },
					promptsDir: "/tmp/prompts",
					workspace: "/tmp/ws",
					repos: { "acme/app": "/tmp/ws/app" },
					env: { ACME_DESIGN_DIR: "/tmp/ws/design" },
					...(stage.kind === "collecting_evidence" ? { autoReplayEvidence: false } : {}),
				},
				items,
				activeSeats: seats,
				transit: {
					...b.transit,
					stage,
					ciFixCycles: 2,
					lastFailedHead: "acme/app@abc",
					conflictFixCycles: 1,
					conflictHeadsByPr: { "acme/app#30": ["abc"] },
					guidance: "rebase first",
					openPrHeads: "acme/app@abc",
					acceptanceCycles: 2,
					dynamicFindings: 3,
					dynamicFindingsByRepo: { "acme/app": 2, "acme/lib": 1 },
					upstreamIssuesFiled: 1,
					resourceHeldSince: stage.kind === "collecting_evidence" ? 1700000000000 : null,
					...(stage.kind === "collecting_evidence" ? { environment: { head: "acme/app@abc", ready: true } } : {}),
					stuck: { conflict_fix: { count: 1, reasons: ["still conflicts"] } },
					attempt: { role: "conflict_fix", subject: "acme/app#30" },
					runs: { mark: "m", count: 2 },
					lastError: "e",
					conversations: {
						review: conversation("sess-r", { harness: { kind: "dim", model: "anthropic/m", effort: "low" } }),
						acceptance: conversation("sess-a"),
					},
				},
				lead: {
					...b.lead,
					conversations: { lead: conversation("sess-l") },
					rounds: 2,
					roundMark: "mark",
					retryAt: 99,
					lastError: "crashed",
					decisions: [{ at: 7, targetKey: "acme/app#2", problem: "timed out", instruction: "commit each step" }],
				},
				order: {
					sequence: ["acme/app#2"],
					waits: [
						{ issue: "acme/app#2", on: "acme/up#1", root: "acme/up#1", step: "implement", source: { kind: "issue" }, at: 1 },
						{ issue: "acme/app#1", on: "acme/up#2", root: "acme/up#2", step: "implement", source: { kind: "queue" }, at: 2 },
						{
							issue: "acme/app#2",
							on: "acme/up#3",
							root: "acme/up#4",
							step: "merge",
							source: { kind: "seat", role: "deliver", reason: "needs the new API" },
							at: 3,
						},
					],
					plan: [{ issue: "acme/app#2", on: "acme/up#1", root: "acme/up#1", step: "evidence", note: "write the code first", at: 4 }],
					holds: { "acme/app#2": { step: "merge", on: ["acme/up#3"], done: ["acme/up#9"], since: 5 } },
					told: { "acme/app#2 acme/up#3": "attended" },
					cycles: [["acme/app#1", "acme/up#4", "acme/app#1"]],
					notices: [
						{ kind: "arrange", id: "n1", at: 6 },
						{ kind: "must_wait", id: "n2", at: 7, waits: [{ issue: "acme/app#2", on: "acme/up#3", step: "merge" }] },
						{ kind: "unblocked", id: "n3", at: 8, released: [{ issue: "acme/app#2", step: "implement", closed: ["acme/up#9"] }] },
					],
					nextNotice: 4,
				},
			};
			await saveAgendaState(dataDir, state);
			expect(await loadAgendaState(dataDir, state.agendaId)).toEqual({ ok: true, value: state });
		}
	});

	test("a state file written before the transit model is unreadable instead of being half-parsed", async () => {
		const dataDir = join(root, "legacy");
		const b = base();
		const legacy = { ...b, version: 2, integration: null, closure: null, transit: undefined };
		const file = stateFilePath(dataDir, b.agendaId);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify(legacy));
		expect(await loadAgendaState(dataDir, b.agendaId)).toEqual({ ok: false, error: "state.version: expected 3, found 2" });
	});

	test("version-3 files with retired stages or a missing transit record name the offending path", () => {
		const b = base();
		const retired = JSON.parse(JSON.stringify(b));
		retired.items["acme/app#2"].stage = { kind: "merged_to_buffer", mergeCommit: "f".repeat(40), prNumber: 12 };
		const staleItem = parseAgendaState(retired);
		expect(staleItem.ok).toBe(false);
		if (!staleItem.ok) expect(staleItem.error).toContain("state.items.acme/app#2.stage.kind");

		const noTransit = JSON.parse(JSON.stringify(b));
		delete noTransit.transit;
		expect(parseAgendaState(noTransit)).toEqual({ ok: false, error: "state.transit: expected object" });

		const oldRole = JSON.parse(JSON.stringify(b));
		oldRole.activeSeats = {
			s1: {
				seatId: "s1",
				targetKey: "acme/app#4",
				role: "integration",
				harness: { kind: "omp", profile: "tally" },
				worktree: "/w",
				sessionId: null,
				pid: null,
				revision: 1,
				startedAt: 1,
			},
		};
		const parsedRole = parseAgendaState(oldRole);
		expect(parsedRole.ok).toBe(false);
		if (!parsedRole.ok) expect(parsedRole.error).toContain("state.activeSeats.s1.role");

		const noLaunch = JSON.parse(JSON.stringify(b));
		delete noLaunch.launch;
		expect(parseAgendaState(noLaunch)).toEqual({ ok: false, error: "state.launch: expected object" });

		const noPausedAt = JSON.parse(JSON.stringify(b));
		delete noPausedAt.pausedAt;
		expect(parseAgendaState(noPausedAt)).toEqual({ ok: false, error: "state.pausedAt: expected integer" });

		const withoutConflictFields = JSON.parse(JSON.stringify(b));
		delete withoutConflictFields.transit.conflictFixCycles;
		delete withoutConflictFields.transit.conflictHeadsByPr;
		delete withoutConflictFields.lead;
		delete withoutConflictFields.transit.openPrHeads;
		delete withoutConflictFields.transit.acceptanceCycles;
		delete withoutConflictFields.transit.dynamicFindings;
		delete withoutConflictFields.transit.dynamicFindingsByRepo;
		delete withoutConflictFields.transit.upstreamIssuesFiled;
		delete withoutConflictFields.transit.resourceHeldSince;
		delete withoutConflictFields.resources;
		delete withoutConflictFields.order;
		delete withoutConflictFields.pausedForResource;
		const parsedCompat = parseAgendaState(withoutConflictFields);
		expect(parsedCompat.ok).toBe(true);
		if (parsedCompat.ok) {
			expect(parsedCompat.value.resources).toEqual([]);
			expect(parsedCompat.value.order).toEqual(b.order);
			expect(parsedCompat.value.pausedForResource).toBeNull();
			expect(parsedCompat.value.transit.conflictFixCycles).toBe(0);
			expect(parsedCompat.value.transit.conflictHeadsByPr).toEqual({});
			expect(parsedCompat.value.lead).toEqual(b.lead);
			expect(parsedCompat.value.transit.openPrHeads).toBeNull();
			expect(parsedCompat.value.transit.acceptanceCycles).toBe(0);
			expect(parsedCompat.value.transit.dynamicFindings).toBe(0);
			expect(parsedCompat.value.transit.dynamicFindingsByRepo).toEqual({});
			expect(parsedCompat.value.transit.upstreamIssuesFiled).toBe(0);
			expect(parsedCompat.value.transit.resourceHeldSince).toBeNull();
		}

		const badResources = JSON.parse(JSON.stringify(b));
		badResources.resources = [42];
		const parsedBadResources = parseAgendaState(badResources);
		expect(parsedBadResources.ok).toBe(false);
		if (!parsedBadResources.ok) expect(parsedBadResources.error).toContain("state.resources[0]");

		const badAcceptanceCycles = JSON.parse(JSON.stringify(b));
		badAcceptanceCycles.transit.acceptanceCycles = -1;
		const parsedBadAcceptanceCycles = parseAgendaState(badAcceptanceCycles);
		expect(parsedBadAcceptanceCycles.ok).toBe(false);
		if (!parsedBadAcceptanceCycles.ok) expect(parsedBadAcceptanceCycles.error).toContain("state.transit.acceptanceCycles");

		const badFindingsByRepo = JSON.parse(JSON.stringify(b));
		badFindingsByRepo.transit.dynamicFindingsByRepo = { "acme/app": -2 };
		const parsedBadFindingsByRepo = parseAgendaState(badFindingsByRepo);
		expect(parsedBadFindingsByRepo.ok).toBe(false);
		if (!parsedBadFindingsByRepo.ok) expect(parsedBadFindingsByRepo.error).toContain("state.transit.dynamicFindingsByRepo.acme/app");

		const badResourceHeldSince = JSON.parse(JSON.stringify(b));
		badResourceHeldSince.transit.resourceHeldSince = "now";
		const parsedBadResourceHeldSince = parseAgendaState(badResourceHeldSince);
		expect(parsedBadResourceHeldSince.ok).toBe(false);
		if (!parsedBadResourceHeldSince.ok) expect(parsedBadResourceHeldSince.error).toContain("state.transit.resourceHeldSince");

		const badOrder = JSON.parse(JSON.stringify(b));
		badOrder.order.waits = [{ issue: "acme/app#2", on: "acme/up#1", root: "acme/up#1", step: "someday", source: { kind: "issue" }, at: 1 }];
		const parsedBadOrder = parseAgendaState(badOrder);
		expect(parsedBadOrder.ok).toBe(false);
		if (!parsedBadOrder.ok) expect(parsedBadOrder.error).toContain("state.order.waits[0].step");

		const badWaitStage = JSON.parse(JSON.stringify(b));
		badWaitStage.transit.stage = { kind: "waiting_external_deps", waitingOn: ["acme/upstream#1"] };
		const parsedBadWaitStage = parseAgendaState(badWaitStage);
		expect(parsedBadWaitStage.ok).toBe(false);
		if (!parsedBadWaitStage.ok) expect(parsedBadWaitStage.error).toContain("state.transit.stage.reason");

		const badPausedForResource = JSON.parse(JSON.stringify(b));
		badPausedForResource.pausedForResource = 42;
		const parsedBadPausedForResource = parseAgendaState(badPausedForResource);
		expect(parsedBadPausedForResource.ok).toBe(false);
		if (!parsedBadPausedForResource.ok) expect(parsedBadPausedForResource.error).toContain("state.pausedForResource");

		const badLaunchReplay = JSON.parse(JSON.stringify(b));
		badLaunchReplay.launch.autoReplayEvidence = "false";
		const parsedBadLaunchReplay = parseAgendaState(badLaunchReplay);
		expect(parsedBadLaunchReplay.ok).toBe(false);
		if (!parsedBadLaunchReplay.ok) expect(parsedBadLaunchReplay.error).toContain("state.launch.autoReplayEvidence");

		const withCliLaunch = JSON.parse(JSON.stringify(b));
		withCliLaunch.cliLaunch = {
			configPath: "/tmp/cli.yml",
			harness: { kind: "omp", profile: "cli" },
			promptsDir: null,
			workspace: "/tmp/cli-ws",
			repos: {},
			env: { CLI_ONLY: "1" },
			autoReplayEvidence: false,
		};
		const parsedWithCliLaunch = parseAgendaState(withCliLaunch);
		expect(parsedWithCliLaunch.ok).toBe(true);
		if (parsedWithCliLaunch.ok) expect(parsedWithCliLaunch.value.cliLaunch).toEqual(withCliLaunch.cliLaunch);

		const badCliLaunch = JSON.parse(JSON.stringify(withCliLaunch));
		badCliLaunch.cliLaunch.autoReplayEvidence = "nope";
		const parsedBadCliLaunch = parseAgendaState(badCliLaunch);
		expect(parsedBadCliLaunch.ok).toBe(false);
		if (!parsedBadCliLaunch.ok) expect(parsedBadCliLaunch.error).toContain("state.cliLaunch.autoReplayEvidence");

		const seatWithHeld = JSON.parse(JSON.stringify(b));
		seatWithHeld.activeSeats = {
			s1: {
				seatId: "s1",
				targetKey: "acme/app#2",
				role: "deliver",
				harness: { kind: "omp", profile: "tally" },
				worktree: "/w",
				sessionId: null,
				pid: null,
				revision: 1,
				startedAt: 1,
				heldResources: ["testbed"],
			},
		};
		const parsedSeatHeld = parseAgendaState(seatWithHeld);
		expect(parsedSeatHeld.ok).toBe(true);
		if (parsedSeatHeld.ok) expect(parsedSeatHeld.value.activeSeats.s1?.heldResources).toEqual(["testbed"]);

		const badSeatHeld = JSON.parse(JSON.stringify(seatWithHeld));
		badSeatHeld.activeSeats.s1.heldResources = [123];
		const parsedBadSeatHeld = parseAgendaState(badSeatHeld);
		expect(parsedBadSeatHeld.ok).toBe(false);
		if (!parsedBadSeatHeld.ok) expect(parsedBadSeatHeld.error).toContain("state.activeSeats.s1.heldResources[0]");
	});

	test("a version-3 file written before per-role conversations loads without its role-blind session ids", () => {
		const old = JSON.parse(JSON.stringify(base()));
		for (const record of [...Object.values(old.items as Record<string, Record<string, unknown>>), old.transit]) {
			delete record.conversations;
			record.lastSessionId = "sess-of-some-role";
		}
		old.launch.harness = { kind: "oar", runtime: "antigravity" };
		old.activeSeats = {
			s1: {
				seatId: "s1",
				targetKey: "acme/app#2",
				role: "deliver",
				harness: { kind: "oar", runtime: "antigravity" },
				worktree: "/data/worktrees/a/seat-1/app",
				sessionId: "sess",
				pid: null,
				revision: 1,
				startedAt: 1,
			},
		};
		const parsed = parseAgendaState(old);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		expect(parsed.value.items["acme/app#2"]?.conversations).toEqual({});
		expect(parsed.value.transit.conversations).toEqual({});
		expect(JSON.stringify(parsed.value)).not.toContain("sess-of-some-role");
		expect(parsed.value.launch.harness).toEqual({ kind: "agy" });
		expect(parsed.value.activeSeats.s1).toMatchObject({ harness: { kind: "agy" }, repo: "", folder: "/data/worktrees/a/seat-1" });
	});

	test("a persisted harness that no longer exists is refused with its path and the usable ones", () => {
		const old = JSON.parse(JSON.stringify(base()));
		old.launch.harness = { kind: "oar", runtime: "cursor" };
		const parsed = parseAgendaState(old);
		expect(parsed).toEqual({
			ok: false,
			error: 'state.launch.harness: unknown harness "oar:cursor" (use omp, omp:<profile>, agy, dim)',
		});
	});

	test("a conversation under an unknown role is refused with its path", () => {
		const bad = JSON.parse(JSON.stringify(base()));
		bad.transit.conversations = { integration: conversation("s") };
		const parsed = parseAgendaState(bad);
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.error).toContain("state.transit.conversations");
	});

	test("a daemon still gets its lock when another process holds it only for the moment of a probe", async () => {
		const dataDir = join(root, "probe-race");
		mkdirSync(join(dataDir, "agendas", "a"), { recursive: true });
		const probe = await open(join(dataDir, "agendas", "a", "daemon.lock"), "a");
		expect(tryLockExclusive(probe.fd, "probe")).toBe(true);
		const acquiring = acquireAgendaLock(dataDir, "a", "acme/app#1");
		await Bun.sleep(1);
		await probe.close();
		const acquired = await acquiring;
		expect(acquired.ok).toBe(true);
		const second = await acquireAgendaLock(dataDir, "a", "acme/app#1");
		expect(second.ok).toBe(false);
		if (acquired.ok) await acquired.value.release();
	});

	test("listAgendas surfaces resources and transit observability counters", async () => {
		const dataDir = join(root, "summary-observability");
		const b = base();
		const state: AgendaState = {
			...b,
			resources: ["testbed:acceptance"],
			transit: {
				...b.transit,
				acceptanceCycles: 2,
				dynamicFindings: 3,
				dynamicFindingsByRepo: { "acme/app": 2, "acme/lib": 1 },
				upstreamIssuesFiled: 1,
				resourceHeldSince: 123456,
			},
		};
		await saveAgendaState(dataDir, state);
		const [summary] = await listAgendas(dataDir);
		expect(summary?.resources).toEqual(["testbed:acceptance"]);
		expect(summary?.acceptanceCycles).toBe(2);
		expect(summary?.dynamicFindings).toBe(3);
		expect(summary?.dynamicFindingsByRepo).toEqual({ "acme/app": 2, "acme/lib": 1 });
		expect(summary?.upstreamIssuesFiled).toBe(1);
		expect(summary?.resourceHeldSince).toBe(123456);
	});
});

describe("zero-spawn codeRev and drift detection", () => {
	const SHA_A = "a".repeat(40);
	const SHA_B = "b".repeat(40);
	const SHA_C = "c".repeat(40);

	test("currentConductorCodeRev resolves current checkout, normal repos, detached HEAD, packed-refs, worktrees, and non-git dirs", () => {
		const liveRev = currentConductorCodeRev();
		expect(liveRev).toMatch(/^[0-9a-f]{40}$/);

		const normalRepo = join(root, "git-normal");
		mkdirSync(join(normalRepo, ".git", "refs", "heads"), { recursive: true });
		mkdirSync(join(normalRepo, "sub", "nested"), { recursive: true });
		writeFileSync(join(normalRepo, ".git", "HEAD"), "ref: refs/heads/main\n");
		writeFileSync(join(normalRepo, ".git", "refs", "heads", "main"), `${SHA_A}\n`);
		expect(currentConductorCodeRev(join(normalRepo, "sub", "nested"))).toBe(SHA_A);

		writeFileSync(join(normalRepo, ".git", "HEAD"), `${SHA_B}\n`);
		expect(currentConductorCodeRev(normalRepo)).toBe(SHA_B);

		const packedRepo = join(root, "git-packed");
		mkdirSync(join(packedRepo, ".git"), { recursive: true });
		writeFileSync(join(packedRepo, ".git", "HEAD"), "ref: refs/heads/release\n");
		writeFileSync(
			join(packedRepo, ".git", "packed-refs"),
			`# pack-refs with: peeled\n${SHA_A} refs/heads/main\n${SHA_C} refs/heads/release\n^${SHA_B}\n`,
		);
		expect(currentConductorCodeRev(packedRepo)).toBe(SHA_C);

		const commonGit = join(root, "git-common", ".git");
		const wtGitDir = join(commonGit, "worktrees", "wt1");
		const wtDir = join(root, "git-wt1");
		mkdirSync(join(commonGit, "refs", "heads"), { recursive: true });
		mkdirSync(wtGitDir, { recursive: true });
		mkdirSync(join(wtDir, "conductor", "src"), { recursive: true });
		writeFileSync(join(wtDir, ".git"), `gitdir: ${wtGitDir}\n`);
		writeFileSync(join(wtGitDir, "commondir"), "../..\n");
		writeFileSync(join(wtGitDir, "HEAD"), "ref: refs/heads/wt-branch\n");
		writeFileSync(join(commonGit, "refs", "heads", "wt-branch"), `${SHA_B}\n`);
		expect(currentConductorCodeRev(join(wtDir, "conductor", "src"))).toBe(SHA_B);

		writeFileSync(join(wtGitDir, "HEAD"), "ref: refs/heads/packed-wt\n");
		writeFileSync(join(commonGit, "packed-refs"), `${SHA_C} refs/heads/packed-wt\n`);
		expect(currentConductorCodeRev(wtDir)).toBe(SHA_C);

		const nonGit = mkdtempSync("/tmp/tally-non-git-");
		try {
			expect(currentConductorCodeRev(nonGit)).toBeNull();
		} finally {
			rmSync(nonGit, { recursive: true, force: true });
		}
	});

	test("PidLock stamps codeRev, decodes legacy pid files without codeRev, and listAgendas computes codeDrift", async () => {
		const dataDir = join(root, "drift-store");
		const state = base();
		await saveAgendaState(dataDir, state);

		const legacyPidPath = pidFilePath(dataDir, state.agendaId);
		writeFileSync(
			legacyPidPath,
			JSON.stringify({
				pid: 4242,
				pgid: 4242,
				agendaId: state.agendaId,
				rootKey: state.rootKey,
				startedAt: 100,
				logPath: "/tmp/daemon.log",
			}),
		);
		const legacyPid = await readPidLock(dataDir, state.agendaId);
		expect(legacyPid?.codeRev).toBeNull();

		const [deadSummary] = await listAgendas(dataDir);
		expect(deadSummary?.daemonAlive).toBe(false);
		expect(deadSummary?.daemonCodeRev).toBeNull();
		expect(deadSummary?.currentCodeRev).toBe(currentConductorCodeRev());
		expect(deadSummary?.codeDrift).toBe(false);

		const lock = await acquireAgendaLock(dataDir, state.agendaId, state.rootKey);
		expect(lock.ok).toBe(true);
		if (!lock.ok) return;
		try {
			expect(lock.value.info.codeRev).toBe(currentConductorCodeRev());
			const [liveSame] = await listAgendas(dataDir);
			expect(liveSame?.daemonAlive).toBe(true);
			expect(liveSame?.daemonCodeRev).toBe(currentConductorCodeRev());
			expect(liveSame?.codeDrift).toBe(false);

			writeFileSync(legacyPidPath, JSON.stringify({ ...lock.value.info, codeRev: SHA_A }));
			const [liveDrifted] = await listAgendas(dataDir);
			expect(liveDrifted?.daemonAlive).toBe(true);
			expect(liveDrifted?.daemonCodeRev).toBe(SHA_A);
			expect(liveDrifted?.codeDrift).toBe(true);

			writeFileSync(
				legacyPidPath,
				JSON.stringify({
					pid: lock.value.info.pid,
					pgid: lock.value.info.pgid,
					agendaId: state.agendaId,
					rootKey: state.rootKey,
					startedAt: lock.value.info.startedAt,
					logPath: lock.value.info.logPath,
				}),
			);
			const [liveLegacy] = await listAgendas(dataDir);
			expect(liveLegacy?.daemonAlive).toBe(true);
			expect(liveLegacy?.daemonCodeRev).toBeNull();
			expect(liveLegacy?.codeDrift).toBe(true);
		} finally {
			await lock.value.release();
		}
	});
});
