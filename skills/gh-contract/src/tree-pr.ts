import { transitMerge } from "./evidence/publish.ts";
import { parsePack } from "./evidence/render.ts";
import {
  addLabel,
  addLabels,
  ensureLabel,
  GHC_LABEL,
  getIssue,
  hasGhcLabel,
  type IssueData,
  MERGE_QUEUE_LABELS,
  type MergedPr,
  repoDefaultBranch,
  repoHasLabelMergeQueue,
} from "./github.ts";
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

export type OpenTreePrDeps = {
  readonly getIssue: (ref: Ref) => Promise<IssueData>;
  readonly repoDefaultBranch: (repo: Repo) => Promise<string>;
  readonly transitMerge: (sub: IssueData, cache: Map<string, MergedPr[]>) => Promise<MergedPr | null>;
  readonly createPr: (args: {
    readonly repo: Repo;
    readonly head: string;
    readonly base: string;
    readonly title: string;
    readonly body: string;
  }) => Promise<string>;
  readonly ensureLabel: (repo: Repo, name: string, color?: string, description?: string) => Promise<void>;
  readonly addLabel: (ref: Ref, label: string) => Promise<void>;
  readonly addLabels?: (ref: Ref, labels: readonly string[]) => Promise<void>;
  readonly repoHasLabelMergeQueue?: (repo: Repo) => Promise<boolean>;
};

const LIVE_OPEN_TREE_PR: OpenTreePrDeps = {
  getIssue,
  repoDefaultBranch,
  transitMerge,
  createPr: async ({ repo, head, base, title, body }) =>
    runOk(
      ["gh", "pr", "create", "--repo", repoKey(repo), "--head", head, "--base", base, "--title", title, "--body-file", "-"],
      { stdin: body },
    ),
  ensureLabel,
  addLabel,
  addLabels,
  repoHasLabelMergeQueue,
};

export async function openTreePrs(
  rootRef: Ref,
  repos: readonly Repo[],
  deps: OpenTreePrDeps = LIVE_OPEN_TREE_PR,
): Promise<readonly OpenedTreePr[]> {
  const root = await deps.getIssue(rootRef);
  const transit = treeBranch(root.ref);
  const subs = await Promise.all(root.subIssues.filter((s) => s.state === "OPEN").map((s) => deps.getIssue(s.ref)));
  const cache = new Map<string, MergedPr[]>();
  const opened: OpenedTreePr[] = [];
  const managed = hasGhcLabel(root.labels);
  for (const repo of repos) {
    const body = renderTreePrBody(root, await treePrLines(root, repo, subs, (sub) => deps.transitMerge(sub, cache)));
    const base = await deps.repoDefaultBranch(repo);
    const out = await deps.createPr({
      repo,
      head: transit,
      base,
      title: `Tree ${refKey(root.ref)}: ${root.title}`,
      body,
    });
    const url = out.trim().split("\n").at(-1) ?? "";
    const number = Number(/\/pull\/(\d+)$/.exec(url)?.[1]);
    if (!Number.isInteger(number)) throw new EnvError(`gh pr create for ${repoKey(repo)} printed no PR URL: ${out.trim()}`);
    const pr: Ref = { repo, number };
    if (managed) {
      await deps.ensureLabel(repo, GHC_LABEL);
      const hasLabelQueue = deps.repoHasLabelMergeQueue !== undefined ? await deps.repoHasLabelMergeQueue(repo) : false;
      if (hasLabelQueue) {
        await deps.ensureLabel(
          repo,
          MERGE_QUEUE_LABELS.preparing,
          "fbca04",
          "Transaction open: holding merge queue slot during CI fix and acceptance",
        );
        const labels = [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.ready];
        if (deps.addLabels !== undefined) await deps.addLabels(pr, labels);
        else {
          for (const label of labels) await deps.addLabel(pr, label);
        }
      } else if (deps.addLabels !== undefined) {
        await deps.addLabels(pr, [GHC_LABEL]);
      } else {
        await deps.addLabel(pr, GHC_LABEL);
      }
    }
    opened.push({ repo, pr, url });
  }
  return opened;
}
