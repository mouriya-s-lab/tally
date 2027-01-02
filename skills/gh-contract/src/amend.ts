import { type Comment, getIssue, type IssueData, postComment } from "./github.ts";
import { issueManaged } from "./managed.ts";
import { isBugText } from "./issue.ts";
import { formatDiagnostic, lintDraftText } from "./lint.ts";
import { type CommandStatus, writeJson } from "./output.ts";
import { ghJson } from "./proc.ts";
import { type Ref, refKey, repoKey } from "./ref.ts";

export type AmendDeps = {
  readonly getIssue: (ref: Ref) => Promise<IssueData>;
  readonly updateIssueBody: (ref: Ref, body: string) => Promise<void>;
  readonly postComment: (ref: Ref, body: string) => Promise<string>;
};

export type AmendOutcome =
  | { readonly kind: "refused"; readonly reasons: readonly string[]; readonly nextSteps: readonly string[] }
  | { readonly kind: "noop"; readonly body: string; readonly summary: string }
  | {
      readonly kind: "amended";
      readonly body: string;
      readonly diff: string;
      readonly commentUrl: string | null;
      readonly summary: string;
    };

const LIVE_AMEND: AmendDeps = {
  getIssue,
  updateIssueBody: async (ref, body) => {
    await ghJson(["api", "-X", "PATCH", `repos/${repoKey(ref.repo)}/issues/${ref.number}`, "--input", "-"], JSON.stringify({ body }));
  },
  postComment,
};

type Op = { readonly kind: " " | "-" | "+"; readonly text: string };

function diffOps(a: readonly string[], b: readonly string[]): Op[] {
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  const cell = (i: number, j: number): number => dp[i]?.[j] ?? 0;
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? cell(i + 1, j + 1) + 1 : Math.max(cell(i + 1, j), cell(i, j + 1));
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ kind: " ", text: a[i] as string });
      i += 1;
      j += 1;
    } else if (cell(i + 1, j) >= cell(i, j + 1)) {
      ops.push({ kind: "-", text: a[i] as string });
      i += 1;
    } else {
      ops.push({ kind: "+", text: b[j] as string });
      j += 1;
    }
  }
  while (i < a.length) {
    ops.push({ kind: "-", text: a[i] as string });
    i += 1;
  }
  while (j < b.length) {
    ops.push({ kind: "+", text: b[j] as string });
    j += 1;
  }
  return ops;
}

type DiffItem = { readonly kind: " " | "-" | "+"; readonly text: string; readonly oldNo: number; readonly newNo: number };

function unifiedDiff(oldText: string, newText: string): string {
  const ops = diffOps(oldText === "" ? [] : oldText.split("\n"), newText === "" ? [] : newText.split("\n"));
  let oldNo = 1;
  let newNo = 1;
  const items: DiffItem[] = ops.map((op) => {
    const item = { kind: op.kind, text: op.text, oldNo, newNo };
    if (op.kind !== "+") oldNo += 1;
    if (op.kind !== "-") newNo += 1;
    return item;
  });
  const changes = items.flatMap((item, i) => (item.kind === " " ? [] : [i]));
  if (changes.length === 0) return "";
  const ranges: { start: number; end: number }[] = [];
  for (const change of changes) {
    const start = Math.max(0, change - 3);
    const end = Math.min(items.length - 1, change + 3);
    const last = ranges.at(-1);
    if (last !== undefined && start <= last.end + 1) last.end = Math.max(last.end, end);
    else ranges.push({ start, end });
  }
  const out = ["--- a/issue.md", "+++ b/issue.md"];
  for (const range of ranges) {
    const slice = items.slice(range.start, range.end + 1);
    const oldLines = slice.filter((item) => item.kind !== "+");
    const newLines = slice.filter((item) => item.kind !== "-");
    const oldStart = oldLines[0]?.oldNo ?? slice[0]?.oldNo ?? 1;
    const newStart = newLines[0]?.newNo ?? slice[0]?.newNo ?? 1;
    out.push(`@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@`);
    for (const item of slice) out.push(`${item.kind}${item.text}`);
  }
  return out.join("\n");
}

