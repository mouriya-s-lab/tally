import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type RunOptions, checkoutPatch, evAttach, evRun } from "./evidence/capture.ts";
import { type CheckResult, checkEvidence, describe as describeCheck, hasReplayedPrSubject, type OutcomeStatus, outcomeVerdict, type Proof, type StepStatus } from "./evidence/check.ts";
import { evPlan } from "./evidence/plan.ts";
import { evCheck, evPublish, integrationMerges, resolve, type ResolveDeps, transitMerge } from "./evidence/publish.ts";
import { type AcceptRecord, type EvidenceRecord, type ResultRecord, loadRecords, loadRecordsDetailed, missingQuotes } from "./evidence/record.ts";
import { evReplay, replayEvidence, selectReplayCandidates } from "./evidence/replay.ts";
import { packComplete, parsePack, renderPack, toPack } from "./evidence/render.ts";
import { scanSecrets } from "./evidence/secrets.ts";
import { clauseText } from "./fetch.ts";
import { evidenceHeaderFor, type GateHeader, gateEntries, headerFor, latestValid, parseHeader, renderHeader } from "./gate.ts";
import { type Comment, GHC_LABEL, hasGhcLabel, type IssueData, MERGE_QUEUE_LABELS, type MergedPr, parseRollupChecks, type PrData, type PrQueueSnapshot, type PrState, repoHasLabelMergeQueue, repoMergeQueueMode, resetMergeQueueModeCache } from "./github.ts";
import { treeOf } from "./git.ts";
import { codeRepo, type IssueBody, owedDigest, parseIssue, parseRoot, type TypedOutcome } from "./issue.ts";
import { checkWaitDecision, type LandDeps, landOrder, landPipeline, landPipelineDetailed, landPrDetailed, landTreeDetailed, type Pipeline, readbackTree, type ReadbackDeps, rebaseOnto, type RebaseOutcome, waitMergeable } from "./land.ts";
import { checkTree, isDynamicFindingChild, lint, summarizeDraftDir, summarizeDraftFile, summarizeIssue, summarizePr, summarizeTree } from "./lint.ts";
import { checkPrMergeReady, packCoverage, prMergeReadyDetail, transitPackProblems, type TreeDeps, treeStatus } from "./merge.ts";
import { err, FACES, templateOf } from "./model.ts";
import { splitJsonFlag } from "./output.ts";
import { EMPTY_PATCH, localPatchId, localPatchIds, patchIdOfDiff, patchIdsOfDiff, prDiff, stripDiffContext } from "./patch.ts";
import { checkPlacement, checkTreePr } from "./pr.ts";
import { EnvError, UsageError } from "./proc.ts";
import { type Ref, refKey, repoFromRemote } from "./ref.ts";
import { defaultStep, requirementFor } from "./requirements.ts";
import { createChildIssue, createManagedIssue, openDeliveryPr } from "./contract/probe.ts";
import { commitPaths, createScene, publishScene } from "./scene.ts";
import { PLAIN_PR_TEMPLATE, renderTemplate } from "./template.ts";

const repo = { owner: "acme", name: "app" };
const errors = (text: string, hasParent = false) =>
  parseIssue(text, { repo, hasParent }).diagnostics.filter((d) => d.severity === "error").map((d) => d.message);
const warnings = (text: string) => parseIssue(text, { repo, hasParent: false }).diagnostics.filter((d) => d.severity === "warn").map((d) => d.message);

const SESSION = "Session：omp 01a2426c-b9b9-732e-a936-0f577e60011f";
const OBSERVATION = ["### 观察 1", "- 入口：运行 `app run`", "- 看到：", "  ```text", "  error: field missing", "  ```", "- 本该：输出包含该字段"];

type Fixture = {
  role?: "owner" | "跟随" | "迁移" | "发现";
  scene?: string;
  faces?: string[];
  form?: string;
  outcomes?: string[];
  extraScope?: string;
  observation?: string[];
  context?: string[];
  deps?: string[];
  head?: string[];
};

function standard(opts: Fixture = {}): string {
  const faces = opts.faces ?? ["cli"];
  const child = opts.role !== undefined;
  const section = (title: string, lines: readonly string[]): string[] => [`## ${title}`, ...lines];
  const deps = opts.deps ?? (opts.role === "跟随" ? ["- Depends on: #12"] : ["- Depends on: 无"]);
  return [
    ...(opts.head ?? [...(child ? [`角色：${opts.role}`] : []), `场景：${opts.scene ?? "工具行为"}`, SESSION]),
    "",
    ...(child ? section("必须先读", ["- acme/app#1 原始意图与现场"]) : section("原始意图", ["x"])),
    ...section("现场", opts.observation ?? OBSERVATION),
    ...section("目标", ["x"]),
    ...section("上下文", opts.context ?? ["- **Repo**: acme/app", "- **Anchors**: `src/run.ts` 的 `run`"]),
    ...(opts.role === "owner" ? section("责任", ["x"]) : []),
    ...(!child || opts.role === "发现" ? section("原因", ["x"]) : []),
    ...section("预期结果", opts.outcomes ?? ["- 结果 1 [改]：输出包含新字段"]),
    ...section("范围边界", ["- **不应残留**: x", "- **不在范围**: y"]),
    ...section("影响范围", [...faces.map((f) => `- ${f}`), ...(opts.extraScope === undefined ? [] : [opts.extraScope])]),
    ...section("测试形态", [opts.form ?? (child ? "集成" : "e2e")]),
    ...(opts.role === "owner" || opts.role === "跟随" ? section("依赖关系", deps) : []),
  ].join("\n");
}

const standardBody = (text: string, hasParent = false): Extract<IssueBody, { kind: "standard" }> => {
  const body = parseIssue(text, { repo, hasParent }).value;
  if (body?.kind !== "standard") throw new Error("expected a standard issue body");
  return body;
};

const firstOutcome = (body: Extract<IssueBody, { kind: "standard" }>): TypedOutcome => {
  const o = body.outcomes[0];
  if (o === undefined) throw new Error("no outcome");
  return o;
};

const integrationText = (composed: string[], via: string, deps: string): string =>
  [
    "类型：总体验收",
    SESSION,
    "## 目标",
    "x",
    "## 组合对象",
    ...composed.map((c) => `- ${c}`),
    "## 影响范围",
    "- gui",
    "## 预期结果",
    `- 结果 1 [新]；经由 ${via}：提交后可读`,
    "## 依赖关系",
    `- Depends on: ${deps}`,
  ].join("\n");

const rootText = (shape: string, scope = ["- 参数归一化入口（owner，契约与状态）", "- 各插件接入（跟随，工具行为）"]): string => {
  const sections: Record<string, string[]> = {
    原始意图: ["x"],
    现场: OBSERVATION,
    原因: ["x"],
    契约: ["§1 x"],
    系统定位: ["x"],
    守则: ["x"],
    范围: scope,
    依赖图: ["```mermaid", "graph TD; A-->B", "```"],
    不在范围内: ["x"],
    时间线: ["x"],
  };
  const order: Record<string, string[]> = {
    根因扩散: ["原始意图", "现场", "原因", "契约", "范围", "依赖图", "不在范围内"],
    外部变更: ["原始意图", "现场", "原因", "范围", "不在范围内"],
    新能力: ["原始意图", "现场", "系统定位", "契约", "范围", "依赖图", "不在范围内"],
    发现成组: ["原始意图", "现场", "守则", "范围", "不在范围内"],
    追溯: ["原始意图", "范围", "时间线"],
  };
  return [`树形：${shape}`, SESSION, "", ...(order[shape] ?? []).flatMap((t) => [`## ${t}`, ...(sections[t] ?? [])])].join("\n");
};

const rootErrors = (text: string) => parseRoot(text, repo).diagnostics.filter((d) => d.severity === "error").map((d) => d.message);

describe("issue contract", () => {
  test("a well-formed standalone issue, and a well-formed child of every role, have no errors", () => {
    expect(errors(standard())).toEqual([]);
    for (const role of ["owner", "跟随", "迁移", "发现"] as const) expect([role, errors(standard({ role }), true)]).toEqual([role, []]);
  });

  test("a template is closed: a section it does not list, a missing one, or a reordered one is an error", () => {
    expect(errors(`${standard()}\n## 约束\nx`)).toContain("「## 约束」不在这份模板里：这份模板的段落是 原始意图、现场、目标、上下文、原因、预期结果、范围边界、影响范围、测试形态、依赖关系");
    expect(errors(`${standard()}\n## 验收标准\n| a |`)).toHaveLength(1);
    expect(errors(standard().replace("## 原因\nx\n", ""))).toEqual(["缺少「## 原因」段"]);
    expect(errors(standard({ role: "迁移" }).replace("## 现场", "## 原因\nx\n## 现场"), true)).toContain("「## 原因」不在这份模板里：这份模板的段落是 必须先读、现场、目标、上下文、预期结果、范围边界、影响范围、测试形态、依赖关系");
    const swapped = standard().replace("## 目标\nx\n", "").replace("## 原因\nx", "## 原因\nx\n## 目标\nx");
    expect(errors(swapped)).toEqual(["段落顺序应为 原始意图 → 现场 → 目标 → 上下文 → 原因 → 预期结果 → 范围边界 → 影响范围 → 测试形态"]);
  });

  test("optional trailing 依赖关系 is accepted on standalone, no-code, and 迁移/发现 children, while staying required on owner/跟随/integration", () => {
    const standaloneWithDeps = `${standard()}\n## 依赖关系\n- Depends on: other/repo#42`;
    const parsedStandalone = parseIssue(standaloneWithDeps, { repo, hasParent: false });
    expect(parsedStandalone.diagnostics).toEqual([]);
    expect(parsedStandalone.value?.deps.dependsOn).toEqual([{ repo: { owner: "other", name: "repo" }, number: 42 }]);

    const misplacedStandalone = standard().replace("## 测试形态", "## 依赖关系\n- Depends on: other/repo#42\n## 测试形态");
    expect(errors(misplacedStandalone)).toEqual([
      "段落顺序应为 原始意图 → 现场 → 目标 → 上下文 → 原因 → 预期结果 → 范围边界 → 影响范围 → 测试形态 → 依赖关系",
    ]);
    expect(errors(`${standard()}\n## 依赖关系\n`)).toEqual(["「## 依赖关系」是空的"]);
    expect(errors(`${standard()}\n## 依赖关系\n- Blocks: other/repo#42`)).toEqual([
      "不写 Blocks：依赖只由下游 issue 的 Depends on 表达，发布时不回填上游",
    ]);

    for (const role of ["迁移", "发现"] as const) {
      const childWithDeps = `${standard({ role })}\n## 依赖关系\n- Depends on: other/repo#9`;
      const parsedChild = parseIssue(childWithDeps, { repo, hasParent: true });
      expect(parsedChild.diagnostics).toEqual([]);
      expect(parsedChild.value?.deps.dependsOn).toEqual([{ repo: { owner: "other", name: "repo" }, number: 9 }]);
    }

    expect(errors(standard({ role: "owner" }).replace("\n## 依赖关系\n- Depends on: 无", ""), true)).toContain("缺少「## 依赖关系」段");
    expect(errors(standard({ role: "跟随" }).replace("\n## 依赖关系\n- Depends on: #12", ""), true)).toContain("缺少「## 依赖关系」段");
    expect(errors(integrationText(["#12"], "#12", "#12").replace("\n## 依赖关系\n- Depends on: #12", ""), true)).toContain("缺少「## 依赖关系」段");

    const noCodeBase = (hasParent: boolean) =>
      [
        "类型：无代码变更",
        SESSION,
        hasParent ? "## 必须先读" : "## 原始意图",
        "x",
        "## 现场",
        "### 观察 1",
        "- 入口：读 docs/a.md",
        "- 看到：",
        "  > 旧说法",
        "- 本该：新说法",
        "## 目标",
        "x",
        "## 范围",
        "- docs/a.md",
        "## 预期结果",
        "- 结果 1：x",
        "## 范围边界",
        "x",
      ].join("\n");
    for (const hasParent of [false, true]) {
      expect(errors(noCodeBase(hasParent), hasParent)).toEqual([]);
      const withDeps = `${noCodeBase(hasParent)}\n## 依赖关系\n- Depends on: other/docs#3`;
      const parsed = parseIssue(withDeps, { repo, hasParent });
      expect(parsed.diagnostics).toEqual([]);
      expect(parsed.value?.deps.dependsOn).toEqual([{ repo: { owner: "other", name: "docs" }, number: 3 }]);
    }
  });

  test("the head names the route and the session: missing, misplaced or unknown lines are errors", () => {
    expect(errors(standard({ head: ["场景：工具行为"] }))).toEqual(["头部缺少「Session：」行"]);
    expect(errors(standard({ head: [SESSION] }))).toEqual(["头部缺少「场景：」行"]);
    expect(errors(standard({ head: ["场景：杂项", SESSION] }))).toEqual(["未知的场景「杂项」，可选：界面、工具行为、契约与状态、时序与并发、规则与配置、基础设施"]);
    expect(errors(standard({ head: ["角色：owner", "场景：工具行为", SESSION] }))).toEqual(["头部只能写 「场景：」「Session：」「现场包：」 这几行，不写「角色：」"]);
    expect(errors(standard({ role: "迁移", head: ["场景：工具行为", SESSION] }), true)).toEqual(["头部缺少「角色：」行"]);
    expect(errors(standard({ head: ["场景：工具行为", "Session：claude abc"] }))).toEqual(["Session「claude abc」格式无效，应写成「<omp|agy|claude|codex> <会话 id>」"]);
    expect(errors(standard({ head: ["场景：工具行为", "Session：unknown 01a2426c-b9b9-732e-a936-0f577e60011f"] }))).toEqual([
      "Session「unknown 01a2426c-b9b9-732e-a936-0f577e60011f」格式无效，应写成「<omp|agy|claude|codex> <会话 id>」",
    ]);
    for (const h of ["omp", "agy", "claude", "codex"]) {
      expect(errors(standard({ head: ["场景：工具行为", `Session：${h} 7964c7d5-0f7e-4c83-b6cd-961b6d18f5b0`] }))).toEqual([]);
    }
    const bundle = "现场包：https://s3.237575.xyz/gh-issue/scenes/" + "a".repeat(64) + ".tar.gz";
    expect(errors(standard({ head: ["场景：工具行为", SESSION, bundle] }))).toEqual([]);
    expect(errors(standard({ role: "迁移", head: ["角色：迁移", "场景：工具行为", SESSION, bundle] }), true)).toEqual(["头部只能写 「角色：」「场景：」「Session：」 这几行，不写「现场包：」"]);
  });

  test("every observation names its entry, what was seen and what should have been, with the record itself", () => {
    expect(errors(standard({ observation: ["用户说导出很慢。"] }))).toEqual(["现场至少要有一条「### 观察 N」：写入口、看到、本该，并带原样记录"]);
    expect(errors(standard({ observation: ["### 观察 1", "- 入口：导出", "- 看到：用了 4 分钟，见 https://example.com/run/1", "- 本该：几秒内完成"] }))).toEqual([
      "观察 1 没有原样记录：引用当时的原文（引用块、代码块或行内代码）或贴图",
    ]);
    expect(errors(standard({ observation: ["### 观察 1", "- 入口：导出", "  > 导出 3 万行用了 4 分钟"] }))).toEqual(["观察 1 缺少「- 看到：…」", "观察 1 缺少「- 本该：…」"]);
    expect(errors(standard({ observation: [...OBSERVATION, "### 背景", "x"] }))).toContain("现场的小节只能是「### 观察 N」，不是「### 背景」");
    expect(errors(standard({ observation: ["### 观察 1", "- 入口：导出", "- 看到：", "", "  ```", "  exported 30000 rows in 241s", "  ```", "", "- 本该：几秒内完成"] }))).toEqual([]);
    expect(errors(standard({ observation: ["### 观察 1", "- 入口：导出", "- 看到：", "", "- 本该：几秒内完成", "  > 导出 3 万行用了 4 分钟"] }))).toEqual(["观察 1 缺少「- 看到：…」"]);
  });

  test("an interface observation carries a picture", () => {
    expect(errors(standard({ scene: "界面" }))).toEqual(["观察 1 没有图：界面场景的每条观察都要贴图"]);
    expect(errors(standard({ scene: "界面", observation: [...OBSERVATION, "![预览](https://github.com/user-attachments/assets/x)"] }))).toEqual([]);
  });

  test("dependencies point upstream only: Blocks is refused, a follower depends on its owner", () => {
    expect(errors(standard({ role: "owner", deps: ["- Depends on: 无", "- Blocks: #13"] }), true)).toEqual(["不写 Blocks：依赖只由下游 issue 的 Depends on 表达，发布时不回填上游"]);
    expect(errors(standard({ role: "跟随", deps: ["- Depends on: 无"] }), true)).toEqual(["跟随的 child 要 Depends on 它所跟随的 owner child"]);
    expect(errors(standard({ role: "owner", deps: ["- Depends on: not a ref"] }), true)).toContain("Depends on「not a ref」没有可解析的 issue 引用");
  });

  test("every result carries a kind tag, and without one no evidence can be planned", () => {
    const text = standard({ outcomes: ["- 结果 1 [改]：a", "- 结果 2：b", "- 结果 3 [修]：c"] });
    expect(errors(text)).toEqual(["结果 2 要标类型：[改]、[新]、[删] 或 [保持]", "结果 3 要标类型：[改]、[新]、[删] 或 [保持]（现在是 [修]）"]);
    expect(parseIssue(text, { repo, hasParent: false }).value).toBeNull();
  });

  test("a contract error in the layout leaves the body usable for delivery", () => {
    const legacy = standard({ head: [] }).replace("## 原始意图\nx\n", "");
    expect(errors(legacy).length).toBeGreaterThan(0);
    expect(parseIssue(legacy, { repo, hasParent: false }).value?.kind).toBe("standard");
  });

  test("results parse their kind, and only an integration issue names children a result passes through", () => {
    const body = standardBody(standard({ outcomes: ["- 结果 1 [新]：a", "- 结果 2 [保持]：b"] }));
    expect(body.outcomes.map((o) => [o.id, o.kind, o.text])).toEqual([[1, "新", "a"], [2, "保持", "b"]]);
    expect(errors(standard({ outcomes: ["- 结果 1 [改]；经由 #12：a"] }))).toEqual(["结果 1：只有总体验收 issue 的结果写「经由」"]);
  });

  test("a result's digest follows its wording, sub-bullets included, and nothing else in the body", () => {
    const digest = (text: string) => standardBody(text).outcomes[0]?.digest;
    const base = standard({ outcomes: ["- 结果 1 [改]：拒绝非法输入", "  - 401：提示重新登录"] });
    expect(digest(base.replace("## 目标\nx", "## 目标\n改写了目标"))).toBe(digest(base));
    expect(digest(base.replace("提示重新登录", "跳转登录页"))).not.toBe(digest(base));
    expect(digest(base.replace("[改]", "[新]"))).not.toBe(digest(base));
  });

  test("a standalone issue must be e2e; a tree child never is, and only an owner may take the thinnest entry", () => {
    expect(errors(standard({ form: "集成" }))).toContain("不在 issue 树里的 issue 只能是 e2e（当前 集成）：没有总体验收接手");
    expect(errors(standard({ role: "owner", form: "最薄入口" }), true)).toEqual([]);
    expect(errors(standard({ role: "owner", form: "e2e" }), true)).toEqual(["树内 child 不做 e2e：选 集成 或 最薄入口，功能 e2e 由总体验收 issue 在中转分支上做"]);
    expect(errors(standard({ role: "迁移", form: "最薄入口" }), true)).toEqual(["角色 迁移 的测试形态是 集成（当前 最薄入口）"]);
  });

  test("iac and agent-config have no thinnest entry, so an owner on them is 集成", () => {
    expect(errors(standard({ role: "owner", faces: ["iac"], form: "集成" }), true)).toEqual([]);
    expect(errors(standard({ role: "owner", faces: ["agent-config"], form: "最薄入口" }), true)).toContain("面 agent-config 不允许测试形态 最薄入口，可选：e2e、集成");
  });

  test("crossing families needs a packaging reason, and is still warned", () => {
    expect(errors(standard({ faces: ["gui", "iac"] }))).toContain("打包 issue：跨 应用/基础设施，必须写「打包理由：…」；跨 repo 的组合必须拆分");
    const packed = standard({ faces: ["gui", "iac"], extraScope: "打包理由：同一 repo 内的路由与页面必须一起上线" });
    expect(errors(packed)).toEqual([]);
    expect(warnings(packed)).toContain("打包 issue：跨 应用/基础设施，不推荐，应拆分");
  });

  test("integration results must name the children they pass through, and the issue lives in a tree", () => {
    const text = integrationText(["acme/app#12", "acme/infra#40"], "#12 acme/infra#40", "#12, acme/infra#40").replace("提交后可读", "提交后可读\n- 结果 2 [新]：缺经由");
    const parsed = parseIssue(text, { repo, hasParent: true });
    const body = parsed.value;
    expect(body?.kind).toBe("integration");
    const outcomes: readonly TypedOutcome[] = body?.kind === "integration" ? body.outcomes : [];
    expect(outcomes[0]?.via.map((r) => `${r.repo.name}#${r.number}`)).toEqual(["app#12", "infra#40"]);
    expect(parsed.diagnostics.map((d) => d.message)).toEqual(["结果 2 缺少「经由」：总体验收的每条结果写明经过哪些 child"]);
    expect(errors(integrationText(["#12"], "#12", "#12"))).toContain("总体验收 issue 只在树里：挂到树根下");
  });

  test("a no-code issue lists exact paths, never globs, and its results carry no kind", () => {
    const text = (outcome: string) =>
      ["类型：无代码变更", SESSION, "## 原始意图", "x", "## 现场", "### 观察 1", "- 入口：读 docs/a.md", "- 看到：", "  > 旧说法", "- 本该：新说法", "## 目标", "x", "## 范围", "- docs/a.md", "- docs/*.md", "## 预期结果", outcome, "## 范围边界", "x"].join("\n");
    expect(errors(text("- 结果 1：x"))).toEqual(["范围「docs/*.md」含通配符；无代码变更 issue 只列确切路径"]);
    expect(errors(text("- 结果 1 [改]：x"))).toContain("结果 1：无代码变更 issue 的结果不标类型，也不写「经由」");
  });

  test("the context names the code repo and the anchors, and nothing else", () => {
    expect(errors(standard({ context: ["- **Repo**: not-a-repo", "- **Anchors**: x"] }))).toEqual(["上下文 **Repo**「not-a-repo」格式无效，应写成 owner/repo"]);
    expect(errors(standard({ context: ["- **Repo**: acme/app", "- **Anchors**: x", "- **Conventions**: y"] }))).toEqual(["上下文只写「- **Repo**: owner/repo」和「- **Anchors**: …」两行"]);
  });
});

describe("tree root contract", () => {
  test("each shape has its own closed template", () => {
    for (const shape of ["根因扩散", "外部变更", "新能力", "发现成组", "追溯"]) expect([shape, rootErrors(rootText(shape))]).toEqual([shape, []]);
    expect(rootErrors(`${rootText("外部变更")}\n## 契约\nx`)).toEqual(["「## 契约」不在这份模板里：这份模板的段落是 原始意图、现场、原因、范围、不在范围内、依赖关系"]);
    expect(rootErrors(`${rootText("根因扩散")}\n## 总体验收\nacme/app#9`)).toHaveLength(1);
  });

  test("non-retroactive root shapes accept optional trailing 依赖关系 while 追溯 rejects it", () => {
    for (const shape of ["根因扩散", "外部变更", "新能力", "发现成组"]) {
      const parsed = parseRoot(`${rootText(shape)}\n## 依赖关系\n- Depends on: ext/lib#5`, repo);
      expect(parsed.diagnostics).toEqual([]);
      expect(parsed.value?.deps.dependsOn).toEqual([{ repo: { owner: "ext", name: "lib" }, number: 5 }]);
    }
    const misplaced = rootText("发现成组").replace("## 不在范围内", "## 依赖关系\n- Depends on: ext/lib#5\n## 不在范围内");
    expect(rootErrors(misplaced)).toEqual(["段落顺序应为 原始意图 → 现场 → 守则 → 范围 → 不在范围内 → 依赖关系"]);
    const retroactive = parseRoot(`${rootText("追溯")}\n## 依赖关系\n- Depends on: ext/lib#5`, repo);
    expect(retroactive.diagnostics.map((d) => d.message)).toEqual(["「## 依赖关系」不在这份模板里：这份模板的段落是 原始意图、范围、时间线"]);
    expect(retroactive.value?.deps.dependsOn).toEqual([]);
  });

  test("the root never names its children's numbers, so it is never edited after publishing", () => {
    expect(rootErrors(rootText("根因扩散", ["- 参数归一化入口：acme/app#3"]))).toEqual(["树根的范围按责任单元列 child，不写 issue 编号：child 以 sub-issue 关系挂到树根，树根发布后不再回填"]);
    expect(rootErrors(rootText("追溯", ["- 已合入 acme/app#3"]))).toEqual([]);
  });

  test("a root without a shape is refused", () => {
    expect(rootErrors(rootText("根因扩散").replace("树形：根因扩散", ""))).toEqual(["头部缺少「树形：」行"]);
  });
});

