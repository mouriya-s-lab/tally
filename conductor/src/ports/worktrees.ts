import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, lstat, mkdir, open, readdir, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { parseRepo, type Repo, repoKey } from "../../../skills/gh-contract/src/contract/index.ts";
import type { Result } from "../domain/types.ts";
import { lockExclusive } from "./flock.ts";

const runFile = promisify(execFile);
const OVNFS_OMP_RECORD_DIR = ".ovnfs";
const OVNFS_TALLY_RECORD_DIR = ".tally-ovnfs";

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

async function pathExists(target: string): Promise<boolean> {
	return access(target).then(
		() => true,
		() => false,
	);
}

async function resolveExecutable(command: string | null | undefined, fallback: string): Promise<string | null> {
	if (command === null) return null;
	const candidate = (command ?? fallback).trim();
	if (candidate === "") return null;
	if (candidate.includes("/")) return (await pathExists(candidate)) ? candidate : null;
	return Bun.which(candidate);
}

function hashShort(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 7);
}

function ovnfsCheckoutName(label: string, repoRoot: string): string {
	const stem =
		label
			.toLowerCase()
			.replace(/[^a-z0-9._-]+/g, "-")
			.replace(/^[^a-z0-9]+/, "")
			.slice(0, 56) || "wt";
	return `${stem}-${hashShort(repoRoot)}`;
}

