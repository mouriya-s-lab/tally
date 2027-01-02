import { describe, expect, test } from "bun:test";
import { isBugText, parseIssue, parseRoot } from "./issue.ts";
import { ROLES, SCENES, SHAPES } from "./model.ts";
import { parseRepo } from "./ref.ts";
import { PLAIN_PR_TEMPLATE, renderTemplate, type TemplateSpec } from "./template.ts";

const repo = parseRepo("acme/app") ?? (() => { throw new Error("repo"); })();
const SESSION = "01a2426c-b9b9-732e-a936-0f577e60011f";
const LAYOUT = /不在这份模板里|缺少「## |段落顺序|是空的|头部缺少|头部只能写|重复|现场的小节|缺少「- |上下文缺少|范围边界缺少|只写「- |服务验收/;

function layoutErrors(spec: TemplateSpec): string[] {
  const text = renderTemplate(spec, SESSION);
  const hasParent = spec.kind === "child" || spec.kind === "integration" || (spec.kind === "no-code" && spec.child);
  const parsed = spec.kind === "root" ? parseRoot(text, repo) : parseIssue(text, { repo, hasParent, draft: true });
  return parsed.diagnostics.filter((d) => d.severity === "error" && LAYOUT.test(d.message)).map((d) => d.message);
}

