import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktreeManager } from "../src/ports/worktrees.ts";

const tempRoot = mkdtempSync(join(tmpdir(), "tally-conductor-wt-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

function gitSync(cwd: string, ...args: string[]): string {
	const r = Bun.spawnSync(["git", "-C", cwd, ...args]);
	if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
	return r.stdout.toString().trim();
}

describe("bare-cache worktree manager", () => {
	test("clones bare cache, creates missing tree buffer branch on remote, and guarantees origin/<targetBase> exists", async () => {
		const remoteBare = join(tempRoot, "origin.git");
		const seed = join(tempRoot, "seed");
		mkdirSync(remoteBare, { recursive: true });
		mkdirSync(seed, { recursive: true });
		gitSync(remoteBare, "init", "--bare", "-b", "main");
		gitSync(seed, "init", "-b", "main");
		gitSync(seed, "config", "user.name", "t");
		gitSync(seed, "config", "user.email", "t@example.com");
		gitSync(seed, "config", "commit.gpgsign", "false");
		writeFileSync(join(seed, "hello.txt"), "v1\n");
		gitSync(seed, "add", "-A");
		gitSync(seed, "commit", "-m", "init");
		gitSync(seed, "remote", "add", "origin", remoteBare);
		gitSync(seed, "push", "-u", "origin", "main");

		const manager = createWorktreeManager(join(tempRoot, "repos"));
		const wtPath = join(tempRoot, "worktrees", "seat-1");
		const prepared = await manager.prepare(wtPath, {
			kind: "branch",
			repo: { owner: "acme", name: "app" },
			targetBase: "tree/acme-app-1",
			branchName: "tally/acme-app-2",
			remoteUrl: remoteBare,
		});
		expect(prepared.ok).toBe(true);
		if (!prepared.ok) return;
		expect(prepared.value.baseRef).toBe("origin/tree/acme-app-1");
		expect(gitSync(wtPath, "rev-parse", "--verify", "origin/tree/acme-app-1")).toBe(prepared.value.head);
		expect(gitSync(wtPath, "symbolic-ref", "--short", "HEAD")).toBe("tally/acme-app-2");

		const released = await manager.release(prepared.value);
		expect(released.ok).toBe(true);
	});
});
