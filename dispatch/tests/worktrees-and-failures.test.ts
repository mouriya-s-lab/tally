import { describe, expect, test } from "bun:test";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { create, Flag } from "@oh-my-pi/pi-ai/error";
import { SUSPENDED_MANIFEST, SUSPENDED_OVERLAY_PATCH } from "../src/domain/collision.ts";
import { createAgenda } from "../src/domain/engine.ts";
import { SUSPENDED_ON_GRAPH } from "../src/domain/workflow.ts";
import { git } from "../src/ports/bare-cache.ts";
import { captureSuspendedOverlay } from "../src/ports/collision.ts";
import type { SeatLaunch } from "../src/ports/contracts.ts";
import { modelFailure, pause } from "../src/ports/failures.ts";
import {
	bareCacheWorkspaces,
	cleanAgendaWorktrees,
	OAR_SESSION_POINTER,
	oarSessionPointer,
	readPriorSession,
} from "../src/ports/worktrees.ts";
import { agendaFacts, DELIVERY_WORKFLOW, REPO as FIXTURE_REPO, ref } from "./agenda-fixture.ts";

const REPO = { owner: "local", name: "sample" };

type GitFixture = {
	readonly root: string;
	readonly dataDir: string;
	readonly bare: string;
	readonly head: string;
	readonly env: Record<string, string>;
};

function runGit(args: readonly string[], env: Record<string, string>): string {
	const result = Bun.spawnSync(["git", ...args], { env });
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
	return result.stdout.toString().trim();
}

