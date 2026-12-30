import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { openOmpRpcSession } from "../src/ports/omp-rpc-host.ts";
import { publishWork } from "../src/ports/published-work.ts";
import type { SeatToolHandlers } from "../src/ports/seat-tools.ts";
import { writeSeatInstructions } from "../src/ports/seat-workspace.ts";
import {
	createWorktreeManager,
	listBranchCheckouts,
	type RefreshedWorktree,
	type WorktreeManager,
	type WorktreeSpec,
} from "../src/ports/worktrees.ts";
import { startMockLlm } from "./mock-llm.ts";

setDefaultTimeout(60_000);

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

function commitFile(cwd: string, file: string, content: string): string {
	writeFileSync(join(cwd, file), content);
	gitSync(cwd, "add", "-A");
	gitSync(cwd, "-c", "commit.gpgsign=false", "commit", "-m", `write ${file}`);
	return gitSync(cwd, "rev-parse", "HEAD");
}

const BRANCH = "tally/acme-app-2";

type KeptSeat = {
	readonly manager: WorktreeManager;
	readonly spec: WorktreeSpec;
	readonly seats: string;
	readonly folder: string;
	readonly path: string;
	readonly repoRoot: string;
	readonly seed: string;
	readonly head: string;
	refresh(): Promise<RefreshedWorktree>;
};

async function keepSeat(name: string, kind: "branch" | "base_readonly"): Promise<KeptSeat> {
	const { remote, seed, head } = makeOrigin(name);
	const dir = join(tempRoot, name);
	const manager = createWorktreeManager(join(dir, "repos"), { ompBin: makeFakeOmp(dir, join(dir, "wt.log")), ovnfsBin: null });
	const target = { repo: { owner: "acme", name: "app" }, targetBase: "main", remoteUrl: remote };
	const spec: WorktreeSpec = kind === "branch" ? { kind, ...target, branchName: BRANCH } : { kind, ...target };
	const seats = join(dir, "seats", "agenda");
	const folder = join(seats, "seat-1");
	const prepared = await manager.prepare(join(folder, "app"), spec, { worktreeDir: folder, keptRoot: seats });
	if (!prepared.ok) throw new Error(prepared.error);
	const { path, repoRoot } = prepared.value;
	return {
		manager,
		spec,
		seats,
		folder,
		path,
		repoRoot,
		seed,
		head,
		async refresh() {
			const refreshed = await manager.refresh({ path, folder }, spec);
			if (!refreshed.ok) throw new Error(JSON.stringify(refreshed.error));
			return refreshed.value;
		},
	};
}

function remoteBranch(seat: KeptSeat): string {
	return gitSync(seat.repoRoot, "ls-remote", "origin", `refs/heads/${BRANCH}`);
}

function advanceMain(seed: string, file: string, content: string): string {
	const commit = commitFile(seed, file, content);
	gitSync(seed, "push", "origin", "main");
	return commit;
}

function makeFakeOmp(dir: string, wtLog: string): string {
	const bin = join(dir, "fake-omp");
	writeFileSync(bin, `#!/bin/sh\nexport FAKE_OMP_WT_LOG='${wtLog}'\nexec bun '${FAKE_OMP}' "$@"\n`);
	chmodSync(bin, 0o755);
	return bin;
}

