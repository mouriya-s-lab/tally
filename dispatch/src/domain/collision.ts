import type { Millis, Role, Sha } from "./model.ts";
import { SUSPENDED_ON_GRAPH } from "./workflow.ts";

export const SUSPENDED_OVERLAY_PATCH = "suspended.overlay.patch";
export const SUSPENDED_MANIFEST = "suspended-manifest.json";

export type TouchSet = {
	readonly ticketId: string;
	readonly role: Role;
	readonly revision: number;
	readonly state: string;
	readonly head: Sha;
	readonly startedAt: Millis;
	readonly paths: readonly string[];
};
export type Collision = { readonly leader: string; readonly follower: string; readonly paths: readonly string[] };
export type SuspendedOverlayManifest = {
	readonly kind: typeof SUSPENDED_ON_GRAPH;
	readonly ticketId: string;
	readonly role: Role;
	readonly revision: number;
	readonly resumeState: string;
	readonly base: Sha;
	readonly leader: string;
	readonly conflictPaths: readonly string[];
	readonly touched: readonly string[];
	readonly overlayPatch: typeof SUSPENDED_OVERLAY_PATCH;
	readonly suspendedAt: Millis;
};
export type CollisionReport = {
	readonly running: readonly string[];
	readonly collisions: readonly Collision[];
	readonly suspended: readonly SuspendedOverlayManifest[];
};

export function normalizeTouchPath(path: string): string {
	return path
		.replace(/\\/g, "/")
		.replace(/\/{2,}/g, "/")
		.replace(/^(?:\.\/)+/, "");
}

function overlap(a: string, b: string): string | null {
	if (a === b) return a;
	if (a.endsWith("/") && b.startsWith(a)) return b;
	if (b.endsWith("/") && a.startsWith(b)) return a;
	return null;
}

function sortedUnique(paths: readonly string[]): string[] {
	return [...new Set(paths)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function detectTouchSetCollisions(sets: readonly TouchSet[], at: Millis): CollisionReport {
	const ordered = sets
		.map((set) => ({ set, paths: sortedUnique(set.paths.map(normalizeTouchPath).filter((path) => path.length > 0)) }))
		.sort((a, b) => a.set.startedAt - b.set.startedAt || (a.set.ticketId < b.set.ticketId ? -1 : a.set.ticketId > b.set.ticketId ? 1 : 0));
	const running: typeof ordered = [],
		collisions: Collision[] = [],
		suspended: SuspendedOverlayManifest[] = [];
	for (const entry of ordered) {
		const hits = running.flatMap((leader) => {
			const paths = sortedUnique(entry.paths.flatMap((path) => leader.paths.flatMap((other) => overlap(path, other) ?? [])));
			return paths.length ? [{ leader: leader.set.ticketId, follower: entry.set.ticketId, paths }] : [];
		});
		if (!hits.length) {
			running.push(entry);
			continue;
		}
		collisions.push(...hits);
		suspended.push({
			kind: SUSPENDED_ON_GRAPH,
			ticketId: entry.set.ticketId,
			role: entry.set.role,
			revision: entry.set.revision,
			resumeState: entry.set.state,
			base: entry.set.head,
			leader: hits[0]!.leader,
			conflictPaths: sortedUnique(hits.flatMap((hit) => hit.paths)),
			touched: entry.paths,
			overlayPatch: SUSPENDED_OVERLAY_PATCH,
			suspendedAt: at,
		});
	}
	return { running: running.map((entry) => entry.set.ticketId), collisions, suspended };
}
