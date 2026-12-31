import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { refKey } from "../../skills/gh-contract/src/contract/index.ts";
import { initPendingAgenda, pauseAgenda } from "../src/domain/machine.ts";
import { normalizeResources, parseResourceSpec } from "../src/domain/resources.ts";
import { type AgendaState, EMPTY_LAUNCH } from "../src/domain/types.ts";
import { loadEffectiveEnvironments, loadWorkspaceConductorConfig, mergeRepoResources } from "../src/runtime/config.ts";
import type { EnvironmentConfig, EnvironmentConfigs } from "../src/runtime/environments.ts";
import {
	enqueuePoolEntry,
	loadPoolState,
	poolFilePath,
	reconcilePool,
	releaseUnavailableEnvironment,
	removePoolEntry,
	savePoolState,
	tryAcquireDynamicResources,
	tryClaimOrDeferResources,
} from "../src/runtime/pool.ts";
import { acquireAgendaLock, agendaIdForRef, saveAgendaState } from "../src/runtime/store.ts";

const root = mkdtempSync("/tmp/tally-conductor-anyof-");
afterAll(() => rmSync(root, { recursive: true, force: true }));

let dirSeq = 0;
function dir(): string {
	dirSeq += 1;
	const path = join(root, `case-${dirSeq}`);
	mkdirSync(path, { recursive: true });
	return path;
}

function makeRef(num: number) {
	return { repo: { owner: "acme", name: "app" }, number: num };
}

function acceptingState(num: number, resources: readonly string[]): AgendaState {
	const ref = makeRef(num);
	const base = initPendingAgenda(agendaIdForRef(ref), refKey(ref), 100, {
		...EMPTY_LAUNCH,
		harness: { kind: "omp", profile: "tally" },
	});
	return {
		...base,
		resources,
		transit: {
			...base.transit,
			stage: { kind: "preparing_environment", target: refKey(ref) },
			updatedAt: 100,
		},
		updatedAt: 100,
	};
}

async function prepareTree(dataDir: string, num: number, resources: readonly string[]): Promise<void> {
	const queued = await enqueuePoolEntry({ dataDir, reference: `acme/app#${num}`, resources });
	if (!queued.ok) throw new Error(queued.error);
	await saveAgendaState(dataDir, acceptingState(num, resources));
}

function reportCommand(report: Readonly<Record<string, unknown>>): string {
	return `printf '%s' '${JSON.stringify(report)}'`;
}

function env(
	report: Readonly<Record<string, unknown>>,
	limits: { readonly maxLoad?: number; readonly minMemoryFreeMb?: number; readonly minDiskFreeMb?: number } = {},
): EnvironmentConfig {
	return {
		probe: reportCommand({
			online: true,
			load: 1,
			memoryFreeMb: 512,
			diskFreeMb: 512,
			...report,
		}),
		timeoutMs: 3_000,
		maxLoad: limits.maxLoad ?? 10,
		minMemoryFreeMb: limits.minMemoryFreeMb ?? 100,
		minDiskFreeMb: limits.minDiskFreeMb ?? 100,
	};
}

async function claim(
	dataDir: string,
	num: number,
	resources: readonly string[],
	environments: EnvironmentConfigs | undefined,
	now: number,
) {
	const seen: { readonly heldResourceNames: readonly string[]; readonly grantedResources: Readonly<Record<string, string>> }[] = [];
	const outcome = await tryClaimOrDeferResources(dataDir, `acme/app#${num}`, resources, now, {
		...(environments !== undefined ? { environments } : {}),
		onClaimed: async (info) => {
			if (info !== undefined) seen.push(info);
		},
	});
	return { outcome, seen };
}

