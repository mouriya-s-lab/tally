import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openOmpRpcSession } from "../src/ports/omp-rpc-host.ts";
import type { SeatToolHandlers } from "../src/ports/seat-tools.ts";
import { createWorktreeManager } from "../src/ports/worktrees.ts";

const tempRoot = realpathSync(mkdtempSync("/tmp/tally-conductor-wt-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const FAKE_OMP = join(import.meta.dir, "fake-omp.ts");

function gitSync(cwd: string, ...args: string[]): string {
	const r = Bun.spawnSync(["git", "-C", cwd, ...args], {
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "t",
			GIT_AUTHOR_EMAIL: "t@example.com",
			GIT_COMMITTER_NAME: "t",
			GIT_COMMITTER_EMAIL: "t@example.com",
		},
	});
	if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
	return r.stdout.toString().trim();
}

function makeOrigin(name: string): { readonly remote: string; readonly seed: string; readonly head: string } {
	const dir = join(tempRoot, name);
	const remote = join(dir, "origin.git");
	const seed = join(dir, "seed");
	mkdirSync(remote, { recursive: true });
	mkdirSync(seed, { recursive: true });
	gitSync(remote, "init", "--bare", "-b", "main");
	gitSync(seed, "init", "-b", "main");
	writeFileSync(join(seed, "hello.txt"), "v1\n");
	writeFileSync(join(seed, ".gitignore"), "ignored.cache\n");
	gitSync(seed, "add", "-A");
	gitSync(seed, "-c", "commit.gpgsign=false", "commit", "-m", "init");
	gitSync(seed, "remote", "add", "origin", remote);
	gitSync(seed, "push", "-u", "origin", "main");
	return { remote, seed, head: gitSync(seed, "rev-parse", "HEAD") };
}

function makeFakeOmp(dir: string, wtLog: string): string {
	const bin = join(dir, "fake-omp");
	writeFileSync(bin, `#!/bin/sh\nexport FAKE_OMP_WT_LOG='${wtLog}'\nexec bun '${FAKE_OMP}' "$@"\n`);
	chmodSync(bin, 0o755);
	return bin;
}

describe("primary-checkout worktree manager (omp wt & ovnfs isolation)", () => {
	test("clones non-bare primary cache, creates missing transit branch, prepares via omp worktree add, and removes worktree + branch on release", async () => {
		const { remote } = makeOrigin("omp-wt-add");
		const dir = join(tempRoot, "omp-wt-add");
		const wtLog = join(dir, "wt.log");
		const fakeOmp = makeFakeOmp(dir, wtLog);
		const manager = createWorktreeManager(join(dir, "repos"), { ompBin: fakeOmp, ovnfsBin: null });
		const wtDir = join(dir, "worktrees", "agenda-1");
		const wtPath = join(wtDir, "seat-1");

		const prepared = await manager.prepare(
			wtPath,
			{
				kind: "branch",
				repo: { owner: "acme", name: "app" },
				targetBase: "tree/acme-app-1",
				branchName: "tally/acme-app-2",
				remoteUrl: remote,
			},
			{ worktreeDir: wtDir },
		);
		expect(prepared.ok).toBe(true);
		if (!prepared.ok) return;
		expect(prepared.value.isolation).toEqual({ kind: "omp_git" });
		expect(prepared.value.baseRef).toBe("origin/tree/acme-app-1");
		expect(existsSync(join(prepared.value.repoRoot, ".git"))).toBe(true);
		expect(gitSync(prepared.value.path, "rev-parse", "--verify", "origin/tree/acme-app-1")).toBe(prepared.value.head);
		expect(gitSync(prepared.value.path, "symbolic-ref", "--short", "HEAD")).toBe("tally/acme-app-2");

		const logged = JSON.parse(readFileSync(wtLog, "utf8").trim()) as {
			argv: string[];
			branchFlag: string | null;
			branchName: string | null;
			ompWorktreeDir: string | null;
		};
		expect(logged.argv.slice(0, 2)).toEqual(["worktree", "add"]);
		expect(logged.branchFlag).toBe("-B");
		expect(logged.branchName).toBe("tally/acme-app-2");
		expect(logged.ompWorktreeDir).toBe(wtDir);

		const readonlyPath = join(wtDir, "seat-2");
		const ro = await manager.prepare(
			readonlyPath,
			{
				kind: "base_readonly",
				repo: { owner: "acme", name: "app" },
				targetBase: "tree/acme-app-1",
				remoteUrl: remote,
			},
			{ worktreeDir: wtDir },
		);
		expect(ro.ok).toBe(true);
		if (!ro.ok) return;
		expect(ro.value.localBranch).toBeNull();
		expect(Bun.spawnSync(["git", "-C", ro.value.path, "symbolic-ref", "-q", "HEAD"]).exitCode).not.toBe(0);

		expect((await manager.release(ro.value)).ok).toBe(true);
		expect((await manager.release(prepared.value)).ok).toBe(true);
		expect(existsSync(wtPath)).toBe(false);
		expect(
			Bun.spawnSync(["git", "-C", prepared.value.repoRoot, "show-ref", "--verify", "--quiet", "refs/heads/tally/acme-app-2"]).exitCode,
		).not.toBe(0);
	});

	test("prefers ovnfs when available and cleans up ovnfs checkouts on release and discardStale", async () => {
		const { remote, head } = makeOrigin("ovnfs-mode");
		const dir = join(tempRoot, "ovnfs-mode");
		const ovnfsStore = join(dir, "ovnfs-checkouts");
		const ovnfsLog = join(dir, "ovnfs.log");
		const fakeOvnfs = join(dir, "fake-ovnfs");
		writeFileSync(
			fakeOvnfs,
			`#!/usr/bin/env bun
import { appendFileSync, cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(ovnfsLog)}, JSON.stringify({ args, cwd: process.cwd() }) + "\\n");
if (args[0] === "new") {
	const name = args[args.indexOf("--name") + 1]!;
	const rev = args[args.indexOf("--rev") + 1]!;
	const dest = join(${JSON.stringify(ovnfsStore)}, name);
	mkdirSync(${JSON.stringify(ovnfsStore)}, { recursive: true });
	cpSync(process.cwd(), dest, { recursive: true });
	const co = Bun.spawnSync(["git", "-C", dest, "checkout", "--detach", "--force", "--quiet", rev]);
	if (co.exitCode !== 0) process.exit(1);
	process.stdout.write(dest + "\\n");
} else if (args[0] === "rm") {
	const name = args[1]!;
	rmSync(join(${JSON.stringify(ovnfsStore)}, name), { recursive: true, force: true });
}
`,
		);
		chmodSync(fakeOvnfs, 0o755);

		const manager = createWorktreeManager(join(dir, "repos"), { ompBin: "/nonexistent/omp", ovnfsBin: fakeOvnfs });
		const wtDir = join(dir, "worktrees", "agenda-ovnfs");
		const prepared = await manager.prepare(
			join(wtDir, "seat-a"),
			{
				kind: "branch",
				repo: { owner: "acme", name: "app" },
				targetBase: "main",
				branchName: "tally/acme-app-9",
				remoteUrl: remote,
			},
			{ worktreeDir: wtDir },
		);
		expect(prepared.ok).toBe(true);
		if (!prepared.ok) return;
		expect(prepared.value.isolation.kind).toBe("ovnfs");
		expect(prepared.value.head).toBe(head);
		expect(gitSync(prepared.value.path, "symbolic-ref", "--short", "HEAD")).toBe("tally/acme-app-9");
		expect((await manager.release(prepared.value)).ok).toBe(true);
		expect(existsSync(prepared.value.path)).toBe(false);

		const stale = await manager.prepare(
			join(wtDir, "seat-stale"),
			{
				kind: "base_readonly",
				repo: { owner: "acme", name: "app" },
				targetBase: "main",
				remoteUrl: remote,
			},
			{ worktreeDir: wtDir },
		);
		expect(stale.ok).toBe(true);
		if (!stale.ok) return;
		expect(existsSync(stale.value.path)).toBe(true);
		await manager.discardStale(wtDir);
		expect(existsSync(stale.value.path)).toBe(false);
		expect(existsSync(wtDir)).toBe(false);
	});

	test("withPrimaryCheckout detaches primary checkout at target commit and clears stale local branch before omp /wt", async () => {
		const { remote, head } = makeOrigin("primary-lock");
		const dir = join(tempRoot, "primary-lock");
		const manager = createWorktreeManager(join(dir, "repos"), { ovnfsBin: null });

		const first = await manager.withPrimaryCheckout(
			{ kind: "branch", repo: { owner: "acme", name: "app" }, targetBase: "main", branchName: "tally/acme-app-5", remoteUrl: remote },
			"tally/acme-app-5",
			async (primary) => {
				expect(primary.head).toBe(head);
				expect(gitSync(primary.repoRoot, "rev-parse", "HEAD")).toBe(head);
				expect(Bun.spawnSync(["git", "-C", primary.repoRoot, "symbolic-ref", "-q", "HEAD"]).exitCode).not.toBe(0);
				gitSync(primary.repoRoot, "branch", "tally/acme-app-5", head);
				return { ok: true, value: primary.repoRoot };
			},
		);
		expect(first.ok).toBe(true);
		if (!first.ok) return;

		const second = await manager.withPrimaryCheckout(
			{ kind: "branch", repo: { owner: "acme", name: "app" }, targetBase: "main", branchName: "tally/acme-app-5", remoteUrl: remote },
			"tally/acme-app-5",
			async (primary) => {
				expect(
					Bun.spawnSync(["git", "-C", primary.repoRoot, "show-ref", "--verify", "--quiet", "refs/heads/tally/acme-app-5"]).exitCode,
				).not.toBe(0);
				return { ok: true, value: primary.branch };
			},
		);
		expect(second).toEqual({ ok: true, value: "tally/acme-app-5" });
	});

	if (Bun.which("omp") !== null) {
		test("live omp integration: agy prepare uses real omp worktree add (APFS clone) and omp RPC enters real built-in /wt", async () => {
			const { remote, head } = makeOrigin("real-omp-wt");
			const dir = join(tempRoot, "real-omp-wt");
			const manager = createWorktreeManager(join(dir, "repos"));
			const wtDir = join(dir, "worktrees", "agenda-live");

			const seeded = await manager.withPrimaryCheckout(
				{ kind: "base_readonly", repo: { owner: "acme", name: "app" }, targetBase: "main", remoteUrl: remote },
				"tally-wt/seed-check",
				async (primary) => {
					writeFileSync(join(primary.repoRoot, "ignored.cache"), "apfs-carried\n");
					return { ok: true, value: primary.repoRoot };
				},
			);
			expect(seeded.ok).toBe(true);

			const agyWtPath = join(wtDir, "seat-agy");
			const agyPrepared = await manager.prepare(
				agyWtPath,
				{ kind: "branch", repo: { owner: "acme", name: "app" }, targetBase: "main", branchName: "tally/agy-live", remoteUrl: remote },
				{ worktreeDir: wtDir },
			);
			expect(agyPrepared.ok).toBe(true);
			if (!agyPrepared.ok) return;
			expect(agyPrepared.value.head).toBe(head);
			expect(gitSync(agyPrepared.value.path, "symbolic-ref", "--short", "HEAD")).toBe("tally/agy-live");
			expect(existsSync(join(agyPrepared.value.path, "ignored.cache"))).toBe(true);
			expect((await manager.release(agyPrepared.value)).ok).toBe(true);
			expect(existsSync(agyPrepared.value.path)).toBe(false);

			const refuse = async (): Promise<{ readonly ok: false; readonly error: string }> => ({ ok: false, error: "unused" });
			const handlers: SeatToolHandlers = {
				seat: async () => ({ ok: true, value: "{}" }),
				openPr: refuse,
				fileIssue: refuse,
				submit: refuse,
				verdict: refuse,
				recordEvidence: refuse,
				ask: refuse,
				waitUpstream: refuse,
				escalate: refuse,
			};
			const seatDir = join(wtDir, "seat-live-siblings");
			const wsDir = join(dir, "live-workspace");
			const wsDesign = join(wsDir, "pepgent-design");
			mkdirSync(join(wsDesign, "traces"), { recursive: true });
			writeFileSync(join(wsDir, "AGENTS.md"), "# live workspace\n");
			writeFileSync(join(wsDesign, "traces", "manifest.json"), '{"ok":true}\n');
			gitSync(wsDesign, "init", "-b", "main");
			gitSync(wsDesign, "remote", "add", "origin", "https://github.com/acme/design.git");
			await manager.linkWorkspaceSiblings(seatDir, {
				currentRepo: { owner: "acme", name: "app" },
				workspace: wsDir,
			});
			const ompOpened = await manager.withPrimaryCheckout(
				{ kind: "base_readonly", repo: { owner: "acme", name: "app" }, targetBase: "main", remoteUrl: remote },
				"tally-wt/live-rpc-ro",
				async (primary) => {
					const session = await openOmpRpcSession({
						harness: { kind: "omp", profile: "tally" },
						role: "review",
						cwd: primary.repoRoot,
						sessionDir: join(dir, "sessions"),
						handlers,
						worktree: { kind: "enter_wt", branch: primary.branch, worktreeDir: seatDir },
						env: { PEPGENT_DESIGN_DIR: wsDesign },
					});
					if (!session.ok) return session;
					return { ok: true, value: { session: session.value, primary } };
				},
			);
			expect(ompOpened.ok).toBe(true);
			if (!ompOpened.ok) return;
			const { session, primary } = ompOpened.value;
			expect(session.pid()).toBeGreaterThan(0);
			const relocated = session.worktree();
			expect(relocated).not.toBeNull();
			if (relocated === null) return;
			expect(relocated.path).not.toBe(primary.repoRoot);
			expect(relocated.path.startsWith(seatDir)).toBe(true);
			expect(relocated.branch).toBe("tally-wt/live-rpc-ro");
			expect(gitSync(relocated.path, "symbolic-ref", "--short", "HEAD")).toBe("tally-wt/live-rpc-ro");
			expect(gitSync(relocated.path, "rev-parse", "HEAD")).toBe(head);
			expect(lstatSync(join(dirname(relocated.path), "AGENTS.md")).isSymbolicLink()).toBe(true);
			expect(existsSync(join(relocated.path, "..", "pepgent-design", "traces", "manifest.json"))).toBe(true);
			await session.dispose();

			const released = await manager.release({
				repoRoot: primary.repoRoot,
				path: relocated.path,
				head: primary.head,
				baseRef: primary.baseRef,
				localBranch: relocated.backend.kind === "git" ? relocated.branch : null,
				isolation:
					relocated.backend.kind === "ovnfs"
						? {
								kind: "ovnfs",
								checkout: relocated.backend.checkout,
								command: await manager.resolveOvnfsCommand(seatDir, relocated.backend.checkout),
							}
						: { kind: "omp_git" },
			});
			expect(released.ok).toBe(true);
			await manager.discardStale(seatDir);
			expect(existsSync(relocated.path)).toBe(false);
			expect(existsSync(seatDir)).toBe(false);
			expect(existsSync(join(wsDir, "AGENTS.md"))).toBe(true);
			expect(existsSync(join(wsDesign, "traces", "manifest.json"))).toBe(true);
		}, 60_000);
	}
});
