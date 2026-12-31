import { describe, expect, test } from "bun:test";
import { EnvError } from "./proc.ts";
import {
  enterQueue,
  leaveQueue,
  moveInQueue,
  openPlaces,
  parseAdmissions,
  parseStoredEntry,
  type QueueEntry,
  type QueueStore,
  readPlace,
  RENEW_AFTER_MS,
  renderEntry,
  renewEntry,
  type StoredEntry,
} from "./queue-entry.ts";
import { type Ref, type Repo, repoKey } from "./ref.ts";

const app: Repo = { owner: "acme", name: "app" };
const lib: Repo = { owner: "acme", name: "lib" };
const root: Ref = { repo: app, number: 7 };
const appPr: Ref = { repo: app, number: 90 };
const libPr: Ref = { repo: lib, number: 91 };
const EARLY = "2027-01-01T00:00:00Z";
const LATE = "2027-01-01T05:00:00Z";
const HEAD = "a".repeat(40);

const stored = (over: Partial<StoredEntry> = {}): StoredEntry => ({
  id: "old",
  renewedAt: EARLY,
  pr: 90,
  enteredAt: EARLY,
  phase: "verifying",
  bug: false,
  ...over,
});

const memory = (initial: Readonly<Record<string, StoredEntry>> = {}) => {
  const entries = new Map(Object.entries(initial));
  const swaps: { readonly repo: string; readonly before: string | null; readonly entry: QueueEntry | null }[] = [];
  let clockReads = 0;
  const store: QueueStore = {
    readEntry: async (repo) => entries.get(repoKey(repo)) ?? null,
    readAdmissions: async () => new Map([[90, { head: HEAD, state: "admitted", waitingFor: [], base: "clean" }]]),
    now: async () => {
      clockReads += 1;
      return LATE;
    },
    write: async (repo, _root, before, entry) => {
      const key = repoKey(repo);
      if ((entries.get(key)?.id ?? null) !== before) throw new Error(`stale write to ${key}`);
      swaps.push({ repo: key, before, entry: entry === null ? null : { pr: entry.pr, enteredAt: entry.enteredAt, phase: entry.phase, bug: entry.bug } });
      if (entry === null) entries.delete(key);
      else entries.set(key, { ...entry, id: `new${swaps.length}`, renewedAt: LATE });
    },
  };
  return { store, entries, swaps, clockReads: () => clockReads };
};

