import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Ref } from "../../../skills/gh-contract/src/contract/index.ts";
import type { AgendaState, Millis, Result } from "../domain/types.ts";

export type PidLock = {
	readonly pid: number;
	readonly agendaId: string;
	readonly rootKey: string;
	readonly startedAt: Millis;
	readonly logPath: string;
};

export type AgendaEvent = {
	readonly at: string;
	readonly kind: string;
	readonly target?: string;
	readonly detail: string;
	readonly data?: Readonly<Record<string, unknown>>;
};

export function agendaIdForRef(ref: Ref): string {
	return `${ref.repo.owner}__${ref.repo.name}__${ref.number}`.toLowerCase();
}

export function agendaDir(dataDir: string, agendaId: string): string {
	return join(dataDir, "agendas", agendaId);
}

export function stateFilePath(dataDir: string, agendaId: string): string {
	return join(agendaDir(dataDir, agendaId), "state.json");
}

export function eventsFilePath(dataDir: string, agendaId: string): string {
	return join(agendaDir(dataDir, agendaId), "events.jsonl");
}

export function pidFilePath(dataDir: string, agendaId: string): string {
	return join(agendaDir(dataDir, agendaId), "daemon.pid");
}

export function daemonLogPath(dataDir: string, agendaId: string): string {
	return join(agendaDir(dataDir, agendaId), "daemon.log");
}

export function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export async function readPidLock(dataDir: string, agendaId: string): Promise<PidLock | null> {
	const raw = await readFile(pidFilePath(dataDir, agendaId), "utf8").catch(() => null);
	if (raw === null) return null;
	try {
		const parsed = JSON.parse(raw) as Partial<PidLock>;
		if (typeof parsed.pid !== "number" || typeof parsed.agendaId !== "string" || typeof parsed.rootKey !== "string") {
			return null;
		}
		return {
			pid: parsed.pid,
			agendaId: parsed.agendaId,
			rootKey: parsed.rootKey,
			startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
			logPath: typeof parsed.logPath === "string" ? parsed.logPath : daemonLogPath(dataDir, agendaId),
		};
	} catch {
		return null;
	}
}

export async function acquirePidLock(dataDir: string, agendaId: string, rootKey: string): Promise<Result<PidLock, PidLock>> {
	const dir = agendaDir(dataDir, agendaId);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const existing = await readPidLock(dataDir, agendaId);
	if (existing !== null && existing.pid !== process.pid && isPidAlive(existing.pid)) {
		return { ok: false, error: existing };
	}
	const lock: PidLock = {
		pid: process.pid,
		agendaId,
		rootKey,
		startedAt: Date.now(),
		logPath: daemonLogPath(dataDir, agendaId),
	};
	const tmp = `${pidFilePath(dataDir, agendaId)}.${process.pid}.tmp`;
	await writeFile(tmp, `${JSON.stringify(lock, null, 2)}\n`, { mode: 0o600 });
	await rename(tmp, pidFilePath(dataDir, agendaId));
	return { ok: true, value: lock };
}

export async function releasePidLock(dataDir: string, agendaId: string): Promise<void> {
	const existing = await readPidLock(dataDir, agendaId);
	if (existing !== null && existing.pid !== process.pid) return;
	await rm(pidFilePath(dataDir, agendaId), { force: true });
}

export async function saveAgendaState(dataDir: string, state: AgendaState): Promise<void> {
	const dir = agendaDir(dataDir, state.agendaId);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const target = stateFilePath(dataDir, state.agendaId);
	const tmp = `${target}.${process.pid}.tmp`;
	await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
	await rename(tmp, target);
}

export async function loadAgendaState(dataDir: string, agendaId: string): Promise<AgendaState | null> {
	const raw = await readFile(stateFilePath(dataDir, agendaId), "utf8").catch(() => null);
	if (raw === null) return null;
	try {
		const parsed = JSON.parse(raw) as Partial<AgendaState>;
		if (parsed.version !== 1 || typeof parsed.agendaId !== "string" || typeof parsed.rootKey !== "string") return null;
		return parsed as AgendaState;
	} catch {
		return null;
	}
}

export async function appendAgendaEvent(dataDir: string, agendaId: string, event: Omit<AgendaEvent, "at">): Promise<void> {
	const dir = agendaDir(dataDir, agendaId);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const entry: AgendaEvent = { at: new Date().toISOString(), ...event };
	await appendFile(eventsFilePath(dataDir, agendaId), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

export async function readAgendaEvents(dataDir: string, agendaId: string, tail = 50): Promise<readonly AgendaEvent[]> {
	const raw = await readFile(eventsFilePath(dataDir, agendaId), "utf8").catch(() => null);
	if (raw === null) return [];
	const lines = raw
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "");
	return lines.slice(-tail).flatMap((line) => {
		try {
			return [JSON.parse(line) as AgendaEvent];
		} catch {
			return [];
		}
	});
}

export type AgendaSummary = {
	readonly agendaId: string;
	readonly rootKey: string;
	readonly status: AgendaState["status"];
	readonly pid: number | null;
	readonly alive: boolean;
	readonly activeSeatCount: number;
	readonly itemCount: number;
	readonly updatedAt: Millis;
};

export async function listAgendas(dataDir: string): Promise<readonly AgendaSummary[]> {
	const root = join(dataDir, "agendas");
	const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
	const out: AgendaSummary[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const state = await loadAgendaState(dataDir, entry.name);
		if (state === null) continue;
		const lock = await readPidLock(dataDir, entry.name);
		const alive = lock !== null && isPidAlive(lock.pid);
		out.push({
			agendaId: state.agendaId,
			rootKey: state.rootKey,
			status: state.status,
			pid: alive ? lock.pid : null,
			alive,
			activeSeatCount: Object.keys(state.activeSeats).length,
			itemCount: Object.keys(state.items).length,
			updatedAt: state.updatedAt,
		});
	}
	return out.sort((a, b) => b.updatedAt - a.updatedAt);
}
