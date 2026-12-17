import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  attachSubIssueOnGitHub,
  BUG_LABEL,
  createManagedIssueOnGitHub,
  createOrUpdatePrOnGitHub,
  GHC_LABEL,
  getIssue,
  getPr,
  hasBugLabel,
  issueState,
  KEEPALIVE_MARKER,
  postQueueKeepalive,
  prBehindBy,
  prLabelsRest,
  prMergeableRest,
  prQueueWatchRest,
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

    const posted: { ref: typeof prRef; body: string }[] = [];
    await postQueueKeepalive(prRef, {
      postComment: async (r, body) => {
        posted.push({ ref: r, body });
        return "https://github.com/acme/app/pull/12#issuecomment-1";
      },
    });
    expect(posted).toEqual([{ ref: prRef, body: KEEPALIVE_MARKER }]);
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
      writeFileSync(
        standaloneFile,
        [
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
        ].join("\n"),
      );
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
});