function maxBacktickRun(text: string): number {
  let max = 0;
  for (const match of text.matchAll(/`+/g)) max = Math.max(max, (match[0] as string).length);
  return max;
}

function amendedDiff(comment: Comment, marker: string): string | null {
  const lines = comment.body.split(/\r?\n/);
  if ((lines[0] ?? "").trim() !== marker) return null;
  const start = lines.findIndex((line) => /^(`{3,})diff\s*$/.test(line));
  if (start === -1) return null;
  const fence = /^(`{3,})diff\s*$/.exec(lines[start] as string)?.[1] ?? "";
  const end = lines.findIndex((line, i) => i > start && line === fence);
  if (end === -1) return null;
  return lines.slice(start + 1, end).join("\n");
}

function renderAmendmentComment(marker: string, bugKey: string, diff: string): string {
  const fence = "`".repeat(Math.max(3, maxBacktickRun(diff) + 1));
  return [
    marker,
    "",
    `因 bug issue ${bugKey} 已完成修复，下面是对本 issue 正文的同步修订：`,
    "",
    `${fence}diff`,
    diff,
    fence,
  ].join("\n");
}

const refused = (reasons: readonly string[], nextSteps: readonly string[]): AmendOutcome => ({ kind: "refused", reasons, nextSteps });

export async function amendIssue(affected: Ref, bug: Ref, newBody: string, deps: AmendDeps = LIVE_AMEND): Promise<AmendOutcome> {
  const affectedIssue = await deps.getIssue(affected);
  const bugIssue = await deps.getIssue(bug);
  const affectedKey = refKey(affectedIssue.ref);
  const bugKey = refKey(bugIssue.ref);
  const reasons: string[] = [];
  if (!isBugText(bugIssue.body)) {
    reasons.push(`${bugKey} 未使用 bug 模板（头部缺少「类型：bug」）：--because 只能指向 bug issue`);
  }
  if (bugIssue.state !== "CLOSED") {
    reasons.push(`${bugKey} 还是 ${bugIssue.state}：bug issue 合入后须已 CLOSED（completed）`);
  } else if (bugIssue.stateReason !== null && bugIssue.stateReason.toUpperCase() !== "COMPLETED") {
    reasons.push(`${bugKey} 关闭原因不是 completed（当前 ${bugIssue.stateReason}）：只有按 completed 关闭的 bug issue 才能作为修订依据`);
  }
  if (affectedIssue.state !== "OPEN") reasons.push(`${affectedKey} 状态是 ${affectedIssue.state}：只能修订 OPEN 的 issue`);
  if (!(await issueManaged(affectedIssue, deps.getIssue))) reasons.push(`${affectedKey} 的树顶缺少 ghc 标签：只能修订受管 issue`);
  if (reasons.length > 0) {
    return refused(reasons, ["确认 --because 指向已按 completed 关闭的 bug issue，且受影响的受管 issue 仍为 OPEN"]);
  }
  const marker = `<!-- tally:amended because=${bugKey} -->`;
  if (newBody === affectedIssue.body) {
    if (affectedIssue.comments.some((comment) => amendedDiff(comment, marker) !== null)) {
      return {
        kind: "noop",
        body: newBody,
        summary: `${affectedKey} 正文已是目标正文，且已有 ${bugKey} 的修订记录，未重复写入或发布`,
      };
    }
    return refused([`新正文与 ${affectedKey} 当前正文相同：没有需要替换的内容`], ["修改 --body-file 的内容后重试"]);
  }
  const errors = lintDraftText(newBody, affectedIssue.ref.repo, affectedIssue.parent !== null).filter((d) => d.severity === "error");
  if (errors.length > 0) {
    return refused(
      errors.map(formatDiagnostic),
      [`按上述错误修正新正文（与 ghc lint --file 相同的检查），再重试 ghc amend ${affectedKey} --because ${bugKey} --body-file <文件>`],
    );
  }
  const diff = unifiedDiff(affectedIssue.body, newBody);
  const latest = await deps.getIssue(affected);
  if (latest.body !== affectedIssue.body) {
    return refused([`${affectedKey} 正文在读取后已变化：停止写入，请重新读取后再修订`], [`重新运行 ghc amend ${affectedKey} --because ${bugKey} --body-file <文件>`]);
  }
  const commentExists = affectedIssue.comments.some((comment) => amendedDiff(comment, marker) === diff);
  await deps.updateIssueBody(affectedIssue.ref, newBody);
  const commentUrl = commentExists ? null : await deps.postComment(affectedIssue.ref, renderAmendmentComment(marker, bugKey, diff));
  const summary = commentExists
    ? `已修订 ${affectedKey} 的正文；相同修订 comment 已存在，未重复发布`
    : `已修订 ${affectedKey} 的正文并发布修订 comment（因 ${bugKey}）：${commentUrl ?? ""}`;
  return { kind: "amended", body: newBody, diff, commentUrl, summary };
}

export async function amendCommand(
  affected: Ref,
  bug: Ref,
  body: string,
  json: boolean,
  deps: AmendDeps = LIVE_AMEND,
): Promise<number> {
  const outcome = await amendIssue(affected, bug, body, deps);
  const affectedKey = refKey(affected);
  if (outcome.kind === "refused") {
    if (json) {
      writeJson({
        ok: false,
        command: "amend",
        status: "fail",
        target: { kind: "issue", ref: affectedKey },
        summary: `未修订 ${affectedKey}`,
        reasons: outcome.reasons,
        warnings: [],
        nextSteps: outcome.nextSteps,
      });
    } else {
      for (const reason of outcome.reasons) process.stdout.write(`${reason}\n`);
      process.stdout.write(`未修订 ${affectedKey}\n`);
      for (const step of outcome.nextSteps) process.stdout.write(`下一步：${step}\n`);
    }
    return 1;
  }
  const status: CommandStatus = outcome.kind === "noop" ? "noop" : "pass";
  if (json) {
    writeJson({
      ok: true,
      command: "amend",
      status,
      target: { kind: "issue", ref: affectedKey },
      summary: outcome.summary,
      reasons: [],
      warnings: [],
      nextSteps: [],
      data:
        outcome.kind === "noop"
          ? { body: outcome.body }
          : { body: outcome.body, diff: outcome.diff, commentUrl: outcome.commentUrl, commentPosted: outcome.commentUrl !== null },
    });
  } else {
    process.stdout.write(`${outcome.summary}\n`);
  }
  return 0;
}
