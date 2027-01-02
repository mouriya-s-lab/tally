// Issue body contract: parse the markdown an author wrote into a typed body, collecting line-anchored diagnostics.

import { bullets, type Doc, findSection, type Line, nonEmpty, parseDoc, type Section } from "./markdown.ts";
import {
  type Diagnostic,
  err,
  type Face,
  type Form,
  familyOf,
  formsFor,
  isFace,
  isForm,
  isKind,
  isRole,
  type Kind,
  ROLES,
  type Role,
  type Scene,
  SCENES,
  SHAPES,
  type Shape,
  warn,
} from "./model.ts";
import { parseRef, parseRepo, type Ref, type Repo, scanRefs } from "./ref.ts";

/** One expected result. `digest` identifies its wording: evidence taken for one wording does not prove another. */
export type Outcome = { readonly id: number; readonly text: string; readonly line: number; readonly digest: string };
/** A result that owes evidence: the kind the author expects (a reference, the collector may record another), and for an
 * integration issue the children its path passes through. */
export type TypedOutcome = Outcome & { readonly kind: Kind; readonly via: readonly Ref[] };
export type Acceptance = Outcome & { readonly service: string };

export type ContractRef = { readonly issue: Ref; readonly commentId: number; readonly clause: number; readonly line: number };
export type Deps = { readonly dependsOn: readonly Ref[] };
export type Scope = { readonly faces: readonly Face[]; readonly packReason: string | null };

export type QuintModelSpec = {
  readonly files: readonly string[];
  readonly verification: string;
  readonly mapping: string;
};

export type IssueBody =
  | {
      readonly kind: "standard";
      readonly scene: Scene | null;
      readonly quintModel: QuintModelSpec | null;
      readonly outcomes: readonly TypedOutcome[];
      readonly acceptances: readonly Acceptance[];
      readonly scope: Scope;
      readonly form: Form;
      readonly contractRefs: readonly ContractRef[];
      readonly deps: Deps;
    }
  | {
      readonly kind: "no-code";
      readonly outcomes: readonly Outcome[];
      readonly paths: readonly { path: string; line: number }[];
      readonly contractRefs: readonly ContractRef[];
      readonly deps: Deps;
    }
  | {
      readonly kind: "integration";
      readonly outcomes: readonly TypedOutcome[];
      readonly acceptances: readonly Acceptance[];
      readonly scope: Scope;
      readonly composed: readonly Ref[];
      readonly contractRefs: readonly ContractRef[];
      readonly deps: Deps;
    };

export const HARNESSES = ["omp", "agy", "claude", "codex"] as const;
export type Harness = (typeof HARNESSES)[number];
export const isHarness = (s: string): s is Harness => (HARNESSES as readonly string[]).includes(s);
export type SessionRef = { readonly harness: Harness; readonly id: string };
export type SceneBundle = { readonly url: string; readonly sha256: string };
export type IssueMeta = {
  readonly sessions: readonly SessionRef[];
  readonly scene: SceneBundle | null;
  readonly intent: string | null;
};

export type PreambleField = { readonly n: number; readonly value: string };

