import { describe, expect, test } from "bun:test";
import { parseIssue, parseRoot } from "./issue.ts";
import { ROLES, SCENES, SHAPES } from "./model.ts";
import { parseRepo } from "./ref.ts";
import { renderTemplate, type TemplateSpec } from "./template.ts";

const repo = parseRepo("acme/app") ?? (() => { throw new Error("repo"); })();
const SESSION = "01a2426c-b9b9-732e-a936-0f577e60011f";
const LAYOUT = /不在这份模板里|缺少「## |段落顺序|是空的|头部缺少|头部只能写|重复|现场的小节|缺少「- |上下文缺少|范围边界缺少|只写「- /;

function layoutErrors(spec: TemplateSpec): string[] {
  const text = renderTemplate(spec, SESSION);
  const hasParent = spec.kind === "child" || spec.kind === "integration" || (spec.kind === "no-code" && spec.child);
  const parsed = spec.kind === "root" ? parseRoot(text, repo) : parseIssue(text, { repo, hasParent });
  return parsed.diagnostics.filter((d) => d.severity === "error" && LAYOUT.test(d.message)).map((d) => d.message);
}

describe("ghc template", () => {
  const specs: TemplateSpec[] = [
    ...SCENES.map((scene): TemplateSpec => ({ kind: "standalone", scene })),
    ...ROLES.flatMap((role) => SCENES.map((scene): TemplateSpec => ({ kind: "child", role, scene }))),
    ...SHAPES.map((shape): TemplateSpec => ({ kind: "root", shape })),
    { kind: "no-code", child: false },
    { kind: "no-code", child: true },
    { kind: "integration" },
  ];

  test("every route's template has exactly the head lines and sections lint expects for that route", () => {
    for (const spec of specs) expect({ spec, errors: layoutErrors(spec) }).toEqual({ spec, errors: [] });
  });

  test("an interface observation in the template already asks for a picture", () => {
    const text = renderTemplate({ kind: "child", role: "发现", scene: "界面" }, SESSION);
    expect(text).toContain("![<画面说明>](<截图链接>)");
    expect(renderTemplate({ kind: "standalone", scene: "工具行为" }, SESSION)).not.toContain("![");
  });
});
