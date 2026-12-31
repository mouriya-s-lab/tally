import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  attachSubIssueOnGitHub,
  BUG_LABEL,
  changedFilesRemote,
  classifyRateLimit,
  createManagedIssueOnGitHub,
  createOrUpdatePrOnGitHub,
  DEFAULT_RATE_LIMIT_LOW_THRESHOLD,
  GHC_LABEL,
  getIssue,
  getPr,
  ghRestConditional,
  hasBugLabel,
  isAncestorRemote,
  issueState,
  latestRateLimit,
  latestRateLimitState,
  parseHttpResponse,
  parseRateLimitHeaders,
  parseRestCheckRuns,
  parseRestCommitStatus,
  prBehindBy,
  prLabelsRest,
  prLightProbeRest,
  prMergeableRest,
  prQueueWatchRest,
  recommendedPollIntervalMs,
  resetRateLimitState,
} from "./github.ts";

const repo = { owner: "acme", name: "app" };
const issueRef = { repo, number: 7 };
const prRef = { repo, number: 12 };

function commentNode(id: number) {
  return {
    databaseId: id,
    author: { login: "alice" },
    body: `comment ${id}`,
    createdAt: "2026-12-01T00:00:00Z",
    url: `https://github.com/acme/app/issues/7#issuecomment-${id}`,
  };
}

function subIssueNode(number: number) {
  return {
    number,
    state: "OPEN",
    title: `sub ${number}`,
    repository: { name: "app", owner: { login: "acme" } },
  };
}

