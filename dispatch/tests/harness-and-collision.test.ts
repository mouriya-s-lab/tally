import { describe, expect, test } from "bun:test";
import { detectTouchSetCollisions, normalizeTouchPath, SUSPENDED_OVERLAY_PATCH, type TouchSet } from "../src/domain/collision.ts";
import {
	cachePolicy,
	cacheTtlSeconds,
	DEFAULT_CACHE_POLICIES,
	parseHarnessChoice,
	parseHubHarness,
	resolveSeatHarness,
	seatCachePolicy,
} from "../src/domain/harness.ts";

describe("seat and hub harness specifications", () => {
	test("seat harness choices parse into precise specs and refuse incoherent runtime combinations", () => {
		expect(parseHarnessChoice(undefined, undefined)).toEqual({ ok: true, value: null });
		expect(parseHarnessChoice("omp-inproc", undefined)).toEqual({ ok: true, value: { kind: "omp-inproc" } });
		expect(parseHarnessChoice("omp-tern", undefined)).toEqual({ ok: true, value: { kind: "omp-tern" } });
		expect(parseHarnessChoice("oar", "antigravity")).toEqual({ ok: true, value: { kind: "oar", runtime: "antigravity" } });
		expect(parseHarnessChoice("oar", undefined)).toEqual({ ok: false, error: { kind: "missingRuntime" } });
		expect(parseHarnessChoice("oar", "Claude Code")).toEqual({ ok: false, error: { kind: "invalidRuntime", value: "Claude Code" } });
		expect(parseHarnessChoice("omp-tern", "claude")).toEqual({ ok: false, error: { kind: "runtimeWithoutOar" } });
		expect(parseHarnessChoice(undefined, "claude")).toEqual({ ok: false, error: { kind: "runtimeWithoutOar" } });
		expect(parseHarnessChoice("omp", undefined)).toMatchObject({ ok: false, error: { kind: "unknownHarness", value: "omp" } });
	});

	test("a seat without a harness runs in-process, and model and effort reach only an oar runtime spec", () => {
		expect(resolveSeatHarness({})).toEqual({ kind: "omp-inproc" });
		expect(resolveSeatHarness({ harness: { kind: "omp-tern" }, model: "anthropic/claude-opus-4-6", effort: "high" })).toEqual({
			kind: "omp-tern",
		});
		expect(resolveSeatHarness({ harness: { kind: "oar", runtime: "codex" }, model: "openai/gpt-5.2", effort: "xhigh" })).toEqual({
			kind: "oar",
			runtime: "codex",
			model: "openai/gpt-5.2",
			effort: "xhigh",
		});
		expect(resolveSeatHarness({ harness: { kind: "oar", runtime: "claude" } })).toEqual({ kind: "oar", runtime: "claude" });
	});

	test("the hub is omp by default or an oar runtime driven purely by user prompt and MCP", () => {
		expect(parseHubHarness(undefined, undefined)).toEqual({ ok: true, value: { kind: "omp" } });
		expect(parseHubHarness("oar", "antigravity")).toEqual({
			ok: true,
			value: { kind: "oar", runtime: "antigravity", control: "userPromptMcp" },
		});
		expect(parseHubHarness("omp-inproc", undefined)).toMatchObject({ ok: false, error: { kind: "unknownHarness" } });
		expect(parseHubHarness("omp", "claude")).toEqual({ ok: false, error: { kind: "runtimeWithoutOar" } });
		expect(parseHubHarness("oar", undefined)).toEqual({ ok: false, error: { kind: "missingRuntime" } });
	});
});

describe("cache policy", () => {
	test("default policies are valid, and one-shot judges use the short cache TTL", () => {
		for (const policy of Object.values(DEFAULT_CACHE_POLICIES)) expect(cachePolicy(policy)).toEqual({ ok: true, value: policy });
		expect(DEFAULT_CACHE_POLICIES.judge.cacheTtl).toBe("5m");
		expect(DEFAULT_CACHE_POLICIES.work.cacheTtl).toBe("1h");
		expect([cacheTtlSeconds("5m"), cacheTtlSeconds("1h")]).toEqual([300, 3_600]);
	});

	test("heartbeats must refresh before the cache expires, stalls outlast heartbeats, and context stays below the premium tier", () => {
		expect(seatCachePolicy("judge", { heartbeatSeconds: 300 })).toEqual({
			ok: false,
			error: [{ kind: "heartbeatOutlivesCache", heartbeatSeconds: 300, ttlSeconds: 300 }],
		});
		expect(seatCachePolicy("work", { stallSeconds: 240 })).toEqual({
			ok: false,
			error: [{ kind: "stallWithinHeartbeat", stallSeconds: 240, heartbeatSeconds: 240 }],
		});
		expect(seatCachePolicy("work", { contextBudgetTokens: 200_001 })).toEqual({
			ok: false,
			error: [{ kind: "contextBudgetOverPremium", contextBudgetTokens: 200_001, limit: 200_000 }],
		});
		expect(seatCachePolicy("hub", { heartbeatSeconds: 0, contextBudgetTokens: 1.5 })).toEqual({
			ok: false,
			error: [
				{ kind: "notPositiveInteger", field: "heartbeatSeconds" },
				{ kind: "notPositiveInteger", field: "contextBudgetTokens" },
			],
		});
		expect(seatCachePolicy("judge", { cacheTtl: "1h", heartbeatSeconds: 900, stallSeconds: 1_800 })).toEqual({
			ok: true,
			value: { cacheTtl: "1h", heartbeatSeconds: 900, stallSeconds: 1_800, contextBudgetTokens: 120_000 },
		});
	});
});