describe("kept seat folders", () => {
	test("a read-only checkout moves to the new commit and drops leftovers but keeps ignored files", async () => {
		const seat = await keepSeat("kept-readonly", "base_readonly");
		writeFileSync(join(seat.path, "hello.txt"), "edited\n");
		writeFileSync(join(seat.path, "stray.txt"), "stray\n");
		writeFileSync(join(seat.path, "ignored.cache"), "deps\n");
		const next = advanceMain(seat.seed, "hello.txt", "v2\n");

		const refreshed = await seat.refresh();
		expect(refreshed.position).toEqual({ kind: "at_required_commit", commit: next });
		expect(refreshed.worktree).toEqual({
			repoRoot: seat.repoRoot,
			path: seat.path,
			head: next,
			baseRef: "origin/main",
			localBranch: null,
			isolation: { kind: "omp_git" },
		});
		expect(readFileSync(join(seat.path, "hello.txt"), "utf8")).toBe("v2\n");
		expect(existsSync(join(seat.path, "stray.txt"))).toBe(false);
		expect(existsSync(join(seat.path, "ignored.cache"))).toBe(true);
		expect(gitSync(seat.path, "status", "--porcelain")).toBe("");
	});

	test("an index lock left by a killed git process does not block the refresh", async () => {
		const seat = await keepSeat("kept-index-lock", "base_readonly");
		const next = advanceMain(seat.seed, "hello.txt", "v2\n");
		writeFileSync(join(gitSync(seat.path, "rev-parse", "--absolute-git-dir"), "index.lock"), "");
		expect((await seat.refresh()).position).toEqual({ kind: "at_required_commit", commit: next });
	});

	test("a read-only checkout left in the middle of a rebase still moves", async () => {
		const seat = await keepSeat("kept-readonly-rebase", "base_readonly");
		commitFile(seat.path, "hello.txt", "local\n");
		const next = advanceMain(seat.seed, "hello.txt", "v2\n");
		gitSync(seat.repoRoot, "fetch", "origin");
		expect(() => gitSync(seat.path, "rebase", "origin/main")).toThrow();

		expect((await seat.refresh()).position).toEqual({ kind: "at_required_commit", commit: next });
		expect(gitSync(seat.path, "status", "--porcelain")).toBe("");
		expect(gitSync(seat.path, "status")).not.toContain("rebase");
	});

	test("a pull request checkout follows the pull request head", async () => {
		const seat = await keepSeat("kept-pr", "base_readonly");
		gitSync(seat.seed, "checkout", "-b", "feature");
		const prHead = commitFile(seat.seed, "feature.txt", "pr\n");
		gitSync(seat.seed, "push", "origin", "HEAD:refs/pull/7/head");
		const refreshed = await seat.manager.refresh(
			{ path: seat.path, folder: seat.folder },
			{ kind: "pr_readonly", repo: seat.spec.repo, targetBase: "main", prNumber: 7, remoteUrl: seat.spec.remoteUrl ?? null },
		);
		expect(refreshed.ok && refreshed.value.position).toEqual({ kind: "at_required_commit", commit: prHead });
	});

	test("a writing checkout that is only behind fast-forwards and keeps unrelated uncommitted and untracked files", async () => {
		const seat = await keepSeat("kept-behind-dirty", "branch");
		writeFileSync(join(seat.path, "hello.txt"), "edited\n");
		writeFileSync(join(seat.path, "draft.txt"), "draft\n");
		const next = advanceMain(seat.seed, "other.txt", "new\n");

		const refreshed = await seat.refresh();
		expect(refreshed.position).toEqual({
			kind: "local_work_kept",
			requiredCommit: next,
			localHead: next,
			ahead: 0,
			behind: 0,
			dirty: true,
			operation: null,
		});
		expect(readFileSync(join(seat.path, "hello.txt"), "utf8")).toBe("edited\n");
		expect(readFileSync(join(seat.path, "draft.txt"), "utf8")).toBe("draft\n");
		expect(existsSync(join(seat.path, "other.txt"))).toBe(true);
	});

	test("a writing checkout whose edits block the fast-forward stays as it is", async () => {
		const seat = await keepSeat("kept-behind-blocked", "branch");
		writeFileSync(join(seat.path, "hello.txt"), "edited\n");
		const next = advanceMain(seat.seed, "hello.txt", "v2\n");

		expect((await seat.refresh()).position).toEqual({
			kind: "local_work_kept",
			requiredCommit: next,
			localHead: seat.head,
			ahead: 0,
			behind: 1,
			dirty: true,
			operation: null,
		});
		expect(readFileSync(join(seat.path, "hello.txt"), "utf8")).toBe("edited\n");
	});

	test("unpushed commits survive, on the branch and on a detached head, whether or not the remote moved", async () => {
		const seat = await keepSeat("kept-unpushed", "branch");
		const first = commitFile(seat.path, "work.txt", "one\n");
		const ahead = {
			kind: "local_work_kept",
			requiredCommit: seat.head,
			localHead: first,
			ahead: 1,
			behind: 0,
			dirty: false,
			operation: null,
		} as const;
		expect((await seat.refresh()).position).toEqual(ahead);

		gitSync(seat.path, "checkout", "--detach");
		const second = commitFile(seat.path, "work.txt", "two\n");
		expect((await seat.refresh()).position).toEqual({ ...ahead, localHead: second, ahead: 2 });
		expect(gitSync(seat.path, "symbolic-ref", "--short", "HEAD")).toBe(BRANCH);

		const next = advanceMain(seat.seed, "other.txt", "new\n");
		expect((await seat.refresh()).position).toEqual({ ...ahead, requiredCommit: next, localHead: second, ahead: 2, behind: 1 });
		expect(gitSync(seat.path, "rev-parse", "HEAD")).toBe(second);
	});

	test("commits on the branch are not dropped when the head was left elsewhere", async () => {
		const seat = await keepSeat("kept-head-elsewhere", "branch");
		const work = commitFile(seat.path, "work.txt", "one\n");
		gitSync(seat.path, "checkout", "--detach", "origin/main");

		const refreshed = await seat.refresh();
		expect(refreshed.worktree.head).toBe(work);
		expect(gitSync(seat.path, "symbolic-ref", "--short", "HEAD")).toBe(BRANCH);
	});

	test("pushed work moves to a remote branch that was rebased with equal patches or reset", async () => {
		const seat = await keepSeat("kept-landed", "branch");
		const work = commitFile(seat.path, "work.txt", "one\n");
		gitSync(seat.path, "push", "origin", `HEAD:refs/heads/${BRANCH}`);
		advanceMain(seat.seed, "other.txt", "new\n");
		gitSync(seat.seed, "fetch", "origin");
		gitSync(seat.seed, "checkout", "-b", "rebased", `origin/${BRANCH}`);
		gitSync(seat.seed, "rebase", "main");
		const rebased = gitSync(seat.seed, "rev-parse", "HEAD");
		expect(rebased).not.toBe(work);
		gitSync(seat.seed, "push", "--force", "origin", `HEAD:refs/heads/${BRANCH}`);
		gitSync(seat.repoRoot, "update-ref", "-d", `refs/remotes/origin/${BRANCH}`);
		expect((await seat.refresh()).position).toEqual({ kind: "at_required_commit", commit: rebased });

		const replaced = commitFile(seat.seed, "work.txt", "rewritten\n");
		gitSync(seat.seed, "push", "--force", "origin", `HEAD:refs/heads/${BRANCH}`);
		expect((await seat.refresh()).position).toEqual({ kind: "at_required_commit", commit: replaced });
		gitSync(seat.seed, "push", "--force", "origin", `main:refs/heads/${BRANCH}`);
		expect((await seat.refresh()).position).toEqual({ kind: "at_required_commit", commit: gitSync(seat.seed, "rev-parse", "main") });
	});

	test("a folder whose work was published moves to another branch without taking the old commits along", async () => {
		const seat = await keepSeat("kept-other-branch", "branch");
		const work = commitFile(seat.path, "work.txt", "one\n");
		expect(await publishWork(seat.path, BRANCH, "unused")).toEqual({ ok: true, value: { commit: work } });
		gitSync(seat.seed, "push", "origin", `:refs/heads/${BRANCH}`);
		gitSync(seat.seed, "checkout", "-b", "feature-x");
		const required = commitFile(seat.seed, "feature.txt", "x\n");
		gitSync(seat.seed, "push", "origin", "feature-x");

		const spec: WorktreeSpec = { ...seat.spec, kind: "branch", branchName: "feature-x" };
		const refreshed = await seat.manager.refresh({ path: seat.path, folder: seat.folder }, spec);
		expect(refreshed.ok && refreshed.value.position).toEqual({ kind: "at_required_commit", commit: required });
		expect(gitSync(seat.path, "symbolic-ref", "--short", "HEAD")).toBe("feature-x");
		expect(await listBranchCheckouts(seat.seats)).toMatchObject([{ branch: "feature-x" }]);
		expect(await seat.manager.discardStale(seat.seats)).toEqual([]);
		expect(remoteBranch(seat)).toBe("");
	});

	test("a rebase in progress is left untouched", async () => {
		const seat = await keepSeat("kept-rebase", "branch");
		commitFile(seat.path, "hello.txt", "local\n");
		const next = advanceMain(seat.seed, "hello.txt", "v2\n");
		gitSync(seat.repoRoot, "fetch", "origin");
		expect(() => gitSync(seat.path, "rebase", "origin/main")).toThrow();
		writeFileSync(join(seat.path, "hello.txt"), "half resolved\n");

		const { position } = await seat.refresh();
		expect(position).toMatchObject({ kind: "local_work_kept", requiredCommit: next, dirty: true, operation: "rebase" });
		expect(readFileSync(join(seat.path, "hello.txt"), "utf8")).toBe("half resolved\n");
		gitSync(seat.path, "add", "-A");
		gitSync(seat.path, "-c", "core.editor=true", "rebase", "--continue");
		expect(gitSync(seat.path, "symbolic-ref", "--short", "HEAD")).toBe(BRANCH);
	});

	test("a new checkout takes the branch from a kept folder, which keeps its commit and files, and can take it back", async () => {
		const seat = await keepSeat("kept-handover", "branch");
		const work = commitFile(seat.path, "work.txt", "one\n");
		writeFileSync(join(seat.path, "hello.txt"), "edited\n");
		const other = join(dirname(dirname(seat.seats)), "worktrees", "seat-2");

		const refused = await seat.manager.prepare(join(other, "app"), seat.spec, { worktreeDir: other });
		expect(refused.ok).toBe(false);

		const take = async () => {
			const prepared = await seat.manager.prepare(join(other, "app"), seat.spec, { worktreeDir: other, keptRoot: seat.seats });
			if (!prepared.ok) throw new Error(prepared.error);
			return prepared.value;
		};
		const taken = await take();
		expect(gitSync(taken.path, "symbolic-ref", "--short", "HEAD")).toBe(BRANCH);
		expect(gitSync(seat.path, "rev-parse", "HEAD")).toBe(work);
		expect(gitSync(seat.path, "status", "--porcelain")).toBe("M hello.txt");

		const busy = await seat.manager.refresh({ path: seat.path, folder: seat.folder }, seat.spec);
		expect(busy.ok ? null : busy.error.kind).toBe("failed");

		await seat.manager.release(taken);
		expect((await seat.refresh()).position).toMatchObject({ kind: "local_work_kept", localHead: work, ahead: 1, dirty: true });
		expect(gitSync(seat.path, "symbolic-ref", "--short", "HEAD")).toBe(BRANCH);

		const retaken = await take();
		expect(await seat.manager.discardStale(seat.seats)).toEqual([
			{ folder: seat.folder, path: seat.path, repo: "acme/app", branch: BRANCH, reason: expect.stringContaining("not on branch") },
		]);
		expect(gitSync(seat.path, "rev-parse", "HEAD")).toBe(work);
		expect(remoteBranch(seat)).toBe("");
		expect(gitSync(seat.repoRoot, "rev-parse", "--verify", `refs/heads/${BRANCH}`)).toBe(retaken.head);
	});

	test("a kept folder with nothing unpublished gives the branch up and is discarded without a push", async () => {
		const seat = await keepSeat("kept-handover-clean", "branch");
		const other = join(seat.seats, "seat-2");
		const taken = await seat.manager.prepare(join(other, "app"), seat.spec, { worktreeDir: other, keptRoot: seat.seats });
		if (!taken.ok) throw new Error(taken.error);
		expect(await listBranchCheckouts(seat.seats)).toEqual([{ folder: other, path: taken.value.path, repo: "acme/app", branch: BRANCH }]);
		expect(await seat.manager.discardStale(seat.folder)).toEqual([]);
		expect(existsSync(seat.folder)).toBe(false);
		expect(remoteBranch(seat)).toBe("");
		expect(gitSync(taken.value.path, "symbolic-ref", "--short", "HEAD")).toBe(BRANCH);
	});

	test("discarding publishes leftovers first and then deletes the folder", async () => {
		const seat = await keepSeat("discard-publishes", "branch");
		const work = commitFile(seat.path, "work.txt", "one\n");
		writeFileSync(join(seat.path, "draft.txt"), "draft\n");
		writeFileSync(join(gitSync(seat.path, "rev-parse", "--absolute-git-dir"), "index.lock"), "");

		expect(await seat.manager.discardStale(seat.seats)).toEqual([]);
		expect(existsSync(seat.seats)).toBe(false);
		gitSync(seat.seed, "fetch", "origin");
		expect(gitSync(seat.seed, "show", `origin/${BRANCH}:draft.txt`)).toBe("draft");
		expect(gitSync(seat.seed, "rev-parse", `origin/${BRANCH}^`)).toBe(work);
		expect(gitSync(seat.repoRoot, "branch", "--list", BRANCH)).toBe("");
	});

	test("discarding a folder whose branch was landed and deleted neither keeps it nor pushes the branch again", async () => {
		const seat = await keepSeat("discard-landed", "branch");
		const work = commitFile(seat.path, "work.txt", "one\n");
		expect(await publishWork(seat.path, BRANCH, "unused")).toEqual({ ok: true, value: { commit: work } });
		gitSync(seat.seed, "push", "origin", `:refs/heads/${BRANCH}`);
		advanceMain(seat.seed, "work.txt", "landed and changed since\n");
		gitSync(seat.repoRoot, "fetch", "--prune", "origin");

		expect(await seat.manager.discardStale(seat.seats)).toEqual([]);
		expect(existsSync(seat.seats)).toBe(false);
		expect(remoteBranch(seat)).toBe("");
	});

	test("a checkout whose cleanup fails is kept with the reason; a read-only one is removed all the same", async () => {
		for (const kind of ["branch", "base_readonly"] as const) {
			const seat = await keepSeat(`discard-fails-${kind}`, kind);
			const lock = `${seat.repoRoot}.lock`;
			rmSync(lock);
			mkdirSync(lock);
			const kept = { folder: seat.folder, path: seat.path, repo: "acme/app", branch: BRANCH, reason: expect.stringContaining("EISDIR") };
			expect(await seat.manager.discardStale(seat.seats)).toEqual(kind === "branch" ? [kept] : []);
			expect(existsSync(seat.path)).toBe(kind === "branch");
			rmSync(lock, { recursive: true });
			expect(await seat.manager.discardStale(seat.seats)).toEqual([]);
			expect(existsSync(seat.seats)).toBe(false);
		}
	});

	test("branch checkouts are listed per folder, also with a detached head or a rebase in progress, and read-only ones are not", async () => {
		const seat = await keepSeat("list-checkouts", "branch");
		const listed = [{ folder: seat.folder, path: seat.path, repo: "acme/app", branch: BRANCH }];
		const companions = join(seat.folder, "companions");
		const companion = await seat.manager.prepare(
			join(companions, "acme__app"),
			{ kind: "base_readonly", repo: seat.spec.repo, targetBase: "main", remoteUrl: seat.spec.remoteUrl ?? null },
			{ worktreeDir: companions },
		);
		expect(companion.ok).toBe(true);
		commitFile(seat.path, "hello.txt", "local\n");
		gitSync(seat.path, "checkout", "--detach");
		expect(await listBranchCheckouts(dirname(seat.seats))).toEqual(listed);

		gitSync(seat.path, "checkout", BRANCH);
		advanceMain(seat.seed, "hello.txt", "v2\n");
		gitSync(seat.repoRoot, "fetch", "origin");
		expect(() => gitSync(seat.path, "rebase", "origin/main")).toThrow();
		expect(await listBranchCheckouts(seat.seats)).toEqual(listed);
		expect(await listBranchCheckouts(join(seat.seats, "absent"))).toEqual([]);
	});

	test("a kept folder in the middle of a rebase also gives the branch up", async () => {
		const seat = await keepSeat("kept-handover-rebase", "branch");
		commitFile(seat.path, "hello.txt", "local\n");
		advanceMain(seat.seed, "hello.txt", "v2\n");
		gitSync(seat.repoRoot, "fetch", "origin");
		expect(() => gitSync(seat.path, "rebase", "origin/main")).toThrow();
		writeFileSync(join(seat.path, "hello.txt"), "half resolved\n");

		const folder = join(seat.seats, "seat-2");
		const taken = await seat.manager.prepare(join(folder, "app"), seat.spec, { worktreeDir: folder, keptRoot: seat.seats });
		expect(taken.ok).toBe(true);
		expect(readFileSync(join(seat.path, "hello.txt"), "utf8")).toBe("half resolved\n");
	});

	test("reports a folder that is gone or no longer a checkout as missing and an unreachable remote as failed", async () => {
		const seat = await keepSeat("kept-missing", "branch");
		const kept = { path: seat.path, folder: seat.folder };
		gitSync(seat.repoRoot, "remote", "set-url", "origin", join(tempRoot, "nowhere.git"));
		const unreachable = await seat.manager.refresh(kept, seat.spec);
		expect(unreachable.ok ? null : unreachable.error.kind).toBe("failed");
		rmSync(join(seat.path, ".git"));
		const broken = await seat.manager.refresh(kept, seat.spec);
		expect(broken.ok ? null : broken.error.kind).toBe("missing");
		rmSync(seat.path, { recursive: true });
		const gone = await seat.manager.refresh(kept, seat.spec);
		expect(gone.ok ? null : gone.error.kind).toBe("missing");
	});

	test("discarding the agenda keeps an unfinished rebase and removes the rest once it is aborted and published", async () => {
		const seat = await keepSeat("kept-discard", "branch");
		const companions = join(seat.folder, "companions");
		const companion = await seat.manager.prepare(
			join(companions, "acme__app"),
			{ kind: "base_readonly", repo: seat.spec.repo, targetBase: "main", remoteUrl: seat.spec.remoteUrl ?? null },
			{ worktreeDir: companions },
		);
		expect(companion.ok).toBe(true);
		const sibling = join(tempRoot, "kept-discard", "sibling");
		mkdirSync(sibling);
		writeFileSync(join(sibling, "keep.txt"), "keep\n");
		symlinkSync(sibling, join(seat.folder, "sibling"));
		commitFile(seat.path, "hello.txt", "local\n");
		advanceMain(seat.seed, "hello.txt", "v2\n");
		gitSync(seat.repoRoot, "fetch", "origin");
		expect(() => gitSync(seat.path, "rebase", "origin/main")).toThrow();

		expect(await seat.manager.discardStale(seat.seats)).toEqual([
			{ folder: seat.folder, path: seat.path, repo: "acme/app", branch: BRANCH, reason: expect.stringContaining("rebase is unfinished") },
		]);
		expect(existsSync(companions)).toBe(false);
		expect(gitSync(seat.path, "status")).toContain("rebas");

		gitSync(seat.path, "rebase", "--abort");
		expect(await seat.manager.discardStale(seat.seats)).toEqual([]);
		expect(existsSync(seat.seats)).toBe(false);
		expect(existsSync(join(sibling, "keep.txt"))).toBe(true);
		expect(gitSync(seat.repoRoot, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
		expect(gitSync(seat.repoRoot, "branch", "--list", BRANCH)).toBe("");
	});
});

describe("seat instruction file", () => {
	const seat = (name: string, repoFiles: readonly string[], workspaceFiles: readonly string[]) => {
		const folder = join(tempRoot, `instructions-${name}`, "seat");
		const checkout = join(folder, "app");
		const workspace = join(tempRoot, `instructions-${name}`, "my ws");
		mkdirSync(checkout, { recursive: true });
		mkdirSync(workspace, { recursive: true });
		for (const file of repoFiles) writeFileSync(join(checkout, file), "repo\n");
		for (const file of workspaceFiles) writeFileSync(join(workspace, file), "workspace\n");
		return { folder, checkout, workspace, file: join(folder, "CLAUDE.md") };
	};

	test("imports the workspace file and a repository AGENTS.md that has no CLAUDE.md beside it", async () => {
		const s = seat("agents-only", ["AGENTS.md"], ["AGENTS.md"]);
		await writeSeatInstructions(s.folder, s.checkout, s.workspace);
		expect(readFileSync(s.file, "utf8")).toBe(
			`@${s.workspace.replace("my ws", "my\\ ws")}/AGENTS.md\n\n@${join(s.checkout, "AGENTS.md")}\n`,
		);
	});

	test("leaves a repository CLAUDE.md to load on its own", async () => {
		const s = seat("own-claude", ["AGENTS.md", "CLAUDE.md"], ["AGENTS.md"]);
		await writeSeatInstructions(s.folder, s.checkout, s.workspace);
		expect(readFileSync(s.file, "utf8")).not.toContain(s.checkout);
	});

	test("replaces an old link without writing through it, and removes the file when nothing is left to import", async () => {
		const s = seat("old-link", ["AGENTS.md"], ["CLAUDE.md"]);
		symlinkSync(join(s.workspace, "CLAUDE.md"), s.file);
		await writeSeatInstructions(s.folder, s.checkout, s.workspace);
		expect(readFileSync(join(s.workspace, "CLAUDE.md"), "utf8")).toBe("workspace\n");
		expect(lstatSync(s.file).isSymbolicLink()).toBe(false);
		rmSync(join(s.checkout, "AGENTS.md"));
		await writeSeatInstructions(s.folder, s.checkout, null);
		expect(existsSync(s.file)).toBe(false);
	});
});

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
		const { remote, seed, head } = makeOrigin("ovnfs-mode");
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

		const pushed = commitFile(prepared.value.path, "work.txt", "one\n");
		gitSync(prepared.value.path, "push", "origin", "HEAD:refs/heads/tally/acme-app-9");
		gitSync(seed, "fetch", "origin");
		gitSync(seed, "checkout", "-b", "next", pushed);
		const next = commitFile(seed, "work.txt", "two\n");
		gitSync(seed, "push", "origin", "HEAD:refs/heads/tally/acme-app-9");
		const refreshed = await manager.refresh(
			{ path: prepared.value.path, folder: wtDir },
			{
				kind: "branch",
				repo: { owner: "acme", name: "app" },
				targetBase: "main",
				branchName: "tally/acme-app-9",
				remoteUrl: remote,
			},
		);
		expect(refreshed).toEqual({
			ok: true,
			value: { worktree: { ...prepared.value, head: next }, position: { kind: "at_required_commit", commit: next } },
		});
		expect(await listBranchCheckouts(join(dir, "worktrees"))).toEqual([
			{ folder: wtDir, path: prepared.value.path, repo: "acme/app", branch: "tally/acme-app-9" },
		]);
		commitFile(prepared.value.path, "work.txt", "three\n");
		gitSync(prepared.value.path, "remote", "set-url", "origin", join(dir, "nowhere.git"));
		expect(await manager.discardStale(wtDir)).toEqual([
			{
				folder: wtDir,
				path: prepared.value.path,
				repo: "acme/app",
				branch: "tally/acme-app-9",
				reason: expect.stringContaining("git fetch failed"),
			},
		]);
		expect(existsSync(prepared.value.path)).toBe(true);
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

	if (Bun.which("omp") !== null) {
		test("live omp integration: host prepare uses real omp worktree add (APFS clone) and omp RPC keeps --session-dir without /wt", async () => {
			const { remote, head } = makeOrigin("real-omp-wt");
			const dir = join(tempRoot, "real-omp-wt");
			const manager = createWorktreeManager(join(dir, "repos"));
			const wtDir = join(dir, "worktrees", "agenda-live");

			const seedPath = join(wtDir, "seat-seed");
			const seeded = await manager.prepare(
				seedPath,
				{ kind: "base_readonly", repo: { owner: "acme", name: "app" }, targetBase: "main", remoteUrl: remote },
				{ worktreeDir: wtDir },
			);
			expect(seeded.ok).toBe(true);
			if (!seeded.ok) return;
			writeFileSync(join(seeded.value.repoRoot, "ignored.cache"), "apfs-carried\n");
			expect((await manager.release(seeded.value)).ok).toBe(true);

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
				waitUpstream: refuse,
				escalate: refuse,
			};
			const seatDir = join(wtDir, "seat-live-siblings");
			const wsDir = join(dir, "live-workspace");
			const wsDesign = join(wsDir, "acme-design");
			mkdirSync(join(wsDesign, "traces"), { recursive: true });
			writeFileSync(join(wsDir, "AGENTS.md"), "# live workspace\n");
			writeFileSync(join(wsDesign, "traces", "manifest.json"), '{"ok":true}\n');
			gitSync(wsDesign, "init", "-b", "main");
			gitSync(wsDesign, "remote", "add", "origin", "https://github.com/acme/design.git");
			await manager.linkWorkspaceSiblings(seatDir, {
				currentRepo: { owner: "acme", name: "app" },
				workspace: wsDir,
				skipNames: new Set(["app"]),
			});
			const preparedOmp = await manager.prepare(
				join(seatDir, "app"),
				{ kind: "base_readonly", repo: { owner: "acme", name: "app" }, targetBase: "main", remoteUrl: remote },
				{ worktreeDir: seatDir },
			);
			expect(preparedOmp.ok).toBe(true);
			if (!preparedOmp.ok) return;
			const sessionsDir = join(dir, "sessions");
			const llm = startMockLlm(dir, []);
			const ompOpened = await openOmpRpcSession({
				harness: { kind: "omp", profile: "tally" },
				role: "review",
				cwd: preparedOmp.value.path,
				sessionDir: sessionsDir,
				seatId: "seat-live-rpc",
				worktreeDir: seatDir,
				handlers,
				env: { ...llm.env, ACME_DESIGN_DIR: wsDesign },
			});
			expect(ompOpened.ok).toBe(true);
			if (!ompOpened.ok) return;
			const session = ompOpened.value;
			expect(session.pid()).toBeGreaterThan(0);
			const realSessionsDir = realpathSync(sessionsDir);
			const sessionFile = session.sessionFile();
			expect(sessionFile).not.toBeNull();
			if (sessionFile !== null) {
				expect(sessionFile.startsWith(realSessionsDir)).toBe(true);
			}
			expect(preparedOmp.value.path).not.toBe(preparedOmp.value.repoRoot);
			expect(preparedOmp.value.path.startsWith(seatDir)).toBe(true);
			expect(gitSync(preparedOmp.value.path, "rev-parse", "HEAD")).toBe(head);
			expect(lstatSync(join(dirname(preparedOmp.value.path), "AGENTS.md")).isSymbolicLink()).toBe(true);
			expect(existsSync(join(preparedOmp.value.path, "..", "acme-design", "traces", "manifest.json"))).toBe(true);
			await session.dispose();
			llm.stop();

			const released = await manager.release(preparedOmp.value);
			expect(released.ok).toBe(true);
			await manager.discardStale(seatDir);
			expect(existsSync(preparedOmp.value.path)).toBe(false);
			expect(existsSync(seatDir)).toBe(false);
			expect(existsSync(join(wsDir, "AGENTS.md"))).toBe(true);
			expect(existsSync(join(wsDesign, "traces", "manifest.json"))).toBe(true);
		}, 60_000);
	}
});
