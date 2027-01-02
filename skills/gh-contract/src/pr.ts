// PR contract: identity (closes exactly its issue), body template by issue kind, and the no-code checks.

import { fileAt, type IssueData, type PrData } from "./github.ts";
import { codeRepo, type IssueBody, isRootText } from "./issue.ts";
import { bullets, findSection, headingSlugs, type Line, links, nonEmpty, parseDoc } from "./markdown.ts";
import { type Diagnostic, err, warn } from "./model.ts";
import { parseRef, type Ref, refKey, repoKey, sameRef, sameRepo, treeBranch } from "./ref.ts";

const at = (line: number): string => `pr-body:${line}`;

/** What the PR body's first line declares: the one issue it delivers, or the transit root whose transit branch it merges into the default branch. */
export type PrTarget = { readonly kind: "issue"; readonly issue: Ref } | { readonly kind: "tree"; readonly root: Ref };

export function firstLine(body: string, pr: Ref): PrTarget | null {
  const first = body.split(/\r?\n/).find((l) => l.trim() !== "");
  if (first === undefined) return null;
  const closes = /^(?:Closes|Fixes|Resolves)\s+(\S+)\s*$/i.exec(first.trim());
  if (closes !== null) {
    const issue = parseRef(closes[1] as string, pr.repo);
    return issue === null ? null : { kind: "issue", issue };
  }
  const tree = /^Tree\s+(\S+)\s*$/.exec(first.trim());
  if (tree !== null) {
    const root = parseRef(tree[1] as string, pr.repo);
    return root === null ? null : { kind: "tree", root };
  }
  return null;
}

/** The PR's declared target; `expected` pins the issue it must deliver. */
export function checkIdentity(pr: PrData, expected: Ref | null): { target: PrTarget | null; diagnostics: Diagnostic[] } {
  const d: Diagnostic[] = [];
  const target = firstLine(pr.body, pr.ref);
  if (target === null) d.push(err(at(1), "PR 正文第一行必须是 `Closes owner/repo#N`（交付一个 issue）或 `Tree owner/repo#N`（把中转分支合入默认分支）"));
  if (expected !== null && target !== null && (target.kind !== "issue" || !sameRef(target.issue, expected))) {
    d.push(err(at(1), `PR 第一行声明的不是 ${refKey(expected)}`));
  }
  if (pr.isDraft) d.push(err("pr", "PR 不允许是 draft"));
  return { target, diagnostics: d };
}

export function checkPlacement(pr: PrData, issue: IssueData): Diagnostic[] {
  const owner = issue.parent ?? issue.ref;
  const transit = treeBranch(owner);
  if (pr.baseRefName === transit) return [];
  const whose = issue.parent === null ? "自身的" : `所属 ${refKey(owner)} 的`;
  return [err("pr", `${refKey(issue.ref)} 的 PR 必须合入${whose}中转分支 ${transit}，现在 base 是 ${pr.baseRefName}`)];
}

/**
 * A transit PR merges the transit branch into the default branch of its repo and closes, by `Closes` lines, every issue
 * of the transit that lives in that repo: the open sub-issues, and the root itself when its code lives there. A tree
 * root (tree template) must have sub-issues; a single issue root may have none.
 */
