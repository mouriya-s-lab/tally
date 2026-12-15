import { describe, expect, test } from "bun:test";
import { GHC_LABEL, type IssueData, MERGE_QUEUE_LABELS, type MergedPr, type PrData } from "./github.ts";
import { checkTreePr, firstLine } from "./pr.ts";
import { parseRef, type Ref, type Repo } from "./ref.ts";
import { openTreePrs, renderTreePrBody, treePrLines } from "./tree-pr.ts";

const repo = { owner: "acme", name: "app" };
const lib = { owner: "acme", name: "lib" };

const issue = (number: number, o: Partial<IssueData> = {}, at: Repo = repo): IssueData => ({
  ref: { repo: at, number },
  nodeId: `I${number}`,
  title: `issue ${number}`,
  state: "OPEN",
  stateReason: null,
  body: "",
  createdAt: "2026-11-01T00:00:00Z",
  bodyRev: "2026-11-01T00:00:00Z",
  url: `https://github.com/${at.owner}/${at.name}/issues/${number}`,
  parent: null,
  subIssues: [],
  comments: [],
  ...o,
});

const link = (i: IssueData): IssueData["subIssues"][number] => ({ ref: i.ref, state: i.state, title: i.title });

const merged = (number: number, at: Repo = repo): MergedPr => ({
  ref: { repo: at, number },
  body: "",
  headRefOid: "a".repeat(40),
  mergeCommit: "c".repeat(40),
  mergedAt: "2026-11-02T00:00:00Z",
});

const closedBy = (body: string): Ref[] =>
  [...body.matchAll(/^Closes (\S+?)(?:（|$)/gm)].flatMap((m) => {
    const r = parseRef(m[1] as string);
    return r === null ? [] : [r];
  });

const treePr = (body: string, head: string): PrData => ({
  ref: { repo, number: 100 },
  title: "t",
  state: "OPEN",
  isDraft: false,
  body,
  url: "u",
  headRefOid: "a".repeat(40),
  headRefName: head,
  headRepo: repo,
  baseRefName: "main",
  baseRefOid: "b".repeat(40),
  mergeable: "MERGEABLE",
  defaultBranch: "main",
  checks: [],
  closingIssues: closedBy(body),
  files: [],
  commits: [],
  comments: [],
});