describe("tree check", () => {
  const node = (n: number, text: string) => ({ ref: { repo, number: n }, repo, label: `#${n}`, text });
  const treeErrors = (shape: string, children: [number, string][]) =>
    checkTree(node(1, rootText(shape)), children.map(([n, t]) => node(n, t)), (r) => `#${r.number}`).diagnostics.filter((d) => d.severity === "error").map((d) => `${d.where.split(" ")[0]} ${d.message}`);

  test("a root-cause tree has an owner, followers depend on it, and one integration covers every child", () => {
    expect(
      treeErrors("根因扩散", [
        [2, standard({ role: "owner" })],
        [3, standard({ role: "跟随", deps: ["- Depends on: #2"] })],
        [4, integrationText(["#2", "#3"], "#2 #3", "#2, #3")],
      ]),
    ).toEqual([]);
  });

  test("roles outside the shape, a follower without its owner, and a missing owner are errors", () => {
    expect(treeErrors("外部变更", [[2, standard({ role: "owner" })], [3, integrationText(["#2"], "#2", "#2")]])).toEqual(["#2 树形 外部变更 的 child 角色只能是 迁移（当前 owner）"]);
    expect(treeErrors("根因扩散", [[3, standard({ role: "跟随", deps: ["- Depends on: #9"] })], [4, integrationText(["#3"], "#3", "#3")]])).toEqual([
      "#3 跟随的 child 要 Depends on 本树的一个 owner child",
      "#1 树形 根因扩散 至少要有一个角色为 owner 的 child",
    ]);
  });

  test("the integration issue depends on and covers every implementation child", () => {
    expect(treeErrors("外部变更", [[2, standard({ role: "迁移" })], [3, standard({ role: "迁移" })], [4, integrationText(["#2"], "#2", "#2")]])).toEqual([
      "#4 Depends on 缺少 #3：总体验收要排在所有 child 之后",
      "#4 组合对象缺少 #3",
      "#4 #3 不在总体验收任何一条结果的「经由」里：每个实现 child 都要由某项功能 e2e 覆盖",
    ]);
  });

  test("a child whose own body has errors is reported once, not again as a stranger to the integration issue", () => {
    expect(treeErrors("根因扩散", [[2, standard({ role: "owner", form: "行为测试" })], [3, integrationText(["#2"], "#2", "#2")]])).toEqual([
      "#2 未知的测试形态「行为测试」，可选：e2e、集成、最薄入口",
    ]);
  });

  test("a retroactive tree checks only its root", () => {
    expect(treeErrors("追溯", [[2, "不合任何模板"]])).toEqual([]);
  });

  test("executable trees accept dynamically filed 发现 fix sub-issues without editing 总体验收, while keeping strict checks on 发现成组 and invalid roles", () => {
    for (const [shape, planned] of [
      ["新能力", [[2, standard({ role: "owner" })], [3, standard({ role: "跟随", deps: ["- Depends on: #2"] })]] as [number, string][]],
      ["根因扩散", [[2, standard({ role: "owner" })], [3, standard({ role: "跟随", deps: ["- Depends on: #2"] })]] as [number, string][]],
      ["外部变更", [[2, standard({ role: "迁移" })], [3, standard({ role: "迁移" })]] as [number, string][]],
    ] as const) {
      expect(
        treeErrors(shape, [
          ...planned,
          [4, integrationText(["#2", "#3"], "#2 #3", "#2, #3")],
          [5, standard({ role: "发现" })],
          [6, standard({ role: "发现", deps: ["- Depends on: #2"] })],
        ]),
      ).toEqual([]);
      expect(
        treeErrors(shape, [
          ...planned,
          [4, integrationText(["#2", "#3", "#5"], "#2 #3", "#2, #3")],
          [5, standard({ role: "发现" })],
        ]),
      ).toEqual([]);
    }

    expect(
      treeErrors("新能力", [
        [2, standard({ role: "owner" })],
        [3, integrationText(["#2"], "#2", "#2")],
        [4, standard({ role: "发现" }).replace("## 原因\nx\n", "")],
      ]),
    ).toEqual(["#4 缺少「## 原因」段"]);

    expect(
      treeErrors("外部变更", [
        [2, standard({ role: "owner" })],
        [3, integrationText(["#2"], "#2", "#2")],
        [4, standard({ role: "发现" })],
      ]),
    ).toEqual(["#2 树形 外部变更 的 child 角色只能是 迁移（当前 owner）"]);

    expect(
      treeErrors("发现成组", [
        [2, standard({ role: "发现" })],
        [3, standard({ role: "发现" })],
        [4, integrationText(["#2"], "#2", "#2")],
      ]),
    ).toEqual([
      "#4 Depends on 缺少 #3：总体验收要排在所有 child 之后",
      "#4 组合对象缺少 #3",
      "#4 #3 不在总体验收任何一条结果的「经由」里：每个实现 child 都要由某项功能 e2e 覆盖",
    ]);
  });

  test("isDynamicFindingChild distinguishes runtime dynamic findings from planned children and 发现成组", () => {
    const finding = standard({ role: "发现" });
    const owner = standard({ role: "owner" });
    expect(isDynamicFindingChild("根因扩散", "standard", finding)).toBe(true);
    expect(isDynamicFindingChild("新能力", "standard", finding)).toBe(true);
    expect(isDynamicFindingChild("外部变更", "standard", finding)).toBe(true);
    expect(isDynamicFindingChild("发现成组", "standard", finding)).toBe(false);
    expect(isDynamicFindingChild("追溯", "standard", finding)).toBe(false);
    expect(isDynamicFindingChild(null, "standard", finding)).toBe(false);
    expect(isDynamicFindingChild("根因扩散", "standard", owner)).toBe(false);
    expect(isDynamicFindingChild("根因扩散", "no-code", finding)).toBe(false);
    expect(isDynamicFindingChild("根因扩散", "integration", finding)).toBe(false);
  });

  test("checkTree rejects out-of-plan or Repo-mismatched dynamic 发现 children while accepting in-plan dynamic findings and cross-repo 发现成组", () => {
    const libRepo = { owner: "acme", name: "lib" };
    const otherRepo = { owner: "acme", name: "other" };
    const atRepo = (r: { owner: string; name: string }, n: number, text: string) => ({
      ref: { repo: r, number: n },
      repo: r,
      label: `${r.owner}/${r.name}#${n}`,
      text,
    });
    const ownerApp = atRepo(repo, 2, standard({ role: "owner", context: ["- **Repo**: acme/app", "- **Anchors**: a.ts"] }));
    const followerLib = atRepo(
      libRepo,
      3,
      standard({ role: "跟随", deps: ["- Depends on: acme/app#2"], context: ["- **Repo**: acme/lib", "- **Anchors**: b.ts"] }),
    );
    const integ = atRepo(repo, 4, integrationText(["acme/app#2", "acme/lib#3"], "acme/app#2 acme/lib#3", "acme/app#2, acme/lib#3"));
    const inPlanFinding = atRepo(libRepo, 5, standard({ role: "发现", context: ["- **Repo**: acme/lib", "- **Anchors**: c.ts"] }));
    const outOfPlanFinding = atRepo(otherRepo, 6, standard({ role: "发现", context: ["- **Repo**: acme/other", "- **Anchors**: d.ts"] }));
    const mismatchFinding = atRepo(repo, 7, standard({ role: "发现", context: ["- **Repo**: acme/lib", "- **Anchors**: e.ts"] }));

    const ok = checkTree(atRepo(repo, 1, rootText("根因扩散")), [ownerApp, followerLib, integ, inPlanFinding], (r) => `${r.repo.owner}/${r.repo.name}#${r.number}`);
    expect(ok.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const outOfPlan = checkTree(
      atRepo(repo, 1, rootText("根因扩散")),
      [ownerApp, followerLib, integ, outOfPlanFinding],
      (r) => `${r.repo.owner}/${r.repo.name}#${r.number}`,
    );
    expect(outOfPlan.diagnostics.filter((d) => d.severity === "error").map((d) => `${d.where} ${d.message}`)).toEqual([
      "acme/other#6 运行时动态发现单禁止跨仓挂入未计划仓库 acme/other（本树计划仓库：acme/app、acme/lib）",
    ]);

    const mismatch = checkTree(
      atRepo(repo, 1, rootText("根因扩散")),
      [ownerApp, followerLib, integ, mismatchFinding],
      (r) => `${r.repo.owner}/${r.repo.name}#${r.number}`,
    );
    expect(mismatch.diagnostics.filter((d) => d.severity === "error").map((d) => `${d.where} ${d.message}`)).toEqual([
      "acme/app#7 运行时动态发现单的上下文 **Repo**（acme/lib）必须与所在仓（acme/app）一致",
    ]);

    const groupedOther = atRepo(otherRepo, 8, standard({ role: "发现", context: ["- **Repo**: acme/other", "- **Anchors**: f.ts"] }));
    const groupedInteg = atRepo(repo, 9, integrationText(["acme/other#8"], "acme/other#8", "acme/other#8"));
    const groupedOk = checkTree(
      atRepo(repo, 1, rootText("发现成组")),
      [groupedOther, groupedInteg],
      (r) => `${r.repo.owner}/${r.repo.name}#${r.number}`,
    );
    expect(groupedOk.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
  });
});

describe("draft lint", () => {
  test("a draft tree resolves {name} placeholders between files and reports problems in those names", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghc-draft-"));
    writeFileSync(join(dir, "root.md"), rootText("根因扩散"));
    writeFileSync(join(dir, "core.md"), standard({ role: "owner" }).replace("acme/app#1 原始意图", "{root} 原始意图"));
    writeFileSync(join(dir, "plugin.md"), standard({ role: "跟随", deps: ["- Depends on: {core}"] }));
    writeFileSync(join(dir, "accept.md"), integrationText(["{core}", "{plugin}"], "{core}", "{core}, {plugin}"));
    const res = await summarizeDraftDir(dir, repo);
    expect(res.diagnostics.filter((d) => d.severity === "error").map((d) => `${d.where.split(" ")[0]} ${d.message}`)).toEqual([
      "accept.md {plugin} 不在总体验收任何一条结果的「经由」里：每个实现 child 都要由某项功能 e2e 覆盖",
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("a single child draft lints offline with its placeholders standing for unpublished issues", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ghc-draft-"));
    const file = join(dir, "plugin.md");
    writeFileSync(file, standard({ role: "跟随", deps: ["- Depends on: {core}", "- Blocks: {accept}"] }));
    const res = await summarizeDraftFile(file, repo, true);
    expect(res.diagnostics.map((d) => d.message)).toEqual(["不写 Blocks：依赖只由下游 issue 的 Depends on 表达，发布时不回填上游"]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("lint of a single issue root", () => {
  const at = (number: number): Ref => ({ repo, number });
  const sub = (number: number) => ({ ref: at(number), state: "OPEN" as const, title: "fix" });
  const NO_CODE = [
    "类型：无代码变更",
    SESSION,
    "## 原始意图",
    "x",
    "## 现场",
    "### 观察 1",
    "- 入口：读 docs/a.md",
    "- 看到：",
    "  > 旧说法",
    "- 本该：新说法",
    "## 目标",
    "x",
    "## 范围",
    "- docs/a.md",
    "## 预期结果",
    "- 结果 1：x",
    "## 范围边界",
    "x",
  ].join("\n");

  test("a standard or no-code issue with sub-issues lints as a standalone issue; only the tree template makes a root", () => {
    for (const [text, kind] of [[standard(), "standard"], [NO_CODE, "no-code"]] as const) {
      const res = summarizeIssue(issueData(text, { subIssues: [sub(8), sub(9)] }), true);
      expect([res.subkind, res.checked[0], res.diagnostics]).toEqual([kind, "独立", []]);
    }
    const tree = summarizeIssue(issueData(rootText("根因扩散")), true);
    expect([tree.subkind, tree.diagnostics]).toEqual(["root", []]);
  });

  test("summarizeIssue reports an error when a single-issue root carries cross-repo sub-issues", () => {
    const crossSub = { ref: { repo: { owner: "acme", name: "other" }, number: 19 }, state: "OPEN" as const, title: "upstream bug" };
    const res = summarizeIssue(issueData(standard(), { subIssues: [sub(8), crossSub] }), true);
    const errs = res.diagnostics.filter((d) => d.severity === "error");
    expect(errs).toHaveLength(1);
    expect(errs[0]?.where).toBe("acme/other#19");
    expect(errs[0]?.message).toContain("禁止挂载跨仓 sub-issue");
  });

  test("a discovery child hanging under a single issue root lints as a child without looking at the parent's template", () => {
    const res = summarizeIssue(issueData(standard({ role: "发现" }), { ref: at(8), parent: at(7) }), true);
    expect([res.subkind, res.checked[0], res.diagnostics]).toEqual(["standard", "child 发现", []]);
  });

  test("lint --tree refuses a single issue root as not a tree root and still checks a real tree", async () => {
    const single = issueData(standard(), { subIssues: [sub(8)] });
    const refused = await summarizeTree(single.ref, { getIssue: async () => single });
    expect(refused.diagnostics.map((d) => [d.severity, d.message.includes("不是树根")])).toEqual([["error", true]]);

    const tree = issueData(rootText("根因扩散"), { subIssues: [sub(8)] });
    const child = issueData(standard({ role: "owner" }), { ref: at(8), parent: at(7) });
    const checked = await summarizeTree(tree.ref, { getIssue: async (r) => (r.number === 7 ? tree : child) });
    expect(checked.checked).toContain("1 个 child 正文");
    expect(checked.diagnostics.some((d) => d.message.includes("不是树根"))).toBe(false);
  });
});

const DEPLOY = ["## 部署", "- **执行边界**: apps/registry", "- **影响**: registry 重启约 10 秒", "- **回滚**: 恢复上一个镜像 digest 后重新 apply"];
const infra = (acceptance: readonly string[] | null, deploy: readonly string[] = DEPLOY): string =>
  [
    standard({ scene: "基础设施", faces: ["iac"], outcomes: ["- 结果 1 [改]：registry 运行新镜像"] }),
    ...deploy,
    ...(acceptance === null ? [] : ["## 服务验收", ...acceptance]),
  ].join("\n");
const ACCEPT_TWO = ["- 验收 1：registry：开发者 docker pull 一个镜像，拉取成功", "- 验收 2：keycloak：用户登录控制台，看到首页"];

describe("infrastructure issues", () => {
  const draftErrors = (text: string, hasParent = false) =>
    parseIssue(text, { repo, hasParent, draft: true }).diagnostics.filter((d) => d.severity === "error").map((d) => d.message);

  test("each affected service is one acceptance; an issue affecting none states why", () => {
    expect(draftErrors(infra(ACCEPT_TWO))).toEqual([]);
    expect(standardBody(infra(ACCEPT_TWO)).acceptances.map((a) => [a.id, a.service])).toEqual([[1, "registry"], [2, "keycloak"]]);
    expect(draftErrors(infra(["无：只改标签，没有服务经过它"]))).toEqual([]);
    expect(standardBody(infra(["无：只改标签，没有服务经过它"])).acceptances).toEqual([]);
  });

  test("an acceptance that cannot be read invalidates the issue instead of dropping what it owes", () => {
    for (const bad of [["- registry 可用"], ["- 验收 1：registry"], ["无："], ["registry 可用"], ["- 验收 1：a：b", "- 验收 1：c：d"], ["无：没有", "- 验收 1：a：b"]]) {
      expect([bad, errors(infra(bad)).length]).toEqual([bad, 1]);
      expect(parseIssue(infra(bad), { repo, hasParent: false }).value).toBeNull();
    }
  });

  test("a draft without the deployment sections is refused; an issue published before them only gets warnings", () => {
    const old = standard({ scene: "基础设施", faces: ["iac"] });
    expect(draftErrors(old)).toEqual(["缺少「## 部署」段", "缺少「## 服务验收」段"]);
    expect(errors(old)).toEqual([]);
    expect(warnings(old)).toHaveLength(2);
    expect(standardBody(old).acceptances).toEqual([]);
    expect(draftErrors(infra(ACCEPT_TWO, ["## 部署", "- **执行边界**: x"]))).toEqual(["部署缺少「- **影响**: …」", "部署缺少「- **回滚**: …」"]);
    expect(errors(`${standard()}\n${DEPLOY.join("\n")}`)[0]).toContain("不在这份模板里");
  });

  test("in a tree the child states its deployment and the integration issue accepts the services", () => {
    const child = standard({ role: "迁移", scene: "基础设施", faces: ["iac"] });
    expect(draftErrors(`${child}\n${DEPLOY.join("\n")}`, true)).toEqual([]);
    expect(draftErrors(`${child}\n${DEPLOY.join("\n")}\n## 服务验收\n${ACCEPT_TWO[0]}`, true)[0]).toContain("不在这份模板里");
    const integ = integrationText(["#2"], "#2", "#2").replace("- gui", "- iac");
    expect(draftErrors(integ, true)).toEqual(["缺少「## 服务验收」段"]);
    expect(errors(integ, true)).toEqual([]);
    expect(draftErrors(integ.replace("## 依赖关系", `## 服务验收\n${ACCEPT_TWO[0]}\n## 依赖关系`), true)).toEqual([]);
    expect(draftErrors(integrationText(["#2"], "#2", "#2"), true)).toEqual([]);
  });

  test("a draft file is linted as a draft", async () => {
    const path = join(root, "infra-draft.md");
    writeFileSync(path, standard({ scene: "基础设施", faces: ["iac"] }));
    const res = await summarizeDraftFile(path, repo, false);
    expect(res.diagnostics.filter((d) => d.severity === "error")).toHaveLength(2);
    expect(summarizeIssue(issueData(standard({ scene: "基础设施", faces: ["iac"] })), true).diagnostics.every((d) => d.severity === "warn")).toBe(true);
  });
});

describe("issue context", () => {
  test("dependency lines other than Depends on are rejected", () => {
    const badDeps = standard({ role: "owner", deps: ["- Depends on: 无", "- 其他条目"] });
    expect(errors(badDeps, true)).toEqual(["依赖关系条目「其他条目」无法识别，只写「- Depends on: …」"]);
  });
});

describe("evidence requirements", () => {
  test("no face owes a before step: the changed product is observed at its new behaviour only", () => {
    const steps: string[] = FACES.flatMap((face) => requirementFor(face).steps.map((s) => s.step));
    expect(steps.length).toBeGreaterThan(0);
    expect(steps).not.toContain("before");
  });

  test("iac owes an ordered preview, apply and readback", () => {
    expect(requirementFor("iac")).toEqual({
      steps: [
        { step: "preview", needsImage: false },
        { step: "apply", needsImage: false },
        { step: "readback", needsImage: false },
      ],
      ordered: true,
    });
  });

  test("gui needs an image of the result", () => {
    expect(requirementFor("gui")).toEqual({ steps: [{ step: "after", needsImage: true }], ordered: false });
  });

  test("a step may be omitted only when its face owes exactly one", () => {
    expect(defaultStep("gui")).toBe("after");
    expect(defaultStep("cli")).toBe("run");
    expect(defaultStep("service")).toBeNull();
    expect(defaultStep("data")).toBeNull();
  });

  test("the changed and preserved templates no longer promise a before/after pair", () => {
    expect(templateOf("改")).toBe("改功能");
    expect(templateOf("保持")).toBe("保持不变");
    expect(templateOf("新")).toBe("新功能");
    expect(templateOf("删")).toBe("删功能");
  });
});

const root = mkdtempSync(join(tmpdir(), "ghc-contract-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

let repoCount = 0;

/** A fresh repo under the temporary root: `main` holds `files`, origin looks like the fixture repo. */
function newRepo(files: Record<string, string> = { "a.txt": "1\n" }): { dir: string; first: string } {
  const dir = join(root, `repo${repoCount++}`);
  mkdirSync(dir);
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "remote", "add", "origin", "https://github.com/acme/app.git");
  return { dir, first: commit(dir, files) };
}

/** Commit the given files (path → content) on the current branch; returns the new HEAD. */
function commit(dir: string, files: Record<string, string>): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "c");
  return git(dir, "rev-parse", "HEAD");
}

describe("patch identity", () => {
  test("a clean rebase onto an advanced base keeps the patch id", async () => {
    const { dir } = newRepo({ "a.txt": "1\n", "c.txt": "1\n" });
    git(dir, "checkout", "-b", "work");
    commit(dir, { "a.txt": "2\n" });
    const before = await localPatchId(dir, "main");
    expect(before).not.toBe(EMPTY_PATCH);
    git(dir, "checkout", "main");
    commit(dir, { "c.txt": "2\n" });
    git(dir, "checkout", "work");
    const r = await rebaseOnto(dir, "main");
    if (r.kind !== "rebased") throw new Error(`expected a rebase, got ${r.kind}`);
    expect(r.oldPatch).toBe(before);
    expect(r.newPatch).toBe(before);
    expect(r.newHead).not.toBe(r.oldHead);
  });

  test("editing an own hunk changes the patch id", async () => {
    const { dir } = newRepo({ "a.txt": "1\n", "c.txt": "1\n" });
    git(dir, "checkout", "-b", "work");
    commit(dir, { "a.txt": "2\n" });
    const before = await localPatchId(dir, "main");
    git(dir, "checkout", "main");
    commit(dir, { "c.txt": "2\n" });
    git(dir, "checkout", "work");
    const r = await rebaseOnto(dir, "main");
    if (r.kind !== "rebased") throw new Error(`expected a rebase, got ${r.kind}`);
    commit(dir, { "a.txt": "3\n" });
    const after = await localPatchId(dir, "main");
    expect(after).not.toBe(before);
    expect(after).not.toBe(r.newPatch);
  });

  test("a checkout already on its base, and an empty diff, are the fixed empty patch", async () => {
    const { dir } = newRepo();
    expect(await localPatchId(dir, "main")).toBe(EMPTY_PATCH);
    expect(await patchIdOfDiff("")).toBe(EMPTY_PATCH);
    expect(await patchIdOfDiff(" \n\t\n")).toBe(EMPTY_PATCH);
    expect(EMPTY_PATCH).toBe("0".repeat(40));
  });

  test("a conflicting rebase reports the files, aborts, and leaves HEAD untouched with no merge commit", async () => {
    const { dir } = newRepo({ "a.txt": "base\n" });
    git(dir, "checkout", "-b", "work");
    const workHead = commit(dir, { "a.txt": "work\n" });
    git(dir, "checkout", "main");
    commit(dir, { "a.txt": "main\n" });
    git(dir, "checkout", "work");
    const r = await rebaseOnto(dir, "main");
    expect(r).toEqual({ kind: "conflict", files: ["a.txt"] });
    expect(git(dir, "rev-parse", "HEAD")).toBe(workHead);
    expect(git(dir, "rev-parse", "--abbrev-ref", "HEAD")).toBe("work");
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(git(dir, "rev-list", "--count", "--merges", "HEAD")).toBe("0");
    expect(git(dir, "rev-list", "--count", "HEAD")).toBe("2");
  });

  test("localPatchId and localPatchIds ignore user git diff config overrides", async () => {
    const content = Array.from({ length: 12 }, (_, i) => `line-${i}`).join("\n") + "\n";
    const { dir } = newRepo({ "orig.txt": content });
    git(dir, "checkout", "-b", "work");
    rmSync(join(dir, "orig.txt"));
    writeFileSync(join(dir, "moved.txt"), content.replace("line-5", "line-5-edited"));
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "move and edit");
    const baseline = await localPatchIds(dir, "main");
    const baselineSingle = await localPatchId(dir, "main");
    expect(baselineSingle).toBe(baseline.patchId);

    git(dir, "config", "diff.algorithm", "histogram");
    git(dir, "config", "diff.renames", "copies");
    git(dir, "config", "diff.noprefix", "true");

    const withConfig = await localPatchIds(dir, "main");
    const withConfigSingle = await localPatchId(dir, "main");
    expect(withConfig).toEqual(baseline);
    expect(withConfigSingle).toBe(baseline.patchId);
  });

  test("checkoutPatch refreshes origin base ref before computing patchId and falls back with warning when offline", async () => {
    const bare = join(root, `bare-${Math.random().toString(36).slice(2, 8)}.git`);
    mkdirSync(bare, { recursive: true });
    git(bare, "init", "--bare", "-b", "main");
    const seedDir = join(root, `seed-${Math.random().toString(36).slice(2, 8)}`);
    mkdirSync(seedDir, { recursive: true });
    git(seedDir, "init", "-b", "main");
    commit(seedDir, { "a.txt": "base\n", "b.txt": "b1\n" });
    git(seedDir, "remote", "add", "origin", bare);
    git(seedDir, "push", "-u", "origin", "main");

    const workDir = join(root, `work-${Math.random().toString(36).slice(2, 8)}`);
    Bun.spawnSync(["git", "clone", "-q", bare, workDir]);
    git(workDir, "config", "user.email", "t@example.com");
    git(workDir, "config", "user.name", "t");
    git(workDir, "checkout", "-b", "feat");
    commit(workDir, { "a.txt": "feat\n" });

    commit(seedDir, { "b.txt": "b2\n" });
    git(seedDir, "push", "origin", "main");
    const remoteMainTip = git(seedDir, "rev-parse", "HEAD");
    expect(git(workDir, "rev-parse", "origin/main")).not.toBe(remoteMainTip);

    const refreshed = await checkoutPatch(workDir, null);
    expect(refreshed.warning).toBeNull();
    expect(refreshed.patchId).not.toBeNull();
    expect(refreshed.patchIdU0).not.toBeNull();
    expect(git(workDir, "rev-parse", "origin/main")).toBe(remoteMainTip);

    git(workDir, "remote", "set-url", "origin", join(root, "nonexistent-remote.git"));
    const offline = await checkoutPatch(workDir, null);
    expect(offline.warning).toContain("刷新远端基准分支 origin/main 失败");
    expect(offline.patchId).toBe(refreshed.patchId);
    expect(offline.patchIdU0).toBe(refreshed.patchIdU0);

    git(workDir, "update-ref", "-d", "refs/remotes/origin/main");
    const missing = await checkoutPatch(workDir, null);
    expect(missing.patchId).toBeNull();
    expect(missing.patchIdU0).toBeNull();
    expect(missing.warning).toContain("缺少远端基准分支 origin/main");
  });
});

const issueData = (body = "", over: Partial<IssueData> = {}): IssueData => ({
  ref: { repo, number: 7 },
  nodeId: "I_test",
  title: "t",
  state: "OPEN",
  stateReason: null,
  body,
  createdAt: "2026-11-01T00:00:00Z",
  bodyRev: "2026-11-02T00:00:00Z",
  url: "https://github.com/acme/app/issues/7",
  parent: null,
  subIssues: [],
  comments: [],
  labels: [GHC_LABEL],
  ...over,
});

const HEAD = "a".repeat(40);
const H2 = "c".repeat(40);
const P1 = "1".repeat(40);
const P2 = "2".repeat(40);
const TRANSIT = "tree/acme-app-7";

const prData = (over: Partial<PrData> = {}): PrData => ({
  ref: { repo, number: 77 },
  title: "p",
  state: "OPEN",
  isDraft: false,
  body: "Closes acme/app#7",
  url: "u",
  headRefOid: HEAD,
  headRefName: "fix/7",
  headRepo: repo,
  baseRefName: "tree/acme-app-1",
  baseRefOid: "b".repeat(40),
  mergeable: "MERGEABLE",
  defaultBranch: "main",
  checks: [],
  closingIssues: [],
  files: [],
  commits: [],
  comments: [],
  labels: [GHC_LABEL],
  ...over,
});

const comment = (id: number, createdAt: string, body: string): Comment => ({ id, author: "r", createdAt, url: `u${id}`, body });

function recordFor(o: TypedOutcome, over: Partial<ResultRecord> = {}): ResultRecord {
  return {
    id: "r1",
    issue: "acme/app#7",
    results: [{ id: o.id, digest: o.digest }],
    face: "cli",
    kind: o.kind,
    step: "run",
    shows: "输出第二行出现 `new_field`",
    operated: "采证者在终端运行 app run，输出里的 new_field: 3 即本次操作的结果",
    capture: { kind: "run", command: "app run | grep `x`", shell: "/bin/zsh", cwd: "/w", completion: { kind: "exited", code: 0 }, stdoutLines: 1, stderrLines: 0, quotes: ["new_field: 3"] },
    startedAt: "2026-11-03T00:00:00.000Z",
    endedAt: "2026-11-03T00:00:01.500Z",
    checkouts: [{ repo: "acme/app", path: "/w", head: HEAD, patchId: null, cleanBefore: true, cleanAfter: true }],
    attachments: [],
    ...over,
  };
}

const localMode = (dir: string) => ({ kind: "local" as const, checkout: { path: dir, repo }, baseRef: "main" });

const checkLocal = async (dir: string, text: string, records: readonly EvidenceRecord[]): Promise<CheckResult> => {
  const body = standardBody(text);
  return checkEvidence(issueData(text), body, records, localMode(dir));
};

describe("evidence check", () => {
  // Integration mode judges records without a checkout: every face falls back to records.
  const mode = { kind: "integration" as const, merges: [] };
  const check = (text: string, records: (body: Extract<IssueBody, { kind: "standard" }>) => EvidenceRecord[]): Promise<CheckResult> => {
    const body = standardBody(text);
    return checkEvidence(issueData(text), body, records(body), mode);
  };

  test("a run record without a verified quote proves nothing", async () => {
    const r = await check(standard({ outcomes: ["- 结果 1 [新]：a"] }), (b) => {
      const rec = recordFor(firstOutcome(b));
      return [{ ...rec, capture: rec.capture.kind === "run" ? { ...rec.capture, quotes: [] } : rec.capture }];
    });
    expect(r.complete).toBe(false);
    expect(describeCheck(r)).toContain("记录没有引文：用 --quote 引用输出里能看出结果的原文重新采集");
  });

  test("a record whose collector did not prove a real operation proves nothing", async () => {
    const r = await check(standard({ outcomes: ["- 结果 1 [新]：a"] }), (b) => [recordFor(firstOutcome(b), { operated: null })]);
    expect(r.complete).toBe(false);
    expect(describeCheck(r)).toContain("记录没有真实操作自证");
  });

  test("a quote matches the output verbatim up to whitespace and colour codes, nothing looser", () => {
    const output = "\u001b[32mok\u001b[0m  field:\n   3 rows\n";
    expect(missingQuotes(output, ["ok field: 3 rows"])).toEqual([]);
    expect(missingQuotes(output, ["ok field: 4 rows", "   "])).toEqual(["ok field: 4 rows", "   "]);
  });

  test("a record proves the result it was taken for", async () => {
    const r = await check(standard({ outcomes: ["- 结果 1 [新]：a"] }), (b) => [recordFor(firstOutcome(b))]);
    expect(r.complete).toBe(true);
  });

  test("rewording a result makes its evidence stale; rewording another part of the issue does not", async () => {
    const before = standard({ outcomes: ["- 结果 1 [新]：a"] });
    const taken = recordFor(firstOutcome(standardBody(before)));
    const reworded = await check(before.replace("：a", "：b"), () => [taken]);
    const newDigest = standardBody(before.replace("：a", "：b")).outcomes[0]?.digest ?? "";
    expect(reworded.outcomes[0]?.proof).toEqual({
      kind: "records",
      steps: [
        {
          rule: { step: "run", needsImage: false },
          status: {
            kind: "stale",
            reason: `结果 1 的文字在采集之后改过（采集摘要 ${taken.results[0]?.digest}，当前 ${newDigest}）`,
            staleReason: { kind: "outcome_reworded", expectedDigest: newDigest, recordedDigest: taken.results[0]?.digest ?? null },
            record: taken,
          },
        },
      ],
      orderProblem: null,
    });
    const elsewhere = await check(before.replace("## 目标\nx", "## 目标\n另一种说法"), () => [taken]);
    expect(elsewhere.complete).toBe(true);
  });

  test("the collector's kind decides the template when it differs from the issue's tag", async () => {
    const r = await check(standard({ faces: ["service"], outcomes: ["- 结果 1 [改]：a"] }), (b) => [
      recordFor(firstOutcome(b), { face: "service", kind: "新", step: "request" }),
    ]);
    expect(r.outcomes[0]?.kind).toBe("新");
    const proof = r.outcomes[0]?.proof;
    expect(proof?.kind).toBe("records");
    expect(proof !== undefined && proof.kind === "records" ? proof.steps.map((s) => `${s.rule.step}:${s.status.kind}`) : null).toEqual(["request:linked", "log:missing"]);
  });

  test("a declared face nothing was observed through keeps the evidence incomplete", async () => {
    const r = await check(standard({ faces: ["cli", "library"], outcomes: ["- 结果 1 [新]：a"] }), (b) => [recordFor(firstOutcome(b))]);
    expect(r.unseenFaces).toEqual(["library"]);
    expect(r.complete).toBe(false);
    expect(r.reasons).toContain("声明的面 library 没有任何结果经它观察");
    const textOut = describeCheck(r);
    expect(textOut).toContain("未通过（1/1 条结果齐全）");
    expect(textOut).toContain("未通过原因：");
    expect(textOut).toContain("下一步：");
  });

  test("empty scope faces or empty outcomes never fail silently as 0/0", async () => {
    const bodyNoFaces: Extract<IssueBody, { kind: "standard" }> = {
      ...standardBody(standard({ faces: ["cli"], outcomes: ["- 结果 1 [新]：a"] })),
      scope: { faces: [], packReason: null },
    };
    const noFaces = await checkEvidence(issueData(standard()), bodyNoFaces, [], mode);
    expect(noFaces.complete).toBe(false);
    expect(noFaces.skippedOutcomes.length).toBe(1);
    expect(noFaces.reasons.length).toBeGreaterThan(0);
    expect(describeCheck(noFaces)).toContain("未通过（0/1 条结果齐全）");
    expect(describeCheck(noFaces)).toContain("未通过原因：");

    const bodyNoOutcomes: Extract<IssueBody, { kind: "standard" }> = {
      ...standardBody(standard()),
      outcomes: [],
    };
    const noOutcomes = await checkEvidence(issueData(standard()), bodyNoOutcomes, [], mode);
    expect(noOutcomes.complete).toBe(false);
    expect(noOutcomes.reasons).toContain("acme/app#7 的「## 预期结果」为空或没有合法的结果条目");
    expect(describeCheck(noOutcomes)).toContain("未通过原因：");
  });

  test("missing step reports near-miss candidate records and explains why they did not match", async () => {
    const text = standard({ faces: ["service"], outcomes: ["- 结果 1 [改]：返回字段"] });
    const body = standardBody(text);
    const o = firstOutcome(body);
    const wrongFace = recordFor(o, { id: "r-wrong-face", face: "cli", step: "run" });
    const wrongStep = recordFor(o, { id: "r-wrong-step", face: "service", step: "log" });
    const r = await checkEvidence(issueData(text), body, [wrongFace, wrongStep], mode);
    expect(r.complete).toBe(false);
    const proof = r.outcomes[0]?.proof;
    expect(proof?.kind).toBe("records");
    if (proof?.kind === "records") {
      const reqStep = proof.steps.find((s) => s.rule.step === "request");
      expect(reqStep?.status.kind).toBe("missing");
      if (reqStep?.status.kind === "missing") {
        expect(reqStep.status.nearMisses?.map((m) => m.recordId)).toEqual(["r-wrong-face", "r-wrong-step"]);
      }
    }
    const textOut = describeCheck(r);
    expect(textOut).toContain("候选不匹配");
    expect(textOut).toContain("r-wrong-face");
    expect(textOut).toContain("r-wrong-step");
  });

  test("local mode warns when checkout repo differs from issue codeRepo", async () => {
    const text = standard({
      faces: ["cli"],
      outcomes: ["- 结果 1 [新]：a"],
      context: ["- **Repo**: acme/other", "- **Anchors**: x"],
    });
    const { dir } = newRepo();
    const r = await checkLocal(dir, text, []);
    expect(r.warnings.some((w) => w.includes("acme/app") && w.includes("acme/other"))).toBe(true);
  });

  describe("service acceptance", () => {
    const text = infra(ACCEPT_TWO);
    const body = standardBody(text);
    const steps = (minute: number) => {
      const o = firstOutcome(body);
      const at2 = (m: number) => `2026-11-03T00:0${m}:00.000Z`;
      return (["preview", "apply", "readback"] as const).map((step, i) =>
        recordFor(o, { id: `r-${step}-${minute}`, face: "iac", step, startedAt: at2(minute + i), endedAt: at2(minute + i) }),
      );
    };
    const acceptRecord = (n: number, startedAt: string, over: Partial<AcceptRecord> = {}): AcceptRecord => {
      const { results: _r, face: _f, kind: _k, step: _s, ...base } = recordFor(firstOutcome(body));
      const a = body.acceptances.find((x) => x.id === n);
      if (a === undefined) throw new Error(`no acceptance ${n}`);
      return { ...base, id: `a${n}-${startedAt.slice(14, 16)}`, startedAt, endedAt: startedAt, acceptance: { id: n, digest: a.digest }, ...over };
    };
    const judged = (records: readonly EvidenceRecord[], of = body) => checkEvidence(issueData(text), of, records, mode);

    test("results alone do not complete the evidence: every service needs its own record after the apply", async () => {
      const none = await judged(steps(0));
      expect(none.complete).toBe(false);
      expect(describeCheck(none)).toContain("0/2 项服务验收齐全");
      expect(none.nextActions.filter((x) => x.includes("--accept"))).toHaveLength(2);
      const one = await judged([...steps(0), acceptRecord(1, "2026-11-03T00:05:00.000Z")]);
      expect(one.complete).toBe(false);
      const both = await judged([...steps(0), acceptRecord(1, "2026-11-03T00:05:00.000Z"), acceptRecord(2, "2026-11-03T00:06:00.000Z")]);
      expect(both.complete).toBe(true);
    });

    test("a record taken before the latest apply is stale and can be replayed", async () => {
      const early = acceptRecord(1, "2026-11-03T00:03:30.000Z");
      const r = await judged([...steps(0), early, acceptRecord(2, "2026-11-03T00:08:00.000Z"), ...steps(4)]);
      expect(r.acceptances.map((x) => x.status.kind)).toEqual(["stale", "linked"]);
      expect(selectReplayCandidates(r, { staleOnly: true }).runnable.map((x) => x.id)).toEqual([early.id]);
    });

    test("rewording a service's acceptance makes its record stale and its published pack outdated", async () => {
      const records = [...steps(0), acceptRecord(1, "2026-11-03T00:05:00.000Z"), acceptRecord(2, "2026-11-03T00:06:00.000Z")];
      const reworded = standardBody(infra([ACCEPT_TWO[0] as string, "- 验收 2：keycloak：用户登出后重新登录"]));
      const r = await judged(records, reworded);
      expect(r.acceptances.map((x) => x.status.kind)).toEqual(["linked", "stale"]);
      expect(toPack(await judged(records), "t").outcomesRev).not.toBe(owedDigest(reworded));
    });

    test("a published pack carries the acceptances and is incomplete while one is missing", async () => {
      const records = [...steps(0), acceptRecord(1, "2026-11-03T00:05:00.000Z"), acceptRecord(2, "2026-11-03T00:06:00.000Z")];
      for (const [taken, complete] of [[records, true], [records.slice(0, -1), false]] as const) {
        const r = await judged(taken);
        const pack = toPack(r, "2026-11-03T00:09:00Z");
        const parsed = parsePack(renderPack(pack, [], r));
        expect(parsed).toEqual(pack);
        expect(packComplete(pack)).toBe(complete);
      }
    });

    test("replay takes the acceptance again as an acceptance", async () => {
      const early = acceptRecord(1, "2026-11-03T00:00:30.000Z");
      const stale = await judged([...steps(0), early, acceptRecord(2, "2026-11-03T00:08:00.000Z")]);
      const calls: RunOptions[] = [];
      await replayEvidence({ repo, number: 7 }, { checkout: root }, {
        resolve: async () => ({ kind: "issue" as const, issue: issueData(text), body }),
        runCheck: async () => ({ check: stale, problems: [] }),
        evRun: async (o: RunOptions) => {
          calls.push(o);
          return 0;
        },
      });
      expect(calls.map((c) => [c.accept, c.results, c.step])).toEqual([[1, [], null]]);
    });

    test("ghc ev run --accept stores an acceptance record and refuses unknown items and result flags", async () => {
      const { dir, first } = newRepo();
      git(dir, "update-ref", "refs/remotes/origin/main", first);
      const state = mkdtempSync(join(tmpdir(), "ghc-accept-"));
      const before = process.env.XDG_STATE_HOME;
      process.env.XDG_STATE_HOME = state;
      const run = (over: Partial<RunOptions>) =>
        evRun(
          {
            issue: { repo, number: 7 }, results: [], accept: 1, face: null, kind: null, step: null, shows: "拉取成功", operated: "开发者在终端拉取镜像",
            quotes: ["pulled"], checkouts: [dir], argv: ["echo pulled"], artifacts: null, timeoutSeconds: null, json: true, ...over,
          },
          { getIssue: async () => issueData(text) },
        );
      try {
        expect(await run({})).toBe(0);
        const saved = await loadRecords({ repo, number: 7 });
        expect(saved.map((x) => ("acceptance" in x.record ? x.record.acceptance : null))).toEqual([{ id: 1, digest: body.acceptances[0]?.digest ?? "" }]);
        await expect(run({ accept: 9 })).rejects.toThrow("没有验收 9");
        await expect(run({ results: [1] })).rejects.toThrow("--accept");
      } finally {
        if (before === undefined) delete process.env.XDG_STATE_HOME;
        else process.env.XDG_STATE_HOME = before;
        rmSync(state, { recursive: true, force: true });
      }
    });
  });

  test("ordered steps report orderProblem with record ids and renderPack includes it in outcome details", async () => {
    const text = standard({ faces: ["iac"], outcomes: ["- 结果 1 [改]：资源更新"] });
    const body = standardBody(text);
    const o = firstOutcome(body);
    const preview = recordFor(o, { id: "r-prev", face: "iac", step: "preview", startedAt: "2026-11-03T00:02:00.000Z" });
    const apply = recordFor(o, { id: "r-apply", face: "iac", step: "apply", startedAt: "2026-11-03T00:01:00.000Z" });
    const readback = recordFor(o, { id: "r-read", face: "iac", step: "readback", startedAt: "2026-11-03T00:03:00.000Z" });
    const r = await checkEvidence(issueData(text), body, [preview, apply, readback], mode);
    expect(r.complete).toBe(false);
    expect(r.reasons.some((x) => x.includes("顺序错误") && x.includes("r-apply"))).toBe(true);
    const pack = toPack(r, "2026-11-03T00:04:00Z");
    const rendered = renderPack(pack, [], r);
    expect(rendered).toContain("**顺序错误**");
  });

  test("describeCheck integrates problems without contradicting line-1 verdict", async () => {
    const r = await check(standard({ outcomes: ["- 结果 1 [新]：a"] }), (b) => [recordFor(firstOutcome(b))]);
    expect(r.complete).toBe(true);
    const out = describeCheck(r, {
      problems: [err("acme/app#12", "组合对象还没有合入中转分支的 PR")],
      extraNextSteps: ["等待全部组合 child 合入中转分支后再运行 ghc ev check acme/app#7"],
    });
    expect(out.split("\n")[0]).toContain("未通过（1/1 条结果齐全）");
    expect(out).toContain("ERROR acme/app#12: 组合对象还没有合入中转分支的 PR");
    expect(out).toContain("未通过原因：");
    expect(out).toContain("下一步：");
  });

  test("integration mode accepts a replayed PR squash-merge commit after transit branch rebase and rejects missing or substring PR numbers", async () => {
    const { dir, first } = newRepo({ "a.txt": "1\n" });
    git(dir, "update-ref", "refs/remotes/origin/main", first);
    git(dir, "checkout", "-b", "tree/acme-app-1");
    writeFileSync(join(dir, "engine.txt"), "v1\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "feat: engine (#83) (#87)");
    const origMerge = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "main");
    const advancedMain = commit(dir, { "main.txt": "2\n" });
    git(dir, "update-ref", "refs/remotes/origin/main", advancedMain);
    git(dir, "checkout", "tree/acme-app-1");
    git(dir, "rebase", "main");
    const rebasedHead = git(dir, "rev-parse", "HEAD");
    expect(rebasedHead).not.toBe(origMerge);

    const text = integrationText(["acme/app#83"], "acme/app#83", "acme/app#83").replace("- gui", "- cli");
    const parsed = parseIssue(text, { repo, hasParent: true }).value;
    if (parsed?.kind !== "integration") throw new Error("expected integration body");
    const o = parsed.outcomes[0]!;
    const rec = recordFor(o, {
      checkouts: [{ repo: "acme/app", path: dir, head: rebasedHead, patchId: null, cleanBefore: true, cleanAfter: true }],
      startedAt: "2026-11-03T00:00:00.000Z",
    });

    const ok = await checkEvidence(issueData(text, { parent: { repo, number: 1 } }), parsed, [rec], {
      kind: "integration",
      merges: [{ child: "acme/app#83", prNumber: 87, repo, commit: origMerge, mergedAt: "2026-11-02T00:00:00.000Z", landings: [] }],
    });
    expect(ok.complete).toBe(true);

    const wrongPr = await checkEvidence(issueData(text, { parent: { repo, number: 1 } }), parsed, [rec], {
      kind: "integration",
      merges: [{ child: "acme/app#83", prNumber: 8, repo, commit: origMerge, mergedAt: "2026-11-02T00:00:00.000Z", landings: [] }],
    });
    expect(wrongPr.complete).toBe(false);
    expect(wrongPr.reasons.some((x) => x.includes("不含 acme/app#83 的合并提交"))).toBe(true);

    expect(hasReplayedPrSubject(["feat: engine (#83) (#87)"], 87)).toBe(true);
    expect(hasReplayedPrSubject(["feat: engine (#83) (#87)"], 8)).toBe(false);
    expect(hasReplayedPrSubject(["feat: engine (#83) (#87)"], 83)).toBe(false);
  });

  test("integration mode accepts a child landed by a squash-merged tree PR only when the head holds that landing and its tip holds the child", async () => {
    const { dir, first } = newRepo({ "a.txt": "1\n" });
    git(dir, "checkout", "-b", "tree/acme-app-1");
    const beforeChild = commit(dir, { "pre.txt": "0\n" });
    const childMerge = commit(dir, { "engine.txt": "v1\n" });
    git(dir, "checkout", "main");
    git(dir, "merge", "--squash", "tree/acme-app-1");
    git(dir, "commit", "-m", "Tree acme/app#1 (#90)");
    const landing = git(dir, "rev-parse", "HEAD");
    const advancedMain = commit(dir, { "main.txt": "2\n" });
    git(dir, "update-ref", "refs/remotes/origin/main", advancedMain);
    expect(Bun.spawnSync(["git", "merge-base", "--is-ancestor", childMerge, advancedMain], { cwd: dir }).exitCode).toBe(1);

    const text = integrationText(["acme/app#83"], "acme/app#83", "acme/app#83").replace("- gui", "- cli");
    const parsed = parseIssue(text, { repo, hasParent: true }).value;
    if (parsed?.kind !== "integration") throw new Error("expected integration body");
    const o = parsed.outcomes[0]!;
    const recAt = (head: string) =>
      recordFor(o, {
        checkouts: [{ repo: "acme/app", path: dir, head, patchId: null, cleanBefore: true, cleanAfter: true }],
        startedAt: "2026-11-03T00:00:00.000Z",
      });
    const checkWith = (head: string, landings: readonly { tip: string; mergeCommit: string }[]) =>
      checkEvidence(issueData(text, { parent: { repo, number: 1 } }), parsed, [recAt(head)], {
        kind: "integration",
        merges: [{ child: "acme/app#83", prNumber: 87, repo, commit: childMerge, mergedAt: "2026-11-02T00:00:00.000Z", landings }],
      });

    expect((await checkWith(advancedMain, [{ tip: childMerge, mergeCommit: landing }])).complete).toBe(true);

    for (const rejected of [
      await checkWith(advancedMain, []),
      await checkWith(first, [{ tip: childMerge, mergeCommit: landing }]),
      await checkWith(advancedMain, [{ tip: beforeChild, mergeCommit: landing }]),
    ]) {
      expect(rejected.complete).toBe(false);
      expect(rejected.reasons.some((x) => x.includes("不含 acme/app#83 的合并提交"))).toBe(true);
    }
  });

  test("integrationMerges skips CLOSED composed children without a transit PR and keeps failing OPEN ones", async () => {
    const text = integrationText(["acme/app#83", "acme/app#96", "acme/app#99"], "acme/app#83、acme/app#96、acme/app#99", "acme/app#83");
    const parsed = parseIssue(text, { repo, hasParent: true }).value;
    if (parsed?.kind !== "integration") throw new Error("expected integration body");
    const issues = new Map<number, IssueData>([
      [83, issueData(standard({ role: "owner" }), { ref: { repo, number: 83 }, state: "OPEN", parent: { repo, number: 82 } })],
      [96, issueData(standard({ role: "跟随" }), { ref: { repo, number: 96 }, state: "CLOSED", parent: { repo, number: 82 } })],
      [99, issueData(standard({ role: "跟随" }), { ref: { repo, number: 99 }, state: "OPEN", parent: { repo, number: 82 } })],
    ]);
    const res = await integrationMerges(parsed, {
      getIssue: async (r) => issues.get(r.number)!,
      transitMerge: async (child) =>
        child.ref.number === 83
          ? { ref: { repo, number: 87 }, body: "Closes acme/app#83", headRefOid: HEAD, mergeCommit: H2, mergedAt: "2026-11-02T00:00:00Z" }
          : null,
      treePrs: async (r, transit) =>
        r.name === repo.name && transit === "tree/acme-app-82"
          ? [{ ref: { repo, number: 90 }, body: "Tree acme/app#82", headRefOid: H2, mergeCommit: HEAD, mergedAt: "2026-11-03T00:00:00Z" }]
          : [],
    });
    expect(res.merges).toEqual([
      { child: "acme/app#83", prNumber: 87, repo, commit: H2, mergedAt: "2026-11-02T00:00:00Z", landings: [{ tip: H2, mergeCommit: HEAD }] },
    ]);
    expect(res.problems.map((p) => p.where)).toEqual(["acme/app#99"]);
  });

  test("an extra newer record on another face does not shadow a valid record covering another declared face", async () => {
    const text = standard({ faces: ["library", "cli"], outcomes: ["- 结果 1 [新]：a", "- 结果 2 [保持]：b"] });
    const body = standardBody(text);
    const o1 = body.outcomes[0]!;
    const o2 = body.outcomes[1]!;
    const r1Cli = recordFor(o1, { id: "r1-cli", face: "cli", startedAt: "2026-11-03T00:02:00.000Z" });
    const r2Lib = recordFor(o2, { id: "r2-lib", face: "library", startedAt: "2026-11-03T00:01:00.000Z" });
    const r2Cli = recordFor(o2, { id: "r2-cli", face: "cli", startedAt: "2026-11-03T00:03:00.000Z" });
    const r = await checkEvidence(issueData(text), body, [r1Cli, r2Lib, r2Cli], mode);
    expect(r.complete).toBe(true);
    expect(r.unseenFaces).toEqual([]);
    expect(r.outcomes.map((x) => x.face)).toEqual(["cli", "library"]);
  });
});

describe("evidence check on a PR", () => {
  const checkPr = (text: string, checks: PrData["checks"], records: readonly EvidenceRecord[] = []): Promise<CheckResult> =>
    checkEvidence(issueData(text), standardBody(text), records, { kind: "pr", pr: prData({ checks }) }, { patch: P1, base: null });

  test("a green test check proves nothing: a testable result needs its own record", async () => {
    const text = standard({ outcomes: ["- 结果 1 [新]：a"] });
    const bare = await checkPr(text, [{ name: "test", state: "success" }]);
    expect(bare.complete).toBe(false);
    expect(bare.outcomes[0]?.proof).toEqual({
      kind: "records",
      steps: [{ rule: { step: "run", needsImage: false }, status: { kind: "missing" } }],
      orderProblem: null,
    });
    expect(bare.nextActions[0]).toContain("只运行该测试文件与用例的命令");

    const recorded = await checkPr(text, [], [recordFor(firstOutcome(standardBody(text)))]);
    expect(recorded.complete).toBe(true);
  });
});

describe("evidence check for mixed faces", () => {
  test("a mixed service and gui issue needs records for both faces", async () => {
    const text = standard({ faces: ["service", "gui"], outcomes: ["- 结果 1 [新]：接口返回新字段", "- 结果 2 [新]：页面显示新字段"] });
    const { dir, first } = newRepo();
    const body = standardBody(text);
    const gui = body.outcomes[1];
    if (gui === undefined) throw new Error("no second outcome");
    const record = recordFor(gui, {
      face: "gui",
      step: "after",
      checkouts: [{ repo: "acme/app", path: dir, head: first, patchId: null, cleanBefore: true, cleanAfter: true }],
      attachments: [{ source: "shot.png", url: "https://example.com/shot.png", contentType: "image/png", bytes: 10 }],
    });
    const guiOnly = await checkLocal(dir, text, [record]);
    expect(guiOnly.outcomes.map((x) => [x.face, outcomeVerdict(x)])).toEqual([
      ["service", "missing"],
      ["gui", "linked"],
    ]);
    expect(guiOnly.complete).toBe(false);

    const service = (step: "request" | "log"): EvidenceRecord =>
      recordFor(firstOutcome(body), { id: `r-${step}`, face: "service", step, checkouts: record.checkouts });
    const r = await checkLocal(dir, text, [record, service("request"), service("log")]);
    expect(r.unseenFaces).toEqual([]);
    expect(r.complete).toBe(true);
  });

  test("a gui record without an image does not prove the gui result", async () => {
    const text = standard({ faces: ["gui"], outcomes: ["- 结果 1 [新]：页面显示新字段"] });
    const { dir, first } = newRepo();
    const record = recordFor(firstOutcome(standardBody(text)), {
      face: "gui",
      step: "after",
      checkouts: [{ repo: "acme/app", path: dir, head: first, patchId: null, cleanBefore: true, cleanAfter: true }],
    });
    const r = await checkLocal(dir, text, [record]);
    expect(r.outcomes[0]?.proof).toEqual({
      kind: "records",
      steps: [{ rule: { step: "after", needsImage: true }, status: { kind: "invalid", reason: "缺截图（需要 png/jpg/gif/webp 附件）", record } }],
      orderProblem: null,
    });
    expect(r.complete).toBe(false);
    expect(describeCheck(r)).toContain("未通过");
    expect(describeCheck(r)).toContain("记录 r1");
  });
});

describe("evidence check after the HEAD moved", () => {
  const text = standard({ faces: ["agent-config"], outcomes: ["- 结果 1 [新]：新指令生效"] });
  const recordAt = (dir: string, taken: string): EvidenceRecord =>
    recordFor(firstOutcome(standardBody(text)), {
      face: "agent-config",
      step: "session",
      capture: { kind: "attach" },
      checkouts: [{ repo: "acme/app", path: dir, head: taken, patchId: null, cleanBefore: true, cleanAfter: true }],
    });

  /** Evidence taken at `taken` is judged against whatever the checkout's HEAD is now. */
  const statusAt = async (dir: string, taken: string): Promise<OutcomeStatus["proof"] | undefined> => {
    const r = await checkLocal(dir, text, [recordAt(dir, taken)]);
    return r.outcomes[0]?.proof;
  };

  const stepped = (status: StepStatus): Proof => ({ kind: "records", steps: [{ rule: { step: "session", needsImage: false }, status }], orderProblem: null });

  test("only Markdown changed since the record: it stays linked", async () => {
    const { dir, first } = newRepo({ "src/a.ts": "1", "README.md": "1" });
    commit(dir, { "README.md": "2", "docs/Guide.MD": "new" });
    expect(await statusAt(dir, first)).toEqual(stepped({ kind: "linked", record: recordAt(dir, first) }));
  });

  test("a code file changed next to Markdown: stale, naming the files", async () => {
    const { dir, first } = newRepo({ "src/a.ts": "1", "README.md": "1" });
    const head = commit(dir, { "README.md": "2", "src/a.ts": "2" });
    const proof = await statusAt(dir, first);
    expect(proof?.kind).toBe("records");
    expect(proof !== undefined && proof.kind === "records" ? proof.steps[0]?.status : null).toEqual({
      kind: "stale",
      reason: `采于 ${first.slice(0, 7)}，当前 HEAD ${head.slice(0, 7)}；之后改动 README.md, src/a.ts`,
      staleReason: { kind: "code_changed_manual", fromHead: first, toHead: head, changedFiles: ["README.md", "src/a.ts"] },
      record: recordAt(dir, first),
    });
  });

  test("a code file renamed to a Markdown name is still a code change", async () => {
    const { dir, first } = newRepo({ "src/a.ts": "1", "README.md": "1" });
    git(dir, "mv", "src/a.ts", "src/a.md");
    commit(dir, {});
    const proof = await statusAt(dir, first);
    expect(proof !== undefined && proof.kind === "records" ? proof.steps[0]?.status.kind : null).toBe("stale");
  });

  test("a HEAD that does not descend from the record's HEAD is stale even when only Markdown differs", async () => {
    const { dir, first } = newRepo({ "src/a.ts": "1", "README.md": "1" });
    git(dir, "checkout", "-b", "other");
    const side = commit(dir, { "NOTES.md": "x" });
    git(dir, "checkout", "main");
    const head = commit(dir, { "README.md": "2" });
    const proof = await statusAt(dir, side);
    expect(proof?.kind).toBe("records");
    expect(proof !== undefined && proof.kind === "records" ? proof.steps[0]?.status : null).toEqual({
      kind: "stale",
      reason: `采于 ${side.slice(0, 7)}，当前 HEAD ${head.slice(0, 7)}；当前 HEAD 不是采集 HEAD 的后代`,
      staleReason: { kind: "code_changed_manual", fromHead: side, toHead: head, changedFiles: [] },
      record: recordAt(dir, side),
    });
    expect(first).not.toBe(side);
  });
});

describe("evidence records on the target patch", () => {
  const text = standard({ faces: ["agent-config"], outcomes: ["- 结果 1 [新]：新指令生效"] });
  const recordAt = (dir: string, head: string, patchId: string | null): EvidenceRecord =>
    recordFor(firstOutcome(standardBody(text)), {
      face: "agent-config",
      step: "session",
      capture: { kind: "attach" },
      checkouts: [{ repo: "acme/app", path: dir, head, patchId, cleanBefore: true, cleanAfter: true }],
    });

  test("a record stays linked across a clean rebase: its checkout patch equals the current patch although HEAD moved", async () => {
    const { dir } = newRepo({ "a.txt": "1\n", "c.txt": "1\n" });
    git(dir, "checkout", "-b", "work");
    const taken = commit(dir, { "a.txt": "2\n" });
    const patch = await localPatchId(dir, "main");
    git(dir, "checkout", "main");
    commit(dir, { "c.txt": "2\n" });
    git(dir, "checkout", "work");
    const rebased = await rebaseOnto(dir, "main");
    if (rebased.kind !== "rebased") throw new Error(`expected a rebase, got ${rebased.kind}`);
    expect(rebased.newHead).not.toBe(taken);
    const r = await checkLocal(dir, text, [recordAt(dir, taken, patch)]);
    expect(r.outcomes[0]?.proof.kind).toBe("records");
    expect(outcomeVerdict(r.outcomes[0] as OutcomeStatus)).toBe("linked");
    expect(r.complete).toBe(true);
  });

  test("editing the PR's own hunk after capture goes stale, naming both patches and the file", async () => {
    const { dir } = newRepo();
    git(dir, "checkout", "-b", "work");
    const taken = commit(dir, { "a.txt": "2\n" });
    const takenPatch = await localPatchId(dir, "main");
    commit(dir, { "a.txt": "3\n" });
    const current = await localPatchId(dir, "main");
    const rec = recordAt(dir, taken, takenPatch);
    const r = await checkLocal(dir, text, [rec]);
    expect(r.outcomes[0]?.proof).toEqual({
      kind: "records",
      steps: [
        {
          rule: { step: "session", needsImage: false },
          status: {
            kind: "stale",
            reason: `patch 已从 ${takenPatch.slice(0, 7)} 变为 ${current.slice(0, 7)}；之后改动 a.txt`,
            staleReason: { kind: "code_changed_manual", fromHead: taken, toHead: git(dir, "rev-parse", "HEAD"), changedFiles: ["a.txt"] },
            record: rec,
          },
        },
      ],
      orderProblem: null,
    });
    expect(r.complete).toBe(false);
  });
});

describe("evidence store", () => {
  test("a stored before-step record is skipped, not parsed, and does not hide valid records", async () => {
    const state = join(root, "state");
    const legacyDir = join(state, "ghc", "acme", "app", "7", "20260101T000000Z-aaaaaa");
    const validDir = join(state, "ghc", "acme", "app", "7", "20260101T010000Z-bbbbbb");
    mkdirSync(legacyDir, { recursive: true });
    mkdirSync(validDir, { recursive: true });
    const legacy = {
      id: "old",
      issue: "acme/app#7",
      results: [],
      face: "cli",
      kind: "改",
      step: "before",
      shows: "x",
      capture: { kind: "attach" },
      startedAt: "2026-01-01T00:00:00.000Z",
      endedAt: "2026-01-01T00:00:00.000Z",
      checkouts: [],
      attachments: [],
    };
    writeFileSync(join(legacyDir, "record.json"), JSON.stringify(legacy));
    const text = standard({ outcomes: ["- 结果 1 [新]：a"] });
    writeFileSync(join(validDir, "record.json"), JSON.stringify(recordFor(firstOutcome(standardBody(text)))));
    const saved = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = state;
    try {
      expect((await loadRecords({ repo, number: 7 })).map((x) => x.record.id)).toEqual(["r1"]);
    } finally {
      if (saved === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = saved;
    }
  });

  test("any other unknown step is still a malformed record, not silently skipped", async () => {
    const state = join(root, "state-bad");
    const dir = join(state, "ghc", "acme", "app", "8", "20260101T000000Z-cccccc");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "record.json"),
      JSON.stringify({ id: "bad", issue: "acme/app#8", results: [], face: "cli", kind: "改", step: "bogus", shows: "x", capture: { kind: "attach" }, startedAt: "t", endedAt: "t", checkouts: [], attachments: [] }),
    );
    const saved = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = state;
    try {
      expect(loadRecords({ repo, number: 8 })).rejects.toThrow("record: unknown step bogus");
    } finally {
      if (saved === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = saved;
    }
  });

  test("loadRecordsDetailed matches issue ref case-insensitively and surfaces incomplete/legacy warnings and corrupt json paths", async () => {
    const state = join(root, "state-detailed");
    const base = join(state, "ghc", "acme", "app", "9");
    const validDir = join(base, "20260101T010000Z-bbbbbb");
    const incompleteDir = join(base, "20260101T020000Z-pending");
    mkdirSync(validDir, { recursive: true });
    mkdirSync(incompleteDir, { recursive: true });
    const text = standard({ outcomes: ["- 结果 1 [新]：a"] });
    writeFileSync(join(validDir, "record.json"), JSON.stringify(recordFor(firstOutcome(standardBody(text)), { issue: "Acme/App#9" })));
    const saved = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = state;
    try {
      const res = await loadRecordsDetailed({ repo, number: 9 });
      expect(res.records.map((x) => x.record.id)).toEqual(["r1"]);
      expect(res.warnings.some((w) => w.includes("20260101T020000Z-pending"))).toBe(true);
      const corruptDir = join(base, "20260101T030000Z-corrupt");
      mkdirSync(corruptDir, { recursive: true });
      writeFileSync(join(corruptDir, "record.json"), "{not-json");
      await expect(loadRecordsDetailed({ repo, number: 9 })).rejects.toThrow("record.json");
    } finally {
      if (saved === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = saved;
    }
  });

  test("scanSecrets detects credentials in record shows as well as command and logs", () => {
    const fakeToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
    expect(scanSecrets("r1 shows", `token=${fakeToken}`)).toHaveLength(1);
    expect(scanSecrets("r1 shows", "clean description")).toEqual([]);
  });
});

describe("evidence pack", () => {
  test("a rendered pack parses back to the same summary and tells the reviewer what each record shows", async () => {
    const text = standard({ faces: ["cli", "gui"], outcomes: ["- 结果 1 [新]：输出包含新字段", "- 结果 2 [删]：旧开关消失"] });
    const body = standardBody(text);
    const o1 = firstOutcome(body);
    const record = recordFor(o1);
    const check = await checkEvidence(issueData(text), body, [record], { kind: "integration", merges: [] });
    const pack = toPack(check, "2026-11-03T00:00:02Z");
    const rendered = renderPack(
      pack,
      [{ record, stdout: { text: "ok", total: 1, shown: 1, cut: false }, stderr: { text: "", total: 0, shown: 0, cut: false } }],
      check,
    );
    expect(parsePack(rendered)).toEqual(pack);
    expect(pack.linked).toBe(1);
    expect(pack.unseenFaces).toEqual(["gui"]);
    expect(packComplete(pack)).toBe(false);
    expect(rendered).toContain("### 结果 1 · 新功能 · cli");
    expect(rendered).toContain(
      "看点：输出第二行出现 `new_field`\n  - 真实操作自证：采证者在终端运行 app run，输出里的 new_field: 3 即本次操作的结果\n  > new_field: 3",
    );
    expect(rendered).toContain("### 结果 2 · 删功能 · cli");
  });

  test("a result recorded on two faces publishes both record sets, whichever was taken last", async () => {
    const text = standard({ faces: ["service", "data"], outcomes: ["- 结果 1 [新]：接口写入后可读回", "- 结果 2 [新]：迁移后字段存在"] });
    const body = standardBody(text);
    const [o1, o2] = [body.outcomes[0]!, body.outcomes[1]!];
    const at = (minute: number) => `2026-11-03T00:0${minute}:00.000Z`;
    const service = (["request", "log"] as const).map((step, i) =>
      recordFor(o1, {
        id: `svc-${step}`,
        face: "service",
        step,
        startedAt: at(i),
        attachments: [{ source: `${step}.png`, url: `https://example.com/${step}.png`, contentType: "image/png", bytes: 10 }],
      }),
    );
    const data = (["migrate", "readback"] as const).map((step, i) => recordFor(o1, { id: `data-${step}`, face: "data", step, startedAt: at(i + 3) }));
    const second = (["migrate", "readback"] as const).map((step, i) => recordFor(o2, { id: `two-${step}`, face: "data", step, startedAt: at(i + 6) }));
    const third = recordFor(o2, { id: "two-request", face: "service", step: "request", startedAt: at(5) });
    const single = await checkEvidence(issueData(text), body, [...service, ...data, ...second, third], { kind: "integration", merges: [] });
    expect(single.complete).toBe(true);
    expect(single.warnings.some((w) => w.includes("结果 2 在 service 面也有记录，但不齐全（log missing）"))).toBe(true);
    const pack = toPack(single, "2026-11-03T00:00:02Z");
    const rendered = renderPack(pack, [], single);
    expect(parsePack(rendered)).toEqual(pack);
    expect(packComplete(pack)).toBe(true);
    expect([pack.linked, pack.total]).toEqual([2, 2]);
    expect([...pack.records].sort()).toEqual(["data-migrate", "data-readback", "svc-log", "svc-request", "two-migrate", "two-readback"]);
    expect(rendered).toContain('src="https://example.com/request.png"');
  });

  test("a record covering several results is shown once and long commands stay bounded, and the pack still parses back", async () => {
    const text = standard({ faces: ["cli"], outcomes: ["- 结果 1 [新]：a", "- 结果 2 [新]：b"] });
    const body = standardBody(text);
    const [o1, o2] = [body.outcomes[0]!, body.outcomes[1]!];
    const command = `sh -c '\n${"echo a | cat; ".repeat(5000)}'`;
    const base = recordFor(o1, { attachments: [{ source: "a.png", url: "https://example.com/a.png", contentType: "image/png", bytes: 10 }] });
    if (base.capture.kind !== "run") throw new Error("expected a run record");
    const record = {
      ...base,
      results: [o1, o2].map((o) => ({ id: o.id, digest: o.digest })),
      capture: { ...base.capture, command },
    } as EvidenceRecord;
    const check = await checkEvidence(issueData(text), body, [record], { kind: "integration", merges: [] });
    const pack = toPack(check, "2026-11-03T00:00:02Z");
    const none = { text: "", total: 0, shown: 0, cut: false };
    const rendered = renderPack(pack, [{ record, stdout: none, stderr: none }], check);
    expect(parsePack(rendered)).toEqual(pack);
    expect(packComplete(pack)).toBe(true);
    expect(rendered.split("https://example.com/a.png")).toHaveLength(2);
    expect(rendered).toContain("看点：同一条记录，内容与截图见结果 1");
    expect(rendered).toContain(`（命令共 ${command.length} 字符）`);
    expect(rendered.length).toBeLessThan(45000);
  });

  test("an edited comment that lost its header is not a pack", () => {
    expect(parsePack("## 证据包\n\n| a | b |\n|---|---|\n")).toBeNull();
  });
});

describe("code repo", () => {
  test("the 上下文 Repo field names the repo whose transit branch receives the PR; without it the issue's repo does", () => {
    const body = (repoLine: string) => `## 目标\nx\n\n## 上下文\n\n${repoLine}\n- **Conventions**: x\n\n## 原因\nx`;
    expect(codeRepo(body("- **Repo**: `acme/lib`（PR 开在这里）"), repo)).toEqual({ owner: "acme", name: "lib" });
    expect(codeRepo(body("- **Repo**: acme/lib"), repo)).toEqual({ owner: "acme", name: "lib" });
    expect(codeRepo(body("- **Design doc / source**: acme/lib#3"), repo)).toEqual(repo);
    expect(codeRepo("## 目标\nx", repo)).toEqual(repo);
  });
});

describe("evidence target of a PR or an issue", () => {
  const NO_CODE = ["# t", "类型：无代码变更", "## 现场", "> 旧说法", "## 目标", "x", "## 范围", "- docs/a.md", "## 预期结果", "- 结果 1：改说法", "## 范围边界", "x"].join("\n");
  const DELIVERY = "Closes acme/app#7";
  const TRANSIT_PR = "Tree acme/app#7\n\n## 摘要\nx\n\n## 关闭\nCloses acme/app#7";

  const world = (pr: PrData | null, issues: readonly IssueData[]): ResolveDeps => ({
    objectKind: async (ref) => (pr !== null && ref.number === pr.ref.number ? "PullRequest" : "Issue"),
    getPr: async () => {
      if (pr === null) throw new Error("no PR");
      return pr;
    },
    getIssue: async (ref) => {
      const found = issues.find((i) => i.ref.number === ref.number);
      if (found === undefined) throw new Error(`no issue ${ref.number}`);
      return found;
    },
  });

  const refusal = async (p: Promise<unknown>): Promise<UsageError> => {
    try {
      await p;
    } catch (e) {
      if (e instanceof UsageError) return e;
      throw e;
    }
    throw new Error("expected a UsageError");
  };

  const prRef: Ref = { repo, number: 77 };
  const issueRef: Ref = { repo, number: 7 };

  test("a delivery PR carries no evidence, whether it delivers a standard or a no-code issue", async () => {
    for (const text of [standard(), NO_CODE]) {
      const e = await refusal(resolve(prRef, world(prData({ body: DELIVERY }), [issueData(text)])));
      expect(e.message).toContain("是交付 PR");
      expect(e.nextSteps.join("\n")).toContain("中转 PR");
      expect(e.nextSteps.join("\n")).toContain("总体验收 issue");
    }
  });

  test("the transit PR of a single standard root is the evidence target, with the root as its issue even when fix sub-issues hang under it", async () => {
    const fix = issueData(standard({ role: "发现" }), { ref: { repo, number: 8 }, parent: issueRef });
    const root = issueData(standard(), { subIssues: [{ ref: fix.ref, state: "OPEN", title: fix.title }] });
    const pr = prData({ body: TRANSIT_PR, headRefName: TRANSIT, baseRefName: "main" });
    const t = await resolve(prRef, world(pr, [root, fix]));
    if (t.kind !== "pr") throw new Error(`expected a PR target, got ${t.kind}`);
    expect(t.pr.ref).toEqual(prRef);
    expect(t.issue.ref).toEqual(issueRef);
    expect(t.body.kind).toBe("standard");
  });

  test("the transit PR of a no-code root has no evidence to check or publish", async () => {
    const pr = prData({ body: TRANSIT_PR, headRefName: TRANSIT, baseRefName: "main" });
    const e = await refusal(resolve(prRef, world(pr, [issueData(NO_CODE)])));
    expect(e.message).toContain("无代码变更");
    expect(e.message).toContain("中转 PR");
  });

  test("the transit PR of a tree root sends evidence to the integration issue, however few sub-issues the tree has", async () => {
    const pr = prData({ body: TRANSIT_PR, headRefName: TRANSIT, baseRefName: "main" });
    const only = issueData("", { ref: { repo, number: 8 }, parent: issueRef });
    for (const subIssues of [[], [{ ref: only.ref, state: "OPEN" as const, title: only.title }]]) {
      const root = issueData(rootText("根因扩散"), { subIssues });
      const e = await refusal(resolve(prRef, world(pr, [root, only])));
      expect(e.message).toContain("中转 PR");
      expect(e.nextSteps.join("\n")).toContain("总体验收 issue");
    }
  });

  test("a PR whose first line declares neither a delivery nor a transit is refused", async () => {
    const e = await refusal(resolve(prRef, world(prData({ body: "## 摘要\nx" }), [issueData(standard())])));
    expect(e.message).toContain("正文第一行");
  });

  test("an issue target is checked as itself, except a no-code issue which has no evidence", async () => {
    const t = await resolve(issueRef, world(null, [issueData(standard())]));
    expect(t.kind).toBe("issue");
    expect(t.issue.ref).toEqual(issueRef);
    const e = await refusal(resolve(issueRef, world(null, [issueData(NO_CODE)])));
    expect(e.message).toContain("无代码变更");
  });
});

describe("transit merge of an issue", () => {
  const merged = (number: number, body: string, mergedAt: string): MergedPr => ({ ref: { repo, number }, body, headRefOid: HEAD, mergeCommit: H2, mergedAt });
  const lister = (prs: readonly MergedPr[]) => {
    const calls: string[] = [];
    return {
      calls,
      list: async (r: typeof repo, base: string): Promise<MergedPr[]> => {
        calls.push(`${r.owner}/${r.name} ${base}`);
        return [...prs];
      },
    };
  };
  const prs = [
    merged(201, "Closes acme/app#7", "2026-11-02T00:00:00Z"),
    merged(202, "Closes acme/app#7", "2026-11-04T00:00:00Z"),
    merged(203, "Closes acme/app#8", "2026-11-05T00:00:00Z"),
    merged(204, "Tree acme/app#7", "2026-11-06T00:00:00Z"),
    merged(205, "Closes acme/app#5", "2026-11-03T00:00:00Z"),
  ];

  test("a top-level issue is looked up in its own transit branch, newest delivering PR first, ignoring PRs of other issues and transit PRs", async () => {
    const l = lister(prs);
    const found = await transitMerge(issueData(standard()), new Map(), l.list);
    expect(found?.ref.number).toBe(202);
    expect(l.calls).toEqual(["acme/app tree/acme-app-7"]);
    const none = lister(prs.filter((p) => p.ref.number !== 201 && p.ref.number !== 202));
    expect(await transitMerge(issueData(standard()), new Map(), none.list)).toBeNull();
  });

  test("a child is looked up in its parent's transit branch, and in the repo its code lives in", async () => {
    const l = lister(prs);
    const child = issueData(standard({ role: "发现" }), { ref: { repo, number: 5 }, parent: { repo, number: 1 } });
    expect((await transitMerge(child, new Map(), l.list))?.ref.number).toBe(205);
    expect(l.calls).toEqual(["acme/app tree/acme-app-1"]);

    const elsewhere = lister([]);
    const lib = issueData(standard({ context: ["- **Repo**: acme/lib", "- **Anchors**: `src/run.ts` 的 `run`"] }));
    await transitMerge(lib, new Map(), elsewhere.list);
    expect(elsewhere.calls).toEqual(["acme/lib tree/acme-app-7"]);
  });

  test("issues sharing a transit branch and code repo share one lookup", async () => {
    const l = lister(prs);
    const cache = new Map<string, MergedPr[]>();
    const parent = { repo, number: 1 };
    const five = issueData(standard({ role: "发现" }), { ref: { repo, number: 5 }, parent });
    const seven = issueData(standard({ role: "发现" }), { ref: { repo, number: 7 }, parent });
    expect((await transitMerge(five, cache, l.list))?.ref.number).toBe(205);
    expect((await transitMerge(seven, cache, l.list))?.ref.number).toBe(202);
    expect(l.calls).toEqual(["acme/app tree/acme-app-1"]);
  });
});

describe("contract references", () => {
  test("a clause runs from its § line to the next §-numbered line", () => {
    const body = "裁决记录\n\n### §1 状态\n只有 owner 写\n\n### §2 错误\n分三类\n- 细节\n### §10 其他\nz";
    expect(clauseText(body, 2)).toBe("### §2 错误\n分三类\n- 细节");
    expect(clauseText(body, 1)).toBe("### §1 状态\n只有 owner 写");
    expect(clauseText(body, 3)).toBeNull();
  });
});

describe("gate header", () => {
  const issue = issueData(standard());
  const passLine = (patch: string, head: string, base = "main") => renderHeader({ verdict: { kind: "pass" }, patch, head, base, issueRev: issue.bodyRev, design: null });
  const failLine = (patch: string, issueRev: string, base = "main") =>
    renderHeader({ verdict: { kind: "fail", gate: null }, patch, head: HEAD, base, issueRev, design: null });
  const entries = (patch: string, comments: readonly Comment[], pr: Partial<PrData> = {}) =>
    gateEntries(prData({ comments, baseRefName: "main", ...pr }), issue, patch);

  test("a verdict line roundtrips with the patch it reviewed", () => {
    const h: GateHeader = { verdict: { kind: "pass" }, patch: P1, head: HEAD, base: "main", issueRev: issue.bodyRev, design: null };
    expect(renderHeader(h)).toBe(`Gate 结论 · review · PASS · patch ${P1} · HEAD ${HEAD} · base main · issue rev ${issue.bodyRev} · 设计 无`);
    expect(parseHeader(`Gate 结论 · review · PASS · patch ${P1} · HEAD ${HEAD} · base main · issue rev ${issue.bodyRev} · 设计 无\n\n发现后记`)).toEqual(h);
    const failed = `Gate 结论 · review · FAIL@Gate3 · patch ${P2} · HEAD ${H2} · base tree/acme-app-1 · issue rev 2026-01-01T00:00:00Z · 设计 acme/app#3`;
    expect(parseHeader(failed)).toEqual({
      verdict: { kind: "fail", gate: 3 },
      patch: P2,
      head: H2,
      base: "tree/acme-app-1",
      issueRev: "2026-01-01T00:00:00Z",
      design: "acme/app#3",
    });
  });

  test("a line without the patch is not a verdict: it observed nothing identifiable", () => {
    expect(parseHeader(`Gate 结论 · review · PASS · HEAD ${HEAD} · base main · issue rev x · 设计 无`)).toBeNull();
    expect(parseHeader(`Gate 结论 · review · PASS · patch ${P1} · HEAD ${HEAD.slice(0, 7)} · base main · issue rev x · 设计 无`)).toBeNull();
  });

  test("a PASS stays valid after HEAD moves while the patch is the same", () => {
    const e = entries(P1, [comment(1, "2026-11-03T01:00:00Z", passLine(P1, HEAD))], { headRefOid: H2 });
    expect(e[0]?.stale).toEqual([]);
    expect(latestValid(e)?.header.verdict).toEqual({ kind: "pass" });
  });

  test("a PASS is not invalidated by a revised issue body: only the reviewed patch anchors it", () => {
    const revised = renderHeader({ verdict: { kind: "pass" }, patch: P1, head: HEAD, base: "main", issueRev: "2026-11-01T00:00:00Z", design: null });
    const e = entries(P1, [comment(1, "2026-11-03T01:00:00Z", revised)]);
    expect(e[0]?.stale).toEqual([]);
    expect(latestValid(e)?.header.issueRev).toBe("2026-11-01T00:00:00Z");
  });

  test("the verdict line names the live PR inputs and the patch being reviewed", () => {
    const line = headerFor(prData({ baseRefName: "main" }), issue, "PASS", null, P1);
    expect(line).toBe(`Gate 结论 · review · PASS · patch ${P1} · HEAD ${HEAD} · base main · issue rev ${issue.bodyRev} · 设计 无`);
  });

  test("a PASS goes stale against a changed patch, naming both patches", () => {
    const e = entries(P2, [comment(1, "2026-11-03T01:00:00Z", passLine(P1, HEAD))]);
    expect(e[0]?.stale).toEqual([`patch 已从 ${P1.slice(0, 7)} 变为 ${P2.slice(0, 7)}`]);
    expect(latestValid(e)).toBeNull();
  });

  test("a FAIL goes stale when the issue body was revised after it", () => {
    const e = entries(P1, [comment(1, "2026-11-03T01:00:00Z", failLine(P1, "2026-11-01T00:00:00Z"))]);
    expect(e[0]?.stale).toEqual([`issue 正文已修订（2026-11-01T00:00:00Z → ${issue.bodyRev}）`]);
    expect(latestValid(e)).toBeNull();
  });

  test("a verdict goes stale when the PR's base branch changed", () => {
    const e = entries(P1, [comment(1, "2026-11-03T01:00:00Z", passLine(P1, HEAD, "tree/acme-app-1"))], { baseRefName: "main" });
    expect(e[0]?.stale).toEqual(["base 已从 tree/acme-app-1 变为 main"]);
  });

  test("the newest valid verdict decides: a FAIL after a PASS on the same patch blocks", () => {
    const e = entries(P1, [
      comment(1, "2026-11-03T01:00:00Z", passLine(P1, HEAD)),
      comment(2, "2026-11-03T02:00:00Z", failLine(P1, issue.bodyRev)),
    ]);
    expect(latestValid(e)?.header.verdict).toEqual({ kind: "fail", gate: null });
  });
});

describe("merge readiness", () => {
  const text = standard();
  const issue = issueData(text);
  const passLine = (patch: string, head: string, base = TRANSIT) => renderHeader({ verdict: { kind: "pass" }, patch, head, base, issueRev: issue.bodyRev, design: null });
  const failLine = () => renderHeader({ verdict: { kind: "fail", gate: null }, patch: P1, head: HEAD, base: TRANSIT, issueRev: issue.bodyRev, design: null });
  const readyPr = (over: Partial<PrData> = {}): PrData => prData({ baseRefName: TRANSIT, ...over });
  const problems = async (o: { pr?: Partial<PrData>; comments?: readonly Comment[]; patch?: string; head?: string | null } = {}): Promise<string[]> => {
    const d = await checkPrMergeReady(
      readyPr({ comments: o.comments ?? [comment(1, "2026-11-03T01:00:00Z", passLine(P1, HEAD))], ...o.pr }),
      issue,
      { issue: issue.ref, head: o.head ?? null },
      { patch: o.patch ?? P1 },
    );
    return d.map((x) => x.message);
  };

  test("a PASS whose HEAD moved but whose patch matches is accepted (the patch is the input, not recomputed here)", async () => {
    expect(await problems()).toEqual([]);
    expect(await problems({ pr: { headRefOid: H2 } })).toEqual([]);
    expect(await problems({ pr: { headRefOid: H2 }, head: H2 })).toEqual([]);
  });

  test("an optimistic --head that no longer matches the PR blocks the merge", async () => {
    expect(await problems({ pr: { headRefOid: H2 }, head: HEAD })).toEqual([`HEAD 是 ${H2}，授权的是 ${HEAD}`]);
  });

  test("a draft PR is rejected", async () => {
    expect(await problems({ pr: { isDraft: true } })).toEqual(["PR 不允许是 draft"]);
  });

  test("a failing or pending CI check does not block a delivery PR: the transit PR owns CI", async () => {
    const checks = [
      { name: "test", state: "failure" as const },
      { name: "lint", state: "pending" as const },
      { name: "evidence/acme/app#7", state: "failure" as const },
    ];
    expect(await problems({ pr: { checks } })).toEqual([]);
  });

  test("a delivery PR aimed at the default branch is never merge-ready, even with a PASS on that base", async () => {
    const onMain = [comment(1, "2026-11-03T01:00:00Z", passLine(P1, HEAD, "main"))];
    expect(await problems({ pr: { baseRefName: "main" }, comments: onMain })).toEqual([
      `acme/app#7 的 PR 必须合入自身的中转分支 ${TRANSIT}，现在 base 是 main`,
    ]);
  });

  test("a missing or stale PASS is rejected", async () => {
    expect(await problems({ comments: [] })).toEqual([
      `PR 上没有任何 review Gate 结论（当前 patch ${P1.slice(0, 7)}）：先按 review-pr 审查并用 ghc gate header 发布`,
    ]);
    expect(await problems({ comments: [comment(1, "2026-11-03T01:00:00Z", passLine(P2, HEAD))] })).toEqual([
      `没有对当前输入有效的 review 结论（共 1 条均已失效，最新 u1：patch 已从 ${P2.slice(0, 7)} 变为 ${P1.slice(0, 7)}）`,
    ]);
    expect(await problems({ comments: [comment(9, "2026-11-03T01:00:00Z", failLine())] })).toEqual(["当前有效的 review 结论是 FAIL 而非 PASS：u9"]);
    expect(
      await problems({
        comments: [comment(1, "2026-11-03T01:00:00Z", passLine(P1, HEAD)), comment(2, "2026-11-03T02:00:00Z", failLine())],
      }),
    ).toEqual(["当前有效的 review 结论是 FAIL 而非 PASS：u2"]);
  });

  test("a FAIL given after a PASS on the same patch blocks the merge", async () => {
    const comments = [comment(1, "2026-11-03T01:00:00Z", passLine(P1, HEAD)), comment(2, "2026-11-03T02:00:00Z", failLine())];
    expect(await problems({ comments })).toEqual(["当前有效的 review 结论是 FAIL 而非 PASS：u2"]);
    const gateFail = renderHeader({ verdict: { kind: "fail", gate: 3 }, patch: P1, head: HEAD, base: TRANSIT, issueRev: issue.bodyRev, design: null });
    expect(await problems({ comments: [comment(3, "2026-11-03T03:00:00Z", gateFail)] })).toEqual(["当前有效的 review 结论是 FAIL@Gate3 而非 PASS：u3"]);
  });

  test("a no-code issue merges on its PR body checks without an evidence package", async () => {
    const noCode = [
      "# t",
      "类型：无代码变更",
      "## 现场",
      "> 旧说法",
      "## 目标",
      "x",
      "## 范围",
      "- docs/a.md",
      "## 预期结果",
      "- 结果 1：改说法",
      "## 范围边界",
      "x",
    ].join("\n");
    const nc = issueData(noCode);
    const body = [
      "Closes acme/app#7",
      "",
      "## 摘要",
      "x",
      "## 做了什么",
      "- 改说法（结果 1）",
      "## 调整思路",
      "- 换掉旧句（结果 1）",
      "## 增加",
      "- 新说明（结果 1）",
      "## 减少",
      "- 旧说法（结果 1）",
    ].join("\n");
    const d = await checkPrMergeReady(
      readyPr({ comments: [comment(1, "2026-11-03T01:00:00Z", passLine(P1, HEAD))], body }),
      nc,
      { issue: nc.ref, head: null },
      { patch: P1 },
    );
    expect(d.map((x) => x.message)).toEqual([]);
  });

  test("a no-code PR whose body misses a result tag is rejected", async () => {
    const noCode = ["# t", "类型：无代码变更", "## 现场", "> 旧说法", "## 目标", "x", "## 范围", "- docs/a.md", "## 预期结果", "- 结果 1：改说法", "## 范围边界", "x"].join("\n");
    const nc = issueData(noCode);
    const d = await checkPrMergeReady(
      readyPr({ comments: [comment(1, "2026-11-03T01:00:00Z", passLine(P1, HEAD))], body: "Closes acme/app#7\n\n## 摘要\nx\n## 做了什么\n- x\n## 调整思路\n- x\n## 增加\n- x\n## 减少\n- x" }),
      nc,
      { issue: nc.ref, head: null },
      { patch: P1 },
    );
    expect(d.map((x) => x.message)).toContain("结果 1 没有要点标注「（结果 1）」");
  });
});

describe("land check wait", () => {
  const at = { head: HEAD, now: 1_000, startedAt: 0, noChecksAt: 60_000, deadline: 600_000, timeoutSeconds: 600 };
  const snapshot = (head: string, checks: PrData["checks"]) => ({ head, checks });

  test("all checks success merges on, and evidence/ statuses never count", () => {
    expect(
      checkWaitDecision({
        ...at,
        snapshot: snapshot(HEAD, [
          { name: "test", state: "success" },
          { name: "evidence/acme/app#7", state: "failure" },
        ]),
      }),
    ).toEqual({ kind: "success", detail: "1 个检查 success" });
  });

  test("a failed check stops the landing; a cancelled or timed-out run is a failure by the time it is read", () => {
    expect(checkWaitDecision({ ...at, snapshot: snapshot(HEAD, [{ name: "test", state: "success" }, { name: "build", state: "failure" }]) })).toEqual({
      kind: "failure",
      detail: "build=failure",
    });
  });

  test("pending checks keep waiting, then fail at the deadline", () => {
    const pending = snapshot(HEAD, [{ name: "test", state: "pending" }]);
    expect(checkWaitDecision({ ...at, snapshot: pending })).toEqual({ kind: "wait" });
    expect(checkWaitDecision({ ...at, now: 600_000, snapshot: pending })).toEqual({
      kind: "failure",
      detail: `600s 内未全部 success（仍在等待：test；HEAD ${HEAD.slice(0, 7)}）`,
    });
  });

  test("a rollup still reporting another HEAD is not read before the deadline", () => {
    const other = snapshot(H2, [{ name: "test", state: "success" }]);
    expect(checkWaitDecision({ ...at, snapshot: other })).toEqual({ kind: "wait" });
    expect(checkWaitDecision({ ...at, now: 600_000, snapshot: other })).toEqual({
      kind: "failure",
      detail: `600s 内未全部 success（期望 HEAD ${HEAD.slice(0, 7)}，GitHub 当前 HEAD ${H2.slice(0, 7)}）`,
    });
  });

  test("a repository without checks merges on only after the grace period", () => {
    expect(checkWaitDecision({ ...at, snapshot: snapshot(HEAD, []) })).toEqual({ kind: "wait" });
    expect(checkWaitDecision({ ...at, now: 60_000, snapshot: snapshot(HEAD, []) })).toEqual({
      kind: "success",
      detail: "无检查（GitHub 在 60s 内未登记）",
    });
  });
});

describe("land pipeline", () => {
  const ref: Ref = { repo, number: 77 };
  const fetched = "h-fetched";
  type Calls = { pushed: string[]; merged: string[]; verified: string[]; readbacks: string[]; lines: string[]; waited: string[] };

  const harness = (o: { rebase?: RebaseOutcome; checks?: number; mergeOk?: boolean; state?: PrState["state"] } = {}) => {
    const calls: Calls = { pushed: [], merged: [], verified: [], readbacks: [], lines: [], waited: [] };
    const deps: LandDeps = {
      workspace: async () => ({ path: "/w", close: async () => {} }),
      fetchRefs: async () => {},
      revParse: async () => fetched,
      checkoutDetached: async () => {},
      rebaseOnto: async () => o.rebase ?? { kind: "up-to-date", head: fetched },
      localPatchId: async () => P1,
      pushWithLease: async (_path, _headRef, expected) => {
        calls.pushed.push(expected);
      },
      waitChecks: async (_ref, head) => {
        calls.waited.push(head);
        return o.checks ?? 0;
      },
      squashMerge: async (_ref, head) => {
        calls.merged.push(head);
        return { ok: o.mergeOk ?? true, output: "merge failed" };
      },
      prState: async () => ({ state: o.state ?? "MERGED", headRefOid: fetched, baseRefName: "main", defaultBranch: "main" }),
      issueState: async () => "CLOSED",
      now: () => 0,
      sleep: async () => {},
      log: (line) => {
        calls.lines.push(line);
      },
    };
    const pipeline = (over: Partial<Pipeline> = {}): Pipeline => ({
      ref,
      pr: prData({ baseRefName: "main" }),
      base: "main",
      headRef: "work",
      checkout: null,
      pollSeconds: 0,
      timeoutSeconds: 600,
      checks: "await",
      verify: async (head) => {
        calls.verified.push(head);
        return [];
      },
      readback: async (state) => {
        calls.readbacks.push(state.state);
        return { ok: true, detail: "MERGED" };
      },
      ...over,
    });
    return { calls, deps, pipeline };
  };

  test("an up-to-date branch merges the fetched head and reads back", async () => {
    const { calls, deps, pipeline } = harness();
    expect(await landPipeline(pipeline(), deps)).toBe(0);
    expect(calls.pushed).toEqual([]);
    expect(calls.verified).toEqual([fetched]);
    expect(calls.merged).toEqual([fetched]);
    expect(calls.readbacks).toEqual(["MERGED"]);
  });

  test("a clean rebase that keeps the patch pushes the rewritten head and merges it", async () => {
    const { calls, deps, pipeline } = harness({ rebase: { kind: "rebased", oldHead: "h-old", newHead: "h-new", oldPatch: P1, newPatch: P1 } });
    expect(await landPipeline(pipeline(), deps)).toBe(0);
    expect(calls.pushed).toEqual(["h-old"]);
    expect(calls.merged).toEqual(["h-new"]);
  });

  test("a clean rebase that changed the patch pushes, then stops for a new review without merging", async () => {
    const { calls, deps, pipeline } = harness({ rebase: { kind: "rebased", oldHead: "h-old", newHead: "h-new", oldPatch: P1, newPatch: P2 } });
    expect(await landPipeline(pipeline(), deps)).toBe(1);
    expect(calls.pushed).toEqual(["h-old"]);
    expect(calls.merged).toEqual([]);
    expect(calls.lines.join("")).toContain(`patch 已从 ${P1.slice(0, 7)} 变为 ${P2.slice(0, 7)}，需要复核`);
  });

  test("a conflicting rebase stops before any push or merge and lists the files", async () => {
    const { calls, deps, pipeline } = harness({ rebase: { kind: "conflict", files: ["a.txt"] } });
    expect(await landPipeline(pipeline(), deps)).toBe(1);
    expect(calls.pushed).toEqual([]);
    expect(calls.merged).toEqual([]);
    expect(calls.lines.join("")).toContain("冲突\ta.txt");
  });

  test("a failed check stops a transit PR before merge readiness is even checked", async () => {
    const { calls, deps, pipeline } = harness({ checks: 1 });
    expect(await landPipeline(pipeline({ checks: "await" }), deps)).toBe(1);
    expect(calls.waited).toEqual([fetched]);
    expect(calls.verified).toEqual([]);
    expect(calls.merged).toEqual([]);
  });

  test("a delivery PR with red CI is merge-ready and lands without waiting for any check", async () => {
    const issue = issueData(standard());
    const pass = renderHeader({ verdict: { kind: "pass" }, patch: P1, head: HEAD, base: TRANSIT, issueRev: issue.bodyRev, design: null });
    const pr = prData({
      baseRefName: TRANSIT,
      checks: [
        { name: "test", state: "failure" },
        { name: "lint", state: "pending" },
      ],
      comments: [comment(1, "2026-11-03T01:00:00Z", pass)],
    });
    const { calls, deps, pipeline } = harness({ checks: 1 });
    const outcome = await landPipelineDetailed(
      pipeline({
        pr,
        base: TRANSIT,
        checks: "skip",
        verify: async (head) => {
          calls.verified.push(head);
          return checkPrMergeReady(pr, issue, { issue: issue.ref, head: null }, { patch: P1 });
        },
      }),
      deps,
    );
    expect(outcome).toEqual({ kind: "merged", head: fetched, rebased: false, patchId: P1 });
    expect(calls.waited).toEqual([]);
    expect(calls.verified).toEqual([fetched]);
    expect(calls.merged).toEqual([fetched]);
  });

  test("merge-ready problems stop the landing without merging", async () => {
    const { calls, deps, pipeline } = harness();
    const code = await landPipeline(
      pipeline({
        verify: async (head) => {
          calls.verified.push(head);
          return [err("review", "没有对当前输入有效的 review 结论")];
        },
      }),
      deps,
    );
    expect(code).toBe(1);
    expect(calls.verified).toEqual([fetched]);
    expect(calls.merged).toEqual([]);
    expect(calls.lines.join("")).toContain("ERROR review");
  });

  test("a refused merge stops without a readback", async () => {
    const { calls, deps, pipeline } = harness({ mergeOk: false });
    expect(await landPipeline(pipeline(), deps)).toBe(1);
    expect(calls.merged).toEqual([fetched]);
    expect(calls.readbacks).toEqual([]);
    expect(calls.lines.join("")).toContain("merge failed");
  });

  test("a PR that GitHub did not report MERGED stops without a readback", async () => {
    const { calls, deps, pipeline } = harness({ state: "CLOSED" });
    expect(await landPipeline(pipeline(), deps)).toBe(1);
    expect(calls.readbacks).toEqual([]);
    expect(calls.lines.join("")).toContain("PR 状态是 CLOSED");
  });

  test("a readback that fails turns the landing into a failure", async () => {
    const { calls, deps, pipeline } = harness();
    const code = await landPipeline(
      pipeline({
        readback: async (state) => {
          calls.readbacks.push(state.state);
          return { ok: false, detail: "PR 已 MERGED，但 acme/app#7 是 OPEN" };
        },
      }),
      deps,
    );
    expect(code).toBe(1);
    expect(calls.merged).toEqual([fetched]);
    expect(calls.readbacks).toEqual(["MERGED"]);
  });

  test("workspace cleanup failure warns without masking a primary exit-1 failure", async () => {
    const { calls, deps, pipeline } = harness({ checks: 1 });
    const failingClose: LandDeps = {
      ...deps,
      workspace: async () => ({
        path: "/w",
        close: async () => {
          throw new Error("rm failed");
        },
      }),
    };
    expect(await landPipeline(pipeline(), failingClose)).toBe(1);
    expect(calls.lines.join("")).toContain("WARN  cleanup  工作区清理失败：rm failed");
  });
});

describe("land readback", () => {
  const root: Ref = { repo, number: 11 };
  const sub: Ref = { repo, number: 12 };
  const keyOf = (r: Ref): string => `${r.repo.owner}/${r.repo.name}#${r.number}`;

  const readbackDeps = (script: Record<string, readonly ("OPEN" | "CLOSED")[]>) => {
    const calls = { reads: [] as string[], sleeps: [] as number[], lines: [] as string[] };
    const queues = new Map(Object.entries(script).map(([key, states]) => [key, [...states]]));
    let now = 0;
    const deps: ReadbackDeps = {
      issueState: async (r) => {
        const key = keyOf(r);
        calls.reads.push(key);
        const states = queues.get(key) ?? [];
        const state = states.length > 1 ? states.shift() : states[0];
        if (state === undefined) throw new Error(`no scripted state for ${key}`);
        return state;
      },
      now: () => now,
      sleep: async (ms) => {
        calls.sleeps.push(ms);
        now += ms;
      },
      log: (line) => {
        calls.lines.push(line);
      },
    };
    return { calls, deps };
  };

  test("a tree readback that already reads CLOSED returns at once", async () => {
    const { calls, deps } = readbackDeps({ [keyOf(root)]: ["CLOSED"], [keyOf(sub)]: ["CLOSED"] });
    expect(await readbackTree([root, sub], 20, 60, deps)).toEqual({ ok: true, detail: "2 个树 issue 全部 CLOSED" });
    expect(calls.sleeps).toEqual([]);
    expect(calls.lines).toEqual([]);
  });

  test("a tree readback waits for the root issue to propagate CLOSED", async () => {
    const { calls, deps } = readbackDeps({ [keyOf(root)]: ["OPEN", "CLOSED"], [keyOf(sub)]: ["CLOSED"] });
    expect(await readbackTree([root, sub], 20, 60, deps)).toEqual({ ok: true, detail: "2 个树 issue 全部 CLOSED" });
    expect(calls.sleeps).toEqual([20_000]);
    expect(calls.lines).toEqual(["readback\t等待 acme/app#11 CLOSED（最多 60s）\n"]);
  });

  test("a tree readback fails with the existing message only after the bound", async () => {
    const { calls, deps } = readbackDeps({ [keyOf(root)]: ["OPEN"], [keyOf(sub)]: ["CLOSED"] });
    expect(await readbackTree([root, sub], 20, 60, deps)).toEqual({ ok: false, detail: "仍未 CLOSED：acme/app#11" });
    expect(calls.sleeps).toEqual([20_000, 20_000, 20_000]);
    expect(calls.lines).toHaveLength(1);
  });
});

describe("tree landing order", () => {
  test("tree PRs land every other repo first and the root repo last", () => {
    const app = { owner: "acme", name: "app" };
    const lib = { owner: "acme", name: "lib" };
    const infra = { owner: "acme", name: "infra" };
    expect(
      landOrder([{ repo: app }, { repo: infra }, { repo: lib }], app).map((s) => s.repo.name),
    ).toEqual(["infra", "lib", "app"]);
    expect(landOrder([{ repo: app }], app).map((s) => s.repo.name)).toEqual(["app"]);
  });
});

describe("transit status of a single issue root", () => {
  const lib = { owner: "acme", name: "lib" };
  const TIP = "t".repeat(40);
  const AGENT_CONFIG = standard({ faces: ["agent-config"], outcomes: ["- 结果 1 [新]：配置生效"] });
  const CLI = standard({ faces: ["cli"], outcomes: ["- 结果 1 [新]：输出包含新字段"] });
  const NO_CODE = ["# t", "类型：无代码变更", "## 现场", "> 旧说法", "## 目标", "x", "## 范围", "- docs/a.md", "## 预期结果", "- 结果 1：改说法", "## 范围边界", "x"].join("\n");
  const GREEN = { checks: [{ name: "check", state: "success" as const }] };
  const sameIssue = (a: Ref, b: Ref): boolean => a.number === b.number && a.repo.name === b.repo.name;

  const sessionRecord = (o: TypedOutcome, head = HEAD): EvidenceRecord =>
    recordFor(o, {
      face: "agent-config",
      step: "session",
      capture: { kind: "attach" },
      checkouts: [{ repo: "acme/app", path: "/w", head, patchId: null, cleanBefore: true, cleanAfter: true }],
    });

  const transitPr = (root: IssueData, subs: readonly IssueData[], over: Partial<PrData>): PrData => {
    const closing = [root.ref, ...subs.filter((s) => s.state === "OPEN").map((s) => s.ref)];
    return prData({
      ref: { repo, number: 90 },
      body: ["Tree acme/app#7", "", "## 摘要", "x", "## 关闭", ...closing.map((r) => `Closes ${r.repo.owner}/${r.repo.name}#${r.number}`)].join("\n"),
      headRefName: TRANSIT,
      baseRefName: "main",
      closingIssues: closing,
      ...over,
    });
  };

  const mergedInto = (child: IssueData): MergedPr => ({
    ref: { repo: codeRepo(child.body, child.ref.repo), number: 200 + child.ref.number },
    body: `Closes acme/app#${child.ref.number}`,
    headRefOid: HEAD,
    mergeCommit: H2,
    mergedAt: "2026-11-02T00:00:00Z",
  });

  const subIssue = (number: number, over: Partial<IssueData> = {}): IssueData =>
    issueData("", { ref: { repo, number }, parent: { repo, number: 7 }, title: `fix ${number}`, ...over });

  type Scenario = {
    readonly text: string;
    readonly subs?: readonly IssueData[];
    readonly merged?: readonly number[];
    readonly deliveries?: readonly PrData[];
    readonly pr?: Partial<PrData> | null;
    readonly records?: boolean;
    readonly rootOver?: Partial<IssueData>;
  };

  const setup = (s: Scenario) => {
    const subs = s.subs ?? [];
    const root = issueData(s.text, { subIssues: subs.map((x) => ({ ref: x.ref, state: x.state, title: x.title })), ...s.rootOver });
    const issues = [root, ...subs];
    const pr = s.pr === null ? null : transitPr(root, subs, s.pr ?? {});
    const calls = { checks: 0, prsFrom: [] as string[] };
    const deps: TreeDeps = {
      getIssue: async (ref) => {
        const found = issues.find((i) => sameIssue(i.ref, ref));
        if (found === undefined) throw new Error(`no issue ${ref.number}`);
        return found;
      },
      getPr: async (ref) => {
        const delivery = s.deliveries?.find((p) => sameIssue(p.ref, ref));
        if (delivery !== undefined) return delivery;
        if (pr === null) throw new Error("no transit PR");
        return pr;
      },
      prsFrom: async (r, head, state) => {
        calls.prsFrom.push(`${r.name} ${head} ${state}`);
        return state === "open" && pr !== null && r.name === pr.ref.repo.name ? [pr.ref] : [];
      },
      branchHead: async () => TIP,
      branchPatchIds: async () => {
        throw new Error("only a tree root compares pack heads with the branch");
      },
      transitMerge: async (child) => (s.merged?.includes(child.ref.number) ? mergedInto(child) : null),
      transitPrs: async (r) =>
        (s.deliveries ?? [])
          .filter((p) => p.ref.repo.name === r.name)
          .map((p) => ({ ref: p.ref, body: p.body, headRefOid: p.headRefOid, mergeCommit: H2, mergedAt: "2026-11-02T00:00:00Z" })),
      mergedPrPatchIds: async () => ({ patchId: P1, patchIdU0: P1 }),
      integrationMerges: async () => {
        throw new Error("only a tree root has an integration issue");
      },
      runCheck: async (t) => {
        calls.checks += 1;
        if (t.kind !== "pr" || t.body.kind !== "standard") throw new Error("expected a standard root judged on the transit PR");
        const records = s.records === true ? [sessionRecord(firstOutcome(t.body))] : [];
        const check = await checkEvidence(t.issue, t.body, records, { kind: "pr", pr: t.pr }, { patch: P1, base: null });
        return { check, problems: [] };
      },
    };
    return { root, pr, deps, calls };
  };

  const packComment = async (text: string, o: { head: string; patch: string }): Promise<Comment> => {
    const body = standardBody(text);
    const check = await checkEvidence(issueData(text), body, [sessionRecord(firstOutcome(body), o.head)], { kind: "pr", pr: prData({ headRefOid: o.head }) }, { patch: o.patch, base: null });
    return comment(9, "2026-11-03T02:00:00Z", renderPack(toPack(check, "2026-11-03T02:00:00Z"), [], check));
  };

  const messages = (d: readonly { message: string }[]): string[] => d.map((x) => x.message);

  test("a root whose own PR is not in the transit branch, and a missing transit PR, are reported and nothing else", async () => {
    const unmerged = setup({ text: NO_CODE, merged: [], pr: GREEN });
    const status = await treeStatus(unmerged.root.ref, unmerged.deps);
    expect(status.blocking.map((p) => `${p.where} ${p.message}`)).toEqual(["acme/app#7 还没有合入 tree/acme-app-7 的 PR"]);

    const noPr = setup({ text: NO_CODE, merged: [7], pr: null });
    const missing = await treeStatus(noPr.root.ref, noPr.deps);
    expect(missing.missingTreePrRepos).toEqual([repo]);
    expect(missing.treePrs).toEqual([]);
    expect(missing.blocking).toEqual([]);
    expect(missing.waiting).toEqual([]);
    expect(missing.problems.map((p) => p.severity)).toEqual(["error"]);
  });

  test("a failing check on the transit PR blocks and a pending one waits, before any evidence is judged", async () => {
    const failing = setup({ text: AGENT_CONFIG, merged: [7], pr: { checks: [{ name: "check", state: "failure" }, { name: "evidence/x", state: "failure" }] } });
    const failed = await treeStatus(failing.root.ref, failing.deps);
    expect(messages(failed.blocking)).toEqual(["check：failure（先修复失败检查）"]);
    expect(failed.waiting).toEqual([]);
    expect(failing.calls.checks).toBe(0);

    const pending = setup({ text: AGENT_CONFIG, merged: [7], pr: { checks: [{ name: "check", state: "pending" }] } });
    const waiting = await treeStatus(pending.root.ref, pending.deps);
    expect(messages(waiting.waiting)).toEqual(["check：pending（检查仍在运行，等待完成）"]);
    expect(waiting.blocking).toEqual([]);
    expect(pending.calls.checks).toBe(0);
  });

  test("a standard root needs its results proven on the transit PR: no records, or records without a pack, are not ready", async () => {
    const bare = setup({ text: AGENT_CONFIG, merged: [7], pr: GREEN });
    const noRecords = await treeStatus(bare.root.ref, bare.deps);
    expect(noRecords.blocking).toHaveLength(1);
    expect(noRecords.blocking[0]?.message).toContain("的证据在中转 PR 上不齐全");

    const recorded = setup({ text: AGENT_CONFIG, merged: [7], pr: GREEN, records: true });
    const noPack = await treeStatus(recorded.root.ref, recorded.deps);
    expect(messages(noPack.blocking)).toEqual(["中转 PR 上没有证据包：先 ghc ev publish acme/app#90"]);
  });

  test("a pack on the transit PR taken for another patch does not cover the current one", async () => {
    const stale = await packComment(AGENT_CONFIG, { head: H2, patch: P2 });
    const s = setup({ text: AGENT_CONFIG, merged: [7], pr: { ...GREEN, comments: [stale] }, records: true });
    const status = await treeStatus(s.root.ref, s.deps);
    expect(status.blocking).toHaveLength(1);
    expect(status.blocking[0]?.message).toContain("最新证据包与中转 PR 当前补丁不等");
    expect(status.treePrs).toHaveLength(1);
  });

  const evidenceVerdict = (id: number, pack: Comment, kind: "pass" | "fail"): Comment =>
    comment(id, "2026-11-03T03:00:00Z", `${evidenceHeaderFor([pack], "acme/app#90", { kind }).header}\n\n结果 1：看点与输出不符`);

  test("a covering pack lands only with an evidence review PASS bound to it: none or FAIL blocks the merge", async () => {
    const pack = await packComment(AGENT_CONFIG, { head: HEAD, patch: P1 });
    const statusWith = async (comments: readonly Comment[]) => {
      const s = setup({ text: AGENT_CONFIG, merged: [7], pr: { ...GREEN, comments }, records: true });
      return treeStatus(s.root.ref, s.deps);
    };

    const unreviewed = await statusWith([pack]);
    expect(messages(unreviewed.blocking)).toEqual([
      `最新证据包 ${pack.url} 还没有证据审查结论：由独立只读审者按 review-pr 审查证据后运行 ghc gate header acme/app#90 --result PASS|FAIL 发布`,
    ]);

    const failed = await statusWith([pack, evidenceVerdict(10, pack, "fail")]);
    expect(messages(failed.blocking)).toEqual([
      "最新证据包的证据审查结论为 FAIL（u10）：按结论重采后重新 ghc ev publish acme/app#90 并重审",
    ]);

    const passed = await statusWith([pack, evidenceVerdict(10, pack, "fail"), evidenceVerdict(11, pack, "pass")]);
    expect(passed.problems).toEqual([]);
  });

  test("a pack covers the current patch by its head or by its patch id, so a rebase of the transit branch keeps it valid", async () => {
    for (const taken of [{ head: HEAD, patch: P1 }, { head: H2, patch: P1 }]) {
      const pack = await packComment(AGENT_CONFIG, taken);
      const s = setup({ text: AGENT_CONFIG, merged: [7], pr: { ...GREEN, comments: [pack, evidenceVerdict(10, pack, "pass")] }, records: true });
      const status = await treeStatus(s.root.ref, s.deps);
      expect(status.problems).toEqual([]);
      expect(status.treePrs).toEqual([{ repo, pr: { repo, number: 90 } }]);
      expect(status.missingTreePrRepos).toEqual([]);
    }
  });

  test("a green test check on the transit PR does not replace the records of a testable root", async () => {
    const bare = setup({ text: CLI, merged: [7], pr: { checks: [{ name: "test", state: "success" }] } });
    const status = await treeStatus(bare.root.ref, bare.deps);
    expect(status.blocking).toHaveLength(1);
    expect(status.blocking[0]?.message).toContain("的证据在中转 PR 上不齐全");
  });

  test("a no-code root needs no evidence at all", async () => {
    const s = setup({ text: NO_CODE, merged: [7], pr: GREEN });
    const status = await treeStatus(s.root.ref, s.deps);
    expect(status.problems).toEqual([]);
    expect(status.treePrs).toHaveLength(1);
    expect(s.calls.checks).toBe(0);
  });

  test("an open sub-issue without a PR in the transit branch holds the root back, a closed one does not", async () => {
    const open = subIssue(8);
    const unmerged = setup({ text: NO_CODE, subs: [open], merged: [7], pr: GREEN });
    const held = await treeStatus(unmerged.root.ref, unmerged.deps);
    expect(held.blocking.map((p) => `${p.where} ${p.message}`)).toEqual(["acme/app#8 还没有合入 tree/acme-app-7 的 PR"]);

    const merged = setup({ text: NO_CODE, subs: [open], merged: [7, 8], pr: GREEN });
    expect((await treeStatus(merged.root.ref, merged.deps)).problems).toEqual([]);

    const closed = setup({ text: NO_CODE, subs: [subIssue(8, { state: "CLOSED" })], merged: [7], pr: GREEN });
    expect((await treeStatus(closed.root.ref, closed.deps)).problems).toEqual([]);
  });

  const delivered = (number: number, verdicts: readonly ("pass" | "fail")[], over: Partial<PrData> = {}): PrData =>
    prData({
      ref: { repo, number },
      state: "MERGED",
      baseRefName: TRANSIT,
      labels: [],
      comments: verdicts.map((v, i) =>
        comment(
          number * 10 + i,
          "2026-11-03T01:00:00Z",
          renderHeader({ verdict: v === "pass" ? { kind: "pass" } : { kind: "fail", gate: null }, patch: P1, head: HEAD, base: TRANSIT, issueRev: issueData().bodyRev, design: null }),
        ),
      ),
      ...over,
    });

  test("every PR merged into the transit branch needs a valid PASS, whatever its label and whether its issue is still open", async () => {
    const closed = subIssue(8, { state: "CLOSED" });
    const ofClosed = { body: "Closes acme/app#8" };
    const statusOf = async (deliveries: readonly PrData[]) => {
      const s = setup({ text: NO_CODE, subs: [closed], merged: [7], pr: GREEN, deliveries });
      return treeStatus(s.root.ref, s.deps);
    };

    expect((await statusOf([delivered(70, ["pass"]), delivered(80, ["fail", "pass"], ofClosed)])).problems).toEqual([]);

    const rejected = await statusOf([
      delivered(70, ["pass"]),
      delivered(71, []),
      delivered(72, ["pass", "fail"]),
      delivered(80, [], ofClosed),
      delivered(81, ["pass"], { body: "no issue" }),
    ]);
    expect(rejected.blocking.map((p) => p.where)).toEqual(["acme/app#71", "acme/app#72", "acme/app#80", "acme/app#81"]);
    expect(rejected.unreviewed).toEqual(rejected.blocking);
    expect(messages(rejected.blocking)[0]).toContain("没有任何 review Gate 结论");
    expect(messages(rejected.blocking)[1]).toContain("FAIL 而非 PASS");
    expect(messages(rejected.blocking)[3]).toContain("没有 `Closes owner/repo#N`");
  });

  test("the transit repos start from the repo the root's code lives in", async () => {
    const text = standard({ faces: ["cli"], outcomes: ["- 结果 1 [新]：输出包含新字段"], context: ["- **Repo**: acme/lib", "- **Anchors**: `src/run.ts` 的 `run`"] });
    const s = setup({ text, merged: [7], pr: { ref: { repo: lib, number: 90 }, checks: [{ name: "test", state: "success" }] } });
    const status = await treeStatus(s.root.ref, s.deps, { deferEvidence: true });
    expect(status.problems).toEqual([]);
    expect(status.repos).toEqual([lib]);
    expect(status.treePrs).toEqual([{ repo: lib, pr: { repo: lib, number: 90 } }]);
    expect(s.calls.prsFrom.every((c) => c.startsWith("lib "))).toBe(true);
  });

  test("a tree root keeps its own rules: sub-issues are required and so is the integration issue", async () => {
    const empty = setup({ text: rootText("根因扩散"), pr: GREEN });
    expect(messages((await treeStatus(empty.root.ref, empty.deps)).blocking)).toEqual(["树根没有 sub-issue"]);

    const child = subIssue(8);
    const noIntegration = setup({ text: rootText("根因扩散"), subs: [child], merged: [8], pr: GREEN });
    expect(messages((await treeStatus(noIntegration.root.ref, noIntegration.deps)).problems)).toEqual(["树里没有总体验收 issue"]);
  });

  test("an issue under another issue, or a body outside the contract, is not a transit root", async () => {
    const nested = setup({ text: standard(), rootOver: { parent: { repo, number: 1 } }, pr: GREEN });
    const top = issueData("", { ref: { repo, number: 1 } });
    const withTop = { ...nested.deps, getIssue: async (r: Ref) => (r.number === 1 ? top : nested.deps.getIssue(r)) };
    expect(messages((await treeStatus(nested.root.ref, withTop)).blocking)).toEqual(["挂在 acme/app#1 下：只有顶层 issue 是中转根"]);

    const broken = setup({ text: "没有模板", pr: GREEN });
    expect(messages((await treeStatus(broken.root.ref, broken.deps)).blocking)).toEqual(["正文不合契约：先 ghc lint 修复"]);
  });

  test("treeStatus blocks cross-repo sub-issues on single-issue roots and out-of-plan dynamic findings on trees without expanding repos", async () => {
    const other = { owner: "acme", name: "other" };
    const crossSub = subIssue(8, {
      ref: { repo: other, number: 8 },
      body: standard({ role: "发现", form: "集成", context: ["- **Repo**: acme/other", "- **Anchors**: a.ts"] }),
    });
    const single = setup({ text: NO_CODE, subs: [crossSub], merged: [7, 8], pr: GREEN });
    const singleStatus = await treeStatus(single.root.ref, single.deps);
    expect(singleStatus.repos).toEqual([repo]);
    expect(singleStatus.blocking.some((p) => p.where === "acme/other#8" && p.message.includes("禁止挂载跨仓 sub-issue"))).toBe(true);

    const ownerSub = subIssue(10, {
      body: standard({ role: "owner", form: "集成", context: ["- **Repo**: acme/app", "- **Anchors**: a.ts"] }),
    });
    const rogueFinding = subIssue(11, {
      ref: { repo: other, number: 11 },
      body: standard({ role: "发现", form: "集成", context: ["- **Repo**: acme/other", "- **Anchors**: b.ts"] }),
    });
    const mismatchFinding = subIssue(12, {
      body: standard({ role: "发现", form: "集成", context: ["- **Repo**: acme/other", "- **Anchors**: c.ts"] }),
    });
    const integ = subIssue(9, {
      body: integrationText(["acme/app#10"], "acme/app#10", "acme/app#10"),
    });
    const tree = setup({
      text: rootText("根因扩散"),
      subs: [ownerSub, integ, rogueFinding, mismatchFinding],
      merged: [10, 11, 12],
      pr: GREEN,
    });
    const treeRes = await treeStatus(
      tree.root.ref,
      { ...tree.deps, integrationMerges: async () => ({ problems: [] }) },
      { deferEvidence: true },
    );
    expect(treeRes.repos).toEqual([repo]);
    expect(treeRes.blocking.some((p) => p.where === "acme/other#11" && p.message.includes("未计划仓库"))).toBe(true);
    expect(treeRes.blocking.some((p) => p.where === "acme/app#12" && p.message.includes("必须与所在仓"))).toBe(true);
  });

  describe("land --tree", () => {
    type States = Record<number, readonly ("OPEN" | "CLOSED")[]>;

    const landHarness = (states: States) => {
      const calls = { merged: [] as string[], reads: [] as string[], sleeps: [] as number[], lines: [] as string[] };
      const queues = new Map(Object.entries(states).map(([n, s]) => [Number(n), [...s]]));
      let now = 0;
      const deps: LandDeps = {
        workspace: async () => ({ path: "/w", close: async () => {} }),
        fetchRefs: async () => {},
        revParse: async () => HEAD,
        checkoutDetached: async () => {},
        rebaseOnto: async () => ({ kind: "up-to-date", head: HEAD }),
        localPatchId: async () => P1,
        pushWithLease: async () => {},
        waitChecks: async () => 0,
        squashMerge: async (r, head) => {
          calls.merged.push(`${r.number}@${head}`);
          return { ok: true, output: "" };
        },
        prState: async () => ({ state: "MERGED", headRefOid: HEAD, baseRefName: "main", defaultBranch: "main" }),
        issueState: async (r) => {
          calls.reads.push(`${r.repo.name}#${r.number}`);
          const queue = queues.get(r.number) ?? [];
          const state = queue.length > 1 ? queue.shift() : queue[0];
          if (state === undefined) throw new Error(`no scripted state for #${r.number}`);
          return state;
        },
        now: () => now,
        sleep: async (ms) => {
          calls.sleeps.push(ms);
          now += ms;
        },
        log: (line) => {
          calls.lines.push(line);
        },
      };
      return { calls, deps };
    };

    const options = { pollSeconds: 20, timeoutSeconds: 60 };

    test("a single issue root without sub-issues lands its transit PR and waits for the root alone to read CLOSED", async () => {
      const s = setup({ text: NO_CODE, merged: [7], pr: { checks: [{ name: "test", state: "success" }] } });
      const { calls, deps } = landHarness({ 7: ["OPEN", "CLOSED"] });
      expect(await landTreeDetailed(s.root.ref, options, deps, s.deps)).toEqual({ kind: "merged", landedPrs: [{ repo, number: 90 }] });
      expect(calls.merged).toEqual([`90@${HEAD}`]);
      expect(calls.reads).toEqual(["app#7", "app#7"]);
      expect(calls.sleeps).toEqual([20_000]);
    });

    test("a delivery PR merged without a review keeps the transit PR from landing", async () => {
      const s = setup({ text: NO_CODE, merged: [7], pr: GREEN, deliveries: [delivered(70, [])] });
      const { calls, deps } = landHarness({ 7: ["CLOSED"] });
      expect((await landTreeDetailed(s.root.ref, options, deps, s.deps)).kind).toBe("not_merge_ready");
      expect(calls.merged).toEqual([]);
    });

    test("a landed tree leaves the queue at once, except a bug issue, whose place is kept until the issues it affects are amended", async () => {
      const left = async (text: string): Promise<{ readonly kind: string; readonly left: number }> => {
        const pack = await packComment(text, { head: HEAD, patch: P1 });
        const s = setup({ text, merged: [7], pr: { ...GREEN, comments: [pack, evidenceVerdict(10, pack, "pass")] }, records: true });
        const { deps } = landHarness({ 7: ["CLOSED"] });
        let count = 0;
        const leaveQueue = async () => {
          count += 1;
        };
        return { kind: (await landTreeDetailed(s.root.ref, options, { ...deps, leaveQueue }, s.deps)).kind, left: count };
      };
      expect(await left(AGENT_CONFIG)).toEqual({ kind: "merged", left: 1 });
      expect(await left(`类型：bug\n${AGENT_CONFIG}`)).toEqual({ kind: "merged", left: 0 });
    });

    test("a single issue root with a sub-issue reads both back, and one that never closes fails the landing", async () => {
      const sub = subIssue(8);
      const s = setup({ text: NO_CODE, subs: [sub], merged: [7, 8], pr: { checks: [{ name: "test", state: "success" }] } });
      const closing = landHarness({ 7: ["OPEN", "CLOSED"], 8: ["OPEN", "CLOSED"] });
      expect((await landTreeDetailed(s.root.ref, options, closing.deps, s.deps)).kind).toBe("merged");
      expect(closing.calls.reads).toEqual(["app#7", "app#8", "app#7", "app#8"]);

      const stuck = landHarness({ 7: ["CLOSED"], 8: ["OPEN"] });
      expect(await landTreeDetailed(s.root.ref, options, stuck.deps, s.deps)).toEqual({ kind: "readback_failed", detail: "仍未 CLOSED：acme/app#8" });
      expect(stuck.calls.merged).toEqual([`90@${HEAD}`]);
    });

    test("a single issue root without a transit PR is not landed", async () => {
      const s = setup({ text: NO_CODE, merged: [7], pr: null });
      const { calls, deps } = landHarness({ 7: ["CLOSED"] });
      const outcome = await landTreeDetailed(s.root.ref, options, deps, s.deps);
      expect(outcome.kind).toBe("not_merge_ready");
      expect(calls.merged).toEqual([]);
      expect(calls.reads).toEqual([]);
    });

    test("direct mode does not re-run evidence check after rebase and polls mergeable out of UNKNOWN", async () => {
      const pack = await packComment(AGENT_CONFIG, { head: HEAD, patch: P1 });
      const s = setup({ text: AGENT_CONFIG, merged: [7], pr: { ...GREEN, comments: [pack, evidenceVerdict(10, pack, "pass")] }, records: true });
      const baseHarness = landHarness({ 7: ["CLOSED"] });
      const mergeableStates: PrData["mergeable"][] = ["UNKNOWN", "MERGEABLE"];
      let mergeableCalls = 0;
      const deps: LandDeps = {
        ...baseHarness.deps,
        queueMode: async () => "direct",
        rebaseOnto: async () => ({
          kind: "rebased",
          oldHead: HEAD,
          newHead: H2,
          oldPatch: P1,
          newPatch: P2,
          oldPatchU0: "9".repeat(40),
          newPatchU0: "9".repeat(40),
        }),
        prMergeable: async () => {
          mergeableCalls += 1;
          return mergeableStates.length > 1 ? mergeableStates.shift()! : mergeableStates[0]!;
        },
      };
      const outcome = await landTreeDetailed(s.root.ref, options, deps, s.deps);
      expect(outcome).toEqual({ kind: "merged", landedPrs: [{ repo, number: 90 }] });
      expect(s.calls.checks).toBe(1);
      expect(mergeableCalls).toBe(2);
      expect(baseHarness.calls.merged).toEqual([`90@${H2}`]);
      expect(baseHarness.calls.sleeps).toEqual([20_000]);
    });

    test("native merge queue enqueues, supports enqueueOnly, polls until merged, and handles eviction/closed/timeout", async () => {
      const s = setup({ text: NO_CODE, merged: [7], pr: { nodeId: "PR_90", checks: [{ name: "test", state: "success" }] } });
      const enqueued: string[] = [];
      const h1 = landHarness({ 7: ["CLOSED"] });
      const enqueueOnlyOutcome = await landTreeDetailed(
        s.root.ref,
        { ...options, enqueueOnly: true },
        {
          ...h1.deps,
          queueMode: async () => "native",
          enqueueNative: async (id, head) => {
            enqueued.push(`${id}@${head}`);
            return { ok: true, output: "QUEUED" };
          },
        },
        s.deps,
      );
      expect(enqueueOnlyOutcome).toEqual({
        kind: "queued",
        queuedPrs: [{ pr: { repo, number: 90 }, mode: "native" }],
        landedPrs: [],
      });
      expect(enqueued).toEqual([`PR_90@${HEAD}`]);

      const snapshots: PrQueueSnapshot[] = [
        { state: "OPEN", headRefOid: HEAD, mergeable: "MERGEABLE", isInMergeQueue: true, mergeQueueState: "QUEUED", labels: [], latestComment: null },
        { state: "MERGED", headRefOid: HEAD, mergeable: "MERGEABLE", isInMergeQueue: false, mergeQueueState: null, labels: [], latestComment: null },
      ];
      const h2 = landHarness({ 7: ["CLOSED"] });
      const mergedOutcome = await landTreeDetailed(
        s.root.ref,
        options,
        {
          ...h2.deps,
          queueMode: async () => "native",
          enqueueNative: async () => ({ ok: true, output: "QUEUED" }),
          prQueueSnapshot: async () => (snapshots.length > 1 ? snapshots.shift()! : snapshots[0]!),
        },
        s.deps,
      );
      expect(mergedOutcome).toEqual({ kind: "merged", landedPrs: [{ repo, number: 90 }] });
      expect(h2.calls.sleeps).toEqual([20_000]);

      const h3 = landHarness({ 7: ["CLOSED"] });
      const evictedOutcome = await landTreeDetailed(
        s.root.ref,
        options,
        {
          ...h3.deps,
          queueMode: async () => "native",
          enqueueNative: async () => ({ ok: true, output: "QUEUED" }),
          prQueueSnapshot: async () => ({
            state: "OPEN",
            headRefOid: HEAD,
            mergeable: "CONFLICTING",
            isInMergeQueue: false,
            mergeQueueState: null,
            labels: [],
            latestComment: comment(1, "2026-11-03T00:00:00Z", "CI failed in merge queue"),
          }),
        },
        s.deps,
      );
      expect(evictedOutcome).toMatchObject({
        kind: "pr_blocked",
        pr: { repo, number: 90 },
        outcome: { kind: "queue_evicted" },
      });
      if (evictedOutcome.kind === "pr_blocked" && evictedOutcome.outcome.kind === "queue_evicted") {
        expect(evictedOutcome.outcome.detail).toContain("CI failed in merge queue");
      }

      const h4 = landHarness({ 7: ["CLOSED"] });
      const closedOutcome = await landTreeDetailed(
        s.root.ref,
        options,
        {
          ...h4.deps,
          queueMode: async () => "native",
          enqueueNative: async () => ({ ok: true, output: "QUEUED" }),
          prQueueSnapshot: async () => ({
            state: "CLOSED",
            headRefOid: HEAD,
            mergeable: "MERGEABLE",
            isInMergeQueue: false,
            mergeQueueState: null,
            labels: [],
            latestComment: null,
          }),
        },
        s.deps,
      );
      expect(closedOutcome).toMatchObject({ kind: "pr_blocked", outcome: { kind: "merge_refused" } });

      const h5 = landHarness({ 7: ["CLOSED"] });
      const timeoutOutcome = await landTreeDetailed(
        s.root.ref,
        options,
        {
          ...h5.deps,
          queueMode: async () => "native",
          enqueueNative: async () => ({ ok: true, output: "QUEUED" }),
          prQueueSnapshot: async () => ({
            state: "OPEN",
            headRefOid: HEAD,
            mergeable: "MERGEABLE",
            isInMergeQueue: true,
            mergeQueueState: "QUEUED",
            labels: [],
            latestComment: null,
          }),
        },
        s.deps,
      );
      expect(timeoutOutcome).toMatchObject({ kind: "pr_blocked", outcome: { kind: "checks_failed" } });
    });

    test("label merge queue swaps action-required to ready, supports enqueueOnly, polls until merged, and detects eviction", async () => {
      const s = setup({
        text: NO_CODE,
        merged: [7],
        pr: { labels: [MERGE_QUEUE_LABELS.actionRequired], checks: [{ name: "test", state: "success" }] },
      });
      const labelOps: string[] = [];
      const h1 = landHarness({ 7: ["CLOSED"] });
      const queued = await landTreeDetailed(
        s.root.ref,
        { ...options, enqueueOnly: true },
        {
          ...h1.deps,
          queueMode: async () => "label",
          removeLabel: async (_ref, label) => {
            labelOps.push(`-${label}`);
          },
          addLabel: async (_ref, label) => {
            labelOps.push(`+${label}`);
          },
        },
        s.deps,
      );
      expect(queued).toEqual({
        kind: "queued",
        queuedPrs: [{ pr: { repo, number: 90 }, mode: "label" }],
        landedPrs: [],
      });
      expect(labelOps).toEqual([`-${MERGE_QUEUE_LABELS.actionRequired}`, `+${MERGE_QUEUE_LABELS.ready}`]);

      const snapshots: PrQueueSnapshot[] = [
        { state: "OPEN", headRefOid: HEAD, mergeable: "MERGEABLE", isInMergeQueue: false, mergeQueueState: null, labels: [MERGE_QUEUE_LABELS.processing], latestComment: null },
        { state: "MERGED", headRefOid: HEAD, mergeable: "MERGEABLE", isInMergeQueue: false, mergeQueueState: null, labels: [], latestComment: null },
      ];
      const h2 = landHarness({ 7: ["CLOSED"] });
      const merged = await landTreeDetailed(
        s.root.ref,
        options,
        {
          ...h2.deps,
          queueMode: async () => "label",
          removeLabel: async () => {},
          addLabel: async () => {},
          prQueueSnapshot: async () => (snapshots.length > 1 ? snapshots.shift()! : snapshots[0]!),
        },
        s.deps,
      );
      expect(merged).toEqual({ kind: "merged", landedPrs: [{ repo, number: 90 }] });

      const h3 = landHarness({ 7: ["CLOSED"] });
      const evictedByLabel = await landTreeDetailed(
        s.root.ref,
        options,
        {
          ...h3.deps,
          queueMode: async () => "label",
          removeLabel: async () => {},
          addLabel: async () => {},
          prQueueSnapshot: async () => ({
            state: "OPEN",
            headRefOid: HEAD,
            mergeable: "CONFLICTING",
            isInMergeQueue: false,
            mergeQueueState: null,
            labels: [MERGE_QUEUE_LABELS.actionRequired],
            latestComment: comment(2, "2026-11-03T00:00:00Z", "Merge conflict with main"),
          }),
        },
        s.deps,
      );
      expect(evictedByLabel).toMatchObject({ kind: "pr_blocked", outcome: { kind: "queue_evicted" } });
      if (evictedByLabel.kind === "pr_blocked" && evictedByLabel.outcome.kind === "queue_evicted") {
        expect(evictedByLabel.outcome.detail).toContain("Merge conflict with main");
      }

      const h4 = landHarness({ 7: ["CLOSED"] });
      const evictedByMissingLabels = await landTreeDetailed(
        s.root.ref,
        options,
        {
          ...h4.deps,
          queueMode: async () => "label",
          removeLabel: async () => {},
          addLabel: async () => {},
          prQueueSnapshot: async () => ({
            state: "OPEN",
            headRefOid: HEAD,
            mergeable: "MERGEABLE",
            isInMergeQueue: false,
            mergeQueueState: null,
            labels: [],
            latestComment: comment(3, "2026-11-03T00:00:00Z", "Dequeued by bot"),
          }),
        },
        s.deps,
      );
      expect(evictedByMissingLabels).toMatchObject({ kind: "pr_blocked", outcome: { kind: "queue_evicted" } });
    });

    test("label merge queue commit removes preparing without blindly re-adding ready, and adds ready first if preparing stood alone", async () => {
      const sActive = setup({
        text: NO_CODE,
        merged: [7],
        pr: {
          labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
          checks: [{ name: "test", state: "success" }],
        },
      });
      const opsActive: string[] = [];
      const hActive = landHarness({ 7: ["CLOSED"] });
      const committed = await landTreeDetailed(
        sActive.root.ref,
        { ...options, enqueueOnly: true },
        {
          ...hActive.deps,
          queueMode: async () => "label",
          removeLabel: async (_ref, label) => {
            opsActive.push(`-${label}`);
          },
          addLabel: async (_ref, label) => {
            opsActive.push(`+${label}`);
          },
        },
        sActive.deps,
      );
      expect(committed).toEqual({
        kind: "queued",
        queuedPrs: [{ pr: { repo, number: 90 }, mode: "label" }],
        landedPrs: [],
      });
      expect(opsActive).toEqual([`-${MERGE_QUEUE_LABELS.preparing}`]);
      expect(hActive.calls.lines.join("")).toContain("acme/app#90 已提交落盘");

      const sPreparingOnly = setup({
        text: NO_CODE,
        merged: [7],
        pr: {
          labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.actionRequired],
          checks: [{ name: "test", state: "success" }],
        },
      });
      const opsOnly: string[] = [];
      const hOnly = landHarness({ 7: ["CLOSED"] });
      const committedFallback = await landTreeDetailed(
        sPreparingOnly.root.ref,
        { ...options, enqueueOnly: true },
        {
          ...hOnly.deps,
          queueMode: async () => "label",
          removeLabel: async (_ref, label) => {
            opsOnly.push(`-${label}`);
          },
          addLabel: async (_ref, label) => {
            opsOnly.push(`+${label}`);
          },
        },
        sPreparingOnly.deps,
      );
      expect(committedFallback).toEqual({
        kind: "queued",
        queuedPrs: [{ pr: { repo, number: 90 }, mode: "label" }],
        landedPrs: [],
      });
      expect(opsOnly).toEqual([
        `-${MERGE_QUEUE_LABELS.actionRequired}`,
        `+${MERGE_QUEUE_LABELS.ready}`,
        `-${MERGE_QUEUE_LABELS.preparing}`,
      ]);
    });

    test("landTreeDetailed refuses to remove preparing when prState detects headRefOid drift from concurrent rebase", async () => {
      const sDrifted = setup({
        text: NO_CODE,
        merged: [7],
        pr: {
          labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
          checks: [{ name: "test", state: "success" }],
        },
      });
      const ops: string[] = [];
      const driftedHead = "f".repeat(40);
      const h = landHarness({ 7: ["OPEN"] });
      const outcome = await landTreeDetailed(
        sDrifted.root.ref,
        { ...options, enqueueOnly: true },
        {
          ...h.deps,
          queueMode: async () => "label",
          prState: async () => ({
            state: "OPEN",
            headRefOid: driftedHead,
            baseRefName: "main",
            defaultBranch: "main",
          }),
          removeLabel: async (_ref, label) => {
            ops.push(`-${label}`);
          },
          addLabel: async (_ref, label) => {
            ops.push(`+${label}`);
          },
        },
        sDrifted.deps,
      );
      expect(ops).toEqual([]);
      expect(outcome.kind).toBe("pr_blocked");
      if (outcome.kind === "pr_blocked") {
        expect(outcome.pr).toEqual({ repo, number: 90 });
        expect(outcome.outcome.kind).toBe("merge_refused");
        if (outcome.outcome.kind === "merge_refused") {
          expect(outcome.outcome.detail).toContain(HEAD.slice(0, 7));
          expect(outcome.outcome.detail).toContain(driftedHead.slice(0, 7));
          expect(outcome.outcome.detail).toContain("u0");
        }
      }
    });

    test("landTreeDetailed lands direct repos first, then records the commit of every label PR before it touches a label", async () => {
      const appSub = subIssue(10, {
        body: standard({ role: "发现", form: "集成", context: ["- **Repo**: acme/app", "- **Anchors**: a.ts"] }),
      });
      const libSub = subIssue(8, {
        ref: { repo: lib, number: 8 },
        body: standard({ role: "发现", form: "集成", context: ["- **Repo**: acme/lib", "- **Anchors**: b.ts"] }),
      });
      const integBodyText = integrationText(["acme/app#10", "acme/lib#8"], "acme/app#10 acme/lib#8", "acme/app#10, acme/lib#8").replace(
        "## 影响范围\n- gui",
        "## 影响范围\n- agent-config",
      );
      const parsedInteg = parseIssue(integBodyText, { repo, hasParent: true }).value;
      if (parsedInteg === null || parsedInteg.kind !== "integration") throw new Error("invalid integration fixture");
      const integRecord: EvidenceRecord = {
        ...sessionRecord(firstOutcome(parsedInteg), HEAD),
        issue: "acme/app#9",
        kind: "新",
        checkouts: [
          { repo: "acme/app", path: "/w/app", head: HEAD, patchId: P1, cleanBefore: true, cleanAfter: true },
          { repo: "acme/lib", path: "/w/lib", head: HEAD, patchId: P1, cleanBefore: true, cleanAfter: true },
        ],
      };
      const integCheck = await checkEvidence(
        subIssue(9, { body: integBodyText }),
        parsedInteg,
        [integRecord],
        { kind: "integration", merges: [] },
        { patch: P1, base: null },
      );
      const integPackComment = comment(99, "2026-11-03T02:00:00Z", renderPack(toPack(integCheck, "2026-11-03T02:00:00Z"), [], integCheck));
      const integSub = subIssue(9, {
        body: integBodyText,
        comments: [integPackComment, comment(100, "2026-11-03T03:00:00Z", evidenceHeaderFor([integPackComment], "acme/app#9", { kind: "pass" }).header)],
      });
      const s = setup({ text: rootText("发现成组"), subs: [appSub, libSub, integSub], merged: [8, 10], pr: GREEN });
      const appPrRef: Ref = { repo, number: 90 };
      const libPrRef: Ref = { repo: lib, number: 91 };

      const makeMultiTree = (
        appOver: Partial<PrData>,
        libOver: Partial<PrData>,
      ): TreeDeps => ({
        ...s.deps,
        branchHead: async () => HEAD,
        integrationMerges: async () => ({ problems: [] }),
        prsFrom: async (r, _head, state) => {
          if (state !== "open") return [];
          return r.name === "lib" ? [libPrRef] : [appPrRef];
        },
        getPr: async (r) => {
          const base = await s.deps.getPr(appPrRef);
          if (r.repo.name === "lib") {
            return {
              ...base,
              ref: libPrRef,
              headRepo: lib,
              body: `Tree acme/app#7\n\n## 摘要\nx\n\n## 关闭\n\nCloses acme/lib#8\n`,
              closingIssues: [libSub.ref],
              ...libOver,
            };
          }
          return {
            ...base,
            body: `Tree acme/app#7\n\n## 摘要\nx\n\n## 关闭\n\nCloses acme/app#7\nCloses acme/app#10\nCloses acme/app#9\n`,
            closingIssues: [s.root.ref, appSub.ref, integSub.ref],
            ...appOver,
          };
        },
      });

      const burstOps: string[] = [];
      const hBurst = landHarness({ 7: ["CLOSED"], 8: ["CLOSED"], 9: ["CLOSED"], 10: ["CLOSED"] });
      const burstOutcome = await landTreeDetailed(
        s.root.ref,
        { ...options, enqueueOnly: true },
        {
          ...hBurst.deps,
          queueMode: async () => "label",
          commitQueued: async (r, prs) => {
            burstOps.push(`commit ${refKey(r)}:${prs.map((p) => `${p.repo.name}#${p.number}`).join(",")}`);
          },
          leaveQueue: async () => {
            burstOps.push("leave");
          },
          removeLabel: async (r, label) => {
            burstOps.push(`-${label}:${r.repo.name}#${r.number}`);
          },
          addLabel: async (r, label) => {
            burstOps.push(`+${label}:${r.repo.name}#${r.number}`);
          },
        },
        makeMultiTree(
          { labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing] },
          { labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing] },
        ),
      );
      expect(burstOutcome).toEqual({
        kind: "queued",
        queuedPrs: [
          { pr: libPrRef, mode: "label" },
          { pr: appPrRef, mode: "label" },
        ],
        landedPrs: [],
      });
      expect(burstOps).toEqual([
        "commit acme/app#7:lib#91,app#90",
        `-${MERGE_QUEUE_LABELS.preparing}:lib#91`,
        `-${MERGE_QUEUE_LABELS.preparing}:app#90`,
      ]);

      const pivotOps: string[] = [];
      const hPivotFail = landHarness({ 7: ["CLOSED"], 8: ["CLOSED"], 9: ["CLOSED"], 10: ["CLOSED"] });
      const pivotBlocked = await landTreeDetailed(
        s.root.ref,
        { ...options, enqueueOnly: true },
        {
          ...hPivotFail.deps,
          queueMode: async (r) => (r.name === "app" ? "direct" : "label"),
          squashMerge: async (r) => {
            pivotOps.push(`direct-merge:${r.repo.name}#${r.number}`);
            return { ok: false, output: "branch protection refused" };
          },
          commitQueued: async () => {
            pivotOps.push("commit");
          },
          removeLabel: async (r, label) => {
            pivotOps.push(`-${label}:${r.repo.name}#${r.number}`);
          },
        },
        makeMultiTree(
          { labels: [GHC_LABEL] },
          { labels: [GHC_LABEL, MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing] },
        ),
      );
      expect(pivotBlocked.kind).toBe("pr_blocked");
      expect(pivotOps).toEqual(["direct-merge:app#90"]);
    });

    test("landTreeDetailed polls initial mergeable = UNKNOWN and retries treeStatus before failing", async () => {
      const s = setup({ text: NO_CODE, merged: [7], pr: { checks: [{ name: "test", state: "success" }] } });
      let prReads = 0;
      const treeWithInitialUnknown: TreeDeps = {
        ...s.deps,
        getPr: async (r) => {
          prReads += 1;
          const base = await s.deps.getPr(r);
          return prReads === 1 ? { ...base, mergeable: "UNKNOWN" } : { ...base, mergeable: "MERGEABLE" };
        },
      };
      const baseHarness = landHarness({ 7: ["CLOSED"] });
      const mergeableStates: PrData["mergeable"][] = ["UNKNOWN", "MERGEABLE"];
      const outcome = await landTreeDetailed(
        s.root.ref,
        { ...options, enqueueOnly: true },
        {
          ...baseHarness.deps,
          queueMode: async () => "label",
          addLabel: async () => {},
          removeLabel: async () => {},
          prMergeable: async () => (mergeableStates.length > 1 ? mergeableStates.shift()! : mergeableStates[0]!),
        },
        treeWithInitialUnknown,
      );
      expect(outcome).toEqual({
        kind: "queued",
        queuedPrs: [{ pr: { repo, number: 90 }, mode: "label" }],
        landedPrs: [],
      });
      expect(baseHarness.calls.sleeps).toEqual([20_000]);

      const stillUnknownHarness = landHarness({ 7: ["CLOSED"] });
      const treeAlwaysUnknown: TreeDeps = {
        ...s.deps,
        getPr: async (r) => ({ ...(await s.deps.getPr(r)), mergeable: "UNKNOWN" }),
      };
      const blocked = await landTreeDetailed(
        s.root.ref,
        options,
        {
          ...stillUnknownHarness.deps,
          queueMode: async () => "label",
          prMergeable: async () => "UNKNOWN",
        },
        treeAlwaysUnknown,
      );
      expect(blocked.kind).toBe("not_merge_ready");
      expect(stillUnknownHarness.calls.sleeps).toEqual([20_000, 20_000, 20_000]);
    });
  });

  describe("multi-head pack coverage, repoMergeQueueMode, and waitMergeable", () => {
    test("packCoverage checks all entries for the same repo rather than only the first", async () => {
      const u0 = "9".repeat(40);
      const heads = [
        { repo, head: "0".repeat(40), patchId: P2, patchIdU0: "8".repeat(40) },
        { repo, head: HEAD, patchId: P1, patchIdU0: u0 },
      ];
      expect(await packCoverage(heads, repo, HEAD, async () => ({ patchId: P2, patchIdU0: "7".repeat(40) }))).toEqual({
        kind: "covered",
      });
      expect(await packCoverage(heads, repo, H2, async () => ({ patchId: P1, patchIdU0: "7".repeat(40) }))).toEqual({
        kind: "covered",
      });
      expect(await packCoverage(heads, repo, H2, async () => ({ patchId: "3".repeat(40), patchIdU0: u0 }))).toEqual({
        kind: "covered",
      });
      expect(await packCoverage(heads, repo, H2, async () => ({ patchId: "3".repeat(40), patchIdU0: "4".repeat(40) }))).toEqual({
        kind: "patch_differs",
        repo,
        packed: P1,
        current: "3".repeat(40),
      });
    });

    test("transitPackProblems accepts a pack containing multiple heads for the same repo when any entry matches", async () => {
      const body = standardBody(AGENT_CONFIG);
      const outcome = firstOutcome(body);
      const recOld = sessionRecord(outcome, H2);
      const recNew = sessionRecord(outcome, HEAD);
      const check = await checkEvidence(issueData(AGENT_CONFIG), body, [recNew], { kind: "pr", pr: prData({ headRefOid: HEAD }) }, { patch: P1, base: null });
      const pack = toPack(check, "2026-11-03T02:00:00Z");
      const multiHeadPack = {
        ...pack,
        heads: [
          { repo, head: H2, patchId: P2 },
          { repo, head: HEAD, patchId: P1 },
        ],
      };
      const pr = prData({
        headRefOid: HEAD,
        comments: [comment(9, "2026-11-03T02:00:00Z", renderPack(multiHeadPack, [], check))],
      });
      expect(transitPackProblems(pr, body, check)).toEqual([]);
      expect(recOld.checkouts[0]?.head).toBe(H2);
    });

    test("repoMergeQueueMode detects native, label (cached), and direct modes", async () => {
      resetMergeQueueModeCache();
      const queried: string[] = [];
      const bothLabels = {
        hasLabel: async (_repo: typeof repo, label: string) => {
          queried.push(label);
          return label === MERGE_QUEUE_LABELS.ready || label === MERGE_QUEUE_LABELS.processing;
        },
      };
      expect(await repoMergeQueueMode(repo, prData({ isMergeQueueEnabled: true }), bothLabels)).toBe("native");
      expect(queried).toEqual([]);

      expect(await repoMergeQueueMode(repo, prData({ isMergeQueueEnabled: false, autoMergeEnabled: false }), bothLabels)).toBe("label");
      expect(await repoMergeQueueMode(repo, prData({ isMergeQueueEnabled: false, autoMergeEnabled: false }), bothLabels)).toBe("label");
      expect(await repoHasLabelMergeQueue(repo, bothLabels)).toBe(true);
      expect(queried).toEqual([MERGE_QUEUE_LABELS.ready, MERGE_QUEUE_LABELS.processing]);

      resetMergeQueueModeCache();
      expect(
        await repoHasLabelMergeQueue(repo, {
          hasLabel: async (_repo, label) => label === MERGE_QUEUE_LABELS.ready || label === MERGE_QUEUE_LABELS.processing,
        }),
      ).toBe(true);

      resetMergeQueueModeCache();
      expect(
        await repoMergeQueueMode(repo, prData({ isMergeQueueEnabled: false }), {
          hasLabel: async (_repo, label) => label === MERGE_QUEUE_LABELS.processing,
        }),
      ).toBe("direct");

      resetMergeQueueModeCache();
      expect(
        await repoMergeQueueMode(repo, prData({ isMergeQueueEnabled: false }), {
          hasLabel: async (_repo, label) => label === MERGE_QUEUE_LABELS.ready,
        }),
      ).toBe("direct");
      resetMergeQueueModeCache();
    });

    test("waitMergeable polls while UNKNOWN and returns MERGEABLE, CONFLICTING, or UNKNOWN on timeout", async () => {
      let now = 0;
      const sleeps: number[] = [];
      const states: PrData["mergeable"][] = ["UNKNOWN", "UNKNOWN", "MERGEABLE"];
      const settled = await waitMergeable(
        { repo, number: 90 },
        20,
        {
          prMergeable: async () => (states.length > 1 ? states.shift()! : states[0]!),
          now: () => now,
          sleep: async (ms) => {
            sleeps.push(ms);
            now += ms;
          },
          log: () => {},
        },
        60,
      );
      expect(settled).toBe("MERGEABLE");
      expect(sleeps).toEqual([20_000, 20_000]);

      now = 0;
      const timeoutSleeps: number[] = [];
      const timedOut = await waitMergeable(
        { repo, number: 90 },
        20,
        {
          prMergeable: async () => "UNKNOWN",
          now: () => now,
          sleep: async (ms) => {
            timeoutSleeps.push(ms);
            now += ms;
          },
          log: () => {},
        },
        60,
      );
      expect(timedOut).toBe("UNKNOWN");
      expect(timeoutSleeps).toEqual([20_000, 20_000, 20_000]);
    });
  });
});

describe("ghc cli", () => {
  const run = (...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "main.ts"), ...args], { cwd: import.meta.dir });
    return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  };

  test("ghc gate diff is gone: it exits 2 as a usage error", () => {
    const r = run("gate", "diff", "acme/app#77");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("未知的 gate 子命令「diff」");
  });

  test("ghc help lists no gate diff", () => {
    const r = run("help");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("ghc gate header <交付 PR>");
    expect(r.stdout).toContain("ghc gate header <中转 PR|总体验收 issue>");
    expect(r.stdout).not.toContain("gate diff");
  });

  test("ghc help --json and error --json emit valid JsonEnvelope", () => {
    const ok = run("help", "--json");
    expect(ok.code).toBe(0);
    const okJson = JSON.parse(ok.stdout) as { ok: boolean; command: string; status: string };
    expect(okJson.ok).toBe(true);
    expect(okJson.command).toBe("help");
    expect(okJson.status).toBe("pass");

    const errRes = run("gate", "diff", "acme/app#77", "--json");
    expect(errRes.code).toBe(2);
    const errJson = JSON.parse(errRes.stdout) as { ok: boolean; command: string; status: string; reasons: string[] };
    expect(errJson.ok).toBe(false);
    expect(errJson.command).toBe("gate diff");
    expect(errJson.status).toBe("error");
    expect(errJson.reasons[0]).toContain("未知的 gate 子命令");
  });

  test("splitJsonFlag stops at -- so child command flags pass through untouched", () => {
    expect(splitJsonFlag(["ev", "run", "acme/app#1", "--json", "--", "cmd", "--json"])).toEqual({
      json: true,
      rest: ["ev", "run", "acme/app#1", "--", "cmd", "--json"],
    });
    expect(splitJsonFlag(["ev", "run", "acme/app#1", "--", "cmd", "--json"])).toEqual({
      json: false,
      rest: ["ev", "run", "acme/app#1", "--", "cmd", "--json"],
    });
  });

  test("strict flag and positional checks reject unknown or conflicting args with exit 2", () => {
    expect(run("ev", "plan", "acme/app#1", "--bad").code).toBe(2);
    expect(run("ev", "check", "acme/app#1", "--bad").code).toBe(2);
    expect(run("ev", "publish", "acme/app#1", "--bad").code).toBe(2);
    expect(run("gate", "list", "acme/app#77", "--result", "PASS").code).toBe(2);
    const extraPos = run("ev", "run", "acme/app#1", "--result", "1", "--shows", "ok", "echo");
    expect(extraPos.code).toBe(2);
    expect(extraPos.stderr).toContain("多余的位置参数");
    expect(run("fetch", "acme/app#1", "--out", "").code).toBe(2);
    expect(run("merge-ready", "acme/app#1", "--tree", "--issue", "acme/app#2").code).toBe(2);
    expect(run("land", "acme/app#1", "--tree", "--checkout", ".").code).toBe(2);
  });

  test("amend and queue take their issue from the command line", () => {
    const amend = run("amend", "acme/app#1");
    expect(amend.code).toBe(2);
    expect(amend.stderr).toContain("amend 缺少 --because");
    expect(run("amend", "acme/app#1", "--because", "acme/app#2").stderr).toContain("amend 缺少 --body-file");
    expect(run("amend", "--because", "acme/app#2").stderr).toContain("受影响的 issue");
    expect(run("queue", "show").stderr).toContain("中转根");
    expect(run("queue", "show", "acme/app#1", "acme/app#2").stderr).toContain("queue 不接受多余参数：acme/app#2");
  });

  test("repoFromRemote rejects URLs missing a repo name", () => {
    expect(repoFromRemote("https://github.com/owner/")).toBeNull();
    expect(repoFromRemote("https://github.com/owner/repo.git")).toEqual({ owner: "owner", name: "repo" });
    expect(repoFromRemote("git@github.com:owner/repo.git")).toEqual({ owner: "owner", name: "repo" });
  });

  test("ghc ev run --json preserves target.kind=issue and human timeout prints reasons and nextSteps", () => {
    const { dir } = newRepo();
    const fakeBin = join(root, "fake-bin");
    const state = join(root, "ev-run-state");
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(state, { recursive: true });
    const issueBody = standard({ faces: ["cli"], outcomes: ["- 结果 1 [新]：输出 ok"] });
    const fakeGhPath = join(fakeBin, "gh");
    const payload = JSON.stringify({
      data: {
        repository: {
          issue: {
            id: "I_fake",
            title: "t",
            state: "OPEN",
            stateReason: null,
            body: issueBody,
            createdAt: "2026-11-01T00:00:00Z",
            lastEditedAt: "2026-11-02T00:00:00Z",
            url: "https://github.com/acme/app/issues/7",
            labels: { nodes: [{ name: "ghc" }] },
            parent: null,
            comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            subIssues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    });
    writeFileSync(fakeGhPath, `#!/bin/sh\ncat <<'EOF'\n${payload}\nEOF\n`);
    chmodSync(fakeGhPath, 0o755);
    const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, XDG_STATE_HOME: state };

    const jsonRun = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "main.ts"), "ev", "run", "acme/app#7", "--result", "1", "--shows", "打印 ok", "--operated", "在终端运行 echo，见输出首行", "--quote", "child-stdout", "--json", "--", "echo", "child-stdout"],
      { cwd: dir, env },
    );
    expect(jsonRun.exitCode).toBe(0);
    const storeDir = join(state, "ghc", "acme", "app", "7");
    const before = readdirSync(storeDir).length;
    const unproven = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "main.ts"), "ev", "run", "acme/app#7", "--result", "1", "--shows", "打印 ok", "--quote", "child-stdout", "--", "echo", "child-stdout"],
      { cwd: dir, env },
    );
    expect(unproven.exitCode).toBe(2);
    expect(unproven.stderr.toString()).toContain("缺少 --operated");
    expect(readdirSync(storeDir).length).toBe(before);
    const wrongQuote = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "main.ts"), "ev", "run", "acme/app#7", "--result", "1", "--shows", "打印 ok", "--operated", "在终端运行 echo，见输出首行", "--quote", "child-stderr", "--", "echo", "child-stdout"],
      { cwd: dir, env },
    );
    expect(wrongQuote.exitCode).toBe(2);
    expect(wrongQuote.stderr.toString()).toContain("找不到：child-stderr");
    expect(readdirSync(storeDir).length).toBe(before);
    const parsed = JSON.parse(jsonRun.stdout.toString()) as {
      ok: boolean;
      target: { kind: string; ref: string; evidenceKind: string };
      data: { recordValid: boolean };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.target.kind).toBe("issue");
    expect(parsed.target.evidenceKind).toBe("新");
    expect(parsed.data.recordValid).toBe(true);

    const timeoutRun = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "main.ts"), "ev", "run", "acme/app#7", "--result", "1", "--shows", "超时测试", "--operated", "在终端运行 sleep", "--quote", "done", "--timeout", "0.1", "--", "sleep", "2"],
      { cwd: dir, env },
    );
    expect(timeoutRun.exitCode).toBe(124);
    expect(timeoutRun.stderr.toString()).toContain("未通过原因：");
    expect(timeoutRun.stderr.toString()).toContain("下一步：");
    expect(readdirSync(storeDir).length).toBe(before);
    const failedRoot = join(state, "ghc", "failed", "acme", "app", "7");
    expect(existsSync(failedRoot)).toBe(true);
    expect(readdirSync(failedRoot).some((name) => name.startsWith("failed-"))).toBe(true);
  });

  test("ghc ev run preserves failed-<id> logs and tail summary on non-zero exit without reporting missing quote, and includes actual output excerpt on zero-exit missing quote", async () => {
    const { dir } = newRepo();
    const fakeBin = join(root, "fake-bin-p01c");
    const state = join(root, "ev-run-p01c-state");
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(state, { recursive: true });
    const issueBody = standard({ faces: ["cli"], outcomes: ["- 结果 1 [新]：输出 ok"] });
    const payload = JSON.stringify({
      data: {
        repository: {
          issue: {
            id: "I_p01c",
            title: "t",
            state: "OPEN",
            stateReason: null,
            body: issueBody,
            createdAt: "2026-11-01T00:00:00Z",
            lastEditedAt: "2026-11-02T00:00:00Z",
            url: "https://github.com/acme/app/issues/17",
            labels: { nodes: [{ name: "ghc" }] },
            parent: null,
            comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            subIssues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    });
    writeFileSync(join(fakeBin, "gh"), `#!/bin/sh\ncat <<'EOF'\n${payload}\nEOF\n`);
    chmodSync(join(fakeBin, "gh"), 0o755);
    const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, XDG_STATE_HOME: state };

    const nonzeroJson = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "main.ts"),
        "ev",
        "run",
        "acme/app#17",
        "--result",
        "1",
        "--shows",
        "运行失败诊断",
        "--operated",
        "在终端运行该命令",
        "--quote",
        "NEVER_PRINTED",
        "--json",
        "--",
        "sh",
        "-c",
        'i=1; while [ "$i" -le 100 ]; do echo "out-line-$i"; echo "err-line-$i" >&2; i=$((i+1)); done; exit 7',
      ],
      { cwd: dir, env },
    );
    expect(nonzeroJson.exitCode).toBe(7);
    const nonzeroParsed = JSON.parse(nonzeroJson.stdout.toString()) as {
      ok: boolean;
      status: string;
      summary: string;
      reasons: readonly string[];
      data: {
        recordId: string | null;
        saved: boolean;
        recordValid: boolean;
        exitCode: number;
        failedDir: string;
        stdoutTail: string;
        stderrTail: string;
      };
    };
    expect(nonzeroParsed.ok).toBe(false);
    expect(nonzeroParsed.status).toBe("fail");
    expect(nonzeroParsed.summary).not.toContain("引文不在命令输出里");
    expect(nonzeroParsed.reasons.join("\n")).not.toContain("引文不在命令输出里");
    expect(nonzeroParsed.reasons.join("\n")).toContain("退出码为 7");
    expect(nonzeroParsed.data.recordId).toBeNull();
    expect(nonzeroParsed.data.saved).toBe(false);
    expect(nonzeroParsed.data.recordValid).toBe(false);
    expect(nonzeroParsed.data.exitCode).toBe(7);
    expect(nonzeroParsed.data.failedDir).toContain("/failed/acme/app/17/failed-");
    expect(existsSync(join(nonzeroParsed.data.failedDir, "stdout.txt"))).toBe(true);
    expect(existsSync(join(nonzeroParsed.data.failedDir, "stderr.txt"))).toBe(true);
    expect(nonzeroParsed.data.stdoutTail).toContain("out-line-100");
    expect(nonzeroParsed.data.stderrTail).toContain("err-line-100");
    const totalTailLines =
      nonzeroParsed.data.stdoutTail.split("\n").length + nonzeroParsed.data.stderrTail.split("\n").length;
    expect(totalTailLines).toBeLessThanOrEqual(80);

    const nonzeroHuman = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "main.ts"),
        "ev",
        "run",
        "acme/app#17",
        "--result",
        "1",
        "--shows",
        "非零文本模式",
        "--operated",
        "在终端运行该命令",
        "--quote",
        "EXPECTED_SUCCESS",
        "--",
        "sh",
        "-c",
        'echo "actual-out"; echo "boom-stderr" >&2; exit 3',
      ],
      { cwd: dir, env },
    );
    expect(nonzeroHuman.exitCode).toBe(3);
    const humanStderr = nonzeroHuman.stderr.toString();
    expect(humanStderr).not.toContain("引文不在命令输出里");
    expect(humanStderr).toContain("退出码为 3");
    expect(humanStderr).toContain("failed-");
    expect(humanStderr).toContain("boom-stderr");
    expect(humanStderr).toContain("actual-out");

    const zeroMissingQuote = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "main.ts"),
        "ev",
        "run",
        "acme/app#17",
        "--result",
        "1",
        "--shows",
        "缺引文带摘录",
        "--operated",
        "在终端运行该命令",
        "--quote",
        "expected-missing-token",
        "--",
        "sh",
        "-c",
        'echo "real-stdout-line"; echo "real-stderr-line" >&2',
      ],
      { cwd: dir, env },
    );
    expect(zeroMissingQuote.exitCode).toBe(2);
    const quoteStderr = zeroMissingQuote.stderr.toString();
    expect(quoteStderr).toContain("引文不在命令输出里，没有保存这条记录");
    expect(quoteStderr).toContain("找不到：expected-missing-token");
    expect(quoteStderr).toContain("诊断日志已保留：");
    expect(quoteStderr).toContain("failed-");
    expect(quoteStderr).toContain("real-stdout-line");
    expect(quoteStderr).toContain("real-stderr-line");

    const savedXdg = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = state;
    try {
      const loaded = await loadRecordsDetailed({ repo, number: 17 });
      expect(loaded.records).toEqual([]);
      expect(loaded.warnings).toEqual([]);
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = savedXdg;
    }
  });

  test("subcommands accept --help, -h, and help forms without hijacking --help after --", () => {
    const cases: readonly (readonly [readonly string[], string])[] = [
      [["lint", "--help"], "ghc lint --file"],
      [["lint", "-h"], "ghc lint --dir"],
      [["ev", "--help"], "ghc ev run"],
      [["ev", "run", "--help"], "ghc ev run <issue>"],
      [["ev", "help", "run"], "ghc ev run <issue>"],
      [["scene", "--help"], "ghc scene commit"],
      [["scene", "commit", "--help"], "ghc scene commit <name>"],
      [["help", "gate", "header"], "ghc gate header <中转 PR|总体验收 issue>"],
      [["template", "--help"], "ghc template --shape"],
      [["land", "--help"], "ghc land <中转根> --tree"],
    ];
    for (const [args, expected] of cases) {
      const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "main.ts"), ...args]);
      expect(r.exitCode).toBe(0);
      expect(r.stdout.toString()).toContain(expected);
    }
    const jsonHelp = Bun.spawnSync([process.execPath, join(import.meta.dir, "main.ts"), "ev", "run", "--help", "--json"]);
    expect(jsonHelp.exitCode).toBe(0);
    expect(JSON.parse(jsonHelp.stdout.toString())).toMatchObject({ ok: true, command: "help", status: "pass" });
    const afterSep = Bun.spawnSync([process.execPath, join(import.meta.dir, "main.ts"), "ev", "run", "acme/app#7", "--", "echo", "--help"]);
    expect(afterSep.exitCode).toBe(2);
    expect(afterSep.stderr.toString()).toContain("缺少 --result");
  });
});

