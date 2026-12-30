// Evidence records: what `ghc ev run/attach` observed. ghc is their source; the store is a directory per issue.

import { mkdir, readdir, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { arr, bool, field, num, type Obj, obj, str, strOrNull } from "../json.ts";
import { type Face, isFace, isKind, type Kind } from "../model.ts";
import { isPatchId, type PatchId } from "../patch.ts";
import { EnvError } from "../proc.ts";
import { parseRef, type Ref, refKey, sameRef } from "../ref.ts";
import { isStep, type Step } from "../requirements.ts";

export type Completion =
  | { readonly kind: "exited"; readonly code: number }
  | { readonly kind: "timeout"; readonly seconds: number }
  | { readonly kind: "signal"; readonly signal: string };

export type Capture =
  | {
      readonly kind: "run";
      readonly command: string;
      readonly shell: string;
      readonly cwd: string;
      readonly completion: Completion;
      readonly stdoutLines: number;
      readonly stderrLines: number;
      readonly quotes: readonly string[];
    }
  | { readonly kind: "attach" };

export type Attachment = { readonly source: string; readonly url: string; readonly contentType: string; readonly bytes: number };

export type CheckoutState = {
  readonly repo: string;
  readonly path: string;
  readonly head: string;
  readonly treeOid?: string | null;
  readonly patchId: PatchId | null;
  readonly patchIdU0?: PatchId | null;
  readonly cleanBefore: boolean;
  readonly cleanAfter: boolean;
};

export type TakenFor = { readonly id: number; readonly digest: string };

type RecordBase = {
  readonly id: string;
  readonly issue: string;
  /** What a reviewer can read off this record, in the collector's words. */
  readonly shows: string;
  readonly operated: string | null;
  readonly capture: Capture;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly checkouts: readonly CheckoutState[];
  readonly attachments: readonly Attachment[];
};

export type ResultRecord = RecordBase & {
  readonly results: readonly TakenFor[];
  readonly face: Face;
  /** The template the collector used; the issue's tag on the result is a reference and may differ. */
  readonly kind: Kind;
  readonly step: Step;
};

export type AcceptRecord = RecordBase & { readonly acceptance: TakenFor };

export type EvidenceRecord = ResultRecord | AcceptRecord;

export const isAcceptRecord = (r: EvidenceRecord): r is AcceptRecord => "acceptance" in r;

export const recordSubject = (r: EvidenceRecord): string =>
  isAcceptRecord(r) ? `验收 ${r.acceptance.id}` : `结果 ${r.results.map((x) => x.id).join("、")}`;

export const recordStep = (r: EvidenceRecord): string => (isAcceptRecord(r) ? "accept" : r.step);

function assertSafePathSegment(segment: string, label: string): string {
  if (
    segment.length === 0 ||
    segment === "." ||
    segment === ".." ||
    segment.includes("/") ||
    segment.includes("\\") ||
    segment.includes("..") ||
    segment.includes("\0")
  ) {
    throw new EnvError(`unsafe path segment for ${label}: ${segment}`);
  }
  return segment;
}

export function storeDir(issue: Ref): string {
  const base = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  const owner = assertSafePathSegment(issue.repo.owner, "issue.repo.owner");
  const name = assertSafePathSegment(issue.repo.name, "issue.repo.name");
  const number = assertSafePathSegment(String(issue.number), "issue.number");
  return join(base, "ghc", owner, name, number);
}

export function failedStoreDir(issue: Ref): string {
  const base = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  const owner = assertSafePathSegment(issue.repo.owner, "issue.repo.owner");
  const name = assertSafePathSegment(issue.repo.name, "issue.repo.name");
  const number = assertSafePathSegment(String(issue.number), "issue.number");
  return join(base, "ghc", "failed", owner, name, number);
}

export async function moveToFailedDir(issue: Ref, id: string, dir: string): Promise<string> {
  const safeId = assertSafePathSegment(id, "id");
  const parent = failedStoreDir(issue);
  await mkdir(parent, { recursive: true });
  const target = join(parent, `failed-${safeId}`);
  await rename(dir, target);
  return target;
}

export async function newRecordDir(issue: Ref): Promise<{ id: string; dir: string }> {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const id = `${stamp}-${crypto.randomUUID().slice(0, 6)}`;
  const dir = join(storeDir(issue), id);
  await mkdir(dir, { recursive: true });
  return { id, dir };
}

export async function saveRecord(dir: string, r: EvidenceRecord): Promise<void> {
  await Bun.write(join(dir, "record.json"), `${JSON.stringify(r, null, 2)}\n`);
}

function parseCompletion(o: Obj): Completion {
  const kind = str(field(o, "kind"), "completion.kind");
  switch (kind) {
    case "exited":
      return { kind, code: num(field(o, "code"), "completion.code") };
    case "timeout":
      return { kind, seconds: num(field(o, "seconds"), "completion.seconds") };
    case "signal":
      return { kind, signal: str(field(o, "signal"), "completion.signal") };
    default:
      throw new Error(`record: unknown completion ${kind}`);
  }
}

function parseCapture(o: Obj): Capture {
  const kind = str(field(o, "kind"), "capture.kind");
  if (kind === "attach") return { kind };
  if (kind !== "run") throw new Error(`record: unknown capture ${kind}`);
  return {
    kind,
    command: str(field(o, "command"), "capture.command"),
    shell: str(field(o, "shell"), "capture.shell"),
    cwd: str(field(o, "cwd"), "capture.cwd"),
    completion: parseCompletion(obj(field(o, "completion"), "completion")),
    stdoutLines: num(field(o, "stdoutLines"), "capture.stdoutLines"),
    stderrLines: num(field(o, "stderrLines"), "capture.stderrLines"),
    quotes: field(o, "quotes") === undefined ? [] : arr(field(o, "quotes"), "capture.quotes").map((q) => str(q, "capture.quotes[]")),
  };
}

const plain = (s: string): string => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\s+/g, " ").trim();

