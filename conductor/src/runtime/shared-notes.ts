import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Ref, refKey, scanSecrets } from "../../../skills/gh-contract/src/contract/index.ts";
import { type Millis, type Result, SEAT_ROLES, type SeatRole } from "../domain/types.ts";
import { agendaDir } from "./store.ts";

export type SharedNote = {
	readonly at: Millis;
	readonly role: SeatRole;
	readonly targetKey: string;
	readonly text: string;
};

const NOTE_LIMIT = 4_000;
const NOTES_IN_BRIEF = 40;
const COMMENT_LIMIT = 60_000;
const COMMENT_HEADER = "<!-- tally-shared-notes -->\n## 席位共享信息汇总";

export function sharedNotesPath(dataDir: string, agendaId: string): string {
	return join(agendaDir(dataDir, agendaId), "shared-notes.jsonl");
}

export function unpublishedNotesPath(dataDir: string, agendaId: string): string {
	return join(dataDir, "shared-notes", `${agendaId}.md`);
}

export function visibleNotes(notes: readonly SharedNote[], role: SeatRole): readonly SharedNote[] {
	const sources: readonly SeatRole[] = role === "env_prep" || role === "acceptance" ? ["env_prep", "acceptance"] : [role];
	return notes.filter((note) => sources.includes(note.role));
}

function parseNote(line: string): readonly SharedNote[] {
	try {
		const { at, role, targetKey, text } = JSON.parse(line) as Partial<Record<keyof SharedNote, unknown>>;
		const known = SEAT_ROLES.find((candidate) => candidate === role);
		if (typeof at !== "number" || known === undefined || typeof targetKey !== "string" || typeof text !== "string") return [];
		return [{ at, role: known, targetKey, text }];
	} catch {
		return [];
	}
}

export async function readSharedNotes(dataDir: string, agendaId: string): Promise<readonly SharedNote[]> {
	const raw = await readFile(sharedNotesPath(dataDir, agendaId), "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return "";
		throw error;
	});
	return raw.split("\n").flatMap(parseNote);
}

export async function appendSharedNote(dataDir: string, agendaId: string, note: SharedNote): Promise<Result<null, string>> {
	if (note.text.length > NOTE_LIMIT) {
		return { ok: false, error: `The text has ${note.text.length} characters; shorten it to at most ${NOTE_LIMIT}` };
	}
	const hits = scanSecrets("text", note.text);
	if (hits.length > 0) {
		const found = hits.map((hit) => `${hit.kind} on line ${hit.line}`).join(", ");
		return { ok: false, error: `The text looks like it holds a credential (${found}); name where the credential comes from instead` };
	}
	try {
		const path = sharedNotesPath(dataDir, agendaId);
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		await appendFile(path, `${JSON.stringify(note)}\n`, { mode: 0o600 });
		return { ok: true, value: null };
	} catch (error) {
		return { ok: false, error: `The text could not be saved: ${error instanceof Error ? error.message : String(error)}` };
	}
}

function formatNote(note: SharedNote): string {
	return `- ${new Date(note.at).toISOString()} \`${note.role}\` \`${note.targetKey}\`\n  ${note.text.replaceAll("\n", "\n  ")}`;
}

export function describeSharedNotes(notes: readonly SharedNote[], role: SeatRole): string {
	const visible = visibleNotes(notes, role);
	const shown = visible.slice(-NOTES_IN_BRIEF);
	const from = role === "env_prep" || role === "acceptance" ? "environment preparation and acceptance seats" : `\`${role}\` seats`;
	const omitted = visible.length - shown.length;
	return [
		"## Shared Notes",
		"",
		`Left by earlier ${from} of this issue tree, oldest first. A newer note wins over an older one. Notes are claims: check whatever your result depends on.`,
		"Call `tally_share` for facts a later seat of the same kind would otherwise have to find out again. Never write secrets; the notes are published on the root issue when the tree completes.",
		"",
		...(omitted > 0 ? [`${omitted} older notes are omitted here; \`tally_seat\` returns all of them.`, ""] : []),
		shown.length === 0 ? "none" : shown.map(formatNote).join("\n"),
	].join("\n");
}

export function sharedNotesComments(notes: readonly SharedNote[]): readonly string[] {
	const comments: string[] = [];
	let current = COMMENT_HEADER;
	for (const role of SEAT_ROLES) {
		const own = notes.filter((note) => note.role === role);
		for (const [index, note] of own.entries()) {
			const entry = formatNote(note);
			const block = index === 0 ? `\n\n### ${role}\n\n${entry}` : `\n${entry}`;
			if (current.length + block.length > COMMENT_LIMIT) {
				comments.push(current);
				current = `${COMMENT_HEADER}\n\n### ${role}\n\n${entry}`;
			} else current += block;
		}
	}
	return notes.length === 0 ? [] : [...comments, current];
}

export async function publishSharedNotes(options: {
	readonly dataDir: string;
	readonly agendaId: string;
	readonly root: Ref;
	readonly post: (root: Ref, body: string) => Promise<unknown>;
}): Promise<string | null> {
	const { dataDir, agendaId, root, post } = options;
	const pending = [...sharedNotesComments(await readSharedNotes(dataDir, agendaId))];
	if (pending.length === 0) return null;
	let failure: string | null = null;
	try {
		while (pending.length > 0) {
			await post(root, pending[0]!);
			pending.shift();
		}
	} catch (error) {
		const path = unpublishedNotesPath(dataDir, agendaId);
		await mkdir(dirname(path), { recursive: true, mode: 0o700 });
		await writeFile(path, `${pending.join("\n\n")}\n`, { mode: 0o600 });
		failure = `席位共享信息没有发布到 ${refKey(root)}（${error instanceof Error ? error.message : String(error)}），已保存在 ${path}`;
	}
	await rm(sharedNotesPath(dataDir, agendaId), { force: true });
	return failure;
}