export async function lockRepo<T>(repoRoot: string, work: () => Promise<T>): Promise<T> {
	const path = `${repoRoot}.lock`;
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const handle = await open(path, "a", 0o600);
	try {
		await lockExclusive(handle.fd, path);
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
			readonly remoteUrl?: string | null;
	  }
	| {
			readonly kind: "base_readonly";
			readonly repo: Repo;
			readonly targetBase: string;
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

export type WorktreeIsolation =
	| { readonly kind: "omp_git" }
	| { readonly kind: "ovnfs"; readonly checkout: string; readonly command: string; readonly recordFile?: string | null };

export type PreparedWorktree = {
	readonly repoRoot: string;
	readonly path: string;
	readonly head: string;
	readonly baseRef: string;
	readonly localBranch: string | null;
	readonly isolation: WorktreeIsolation;
};

export type PrimaryCheckout = {
	readonly repoRoot: string;
	readonly head: string;
	readonly baseRef: string;
	readonly branch: string;
};

export type WorktreeManagerOptions = {
	readonly ompBin?: string;
	readonly ovnfsBin?: string | null;
};

export type LinkWorkspaceOptions = {
	readonly currentRepo: Repo;
	readonly workspace: string | null;
	readonly explicitRepos?: Readonly<Record<string, string>>;
	readonly companions?: Readonly<Record<string, string>>;
	readonly skipNames?: ReadonlySet<string>;
};

export type WorktreeManager = {
	withPrimaryCheckout<T>(
		spec: WorktreeSpec,
		branch: string,
		work: (primary: PrimaryCheckout) => Promise<Result<T, string>>,
	): Promise<Result<T, string>>;
	prepare(worktreePath: string, spec: WorktreeSpec, opts?: { readonly worktreeDir?: string }): Promise<Result<PreparedWorktree, string>>;
	linkWorkspaceSiblings(seatDir: string, opts: LinkWorkspaceOptions): Promise<readonly string[]>;
	resolveOvnfsCommand(worktreeDir: string, checkout: string): Promise<string>;
	release(worktree: PreparedWorktree): Promise<Result<null, string>>;
	discardStale(worktreeDir: string): Promise<void>;
};

const WORKSPACE_ROOT_FILES = ["AGENTS.md", "TODO.md", "CLAUDE.md"] as const;

export function parseRemoteRepo(url: string): Repo | null {
	const trimmed = url
		.trim()
		.replace(/\/+$/, "")
		.replace(/\.git$/i, "");
	const scp = /^[^@\s]+@[^:\s]+:([^/\s]+\/[^/\s]+)$/.exec(trimmed);
	if (scp?.[1] !== undefined) return parseRepo(scp[1]);
	const uri = /^[a-z][a-z0-9+.-]*:\/\/[^/\s]+\/([^/\s]+\/[^/\s]+)$/i.exec(trimmed);
	if (uri?.[1] !== undefined) return parseRepo(uri[1]);
	return null;
}

function repoLower(repo: Repo): string {
	return `${repo.owner}/${repo.name}`.toLowerCase();
}

async function safeSymlink(target: string, dest: string): Promise<boolean> {
	const existing = await lstat(dest).catch(() => null);
	if (existing !== null) return false;
	await symlink(target, dest);
	return true;
}

async function ensurePrimaryCheckout(repoRoot: string, repo: Repo, remoteUrl: string | null | undefined): Promise<string> {
	const hasWorkTree = await pathExists(join(repoRoot, ".git"));
	if (!hasWorkTree) {
		await rm(repoRoot, { recursive: true, force: true });
		await mkdir(dirname(repoRoot), { recursive: true, mode: 0o700 });
		if (remoteUrl !== undefined && remoteUrl !== null) {
			await runFile("git", ["clone", "--quiet", remoteUrl, repoRoot]);
		} else {
			await runFile("gh", ["repo", "clone", `${repo.owner}/${repo.name}`, repoRoot, "--", "--quiet"]);
		}
	}
	await git(["-C", repoRoot, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
	await git(["-C", repoRoot, "fetch", "--prune", "--quiet", "origin"]);
	return realpath(repoRoot);
}

async function resolveDefaultRemoteRef(repoRoot: string): Promise<string> {
	for (const candidate of ["refs/remotes/origin/main", "refs/remotes/origin/master"]) {
		if (await gitOk(["-C", repoRoot, "rev-parse", "--verify", "--quiet", candidate])) {
			return candidate;
		}
	}
	const originHead = await git(["-C", repoRoot, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]).catch(() => "");
	if (originHead !== "" && (await gitOk(["-C", repoRoot, "rev-parse", "--verify", "--quiet", originHead]))) {
		return originHead;
	}
	const headRef = await git(["-C", repoRoot, "symbolic-ref", "--quiet", "HEAD"]).catch(() => "");
	if (headRef !== "") {
		const short = headRef.replace(/^refs\/heads\//, "");
		const remoteRef = `refs/remotes/origin/${short}`;
		if (await gitOk(["-C", repoRoot, "rev-parse", "--verify", "--quiet", remoteRef])) return remoteRef;
	}
	throw new Error(`Cannot determine default remote branch in ${repoRoot}`);
}

async function ensureTargetBase(repoRoot: string, spec: WorktreeSpec): Promise<string> {
	const baseRemoteRef = `refs/remotes/origin/${spec.targetBase}`;
	let hasTargetBase = await gitOk(["-C", repoRoot, "rev-parse", "--verify", "--quiet", baseRemoteRef]);
	if (!hasTargetBase && spec.targetBase.startsWith("tree/")) {
		const defaultRef = await resolveDefaultRemoteRef(repoRoot);
		if (spec.kind === "base_readonly") {
			return defaultRef;
		}
		const defaultSha = await git(["-C", repoRoot, "rev-parse", defaultRef]);
		await git(["-C", repoRoot, "push", "origin", `${defaultSha}:refs/heads/${spec.targetBase}`]);
		await git(["-C", repoRoot, "fetch", "--quiet", "origin", `+refs/heads/${spec.targetBase}:${baseRemoteRef}`]);
		hasTargetBase = true;
	}
	if (!hasTargetBase) {
		throw new Error(`Target base branch origin/${spec.targetBase} does not exist in ${spec.repo.owner}/${spec.repo.name}`);
	}
	return baseRemoteRef;
}

async function resolveStartCommit(repoRoot: string, spec: WorktreeSpec, baseRemoteRef: string): Promise<string> {
	if (spec.kind === "pr_readonly") {
		const pullRef = `refs/tally/pull/${spec.prNumber}`;
		await git(["-C", repoRoot, "fetch", "--quiet", "origin", `+refs/pull/${spec.prNumber}/head:${pullRef}`]);
		const targetRef = spec.headSha !== undefined && spec.headSha !== null ? spec.headSha : pullRef;
		return git(["-C", repoRoot, "rev-parse", `${targetRef}^{commit}`]);
	}
	if (spec.kind === "base_readonly") {
		return git(["-C", repoRoot, "rev-parse", `${baseRemoteRef}^{commit}`]);
	}
	const branchRemoteRef = `refs/remotes/origin/${spec.branchName}`;
	const startRef = (await gitOk(["-C", repoRoot, "rev-parse", "--verify", "--quiet", branchRemoteRef])) ? branchRemoteRef : baseRemoteRef;
	return git(["-C", repoRoot, "rev-parse", `${startRef}^{commit}`]);
}

async function detachPrimaryAt(repoRoot: string, commit: string): Promise<void> {
	await git(["-C", repoRoot, "worktree", "prune"]).catch(() => {});
	await git(["-C", repoRoot, "checkout", "--detach", "--force", "--quiet", commit]);
	await git(["-C", repoRoot, "reset", "--hard", "--quiet", commit]);
	await git(["-C", repoRoot, "clean", "-fd", "--quiet"]);
}

async function detachIfOnBranch(repoRoot: string, branchName: string): Promise<void> {
	const currentRef = await git(["-C", repoRoot, "symbolic-ref", "--quiet", "HEAD"]).catch(() => "");
	if (currentRef === `refs/heads/${branchName}`) {
		await git(["-C", repoRoot, "checkout", "--detach", "--force", "--quiet", "HEAD"]);
	}
}

type StoredOvnfsRecord = {
	readonly command: string;
	readonly checkout: string;
	readonly removed?: boolean;
};

async function readOvnfsRecordFiles(dir: string): Promise<Array<{ readonly file: string; readonly record: StoredOvnfsRecord }>> {
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return [];
	}
	const out: Array<{ readonly file: string; readonly record: StoredOvnfsRecord }> = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const file = join(dir, name);
		try {
			const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
			if (
				typeof parsed === "object" &&
				parsed !== null &&
				typeof (parsed as Record<string, unknown>).command === "string" &&
				typeof (parsed as Record<string, unknown>).checkout === "string"
			) {
				const rec = parsed as Record<string, unknown>;
				out.push({
					file,
					record: {
						command: rec.command as string,
						checkout: rec.checkout as string,
						removed: rec.removed === true,
					},
				});
			}
		} catch {}
	}
	return out;
}

async function removeOvnfsCheckout(command: string, checkout: string): Promise<void> {
	try {
		await runFile(command, ["rm", checkout]);
	} catch (error) {
		const text = error instanceof Error ? error.message : String(error);
		if (!/not[_ ]found|no such checkout/i.test(text)) throw error;
	}
}

async function cleanupLinkedWorktreeDir(dir: string): Promise<void> {
	const st = await lstat(dir).catch(() => null);
	if (st === null) return;
	if (st.isSymbolicLink()) {
		await unlink(dir).catch(() => {});
		return;
	}
	if (!st.isDirectory()) return;
	const gitFile = join(dir, ".git");
	const gitStat = await lstat(gitFile).catch(() => null);
	if (gitStat?.isFile()) {
		let contents: string;
		try {
			contents = await readFile(gitFile, "utf8");
		} catch {
			return;
		}
		const match = /^gitdir:\s*(.+?)\s*$/m.exec(contents);
		if (match !== null && match[1] !== undefined) {
			const parentGitDir = resolve(dir, match[1]);
			if (basename(dirname(parentGitDir)) === "worktrees") {
				const parentRepo = dirname(dirname(dirname(parentGitDir)));
				if (await pathExists(join(parentRepo, ".git"))) {
					let branch: string | null = null;
					try {
						const head = (await readFile(join(parentGitDir, "HEAD"), "utf8")).trim();
						const refMatch = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
						if (refMatch !== null && refMatch[1] !== undefined) branch = refMatch[1];
					} catch {}

					await lockRepo(parentRepo, async () => {
						await git(["-C", parentRepo, "worktree", "remove", "--force", dir]).catch(async () => {
							await rm(dir, { recursive: true, force: true });
							await git(["-C", parentRepo, "worktree", "prune"]).catch(() => {});
						});
						if (branch !== null) {
							await git(["-C", parentRepo, "branch", "-D", branch]).catch(() => {});
						}
					});
					return;
				}
			}
		}
	}
	await cleanupWorktreeContainer(dir);
}

async function cleanupWorktreeContainer(worktreeDir: string): Promise<void> {
	const st = await lstat(worktreeDir).catch(() => null);
	if (st === null) return;
	if (st.isSymbolicLink()) {
		await unlink(worktreeDir).catch(() => {});
		return;
	}
	if (!st.isDirectory()) return;
	const entries = await readdir(worktreeDir).catch(() => []);
	for (const sub of [OVNFS_OMP_RECORD_DIR, OVNFS_TALLY_RECORD_DIR]) {
		for (const { record } of await readOvnfsRecordFiles(join(worktreeDir, sub))) {
			if (!record.removed) {
				await removeOvnfsCheckout(record.command, record.checkout).catch(() => {});
			}
		}
	}
	for (const name of entries) {
		if (name === OVNFS_OMP_RECORD_DIR || name === OVNFS_TALLY_RECORD_DIR) continue;
		await cleanupLinkedWorktreeDir(join(worktreeDir, name)).catch(() => {});
	}
	await rm(worktreeDir, { recursive: true, force: true });
}

export function createWorktreeManager(reposDir: string, options?: WorktreeManagerOptions): WorktreeManager {
	const ompBin = options?.ompBin ?? "omp";
	const repoPathFor = (repo: Repo): string => join(reposDir, `${repo.owner}__${repo.name}`.toLowerCase());

	return {
		async withPrimaryCheckout(spec, branch, work) {
			const cachePath = repoPathFor(spec.repo);
			try {
				return await lockRepo(cachePath, async () => {
					const repoRoot = await ensurePrimaryCheckout(cachePath, spec.repo, spec.remoteUrl);
					const baseRemoteRef = await ensureTargetBase(repoRoot, spec);
					const startCommit = await resolveStartCommit(repoRoot, spec, baseRemoteRef);
					await detachPrimaryAt(repoRoot, startCommit);
					if (await gitOk(["-C", repoRoot, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`])) {
						await git(["-C", repoRoot, "branch", "-D", branch]);
					}
					return work({ repoRoot, head: startCommit, baseRef: `origin/${spec.targetBase}`, branch });
				});
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		},

		async prepare(worktreePath, spec, opts) {
			const cachePath = repoPathFor(spec.repo);
			try {
				const prepared = await lockRepo(cachePath, async (): Promise<PreparedWorktree> => {
					const repoRoot = await ensurePrimaryCheckout(cachePath, spec.repo, spec.remoteUrl);
					const baseRemoteRef = await ensureTargetBase(repoRoot, spec);
					const startCommit = await resolveStartCommit(repoRoot, spec, baseRemoteRef);
					const baseRef = `origin/${spec.targetBase}`;

					await rm(worktreePath, { recursive: true, force: true });
					await git(["-C", repoRoot, "worktree", "prune"]).catch(() => {});

					const ovnfsCmd = await resolveExecutable(options?.ovnfsBin, "ovnfs");
					if (ovnfsCmd !== null) {
						const checkout = ovnfsCheckoutName(basename(worktreePath), repoRoot);
						const { stdout } = await runFile(ovnfsCmd, ["new", "--name", checkout, "--rev", startCommit], { cwd: repoRoot });
						const rawPath =
							stdout
								.trim()
								.split("\n")
								.map((line) => line.trim())
								.filter((line) => line !== "")
								.at(-1) ?? "";
						if (rawPath === "") {
							throw new Error(`ovnfs new --name ${checkout} returned an empty checkout path`);
						}
						const checkoutPath = await realpath(rawPath);
						const recordDir = join(opts?.worktreeDir ?? dirname(worktreePath), OVNFS_TALLY_RECORD_DIR);
						const recordFile = join(recordDir, `${checkout}.json`);
						try {
							await mkdir(recordDir, { recursive: true, mode: 0o700 });
							await writeFile(recordFile, JSON.stringify({ command: ovnfsCmd, checkout, root: checkoutPath, source: repoRoot }), "utf8");
							if (spec.kind === "branch") {
								await git(["-C", checkoutPath, "checkout", "-B", spec.branchName, startCommit]);
							}
						} catch (error) {
							await removeOvnfsCheckout(ovnfsCmd, checkout).catch(() => {});
							await rm(recordFile, { force: true }).catch(() => {});
							throw error;
						}
						const head = await git(["-C", checkoutPath, "rev-parse", "HEAD"]);
						return {
							repoRoot,
							path: checkoutPath,
							head,
							baseRef,
							localBranch: null,
							isolation: { kind: "ovnfs", checkout, command: ovnfsCmd, recordFile },
						};
					}

					if (spec.kind === "branch") {
						await detachIfOnBranch(repoRoot, spec.branchName);
					}
					await mkdir(dirname(worktreePath), { recursive: true, mode: 0o700 });
					const argv =
						spec.kind === "branch"
							? ["worktree", "add", "-C", repoRoot, "-B", spec.branchName, "-q", worktreePath, startCommit]
							: ["worktree", "add", "-C", repoRoot, "--detach", "-q", worktreePath, startCommit];
					const env = opts?.worktreeDir !== undefined ? { ...process.env, OMP_WORKTREE_DIR: opts.worktreeDir } : process.env;
					await runFile(ompBin, argv, { env });
					const realPath = await realpath(worktreePath);
					const head = await git(["-C", realPath, "rev-parse", "HEAD"]);
					return {
						repoRoot,
						path: realPath,
						head,
						baseRef,
						localBranch: spec.kind === "branch" ? spec.branchName : null,
						isolation: { kind: "omp_git" },
					};
				});
				return { ok: true, value: prepared };
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		},

		async linkWorkspaceSiblings(seatDir, opts) {
			await mkdir(seatDir, { recursive: true, mode: 0o700 });
			const created: string[] = [];
			const skip = opts.skipNames ?? new Set<string>();
			const currentKey = repoLower(opts.currentRepo);
			const companionsLower = new Map<string, { readonly key: string; readonly path: string }>();
			for (const [k, v] of Object.entries(opts.companions ?? {})) {
				companionsLower.set(k.toLowerCase(), { key: k, path: v });
			}
			const linkedRepos = new Set<string>([currentKey]);

			if (opts.workspace !== null) {
				const wsRoot = opts.workspace;
				for (const fileName of WORKSPACE_ROOT_FILES) {
					if (skip.has(fileName)) continue;
					const src = join(wsRoot, fileName);
					if (await pathExists(src)) {
						const dest = join(seatDir, fileName);
						if (await safeSymlink(src, dest)) created.push(dest);
					}
				}
				const entries = await readdir(wsRoot, { withFileTypes: true }).catch(() => []);
				for (const entry of entries) {
					if (skip.has(entry.name) || entry.name.startsWith(".")) continue;
					if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
					const fullPath = join(wsRoot, entry.name);
					if (!(await pathExists(join(fullPath, ".git")))) continue;
					const originUrl = await git(["-C", fullPath, "config", "--get", "remote.origin.url"]).catch(() => "");
					const detected = originUrl === "" ? null : parseRemoteRepo(originUrl);
					const detectedLower = detected !== null ? repoLower(detected) : null;
					if (detectedLower === currentKey) continue;
					const companion = detectedLower !== null ? companionsLower.get(detectedLower) : undefined;
					const target = companion?.path ?? fullPath;
					const dest = join(seatDir, entry.name);
					if (await safeSymlink(target, dest)) {
						created.push(dest);
						if (detectedLower !== null) linkedRepos.add(detectedLower);
					}
				}
			}

			for (const [k, rawPath] of Object.entries(opts.explicitRepos ?? {})) {
				const parsed = parseRepo(k);
				const lower = parsed !== null ? repoLower(parsed) : k.toLowerCase();
				if (linkedRepos.has(lower)) continue;
				const companion = companionsLower.get(lower);
				const target = companion?.path ?? rawPath;
				const name = basename(rawPath);
				if (name === "" || skip.has(name)) continue;
				if (!(await pathExists(target))) continue;
				const dest = join(seatDir, name);
				if (await safeSymlink(target, dest)) {
					created.push(dest);
					linkedRepos.add(lower);
				}
			}

			for (const [lower, companion] of companionsLower) {
				if (linkedRepos.has(lower)) continue;
				const parsed = parseRepo(companion.key);
				const name = parsed !== null ? parsed.name : repoKey(opts.currentRepo);
				if (skip.has(name)) continue;
				const dest = join(seatDir, name);
				if (await safeSymlink(companion.path, dest)) {
					created.push(dest);
					linkedRepos.add(lower);
				}
			}

			return created;
		},

		async resolveOvnfsCommand(worktreeDir, checkout) {
			for (const sub of [OVNFS_OMP_RECORD_DIR, OVNFS_TALLY_RECORD_DIR]) {
				const records = await readOvnfsRecordFiles(join(worktreeDir, sub));
				const hit = records.find((entry) => entry.record.checkout === checkout && !entry.record.removed);
				if (hit !== undefined) return hit.record.command;
			}
			const fallback = await resolveExecutable(options?.ovnfsBin, "ovnfs");
			return fallback ?? options?.ovnfsBin ?? "ovnfs";
		},

		async release(worktree) {
			try {
				if (worktree.isolation.kind === "ovnfs") {
					await removeOvnfsCheckout(worktree.isolation.command, worktree.isolation.checkout);
					if (worktree.isolation.recordFile !== undefined && worktree.isolation.recordFile !== null) {
						await rm(worktree.isolation.recordFile, { force: true }).catch(() => {});
					}
					return { ok: true, value: null };
				}
				await lockRepo(worktree.repoRoot, async () => {
					await git(["-C", worktree.repoRoot, "worktree", "remove", "--force", worktree.path]).catch(async () => {
						await rm(worktree.path, { recursive: true, force: true });
						await git(["-C", worktree.repoRoot, "worktree", "prune"]).catch(() => {});
					});
					if (worktree.localBranch !== null) {
						await git(["-C", worktree.repoRoot, "branch", "-D", worktree.localBranch]).catch(() => {});
					}
				});
				return { ok: true, value: null };
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		},

		async discardStale(worktreeDir) {
			await cleanupWorktreeContainer(worktreeDir);
		},
	};
}
