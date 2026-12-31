// The evidence pack as a human-readable PR/issue comment, and its parser. One module owns both directions.

import { owedDigest } from "../issue.ts";
import { firstTable, parseDoc } from "../markdown.ts";
import { type Face, isFace, isKind, type Kind, templateOf } from "../model.ts";
import { isPatchId, type PatchId } from "../patch.ts";
import { parseRepo, type Repo, refKey, repoKey } from "../ref.ts";
import { isStep, type Step } from "../requirements.ts";
import { type AcceptanceStatus, type CheckResult, type Observation, type OutcomeStatus, type StepStatus, outcomeVerdict } from "./check.ts";
import type { Comment } from "../github.ts";
import { type EvidenceRecord, recordStep, recordSubject } from "./record.ts";

export const PACK_TITLE = "## 证据包";

export type PackStatus = "已记录" | "缺失" | "过期" | "无效";

export type PackRow =
  | {
      readonly shape: "steps";
      readonly result: number;
      readonly kind: Kind;
      readonly face: Face;
      readonly step: Step;
      readonly status: PackStatus;
      readonly command: string | null;
      readonly record: string;
    }
  | {
      readonly shape: "accept";
      readonly acceptance: number;
      readonly status: PackStatus;
      readonly command: string | null;
      readonly record: string;
    };

export type PackHead = {
  readonly repo: Repo;
  readonly head: string;
  readonly patchId: PatchId | null;
  readonly patchIdU0?: PatchId | null;
};

export type Pack = {
  readonly issue: string;
  readonly outcomesRev: string;
  readonly linked: number;
  readonly total: number;
  readonly unseenFaces: readonly Face[];
  readonly generatedAt: string;
  readonly heads: readonly PackHead[];
  readonly rows: readonly PackRow[];
  readonly records: readonly string[];
};

const STATUS_TEXT: Record<StepStatus["kind"], PackStatus> = { linked: "已记录", missing: "缺失", stale: "过期", invalid: "无效" };

function recordText(s: StepStatus): string {
  switch (s.kind) {
    case "missing":
      return "没有记录";
    case "stale":
    case "invalid":
      return `记录 ${s.record.id}：${s.reason}`;
    case "linked": {
      const r = s.record;
      const images = r.attachments.length > 0 ? `截图 ${r.attachments.length} 张` : "";
      if (r.capture.kind === "attach") return images;
      const secs = ((Date.parse(r.endedAt) - Date.parse(r.startedAt)) / 1000).toFixed(1);
      const c = r.capture.completion;
      const exit = c.kind === "exited" ? `exit ${c.code}` : c.kind;
      return [exit, `${secs}s`, images].filter((x) => x !== "").join(" · ");
    }
  }
}

const ROW_COMMAND_CHARS = 120;
const PACK_COMMAND_CHARS = 40000;

function commandOf(s: StepStatus): string | null {
  if (s.kind !== "linked" || s.record.capture.kind !== "run") return null;
  const line = s.record.capture.command.replace(/\s+/g, " ").trim();
  return line.length > ROW_COMMAND_CHARS ? `${line.slice(0, ROW_COMMAND_CHARS)}…` : line;
}

const observations = (x: OutcomeStatus): readonly Observation[] => [x, ...x.supplements];

export const linkedRecords = (check: CheckResult): EvidenceRecord[] =>
  [...check.outcomes.flatMap((x) => observations(x).flatMap((o) => o.proof.steps.map((s) => s.status))), ...check.acceptances.map((x) => x.status)].flatMap((s) =>
    s.kind === "linked" ? [s.record] : [],
  );

export const linkedRecordIds = (check: CheckResult): string[] => [...new Set(linkedRecords(check).map((r) => r.id))];

export const recordsDigest = (ids: readonly string[]): string =>
  new Bun.CryptoHasher("sha256").update([...new Set(ids)].sort().join("\n")).digest("hex").slice(0, 12);

