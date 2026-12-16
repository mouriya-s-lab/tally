import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { initAgenda, newItem } from "../src/domain/machine.ts";
import type { AgendaState, ItemStage, SeatRole, TransitStage } from "../src/domain/types.ts";
import { parseAgendaState } from "../src/runtime/state-codec.ts";
import { loadAgendaState, saveAgendaState, stateFilePath } from "../src/runtime/store.ts";
import { child, repo, treeGraph } from "./fixtures.ts";

const root = mkdtempSync("/tmp/tally-conductor-codec-");
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ITEM_STAGES: Record<ItemStage["kind"], ItemStage> = {
	pending_deps: { kind: "pending_deps", waitingOn: ["acme/app#2"] },
	implementing: { kind: "implementing", prKey: "acme/app#12", reason: "按 review 修复" },
	publishing: { kind: "publishing", prKey: "acme/app#12", reasons: ["正文缺少 ## 实现说明"] },
	reviewing: { kind: "reviewing", prKey: "acme/app#12", mode: "incremental", cycle: 2 },
	waiting_mergeable: { kind: "waiting_mergeable", prKey: "acme/app#12" },
	landing: { kind: "landing", prKey: "acme/app#12" },
	merged_to_transit: { kind: "merged_to_transit", mergeCommit: "f".repeat(40), prNumber: 12 },
	done: { kind: "done" },
	awaiting_human: { kind: "awaiting_human", reason: "autoLand=false" },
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
	replaying_evidence: { kind: "replaying_evidence", target: "acme/app#30", runnableCount: 3 },
	collecting_evidence: {
		kind: "collecting_evidence",
		target: "acme/app#4",
		reasons: ["结果 1 缺少证据"],
		nextActions: ["ghc ev run acme/app#4"],
	},
	publishing_evidence: { kind: "publishing_evidence", target: "acme/app#30", reason: "证据包缺失" },
	landing: { kind: "landing", treePrs: ["acme/app#30"] },
	waiting_merge_queue: { kind: "waiting_merge_queue", prs: ["acme/app#30 (native:QUEUED)", "acme/lib#31 (label:processing)"] },
	done: { kind: "done" },
	awaiting_human: { kind: "awaiting_human", reason: "3 个不同 HEAD 仍红" },
	blocked: { kind: "blocked", reason: "no progress" },
};

const ROLES: Record<SeatRole, null> = { deliver: null, review: null, ci_fix: null, conflict_fix: null, acceptance: null };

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
					{ ...newItem(key, 1), stage, prRef: { repo, number: 12 }, prUrl: "https://github.com/acme/app/pull/12", lastError: kind },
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
					worktree: `/w/${role}`,
					sessionId: null,
					pid: 1234 + i,
					revision: 1,
					startedAt: 2,
				},
			]),
		);
		const dataDir = join(root, "round-trip");
		for (const stage of Object.values(TRANSIT_STAGES)) {
			const b = base();
			const state: AgendaState = {
				...b,
				status: stage.kind === "done" ? "completed" : "paused",
				pausedAt: stage.kind === "done" ? null : 42,
				launch: {
					configPath: "/tmp/conductor.yml",
					harness: { kind: "omp", profile: "tally" },
					promptsDir: "/tmp/prompts",
					workspace: "/tmp/ws",
					repos: { "acme/app": "/tmp/ws/app" },
					env: { PEPGENT_DESIGN_DIR: "/tmp/ws/design" },
				},
				items,
				activeSeats: seats,
				transit: {
					...b.transit,
					stage,
					ciFixCycles: 2,
					lastFailedHead: "acme/app@abc",
					conflictFixCycles: 1,
					lastConflictHead: "acme/app#30@abc",
					openPrHeads: "acme/app@abc",
					runs: { mark: "m", count: 2 },
					lastError: "e",
					lastSessionId: "sess",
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
		delete withoutConflictFields.transit.lastConflictHead;
		delete withoutConflictFields.transit.openPrHeads;
		const parsedCompat = parseAgendaState(withoutConflictFields);
		expect(parsedCompat.ok).toBe(true);
		if (parsedCompat.ok) {
			expect(parsedCompat.value.transit.conflictFixCycles).toBe(0);
			expect(parsedCompat.value.transit.lastConflictHead).toBeNull();
			expect(parsedCompat.value.transit.openPrHeads).toBeNull();
		}
	});
});
