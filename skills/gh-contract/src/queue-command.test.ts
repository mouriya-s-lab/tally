import { describe, expect, test } from "bun:test";
import type { PrData } from "./github.ts";
import { type QueueCommandDeps, runQueue } from "./queue-command.ts";
import type { QueuePhase, QueuePlace } from "./queue-entry.ts";
import { type Ref, refKey } from "./ref.ts";

const root: Ref = { repo: { owner: "acme", name: "app" }, number: 7 };
const HEAD = "a".repeat(40);

const prOf = (name: string, number: number): PrData => ({
  ref: { repo: { owner: "acme", name }, number },
  title: "transit",
  state: "OPEN",
  isDraft: false,
  body: "",
  url: "",
  headRefOid: HEAD,
  headRefName: "tree/acme-app-7",
  headRepo: { owner: "acme", name },
  baseRefName: "main",
  baseRefOid: "d".repeat(40),
  mergeable: "MERGEABLE",
  defaultBranch: "main",
  checks: [],
  closingIssues: [],
  files: [],
  commits: [],
  comments: [],
});

const OUT: QueuePlace = { entry: null, admission: null };
const placeOf = (phase: QueuePhase, waitingFor: readonly number[] = []): QueuePlace => ({
  entry: { id: "e", renewedAt: "", pr: 1, enteredAt: "", phase, bug: false },
  admission: { head: HEAD, state: waitingFor.length > 0 ? "waiting" : "admitted", waitingFor, base: "clean" },
});

const scene = (places: Readonly<Record<string, QueuePlace>>) => {
  const calls: string[] = [];
  const record = (name: string) => async (_root: Ref, prs: readonly Ref[]) => {
    calls.push(`${name} ${prs.map(refKey).join(",")}`);
  };
  const deps: QueueCommandDeps = {
    openPrs: async () => [prOf("app", 90), prOf("lib", 91), prOf("site", 92)],
    queueMode: async (repo) => (repo.name === "site" ? "direct" : "label"),
    place: async (_root, pr) => places[pr.repo.name] ?? OUT,
    enter: record("enter"),
    leave: record("leave"),
    finish: async () => {
      calls.push("finish");
      return [{ repo: { owner: "acme", name: "app" }, number: 90 }];
    },
  };
  return { deps, calls };
};

describe("ghc queue", () => {
  test("enter queues only the label-queue PRs that are outside, a tree that stepped aside included", async () => {
    const all = scene({ app: placeOf("away") });
    expect((await runQueue(root, "enter", all.deps)).status).toBe("pass");
    expect(all.calls).toEqual(["enter acme/app#90,acme/lib#91"]);

    const committed = scene({ app: placeOf("committed"), lib: placeOf("verifying", [12]) });
    expect((await runQueue(root, "enter", committed.deps)).status).toBe("noop");
    expect(committed.calls).toEqual([]);
  });

  test("leave gives up what is still being verified and never a committed PR", async () => {
    const { deps, calls } = scene({ app: placeOf("committed"), lib: placeOf("verifying") });
    await runQueue(root, "leave", deps);
    expect(calls).toEqual(["leave acme/lib#91"]);
  });

  test("leave ends the wait for a landed tree, and only once no transit PR is open", async () => {
    const { deps, calls } = scene({ app: placeOf("committed") });
    await runQueue(root, "leave", deps);
    expect(calls).toEqual([]);
    const landed = { ...deps, openPrs: async () => [] };
    expect((await runQueue(root, "show", landed)).status).toBe("noop");
    expect(calls).toEqual([]);
    expect((await runQueue(root, "leave", landed)).status).toBe("pass");
    expect(calls).toEqual(["finish"]);
  });

  test("show passes only when every PR may proceed", async () => {
    const waiting = await runQueue(root, "show", scene({ app: placeOf("verifying"), lib: placeOf("verifying", [12]) }).deps);
    expect(waiting.status).toBe("fail");
    expect(waiting.rows.map((r) => r.state)).toEqual([
      { kind: "transaction_active", mode: "label", conflict: null },
      { kind: "queued_for_turn", mode: "label", waitingFor: [12] },
    ]);
    expect((await runQueue(root, "show", scene({ app: placeOf("verifying"), lib: placeOf("committed") }).deps)).status).toBe("pass");
  });

  test("a tree without a label queue has nothing to do", async () => {
    const { deps } = scene({});
    expect((await runQueue(root, "enter", { ...deps, queueMode: async () => "direct" })).status).toBe("noop");
  });
});
