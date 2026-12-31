import { describe, expect, test } from "bun:test";
import { amendCommand, amendIssue, type AmendDeps } from "./amend.ts";
import { type Comment, type IssueData } from "./github.ts";
import { type Ref } from "./ref.ts";

const repo = { owner: "acme", name: "app" };
const affectedRef: Ref = { repo, number: 7 };
const bugRef: Ref = { repo, number: 900 };
const SESSION = "Session：omp 01a2426c-b9b9-732e-a936-0f577e60011f";

const bodyText = (outcome: string, bug: boolean): string =>
  [
    ...(bug ? ["类型：bug"] : []),
    "场景：工具行为",
    SESSION,
    "",
    "## 原始意图",
    "x",
    "",
    "## 现场",
    "### 观察 1",
    "- 入口：运行 `app run`",
    "- 看到：",
    "  ```text",
    "  error: field missing",
    "  ```",
    "- 本该：输出包含该字段",
    "",
    "## 目标",
    "x",
    "",
    "## 上下文",
    "- **Repo**: acme/app",
    "- **Anchors**: `src/run.ts`",
    "",
    "## 原因",
    "x",
    "",
    "## 预期结果",
    outcome,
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

const issue = (ref: Ref, body: string, over: Partial<IssueData> = {}): IssueData => ({
  ref,
  nodeId: `I_${ref.number}`,
  title: `Issue ${ref.number}`,
  state: "OPEN",
  stateReason: null,
  body,
  createdAt: "2026-11-01T00:00:00Z",
  bodyRev: "2026-11-01T00:00:00Z",
  url: `https://github.com/${ref.repo.owner}/${ref.repo.name}/issues/${ref.number}`,
  parent: null,
  subIssues: [],
  comments: [],
  labels: ["ghc"],
  ...over,
});

const comment = (id: number, body: string): Comment => ({
  id,
  author: "agent",
  body,
  createdAt: "2026-11-03T00:00:00Z",
  url: `https://github.com/acme/app/issues/7#issuecomment-${id}`,
});

const captureStdout = async <T>(fn: () => Promise<T>): Promise<{ readonly result: T; readonly stdout: string }> => {
  const chunks: string[] = [];
  const orig = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => {
    chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    const result = await fn();
    return { result, stdout: chunks.join("") };
  } finally {
    process.stdout.write = orig;
  }
};

describe("ghc amend", () => {
  test("amend succeeds with a unified diff comment whose fence is longer than any backtick run in the diff", async () => {
    const oldBody = bodyText("- 结果 1 [新]：输出 old", false);
    const newBody = bodyText("- 结果 1 [新]：输出包含 ```code``` 的新结果", false);
    const bugIssue = issue(bugRef, bodyText("- 结果 1 [新]：修复 old", true), { state: "CLOSED", stateReason: "COMPLETED" });
    const affected = issue(affectedRef, oldBody);
    const updated: string[] = [];
    const posted: string[] = [];
    const deps: AmendDeps = {
      getIssue: async (ref) => (ref.number === bugRef.number ? bugIssue : affected),
      updateIssueBody: async (_ref, body) => {
        updated.push(body);
      },
      postComment: async (_ref, body) => {
        posted.push(body);
        return "https://github.com/acme/app/issues/7#issuecomment-1";
      },
    };

    const { result, stdout } = await captureStdout(() => amendCommand(affectedRef, bugRef, newBody, true, deps));
    expect(result).toBe(0);
    expect(updated).toEqual([newBody]);
    expect(posted).toHaveLength(1);
    const text = posted[0] as string;
    expect(text.split("\n")[0]).toBe("<!-- tally:amended because=acme/app#900 -->");
    expect(text).toContain("acme/app#900");
    expect(text).toContain("````diff");
    expect(text).not.toContain("\n```diff\n");
    expect(text).toContain("-- 结果 1 [新]：输出 old");
    expect(text).toContain("+- 结果 1 [新]：输出包含 ```code``` 的新结果");
    const envelope = JSON.parse(stdout) as { ok: boolean; command: string; status: string; data: { commentUrl: string | null } };
    expect(envelope).toMatchObject({
      ok: true,
      command: "amend",
      status: "pass",
      data: { commentUrl: "https://github.com/acme/app/issues/7#issuecomment-1" },
    });
  });

  test("amend is refused while the bug issue is still open", async () => {
    const oldBody = bodyText("- 结果 1 [新]：输出 old", false);
    const newBody = bodyText("- 结果 1 [新]：输出 new", false);
    const bugIssue = issue(bugRef, bodyText("- 结果 1 [新]：修复 old", true), { state: "OPEN", stateReason: null });
    const affected = issue(affectedRef, oldBody);
    let wrote = false;
    const deps: AmendDeps = {
      getIssue: async (ref) => (ref.number === bugRef.number ? bugIssue : affected),
      updateIssueBody: async () => {
        wrote = true;
      },
      postComment: async () => {
        wrote = true;
        return "u";
      },
    };

    const { result, stdout } = await captureStdout(() => amendCommand(affectedRef, bugRef, newBody, true, deps));
    expect(result).toBe(1);
    expect(wrote).toBe(false);
    const envelope = JSON.parse(stdout) as { ok: boolean; status: string; reasons: string[] };
    expect(envelope.ok).toBe(false);
    expect(envelope.status).toBe("fail");
    expect(envelope.reasons.some((reason) => reason.includes("OPEN") && reason.includes("CLOSED"))).toBe(true);
  });

  test("repeated amend with the same body and marker comment posts nothing", async () => {
    const oldBody = bodyText("- 结果 1 [新]：输出 old", false);
    const newBody = bodyText("- 结果 1 [新]：输出 new", false);
    const bugIssue = issue(bugRef, bodyText("- 结果 1 [新]：修复 old", true), { state: "CLOSED", stateReason: "COMPLETED" });
    let currentBody = oldBody;
    const comments: Comment[] = [];
    const posted: string[] = [];
    const deps: AmendDeps = {
      getIssue: async (ref) =>
        ref.number === bugRef.number
          ? bugIssue
          : issue(affectedRef, currentBody, { comments: [...comments] }),
      updateIssueBody: async (_ref, body) => {
        currentBody = body;
      },
      postComment: async (_ref, body) => {
        posted.push(body);
        comments.push(comment(comments.length + 1, body));
        return "https://github.com/acme/app/issues/7#issuecomment-1";
      },
    };

    expect((await amendIssue(affectedRef, bugRef, newBody, deps)).kind).toBe("amended");
    expect(posted).toHaveLength(1);
    expect((await amendIssue(affectedRef, bugRef, newBody, deps)).kind).toBe("noop");
    expect(posted).toHaveLength(1);

    const existingText = posted[0] as string;
    currentBody = oldBody;
    comments.splice(0, comments.length, comment(1, existingText));
    const outcome = await amendIssue(affectedRef, bugRef, newBody, deps);
    expect(outcome.kind).toBe("amended");
    expect(outcome.kind === "amended" ? outcome.commentUrl : null).toBeNull();
    expect(posted).toHaveLength(1);
  });

  test("amend stops without writing when the affected body changed between read and write", async () => {
    const oldBody = bodyText("- 结果 1 [新]：输出 old", false);
    const concurrentBody = bodyText("- 结果 1 [新]：输出 concurrent", false);
    const newBody = bodyText("- 结果 1 [新]：输出 new", false);
    const bugIssue = issue(bugRef, bodyText("- 结果 1 [新]：修复 old", true), { state: "CLOSED", stateReason: "COMPLETED" });
    let reads = 0;
    let wrote = false;
    const deps: AmendDeps = {
      getIssue: async (ref) => {
        if (ref.number === bugRef.number) return bugIssue;
        reads += 1;
        return issue(affectedRef, reads === 1 ? oldBody : concurrentBody);
      },
      updateIssueBody: async () => {
        wrote = true;
      },
      postComment: async () => {
        wrote = true;
        return "u";
      },
    };

    const outcome = await amendIssue(affectedRef, bugRef, newBody, deps);
    expect(outcome.kind).toBe("refused");
    expect(wrote).toBe(false);
  });
});
