// Review verdict comments: a fixed first line names the patch the verdict observed; validity is recomputed from live inputs.

import { latestPack, recordsDigest } from "./evidence/render.ts";
import type { Comment, IssueData, PrData } from "./github.ts";
import type { PatchId } from "./patch.ts";
import { UsageError } from "./proc.ts";

export type Verdict = { readonly kind: "pass" } | { readonly kind: "fail"; readonly gate: number | null };

export type GateHeader = {
  readonly verdict: Verdict;
  readonly patch: PatchId;
  readonly patchU0?: PatchId;
  readonly head: string;
  readonly base: string;
  readonly issueRev: string;
  readonly design: string | null;
};

export function verdictText(v: Verdict): string {
  switch (v.kind) {
    case "pass":
      return "PASS";
    case "fail":
      return v.gate === null ? "FAIL" : `FAIL@Gate${v.gate}`;
  }
}

export function parseVerdict(text: string): Verdict | null {
  if (text === "PASS") return { kind: "pass" };
  if (text === "FAIL") return { kind: "fail", gate: null };
  const m = /^FAIL@Gate([1-6])$/.exec(text);
  return m === null ? null : { kind: "fail", gate: Number(m[1]) };
}

export function renderHeader(h: GateHeader): string {
  const u0 = h.patchU0 === undefined ? "" : ` · u0 ${h.patchU0}`;
  return `Gate 结论 · review · ${verdictText(h.verdict)} · patch ${h.patch} · HEAD ${h.head} · base ${h.base} · issue rev ${h.issueRev} · 设计 ${h.design ?? "无"}${u0}`;
}

const HEADER = /^Gate 结论 · review · (PASS|FAIL(?:@Gate[1-6])?) · patch ([0-9a-f]{40}) · HEAD ([0-9a-f]{40}) · base (\S+) · issue rev (\S+) · 设计 (.+?)(?: · u0 ([0-9a-f]{40}))?$/;

export function parseHeader(body: string): GateHeader | null {
  const first = body.split(/\r?\n/).find((l) => l.trim() !== "")?.trim();
  if (first === undefined) return null;
  const m = HEADER.exec(first);
  if (m === null) return null;
  const verdict = parseVerdict(m[1] as string);
  if (verdict === null) return null;
  const design = (m[6] as string).trim();
  const patchU0 = m[7];
  return {
    verdict,
    patch: m[2] as string,
    ...(patchU0 !== undefined ? { patchU0 } : {}),
    head: m[3] as string,
    base: m[4] as string,
    issueRev: m[5] as string,
    design: design === "无" ? null : design,
  };
}

export function headerFor(pr: PrData, issue: IssueData, verdict: string, design: string | null, patch: PatchId, patchU0?: PatchId): string {
  const v = parseVerdict(verdict);
  if (v === null) throw new UsageError(`--result「${verdict}」无效：只能是 PASS、FAIL 或 FAIL@Gate1..FAIL@Gate6`);
  return renderHeader({
    verdict: v,
    patch,
    ...(patchU0 !== undefined ? { patchU0 } : {}),
    head: pr.headRefOid,
    base: pr.baseRefName,
    issueRev: issue.bodyRev,
    design,
  });
}

export type GateEntry = { readonly comment: Comment; readonly header: GateHeader; readonly stale: readonly string[] };

export function gateEntries(pr: PrData, issue: IssueData, patch: PatchId, patchU0?: PatchId | null): GateEntry[] {
  const out: GateEntry[] = [];
  for (const c of pr.comments) {
    const h = parseHeader(c.body);
    if (h === null) continue;
    const stale: string[] = [];
    if (h.base !== pr.baseRefName) stale.push(`base 已从 ${h.base} 变为 ${pr.baseRefName}`);
    const patchMatches = h.patch === patch || (h.patchU0 !== undefined && patchU0 != null && h.patchU0 === patchU0);
    if (!patchMatches) stale.push(`patch 已从 ${h.patch.slice(0, 7)} 变为 ${patch.slice(0, 7)}`);
    if (h.verdict.kind !== "pass" && h.issueRev !== issue.bodyRev) stale.push(`issue 正文已修订（${h.issueRev} → ${issue.bodyRev}）`);
    out.push({ comment: c, header: h, stale });
  }
  return out;
}

