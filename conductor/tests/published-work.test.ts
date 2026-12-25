import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { publishWork } from "../src/ports/published-work.ts";

setDefaultTimeout(60_000);

const tempRoot = realpathSync(mkdtempSync("/tmp/tally-conductor-publish-"));
afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

const BRANCH = "tally/acme-app-2";
const MESSAGE = "feat: the seat's work";

function git(cwd: string, ...args: string[]): string {
	const r = Bun.spawnSync(["git", "-C", cwd, ...args]);
	if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
	return r.stdout.toString().trim();
}

function configure(checkout: string): void {
	git(checkout, "config", "user.name", "t");
	git(checkout, "config", "user.email", "t@example.com");
	git(checkout, "config", "commit.gpgsign", "false");
}

function commitFile(cwd: string, file: string, content: string): string {
	writeFileSync(join(cwd, file), content);
	git(cwd, "add", "-A");
	git(cwd, "commit", "-m", `write ${file}`);
	return git(cwd, "rev-parse", "HEAD");
}

type Fixture = { readonly remote: string; readonly checkout: string; readonly base: string; remoteHead(): string };

function makeCheckout(name: string): Fixture {
	const remote = join(tempRoot, name, "origin.git");
	const checkout = join(tempRoot, name, "checkout");
	mkdirSync(remote, { recursive: true });
	git(remote, "init", "--bare", "-b", "main");
	git(tempRoot, "clone", "--quiet", remote, checkout);
	configure(checkout);
	git(checkout, "checkout", "-B", "main");
	writeFileSync(join(checkout, ".gitignore"), "ignored.cache\n");
	const base = commitFile(checkout, "hello.txt", "v1\n");
	git(checkout, "push", "origin", "main");
	git(checkout, "checkout", "-b", BRANCH);
	return {
		remote,
		checkout,
		base,
		remoteHead: () => git(remote, "for-each-ref", "--format=%(objectname)", `refs/heads/${BRANCH}`),
	};
}

function installHook(checkout: string, name: string, body: string): void {
	const hook = join(checkout, ".git", "hooks", name);
	writeFileSync(hook, `#!/bin/sh\n${body}\n`);
	chmodSync(hook, 0o755);
}

async function refusal(f: Fixture): Promise<string> {
	const published = await publishWork(f.checkout, BRANCH, MESSAGE);
	if (published.ok) throw new Error(`published ${published.value.commit}`);
	return published.error;
}

