import { existsSync } from "node:fs";
import { join } from "node:path";
import { HARNESSES } from "../harness/index.ts";
import type { HarnessLeftovers, HarnessTable, LeftoverScope } from "../harness/strategy.ts";
import { holdsUnpublishedWork } from "./published-work.ts";
import { type KeptCheckout, listBranchCheckouts, type WorktreeManager } from "./worktrees.ts";

export type FolderReport = {
	readonly unpublished: readonly KeptCheckout[];
	readonly failures: readonly string[];
};

export type AgendaScope = Omit<LeftoverScope, "folderId">;

export function keptSeatsAgendaDir(dataDir: string, agendaId: string): string {
	return join(dataDir, "seats", agendaId);
}

export function worktreeAgendaDir(dataDir: string, agendaId: string): string {
	return join(dataDir, "worktrees", agendaId);
}

export function describeUnpublished({ path, branch, reason }: KeptCheckout): string {
	return `${path} was kept: its work on ${branch} could not be committed and pushed (${reason})`;
}

export function describeBlocked(kept: KeptCheckout, sameSeatContinues: boolean): string {
	const next = sameSeatContinues
		? "The same seat can continue in that folder once the lead directs this target"
		: "No seat can continue in that folder: the lead fixes the cause there, or commits and pushes its work, before directing this target";
	return `${describeUnpublished(kept)}. ${next}`;
}

export function describeReport({ unpublished, failures }: FolderReport): readonly string[] {
	return [...failures, ...unpublished.map(describeUnpublished)];
}

function mergeReports(...reports: readonly FolderReport[]): FolderReport {
	return {
		unpublished: reports.flatMap((report) => report.unpublished),
		failures: reports.flatMap((report) => report.failures),
	};
}

async function forEachHarness(
	harnesses: HarnessTable,
	work: (leftovers: HarnessLeftovers) => Promise<readonly string[]>,
): Promise<readonly string[]> {
	const strategies = Object.values(harnesses);
	return (await Promise.all(strategies.map(({ leftovers }) => (leftovers === null ? [] : work(leftovers))))).flat();
}

export function stopLeftovers(scope: LeftoverScope, harnesses: HarnessTable = HARNESSES): Promise<readonly string[]> {
	return forEachHarness(harnesses, (leftovers) => leftovers.stop(scope));
}

export function discardLeftovers(scope: LeftoverScope, harnesses: HarnessTable = HARNESSES): Promise<readonly string[]> {
	return forEachHarness(harnesses, (leftovers) => leftovers.discard(scope));
}

export async function discardFolder(folder: string, worktrees: Pick<WorktreeManager, "discardStale">): Promise<FolderReport> {
	const kept = await worktrees.discardStale(folder).catch((error) => (error instanceof Error ? error.message : String(error)));
	if (typeof kept === "string") return { unpublished: [], failures: [`seat folder ${folder} could not be removed (${kept})`] };
	const remains = kept.length === 0 && existsSync(folder);
	return { unpublished: kept, failures: remains ? [`seat folder ${folder} could not be removed (files remain)`] : [] };
}

export async function discardKeptSeats(
	scope: LeftoverScope,
	worktrees: Pick<WorktreeManager, "discardStale">,
	harnesses: HarnessTable = HARNESSES,
): Promise<FolderReport> {
	const failures = await discardLeftovers(scope, harnesses);
	const root = keptSeatsAgendaDir(scope.dataDir, scope.agendaId);
	const folder = await discardFolder(scope.folderId === null ? root : join(root, scope.folderId), worktrees);
	return mergeReports({ unpublished: [], failures }, folder);
}

export async function discardAgendaFolders(
	scope: AgendaScope,
	worktrees: Pick<WorktreeManager, "discardStale">,
	harnesses: HarnessTable = HARNESSES,
): Promise<FolderReport> {
	const kept = await discardKeptSeats({ ...scope, folderId: null }, worktrees, harnesses);
	return mergeReports(kept, await discardFolder(worktreeAgendaDir(scope.dataDir, scope.agendaId), worktrees));
}

export async function agendaHoldsUnpublishedWork({ dataDir, agendaId }: AgendaScope): Promise<boolean> {
	for (const root of [keptSeatsAgendaDir(dataDir, agendaId), worktreeAgendaDir(dataDir, agendaId)]) {
		for (const { path, branch } of await listBranchCheckouts(root)) {
			if (await holdsUnpublishedWork(path, branch)) return true;
		}
	}
	return false;
}

export async function reclaimAgendaFolders(
	scope: AgendaScope,
	worktrees: Pick<WorktreeManager, "discardStale" | "publish">,
	harnesses: HarnessTable = HARNESSES,
): Promise<FolderReport> {
	const failures = await stopLeftovers({ ...scope, folderId: null }, harnesses);
	const unpublished: KeptCheckout[] = [];
	for (const checkout of await listBranchCheckouts(keptSeatsAgendaDir(scope.dataDir, scope.agendaId))) {
		const kept = await worktrees.publish(checkout, "none");
		if (kept !== null) unpublished.push(kept);
	}
	return mergeReports({ unpublished, failures }, await discardFolder(worktreeAgendaDir(scope.dataDir, scope.agendaId), worktrees));
}