export function missingQuotes(output: string, quotes: readonly string[]): string[] {
  const haystack = plain(output);
  return quotes.filter((q) => plain(q) === "" || !haystack.includes(plain(q)));
}

function parseTakenFor(v: unknown, what: string): TakenFor {
  const o = obj(v, what);
  return { id: num(field(o, "id"), `${what}.id`), digest: str(field(o, "digest"), `${what}.digest`) };
}

function parseSubject(o: Obj): Pick<AcceptRecord, "acceptance"> | Pick<ResultRecord, "results" | "face" | "kind" | "step"> {
  const acceptance = field(o, "acceptance");
  if (acceptance !== undefined) return { acceptance: parseTakenFor(acceptance, "acceptance") };
  const step = str(field(o, "step"), "record.step");
  if (!isStep(step)) throw new Error(`record: unknown step ${step}`);
  const face = str(field(o, "face"), "record.face");
  if (!isFace(face)) throw new Error(`record: unknown face ${face}`);
  const kind = str(field(o, "kind"), "record.kind");
  if (!isKind(kind)) throw new Error(`record: unknown kind ${kind}`);
  return { results: arr(field(o, "results"), "record.results").map((x) => parseTakenFor(x, "result")), face, kind, step };
}

export function parseRecord(v: unknown): EvidenceRecord {
  const o = obj(v, "record");
  const operated = field(o, "operated");
  return {
    id: str(field(o, "id"), "record.id"),
    issue: str(field(o, "issue"), "record.issue"),
    ...parseSubject(o),
    shows: str(field(o, "shows"), "record.shows"),
    operated: operated === undefined ? null : strOrNull(operated, "record.operated"),
    capture: parseCapture(obj(field(o, "capture"), "capture")),
    startedAt: str(field(o, "startedAt"), "record.startedAt"),
    endedAt: str(field(o, "endedAt"), "record.endedAt"),
    checkouts: arr(field(o, "checkouts"), "record.checkouts").map((c) => {
      const co = obj(c, "checkout");
      const patchId = strOrNull(field(co, "patchId"), "checkout.patchId");
      if (patchId !== null && !isPatchId(patchId)) throw new Error(`checkout.patchId: not a patch id ${patchId}`);
      const rawPatchIdU0 = field(co, "patchIdU0");
      const patchIdU0 = rawPatchIdU0 === undefined ? undefined : strOrNull(rawPatchIdU0, "checkout.patchIdU0");
      if (patchIdU0 !== undefined && patchIdU0 !== null && !isPatchId(patchIdU0)) {
        throw new Error(`checkout.patchIdU0: not a patch id ${patchIdU0}`);
      }
      const rawTreeOid = field(co, "treeOid");
      const treeOid = rawTreeOid === undefined ? undefined : strOrNull(rawTreeOid, "checkout.treeOid");
      if (treeOid !== undefined && treeOid !== null && !isPatchId(treeOid)) {
        throw new Error(`checkout.treeOid: not a tree oid ${treeOid}`);
      }
      return {
        repo: str(field(co, "repo"), "checkout.repo"),
        path: str(field(co, "path"), "checkout.path"),
        head: str(field(co, "head"), "checkout.head"),
        ...(treeOid !== undefined ? { treeOid } : {}),
        patchId,
        ...(patchIdU0 !== undefined ? { patchIdU0 } : {}),
        cleanBefore: bool(field(co, "cleanBefore"), "checkout.cleanBefore"),
        cleanAfter: bool(field(co, "cleanAfter"), "checkout.cleanAfter"),
      };
    }),
    attachments: arr(field(o, "attachments"), "record.attachments").map((a) => {
      const ao = obj(a, "attachment");
      return {
        source: str(field(ao, "source"), "attachment.source"),
        url: str(field(ao, "url"), "attachment.url"),
        contentType: str(field(ao, "contentType"), "attachment.contentType"),
        bytes: num(field(ao, "bytes"), "attachment.bytes"),
      };
    }),
  };
}