describe("PR placement", () => {
  const ref = (number: number): Ref => ({ repo, number });
  const issue = (number: number, o: { parent?: Ref; body?: string; subs?: { n: number; state: "OPEN" | "CLOSED" }[] } = {}): IssueData => ({
    ref: ref(number),
    nodeId: "I",
    title: "t",
    state: "OPEN",
    stateReason: null,
    body: o.body ?? "",
    createdAt: "2026-11-01T00:00:00Z",
    bodyRev: "2026-11-01T00:00:00Z",
    url: "u",
    parent: o.parent ?? null,
    subIssues: (o.subs ?? []).map((s) => ({ ref: ref(s.n), state: s.state, title: "c" })),
    comments: [],
  });
  const pr = (o: { base: string; head?: string; closing?: number[] }): PrData => ({
    ref: ref(100),
    title: "p",
    state: "OPEN",
    isDraft: false,
    body: "",
    url: "u",
    headRefOid: "a".repeat(40),
    headRefName: o.head ?? "work",
    headRepo: repo,
    baseRefName: o.base,
    baseRefOid: "b".repeat(40),
    mergeable: "MERGEABLE",
    defaultBranch: "main",
    checks: [],
    closingIssues: (o.closing ?? []).map(ref),
    files: [],
    commits: [],
    comments: [],
  });
  const msgs = (d: { message: string }[]) => d.map((x) => x.message);

  test("a tree child merges into its parent's transit branch, never the default branch or its own", () => {
    const child = issue(5, { parent: ref(1) });
    expect(checkPlacement(pr({ base: "tree/acme-app-1" }), child)).toEqual([]);
    const expected = ["acme/app#5 的 PR 必须合入所属 acme/app#1 的中转分支 tree/acme-app-1，现在 base 是 main"];
    expect(msgs(checkPlacement(pr({ base: "main", closing: [5] }), child))).toEqual(expected);
    expect(msgs(checkPlacement(pr({ base: "tree/acme-app-5" }), child))).toEqual([
      "acme/app#5 的 PR 必须合入所属 acme/app#1 的中转分支 tree/acme-app-1，现在 base 是 tree/acme-app-5",
    ]);
  });

  test("a top-level issue's PR merges into its own transit branch, not the default branch, and needs no closing reference", () => {
    expect(checkPlacement(pr({ base: "tree/acme-app-7", closing: [] }), issue(7))).toEqual([]);
    expect(msgs(checkPlacement(pr({ base: "main", closing: [7] }), issue(7)))).toEqual([
      "acme/app#7 的 PR 必须合入自身的中转分支 tree/acme-app-7，现在 base 是 main",
    ]);
    expect(msgs(checkPlacement(pr({ base: "tree/acme-app-8" }), issue(7)))).toEqual([
      "acme/app#7 的 PR 必须合入自身的中转分支 tree/acme-app-7，现在 base 是 tree/acme-app-8",
    ]);
  });

  test("a tree PR closes the root and every open child in its repo, and nothing else", () => {
    const root = issue(1, { subs: [{ n: 5, state: "OPEN" }, { n: 6, state: "CLOSED" }, { n: 9, state: "OPEN" }] });
    expect(checkTreePr(pr({ base: "main", head: "tree/acme-app-1", closing: [1, 5, 9] }), root)).toEqual([]);
    expect(msgs(checkTreePr(pr({ base: "main", head: "tree/acme-app-1", closing: [1, 5, 6] }), root))).toEqual([
      "中转 PR 没有关闭 acme/app#9：正文写一行 `Closes acme/app#9`",
      "中转 PR 关闭了树外或别的 repo 的 acme/app#6",
    ]);
    expect(msgs(checkTreePr(pr({ base: "tree/acme-app-1", head: "work", closing: [] }), root))).toContain(
      "中转 PR 的 head 必须是中转分支 tree/acme-app-1，现在是 work",
    );
  });

  test("a tree root needs sub-issues, a single issue root does not, and a nested issue is neither", () => {
    const treePr = pr({ base: "main", head: "tree/acme-app-1", closing: [1] });
    expect(checkTreePr(treePr, issue(1, { body: standard() }))).toEqual([]);
    expect(msgs(checkTreePr(treePr, issue(1, { body: rootText("根因扩散") })))).toEqual(["acme/app#1 是树根但没有 sub-issue"]);
    expect(msgs(checkTreePr(treePr, issue(1, { body: standard(), parent: ref(9) })))).toEqual([
      "acme/app#1 自身挂在 acme/app#9 下：嵌套树不经中转 PR 交付",
    ]);
  });

  test("the root is closed by the transit PR of the repo its code lives in, not of the repo its issue lives in", () => {
    const elsewhere = issue(1, { body: standard({ context: ["- **Repo**: acme/lib", "- **Anchors**: `src/run.ts` 的 `run`"] }) });
    expect(checkTreePr(pr({ base: "main", head: "tree/acme-app-1", closing: [] }), elsewhere)).toEqual([]);
    expect(msgs(checkTreePr(pr({ base: "main", head: "tree/acme-app-1", closing: [1] }), elsewhere))).toEqual([
      "中转 PR 关闭了树外或别的 repo 的 acme/app#1",
    ]);
  });
});

