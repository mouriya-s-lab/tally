import { access, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import type { Result } from "../domain/model.ts";
import { checkout, git, lockBare, type Worktree } from "./bare-cache.ts";
import { applySuspendedOverlay, describeCollisionError } from "./collision.ts";
import type { SeatLaunch } from "./contracts.ts";

export type PriorSession =
	| { readonly kind: "omp"; readonly file: string; readonly cwd: string }
	| { readonly kind: "oar"; readonly file: string; readonly cwd: string; readonly runtime: string; readonly sessionId: string };
export type PreparedWorkspace = {
	readonly path: string;
	readonly base: string | null;
	readonly prior: PriorSession | null;
	readonly tree: Worktree | null;
};
export type SeatWorkspacePort = {
	prepare(input: SeatLaunch, id: string): Promise<Result<PreparedWorkspace, string>>;
	release(workspace: PreparedWorkspace): Promise<Result<null, string>>;
	finish(agendaId: string): Promise<Result<null, string>>;
};

export const OAR_SESSION_POINTER = "dispatch-oar-session";
const pointerSchema = z
	.object({ kind: z.literal(OAR_SESSION_POINTER), runtime: z.string().min(1), sessionId: z.string().min(1), cwd: z.string().min(1) })
	.strict();
const headerSchema = z.object({ type: z.literal("session"), cwd: z.string().min(1) });
const HEADER_SCAN_LIMIT = 64;

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function recordType(value: unknown): string | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const type = (value as Record<string, unknown>).type;
	return typeof type === "string" ? type : null;
}

export function oarSessionPointer(runtime: string, sessionId: string, cwd: string): string {
	return `${JSON.stringify({ kind: OAR_SESSION_POINTER, runtime, sessionId, cwd })}\n`;
}

export async function readPriorSession(file: string): Promise<Result<PriorSession, string>> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		return { ok: false, error: `The prior seat session ${file} is unreadable: ${errorText(error)}` };
	}
	let start = 0;
	let seen = 0;
	while (start < text.length && seen < HEADER_SCAN_LIMIT) {
		const end = text.indexOf("\n", start);
		const line = (end === -1 ? text.slice(start) : text.slice(start, end)).trim();
		start = end === -1 ? text.length : end + 1;
		if (!line) continue;
		let json: unknown;
		try {
			json = JSON.parse(line);
		} catch {
			return seen === 0
				? { ok: false, error: `The prior seat session ${file} has no JSON header` }
				: { ok: false, error: `The prior seat session ${file} is neither an omp session nor an OAR session pointer` };
		}
		if (seen === 0) {
			const pointer = pointerSchema.safeParse(json);
			if (pointer.success)
				return {
					ok: true,
					value: { kind: "oar", file, cwd: pointer.data.cwd, runtime: pointer.data.runtime, sessionId: pointer.data.sessionId },
				};
		}
		seen += 1;
		const header = headerSchema.safeParse(json);
		if (header.success) return { ok: true, value: { kind: "omp", file, cwd: header.data.cwd } };
		const type = recordType(json);
		if (type === "message" || type === "custom" || type === "custom_message") break;
	}
	return seen === 0
		? { ok: false, error: `The prior seat session ${file} has no JSON header` }
		: { ok: false, error: `The prior seat session ${file} is neither an omp session nor an OAR session pointer` };
}

export async function cleanAgendaWorktrees(dataDir: string, agendaId: string): Promise<Result<null, string>> {
	const worktreesDir = join(dataDir, "worktrees"),
		reposDir = join(dataDir, "repos");
	try {
		const root = join(worktreesDir, agendaId);
		if (dirname(resolve(root)) !== resolve(worktreesDir)) return { ok: false, error: "Invalid agenda worktree directory" };
		const present = await access(root).then(
			() => true,
			() => false,
		);
		if (!present) return { ok: true, value: null };
		await rm(root, { recursive: true, force: true });
		for (const name of await readdir(reposDir))
			if (name.endsWith(".git")) {
				const bare = join(reposDir, name);
				await lockBare(bare, () => git(["-C", bare, "worktree", "prune"]));
			}
		return { ok: true, value: null };
	} catch (error) {
		return { ok: false, error: errorText(error) };
	}
}

export function bareCacheWorkspaces(dataDir: string): SeatWorkspacePort {
	const reposDir = join(dataDir, "repos"),
		worktreesDir = join(dataDir, "worktrees");
	return {
		async prepare(input, id) {
			if (input.workspace.kind === "fork") {
				if (input.seat !== "work") return { ok: false, error: "Judge sessions must never inherit history" };
				const prior = await readPriorSession(input.workspace.sessionFile);
				return prior.ok ? { ok: true, value: { path: prior.value.cwd, base: null, prior: prior.value, tree: null } } : prior;
			}
			let tree: Worktree;
			try {
				tree = await checkout(reposDir, join(worktreesDir, input.agendaId, id), input.cwd, input.workspace);
			} catch (error) {
				return { ok: false, error: errorText(error) };
			}
			if (input.seat === "work" && input.overlay !== null) {
				const applied = await applySuspendedOverlay(tree.path, input.overlay);
				if (!applied.ok) {
					await lockBare(tree.bare, () => git(["-C", tree.bare, "worktree", "remove", "--force", tree.path])).catch(() => "");
					return { ok: false, error: `The suspended overlay did not apply: ${describeCollisionError(applied.error)}` };
				}
			}
			const base = input.workspace.kind === "base" ? `refs/remotes/origin/${input.workspace.target.base}` : null;
			return { ok: true, value: { path: tree.path, base, prior: null, tree } };
		},
		async release(workspace) {
			const tree = workspace.tree;
			if (!tree) return { ok: true, value: null };
			try {
				await lockBare(tree.bare, () => git(["-C", tree.bare, "worktree", "remove", "--force", tree.path]));
				return { ok: true, value: null };
			} catch (error) {
				return { ok: false, error: errorText(error) };
			}
		},
		finish: (agendaId) => cleanAgendaWorktrees(dataDir, agendaId),
	};
}
