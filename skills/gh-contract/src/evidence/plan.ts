// `ghc ev plan`: the evidence an issue owes: per expected result the template its kind asks for, and per declared face
// the capture steps that record it.

import { getIssue, getPr, objectKind } from "../github.ts";
import { parseIssue } from "../issue.ts";
import { issueManaged, prManaged } from "../managed.ts";
import { templateOf } from "../model.ts";
import { writeJson } from "../output.ts";
import { checkIdentity } from "../pr.ts";
import { UsageError } from "../proc.ts";
import { type Ref, refKey } from "../ref.ts";
import { captureText, requirementFor } from "../requirements.ts";
import { acceptHint } from "./check.ts";
import { reportUnlabeledEvidenceSkip, type ResolveDeps } from "./publish.ts";

export type PlanOptions = {
  readonly json?: boolean;
};

export async function evPlan(
  ref: Ref,
  opts: PlanOptions = {},
  deps: ResolveDeps = { objectKind, getPr, getIssue },
): Promise<number> {
  if ((await deps.objectKind(ref)) === "PullRequest") {
    const pr = await deps.getPr(ref);
    if (!(await prManaged(pr, deps.getIssue))) return reportUnlabeledEvidenceSkip("ev plan", ref, "PullRequest", opts.json === true);
    const target = checkIdentity(pr, null).target;
    const nextSteps =
      target?.kind === "issue"
        ? [`运行 ghc ev plan ${refKey(target.issue)}`]
        : target?.kind === "tree"
          ? [`查看 ${refKey(target.root)} 下的总体验收 issue 后运行 ghc ev plan <issue>`]
          : ["使用对应的 issue 引用运行 ghc ev plan <owner/repo#N>"];
    throw new UsageError(`${refKey(ref)} 是 PR，ghc ev plan 需要 issue 引用`, { nextSteps });
  }
  const issue = await deps.getIssue(ref);
  if (!(await issueManaged(issue, deps.getIssue))) return reportUnlabeledEvidenceSkip("ev plan", ref, "Issue", opts.json === true);
  const parsed = parseIssue(issue.body, { repo: ref.repo, hasParent: issue.parent !== null });
  const body = parsed.value;
  if (body === null) {
    throw new UsageError(`${refKey(ref)} 的正文不合契约`, {
      diagnostics: parsed.diagnostics.map((d) => `${d.severity === "error" ? "ERROR" : "WARN"} ${d.where}: ${d.message}`),
      nextSteps: [`修复 issue 正文后运行 ghc lint ${refKey(ref)}`],
    });
  }
  const warnings = parsed.diagnostics.filter((d) => d.severity === "warn").map((d) => `${d.where}: ${d.message}`);
  if (body.kind === "no-code") {
    const summary = `${refKey(ref)} 是无代码变更 issue：不采集运行证据；PR 开出后跑 ghc lint <PR>`;
    if (opts.json) {
      writeJson({
        ok: true,
        command: "ev plan",
        status: "noop",
        target: { kind: "issue", ref: refKey(ref), issueKind: "no-code" },
        summary,
        reasons: [],
        warnings,
        nextSteps: ["ghc lint <PR>"],
        data: { issueKind: "no-code", paths: body.paths, outcomes: body.outcomes },
      });
    } else {
      process.stdout.write(`${summary}\n`);
    }
    return 0;
  }
  const reasons: string[] = [];
  if (body.outcomes.length === 0) reasons.push(`${refKey(ref)} 的「## 预期结果」为空或没有合法的结果条目`);
  if (body.scope.faces.length === 0) reasons.push(`${refKey(ref)} 的「## 影响范围」未声明任何有效面`);
  if (reasons.length > 0) {
    const nextSteps = [`补全 ${refKey(ref)} 的预期结果与影响范围并运行 ghc lint ${refKey(ref)}`];
    if (opts.json) {
      writeJson({
        ok: false,
        command: "ev plan",
        status: "fail",
        target: { kind: "issue", ref: refKey(ref), issueKind: body.kind },
        summary: `${refKey(ref)} 无法生成证据计划：${reasons.join("；")}`,
        reasons,
        warnings,
        nextSteps,
        data: { issueKind: body.kind, faces: body.scope.faces, outcomes: [] },
      });
    } else {
      process.stdout.write(`${refKey(ref)} 无法生成证据计划：\n`);
      for (const r of reasons) process.stdout.write(`  - ${r}\n`);
      for (const s of nextSteps) process.stdout.write(`下一步：${s}\n`);
    }
    return 1;
  }
  const integration = body.kind === "integration";
  const faceFlag = body.scope.faces.length > 1;
  const planOutcomes = body.outcomes.map((o) => ({
    id: o.id,
    kind: o.kind,
    template: templateOf(o.kind),
    text: o.text,
    faces: body.scope.faces.map((face) => {
      const req = requirementFor(face);
      const text = captureText(face, integration);
      return {
        face,
        ordered: req.ordered,
        steps: req.steps.map((s) => {
          const where = integration ? "在包含全部 child 合并提交的检出上" : "在当前 HEAD 的干净检出上";
          const flags = `--result ${o.id}${faceFlag ? ` --face ${face}` : ""}${req.steps.length > 1 ? ` --step ${s.step}` : ""} --shows "<reviewer 能看出什么>" --operated "${text.operated}"`;
          const commandHint = s.needsImage
            ? `ghc ev attach ${refKey(ref)} ${flags} <真实会话里截的图>`
            : `ghc ev run ${refKey(ref)} ${flags} --quote "${text.quote}" -- ${text.command}`;
          return { step: s.step, needsImage: s.needsImage, where, commandHint };
        }),
      };
    }),
  }));
  const planAcceptances = body.acceptances.map((x) => ({ id: x.id, service: x.service, text: x.text, commandHint: acceptHint(refKey(ref), x.id) }));
  if (opts.json) {
    writeJson({
      ok: true,
      command: "ev plan",
      status: warnings.length > 0 ? "warn" : "pass",
      target: { kind: "issue", ref: refKey(ref), issueKind: body.kind },
      summary: `${refKey(ref)} 证据计划：${body.outcomes.length} 条结果，${body.scope.faces.length} 个面（${body.scope.faces.join("、")}）${planAcceptances.length === 0 ? "" : `，${planAcceptances.length} 项服务验收`}`,
      reasons: [],
      warnings,
      nextSteps: [`采集后运行 ghc ev check ${refKey(ref)}`],
      data: {
        issueKind: body.kind,
        form: body.kind === "standard" ? body.form : "e2e",
        faces: body.scope.faces,
        outcomes: planOutcomes,
        acceptances: planAcceptances,
      },
    });
    return 0;
  }
  process.stdout.write(`${refKey(ref)}（${integration ? "总体验收" : `测试形态 ${body.form}`}；面 ${body.scope.faces.join("、")}）\n`);
  for (const w of warnings) process.stdout.write(`警告：${w}\n`);
  for (const o of planOutcomes) {
    process.stdout.write(`\n结果 ${o.id} [${o.kind}] · ${o.template}\n  ${o.text}\n`);
    for (const f of o.faces) {
      process.stdout.write(`  经 ${f.face} 观察${f.ordered ? "（步骤按顺序）" : ""}：\n`);
      for (const s of f.steps) {
        process.stdout.write(`    ${s.step}：${s.where}\n      ${s.commandHint}\n`);
      }
    }
  }
  for (const x of planAcceptances) {
    process.stdout.write(`\n验收 ${x.id} · ${x.service}\n  ${x.text}\n  在最近一次 apply 之后、以使用者身份操作该服务时单独采一条 accept 记录：\n    ${x.commandHint}\n`);
  }
  process.stdout.write("\n结果上的类型是 issue 的参考：实际情况不同时采集用 --kind 改|新|删|保持 指定，证据包会标出差异。\n");
  return 0;
}
