import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, open, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import {
	type CollisionReport,
	detectTouchSetCollisions,
	normalizeTouchPath,
	SUSPENDED_MANIFEST,
	SUSPENDED_OVERLAY_PATCH,
	type SuspendedOverlayManifest,
	type TouchSet,
} from "../domain/collision.ts";
import { type Millis, millisSchema, type Result, type Role, revision, roleSchema, type Sha, shaSchema, text } from "../domain/model.ts";
import { SUSPENDED_ON_GRAPH } from "../domain/workflow.ts";

export type CollisionPortError =
	| { readonly kind: "git"; readonly cwd: string; readonly args: readonly string[]; readonly exitCode: number; readonly stderr: string }
	| { readonly kind: "io"; readonly operation: string; readonly message: string }
	| { readonly kind: "manifest-invalid"; readonly path: string; readonly reason: string }
	| { readonly kind: "patch-rejected"; readonly patch: string; readonly target: string; readonly detail: string };

export type MergeProbe =
	| { readonly kind: "clean"; readonly base: Sha; readonly tree: Sha }
	| { readonly kind: "conflict"; readonly base: Sha; readonly tree: Sha; readonly paths: readonly string[] };

export type ActiveSeatWorktree = {
	readonly ticketId: string;
	readonly role: Role;
	readonly revision: number;
	readonly state: string;
	readonly startedAt: Millis;
	readonly worktree: string;
	readonly base: string;
};
export type CollisionEvidence = "touch-sets" | "merge-probes";
export type ScanOptions = { readonly at: Millis; readonly evidence: CollisionEvidence };
export type MergeEvidence = { readonly leader: string; readonly follower: string; readonly probe: MergeProbe };
export type CollisionScan = {
	readonly touchSets: readonly TouchSet[];
	readonly report: CollisionReport;
	readonly merges: readonly MergeEvidence[];
};
export type SuspensionRecord = Omit<SuspendedOverlayManifest, "kind" | "touched" | "overlayPatch">;

type Outcome<T> = Promise<Result<T, CollisionPortError>>;
type GitRun = { readonly exitCode: number; readonly stdout: string; readonly stderr: string };
type ObservedSeat = { readonly seat: ActiveSeatWorktree; readonly repository: string; readonly set: TouchSet };

const manifestSchema = z
	.object({
		kind: z.literal(SUSPENDED_ON_GRAPH),
		ticketId: text,
		role: roleSchema,
		revision,
		resumeState: text,
		base: shaSchema,
		leader: text,
		conflictPaths: z.array(text),
		touched: z.array(text),
		overlayPatch: z.literal(SUSPENDED_OVERLAY_PATCH),
		suspendedAt: millisSchema,
	})
	.strict();

const ok = <T>(value: T): Result<T, CollisionPortError> => ({ ok: true, value });
const fail = <T>(error: CollisionPortError): Result<T, CollisionPortError> => ({ ok: false, error });
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const fields = (output: string) => output.split("\0").filter((field) => field.length > 0);
const touchPaths = (paths: readonly string[]) =>
	[...new Set(paths.map(normalizeTouchPath).filter((path) => path.length > 0))].sort(byCodeUnit);

function collect<T>(results: readonly Result<T, CollisionPortError>[]): Result<T[], CollisionPortError> {
	const values: T[] = [];
	for (const result of results) {
		if (!result.ok) return result;
		values.push(result.value);
	}
	return ok(values);
}

async function attempt<T>(operation: string, work: () => Promise<T>): Outcome<T> {
	try {
		return ok(await work());
	} catch (error) {
		return fail({ kind: "io", operation, message: error instanceof Error ? error.message : String(error) });
	}
}

function spawnGit(cwd: string, args: readonly string[], env: Readonly<Record<string, string>> = {}): Outcome<GitRun> {
	return attempt(`git ${args.join(" ")}`, async () => {
		const child = Bun.spawn(["git", "-C", cwd, ...args], {
			env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", ...env },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		return { exitCode, stdout, stderr };
	});
}

async function git(cwd: string, args: readonly string[], env?: Readonly<Record<string, string>>): Outcome<string> {
	const run = await spawnGit(cwd, args, env);
	if (!run.ok) return run;
	const { exitCode, stdout, stderr } = run.value;
	return exitCode === 0 ? ok(stdout) : fail({ kind: "git", cwd, args, exitCode, stderr: stderr.trim() });
}

async function commitOf(cwd: string, ref: string): Outcome<Sha> {
	const sha = await git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]);
	return sha.ok ? ok(sha.value.trim()) : sha;
}

async function forkPoint(cwd: string, ref: string): Outcome<Sha> {
	const sha = await git(cwd, ["merge-base", ref, "HEAD"]);
	return sha.ok ? ok(sha.value.trim()) : sha;
}

async function touchedSince(worktree: string, base: Sha | null): Outcome<string[]> {
	const [status, committed] = await Promise.all([
		git(worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]),
		base === null ? Promise.resolve(ok("")) : git(worktree, ["diff-tree", "-r", "--name-only", "-z", "--no-renames", base, "HEAD"]),
	]);
	if (!status.ok) return status;
	if (!committed.ok) return committed;
	return ok(touchPaths([...fields(status.value).map((record) => record.slice(3)), ...fields(committed.value)]));
}