describe("publishing a seat's work", () => {
	test("commits edits and untracked files with the given message through the hooks, leaves ignored files out, and pushes", async () => {
		const f = makeCheckout("leftovers");
		writeFileSync(join(f.checkout, "hello.txt"), "edited\n");
		writeFileSync(join(f.checkout, "new.txt"), "new\n");
		writeFileSync(join(f.checkout, "ignored.cache"), "deps\n");
		installHook(f.checkout, "pre-commit", `echo ran > "${join(f.checkout, "ignored.cache")}"`);

		const published = await publishWork(f.checkout, BRANCH, MESSAGE);
		expect(published).toEqual({ ok: true, value: { commit: git(f.checkout, "rev-parse", "HEAD") } });
		expect(f.remoteHead()).toBe(git(f.checkout, "rev-parse", "HEAD"));
		expect(git(f.remote, "log", "-1", "--format=%s", BRANCH)).toBe(MESSAGE);
		expect(git(f.remote, "diff", "--name-only", f.base, BRANCH).split("\n")).toEqual(["hello.txt", "new.txt"]);
		expect(readFileSync(join(f.checkout, "ignored.cache"), "utf8")).toBe("ran\n");
	});

	test("pushes commits that were only local without adding one", async () => {
		const f = makeCheckout("committed");
		const work = commitFile(f.checkout, "work.txt", "one\n");
		expect(await publishWork(f.checkout, BRANCH, MESSAGE)).toEqual({ ok: true, value: { commit: work } });
		expect(f.remoteHead()).toBe(work);
	});

	test("replaces the remote branch after the local history was rewritten, also when the tracking ref is stale", async () => {
		const f = makeCheckout("rewritten");
		commitFile(f.checkout, "work.txt", "one\n");
		expect((await publishWork(f.checkout, BRANCH, MESSAGE)).ok).toBe(true);
		git(f.remote, "update-ref", `refs/heads/${BRANCH}`, f.base);
		git(f.checkout, "commit", "--amend", "-m", "rewritten");
		const rewritten = git(f.checkout, "rev-parse", "HEAD");
		expect(await publishWork(f.checkout, BRANCH, MESSAGE)).toEqual({ ok: true, value: { commit: rewritten } });
		expect(f.remoteHead()).toBe(rewritten);

		git(f.checkout, "reset", "--hard", f.base);
		const replaced = commitFile(f.checkout, "work.txt", "two\n");
		expect((await publishWork(f.checkout, BRANCH, MESSAGE)).ok).toBe(true);
		expect(f.remoteHead()).toBe(replaced);
	});

	test("pushes the seat's own published history after it was rebased", async () => {
		const f = makeCheckout("rebased");
		commitFile(f.checkout, "work.txt", "one\n");
		expect((await publishWork(f.checkout, BRANCH, MESSAGE)).ok).toBe(true);
		git(f.checkout, "checkout", "main");
		commitFile(f.checkout, "main.txt", "moved\n");
		git(f.checkout, "push", "origin", "main");
		git(f.checkout, "checkout", BRANCH);
		git(f.checkout, "rebase", "main");
		const rebased = git(f.checkout, "rev-parse", "HEAD");
		expect(await publishWork(f.checkout, BRANCH, MESSAGE)).toEqual({ ok: true, value: { commit: rebased } });
		expect(f.remoteHead()).toBe(rebased);
	});

	test("commits another worktree landed are not overwritten until this checkout integrated them", async () => {
		const f = makeCheckout("second-writer");
		commitFile(f.checkout, "work.txt", "one\n");
		expect((await publishWork(f.checkout, BRANCH, MESSAGE)).ok).toBe(true);

		const second = join(tempRoot, "second-writer", "second");
		git(f.checkout, "worktree", "add", "--quiet", "--detach", second, BRANCH);
		const landed = commitFile(second, "landed.txt", "theirs\n");
		git(second, "push", "origin", `HEAD:refs/heads/${BRANCH}`);
		git(second, "fetch", "--quiet", "origin");
		const local = commitFile(f.checkout, "work.txt", "two\n");

		const error = await refusal(f);
		expect(error).toStartWith("git push failed: ");
		expect(error).toContain("[rejected]");
		expect(error).toContain("has commits this checkout has not integrated");
		expect(f.remoteHead()).toBe(landed);
		expect(git(f.checkout, "rev-parse", "HEAD")).toBe(local);
		expect(git(f.checkout, "status", "--porcelain")).toBe("");

		git(f.checkout, "rebase", `origin/${BRANCH}`);
		const integrated = git(f.checkout, "rev-parse", "HEAD");
		expect(await publishWork(f.checkout, BRANCH, MESSAGE)).toEqual({ ok: true, value: { commit: integrated } });
		expect(f.remoteHead()).toBe(integrated);
		expect(git(f.remote, "show", `${BRANCH}:landed.txt`)).toBe("theirs");
	});

	test("worktrees of one clone publish in parallel", async () => {
		const f = makeCheckout("parallel");
		const moved = commitFile(f.checkout, "moved.txt", "moved\n");
		git(f.checkout, "push", "--quiet", "origin", "HEAD:refs/heads/moved");
		const seats = [1, 2, 3, 4].map((n) => {
			const branch = `tally/parallel-${n}`;
			const path = join(tempRoot, "parallel", `seat-${n}`);
			git(f.checkout, "worktree", "add", "--quiet", "-b", branch, path, f.base);
			return { branch, path };
		});
		for (const round of [1, 2, 3]) {
			const target = round % 2 === 0 ? f.base : moved;
			const updates = Array.from({ length: 20 }, (_, n) => `update refs/heads/elsewhere/${n} ${target}\n`).join("");
			const moving = Bun.spawnSync(["git", "-C", f.remote, "update-ref", "--stdin"], { stdin: Buffer.from(updates) });
			expect(moving.exitCode).toBe(0);
			const commits = seats.map((seat) => commitFile(seat.path, "work.txt", `${round}\n`));
			const published = await Promise.all(seats.map((seat) => publishWork(seat.path, seat.branch, MESSAGE)));
			expect(published).toEqual(commits.map((commit) => ({ ok: true, value: { commit } })));
			expect(seats.map((seat) => git(f.remote, "rev-parse", seat.branch))).toEqual(commits);
		}
	}, 240_000);

	test("work the seat pushed itself is accepted without moving a remote branch that is ahead of it", async () => {
		const f = makeCheckout("already-pushed");
		const work = commitFile(f.checkout, "work.txt", "one\n");
		const ahead = commitFile(f.checkout, "work.txt", "two\n");
		git(f.checkout, "push", "origin", `HEAD:refs/heads/${BRANCH}`);
		git(f.checkout, "reset", "--hard", work);
		expect(await publishWork(f.checkout, BRANCH, MESSAGE)).toEqual({ ok: true, value: { commit: work } });
		expect(f.remoteHead()).toBe(ahead);
	});

	test("a verified commit needs neither the remote nor the branch on it any more", async () => {
		const f = makeCheckout("verified");
		const work = commitFile(f.checkout, "work.txt", "one\n");
		expect((await publishWork(f.checkout, BRANCH, MESSAGE)).ok).toBe(true);
		git(f.remote, "update-ref", "-d", `refs/heads/${BRANCH}`);
		expect(await publishWork(f.checkout, BRANCH, MESSAGE)).toEqual({ ok: true, value: { commit: work } });
		expect(f.remoteHead()).toBe("");
	});

	test("a branch pushed by hand, then landed and deleted, counts as published and is not created again", async () => {
		const f = makeCheckout("hand-pushed");
		const work = commitFile(f.checkout, "work.txt", "one\n");
		git(f.checkout, "push", "origin", `HEAD:refs/heads/${BRANCH}`);
		git(f.remote, "update-ref", "-d", `refs/heads/${BRANCH}`);
		expect(await publishWork(f.checkout, BRANCH, MESSAGE)).toEqual({ ok: true, value: { commit: work } });
		expect(f.remoteHead()).toBe("");
		git(f.checkout, "fetch", "--prune", "origin");
		expect(await publishWork(f.checkout, BRANCH, MESSAGE)).toEqual({ ok: true, value: { commit: work } });
		expect(f.remoteHead()).toBe("");
	});

	test("new work on a branch that was landed and deleted is refused until someone pushes it by hand", async () => {
		const f = makeCheckout("landed-new-work");
		commitFile(f.checkout, "work.txt", "one\n");
		expect((await publishWork(f.checkout, BRANCH, MESSAGE)).ok).toBe(true);
		git(f.remote, "update-ref", "-d", `refs/heads/${BRANCH}`);
		const more = commitFile(f.checkout, "more.txt", "two\n");
		for (const _ of [1, 2]) {
			expect(await refusal(f)).toContain(`The remote branch ${BRANCH} no longer exists`);
			expect(f.remoteHead()).toBe("");
		}
		git(f.checkout, "push", "origin", `HEAD:refs/heads/${BRANCH}`);
		expect(await publishWork(f.checkout, BRANCH, MESSAGE)).toEqual({ ok: true, value: { commit: more } });
	});

	test("a commit made while publishing fetches is not pushed unchecked, and the refusal says that HEAD moved", async () => {
		const f = makeCheckout("head-moved");
		const first = commitFile(f.checkout, "work.txt", "one\n");
		git(f.remote, "update-ref", "refs/heads/elsewhere", f.base);
		const once = join(tempRoot, "head-moved", "once");
		installHook(
			f.checkout,
			"reference-transaction",
			`[ "$1" = committed ] && [ ! -e "${once}" ] && grep -q refs/remotes/origin/elsewhere && touch "${once}" && git commit --quiet --allow-empty -m moved\nexit 0`,
		);
		const error = await refusal(f);
		const moved = git(f.checkout, "rev-parse", "HEAD");
		expect(moved).not.toBe(first);
		expect(error).toContain(`moved from ${first} to ${moved}`);
		expect(f.remoteHead()).toBe(first);
		expect(await publishWork(f.checkout, BRANCH, MESSAGE)).toEqual({ ok: true, value: { commit: moved } });
	});

	test("a failing pre-commit hook is reported with its output and nothing is pushed", async () => {
		const f = makeCheckout("hook");
		writeFileSync(join(f.checkout, "work.txt"), "one\n");
		installHook(f.checkout, "pre-commit", `yes filler | head -5000; echo "lint: work.txt is not formatted"; exit 1`);
		const error = await refusal(f);
		expect(error).toStartWith("git commit failed: ");
		expect(error).toContain("lint: work.txt is not formatted");
		expect(error.length).toBeLessThan(4_200);
		expect(git(f.checkout, "rev-parse", "HEAD")).toBe(f.base);
		expect(readFileSync(join(f.checkout, "work.txt"), "utf8")).toBe("one\n");
		expect(f.remoteHead()).toBe("");
	});

	test("a rejected push reports git's message and keeps the commit for a later try", async () => {
		const f = makeCheckout("rejected");
		writeFileSync(join(f.checkout, "work.txt"), "one\n");
		const hook = join(f.remote, "hooks", "pre-receive");
		writeFileSync(hook, "#!/bin/sh\necho 'secret scanning found a token' >&2\nexit 1\n");
		chmodSync(hook, 0o755);
		const error = await refusal(f);
		expect(error).toStartWith("git push failed: ");
		expect(error).toContain("secret scanning found a token");
		expect(git(f.checkout, "log", "-1", "--format=%s")).toBe(MESSAGE);
		rmSync(hook);
		expect((await publishWork(f.checkout, BRANCH, MESSAGE)).ok).toBe(true);
		expect(f.remoteHead()).toBe(git(f.checkout, "rev-parse", "HEAD"));
	});

	test("an unfinished rebase, merge or cherry-pick is named and left as it is", async () => {
		const f = makeCheckout("unfinished");
		commitFile(f.checkout, "hello.txt", "local\n");
		git(f.checkout, "checkout", "-b", "other", f.base);
		commitFile(f.checkout, "hello.txt", "other\n");
		git(f.checkout, "checkout", BRANCH);
		for (const operation of ["rebase", "merge", "cherry-pick"]) {
			expect(() => git(f.checkout, operation, "other")).toThrow();
			const status = git(f.checkout, "status", "--porcelain");
			expect(await refusal(f)).toContain(`A ${operation} is unfinished`);
			expect(git(f.checkout, "status", "--porcelain")).toBe(status);
			git(f.checkout, operation, "--abort");
		}
		expect(f.remoteHead()).toBe("");
	});

	test("work that is not on the branch is refused and does not replace the remote branch", async () => {
		const f = makeCheckout("elsewhere");
		const work = commitFile(f.checkout, "work.txt", "one\n");
		expect((await publishWork(f.checkout, BRANCH, MESSAGE)).ok).toBe(true);
		git(f.checkout, "checkout", "--detach", f.base);
		commitFile(f.checkout, "stray.txt", "stray\n");
		expect(await refusal(f)).toContain(`not on branch ${BRANCH}`);
		expect(f.remoteHead()).toBe(work);
	});

	test("the default branch is never pushed to", async () => {
		const f = makeCheckout("default-branch");
		git(f.checkout, "checkout", "main");
		commitFile(f.checkout, "work.txt", "one\n");
		const published = await publishWork(f.checkout, "main", MESSAGE);
		expect(published.ok ? "" : published.error).toContain("main is the default branch");
		expect(git(f.remote, "rev-parse", "main")).toBe(f.base);
	});

	test("an unreachable remote is a failure that shows no credentials and keeps the commit", async () => {
		const f = makeCheckout("offline");
		writeFileSync(join(f.checkout, "work.txt"), "one\n");
		git(f.checkout, "remote", "set-url", "origin", "http://user:hunter2@127.0.0.1:1/acme/app.git");
		const error = await refusal(f);
		expect(error).toStartWith("git fetch failed: ");
		expect(error).not.toContain("hunter2");
		expect(git(f.checkout, "log", "-1", "--format=%s")).toBe(MESSAGE);
		expect(existsSync(join(f.checkout, ".git", "tally-branch"))).toBe(false);
	});
});
