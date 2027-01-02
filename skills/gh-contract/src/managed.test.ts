import { describe, expect, test } from "bun:test";
import { GHC_LABEL, type IssueData, type PrData } from "./github.ts";
import { landPrDetailed, type LandDeps } from "./land.ts";
import { summarizePr } from "./lint.ts";
import { issueManaged, prManaged } from "./managed.ts";
import { prMergeReadyDetail } from "./merge.ts";
import { type Ref, refKey, transitRootOf } from "./ref.ts";

const repo = { owner: "acme", name: "app" };
const at = (number: number): Ref => ({ repo, number });

const issue = (number: number, over: Partial<IssueData> = {}): IssueData => ({
  ref: at(number),
  nodeId: `I_${number}`,
  title: "t",
  state: "OPEN",
  stateReason: null,
  body: "",
  createdAt: "2026-11-01T00:00:00Z",
  bodyRev: "2026-11-01T00:00:00Z",
  url: "u",
  parent: null,
  subIssues: [],
  comments: [],
  labels: [],
  ...over,
});

const pr = (over: Partial<PrData> = {}): PrData => ({
  ref: at(77),
  title: "p",
  state: "OPEN",
  isDraft: false,
  body: "Closes acme/app#8",
  url: "u",
  headRefOid: "a".repeat(40),
  headRefName: "fix/8",
  headRepo: repo,
  baseRefName: "tree/acme-app-7",
  baseRefOid: "b".repeat(40),
  mergeable: "MERGEABLE",
  defaultBranch: "main",
  checks: [],
  closingIssues: [],
  files: [],
  commits: [],
  comments: [],
  labels: [],
  ...over,
});

const reader =
  (...issues: readonly IssueData[]) =>
  async (ref: Ref): Promise<IssueData> => {
    const found = issues.find((i) => refKey(i.ref) === refKey(ref));
    if (found === undefined) throw new Error(`no issue ${refKey(ref)}`);
    return found;
  };

const ghcTree = reader(issue(7, { labels: [GHC_LABEL] }), issue(8, { parent: at(7) }), issue(9, { parent: at(8) }));
const plainTree = reader(issue(7), issue(8, { parent: at(7), labels: [GHC_LABEL] }));

describe("the ghc label of the top issue decides for the whole tree", () => {
  test("an unlabeled issue at any depth under a ghc root is managed, a labeled one under a plain root is not", async () => {
    expect(await issueManaged(await ghcTree(at(8)), ghcTree)).toBe(true);
    expect(await issueManaged(await ghcTree(at(9)), ghcTree)).toBe(true);
    expect(await issueManaged(await plainTree(at(8)), plainTree)).toBe(false);
  });

  test("an unlabeled PR reaches the ghc root by its first line, by the issues it closes, or by its transit branch", async () => {
    expect(await prManaged(pr({ baseRefName: "main" }), ghcTree)).toBe(true);
    expect(await prManaged(pr({ baseRefName: "main", body: "x", closingIssues: [at(9)] }), ghcTree)).toBe(true);
    expect(await prManaged(pr({ body: "x" }), ghcTree)).toBe(true);
    expect(await prManaged(pr({ body: "x", baseRefName: "main", headRefName: "tree/acme-app-7" }), ghcTree)).toBe(true);
  });

  test("a labeled PR under a plain root is not managed; a PR tied to no issue is its own top", async () => {
    expect(await prManaged(pr({ labels: [GHC_LABEL] }), plainTree)).toBe(false);
    const alone = { body: "x", baseRefName: "main" };
    expect(await prManaged(pr(alone), ghcTree)).toBe(false);
    expect(await prManaged(pr({ ...alone, labels: [GHC_LABEL] }), ghcTree)).toBe(true);
  });

  test("dropping the label from a delivery PR of a ghc tree skips neither lint, merge-ready nor land", async () => {
    const unlabeled = pr();
    const getPr = async () => unlabeled;
    expect((await summarizePr(unlabeled.ref, { getPr, getIssue: ghcTree })).skipped).toBeUndefined();

    const ready = await prMergeReadyDetail(
      unlabeled.ref,
      { issue: at(8), head: null },
      {
        getPr,
        getIssue: ghcTree,
        prPatchIds: async () => ({ patchId: "1".repeat(40), patchIdU0: "1".repeat(40) }),
        checkNoCode: async () => ({ diagnostics: [], report: { outside: [], untouched: [], links: [] } }),
      },
    );
    expect(ready.managed).toBe(true);
    expect(ready.diagnostics.map((d) => d.where)).toEqual(["review"]);

    const deps = { getPr, getIssue: ghcTree, log: () => {} } as unknown as LandDeps;
    await expect(landPrDetailed(unlabeled.ref, { issue: null, checkout: null, pollSeconds: 1, timeoutSeconds: 1 }, deps)).rejects.toThrow("--issue");
  });

  test("a transit branch names its root even when owner and repo hold dashes", () => {
    const tally = { owner: "my-org", name: "my-app" };
    expect(transitRootOf("tree/my-org-my-app-5", [tally])).toEqual({ repo: tally, number: 5 });
    expect(transitRootOf("tree/my-org-other-app-5", [tally])).toEqual({ repo: { owner: "my-org", name: "other-app" }, number: 5 });
    expect(transitRootOf("main", [tally])).toBeNull();
  });
});
