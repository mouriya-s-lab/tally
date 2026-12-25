import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, lstat, mkdir, readdir, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { parseRepo, type Repo, repoKey } from "../../../skills/gh-contract/src/contract/index.ts";
import type { Result } from "../domain/types.ts";
import {
	publishWork,
	readBranchMarker,
	removeBranchMarker,
	type UnfinishedOperation,
	unfinishedOperation,
	writeBranchMarker,
} from "./published-work.ts";
import { lockRepo } from "./repo-lock.ts";

const runFile = promisify(execFile);
const OVNFS_TALLY_RECORD_DIR = ".tally-ovnfs";
const LEFTOVER_COMMIT_MESSAGE = "chore: save work left in a tally seat folder";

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

export type BranchWorktreeSpec = {
	readonly kind: "branch";
	readonly repo: Repo;
	readonly targetBase: string;
	readonly branchName: string;
	readonly remoteUrl?: string | null;
};

export type WorktreeSpec =
	| BranchWorktreeSpec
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

export type KeptWorktree = {
	readonly path: string;
	readonly folder: string;
};

export type BranchCheckout = {
	readonly folder: string;
	readonly path: string;
	readonly repo: string;
	readonly branch: string;
};

export type KeptCheckout = BranchCheckout & { readonly reason: string };

export type CheckoutUser = "live_seat" | "none";

export type WorktreePosition =
	| { readonly kind: "at_required_commit"; readonly commit: string }
	| {
			readonly kind: "local_work_kept";
			readonly requiredCommit: string;
			readonly localHead: string;
			readonly ahead: number;
			readonly behind: number;
			readonly dirty: boolean;
			readonly operation: UnfinishedOperation | null;
	  };

export type RefreshedWorktree = {
	readonly worktree: PreparedWorktree;
	readonly position: WorktreePosition;
};

export type RefreshFailure = { readonly kind: "missing"; readonly detail: string } | { readonly kind: "failed"; readonly error: string };

