import { readdir, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { repoKey } from "../../../skills/gh-contract/src/contract/index.ts";
import { slugifyBranch } from "../domain/dsl.ts";
import type { Result, SeatConversation } from "../domain/types.ts";
import type { HarnessTable, SeatFolderPolicy } from "../harness/strategy.ts";
import { describeReport, discardFolder, discardKeptSeats, keptSeatsAgendaDir, stopLeftovers, worktreeAgendaDir } from "./kept-seats.ts";
import type { SeatLaunchRequest } from "./seat-host.ts";
import {
	type BranchCheckout,
	type KeptCheckout,
	listBranchCheckouts,
	type PreparedWorktree,
	pathExists,
	repoLower,
	type WorktreeManager,
	type WorktreePosition,
	type WorktreeSpec,
} from "./worktrees.ts";

export type SeatWorkspace = {
	readonly folder: string;
	readonly worktree: PreparedWorktree;
	readonly companionPaths: Readonly<Record<string, string>>;
};

export type FreshWorkspace = SeatWorkspace & { discard(): Promise<readonly string[]> };

export type RefreshedWorkspace = { readonly workspace: SeatWorkspace; readonly position: WorktreePosition };

export type SeatWorkspaces = {
	prepare(req: SeatLaunchRequest, seatId: string, policy: SeatFolderPolicy): Promise<Result<FreshWorkspace, string>>;
	refresh(req: SeatLaunchRequest, prior: SeatConversation): Promise<Result<RefreshedWorkspace | null, string>>;
	publishLeftovers(
		req: SeatLaunchRequest,
		priorFolder: string | null,
		usedByOtherSeat: (folder: string) => boolean,
	): Promise<readonly KeptCheckout[]>;
};

type CompanionPlace = { readonly path: string; readonly worktreeDir: string };

type FolderLayout = {
	readonly folder: string;
	companion(spec: WorktreeSpec): CompanionPlace;
	discard(): Promise<readonly string[]>;
};

function keptCompanionPlace(folder: string, spec: WorktreeSpec): CompanionPlace {
	const worktreeDir = join(folder, ".companions", `${spec.repo.owner}__${spec.repo.name}`.toLowerCase());
	return { path: join(worktreeDir, basename(spec.repo.name)), worktreeDir };
}

async function instructionFile(dir: string): Promise<{ readonly name: "CLAUDE.md" | "AGENTS.md"; readonly path: string } | null> {
	for (const name of ["CLAUDE.md", "AGENTS.md"] as const) {
		const path = join(dir, name);
		if (await pathExists(path)) return { name, path };
	}
	return null;
}

export async function writeSeatInstructions(folder: string, checkout: string, workspace: string | null): Promise<void> {
	const shared = workspace === null ? null : await instructionFile(workspace);
	const own = await instructionFile(checkout);
	const imports = [...(shared !== null ? [shared.path] : []), ...(own?.name === "AGENTS.md" ? [own.path] : [])];
	const file = join(folder, "CLAUDE.md");
	await rm(file, { force: true });
	if (imports.length > 0) await writeFile(file, `${imports.map((path) => `@${path.replaceAll(" ", "\\ ")}`).join("\n\n")}\n`);
}

function withCleanup(error: string, failures: readonly string[]): string {
	return [error, ...failures].join("; ");
}

function describePosition(position: WorktreePosition): string {
	switch (position.kind) {
		case "at_required_commit":
			return `The checkout is clean at the required commit ${position.commit}.`;
		case "local_work_kept": {
			const facts = [
				`required commit ${position.requiredCommit}`,
				`local HEAD ${position.localHead}`,
				`${position.ahead} commit(s) ahead and ${position.behind} behind`,
				position.dirty ? "uncommitted or untracked files present" : "no uncommitted files",
				...(position.operation !== null ? [`unfinished ${position.operation.replace("_", "-")}`] : []),
			];
			return `The checkout still holds local work that was not moved: ${facts.join("; ")}. Reconcile it with the required commit before you continue, and do not discard any of it unread.`;
		}
	}
}

export function describeContinuation({ workspace, position }: RefreshedWorkspace, unpublished: KeptCheckout | undefined): string {
	const publishing =
		unpublished === undefined
			? ""
			: ` The work in it could not be committed and pushed, and nothing else may use the branch until it is; fix this first: ${unpublished.reason}`;
	return `You are continuing your earlier conversation in the same working folder \`${workspace.worktree.path}\`. ${describePosition(position)}${publishing}`;
}

export function createSeatWorkspaces(options: {
	readonly dataDir: string;
	readonly worktrees: WorktreeManager;
	readonly harnesses: HarnessTable;
}): SeatWorkspaces {
	const { dataDir, worktrees, harnesses } = options;

	const linkSiblings = async (
		req: SeatLaunchRequest,
		folder: string,
		worktreeName: string,
		companions: Readonly<Record<string, string>>,
	): Promise<void> => {
		await worktrees
			.linkWorkspaceSiblings(folder, {
				currentRepo: req.worktreeSpec.repo,
				workspace: req.workspace ?? null,
				explicitRepos: req.repos,
				companions,
				skipNames: new Set([worktreeName]),
			})
			.catch(() => {});
	};

	const layoutFor = (agendaId: string, seatId: string, policy: SeatFolderPolicy): FolderLayout => {
		switch (policy) {
			case "per_seat": {
				const root = worktreeAgendaDir(dataDir, agendaId);
				const folder = join(root, seatId);
				const companions = join(root, `${seatId}-companions`);
				return {
					folder,
					companion: ({ repo }) => ({
						path: join(companions, `${repo.owner}__${repo.name}`.toLowerCase()),
						worktreeDir: companions,
					}),
					async discard() {
						const reports = [await discardFolder(folder, worktrees), await discardFolder(companions, worktrees)];
						return reports.flatMap(describeReport);
					},
				};
			}
			case "kept": {
				const folder = join(keptSeatsAgendaDir(dataDir, agendaId), seatId);
				return {
					folder,
					companion: (spec) => keptCompanionPlace(folder, spec),
					discard: async () => describeReport(await discardKeptSeats({ dataDir, agendaId, folderId: seatId }, worktrees, harnesses)),
				};
			}
		}
	};

	return {
		async prepare(req, seatId, policy) {
			const layout = layoutFor(req.agendaId, seatId, policy);
			const { folder } = layout;
			const prepared: PreparedWorktree[] = [];
			const companionPaths: Record<string, string> = {};
			const discard = async (): Promise<readonly string[]> => {
				for (const worktree of prepared) await worktrees.release(worktree).catch(() => {});
				return layout.discard();
			};

			for (const spec of req.companionSpecs ?? []) {
				const place = layout.companion(spec);
				const companion = await worktrees.prepare(place.path, spec, { worktreeDir: place.worktreeDir });
				if (!companion.ok) {
					return { ok: false, error: withCleanup(`Companion worktree ${repoKey(spec.repo)} failed: ${companion.error}`, await discard()) };
				}
				prepared.push(companion.value);
				companionPaths[repoKey(spec.repo)] = companion.value.path;
			}

			const worktreeName = basename(req.worktreeSpec.repo.name) || "checkout";
			await linkSiblings(req, folder, worktreeName, companionPaths);
			const worktree = await worktrees.prepare(join(folder, worktreeName), req.worktreeSpec, {
				worktreeDir: folder,
				keptRoot: keptSeatsAgendaDir(dataDir, req.agendaId),
			});
			if (!worktree.ok) return { ok: false, error: withCleanup(worktree.error, await discard()) };
			prepared.push(worktree.value);
			await writeSeatInstructions(folder, worktree.value.path, req.workspace ?? null);
			return { ok: true, value: { folder, worktree: worktree.value, companionPaths, discard } };
		},

		async refresh(req, prior) {
			const { folder } = prior;
			if (dirname(folder) !== keptSeatsAgendaDir(dataDir, req.agendaId)) return { ok: true, value: null };
			const stopFailures = await stopLeftovers({ dataDir, agendaId: req.agendaId, folderId: basename(folder) }, harnesses);
			if (stopFailures.length > 0) return { ok: false, error: stopFailures.join("; ") };
			const main = await worktrees.refresh({ path: prior.worktree, folder }, req.worktreeSpec);
			if (!main.ok) {
				return main.error.kind === "missing"
					? { ok: true, value: null }
					: { ok: false, error: `Kept working folder ${folder} could not be brought up to date: ${main.error.error}` };
			}

			const companionPaths: Record<string, string> = {};
			for (const spec of req.companionSpecs ?? []) {
				const { path, worktreeDir } = keptCompanionPlace(folder, spec);
				const refreshed = await worktrees.refresh({ path, folder: worktreeDir }, spec);
				if (refreshed.ok) {
					companionPaths[repoKey(spec.repo)] = refreshed.value.worktree.path;
					continue;
				}
				let error = refreshed.error.kind === "failed" ? refreshed.error.error : null;
				if (error === null) {
					await worktrees.discardStale(worktreeDir);
					const companion = await worktrees.prepare(path, spec, { worktreeDir });
					if (companion.ok) companionPaths[repoKey(spec.repo)] = companion.value.path;
					else error = companion.error;
				}
				if (error !== null) return { ok: false, error: `Companion worktree ${repoKey(spec.repo)} failed: ${error}` };
			}

			for (const entry of await readdir(folder, { withFileTypes: true })) {
				if (entry.isSymbolicLink()) await unlink(join(folder, entry.name));
			}
			await linkSiblings(req, folder, basename(prior.worktree), companionPaths);
			const { worktree, position } = main.value;
			await writeSeatInstructions(folder, worktree.path, req.workspace ?? null);
			return { ok: true, value: { workspace: { folder, worktree, companionPaths }, position } };
		},

		async publishLeftovers({ agendaId, targetKey, worktreeSpec }, priorFolder, usedByOtherSeat) {
			if (worktreeSpec.kind !== "branch") return [];
			const repo = repoLower(worktreeSpec.repo);
			const branches = [worktreeSpec.branchName, slugifyBranch(targetKey)];
			const belongs = (checkout: BranchCheckout): boolean =>
				!usedByOtherSeat(checkout.folder) &&
				(checkout.folder === priorFolder || (checkout.repo === repo && branches.includes(checkout.branch)));
			const unpublished: KeptCheckout[] = [];
			for (const checkout of await listBranchCheckouts(keptSeatsAgendaDir(dataDir, agendaId))) {
				if (!belongs(checkout)) continue;
				const kept = await worktrees.publish(checkout, "none");
				if (kept !== null) unpublished.push(kept);
			}
			for (const checkout of await listBranchCheckouts(worktreeAgendaDir(dataDir, agendaId))) {
				if (belongs(checkout)) unpublished.push(...(await worktrees.discardStale(checkout.folder)));
			}
			return unpublished;
		},
	};
}
