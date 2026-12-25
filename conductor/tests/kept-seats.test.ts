import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { refKey } from "../../skills/gh-contract/src/contract/index.ts";
import { initAgenda, stopAgenda } from "../src/domain/machine.ts";
import { dimHomePath } from "../src/harness/dim.ts";
import { describeReport, discardKeptSeats, stopLeftovers } from "../src/ports/kept-seats.ts";
import { writeBranchMarker } from "../src/ports/published-work.ts";
import { createWorktreeManager } from "../src/ports/worktrees.ts";
import { haltAgenda } from "../src/runtime/cli.ts";
import { agendaIdForRef, eventsFilePath, keptSeatsAgendaDir, loadAgendaState, purgeAgenda, saveAgendaState } from "../src/runtime/store.ts";
import { child, conversation, ref, treeGraph } from "./fixtures.ts";

const root = realpathSync(mkdtempSync("/tmp/tks-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const dimBin = Bun.which("dim");

function startDimServer(home: string): string {
	mkdirSync(home, { recursive: true });
	const started = Bun.spawnSync([dimBin!, "--home", home, "runtime", "list"], { stdout: "ignore", stderr: "ignore" });
	expect(started.exitCode).toBe(0);
	const socket = join(home, "rust", "daemon.sock");
	expect(existsSync(socket)).toBe(true);
	return socket;
}

describe("kept seat folders and dim homes", () => {
	test("pause keeps an agenda's folders and conversations, stop removes both", async () => {
		const dataDir = join(root, "halt");
		const rootRef = ref(1);
		const agendaId = agendaIdForRef(rootRef);
		const folder = join(keptSeatsAgendaDir(dataDir, agendaId), "seat-1");
		const work = join(folder, "app", "unpushed.txt");
		mkdirSync(join(folder, "app"), { recursive: true });
		writeFileSync(work, "work");
		const kept = conversation("s", { harness: { kind: "dim" }, folder, worktree: join(folder, "app") });
		const fresh = initAgenda(agendaId, treeGraph([child(2)], null), 1);
		const item = fresh.items["acme/app#2"]!;
		await saveAgendaState(dataDir, {
			...fresh,
			items: { [item.key]: { ...item, conversations: { deliver: kept } } },
			transit: { ...fresh.transit, conversations: { acceptance: kept } },
		});
		const halt = (mode: "pause" | "stop") => haltAgenda({ dataDir, ref: rootRef, mode, force: true, graceMs: 100, releaseLocks: false });

		expect(await halt("pause")).toMatchObject({ kind: "paused", rootKey: refKey(rootRef) });
		expect(existsSync(work)).toBe(true);
		const paused = await loadAgendaState(dataDir, agendaId);
		expect(paused.ok && paused.value?.items[item.key]?.conversations).toEqual({ deliver: kept });
		expect(paused.ok && paused.value?.transit.conversations).toEqual({ acceptance: kept });

		expect(await halt("stop")).toMatchObject({ kind: "stopped" });
		expect(existsSync(folder)).toBe(false);
		const stopped = await loadAgendaState(dataDir, agendaId);
		expect(stopped.ok && stopped.value?.items[item.key]?.conversations).toEqual({});
		expect(stopped.ok && stopped.value?.transit.conversations).toEqual({});
	});

	test("purging one agenda removes its folders and leaves another agenda's alone", async () => {
		const dataDir = join(root, "purge");
		const [mine, other] = ["a", "b"].map((id) => join(keptSeatsAgendaDir(dataDir, id), "seat-1")) as [string, string];
		for (const path of [mine, other]) mkdirSync(path, { recursive: true });
		expect(await purgeAgenda(dataDir, "a")).toEqual([]);
		expect(existsSync(mine)).toBe(false);
		expect(existsSync(other)).toBe(true);
	});

	test("an App Server that cannot be stopped keeps its home and is reported by discard, purge, pause and stop", async () => {
		const dataDir = join(root, "nodim");
		const rootRef = ref(1);
		const agendaId = agendaIdForRef(rootRef);
		const home = dimHomePath(dataDir, agendaId, "seat-1");
		const folder = join(keptSeatsAgendaDir(dataDir, agendaId), "seat-1");
		for (const path of [home, folder]) mkdirSync(path, { recursive: true });
		await saveAgendaState(dataDir, initAgenda(agendaId, treeGraph([child(2)], null), 1));
		const worktrees = createWorktreeManager(join(dataDir, "repos"));
		const previous = process.env.OAR_DIM_BIN;
		process.env.OAR_DIM_BIN = join(root, "absent-dim");
		try {
			const expected = [expect.stringContaining(`dim App Server of ${home} could not be stopped`)];
			const scope = { dataDir, agendaId, folderId: null };
			expect(await discardKeptSeats({ ...scope, agendaId: "other" }, worktrees)).toEqual({ unpublished: [], failures: [] });
			expect(await stopLeftovers(scope)).toEqual(expected);
			expect(await stopLeftovers({ ...scope, folderId: "seat-1" })).toEqual(expected);
			expect(await stopLeftovers({ ...scope, folderId: "seat-2" })).toEqual([]);
			expect(await discardKeptSeats(scope, worktrees)).toEqual({ unpublished: [], failures: expected });
			for (const mode of ["pause", "pause", "stop", "stop"] as const) {
				const halted = await haltAgenda({ dataDir, ref: rootRef, mode, force: true, graceMs: 100, releaseLocks: false });
				expect(halted).toMatchObject({ stopFailures: expected });
			}
			const events = readFileSync(eventsFilePath(dataDir, agendaId), "utf8");
			expect(events.split("\n").filter((line) => line.includes('"harness_stop_failed"'))).toHaveLength(4);
			expect(await purgeAgenda(dataDir, agendaId)).toEqual(expected);
		} finally {
			if (previous === undefined) delete process.env.OAR_DIM_BIN;
			else process.env.OAR_DIM_BIN = previous;
		}
		expect(existsSync(home)).toBe(true);
		expect(existsSync(folder)).toBe(false);
	});

	test("kept folders that cannot be removed are reported", async () => {
		const dataDir = join(root, "stuck-folder");
		const scope = { dataDir, agendaId: "a", folderId: "seat-1" };
		const folder = join(keptSeatsAgendaDir(dataDir, "a"), "seat-1");
		mkdirSync(folder, { recursive: true });
		const refuse = async (): Promise<never> => {
			throw new Error("device busy");
		};
		const failed = (why: string) => ({ unpublished: [], failures: [`seat folder ${folder} could not be removed (${why})`] });
		expect(await discardKeptSeats(scope, { discardStale: refuse })).toEqual(failed("device busy"));
		expect(await discardKeptSeats(scope, { discardStale: async () => [] })).toEqual(failed("files remain"));
		expect(await discardKeptSeats(scope, createWorktreeManager(join(dataDir, "repos")))).toEqual({ unpublished: [], failures: [] });
	});

	test("a checkout whose work could not be published is reported, and purging the agenda leaves it on disk", async () => {
		const dataDir = join(root, "unpublished");
		const folder = join(keptSeatsAgendaDir(dataDir, "a"), "seat-1");
		const checkout = join(folder, "app");
		mkdirSync(checkout, { recursive: true });
		expect(Bun.spawnSync(["git", "init", "--quiet", checkout]).exitCode).toBe(0);
		const branch = { repo: "acme/app", branch: "tally/acme-app-7" };
		await writeBranchMarker(join(checkout, ".git"), { ...branch, verifiedCommit: "a".repeat(40), onRemote: false });
		const kept = { folder, path: checkout, ...branch, reason: "remote rejected the push" };
		const report = await discardKeptSeats({ dataDir, agendaId: "a", folderId: null }, { discardStale: async () => [kept] });
		expect(report).toEqual({ unpublished: [kept], failures: [] });
		expect(describeReport(report)).toEqual([
			`${checkout} was kept: its work on tally/acme-app-7 could not be committed and pushed (remote rejected the push)`,
		]);
		expect(await purgeAgenda(dataDir, "a")).toEqual([]);
		expect(existsSync(checkout)).toBe(true);
	});

	test("stop also removes the folders and conversations a stopped daemon left behind", async () => {
		const dataDir = join(root, "left-by-signal");
		const rootRef = ref(1);
		const agendaId = agendaIdForRef(rootRef);
		const folder = join(keptSeatsAgendaDir(dataDir, agendaId), "seat-1");
		mkdirSync(folder, { recursive: true });
		const fresh = initAgenda(agendaId, treeGraph([child(2)], null), 1);
		await saveAgendaState(
			dataDir,
			stopAgenda({ ...fresh, transit: { ...fresh.transit, conversations: { acceptance: conversation("s", { folder }) } } }, 2),
		);
		const halted = await haltAgenda({ dataDir, ref: rootRef, mode: "stop", force: false, graceMs: 100 });
		expect(halted).toMatchObject({ kind: "already", status: "stopped", stopFailures: [] });
		expect(existsSync(folder)).toBe(false);
		const state = await loadAgendaState(dataDir, agendaId);
		expect(state.ok && state.value?.transit.conversations).toEqual({});
	});

	test.skipIf(dimBin === null)(
		"a dim home that cannot be deleted is reported instead of counting as discarded",
		async () => {
			const dataDir = join(root, "u");
			const home = dimHomePath(dataDir, "a", "seat-1");
			const locked = join(home, "locked");
			mkdirSync(locked, { recursive: true });
			writeFileSync(join(locked, "file"), "x");
			chmodSync(locked, 0o500);
			const scope = { dataDir, agendaId: "a", folderId: null };
			const worktrees = createWorktreeManager(join(dataDir, "repos"));
			try {
				expect(await discardKeptSeats(scope, worktrees)).toEqual({
					unpublished: [],
					failures: [expect.stringContaining(`dim home ${home} could not be removed`)],
				});
			} finally {
				chmodSync(locked, 0o700);
			}
			expect(await discardKeptSeats(scope, worktrees)).toEqual({ unpublished: [], failures: [] });
			expect(existsSync(home)).toBe(false);
		},
		60_000,
	);

	test.skipIf(dimBin === null)(
		"the App Server of every home of the agenda is stopped; homes stay on stop and go on discard",
		async () => {
			const dataDir = join(root, "d");
			const homes = ["seat-1", "seat-2"].map((id) => dimHomePath(dataDir, "a", id));
			const foreign = dimHomePath(dataDir, "b", "seat-1");
			const sockets = homes.map(startDimServer);
			const foreignSocket = startDimServer(foreign);
			try {
				await stopLeftovers({ dataDir, agendaId: "a", folderId: null });
				expect(sockets.map(existsSync)).toEqual([false, false]);
				expect(homes.map(existsSync)).toEqual([true, true]);
				expect(existsSync(foreignSocket)).toBe(true);

				startDimServer(homes[0]!);
				await discardKeptSeats({ dataDir, agendaId: "a", folderId: null }, createWorktreeManager(join(dataDir, "repos")));
				expect(homes.map(existsSync)).toEqual([false, false]);
			} finally {
				await purgeAgenda(dataDir, "a");
				await purgeAgenda(dataDir, "b");
			}
		},
		60_000,
	);
});
