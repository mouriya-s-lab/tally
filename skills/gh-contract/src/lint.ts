// `ghc lint`: the contract checks for one issue, one PR, or a whole issue tree.

import { getIssue, getPr, type IssueData, objectKind } from "./github.ts";
import { type IssueBody, issueKindOf, parseIssue, umbrellaIntegrationRef } from "./issue.ts";
import { parseDoc } from "./markdown.ts";
import { type Diagnostic, err } from "./model.ts";
import { type CommandStatus, type JsonEnvelope, writeJson } from "./output.ts";
import { checkBody, checkIdentity, checkNoCode, checkPlacement, checkTreePr } from "./pr.ts";
import { type Ref, refKey, sameRef } from "./ref.ts";

export type LintSummary = {
  readonly kind: "issue" | "pr" | "tree";
  readonly ref: string;
  readonly subkind: string;
  readonly checked: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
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

export function lintIssue(issue: IssueData): Diagnostic[] {
  if (issue.subIssues.length > 0) return [...umbrellaIntegrationRef(issue.body, issue.ref.repo).diagnostics];
  return [...parseIssue(issue.body, { repo: issue.ref.repo, hasParent: issue.parent !== null }).diagnostics];
}

function summarizeIssue(issue: IssueData): LintSummary {
  const ref = refKey(issue.ref);
  if (issue.subIssues.length > 0) {
    const pointer = umbrellaIntegrationRef(issue.body, issue.ref.repo);
    return {
      kind: "issue",
      ref,
      subkind: "umbrella",
      checked: ["## 总体验收 引用", `sub-issues (${issue.subIssues.length})`],
      diagnostics: [...pointer.diagnostics],
    };
  }
  const parsed = parseIssue(issue.body, { repo: issue.ref.repo, hasParent: issue.parent !== null });
  const kind = parsed.value?.kind ?? issueKindOf(parseDoc(issue.body)).kind;
  const checked =
    parsed.value?.kind === "standard"
      ? ["必需段", "现场", `预期结果 (${parsed.value.outcomes.length} 条)`, `影响范围 (${parsed.value.scope.faces.join(", ")})`, `测试形态 (${parsed.value.form})`]
      : parsed.value?.kind === "no-code"
        ? ["必需段", "现场", `预期结果 (${parsed.value.outcomes.length} 条)`, `范围 (${parsed.value.paths.length} 个路径)`]
        : parsed.value?.kind === "integration"
          ? ["必需段", `组合对象 (${parsed.value.composed.length})`, `影响范围 (${parsed.value.scope.faces.join(", ")})`, `预期结果 (${parsed.value.outcomes.length} 条)`, "依赖关系"]
          : ["必需段", "正文解析"];
  return { kind: "issue", ref, subkind: kind, checked, diagnostics: [...parsed.diagnostics] };
}

export async function lintPr(ref: Ref): Promise<Diagnostic[]> {
  return (await summarizePr(ref)).diagnostics as Diagnostic[];
}

async function summarizePr(ref: Ref): Promise<LintSummary> {
  const pr = await getPr(ref);
  const key = refKey(ref);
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
    const root = await getIssue(id.target.root);
    return {
      kind: "pr",
      ref: key,
      subkind: "tree",
      checked: ["PR 身份", "缓冲分支与默认分支", "Closes 树内未关闭 issue"],
      diagnostics: [...id.diagnostics, ...checkTreePr(pr, root)],
    };
  }
  const issue = await getIssue(id.target.issue);
  const parsed = parseIssue(issue.body, { repo: issue.ref.repo, hasParent: issue.parent !== null });
  const d = [...id.diagnostics, ...checkPlacement(pr, issue)];
  const checked = ["PR 身份与 draft", "目标分支与关闭关系"];
  if (parsed.value === null) {
    const inferredKind = issueKindOf(parseDoc(issue.body)).kind;
    if (inferredKind === "standard" || inferredKind === "no-code") {
      d.push(...checkBody(pr, { kind: inferredKind, outcomes: [], scope: { faces: [], packReason: null }, form: "e2e", contractRefs: [], deps: { dependsOn: [], blocks: [] }, paths: [] } as IssueBody));
      checked.push("PR 正文段落（issue 正文有错误，按推断类型检查）");
    }
    d.push(err(refKey(issue.ref), "关闭的 issue 正文不合契约，先修 issue（ghc lint 该 issue）"));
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

type Child = { data: IssueData; body: IssueBody | null; diagnostics: readonly Diagnostic[] };

export async function lintTree(umbrella: Ref): Promise<Diagnostic[]> {
  return (await summarizeTree(umbrella)).diagnostics as Diagnostic[];
}

async function summarizeTree(umbrella: Ref): Promise<LintSummary> {
  const root = await getIssue(umbrella);
  const key = refKey(umbrella);
  const d: Diagnostic[] = [];
  if (root.subIssues.length === 0) {
    return {
      kind: "tree",
      ref: key,
      subkind: "tree",
      checked: ["sub-issues"],
      diagnostics: [err(key, "没有 sub-issue：--tree 只用于 umbrella")],
    };
  }
  const pointer = umbrellaIntegrationRef(root.body, root.ref.repo);
  d.push(...prefixed(key, pointer.diagnostics));
  const children: Child[] = [];
  for (const s of root.subIssues) {
    const data = await getIssue(s.ref);
    const p = parseIssue(data.body, { repo: data.ref.repo, hasParent: true });
    children.push({ data, body: p.value, diagnostics: p.diagnostics });
    d.push(...prefixed(refKey(s.ref), p.diagnostics));
  }
  const checked = ["umbrella ## 总体验收", `${children.length} 个 sub-issue 正文`];
  const integrations = children.filter((c) => c.body?.kind === "integration");
  if (integrations.length !== 1) {
    d.push(err(key, `树里必须恰好有一个总体验收 issue（类型：总体验收），现有 ${integrations.length} 个`));
    return { kind: "tree", ref: key, subkind: "tree", checked, diagnostics: d };
  }
  const integ = integrations[0];
  const ib = integ?.body;
  if (integ === undefined || ib === null || ib === undefined || ib.kind !== "integration") {
    return { kind: "tree", ref: key, subkind: "tree", checked, diagnostics: d };
  }
  if (pointer.value !== null && !sameRef(pointer.value, integ.data.ref)) {
    d.push(err(key, `「## 总体验收」指向 ${refKey(pointer.value)}，但树里的总体验收是 ${refKey(integ.data.ref)}`));
  }
  const others = children.filter((c) => c !== integ);
  for (const c of others) {
    if (!ib.deps.dependsOn.some((r) => sameRef(r, c.data.ref))) d.push(err(refKey(integ.data.ref), `Depends on 缺少 ${refKey(c.data.ref)}：总体验收要排在所有 child 之后`));
  }
  const runnable = others.filter((c) => c.body !== null && c.body.kind !== "no-code");
  for (const c of runnable) {
    if (!ib.composed.some((r) => sameRef(r, c.data.ref))) d.push(err(refKey(integ.data.ref), `组合对象缺少 ${refKey(c.data.ref)}`));
  }
  for (const r of ib.composed) {
    if (!runnable.some((c) => sameRef(c.data.ref, r))) d.push(err(refKey(integ.data.ref), `组合对象 ${refKey(r)} 不是本树的实现 child`));
  }
  for (const c of runnable) {
    if (!ib.outcomes.some((o) => o.via.some((v) => sameRef(v, c.data.ref)))) {
      d.push(err(refKey(integ.data.ref), `${refKey(c.data.ref)} 不在总体验收任何一条结果的「经由」里：每个实现 child 都要由某项功能 e2e 覆盖`));
    }
  }
  checked.push(`总体验收 ${refKey(integ.data.ref)} 依赖与覆盖 (${runnable.length} 个实现 child)`);
  return { kind: "tree", ref: key, subkind: "tree", checked, diagnostics: d };
}

export async function lint(ref: Ref, tree: boolean, opts: { readonly json?: boolean } = {}): Promise<number> {
  const res = tree
    ? await summarizeTree(ref)
    : (await objectKind(ref)) === "PullRequest"
      ? await summarizePr(ref)
      : summarizeIssue(await getIssue(ref));
  const errors = res.diagnostics.filter((x) => x.severity === "error");
  const warnings = res.diagnostics.filter((x) => x.severity === "warn");
  const status: CommandStatus = errors.length > 0 ? "fail" : warnings.length > 0 ? "warn" : "pass";
  const nextSteps =
    errors.length > 0
      ? [`按上述位置修正后重跑 ghc lint ${res.ref}${tree ? " --tree" : ""}`]
      : warnings.length > 0
        ? [`如有需要，处理上述 ${warnings.length} 条警告后再继续交付`]
        : [];
  const summary =
    errors.length === 0
      ? `PASS ${res.ref} (${res.kind}/${res.subkind})：已检查 ${res.checked.join("、")}，0 个错误，${warnings.length} 条警告`
      : `FAIL ${res.ref} (${res.kind}/${res.subkind})：${errors.length} 个错误，${warnings.length} 条警告`;
  if (opts.json) {
    const envelope: JsonEnvelope = {
      ok: errors.length === 0,
      command: tree ? "lint --tree" : "lint",
      status,
      target: { kind: res.kind, ref: res.ref, subkind: res.subkind },
      summary,
      reasons: errors.map(formatDiagnostic),
      warnings: warnings.map(formatDiagnostic),
      nextSteps,
      data: {
        checked: res.checked,
        errorCount: errors.length,
        warningCount: warnings.length,
        diagnostics: res.diagnostics,
      },
    };
    writeJson(envelope);
    return errors.length === 0 ? 0 : 1;
  }
  for (const x of res.diagnostics) process.stdout.write(`${formatDiagnostic(x)}\n`);
  process.stdout.write(`${summary}\n`);
  for (const s of nextSteps) process.stdout.write(`下一步：${s}\n`);
  return errors.length === 0 ? 0 : 1;
}