describe("github lean GraphQL reads, REST helpers, and mutations", () => {
  test("getIssue folds core, comments, and subIssues into 1 GraphQL call when <=100 items", async () => {
    const queries: string[] = [];
    const data = await getIssue(issueRef, {
      graphql: async (query) => {
        queries.push(query);
        return {
          repository: {
            issue: {
              id: "I_7",
              title: "Root",
              state: "OPEN",
              stateReason: null,
              body: "body text",
              createdAt: "2026-12-01T00:00:00Z",
              lastEditedAt: "2026-12-02T00:00:00Z",
              url: "https://github.com/acme/app/issues/7",
              labels: { nodes: [{ name: GHC_LABEL }] },
              parent: null,
              comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [commentNode(1)] },
              subIssues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [subIssueNode(8)] },
            },
          },
        };
      },
    });
    expect(queries).toHaveLength(1);
    expect(data.nodeId).toBe("I_7");
    expect(data.comments).toHaveLength(1);
    expect(data.subIssues).toEqual([{ ref: { repo, number: 8 }, state: "OPEN", title: "sub 8" }]);
    expect(data.labels).toEqual([GHC_LABEL]);
  });

  test("getIssue paginates comments and subIssues only when hasNextPage is true", async () => {
    const calls: { query: string; after: unknown }[] = [];
    const data = await getIssue(issueRef, {
      graphql: async (query, vars) => {
        calls.push({ query, after: vars.after ?? null });
        if (calls.length === 1) {
          return {
            repository: {
              issue: {
                id: "I_7",
                title: "Root",
                state: "OPEN",
                stateReason: null,
                body: "body",
                createdAt: "2026-12-01T00:00:00Z",
                lastEditedAt: null,
                url: "https://github.com/acme/app/issues/7",
                labels: { nodes: [] },
                parent: null,
                comments: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [commentNode(1)] },
                subIssues: { pageInfo: { hasNextPage: true, endCursor: "s1" }, nodes: [subIssueNode(8)] },
              },
            },
          };
        }
        if (query.includes("comments(first:100, after:$after)")) {
          return {
            repository: {
              issue: {
                comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [commentNode(2)] },
              },
            },
          };
        }
        return {
          repository: {
            issue: {
              subIssues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [subIssueNode(9)] },
            },
          },
        };
      },
    });
    expect(calls).toHaveLength(3);
    expect(calls[1]?.after).toBe("c1");
    expect(calls[2]?.after).toBe("s1");
    expect(data.comments.map((c) => c.id)).toEqual([1, 2]);
    expect(data.subIssues.map((s) => s.ref.number)).toEqual([8, 9]);
  });

  test("getPr folds core, closingIssuesReferences, files, commits, and comments into 1 GraphQL call when <=100 items", async () => {
    const queries: string[] = [];
    const pr = await getPr(prRef, {
      graphql: async (query) => {
        queries.push(query);
        return {
          repository: {
            pullRequest: {
              id: "PR_12",
              title: "Deliver 7",
              state: "OPEN",
              isDraft: false,
              body: "Closes acme/app#7",
              url: "https://github.com/acme/app/pull/12",
              headRefOid: "a".repeat(40),
              headRefName: "feat/7",
              baseRefName: "tree/acme-app-7",
              baseRefOid: "b".repeat(40),
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
              isMergeQueueEnabled: false,
              isInMergeQueue: false,
              mergeQueueEntry: null,
              autoMergeRequest: null,
              labels: { nodes: [{ name: GHC_LABEL }] },
              headRepository: { name: "app", owner: { login: "acme" } },
              repository: { defaultBranchRef: { name: "main" } },
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: "a".repeat(40),
                      committedDate: "2026-12-01T10:00:00Z",
                      tree: { oid: "c".repeat(40) },
                      statusCheckRollup: null,
                    },
                  },
                ],
              },
              closingIssuesReferences: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ number: 7, repository: { name: "app", owner: { login: "acme" } } }],
              },
              files: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ path: "src/a.ts" }] },
              allCommits: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ commit: { oid: "a".repeat(40) } }],
              },
              comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [commentNode(10)] },
            },
          },
        };
      },
    });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("mergeStateStatus");
    expect(queries[0]).toContain("committedDate");
    expect(pr.mergeStateStatus).toBe("CLEAN");
    expect(pr.headCommittedAt).toBe("2026-12-01T10:00:00Z");
    expect(pr.closingIssues).toEqual([issueRef]);
    expect(pr.files).toEqual(["src/a.ts"]);
    expect(pr.commits).toEqual(["a".repeat(40)]);
    expect(pr.comments.map((c) => c.id)).toEqual([10]);
  });

  test("getPr paginates connections only when hasNextPage is true", async () => {
    const calls: { query: string; after: unknown }[] = [];
    const pr = await getPr(prRef, {
      graphql: async (query, vars) => {
        calls.push({ query, after: vars.after ?? null });
        if (calls.length === 1) {
          return {
            repository: {
              pullRequest: {
                id: "PR_12",
                title: "Deliver 7",
                state: "OPEN",
                isDraft: false,
                body: "Closes acme/app#7",
                url: "https://github.com/acme/app/pull/12",
                headRefOid: "a".repeat(40),
                headRefName: "feat/7",
                baseRefName: "tree/acme-app-7",
                baseRefOid: "b".repeat(40),
                mergeable: "MERGEABLE",
                isMergeQueueEnabled: false,
                isInMergeQueue: false,
                mergeQueueEntry: null,
                autoMergeRequest: null,
                labels: { nodes: [] },
                headRepository: { name: "app", owner: { login: "acme" } },
                repository: { defaultBranchRef: { name: "main" } },
                commits: { nodes: [] },
                closingIssuesReferences: {
                  pageInfo: { hasNextPage: true, endCursor: "cl1" },
                  nodes: [{ number: 7, repository: { name: "app", owner: { login: "acme" } } }],
                },
                files: { pageInfo: { hasNextPage: true, endCursor: "f1" }, nodes: [{ path: "a.ts" }] },
                allCommits: {
                  pageInfo: { hasNextPage: true, endCursor: "cm1" },
                  nodes: [{ commit: { oid: "1".repeat(40) } }],
                },
                comments: { pageInfo: { hasNextPage: true, endCursor: "co1" }, nodes: [commentNode(1)] },
              },
            },
          };
        }
        if (query.includes("closingIssuesReferences")) {
          return {
            repository: {
              pullRequest: {
                closingIssuesReferences: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [{ number: 8, repository: { name: "app", owner: { login: "acme" } } }],
                },
              },
            },
          };
        }
        if (query.includes("files(first:100")) {
          return {
            repository: {
              pullRequest: {
                files: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ path: "b.ts" }] },
              },
            },
          };
        }
        if (query.includes("commits(first:100")) {
          return {
            repository: {
              pullRequest: {
                commits: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [{ commit: { oid: "2".repeat(40) } }],
                },
              },
            },
          };
        }
        return {
          repository: {
            pullRequest: {
              comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [commentNode(2)] },
            },
          },
        };
      },
    });
    expect(calls).toHaveLength(5);
    expect(calls.slice(1).map((c) => c.after)).toEqual(["cl1", "f1", "cm1", "co1"]);
    expect(pr.closingIssues.map((r) => r.number)).toEqual([7, 8]);
    expect(pr.files).toEqual(["a.ts", "b.ts"]);
    expect(pr.commits).toEqual(["1".repeat(40), "2".repeat(40)]);
    expect(pr.comments.map((c) => c.id)).toEqual([1, 2]);
  });

  test("issueState, prLabelsRest, and prMergeableRest use GitHub REST endpoints", async () => {
    const calls: (readonly string[])[] = [];
    const openState = await issueState(issueRef, {
      ghJson: async (args) => {
        calls.push(args);
        return { state: "open" };
      },
    });
    const closedState = await issueState(issueRef, {
      ghJson: async (args) => {
        calls.push(args);
        return { state: "closed" };
      },
    });
    const labels = await prLabelsRest(prRef, {
      ghJson: async (args) => {
        calls.push(args);
        return [{ name: GHC_LABEL }, { name: "merge-queue: ready" }];
      },
    });
    const openWatch = await prQueueWatchRest(prRef, {
      ghJson: async (args) => {
        calls.push(args);
        return { state: "open", labels: [{ name: GHC_LABEL }, { name: "merge-queue: ready" }] };
      },
    });
    const closedWatch = await prQueueWatchRest(prRef, {
      ghJson: async () => ({ state: "closed", labels: [{ name: "bug" }, { name: "merge-queue: ready" }] }),
    });
    expect(openWatch).toEqual({ open: true, labels: [GHC_LABEL, "merge-queue: ready"] });
    expect(closedWatch).toEqual({ open: false, labels: ["bug", "merge-queue: ready"] });
    const mergeableTrue = await prMergeableRest(prRef, {
      ghJson: async (args) => {
        calls.push(args);
        return { mergeable: true };
      },
    });
    const mergeableFalse = await prMergeableRest(prRef, {
      ghJson: async () => ({ mergeable: false }),
    });
    const mergeableNull = await prMergeableRest(prRef, {
      ghJson: async () => ({ mergeable: null }),
    });
    expect(openState).toBe("OPEN");
    expect(closedState).toBe("CLOSED");
    expect(labels).toEqual([GHC_LABEL, "merge-queue: ready"]);
    expect([mergeableTrue, mergeableFalse, mergeableNull]).toEqual(["MERGEABLE", "CONFLICTING", "UNKNOWN"]);
    expect(calls).toEqual([
      ["api", "/repos/acme/app/issues/7"],
      ["api", "/repos/acme/app/issues/7"],
      ["api", "/repos/acme/app/issues/12/labels?per_page=100"],
      ["api", "/repos/acme/app/issues/12"],
      ["api", "/repos/acme/app/pulls/12"],
    ]);

    const compareCalls: (readonly string[])[] = [];
    const behind = await prBehindBy(prRef, "main", "tree/acme-app-7", {
      ghJson: async (args) => {
        compareCalls.push(args);
        return { behind_by: 3 };
      },
    });
    const aligned = await prBehindBy(prRef, "main", "a".repeat(40), {
      ghJson: async (args) => {
        compareCalls.push(args);
        return { behind_by: 0 };
      },
    });
    const missingBehind = await prBehindBy(prRef, "main", "a".repeat(40), {
      ghJson: async () => ({}),
    });
    expect(behind).toBe(3);
    expect(aligned).toBe(0);
    expect(missingBehind).toBeNull();
    expect(compareCalls).toEqual([
      ["api", "/repos/acme/app/compare/main...tree%2Facme-app-7"],
      ["api", `/repos/acme/app/compare/main...${"a".repeat(40)}`],
    ]);
  });

  test("mutation helpers create managed issues, attach sub-issues, and create or update PRs", async () => {
    const restCalls: { args: readonly string[]; stdin?: string }[] = [];
    const created = await createManagedIssueOnGitHub(repo, "Fix CI", "body", [GHC_LABEL], {
      ghJson: async (args, stdin) => {
        restCalls.push({ args, stdin });
        return { number: 42, node_id: "I_42", html_url: "https://github.com/acme/app/issues/42" };
      },
    });
    expect(created).toEqual({
      ref: { repo, number: 42 },
      nodeId: "I_42",
      url: "https://github.com/acme/app/issues/42",
    });
    expect(restCalls[0]?.args).toEqual(["api", "-X", "POST", "/repos/acme/app/issues", "--input", "-"]);
    expect(JSON.parse(restCalls[0]?.stdin ?? "{}")).toEqual({ title: "Fix CI", body: "body", labels: [GHC_LABEL] });

    const mutations: { query: string; vars: Record<string, string | number | null> }[] = [];
    await attachSubIssueOnGitHub("I_1", "I_42", {
      graphql: async (query, vars) => {
        mutations.push({ query, vars });
        return { addSubIssue: { issue: { id: "I_1" }, subIssue: { id: "I_42" } } };
      },
    });
    expect(mutations).toHaveLength(1);
    expect(mutations[0]?.query).toContain("addSubIssue");
    expect(mutations[0]?.vars).toEqual({ parentId: "I_1", childId: "I_42" });

    const prCalls: { args: readonly string[]; stdin?: string }[] = [];
    const appliedLabels: { ref: typeof prRef; labels: readonly string[] }[] = [];
    const createdPr = await createOrUpdatePrOnGitHub(
      {
        repo,
        head: "tally/acme-app-7",
        base: "tree/acme-app-7",
        title: "Deliver #7",
        body: "Closes acme/app#7\n\n## 摘要\nx\n\n## 实现说明\ny",
        labels: [GHC_LABEL],
      },
      {
        ghJson: async (args, stdin) => {
          prCalls.push({ args, stdin });
          if (args[1]?.includes("pulls?state=open")) return [];
          return { number: 55, html_url: "https://github.com/acme/app/pull/55" };
        },
        addLabels: async (ref, labels) => {
          appliedLabels.push({ ref, labels });
        },
      },
    );
    expect(createdPr).toEqual({ ref: { repo, number: 55 }, url: "https://github.com/acme/app/pull/55" });
    expect(prCalls[1]?.args).toEqual(["api", "-X", "POST", "/repos/acme/app/pulls", "--input", "-"]);
    expect(JSON.parse(prCalls[1]?.stdin ?? "{}")).toMatchObject({ draft: false, head: "tally/acme-app-7", base: "tree/acme-app-7" });
    expect(appliedLabels).toEqual([{ ref: { repo, number: 55 }, labels: [GHC_LABEL] }]);

    const updatedCalls: { args: readonly string[]; stdin?: string }[] = [];
    const updatedPr = await createOrUpdatePrOnGitHub(
      {
        repo,
        head: "tally/acme-app-7",
        base: "tree/acme-app-7",
        title: "Updated #7",
        body: "Closes acme/app#7\n\n## 摘要\nx2\n\n## 实现说明\ny2",
        labels: [GHC_LABEL],
        existingPr: { repo, number: 55 },
      },
      {
        ghJson: async (args, stdin) => {
          updatedCalls.push({ args, stdin });
          if (args.length === 2) return { state: "open" };
          return { number: 55, html_url: "https://github.com/acme/app/pull/55" };
        },
        addLabels: async () => {},
      },
    );
    expect(updatedPr.ref.number).toBe(55);
    expect(updatedCalls[1]?.args).toEqual(["api", "-X", "PATCH", "/repos/acme/app/pulls/55", "--input", "-"]);
  });

  test("the relation of two fixed commits is asked once, while refs, other pairs and failed requests are asked again", async () => {
    const a = "a1".repeat(20);
    const b = "b2".repeat(20);
    let failNext = true;
    const asked: string[] = [];
    const answer = async (args: readonly string[]): Promise<unknown> => {
      const url = args[1] ?? "";
      asked.push(url);
      if (failNext) {
        failNext = false;
        throw new Error("HTTP 502");
      }
      if (url.includes("per_page")) return [{ files: [{ filename: "new.ts", previous_filename: "old.ts" }] }];
      return { status: url.includes(`${a}...`) ? "ahead" : "behind" };
    };
    const forward = `repos/acme/app/compare/${a}...${b}`;

    await expect(isAncestorRemote(repo, a, b, answer)).rejects.toThrow("HTTP 502");
    expect(await Promise.all([isAncestorRemote(repo, a, b, answer), isAncestorRemote(repo, a, b, answer)])).toEqual([true, true]);
    expect(await isAncestorRemote(repo, a, b, answer)).toBe(true);
    expect(asked).toEqual([forward, forward]);

    expect(await isAncestorRemote(repo, b, a, answer)).toBe(false);
    expect(await isAncestorRemote({ owner: "acme", name: "lib" }, a, b, answer)).toBe(true);
    expect(asked).toHaveLength(4);

    await isAncestorRemote(repo, "main", b, answer);
    await isAncestorRemote(repo, "main", b, answer);
    expect(asked).toHaveLength(6);

    const changes = { kind: "all" as const, files: ["new.ts", "old.ts"] };
    expect(await changedFilesRemote(repo, a, b, answer)).toEqual(changes);
    expect(await changedFilesRemote(repo, a, b, answer)).toEqual(changes);
    expect(asked).toHaveLength(7);
  });

  test("ghc issue create CLI validates draft offline and creates/attaches managed child issue with --json", () => {
    const tmp = mkdtempSync("/tmp/ghc-issue-create-");
    try {
      const fakeBin = join(tmp, "bin");
      const callsFile = join(tmp, "calls.log");
      Bun.spawnSync(["mkdir", "-p", fakeBin]);
      const fakeGh = [
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> '${callsFile}'`,
        'if [ "$1" = api ] && [ "$2" = graphql ]; then',
        '  body=$(cat)',
        '  case "$body" in',
        '    *addSubIssue*) echo \'{"data":{"addSubIssue":{"issue":{"id":"I_PARENT"},"subIssue":{"id":"I_CHILD"}}}}\' ;;',
        '    *) echo \'{"data":{"repository":{"issue":{"id":"I_PARENT","title":"Root","state":"OPEN","stateReason":null,"body":"root","createdAt":"2026-12-01T00:00:00Z","lastEditedAt":null,"url":"https://github.com/acme/app/issues/7","labels":{"nodes":[{"name":"ghc"}]},"parent":null,"comments":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]},"subIssues":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}}\' ;;',
        '  esac',
        '  exit 0',
        'fi',
        'if [ "$1" = api ] && [ "$2" = -X ] && [ "$3" = POST ] && [ "$4" = /repos/acme/app/issues ]; then',
        '  cat >/dev/null',
        '  echo \'{"number":99,"node_id":"I_CHILD","html_url":"https://github.com/acme/app/issues/99"}\'',
        '  exit 0',
        'fi',
        'if [ "$1" = api ] && [ "$2" = -X ] && [ "$3" = POST ] && [ "$4" = repos/acme/app/labels ]; then',
        '  cat >/dev/null',
        '  echo \'{}\'',
        '  exit 0',
        'fi',
        'echo "unexpected gh args: $*" >&2',
        'exit 1',
      ].join("\n");
      writeFileSync(join(fakeBin, "gh"), fakeGh);
      chmodSync(join(fakeBin, "gh"), 0o755);

      const badBodyFile = join(tmp, "bad.md");
      writeFileSync(badBodyFile, "invalid draft body\n");
      const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` };
      const bad = Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "main.ts"),
          "issue",
          "create",
          "--repo",
          "acme/app",
          "--title",
          "Bad",
          "--body-file",
          badBodyFile,
          "--parent",
          "acme/app#7",
          "--json",
        ],
        { env },
      );
      expect(bad.exitCode).toBe(2);
      expect(JSON.parse(bad.stdout.toString())).toMatchObject({ ok: false, command: "issue create" });

      const goodBodyFile = join(tmp, "good.md");
      writeFileSync(
        goodBodyFile,
        [
          "角色：发现",
          "场景：工具行为",
          "Session：omp 01a2426c-b9b9-732e-a936-0f577e60011f",
          "",
          "## 必须先读",
          "- acme/app#7 原始意图与现场",
          "",
          "## 现场",
          "### 观察 1",
          "- 入口：x",
          "- 看到：`a`",
          "- 本该：b",
          "",
          "## 目标",
          "x",
          "",
          "## 上下文",
          "- **Repo**: acme/app",
          "- **Anchors**: a.ts",
          "",
          "## 原因",
          "x",
          "",
          "## 预期结果",
          "- 结果 1 [新]：输出 ok",
          "",
          "## 范围边界",
          "- **不应残留**: 无",
          "- **不在范围**: 无",
          "",
          "## 影响范围",
          "- cli",
          "",
          "## 测试形态",
          "集成",
          "",
        ].join("\n"),
      );
      const good = Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "main.ts"),
          "issue",
          "create",
          "--repo",
          "acme/app",
          "--title",
          "Fix CI",
          "--body-file",
          goodBodyFile,
          "--parent",
          "acme/app#7",
          "--json",
        ],
        { env },
      );
      expect(good.exitCode).toBe(0);
      expect(JSON.parse(good.stdout.toString())).toMatchObject({
        ok: true,
        command: "issue create",
        status: "pass",
        target: { kind: "issue", ref: "acme/app#99" },
        data: { ref: "acme/app#99", number: 99, nodeId: "I_CHILD", parent: "acme/app#7" },
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("hasBugLabel matches case-insensitively and ghc issue create --bug labels standalone issues while rejecting parent and root templates", () => {
    expect(hasBugLabel(undefined)).toBe(false);
    expect(hasBugLabel([GHC_LABEL])).toBe(false);
    expect(hasBugLabel([GHC_LABEL, BUG_LABEL])).toBe(true);
    expect(hasBugLabel(["BUG"])).toBe(true);

    const tmp = mkdtempSync("/tmp/ghc-issue-bug-");
    try {
      const fakeBin = join(tmp, "bin");
      const payloadsFile = join(tmp, "payloads.log");
      Bun.spawnSync(["mkdir", "-p", fakeBin]);
      const fakeGh = [
        "#!/bin/sh",
        'if [ "$1" = api ] && [ "$2" = -X ] && [ "$3" = POST ] && [ "$4" = /repos/acme/app/issues ]; then',
        `  body=$(cat); printf 'ISSUE:%s\\n' "$body" >> '${payloadsFile}'`,
        '  echo \'{"number":101,"node_id":"I_BUG","html_url":"https://github.com/acme/app/issues/101"}\'',
        '  exit 0',
        'fi',
        'if [ "$1" = api ] && [ "$2" = -X ] && [ "$3" = POST ] && [ "$4" = repos/acme/app/labels ]; then',
        `  body=$(cat); printf 'LABEL:%s\\n' "$body" >> '${payloadsFile}'`,
        '  echo \'{}\'',
        '  exit 0',
        'fi',
        'echo "unexpected gh args: $*" >&2',
        'exit 1',
      ].join("\n");
      writeFileSync(join(fakeBin, "gh"), fakeGh);
      chmodSync(join(fakeBin, "gh"), 0o755);

      const standaloneFile = join(tmp, "standalone.md");
      const standaloneBody = [
          "类型：bug",
          "场景：工具行为",
          "Session：omp 01a2426c-b9b9-732e-a936-0f577e60011f",
          "",
          "## 原始意图",
          "修复运行时阻塞 bug。",
          "",
          "## 现场",
          "### 观察 1",
          "- 入口：x",
          "- 看到：`a`",
          "- 本该：b",
          "",
          "## 目标",
          "x",
          "",
          "## 上下文",
          "- **Repo**: acme/app",
          "- **Anchors**: a.ts",
          "",
          "## 原因",
          "x",
          "",
          "## 预期结果",
          "- 结果 1 [新]：输出 ok",
          "",
          "## 范围边界",
          "- **不应残留**: 无",
          "- **不在范围**: 无",
          "",
          "## 影响范围",
          "- cli",
          "",
          "## 测试形态",
          "e2e",
          "",
        ].join("\n");
      writeFileSync(standaloneFile, standaloneBody);
      const nonBugFile = join(tmp, "non-bug.md");
      writeFileSync(nonBugFile, standaloneBody.replace("类型：bug\n", ""));
      const rootFile = join(tmp, "root.md");
      writeFileSync(rootFile, "树形：发现成组\nSession：omp 01a2426c-b9b9-732e-a936-0f577e60011f\n\n## 目标\nx\n");
      const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` };

      const withParent = Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "main.ts"),
          "issue",
          "create",
          "--repo",
          "acme/app",
          "--title",
          "Bad bug child",
          "--body-file",
          standaloneFile,
          "--parent",
          "acme/app#7",
          "--bug",
          "--json",
        ],
        { env },
      );
      expect(withParent.exitCode).toBe(2);
      expect(JSON.parse(withParent.stdout.toString())).toMatchObject({ ok: false, command: "issue create" });

      const withRoot = Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "main.ts"),
          "issue",
          "create",
          "--repo",
          "acme/app",
          "--title",
          "Bad bug root",
          "--body-file",
          rootFile,
          "--bug",
          "--json",
        ],
        { env },
      );
      expect(withRoot.exitCode).toBe(2);
      expect(JSON.parse(withRoot.stdout.toString())).toMatchObject({ ok: false, command: "issue create" });

      const missingBugTemplate = Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "main.ts"),
          "issue",
          "create",
          "--repo",
          "acme/app",
          "--title",
          "Not a bug body",
          "--body-file",
          nonBugFile,
          "--bug",
          "--json",
        ],
        { env },
      );
      expect(missingBugTemplate.exitCode).toBe(2);
      const missingBugTemplateJson = JSON.parse(missingBugTemplate.stdout.toString());
      expect(missingBugTemplateJson).toMatchObject({ ok: false, command: "issue create" });
      expect(missingBugTemplateJson.summary).toContain("ghc template --bug --scene");

      const missingBugFlag = Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "main.ts"),
          "issue",
          "create",
          "--repo",
          "acme/app",
          "--title",
          "Missing --bug flag",
          "--body-file",
          standaloneFile,
          "--json",
        ],
        { env },
      );
      expect(missingBugFlag.exitCode).toBe(2);
      const missingBugFlagJson = JSON.parse(missingBugFlag.stdout.toString());
      expect(missingBugFlagJson).toMatchObject({ ok: false, command: "issue create" });
      expect(missingBugFlagJson.summary).toContain("--bug");

      const created = Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "main.ts"),
          "issue",
          "create",
          "--repo",
          "acme/app",
          "--title",
          "Urgent fix",
          "--body-file",
          standaloneFile,
          "--bug",
          "--json",
        ],
        { env },
      );
      expect(created.exitCode).toBe(0);
      const parsed = JSON.parse(created.stdout.toString());
      expect(parsed).toMatchObject({
        ok: true,
        command: "issue create",
        status: "pass",
        target: { kind: "issue", ref: "acme/app#101" },
        data: { ref: "acme/app#101", number: 101, nodeId: "I_BUG", parent: null, labels: ["ghc", "bug"] },
      });
      expect(parsed.summary).toContain("--label ghc,bug");
      const payloads = readFileSync(payloadsFile, "utf8");
      expect(payloads).toContain('"name":"bug"');
      expect(payloads).toContain('"color":"d73a4a"');
      expect(payloads).toContain('"labels":["ghc","bug"]');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("parseHttpResponse, parseRateLimitHeaders, classifyRateLimit, and recommendedPollIntervalMs handle redirects, thresholds, and exhaustion", () => {
    const raw = [
      "HTTP/1.1 301 Moved Permanently",
      "Location: https://api.github.com/repos/acme/app/pulls/12",
      "",
      "HTTP/2.0 200 OK",
      "Etag: W/\"abc123\"",
      "X-RateLimit-Limit: 5000",
      "X-RateLimit-Remaining: 350",
      "X-RateLimit-Used: 4650",
      "X-RateLimit-Reset: 1800000100",
      "X-RateLimit-Resource: core",
      "",
      '{"state":"open"}',
    ].join("\r\n");

    const parsed = parseHttpResponse(raw);
    expect(parsed.status).toBe(200);
    expect(parsed.headers.get("etag")).toBe('W/"abc123"');
    expect(parsed.body).toBe('{"state":"open"}');

    const rl = parseRateLimitHeaders(parsed.headers, 1_800_000_000_000);
    expect(rl).toEqual({
      limit: 5000,
      remaining: 350,
      used: 4650,
      resetEpochSeconds: 1800000100,
      resetAtMs: 1_800_000_100_000,
      resource: "core",
      observedAt: 1_800_000_000_000,
    });

    const lowState = classifyRateLimit(rl, { nowMs: 1_800_000_000_000 });
    expect(lowState).toEqual({ kind: "low", status: rl!, threshold: DEFAULT_RATE_LIMIT_LOW_THRESHOLD });
    expect(recommendedPollIntervalMs(20_000, lowState)).toBe(60_000);
    expect(recommendedPollIntervalMs(20_000, lowState, { lowMultiplier: 4, maxIntervalMs: 70_000 })).toBe(70_000);

    const okState = classifyRateLimit({ ...rl!, remaining: 1200 }, { nowMs: 1_800_000_000_000 });
    expect(okState.kind).toBe("ok");
    expect(recommendedPollIntervalMs(20_000, okState)).toBe(20_000);

    const exhaustedState = classifyRateLimit({ ...rl!, remaining: 0 }, { nowMs: 1_800_000_000_000 });
    expect(exhaustedState).toEqual({
      kind: "exhausted",
      status: { ...rl!, remaining: 0 },
      retryAfterMs: 100_000,
    });
    expect(recommendedPollIntervalMs(20_000, exhaustedState)).toBe(100_000);
    expect(recommendedPollIntervalMs(20_000, exhaustedState, { maxIntervalMs: 60_000 })).toBe(60_000);

    const unknownState = classifyRateLimit(null);
    expect(unknownState).toEqual({ kind: "unknown" });
    expect(recommendedPollIntervalMs(20_000, unknownState)).toBe(20_000);
  });

  test("ghRestConditional handles HTTP 200 and HTTP 304 (with gh exit code 1) while recording rate-limit state", async () => {
    resetRateLimitState();
    const seenArgs: (readonly string[])[] = [];
    const okRes = await ghRestConditional("/repos/acme/app/pulls/12", {
      now: () => 1_800_000_000_000,
      run: async (argv) => {
        seenArgs.push(argv);
        return {
          code: 0,
          stdout: [
            "HTTP/2.0 200 OK",
            'Etag: W/"pr-etag-1"',
            "X-Ratelimit-Limit: 5000",
            "X-Ratelimit-Remaining: 4999",
            "X-Ratelimit-Used: 1",
            "X-Ratelimit-Reset: 1800003600",
            "X-Ratelimit-Resource: core",
            "",
            '{"number":12}',
          ].join("\r\n"),
          stderr: "",
        };
      },
    });
    expect(okRes).toMatchObject({
      kind: "ok",
      status: 200,
      etag: 'W/"pr-etag-1"',
      data: { number: 12 },
      rateLimit: { remaining: 4999, resetEpochSeconds: 1800003600, resource: "core" },
    });
    expect(latestRateLimit("core")?.remaining).toBe(4999);
    expect(latestRateLimitState({ nowMs: 1_800_000_000_000 }).kind).toBe("ok");

    const notModRes = await ghRestConditional("/repos/acme/app/pulls/12", {
      etag: 'W/"pr-etag-1"',
      now: () => 1_800_000_020_000,
      run: async (argv) => {
        seenArgs.push(argv);
        return {
          code: 1,
          stdout: [
            "HTTP/2.0 304 Not Modified",
            'Etag: "pr-etag-1"',
            "X-Ratelimit-Limit: 5000",
            "X-Ratelimit-Remaining: 4999",
            "X-Ratelimit-Used: 1",
            "X-Ratelimit-Reset: 1800003600",
            "X-Ratelimit-Resource: core",
            "",
            "",
          ].join("\r\n"),
          stderr: "gh: HTTP 304\n",
        };
      },
    });
    expect(notModRes).toMatchObject({
      kind: "not_modified",
      status: 304,
      etag: '"pr-etag-1"',
      rateLimit: { remaining: 4999 },
    });
    expect(seenArgs).toEqual([
      ["gh", "api", "-i", "/repos/acme/app/pulls/12"],
      ["gh", "api", "-i", "-H", 'If-None-Match: W/"pr-etag-1"', "/repos/acme/app/pulls/12"],
    ]);
    resetRateLimitState();
  });

  test("prLightProbeRest parses PR state, labels, head.sha, mergeable_state, deduplicated check-runs, and handles 304 zero-cost polls", async () => {
    const sha1 = "a".repeat(40);
    const sha2 = "b".repeat(40);
    const baseSha = "c".repeat(40);
    const calls: { path: string; etag: string | null | undefined }[] = [];

    const http200 = (etag: string, remaining: number, body: unknown) => ({
      code: 0,
      stdout: [
        "HTTP/2.0 200 OK",
        `Etag: ${etag}`,
        "X-Ratelimit-Limit: 5000",
        `X-Ratelimit-Remaining: ${remaining}`,
        "X-Ratelimit-Reset: 1800003600",
        "X-Ratelimit-Resource: core",
        "",
        JSON.stringify(body),
      ].join("\r\n"),
      stderr: "",
    });
    const http304 = (etag: string, remaining: number) => ({
      code: 1,
      stdout: [
        "HTTP/2.0 304 Not Modified",
        `Etag: ${etag}`,
        "X-Ratelimit-Limit: 5000",
        `X-Ratelimit-Remaining: ${remaining}`,
        "X-Ratelimit-Reset: 1800003600",
        "X-Ratelimit-Resource: core",
        "",
        "",
      ].join("\r\n"),
      stderr: "gh: HTTP 304\n",
    });

    const pullJson = (sha: string, labels: string[], mergeable: boolean | null, mergeableState: string, state = "open", merged = false) => ({
      state,
      merged,
      draft: false,
      head: { sha, ref: "tree/acme-app-7" },
      base: { sha: baseSha, ref: "main" },
      labels: labels.map((name) => ({ name })),
      mergeable,
      mergeable_state: mergeableState,
    });

    const checksJson = (runs: readonly Record<string, unknown>[]) => ({
      total_count: runs.length,
      check_runs: runs,
    });
    const statusJson = (statuses: readonly Record<string, unknown>[]) => ({
      state: statuses.length === 0 ? "pending" : "success",
      total_count: statuses.length,
      statuses,
    });

    const first = await prLightProbeRest(
      prRef,
      {},
      {
        now: () => 1_800_000_000_000,
        run: async (argv) => {
          const path = argv.at(-1) ?? "";
          const etagIdx = argv.indexOf("-H");
          calls.push({ path, etag: etagIdx >= 0 ? argv[etagIdx + 1] : null });
          if (path.endsWith("/pulls/12")) {
            return http200('"pr-1"', 390, pullJson(sha1, [GHC_LABEL, "merge-queue: preparing"], true, "clean"));
          }
          if (path.includes("/status")) {
            return http200('"st-1"', 389, statusJson([]));
          }
          return http200(
            '"chk-1"',
            389,
            checksJson([
              { id: 10, name: "test", status: "completed", conclusion: "failure", app: { slug: "github-actions" }, started_at: "2026-12-17T00:00:00Z", completed_at: "2026-12-17T00:01:00Z" },
              { id: 20, name: "test", status: "in_progress", conclusion: null, app: { slug: "github-actions" }, started_at: "2026-12-17T00:02:00Z", completed_at: null },
              { id: 30, name: "evidence/check", status: "completed", conclusion: "failure", app: { slug: "ghc" }, started_at: "2026-12-17T00:01:00Z", completed_at: "2026-12-17T00:01:01Z" },
            ]),
          );
        },
      },
    );
    expect(first.kind).toBe("snapshot");
    if (first.kind !== "snapshot") throw new Error("expected snapshot");
    expect(first.snapshot).toEqual({
      ref: prRef,
      state: "OPEN",
      isDraft: false,
      headSha: sha1,
      headRefName: "tree/acme-app-7",
      baseRefName: "main",
      baseSha,
      labels: [GHC_LABEL, "merge-queue: preparing"],
      mergeable: "MERGEABLE",
      mergeableState: "clean",
      checks: {
        headSha: sha1,
        checks: [
          { name: "test", state: "pending" },
          { name: "evidence/check", state: "failure" },
        ],
        totalCount: 3,
        summary: "pending",
        pendingChecks: ["test"],
        failedChecks: [],
        hasTestCheck: true,
      },
    });
    expect(first.rateLimitState.kind).toBe("low");
    expect(first.etags).toEqual({ pr: '"pr-1"', checks: '"chk-1"', status: '"st-1"', checksHeadSha: sha1 });

    const second = await prLightProbeRest(
      prRef,
      { etags: first.etags, previous: first.snapshot },
      {
        now: () => 1_800_000_020_000,
        run: async (argv) => {
          const path = argv.at(-1) ?? "";
          if (path.endsWith("/pulls/12")) return http304('"pr-1"', 389);
          if (path.includes("/status")) return http304('"st-1"', 389);
          return http304('"chk-1"', 389);
        },
      },
    );
    expect(second.kind).toBe("not_modified");
    expect(second.rateLimit?.remaining).toBe(389);

    const third = await prLightProbeRest(
      prRef,
      { etags: first.etags, previous: first.snapshot },
      {
        now: () => 1_800_000_040_000,
        run: async (argv) => {
          const path = argv.at(-1) ?? "";
          const hasIfNoneMatch = argv.includes("-H");
          if (path.endsWith("/pulls/12")) return http304('"pr-1"', 389);
          if (path.includes("/status")) {
            return hasIfNoneMatch ? http304('"st-1"', 389) : http200('"st-1"', 388, statusJson([]));
          }
          return http200(
            '"chk-2"',
            388,
            checksJson([
              { id: 20, name: "test", status: "completed", conclusion: "success", app: { slug: "github-actions" }, started_at: "2026-12-17T00:02:00Z", completed_at: "2026-12-17T00:03:00Z" },
            ]),
          );
        },
      },
    );
    expect(third.kind).toBe("snapshot");
    if (third.kind !== "snapshot") throw new Error("expected snapshot");
    expect(third.prNotModified).toBe(true);
    expect(third.checksNotModified).toBe(false);
    expect(third.snapshot.checks?.summary).toBe("success");
    expect(third.etags.checks).toBe('"chk-2"');

    const fourthHeaders: (string | null)[] = [];
    const fourth = await prLightProbeRest(
      prRef,
      { etags: third.etags, previous: third.snapshot },
      {
        now: () => 1_800_000_060_000,
        run: async (argv) => {
          const path = argv.at(-1) ?? "";
          const hIdx = argv.indexOf("-H");
          fourthHeaders.push(hIdx >= 0 ? (argv[hIdx + 1] ?? null) : null);
          if (path.endsWith("/pulls/12")) {
            return http200('"pr-2"', 387, pullJson(sha2, [GHC_LABEL], false, "dirty"));
          }
          if (path.includes("/status")) {
            return http200('"st-sha2"', 386, statusJson([]));
          }
          return http200('"chk-sha2"', 386, checksJson([]));
        },
      },
    );
    expect(fourth.kind).toBe("snapshot");
    if (fourth.kind !== "snapshot") throw new Error("expected snapshot");
    expect(fourth.snapshot.headSha).toBe(sha2);
    expect(fourth.snapshot.mergeable).toBe("CONFLICTING");
    expect(fourth.snapshot.mergeableState).toBe("dirty");
    expect(fourthHeaders).toEqual(['If-None-Match: "pr-1"', null, null]);

    const mergedCalls: string[] = [];
    const merged = await prLightProbeRest(
      prRef,
      {},
      {
        now: () => 1_800_000_080_000,
        run: async (argv) => {
          mergedCalls.push(argv.at(-1) ?? "");
          return http200('"pr-merged"', 385, pullJson(sha2, [GHC_LABEL], null, "unknown", "closed", true));
        },
      },
    );
    expect(merged.kind).toBe("snapshot");
    if (merged.kind !== "snapshot") throw new Error("expected snapshot");
    expect(merged.snapshot.state).toBe("MERGED");
    expect(merged.snapshot.checks).toBeNull();
    expect(mergedCalls).toEqual(["/repos/acme/app/pulls/12"]);

    const deduped = parseRestCheckRuns({
      total_count: 2,
      check_runs: [
        { id: 1, name: "ci", status: "completed", conclusion: "failure", app: { slug: "gha" }, started_at: "t1", completed_at: "t2" },
        { id: 2, name: "ci", status: "completed", conclusion: "skipped", app: { slug: "gha" }, started_at: "t3", completed_at: "t4" },
      ],
    });
    expect(deduped).toEqual({ totalCount: 2, checks: [{ name: "ci", state: "success" }] });
    resetRateLimitState();
  });

  test("parseRestCheckRuns preserves same-name jobs across distinct check_suite.id and prLightProbeRest merges StatusContext with independent ETag", async () => {
    const sha = "d".repeat(40);
    const baseSha = "e".repeat(40);
    const crossSuite = parseRestCheckRuns({
      total_count: 3,
      check_runs: [
        { id: 100, name: "test", status: "completed", conclusion: "failure", app: { slug: "github-actions" }, check_suite: { id: 501 }, started_at: "t1", completed_at: "t2" },
        { id: 101, name: "test", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 501 }, started_at: "t3", completed_at: "t4" },
        { id: 102, name: "test", status: "in_progress", conclusion: null, app: { slug: "github-actions" }, check_suite: { id: 502 }, started_at: "t5", completed_at: null },
      ],
    });
    expect(crossSuite).toEqual({
      totalCount: 3,
      checks: [
        { name: "test", state: "success" },
        { name: "test", state: "pending" },
      ],
    });

    const parsedStatus = parseRestCommitStatus({
      total_count: 2,
      statuses: [
        { id: 1, context: "ci/external", state: "pending", created_at: "t1", updated_at: "t1" },
        { id: 2, context: "ci/lint", state: "error", created_at: "t2", updated_at: "t2" },
      ],
    });
    expect(parsedStatus).toEqual({
      totalCount: 2,
      checks: [
        { name: "ci/external", state: "pending" },
        { name: "ci/lint", state: "failure" },
      ],
    });

    const http200 = (etag: string, remaining: number, body: unknown) => ({
      code: 0,
      stdout: [
        "HTTP/2.0 200 OK",
        `Etag: ${etag}`,
        "X-Ratelimit-Limit: 5000",
        `X-Ratelimit-Remaining: ${remaining}`,
        "X-Ratelimit-Reset: 1800003600",
        "X-Ratelimit-Resource: core",
        "",
        JSON.stringify(body),
      ].join("\r\n"),
      stderr: "",
    });
    const http304 = (etag: string, remaining: number) => ({
      code: 1,
      stdout: [
        "HTTP/2.0 304 Not Modified",
        `Etag: ${etag}`,
        "X-Ratelimit-Limit: 5000",
        `X-Ratelimit-Remaining: ${remaining}`,
        "X-Ratelimit-Reset: 1800003600",
        "X-Ratelimit-Resource: core",
        "",
        "",
      ].join("\r\n"),
      stderr: "gh: HTTP 304\n",
    });

    const pullBody = {
      state: "open",
      merged: false,
      draft: false,
      head: { sha, ref: "tree/acme-app-7" },
      base: { sha: baseSha, ref: "main" },
      labels: [{ name: GHC_LABEL }],
      mergeable: true,
      mergeable_state: "clean",
    };
    const runsBody = {
      total_count: 1,
      check_runs: [
        { id: 201, name: "test", status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: 901 }, started_at: "t1", completed_at: "t2" },
      ],
    };

    const p1 = await prLightProbeRest(
      prRef,
      {},
      {
        now: () => 1_800_000_000_000,
        run: async (argv) => {
          const path = argv.at(-1) ?? "";
          if (path.endsWith("/pulls/12")) return http200('"pr-s1"', 4900, pullBody);
          if (path.includes("/check-runs")) return http200('"chk-s1"', 4899, runsBody);
          return http200('"st-s1"', 4898, {
            total_count: 1,
            statuses: [{ id: 11, context: "deploy/preview", state: "pending", updated_at: "t1" }],
          });
        },
      },
    );
    expect(p1.kind).toBe("snapshot");
    if (p1.kind !== "snapshot") throw new Error("expected snapshot");
    expect(p1.snapshot.checks).toEqual({
      headSha: sha,
      checks: [
        { name: "test", state: "success" },
        { name: "deploy/preview", state: "pending" },
      ],
      totalCount: 2,
      summary: "pending",
      pendingChecks: ["deploy/preview"],
      failedChecks: [],
      hasTestCheck: true,
    });
    expect(p1.etags).toEqual({ pr: '"pr-s1"', checks: '"chk-s1"', status: '"st-s1"', checksHeadSha: sha });

    const seenP2: { path: string; etag: string | null }[] = [];
    const p2 = await prLightProbeRest(
      prRef,
      { etags: p1.etags, previous: p1.snapshot },
      {
        now: () => 1_800_000_010_000,
        run: async (argv) => {
          const path = argv.at(-1) ?? "";
          const hIdx = argv.indexOf("-H");
          seenP2.push({ path, etag: hIdx >= 0 ? (argv[hIdx + 1] ?? null) : null });
          if (path.endsWith("/pulls/12")) return http304('"pr-s1"', 4898);
          if (path.includes("/check-runs")) return http304('"chk-s1"', 4898);
          return http304('"st-s1"', 4898);
        },
      },
    );
    expect(p2.kind).toBe("not_modified");
    expect(seenP2.map((x) => x.etag)).toEqual([
      'If-None-Match: "pr-s1"',
      'If-None-Match: "chk-s1"',
      'If-None-Match: "st-s1"',
    ]);

    const p3 = await prLightProbeRest(
      prRef,
      { etags: p1.etags, previous: p1.snapshot },
      {
        now: () => 1_800_000_020_000,
        run: async (argv) => {
          const path = argv.at(-1) ?? "";
          const hasIfNoneMatch = argv.includes("-H");
          if (path.endsWith("/pulls/12")) return http304('"pr-s1"', 4898);
          if (path.includes("/check-runs")) {
            return hasIfNoneMatch ? http304('"chk-s1"', 4898) : http200('"chk-s1"', 4897, runsBody);
          }
          return http200('"st-s2"', 4897, {
            total_count: 1,
            statuses: [{ id: 12, context: "deploy/preview", state: "failure", updated_at: "t2" }],
          });
        },
      },
    );
    expect(p3.kind).toBe("snapshot");
    if (p3.kind !== "snapshot") throw new Error("expected snapshot");
    expect(p3.prNotModified).toBe(true);
    expect(p3.checksNotModified).toBe(false);
    expect(p3.snapshot.checks).toEqual({
      headSha: sha,
      checks: [
        { name: "test", state: "success" },
        { name: "deploy/preview", state: "failure" },
      ],
      totalCount: 2,
      summary: "failure",
      pendingChecks: [],
      failedChecks: ["deploy/preview"],
      hasTestCheck: true,
    });
    expect(p3.etags.status).toBe('"st-s2"');
    resetRateLimitState();
  });
});
