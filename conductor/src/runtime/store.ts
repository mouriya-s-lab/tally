import { readFileSync, statSync } from "node:fs";
import { appendFile, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Ref } from "../../../skills/gh-contract/src/contract/index.ts";
import { lastProgressAt } from "../domain/machine.ts";
import type { AgendaEventKind, AgendaState, Millis, Result } from "../domain/types.ts";
import { currentProcessGroup, tryLockExclusive } from "../ports/flock.ts";
import { discardLeftovers, keptSeatsAgendaDir, worktreeAgendaDir } from "../ports/kept-seats.ts";
import { listBranchCheckouts } from "../ports/worktrees.ts";
import { parseAgendaState } from "./state-codec.ts";

export type { AgendaEventKind };
export { keptSeatsAgendaDir, worktreeAgendaDir };

const COMMIT_SHA = /^[0-9a-f]{40,64}$/i;
const LOCK_RETRY_MS = [5, 20, 80];

function readTextSync(path: string): string | null {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return null;
	}
}

function findGitEntry(startDir: string): string | null {
	let dir = resolve(startDir);
	for (;;) {
		const candidate = join(dir, ".git");
		try {
			statSync(candidate);
			return candidate;
		} catch {}
		const parent = dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

function resolvePackedRef(packedPath: string, refName: string): string | null {
	const raw = readTextSync(packedPath);
	if (raw === null) return null;
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("^")) continue;
		const space = trimmed.indexOf(" ");
		if (space <= 0) continue;
		const sha = trimmed.slice(0, space);
		const name = trimmed.slice(space + 1).trim();
		if (name === refName && COMMIT_SHA.test(sha)) return sha.toLowerCase();
	}
	return null;
}

function resolveGitRef(gitDir: string, commonDir: string, refName: string, depth: number): string | null {
	if (depth <= 0 || refName === "") return null;
	const looseCandidates = commonDir === gitDir ? [join(gitDir, refName)] : [join(gitDir, refName), join(commonDir, refName)];
	for (const candidate of looseCandidates) {
		const raw = readTextSync(candidate);
		if (raw === null) continue;
		const val = raw.trim();
		if (COMMIT_SHA.test(val)) return val.toLowerCase();
		if (val.startsWith("ref:")) {
			return resolveGitRef(gitDir, commonDir, val.slice("ref:".length).trim(), depth - 1);
		}
	}
	const packedCandidates =
		commonDir === gitDir ? [join(gitDir, "packed-refs")] : [join(commonDir, "packed-refs"), join(gitDir, "packed-refs")];
	for (const candidate of packedCandidates) {
		const found = resolvePackedRef(candidate, refName);
		if (found !== null) return found;
	}
	return null;
}

export function currentConductorCodeRev(startDir: string = dirname(fileURLToPath(import.meta.url))): string | null {
	const gitEntry = findGitEntry(startDir);
	if (gitEntry === null) return null;
	let gitDir: string;
	try {
		const st = statSync(gitEntry);
		if (st.isDirectory()) {
			gitDir = gitEntry;
		} else if (st.isFile()) {
			const content = readTextSync(gitEntry);
			if (content === null) return null;
			const match = /^gitdir:\s*(.+)$/m.exec(content);
			if (match === null) return null;
			const rawDir = match[1]!.trim();
			gitDir = isAbsolute(rawDir) ? rawDir : resolve(dirname(gitEntry), rawDir);
		} else {
			return null;
		}
	} catch {
		return null;
	}
	const commonRaw = readTextSync(join(gitDir, "commondir"))?.trim() ?? "";
	const commonDir = commonRaw === "" ? gitDir : isAbsolute(commonRaw) ? commonRaw : resolve(gitDir, commonRaw);
	const headRaw = readTextSync(join(gitDir, "HEAD"));
	if (headRaw === null) return null;
	const head = headRaw.trim();
	if (COMMIT_SHA.test(head)) return head.toLowerCase();
	if (head.startsWith("ref:")) {
		return resolveGitRef(gitDir, commonDir, head.slice("ref:".length).trim(), 5);
	}
	return null;
}

