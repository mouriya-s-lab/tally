// `ghc lint`: the contract checks for one issue, one PR, or a whole issue tree.

import { readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { getIssue, getPr, type IssueData, objectKind, type PrData } from "./github.ts";
import { issueManaged, prManaged } from "./managed.ts";
import {
  codeRepo,
  type IssueBody,
  type IssueKind,
  isRootText,
  issueKindOf,
  parseIssue,
  parseMeta,
  parseRoot,
  roleOf,
  type SceneBundle,
  sceneOf,
} from "./issue.ts";
import { parseDoc } from "./markdown.ts";
import { type Diagnostic, err, rolesFor, type Shape } from "./model.ts";
import { type CommandStatus, type JsonEnvelope, writeJson } from "./output.ts";
import { checkBody, checkIdentity, checkNoCode, checkPlacement, checkTreePr } from "./pr.ts";
import { run, UsageError } from "./proc.ts";
import { type Ref, type Repo, refKey, repoFromRemote, repoKey, sameRef, sameRepo } from "./ref.ts";
import { findPublishedManifestBySha256, missingQuintFiles, quintEntriesOf } from "./scene.ts";

export type LintSummary = {
  readonly kind: "issue" | "pr" | "tree";
  readonly ref: string;
  readonly subkind: string;
  readonly checked: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
  readonly skipped?: "unlabeled";
};

export function formatDiagnostic(x: Diagnostic): string {
  return `${x.severity === "error" ? "ERROR" : "WARN "} ${x.where}  ${x.message}`;
}

export function printDiagnostics(d: readonly Diagnostic[]): number {
  for (const x of d) process.stdout.write(`${formatDiagnostic(x)}\n`);
  const errors = d.filter((x) => x.severity === "error").length;
  process.stdout.write(errors === 0 ? `ok（${d.length} 条警告）\n` : `${errors} 个错误，${d.length - errors} 条警告\n`);
  return errors === 0 ? 0 : 1;
}

const prefixed = (prefix: string, d: readonly Diagnostic[]): Diagnostic[] => d.map((x) => ({ ...x, where: `${prefix} ${x.where}` }));

type Node = { readonly ref: Ref; readonly repo: Repo; readonly label: string; readonly text: string; readonly draft?: boolean };

const acceptanceNote = (body: Extract<IssueBody, { kind: "standard" | "integration" }>): string[] =>
  body.acceptances.length === 0 ? [] : [`服务验收 (${body.acceptances.length} 项)`];

function summarizeText(node: Node, hasParent: boolean, isRoot: boolean): LintSummary {
  if (isRoot) {
    const parsed = parseRoot(node.text, node.repo);
    const checked = parsed.value === null ? ["头部「树形：」"] : [`树形 ${parsed.value.shape}`, "头部", "段落", "现场观察", "范围不引用 child 编号"];
    return { kind: "issue", ref: node.label, subkind: "root", checked, diagnostics: [...parsed.diagnostics] };
  }
  const parsed = parseIssue(node.text, { repo: node.repo, hasParent, draft: node.draft });
  const kind = parsed.value?.kind ?? issueKindOf(parseDoc(node.text)).kind;
  const role = roleOf(node.text);
  const position = hasParent ? `child${role === null ? "" : ` ${role}`}` : "独立";
  const checked =
    parsed.value?.kind === "standard"
      ? [
          `${position}`,
          "头部与段落",
          "现场观察",
          ...(parsed.value.scene === "时序与并发" ? ["Quint 模型与现场包"] : []),
          `预期结果 (${parsed.value.outcomes.length} 条)`,
          `影响范围 (${parsed.value.scope.faces.join(", ")})`,
          `测试形态 (${parsed.value.form})`,
          ...acceptanceNote(parsed.value),
        ]
      : parsed.value?.kind === "no-code"
        ? [`${position}`, "头部与段落", "现场观察", `预期结果 (${parsed.value.outcomes.length} 条)`, `范围 (${parsed.value.paths.length} 个路径)`]
        : parsed.value?.kind === "integration"
          ? ["头部与段落", `组合对象 (${parsed.value.composed.length})`, `影响范围 (${parsed.value.scope.faces.join(", ")})`, `预期结果 (${parsed.value.outcomes.length} 条)`, ...acceptanceNote(parsed.value), "依赖关系"]
          : ["头部与段落", "正文解析"];
  return { kind: "issue", ref: node.label, subkind: kind, checked, diagnostics: [...parsed.diagnostics] };
}

export function isDynamicFindingChild(shape: Shape | null, kind: IssueKind, text: string): boolean {
  return shape !== null && shape !== "追溯" && shape !== "发现成组" && kind === "standard" && roleOf(text) === "发现";
}

export function plannedReposOfTree(
  rootRepo: Repo,
  shape: Shape | null,
  children: readonly { readonly repo: Repo; readonly text: string; readonly kind?: IssueKind }[],
): Repo[] {
  const repos: Repo[] = [rootRepo];
  for (const child of children) {
    const kind = child.kind ?? issueKindOf(parseDoc(child.text)).kind;
    if (isDynamicFindingChild(shape, kind, child.text)) continue;
    const target = codeRepo(child.text, child.repo);
    if (!repos.some((r) => sameRepo(r, target))) repos.push(target);
  }
  return repos;
}

export function summarizeIssue(issue: IssueData, managed: boolean): LintSummary {
  if (!managed) {
    return {
      kind: "issue",
      ref: refKey(issue.ref),
      subkind: "unlabeled",
      checked: [],
      diagnostics: [],
      skipped: "unlabeled",
    };
  }
  const isRoot = isRootText(issue.body);
  const summary = summarizeText({ ref: issue.ref, repo: issue.ref.repo, label: refKey(issue.ref), text: issue.body }, issue.parent !== null, isRoot);
  if (isRoot || issue.subIssues.length === 0) return summary;
  const expectedRepo = codeRepo(issue.body, issue.ref.repo);
  const crossRepoDiags = issue.subIssues
    .filter((s) => !sameRepo(s.ref.repo, expectedRepo))
    .map((s) =>
      err(
        refKey(s.ref),
        `单 issue 根（${refKey(issue.ref)}，代码仓 ${repoKey(expectedRepo)}）禁止挂载跨仓 sub-issue ${refKey(s.ref)}；请在目标仓创建独立顶层 issue 并通过 Depends on 等待`,
      ),
    );
  if (crossRepoDiags.length === 0) return summary;
  return {
    ...summary,
    diagnostics: [...summary.diagnostics, ...crossRepoDiags],
  };
}

export type PrLintDeps = {
  readonly getPr: (ref: Ref) => Promise<PrData>;
  readonly getIssue: (ref: Ref) => Promise<IssueData>;
};

const LIVE_PR: PrLintDeps = { getPr, getIssue };

export async function lintPr(ref: Ref): Promise<Diagnostic[]> {
  return (await summarizePr(ref)).diagnostics as Diagnostic[];
}

export async function summarizePr(ref: Ref, deps: PrLintDeps = LIVE_PR): Promise<LintSummary> {
  const pr = await deps.getPr(ref);
  const key = refKey(ref);
  if (!(await prManaged(pr, deps.getIssue))) {
    return {
      kind: "pr",
      ref: key,
      subkind: "unlabeled",
      checked: [],
      diagnostics: [],
      skipped: "unlabeled",
    };
  }
  const id = checkIdentity(pr, null);
  if (id.target === null) {
    return {
      kind: "pr",
      ref: key,
      subkind: "unknown",
      checked: ["PR 第一行身份声明", "draft 状态"],
      diagnostics: id.diagnostics,
    };
  }
  if (id.target.kind === "tree") {
    const root = await deps.getIssue(id.target.root);
    return {
      kind: "pr",
      ref: key,
      subkind: "tree",
      checked: ["PR 身份", "中转分支与默认分支", "Closes 中转根与未关闭 sub-issue"],
      diagnostics: [...id.diagnostics, ...checkTreePr(pr, root)],
    };
  }
  const issue = await deps.getIssue(id.target.issue);
  const parsed = parseIssue(issue.body, { repo: issue.ref.repo, hasParent: issue.parent !== null });
  const d = [...id.diagnostics, ...checkPlacement(pr, issue)];
  const checked = ["PR 身份与 draft", "目标分支是所属中转分支"];
  if (parsed.value === null) {
    const inferredKind = issueKindOf(parseDoc(issue.body)).kind;
    if (inferredKind === "standard" || inferredKind === "no-code") {
      d.push(
        ...checkBody(pr, {
          kind: inferredKind,
          scene: sceneOf(issue.body),
          quintModel: null,
          outcomes: [],
          acceptances: [],
          scope: { faces: [], packReason: null },
          form: "e2e",
          contractRefs: [],
          deps: { dependsOn: [] },
          paths: [],
        } as IssueBody),
      );
      checked.push("PR 正文段落（issue 正文有错误，按推断类型检查）");
    }
    d.push(err(refKey(issue.ref), "交付的 issue 正文不合契约，先修 issue（ghc lint 该 issue）"));
    return { kind: "pr", ref: key, subkind: inferredKind, checked, diagnostics: d };
  }
  d.push(...checkBody(pr, parsed.value));
  checked.push(`PR 正文 (${parsed.value.kind})`);
  if (parsed.value.kind === "no-code") {
    const nc = await checkNoCode(pr, parsed.value);
    d.push(...nc.diagnostics);
    checked.push(`无代码变更范围 (${pr.files.length} 个改动文件)`, `Markdown 相对链接 (${nc.report.links.length} 个链接)`);
  }
  return { kind: "pr", ref: key, subkind: parsed.value.kind, checked, diagnostics: d };
}

type Child = { node: Node; body: IssueBody | null };

export function checkTree(root: Node, nodes: readonly Node[], name: (r: Ref) => string): { checked: string[]; diagnostics: Diagnostic[] } {
  const d: Diagnostic[] = [];
  const parsedRoot = parseRoot(root.text, root.repo);
  d.push(...prefixed(root.label, parsedRoot.diagnostics));
  const shape = parsedRoot.value?.shape ?? null;
  const checked = [`树根${shape === null ? "" : `（${shape}）`}`];
  if (shape === null) return { checked, diagnostics: d };
  if (shape === "追溯") return { checked: [...checked, "追溯树只检查树根"], diagnostics: d };
  const children: Child[] = [];
  for (const node of nodes) {
    const p = parseIssue(node.text, { repo: node.repo, hasParent: true, draft: node.draft });
    children.push({ node, body: p.value });
    d.push(...prefixed(node.label, p.diagnostics));
  }
  checked.push(`${children.length} 个 child 正文`);
  const allowed = rolesFor(shape);
  const rootHasScene = parsedRoot.value?.meta.scene !== null && parsedRoot.value?.meta.scene !== undefined;
  const owners = children.filter((c) => roleOf(c.node.text) === "owner");
  const kindOf = (c: Child): IssueKind => c.body?.kind ?? issueKindOf(parseDoc(c.node.text)).kind;
  const isDynamicFinding = (c: Child): boolean => isDynamicFindingChild(shape, kindOf(c), c.node.text);
  const plannedRepos = plannedReposOfTree(
    root.repo,
    shape,
    children.map((c) => ({ repo: c.node.repo, text: c.node.text, kind: kindOf(c) })),
  );
  for (const c of children) {
    if (sceneOf(c.node.text) === "时序与并发") {
      const childHasScene = parseMeta(c.node.text).value?.scene !== null;
      if (!childHasScene && !rootHasScene) {
        d.push(err(c.node.label, "场景「时序与并发」的 child 必须提交含先行验证 Quint 模型的现场包（写在树根或本 child 头部「现场包：」）"));
      }
    }
    const role = roleOf(c.node.text);
    if (c.body?.kind !== "standard" || role === null) continue;
    if (!allowed.includes(role) && role !== "发现") d.push(err(c.node.label, `树形 ${shape} 的 child 角色只能是 ${allowed.join("、")}（当前 ${role}）`));
    if (role === "跟随" && !c.body.deps.dependsOn.some((r) => owners.some((o) => sameRef(o.node.ref, r)))) {
      d.push(err(c.node.label, "跟随的 child 要 Depends on 本树的一个 owner child"));
    }
  }
  for (const c of children) {
    if (!isDynamicFinding(c)) continue;
    const cRepo = codeRepo(c.node.text, c.node.repo);
    if (!sameRepo(c.node.repo, cRepo)) {
      d.push(
        err(
          c.node.label,
          `运行时动态发现单的上下文 **Repo**（${repoKey(cRepo)}）必须与所在仓（${repoKey(c.node.repo)}）一致`,
        ),
      );
    }
    if (!plannedRepos.some((r) => sameRepo(r, cRepo))) {
      d.push(
        err(
          c.node.label,
          `运行时动态发现单禁止跨仓挂入未计划仓库 ${repoKey(cRepo)}（本树计划仓库：${plannedRepos.map(repoKey).join("、")}）`,
        ),
      );
    }
  }
  if ((shape === "根因扩散" || shape === "新能力") && owners.length === 0) d.push(err(root.label, `树形 ${shape} 至少要有一个角色为 owner 的 child`));
  checked.push(`角色符合树形 ${shape}`);
  const integrations = children.filter((c) => c.body?.kind === "integration");
  if (integrations.length !== 1) {
    d.push(err(root.label, `树里必须恰好有一个总体验收 issue（类型：总体验收），现有 ${integrations.length} 个`));
    return { checked, diagnostics: d };
  }
  const integ = integrations[0];
  const ib = integ?.body;
  if (integ === undefined || ib === null || ib === undefined || ib.kind !== "integration") return { checked, diagnostics: d };
  const others = children.filter((c) => c !== integ);
  const il = integ.node.label;
  for (const c of others) {
    if (isDynamicFinding(c)) continue;
    if (!ib.deps.dependsOn.some((r) => sameRef(r, c.node.ref))) d.push(err(il, `Depends on 缺少 ${name(c.node.ref)}：总体验收要排在所有 child 之后`));
  }
  const runnable = others.filter((c) => issueKindOf(parseDoc(c.node.text)).kind === "standard");
  const plannedRunnable = runnable.filter((c) => !isDynamicFinding(c));
  for (const c of plannedRunnable) {
    if (!ib.composed.some((r) => sameRef(r, c.node.ref))) d.push(err(il, `组合对象缺少 ${name(c.node.ref)}`));
  }
  for (const r of ib.composed) {
    if (!runnable.some((c) => sameRef(c.node.ref, r))) d.push(err(il, `组合对象 ${name(r)} 不是本树的实现 child`));
  }
  for (const c of plannedRunnable) {
    if (!ib.outcomes.some((o) => o.via.some((v) => sameRef(v, c.node.ref)))) {
      d.push(err(il, `${name(c.node.ref)} 不在总体验收任何一条结果的「经由」里：每个实现 child 都要由某项功能 e2e 覆盖`));
    }
  }
  checked.push(`总体验收 ${name(integ.node.ref)} 依赖与覆盖 (${plannedRunnable.length} 个实现 child)`);
  return { checked, diagnostics: d };
}

export async function lintTree(umbrella: Ref): Promise<Diagnostic[]> {
  return (await summarizeTree(umbrella)).diagnostics as Diagnostic[];
}

export type TreeLintDeps = { readonly getIssue: (ref: Ref) => Promise<IssueData> };

const LIVE: TreeLintDeps = { getIssue };

export async function summarizeTree(umbrella: Ref, deps: TreeLintDeps = LIVE): Promise<LintSummary> {
  const root = await deps.getIssue(umbrella);
  const key = refKey(umbrella);
  if (!(await issueManaged(root, deps.getIssue))) {
    return {
      kind: "tree",
      ref: key,
      subkind: "unlabeled",
      checked: [],
      diagnostics: [],
      skipped: "unlabeled",
    };
  }
  if (!isRootText(root.body)) {
    return {
      kind: "tree",
      ref: key,
      subkind: "tree",
      checked: ["头部「树形：」"],
      diagnostics: [err(key, `不是树根（头部没有「树形：」）：--tree 只用于树根；单 issue 根按独立 issue 检查，用 ghc lint ${key}`)],
    };
  }
  if (root.subIssues.length === 0) {
    return { kind: "tree", ref: key, subkind: "tree", checked: ["sub-issues"], diagnostics: [err(key, "树根没有 sub-issue：先把 child 挂到树根下")] };
  }
  const nodes: Node[] = [];
  for (const s of root.subIssues) {
    const data = await deps.getIssue(s.ref);
    nodes.push({ ref: data.ref, repo: data.ref.repo, label: refKey(data.ref), text: data.body });
  }
  const res = checkTree({ ref: root.ref, repo: root.ref.repo, label: key, text: root.body }, nodes, refKey);
  return { kind: "tree", ref: key, subkind: "tree", checked: res.checked, diagnostics: res.diagnostics };
}

const DRAFT_OWNER = "ghc-draft";
const draftRef = (n: number): Ref => ({ repo: { owner: DRAFT_OWNER, name: "draft" }, number: n });

export function lintDraftText(text: string, repo: Repo, child: boolean): readonly Diagnostic[] {
  return summarizeText({ ref: draftRef(0), repo, label: "body.md", text, draft: true }, child, isRootText(text)).diagnostics;
}

function withPlaceholders(texts: readonly string[], names: readonly string[]): { texts: string[]; restore: (s: string) => string; name: (r: Ref) => string } {
  const index = new Map<string, number>(names.map((n, i) => [n, i + 1]));
  const replaced = texts.map((t) =>
    t.replace(/\{([^{}\s]+)\}/g, (_, n: string) => {
      if (!index.has(n)) index.set(n, index.size + 1);
      return refKey(draftRef(index.get(n) as number));
    }),
  );
  const byNumber = new Map([...index].map(([n, i]) => [i, n]));
  const restore = (s: string): string => s.replace(new RegExp(`${DRAFT_OWNER}/draft#(\\d+)`, "g"), (_, k: string) => `{${byNumber.get(Number(k)) ?? k}}`);
  return { texts: replaced, restore, name: (r) => restore(refKey(r)) };
}

const restored = (d: readonly Diagnostic[], restore: (s: string) => string): Diagnostic[] => d.map((x) => ({ ...x, where: restore(x.where), message: restore(x.message) }));

async function readDraft(path: string): Promise<string> {
  const f = Bun.file(path);
  if (!(await f.exists())) throw new UsageError(`草稿 ${path} 不存在`);
  return f.text();
}

export async function draftRepo(explicit: string | null): Promise<Repo> {
  if (explicit !== null) {
    const r = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(explicit);
    if (r === null) throw new UsageError(`--repo ${explicit}：应写成 owner/repo`);
    return { owner: r[1] as string, name: r[2] as string };
  }
  const remote = await run(["git", "remote", "get-url", "origin"]);
  const repo = remote.code === 0 ? repoFromRemote(remote.stdout) : null;
  if (repo === null) throw new UsageError("草稿要发布到哪个 repo？用 --repo owner/repo 指定（当前目录没有可识别的 origin）");
  return repo;
}

export async function verifyLocalQuintScene(
  text: string,
  repo: Repo,
  hasParent: boolean,
  fallbackBundle: SceneBundle | null,
  where: string,
): Promise<Diagnostic[]> {
  if (sceneOf(text) !== "时序与并发") return [];
  const bundle = parseMeta(text).value?.scene ?? fallbackBundle;
  if (bundle === null) return [];
  const manifest = await findPublishedManifestBySha256(bundle.sha256);
  if (manifest === null) return [];
  const qnts = quintEntriesOf(manifest);
  if (qnts.length === 0) {
    return [
      err(
        where,
        `现场包（${manifest.name}）内没有任何 .qnt 模型文件；请先 ghc scene commit ${manifest.name} <.qnt 文件> 并重新 ghc scene publish ${manifest.name}`,
      ),
    ];
  }
  const parsed = parseIssue(text, { repo, hasParent, draft: true }).value;
  if (parsed?.kind === "standard" && parsed.quintModel !== null && parsed.quintModel.files.length > 0) {
    const missing = missingQuintFiles(manifest, parsed.quintModel.files);
    if (missing.length > 0) {
      return [
        err(
          where,
          `现场包（${manifest.name}）内缺少「## 模型」声明的 .qnt 文件：${missing.join("、")}（现有：${qnts.map((q) => q.label).join("、")}）`,
        ),
      ];
    }
  }
  return [];
}

export async function summarizeDraftFile(path: string, repo: Repo, child: boolean): Promise<LintSummary> {
  const abs = resolve(path);
  const label = basename(abs);
  const ph = withPlaceholders([await readDraft(abs)], []);
  const text = ph.texts[0] as string;
  const res = summarizeText({ ref: draftRef(0), repo, label, text, draft: true }, child, isRootText(text));
  const localSceneDiags = isRootText(text) ? [] : await verifyLocalQuintScene(text, repo, child, null, `${label} body`);
  return {
    ...res,
    diagnostics: [
      ...restored(res.diagnostics, ph.restore).map((x) => ({ ...x, where: x.where.startsWith(label) ? x.where : `${label} ${x.where}` })),
      ...localSceneDiags,
    ],
  };
}

export async function summarizeDraftDir(dir: string, repo: Repo): Promise<LintSummary> {
  const abs = resolve(dir);
  const files = (await readdir(abs).catch(() => {
    throw new UsageError(`草稿目录 ${dir} 不存在`);
  })).filter((f) => f.endsWith(".md")).sort();
  if (!files.includes("root.md")) throw new UsageError(`草稿目录 ${dir} 里没有 root.md：树根草稿写在 root.md，每个 child 一个 <名字>.md，用 {名字} 互相引用`);
  const childFiles = files.filter((f) => f !== "root.md");
  const names = ["root", ...childFiles.map((f) => f.replace(/\.md$/, ""))];
  const raw = await Promise.all(["root.md", ...childFiles].map((f) => readDraft(join(abs, f))));
  const ph = withPlaceholders(raw, names);
  const nodes: Node[] = ph.texts.map((text, i) => ({ ref: draftRef(i + 1), repo, label: i === 0 ? "root.md" : (childFiles[i - 1] as string), text, draft: true }));
  const res = checkTree(nodes[0] as Node, nodes.slice(1), ph.name);
  const rootBundle = parseMeta((nodes[0] as Node).text).value?.scene ?? null;
  const localSceneDiags = (
    await Promise.all(nodes.slice(1).map((n) => verifyLocalQuintScene(n.text, repo, true, rootBundle, `${n.label} body`)))
  ).flat();
  return {
    kind: "tree",
    ref: `${dir}（草稿，repo ${repo.owner}/${repo.name}）`,
    subkind: "draft-tree",
    checked: res.checked,
    diagnostics: [...restored(res.diagnostics, ph.restore), ...localSceneDiags],
  };
}

function report(res: LintSummary, command: string, rerun: string, json: boolean): number {
  if (res.skipped === "unlabeled") {
    const summary = `SKIP ${res.ref} (${res.kind}/unlabeled)：树顶未打 ghc 标签，不做任何检查，ghc 仅托管合并`;
    const nextSteps = [
      "普通 PR 模板（无证据要求）：ghc template --pr",
      res.kind === "pr" ? `托管合并：ghc land ${res.ref}` : "托管合并：ghc land <PR>",
    ];
    if (json) {
      const envelope: JsonEnvelope = {
        ok: true,
        command,
        status: "noop",
        target: { kind: res.kind, ref: res.ref, subkind: res.subkind },
        summary,
        reasons: [],
        warnings: [],
        nextSteps,
        data: { skipped: true, reason: "unlabeled", checked: [], errorCount: 0, warningCount: 0, diagnostics: [] },
      };
      writeJson(envelope);
      return 0;
    }
    process.stdout.write(`${summary}\n`);
    for (const s of nextSteps) process.stdout.write(`下一步：${s}\n`);
    return 0;
  }
  const errors = res.diagnostics.filter((x) => x.severity === "error");
  const warnings = res.diagnostics.filter((x) => x.severity === "warn");
  const status: CommandStatus = errors.length > 0 ? "fail" : warnings.length > 0 ? "warn" : "pass";
  const nextSteps =
    errors.length > 0 ? [`按上述位置修正后重跑 ${rerun}`] : warnings.length > 0 ? [`如有需要，处理上述 ${warnings.length} 条警告后再继续交付`] : [];
  const summary =
    errors.length === 0
      ? `PASS ${res.ref} (${res.kind}/${res.subkind})：已检查 ${res.checked.join("、")}，0 个错误，${warnings.length} 条警告`
      : `FAIL ${res.ref} (${res.kind}/${res.subkind})：${errors.length} 个错误，${warnings.length} 条警告`;
  if (json) {
    const envelope: JsonEnvelope = {
      ok: errors.length === 0,
      command,
      status,
      target: { kind: res.kind, ref: res.ref, subkind: res.subkind },
      summary,
      reasons: errors.map(formatDiagnostic),
      warnings: warnings.map(formatDiagnostic),
      nextSteps,
      data: { checked: res.checked, errorCount: errors.length, warningCount: warnings.length, diagnostics: res.diagnostics },
    };
    writeJson(envelope);
    return errors.length === 0 ? 0 : 1;
  }
  for (const x of res.diagnostics) process.stdout.write(`${formatDiagnostic(x)}\n`);
  process.stdout.write(`${summary}\n`);
  for (const s of nextSteps) process.stdout.write(`下一步：${s}\n`);
  return errors.length === 0 ? 0 : 1;
}

export type LintDeps = {
  readonly objectKind: (ref: Ref) => Promise<"Issue" | "PullRequest">;
  readonly getIssue: (ref: Ref) => Promise<IssueData>;
  readonly getPr: (ref: Ref) => Promise<PrData>;
};

const LIVE_LINT: LintDeps = { objectKind, getIssue, getPr };

async function ancestorHasSceneBundle(issue: IssueData, deps: TreeLintDeps): Promise<boolean> {
  const seen = new Set<string>([refKey(issue.ref)]);
  let cur: Ref | null = issue.parent;
  for (let depth = 0; depth < 5 && cur !== null; depth++) {
    const key = refKey(cur);
    if (seen.has(key)) return false;
    seen.add(key);
    const parent = await deps.getIssue(cur);
    if (parseMeta(parent.body).value?.scene !== null) return true;
    cur = parent.parent;
  }
  return false;
}

async function lintIssue(ref: Ref, deps: TreeLintDeps): Promise<LintSummary> {
  const issue = await deps.getIssue(ref);
  const managed = await issueManaged(issue, deps.getIssue);
  const summary = summarizeIssue(issue, managed);
  if (!managed) return summary;
  if (
    issue.parent !== null &&
    sceneOf(issue.body) === "时序与并发" &&
    parseMeta(issue.body).value?.scene === null &&
    !(await ancestorHasSceneBundle(issue, deps))
  ) {
    return {
      ...summary,
      diagnostics: [
        ...summary.diagnostics,
        err("body", "场景「时序与并发」的 child 必须提交含先行验证 Quint 模型的现场包（写在树根或本 child 头部「现场包：」）"),
      ],
    };
  }
  return summary;
}

export async function lint(ref: Ref, tree: boolean, opts: { readonly json?: boolean } = {}, deps: LintDeps = LIVE_LINT): Promise<number> {
  const res = tree
    ? await summarizeTree(ref, { getIssue: deps.getIssue })
    : (await deps.objectKind(ref)) === "PullRequest"
      ? await summarizePr(ref, { getPr: deps.getPr, getIssue: deps.getIssue })
      : await lintIssue(ref, deps);
  return report(res, tree ? "lint --tree" : "lint", `ghc lint ${res.ref}${tree ? " --tree" : ""}`, opts.json === true);
}

export async function lintDraft(o: { readonly file: string | null; readonly dir: string | null; readonly repo: string | null; readonly child: boolean; readonly json: boolean }): Promise<number> {
  const repo = await draftRepo(o.repo);
  if (o.file !== null) {
    const res = await summarizeDraftFile(o.file, repo, o.child);
    return report(res, "lint --file", `ghc lint --file ${o.file}${o.child ? " --child" : ""}`, o.json);
  }
  if (o.dir === null) throw new UsageError("lint 需要 <ref>、--file <草稿> 或 --dir <草稿目录>");
  const res = await summarizeDraftDir(o.dir, repo);
  return report(res, "lint --dir", `ghc lint --dir ${o.dir}`, o.json);
}