describe("evidence equivalence, secret shift-left and replay", () => {
  test("patchIdU0 stays identical when a clean rebase only changes neighboring context lines", async () => {
    const baseLines = ["line1", "line2", "line3", "line4", "line5", "line6", "line7", "line8"].join("\n") + "\n";
    const { dir } = newRepo({ "app.txt": baseLines });
    git(dir, "checkout", "-b", "work");
    const workLines = ["line1", "line2", "line3", "line4", "line5", "line6", "CHANGED_WORK", "line8"].join("\n") + "\n";
    commit(dir, { "app.txt": workLines });
    const before = await localPatchIds(dir, "main");
    git(dir, "checkout", "main");
    const mainLines = ["line1", "line2", "line3", "line4", "CHANGED_MAIN", "line6", "line7", "line8"].join("\n") + "\n";
    commit(dir, { "app.txt": mainLines });
    git(dir, "checkout", "work");
    const rebased = await rebaseOnto(dir, "main");
    expect(rebased.kind).toBe("rebased");
    if (rebased.kind !== "rebased") return;
    expect(rebased.oldPatch).not.toBe(rebased.newPatch);
    expect(rebased.oldPatchU0).toBe(before.patchIdU0);
    expect(rebased.newPatchU0).toBe(before.patchIdU0);
  });

  test("stripDiffContext keeps own-hunk edits distinct in patchIdU0", async () => {
    const d1 = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,3 +1,3 @@\n a\n-b\n+c\n d\n";
    const d2 = "diff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,3 +1,3 @@\n a\n-b\n+e\n d\n";
    expect(stripDiffContext(d1)).not.toContain("\n a\n");
    const ids1 = await patchIdsOfDiff(d1);
    const ids2 = await patchIdsOfDiff(d2);
    expect(ids1.patchIdU0).not.toBe(ids2.patchIdU0);
  });

  test("prDiff compares base and head when GitHub refuses a PR diff for its size, and passes other failures on", async () => {
    const calls: string[] = [];
    const exec = (failure: string) => async (argv: readonly string[]): Promise<string> => {
      const line = argv.join(" ");
      calls.push(line);
      if (line.startsWith("gh pr diff 77")) throw new EnvError(failure);
      if (line.startsWith("gh pr view 77")) return JSON.stringify({ baseRefOid: "b".repeat(40), headRefOid: "c".repeat(40) });
      return "whole diff";
    };
    const tooLarge = "HTTP 406: Sorry, the diff exceeded the maximum number of lines (20000)\nPullRequest.diff too_large";
    expect(await prDiff({ repo, number: 77 }, exec(tooLarge))).toBe("whole diff");
    expect(calls.at(-1)).toBe(`gh api repos/acme/app/compare/${"b".repeat(40)}...${"c".repeat(40)} -H Accept: application/vnd.github.diff`);

    calls.length = 0;
    await expect(prDiff({ repo, number: 77 }, exec("HTTP 502: Bad Gateway"))).rejects.toThrow("HTTP 502");
    expect(calls).toHaveLength(1);
  });

  test("L0 treeOid keeps evidence valid after commit amend with identical tree", async () => {
    const text = standard({ faces: ["agent-config"], outcomes: ["- 结果 1 [新]：配置生效"] });
    const { dir, first } = newRepo({ "cfg.txt": "v1\n" });
    const tree = await treeOf(dir, first);
    git(dir, "commit", "--amend", "-m", "amended message");
    const amended = git(dir, "rev-parse", "HEAD");
    expect(amended).not.toBe(first);
    const rec = recordFor(firstOutcome(standardBody(text)), {
      face: "agent-config",
      step: "session",
      capture: { kind: "attach" },
      checkouts: [{ repo: "acme/app", path: dir, head: first, treeOid: tree, patchId: null, patchIdU0: null, cleanBefore: true, cleanAfter: true }],
    });
    const r = await checkEvidence(issueData(text), standardBody(text), [rec], { kind: "local", checkout: { path: dir, repo }, baseRef: "HEAD" });
    expect(r.complete).toBe(true);
  });

  test("L1 patchIdU0 keeps review PASS and landPipeline valid across context-only rebase", async () => {
    const issue = issueData(standard());
    const u0 = "9".repeat(40);
    const header = headerFor(prData({ baseRefName: "main" }), issue, "PASS", null, P1, u0);
    expect(parseHeader(header)?.patchU0).toBe(u0);
    const entries = gateEntries(prData({ comments: [comment(1, "2026-11-03T01:00:00Z", header)], baseRefName: "main" }), issue, P2, u0);
    expect(entries[0]?.stale).toEqual([]);
    expect(latestValid(entries)?.header.verdict).toEqual({ kind: "pass" });

    const outcome = await landPipelineDetailed(
      {
        ref: { repo, number: 12 },
        pr: prData({ baseRefName: "main", headRefName: "work" }),
        base: "main",
        headRef: "work",
        checkout: null,
        pollSeconds: 1,
        timeoutSeconds: 10,
        checks: "await",
        verify: async () => [],
        readback: async () => ({ ok: true, detail: "MERGED" }),
      },
      {
        workspace: async () => ({ path: "/tmp/fake", close: async () => {} }),
        fetchRefs: async () => {},
        revParse: async () => HEAD,
        checkoutDetached: async () => {},
        rebaseOnto: async () => ({ kind: "rebased", oldHead: HEAD, newHead: H2, oldPatch: P1, newPatch: P2, oldPatchU0: u0, newPatchU0: u0 }),
        localPatchId: async () => P2,
        pushWithLease: async () => {},
        waitChecks: async () => 0,
        squashMerge: async () => ({ ok: true, output: "" }),
        prState: async () => ({ state: "MERGED", headRefOid: H2, baseRefName: "main", defaultBranch: "main" }),
        issueState: async () => "CLOSED",
        now: () => 0,
        sleep: async () => {},
        log: () => {},
      },
    );
    expect(outcome).toEqual({ kind: "merged", head: H2, rebased: true, patchId: P2 });
  });

  test("integration evidence only checks child merges named in each outcome's via clause", async () => {
    const repoB = { owner: "acme", name: "infra" };
    const text = integrationText(["acme/app#2", "acme/infra#3"], "acme/app#2", "acme/app#2, acme/infra#3")
      .replace("- gui", "- cli")
      .replace("提交后可读", "应用生效\n- 结果 2 [新]；经由 acme/infra#3：基础设施生效");
    const body = parseIssue(text, { repo, hasParent: true }).value;
    if (body?.kind !== "integration") throw new Error("expected integration");
    const { dir, first } = newRepo({ "a.ts": "1" });
    const rec1 = recordFor(body.outcomes[0]!, {
      face: "cli",
      step: "run",
      startedAt: "2026-11-05T00:00:00Z",
      checkouts: [{ repo: "acme/app", path: dir, head: first, patchId: null, cleanBefore: true, cleanAfter: true }],
    });
    const r = await checkEvidence(issueData(text), body, [rec1], {
      kind: "integration",
      merges: [
        { child: "acme/app#2", repo, commit: first, mergedAt: "2026-11-04T00:00:00Z", landings: [] },
        { child: "acme/infra#3", repo: repoB, commit: H2, mergedAt: "2026-11-04T00:00:00Z", landings: [] },
      ],
    });
    expect(outcomeVerdict(r.outcomes[0]!)).toBe("linked");
    expect(outcomeVerdict(r.outcomes[1]!)).toBe("missing");
  });

  test("ghc ev run rejects outputs containing secrets before saving record", () => {
    const { dir } = newRepo();
    const fakeBin = join(root, "fake-bin-secret");
    const state = join(root, "ev-secret-state");
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(state, { recursive: true });
    const issueBody = standard({ faces: ["cli"], outcomes: ["- 结果 1 [新]：输出 ok"] });
    const payload = JSON.stringify({
      data: {
        repository: {
          issue: {
            id: "I_fake",
            title: "t",
            state: "OPEN",
            stateReason: null,
            body: issueBody,
            createdAt: "2026-11-01T00:00:00Z",
            lastEditedAt: "2026-11-02T00:00:00Z",
            url: "https://github.com/acme/app/issues/8",
            labels: { nodes: [{ name: "ghc" }] },
            parent: null,
            comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            subIssues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    });
    writeFileSync(join(fakeBin, "gh"), `#!/bin/sh\ncat <<'EOF'\n${payload}\nEOF\n`);
    chmodSync(join(fakeBin, "gh"), 0o755);
    const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, XDG_STATE_HOME: state };
    const secretToken = `ghp_${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"}`;
    const res = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "main.ts"), "ev", "run", "acme/app#8", "--result", "1", "--shows", "输出检查", "--operated", "在终端运行该命令", "--quote", "ok", "--", "sh", "-c", `echo ok ${secretToken}`],
      { cwd: dir, env },
    );
    expect(res.exitCode).toBe(2);
    expect(res.stderr.toString()).toContain("处疑似凭据，没有保存这条记录");
    expect(res.stderr.toString()).toContain("GitHub token");
    const issueStore = join(state, "ghc", "acme", "app", "8");
    const saved = existsSync(issueStore) ? readdirSync(issueStore) : [];
    expect(saved).toEqual([]);
  });

  test("selectReplayCandidates separates replayable run records, manual attach records, and unpushed heads", async () => {
    const text = standard({ faces: ["agent-config"], outcomes: ["- 结果 1 [新]：cli ok", "- 结果 2 [新]：manual ok"] });
    const body = standardBody(text);
    const { dir, first } = newRepo({ "a.ts": "1" });
    const head = commit(dir, { "a.ts": "2" });
    const runRec = recordFor(body.outcomes[0]!, {
      id: "r1",
      face: "agent-config",
      step: "session",
      startedAt: "2026-11-02T00:00:00Z",
      checkouts: [{ repo: "acme/app", path: dir, head: first, patchId: null, cleanBefore: true, cleanAfter: true }],
    });
    const attachRec = recordFor(body.outcomes[1]!, {
      id: "r2",
      face: "agent-config",
      step: "session",
      startedAt: "2026-11-02T00:01:00Z",
      capture: { kind: "attach" },
      checkouts: [{ repo: "acme/app", path: dir, head: first, patchId: null, cleanBefore: true, cleanAfter: true }],
    });
    const checked = await checkEvidence(issueData(text), body, [runRec, attachRec], {
      kind: "local",
      checkout: { path: dir, repo },
      baseRef: first,
    });
    expect(head).not.toBe(first);
    const sel = selectReplayCandidates(checked, { staleOnly: true });
    expect(sel.runnable.map((r) => r.id)).toEqual(["r1"]);
    expect(sel.manual.map((m) => m.recordId)).toEqual(["r2"]);
    expect(sel.unpushed).toEqual([]);
    const unproven = await checkEvidence(issueData(text), body, [{ ...runRec, operated: null }, attachRec], {
      kind: "local",
      checkout: { path: dir, repo },
      baseRef: first,
    });
    const all = selectReplayCandidates(unproven, { staleOnly: false });
    expect(all.runnable).toEqual([]);
    expect(all.manual.map((m) => m.recordId)).toEqual(["r1", "r2"]);
  });

  test("replayEvidence forces cwd to checkouts[0], passes multi-repo checkouts and env, and falls back to capture.cwd only when omitted", async () => {
    const text = standard({ faces: ["agent-config"], outcomes: ["- 结果 1 [新]：cli ok"] });
    const body = standardBody(text);
    const issue = issueData(text);
    const oldCwd = mkdtempSync(join(tmpdir(), "ghc-replay-old-"));
    const primaryWt = mkdtempSync(join(tmpdir(), "ghc-replay-primary-"));
    const companionWt = mkdtempSync(join(tmpdir(), "ghc-replay-companion-"));
    try {
      const rec = recordFor(body.outcomes[0]!, {
        id: "r-multi",
        face: "agent-config",
        step: "session",
        startedAt: "2026-11-02T00:00:00Z",
        capture: {
          kind: "run",
          command: "echo ok",
          shell: "/bin/sh",
          cwd: oldCwd,
          completion: { kind: "exited", code: 0 },
          stdoutLines: 1,
          stderrLines: 0,
          quotes: ["ok"],
        },
        checkouts: [{ repo: "acme/app", path: oldCwd, head: "a".repeat(40), patchId: null, cleanBefore: true, cleanAfter: true }],
      });
      const staleCheck: CheckResult = {
        issue,
        modeKind: "local",
        complete: false,
        recordsLoaded: 1,
        declaredFaces: ["agent-config"],
        expectedOutcomeCount: 1,
        skippedOutcomes: [],
        patch: null,
        base: null,
        heads: [],
        outcomes: [
          {
            outcome: body.outcomes[0]!,
            face: "agent-config",
            kind: "新",
            supplements: [],
            proof: {
              kind: "records",
              orderProblem: null,
              steps: [
                {
                  rule: { step: "session", needsImage: false },
                  status: {
                    kind: "stale",
                    record: rec,
                    reason: "code changed",
                    staleReason: { kind: "code_changed_replayable", fromHead: "a".repeat(40), toHead: "b".repeat(40), changedFiles: ["a.ts"] },
                  },
                },
              ],
            },
          },
        ],
        acceptances: [],
        unseenFaces: [],
        reasons: ["stale"],
        warnings: [],
        nextActions: [],
      };
      const cleanCheck: CheckResult = { ...staleCheck, complete: true, reasons: [] };

      const runCheckArgs: (string | null | undefined)[] = [];
      const evRunCalls: RunOptions[] = [];
      let checkCount = 0;
      const deps = {
        resolve: async () => ({ kind: "issue" as const, issue, body }),
        runCheck: async (_t: unknown, o?: { readonly checkout?: string | null }) => {
          runCheckArgs.push(o?.checkout);
          checkCount += 1;
          return { check: checkCount === 1 ? staleCheck : cleanCheck, problems: [] };
        },
        evRun: async (o: RunOptions) => {
          evRunCalls.push(o);
          return 0;
        },
      };

      const multiReport = await replayEvidence(
        issue.ref,
        { checkouts: [primaryWt, companionWt], timeoutSeconds: 90, env: { CUSTOM_FLAG: "yes" } },
        deps,
      );
      expect(multiReport.replayed).toEqual([{ sourceRecordId: "r-multi", ok: true, exitCode: 0, command: "echo ok" }]);
      expect(evRunCalls).toHaveLength(1);
      expect(evRunCalls[0]?.checkouts).toEqual([primaryWt, companionWt]);
      expect(evRunCalls[0]?.cwd).toBe(primaryWt);
      expect(evRunCalls[0]?.env).toEqual({ CUSTOM_FLAG: "yes" });
      expect(evRunCalls[0]?.timeoutSeconds).toBe(90);
      expect(runCheckArgs).toEqual([primaryWt, primaryWt]);

      checkCount = 0;
      evRunCalls.length = 0;
      runCheckArgs.length = 0;
      await replayEvidence(issue.ref, { checkout: primaryWt }, deps);
      expect(evRunCalls[0]?.checkouts).toEqual([primaryWt]);
      expect(evRunCalls[0]?.cwd).toBe(primaryWt);
      expect(evRunCalls[0]?.env).toBeUndefined();
      expect(runCheckArgs).toEqual([primaryWt, primaryWt]);

      checkCount = 0;
      evRunCalls.length = 0;
      runCheckArgs.length = 0;
      await replayEvidence(issue.ref, {}, deps);
      expect(evRunCalls[0]?.checkouts).toEqual([oldCwd]);
      expect(evRunCalls[0]?.cwd).toBe(oldCwd);
      expect(runCheckArgs).toEqual([undefined, undefined]);
    } finally {
      rmSync(oldCwd, { recursive: true, force: true });
      rmSync(primaryWt, { recursive: true, force: true });
      rmSync(companionWt, { recursive: true, force: true });
    }
  });
});

