import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SUSPENDED_MANIFEST, SUSPENDED_OVERLAY_PATCH } from "../src/domain/collision.ts";
import type { Result } from "../src/domain/model.ts";
import {
	type ActiveSeatWorktree,
	applySuspendedOverlay,
	type CollisionPortError,
	captureSuspendedOverlay,
	collectWorktreeTouchSet,
	probeEphemeralMergeConflict,
	scanActiveWorktreeCollisions,
} from "../src/ports/collision.ts";

const HERMETIC = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", XDG_CONFIG_HOME: "/dev/null" };
const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
Object.assign(env, HERMETIC, {
	GIT_AUTHOR_NAME: "test",
	GIT_AUTHOR_EMAIL: "test@local",
	GIT_COMMITTER_NAME: "test",
	GIT_COMMITTER_EMAIL: "test@local",
});

function git(cwd: string, ...args: string[]): string {
	const run = Bun.spawnSync(["git", "-C", cwd, ...args], { env });
	if (run.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${run.stderr.toString()}`);
	return run.stdout.toString().trim();
}

function value<T>(result: Result<T, CollisionPortError>): T {
	if (!result.ok) throw new Error(JSON.stringify(result.error));
	return result.value;
}

const shared = (changes: Record<number, string> = {}) =>
	`${Array.from({ length: 12 }, (_, line) => changes[line] ?? `line ${line + 1}`).join("\n")}\n`;

type Fixture = { root: string; bare: string; base: string };
async function fixture(): Promise<Fixture> {
	const root = await mkdtemp("/tmp/dispatch-collision-"),
		seed = join(root, "seed"),
		bare = join(root, "repo.git");
	await mkdir(seed);
	await writeFile(join(seed, "shared.txt"), shared());
	await writeFile(join(seed, "a.txt"), "alpha\n");
	await writeFile(join(seed, "b.txt"), "beta\n");
	await writeFile(join(seed, ".gitignore"), "*.log\n");
	git(seed, "init", "--quiet", "-b", "main");
	git(seed, "add", "--all");
	git(seed, "commit", "--quiet", "-m", "seed");
	git(root, "clone", "--bare", "--quiet", seed, bare);
	return { root, bare, base: git(bare, "rev-parse", "refs/heads/main") };
}

function seat(f: Fixture, name: string): string {
	const path = join(f.root, "seats", name);
	git(f.bare, "worktree", "add", "--detach", "--quiet", path, f.base);
	return path;
}

const entry = (ticketId: string, startedAt: number, worktree: string): ActiveSeatWorktree => ({
	ticketId,
	role: "owner",
	revision: 1,
	state: "Coding",
	startedAt,
	worktree,
	base: "main",
});

async function contents(worktree: string): Promise<Record<string, string>> {
	const files: Record<string, string> = {};
	for (const path of [...new Bun.Glob("**/*").scanSync({ cwd: worktree, dot: true })].sort())
		if (path !== ".git")
			files[path] = createHash("sha256")
				.update(await readFile(join(worktree, path)))
				.digest("hex");
	return files;
}

async function fingerprint(f: Fixture, worktree: string) {
	return {
		head: git(worktree, "rev-parse", "HEAD"),
		refs: git(f.bare, "for-each-ref", "--format=%(refname) %(objectname)"),
		index: createHash("sha256")
			.update(await readFile(git(worktree, "rev-parse", "--path-format=absolute", "--git-path", "index")))
			.digest("hex"),
		files: await contents(worktree),
	};
}

async function within(work: (f: Fixture) => Promise<void>): Promise<void> {
	const f = await fixture();
	try {
		await work(f);
	} finally {
		await rm(f.root, { recursive: true, force: true });
	}
}

describe("parallel seat worktree collisions", () => {
	const saved = Object.fromEntries(Object.keys(HERMETIC).map((key) => [key, process.env[key]]));
	beforeAll(() => {
		Object.assign(process.env, HERMETIC);
	});
	afterAll(() => {
		for (const [key, previous] of Object.entries(saved))
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
	});

	test(
		"a touch set gathers unstaged, staged, committed and untracked paths and leaves ignored files out",
		() =>
			within(async (f) => {
				const w = seat(f, "touch");
				await writeFile(join(w, "a.txt"), "alpha committed\n");
				git(w, "commit", "--quiet", "--all", "-m", "seat commit");
				await mkdir(join(w, "moved"));
				git(w, "mv", "b.txt", "moved/b.txt");
				await writeFile(join(w, "shared.txt"), shared({ 3: "line 4 edited" }));
				await mkdir(join(w, "notes"));
				await writeFile(join(w, "notes", "new.md"), "draft\n");
				await writeFile(join(w, "debug.log"), "ignored\n");
				expect(await collectWorktreeTouchSet(w, "main")).toEqual({
					ok: true,
					value: ["a.txt", "b.txt", "moved/b.txt", "notes/new.md", "shared.txt"],
				});
				expect(await collectWorktreeTouchSet(w)).toEqual({ ok: true, value: ["b.txt", "moved/b.txt", "notes/new.md", "shared.txt"] });
			}),
		60_000,
	);

	test(
		"seats touching disjoint files all keep running",
		() =>
			within(async (f) => {
				const a = seat(f, "a"),
					b = seat(f, "b");
				await writeFile(join(a, "a.txt"), "alpha from A\n");
				await writeFile(join(b, "b.txt"), "beta from B\n");
				await mkdir(join(b, "c"));
				await writeFile(join(b, "c", "new.txt"), "new\n");
				const scan = value(await scanActiveWorktreeCollisions([entry("A", 1, a), entry("B", 2, b)], { at: 50, evidence: "merge-probes" }));
				expect(scan.touchSets.map((set) => [set.ticketId, set.head, set.paths])).toEqual([
					["A", f.base, ["a.txt"]],
					["B", f.base, ["b.txt", "c/new.txt"]],
				]);
				expect(scan.report).toEqual({ running: ["A", "B"], collisions: [], suspended: [] });
				expect(scan.merges).toEqual([]);
			}),
		60_000,
	);

	test(
		"seats editing one file keep the earlier seat running and suspend the later one with merge evidence",
		() =>
			within(async (f) => {
				const a = seat(f, "a"),
					b = seat(f, "b");
				await writeFile(join(a, "shared.txt"), shared({ 0: "line 1 from A" }));
				await writeFile(join(b, "shared.txt"), shared({ 0: "line 1 from B" }));
				await writeFile(join(b, "b.txt"), "beta from B\n");
				const scan = value(await scanActiveWorktreeCollisions([entry("B", 2, b), entry("A", 1, a)], { at: 99, evidence: "merge-probes" }));
				expect(scan.report.running).toEqual(["A"]);
				expect(scan.report.collisions).toEqual([{ leader: "A", follower: "B", paths: ["shared.txt"] }]);
				expect(scan.report.suspended).toEqual([
					{
						kind: "SuspendedOnGraph",
						ticketId: "B",
						role: "owner",
						revision: 1,
						resumeState: "Coding",
						base: f.base,
						leader: "A",
						conflictPaths: ["shared.txt"],
						touched: ["b.txt", "shared.txt"],
						overlayPatch: SUSPENDED_OVERLAY_PATCH,
						suspendedAt: 99,
					},
				]);
				expect(scan.merges).toEqual([
					{ leader: "A", follower: "B", probe: { kind: "conflict", base: f.base, tree: expect.any(String), paths: ["shared.txt"] } },
				]);
			}),
		60_000,
	);

	test("seats of different repositories never collide on equal paths", async () => {
		const f = await fixture(),
			g = await fixture();
		try {
			const a = seat(f, "a"),
				x = seat(g, "x");
			await writeFile(join(a, "shared.txt"), shared({ 0: "line 1 from A" }));
			await writeFile(join(x, "shared.txt"), shared({ 0: "line 1 from X" }));
			const scan = value(await scanActiveWorktreeCollisions([entry("A", 2, a), entry("X", 1, x)], { at: 0, evidence: "merge-probes" }));
			expect([...scan.report.running].sort()).toEqual(["A", "X"]);
			expect(scan.report.collisions).toEqual([]);
			expect(scan.report.suspended).toEqual([]);
			expect(scan.merges).toEqual([]);
		} finally {
			await rm(f.root, { recursive: true, force: true });
			await rm(g.root, { recursive: true, force: true });
		}
	}, 60_000);

	test(
		"edits to one region of a file are a merge conflict, and probing leaves both worktrees untouched",
		() =>
			within(async (f) => {
				const a = seat(f, "a"),
					b = seat(f, "b");
				await writeFile(join(a, "a.txt"), "alpha committed by A\n");
				git(a, "commit", "--quiet", "--all", "-m", "A commit");
				await writeFile(join(a, "shared.txt"), shared({ 4: "line 5 from A" }));
				await writeFile(join(b, "shared.txt"), shared({ 4: "line 5 from B" }));
				git(b, "add", "shared.txt");
				const before = [await fingerprint(f, a), await fingerprint(f, b)];
				expect(value(await probeEphemeralMergeConflict(a, b, "main"))).toEqual({
					kind: "conflict",
					base: f.base,
					tree: expect.any(String),
					paths: ["shared.txt"],
				});
				expect([await fingerprint(f, a), await fingerprint(f, b)]).toEqual(before);
			}),
		60_000,
	);

	test(
		"edits to distant lines of one file merge cleanly with untracked files, and probing leaves both worktrees untouched",
		() =>
			within(async (f) => {
				const a = seat(f, "a"),
					b = seat(f, "b");
				await writeFile(join(a, "shared.txt"), shared({ 0: "line 1 from A" }));
				await writeFile(join(b, "shared.txt"), shared({ 11: "line 12 from B" }));
				await writeFile(join(b, "added.txt"), "untracked in B\n");
				const before = [await fingerprint(f, a), await fingerprint(f, b)];
				const probe = value(await probeEphemeralMergeConflict(a, b, "main"));
				expect(probe).toEqual({ kind: "clean", base: f.base, tree: expect.any(String) });
				expect(`${git(a, "cat-file", "blob", `${probe.tree}:shared.txt`)}\n`).toBe(shared({ 0: "line 1 from A", 11: "line 12 from B" }));
				expect(git(a, "cat-file", "blob", `${probe.tree}:added.txt`)).toBe("untracked in B");
				expect([await fingerprint(f, a), await fingerprint(f, b)]).toEqual(before);
			}),
		60_000,
	);

	test(
		"a suspended follower's overlay restores its exact files in another worktree and refuses a second application",
		() =>
			within(async (f) => {
				const leader = seat(f, "leader"),
					follower = seat(f, "follower"),
					target = seat(f, "target");
				await writeFile(join(leader, "shared.txt"), shared({ 11: "line 12 from leader" }));
				await writeFile(join(follower, "b.txt"), "beta committed by follower\n");
				git(follower, "commit", "--quiet", "--all", "-m", "follower commit");
				await writeFile(join(follower, "shared.txt"), shared({ 0: "line 1 from follower" }));
				await unlink(join(follower, "a.txt"));
				await mkdir(join(follower, "notes"));
				await writeFile(join(follower, "notes", "plan.md"), "untracked plan\n");
				await writeFile(join(follower, "blob.bin"), new Uint8Array([0, 1, 2, 255, 0, 10, 13, 128]));
				const scan = value(
					await scanActiveWorktreeCollisions([entry("L", 1, leader), entry("F", 2, follower)], { at: 7, evidence: "touch-sets" }),
				);
				expect(scan.report.running).toEqual(["L"]);
				const suspended = scan.report.suspended[0]!;
				const before = await fingerprint(f, follower);
				const overlay = join(f.root, "overlays", "F");
				const manifest = value(await captureSuspendedOverlay(follower, overlay, suspended));
				expect(manifest).toEqual(suspended);
				expect(manifest.touched).toEqual(["a.txt", "b.txt", "blob.bin", "notes/plan.md", "shared.txt"]);
				expect(JSON.parse(await readFile(join(overlay, SUSPENDED_MANIFEST), "utf8"))).toEqual(manifest);
				expect((await readdir(overlay)).sort()).toEqual([SUSPENDED_OVERLAY_PATCH, SUSPENDED_MANIFEST].sort());
				expect(await fingerprint(f, follower)).toEqual(before);

				expect(await applySuspendedOverlay(target, overlay)).toEqual({ ok: true, value: manifest });
				const restored = await contents(target);
				expect(restored).toEqual(await contents(follower));
				expect(await applySuspendedOverlay(target, overlay)).toMatchObject({
					ok: false,
					error: { kind: "patch-rejected", patch: join(overlay, SUSPENDED_OVERLAY_PATCH), target },
				});
				expect(await contents(target)).toEqual(restored);

				const broken = join(f.root, "overlays", "broken");
				await mkdir(broken);
				await writeFile(join(broken, SUSPENDED_MANIFEST), JSON.stringify({ ...manifest, kind: "Running" }));
				expect(await applySuspendedOverlay(target, broken)).toMatchObject({
					ok: false,
					error: { kind: "manifest-invalid", path: join(broken, SUSPENDED_MANIFEST) },
				});
			}),
		60_000,
	);
});