describe("ghc template", () => {
  const specs: TemplateSpec[] = [
    ...SCENES.map((scene): TemplateSpec => ({ kind: "standalone", scene })),
    ...SCENES.map((scene): TemplateSpec => ({ kind: "bug", scene })),
    ...ROLES.flatMap((role) => SCENES.map((scene): TemplateSpec => ({ kind: "child", role, scene }))),
    ...SHAPES.map((shape): TemplateSpec => ({ kind: "root", shape })),
    { kind: "no-code", child: false },
    { kind: "no-code", child: true },
    { kind: "integration", infra: false },
    { kind: "integration", infra: true },
  ];

  test("only infrastructure issues ask how to deploy, and services are accepted where evidence is collected", () => {
    const has = (spec: TemplateSpec) => ["## 部署", "## 服务验收"].map((s) => renderTemplate(spec, SESSION).includes(s));
    expect(has({ kind: "standalone", scene: "基础设施" })).toEqual([true, true]);
    expect(has({ kind: "child", role: "owner", scene: "基础设施" })).toEqual([true, false]);
    expect(has({ kind: "integration", infra: true })).toEqual([false, true]);
    expect(has({ kind: "integration", infra: false })).toEqual([false, false]);
    expect(has({ kind: "standalone", scene: "工具行为" })).toEqual([false, false]);
  });

  test("every route's template has exactly the head lines and sections lint expects for that route", () => {
    for (const spec of specs) expect({ spec, errors: layoutErrors(spec) }).toEqual({ spec, errors: [] });
  });

  test("templates emit ## 依赖关系 only where it is required, keeping optional routes minimal", () => {
    expect(renderTemplate({ kind: "child", role: "owner", scene: "工具行为" }, SESSION)).toContain("## 依赖关系");
    expect(renderTemplate({ kind: "child", role: "跟随", scene: "工具行为" }, SESSION)).toContain("## 依赖关系");
    expect(renderTemplate({ kind: "integration", infra: false }, SESSION)).toContain("## 依赖关系");
    expect(renderTemplate({ kind: "standalone", scene: "工具行为" }, SESSION)).not.toContain("## 依赖关系");
    expect(renderTemplate({ kind: "child", role: "迁移", scene: "工具行为" }, SESSION)).not.toContain("## 依赖关系");
    expect(renderTemplate({ kind: "child", role: "发现", scene: "工具行为" }, SESSION)).not.toContain("## 依赖关系");
    expect(renderTemplate({ kind: "no-code", child: false }, SESSION)).not.toContain("## 依赖关系");
    expect(renderTemplate({ kind: "no-code", child: true }, SESSION)).not.toContain("## 依赖关系");
    for (const shape of SHAPES) {
      expect(renderTemplate({ kind: "root", shape }, SESSION)).not.toContain("## 依赖关系");
    }
  });

  test("an interface observation in the template already asks for a picture", () => {
    const text = renderTemplate({ kind: "child", role: "发现", scene: "界面" }, SESSION);
    expect(text).toContain("![<画面说明>](<截图链接>)");
    expect(renderTemplate({ kind: "standalone", scene: "工具行为" }, SESSION)).not.toContain("![");
  });

  test("concurrency scene template emits ## 模型 right before ## 预期结果 and requires a scene bundle without private-repo removal hints", () => {
    for (const spec of [
      { kind: "standalone", scene: "时序与并发" } as const,
      { kind: "bug", scene: "时序与并发" } as const,
      ...ROLES.map((role): TemplateSpec => ({ kind: "child", role, scene: "时序与并发" })),
    ]) {
      const text = renderTemplate(spec, SESSION);
      expect(text).toContain("## 模型");
      expect(text).toContain("- **文件**:");
      expect(text).toContain("- **验证**:");
      expect(text).toContain("- **映射**:");
      expect(text.indexOf("## 模型")).toBeLessThan(text.indexOf("## 预期结果"));
      expect(text).not.toContain("私有时删去");
    }
    expect(renderTemplate({ kind: "standalone", scene: "契约与状态" }, SESSION)).not.toContain("## 模型");
    expect(renderTemplate({ kind: "standalone", scene: "契约与状态" }, SESSION)).not.toContain("私有时删去");
  });

  test("bug template carries 类型：bug without 依赖关系 and round-trips through the parser", () => {
    for (const scene of SCENES) {
      const text = renderTemplate({ kind: "bug", scene }, SESSION);
      expect(text.split("\n")[0]).toBe("类型：bug");
      expect(text).toContain(`场景：${scene}`);
      expect(text).not.toContain("## 依赖关系");
      expect(isBugText(text)).toBe(true);
      const parsed = parseIssue(text, { repo, hasParent: false, draft: true });
      const layout = parsed.diagnostics
        .filter((d) => d.severity === "error" && LAYOUT.test(d.message))
        .map((d) => d.message);
      expect(layout).toEqual([]);
    }
  });

  test("bug body rejects 依赖关系, sub-issue placement and the tree-root head line", () => {
    const bug = renderTemplate({ kind: "bug", scene: "工具行为" }, SESSION);
    const withDeps = `${bug}\n## 依赖关系\n- Depends on: acme/app#1\n`;
    const depErrors = parseIssue(withDeps, { repo, hasParent: false }).diagnostics
      .filter((d) => d.severity === "error")
      .map((d) => d.message);
    expect(depErrors).toContain("bug issue 必须独立解决，不能依赖其他 issue：删除「## 依赖关系」段");
    expect(depErrors.some((message) => message.includes("不在这份模板里"))).toBe(false);

    const childErrors = parseIssue(bug, { repo, hasParent: true }).diagnostics
      .filter((d) => d.severity === "error")
      .map((d) => d.message);
    expect(childErrors).toContain("bug issue 只能是独立顶层 issue：不能挂为 sub-issue");

    const combined = `树形：发现成组\n${bug}`;
    const issueErrors = parseIssue(combined, { repo, hasParent: false }).diagnostics
      .filter((d) => d.severity === "error")
      .map((d) => d.message);
    expect(issueErrors).toContain("bug issue 只能是独立顶层 issue：不能与树根头部（树形：）同时使用");
    const rootErrors = parseRoot(combined, repo).diagnostics
      .filter((d) => d.severity === "error")
      .map((d) => d.message);
    expect(rootErrors).toContain("bug issue 只能是独立顶层 issue：不能与树根头部（树形：）同时使用");
  });

  test("plain-pr renders a concise evidence-free PR template", () => {
    const text = renderTemplate({ kind: "plain-pr" }, SESSION);
    expect(text).toBe(PLAIN_PR_TEMPLATE);
    expect(text).toContain("## 摘要");
    expect(text).toContain("## 改动说明");
    expect(text).toContain("## 关联（可选）");
    expect(text).toContain("- Closes <owner>/<repo>#<N>");
    expect(text).not.toContain("证据");
    expect(text).not.toContain("ghc ev");
    expect(text).not.toContain("Session：");
  });
});
