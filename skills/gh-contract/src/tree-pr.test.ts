import { describe, expect, test } from "bun:test";
import { BUG_LABEL, GHC_LABEL, type IssueData, type MergedPr, type PrData } from "./github.ts";
import { checkTreePr, firstLine } from "./pr.ts";
import { parseRef, type Ref, type Repo } from "./ref.ts";
import { appendTreePrCloses, missingTreePrCloses, openTreePrs, renderTreePrBody, syncTreePrCloses, treePrLines } from "./tree-pr.ts";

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

  test("openTreePrs sorts repos by lowercase canonical key and only applies ghc even on label-queue repos", async () => {
    const zeta = { owner: "Beta", name: "zeta" };
    const createdOrder: string[] = [];
    const ensured: { repo: Repo; name: string }[] = [];
    const atomicCalls: { ref: Ref; labels: readonly string[] }[] = [];
    let prNum = 90;
    const root = issue(1, { title: "Ship search", body: "## 目标\nx", labels: [GHC_LABEL] });
    const opened = await openTreePrs(root.ref, [zeta, lib, repo], {
      getIssue: async () => root,
      repoDefaultBranch: async () => "main",
      transitMerge: async () => null,
      createPr: async ({ repo: r }) => {
        createdOrder.push(`${r.owner}/${r.name}`);
        prNum += 1;
        return `https://github.com/${r.owner}/${r.name}/pull/${prNum}\n`;
      },
      ensureLabel: async (r, name) => {
        ensured.push({ repo: r, name });
      },
      addLabel: async () => {
        throw new Error("addLabel must not be called when addLabels is provided");
      },
      addLabels: async (r, labels) => {
        atomicCalls.push({ ref: r, labels });
      },
      repoHasLabelMergeQueue: async () => true,
    });
    expect(createdOrder).toEqual(["acme/app", "acme/lib", "Beta/zeta"]);
    expect(opened.map((o) => `${o.repo.owner}/${o.repo.name}#${o.pr.number}`)).toEqual([
      "acme/app#91",
      "acme/lib#92",
      "Beta/zeta#93",
    ]);
    expect(ensured).toEqual([
      { repo, name: GHC_LABEL },
      { repo: lib, name: GHC_LABEL },
      { repo: zeta, name: GHC_LABEL },
    ]);
    expect(atomicCalls).toEqual([
      { ref: { repo, number: 91 }, labels: [GHC_LABEL] },
      { ref: { repo: lib, number: 92 }, labels: [GHC_LABEL] },
      { ref: { repo: zeta, number: 93 }, labels: [GHC_LABEL] },
    ]);
  });

  test("openTreePrs applies bug label alongside ghc only for single-repo managed bug roots", async () => {
    const ensured: { repo: Repo; name: string; color?: string; description?: string }[] = [];
    const atomicCalls: { ref: Ref; labels: readonly string[] }[] = [];
    const singleBugRoot = issue(1, { title: "Fix crash", body: "## 目标\nx", labels: [GHC_LABEL, "Bug"] });
    const openedSingle = await openTreePrs(singleBugRoot.ref, [repo], {
      getIssue: async () => singleBugRoot,
      repoDefaultBranch: async () => "main",
      transitMerge: async () => null,
      createPr: async () => "https://github.com/acme/app/pull/95\n",
      ensureLabel: async (r, name, color, description) => {
        ensured.push({ repo: r, name, color, description });
      },
      addLabel: async () => {
        throw new Error("addLabel must not be called when addLabels is provided");
      },
      addLabels: async (r, labels) => {
        atomicCalls.push({ ref: r, labels });
      },
    });
    expect(openedSingle).toEqual([{ repo, pr: { repo, number: 95 }, url: "https://github.com/acme/app/pull/95" }]);
    expect(ensured).toEqual([
      { repo, name: GHC_LABEL, color: undefined, description: undefined },
      { repo, name: BUG_LABEL, color: "d73a4a", description: "Something isn't working" },
    ]);
    expect(atomicCalls).toEqual([{ ref: { repo, number: 95 }, labels: [GHC_LABEL, BUG_LABEL] }]);

    const multiAtomic: { ref: Ref; labels: readonly string[] }[] = [];
    let prNum = 95;
    await openTreePrs(singleBugRoot.ref, [lib, repo], {
      getIssue: async () => singleBugRoot,
      repoDefaultBranch: async () => "main",
      transitMerge: async () => null,
      createPr: async ({ repo: r }) => {
        prNum += 1;
        return `https://github.com/${r.owner}/${r.name}/pull/${prNum}\n`;
      },
      ensureLabel: async () => {},
      addLabel: async () => {},
      addLabels: async (r, labels) => {
        multiAtomic.push({ ref: r, labels });
      },
    });
    expect(multiAtomic).toEqual([
      { ref: { repo, number: 96 }, labels: [GHC_LABEL] },
      { ref: { repo: lib, number: 97 }, labels: [GHC_LABEL] },
    ]);
  });

  test("missingTreePrCloses and appendTreePrCloses preserve existing sections and idempotently append new sub-issue Closes lines", () => {
    const sub21 = issue(21, { parent: { repo, number: 1 } });
    const closed22 = issue(22, { state: "CLOSED", parent: { repo, number: 1 } });
    const other23 = issue(23, { parent: { repo, number: 1 } }, lib);
    const root = issue(1, {
      title: "Ship search",
      body: "## 目标\nx",
      subIssues: [link(sub21), link(closed22), link(other23)],
    });
    const initialBody = `${renderTreePrBody(root, [{ issue: root.ref, note: null }])}\n## 备注\n\n保留原有说明。\n`;
    const pr = treePr(initialBody, "tree/acme-app-1");

    expect(missingTreePrCloses(pr, root)).toEqual([sub21.ref]);
    expect(missingTreePrCloses({ ...pr, state: "MERGED" }, root)).toEqual([]);
    expect(missingTreePrCloses({ ...pr, state: "CLOSED" }, root)).toEqual([]);

    const updated = appendTreePrCloses(pr.body, [{ issue: sub21.ref, note: "acme/app#40" }]);
    expect(updated).toContain("Tree acme/app#1");
    expect(updated).toContain("## 摘要");
    expect(updated).toContain("Closes acme/app#1\nCloses acme/app#21（acme/app#40）");
    expect(updated).toContain("## 备注\n\n保留原有说明。");
    expect(missingTreePrCloses(treePr(updated, "tree/acme-app-1"), root)).toEqual([]);
    expect(checkTreePr(treePr(updated, "tree/acme-app-1"), root)).toEqual([]);

    const withoutSection = appendTreePrCloses("Tree acme/app#1\n\n## 摘要\n\nx\n", [{ issue: sub21.ref, note: null }]);
    expect(withoutSection).toBe("Tree acme/app#1\n\n## 摘要\n\nx\n\n## 关闭\n\nCloses acme/app#21\n");
  });

  test("syncTreePrCloses edits open PRs with missing Closes, makes zero writes when already synced, and never edits merged/closed PRs", async () => {
    const sub5 = issue(5, { parent: { repo, number: 1 } });
    const sub21 = issue(21, { parent: { repo, number: 1 } });
    const root = issue(1, { title: "Ship search", body: "## 目标\nx", subIssues: [link(sub5), link(sub21)] });
    const initialBody = renderTreePrBody(root, [
      { issue: sub5.ref, note: "acme/app#20" },
      { issue: root.ref, note: null },
    ]);
    let currentPr: PrData = treePr(initialBody, "tree/acme-app-1");
    const mergedPr: PrData = { ...treePr(initialBody, "tree/acme-app-1"), ref: { repo, number: 99 }, state: "MERGED" };
    const edits: { ref: Ref; body: string }[] = [];

    const deps = {
      getIssue: async (r: Ref) => {
        if (r.number === 1) return root;
        if (r.number === 5) return sub5;
        if (r.number === 21) return sub21;
        throw new Error(`unexpected issue ${r.number}`);
      },
      getPr: async (r: Ref) => (r.number === 99 ? mergedPr : currentPr),
      transitMerge: async (sub: IssueData) => (sub.ref.number === 21 ? merged(40) : null),
      editPrBody: async (r: Ref, body: string) => {
        edits.push({ ref: r, body });
        currentPr = treePr(body, "tree/acme-app-1");
      },
    };

    const first = await syncTreePrCloses(root.ref, [currentPr.ref, mergedPr.ref], deps);
    expect(first).toEqual([{ pr: currentPr.ref, added: [sub21.ref] }]);
    expect(edits).toHaveLength(1);
    expect(edits[0]?.ref).toEqual(currentPr.ref);
    expect(edits[0]?.body).toContain("Closes acme/app#21（acme/app#40）");
    expect(checkTreePr(currentPr, root)).toEqual([]);

    const second = await syncTreePrCloses(root.ref, [currentPr.ref, mergedPr.ref], deps);
    expect(second).toEqual([]);
    expect(edits).toHaveLength(1);
  });
});