export function toPack(check: CheckResult, generatedAt: string): Pack {
  const rows: PackRow[] = [];
  for (const x of check.outcomes) {
    for (const o of observations(x)) {
      for (const s of o.proof.steps) {
        const misordered = o.proof.orderProblem !== null && s.status.kind === "linked";
        rows.push({
          shape: "steps",
          result: x.outcome.id,
          kind: o.kind,
          face: o.face,
          step: s.rule.step,
          status: misordered ? "无效" : STATUS_TEXT[s.status.kind],
          command: commandOf(s.status),
          record: misordered ? `顺序错误：${o.proof.orderProblem}` : recordText(s.status),
        });
      }
    }
  }
  for (const x of check.acceptances) {
    rows.push({ shape: "accept", acceptance: x.acceptance.id, status: STATUS_TEXT[x.status.kind], command: commandOf(x.status), record: recordText(x.status) });
  }
  return {
    issue: refKey(check.issue.ref),
    outcomesRev: owedDigest({ outcomes: check.outcomes.map((x) => x.outcome), acceptances: check.acceptances.map((x) => x.acceptance) }),
    linked: check.outcomes.filter((x) => outcomeVerdict(x) === "linked").length,
    total: check.outcomes.length,
    unseenFaces: check.unseenFaces,
    generatedAt,
    heads: check.heads.length > 0 ? check.heads : uniqueHeads(linkedRecords(check)),
    rows,
    records: linkedRecordIds(check),
  };
}

function uniqueHeads(records: readonly EvidenceRecord[]): PackHead[] {
  const out: PackHead[] = [];
  for (const r of records) {
    for (const c of r.checkouts) {
      const repo = parseRepo(c.repo);
      if (repo !== null && !out.some((x) => repoKey(x.repo) === c.repo && x.head === c.head)) {
        out.push({ repo, head: c.head, patchId: c.patchId, ...(c.patchIdU0 != null ? { patchIdU0: c.patchIdU0 } : {}) });
      }
    }
  }
  return out;
}

const cellCode = (s: string): string => `\`${s.replace(/\|/g, "\\|").replace(/`/g, "ˋ").replace(/\n/g, " ")}\``;
const cellText = (s: string): string => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
const html = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function fence(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const f = "`".repeat(longest + 1);
  return `${f}text\n${text}\n${f}`;
}

type Tail = { readonly text: string; readonly total: number; readonly shown: number; readonly cut: boolean };
export type RecordDetail = { readonly record: EvidenceRecord; readonly stdout: Tail; readonly stderr: Tail };

function renderDetail(d: RecordDetail, commandChars: number): string {
  const r = d.record;
  const out: string[] = [];
  const what = `${recordSubject(r)} ${recordStep(r)}`;
  if (r.capture.kind === "run") {
    const c = r.capture.completion;
    const exit = c.kind === "exited" ? `exit ${c.code}` : c.kind === "timeout" ? `超时 ${c.seconds}s` : `信号 ${c.signal}`;
    const full = r.capture.command;
    const command = full.length > commandChars ? `${full.slice(0, commandChars)}…（命令共 ${full.length} 字符）` : full;
    out.push(`<details><summary>${what} · ${exit} · <code>${html(command)}</code></summary>`, "");
    const clean = r.checkouts.every((x) => x.cleanAfter) ? "工作区干净" : "运行后工作区有改动";
    out.push(`cwd \`${r.capture.cwd}\` · ${r.capture.shell} · ${r.startedAt} – ${r.endedAt} · ${clean} · 记录 \`${r.id}\``, "");
    for (const [name, t] of [["stdout", d.stdout], ["stderr", d.stderr]] as const) {
      if (t.total === 0) continue;
      const part = t.cut ? "末尾 1 行的末段" : `末尾 ${t.shown} 行`;
      const note = t.cut || t.shown < t.total ? `${part}，共 ${t.total} 行` : `共 ${t.total} 行`;
      out.push(`${name}（${note}）：`, "", fence(t.text), "");
    }
    out.push("</details>");
  } else {
    out.push(`<details><summary>${what} · 截图 ${r.attachments.length} 张</summary>`, "");
    out.push(`${r.startedAt} · 记录 \`${r.id}\``, "", "</details>");
  }
  return out.join("\n");
}

type Shown = Map<string, string>;

