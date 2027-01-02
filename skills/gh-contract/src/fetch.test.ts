import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { materializeIssueContext, rewriteBodyLocalPaths } from "./fetch.ts";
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
      id: "R_1",
      defaultBranchRef: null,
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
    expect(field(data, "notes")).toEqual([expect.stringMatching(/^无法抓取 PR diff：.*diff failed$/)]);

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

describe("materializeIssueContext", () => {
  async function createSceneTarball(name: string, checkoutDir: string): Promise<{
    readonly tarPath: string;
    readonly sha256: string;
    readonly url: string;
  }> {
    const stage = join(root, `stage-${name}`);
    const repoFiles = join(stage, "files", "repo", "acme", "app");
    const extFiles = join(stage, "files", "external");
    mkdirSync(repoFiles, { recursive: true });
    mkdirSync(extFiles, { recursive: true });
    const aBytes = new TextEncoder().encode("one\n");
    const bBytes = new TextEncoder().encode("orig\n");
    const extBytes = new TextEncoder().encode("reference note\n");
    writeFileSync(join(repoFiles, "a.txt"), aBytes);
    writeFileSync(join(repoFiles, "b.txt"), bBytes);
    writeFileSync(join(extFiles, "note.txt"), extBytes);
    const commit = await rev(checkoutDir);
    const hash = (b: Uint8Array): string => new Bun.CryptoHasher("sha256").update(b).digest("hex");
    const manifest = {
      version: 1,
      name,
      repo: "acme/app",
      createdAt: "2026-12-01T00:00:00Z",
      sessions: [{ harness: "omp", id: "01a2426c-b9b9-732e-a936-0f577e60011f" }],
      entries: [
        {
          kind: "repo",
          repo: "acme/app",
          commit,
          relPath: "a.txt",
          sha256: hash(aBytes),
          bytes: aBytes.byteLength,
          stored: "files/repo/acme/app/a.txt",
        },
        {
          kind: "repo",
          repo: "acme/app",
          commit,
          relPath: "b.txt",
          sha256: hash(bBytes),
          bytes: bBytes.byteLength,
          stored: "files/repo/acme/app/b.txt",
        },
        {
          kind: "external",
          name: "note.txt",
          sha256: hash(extBytes),
          bytes: extBytes.byteLength,
          stored: "files/external/note.txt",
        },
      ],
      published: null,
    };
    writeFileSync(join(stage, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    const tarPath = join(root, `${name}.tar.gz`);
    await runOk(["tar", "-czf", tarPath, "-C", stage, "files", "manifest.json"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const sha256 = hash(await Bun.file(tarPath).bytes());
    return { tarPath, sha256, url: `https://silo.example.invalid/${sha256}.tar.gz` };
  }

  function makeFakeNetBin(name: string, tarPath: string, curlLog: string): string {
    const bin = join(root, name);
    mkdirSync(bin, { recursive: true });
    const curlScript = [
      "#!/bin/sh",
      `echo "$@" >> "${curlLog}"`,
      'out=""',
      'url=""',
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi',
      '  url="$1"; shift',
      "done",
      'case "$url" in',
      `  *.tar.gz) cp "${tarPath}" "$out" ;;`,
      '  *) printf "attachment-bytes" > "$out" ;;',
      "esac",
      "",
    ].join("\n");
    writeFileSync(join(bin, "curl"), curlScript);
    chmodSync(join(bin, "curl"), 0o755);
    const ghScript = [
      "#!/bin/sh",
      'if [ "$1" = "api" ] && [ "$2" = "graphql" ]; then echo "unexpected graphql" >&2; exit 99; fi',
      'if [ "$1" = "api" ] && [ "$2" = "repos/acme/app/issues/comments/42" ]; then',
      "  printf '§1 必须保留旧接口\\n§2 其余条款\\n'",
      "  exit 0",
      "fi",
      'echo "unexpected gh: $*" >&2',
      "exit 98",
      "",
    ].join("\n");
    writeFileSync(join(bin, "gh"), ghScript);
    chmodSync(join(bin, "gh"), 0o755);
    return bin;
  }

  test("unpacks own 现场包, computes drift, downloads attachments, expands contractRefs, rewrites URLs, makes 0 GraphQL calls, and reuses cached scene.tar.gz", async () => {
    const co = await cloneAs("mat-own-co", "https://github.com/acme/app.git");
    await Bun.write(join(co, "b.txt"), "changed\n");
    const bundle = await createSceneTarball("mat-own", co);
    const curlLog = join(root, "mat-own-curl.log");
    const bin = makeFakeNetBin("mat-own-bin", bundle.tarPath, curlLog);
    const attUrl = "https://github.com/user-attachments/assets/screenshot-1.png";
    const commentAttUrl = "https://github.com/user-attachments/files/99/trace.log";
    const body = [
      "场景：功能",
      "Session：omp 01a2426c-b9b9-732e-a936-0f577e60011f",
      `现场包：${bundle.url}`,
      "",
      "## 原始意图",
      "把现场包本地展开并改写链接",
      "",
      "## 影响范围",
      "- cli",
      "",
      "## 测试形态",
      "e2e",
      "",
      "## 预期结果",
      `- 结果 1 [新]：对照 ${attUrl} 并遵循 acme/app#1 决策 42 §1`,
    ].join("\n");
    const outDir = join(root, "mat-own-out");
    const prevPath = process.env.PATH;
    process.env.PATH = `${bin}:${prevPath ?? ""}`;
    try {
      const first = await materializeIssueContext({
        issue: {
          ref: { repo: { owner: "acme", name: "app" }, number: 10 },
          body,
          parent: null,
          comments: [
            {
              id: 501,
              author: "alice",
              body: `补充日志：${commentAttUrl}`,
              createdAt: "2026-12-01T00:00:00Z",
              url: "https://github.com/acme/app/issues/10#issuecomment-501",
            },
          ],
        },
        outDir,
        checkouts: [co],
      });

      expect(first.dir).toBe(outDir);
      expect(first.warnings).toEqual([]);
      expect(first.scene?.outcome.kind).toBe("extracted");
      if (first.scene?.outcome.kind !== "extracted") return;
      expect(first.scene.from).toBe("acme/app#10");
      expect(first.scene.outcome.dir).toBe(join(outDir, "scene"));
      expect(first.scene.outcome.drift).toEqual({ same: 1, changed: 1, deleted: 0, unchecked: 0, reference: 1 });
      expect(first.scene.outcome.changed).toHaveLength(1);
      expect(existsSync(join(outDir, "scene", "drift.json"))).toBe(true);
      expect(existsSync(first.scene.outcome.changed[0]!.diffFile)).toBe(true);
      expect(readFileSync(first.scene.outcome.changed[0]!.diffFile, "utf8")).toContain("-orig");
      expect(readFileSync(first.scene.outcome.changed[0]!.diffFile, "utf8")).toContain("+changed");

      expect(first.intent).toEqual({ from: "acme/app#10", file: join(outDir, "intent.md") });
      expect(readFileSync(join(outDir, "intent.md"), "utf8")).toContain("把现场包本地展开并改写链接");

      expect(first.attachments).toHaveLength(2);
      const bodyAttFile = first.attachments.find((a) => a.url === attUrl)?.file;
      const commentAttFile = first.attachments.find((a) => a.url === commentAttUrl)?.file;
      expect(bodyAttFile).toBe(join(outDir, "attachments", "001-screenshot-1.png"));
      expect(commentAttFile).toBe(join(outDir, "attachments", "002-trace.log"));
      expect(existsSync(bodyAttFile!)).toBe(true);
      expect(existsSync(commentAttFile!)).toBe(true);

      expect(first.contractRefs).toHaveLength(1);
      expect(first.contractRefs[0]?.file).toBe(join(outDir, "refs", "acme-app-1-42-s1.md"));
      expect(readFileSync(first.contractRefs[0]!.file!, "utf8")).toContain("§1 必须保留旧接口");

      expect(first.rewrittenBody).not.toContain(bundle.url);
      expect(first.rewrittenBody).not.toContain(attUrl);
      expect(first.rewrittenBody).toContain(`现场包：${join(outDir, "scene")}`);
      expect(first.rewrittenBody).toContain(bodyAttFile!);
      expect(readFileSync(join(outDir, "body.md"), "utf8")).toBe(`${first.rewrittenBody}\n`);

      const commentPath = join(outDir, "comments", "2026-12-01T000000Z-501.md");
      expect(existsSync(commentPath)).toBe(true);
      const commentContent = readFileSync(commentPath, "utf8");
      expect(commentContent).toContain(commentAttFile!);
      expect(commentContent).not.toContain(commentAttUrl);

      const summary = first.lines.join("\n");
      expect(summary).toContain(join(outDir, "intent.md"));
      expect(summary).toContain(join(outDir, "scene"));
      expect(summary).toContain(first.contractRefs[0]!.file!);
      expect(summary).toContain(bodyAttFile!);
      expect(summary).toContain(join(outDir, "comments"));

      const curlCallsAfterFirst = readFileSync(curlLog, "utf8").trim().split("\n").filter(Boolean);
      expect(curlCallsAfterFirst).toHaveLength(3);

      await Bun.write(join(co, "b.txt"), "orig\n");
      const second = await materializeIssueContext({
        issue: {
          ref: { repo: { owner: "acme", name: "app" }, number: 10 },
          body,
          parent: null,
          comments: [
            {
              id: 501,
              author: "alice",
              body: `补充日志：${commentAttUrl}`,
              createdAt: "2026-12-01T00:00:00Z",
              url: "https://github.com/acme/app/issues/10#issuecomment-501",
            },
          ],
        },
        outDir,
        checkouts: [co],
      });
      const curlCallsAfterSecond = readFileSync(curlLog, "utf8").trim().split("\n").filter(Boolean);
      expect(curlCallsAfterSecond).toHaveLength(3);
      expect(second.scene?.outcome.kind).toBe("extracted");
      if (second.scene?.outcome.kind === "extracted") {
        expect(second.scene.outcome.drift).toEqual({ same: 2, changed: 0, deleted: 0, unchecked: 0, reference: 1 });
      }
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });

  test("inherits 现场包, 原始意图, and Session from parentIssues without calling GitHub", async () => {
    const co = await cloneAs("mat-parent-co", "https://github.com/acme/app.git");
    await Bun.write(join(co, "b.txt"), "parent-drift\n");
    const bundle = await createSceneTarball("mat-parent", co);
    const outDir = join(root, "mat-parent-out");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "scene.tar.gz"), readFileSync(bundle.tarPath));
    const childAtt = "https://github.com/user-attachments/assets/child-pic.png";
    const downloadedAtt = join(outDir, "attachments", "001-child-pic.png");
    const expandedRef = join(outDir, "refs", "acme-app-1-77-s2.md");

    const result = await materializeIssueContext(
      {
        issue: {
          ref: { repo: { owner: "acme", name: "app" }, number: 12 },
          parent: { repo: { owner: "acme", name: "app" }, number: 11 },
          body: `子任务见 ${childAtt}`,
          comments: [],
        },
        parentIssues: [
          {
            ref: { repo: { owner: "acme", name: "app" }, number: 11 },
            parent: null,
            body: [
              "Session：omp 01a2426c-b9b9-732e-a936-0f577e60011f",
              `现场包：${bundle.url}`,
              "",
              "## 原始意图",
              "父级意图说明",
            ].join("\n"),
            comments: [],
          },
        ],
        outDir,
        checkouts: [co],
      },
      {
        downloadAttachments: async (texts) => {
          expect(texts).toEqual([`子任务见 ${childAtt}`]);
          return [{ url: childAtt, file: downloadedAtt, error: null }];
        },
        expandRefs: async () => [{ ref: "acme/app#1 决策 77 §2", file: expandedRef, error: null }],
      },
    );

    expect(result.scene?.from).toBe("acme/app#11");
    expect(result.scene?.outcome.kind).toBe("extracted");
    if (result.scene?.outcome.kind === "extracted") {
      expect(result.scene.outcome.drift).toEqual({ same: 1, changed: 1, deleted: 0, unchecked: 0, reference: 1 });
    }
    expect(result.intent).toEqual({ from: "acme/app#11", file: join(outDir, "intent.md") });
    expect(readFileSync(join(outDir, "intent.md"), "utf8")).toContain("父级意图说明");
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]?.from).toBe("acme/app#11");
    expect(result.rewrittenBody).toBe(`子任务见 ${downloadedAtt}`);
    expect(result.lines.join("\n")).toContain(expandedRef);
    expect(existsSync(join(outDir, "comments"))).toBe(false);
    expect(
      rewriteBodyLocalPaths(`a ${bundle.url} b ${childAtt}`, {
        scene: result.scene,
        attachments: result.attachments,
      }),
    ).toBe(`a ${join(outDir, "scene")} b ${downloadedAtt}`);
  });

  test("lists unpacked .qnt model paths for 时序与并发 issues and warns when declared .qnt files are missing from 现场包", async () => {
    const co = await cloneAs("mat-quint-co", "https://github.com/acme/app.git");
    const stage = join(root, "stage-mat-quint");
    const extFiles = join(stage, "files", "external");
    mkdirSync(extFiles, { recursive: true });
    const qntBytes = new TextEncoder().encode("module cancel { var epoch: int }\n");
    const hash = (b: Uint8Array): string => new Bun.CryptoHasher("sha256").update(b).digest("hex");
    const qntStored = `files/external/${hash(qntBytes).slice(0, 12)}-cancel.qnt`;
    writeFileSync(join(stage, qntStored), qntBytes);
    writeFileSync(
      join(stage, "manifest.json"),
      `${JSON.stringify(
        {
          version: 1,
          name: "quint-bundle",
          repo: "acme/app",
          createdAt: "2026-12-01T00:00:00Z",
          sessions: [{ harness: "omp", id: "01a2426c-b9b9-732e-a936-0f577e60011f" }],
          entries: [
            {
              kind: "external",
              name: "cancel.qnt",
              sha256: hash(qntBytes),
              bytes: qntBytes.byteLength,
              stored: qntStored,
            },
          ],
          published: null,
        },
        null,
        2,
      )}\n`,
    );
    const tarPath = join(root, "quint-bundle.tar.gz");
    await runOk(["tar", "-czf", tarPath, "-C", stage, "files", "manifest.json"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
    const sha256 = hash(await Bun.file(tarPath).bytes());
    const url = `https://silo.example.invalid/${sha256}.tar.gz`;

    const makeBody = (declaredFiles: string): string =>
      [
        "场景：时序与并发",
        "Session：omp 01a2426c-b9b9-732e-a936-0f577e60011f",
        `现场包：${url}`,
        "",
        "## 原始意图",
        "用 Quint 先行验证取消竞态",
        "",
        "## 现场",
        "### 观察 1",
        "- 入口：并发取消与预留回复",
        "- 看到：`stale reserve accepted`",
        "- 本该：过期代次回复被拒绝",
        "",
        "## 目标",
        "过期回复不再被接受",
        "",
        "## 上下文",
        "- **Repo**: acme/app",
        "- **Anchors**: `src/order.ts` 的 `answerReserve`",
        "",
        "## 原因",
        "缺少 `epoch` 守卫",
        "",
        "## 模型",
        `- **文件**: ${declaredFiles}`,
        "- **验证**: `quint verify --max-steps=20 cancel.qnt` 穷举 128 个状态 0 反例",
        "- **映射**: `epoch` 与 `answerReserve` 一一映射",
        "",
        "## 预期结果",
        "- 结果 1 [改]：过期预留回复被拒绝",
        "",
        "## 范围边界",
        "- **不应残留**: 无代次校验分支",
        "- **不在范围**: 支付结算",
        "",
        "## 影响范围",
        "- service",
        "",
        "## 测试形态",
        "e2e",
      ].join("\n");

    const okDir = join(root, "mat-quint-ok");
    mkdirSync(okDir, { recursive: true });
    writeFileSync(join(okDir, "scene.tar.gz"), readFileSync(tarPath));
    const okRes = await materializeIssueContext({
      issue: {
        ref: { repo: { owner: "acme", name: "app" }, number: 20 },
        parent: null,
        body: makeBody("`cancel.qnt`"),
        comments: [],
      },
      outDir: okDir,
      checkouts: [co],
    });
    expect(okRes.warnings).toEqual([]);
    expect(okRes.lines.join("\n")).toContain(`Quint 模型 cancel.qnt：${join(okDir, "scene", qntStored)}`);

    const badDir = join(root, "mat-quint-bad");
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, "scene.tar.gz"), readFileSync(tarPath));
    const badRes = await materializeIssueContext({
      issue: {
        ref: { repo: { owner: "acme", name: "app" }, number: 21 },
        parent: null,
        body: makeBody("`cancel_bug.qnt`、`cancel.qnt`"),
        comments: [],
      },
      outDir: badDir,
      checkouts: [co],
    });
    expect(badRes.warnings).toEqual(["现场包内缺少「## 模型」声明的 .qnt 文件：cancel_bug.qnt（现场包现有 .qnt：cancel.qnt）"]);
  });
});