describe("any-of resource environments", () => {
	test("two exclusive trees get different environments by live load", async () => {
		const dataDir = dir();
		const group = "env-a|env-b:acceptance";
		const environments: EnvironmentConfigs = {
			"env-a": env({ load: 8, memoryFreeMb: 200, diskFreeMb: 200 }),
			"env-b": env({ load: 1, memoryFreeMb: 512, diskFreeMb: 512 }),
		};
		await prepareTree(dataDir, 1, [group]);
		await prepareTree(dataDir, 2, [group]);

		const first = await claim(dataDir, 1, [group], environments, 200);
		expect(first.outcome.ok).toBe(true);
		if (!first.outcome.ok) throw new Error(first.outcome.error);
		expect(first.outcome.value).toEqual({
			kind: "claimed",
			heldResourceNames: ["env-b"],
			grantedResources: { [group]: "env-b" },
		});
		expect(first.seen).toEqual([{ heldResourceNames: ["env-b"], grantedResources: { [group]: "env-b" } }]);

		const second = await claim(dataDir, 2, [group], environments, 210);
		expect(second.outcome.ok).toBe(true);
		if (!second.outcome.ok) throw new Error(second.outcome.error);
		expect(second.outcome.value).toEqual({
			kind: "claimed",
			heldResourceNames: ["env-a"],
			grantedResources: { [group]: "env-a" },
		});
		const pool = await loadPoolState(dataDir);
		expect(pool.ok).toBe(true);
		if (!pool.ok) throw new Error(pool.error);
		const byKey = Object.fromEntries(pool.value.entries.map((entry) => [entry.rootKey, entry.grants]));
		expect(byKey).toEqual({
			"acme/app#1": { [group]: "env-b" },
			"acme/app#2": { [group]: "env-a" },
		});
	});

	test("all environments busy parks the waiter and the first freed environment wins", async () => {
		const dataDir = dir();
		const group = "env-a|env-b:acceptance";
		const environments: EnvironmentConfigs = {
			"env-a": env({ load: 1 }),
			"env-b": env({ load: 2 }),
		};
		for (const num of [1, 2, 3, 4]) await prepareTree(dataDir, num, [group]);

		const h1 = await claim(dataDir, 1, [group], environments, 200);
		const h2 = await claim(dataDir, 2, [group], environments, 201);
		expect(h1.outcome.ok && h1.outcome.value.kind === "claimed" && h1.outcome.value.heldResourceNames).toEqual(["env-a"]);
		expect(h2.outcome.ok && h2.outcome.value.kind === "claimed" && h2.outcome.value.heldResourceNames).toEqual(["env-b"]);

		const waiting = await claim(dataDir, 3, [group], environments, 202);
		expect(waiting.outcome.ok).toBe(true);
		if (!waiting.outcome.ok) throw new Error(waiting.outcome.error);
		expect(waiting.outcome.value.kind).toBe("deferred");
		if (waiting.outcome.value.kind !== "deferred") throw new Error("expected deferred");
		expect(waiting.outcome.value.resourceRaw).toBe(group);
		expect(waiting.outcome.value.candidateReasons?.map((reason) => reason.candidate)).toEqual(["env-a", "env-b"]);

		await removePoolEntry({ dataDir, reference: "acme/app#1" });
		const resumed = await claim(dataDir, 3, [group], environments, 230);
		expect(resumed.outcome.ok).toBe(true);
		if (!resumed.outcome.ok) throw new Error(resumed.outcome.error);
		expect(resumed.outcome.value.kind).toBe("claimed");
		if (resumed.outcome.value.kind !== "claimed") throw new Error("expected claimed");
		expect(resumed.outcome.value.heldResourceNames).toEqual(["env-a"]);

		const waitingSecond = await claim(dataDir, 4, [group], environments, 231);
		expect(waitingSecond.outcome.ok && waitingSecond.outcome.value.kind).toBe("deferred");
		await removePoolEntry({ dataDir, reference: "acme/app#2" });
		const resumedSecond = await claim(dataDir, 4, [group], environments, 240);
		expect(resumedSecond.outcome.ok).toBe(true);
		if (!resumedSecond.outcome.ok) throw new Error(resumedSecond.outcome.error);
		expect(resumedSecond.outcome.value.kind).toBe("claimed");
		if (resumedSecond.outcome.value.kind !== "claimed") throw new Error("expected claimed");
		expect(resumedSecond.outcome.value.heldResourceNames).toEqual(["env-b"]);
	});

	test("offline and overloaded environments are skipped and reported", async () => {
		const dataDir = dir();
		const group = "env-a|env-b|env-c:acceptance";
		const environments: EnvironmentConfigs = {
			"env-a": env({ online: false, reason: "host down" }),
			"env-b": env({ load: 99 }, { maxLoad: 5 }),
			"env-c": env({ load: 3 }),
		};
		await prepareTree(dataDir, 1, [group]);
		await prepareTree(dataDir, 2, [group]);

		const first = await claim(dataDir, 1, [group], environments, 200);
		expect(first.outcome.ok).toBe(true);
		if (!first.outcome.ok) throw new Error(first.outcome.error);
		expect(first.outcome.value).toEqual({
			kind: "claimed",
			heldResourceNames: ["env-c"],
			grantedResources: { [group]: "env-c" },
		});

		const second = await claim(dataDir, 2, [group], environments, 201);
		expect(second.outcome.ok).toBe(true);
		if (!second.outcome.ok) throw new Error(second.outcome.error);
		expect(second.outcome.value.kind).toBe("deferred");
		if (second.outcome.value.kind !== "deferred") throw new Error("expected deferred");
		const reasons = second.outcome.value.candidateReasons ?? [];
		expect(reasons.map((item) => item.candidate)).toEqual(["env-a", "env-b", "env-c"]);
		expect(reasons[0]?.reason).toContain("offline");
		expect(reasons[1]?.reason).toContain("load 99 > maxLoad 5");
		expect(reasons[2]?.reason).toContain("held by acme/app#1");
	});

	test("issue-level pin overrides the workspace default any-of group", async () => {
		const workspace = dir();
		mkdirSync(join(workspace, ".tally"), { recursive: true });
		const environments: EnvironmentConfigs = {
			"env-a": env({ load: 1 }),
			"env-b": env({ load: 2 }),
		};
		writeFileSync(
			join(workspace, ".tally/conductor.yml"),
			[
				"repoResources:",
				"  acme/app:",
				"    - env-a|env-b:acceptance",
				"environments:",
				"  env-a:",
				`    probe: ${JSON.stringify(environments["env-a"]!.probe)}`,
				"    maxLoad: 10",
				"    minMemoryFreeMb: 100",
				"    minDiskFreeMb: 100",
				"    timeoutMs: 3000",
				"",
			].join("\n"),
		);
		const ws = await loadWorkspaceConductorConfig(workspace);
		expect(ws.ok).toBe(true);
		if (!ws.ok || ws.value === null) throw new Error("workspace config missing");
		expect(ws.value.repoResources["acme/app"]).toEqual(["env-a|env-b:acceptance"]);
		const merged = mergeRepoResources(undefined, ws.value.repoResources);
		expect(merged.ok).toBe(true);
		const effective = await loadEffectiveEnvironments({
			environments,
			workspaces: [workspace],
		});
		expect(effective.ok).toBe(true);
		if (!effective.ok) throw new Error(effective.error);
		expect(effective.value["env-a"]?.probe).toBe(environments["env-a"]!.probe);

		const defaults = ws.value.repoResources["acme/app"] ?? [];
		const combined = normalizeResources([...defaults, "env-b:acceptance"]);
		expect(combined).toEqual({ ok: true, value: ["env-b:acceptance"] });

		const dataDir = dir();
		await prepareTree(dataDir, 1, combined.ok ? combined.value : []);
		const pinned = await claim(dataDir, 1, ["env-a|env-b:acceptance", "env-b:acceptance"], environments, 200);
		expect(pinned.outcome.ok).toBe(true);
		if (!pinned.outcome.ok) throw new Error(pinned.outcome.error);
		expect(pinned.outcome.value).toEqual({ kind: "claimed", heldResourceNames: ["env-b"] });
	});

	test("a recorded environment grant persists across daemon restart", async () => {
		const dataDir = dir();
		const group = "env-a|env-b:acceptance";
		const firstEnvs: EnvironmentConfigs = {
			"env-a": env({ load: 1 }),
			"env-b": env({ load: 5 }),
		};
		await prepareTree(dataDir, 1, [group]);
		const first = await claim(dataDir, 1, [group], firstEnvs, 200);
		expect(first.outcome.ok && first.outcome.value.kind === "claimed" && first.outcome.value.heldResourceNames).toEqual(["env-a"]);

		const raw = JSON.parse(readFileSync(poolFilePath(dataDir), "utf8")) as {
			readonly entries: readonly { readonly rootKey: string; readonly grants?: Readonly<Record<string, string>> }[];
		};
		expect(raw.entries.find((entry) => entry.rootKey === "acme/app#1")?.grants).toEqual({ [group]: "env-a" });

		const restartedEnvs: EnvironmentConfigs = {
			"env-a": env({ online: false }),
			"env-b": env({ load: 1 }),
		};
		const resumed = await claim(dataDir, 1, [group], restartedEnvs, 300);
		expect(resumed.outcome.ok).toBe(true);
		if (!resumed.outcome.ok) throw new Error(resumed.outcome.error);
		expect(resumed.outcome.value).toEqual({
			kind: "claimed",
			heldResourceNames: ["env-a"],
			grantedResources: { [group]: "env-a" },
		});
	});

	test("environment rejection releases the grant and switches to another environment", async () => {
		const dataDir = dir();
		const group = "env-a|env-b:acceptance";
		const environments: EnvironmentConfigs = {
			"env-a": env({ load: 1 }),
			"env-b": env({ load: 3 }),
		};
		await prepareTree(dataDir, 1, [group]);
		const first = await claim(dataDir, 1, [group], environments, 200);
		expect(first.outcome.ok && first.outcome.value.kind === "claimed" && first.outcome.value.heldResourceNames).toEqual(["env-a"]);

		const released = await releaseUnavailableEnvironment(dataDir, "acme/app#1", "env-a", "probe failed", 220);
		expect(released.ok).toBe(true);
		if (!released.ok) throw new Error(released.error);
		const entry = released.value.entries.find((item) => item.rootKey === "acme/app#1");
		expect(entry?.grants).toBeUndefined();
		expect(entry?.unavailableEnvironments).toEqual({ "env-a": "probe failed" });

		const switched = await claim(dataDir, 1, [group], environments, 230);
		expect(switched.outcome.ok).toBe(true);
		if (!switched.outcome.ok) throw new Error(switched.outcome.error);
		expect(switched.outcome.value).toEqual({
			kind: "claimed",
			heldResourceNames: ["env-b"],
			grantedResources: { [group]: "env-b" },
		});
	});

	test("reconcile resumes a parked any-of tree and records the granted candidate", async () => {
		const dataDir = dir();
		const group = "env-a|env-b:acceptance";
		const environments: EnvironmentConfigs = {
			"env-a": env({ load: 1 }),
			"env-b": env({ load: 2 }),
		};
		const holderRef = makeRef(1);
		const holderLock = await acquireAgendaLock(dataDir, agendaIdForRef(holderRef), refKey(holderRef));
		if (!holderLock.ok) throw new Error(`lock held by ${holderLock.error.holder?.rootKey ?? "unknown"}`);
		try {
			await prepareTree(dataDir, 1, [group]);
			const first = await claim(dataDir, 1, [group], environments, 200);
			expect(first.outcome.ok && first.outcome.value.kind === "claimed" && first.outcome.value.heldResourceNames).toEqual(["env-a"]);

			await enqueuePoolEntry({ dataDir, reference: "acme/app#2", resources: [group] });
			const parkedState = pauseAgenda(acceptingState(2, [group]), 210, group);
			await saveAgendaState(dataDir, parkedState);
			const pool = await loadPoolState(dataDir);
			if (!pool.ok) throw new Error(pool.error);
			await savePoolState(dataDir, {
				...pool.value,
				entries: pool.value.entries.map((entry) =>
					entry.rootKey === "acme/app#2"
						? {
								...entry,
								status: "paused_for_resource" as const,
								pausedForResource: group,
								pausedForResourceAt: 210,
								lastReason: `paused for resource ${group}`,
							}
						: entry,
				),
			});

			const spawned: string[] = [];
			const tick = await reconcilePool({
				dataDir,
				now: () => 300,
				isIssueClosed: async () => false,
				environments,
				spawn: async (opts) => {
					spawned.push(opts.reference);
					return { kind: "started", pid: 4242, logPath: "/tmp/test.log" };
				},
				pause: async () => {},
			});
			expect(tick.ok).toBe(true);
			if (!tick.ok) throw new Error(tick.error);
			expect(spawned).toEqual(["acme/app#2"]);
			expect(tick.value.actions.filter((action) => action.kind === "resumed_from_resource").map((action) => action.rootKey)).toEqual([
				"acme/app#2",
			]);
			const after = await loadPoolState(dataDir);
			expect(after.ok).toBe(true);
			if (!after.ok) throw new Error(after.error);
			expect(after.value.entries.find((entry) => entry.rootKey === "acme/app#2")?.grants).toEqual({ [group]: "env-b" });
		} finally {
			await holderLock.value.release();
		}
	});

	test("dynamic acquisition records grants and exposes granted candidate names", async () => {
		const dataDir = dir();
		const group = "env-a|env-b:acceptance";
		const environments: EnvironmentConfigs = {
			"env-a": env({ load: 2 }),
			"env-b": env({ load: 1 }),
		};
		await prepareTree(dataDir, 1, [group]);
		await prepareTree(dataDir, 2, [group]);
		const granted: { readonly held: readonly string[]; readonly grants: Readonly<Record<string, string>> }[] = [];
		const first = await tryAcquireDynamicResources(dataDir, "acme/app#1", [group], EMPTY_LAUNCH, 200, {
			existingResources: [],
			environments,
			onGranted: async (_effective, held, grants) => {
				granted.push({ held, grants });
			},
		});
		expect(first.ok).toBe(true);
		if (!first.ok) throw new Error(first.error);
		expect(first.value.kind).toBe("granted");
		if (first.value.kind !== "granted") throw new Error("expected granted");
		expect(first.value.heldResourceNames).toEqual(["env-b"]);
		expect(first.value.grantedResources).toEqual({ [group]: "env-b" });
		expect(granted).toEqual([{ held: ["env-b"], grants: { [group]: "env-b" } }]);

		const second = await tryAcquireDynamicResources(dataDir, "acme/app#2", [group], EMPTY_LAUNCH, 210, {
			existingResources: [],
			environments,
		});
		expect(second.ok).toBe(true);
		if (!second.ok) throw new Error(second.error);
		expect(second.value.kind).toBe("granted");
		if (second.value.kind !== "granted") throw new Error("expected granted");
		expect(second.value.heldResourceNames).toEqual(["env-a"]);
	});

	test("single-name resource parsing and claiming stay unchanged", async () => {
		expect(parseResourceSpec("testbed")).toEqual({ ok: true, value: { raw: "testbed", name: "testbed", mode: "whole" } });
		expect(parseResourceSpec("testbed:acceptance")).toEqual({
			ok: true,
			value: { raw: "testbed:acceptance", name: "testbed", mode: "acceptance" },
		});
		const dataDir = dir();
		const environments: EnvironmentConfigs = {
			testbed: env({ online: false }),
		};
		await prepareTree(dataDir, 1, ["testbed:acceptance"]);
		const claimed = await claim(dataDir, 1, ["testbed:acceptance"], environments, 200);
		expect(claimed.outcome.ok).toBe(true);
		if (!claimed.outcome.ok) throw new Error(claimed.outcome.error);
		expect(claimed.outcome.value).toEqual({ kind: "claimed", heldResourceNames: ["testbed"] });
		const pool = await loadPoolState(dataDir);
		expect(pool.ok && pool.value.entries[0]?.grants).toBeUndefined();
	});
});
