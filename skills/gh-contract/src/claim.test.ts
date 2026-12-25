import { describe, expect, test } from "bun:test";
import { acquireClaim, type ClaimHolder, type ClaimStore, clearClosedClaim, parseClaim, releaseClaim, takeOverClaim } from "./claim.ts";
import { EnvError } from "./proc.ts";
import type { Ref } from "./ref.ts";

const ROOT: Ref = { repo: { owner: "acme", name: "app" }, number: 7 };
const agent = (session: string): ClaimHolder => ({ kind: "agent", host: "h", harness: "omp", session });
const A = agent("a");
const B = agent("b");
const CONDUCTOR: ClaimHolder = { kind: "conductor", host: "h", instance: "i" };

function memoryStore(opts: { readonly loseReply?: boolean } = {}) {
  const commits = new Map<string, string>();
  let current: string | null = null;
  const store: ClaimStore = {
    read: async (root) => ({
      repoId: "R",
      tree: "T",
      claim: current === null ? null : parseClaim(root, current, commits.get(current) ?? ""),
    }),
    commit: async (_repo, _tree, message) => {
      const id = String(commits.size + 1).padStart(40, "0");
      commits.set(id, message);
      return id;
    },
    swap: async (_repo, _root, before, after) => {
      if (current !== before) throw new EnvError("Something went wrong while executing your query");
      current = after;
      if (opts.loseReply === true) throw new EnvError("connection reset");
    },
  };
  return { store, current: () => current };
}

describe("claim", () => {
  test("simultaneous claims leave exactly one holder and every loser learns who it is", async () => {
    const { store, current } = memoryStore();
    const outcomes = await Promise.all([A, B, CONDUCTOR].map((holder) => acquireClaim(ROOT, holder, store)));
    const won = outcomes.filter((o) => o.kind === "acquired");
    expect(won).toHaveLength(1);
    expect(outcomes.filter((o) => o.kind === "held")).toHaveLength(2);
    expect(outcomes.map((o) => o.claim?.id)).toEqual(outcomes.map(() => current() ?? undefined));
  });

  test("the holder claims again without changing the lock", async () => {
    const { store, current } = memoryStore();
    await acquireClaim(ROOT, A, store);
    const before = current();
    expect((await acquireClaim(ROOT, A, store)).kind).toBe("already");
    expect(current()).toBe(before);
  });

  test("a write whose reply was lost still counts as acquired and released", async () => {
    const { store, current } = memoryStore({ loseReply: true });
    expect((await acquireClaim(ROOT, A, store)).kind).toBe("acquired");
    expect((await releaseClaim(ROOT, A, store)).kind).toBe("released");
    expect(current()).toBeNull();
  });

  test("takeover needs the lock id that is current, so two takeovers cannot both succeed", async () => {
    const { store } = memoryStore();
    const first = await acquireClaim(ROOT, A, store);
    const id = first.claim?.id ?? "";
    const outcomes = await Promise.all([takeOverClaim(ROOT, B, id, store), takeOverClaim(ROOT, CONDUCTOR, id, store)]);
    expect(outcomes.map((o) => o.kind).sort()).toEqual(["acquired", "held"]);
    expect((await takeOverClaim(ROOT, A, id, store)).kind).toBe("changed");
  });

  test("only the holder releases an open claim; a closed root is cleared whoever holds it", async () => {
    const { store, current } = memoryStore();
    await acquireClaim(ROOT, A, store);
    expect((await releaseClaim(ROOT, B, store)).kind).toBe("held");
    expect(current()).not.toBeNull();
    expect((await clearClosedClaim(ROOT, store)).kind).toBe("released");
    expect((await releaseClaim(ROOT, A, store)).kind).toBe("none");
  });

  test("a failed write that changed nothing is reported as an error, not as a lost race", async () => {
    const { store } = memoryStore();
    const broken: ClaimStore = {
      ...store,
      swap: async () => {
        throw new EnvError("offline");
      },
    };
    await expect(acquireClaim(ROOT, A, broken)).rejects.toThrow("offline");
  });
});