export function checkTreePr(pr: PrData, root: IssueData): Diagnostic[] {
  const d: Diagnostic[] = [];
  const transit = treeBranch(root.ref);
  if (root.parent !== null) d.push(err(refKey(root.ref), `${refKey(root.ref)} 自身挂在 ${refKey(root.parent)} 下：嵌套树不经中转 PR 交付`));
  if (isRootText(root.body) && root.subIssues.length === 0) d.push(err(refKey(root.ref), `${refKey(root.ref)} 是树根但没有 sub-issue`));
  if (pr.headRefName !== transit) d.push(err("pr", `中转 PR 的 head 必须是中转分支 ${transit}，现在是 ${pr.headRefName}`));
  if (pr.defaultBranch === "") {
    d.push(err("pr", `仓库 ${repoKey(pr.ref.repo)} 没有默认分支，无法校验中转 PR 的合入分支`));
  } else if (pr.baseRefName !== pr.defaultBranch) {
    d.push(err("pr", `中转 PR 合入默认分支 ${pr.defaultBranch}，现在 base 是 ${pr.baseRefName}`));
  }
  const expected = [
    ...(sameRepo(codeRepo(root.body, root.ref.repo), pr.ref.repo) ? [root.ref] : []),
    ...root.subIssues.filter((s) => s.state === "OPEN" && sameRepo(s.ref.repo, pr.ref.repo)).map((s) => s.ref),
  ];
  for (const r of expected) if (!pr.closingIssues.some((c) => sameRef(c, r))) d.push(err("closingIssuesReferences", `中转 PR 没有关闭 ${refKey(r)}：正文写一行 \`Closes ${refKey(r)}\``));
  for (const c of pr.closingIssues) if (!expected.some((r) => sameRef(c, r))) d.push(err("closingIssuesReferences", `中转 PR 关闭了树外或别的 repo 的 ${refKey(c)}`));
  return d;
}

const STANDARD_SECTIONS = ["摘要", "实现说明"];
const NO_CODE_SECTIONS = ["摘要", "做了什么", "调整思路", "增加", "减少"];
const LEGACY_EVIDENCE = /Layer\s*\d|变更预演|落地核对|启动\s*\/\s*运行时|端到端业务行为|卫生检查|仓库检查|^分析$|^证据/;

function hasModelMappingBullet(lines: readonly Line[]): boolean {
  let fence: string | null = null;
  let activeInline: string | null = null;
  let activeTail: string[] = [];
  const validContent = (inline: string | null, tail: readonly string[]): boolean => {
    if (inline === null) return false;
    const text = [inline, ...tail].join("\n").trim();
    return text !== "" && !/^<[\s\S]*>$/.test(text);
  };
  for (const l of lines) {
    const fm = /^\s*(```|~~~)/.exec(l.text);
    if (fm !== null) {
      const marker = fm[1] as string;
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      if (activeInline !== null) activeTail.push(l.text);
      continue;
    }
    if (fence !== null) {
      if (activeInline !== null) activeTail.push(l.text);
      continue;
    }
    const bm = /^[-*]\s+(.*)$/.exec(l.text);
    if (bm !== null) {
      if (validContent(activeInline, activeTail)) return true;
      const km = /^\*\*模型映射\*\*\s*[：:]\s*(.*)$/.exec((bm[1] as string).trim());
      if (km !== null) {
        activeInline = (km[1] as string).trim();
        activeTail = [];
      } else {
        activeInline = null;
        activeTail = [];
      }
      continue;
    }
    if (activeInline !== null) activeTail.push(l.text);
  }
  return validContent(activeInline, activeTail);
}

export function checkBody(pr: PrData, issue: IssueBody): Diagnostic[] {
  const doc = parseDoc(pr.body);
  const d: Diagnostic[] = [];
  switch (issue.kind) {
    case "integration":
      d.push(err("pr", "总体验收 issue 不经 PR 关闭：证据发在 issue 上"));
      return d;
    case "standard": {
      for (const t of STANDARD_SECTIONS) if (findSection(doc, t) === undefined) d.push(err("pr-body", `缺少「## ${t}」段`));
      for (const s of doc.sections) {
        if (LEGACY_EVIDENCE.test(s.title)) d.push(err(at(s.line), `「## ${s.title}」：证据不写进交付 PR 正文，验收证据在中转阶段由 ghc ev publish 发布`));
      }
      if (issue.scene === "时序与并发") {
        const impl = findSection(doc, "实现说明");
        if (impl !== undefined && !hasModelMappingBullet(impl.lines)) {
          d.push(
            err(
              at(impl.line),
              "时序与并发 issue 的交付 PR「## 实现说明」必须包含「- **模型映射**：…」交代模型状态/动作到代码符号与测试的对应关系",
            ),
          );
        }
      }
      return d;
    }
    case "no-code": {
      for (const t of NO_CODE_SECTIONS) if (findSection(doc, t) === undefined) d.push(err("pr-body", `缺少「## ${t}」段`));
      const tagged = new Set<number>();
      for (const t of NO_CODE_SECTIONS.slice(1)) {
        const sec = findSection(doc, t);
        if (sec === undefined) continue;
        if (nonEmpty(sec.lines).length > 0 && bullets(sec.lines).length === 0) d.push(err(at(sec.line), `「## ${t}」用无序列表写要点`));
        for (const b of bullets(sec.lines)) for (const m of b.text.matchAll(/[（(]结果\s*(\d+)[）)]/g)) tagged.add(Number(m[1]));
      }
      for (const o of issue.outcomes) if (!tagged.has(o.id)) d.push(err("pr-body", `结果 ${o.id} 没有要点标注「（结果 ${o.id}）」`));
      return d;
    }
  }
}

