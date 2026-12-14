import { dlopen, FFIType, read } from "bun:ffi";
import { execFile } from "node:child_process";
import { access, mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { Repo } from "../../../skills/gh-contract/src/contract/index.ts";
import type { Result } from "../domain/types.ts";

const runFile = promisify(execFile);

async function git(args: readonly string[], cwd?: string): Promise<string> {
	const { stdout } = await runFile("git", [...args], cwd === undefined ? {} : { cwd });
	return stdout.trim();
}

async function gitOk(args: readonly string[], cwd?: string): Promise<boolean> {
	try {
		await runFile("git", [...args], cwd === undefined ? {} : { cwd });
		return true;
	} catch {
		return false;
	}
}

const LOCK_EX = 2;
const LOCK_NB = 4;
const EINTR = 4;
const RETRY_MS = 20;

type Flock = { flock: (fd: number, operation: number) => number; errno: () => number; wouldBlock: number };
let kernel: Flock | null = null;

function flock(): Flock {
	if (kernel !== null) return kernel;
	if (process.platform === "darwin") {
		const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
			flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
			__error: { args: [], returns: FFIType.ptr },
		});
		kernel = { flock: symbols.flock, errno: () => read.i32(symbols.__error()!), wouldBlock: 35 };
	} else if (process.platform === "linux") {
		const { symbols } = dlopen("libc.so.6", {
			flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
			__errno_location: { args: [], returns: FFIType.ptr },
		});
		kernel = { flock: symbols.flock, errno: () => read.i32(symbols.__errno_location()!), wouldBlock: 11 };
	} else {
		throw new Error(`Repository cache locking needs flock(2), unsupported on ${process.platform}`);
	}
	return kernel;
}

export async function lockBare<T>(bare: string, work: () => Promise<T>): Promise<T> {
	const path = `${bare}.lock`;
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const system = flock();
	const handle = await open(path, "a", 0o600);
	try {
		while (system.flock(handle.fd, LOCK_EX | LOCK_NB) !== 0) {
			const errno = system.errno();
			if (errno !== system.wouldBlock && errno !== EINTR) {
				throw new Error(`Cannot lock ${path}: flock failed with errno ${errno}`);
			}
			await sleep(RETRY_MS);
		}
		return await work();
	} finally {
		await handle.close();
	}
}

export type WorktreeSpec =
	| {
			readonly kind: "branch";
			readonly repo: Repo;
			readonly targetBase: string;
			readonly branchName: string;
			readonly existingRemoteBranch?: string | null;
			readonly remoteUrl?: string | null;
	  }
	| {
			readonly kind: "pr_readonly";
			readonly repo: Repo;
			readonly targetBase: string;
			readonly prNumber: number;
			readonly headSha?: string | null;
			readonly remoteUrl?: string | null;
	  };

export type PreparedWorktree = {
	readonly bare: string;
	readonly path: string;
	readonly head: string;
	readonly baseRef: string;
};

export type WorktreeManager = {
	prepare(worktreePath: string, spec: WorktreeSpec): Promise<Result<PreparedWorktree, string>>;
	release(worktree: PreparedWorktree): Promise<Result<null, string>>;
};