async function snapshotTree(worktree: string): Outcome<Sha> {
	const index = await git(worktree, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
	if (!index.ok) return index;
	const scratch = await attempt("create snapshot index directory", () => mkdtemp(join(tmpdir(), "dispatch-snapshot-")));
	if (!scratch.ok) return scratch;
	try {
		const source = index.value.trim(),
			env = { GIT_INDEX_FILE: join(scratch.value, "index") };
		const copied = await attempt(`copy ${source}`, () => copyFile(source, env.GIT_INDEX_FILE));
		if (!copied.ok) return copied;
		const added = await git(worktree, ["add", "--all"], env);
		if (!added.ok) return added;
		const tree = await git(worktree, ["write-tree"], env);
		return tree.ok ? ok(tree.value.trim()) : tree;
	} finally {
		await rm(scratch.value, { recursive: true, force: true }).catch(() => undefined);
	}
}

async function mergeSnapshots(cwd: string, base: Sha, left: Sha, right: Sha): Outcome<MergeProbe> {
	const args = ["merge-tree", "--write-tree", "--name-only", "-z", "--no-messages", `--merge-base=${base}`, left, right];
	const run = await spawnGit(cwd, args);
	if (!run.ok) return run;
	const { exitCode, stdout, stderr } = run.value;
	if (exitCode !== 0 && exitCode !== 1) return fail({ kind: "git", cwd, args, exitCode, stderr: stderr.trim() });
	const output = fields(stdout),
		tree = output[0]!;
	return ok(exitCode === 0 ? { kind: "clean", base, tree } : { kind: "conflict", base, tree, paths: touchPaths(output.slice(1)) });
}

async function observe(seat: ActiveSeatWorktree): Outcome<ObservedSeat> {
	const [repository, base] = await Promise.all([
		git(seat.worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
		forkPoint(seat.worktree, seat.base),
	]);
	if (!repository.ok) return repository;
	if (!base.ok) return base;
	const paths = await touchedSince(seat.worktree, base.value);
	if (!paths.ok) return paths;
	return ok({
		seat,
		repository: repository.value.trim(),
		set: {
			ticketId: seat.ticketId,
			role: seat.role,
			revision: seat.revision,
			state: seat.state,
			head: base.value,
			startedAt: seat.startedAt,
			paths: paths.value,
		},
	});
}

async function probeCollisions(seats: readonly ObservedSeat[], report: CollisionReport): Outcome<MergeEvidence[]> {
	const byTicket = new Map(seats.map((item) => [item.set.ticketId, item]));
	const involved = [...new Set(report.collisions.flatMap((collision) => [collision.leader, collision.follower]))];
	const snapshots = collect(
		await Promise.all(
			involved.map(async (ticketId) => {
				const tree = await snapshotTree(byTicket.get(ticketId)!.seat.worktree);
				return tree.ok ? ok([ticketId, tree.value] as const) : tree;
			}),
		),
	);
	if (!snapshots.ok) return snapshots;
	const trees = new Map(snapshots.value);
	return collect(
		await Promise.all(
			report.collisions.map(async ({ leader, follower }) => {
				const seat = byTicket.get(follower)!;
				const probe = await mergeSnapshots(seat.seat.worktree, seat.set.head, trees.get(leader)!, trees.get(follower)!);
				return probe.ok ? ok({ leader, follower, probe: probe.value }) : probe;
			}),
		),
	);
}

async function syncPath(path: string): Promise<void> {
	const handle = await open(path, "r");
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

async function persist(directory: string, name: string, produce: (temporary: string) => Outcome<unknown>): Outcome<string> {
	const temporary = join(directory, `.${name}.${randomUUID()}.tmp`),
		target = join(directory, name);
	const produced = await produce(temporary);
	const durable = produced.ok
		? await attempt(`persist ${target}`, async () => {
				await syncPath(temporary);
				await rename(temporary, target);
				await syncPath(directory);
			})
		: produced;
	if (durable.ok) return ok(target);
	await unlink(temporary).catch(() => undefined);
	return durable;
}

function parseManifest(path: string, contents: string): Result<SuspendedOverlayManifest, CollisionPortError> {
	let value: unknown;
	try {
		value = JSON.parse(contents);
	} catch (error) {
		return fail({ kind: "manifest-invalid", path, reason: error instanceof Error ? error.message : String(error) });
	}
	const parsed = manifestSchema.safeParse(value);
	return parsed.success
		? ok(parsed.data)
		: fail({
				kind: "manifest-invalid",
				path,
				reason: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
			});
}

export function describeCollisionError(error: CollisionPortError): string {
	switch (error.kind) {
		case "git":
			return `git ${error.args.join(" ")} in ${error.cwd} exited ${error.exitCode}: ${error.stderr}`;
		case "io":
			return `${error.operation}: ${error.message}`;
		case "manifest-invalid":
			return `${error.path} is not a suspended overlay manifest: ${error.reason}`;
		case "patch-rejected":
			return `${error.patch} does not apply to ${error.target}: ${error.detail}`;
	}
}

export async function collectWorktreeTouchSet(worktreePath: string, baseRef?: string): Outcome<readonly string[]> {
	if (baseRef === undefined) return touchedSince(worktreePath, null);
	const base = await forkPoint(worktreePath, baseRef);
	return base.ok ? touchedSince(worktreePath, base.value) : base;
}

export async function probeEphemeralMergeConflict(worktreeA: string, worktreeB: string, baseRef: string): Outcome<MergeProbe> {
	const [base, left, right] = await Promise.all([commitOf(worktreeA, baseRef), snapshotTree(worktreeA), snapshotTree(worktreeB)]);
	if (!base.ok) return base;
	if (!left.ok) return left;
	if (!right.ok) return right;
	return mergeSnapshots(worktreeA, base.value, left.value, right.value);
}

export async function scanActiveWorktreeCollisions(entries: readonly ActiveSeatWorktree[], options: ScanOptions): Outcome<CollisionScan> {
	const observed = collect(await Promise.all(entries.map(observe)));
	if (!observed.ok) return observed;
	const repositories = new Map<string, ObservedSeat[]>();
	for (const item of observed.value) {
		const group = repositories.get(item.repository);
		if (group) group.push(item);
		else repositories.set(item.repository, [item]);
	}
	const groups = [...repositories.entries()]
		.sort(([a], [b]) => byCodeUnit(a, b))
		.map(([, seats]) => ({
			seats,
			report: detectTouchSetCollisions(
				seats.map((item) => item.set),
				options.at,
			),
		}));
	const touchSets = observed.value.map((item) => item.set);
	const report: CollisionReport = {
		running: groups.flatMap((group) => group.report.running),
		collisions: groups.flatMap((group) => group.report.collisions),
		suspended: groups.flatMap((group) => group.report.suspended),
	};
	switch (options.evidence) {
		case "touch-sets":
			return ok({ touchSets, report, merges: [] });
		case "merge-probes": {
			const merges = collect(await Promise.all(groups.map((group) => probeCollisions(group.seats, group.report))));
			return merges.ok ? ok({ touchSets, report, merges: merges.value.flat() }) : merges;
		}
	}
}

export async function captureSuspendedOverlay(
	worktreePath: string,
	outputDir: string,
	metadata: SuspensionRecord,
): Outcome<SuspendedOverlayManifest> {
	const directory = resolve(outputDir);
	const tree = await snapshotTree(worktreePath);
	if (!tree.ok) return tree;
	const touched = await git(worktreePath, ["diff-tree", "-r", "--name-only", "-z", "--no-renames", metadata.base, tree.value]);
	if (!touched.ok) return touched;
	const manifest: SuspendedOverlayManifest = {
		kind: SUSPENDED_ON_GRAPH,
		ticketId: metadata.ticketId,
		role: metadata.role,
		revision: metadata.revision,
		resumeState: metadata.resumeState,
		base: metadata.base,
		leader: metadata.leader,
		conflictPaths: metadata.conflictPaths,
		touched: touchPaths(fields(touched.value)),
		overlayPatch: SUSPENDED_OVERLAY_PATCH,
		suspendedAt: metadata.suspendedAt,
	};
	const prepared = await attempt(`create ${directory}`, () => mkdir(directory, { recursive: true, mode: 0o700 }));
	if (!prepared.ok) return prepared;
	const patch = await persist(directory, SUSPENDED_OVERLAY_PATCH, (temporary) =>
		git(worktreePath, ["diff-tree", "-p", "--binary", "--full-index", "--no-renames", `--output=${temporary}`, metadata.base, tree.value]),
	);
	if (!patch.ok) return patch;
	const written = await persist(directory, SUSPENDED_MANIFEST, (temporary) =>
		attempt(`write ${temporary}`, () => writeFile(temporary, `${JSON.stringify(manifest, null, "\t")}\n`, { flag: "wx", mode: 0o600 })),
	);
	return written.ok ? ok(manifest) : written;
}

export async function applySuspendedOverlay(targetWorktreePath: string, overlayDir: string): Outcome<SuspendedOverlayManifest> {
	const manifestPath = resolve(overlayDir, SUSPENDED_MANIFEST);
	const contents = await attempt(`read ${manifestPath}`, () => readFile(manifestPath, "utf8"));
	if (!contents.ok) return contents;
	const manifest = parseManifest(manifestPath, contents.value);
	if (!manifest.ok) return manifest;
	const patch = resolve(overlayDir, manifest.value.overlayPatch);
	const args = ["apply", "--allow-empty", "--whitespace=nowarn", patch];
	const run = await spawnGit(targetWorktreePath, args);
	if (!run.ok) return run;
	const { exitCode, stderr } = run.value;
	if (exitCode === 0) return manifest;
	return exitCode === 1
		? fail({ kind: "patch-rejected", patch, target: targetWorktreePath, detail: stderr.trim() })
		: fail({ kind: "git", cwd: targetWorktreePath, args, exitCode, stderr: stderr.trim() });
}