describe("ghc label opt-in and merge-only mode", () => {
  const captureStdout = async <T>(fn: () => Promise<T>): Promise<{ readonly result: T; readonly stdout: string }> => {
    const chunks: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return true;
    }) as typeof process.stdout.write;
    try {
      const result = await fn();
      return { result, stdout: chunks.join("") };
    } finally {
      process.stdout.write = orig;
    }
  };

  const runCli = (args: readonly string[], env?: Record<string, string | undefined>) => {
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "main.ts"), ...args], {
      cwd: import.meta.dir,
      env: env ?? process.env,
    });
    return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
  };

  test("hasGhcLabel matches ghc case-insensitively and returns false when absent", () => {
    expect(hasGhcLabel(["ghc"])).toBe(true);
    expect(hasGhcLabel(["bug", "GHC"])).toBe(true);
    expect(hasGhcLabel([])).toBe(false);
    expect(hasGhcLabel(undefined)).toBe(false);
    expect(hasGhcLabel(["ghc-other"])).toBe(false);
  });

  test("ghc template --pr renders the evidence-free PR template and conflicts with issue flags", () => {
    const res = runCli(["template", "--pr"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toBe(PLAIN_PR_TEMPLATE);
    expect(res.stdout).not.toContain("证据");
    expect(res.stdout).not.toContain("ghc ev");

    const jsonRes = runCli(["template", "--pr", "--json"]);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as { ok: boolean; command: string; data: { text: string } };
    expect(parsed.ok).toBe(true);
    expect(parsed.command).toBe("template");
    expect(parsed.data.text).toBe(PLAIN_PR_TEMPLATE);

    const conflict = runCli(["template", "--pr", "--scene", "工具行为"]);
    expect(conflict.code).toBe(2);
  });

  test("unlabeled issue, PR, and tree skip lint with exit 0 and noop status", async () => {
    const unlabeledIssue = issueData("totally freeform body", { labels: [] });
    const unlabeledPr = prData({ body: "just a normal PR without Closes", labels: [], baseRefName: "main" });

    expect(summarizeIssue(unlabeledIssue, false)).toEqual({
      kind: "issue",
      ref: "acme/app#7",
      subkind: "unlabeled",
      checked: [],
      diagnostics: [],
      skipped: "unlabeled",
    });

    const prSum = await summarizePr(unlabeledPr.ref, {
      getPr: async () => unlabeledPr,
      getIssue: async () => {
        throw new Error("should not fetch issue for unlabeled PR");
      },
    });
    expect(prSum.skipped).toBe("unlabeled");
    expect(prSum.diagnostics).toEqual([]);

    const treeSum = await summarizeTree(unlabeledIssue.ref, {
      getIssue: async () => unlabeledIssue,
    });
    expect(treeSum.skipped).toBe("unlabeled");
    expect(treeSum.diagnostics).toEqual([]);

    const issueRun = await captureStdout(() =>
      lint(
        unlabeledIssue.ref,
        false,
        { json: true },
        {
          objectKind: async () => "Issue",
          getIssue: async () => unlabeledIssue,
          getPr: async () => unlabeledPr,
        },
      ),
    );
    expect(issueRun.result).toBe(0);
    expect(JSON.parse(issueRun.stdout)).toMatchObject({
      ok: true,
      command: "lint",
      status: "noop",
      data: { skipped: true, reason: "unlabeled" },
    });

    const prRun = await captureStdout(() =>
      lint(
        unlabeledPr.ref,
        false,
        { json: true },
        {
          objectKind: async () => "PullRequest",
          getIssue: async () => unlabeledIssue,
          getPr: async () => unlabeledPr,
        },
      ),
    );
    expect(prRun.result).toBe(0);
    const prEnvelope = JSON.parse(prRun.stdout) as { ok: boolean; status: string; nextSteps: string[]; data: { skipped: boolean; reason: string } };
    expect(prEnvelope.ok).toBe(true);
    expect(prEnvelope.status).toBe("noop");
    expect(prEnvelope.data.skipped).toBe(true);
    expect(prEnvelope.nextSteps).toContain("普通 PR 模板（无证据要求）：ghc template --pr");

    const treeRun = await captureStdout(() =>
      lint(
        unlabeledIssue.ref,
        true,
        { json: true },
        {
          objectKind: async () => "Issue",
          getIssue: async () => unlabeledIssue,
          getPr: async () => unlabeledPr,
        },
      ),
    );
    expect(treeRun.result).toBe(0);
    expect(JSON.parse(treeRun.stdout)).toMatchObject({
      ok: true,
      command: "lint --tree",
      status: "noop",
      data: { skipped: true, reason: "unlabeled" },
    });
  });

  test("unlabeled issue and PR skip ev plan, run, attach, check, replay, and publish cleanly with exit 0", async () => {
    const unlabeledIssue = issueData("freeform body", { labels: [] });
    const unlabeledPr = prData({ body: "freeform pr", labels: [], baseRefName: "main" });
    const issueDeps: ResolveDeps = {
      objectKind: async () => "Issue",
      getIssue: async () => unlabeledIssue,
      getPr: async () => unlabeledPr,
    };
    const prDeps: ResolveDeps = {
      objectKind: async () => "PullRequest",
      getIssue: async () => unlabeledIssue,
      getPr: async () => unlabeledPr,
    };

    const planIssue = await captureStdout(() => evPlan(unlabeledIssue.ref, { json: true }, issueDeps));
    expect(planIssue.result).toBe(0);
    expect(JSON.parse(planIssue.stdout)).toMatchObject({ ok: true, command: "ev plan", status: "noop", data: { skipped: true, reason: "unlabeled" } });

    const planPr = await captureStdout(() => evPlan(unlabeledPr.ref, { json: true }, prDeps));
    expect(planPr.result).toBe(0);
    expect(JSON.parse(planPr.stdout)).toMatchObject({ ok: true, command: "ev plan", status: "noop", data: { skipped: true, reason: "unlabeled" } });

    const runRes = await captureStdout(() =>
      evRun(
        {
          issue: unlabeledIssue.ref,
          results: [1],
          face: null,
          kind: null,
          step: null,
          shows: null,
          quotes: [],
          checkouts: [],
          artifacts: null,
          timeoutSeconds: null,
          argv: [],
          json: true,
        },
        { getIssue: async () => unlabeledIssue },
      ),
    );
    expect(runRes.result).toBe(0);
    expect(JSON.parse(runRes.stdout)).toMatchObject({ ok: true, command: "ev run", status: "noop", data: { skipped: true, reason: "unlabeled" } });

    const attachRes = await captureStdout(() =>
      evAttach(
        {
          issue: unlabeledIssue.ref,
          results: [1],
          face: null,
          kind: null,
          step: null,
          shows: null,
          quotes: [],
          checkouts: [],
          files: [],
          json: true,
        },
        { getIssue: async () => unlabeledIssue },
      ),
    );
    expect(attachRes.result).toBe(0);
    expect(JSON.parse(attachRes.stdout)).toMatchObject({ ok: true, command: "ev attach", status: "noop", data: { skipped: true, reason: "unlabeled" } });

    const checkPr = await captureStdout(() => evCheck(unlabeledPr.ref, { json: true }, prDeps));
    expect(checkPr.result).toBe(0);
    expect(JSON.parse(checkPr.stdout)).toMatchObject({ ok: true, command: "ev check", status: "noop", data: { skipped: true, reason: "unlabeled" } });

    const replayPr = await captureStdout(() => evReplay(unlabeledPr.ref, { json: true }, prDeps));
    expect(replayPr.result).toBe(0);
    expect(JSON.parse(replayPr.stdout)).toMatchObject({ ok: true, command: "ev replay", status: "noop", data: { skipped: true, reason: "unlabeled" } });

    const pubIssue = await captureStdout(() => evPublish(unlabeledIssue.ref, { json: true }, issueDeps));
    expect(pubIssue.result).toBe(0);
    expect(JSON.parse(pubIssue.stdout)).toMatchObject({ ok: true, command: "ev publish", status: "noop", data: { skipped: true, reason: "unlabeled" } });
  });

  test("unlabeled PR skips gate header, gate list, and merge-ready works without --issue via CLI", () => {
    const fakeBin = join(root, "fake-bin-unlabeled");
    mkdirSync(fakeBin, { recursive: true });
    const prPayload = JSON.stringify({
      data: {
        repository: {
          issueOrPullRequest: { __typename: "PullRequest" },
          pullRequest: {
            id: "PR_77",
            title: "plain pr",
            state: "OPEN",
            isDraft: false,
            body: "## 摘要\n\nplain change",
            url: "https://github.com/acme/app/pull/77",
            headRefOid: HEAD,
            headRefName: "feat/plain",
            baseRefName: "main",
            baseRefOid: "b".repeat(40),
            mergeable: "MERGEABLE",
            isMergeQueueEnabled: false,
            isInMergeQueue: false,
            mergeQueueEntry: null,
            autoMergeRequest: null,
            labels: { nodes: [] },
            headRepository: { name: "app", owner: { login: "acme" } },
            repository: { defaultBranchRef: { name: "main" } },
            commits: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ commit: { oid: HEAD, tree: { oid: "0".repeat(40) }, statusCheckRollup: null } }] },
            closingIssuesReferences: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            files: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    });
    writeFileSync(join(fakeBin, "gh"), `#!/bin/sh\ncat <<'EOF'\n${prPayload}\nEOF\n`);
    chmodSync(join(fakeBin, "gh"), 0o755);
    const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` };

    const gateHeader = runCli(["gate", "header", "acme/app#77", "--result", "PASS", "--json"], env);
    expect(gateHeader.code).toBe(0);
    expect(JSON.parse(gateHeader.stdout)).toMatchObject({ ok: true, command: "gate header", status: "noop", data: { skipped: true, reason: "unlabeled" } });

    const gateList = runCli(["gate", "list", "acme/app#77", "--json"], env);
    expect(gateList.code).toBe(0);
    expect(JSON.parse(gateList.stdout)).toMatchObject({ ok: true, command: "gate list", status: "noop", data: { skipped: true, reason: "unlabeled" } });

    const mr = runCli(["merge-ready", "acme/app#77", "--json"], env);
    expect(mr.code).toBe(0);
    const mrJson = JSON.parse(mr.stdout) as { ok: boolean; status: string; summary: string; nextSteps: string[]; data: { managed: boolean } };
    expect(mrJson.ok).toBe(true);
    expect(mrJson.status).toBe("pass");
    expect(mrJson.summary).toContain("未打 ghc 标签：跳过契约检查，仅托管合并");
    expect(mrJson.data.managed).toBe(false);
    expect(mrJson.nextSteps).toContain("运行 ghc land acme/app#77 托管合并");
  });

  test("unlabeled PR merge-ready checks only OPEN, MERGEABLE, and optional --head; labeled PR still requires --issue", async () => {
    const plainOpen = prData({ body: "no closes", baseRefName: "main", labels: [], comments: [] });
    const detail = await prMergeReadyDetail(
      plainOpen.ref,
      { issue: null, head: null },
      {
        getPr: async () => plainOpen,
        getIssue: async () => {
          throw new Error("should not fetch issue");
        },
        prPatchIds: async () => {
          throw new Error("should not compute patchId");
        },
        checkNoCode: async () => {
          throw new Error("should not run checkNoCode");
        },
      },
    );
    expect(detail.managed).toBe(false);
    expect(detail.diagnostics).toEqual([]);

    const conflictPr = prData({ body: "no closes", baseRefName: "main", labels: [], mergeable: "CONFLICTING" });
    const conflictDetail = await prMergeReadyDetail(
      conflictPr.ref,
      { issue: null, head: H2 },
      {
        getPr: async () => conflictPr,
        getIssue: async () => issueData(),
        prPatchIds: async () => ({ patchId: P1, patchIdU0: P1 }),
        checkNoCode: async () => ({ diagnostics: [], report: { outside: [], untouched: [], links: [] } }),
      },
    );
    expect(conflictDetail.diagnostics.map((d) => d.message)).toEqual([
      expect.stringContaining("CONFLICTING"),
      expect.stringContaining(`授权的是 ${H2}`),
    ]);

    const labeledPr = prData({ labels: [GHC_LABEL] });
    await expect(
      prMergeReadyDetail(
        labeledPr.ref,
        { issue: null, head: null },
        {
          getPr: async () => labeledPr,
          getIssue: async () => issueData(),
          prPatchIds: async () => ({ patchId: P1, patchIdU0: P1 }),
          checkNoCode: async () => ({ diagnostics: [], report: { outside: [], untouched: [], links: [] } }),
        },
      ),
    ).rejects.toThrow(UsageError);
  });

  test("unlabeled treeStatus skips contract checks and hints when no transit PR exists", async () => {
    const unlabeledRoot = issueData("freeform root without template", { labels: [] });
    const noPrStatus = await treeStatus(unlabeledRoot.ref, {
      getIssue: async () => unlabeledRoot,
      getPr: async () => prData({ labels: [] }),
      prsFrom: async () => [],
      branchHead: async () => null,
      branchPatchIds: async () => ({ patchId: P1, patchIdU0: P1 }),
      transitMerge: async () => null, transitPrs: async () => [], mergedPrPatchIds: async () => ({ patchId: P1, patchIdU0: P1 }),
      integrationMerges: async () => ({ problems: [] }),
      runCheck: async () => {
        throw new Error("should not run evidence check");
      },
    });
    expect(noPrStatus.problems.map((p) => p.message)).toEqual([
      "未打 ghc 标签且没有找到中转分支 PR；普通 PR 请直接运行 ghc merge-ready <PR> 或 ghc land <PR>",
    ]);

    const openTransit = prData({ ref: { repo, number: 99 }, baseRefName: "main", labels: [], body: "plain" });
    const readyStatus = await treeStatus(unlabeledRoot.ref, {
      getIssue: async () => unlabeledRoot,
      getPr: async () => openTransit,
      prsFrom: async (_r, _h, state) => (state === "open" ? [openTransit.ref] : []),
      branchHead: async () => HEAD,
      branchPatchIds: async () => ({ patchId: P1, patchIdU0: P1 }),
      transitMerge: async () => null, transitPrs: async () => [], mergedPrPatchIds: async () => ({ patchId: P1, patchIdU0: P1 }),
      integrationMerges: async () => ({ problems: [] }),
      runCheck: async () => {
        throw new Error("should not run evidence check");
      },
    });
    expect(readyStatus.problems).toEqual([]);
    expect(readyStatus.treePrs).toEqual([{ repo, pr: openTransit.ref }]);
  });

  test("unlabeled PR land routes default-branch PRs through native queue, label queue, and direct mode without patch conservation", async () => {
    const baseDeps = (over: Partial<LandDeps> = {}): LandDeps => ({
      workspace: async () => ({ path: "/tmp/ws", close: async () => {} }),
      fetchRefs: async () => {},
      revParse: async () => HEAD,
      checkoutDetached: async () => {},
      rebaseOnto: async () => ({ kind: "rebased", oldHead: HEAD, newHead: H2, oldPatch: P1, newPatch: P2, oldPatchU0: P1, newPatchU0: P2 }),
      localPatchId: async () => P2,
      pushWithLease: async () => {},
      waitChecks: async () => 0,
      squashMerge: async () => ({ ok: true, output: "" }),
      prState: async () => ({ state: "MERGED", headRefOid: H2, baseRefName: "main", defaultBranch: "main" }),
      issueState: async () => "CLOSED",
      now: () => 0,
      sleep: async () => {},
      log: () => {},
      ...over,
    });

    const defaultPr = prData({
      nodeId: "PR_node_77",
      body: "plain body without closes",
      baseRefName: "main",
      defaultBranch: "main",
      labels: [],
      isMergeQueueEnabled: true,
    });

    let nativeEnqueued = false;
    const nativeOutcome = await landPrDetailed(
      defaultPr.ref,
      { issue: null, checkout: null, pollSeconds: 1, timeoutSeconds: 10 },
      baseDeps({
        getPr: async () => defaultPr,
        queueMode: async () => "native",
        enqueueNative: async (id, head) => {
          nativeEnqueued = id === "PR_node_77" && head === HEAD;
          return { ok: true, output: "QUEUED" };
        },
        prQueueSnapshot: async () => ({
          state: "MERGED",
          headRefOid: HEAD,
          mergeable: "MERGEABLE",
          isInMergeQueue: false,
          mergeQueueState: null,
          labels: [],
          latestComment: null,
        }),
      }),
    );
    expect(nativeEnqueued).toBe(true);
    expect(nativeOutcome.kind).toBe("merged");

    const removedLabels: string[] = [];
    const addedLabels: string[] = [];
    const labelPr = prData({
      body: "plain body",
      baseRefName: "main",
      defaultBranch: "main",
      labels: [MERGE_QUEUE_LABELS.actionRequired],
    });
    const labelOutcome = await landPrDetailed(
      labelPr.ref,
      { issue: null, checkout: null, pollSeconds: 1, timeoutSeconds: 10 },
      baseDeps({
        getPr: async () => labelPr,
        queueMode: async () => "label",
        removeLabel: async (_r, l) => {
          removedLabels.push(l);
        },
        addLabel: async (_r, l) => {
          addedLabels.push(l);
        },
        prQueueSnapshot: async () => ({
          state: "MERGED",
          headRefOid: HEAD,
          mergeable: "MERGEABLE",
          isInMergeQueue: false,
          mergeQueueState: null,
          labels: [MERGE_QUEUE_LABELS.ready],
          latestComment: null,
        }),
      }),
    );
    expect(removedLabels).toEqual([MERGE_QUEUE_LABELS.actionRequired]);
    expect(addedLabels).toEqual([MERGE_QUEUE_LABELS.ready]);
    expect(labelOutcome.kind).toBe("merged");

    let waitedChecks = false;
    let getPrCalls = 0;
    const directPr = prData({
      body: "plain body",
      baseRefName: "main",
      defaultBranch: "main",
      labels: [],
    });
    const directOutcome = await landPrDetailed(
      directPr.ref,
      { issue: null, checkout: null, pollSeconds: 1, timeoutSeconds: 10 },
      baseDeps({
        getPr: async () => {
          getPrCalls += 1;
          return getPrCalls === 1 ? directPr : { ...directPr, headRefOid: H2 };
        },
        queueMode: async () => "direct",
        waitChecks: async () => {
          waitedChecks = true;
          return 0;
        },
      }),
    );
    expect(waitedChecks).toBe(true);
    expect(directOutcome).toEqual({ kind: "merged", head: H2, rebased: true, patchId: P2 });

    let nonDefaultWaited = false;
    let nonDefaultCalls = 0;
    const nonDefaultPr = prData({
      body: "plain body",
      baseRefName: "feature/base",
      defaultBranch: "main",
      labels: [],
    });
    const nonDefaultOutcome = await landPrDetailed(
      nonDefaultPr.ref,
      { issue: null, checkout: null, pollSeconds: 1, timeoutSeconds: 10 },
      baseDeps({
        getPr: async () => {
          nonDefaultCalls += 1;
          return nonDefaultCalls === 1 ? nonDefaultPr : { ...nonDefaultPr, headRefOid: H2 };
        },
        waitChecks: async () => {
          nonDefaultWaited = true;
          return 0;
        },
      }),
    );
    expect(nonDefaultWaited).toBe(false);
    expect(nonDefaultOutcome).toEqual({ kind: "merged", head: H2, rebased: true, patchId: P2 });

    const labeledPr = prData({ labels: [GHC_LABEL] });
    await expect(
      landPrDetailed(
        labeledPr.ref,
        { issue: null, checkout: null, pollSeconds: 1, timeoutSeconds: 10 },
        baseDeps({ getPr: async () => labeledPr, getIssue: async () => issueData() }),
      ),
    ).rejects.toThrow(UsageError);
  });

  test("unlabeled landTreeDetailed lands open transit PR without contract checks and reports when missing", async () => {
    const unlabeledRoot = issueData("freeform root", { labels: [] });
    const deps: LandDeps = {
      workspace: async () => ({ path: "/tmp/ws", close: async () => {} }),
      fetchRefs: async () => {},
      revParse: async () => HEAD,
      checkoutDetached: async () => {},
      rebaseOnto: async () => ({ kind: "rebased", oldHead: HEAD, newHead: H2, oldPatch: P1, newPatch: P2, oldPatchU0: P1, newPatchU0: P2 }),
      localPatchId: async () => P2,
      pushWithLease: async () => {},
      waitChecks: async () => 0,
      squashMerge: async () => ({ ok: true, output: "" }),
      prState: async () => ({ state: "MERGED", headRefOid: H2, baseRefName: "main", defaultBranch: "main" }),
      issueState: async () => "CLOSED",
      now: () => 0,
      sleep: async () => {},
      log: () => {},
      queueMode: async () => "direct",
    };

    const missing = await landTreeDetailed(
      unlabeledRoot.ref,
      { pollSeconds: 1, timeoutSeconds: 10 },
      deps,
      {
        getIssue: async () => unlabeledRoot,
        getPr: async () => prData({ labels: [] }),
        prsFrom: async () => [],
        branchHead: async () => null,
        branchPatchIds: async () => ({ patchId: P1, patchIdU0: P1 }),
        transitMerge: async () => null, transitPrs: async () => [], mergedPrPatchIds: async () => ({ patchId: P1, patchIdU0: P1 }),
        integrationMerges: async () => ({ problems: [] }),
        runCheck: async () => {
          throw new Error("should not run evidence check");
        },
      },
    );
    expect(missing.kind).toBe("not_merge_ready");
    if (missing.kind === "not_merge_ready") {
      expect(missing.diagnostics[0]?.message).toContain("ghc land <PR>");
    }

    const transitPrRef: Ref = { repo, number: 88 };
    let prReads = 0;
    const transitPrObj = prData({
      ref: transitPrRef,
      body: "plain transit",
      baseRefName: "main",
      defaultBranch: "main",
      labels: [],
    });
    const landed = await landTreeDetailed(
      unlabeledRoot.ref,
      { pollSeconds: 1, timeoutSeconds: 10 },
      deps,
      {
        getIssue: async () => unlabeledRoot,
        getPr: async () => {
          prReads += 1;
          return prReads === 1 ? transitPrObj : { ...transitPrObj, headRefOid: H2 };
        },
        prsFrom: async (_r, _h, state) => (state === "open" ? [transitPrRef] : []),
        branchHead: async () => HEAD,
        branchPatchIds: async () => ({ patchId: P1, patchIdU0: P1 }),
        transitMerge: async () => null, transitPrs: async () => [], mergedPrPatchIds: async () => ({ patchId: P1, patchIdU0: P1 }),
        integrationMerges: async () => ({ problems: [] }),
        runCheck: async () => {
          throw new Error("should not run evidence check");
        },
      },
    );
    expect(landed).toEqual({ kind: "merged", landedPrs: [transitPrRef] });
  });

  test("hidden HTML comment metadata blocks outside code fences are ignored by parseIssue, parseRoot and owedDigest", () => {
    const baseText = standard();
    const withHidden = [
      "<!-- tally-conductor",
      "workspace: /tmp/ws",
      "-->",
      baseText,
      "<!-- tally-conductor {\"harness\":\"omp:tally\"} -->",
    ].join("\n");
    const parsedBase = parseIssue(baseText, { repo, hasParent: false });
    const parsedHidden = parseIssue(withHidden, { repo, hasParent: false });
    expect(parsedBase.diagnostics).toEqual([]);
    expect(parsedHidden.diagnostics).toEqual([]);
    expect(parsedBase.value?.kind).toBe("standard");
    expect(parsedHidden.value?.kind).toBe("standard");
    if (parsedBase.value?.kind === "standard" && parsedHidden.value?.kind === "standard") {
      expect(owedDigest(parsedHidden.value)).toBe(owedDigest(parsedBase.value));
    }

    const rootWithHidden = [
      "树形：新能力",
      "Session：omp 01a26a23-3d00-7058-bc18-b591925a74b0",
      "<!-- tally-conductor",
      "workspace: /tmp/ws",
      "-->",
      "",
      "## 原始意图",
      "意图",
      "",
      "## 现场",
      "### 观察 1",
      "- 入口：a",
      "- 看到：`<!-- literal inside inline code -->`",
      "- 本该：b",
      "",
      "## 系统定位",
      "定位",
      "",
      "## 契约",
      "契约",
      "",
      "## 范围",
      "- child a",
      "",
      "## 依赖图",
      "- a",
      "",
      "## 不在范围内",
      "- 无",
      "",
      "<!-- trailing comment -->",
    ].join("\n");
    expect(parseRoot(rootWithHidden, repo).diagnostics).toEqual([]);
  });

  test("parseRollupChecks keeps the latest CheckRun per workflow+name and StatusContext per context", () => {
    const checkRun = (
      name: string,
      databaseId: number,
      status: string,
      conclusion: string | null,
      workflowName: string,
      startedAt: string,
      completedAt: string | null = startedAt,
    ) => ({
      __typename: "CheckRun",
      databaseId,
      name,
      status,
      conclusion,
      startedAt,
      completedAt,
      checkSuite: { workflowRun: { workflow: { name: workflowName } } },
    });

    const checks = parseRollupChecks([
      checkRun("merge-queue / dequeue", 152805192560, "COMPLETED", "CANCELLED", "Merge Queue", "2026-12-15T18:41:40Z", "2026-12-15T18:41:41Z"),
      checkRun("merge-queue / dequeue", 152805196554, "COMPLETED", "SUCCESS", "Merge Queue", "2026-12-15T18:41:44Z", "2026-12-15T18:42:19Z"),
      checkRun("merge-queue / dequeue", 152805526817, "COMPLETED", "SKIPPED", "Merge Queue", "2026-12-15T18:42:07Z", "2026-12-15T18:42:20Z"),
      checkRun("merge-queue / dequeue", 152805194909, "COMPLETED", "SKIPPED", "Merge Queue", "2026-12-15T18:41:41Z", "2026-12-15T18:41:40Z"),
      checkRun("test", 200, "COMPLETED", "SUCCESS", "CI", "2026-12-15T18:45:00Z"),
      checkRun("test", 100, "COMPLETED", "FAILURE", "CI", "2026-12-15T18:40:00Z"),
      checkRun("test", 150, "COMPLETED", "FAILURE", "Other CI", "2026-12-15T18:42:00Z"),
      { __typename: "StatusContext", context: "deploy/preview", state: "FAILURE", createdAt: "2026-12-15T18:40:00Z" },
      { __typename: "StatusContext", context: "deploy/preview", state: "SUCCESS", createdAt: "2026-12-15T18:45:00Z" },
      { __typename: "StatusContext", context: "deploy/preview", state: "PENDING", createdAt: "2026-12-15T18:41:00Z" },
    ]);

    expect(checks).toEqual([
      { name: "merge-queue / dequeue", state: "success" },
      { name: "test", state: "success" },
      { name: "test", state: "failure" },
      { name: "deploy/preview", state: "success" },
    ]);
  });
});

describe("concurrency scene with upfront Quint model in scene bundle", () => {
  const BUNDLE = `现场包：https://s3.237575.xyz/gh-issue/scenes/${"d".repeat(64)}.tar.gz`;
  const MODEL = [
    "## 模型",
    "- **文件**: `cancel_bug.qnt`、`cancel.qnt`",
    "- **验证**: `quint verify --max-steps=20 --invariant=safety cancel.qnt` 穷举 412 个可达状态（<= 1,000,000），旧模型在 4 步复现反例，新模型 0 反例且见证可达：",
    "  ```text",
    "  [ok] No violation found (412 states explored).",
    "  ```",
    "- **映射**: `epoch`、`inflight`、`released` 对应 `OrderService` 状态字段；`answerReserve` 前置守卫 `e == epoch && !released.has(it)` 与状态转移在同一事务内原子提交，不在模型外另加锁或补偿标志位",
  ];

  function concurrencyIssue(opts: {
    readonly role?: "owner" | "跟随" | "迁移" | "发现";
    readonly bug?: boolean;
    readonly withBundle?: boolean;
    readonly model?: readonly string[] | null;
    readonly deps?: readonly string[];
  } = {}): string {
    const child = opts.role !== undefined;
    const withBundle = opts.withBundle ?? !child;
    const head = [
      ...(opts.bug === true ? ["类型：bug"] : []),
      ...(child ? [`角色：${opts.role}`] : []),
      "场景：时序与并发",
      SESSION,
      ...(withBundle ? [BUNDLE] : []),
    ];
    const base = standard({
      ...(opts.role !== undefined ? { role: opts.role } : {}),
      scene: "时序与并发",
      head,
      faces: ["service"],
      ...(opts.deps !== undefined ? { deps: [...opts.deps] } : {}),
    });
    const withoutDeps = opts.bug === true ? base.replace(/\n## 依赖关系[\s\S]*$/, "") : base;
    if (opts.model === null) return withoutDeps;
    const modelLines = opts.model ?? MODEL;
    return withoutDeps.replace("## 预期结果", `${modelLines.join("\n")}\n## 预期结果`);
  }

  test("standalone and bug concurrency issues require 现场包 and a validated ## 模型 section", () => {
    const validStandalone = concurrencyIssue();
    const parsed = parseIssue(validStandalone, { repo, hasParent: false });
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.value?.kind).toBe("standard");
    if (parsed.value?.kind === "standard") {
      expect(parsed.value.scene).toBe("时序与并发");
      expect(parsed.value.quintModel?.files).toEqual(["cancel_bug.qnt", "cancel.qnt"]);
    }

    const validBug = concurrencyIssue({ bug: true });
    expect(errors(validBug)).toEqual([]);

    expect(errors(concurrencyIssue({ withBundle: false }))).toContain("头部缺少「现场包：」行");
    expect(errors(concurrencyIssue({ bug: true, withBundle: false }))).toContain("头部缺少「现场包：」行");
    expect(errors(concurrencyIssue({ model: null }))).toContain("缺少「## 模型」段");

    const rawTemplate = renderTemplate({ kind: "standalone", scene: "时序与并发" }, "01a2426c-b9b9-732e-a936-0f577e60011f");
    const rawErrors = errors(rawTemplate);
    expect(rawErrors).toContain("模型 **文件** 必须写明现场包内的 .qnt 模型路径（如 model.qnt）");
    expect(rawErrors).toContain(
      "模型 **验证** 必须附上立项前实际运行的 quint 穷举验证命令、可达状态数（<= 1,000,000）与原样输出（代码块、引用块或行内代码）",
    );
    expect(rawErrors).toContain("模型 **映射** 必须写清模型状态变量、动作前置守卫与原子转移边界到目标责任单元的对应关系");

    const noVerbatim = concurrencyIssue({
      model: [
        "## 模型",
        "- **文件**: cancel.qnt",
        "- **验证**: 跑过 quint verify 共 320 个状态通过",
        "- **映射**: 状态与动作一一对应",
      ],
    });
    expect(errors(noVerbatim)).toEqual([
      "模型 **验证** 必须附上立项前实际运行的 quint 穷举验证命令、可达状态数（<= 1,000,000）与原样输出（代码块、引用块或行内代码）",
    ]);
  });

  test("tree children with 时序与并发 accept 现场包 on either the tree root or the child, and fail when both omit it", async () => {
    const node = (n: number, text: string) => ({ ref: { repo, number: n }, repo, label: `acme/app#${n}`, text });
    const ownerChild = concurrencyIssue({ role: "owner", withBundle: false });
    const ownerWithOwnBundle = concurrencyIssue({ role: "owner", withBundle: true });
    const integ = integrationText(["acme/app#2"], "acme/app#2", "acme/app#2");

    const missingBundleTree = checkTree(node(1, rootText("新能力")), [node(2, ownerChild), node(3, integ)], refKey);
    expect(missingBundleTree.diagnostics.filter((d) => d.severity === "error").map((d) => `${d.where} ${d.message}`)).toEqual([
      "acme/app#2 场景「时序与并发」的 child 必须提交含先行验证 Quint 模型的现场包（写在树根或本 child 头部「现场包：」）",
    ]);

    const rootWithBundle = rootText("新能力").replace(SESSION, `${SESSION}\n${BUNDLE}`);
    const inheritedTree = checkTree(node(1, rootWithBundle), [node(2, ownerChild), node(3, integ)], refKey);
    expect(inheritedTree.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const childOwnBundleTree = checkTree(node(1, rootText("新能力")), [node(2, ownerWithOwnBundle), node(3, integ)], refKey);
    expect(childOwnBundleTree.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const parentWithoutBundle = issueData(rootText("新能力"), { ref: { repo, number: 1 } });
    const liveChildWithoutBundle = issueData(ownerChild, { ref: { repo, number: 2 }, parent: parentWithoutBundle.ref });
    let capturedOut = "";
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array): boolean => {
      capturedOut += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      return true;
    }) as typeof process.stdout.write;
    let exitCode = 0;
    try {
      exitCode = await lint(
        liveChildWithoutBundle.ref,
        false,
        { json: true },
        {
          objectKind: async () => "Issue",
          getIssue: async (r) => (r.number === 1 ? parentWithoutBundle : liveChildWithoutBundle),
          getPr: async () => prData(),
        },
      );
    } finally {
      process.stdout.write = origWrite;
    }
    expect(exitCode).toBe(1);
    expect(capturedOut).toContain("场景「时序与并发」的 child 必须提交含先行验证 Quint 模型的现场包");
  });

  test("local draft lint and createManagedIssue/createChildIssue verify declared .qnt files exist in locally published scene bundle", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "ghc-quint-scene-"));
    const draftDir = mkdtempSync(join(tmpdir(), "ghc-quint-draft-"));
    const prevState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = stateDir;
    try {
      const noteFile = join(draftDir, "notes.txt");
      const bugModelFile = join(draftDir, "cancel_bug.qnt");
      const fixedModelFile = join(draftDir, "cancel.qnt");
      writeFileSync(noteFile, "notes\n");
      writeFileSync(bugModelFile, "module cancel_bug { var x: int }\n");
      writeFileSync(fixedModelFile, "module cancel { var x: int }\n");

      await createScene("no-qnt", repo, null);
      await commitPaths("no-qnt", [noteFile], null);
      const pubNoQnt = await publishScene("no-qnt", {
        upload: async (_tar, sha) => `https://s3.237575.xyz/gh-issue/scenes/${sha}.tar.gz`,
      });
      if (pubNoQnt.kind !== "published") throw new Error("expected published");

      const draftMissingQnt = concurrencyIssue().replace(BUNDLE, `现场包：${pubNoQnt.url}`);
      const draftPath = join(draftDir, "standalone.md");
      writeFileSync(draftPath, draftMissingQnt);
      const missingRes = await summarizeDraftFile(draftPath, repo, false);
      expect(missingRes.diagnostics.map((d) => d.message)).toEqual([
        "现场包（no-qnt）内没有任何 .qnt 模型文件；请先 ghc scene commit no-qnt <.qnt 文件> 并重新 ghc scene publish no-qnt",
      ]);

      await expect(
        createManagedIssue(
          { repo, title: "concurrency fix", body: draftMissingQnt },
          {
            getIssue: async () => issueData(),
            ensureLabel: async () => {},
            createIssue: async () => ({ ref: { repo, number: 1 }, nodeId: "N1", url: "u" }),
            attachSubIssue: async () => {},
          },
        ),
      ).rejects.toThrow("没有任何 .qnt 模型文件");

      await createScene("partial-qnt", repo, null);
      await commitPaths("partial-qnt", [fixedModelFile], null);
      const pubPartial = await publishScene("partial-qnt", {
        upload: async (_tar, sha) => `https://s3.237575.xyz/gh-issue/scenes/${sha}.tar.gz`,
      });
      if (pubPartial.kind !== "published") throw new Error("expected published");

      const draftPartial = concurrencyIssue().replace(BUNDLE, `现场包：${pubPartial.url}`);
      writeFileSync(draftPath, draftPartial);
      const partialRes = await summarizeDraftFile(draftPath, repo, false);
      expect(partialRes.diagnostics.map((d) => d.message)).toEqual([
        "现场包（partial-qnt）内缺少「## 模型」声明的 .qnt 文件：cancel_bug.qnt（现有：cancel.qnt）",
      ]);

      await commitPaths("partial-qnt", [bugModelFile], null);
      const pubFull = await publishScene("partial-qnt", {
        upload: async (_tar, sha) => `https://s3.237575.xyz/gh-issue/scenes/${sha}.tar.gz`,
      });
      if (pubFull.kind !== "published") throw new Error("expected published");

      const draftFull = concurrencyIssue().replace(BUNDLE, `现场包：${pubFull.url}`);
      writeFileSync(draftPath, draftFull);
      const fullRes = await summarizeDraftFile(draftPath, repo, false);
      expect(fullRes.diagnostics).toEqual([]);

      const parentNoScene = issueData(standard(), { ref: { repo, number: 1 } });
      await expect(
        createChildIssue(
          { parent: parentNoScene.ref, repo, title: "child", body: concurrencyIssue({ role: "发现", withBundle: false }) },
          {
            getIssue: async () => parentNoScene,
            ensureLabel: async () => {},
            createIssue: async () => ({ ref: { repo, number: 2 }, nodeId: "N2", url: "u2" }),
            attachSubIssue: async () => {},
          },
        ),
      ).rejects.toThrow("必须由父 issue 或自身头部提供「现场包：」");
    } finally {
      if (prevState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevState;
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(draftDir, { recursive: true, force: true });
    }
  });

  test("delivery PR for 时序与并发 issue requires - **模型映射** in ## 实现说明", async () => {
    const issue = issueData(concurrencyIssue(), { ref: { repo, number: 7 } });
    const prWithoutMapping = prData({
      baseRefName: "tree/acme-app-7",
      body: [
        "Closes acme/app#7",
        "",
        "## 摘要",
        "按 Quint 模型修复取消竞态。",
        "",
        "## 实现说明",
        "- **机制**：在 `src/order.ts` 的 `answerReserve` 校验 `epoch`。",
        "- **测试**：`src/order.test.ts` 的 `rejects stale reserve`。",
        "- **不变边界**：正常提交流程保持不变。",
        "- **契约与切换**：无跨仓契约改动。",
        "- **选择与风险**：无。",
      ].join("\n"),
    });

    const missingMapSummary = await summarizePr(prWithoutMapping.ref, {
      getPr: async () => prWithoutMapping,
      getIssue: async () => issue,
    });
    expect(missingMapSummary.diagnostics.map((d) => d.message)).toEqual([
      "时序与并发 issue 的交付 PR「## 实现说明」必须包含「- **模型映射**：…」交代模型状态/动作到代码符号与测试的对应关系",
    ]);

    await expect(
      openDeliveryPr(
        {
          issue: issue.ref,
          repo,
          head: "fix/7",
          base: "tree/acme-app-7",
          title: "fix: align order cancellation with Quint model",
          body: prWithoutMapping.body,
          issueBody: issue.body,
        },
        {
          getIssue: async () => issue,
          ensureLabel: async () => {},
          createOrUpdatePr: async () => ({ ref: prWithoutMapping.ref, url: "u" }),
        },
      ),
    ).rejects.toThrow("模型映射");

    const prWithMapping = prData({
      ...prWithoutMapping,
      body: `${prWithoutMapping.body}\n- **模型映射**：\`cancel.qnt\` 的 \`epoch\`/\`inflight\`/\`released\` 对应 \`OrderService\` 字段，\`answerReserve\` 守卫落在 \`src/order.ts:answerReserve\`，轨迹回放见 \`src/order.test.ts\`。`,
    });
    const okSummary = await summarizePr(prWithMapping.ref, {
      getPr: async () => prWithMapping,
      getIssue: async () => issue,
    });
    expect(okSummary.diagnostics).toEqual([]);
  });
});
