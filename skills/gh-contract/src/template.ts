import { type Layout, layoutOf, shapeSections } from "./issue.ts";
import { FACES, type Role, type Scene, type Shape } from "./model.ts";

export type TemplateSpec =
  | { readonly kind: "standalone"; readonly scene: Scene }
  | { readonly kind: "bug"; readonly scene: Scene }
  | { readonly kind: "child"; readonly role: Role; readonly scene: Scene }
  | { readonly kind: "root"; readonly shape: Shape }
  | { readonly kind: "no-code"; readonly child: boolean }
  | { readonly kind: "integration"; readonly infra: boolean }
  | { readonly kind: "plain-pr" };

type IssueTemplateSpec = Exclude<TemplateSpec, { readonly kind: "plain-pr" }>;

const PLAIN_PR_LINES = [
  "## 摘要",
  "",
  "<1–3 句：本次改动的目的与结果。>",
  "",
  "## 改动说明",
  "",
  "- <核心改动点与影响范围>",
  "",
  "## 关联（可选）",
  "",
  "- Closes <owner>/<repo>#<N>",
];

const OBSERVATION = (entry: string, seen: string, picture: boolean): string[] => [
  "### 观察 1",
  "",
  `- 入口：<${entry}>`,
  `- 看到：<${seen}>`,
  ...(picture ? ["  ![<画面说明>](<截图链接>)"] : []),
  "- 本该：<本该看到什么>",
];

const SEEN = "原样记录：引用块、行内代码，或下一行缩进的代码块";
const FACE_LIST = FACES.join("|");

function headLines(spec: IssueTemplateSpec, session: string): string[] {
  const s = session.includes(" ") ? `Session：${session}` : `Session：omp ${session}`;
  const bundle =
    (spec.kind === "standalone" || spec.kind === "bug") && spec.scene === "时序与并发"
      ? "现场包：<ghc scene publish 输出的链接（必含先行验证通过的 .qnt 模型）>"
      : "现场包：<ghc scene publish 输出的链接>";
  switch (spec.kind) {
    case "standalone":
      return [`场景：${spec.scene}`, s, bundle];
    case "bug":
      return ["类型：bug", `场景：${spec.scene}`, s, bundle];
    case "child":
      return [`角色：${spec.role}`, `场景：${spec.scene}`, s];
    case "root":
      return [`树形：${spec.shape}`, s, ...(spec.shape === "追溯" ? [] : [bundle])];
    case "no-code":
      return ["类型：无代码变更", s, ...(spec.child ? [] : [bundle])];
    case "integration":
      return ["类型：总体验收", s];
  }
}

function testForm(spec: IssueTemplateSpec): string {
  switch (spec.kind) {
    case "child":
      return spec.role === "owner" ? "最薄入口" : "集成";
    default:
      return "e2e";
  }
}