async function createGitFixture(): Promise<GitFixture> {
	const root = await mkdtemp("/tmp/dispatch-worktrees-");
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
	Object.assign(env, {
		GIT_AUTHOR_NAME: "tester",
		GIT_AUTHOR_EMAIL: "tester@local",
		GIT_COMMITTER_NAME: "tester",
		GIT_COMMITTER_EMAIL: "tester@local",
	});
	const origin = join(root, "origin.git");
	const seed = join(root, "seed");
	runGit(["init", "--bare", "--quiet", "-b", "main", origin], env);
	runGit(["clone", "--quiet", origin, seed], env);
	await writeFile(join(seed, "file.txt"), "line-1\nline-2\n");
	runGit(["-C", seed, "add", "file.txt"], env);
	runGit(["-C", seed, "commit", "--quiet", "-m", "initial"], env);
	runGit(["-C", seed, "push", "--quiet", "origin", "main"], env);
	const head = runGit(["-C", seed, "rev-parse", "HEAD"], env);

	const dataDir = join(root, "data");
	const reposDir = join(dataDir, "repos");
	await mkdir(reposDir, { recursive: true });
	const bare = join(reposDir, `${REPO.owner}__${REPO.name}.git`);
	runGit(["clone", "--bare", "--quiet", origin, bare], env);
	runGit(["-C", bare, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"], env);
	runGit(["-C", bare, "fetch", "--quiet", "origin"], env);

	return { root, dataDir, bare, head, env };
}

function makeTicket() {
	const created = createAgenda(
		{
			op: "convene",
			parent: null,
			tickets: [{ id: "T1", issue: ref(1), target: { repo: FIXTURE_REPO, base: "main" }, dependsOn: [], adoptPr: null }],
		},
		DELIVERY_WORKFLOW,
		agendaFacts([{ number: 1, body: "body" }]),
		1_000,
		"00000000-0000-4000-8000-000000000002",
	);
	if (!created.ok) throw new Error(created.error.message);
	return created.value.tickets[0]!;
}

function makeLaunch(overrides: Partial<SeatLaunch> = {}): SeatLaunch {
	return {
		agendaId: "agenda-1",
		ticketId: "T1",
		revision: 1,
		role: "owner",
		seat: "work",
		agent: "dispatch-owner",
		cwd: "/tmp",
		prompt: "do work",
		resume: null,
		ticket: makeTicket(),
		workspace: { kind: "base", target: { repo: REPO, base: "main" } },
		options: {},
		defaultProfile: { profile: { kind: "minimal" }, source: "preset" },
		overlay: null,
		...overrides,
	};
}

describe("worktrees session pointers and prior session parsing", () => {
	test("oarSessionPointer and readPriorSession distinguish OAR pointers, omp headers, and malformed or missing files", async () => {
		const dir = await mkdtemp("/tmp/dispatch-session-ptr-");
		try {
			const oarFile = join(dir, "oar.jsonl");
			const pointer = oarSessionPointer("antigravity", "sess-99", "/tmp/worktree-a");
			expect(pointer.endsWith("\n")).toBe(true);
			expect(JSON.parse(pointer)).toEqual({
				kind: OAR_SESSION_POINTER,
				runtime: "antigravity",
				sessionId: "sess-99",
				cwd: "/tmp/worktree-a",
			});
			await writeFile(oarFile, pointer);
			expect(await readPriorSession(oarFile)).toEqual({
				ok: true,
				value: { kind: "oar", file: oarFile, cwd: "/tmp/worktree-a", runtime: "antigravity", sessionId: "sess-99" },
			});

			const ompFile = join(dir, "omp.jsonl");
			await writeFile(ompFile, `${JSON.stringify({ type: "session", id: "s1", cwd: "/tmp/worktree-b" })}\n{"type":"message"}\n`);
			expect(await readPriorSession(ompFile)).toEqual({
				ok: true,
				value: { kind: "omp", file: ompFile, cwd: "/tmp/worktree-b" },
			});

			const missing = await readPriorSession(join(dir, "missing.jsonl"));
			expect(missing.ok).toBe(false);
			if (!missing.ok) expect(missing.error).toContain("is unreadable");

			const nonJson = join(dir, "corrupt.jsonl");
			await writeFile(nonJson, "not-json\n");
			const badJson = await readPriorSession(nonJson);
			expect(badJson.ok).toBe(false);
			if (!badJson.ok) expect(badJson.error).toContain("has no JSON header");

			const neither = join(dir, "other.jsonl");
			await writeFile(neither, `${JSON.stringify({ kind: "unknown", cwd: "/tmp" })}\n`);
			const badKind = await readPriorSession(neither);
			expect(badKind.ok).toBe(false);
			if (!badKind.ok) expect(badKind.error).toContain("neither an omp session nor an OAR session pointer");

			const strictFail = join(dir, "extra-oar.jsonl");
			await writeFile(
				strictFail,
				`${JSON.stringify({ kind: OAR_SESSION_POINTER, runtime: "codex", sessionId: "s1", cwd: "/tmp", extra: true })}\n`,
			);
			expect((await readPriorSession(strictFail)).ok).toBe(false);

			const empty = join(dir, "empty.jsonl");
			await writeFile(empty, "\n   \n");
			const emptyRes = await readPriorSession(empty);
			expect(emptyRes.ok).toBe(false);
			if (!emptyRes.ok) expect(emptyRes.error).toContain("has no JSON header");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("readPriorSession handles omp 19.5.1 title-first JSONL headers and rejects missing or late session headers", async () => {
		const dir = await mkdtemp("/tmp/dispatch-omp-195-");
		try {
			const titleFirst = join(dir, "omp-19-5.jsonl");
			await writeFile(
				titleFirst,
				[
					JSON.stringify({ type: "title", v: 1, title: "Ticket #619 rework" }),
					JSON.stringify({
						type: "session",
						version: 3,
						id: "019d8000-0000-7000-8000-000000000619",
						timestamp: "2026-12-12T12:08:53.000Z",
						cwd: "/tmp/worktree-omp-195",
					}),
					JSON.stringify({ type: "message", timestamp: "2026-12-12T12:08:54.000Z", message: { role: "user", content: "go" } }),
				].join("\n"),
			);
			expect(await readPriorSession(titleFirst)).toEqual({
				ok: true,
				value: { kind: "omp", file: titleFirst, cwd: "/tmp/worktree-omp-195" },
			});

			const badFirstLine = join(dir, "bad-first.jsonl");
			await writeFile(badFirstLine, `not-json\n${JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/tmp/wt" })}\n`);
			const badFirst = await readPriorSession(badFirstLine);
			expect(badFirst.ok).toBe(false);
			if (!badFirst.ok) expect(badFirst.error).toContain("has no JSON header");

			const titleOnly = join(dir, "title-only.jsonl");
			await writeFile(
				titleOnly,
				[
					JSON.stringify({ type: "title", v: 1, title: "No session header" }),
					JSON.stringify({ type: "message", message: { role: "user", content: "hi" } }),
				].join("\n"),
			);
			const noHeader = await readPriorSession(titleOnly);
			expect(noHeader.ok).toBe(false);
			if (!noHeader.ok) expect(noHeader.error).toContain("neither an omp session nor an OAR session pointer");

			const lateSession = join(dir, "late-session.jsonl");
			await writeFile(
				lateSession,
				[
					JSON.stringify({ type: "message", message: { role: "user", content: "hi" } }),
					JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/tmp/wt" }),
				].join("\n"),
			);
			expect((await readPriorSession(lateSession)).ok).toBe(false);

			const lateOar = join(dir, "late-oar.jsonl");
			await writeFile(
				lateOar,
				`${JSON.stringify({ type: "title", v: 1, title: "Wrong" })}\n${oarSessionPointer("codex", "s-1", "/tmp/wt")}`,
			);
			expect((await readPriorSession(lateOar)).ok).toBe(false);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("bareCacheWorkspaces with real local git repos", () => {
	test("refuses fork workspaces for judge seats and restores prior work sessions for work seats", async () => {
		const dir = await mkdtemp("/tmp/dispatch-fork-guard-");
		try {
			const sessionFile = join(dir, "prior.jsonl");
			await writeFile(sessionFile, oarSessionPointer("codex", "s-1", "/tmp/prior-wt"));
			const workspaces = bareCacheWorkspaces(join(dir, "data"));

			const judgeFork = await workspaces.prepare(makeLaunch({ seat: "judge", workspace: { kind: "fork", sessionFile } }), "judge-1");
			expect(judgeFork).toEqual({ ok: false, error: "Judge sessions must never inherit history" });

			const workFork = await workspaces.prepare(makeLaunch({ seat: "work", workspace: { kind: "fork", sessionFile } }), "work-1");
			expect(workFork).toEqual({
				ok: true,
				value: {
					path: "/tmp/prior-wt",
					base: null,
					prior: { kind: "oar", file: sessionFile, cwd: "/tmp/prior-wt", runtime: "codex", sessionId: "s-1" },
					tree: null,
				},
			});
			if (workFork.ok) expect(await workspaces.release(workFork.value)).toEqual({ ok: true, value: null });
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("applies a valid suspended overlay and rolls back the created worktree when overlay application fails", async () => {
		const f = await createGitFixture();
		try {
			const workspaces = bareCacheWorkspaces(f.dataDir);
			const seed = await workspaces.prepare(makeLaunch({ cwd: f.root }), "seed-seat");
			if (!seed.ok) throw new Error(seed.error);
			expect(seed.value.base).toBe("refs/remotes/origin/main");
			expect(await git(["-C", seed.value.path, "rev-parse", "HEAD"])).toBe(f.head);

			await writeFile(join(seed.value.path, "file.txt"), "line-1\nline-2-edited\n");
			const goodOverlay = join(f.root, "good-overlay");
			const captured = await captureSuspendedOverlay(seed.value.path, goodOverlay, {
				ticketId: "T1",
				role: "owner",
				revision: 1,
				resumeState: "Coding",
				base: f.head,
				leader: "T0",
				conflictPaths: ["file.txt"],
				suspendedAt: 1_000,
			});
			expect(captured.ok).toBe(true);
			expect(await workspaces.release(seed.value)).toEqual({ ok: true, value: null });

			const resumed = await workspaces.prepare(makeLaunch({ cwd: f.root, overlay: goodOverlay }), "resumed-seat");
			if (!resumed.ok) throw new Error(resumed.error);
			expect(await Bun.file(join(resumed.value.path, "file.txt")).text()).toBe("line-1\nline-2-edited\n");
			expect(await workspaces.release(resumed.value)).toEqual({ ok: true, value: null });

			const badOverlay = join(f.root, "bad-overlay");
			await mkdir(badOverlay, { recursive: true });
			await writeFile(
				join(badOverlay, SUSPENDED_MANIFEST),
				JSON.stringify({
					kind: SUSPENDED_ON_GRAPH,
					ticketId: "T1",
					role: "owner",
					revision: 1,
					resumeState: "Coding",
					base: f.head,
					leader: "T0",
					conflictPaths: ["file.txt"],
					touched: ["file.txt"],
					overlayPatch: SUSPENDED_OVERLAY_PATCH,
					suspendedAt: 1_000,
				}),
			);
			await writeFile(
				join(badOverlay, SUSPENDED_OVERLAY_PATCH),
				"diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1,2 +1,2 @@\n-nonexistent-context\n+conflict\n line-2\n",
			);

			const rolledBackPath = join(f.dataDir, "worktrees", "agenda-1", "failed-seat");
			const failed = await workspaces.prepare(makeLaunch({ cwd: f.root, overlay: badOverlay }), "failed-seat");
			expect(failed.ok).toBe(false);
			if (!failed.ok) expect(failed.error).toContain("The suspended overlay did not apply:");
			await expect(access(rolledBackPath)).rejects.toThrow();
			const worktreeList = await git(["-C", f.bare, "worktree", "list", "--porcelain"]);
			expect(worktreeList).not.toContain("failed-seat");
		} finally {
			await rm(f.root, { recursive: true, force: true });
		}
	});

	test("cleanAgendaWorktrees refuses path traversal and prunes bare repository worktrees", async () => {
		const f = await createGitFixture();
		try {
			const outside = join(f.dataDir, "keep-me.txt");
			await writeFile(outside, "intact");

			for (const badId of ["../outside", "nested/agenda", "..", "."]) {
				const refused = await cleanAgendaWorktrees(f.dataDir, badId);
				expect(refused).toEqual({ ok: false, error: "Invalid agenda worktree directory" });
			}
			expect(await Bun.file(outside).text()).toBe("intact");
			expect(await cleanAgendaWorktrees(f.dataDir, "nonexistent-agenda")).toEqual({ ok: true, value: null });

			const workspaces = bareCacheWorkspaces(f.dataDir);
			const active = await workspaces.prepare(makeLaunch({ agendaId: "agenda-clean", cwd: f.root }), "seat-a");
			if (!active.ok) throw new Error(active.error);
			expect(await git(["-C", f.bare, "worktree", "list", "--porcelain"])).toContain("seat-a");

			expect(await workspaces.finish("agenda-clean")).toEqual({ ok: true, value: null });
			await expect(access(active.value.path)).rejects.toThrow();
			const pruned = await git(["-C", f.bare, "worktree", "list", "--porcelain"]);
			expect(pruned).not.toContain("seat-a");
			expect(pruned).not.toContain("prunable");
		} finally {
			await rm(f.root, { recursive: true, force: true });
		}
	});
});

describe("failures port", () => {
	test("modelFailure maps real pi-ai Flag errors to rate_limit, provider_refusal, and transient_error", () => {
		expect(modelFailure({ errorId: create(Flag.UsageLimit), errorMessage: "too many requests" })).toEqual({
			kind: "rate_limit",
			resetAt: null,
		});
		expect(modelFailure({ errorStatus: 429, errorMessage: "You have exceeded your weekly usage limit" })).toEqual({
			kind: "rate_limit",
			resetAt: null,
		});

		for (const flag of [Flag.AuthFailed, Flag.AccountPolicy, Flag.ContentBlocked, Flag.OAuthExpiry]) {
			expect(modelFailure({ errorId: create(flag), errorMessage: `blocked:${flag}` })).toEqual({
				kind: "provider_refusal",
				message: `blocked:${flag}`,
			});
		}

		expect(modelFailure({ errorId: create(Flag.Transient), errorMessage: "socket reset" })).toEqual({
			kind: "transient_error",
			message: "socket reset",
		});
		expect(modelFailure({ errorId: create(Flag.Timeout), errorMessage: "timed out" })).toEqual({
			kind: "transient_error",
			message: "timed out",
		});
		expect(modelFailure({})).toEqual({
			kind: "transient_error",
			message: "unknown error",
		});
	});

	test("pause returns immediately on pre-aborted signals, unblocks on abort, and completes normally", async () => {
		const preAborted = new AbortController();
		preAborted.abort();
		const startedPre = Date.now();
		await pause(60_000, preAborted.signal);
		expect(Date.now() - startedPre).toBeLessThan(1_000);

		const abortable = new AbortController();
		const startedAbort = Date.now();
		const waiting = pause(60_000, abortable.signal);
		setTimeout(() => abortable.abort(), 15);
		await waiting;
		expect(Date.now() - startedAbort).toBeLessThan(2_000);

		const normal = new AbortController();
		await pause(10, normal.signal);
		expect(normal.signal.aborted).toBe(false);
	});
});
