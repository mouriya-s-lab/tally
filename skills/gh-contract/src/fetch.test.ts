import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { field, obj } from "./json.ts";
import { run, runOk } from "./proc.ts";

let root: string;
let seed: string;
let upstream: string;
let prHead: string;
let prBin: string;
let issueBin: string;
let outs = 0;
let commits = 0;

const git = (dir: string, ...args: string[]): Promise<string> =>
  runOk(["git", "-C", dir, "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args]);
const rev = async (dir: string, r = "HEAD"): Promise<string> => (await git(dir, "rev-parse", r)).trim();
const page = (nodes: readonly unknown[]) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });

function fakeGh(name: string, data: unknown, opts: { readonly diffOutput?: string; readonly diffExit?: number } = {}): string {
  const bin = join(root, name);
  mkdirSync(bin, { recursive: true });
  const diffBranch =
    opts.diffExit !== undefined && opts.diffExit !== 0
      ? `if [ "$1" = pr ] && [ "$2" = diff ]; then echo "diff failed" >&2; exit ${opts.diffExit}; fi`
      : [
          `if [ "$1" = pr ] && [ "$2" = diff ]; then`,
          "cat <<'DIFF_EOF'",
          opts.diffOutput ?? "diff --git a/feature.txt b/feature.txt\n--- /dev/null\n+++ b/feature.txt\n@@ -0,0 +1 @@\n+feature\n",
          "DIFF_EOF",
          "exit 0",
          "fi",
        ].join("\n");
  const script = [
    "#!/bin/sh",
    `if [ "$1" = repo ] && [ "$2" = clone ]; then exec git clone -q --no-tags "${upstream}" "$4"; fi`,
    diffBranch,
    "cat <<'EOF'",
    JSON.stringify({ data }),
    "EOF",
    "",
  ].join("\n");
  writeFileSync(join(bin, "gh"), script);
  chmodSync(join(bin, "gh"), 0o755);
  return bin;
}