const HEAD = "a".repeat(40);
const touch = (ticketId: string, startedAt: number, paths: string[]): TouchSet => ({
	ticketId,
	role: "owner",
	revision: 2,
	state: "Coding",
	head: HEAD,
	startedAt,
	paths,
});

describe("touch-set collisions", () => {
	test("disjoint touch sets all keep running", () => {
		expect(detectTouchSetCollisions([touch("A", 1, ["src/a.ts"]), touch("B", 2, ["src/b.ts"]), touch("C", 3, [])], 10)).toEqual({
			running: ["A", "B", "C"],
			collisions: [],
			suspended: [],
		});
	});

	test("the earliest seat leads and only the follower is suspended with its overlay manifest", () => {
		const report = detectTouchSetCollisions(
			[touch("B", 5, ["./src//shared.ts", "src/b.ts"]), touch("A", 1, ["src/shared.ts", "src/a.ts"])],
			99,
		);
		expect(report).toEqual({
			running: ["A"],
			collisions: [{ leader: "A", follower: "B", paths: ["src/shared.ts"] }],
			suspended: [
				{
					kind: "SuspendedOnGraph",
					ticketId: "B",
					role: "owner",
					revision: 2,
					resumeState: "Coding",
					base: HEAD,
					leader: "A",
					conflictPaths: ["src/shared.ts"],
					touched: ["src/b.ts", "src/shared.ts"],
					overlayPatch: SUSPENDED_OVERLAY_PATCH,
					suspendedAt: 99,
				},
			],
		});
	});

	test("equal start times break ties by ticket id, and input order does not matter", () => {
		const sets = [touch("Z", 1, ["x"]), touch("M", 1, ["x"])];
		expect(detectTouchSetCollisions(sets, 0)).toEqual(detectTouchSetCollisions([...sets].reverse(), 0));
		expect(detectTouchSetCollisions(sets, 0).running).toEqual(["M"]);
	});

	test("a directory touch collides with files beneath it, reporting the concrete file", () => {
		expect(detectTouchSetCollisions([touch("A", 1, ["src/domain/"]), touch("B", 2, ["src/domain/meta.ts"])], 0).collisions).toEqual([
			{ leader: "A", follower: "B", paths: ["src/domain/meta.ts"] },
		]);
		expect(normalizeTouchPath(".\\src\\\\x.ts")).toBe("src/x.ts");
	});

	test("several followers of one leader and separate collision groups are each resolved", () => {
		const report = detectTouchSetCollisions(
			[
				touch("A", 1, ["a.ts"]),
				touch("B", 2, ["a.ts", "b.ts"]),
				touch("C", 3, ["a.ts"]),
				touch("D", 4, ["d.ts"]),
				touch("E", 5, ["d.ts", "e.ts"]),
				touch("F", 6, ["b.ts"]),
			],
			0,
		);
		expect(report.running).toEqual(["A", "D", "F"]);
		expect(report.suspended.map((item) => [item.ticketId, item.leader])).toEqual([
			["B", "A"],
			["C", "A"],
			["E", "D"],
		]);
	});

	test("a follower colliding with two running leaders records both and names the earliest", () => {
		const report = detectTouchSetCollisions([touch("A", 1, ["a.ts"]), touch("B", 2, ["b.ts"]), touch("C", 3, ["a.ts", "b.ts"])], 0);
		expect(report.collisions).toEqual([
			{ leader: "A", follower: "C", paths: ["a.ts"] },
			{ leader: "B", follower: "C", paths: ["b.ts"] },
		]);
		expect(report.suspended[0]).toMatchObject({ ticketId: "C", leader: "A", conflictPaths: ["a.ts", "b.ts"] });
	});
});