export function preambleField(doc: Doc, name: string): PreambleField | null {
  for (const l of doc.preamble) {
    const m = /^([^\s：:]+)\s*[：:]\s*(.*)$/.exec(l.text.trim());
    if (m !== null && m[1] === name) return { n: l.n, value: (m[2] as string).trim() };
  }
  return null;
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUNDLE_URL = /^https:\/\/\S+\/([0-9a-f]{64})\.tar\.gz$/;

export function parseSessions(field: PreambleField, d: Diagnostic[]): SessionRef[] {
  const out: SessionRef[] = [];
  const harnessHint = HARNESSES.join("|");
  for (const item of field.value.split(/[,，、]/).map((x) => x.trim()).filter((x) => x !== "")) {
    const m = /^(\S+)\s+(\S+)$/.exec(item);
    if (m === null || !isHarness(m[1] as string) || !SESSION_ID.test(m[2] as string)) {
      d.push(err(at(field.n), `Session「${item}」格式无效，应写成「<${harnessHint}> <会话 id>」`));
      continue;
    }
    const harness = m[1] as Harness;
    const id = m[2] as string;
    if (!out.some((s) => s.harness === harness && s.id === id)) out.push({ harness, id });
  }
  if (out.length === 0 && !d.some((x) => x.where === at(field.n))) d.push(err(at(field.n), `Session 至少写一个「<${harnessHint}> <会话 id>」`));
  return out;
}

export function parseBundle(field: PreambleField, d: Diagnostic[]): SceneBundle | null {
  const m = BUNDLE_URL.exec(field.value);
  if (m === null) {
    d.push(err(at(field.n), `现场包「${field.value}」不是 ghc scene publish 输出的链接（https://…/<sha256>.tar.gz）`));
    return null;
  }
  return { url: field.value, sha256: m[1] as string };
}

export function sectionText(doc: Doc, title: string): string | null {
  const sec = findSection(doc, title);
  if (sec === undefined) return null;
  const text = sec.lines.map((l) => l.text).join("\n").trim();
  return text === "" ? null : text;
}

export function parseMeta(text: string): Parsed<IssueMeta> {
  const d: Diagnostic[] = [];
  const value = checkMeta(parseDoc(text), d);
  return { value, diagnostics: d };
}

export type IssueKind = IssueBody["kind"];
export type Parsed<T> = { readonly value: T | null; readonly diagnostics: readonly Diagnostic[] };

const at = (line: number): string => `body:${line}`;

const KIND_MARKERS: Record<string, IssueKind> = { 无代码变更: "no-code", 总体验收: "integration" };
const BUG_TYPE = "bug";

const DEPENDENCY_SECTION = "依赖关系";
const DEPLOY_SECTION = "部署";
const ACCEPTANCE_SECTION = "服务验收";
const MODEL_SECTION = "模型";

function roleLayout(role: Role): { readonly sections: readonly string[]; readonly requiredSections: readonly string[] } {
  switch (role) {
    case "owner": {
      const required = ["必须先读", "现场", "目标", "上下文", "责任", "预期结果", "范围边界", "影响范围", "测试形态", DEPENDENCY_SECTION];
      return { sections: required, requiredSections: required };
    }
    case "跟随": {
      const required = ["必须先读", "现场", "目标", "上下文", "预期结果", "范围边界", "影响范围", "测试形态", DEPENDENCY_SECTION];
      return { sections: required, requiredSections: required };
    }
    case "迁移": {
      const required = ["必须先读", "现场", "目标", "上下文", "预期结果", "范围边界", "影响范围", "测试形态"];
      return { sections: [...required, DEPENDENCY_SECTION], requiredSections: required };
    }
    case "发现": {
      const required = ["必须先读", "现场", "目标", "上下文", "原因", "预期结果", "范围边界", "影响范围", "测试形态"];
      return { sections: [...required, DEPENDENCY_SECTION], requiredSections: required };
    }
  }
}

export function shapeSections(shape: Shape): readonly string[] {
  switch (shape) {
    case "根因扩散":
      return ["原始意图", "现场", "原因", "契约", "范围", "依赖图", "不在范围内"];
    case "外部变更":
      return ["原始意图", "现场", "原因", "范围", "不在范围内"];
    case "新能力":
      return ["原始意图", "现场", "系统定位", "契约", "范围", "依赖图", "不在范围内"];
    case "发现成组":
      return ["原始意图", "现场", "守则", "范围", "不在范围内"];
    case "追溯":
      return ["原始意图", "范围", "时间线"];
  }
}

const STANDALONE_SECTIONS = ["原始意图", "现场", "目标", "上下文", "原因", "预期结果", "范围边界", "影响范围", "测试形态"] as const;
const CHILD_COMMON = ["必须先读", "现场", "目标", "上下文", "预期结果", "范围边界", "影响范围", "测试形态"] as const;
const NO_CODE_CHILD_SECTIONS = ["必须先读", "现场", "目标", "范围", "预期结果", "范围边界"] as const;
const NO_CODE_STANDALONE_SECTIONS = ["原始意图", "现场", "目标", "范围", "预期结果", "范围边界"] as const;
const INTEGRATION_SECTIONS = ["目标", "组合对象", "影响范围", "预期结果", DEPENDENCY_SECTION] as const;

type BaseLayout = {
  readonly sections: readonly string[];
  readonly requiredSections: readonly string[];
  readonly fields: readonly string[];
  readonly requiredFields: readonly string[];
};

export type Layout = BaseLayout & { readonly draftSections: readonly string[] };

const beforeDeps = (sections: readonly string[], extra: readonly string[]): string[] => [
  ...sections.filter((s) => s !== DEPENDENCY_SECTION),
  ...extra,
  ...sections.filter((s) => s === DEPENDENCY_SECTION),
];

const beforeOutcomes = (sections: readonly string[], extra: readonly string[]): string[] => {
  const idx = sections.indexOf("预期结果");
  return idx < 0 ? [...sections, ...extra] : [...sections.slice(0, idx), ...extra, ...sections.slice(idx)];
};

export function layoutOf(kind: IssueKind, hasParent: boolean, role: Role | null, scene: Scene | null, bug = false): Layout {
  const base = baseLayout(kind, hasParent, role, scene, bug);
  switch (kind) {
    case "standard": {
      const modelExtra = scene === "时序与并发" ? [MODEL_SECTION] : [];
      const sectionsWithModel = modelExtra.length === 0 ? base.sections : beforeOutcomes(base.sections, modelExtra);
      const requiredWithModel = modelExtra.length === 0 ? base.requiredSections : beforeOutcomes(base.requiredSections, modelExtra);
      const infraExtra = scene !== "基础设施" ? [] : hasParent ? [DEPLOY_SECTION] : [DEPLOY_SECTION, ACCEPTANCE_SECTION];
      return {
        ...base,
        sections: beforeDeps(sectionsWithModel, infraExtra),
        requiredSections: requiredWithModel,
        draftSections: infraExtra,
      };
    }
    case "integration":
      return { ...base, sections: beforeDeps(base.sections, [ACCEPTANCE_SECTION]), draftSections: [] };
    case "no-code":
      return { ...base, draftSections: [] };
  }
}

function baseLayout(kind: IssueKind, hasParent: boolean, role: Role | null, scene: Scene | null, bug = false): BaseLayout {
  const requireSceneBundle = scene === "时序与并发";
  switch (kind) {
    case "standard":
      if (!hasParent) {
        if (bug) {
          return {
            sections: [...STANDALONE_SECTIONS],
            requiredSections: STANDALONE_SECTIONS,
            fields: ["类型", "场景", "Session", "现场包"],
            requiredFields: requireSceneBundle ? ["类型", "场景", "Session", "现场包"] : ["类型", "场景", "Session"],
          };
        }
        return {
          sections: [...STANDALONE_SECTIONS, DEPENDENCY_SECTION],
          requiredSections: STANDALONE_SECTIONS,
          fields: ["场景", "Session", "现场包"],
          requiredFields: requireSceneBundle ? ["场景", "Session", "现场包"] : ["场景", "Session"],
        };
      }
      if (role === null) {
        return {
          sections: [...CHILD_COMMON, DEPENDENCY_SECTION],
          requiredSections: CHILD_COMMON,
          fields: requireSceneBundle ? ["角色", "场景", "Session", "现场包"] : ["角色", "场景", "Session"],
          requiredFields: ["角色", "场景", "Session"],
        };
      }
      return {
        ...roleLayout(role),
        fields: requireSceneBundle ? ["角色", "场景", "Session", "现场包"] : ["角色", "场景", "Session"],
        requiredFields: ["角色", "场景", "Session"],
      };
    case "no-code":
      return hasParent
        ? {
            sections: [...NO_CODE_CHILD_SECTIONS, DEPENDENCY_SECTION],
            requiredSections: NO_CODE_CHILD_SECTIONS,
            fields: ["类型", "Session"],
            requiredFields: ["类型", "Session"],
          }
        : {
            sections: [...NO_CODE_STANDALONE_SECTIONS, DEPENDENCY_SECTION],
            requiredSections: NO_CODE_STANDALONE_SECTIONS,
            fields: ["类型", "Session", "现场包"],
            requiredFields: ["类型", "Session"],
          };
    case "integration":
      return {
        sections: INTEGRATION_SECTIONS,
        requiredSections: INTEGRATION_SECTIONS,
        fields: ["类型", "Session"],
        requiredFields: ["类型", "Session"],
      };
  }
}

const FIELD_LINE = /^([^\s：:]+)\s*[：:]\s*(.*)$/;

function checkPreamble(doc: Doc, fields: readonly string[], required: readonly string[], d: Diagnostic[]): void {
  const seen = new Set<string>();
  for (const l of nonEmpty(doc.preamble)) {
    const t = l.text.trim();
    if (/^#\s/.test(t)) continue;
    const m = FIELD_LINE.exec(t);
    const key = m?.[1];
    if (key === undefined || !fields.includes(key)) {
      d.push(err(at(l.n), `头部只能写 ${fields.map((f) => `「${f}：」`).join("")} 这几行${key === undefined ? "" : `，不写「${key}：」`}`));
      continue;
    }
    if (seen.has(key)) d.push(err(at(l.n), `「${key}：」重复`));
    seen.add(key);
  }
  for (const f of required) if (!seen.has(f)) d.push(err("body", `头部缺少「${f}：」行`));
}

function checkSections(doc: Doc, expected: readonly string[], required: readonly string[], d: Diagnostic[]): void {
  const present: string[] = [];
  for (const s of doc.sections) {
    if (!expected.includes(s.title)) {
      d.push(err(at(s.line), `「## ${s.title}」不在这份模板里：这份模板的段落是 ${expected.join("、")}`));
      continue;
    }
    if (present.includes(s.title)) d.push(err(at(s.line), `「## ${s.title}」重复`));
    else present.push(s.title);
    if (nonEmpty(s.lines).length === 0) d.push(err(at(s.line), `「## ${s.title}」是空的`));
  }
  for (const title of required) if (!present.includes(title)) d.push(err("body", `缺少「## ${title}」段`));
  const order = expected.filter((t) => present.includes(t));
  if (order.join("|") !== present.join("|")) d.push(err("body", `段落顺序应为 ${order.join(" → ")}`));
}

function missingDraftSection(title: string, draft: boolean): Diagnostic {
  return draft
    ? err("body", `缺少「## ${title}」段`)
    : warn("body", `缺少「## ${title}」段：发布时的模板没有这一段，不要求补写，证据按其余段落检查`);
}

function enumField<T extends string>(doc: Doc, name: string, values: readonly T[], d: Diagnostic[]): T | null {
  const f = preambleField(doc, name);
  if (f === null) return null;
  const value = values.find((v) => v === f.value) ?? null;
  if (value === null) d.push(err(at(f.n), `未知的${name}「${f.value}」，可选：${values.join("、")}`));
  return value;
}

export function roleOf(text: string): Role | null {
  const f = preambleField(parseDoc(text), "角色");
  return f !== null && isRole(f.value) ? f.value : null;
}

export function sceneOf(text: string): Scene | null {
  const f = preambleField(parseDoc(text), "场景");
  return f !== null && (SCENES as readonly string[]).includes(f.value) ? (f.value as Scene) : null;
}

export function shapeOf(text: string): Shape | null {
  const f = preambleField(parseDoc(text), "树形");
  return f !== null && (SHAPES as readonly string[]).includes(f.value) ? (f.value as Shape) : null;
}

export function isRootText(text: string): boolean {
  return preambleField(parseDoc(text), "树形") !== null;
}

export function isBugText(text: string): boolean {
  const field = preambleField(parseDoc(text), "类型");
  return field !== null && field.value === BUG_TYPE;
}

const VERBATIM = (t: string): boolean => /^\s*(```|~~~)/.test(t) || /^\s*>/.test(t) || /!\[[^\]]*\]\(|<img\s/.test(t) || /`[^`]+`/.test(t);
const IMAGE = (t: string): boolean => /!\[[^\]]*\]\(|<img\s/.test(t);

function checkObservations(sec: Section, requireImage: boolean, d: Diagnostic[]): void {
  type Block = { n: number; id: number | null; lines: Line[] };
  const blocks: Block[] = [];
  for (const l of sec.lines) {
    const h = /^###\s+(.+?)\s*$/.exec(l.text);
    if (h !== null) {
      const m = /^观察\s*(\d+)$/.exec(h[1] as string);
      if (m === null) d.push(err(at(l.n), `现场的小节只能是「### 观察 N」，不是「### ${h[1]}」`));
      blocks.push({ n: l.n, id: m === null ? null : Number(m[1]), lines: [] });
      continue;
    }
    blocks.at(-1)?.lines.push(l);
  }
  const observations = blocks.filter((b) => b.id !== null);
  if (observations.length === 0) {
    d.push(err(at(sec.line), "现场至少要有一条「### 观察 N」：写入口、看到、本该，并带原样记录"));
    return;
  }
  const ids = new Set<number>();
  for (const b of observations) {
    const label = `观察 ${b.id}`;
    if (ids.has(b.id as number)) d.push(err(at(b.n), `${label} 编号重复`));
    ids.add(b.id as number);
    for (const key of ["入口", "看到", "本该"]) {
      const i = b.lines.findIndex((x) => new RegExp(`^[-*]\\s+${key}\\s*[：:]`).test(x.text));
      const inline = i >= 0 && new RegExp(`^[-*]\\s+${key}\\s*[：:]\\s*\\S`).test((b.lines[i] as Line).text);
      const continued = i >= 0 && /^\s+\S/.test(b.lines.slice(i + 1).find((x) => x.text.trim() !== "")?.text ?? "");
      if (!inline && !continued) d.push(err(at(b.n), `${label} 缺少「- ${key}：…」`));
    }
    const texts = b.lines.map((x) => x.text);
    if (!texts.some(VERBATIM)) d.push(err(at(b.n), `${label} 没有原样记录：引用当时的原文（引用块、代码块或行内代码）或贴图`));
    if (requireImage && !texts.some(IMAGE)) d.push(err(at(b.n), `${label} 没有图：界面场景的每条观察都要贴图`));
  }
}

function checkContext(sec: Section, d: Diagnostic[]): void {
  let repo = false;
  let anchors = false;
  for (const b of bullets(sec.lines)) {
    const rm = /^\*\*Repo\*\*\s*[：:]\s*`?([^`\s（(]+)/.exec(b.text);
    if (rm !== null) {
      repo = true;
      if (parseRepo(rm[1] as string) === null) d.push(err(at(b.n), `上下文 **Repo**「${rm[1]}」格式无效，应写成 owner/repo`));
      continue;
    }
    if (/^\*\*Anchors\*\*\s*[：:]\s*\S/.test(b.text)) {
      anchors = true;
      continue;
    }
    d.push(err(at(b.n), "上下文只写「- **Repo**: owner/repo」和「- **Anchors**: …」两行"));
  }
  if (!repo) d.push(err(at(sec.line), "上下文缺少「- **Repo**: owner/repo」"));
  if (!anchors) d.push(err(at(sec.line), "上下文缺少「- **Anchors**: …」"));
}

function checkKeyed(sec: Section, keys: readonly string[], d: Diagnostic[]): void {
  const items = bullets(sec.lines);
  for (const key of keys) {
    if (!items.some((b) => new RegExp(`^\\*\\*${key}\\*\\*\\s*[：:]\\s*\\S`).test(b.text))) d.push(err(at(sec.line), `${sec.title}缺少「- **${key}**: …」`));
  }
  const known = new RegExp(`^\\*\\*(${keys.join("|")})\\*\\*`);
  for (const b of items) {
    if (!known.test(b.text)) d.push(err(at(b.n), `${sec.title}只写${keys.map((k) => `「- **${k}**: …」`).join("和")}${keys.length === 2 ? "两" : ` ${keys.length} `}行`));
  }
}

type KeyedBlock = { readonly key: string | null; readonly n: number; readonly inline: string; readonly tail: readonly Line[] };

function keyedBlocks(lines: readonly Line[]): KeyedBlock[] {
  const out: { key: string | null; n: number; inline: string; tail: Line[] }[] = [];
  let fence: string | null = null;
  for (const l of lines) {
    const fm = /^\s*(```|~~~)/.exec(l.text);
    if (fm !== null) {
      const marker = fm[1] as string;
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      out.at(-1)?.tail.push(l);
      continue;
    }
    if (fence !== null) {
      out.at(-1)?.tail.push(l);
      continue;
    }
    const bm = /^[-*]\s+(.*)$/.exec(l.text);
    if (bm !== null) {
      const body = (bm[1] as string).trim();
      const km = /^\*\*([^*]+)\*\*\s*[：:]\s*(.*)$/.exec(body);
      if (km !== null) out.push({ key: (km[1] as string).trim(), n: l.n, inline: (km[2] as string).trim(), tail: [] });
      else out.push({ key: null, n: l.n, inline: body, tail: [] });
      continue;
    }
    out.at(-1)?.tail.push(l);
  }
  return out;
}

const isPlaceholderText = (text: string): boolean => /^<[\s\S]*>$/.test(text.trim());

function extractQntPaths(text: string): string[] {
  const cleaned = text.replace(/<[^>\n]*>/g, " ");
  const out: string[] = [];
  for (const m of cleaned.matchAll(/([A-Za-z0-9_./@-]+\.qnt)(?![A-Za-z0-9_.-])/g)) {
    const p = m[1] as string;
    if (p.startsWith("/") || p.split("/").includes("..")) continue;
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

const MODEL_KEYS = ["文件", "验证", "映射"] as const;

function parseQuintModel(sec: Section, d: Diagnostic[]): QuintModelSpec | null {
  const blocks = keyedBlocks(sec.lines);
  const byKey = new Map<string, KeyedBlock>();
  for (const b of blocks) {
    if (b.key === null || !(MODEL_KEYS as readonly string[]).includes(b.key)) {
      d.push(err(at(b.n), `模型只写${MODEL_KEYS.map((k) => `「- **${k}**: …」`).join("和")} 3 行`));
      continue;
    }
    if (byKey.has(b.key)) {
      d.push(err(at(b.n), `模型「- **${b.key}**: …」重复`));
      continue;
    }
    const hasContent = b.inline !== "" || b.tail.some((l) => l.text.trim() !== "");
    if (!hasContent) {
      d.push(err(at(b.n), `模型缺少「- **${b.key}**: …」`));
      continue;
    }
    byKey.set(b.key, b);
  }
  for (const key of MODEL_KEYS) {
    if (!byKey.has(key) && !blocks.some((b) => b.key === key)) {
      d.push(err(at(sec.line), `模型缺少「- **${key}**: …」`));
    }
  }
  const fileBlock = byKey.get("文件");
  const verifyBlock = byKey.get("验证");
  const mapBlock = byKey.get("映射");
  const blockText = (b: KeyedBlock): string => [b.inline, ...b.tail.map((l) => l.text)].join("\n").trim();

  let files: string[] = [];
  if (fileBlock !== undefined) {
    files = extractQntPaths(blockText(fileBlock));
    if (files.length === 0) {
      d.push(err(at(fileBlock.n), "模型 **文件** 必须写明现场包内的 .qnt 模型路径（如 model.qnt）"));
    }
  }
  let verification = "";
  if (verifyBlock !== undefined) {
    verification = blockText(verifyBlock);
    const lines = [verifyBlock.inline, ...verifyBlock.tail.map((l) => l.text)];
    if (isPlaceholderText(verification) || !/\bquint\b/i.test(verification) || !lines.some(VERBATIM)) {
      d.push(
        err(
          at(verifyBlock.n),
          "模型 **验证** 必须附上立项前实际运行的 quint 穷举验证命令、可达状态数（<= 1,000,000）与原样输出（代码块、引用块或行内代码）",
        ),
      );
    }
  }
  let mapping = "";
  if (mapBlock !== undefined) {
    mapping = blockText(mapBlock);
    if (mapping === "" || isPlaceholderText(mapping)) {
      d.push(err(at(mapBlock.n), "模型 **映射** 必须写清模型状态变量、动作前置守卫与原子转移边界到目标责任单元的对应关系"));
    }
  }
  if (files.length === 0 || verification === "" || mapping === "") return null;
  return { files, verification, mapping };
}

function checkMeta(doc: Doc, d: Diagnostic[]): IssueMeta {
  const sessionField = preambleField(doc, "Session");
  const bundleField = preambleField(doc, "现场包");
  return {
    sessions: sessionField === null ? [] : parseSessions(sessionField, d),
    scene: bundleField === null ? null : parseBundle(bundleField, d),
    intent: sectionText(doc, "原始意图"),
  };
}

export function issueKindOf(doc: Doc): { kind: IssueKind; diagnostics: Diagnostic[] } {
  const typeLine = doc.preamble.find((l) => /^类型\s*[：:]/.test(l.text.trim()));
  if (typeLine === undefined) return { kind: "standard", diagnostics: [] };
  const value = typeLine.text.trim().replace(/^类型\s*[：:]\s*/, "");
  if (value === BUG_TYPE) return { kind: "standard", diagnostics: [] };
  const kind = KIND_MARKERS[value];
  if (kind === undefined) {
    return {
      kind: "standard",
      diagnostics: [err(at(typeLine.n), `未知的 issue 类型「${value}」，可选：${Object.keys(KIND_MARKERS).join("、")}`)],
    };
  }
  return { kind, diagnostics: [] };
}

function digestOf(parts: readonly string[]): string {
  return new Bun.CryptoHasher("sha256").update(parts.map((p) => p.replace(/\s+/g, " ").trim()).join("\n")).digest("hex").slice(0, 12);
}

export const owedDigest = (owed: { readonly outcomes: readonly Outcome[]; readonly acceptances: readonly Outcome[] }): string =>
  digestOf([...owed.outcomes.map((o) => `${o.id} ${o.digest}`), ...owed.acceptances.map((a) => `验收 ${a.id} ${a.digest}`)]);

const ACCEPTANCE_RE = /^验收\s*(\d+)\s*[：:]\s*([^：:]+?)\s*[：:]\s*(.+)$/;
const NO_ACCEPTANCE_RE = /^(?:[-*]\s+)?无\s*[：:]\s*(.*)$/;
const ACCEPTANCE_FORM = "「- 验收 N：<服务>：<谁从哪个入口做什么、看到什么>」";

function parseAcceptances(sec: Section, d: Diagnostic[]): Acceptance[] | null {
  const lines = nonEmpty(sec.lines);
  const first = lines[0];
  if (first === undefined) return null;
  const none = NO_ACCEPTANCE_RE.exec(first.text);
  if (none !== null) {
    if ((none[1] as string).trim() === "") d.push(err(at(first.n), "服务验收写「无：<理由>」时要写明为什么没有受影响的服务"));
    else if (lines.length > 1) d.push(err(at((lines[1] as Line).n), "服务验收写了「无：<理由>」就不再写其他内容"));
    else return [];
    return null;
  }
  const out: Acceptance[] = [];
  let ok = true;
  const tops = bullets(sec.lines);
  for (const [i, b] of tops.entries()) {
    const next = tops[i + 1]?.n ?? Number.POSITIVE_INFINITY;
    const rest = sec.lines.filter((l) => l.n > b.n && l.n < next && l.text.trim() !== "").map((l) => l.text);
    const m = ACCEPTANCE_RE.exec(b.text);
    if (m === null) {
      d.push(err(at(b.n), `服务验收的条目必须写成${ACCEPTANCE_FORM}`));
      ok = false;
      continue;
    }
    const id = Number(m[1]);
    if (out.some((a) => a.id === id)) {
      d.push(err(at(b.n), `验收 ${id} 编号重复`));
      ok = false;
    }
    const service = m[2] as string;
    const text = (m[3] as string).trim();
    out.push({ id, service, text, line: b.n, digest: digestOf([service, text, ...rest]) });
  }
  if (tops.length === 0) {
    d.push(err(at(sec.line), `服务验收每个受影响的服务写一条${ACCEPTANCE_FORM}，没有受影响的服务时只写「无：<理由>」`));
    ok = false;
  }
  return ok ? out : null;
}

const OUTCOME_RE = /^结果\s*(\d+)\s*(?:\[([^\]]*)\])?\s*(?:[；;]\s*经由\s+([^：:]+?))?\s*[：:]\s*(.+)$/;

type RawOutcome = Outcome & { readonly kindText: string | null; readonly viaText: string | null };

function parseOutcomes(sec: Section, d: Diagnostic[]): RawOutcome[] {
  const out: RawOutcome[] = [];
  const tops = bullets(sec.lines);
  for (const [i, b] of tops.entries()) {
    const next = tops[i + 1]?.n ?? Number.POSITIVE_INFINITY;
    // Sub-bullets and wrapped lines belong to the result: its wording includes them.
    const rest = sec.lines.filter((l) => l.n > b.n && l.n < next && l.text.trim() !== "").map((l) => l.text);
    const m = OUTCOME_RE.exec(b.text);
    if (m === null) {
      d.push(err(at(b.n), "预期结果的条目必须写成「- 结果 N [改|新|删|保持]：…」"));
      continue;
    }
    const id = Number(m[1]);
    if (out.some((o) => o.id === id)) d.push(err(at(b.n), `结果 ${id} 编号重复`));
    const kindText = m[2]?.trim() ?? null;
    const viaText = m[3]?.trim() ?? null;
    const text = (m[4] as string).trim();
    out.push({ id, text, line: b.n, digest: digestOf([kindText ?? "", viaText ?? "", text, ...rest]), kindText, viaText });
  }
  if (out.length === 0) {
    const hasContent = nonEmpty(sec.lines).length > 0;
    d.push(
      err(
        at(sec.line),
        hasContent
          ? "预期结果没有可解析的无序列表项（需写成「- 结果 N [改|新|删|保持]：…」）"
          : "预期结果至少要有一条「- 结果 N [改|新|删|保持]：…」",
      ),
    );
  }
  return out;
}

/** Results of an issue that owes evidence; null when any of them lacks a usable kind, since evidence cannot be planned for it. */
function typed(raw: readonly RawOutcome[], repo: Repo, kind: "standard" | "integration", d: Diagnostic[]): TypedOutcome[] | null {
  const out: TypedOutcome[] = [];
  let ok = true;
  for (const o of raw) {
    if (o.kindText === null || !isKind(o.kindText)) {
      d.push(err(at(o.line), `结果 ${o.id} 要标类型：[改]、[新]、[删] 或 [保持]${o.kindText === null ? "" : `（现在是 [${o.kindText}]）`}`));
      ok = false;
      continue;
    }
    const via = o.viaText === null ? [] : scanRefs(o.viaText, repo);
    if (o.viaText !== null && via.length === 0) d.push(err(at(o.line), `结果 ${o.id} 的「经由」没有可解析的 issue 引用`));
    if (kind === "standard" && o.viaText !== null) d.push(err(at(o.line), `结果 ${o.id}：只有总体验收 issue 的结果写「经由」`));
    if (kind === "integration" && via.length === 0 && o.viaText === null) {
      d.push(err(at(o.line), `结果 ${o.id} 缺少「经由」：总体验收的每条结果写明经过哪些 child`));
    }
    out.push({ id: o.id, text: o.text, line: o.line, digest: o.digest, kind: o.kindText, via });
  }
  return ok ? out : null;
}

function parseScope(sec: Section, d: Diagnostic[]): Scope {
  const faces: Face[] = [];
  let packReason: string | null = null;
  for (const l of nonEmpty(sec.lines)) {
    const t = l.text.trim();
    const reason = /^打包理由\s*[：:]\s*(.*)$/.exec(t);
    if (reason !== null) {
      packReason = (reason[1] as string).trim() || null;
      if (packReason === null) d.push(err(at(l.n), "打包理由不能为空"));
      continue;
    }
    const b = /^[-*]\s+(.+)$/.exec(t);
    if (b === null) {
      d.push(err(at(l.n), "影响范围只能是「- <面>」条目和一行「打包理由：…」"));
      continue;
    }
    const face = (b[1] as string).trim();
    if (!isFace(face)) {
      d.push(err(at(l.n), `未知的面「${face}」，可选：gui、cli、service、library、data、iac、agent-config`));
      continue;
    }
    if (faces.includes(face)) d.push(err(at(l.n), `面 ${face} 重复`));
    else faces.push(face);
  }
  if (faces.length === 0) d.push(err(at(sec.line), "影响范围至少声明一个面"));
  const families = [...new Set(faces.map(familyOf))];
  if (families.length > 1) {
    const span = families.join("/");
    if (packReason === null) {
      d.push(err(at(sec.line), `打包 issue：跨 ${span}，必须写「打包理由：…」；跨 repo 的组合必须拆分`));
    } else {
      d.push(warn(at(sec.line), `打包 issue：跨 ${span}，不推荐，应拆分`));
    }
  }
  return { faces, packReason };
}

function parseForm(sec: Section, d: Diagnostic[]): Form | null {
  const values = nonEmpty(sec.lines).map((l) => ({ n: l.n, v: l.text.trim().replace(/^[-*]\s+/, "") }));
  if (values.length !== 1) {
    d.push(err(at(sec.line), "测试形态只写一个值：e2e、集成 或 最薄入口"));
    return null;
  }
  const only = values[0] as { n: number; v: string };
  if (!isForm(only.v)) {
    d.push(err(at(only.n), `未知的测试形态「${only.v}」，可选：e2e、集成、最薄入口`));
    return null;
  }
  return only.v;
}

function parseDeps(sec: Section | undefined, repo: Repo, d?: Diagnostic[]): Deps {
  if (sec === undefined) return { dependsOn: [] };
  const dependsOn: Ref[] = [];
  for (const b of bullets(sec.lines)) {
    const dm = /^Depends on\s*[：:]\s*(.*)$/i.exec(b.text);
    if (dm !== null) {
      const raw = (dm[1] as string).trim();
      const refs = scanRefs(raw, repo);
      if (refs.length === 0 && !/^(无|none)$/i.test(raw)) {
        d?.push(err(at(b.n), `Depends on「${raw}」没有可解析的 issue 引用`));
      }
      dependsOn.push(...refs);
    } else if (/^Blocks\s*[：:]/i.test(b.text)) {
      d?.push(err(at(b.n), "不写 Blocks：依赖只由下游 issue 的 Depends on 表达，发布时不回填上游"));
    } else {
      d?.push(err(at(b.n), `依赖关系条目「${b.text}」无法识别，只写「- Depends on: …」`));
    }
  }
  return { dependsOn };
}

function parseContractRefs(lines: readonly Line[], repo: Repo): ContractRef[] {
  const out: ContractRef[] = [];
  for (const l of lines) {
    for (const m of l.text.matchAll(/((?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?#\d+)\s*决策\s*(\d+)\s*§\s*(\d+)/g)) {
      const issue = parseRef(m[1] as string, repo);
      if (issue !== null) out.push({ issue, commentId: Number(m[2]), clause: Number(m[3]), line: l.n });
    }
  }
  return out;
}

function parsePaths(sec: Section, d: Diagnostic[]): { path: string; line: number }[] {
  const out: { path: string; line: number }[] = [];
  for (const b of bullets(sec.lines)) {
    const p = b.text.replace(/^`|`$/g, "").trim();
    if (/[*?[\]{}]/.test(p)) d.push(err(at(b.n), `范围「${p}」含通配符；无代码变更 issue 只列确切路径`));
    else if (p.startsWith("/") || p.includes("..") || p === "") d.push(err(at(b.n), `范围「${p}」不是 repo 内的相对路径`));
    else out.push({ path: p, line: b.n });
  }
  if (out.length === 0) d.push(err(at(sec.line), "范围至少列出一个文件路径"));
  return out;
}

export type IssueContext = { readonly repo: Repo; readonly hasParent: boolean; readonly draft?: boolean };

export function parseIssue(text: string, ctx: IssueContext): Parsed<IssueBody> {
  const doc = parseDoc(text);
  const k = issueKindOf(doc);
  const d: Diagnostic[] = [...k.diagnostics];
  const bug = isBugText(text);
  const asChild = ctx.hasParent && !bug;
  if (preambleField(doc, "树形") !== null) d.push(err("body", "写了「树形：」的是树根，按树根模板检查"));
  if (bug && ctx.hasParent) d.push(err("body", "bug issue 只能是独立顶层 issue：不能挂为 sub-issue"));
  if (bug && preambleField(doc, "树形") !== null) {
    d.push(err("body", "bug issue 只能是独立顶层 issue：不能与树根头部（树形：）同时使用"));
  }
  const role = k.kind === "standard" && asChild ? enumField(doc, "角色", ROLES, d) : null;
  const draft = ctx.draft === true;
  const scene = k.kind === "standard" ? enumField(doc, "场景", SCENES, d) : null;
  const layout = layoutOf(k.kind, asChild, role, scene, bug);
  checkPreamble(doc, layout.fields, layout.requiredFields, d);
  const depSec = findSection(doc, DEPENDENCY_SECTION);
  if (bug && depSec !== undefined) {
    d.push(err(at(depSec.line), "bug issue 必须独立解决，不能依赖其他 issue：删除「## 依赖关系」段"));
  }
  const sectionsDoc = bug && depSec !== undefined ? { ...doc, sections: doc.sections.filter((s) => s.title !== DEPENDENCY_SECTION) } : doc;
  checkSections(sectionsDoc, layout.sections, layout.requiredSections, d);
  for (const title of layout.draftSections) if (findSection(doc, title) === undefined) d.push(missingDraftSection(title, draft));
  checkMeta(doc, d);
  if (k.kind === "integration" && !ctx.hasParent) d.push(err("body", "总体验收 issue 只在树里：挂到树根下"));
  const sceneSec = findSection(doc, "现场");
  if (sceneSec !== undefined) checkObservations(sceneSec, scene === "界面", d);
  const ctxSec = findSection(doc, "上下文");
  if (ctxSec !== undefined) checkContext(ctxSec, d);
  const boundSec = k.kind === "standard" ? findSection(doc, "范围边界") : undefined;
  if (boundSec !== undefined) checkKeyed(boundSec, ["不应残留", "不在范围"], d);
  const modelSec = layout.sections.includes(MODEL_SECTION) ? findSection(doc, MODEL_SECTION) : undefined;
  const quintModel = modelSec === undefined ? null : parseQuintModel(modelSec, d);
  const deploySec = layout.sections.includes(DEPLOY_SECTION) ? findSection(doc, DEPLOY_SECTION) : undefined;
  if (deploySec !== undefined) checkKeyed(deploySec, ["执行边界", "影响", "回滚"], d);
  const acceptSec = layout.sections.includes(ACCEPTANCE_SECTION) ? findSection(doc, ACCEPTANCE_SECTION) : undefined;
  const acceptances = acceptSec === undefined ? [] : parseAcceptances(acceptSec, d);
  const allLines = [...doc.preamble, ...doc.sections.flatMap((s) => [{ n: s.line, text: s.title }, ...s.lines])];
  const contractRefs = parseContractRefs(allLines, ctx.repo);
  const deps = bug ? { dependsOn: [] } : parseDeps(findSection(doc, "依赖关系"), ctx.repo, d);
  const outSec = findSection(doc, "预期结果");
  const raw = outSec === undefined ? [] : parseOutcomes(outSec, d);

  switch (k.kind) {
    case "no-code": {
      const pathsSec = findSection(doc, "范围");
      const paths = pathsSec === undefined ? [] : parsePaths(pathsSec, d);
      for (const o of raw) {
        if (o.kindText !== null || o.viaText !== null) d.push(err(at(o.line), `结果 ${o.id}：无代码变更 issue 的结果不标类型，也不写「经由」`));
      }
      const outcomes = raw.map((o) => ({ id: o.id, text: o.text, line: o.line, digest: o.digest }));
      return { value: { kind: "no-code", outcomes, paths, contractRefs, deps }, diagnostics: d };
    }
    case "standard": {
      const scopeSec = findSection(doc, "影响范围");
      const scope = scopeSec === undefined ? { faces: [], packReason: null } : parseScope(scopeSec, d);
      const formSec = findSection(doc, "测试形态");
      const form = formSec === undefined ? null : parseForm(formSec, d);
      const outcomes = typed(raw, ctx.repo, "standard", d);
      if (form !== null) {
        if (!asChild && form !== "e2e") d.push(err("测试形态", `不在 issue 树里的 issue 只能是 e2e（当前 ${form}）：没有总体验收接手`));
        if (asChild && form === "e2e") d.push(err("测试形态", "树内 child 不做 e2e：选 集成 或 最薄入口，功能 e2e 由总体验收 issue 在中转分支上做"));
        if (role !== null && role !== "owner" && form !== "集成") d.push(err("测试形态", `角色 ${role} 的测试形态是 集成（当前 ${form}）`));
        for (const f of scope.faces) {
          if (!formsFor(f).includes(form)) d.push(err("测试形态", `面 ${f} 不允许测试形态 ${form}，可选：${formsFor(f).join("、")}`));
        }
      }
      if (role === "跟随" && deps.dependsOn.length === 0) d.push(err("依赖关系", "跟随的 child 要 Depends on 它所跟随的 owner child"));
      if (form === null || outcomes === null || acceptances === null) return { value: null, diagnostics: d };
      return { value: { kind: "standard", scene, quintModel, outcomes, acceptances, scope, form, contractRefs, deps }, diagnostics: d };
    }
    case "integration": {
      const scopeSec = findSection(doc, "影响范围");
      const scope = scopeSec === undefined ? { faces: [], packReason: null } : parseScope(scopeSec, d);
      const compSec = findSection(doc, "组合对象");
      const composed = compSec === undefined ? [] : bullets(compSec.lines).flatMap((b) => scanRefs(b.text, ctx.repo).slice(0, 1));
      if (compSec !== undefined && composed.length === 0) d.push(err(at(compSec.line), "组合对象至少列出一个 issue 引用"));
      const outcomes = typed(raw, ctx.repo, "integration", d);
      if (scope.faces.includes("iac") && acceptSec === undefined) d.push(missingDraftSection(ACCEPTANCE_SECTION, draft));
      if (outcomes === null || acceptances === null) return { value: null, diagnostics: d };
      return { value: { kind: "integration", outcomes, acceptances, scope, composed, contractRefs, deps }, diagnostics: d };
    }
  }
}

/**
 * The repo that carries the issue's code, from `## 上下文` → `**Repo**`; the issue's own repo when the field is absent.
 * An issue may live in one repo while its PR goes to another (a coordination repo hosting issues for code repos).
 */
export function codeRepo(text: string, repo: Repo): Repo {
  const sec = findSection(parseDoc(text), "上下文");
  if (sec === undefined) return repo;
  for (const b of bullets(sec.lines)) {
    const m = /^\*\*Repo\*\*\s*[：:]\s*`?([^`\s（(]+)/.exec(b.text);
    const declared = m === null ? null : parseRepo(m[1] as string);
    if (declared !== null) return declared;
  }
  return repo;
}

export type RootBody = { readonly shape: Shape; readonly meta: IssueMeta; readonly deps: Deps };

export function parseRoot(text: string, repo: Repo): Parsed<RootBody> {
  const doc = parseDoc(text);
  const d: Diagnostic[] = [];
  if (isBugText(text)) d.push(err("body", "bug issue 只能是独立顶层 issue：不能与树根头部（树形：）同时使用"));
  checkPreamble(doc, ["树形", "Session", "现场包"], ["树形", "Session"], d);
  const shape = enumField(doc, "树形", SHAPES, d);
  const meta = checkMeta(doc, d);
  if (shape === null) return { value: null, diagnostics: d };
  const required = shapeSections(shape);
  const allowed = shape === "追溯" ? required : [...required, DEPENDENCY_SECTION];
  checkSections(doc, allowed, required, d);
  const sceneSec = findSection(doc, "现场");
  if (sceneSec !== undefined) checkObservations(sceneSec, false, d);
  const scopeSec = findSection(doc, "范围");
  if (shape !== "追溯" && scopeSec !== undefined) {
    for (const l of scopeSec.lines) {
      if (scanRefs(l.text, repo).length > 0) d.push(err(at(l.n), "树根的范围按责任单元列 child，不写 issue 编号：child 以 sub-issue 关系挂到树根，树根发布后不再回填"));
    }
  }
  const deps = shape === "追溯" ? { dependsOn: [] } : parseDeps(findSection(doc, DEPENDENCY_SECTION), repo, d);
  return { value: { shape, meta, deps }, diagnostics: d };
}