describe("tree PR body", () => {
  test("declares the tree on line 1 and closes every listed issue on its own Closes line", () => {
    const root = { ref: { repo, number: 1 }, title: "Ship search" };
    const body = renderTreePrBody(root, [
      { issue: { repo, number: 2 }, note: "acme/app#20" },
      { issue: { repo, number: 4 }, note: "证据包 https://github.com/acme/app/issues/4#issuecomment-9" },
      { issue: { repo, number: 1 }, note: null },
    ]);
    expect(firstLine(body, { repo, number: 30 })).toEqual({ kind: "tree", root: root.ref });
    const closed = [...body.matchAll(/^Closes (\S+?)(?:（|$)/gm)].map((m) => parseRef(m[1] as string));
    expect(closed).toEqual([
      { repo, number: 2 },
      { repo, number: 4 },
      { repo, number: 1 },
    ]);
  });

  test("a single issue root with no sub-issue closes itself in its transit PR", async () => {
    const root = issue(1, { title: "Ship search", body: "## 目标\nx" });
    const body = renderTreePrBody(root, await treePrLines(root, repo, [], async () => null));
    expect(firstLine(body, { repo, number: 30 })).toEqual({ kind: "tree", root: root.ref });
    expect(body).toContain("Ship search：把中转分支 tree/acme-app-1 合入默认分支。");
    expect(closedBy(body)).toEqual([root.ref]);
    expect(checkTreePr(treePr(body, "tree/acme-app-1"), root)).toEqual([]);
  });

  test("a single issue root with sub-issues closes the root and every open sub-issue in its repo, and no other", async () => {
    const open5 = issue(5, { parent: { repo, number: 1 } });
    const closed6 = issue(6, { state: "CLOSED", parent: { repo, number: 1 } });
    const open9 = issue(9, { parent: { repo, number: 1 } });
    const otherRepo30 = issue(30, { parent: { repo, number: 1 } }, lib);
    const root = issue(1, { subIssues: [link(open5), link(closed6), link(open9), link(otherRepo30)] });
    const mergedOf = async (sub: IssueData): Promise<MergedPr | null> => (sub.ref.number === 5 ? merged(20) : null);
    const body = renderTreePrBody(root, await treePrLines(root, repo, [open5, open9, otherRepo30], mergedOf));
    expect(closedBy(body)).toEqual([open5.ref, open9.ref, root.ref]);
    expect(body).toContain("Closes acme/app#5（acme/app#20）");
    expect(checkTreePr(treePr(body, "tree/acme-app-1"), root)).toEqual([]);
  });

  test("a single issue root closes in the repo its code lives in, not the repo its issue lives in", async () => {
    const root = issue(1, { body: "## 上下文\n- **Repo**: `acme/lib`（PR 开在这里）" });
    expect(closedBy(renderTreePrBody(root, await treePrLines(root, lib, [], async () => null)))).toEqual([root.ref]);
    expect(closedBy(renderTreePrBody(root, await treePrLines(root, repo, [], async () => null)))).toEqual([]);
  });

  test("checkTreePr remains valid after rebase changes headRefOid while preserving branch and Closes lines", async () => {
    const root = issue(1, { title: "Ship search", body: "## 目标\nx" });
    const body = renderTreePrBody(root, await treePrLines(root, repo, [], async () => null));
    const rebasedPr: PrData = { ...treePr(body, "tree/acme-app-1"), headRefOid: "e".repeat(40) };
    expect(checkTreePr(rebasedPr, root)).toEqual([]);
  });

  test("openTreePrs ensures and applies the ghc label when the root issue carries the ghc label", async () => {
    const ensured: { repo: Repo; name: string }[] = [];
    const added: { ref: Ref; label: string }[] = [];
    const root = issue(1, { title: "Ship search", body: "## 目标\nx", labels: [GHC_LABEL] });
    const opened = await openTreePrs(root.ref, [repo], {
      getIssue: async () => root,
      repoDefaultBranch: async () => "main",
      transitMerge: async () => null,
      createPr: async () => "https://github.com/acme/app/pull/88\n",
      ensureLabel: async (r, name) => {
        ensured.push({ repo: r, name });
      },
      addLabel: async (r, label) => {
        added.push({ ref: r, label });
      },
    });
    expect(opened).toEqual([{ repo, pr: { repo, number: 88 }, url: "https://github.com/acme/app/pull/88" }]);
    expect(ensured).toEqual([{ repo, name: GHC_LABEL }]);
    expect(added).toEqual([{ ref: { repo, number: 88 }, label: GHC_LABEL }]);
  });

  test("openTreePrs skips applying the ghc label when the root issue is unlabeled", async () => {
    const ensured: string[] = [];
    const added: string[] = [];
    const root = issue(1, { title: "Plain", body: "plain", labels: [] });
    const opened = await openTreePrs(root.ref, [repo], {
      getIssue: async () => root,
      repoDefaultBranch: async () => "main",
      transitMerge: async () => null,
      createPr: async () => "https://github.com/acme/app/pull/89\n",
      ensureLabel: async (_r, name) => {
        ensured.push(name);
      },
      addLabel: async (_r, label) => {
        added.push(label);
      },
    });
    expect(opened).toEqual([{ repo, pr: { repo, number: 89 }, url: "https://github.com/acme/app/pull/89" }]);
    expect(ensured).toEqual([]);
    expect(added).toEqual([]);
  });

  test("openTreePrs atomically applies ghc, preparing, and ready when the repo has a label merge queue, and only ghc otherwise", async () => {
    const ensuredWithQueue: { repo: Repo; name: string; color?: string; description?: string }[] = [];
    const atomicCallsWithQueue: { ref: Ref; labels: readonly string[] }[] = [];
    const root = issue(1, { title: "Ship search", body: "## 目标\nx", labels: [GHC_LABEL] });
    const openedWithQueue = await openTreePrs(root.ref, [repo], {
      getIssue: async () => root,
      repoDefaultBranch: async () => "main",
      transitMerge: async () => null,
      createPr: async () => "https://github.com/acme/app/pull/90\n",
      ensureLabel: async (r, name, color, description) => {
        ensuredWithQueue.push({ repo: r, name, color, description });
      },
      addLabel: async () => {
        throw new Error("addLabel must not be called when addLabels is provided");
      },
      addLabels: async (r, labels) => {
        atomicCallsWithQueue.push({ ref: r, labels });
      },
      repoHasLabelMergeQueue: async () => true,
    });
    expect(openedWithQueue).toEqual([{ repo, pr: { repo, number: 90 }, url: "https://github.com/acme/app/pull/90" }]);
    expect(ensuredWithQueue.map((x) => x.name)).toEqual([GHC_LABEL, MERGE_QUEUE_LABELS.preparing]);
    expect(atomicCallsWithQueue).toEqual([
      { ref: { repo, number: 90 }, labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready] },
    ]);

    const ensuredWithoutQueue: string[] = [];
    const atomicCallsWithoutQueue: { ref: Ref; labels: readonly string[] }[] = [];
    await openTreePrs(root.ref, [repo], {
      getIssue: async () => root,
      repoDefaultBranch: async () => "main",
      transitMerge: async () => null,
      createPr: async () => "https://github.com/acme/app/pull/91\n",
      ensureLabel: async (_r, name) => {
        ensuredWithoutQueue.push(name);
      },
      addLabel: async () => {
        throw new Error("addLabel must not be called when addLabels is provided");
      },
      addLabels: async (r, labels) => {
        atomicCallsWithoutQueue.push({ ref: r, labels });
      },
      repoHasLabelMergeQueue: async () => false,
    });
    expect(ensuredWithoutQueue).toEqual([GHC_LABEL]);
    expect(atomicCallsWithoutQueue).toEqual([{ ref: { repo, number: 91 }, labels: [GHC_LABEL] }]);
  });
});
