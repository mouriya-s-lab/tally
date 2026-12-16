import { transitMerge } from "./evidence/publish.ts";
import { parsePack } from "./evidence/render.ts";
import {
  addLabel,
  addLabels,
  ensureLabel,
  GHC_LABEL,
  getIssue,
  getPr,
  hasGhcLabel,
  type IssueData,
  MERGE_QUEUE_LABELS,
  type MergedPr,
  type PrData,
  repoDefaultBranch,
  repoHasLabelMergeQueue,
} from "./github.ts";
import { codeRepo, parseIssue } from "./issue.ts";
import { EnvError, runOk } from "./proc.ts";
import { parseRef, type Ref, type Repo, refKey, repoKey, sameRef, sameRepo, treeBranch } from "./ref.ts";

export type TreePrLine = { readonly issue: Ref; readonly note: string | null };

export type OpenedTreePr = { readonly repo: Repo; readonly pr: Ref; readonly url: string };

export type SyncedTreePrCloses = { readonly pr: Ref; readonly added: readonly Ref[] };

function formatTreePrCloseLine(line: TreePrLine): string {
  return `Closes ${refKey(line.issue)}${line.note === null ? "" : `（${line.note}）`}`;
}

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
    ...lines.map(formatTreePrCloseLine),
    "",
  ].join("\n");
}

function bodyClosesRefs(body: string, repo: Repo): readonly Ref[] {
  const refs: Ref[] = [];
  let inFence = false;
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^(?:[-*]\s+)?(?:Closes|Fixes|Resolves)\s+([^\s（(,，;；。]+)/i.exec(trimmed);
    if (m?.[1] === undefined) continue;
    const parsed = parseRef(m[1], repo);
    if (parsed !== null && !refs.some((r) => sameRef(r, parsed))) refs.push(parsed);
  }
  return refs;
}

export function expectedTreePrCloses(root: IssueData, repo: Repo): readonly Ref[] {
  const expected: Ref[] = [];
  for (const sub of root.subIssues) {
    if (sub.state === "OPEN" && sameRepo(sub.ref.repo, repo)) expected.push(sub.ref);
  }
  if (sameRepo(codeRepo(root.body, root.ref.repo), repo)) expected.push(root.ref);
  return expected;
}

export function missingTreePrCloses(pr: PrData, root: IssueData): readonly Ref[] {
  if (pr.state !== "OPEN") return [];
  const expected = expectedTreePrCloses(root, pr.ref.repo);
  const inBody = bodyClosesRefs(pr.body, pr.ref.repo);
  return expected.filter(
    (r) => !pr.closingIssues.some((c) => sameRef(c, r)) && !inBody.some((b) => sameRef(b, r)),
  );
}

export function appendTreePrCloses(body: string, lines: readonly TreePrLine[]): string {
  if (lines.length === 0) return body;
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const formatted = lines.map(formatTreePrCloseLine);
  const rawLines = body.split(/\r?\n/);
  let inFence = false;
  let headingIdx = -1;
  let sectionEnd = rawLines.length;
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i]!.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (headingIdx === -1) {
      if (/^##\s+关闭\s*$/.test(trimmed)) headingIdx = i;
    } else if (/^##\s+/.test(trimmed)) {
      sectionEnd = i;
      break;
    }
  }
  if (headingIdx === -1) {
    const base = body.replace(/(?:\r?\n)+$/, "");
    const prefix = base === "" ? "" : `${base}${eol}${eol}`;
    return `${prefix}## 关闭${eol}${eol}${formatted.join(eol)}${eol}`;
  }
  let lastNonEmpty = -1;
  for (let i = sectionEnd - 1; i > headingIdx; i -= 1) {
    if (rawLines[i]!.trim() !== "") {
      lastNonEmpty = i;
      break;
    }
  }
  const updated = [...rawLines];
  if (lastNonEmpty >= 0) {
    updated.splice(lastNonEmpty + 1, 0, ...formatted);
  } else {
    const insert = headingIdx + 1 < sectionEnd && updated[headingIdx + 1]!.trim() === "" ? formatted : ["", ...formatted];
    const at = headingIdx + 1 < sectionEnd && updated[headingIdx + 1]!.trim() === "" ? headingIdx + 2 : headingIdx + 1;
    updated.splice(at, 0, ...insert);
  }
  return updated.join(eol);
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

export type SyncTreePrClosesDeps = {
  readonly getIssue: (ref: Ref) => Promise<IssueData>;
  readonly getPr: (ref: Ref) => Promise<PrData>;
  readonly transitMerge: (sub: IssueData, cache: Map<string, MergedPr[]>) => Promise<MergedPr | null>;
  readonly editPrBody: (ref: Ref, body: string) => Promise<void>;
};

const LIVE_SYNC_TREE_PR_CLOSES: SyncTreePrClosesDeps = {
  getIssue,
  getPr,
  transitMerge,
  editPrBody: async (ref, body) => {
    await runOk(["gh", "pr", "edit", String(ref.number), "--repo", repoKey(ref.repo), "--body-file", "-"], {
      stdin: body,
    });
  },
};

export async function syncTreePrCloses(
  rootRef: Ref,
  prs: readonly Ref[],
  deps: SyncTreePrClosesDeps = LIVE_SYNC_TREE_PR_CLOSES,
): Promise<readonly SyncedTreePrCloses[]> {
  if (prs.length === 0) return [];
  const root = await deps.getIssue(rootRef);
  const loadedPrs = await Promise.all(prs.map((r) => deps.getPr(r)));
  const needSync = loadedPrs
    .filter((pr) => pr.state === "OPEN")
    .map((pr) => ({ pr, missing: missingTreePrCloses(pr, root) }))
    .filter((x) => x.missing.length > 0);
  if (needSync.length === 0) return [];

  const subMap = new Map<string, IssueData>();
  for (const { missing } of needSync) {
    for (const r of missing) {
      if (sameRef(r, root.ref)) continue;
      const key = refKey(r);
      if (!subMap.has(key)) subMap.set(key, await deps.getIssue(r));
    }
  }
  const cache = new Map<string, MergedPr[]>();
  const synced: SyncedTreePrCloses[] = [];
  for (const { pr, missing } of needSync) {
    const lines: TreePrLine[] = [];
    for (const r of missing) {
      if (sameRef(r, root.ref)) {
        lines.push({ issue: root.ref, note: null });
        continue;
      }
      const sub = subMap.get(refKey(r));
      if (sub === undefined) {
        lines.push({ issue: r, note: null });
        continue;
      }
      if (parseIssue(sub.body, { repo: sub.ref.repo, hasParent: true }).value?.kind === "integration") {
        const pack = latestPackUrl(sub);
        lines.push({ issue: sub.ref, note: pack === null ? null : `证据包 ${pack}` });
        continue;
      }
      const merged = await deps.transitMerge(sub, cache);
      lines.push({ issue: sub.ref, note: merged === null ? null : refKey(merged.ref) });
    }
    const updatedBody = appendTreePrCloses(pr.body, lines);
    if (updatedBody !== pr.body) {
      await deps.editPrBody(pr.ref, updatedBody);
      synced.push({ pr: pr.ref, added: missing });
    }
  }
  return synced;
}