export type LinkCheck = { readonly file: string; readonly line: number; readonly target: string; readonly ok: boolean; readonly reason: string };
export type NoCodeReport = {
  readonly outside: readonly string[];
  readonly untouched: readonly string[];
  readonly links: readonly LinkCheck[];
};

function resolvePath(fromFile: string, target: string): string {
  const base = target.startsWith("/") ? [] : fromFile.split("/").slice(0, -1);
  for (const seg of target.replace(/^\//, "").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") base.pop();
    else base.push(decodeURIComponent(seg));
  }
  return base.join("/");
}

/** Diff stays inside the issue's declared files; relative links and anchors in changed markdown resolve at head. */
export async function checkNoCode(pr: PrData, issue: Extract<IssueBody, { kind: "no-code" }>): Promise<{ report: NoCodeReport; diagnostics: Diagnostic[] }> {
  const declared = new Set(issue.paths.map((p) => p.path));
  const outside = pr.files.filter((f) => !declared.has(f));
  const untouched = [...declared].filter((p) => !pr.files.includes(p));
  const d: Diagnostic[] = outside.map((f) => err("diff", `${f} 不在 issue「范围」里；先把它加进 issue 范围再改`));
  for (const u of untouched) d.push(warn("diff", `issue 范围里的 ${u} 没有改动`));
  const checks: LinkCheck[] = [];
  const repo = pr.headRepo ?? pr.ref.repo;
  const cache = new Map<string, string | null>();
  const content = async (p: string): Promise<string | null> => {
    if (!cache.has(p)) cache.set(p, await fileAt(repo, pr.headRefOid, p));
    return cache.get(p) ?? null;
  };
  for (const file of pr.files.filter((f) => /\.(md|markdown|mdx)$/i.test(f))) {
    const text = await content(file);
    if (text === null) {
      if (pr.headRepo === null) {
        d.push(warn("diff", `无法读取 ${file}@${pr.headRefOid.slice(0, 7)}（head 仓库已不存在或文件已删除），跳过该文件相对链接检查`));
      }
      continue;
    }
    for (const l of links(text)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(l.target)) continue; // absolute URL or mailto:
      const hash = l.target.indexOf("#");
      const pathPart = hash < 0 ? l.target : l.target.slice(0, hash);
      const anchor = hash < 0 ? "" : l.target.slice(hash + 1);
      const targetFile = pathPart === "" ? file : resolvePath(file, pathPart);
      const targetText = pathPart === "" ? text : await content(targetFile);
      let ok: boolean;
      let reason = "";
      if (targetText === null) {
        ok = false;
        reason = `${targetFile} 在 HEAD 不存在`;
      } else if (anchor !== "" && /\.(md|markdown|mdx)$/i.test(targetFile)) {
        ok = headingSlugs(targetText).has(decodeURIComponent(anchor).toLowerCase());
        if (!ok) reason = `${targetFile} 没有锚点 #${anchor}`;
      } else ok = true;
      checks.push({ file, line: l.n, target: l.target, ok, reason });
      if (!ok) d.push(err(`${file}:${l.n}`, `链接 ${l.target}：${reason}`));
    }
  }
  return { report: { outside, untouched, links: checks }, diagnostics: d };
}