export type PidLock = {
	readonly pid: number;
	readonly pgid: number | null;
	readonly agendaId: string;
	readonly rootKey: string;
	readonly startedAt: Millis;
	readonly logPath: string;
	readonly codeRev: string | null;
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

function lockFilePath(dataDir: string, agendaId: string): string {
	return join(agendaDir(dataDir, agendaId), "daemon.lock");
}

export function daemonLogPath(dataDir: string, agendaId: string): string {
	return join(agendaDir(dataDir, agendaId), "daemon.log");
}

export function sessionAgendaDir(dataDir: string, agendaId: string): string {
	return join(dataDir, "sessions", agendaId);
}

export function historyFilePath(dataDir: string): string {
	return join(dataDir, "history.jsonl");
}

export function historyLockFilePath(dataDir: string): string {
	return join(dataDir, "history.lock");
}

export async function purgeAgenda(dataDir: string, agendaId: string): Promise<readonly string[]> {
	const stopFailures = await discardLeftovers({ dataDir, agendaId, folderId: null });
	const removeUnlessWorkRemains = async (dir: string): Promise<void> => {
		if ((await listBranchCheckouts(dir)).length === 0) await rm(dir, { recursive: true, force: true });
	};
	await Promise.all([
		rm(agendaDir(dataDir, agendaId), { recursive: true, force: true }),
		removeUnlessWorkRemains(worktreeAgendaDir(dataDir, agendaId)),
		removeUnlessWorkRemains(keptSeatsAgendaDir(dataDir, agendaId)),
		rm(sessionAgendaDir(dataDir, agendaId), { recursive: true, force: true }),
	]);
	return stopFailures;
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
			pgid: typeof parsed.pgid === "number" && Number.isInteger(parsed.pgid) && parsed.pgid > 0 ? parsed.pgid : null,
			agendaId: parsed.agendaId,
			rootKey: parsed.rootKey,
			startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
			logPath: typeof parsed.logPath === "string" ? parsed.logPath : daemonLogPath(dataDir, agendaId),
			codeRev: typeof parsed.codeRev === "string" && parsed.codeRev.trim() !== "" ? parsed.codeRev : null,
		};
	} catch {
		return null;
	}
}

export type AgendaLock = { readonly info: PidLock; release(): Promise<void> };

export type LockHeld = { readonly kind: "held"; readonly holder: PidLock | null };

