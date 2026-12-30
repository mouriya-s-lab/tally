import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEvidenceHeader, parseHeader } from "./gate.ts";
import { checkoutAt } from "./git.ts";
import { hasGhcLabel } from "./github.ts";
import { arr, bool, field, num, type Obj, obj, objOrNull, str, strOrNull } from "./json.ts";
import { EnvError, graphql, UsageError } from "./proc.ts";
import {
  dedupeAndSortRepos,
  defaultConductorDir,
  isManagedPrSnapshot,
  normalizeOwnerArg,
  resolveScopeRepos,
} from "./radar.ts";
import { parseRef, parseRepo, type Ref, type Repo, repoKey } from "./ref.ts";

export type DeliveryStatsOptions = {
  readonly owners?: readonly string[];
  readonly repos?: readonly string[];
  readonly since?: string;
  readonly conductorDir?: string | null;
  readonly now?: number;
};

export type CycleTimeStats = {
  readonly count: number;
  readonly medianMinutes: number | null;
  readonly p90Minutes: number | null;
};

export type ReworkCounts = {
  readonly diffReviewFails: number;
  readonly evidenceReviewFails: number;
  readonly queueConflicts: number;
  readonly queueEvictions: number;
};

export type RepoDeliveryStats = {
  readonly repo: string;
  readonly rootsClosed: number;
  readonly deliveryPrsMerged: number;
  readonly transitPrsMerged: number;
  readonly openBacklogRoots: number;
  readonly openInFlightPrs: number;
  readonly rootLeadTime: CycleTimeStats;
  readonly transitCycleTime: CycleTimeStats;
  readonly rework: ReworkCounts;
};

export type ConductorRoleName = "lead" | "deliver" | "review" | "ci_fix" | "conflict_fix" | "env_prep" | "acceptance";

export type ConductorRoleTokenSummary = {
  readonly seatRuns: number;
  readonly turns: number;
  readonly totalTokens: number;
  readonly costUsd: number;
};

export type ConductorHistorySummary =
  | { readonly available: false }
  | {
      readonly available: true;
      readonly records: number;
      readonly outcomes: {
        readonly completed: number;
        readonly blocked: number;
        readonly awaiting_human: number;
        readonly stopped: number;
      };
      readonly cycles: {
        readonly review: number;
        readonly ciFix: number;
        readonly conflictFix: number;
        readonly acceptance: number;
        readonly evidenceReview: number;
        readonly dynamicFindings: number;
        readonly upstreamIssuesFiled: number;
      };
      readonly durationsMs: {
        readonly wallClockMs: number;
        readonly seatActiveMs: number;
        readonly resourceWaitMs: number;
        readonly externalWaitMs: number;
        readonly queueAndCiWaitMs: number;
      };
      readonly tokens: {
        readonly seatRuns: number;
        readonly turns: number;
        readonly inputTokens: number;
        readonly outputTokens: number;
        readonly cacheReadTokens: number;
        readonly cacheWriteTokens: number;
        readonly totalTokens: number;
        readonly costUsd: number;
        readonly byRole: Readonly<Partial<Record<ConductorRoleName, ConductorRoleTokenSummary>>>;
      };
    };

export type DeliveryStatsReport = {
  readonly generatedAt: string;
  readonly since: string;
  readonly repos: readonly string[];
  readonly totals: {
    readonly rootsClosed: number;
    readonly deliveryPrsMerged: number;
    readonly transitPrsMerged: number;
    readonly openBacklogRoots: number;
    readonly openInFlightPrs: number;
    readonly rootLeadTime: CycleTimeStats;
    readonly transitCycleTime: CycleTimeStats;
    readonly rework: ReworkCounts;
  };
  readonly byRepo: readonly RepoDeliveryStats[];
  readonly conductorTelemetry: ConductorHistorySummary;
};

export type StatsCommentSnapshot = {
  readonly body: string;
  readonly createdAt: string;
};

export type StatsIssueSnapshot = {
  readonly ref: Ref;
  readonly state: "OPEN" | "CLOSED";
  readonly createdAt: string;
  readonly closedAt: string | null;
  readonly updatedAt: string;
  readonly labels: readonly string[];
  readonly parent: Ref | null;
  readonly comments: readonly StatsCommentSnapshot[];
};

export type StatsPrSnapshot = {
  readonly ref: Ref;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly headRefName: string;
  readonly baseRefName: string;
  readonly createdAt: string;
  readonly mergedAt: string | null;
  readonly updatedAt: string;
  readonly labels: readonly string[];
  readonly comments: readonly StatsCommentSnapshot[];
};

export type RepoStatsSnapshot = {
  readonly issues: readonly StatsIssueSnapshot[];
  readonly prs: readonly StatsPrSnapshot[];
};