function ghcFetch(bin: string, cwd: string, ...args: string[]): { code: number; stdout: string; stderr: string } {
  outs += 1;
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "main.ts"), "fetch", ...args, "--out", join(root, "out", String(outs))], {
    cwd,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

async function advanceBase(): Promise<string> {
  commits += 1;
  await Bun.write(join(seed, "base.txt"), `${commits}\n`);
  await git(seed, "add", "base.txt");
  await git(seed, "commit", "-q", "-m", `base ${commits}`);
  await git(seed, "push", "-q", upstream, "main");
  return rev(seed);
}

async function cloneAs(name: string, originUrl: string): Promise<string> {
  const dir = join(root, name);
  await runOk(["git", "clone", "-q", "--no-tags", upstream, dir]);
  await git(dir, "remote", "set-url", "origin", originUrl);
  return dir;
}

async function snapshot(dir: string): Promise<readonly unknown[]> {
  const fetchHead = join(dir, ".git", "FETCH_HEAD");
  return [
    await rev(dir),
    (await run(["git", "-C", dir, "symbolic-ref", "-q", "HEAD"])).stdout.trim(),
    await git(dir, "for-each-ref"),
    await git(dir, "status", "--porcelain"),
    existsSync(fetchHead) ? readFileSync(fetchHead, "utf8") : null,
  ];
}

async function expectDetachedReview(path: string, baseTip: string): Promise<void> {
  expect(await rev(path)).toBe(prHead);
  expect((await run(["git", "-C", path, "symbolic-ref", "-q", "HEAD"])).code).not.toBe(0);
  expect(await rev(path, "origin/main")).toBe(baseTip);
  expect((await git(path, "diff", "--name-only", "origin/main...HEAD")).trim()).toBe("feature.txt");
}

beforeAll(async () => {
  root = await mkdtemp("/tmp/ghc-fetch-test-");
  seed = join(root, "seed");
  upstream = join(root, "github.com", "acme", "app.git");
  await runOk(["git", "init", "-q", "-b", "main", seed]);
  await Bun.write(join(seed, "a.txt"), "one\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "-q", "-m", "init");
  await git(seed, "switch", "-q", "-c", "feature");
  await Bun.write(join(seed, "feature.txt"), "feature\n");
  await git(seed, "add", "feature.txt");
  await git(seed, "commit", "-q", "-m", "feature");
  prHead = await rev(seed);
  await git(seed, "switch", "-q", "main");
  await runOk(["git", "init", "-q", "--bare", "-b", "main", upstream]);
  await git(seed, "push", "-q", upstream, "main", `${prHead}:refs/pull/7/head`);
  const baseOid = await rev(seed);

  prBin = fakeGh("gh-pr", {
    repository: {
      issueOrPullRequest: { __typename: "PullRequest" },
      pullRequest: {
        id: "PR_7",
        title: "feature",
        state: "OPEN",
        isDraft: false,
        body: "feature",
        url: "https://github.com/acme/app/pull/7",
        headRefOid: prHead,
        headRefName: "feature",
        baseRefName: "main",
        baseRefOid: baseOid,
        mergeable: "MERGEABLE",
        isMergeQueueEnabled: false,
        isInMergeQueue: false,
        mergeQueueEntry: null,
        autoMergeRequest: null,
        headRepository: { name: "app", owner: { login: "acme" } },
        repository: { defaultBranchRef: { name: "main" } },
        author: { login: "t" },
        labels: page([]),
        assignees: page([]),
        reviewRequests: page([]),
        commits: page([{ commit: { oid: prHead, tree: { oid: "0".repeat(40) }, statusCheckRollup: null } }]),
        closingIssuesReferences: page([]),
        files: page([{ path: "feature.txt" }]),
        comments: page([]),
        reviews: page([]),
        reviewThreads: page([]),
        timelineItems: page([]),
      },
    },
  });
  issueBin = fakeGh("gh-issue", {
    repository: {
      issueOrPullRequest: { __typename: "Issue" },
      issue: {
        id: "I_3",
        title: "issue",
        state: "OPEN",
        stateReason: null,
        body: "issue",
        createdAt: "2026-11-01T00:00:00Z",
        lastEditedAt: null,
        url: "https://github.com/acme/app/issues/3",
        parent: null,
        author: { login: "t" },
        labels: page([]),
        assignees: page([]),
        comments: page([]),
        subIssues: page([]),
        timelineItems: page([]),
      },
    },
  });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("ghc fetch --checkout", () => {
  test("a PR with a missing --checkout path is cloned there, left detached on the PR head with origin/<base> at the base tip, and reported", async () => {
    const baseTip = await advanceBase();
    const path = join(root, "fresh", "review");

    const r = ghcFetch(prBin, root, "acme/app#7", "--checkout", path);

    expect(r.code).toBe(0);
    expect(r.stderr).toContain(`；检出 ${path} 位于 PR head ${prHead}，base origin/main`);
    await expectDetachedReview(path, baseTip);
  });

  test("a PR with a clean checkout of its repo moves that checkout in place to the PR head, refreshes origin/<base>, and reports it in --json", async () => {
    const dir = await cloneAs("existing", upstream);
    const branchTip = await rev(dir);
    const baseTip = await advanceBase();
    expect(await rev(dir, "origin/main")).toBe(branchTip);

    const r = ghcFetch(prBin, root, "acme/app#7", "--checkout", dir, "--json");

    expect(r.code).toBe(0);
    expect(field(obj(field(obj(JSON.parse(r.stdout), "fetch --json"), "data"), "data"), "checkout")).toEqual({ path: realpathSync(dir), head: prHead, base: "origin/main" });
    await expectDetachedReview(dir, baseTip);
    expect(await rev(dir, "refs/heads/main")).toBe(branchTip);
  });

  test("a PR --checkout that is not a checkout, belongs to another repo, has tracked changes, or is given twice exits 2 and leaves the path untouched", async () => {
    const plain = join(root, "plain");
    mkdirSync(plain, { recursive: true });
    const notCheckout = ghcFetch(prBin, root, "acme/app#7", "--checkout", plain);
    expect(notCheckout.code).toBe(2);
    expect(notCheckout.stderr).toContain("is not inside a git checkout");

    const other = await cloneAs("other", join(root, "github.com", "other", "repo.git"));
    const otherBefore = await snapshot(other);
    const otherRepo = ghcFetch(prBin, root, "acme/app#7", "--checkout", other);
    expect(otherRepo.code).toBe(2);
    expect(otherRepo.stderr).toContain("--checkout 指向 other/repo，PR 属于 acme/app");
    expect(await snapshot(other)).toEqual(otherBefore);

    const dirty = await cloneAs("dirty", upstream);
    await Bun.write(join(dirty, "a.txt"), "edited\n");
    const dirtyBefore = await snapshot(dirty);
    const dirtyRun = ghcFetch(prBin, root, "acme/app#7", "--checkout", dirty);
    expect(dirtyRun.code).toBe(2);
    expect(dirtyRun.stderr).toContain("有未提交的改动");
    expect(await snapshot(dirty)).toEqual(dirtyBefore);

    const twice = ghcFetch(prBin, root, "acme/app#7", "--checkout", other, "--checkout", dirty);
    expect(twice.code).toBe(2);
    expect(twice.stderr).toContain("PR 只接受一个 --checkout，收到 2 个");
    expect(await snapshot(other)).toEqual(otherBefore);
  });

  test("an issue --checkout stays a read-only drift checkout and a PR fetch without --checkout touches no checkout", async () => {
    const dir = await cloneAs("issue-drift", upstream);
    await advanceBase();
    const before = await snapshot(dir);

    const issue = ghcFetch(issueBin, root, "acme/app#3", "--checkout", dir);
    expect(issue.code).toBe(0);
    expect(await snapshot(dir)).toEqual(before);

    const missing = join(root, "issue-missing");
    const issueMissing = ghcFetch(issueBin, root, "acme/app#3", "--checkout", missing);
    expect(issueMissing.code).toBe(2);
    expect(issueMissing.stderr).toContain("is not inside a git checkout");
    expect(existsSync(missing)).toBe(false);

    const plainPr = ghcFetch(prBin, dir, "acme/app#7", "--json");
    expect(plainPr.code).toBe(0);
    const plainData = obj(field(obj(JSON.parse(plainPr.stdout), "fetch --json"), "data"), "data");
    expect(field(plainData, "checkout")).toBeNull();
    const diffFile = field(plainData, "diffFile");
    expect(typeof diffFile).toBe("string");
    expect(readFileSync(diffFile as string, "utf8")).toContain("+feature");
    expect(await snapshot(dir)).toEqual(before);
  });

  test("PR fetch saves diff.patch and gracefully records a note when gh pr diff fails", () => {
    const failingDiffBin = fakeGh(
      "gh-pr-diff-fail",
      {
        repository: {
          issueOrPullRequest: { __typename: "PullRequest" },
          pullRequest: {
            id: "PR_7",
            title: "feature",
            state: "OPEN",
            isDraft: false,
            body: "feature",
            url: "https://github.com/acme/app/pull/7",
            headRefOid: prHead,
            headRefName: "feature",
            baseRefName: "main",
            baseRefOid: prHead,
            mergeable: "MERGEABLE",
            isMergeQueueEnabled: false,
            isInMergeQueue: false,
            mergeQueueEntry: null,
            autoMergeRequest: null,
            headRepository: { name: "app", owner: { login: "acme" } },
            repository: { defaultBranchRef: { name: "main" } },
            author: { login: "t" },
            labels: page([]),
            assignees: page([]),
            reviewRequests: page([]),
            commits: page([{ commit: { oid: prHead, tree: { oid: "0".repeat(40) }, statusCheckRollup: null } }]),
            closingIssuesReferences: page([]),
            files: page([{ path: "feature.txt" }]),
            comments: page([]),
            reviews: page([]),
            reviewThreads: page([]),
            timelineItems: page([]),
          },
        },
      },
      { diffExit: 1 },
    );

    const r = ghcFetch(failingDiffBin, root, "acme/app#7", "--json");
    expect(r.code).toBe(0);
    const parsed = obj(JSON.parse(r.stdout), "fetch --json");
    const data = obj(field(parsed, "data"), "data");
    expect(field(data, "diffFile")).toBeNull();
    expect(field(data, "notes")).toEqual(["无法抓取 PR diff：diff failed"]);

    const issueRes = ghcFetch(issueBin, root, "acme/app#3", "--json");
    expect(issueRes.code).toBe(0);
    const issueData = obj(field(obj(JSON.parse(issueRes.stdout), "fetch --json"), "data"), "data");
    expect(field(issueData, "diffFile")).toBeNull();
    expect(field(issueData, "ghcManaged")).toBe(false);
    expect(field(issueData, "notes")).toEqual([]);
    expect(field(issueData, "contractRefs")).toEqual([]);

    const issueText = ghcFetch(issueBin, root, "acme/app#3");
    expect(issueText.code).toBe(0);
    expect(issueText.stderr).toContain("未打 ghc 标签：不做契约检查，ghc 仅托管合并（普通 PR 模板：ghc template --pr）");

    const labeledIssueBin = fakeGh("gh-issue-ghc", {
      repository: {
        issueOrPullRequest: { __typename: "Issue" },
        issue: {
          id: "I_4",
          title: "managed issue",
          state: "OPEN",
          stateReason: null,
          body: "Session：omp 01a2426c-b9b9-732e-a936-0f577e60011f\n\n## 原始意图\nintent text\n",
          createdAt: "2026-11-01T00:00:00Z",
          lastEditedAt: null,
          url: "https://github.com/acme/app/issues/4",
          parent: null,
          author: { login: "t" },
          labels: page([{ name: "ghc" }]),
          assignees: page([]),
          comments: page([]),
          subIssues: page([]),
          timelineItems: page([]),
        },
      },
    });
    const managedRes = ghcFetch(labeledIssueBin, root, "acme/app#4", "--json");
    expect(managedRes.code).toBe(0);
    const managedData = obj(field(obj(JSON.parse(managedRes.stdout), "fetch --json"), "data"), "data");
    expect(field(managedData, "ghcManaged")).toBe(true);
    expect(field(managedData, "intent")).not.toBeNull();
  });
});
