import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { refKey } from "../../skills/gh-contract/src/contract/index.ts";
import { initPendingAgenda } from "../src/domain/machine.ts";
import { SEAT_ROLES, type SeatRole } from "../src/domain/types.ts";
import { enqueuePoolEntry, reconcilePool } from "../src/runtime/pool.ts";
import {
	appendSharedNote,
	describeSharedNotes,
	publishSharedNotes,
	readSharedNotes,
	type SharedNote,
	sharedNotesComments,
	sharedNotesPath,
	unpublishedNotesPath,
	visibleNotes,
} from "../src/runtime/shared-notes.ts";
import { agendaDir, agendaIdForRef, saveAgendaState } from "../src/runtime/store.ts";
import { ref } from "./fixtures.ts";

const root = realpathSync(mkdtempSync("/tmp/tally-shared-notes-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const dataDirFor = (name: string): string => {
	const path = join(root, name);
	mkdirSync(path, { recursive: true });
	return path;
};
const note = (role: SeatRole, text: string, at = 1): SharedNote => ({ at, role, targetKey: "acme/app#2", text });

describe("shared notes", () => {
	test("a role reads only its own notes, while environment preparation and acceptance read each other's", () => {
		const notes = SEAT_ROLES.map((role) => note(role, `from ${role}`));
		const seen = Object.fromEntries(SEAT_ROLES.map((role) => [role, visibleNotes(notes, role).map((n) => n.role)]));
		expect(seen).toEqual({
			lead: ["lead"],
			deliver: ["deliver"],
			review: ["review"],
			ci_fix: ["ci_fix"],
			conflict_fix: ["conflict_fix"],
			env_prep: ["env_prep", "acceptance"],
			acceptance: ["env_prep", "acceptance"],
		});
		expect(describeSharedNotes(notes, "review")).not.toContain("from deliver");
	});

	test("notes survive in order; oversized text and credentials are refused and leave nothing behind", async () => {
		const dataDir = dataDirFor("append");
		expect(await readSharedNotes(dataDir, "a")).toEqual([]);
		expect((await appendSharedNote(dataDir, "a", note("deliver", "first\nsecond line"))).ok).toBe(true);
		expect((await appendSharedNote(dataDir, "a", note("review", "later", 2))).ok).toBe(true);
		const secret = await appendSharedNote(dataDir, "a", note("deliver", `token ghp_${"a".repeat(36)}`));
		expect(secret.ok ? "" : secret.error).toContain("GitHub token on line 1");
		expect((await appendSharedNote(dataDir, "a", note("deliver", "x".repeat(4_001)))).ok).toBe(false);
		expect(await readSharedNotes(dataDir, "a")).toEqual([note("deliver", "first\nsecond line"), note("review", "later", 2)]);
	});

	test("a brief shows the newest notes and says how many it leaves out", () => {
		const text = describeSharedNotes(
			Array.from({ length: 42 }, (_, i) => note("deliver", `fact-${i}.`)),
			"deliver",
		);
		expect(text).toContain("2 older notes are omitted here");
		expect(text).not.toContain("fact-1.");
		expect(text).toContain("fact-2.");
		expect(text).toContain("fact-41.");
	});

	test("a long summary is split into comments within the GitHub limit without losing a note", () => {
		const comments = sharedNotesComments(Array.from({ length: 40 }, (_, i) => note("deliver", `n${i}-${"x".repeat(3_900)}`)));
		expect(comments.length).toBeGreaterThan(1);
		for (const comment of comments) {
			expect(comment.length).toBeLessThanOrEqual(65_536);
			expect(comment).toStartWith("<!-- tally-shared-notes -->");
		}
		for (let i = 0; i < 40; i += 1) expect(comments.filter((comment) => comment.includes(`n${i}-`))).toHaveLength(1);
	});

	test("publishing removes the local notes so a second pass posts nothing, and a failed post keeps the summary on disk", async () => {
		const dataDir = dataDirFor("publish");
		const posted: string[] = [];
		const post = async (_root: unknown, body: string) => posted.push(body);
		await appendSharedNote(dataDir, "a", note("deliver", "use port 8080"));
		expect(await publishSharedNotes({ dataDir, agendaId: "a", root: ref(1), post })).toBeNull();
		expect(await publishSharedNotes({ dataDir, agendaId: "a", root: ref(1), post })).toBeNull();
		expect(posted).toHaveLength(1);

		await appendSharedNote(dataDir, "b", note("deliver", "use port 9090"));
		const failure = await publishSharedNotes({
			dataDir,
			agendaId: "b",
			root: ref(1),
			post: async () => {
				throw new Error("HTTP 502");
			},
		});
		expect(failure).toContain("HTTP 502");
		expect(await Bun.file(unpublishedNotesPath(dataDir, "b")).text()).toContain("use port 9090");
		expect(existsSync(sharedNotesPath(dataDir, "b"))).toBe(false);
	});

	test("a root closed while its daemon is down gets the summary before the pool purges its records", async () => {
		const dataDir = dataDirFor("pool");
		const target = ref(5);
		const agendaId = agendaIdForRef(target);
		await saveAgendaState(dataDir, { ...initPendingAgenda(agendaId, refKey(target), 1), status: "paused" });
		await appendSharedNote(dataDir, agendaId, note("env_prep", "testbed needs a reboot"));
		const enqueued = await enqueuePoolEntry({ dataDir, reference: refKey(target), now: () => 1 });
		expect(enqueued.ok).toBe(true);
		const posted: string[] = [];
		const result = await reconcilePool({
			dataDir,
			isIssueClosed: async () => true,
			postComment: async (issue, body) => posted.push(`${refKey(issue)} ${body}`),
			spawn: async () => {
				throw new Error("nothing should start");
			},
			pause: async () => {},
		});
		expect(result.ok).toBe(true);
		expect(posted).toHaveLength(1);
		expect(posted[0]).toStartWith("acme/app#5 ");
		expect(posted[0]).toContain("testbed needs a reboot");
		expect(existsSync(agendaDir(dataDir, agendaId))).toBe(false);
	});
});