function renderStatus(step: string, st: StepStatus, subject: string, shown: Shown): string[] {
  if (st.kind !== "linked") {
    const idNote = st.kind === "missing" ? "" : `（记录 \`${st.record.id}\`）`;
    return [`- **${step}**${idNote}：${st.kind === "missing" ? "没有记录" : st.reason}`];
  }
  const r = st.record;
  const lead = `- **${step}**（\`${r.checkouts[0]?.head.slice(0, 7) ?? "?"}\`，记录 \`${r.id}\`）看点：`;
  const earlier = shown.get(r.id);
  if (earlier !== undefined) return [`${lead}同一条记录，内容与截图见${earlier}`];
  shown.set(r.id, subject);
  const out = [`${lead}${r.shows.replace(/\n/g, " ")}`];
  if (r.operated !== null) out.push(`  - 真实操作自证：${r.operated.replace(/\n/g, " ")}`);
  if (r.capture.kind === "run") for (const q of r.capture.quotes) out.push(...q.split("\n").map((line) => `  > ${line}`), "");
  return out;
}

function renderImages(statuses: readonly StepStatus[]): string[] {
  const images = statuses.flatMap((s) => (s.kind === "linked" ? s.record.attachments : []));
  return images.length === 0 ? [] : ["", ...images.map((a) => `<img width="480" src="${a.url}">`)];
}

function renderAcceptance(x: AcceptanceStatus, shown: Shown): string[] {
  const { id, service, text } = x.acceptance;
  return ["", `### 验收 ${id} · ${service}`, "", `> ${text.replace(/\n/g, " ")}`, "", ...renderStatus("accept", x.status, `验收 ${id}`, shown), ...renderImages([x.status])];
}

function renderObservation(o: Observation, subject: string, shown: Shown): string[] {
  const fresh = o.proof.steps.map((s) => s.status).filter((s) => s.kind === "linked" && !shown.has(s.record.id));
  const out = o.proof.steps.flatMap((s) => renderStatus(s.rule.step, s.status, subject, shown));
  if (o.proof.orderProblem !== null) out.push(`- **顺序错误**：${o.proof.orderProblem}`);
  out.push(...renderImages(fresh));
  return out;
}

function renderOutcome(x: OutcomeStatus, shown: Shown): string[] {
  const out: string[] = ["", `### 结果 ${x.outcome.id} · ${templateOf(x.kind)} · ${x.face}`, "", `> ${x.outcome.text.replace(/\n/g, " ")}`, ""];
  if (x.kind !== x.outcome.kind) out.push(`issue 给这条结果标的是 [${x.outcome.kind}]，证据按 [${x.kind}] 采集。`, "");
  const subject = `结果 ${x.outcome.id}`;
  out.push(...renderObservation(x, subject, shown));
  for (const o of x.supplements) out.push("", `#### ${subject} 在 ${o.face} 面的记录`, "", ...renderObservation(o, subject, shown));
  return out;
}

export function renderPack(pack: Pack, details: readonly RecordDetail[], check: CheckResult): string {
  const out: string[] = [PACK_TITLE, ""];
  const unseen = pack.unseenFaces.length === 0 ? "无" : pack.unseenFaces.join("、");
  out.push(`> 由 \`ghc\` 生成 · issue ${pack.issue} · 结果摘要 ${pack.outcomesRev} · ${pack.linked}/${pack.total} 条结果齐全 · 未观察的面 ${unseen} · 生成于 ${pack.generatedAt}`);
  const heads = pack.heads
    .map((h) => {
      const p = h.patchId === null ? "" : ` patch ${h.patchId}`;
      const u = h.patchIdU0 != null ? ` u0 ${h.patchIdU0}` : "";
      return `${repoKey(h.repo)}@${h.head}${p}${u}`;
    })
    .join(", ");
  out.push(`> 检出 ${heads || "无"}`, "");
  out.push("| 结果 | 类型 | 面 | 步骤 | 状态 | 命令 | 记录 |", "|---|---|---|---|---|---|---|");
  for (const r of pack.rows) {
    const subject = r.shape === "accept" ? `验收 ${r.acceptance} | — | — | accept` : `${r.result} | ${r.kind} | ${r.face} | ${r.step}`;
    out.push(`| ${subject} | ${r.status} | ${r.command !== null ? cellCode(r.command) : "—"} | ${cellText(r.record)} |`);
  }
  const shown: Shown = new Map();
  for (const x of check.outcomes) out.push(...renderOutcome(x, shown));
  for (const x of check.acceptances) out.push(...renderAcceptance(x, shown));
  const commandChars = Math.floor(PACK_COMMAND_CHARS / Math.max(1, details.length));
  if (details.length > 0) out.push("", ...details.map((d) => renderDetail(d, commandChars)).join("\n\n").split("\n"));
  return `${out.join("\n")}\n`;
}