async function ensureBareClone(bare: string, repo: Repo, remoteUrl: string | null | undefined): Promise<void> {
	const exists = await access(join(bare, "HEAD")).then(
		() => true,
		() => false,
	);
	if (!exists) {
		await rm(bare, { recursive: true, force: true });
		await mkdir(dirname(bare), { recursive: true, mode: 0o700 });
		if (remoteUrl !== undefined && remoteUrl !== null) {
			await runFile("git", ["clone", "--bare", "--quiet", remoteUrl, bare]);
		} else {
			await runFile("gh", ["repo", "clone", `${repo.owner}/${repo.name}`, bare, "--", "--bare", "--quiet"]);
		}
	}
	await git(["-C", bare, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
	await git(["-C", bare, "fetch", "--prune", "--quiet", "origin"]);
}

async function resolveDefaultRemoteRef(bare: string): Promise<string> {
	for (const candidate of ["refs/remotes/origin/main", "refs/remotes/origin/master"]) {
		if (await gitOk(["-C", bare, "rev-parse", "--verify", "--quiet", candidate])) {
			return candidate;
		}
	}
	const headRef = await git(["-C", bare, "symbolic-ref", "--quiet", "HEAD"]).catch(() => "");
	if (headRef !== "") {
		const short = headRef.replace(/^refs\/heads\//, "");
		const remoteRef = `refs/remotes/origin/${short}`;
		if (await gitOk(["-C", bare, "rev-parse", "--verify", "--quiet", remoteRef])) return remoteRef;
	}
	throw new Error(`Cannot determine default remote branch in ${bare}`);
}

export function createWorktreeManager(reposDir: string): WorktreeManager {
	return {
		async prepare(worktreePath, spec) {
			const bare = join(reposDir, `${spec.repo.owner}__${spec.repo.name}.git`.toLowerCase());
			try {
				const prepared = await lockBare(bare, async (): Promise<PreparedWorktree> => {
					await ensureBareClone(bare, spec.repo, spec.remoteUrl);
					const baseRemoteRef = `refs/remotes/origin/${spec.targetBase}`;
					let hasTargetBase = await gitOk(["-C", bare, "rev-parse", "--verify", "--quiet", baseRemoteRef]);
					if (!hasTargetBase && spec.targetBase.startsWith("tree/")) {
						const defaultRef = await resolveDefaultRemoteRef(bare);
						const defaultSha = await git(["-C", bare, "rev-parse", defaultRef]);
						await git(["-C", bare, "push", "origin", `${defaultSha}:refs/heads/${spec.targetBase}`]);
						await git(["-C", bare, "fetch", "--quiet", "origin", `+refs/heads/${spec.targetBase}:${baseRemoteRef}`]);
						hasTargetBase = true;
					}
					if (!hasTargetBase) {
						throw new Error(`Target base branch origin/${spec.targetBase} does not exist in ${spec.repo.owner}/${spec.repo.name}`);
					}

					await rm(worktreePath, { recursive: true, force: true });
					await git(["-C", bare, "worktree", "prune"]).catch(() => {});
					await mkdir(dirname(worktreePath), { recursive: true, mode: 0o700 });

					if (spec.kind === "pr_readonly") {
						const pullRef = `refs/tally/pull/${spec.prNumber}`;
						await git(["-C", bare, "fetch", "--quiet", "origin", `+refs/pull/${spec.prNumber}/head:${pullRef}`]);
						const targetCommit =
							spec.headSha !== undefined && spec.headSha !== null
								? spec.headSha
								: await git(["-C", bare, "rev-parse", `${pullRef}^{commit}`]);
						await git(["-C", bare, "worktree", "add", "--detach", "--quiet", worktreePath, `${targetCommit}^{commit}`]);
						const head = await git(["-C", worktreePath, "rev-parse", "HEAD"]);
						return { bare, path: worktreePath, head, baseRef: `origin/${spec.targetBase}` };
					}

					const startRef =
						spec.existingRemoteBranch !== undefined &&
						spec.existingRemoteBranch !== null &&
						(await gitOk(["-C", bare, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${spec.existingRemoteBranch}`]))
							? `refs/remotes/origin/${spec.existingRemoteBranch}`
							: baseRemoteRef;
					const startCommit = await git(["-C", bare, "rev-parse", `${startRef}^{commit}`]);
					await git(["-C", bare, "worktree", "add", "-B", spec.branchName, "--quiet", worktreePath, startCommit]);
					const head = await git(["-C", worktreePath, "rev-parse", "HEAD"]);
					return { bare, path: worktreePath, head, baseRef: `origin/${spec.targetBase}` };
				});
				return { ok: true, value: prepared };
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		},

		async release(worktree) {
			try {
				await lockBare(worktree.bare, async () => {
					await git(["-C", worktree.bare, "worktree", "remove", "--force", worktree.path]).catch(async () => {
						await rm(worktree.path, { recursive: true, force: true });
						await git(["-C", worktree.bare, "worktree", "prune"]).catch(() => {});
					});
				});
				return { ok: true, value: null };
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		},
	};
}
