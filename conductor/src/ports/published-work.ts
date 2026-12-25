import { execFile } from "node:child_process";
import { access, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import type { Result } from "../domain/types.ts";
import { lockRepo } from "./repo-lock.ts";

const runFile = promisify(execFile);
const GIT_TIMEOUT_MS = 5 * 60_000;
const MAX_BUFFER = 64 * 1024 * 1024;
const REPORTED_OUTPUT = 4_000;
const BRANCH_MARKER_FILE = "tally-branch";
const ON_REMOTE = "on-remote";
const LEASE_REFUSAL = /\[rejected\].*\((?:stale info|remote ref updated since checkout)\)/;

export type UnfinishedOperation = "rebase" | "merge" | "cherry_pick";

const OPERATION_NAMES: Readonly<Record<UnfinishedOperation, string>> = {
	rebase: "rebase",
	merge: "merge",
	cherry_pick: "cherry-pick",
};

export type BranchMarker = {
	readonly repo: string;
	readonly branch: string;
	readonly verifiedCommit: string;
	readonly onRemote: boolean;
};

function readOutput(error: unknown, stream: "stdout" | "stderr"): string {
	return typeof error === "object" && error !== null && stream in error ? String(Reflect.get(error, stream)).trim() : "";
}

function describeGitError(error: unknown): string {
	const timedOut = typeof error === "object" && error !== null && "killed" in error && error.killed === true;
	const output = [readOutput(error, "stdout"), readOutput(error, "stderr")].filter((text) => text !== "").join("\n");
	const text = output !== "" ? output : error instanceof Error ? error.message : String(error);
	const shown = text.length > REPORTED_OUTPUT ? `…${text.slice(-REPORTED_OUTPUT)}` : text;
	return `${timedOut ? `stopped after ${GIT_TIMEOUT_MS / 1000} seconds\n` : ""}${shown.replace(/:\/\/[^/@\s]+@/g, "://")}`;
}

async function git(checkout: string, failure: string, ...args: readonly string[]): Promise<string> {
	try {
		const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
		const { stdout } = await runFile("git", ["-C", checkout, ...args], { env, timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_BUFFER });
		return stdout.trim();
	} catch (error) {
		throw new Error(`${failure}: ${describeGitError(error)}`);
	}
}

async function pathExists(target: string): Promise<boolean> {
	return access(target).then(
		() => true,
		() => false,
	);
}

export async function unfinishedOperation(gitDir: string): Promise<UnfinishedOperation | null> {
	if ((await pathExists(join(gitDir, "rebase-merge"))) || (await pathExists(join(gitDir, "rebase-apply")))) return "rebase";
	if (await pathExists(join(gitDir, "MERGE_HEAD"))) return "merge";
	if (await pathExists(join(gitDir, "CHERRY_PICK_HEAD"))) return "cherry_pick";
	return null;
}

export async function readBranchMarker(gitDir: string): Promise<BranchMarker | null> {
	const text = await readFile(join(gitDir, BRANCH_MARKER_FILE), "utf8").catch(() => "");
	const [branch = "", verifiedCommit = "", repo = "", remote = ""] = text.split("\n");
	return branch === "" ? null : { repo, branch, verifiedCommit, onRemote: remote === ON_REMOTE };
}

export async function writeBranchMarker(gitDir: string, marker: BranchMarker): Promise<void> {
	const lines = [marker.branch, marker.verifiedCommit, marker.repo, marker.onRemote ? ON_REMOTE : ""];
	await writeFile(join(gitDir, BRANCH_MARKER_FILE), `${lines.join("\n")}\n`, "utf8");
}

export async function removeBranchMarker(gitDir: string): Promise<void> {
	await rm(join(gitDir, BRANCH_MARKER_FILE), { force: true });
}

async function readChanges(checkout: string): Promise<string> {
	return git(checkout, "git status failed", "--no-optional-locks", "status", "--porcelain");
}

async function commitAll(checkout: string, message: string): Promise<void> {
	if ((await readChanges(checkout)) === "") return;
	await git(checkout, "git add failed", "add", "--all");
	await git(checkout, "git commit failed", "commit", "--quiet", "-m", message);
	const left = await readChanges(checkout);
	if (left !== "") throw new Error(`Changes remain after the commit:\n${left.slice(0, REPORTED_OUTPUT)}`);
}

async function mainRepository(checkout: string): Promise<string> {
	const commonDir = await git(checkout, "Cannot locate the repository", "rev-parse", "--path-format=absolute", "--git-common-dir");
	return basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
}

async function isTracked(checkout: string, branch: string, ...filter: readonly string[]): Promise<boolean> {
	const ref = `refs/remotes/origin/${branch}`;
	const listed = await git(checkout, "Cannot compare HEAD with the remote", "for-each-ref", "--format=%(refname)", ...filter, ref);
	return listed.split("\n").includes(ref);
}

async function pushCommit(checkout: string, branch: string, commit: string, wasOnRemote: boolean): Promise<void> {
	await git(checkout, "git fetch failed", "fetch", "--prune", "--quiet", "origin", "+refs/heads/*:refs/remotes/origin/*");
	if (await isTracked(checkout, branch, `--contains=${commit}`)) return;
	if (wasOnRemote && !(await isTracked(checkout, branch))) {
		throw new Error(
			`The remote branch ${branch} no longer exists, probably because its pull request was landed or closed, and it is not created again. If the new work in ${checkout} still belongs on it, push it there with \`git push origin HEAD:refs/heads/${branch}\` and try again`,
		);
	}

	const remoteHead = await git(checkout, "Cannot read the default branch", "ls-remote", "--symref", "origin", "HEAD");
	if (/^ref: refs\/heads\/(\S+)\s/m.exec(remoteHead)?.[1] === branch) {
		throw new Error(`${branch} is the default branch of the repository; work is never pushed to it directly`);
	}
	const branchRef = `refs/heads/${branch}`;
	await git(checkout, "git push failed", "push", "--force-with-lease", "--force-if-includes", "origin", `${commit}:${branchRef}`).catch(
		(error: unknown) => {
			if (!(error instanceof Error) || !LEASE_REFUSAL.test(error.message)) throw error;
			throw new Error(
				`${error.message}\nThe remote branch has commits this checkout has not integrated; fetch and integrate them, then call again.`,
			);
		},
	);
	const pushed = await git(checkout, "Cannot verify the push", "ls-remote", "origin", branchRef);
	if (!pushed.split("\n").includes(`${commit}\t${branchRef}`)) {
		throw new Error(`The remote branch ${branch} is not at ${commit} after the push`);
	}
}

export async function holdsUnpublishedWork(checkout: string, branch: string): Promise<boolean> {
	try {
		const gitDir = await git(checkout, `${checkout} is not a git checkout`, "rev-parse", "--absolute-git-dir");
		if ((await unfinishedOperation(gitDir)) !== null || (await readChanges(checkout)) !== "") return true;
		const commit = await git(checkout, "Cannot read HEAD", "rev-parse", "HEAD");
		const marker = await readBranchMarker(gitDir);
		if (marker?.branch === branch && marker.verifiedCommit === commit) return false;
		return !(await isTracked(checkout, branch, `--contains=${commit}`));
	} catch {
		return true;
	}
}

export async function publishWork(checkout: string, branch: string, message: string): Promise<Result<{ readonly commit: string }, string>> {
	try {
		const gitDir = await git(checkout, `${checkout} is not a git checkout`, "rev-parse", "--absolute-git-dir");
		const operation = await unfinishedOperation(gitDir);
		if (operation !== null) {
			return { ok: false, error: `A ${OPERATION_NAMES[operation]} is unfinished in ${checkout}; complete or abort it first` };
		}
		const attached = await git(checkout, "Cannot read HEAD", "rev-parse", "--symbolic-full-name", "HEAD");
		if (attached !== `refs/heads/${branch}`) {
			return { ok: false, error: `HEAD in ${checkout} is not on branch ${branch}; put the work on that branch and switch to it first` };
		}
		await commitAll(checkout, message);
		const commit = await git(checkout, "Cannot read HEAD", "rev-parse", "HEAD");
		const marker = await readBranchMarker(gitDir);
		const known = marker?.branch === branch ? marker : null;
		if (known?.verifiedCommit !== commit) {
			if (!(await isTracked(checkout, branch, `--contains=${commit}`))) {
				await lockRepo(await mainRepository(checkout), () => pushCommit(checkout, branch, commit, known?.onRemote ?? false));
			}
			await writeBranchMarker(gitDir, { repo: marker?.repo ?? "", branch, verifiedCommit: commit, onRemote: true });
			const head = await git(checkout, "Cannot read HEAD", "rev-parse", "HEAD");
			if (head !== commit) {
				return { ok: false, error: `HEAD in ${checkout} moved from ${commit} to ${head} while ${commit} was being published; try again` };
			}
		}
		return { ok: true, value: { commit } };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}