export type PrepareOptions = {
	readonly worktreeDir?: string;
	readonly keptRoot?: string;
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
	prepare(worktreePath: string, spec: WorktreeSpec, opts?: PrepareOptions): Promise<Result<PreparedWorktree, string>>;
	refresh(kept: KeptWorktree, spec: WorktreeSpec): Promise<Result<RefreshedWorktree, RefreshFailure>>;
	linkWorkspaceSiblings(seatDir: string, opts: LinkWorkspaceOptions): Promise<readonly string[]>;
	publish(checkout: BranchCheckout, user: CheckoutUser, message?: string): Promise<KeptCheckout | null>;
	release(worktree: PreparedWorktree): Promise<Result<null, string>>;
	discardStale(worktreeDir: string): Promise<readonly KeptCheckout[]>;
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

export function repoLower(repo: Repo): string {
	return `${repo.owner}/${repo.name}`.toLowerCase();
}

async function hasRemoteBranch(repoRoot: string, branchName: string): Promise<boolean> {
	return gitOk(["-C", repoRoot, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branchName}`]);
}

async function markBranch(repoRoot: string, checkout: string, spec: BranchWorktreeSpec, verifiedCommit: string): Promise<void> {
	await writeBranchMarker(await gitDirOf(checkout), {
		repo: repoLower(spec.repo),
		branch: spec.branchName,
		verifiedCommit,
		onRemote: await hasRemoteBranch(repoRoot, spec.branchName),
	});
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
	await fetchOrigin(repoRoot);
	return realpath(repoRoot);
}

async function fetchOrigin(repoRoot: string): Promise<void> {
	await git(["-C", repoRoot, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
	await git(["-C", repoRoot, "fetch", "--prune", "--quiet", "origin"]);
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
	const startRef = (await hasRemoteBranch(repoRoot, spec.branchName)) ? `refs/remotes/origin/${spec.branchName}` : baseRemoteRef;
	return git(["-C", repoRoot, "rev-parse", `${startRef}^{commit}`]);
}

async function detachIfOnBranch(repoRoot: string, branchName: string): Promise<void> {
	const currentRef = await git(["-C", repoRoot, "symbolic-ref", "--quiet", "HEAD"]).catch(() => "");
	if (currentRef === `refs/heads/${branchName}`) {
		await git(["-C", repoRoot, "checkout", "--detach", "--force", "--quiet", "HEAD"]);
	}
}

async function readRebasedBranchRef(gitDir: string): Promise<string | null> {
	for (const state of ["rebase-merge", "rebase-apply"]) {
		const name = await readFile(join(gitDir, state, "head-name"), "utf8").catch(() => "");
		if (name.trim() !== "") return name.trim();
	}
	return null;
}

async function gitDirOf(checkout: string): Promise<string> {
	return git(["-C", checkout, "rev-parse", "--absolute-git-dir"]);
}

async function quitRebase(checkout: string): Promise<void> {
	if (!(await gitOk(["-C", checkout, "rebase", "--quit"]))) await git(["-C", checkout, "am", "--quit"]);
}

type BranchHolder = {
	readonly path: string;
	readonly head: string;
	readonly attached: boolean;
};

async function linkedBranchHolders(repoRoot: string, branchName: string): Promise<readonly BranchHolder[]> {
	const branchRef = `refs/heads/${branchName}`;
	const listing = await git(["-C", repoRoot, "worktree", "list", "--porcelain", "-z"]);
	const holders: BranchHolder[] = [];
	for (const block of listing.split("\0\0").slice(1)) {
		const fields = block.split("\0");
		const attribute = (key: string): string | null => fields.find((f) => f.startsWith(`${key} `))?.slice(key.length + 1) ?? null;
		const path = attribute("worktree");
		const head = attribute("HEAD");
		if (path === null || head === null || !(await pathExists(path))) continue;
		if (attribute("branch") === branchRef) {
			holders.push({ path, head, attached: true });
			continue;
		}
		if ((await readRebasedBranchRef(await gitDirOf(path))) === branchRef) holders.push({ path, head, attached: false });
	}
	return holders;
}

async function detachKeptHolders(repoRoot: string, branchName: string, keptRoot: string): Promise<void> {
	const root = await realpath(keptRoot).catch(() => null);
	if (root === null) return;
	for (const holder of await linkedBranchHolders(repoRoot, branchName)) {
		const path = await realpath(holder.path);
		if (!path.startsWith(`${root}${sep}`)) continue;
		if (!holder.attached) {
			await quitRebase(path);
			continue;
		}
		await git(["-C", path, "update-ref", "--no-deref", "HEAD", holder.head]);
		const gitDir = await gitDirOf(path);
		const published = (await readBranchMarker(gitDir))?.verifiedCommit === holder.head;
		if (published && (await git(["-C", path, "status", "--porcelain"])) === "") await removeBranchMarker(gitDir);
	}
}

async function hasUnpushedWork(
	checkout: string,
	commit: string,
	branchName: string,
	requiredCommit: string,
	verifiedCommit: string,
): Promise<boolean> {
	const remoteLog = await git(["-C", checkout, "reflog", "show", "--format=%H", `refs/remotes/origin/${branchName}`]).catch(() => "");
	const known = new Set([requiredCommit, verifiedCommit, ...remoteLog.split("\n")].filter((sha) => sha !== ""));
	const unknown = await git([
		"-C",
		checkout,
		"rev-list",
		"--ignore-missing",
		"--max-count=1",
		commit,
		"--not",
		...known,
		"--remotes=origin",
	]);
	if (unknown === "") return false;
	if ((await git(["-C", checkout, "rev-list", "--merges", "--max-count=1", `${requiredCommit}..${commit}`])) !== "") return true;
	return (await git(["-C", checkout, "cherry", requiredCommit, commit])).split("\n").some((line) => line.startsWith("+"));
}

async function returnToBranch(
	checkout: string,
	branchName: string,
	requiredCommit: string,
	verifiedCommit: string,
	keptRoot: string,
): Promise<boolean> {
	const branchRef = `refs/heads/${branchName}`;
	const current = await git(["-C", checkout, "symbolic-ref", "--quiet", "HEAD"]).catch(() => "");
	if (current === branchRef) return true;

	await detachKeptHolders(checkout, branchName, keptRoot);
	const holder = (await linkedBranchHolders(checkout, branchName))[0];
	if (holder !== undefined) throw new Error(`Branch ${branchName} is in use by the worktree ${holder.path}`);

	const head = await git(["-C", checkout, "rev-parse", "HEAD"]);
	const branchHead = await git(["-C", checkout, "rev-parse", "--verify", "--quiet", branchRef]).catch(() => "");
	const branchCommitsSafe =
		branchHead === "" ||
		(await gitOk(["-C", checkout, "merge-base", "--is-ancestor", branchHead, head])) ||
		(await git(["-C", checkout, "worktree", "list", "--porcelain"])).split("\n").includes(`HEAD ${branchHead}`) ||
		!(await hasUnpushedWork(checkout, branchHead, branchName, requiredCommit, verifiedCommit));
	if (branchCommitsSafe) {
		await git(["-C", checkout, "update-ref", branchRef, head]);
		await git(["-C", checkout, "symbolic-ref", "HEAD", branchRef]);
		return true;
	}
	const headHoldsWork =
		(await git(["-C", checkout, "status", "--porcelain"])) !== "" ||
		(await hasUnpushedWork(checkout, head, branchName, requiredCommit, verifiedCommit));
	return !headHoldsWork && (await gitOk(["-C", checkout, "checkout", "--quiet", branchName]));
}

async function refreshWritingCheckout(
	checkout: string,
	gitDir: string,
	branchName: string,
	requiredCommit: string,
	verifiedCommit: string,
	keptRoot: string,
): Promise<WorktreePosition> {
	const operation = await unfinishedOperation(gitDir);
	const onBranch = operation === null && (await returnToBranch(checkout, branchName, requiredCommit, verifiedCommit, keptRoot));
	const localPosition = async (): Promise<Extract<WorktreePosition, { readonly kind: "local_work_kept" }>> => {
		const counts = await git(["-C", checkout, "rev-list", "--left-right", "--count", `HEAD...${requiredCommit}`]);
		const [ahead = 0, behind = 0] = counts.split(/\s+/).map(Number);
		return {
			kind: "local_work_kept",
			requiredCommit,
			localHead: await git(["-C", checkout, "rev-parse", "HEAD"]),
			ahead,
			behind,
			dirty: (await git(["-C", checkout, "status", "--porcelain"])) !== "",
			operation,
		};
	};

	const before = await localPosition();
	if (!onBranch) return before;
	if (before.ahead === 0 && before.behind > 0) {
		await gitOk(["-C", checkout, "-c", "merge.autoStash=false", "merge", "--ff-only", "--quiet", requiredCommit]);
	} else if (
		before.ahead > 0 &&
		!before.dirty &&
		!(await hasUnpushedWork(checkout, before.localHead, branchName, requiredCommit, verifiedCommit))
	) {
		await git(["-C", checkout, "reset", "--hard", "--quiet", requiredCommit]);
	}
	const after = await localPosition();
	return after.ahead === 0 && after.behind === 0 && !after.dirty ? { kind: "at_required_commit", commit: requiredCommit } : after;
}

async function refreshReadonlyCheckout(checkout: string, gitDir: string, requiredCommit: string): Promise<WorktreePosition> {
	if ((await unfinishedOperation(gitDir)) === "rebase") await quitRebase(checkout);
	await git(["-C", checkout, "checkout", "--detach", "--force", "--quiet", requiredCommit]);
	await git(["-C", checkout, "clean", "-ffd", "--quiet"]);
	return { kind: "at_required_commit", commit: requiredCommit };
}

type StoredOvnfsRecord = {
	readonly command: string;
	readonly checkout: string;
	readonly root: string | null;
	readonly removed?: boolean;
};

async function restoreIsolation(folder: string, checkout: string, ownsRefs: boolean): Promise<WorktreeIsolation | null> {
	for (const { file, record } of await readOvnfsRecordFiles(join(folder, OVNFS_TALLY_RECORD_DIR))) {
		if (record.removed !== true && record.root === checkout) {
			return { kind: "ovnfs", checkout: record.checkout, command: record.command, recordFile: file };
		}
	}
	return ownsRefs ? null : { kind: "omp_git" };
}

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
						root: typeof rec.root === "string" ? rec.root : null,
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

async function gitDirAt(checkout: string): Promise<string | null> {
	const dotGit = join(checkout, ".git");
	const stat = await lstat(dotGit).catch(() => null);
	if (stat?.isDirectory()) return dotGit;
	if (!stat?.isFile()) return null;
	const target = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, "utf8"))?.[1];
	return target === undefined ? null : resolve(checkout, target);
}

async function branchCheckoutAt(folder: string, checkout: string): Promise<BranchCheckout | null> {
	const gitDir = await gitDirAt(checkout);
	const marker = gitDir === null ? null : await readBranchMarker(gitDir);
	return marker === null ? null : { folder, path: await realpath(checkout), repo: marker.repo, branch: marker.branch };
}

async function branchCheckoutsAt(folder: string, path: string): Promise<readonly BranchCheckout[]> {
	if (!(await pathExists(join(path, ".git")))) return listBranchCheckouts(path);
	const checkout = await branchCheckoutAt(folder, path);
	return checkout === null ? [] : [checkout];
}

export async function listBranchCheckouts(root: string): Promise<readonly BranchCheckout[]> {
	const found: BranchCheckout[] = [];
	for (const { record } of await readOvnfsRecordFiles(join(root, OVNFS_TALLY_RECORD_DIR))) {
		const checkout = record.root === null ? null : await branchCheckoutAt(root, record.root);
		if (checkout !== null) found.push(checkout);
	}
	for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
		if (!entry.isDirectory() || entry.name === OVNFS_TALLY_RECORD_DIR) continue;
		found.push(...(await branchCheckoutsAt(root, join(root, entry.name))));
	}
	return found;
}

async function publishCheckout(checkout: BranchCheckout, user: CheckoutUser, message: string): Promise<KeptCheckout | null> {
	try {
		const gitDir = user === "none" ? await gitDirAt(checkout.path) : null;
		if (gitDir !== null) await rm(join(gitDir, "index.lock"), { force: true });
		const published = await publishWork(checkout.path, checkout.branch, message);
		return published.ok ? null : { ...checkout, reason: published.error };
	} catch (error) {
		return { ...checkout, reason: error instanceof Error ? error.message : String(error) };
	}
}

async function publishBeforeDiscard(folder: string, path: string): Promise<KeptCheckout | null> {
	const checkout = await branchCheckoutAt(folder, path);
	return checkout === null ? null : publishCheckout(checkout, "none", LEFTOVER_COMMIT_MESSAGE);
}

async function keptAfterFailure(folder: string, path: string, error: unknown): Promise<readonly KeptCheckout[]> {
	const reason = error instanceof Error ? error.message : String(error);
	const unreadable: BranchCheckout = { folder, path, repo: "", branch: "an unknown branch" };
	return (await branchCheckoutsAt(folder, path).catch(() => [unreadable])).map((checkout) => ({ ...checkout, reason }));
}

async function cleanupLinkedWorktreeDir(dir: string): Promise<readonly KeptCheckout[]> {
	const st = await lstat(dir).catch(() => null);
	if (st === null) return [];
	if (st.isSymbolicLink()) {
		await unlink(dir).catch(() => {});
		return [];
	}
	if (!st.isDirectory()) return [];
	const gitDir = await gitDirAt(dir);
	if (gitDir === null || basename(dirname(gitDir)) !== "worktrees") return cleanupWorktreeContainer(dir);
	const parentRepo = dirname(dirname(dirname(gitDir)));
	if (!(await pathExists(join(parentRepo, ".git")))) return cleanupWorktreeContainer(dir);

	const kept = await publishBeforeDiscard(dirname(dir), dir);
	if (kept !== null) return [kept];
	const head = (await readFile(join(gitDir, "HEAD"), "utf8").catch(() => "")).trim();
	const branchRef = /^ref:\s*(.+)$/.exec(head)?.[1] ?? (await readRebasedBranchRef(gitDir));
	await lockRepo(parentRepo, async () => {
		await git(["-C", parentRepo, "worktree", "remove", "--force", dir]).catch(async () => {
			await rm(dir, { recursive: true, force: true });
			await git(["-C", parentRepo, "worktree", "prune"]).catch(() => {});
		});
		if (branchRef !== null) {
			await git(["-C", parentRepo, "branch", "-D", branchRef.replace(/^refs\/heads\//, "")]).catch(() => {});
		}
	});
	return [];
}

async function cleanupWorktreeContainer(worktreeDir: string): Promise<readonly KeptCheckout[]> {
	const st = await lstat(worktreeDir).catch(() => null);
	if (st === null) return [];
	if (st.isSymbolicLink()) {
		await unlink(worktreeDir).catch(() => {});
		return [];
	}
	if (!st.isDirectory()) return [];
	const kept: KeptCheckout[] = [];
	for (const { file, record } of await readOvnfsRecordFiles(join(worktreeDir, OVNFS_TALLY_RECORD_DIR))) {
		if (record.removed) continue;
		const work = record.root === null ? null : await publishBeforeDiscard(worktreeDir, record.root);
		if (work !== null) {
			kept.push(work);
			continue;
		}
		await removeOvnfsCheckout(record.command, record.checkout).catch(() => {});
		await rm(file, { force: true });
	}
	for (const name of await readdir(worktreeDir).catch(() => [])) {
		if (name === OVNFS_TALLY_RECORD_DIR) continue;
		const path = join(worktreeDir, name);
		kept.push(...(await cleanupLinkedWorktreeDir(path).catch((error) => keptAfterFailure(worktreeDir, path, error))));
	}
	if (kept.length === 0) await rm(worktreeDir, { recursive: true, force: true });
	return kept;
}

export function createWorktreeManager(reposDir: string, options?: WorktreeManagerOptions): WorktreeManager {
	const ompBin = options?.ompBin ?? "omp";
	const repoPathFor = (repo: Repo): string => join(reposDir, `${repo.owner}__${repo.name}`.toLowerCase());

	return {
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
								await markBranch(repoRoot, checkoutPath, spec, startCommit);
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
						if (opts?.keptRoot !== undefined) await detachKeptHolders(repoRoot, spec.branchName, opts.keptRoot);
					}
					await mkdir(dirname(worktreePath), { recursive: true, mode: 0o700 });
					const argv =
						spec.kind === "branch"
							? ["worktree", "add", "-C", repoRoot, "-B", spec.branchName, "-q", worktreePath, startCommit]
							: ["worktree", "add", "-C", repoRoot, "--detach", "-q", worktreePath, startCommit];
					const env = opts?.worktreeDir !== undefined ? { ...process.env, OMP_WORKTREE_DIR: opts.worktreeDir } : process.env;
					await runFile(ompBin, argv, { env });
					const realPath = await realpath(worktreePath);
					if (spec.kind === "branch") await markBranch(repoRoot, realPath, spec, startCommit);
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

		async refresh(kept, spec) {
			const missing = (detail: string): Result<RefreshedWorktree, RefreshFailure> => ({ ok: false, error: { kind: "missing", detail } });
			const cachePath = repoPathFor(spec.repo);
			try {
				return await lockRepo(cachePath, async (): Promise<Result<RefreshedWorktree, RefreshFailure>> => {
					const checkout = await realpath(kept.path).catch(() => null);
					if (checkout === null) return missing(`${kept.path} does not exist`);
					const layout = await git([
						"-C",
						checkout,
						"rev-parse",
						"--path-format=absolute",
						"--show-toplevel",
						"--absolute-git-dir",
						"--git-common-dir",
						"HEAD^{commit}",
					]).catch(() => "");
					const [topLevel = "", gitDir = "", commonDir = ""] = layout.split("\n");
					if (topLevel !== checkout) return missing(`${kept.path} is not a git checkout`);
					await rm(join(gitDir, "index.lock"), { force: true });

					const repoRoot = await ensurePrimaryCheckout(cachePath, spec.repo, spec.remoteUrl);
					const ownsRefs = (await realpath(commonDir)) !== (await realpath(join(repoRoot, ".git")));
					const isolation = await restoreIsolation(kept.folder, checkout, ownsRefs);
					if (isolation === null) return missing(`${kept.path} is not a checkout of ${repoRoot}`);
					const refsRoot = ownsRefs ? checkout : repoRoot;
					if (ownsRefs) await fetchOrigin(checkout);
					else if (spec.kind === "branch") await detachIfOnBranch(repoRoot, spec.branchName);

					const requiredCommit = await resolveStartCommit(refsRoot, spec, await ensureTargetBase(refsRoot, spec));
					const marker = await readBranchMarker(gitDir);
					const position =
						spec.kind === "branch"
							? await refreshWritingCheckout(
									checkout,
									gitDir,
									spec.branchName,
									requiredCommit,
									marker?.verifiedCommit ?? "",
									dirname(kept.folder),
								)
							: await refreshReadonlyCheckout(checkout, gitDir, requiredCommit);
					const head = await git(["-C", checkout, "rev-parse", "HEAD"]);
					if (spec.kind === "branch" && (head === requiredCommit || marker?.branch !== spec.branchName)) {
						await markBranch(refsRoot, checkout, spec, head === requiredCommit ? head : "");
					}
					return {
						ok: true,
						value: {
							worktree: {
								repoRoot,
								path: checkout,
								head,
								baseRef: `origin/${spec.targetBase}`,
								localBranch: spec.kind === "branch" && isolation.kind === "omp_git" ? spec.branchName : null,
								isolation,
							},
							position,
						},
					};
				});
			} catch (error) {
				return { ok: false, error: { kind: "failed", error: error instanceof Error ? error.message : String(error) } };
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

		async publish(checkout, user, message = LEFTOVER_COMMIT_MESSAGE) {
			return publishCheckout(checkout, user, message);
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
			return cleanupWorktreeContainer(worktreeDir);
		},
	};
}