/** The newest still-valid review verdict, if any. */
export function latestValid(entries: readonly GateEntry[]): GateEntry | null {
  const valid = entries.filter((e) => e.stale.length === 0);
  return valid.at(-1) ?? null;
}

export type EvidenceVerdict = { readonly kind: "pass" } | { readonly kind: "fail" };

export type EvidenceGateHeader = { readonly verdict: EvidenceVerdict; readonly pack: string; readonly records: string };

export function parseEvidenceVerdict(text: string): EvidenceVerdict | null {
  if (text === "PASS") return { kind: "pass" };
  if (text === "FAIL") return { kind: "fail" };
  return null;
}

export const evidenceVerdictText = (v: EvidenceVerdict): "PASS" | "FAIL" => (v.kind === "pass" ? "PASS" : "FAIL");

const EVIDENCE_HEADER = /^Gate 结论 · evidence · (PASS|FAIL) · 证据包 (\S+) · 记录 ([0-9a-f]{12})$/;

export function parseEvidenceHeader(body: string): EvidenceGateHeader | null {
  const first = body.split(/\r?\n/).find((l) => l.trim() !== "")?.trim();
  const m = first === undefined ? null : EVIDENCE_HEADER.exec(first);
  if (m === null) return null;
  return { verdict: parseEvidenceVerdict(m[1] as string)!, pack: m[2] as string, records: m[3] as string };
}

export function evidenceHeaderFor(
  comments: readonly Comment[],
  where: string,
  verdict: EvidenceVerdict,
): { readonly header: string; readonly pack: string; readonly records: string } {
  const latest = latestPack(comments);
  if (latest === null) {
    throw new UsageError(`${where} 上没有证据包：证据审查只审已发布的证据包`, { nextSteps: [`先运行 ghc ev publish ${where}`] });
  }
  const records = recordsDigest(latest.pack.records);
  return { header: `Gate 结论 · evidence · ${evidenceVerdictText(verdict)} · 证据包 ${latest.url} · 记录 ${records}`, pack: latest.url, records };
}

export type EvidenceReview =
  | { readonly kind: "missing" }
  | { readonly kind: "passed"; readonly verdictUrl: string }
  | { readonly kind: "failed"; readonly verdictUrl: string; readonly records: string; readonly findings: string };

export function evidenceReview(comments: readonly Comment[], packUrl: string): EvidenceReview {
  const latest = comments
    .flatMap((comment) => {
      const header = parseEvidenceHeader(comment.body);
      return header !== null && header.pack === packUrl ? [{ comment, header }] : [];
    })
    .at(-1);
  if (latest === undefined) return { kind: "missing" };
  if (latest.header.verdict.kind === "pass") return { kind: "passed", verdictUrl: latest.comment.url };
  const lines = latest.comment.body.split(/\r?\n/);
  const headerAt = lines.findIndex((l) => l.trim() !== "");
  return {
    kind: "failed",
    verdictUrl: latest.comment.url,
    records: latest.header.records,
    findings: lines.slice(headerAt + 1).join("\n").trim(),
  };
}

export function evidenceReviewProblem(review: EvidenceReview, packUrl: string, target: string): string | null {
  switch (review.kind) {
    case "passed":
      return null;
    case "missing":
      return `最新证据包 ${packUrl} 还没有证据审查结论：由独立只读审者按 review-pr 审查证据后运行 ghc gate header ${target} --result PASS|FAIL 发布`;
    case "failed":
      return `最新证据包的证据审查结论为 FAIL（${review.verdictUrl}）：按结论重采后重新 ghc ev publish ${target} 并重审`;
  }
}