export async function acquireAgendaLock(dataDir: string, agendaId: string, rootKey: string): Promise<Result<AgendaLock, LockHeld>> {
	await mkdir(agendaDir(dataDir, agendaId), { recursive: true, mode: 0o700 });
	const path = lockFilePath(dataDir, agendaId);
	const handle = await open(path, "a", 0o600);
	let locked = tryLockExclusive(handle.fd, path);
	for (const delay of LOCK_RETRY_MS) {
		if (locked) break;
		await Bun.sleep(delay);
		locked = tryLockExclusive(handle.fd, path);
	}
	if (!locked) {
		await handle.close();
		return { ok: false, error: { kind: "held", holder: await readPidLock(dataDir, agendaId) } };
	}
	const pgrp = currentProcessGroup();
	const info: PidLock = {
		pid: process.pid,
		pgid: pgrp === process.pid ? pgrp : null,
		agendaId,
		rootKey,
		startedAt: Date.now(),
		logPath: daemonLogPath(dataDir, agendaId),
		codeRev: currentConductorCodeRev(),
	};
	const tmp = `${pidFilePath(dataDir, agendaId)}.${process.pid}.tmp`;
	await writeFile(tmp, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
	await rename(tmp, pidFilePath(dataDir, agendaId));
	return { ok: true, value: { info, release: () => handle.close() } };
}

export async function agendaLockHolder(dataDir: string, agendaId: string): Promise<PidLock | null> {
	const path = lockFilePath(dataDir, agendaId);
	const handle = await open(path, "a", 0o600).catch(() => null);
	if (handle === null) return null;
	try {
		if (tryLockExclusive(handle.fd, path)) return null;
		return (
			(await readPidLock(dataDir, agendaId)) ?? {
				pid: 0,
				pgid: null,
				agendaId,
				rootKey: "",
				startedAt: 0,
				logPath: daemonLogPath(dataDir, agendaId),
				codeRev: null,
			}
		);
	} finally {
		await handle.close();
	}
}

export async function saveAgendaState(dataDir: string, state: AgendaState): Promise<void> {
	const dir = agendaDir(dataDir, state.agendaId);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const target = stateFilePath(dataDir, state.agendaId);
	const tmp = `${target}.${process.pid}.tmp`;
	await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
	await rename(tmp, target);
}

export async function loadAgendaState(dataDir: string, agendaId: string): Promise<Result<AgendaState | null, string>> {
	const raw = await readFile(stateFilePath(dataDir, agendaId), "utf8").catch(() => null);
	if (raw === null) return { ok: true, value: null };
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch (error) {
		return { ok: false, error: `state.json is not JSON: ${error instanceof Error ? error.message : String(error)}` };
	}
	return parseAgendaState(json);
}

export async function appendAgendaEvent(dataDir: string, agendaId: string, event: Omit<AgendaEvent, "at">): Promise<void> {
	const dir = agendaDir(dataDir, agendaId);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const entry: AgendaEvent = { at: new Date().toISOString(), ...event };
	await appendFile(eventsFilePath(dataDir, agendaId), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

export async function readAllAgendaEvents(dataDir: string, agendaId: string): Promise<readonly AgendaEvent[]> {
	const raw = await readFile(eventsFilePath(dataDir, agendaId), "utf8").catch(() => null);
	if (raw === null) return [];
	const lines = raw
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "");
	return lines.flatMap((line) => {
		try {
			return [JSON.parse(line) as AgendaEvent];
		} catch {
			return [];
		}
	});
}

export async function readAgendaEvents(dataDir: string, agendaId: string, tail = 50): Promise<readonly AgendaEvent[]> {
	const all = await readAllAgendaEvents(dataDir, agendaId);
	return all.slice(-tail);
}

export type AgendaSummary = {
	readonly agendaId: string;
	readonly rootKey: string;
	readonly status: AgendaState["status"];
	readonly daemonAlive: boolean;
	readonly pid: number | null;
	readonly pgid: number | null;
	readonly daemonCodeRev: string | null;
	readonly currentCodeRev: string | null;
	readonly codeDrift: boolean;
	readonly pausedAt: Millis | null;
	readonly workspace: string | null;
	readonly resources: readonly string[];
	readonly acceptanceCycles: number;
	readonly dynamicFindings: number;
	readonly dynamicFindingsByRepo: Readonly<Record<string, number>>;
	readonly upstreamIssuesFiled: number;
	readonly resourceHeldSince: Millis | null;
	readonly activeSeatCount: number;
	readonly itemCount: number;
	readonly lastProgressAt: Millis;
	readonly updatedAt: Millis;
};

export async function listAgendas(dataDir: string): Promise<readonly AgendaSummary[]> {
	const root = join(dataDir, "agendas");
	const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
	const currentCodeRev = currentConductorCodeRev();
	const out: AgendaSummary[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const loaded = await loadAgendaState(dataDir, entry.name);
		if (!loaded.ok || loaded.value === null) continue;
		const state = loaded.value;
		const holder = await agendaLockHolder(dataDir, entry.name);
		const daemonCodeRev = holder?.codeRev ?? null;
		const codeDrift = holder !== null && holder.pid > 0 && currentCodeRev !== null && daemonCodeRev !== currentCodeRev;
		out.push({
			agendaId: state.agendaId,
			rootKey: state.rootKey,
			status: state.status,
			daemonAlive: holder !== null,
			pid: holder?.pid ?? null,
			pgid: holder?.pgid ?? null,
			daemonCodeRev,
			currentCodeRev,
			codeDrift,
			pausedAt: state.pausedAt,
			workspace: state.launch.workspace,
			resources: state.resources,
			acceptanceCycles: state.transit.acceptanceCycles,
			dynamicFindings: state.transit.dynamicFindings,
			dynamicFindingsByRepo: state.transit.dynamicFindingsByRepo,
			upstreamIssuesFiled: state.transit.upstreamIssuesFiled,
			resourceHeldSince: state.transit.resourceHeldSince,
			activeSeatCount: Object.keys(state.activeSeats).length,
			itemCount: Object.keys(state.items).length,
			lastProgressAt: lastProgressAt(state),
			updatedAt: state.updatedAt,
		});
	}
	return out.sort((a, b) => b.updatedAt - a.updatedAt);
}