const HEADER = /^> 由 `ghc` 生成 · issue (\S+) · 结果摘要 (\S+) · (\d+)\/(\d+) 条结果齐全 · 未观察的面 (\S+) · 生成于 (\S+)$/;
const LINKED_RECORD = /^- \*\*[^*]+\*\*（`[^`]*`，记录 `([^`]+)`）看点：/;
const STATUSES: readonly PackStatus[] = ["已记录", "缺失", "过期", "无效"];

const commandCell = (text: string): string | null => (text === "—" ? null : text.replace(/^`|`$/g, "").replace(/ˋ/g, "`"));
/** Read a published evidence pack back; null when the comment is not one (or was edited out of shape). */
export function parsePack(text: string): Pack | null {
  const doc = parseDoc(text);
  const titleLine = doc.preamble.find((l) => l.text.trim() !== "");
  const sec = doc.sections[0];
  if (titleLine !== undefined || sec === undefined || `## ${sec.title}` !== PACK_TITLE) return null;
  const header = sec.lines.map((l) => HEADER.exec(l.text)).find((m) => m !== null);
  const checkoutLine = sec.lines.find((l) => l.text.startsWith("> 检出 "));
  if (header === undefined || header === null || checkoutLine === undefined) return null;
  const heads: PackHead[] = [];
  const list = checkoutLine.text.slice("> 检出 ".length).trim();
  if (list !== "无") {
    for (const item of list.split(/,\s*/)) {
      const at = item.indexOf("@");
      if (at < 0) return null;
      const repo = parseRepo(item.slice(0, at));
      const [headPart, u0Text] = item.slice(at + 1).split(" u0 ") as [string, string | undefined];
      const [head, patchText] = headPart.split(" patch ") as [string, string | undefined];
      if (repo === null || !/^[0-9a-f]{40}$/.test(head)) return null;
      if (patchText !== undefined && !isPatchId(patchText)) return null;
      if (u0Text !== undefined && !isPatchId(u0Text)) return null;
      heads.push({ repo, head, patchId: patchText ?? null, ...(u0Text !== undefined ? { patchIdU0: u0Text } : {}) });
    }
  }
  const unseenText = header[5] as string;
  const unseenFaces: Face[] = [];
  if (unseenText !== "无") {
    for (const f of unseenText.split("、")) {
      if (!isFace(f)) return null;
      unseenFaces.push(f);
    }
  }
  const table = firstTable(sec.lines);
  if (table === null) return null;
  const rows: PackRow[] = [];
  for (const r of table.rows) {
    const [resultText, kindText, faceText, stepText, statusText, commandText, recordText] = r.cells as [string, string, string, string, string, string, string];
    const st = STATUSES.find((s) => s === statusText);
    const accept = /^验收 (\d+)$/.exec(resultText);
    if (accept !== null) {
      if (st === undefined || stepText !== "accept") return null;
      rows.push({ shape: "accept", acceptance: Number(accept[1]), status: st, command: commandCell(commandText), record: recordText });
      continue;
    }
    const n = Number(resultText);
    if (!Number.isInteger(n) || !isKind(kindText) || !isFace(faceText)) return null;
    if (!isStep(stepText)) return null;
    if (st === undefined) return null;
    rows.push({
      shape: "steps",
      result: n,
      kind: kindText,
      face: faceText,
      step: stepText,
      status: st,
      command: commandCell(commandText),
      record: recordText,
    });
  }
  const records = [...new Set(sec.lines.flatMap((l) => LINKED_RECORD.exec(l.text)?.[1] ?? []))];
  return {
    issue: header[1] as string,
    outcomesRev: header[2] as string,
    linked: Number(header[3]),
    total: Number(header[4]),
    unseenFaces,
    generatedAt: header[6] as string,
    heads,
    rows,
    records,
  };
}

export function latestPack(comments: readonly Comment[]): { readonly pack: Pack; readonly url: string } | null {
  return (
    comments
      .flatMap((c) => {
        const pack = parsePack(c.body);
        return pack === null ? [] : [{ pack, url: c.url }];
      })
      .at(-1) ?? null
  );
}

export const packComplete = (p: Pack): boolean =>
  p.total > 0 && p.linked === p.total && p.unseenFaces.length === 0 && p.rows.every((r) => r.status === "已记录");