export type StatsDeps = {
  readonly currentRepo: () => Promise<Repo>;
  readonly discoverReposForOwner: (owner: string, sinceIso: string) => Promise<readonly Repo[]>;
  readonly loadRepoStats: (repo: Repo, sinceIso: string) => Promise<RepoStatsSnapshot>;
};

export const DEFAULT_STATS_SINCE = "14d";

const RELATIVE_WINDOW_RE = /^(\d+(?:\.\d+)?)([mhdw])$/i;
const DIFF_GATE_FAIL_RE = /^Gate\s+结论\s*·\s*(?!evidence\b).*\bFAIL\b/;
const EVIDENCE_GATE_FAIL_RE = /^Gate\s+结论\s*·\s*evidence\s*·\s*FAIL\b/;
const QUEUE_CONFLICT_RE = /<!--\s*merge-queue:conflict\b/i;
const QUEUE_EVICTED_RE = /<!--\s*merge-queue:evicted\b/i;
const CONDUCTOR_ROLES: readonly ConductorRoleName[] = ["lead", "deliver", "review", "ci_fix", "conflict_fix", "env_prep", "acceptance"];

const UNIT_MS: Readonly<Record<string, number>> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

export function parseSinceWindow(raw: string | undefined, nowMs: number): { readonly sinceMs: number; readonly sinceIso: string } {
  const input = (raw ?? DEFAULT_STATS_SINCE).trim();
  if (input === "") {
    throw new UsageError("--since 不能为空：示例 14d、24h 或 ISO-8601 时间");
  }
  const rel = RELATIVE_WINDOW_RE.exec(input);
  if (rel !== null) {
    const amount = Number(rel[1]);
    const unit = (rel[2] as string).toLowerCase();
    const mult = UNIT_MS[unit];
    if (!Number.isFinite(amount) || amount <= 0 || mult === undefined) {
      throw new UsageError(`--since ${raw}：时长必须是正数`);
    }
    const sinceMs = Math.floor(nowMs - amount * mult);
    return { sinceMs, sinceIso: new Date(sinceMs).toISOString() };
  }
  const parsedMs = Date.parse(input);
  if (!Number.isFinite(parsedMs)) {
    throw new UsageError(`--since ${raw}：格式无效，支持 Nd / Nh / Nm / Nw 或 ISO-8601 时间`);
  }
  return { sinceMs: parsedMs, sinceIso: new Date(parsedMs).toISOString() };
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function roundCost(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function percentile(sorted: readonly number[], p: number): number {
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const loVal = sorted[lo] as number;
  const hiVal = sorted[hi] as number;
  return roundOneDecimal(loVal + (hiVal - loVal) * (idx - lo));
}

export function computeCycleTimeStats(durationsMinutes: readonly number[]): CycleTimeStats {
  if (durationsMinutes.length === 0) {
    return { count: 0, medianMinutes: null, p90Minutes: null };
  }
  const sorted = [...durationsMinutes].sort((a, b) => a - b);
  return {
    count: sorted.length,
    medianMinutes: percentile(sorted, 0.5),
    p90Minutes: percentile(sorted, 0.9),
  };
}

function parseTs(iso: string | null | undefined): number | null {
  if (iso === null || iso === undefined || iso.trim() === "") return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function firstNonEmptyLine(body: string): string | null {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return null;
}

function classifyCommentRework(body: string): {
  readonly diffReviewFail: boolean;
  readonly evidenceReviewFail: boolean;
  readonly queueConflict: boolean;
  readonly queueEviction: boolean;
} {
  const first = firstNonEmptyLine(body);
  const evHeader = parseEvidenceHeader(body);
  const evidenceReviewFail =
    evHeader?.verdict.kind === "fail" || (first !== null && EVIDENCE_GATE_FAIL_RE.test(first));
  const diffHeader = parseHeader(body);
  const diffReviewFail =
    !evidenceReviewFail &&
    (diffHeader?.verdict.kind === "fail" || (first !== null && DIFF_GATE_FAIL_RE.test(first)));
  return {
    diffReviewFail,
    evidenceReviewFail,
    queueConflict: QUEUE_CONFLICT_RE.test(body),
    queueEviction: QUEUE_EVICTED_RE.test(body),
  };
}

type ParsedHistoryRecord = {
  readonly agendaId: string;
  readonly rootKey: string;
  readonly repos: readonly string[];
  readonly outcome: "completed" | "blocked" | "awaiting_human" | "stopped";
  readonly finishedAt: number;
  readonly wallClockMs: number;
  readonly cycles: {
    readonly review: number;
    readonly ciFix: number;
    readonly conflictFix: number;
    readonly acceptance: number;
    readonly evidenceReview: number;
    readonly dynamicFindings: number;
    readonly upstreamIssuesFiled: number;
  };
  readonly durationsMs: {
    readonly seatActiveMs: number;
    readonly resourceWaitMs: number;
    readonly externalWaitMs: number;
    readonly queueAndCiWaitMs: number;
  };
  readonly tokens: {
    readonly seatRuns: number;
    readonly turns: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    readonly totalTokens: number;
    readonly costUsd: number;
    readonly byRole: Readonly<Partial<Record<ConductorRoleName, ConductorRoleTokenSummary>>>;
  };
};

function nonNegNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function parseHistoryRecord(line: string): ParsedHistoryRecord | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.version !== 1) return null;
  if (typeof rec.agendaId !== "string" || rec.agendaId.trim() === "") return null;
  if (typeof rec.rootKey !== "string" || rec.rootKey.trim() === "") return null;
  if (!Array.isArray(rec.repos) || !rec.repos.every((r) => typeof r === "string")) return null;
  const outcome = rec.outcome;
  if (outcome !== "completed" && outcome !== "blocked" && outcome !== "awaiting_human" && outcome !== "stopped") {
    return null;
  }
  const finishedAt = nonNegNum(rec.finishedAt);
  const wallClockMs = nonNegNum(rec.wallClockMs);
  if (finishedAt === null || wallClockMs === null) return null;
  if (typeof rec.cycles !== "object" || rec.cycles === null || Array.isArray(rec.cycles)) return null;
  if (typeof rec.durationsMs !== "object" || rec.durationsMs === null || Array.isArray(rec.durationsMs)) return null;
  if (typeof rec.tokens !== "object" || rec.tokens === null || Array.isArray(rec.tokens)) return null;
  const c = rec.cycles as Record<string, unknown>;
  const d = rec.durationsMs as Record<string, unknown>;
  const t = rec.tokens as Record<string, unknown>;

  const review = nonNegNum(c.review);
  const ciFix = nonNegNum(c.ciFix);
  const conflictFix = nonNegNum(c.conflictFix);
  const acceptance = nonNegNum(c.acceptance);
  const evidenceReview = nonNegNum(c.evidenceReview);
  const dynamicFindings = nonNegNum(c.dynamicFindings);
  const upstreamIssuesFiled = nonNegNum(c.upstreamIssuesFiled);
  if (
    review === null ||
    ciFix === null ||
    conflictFix === null ||
    acceptance === null ||
    evidenceReview === null ||
    dynamicFindings === null ||
    upstreamIssuesFiled === null
  ) {
    return null;
  }

  const seatActiveMs = nonNegNum(d.seatActiveMs);
  const resourceWaitMs = nonNegNum(d.resourceWaitMs);
  const externalWaitMs = nonNegNum(d.externalWaitMs);
  const queueAndCiWaitMs = nonNegNum(d.queueAndCiWaitMs);
  if (seatActiveMs === null || resourceWaitMs === null || externalWaitMs === null || queueAndCiWaitMs === null) {
    return null;
  }

  const seatRuns = nonNegNum(t.seatRuns);
  const turns = nonNegNum(t.turns);
  const inputTokens = nonNegNum(t.inputTokens);
  const outputTokens = nonNegNum(t.outputTokens);
  const cacheReadTokens = nonNegNum(t.cacheReadTokens);
  const cacheWriteTokens = nonNegNum(t.cacheWriteTokens);
  const totalTokens = nonNegNum(t.totalTokens);
  const costUsd = nonNegNum(t.costUsd);
  if (
    seatRuns === null ||
    turns === null ||
    inputTokens === null ||
    outputTokens === null ||
    cacheReadTokens === null ||
    cacheWriteTokens === null ||
    totalTokens === null ||
    costUsd === null
  ) {
    return null;
  }

  const byRole: Partial<Record<ConductorRoleName, ConductorRoleTokenSummary>> = {};
  if (typeof t.byRole === "object" && t.byRole !== null && !Array.isArray(t.byRole)) {
    const rawByRole = t.byRole as Record<string, unknown>;
    for (const role of CONDUCTOR_ROLES) {
      const entry = rawByRole[role];
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const er = entry as Record<string, unknown>;
      const rSeatRuns = nonNegNum(er.seatRuns);
      const rTurns = nonNegNum(er.turns);
      const rTotalTokens = nonNegNum(er.totalTokens);
      const rCostUsd = nonNegNum(er.costUsd);
      if (rSeatRuns === null || rTurns === null || rTotalTokens === null || rCostUsd === null) continue;
      byRole[role] = {
        seatRuns: rSeatRuns,
        turns: rTurns,
        totalTokens: rTotalTokens,
        costUsd: rCostUsd,
      };
    }
  }

  return {
    agendaId: rec.agendaId.trim(),
    rootKey: rec.rootKey.trim(),
    repos: (rec.repos as string[]).map((r) => r.trim()).filter((r) => r !== ""),
    outcome,
    finishedAt,
    wallClockMs,
    cycles: {
      review,
      ciFix,
      conflictFix,
      acceptance,
      evidenceReview,
      dynamicFindings,
      upstreamIssuesFiled,
    },
    durationsMs: {
      seatActiveMs,
      resourceWaitMs,
      externalWaitMs,
      queueAndCiWaitMs,
    },
    tokens: {
      seatRuns,
      turns,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      costUsd,
      byRole,
    },
  };
}

function recordMatchesScope(
  record: ParsedHistoryRecord,
  repoSet: ReadonlySet<string>,
  ownerSet: ReadonlySet<string>,
): boolean {
  for (const r of record.repos) {
    const lower = r.toLowerCase();
    if (repoSet.has(lower)) return true;
    const slash = lower.indexOf("/");
    if (slash > 0 && ownerSet.has(lower.slice(0, slash))) return true;
  }
  const parsedRoot = parseRef(record.rootKey);
  if (parsedRoot !== null) {
    if (repoSet.has(repoKey(parsedRoot.repo).toLowerCase())) return true;
    if (ownerSet.has(parsedRoot.repo.owner.toLowerCase())) return true;
  }
  return false;
}

export async function readConductorHistorySummary(
  conductorDir: string | null,
  scope: {
    readonly sinceMs: number;
    readonly nowMs: number;
    readonly repos: readonly Repo[];
    readonly owners: readonly string[];
  },
): Promise<ConductorHistorySummary> {
  if (conductorDir === null || conductorDir.trim() === "") {
    return { available: false };
  }
  const historyPath = join(conductorDir, "history.jsonl");
  let raw: string;
  try {
    raw = await readFile(historyPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { available: false };
    throw new EnvError(`无法读取 ${historyPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const repoSet = new Set(scope.repos.map((r) => repoKey(r).toLowerCase()));
  const ownerSet = new Set(scope.owners.map((o) => o.toLowerCase()));
  const seen = new Set<string>();

  let records = 0;
  const outcomes = { completed: 0, blocked: 0, awaiting_human: 0, stopped: 0 };
  const cycles = {
    review: 0,
    ciFix: 0,
    conflictFix: 0,
    acceptance: 0,
    evidenceReview: 0,
    dynamicFindings: 0,
    upstreamIssuesFiled: 0,
  };
  const durationsMs = {
    wallClockMs: 0,
    seatActiveMs: 0,
    resourceWaitMs: 0,
    externalWaitMs: 0,
    queueAndCiWaitMs: 0,
  };
  const tokens = {
    seatRuns: 0,
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  };
  const byRoleMut: Partial<Record<ConductorRoleName, { seatRuns: number; turns: number; totalTokens: number; costUsd: number }>> = {};

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const rec = parseHistoryRecord(trimmed);
    if (rec === null) continue;
    if (rec.finishedAt < scope.sinceMs || rec.finishedAt > scope.nowMs) continue;
    if (!recordMatchesScope(rec, repoSet, ownerSet)) continue;
    const dedupeKey = `${rec.agendaId}\0${rec.outcome}\0${rec.finishedAt}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    records += 1;
    outcomes[rec.outcome] += 1;
    cycles.review += rec.cycles.review;
    cycles.ciFix += rec.cycles.ciFix;
    cycles.conflictFix += rec.cycles.conflictFix;
    cycles.acceptance += rec.cycles.acceptance;
    cycles.evidenceReview += rec.cycles.evidenceReview;
    cycles.dynamicFindings += rec.cycles.dynamicFindings;
    cycles.upstreamIssuesFiled += rec.cycles.upstreamIssuesFiled;

    durationsMs.wallClockMs += rec.wallClockMs;
    durationsMs.seatActiveMs += rec.durationsMs.seatActiveMs;
    durationsMs.resourceWaitMs += rec.durationsMs.resourceWaitMs;
    durationsMs.externalWaitMs += rec.durationsMs.externalWaitMs;
    durationsMs.queueAndCiWaitMs += rec.durationsMs.queueAndCiWaitMs;

    tokens.seatRuns += rec.tokens.seatRuns;
    tokens.turns += rec.tokens.turns;
    tokens.inputTokens += rec.tokens.inputTokens;
    tokens.outputTokens += rec.tokens.outputTokens;
    tokens.cacheReadTokens += rec.tokens.cacheReadTokens;
    tokens.cacheWriteTokens += rec.tokens.cacheWriteTokens;
    tokens.totalTokens += rec.tokens.totalTokens;
    tokens.costUsd = roundCost(tokens.costUsd + rec.tokens.costUsd);

    for (const role of CONDUCTOR_ROLES) {
      const entry = rec.tokens.byRole[role];
      if (entry === undefined) continue;
      const cur = byRoleMut[role] ?? { seatRuns: 0, turns: 0, totalTokens: 0, costUsd: 0 };
      cur.seatRuns += entry.seatRuns;
      cur.turns += entry.turns;
      cur.totalTokens += entry.totalTokens;
      cur.costUsd = roundCost(cur.costUsd + entry.costUsd);
      byRoleMut[role] = cur;
    }
  }

  return {
    available: true,
    records,
    outcomes,
    cycles,
    durationsMs,
    tokens: {
      ...tokens,
      byRole: byRoleMut,
    },
  };
}

const OWNER_STATS_DISCOVER_QUERY = `
query($qRecentGhc: String!, $qRecentTree: String!, $qOpenIssues: String!, $qOpenTree: String!) {
  recentGhc: search(type: ISSUE, query: $qRecentGhc, first: 100) {
    nodes {
      ... on Issue { repository { nameWithOwner isArchived } }
      ... on PullRequest { repository { nameWithOwner isArchived } }
    }
  }
  recentTree: search(type: ISSUE, query: $qRecentTree, first: 100) {
    nodes { ... on PullRequest { repository { nameWithOwner isArchived } } }
  }
  openIssues: search(type: ISSUE, query: $qOpenIssues, first: 100) {
    nodes { ... on Issue { repository { nameWithOwner isArchived } } }
  }
  openTree: search(type: ISSUE, query: $qOpenTree, first: 100) {
    nodes { ... on PullRequest { repository { nameWithOwner isArchived } } }
  }
}`;

function collectSearchRepos(conn: Obj, out: Repo[]): void {
  for (const raw of arr(field(conn, "nodes"), "search.nodes")) {
    const node = objOrNull(raw, "search.node");
    if (node === null) continue;
    const repoObj = objOrNull(field(node, "repository"), "search.node.repository");
    if (repoObj === null) continue;
    if (bool(field(repoObj, "isArchived"), "repository.isArchived")) continue;
    const parsed = parseRepo(str(field(repoObj, "nameWithOwner"), "repository.nameWithOwner"));
    if (parsed !== null) out.push(parsed);
  }
}

export async function discoverStatsReposForOwner(owner: string, sinceIso: string): Promise<readonly Repo[]> {
  const sinceDate = sinceIso.slice(0, 10);
  const data = obj(
    await graphql(OWNER_STATS_DISCOVER_QUERY, {
      qRecentGhc: `user:${owner} label:ghc updated:>=${sinceDate}`,
      qRecentTree: `user:${owner} is:pr head:tree/ updated:>=${sinceDate}`,
      qOpenIssues: `user:${owner} is:open is:issue label:ghc`,
      qOpenTree: `user:${owner} is:open is:pr head:tree/`,
    }),
    "ownerStatsDiscover",
  );
  const found: Repo[] = [];
  for (const key of ["recentGhc", "recentTree", "openIssues", "openTree"] as const) {
    collectSearchRepos(obj(field(data, key), `ownerStatsDiscover.${key}`), found);
  }
  return dedupeAndSortRepos(found);
}

const REPO_STATS_OPEN_ISSUES_QUERY = `
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    issues(states: [OPEN], labels: ["ghc"], first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        state
        createdAt
        closedAt
        updatedAt
        labels(first: 20) { nodes { name } }
        parent { number repository { name owner { login } } }
        comments(last: 100) { nodes { body createdAt } }
      }
    }
  }
}`;

const REPO_STATS_RECENT_ISSUES_QUERY = `
query($owner: String!, $name: String!, $since: DateTime!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    issues(filterBy: { labels: ["ghc"], since: $since }, first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        state
        createdAt
        closedAt
        updatedAt
        labels(first: 20) { nodes { name } }
        parent { number repository { name owner { login } } }
        comments(last: 100) { nodes { body createdAt } }
      }
    }
  }
}`;

const REPO_STATS_OPEN_PRS_QUERY = `
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: [OPEN], first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        state
        headRefName
        baseRefName
        createdAt
        mergedAt
        updatedAt
        labels(first: 30) { nodes { name } }
        comments(last: 100) { nodes { body createdAt } }
      }
    }
  }
}`;

const REPO_STATS_RECENT_CLOSED_PRS_QUERY = `
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: [MERGED, CLOSED], orderBy: { field: UPDATED_AT, direction: DESC }, first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        state
        headRefName
        baseRefName
        createdAt
        mergedAt
        updatedAt
        labels(first: 30) { nodes { name } }
        comments(last: 100) { nodes { body createdAt } }
      }
    }
  }
}`;

function parseParentRef(raw: unknown): Ref | null {
  const o = objOrNull(raw, "issue.parent");
  if (o === null) return null;
  const r = obj(field(o, "repository"), "issue.parent.repository");
  return {
    repo: {
      owner: str(field(obj(field(r, "owner"), "issue.parent.owner"), "login"), "issue.parent.owner.login"),
      name: str(field(r, "name"), "issue.parent.repository.name"),
    },
    number: num(field(o, "number"), "issue.parent.number"),
  };
}

function parseComments(raw: unknown): StatsCommentSnapshot[] {
  const conn = obj(raw, "comments");
  return arr(field(conn, "nodes"), "comments.nodes").map((c) => {
    const co = obj(c, "comment");
    return {
      body: str(field(co, "body"), "comment.body"),
      createdAt: str(field(co, "createdAt"), "comment.createdAt"),
    };
  });
}

function parseLabels(raw: unknown): string[] {
  const conn = obj(raw, "labels");
  return arr(field(conn, "nodes"), "labels.nodes").map((l) => str(field(obj(l, "label"), "name"), "label.name"));
}

function parseIssueNode(repo: Repo, raw: unknown): StatsIssueSnapshot {
  const n = obj(raw, "issue");
  const st = str(field(n, "state"), "issue.state");
  return {
    ref: { repo, number: num(field(n, "number"), "issue.number") },
    state: st === "OPEN" ? "OPEN" : "CLOSED",
    createdAt: str(field(n, "createdAt"), "issue.createdAt"),
    closedAt: strOrNull(field(n, "closedAt"), "issue.closedAt"),
    updatedAt: str(field(n, "updatedAt"), "issue.updatedAt"),
    labels: parseLabels(field(n, "labels")),
    parent: parseParentRef(field(n, "parent")),
    comments: parseComments(field(n, "comments")),
  };
}

function parsePrNode(repo: Repo, raw: unknown): StatsPrSnapshot {
  const n = obj(raw, "pr");
  const st = str(field(n, "state"), "pr.state");
  const state: "OPEN" | "CLOSED" | "MERGED" = st === "OPEN" ? "OPEN" : st === "MERGED" ? "MERGED" : "CLOSED";
  return {
    ref: { repo, number: num(field(n, "number"), "pr.number") },
    state,
    headRefName: str(field(n, "headRefName"), "pr.headRefName"),
    baseRefName: str(field(n, "baseRefName"), "pr.baseRefName"),
    createdAt: str(field(n, "createdAt"), "pr.createdAt"),
    mergedAt: strOrNull(field(n, "mergedAt"), "pr.mergedAt"),
    updatedAt: str(field(n, "updatedAt"), "pr.updatedAt"),
    labels: parseLabels(field(n, "labels")),
    comments: parseComments(field(n, "comments")),
  };
}

async function loadRepoStatsLive(repo: Repo, sinceIso: string): Promise<RepoStatsSnapshot> {
  const issueByNum = new Map<number, StatsIssueSnapshot>();
  const sinceMs = Date.parse(sinceIso);

  const loadIssuesPages = async (query: string, extraVars: Record<string, string | number | null>) => {
    let cursor: string | null = null;
    for (;;) {
      const data = obj(await graphql(query, { owner: repo.owner, name: repo.name, cursor, ...extraVars }), "repoStatsIssues");
      const repoObj = objOrNull(field(data, "repository"), "repository");
      if (repoObj === null) throw new EnvError(`repository ${repoKey(repo)} not found`);
      const conn = obj(field(repoObj, "issues"), "issues");
      for (const raw of arr(field(conn, "nodes"), "issues.nodes")) {
        const parsed = parseIssueNode(repo, raw);
        issueByNum.set(parsed.ref.number, parsed);
      }
      const pageInfo = obj(field(conn, "pageInfo"), "issues.pageInfo");
      if (!bool(field(pageInfo, "hasNextPage"), "issues.hasNextPage")) break;
      cursor = strOrNull(field(pageInfo, "endCursor"), "issues.endCursor");
      if (cursor === null) break;
    }
  };

  await Promise.all([
    loadIssuesPages(REPO_STATS_OPEN_ISSUES_QUERY, {}),
    loadIssuesPages(REPO_STATS_RECENT_ISSUES_QUERY, { since: sinceIso }),
  ]);

  const prByNum = new Map<number, StatsPrSnapshot>();

  let openCursor: string | null = null;
  for (;;) {
    const data = obj(
      await graphql(REPO_STATS_OPEN_PRS_QUERY, { owner: repo.owner, name: repo.name, cursor: openCursor }),
      "repoStatsOpenPrs",
    );
    const repoObj = objOrNull(field(data, "repository"), "repository");
    if (repoObj === null) throw new EnvError(`repository ${repoKey(repo)} not found`);
    const conn = obj(field(repoObj, "pullRequests"), "pullRequests");
    for (const raw of arr(field(conn, "nodes"), "pullRequests.nodes")) {
      const parsed = parsePrNode(repo, raw);
      if (isManagedPrSnapshot(parsed)) prByNum.set(parsed.ref.number, parsed);
    }
    const pageInfo = obj(field(conn, "pageInfo"), "pullRequests.pageInfo");
    if (!bool(field(pageInfo, "hasNextPage"), "pullRequests.hasNextPage")) break;
    openCursor = strOrNull(field(pageInfo, "endCursor"), "pullRequests.endCursor");
    if (openCursor === null) break;
  }

  let closedCursor: string | null = null;
  for (;;) {
    const data = obj(
      await graphql(REPO_STATS_RECENT_CLOSED_PRS_QUERY, { owner: repo.owner, name: repo.name, cursor: closedCursor }),
      "repoStatsClosedPrs",
    );
    const repoObj = objOrNull(field(data, "repository"), "repository");
    if (repoObj === null) throw new EnvError(`repository ${repoKey(repo)} not found`);
    const conn = obj(field(repoObj, "pullRequests"), "pullRequests");
    const nodes = arr(field(conn, "nodes"), "pullRequests.nodes");
    let reachedOlder = false;
    for (const raw of nodes) {
      const parsed = parsePrNode(repo, raw);
      const updatedMs = parseTs(parsed.updatedAt);
      if (updatedMs !== null && updatedMs < sinceMs) {
        reachedOlder = true;
        break;
      }
      if (isManagedPrSnapshot(parsed)) prByNum.set(parsed.ref.number, parsed);
    }
    if (reachedOlder) break;
    const pageInfo = obj(field(conn, "pageInfo"), "pullRequests.pageInfo");
    if (!bool(field(pageInfo, "hasNextPage"), "pullRequests.hasNextPage")) break;
    closedCursor = strOrNull(field(pageInfo, "endCursor"), "pullRequests.endCursor");
    if (closedCursor === null) break;
  }

  return {
    issues: [...issueByNum.values()],
    prs: [...prByNum.values()],
  };
}

const LIVE_STATS_DEPS: StatsDeps = {
  currentRepo: async () => (await checkoutAt(process.cwd())).repo,
  discoverReposForOwner: discoverStatsReposForOwner,
  loadRepoStats: loadRepoStatsLive,
};

export async function collectDeliveryStats(
  options: DeliveryStatsOptions = {},
  depsOverride?: Partial<StatsDeps>,
): Promise<DeliveryStatsReport> {
  const nowMs = options.now ?? Date.now();
  const { sinceMs, sinceIso } = parseSinceWindow(options.since, nowMs);
  const deps: StatsDeps = { ...LIVE_STATS_DEPS, ...depsOverride };
  const normalizedOwners = (options.owners ?? []).map(normalizeOwnerArg);
  const targetRepos = await resolveScopeRepos(options, {
    currentRepo: deps.currentRepo,
    discoverReposForOwner: (owner) => deps.discoverReposForOwner(owner, sinceIso),
  });
  const conductorDir = options.conductorDir === undefined ? defaultConductorDir() : options.conductorDir;

  const [snapshots, conductorTelemetry] = await Promise.all([
    Promise.all(targetRepos.map(async (repo) => ({ repo, snap: await deps.loadRepoStats(repo, sinceIso) }))),
    readConductorHistorySummary(conductorDir, {
      sinceMs,
      nowMs,
      repos: targetRepos,
      owners: normalizedOwners,
    }),
  ]);

  const allRootLeadTimes: number[] = [];
  const allTransitCycleTimes: number[] = [];
  const byRepo: RepoDeliveryStats[] = [];

  let totalRootsClosed = 0;
  let totalDeliveryPrsMerged = 0;
  let totalTransitPrsMerged = 0;
  let totalOpenBacklogRoots = 0;
  let totalOpenInFlightPrs = 0;
  let totalDiffReviewFails = 0;
  let totalEvidenceReviewFails = 0;
  let totalQueueConflicts = 0;
  let totalQueueEvictions = 0;

  for (const { repo, snap } of snapshots) {
    let rootsClosed = 0;
    let deliveryPrsMerged = 0;
    let transitPrsMerged = 0;
    let openBacklogRoots = 0;
    let openInFlightPrs = 0;
    let diffReviewFails = 0;
    let evidenceReviewFails = 0;
    let queueConflicts = 0;
    let queueEvictions = 0;
    const repoRootLeadTimes: number[] = [];
    const repoTransitCycleTimes: number[] = [];

    for (const issue of snap.issues) {
      if (!hasGhcLabel(issue.labels)) continue;
      if (issue.parent === null) {
        if (issue.state === "OPEN") {
          openBacklogRoots += 1;
        } else if (issue.state === "CLOSED") {
          const closedMs = parseTs(issue.closedAt);
          if (closedMs !== null && closedMs >= sinceMs && closedMs <= nowMs) {
            rootsClosed += 1;
            const createdMs = parseTs(issue.createdAt);
            if (createdMs !== null) {
              const mins = Math.max(0, (closedMs - createdMs) / 60_000);
              repoRootLeadTimes.push(mins);
              allRootLeadTimes.push(mins);
            }
          }
        }
      }
      for (const c of issue.comments) {
        const cMs = parseTs(c.createdAt);
        if (cMs === null || cMs < sinceMs || cMs > nowMs) continue;
        const r = classifyCommentRework(c.body);
        if (r.diffReviewFail) diffReviewFails += 1;
        if (r.evidenceReviewFail) evidenceReviewFails += 1;
        if (r.queueConflict) queueConflicts += 1;
        if (r.queueEviction) queueEvictions += 1;
      }
    }

    for (const pr of snap.prs) {
      if (!isManagedPrSnapshot(pr)) continue;
      const isTransit = pr.headRefName.startsWith("tree/");
      if (pr.state === "OPEN") {
        openInFlightPrs += 1;
      } else if (pr.state === "MERGED") {
        const mergedMs = parseTs(pr.mergedAt);
        if (mergedMs !== null && mergedMs >= sinceMs && mergedMs <= nowMs) {
          if (isTransit) {
            transitPrsMerged += 1;
            const createdMs = parseTs(pr.createdAt);
            if (createdMs !== null) {
              const mins = Math.max(0, (mergedMs - createdMs) / 60_000);
              repoTransitCycleTimes.push(mins);
              allTransitCycleTimes.push(mins);
            }
          } else {
            deliveryPrsMerged += 1;
          }
        }
      }
      for (const c of pr.comments) {
        const cMs = parseTs(c.createdAt);
        if (cMs === null || cMs < sinceMs || cMs > nowMs) continue;
        const r = classifyCommentRework(c.body);
        if (r.diffReviewFail) diffReviewFails += 1;
        if (r.evidenceReviewFail) evidenceReviewFails += 1;
        if (r.queueConflict) queueConflicts += 1;
        if (r.queueEviction) queueEvictions += 1;
      }
    }

    totalRootsClosed += rootsClosed;
    totalDeliveryPrsMerged += deliveryPrsMerged;
    totalTransitPrsMerged += transitPrsMerged;
    totalOpenBacklogRoots += openBacklogRoots;
    totalOpenInFlightPrs += openInFlightPrs;
    totalDiffReviewFails += diffReviewFails;
    totalEvidenceReviewFails += evidenceReviewFails;
    totalQueueConflicts += queueConflicts;
    totalQueueEvictions += queueEvictions;

    byRepo.push({
      repo: repoKey(repo),
      rootsClosed,
      deliveryPrsMerged,
      transitPrsMerged,
      openBacklogRoots,
      openInFlightPrs,
      rootLeadTime: computeCycleTimeStats(repoRootLeadTimes),
      transitCycleTime: computeCycleTimeStats(repoTransitCycleTimes),
      rework: {
        diffReviewFails,
        evidenceReviewFails,
        queueConflicts,
        queueEvictions,
      },
    });
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    since: sinceIso,
    repos: targetRepos.map(repoKey),
    totals: {
      rootsClosed: totalRootsClosed,
      deliveryPrsMerged: totalDeliveryPrsMerged,
      transitPrsMerged: totalTransitPrsMerged,
      openBacklogRoots: totalOpenBacklogRoots,
      openInFlightPrs: totalOpenInFlightPrs,
      rootLeadTime: computeCycleTimeStats(allRootLeadTimes),
      transitCycleTime: computeCycleTimeStats(allTransitCycleTimes),
      rework: {
        diffReviewFails: totalDiffReviewFails,
        evidenceReviewFails: totalEvidenceReviewFails,
        queueConflicts: totalQueueConflicts,
        queueEvictions: totalQueueEvictions,
      },
    },
    byRepo,
    conductorTelemetry,
  };
}