function sectionBody(title: string, spec: IssueTemplateSpec): string[] {
  const noCode = spec.kind === "no-code";
  switch (title) {
    case "原始意图":
      return ["<为什么做、做成什么样、明确不要什么：从 Session 所列会话里人和 AI 的整段对话总结定稿后的意图，不摘抄原话>"];
    case "必须先读":
      return [
        noCode ? "- <契约引用或文档路径#章节>：<它决定这份文档要写成什么>" : "- <owner/repo#树根> 决策 <comment-id> §<K>：<它决定本 child 的哪部分>",
        ...(noCode ? [] : ["- <文档路径或链接#章节>：<读它为了什么>"]),
      ];
    case "现场":
      if (noCode) return OBSERVATION("读哪份文档的哪一节", "原文引用", false);
      if (spec.kind === "child") return OBSERVATION("树根现场里落在本单元的是哪一幕；谁在哪个入口、基准提交与环境下做了什么", SEEN, spec.scene === "界面");
      return OBSERVATION(
        "谁在哪个入口、基准提交 owner/repo@<sha> 与环境下做了什么；语义描述，不写命令",
        SEEN,
        (spec.kind === "standalone" || spec.kind === "bug") && spec.scene === "界面",
      );
    case "目标":
      if (noCode) return ["<读者读完文档后能做出什么正确判断或操作>"];
      if (spec.kind === "integration") return ["<组合后的系统：谁在哪里观察到什么>"];
      return ["<现场里的哪件事不再发生，或变成什么：谁在哪里观察到什么>"];
    case "上下文":
      return ["- **Repo**: `<owner/repo>`", "- **Anchors**: <文件 + 符号 + 当前行为>"];
    case "原因":
      if (spec.kind === "root") {
        return spec.shape === "外部变更"
          ? ["<外部变了什么：来源、生效时间、受影响的单元，以及它们为什么不共享要改的代码>"]
          : ["<原因 A：哪个单元的哪项状态、规则或不变量产生了现场，附证据；为什么修 A 会使现有用法 B、C、D 跟着改>"];
      }
      return [
        `<现场为什么会发生：责任单元的哪项状态、规则、不变量或缺失的能力，附写作期查证的证据${spec.kind === "child" ? "；落到树根的哪条守则" : ""}；不写改法>`,
      ];
    case "责任":
      return ["<维护哪项契约、落地哪些条款、哪些单元在其上构建，经哪条最薄真实入口能观察到它维护的状态语义>"];
    case "系统定位":
      return ["<结构模型及选它的理由；域清单：值空间、owner 部件、信任级、准入边界；全局守则>"];
    case "契约":
      return ["- <被多个单元依赖的状态或规则：语义、owner 部件、落地它的 owner 单元、依赖它的单元；沿用的既有契约写必读章节>"];
    case "守则":
      return ["- <按结构根因聚出的一条守则：要求什么、为什么>"];
    case "范围":
      if (noCode) return ["- <repo 内要改或新建的文件的确切路径，一行一个>"];
      if (spec.kind === "root" && spec.shape === "追溯") return ["- <已落地的范围>：<issue 或 PR 链接>"];
      return ["- <责任单元>：<角色>，<场景>，<维护或消费的契约条款或守则>；不写 issue 编号"];
    case "依赖图":
      return ["```mermaid", "graph LR", "  <跟随单元> --> <owner 单元>", "```"];
    case "不在范围内":
      return ["- <邻近但不做的事>：<承载它的 issue，或不做的理由>"];
    case "时间线":
      return ["- <日期>：<落地节点>（<来源>）"];
    case "预期结果":
      if (noCode) return ["- 结果 1：<改完后文档明确陈述的一条语义>"];
      if (spec.kind === "integration") return ["- 结果 1 [新]；经由 <本树 child 引用…>：<一项用户功能：谁从哪个真实入口做什么，在部署后的组合系统上观察到什么>"];
      if ((spec.kind === "standalone" || spec.kind === "bug") && spec.scene === "基础设施") {
        return ["- 结果 1 [改|新|删|保持]：<哪项资源或控制面状态之后变成什么样；能被证伪；服务能否使用写在「## 服务验收」>"];
      }
      return ["- 结果 1 [改|新|删|保持]：<现场里的哪一幕之后变成什么样；能被证伪>"];
    case "范围边界":
      if (noCode) return ["- <不改的部分及其归属>"];
      return ["- **不应残留**: <本次确有的旧路径、兜底、字面量>", "- **不在范围**: <邻近但不改的部分及其归属>"];
    case "模型":
      return [
        "- **文件**: <现场包内的 .qnt 模型路径（修缺陷含复现反例的旧模型或反例轨迹，以及修复后的目标模型）>",
        "- **验证**: <立项前穷举验证命令、穷举可达状态数（<= 1,000,000，禁随机抽样替代）与原样输出；修缺陷先写旧模型反例、再写新模型零反例>",
        "- **映射**: <代码必须照此实现的状态变量、动作前置守卫、原子转移边界与不变式；禁止在模型外另加锁、标志位、补偿或兜底>",
      ];
    case "部署":
      return [
        "- **执行边界**: <要执行变更的 workspace、主机或流水线；明确不碰的邻近资源>",
        "- **影响**: <执行期间哪些服务中断或重启、多久；没有中断时写明依据>",
        "- **回滚**: <失败时退回哪个状态、怎么退；不能退回的部分及其备份>",
      ];
    case "服务验收":
      return ["- 验收 1：<受影响的服务>：<谁从哪个真实入口做什么、看到什么；每个服务一条，没有受影响的服务时整段只写「无：<理由>」>"];
    case "影响范围":
      if (spec.kind === "integration" && spec.infra) return ["- iac"];
      return [`- <${FACE_LIST}>`];
    case "测试形态":
      return [testForm(spec)];
    case "依赖关系":
      if (spec.kind === "integration") return ["- Depends on: <本树其余全部 child>"];
      return [`- Depends on: <owner/repo#N：需要它已交付的什么后置条件${spec.kind === "child" && spec.role === "owner" ? "；没有上游时写「无」" : ""}>`];
    case "组合对象":
      return ["- <owner/repo#N>（<责任单元>）"];
    default:
      throw new Error(`template: no body for section ${title}`);
  }
}

const draftSectionsOf = (l: Layout): readonly string[] => l.sections.filter((s) => l.requiredSections.includes(s) || l.draftSections.includes(s));

function sectionsOf(spec: IssueTemplateSpec): readonly string[] {
  switch (spec.kind) {
    case "standalone":
      return draftSectionsOf(layoutOf("standard", false, null, spec.scene));
    case "bug":
      return draftSectionsOf(layoutOf("standard", false, null, spec.scene, true));
    case "child":
      return draftSectionsOf(layoutOf("standard", true, spec.role, spec.scene));
    case "root":
      return shapeSections(spec.shape);
    case "no-code":
      return draftSectionsOf(layoutOf("no-code", spec.child, null, null));
    case "integration": {
      const layout = layoutOf("integration", true, null, null);
      return spec.infra ? layout.sections : draftSectionsOf(layout);
    }
  }
}

export function renderTemplate(spec: TemplateSpec, session: string): string {
  if (spec.kind === "plain-pr") return `${PLAIN_PR_LINES.join("\n")}\n`;
  const out = [...headLines(spec, session)];
  for (const title of sectionsOf(spec)) out.push("", `## ${title}`, "", ...sectionBody(title, spec));
  return `${out.join("\n")}\n`;
}

export const PLAIN_PR_TEMPLATE = renderTemplate({ kind: "plain-pr" }, "");