describe("queue entries", () => {
  test("every repo of a tree gets the same number, taken from the clock once", async () => {
    const m = memory();
    await enterQueue(root, [appPr, libPr], true, m.store);
    expect(m.swaps).toEqual([
      { repo: "acme/app", before: null, entry: { pr: 90, enteredAt: LATE, phase: "verifying", bug: true } },
      { repo: "acme/lib", before: null, entry: { pr: 91, enteredAt: LATE, phase: "verifying", bug: true } },
    ]);
    expect(m.clockReads()).toBe(1);
  });

  test("a tree that stepped aside comes back with its earliest number", async () => {
    const m = memory({
      "acme/app": stored({ phase: "away", enteredAt: LATE }),
      "acme/lib": stored({ pr: 91, phase: "away", enteredAt: EARLY }),
    });
    await enterQueue(root, [appPr, libPr], false, m.store);
    expect(m.swaps.map((s) => s.entry?.enteredAt)).toEqual([EARLY, EARLY]);
    expect([...m.entries.values()].map((e) => e.phase)).toEqual(["verifying", "verifying"]);
    expect(m.clockReads()).toBe(0);
  });

  test("committing keeps the number, needs an entry, and is written once", async () => {
    const m = memory({ "acme/app": stored() });
    await moveInQueue(root, [appPr], "committed", m.store);
    await moveInQueue(root, [appPr], "committed", m.store);
    expect(m.swaps).toEqual([{ repo: "acme/app", before: "old", entry: { pr: 90, enteredAt: EARLY, phase: "committed", bug: false } }]);
    await expect(moveInQueue(root, [libPr], "committed", m.store)).rejects.toBeInstanceOf(EnvError);
  });

  test("stepping aside and leaving skip repos without an entry", async () => {
    const m = memory({ "acme/app": stored() });
    await moveInQueue(root, [libPr, appPr], "away", m.store);
    await leaveQueue(root, [lib, app], m.store);
    expect(m.swaps.map((s) => s.entry?.phase ?? null)).toEqual(["away", null]);
    expect(m.entries.size).toBe(0);
  });

  test("a place belongs to the PR the entry names, not to an older PR of the same branch", async () => {
    const m = memory({ "acme/app": stored() });
    expect((await readPlace(root, appPr, "main", m.store)).admission?.state).toBe("admitted");
    expect(await readPlace(root, { repo: app, number: 89 }, "main", m.store)).toEqual({ entry: null, admission: null });
  });

  test("the open PRs of a whole tree are read with one request, and only an unusual base costs another", async () => {
    let asked = 0;
    const bases: string[] = [];
    const commit = (message: string) => ({ oid: "old", committedDate: EARLY, message });
    const admissions = (pr: number, state: "admitted" | "waiting", waitingFor: readonly number[]) =>
      commit(`merge-queue admission\n\n${JSON.stringify({ prs: { [pr]: { head: HEAD, state, waitingFor, base: "clean" } } })}`);
    const row = (number: number, baseRefName: string, admission: unknown) => ({
      head: { target: { oid: HEAD } },
      pullRequests: { nodes: [{ number, baseRefName }] },
      entry: commit(renderEntry({ pr: number, enteredAt: EARLY, phase: "verifying", bug: false })),
      admission,
    });
    const read = (libBase: string) =>
      openPlaces(root, [app, lib, { owner: "acme", name: "docs" }], "tree/acme-app-7", {
        ask: async () => {
          asked += 1;
          return {
            r0: row(90, "main", admissions(90, "waiting", [12])),
            r1: row(91, libBase, null),
            r2: { head: null, pullRequests: { nodes: [] }, entry: null, admission: null },
          };
        },
        readAdmissions: async (repo, base) => {
          bases.push(`${repoKey(repo)} ${base}`);
          return new Map([[91, { head: HEAD, state: "admitted", waitingFor: [], base: "clean" }]]);
        },
      });
    const usual = await read("main");
    expect(usual.map(({ pr, head, entry, admission }) => [pr.number, head, entry?.enteredAt, admission?.waitingFor])).toEqual([
      [90, HEAD, EARLY, [12]],
      [91, HEAD, EARLY, undefined],
    ]);
    expect([asked, bases]).toEqual([1, []]);
    expect((await read("release"))[1]?.admission?.state).toBe("admitted");
    expect([asked, bases]).toEqual([2, ["acme/lib release"]]);
  });

  test("only a verifying entry that has been quiet long enough is renewed", async () => {
    const due = Date.parse(EARLY) + RENEW_AFTER_MS;
    const m = memory({ "acme/app": stored(), "acme/lib": stored({ pr: 91, phase: "committed" }) });
    expect(await renewEntry(root, appPr, due - 1, m.store)).toBe(false);
    expect(await renewEntry(root, libPr, due, m.store)).toBe(false);
    expect(await renewEntry(root, appPr, due, m.store)).toBe(true);
    expect(m.swaps).toEqual([{ repo: "acme/app", before: "old", entry: { pr: 90, enteredAt: EARLY, phase: "verifying", bug: false } }]);
  });

  test("a stored entry reads back what was written, and damaged records are refused", () => {
    const entry: QueueEntry = { pr: 90, enteredAt: EARLY, phase: "away", bug: true };
    expect(parseStoredEntry("id", LATE, renderEntry(entry), "x")).toEqual({ ...entry, id: "id", renewedAt: LATE });
    expect(() => parseStoredEntry("id", LATE, "tally queue", "x")).toThrow(EnvError);
    expect(() => parseStoredEntry("id", LATE, renderEntry(entry).replace("away", "gone"), "x")).toThrow(EnvError);
  });

  test("admissions are read per PR", () => {
    const row = { head: HEAD, state: "waiting", waitingFor: [12, 15], express: false, base: "conflict" };
    expect(parseAdmissions(`merge-queue admission\n\n${JSON.stringify({ prs: { 90: row } })}\n`, "x")).toEqual(
      new Map([[90, { head: HEAD, state: "waiting", waitingFor: [12, 15], base: "conflict" }]]),
    );
    expect(() => parseAdmissions(JSON.stringify({ prs: { 90: { ...row, state: "maybe" } } }), "x")).toThrow(EnvError);
  });
});
