import { transitMerge } from "./evidence/publish.ts";
import { parsePack } from "./evidence/render.ts";
import { getIssue, type IssueData, type MergedPr, repoDefaultBranch } from "./github.ts";
import { codeRepo, parseIssue } from "./issue.ts";
import { EnvError, runOk } from "./proc.ts";
import { type Ref, type Repo, refKey, repoKey, sameRepo, treeBranch } from "./ref.ts";

export type TreePrLine = { readonly issue: Ref; readonly note: string | null };

export type OpenedTreePr = { readonly repo: Repo; readonly pr: Ref; readonly url: string };

export function renderTreePrBody(root: { readonly ref: Ref; readonly title: string }, lines: readonly TreePrLine[]): string {
  const transit = treeBranch(root.ref);
  return [
    `Tree ${refKey(root.ref)}`,
    "",
    "## 摘要",
    "",
    `${root.title}：把中转分支 ${transit} 合入默认分支。`,
    "",
    "## 关闭",
    "",
    ...lines.map((l) => `Closes ${refKey(l.issue)}${l.note === null ? "" : `（${l.note}）`}`),
    "",
  ].join("\n");
}

function latestPackUrl(issue: IssueData): string | null {
  return (
    issue.comments
      .flatMap((c) => (parsePack(c.body) === null ? [] : [c.url]))
      .at(-1) ?? null
  );
}

export async function treePrLines(
  root: IssueData,
  repo: Repo,
  subs: readonly IssueData[],
  mergedOf: (sub: IssueData) => Promise<MergedPr | null>,
): Promise<TreePrLine[]> {
  const lines: TreePrLine[] = [];
  for (const sub of subs) {
    if (!sameRepo(sub.ref.repo, repo)) continue;
    if (parseIssue(sub.body, { repo: sub.ref.repo, hasParent: true }).value?.kind === "integration") {
      const pack = latestPackUrl(sub);
      lines.push({ issue: sub.ref, note: pack === null ? null : `证据包 ${pack}` });
      continue;
    }
    const merged = await mergedOf(sub);
    lines.push({ issue: sub.ref, note: merged === null ? null : refKey(merged.ref) });
  }
  if (sameRepo(codeRepo(root.body, root.ref.repo), repo)) lines.push({ issue: root.ref, note: null });
  return lines;
}

export async function openTreePrs(rootRef: Ref, repos: readonly Repo[]): Promise<readonly OpenedTreePr[]> {
  const root = await getIssue(rootRef);
  const transit = treeBranch(root.ref);
  const subs = await Promise.all(root.subIssues.filter((s) => s.state === "OPEN").map((s) => getIssue(s.ref)));
  const cache = new Map<string, MergedPr[]>();
  const opened: OpenedTreePr[] = [];
  for (const repo of repos) {
    const body = renderTreePrBody(root, await treePrLines(root, repo, subs, (sub) => transitMerge(sub, cache)));
    const base = await repoDefaultBranch(repo);
    const out = await runOk(
      ["gh", "pr", "create", "--repo", repoKey(repo), "--head", transit, "--base", base, "--title", `Tree ${refKey(root.ref)}: ${root.title}`, "--body-file", "-"],
      { stdin: body },
    );
    const url = out.trim().split("\n").at(-1) ?? "";
    const number = Number(/\/pull\/(\d+)$/.exec(url)?.[1]);
    if (!Number.isInteger(number)) throw new EnvError(`gh pr create for ${repoKey(repo)} printed no PR URL: ${out.trim()}`);
    opened.push({ repo, pr: { repo, number }, url });
  }
  return opened;
}