export type LoadedRecords = {
  readonly records: { record: EvidenceRecord; dir: string }[];
  readonly warnings: string[];
};

export async function loadRecordsDetailed(issue: Ref): Promise<LoadedRecords> {
  const root = storeDir(issue);
  let names: string[];
  try {
    names = await readdir(root);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { records: [], warnings: [] };
    const msg = e instanceof Error ? e.message : String(e);
    throw new EnvError(`无法读取证据目录 ${root}：${msg}`);
  }
  const out: { record: EvidenceRecord; dir: string }[] = [];
  const warnings: string[] = [];
  for (const name of names.sort()) {
    const dir = join(root, name);
    const filePath = join(dir, "record.json");
    const file = Bun.file(filePath);
    if (!(await file.exists())) {
      const s = await stat(dir).catch(() => null);
      if (s?.isDirectory()) warnings.push(`跳过未完成的记录目录 ${name}（缺少 record.json）`);
      continue;
    }
    let json: unknown;
    try {
      json = await file.json();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new EnvError(`无法解析证据记录 ${filePath}：${msg}`, { nextSteps: [`检查或移除损坏记录目录 ${dir}`] });
    }
    // Records taken against acceptance rows predate result-keyed evidence and prove nothing about a result; a `before`
    // record belongs to the removed base double-checkout and proves nothing about the result's new behaviour.
    if (typeof json === "object" && json !== null && ("rows" in json || ("step" in json && json.step === "before"))) {
      warnings.push(`跳过旧版不兼容证据记录 ${name}`);
      continue;
    }
    let record: EvidenceRecord;
    try {
      record = parseRecord(json);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new EnvError(`证据记录格式无效 ${filePath}：${msg}`, { nextSteps: [`检查或移除损坏记录目录 ${dir}`] });
    }
    const recIssue = parseRef(record.issue);
    const same = recIssue !== null ? sameRef(recIssue, issue) : record.issue.toLowerCase() === refKey(issue).toLowerCase();
    if (same) out.push({ record, dir });
    else warnings.push(`跳过目录 ${name} 中的记录 ${record.id}：所属 issue 为 ${record.issue}（期望 ${refKey(issue)}）`);
  }
  return { records: out, warnings };
}

export async function loadRecords(issue: Ref): Promise<{ record: EvidenceRecord; dir: string }[]> {
  return (await loadRecordsDetailed(issue)).records;
}

/** The stream's tail: at most `lines` lines and `maxChars` characters, whole lines from the end; when the last line
 * alone is longer, its end. `shown` counts the lines in `text`; `cut` says the first of them lost its start. */
export async function tail(
  dir: string,
  stream: "stdout" | "stderr",
  lines: number,
  maxChars: number,
): Promise<{ text: string; total: number; shown: number; cut: boolean }> {
  const f = Bun.file(join(dir, `${stream}.txt`));
  if (!(await f.exists())) return { text: "", total: 0, shown: 0, cut: false };
  const all = (await f.text()).replace(/\n$/, "").split("\n");
  const total = all.length === 1 && all[0] === "" ? 0 : all.length;
  const kept: string[] = [];
  let size = 0;
  for (const line of all.slice(-lines).reverse()) {
    if (size + line.length + 1 > maxChars) {
      if (kept.length === 0) return { text: `…${line.slice(-(maxChars - 1))}`, total, shown: 1, cut: true };
      break;
    }
    kept.unshift(line);
    size += line.length + 1;
  }
  return { text: kept.join("\n"), total, shown: kept.length, cut: false };
}
