import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Claim, listClaims } from "./claim.ts";
import { checkoutAt } from "./git.ts";
import {
  type CheckState,
  hasGhcLabel,
  issueState,
  KEEPALIVE_MARKER,
  MERGE_QUEUE_LABELS,
} from "./github.ts";
import { arr, bool, field, num, numOrNull, type Obj, obj, objOrNull, str, strOrNull } from "./json.ts";
import { EnvError, graphql, UsageError } from "./proc.ts";
import { parseRef, parseRepo, type Ref, type Repo, refKey, repoKey, sameRef, treeBranch } from "./ref.ts";

export type RadarAnomalyKind =
  | "orphan_transit_pr"
  | "conflicting_pr"
  | "failed_or_cancelled_checks"
  | "queued_check_stalled"
  | "queue_action_required"
  | "queue_lease_expiring"
  | "dangling_open_issue";

export type RadarAnomaly = {
  readonly kind: RadarAnomalyKind;
  readonly repo: string;
  readonly ref: string;
  readonly url: string;
  readonly title: string;
  readonly summary: string;
  readonly ageMinutes: number | null;
};

export type RadarReport = {
  readonly scannedAt: string;
  readonly repos: readonly string[];
  readonly openManagedIssues: number;
  readonly openManagedPrs: number;
  readonly activeConductorRoots: readonly string[];
  readonly claims: readonly Claim[];
  readonly anomalies: readonly RadarAnomaly[];
};

export type RadarOptions = {
  readonly owners?: readonly string[];
  readonly repos?: readonly string[];
  readonly staleMinutes?: number;
  readonly leaseMinutes?: number;
  readonly conductorDir?: string | null;
  readonly now?: number;
};

export type RadarCheckSnapshot = {
  readonly name: string;
  readonly state: CheckState;
  readonly conclusion: string | null;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
};

export type RadarIssueSnapshot = {
  readonly ref: Ref;
  readonly title: string;
  readonly url: string;
  readonly state: "OPEN" | "CLOSED";
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly labels: readonly string[];
  readonly parent: Ref | null;
  readonly subIssues: readonly { readonly ref: Ref; readonly state: "OPEN" | "CLOSED" }[];
};

export type RadarPrSnapshot = {
  readonly ref: Ref;
  readonly title: string;
  readonly url: string;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly isDraft: boolean;
  readonly body: string;
  readonly headRefName: string;
  readonly baseRefName: string;
  readonly defaultBranch: string;
  readonly mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly headCommittedAt: string | null;
  readonly labels: readonly string[];
  readonly closingIssues: readonly Ref[];
  readonly checks: readonly RadarCheckSnapshot[];
  readonly latestKeepaliveAt: string | null;
};

export type RepoInFlightSnapshot = {
  readonly defaultBranch: string;
  readonly issues: readonly RadarIssueSnapshot[];
  readonly prs: readonly RadarPrSnapshot[];
  readonly claims: readonly Claim[];
};

export type RadarDeps = {
  readonly currentRepo: () => Promise<Repo>;
  readonly discoverReposForOwner: (owner: string) => Promise<readonly Repo[]>;
  readonly loadRepoInFlight: (repo: Repo) => Promise<RepoInFlightSnapshot>;
  readonly getIssueState: (ref: Ref) => Promise<"OPEN" | "CLOSED" | null>;
  readonly isProcessAlive: (pid: number) => boolean;
};

export const DEFAULT_STALE_MINUTES = 60;
export const DEFAULT_LEASE_MINUTES = 75;

const OWNER_RE = /^[A-Za-z0-9_.-]+$/;
const TREE_FIRST_LINE_RE = /^Tree\s+(\S+)\s*$/;
const CLOSES_FIRST_LINE_RE = /^(?:Closes|Fixes|Resolves)\s+([^\s（(,，;；。]+)/i;
const TERMINAL_AGENDA_STATUSES = new Set(["completed", "stopped", "blocked", "awaiting_human", "paused"]);

export function defaultConductorDir(): string {
  const xdg = process.env.XDG_STATE_HOME;
  const base = xdg !== undefined && xdg.trim() !== "" ? xdg.trim() : join(homedir(), ".local", "state");
  return join(base, "tally-conductor");
}

export function normalizeOwnerArg(raw: string): string {
  const trimmed = raw.trim();
  if (!OWNER_RE.test(trimmed)) {
    throw new UsageError(`--owner ${raw}：无效的 GitHub owner 名称`);
  }
  return trimmed;
}

export function parseRepoArg(raw: string): Repo {
  const parsed = parseRepo(raw);
  if (parsed === null) {
    throw new UsageError(`--repo ${raw}：格式应为 owner/repo`);
  }
  return parsed;
}

export function dedupeAndSortRepos(repos: readonly Repo[]): Repo[] {
  const byKey = new Map<string, Repo>();
  for (const r of repos) {
    const k = repoKey(r).toLowerCase();
    if (!byKey.has(k)) byKey.set(k, r);
  }
  return [...byKey.values()].sort((a, b) => repoKey(a).toLowerCase().localeCompare(repoKey(b).toLowerCase()));
}

export function isProcessAliveDefault(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function parseTimestamp(iso: string | null | undefined): number | null {
  if (iso === null || iso === undefined || iso.trim() === "") return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function maxTimestamp(...values: readonly (string | null | undefined)[]): number | null {
  let best: number | null = null;
  for (const v of values) {
    const ms = parseTimestamp(v);
    if (ms !== null && (best === null || ms > best)) best = ms;
  }
  return best;
}

function minutesSince(tsMs: number | null, nowMs: number): number | null {
  if (tsMs === null) return null;
  return Math.max(0, Math.floor((nowMs - tsMs) / 60_000));
}

function hasLabel(labels: readonly string[], target: string): boolean {
  const lower = target.toLowerCase();
  return labels.some((l) => l.toLowerCase() === lower);
}

export function isManagedPrSnapshot(pr: {
  readonly labels: readonly string[];
  readonly headRefName: string;
  readonly baseRefName: string;
}): boolean {
  return hasGhcLabel(pr.labels) || pr.headRefName.startsWith("tree/") || pr.baseRefName.startsWith("tree/");
}

function firstNonEmptyLine(body: string): string | null {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== "") return trimmed;
  }
  return null;
}

function resolveTransitRootRef(pr: RadarPrSnapshot, knownRepos: readonly Repo[]): Ref | null {
  const first = firstNonEmptyLine(pr.body);
  if (first !== null) {
    const treeMatch = TREE_FIRST_LINE_RE.exec(first);
    if (treeMatch?.[1] !== undefined) {
      const parsed = parseRef(treeMatch[1], pr.ref.repo);
      if (parsed !== null) return parsed;
    }
  }
  for (const candidate of pr.closingIssues) {
    if (treeBranch(candidate).toLowerCase() === pr.headRefName.toLowerCase()) return candidate;
  }
  const branchMatch = /^tree\/(.+)-(\d+)$/.exec(pr.headRefName);
  if (branchMatch === null) return null;
  const slug = branchMatch[1] as string;
  const number = Number(branchMatch[2]);
  if (!Number.isInteger(number) || number <= 0) return null;
  const candidates: Repo[] = [pr.ref.repo, ...knownRepos];
  for (const r of candidates) {
    if (`${r.owner}-${r.name}`.toLowerCase() === slug.toLowerCase()) {
      return { repo: r, number };
    }
  }
  const ownerPrefix = `${pr.ref.repo.owner}-`;
  if (slug.toLowerCase().startsWith(ownerPrefix.toLowerCase()) && slug.length > ownerPrefix.length) {
    return {
      repo: { owner: pr.ref.repo.owner, name: slug.slice(ownerPrefix.length) },
      number,
    };
  }
  const dash = slug.indexOf("-");
  if (dash > 0 && dash < slug.length - 1) {
    return {
      repo: { owner: slug.slice(0, dash), name: slug.slice(dash + 1) },
      number,
    };
  }
  return null;
}

function extractRootKeyFromJson(raw: string): { readonly pid: number | null; readonly rootKey: string | null; readonly status: string | null } {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const pid = typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null;
    const rootKey = typeof parsed.rootKey === "string" && parsed.rootKey.trim() !== "" ? parsed.rootKey.trim() : null;
    const status = typeof parsed.status === "string" && parsed.status.trim() !== "" ? parsed.status.trim() : null;
    return { pid, rootKey, status };
  } catch {
    return { pid: null, rootKey: null, status: null };
  }
}

export async function readActiveConductorRoots(
  conductorDir: string | null,
  isProcessAlive: (pid: number) => boolean = isProcessAliveDefault,
): Promise<readonly string[]> {
  if (conductorDir === null || conductorDir.trim() === "") return [];
  const activeByLower = new Map<string, string>();
  const deadLower = new Set<string>();
  const agendasPath = join(conductorDir, "agendas");
  const agendaEntries = await readdir(agendasPath, { withFileTypes: true }).catch(() => []);
  for (const entry of agendaEntries) {
    if (!entry.isDirectory()) continue;
    const dir = join(agendasPath, entry.name);
    const [pidRaw, lockRaw, stateRaw] = await Promise.all([
      readFile(join(dir, "daemon.pid"), "utf8").catch(() => null),
      readFile(join(dir, "daemon.lock"), "utf8").catch(() => null),
      readFile(join(dir, "state.json"), "utf8").catch(() => null),
    ]);
    const pidInfo = pidRaw !== null ? extractRootKeyFromJson(pidRaw) : { pid: null, rootKey: null, status: null };
    const lockInfo = lockRaw !== null ? extractRootKeyFromJson(lockRaw) : { pid: null, rootKey: null, status: null };
    const stateInfo = stateRaw !== null ? extractRootKeyFromJson(stateRaw) : { pid: null, rootKey: null, status: null };
    const rootKey = pidInfo.rootKey ?? lockInfo.rootKey ?? stateInfo.rootKey;
    const pid = pidInfo.pid ?? lockInfo.pid;
    if (rootKey === null) continue;
    const lower = rootKey.toLowerCase();
    if (stateInfo.status !== null && TERMINAL_AGENDA_STATUSES.has(stateInfo.status)) {
      deadLower.add(lower);
      continue;
    }
    if (pid !== null) {
      if (isProcessAlive(pid)) {
        activeByLower.set(lower, rootKey);
      } else {
        deadLower.add(lower);
      }
    }
  }
  const poolRaw = await readFile(join(conductorDir, "pool.json"), "utf8").catch(() => null);
  if (poolRaw !== null) {
    try {
      const parsed = JSON.parse(poolRaw) as { entries?: unknown };
      if (Array.isArray(parsed.entries)) {
        for (const item of parsed.entries) {
          if (typeof item !== "object" || item === null) continue;
          const rec = item as Record<string, unknown>;
          if (rec.status !== "running") continue;
          if (typeof rec.rootKey !== "string" || rec.rootKey.trim() === "") continue;
          const rootKey = rec.rootKey.trim();
          const lower = rootKey.toLowerCase();
          if (deadLower.has(lower) || activeByLower.has(lower)) continue;
          if (typeof rec.pid === "number" && Number.isInteger(rec.pid) && rec.pid > 0) {
            if (isProcessAlive(rec.pid)) activeByLower.set(lower, rootKey);
          } else if (agendaEntries.length === 0) {
            activeByLower.set(lower, rootKey);
          }
        }
      }
    } catch {}
  }
  return [...activeByLower.values()].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
}

const OWNER_DISCOVER_QUERY = `
query($qIssues: String!, $qGhcPrs: String!, $qTreeHeadPrs: String!, $qTreeBasePrs: String!) {
  issues: search(type: ISSUE, query: $qIssues, first: 100) {
    nodes { ... on Issue { repository { nameWithOwner isArchived } } }
  }
  ghcPrs: search(type: ISSUE, query: $qGhcPrs, first: 100) {
    nodes { ... on PullRequest { repository { nameWithOwner isArchived } } }
  }
  treeHeadPrs: search(type: ISSUE, query: $qTreeHeadPrs, first: 100) {
    nodes { ... on PullRequest { repository { nameWithOwner isArchived } } }
  }
  treeBasePrs: search(type: ISSUE, query: $qTreeBasePrs, first: 100) {
    nodes { ... on PullRequest { repository { nameWithOwner isArchived } } }
  }
}`;

function collectSearchRepos(conn: Obj, out: Repo[]): void {
  const nodes = arr(field(conn, "nodes"), "search.nodes");
  for (const raw of nodes) {
    const node = objOrNull(raw, "search.node");
    if (node === null) continue;
    const repoObj = objOrNull(field(node, "repository"), "search.node.repository");
    if (repoObj === null) continue;
    if (bool(field(repoObj, "isArchived"), "repository.isArchived")) continue;
    const nameWithOwner = str(field(repoObj, "nameWithOwner"), "repository.nameWithOwner");
    const parsed = parseRepo(nameWithOwner);
    if (parsed !== null) out.push(parsed);
  }
}

export async function discoverOpenInFlightReposForOwner(owner: string): Promise<readonly Repo[]> {
  const data = obj(
    await graphql(OWNER_DISCOVER_QUERY, {
      qIssues: `user:${owner} is:open is:issue label:ghc`,
      qGhcPrs: `user:${owner} is:open is:pr label:ghc`,
      qTreeHeadPrs: `user:${owner} is:open is:pr head:tree/`,
      qTreeBasePrs: `user:${owner} is:open is:pr base:tree/`,
    }),
    "ownerDiscover",
  );
  const found: Repo[] = [];
  for (const key of ["issues", "ghcPrs", "treeHeadPrs", "treeBasePrs"] as const) {
    collectSearchRepos(obj(field(data, key), `ownerDiscover.${key}`), found);
  }
  return dedupeAndSortRepos(found);
}

const REPO_INFLIGHT_ISSUES_QUERY = `
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    issues(states: [OPEN], labels: ["ghc"], first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        url
        state
        createdAt
        updatedAt
        labels(first: 20) { nodes { name } }
        parent { number repository { name owner { login } } }
        subIssues(first: 50) { nodes { number state repository { name owner { login } } } }
      }
    }
  }
}`;

const REPO_INFLIGHT_PRS_QUERY = `
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    pullRequests(states: [OPEN], first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        url
        state
        isDraft
        body
        headRefName
        baseRefName
        mergeable
        createdAt
        updatedAt
        labels(first: 30) { nodes { name } }
        closingIssuesReferences(first: 30) { nodes { number repository { name owner { login } } } }
        comments(last: 50) { nodes { body createdAt } }
        commits(last: 1) {
          nodes {
            commit {
              committedDate
              statusCheckRollup {
                contexts(last: 100) {
                  nodes {
                    __typename
                    ... on CheckRun {
                      databaseId
                      name
                      status
                      conclusion
                      startedAt
                      completedAt
                      checkSuite { createdAt workflowRun { workflow { name } } }
                    }
                    ... on StatusContext {
                      context
                      state
                      createdAt
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

function parseGraphRef(o: Obj, what: string): Ref {
  const r = obj(field(o, "repository"), what);
  const owner = str(field(obj(field(r, "owner"), what), "login"), what);
  const name = str(field(r, "name"), what);
  const number = num(field(o, "number"), what);
  return { repo: { owner, name }, number };
}

function checkRunStateFromRaw(status: string, conclusion: string | null): CheckState {
  if (status !== "COMPLETED") return "pending";
  return conclusion === "SUCCESS" || conclusion === "NEUTRAL" || conclusion === "SKIPPED" ? "success" : "failure";
}

function statusContextStateFromRaw(state: string): CheckState {
  if (state === "SUCCESS") return "success";
  return state === "PENDING" || state === "EXPECTED" ? "pending" : "failure";
}

type RadarRollupEntry = {
  readonly kind: "CheckRun" | "StatusContext";
  readonly key: string;
  readonly check: RadarCheckSnapshot;
  readonly databaseId: number | null;
  readonly timestamp: string | null;
};

function parseRadarRollupChecks(nodes: readonly unknown[]): readonly RadarCheckSnapshot[] {
  const latest = new Map<string, RadarRollupEntry>();
  for (const raw of nodes) {
    const o = objOrNull(raw, "check");
    if (o === null) continue;
    const t = str(field(o, "__typename"), "check.__typename");
    let entry: RadarRollupEntry;
    if (t === "CheckRun") {
      const name = str(field(o, "name"), "check.name");
      const suite = objOrNull(field(o, "checkSuite"), "check.checkSuite");
      const run = suite === null ? null : objOrNull(field(suite, "workflowRun"), "check.checkSuite.workflowRun");
      const workflow = run === null ? null : objOrNull(field(run, "workflow"), "check.checkSuite.workflowRun.workflow");
      const workflowName = workflow === null ? null : strOrNull(field(workflow, "name"), "check.workflow.name");
      const suiteCreatedAt = suite === null ? null : strOrNull(field(suite, "createdAt"), "check.checkSuite.createdAt");
      const startedAt = strOrNull(field(o, "startedAt"), "check.startedAt");
      const completedAt = strOrNull(field(o, "completedAt"), "check.completedAt");
      const status = str(field(o, "status"), "check.status");
      const conclusion = strOrNull(field(o, "conclusion"), "check.conclusion");
      entry = {
        kind: "CheckRun",
        key: `CheckRun\0${workflowName ?? ""}\0${name}`,
        check: {
          name,
          state: checkRunStateFromRaw(status, conclusion),
          conclusion,
          startedAt: startedAt ?? suiteCreatedAt,
          completedAt,
        },
        databaseId: numOrNull(field(o, "databaseId"), "check.databaseId"),
        timestamp: startedAt ?? completedAt ?? suiteCreatedAt,
      };
    } else if (t === "StatusContext") {
      const name = str(field(o, "context"), "status.context");
      const state = str(field(o, "state"), "status.state");
      const createdAt = strOrNull(field(o, "createdAt"), "status.createdAt");
      entry = {
        kind: "StatusContext",
        key: `StatusContext\0${name}`,
        check: {
          name,
          state: statusContextStateFromRaw(state),
          conclusion: state,
          startedAt: createdAt,
          completedAt: state === "PENDING" || state === "EXPECTED" ? null : createdAt,
        },
        databaseId: null,
        timestamp: createdAt,
      };
    } else {
      continue;
    }
    const prev = latest.get(entry.key);
    if (prev === undefined) {
      latest.set(entry.key, entry);
      continue;
    }
    let replace = true;
    if (prev.kind === "CheckRun" && entry.kind === "CheckRun" && prev.databaseId !== null && entry.databaseId !== null) {
      replace = entry.databaseId >= prev.databaseId;
    } else if (prev.timestamp !== null && entry.timestamp !== null) {
      replace = entry.timestamp >= prev.timestamp;
    }
    if (replace) latest.set(entry.key, entry);
  }
  return [...latest.values()].map((e) => e.check);
}

async function loadRepoInFlightLive(repo: Repo): Promise<RepoInFlightSnapshot> {
  let defaultBranch = "main";
  let hasCommits = false;
  const issues: RadarIssueSnapshot[] = [];
  let issueCursor: string | null = null;
  for (;;) {
    const data = obj(
      await graphql(REPO_INFLIGHT_ISSUES_QUERY, { owner: repo.owner, name: repo.name, cursor: issueCursor }),
      "repoInFlightIssues",
    );
    const repoObj = objOrNull(field(data, "repository"), "repository");
    if (repoObj === null) throw new EnvError(`repository ${repoKey(repo)} not found`);
    const defRef = objOrNull(field(repoObj, "defaultBranchRef"), "defaultBranchRef");
    if (defRef !== null) defaultBranch = str(field(defRef, "name"), "defaultBranchRef.name");
    hasCommits = defRef !== null;
    const conn = obj(field(repoObj, "issues"), "issues");
    for (const raw of arr(field(conn, "nodes"), "issues.nodes")) {
      const n = obj(raw, "issue");
      const labelsConn = obj(field(n, "labels"), "issue.labels");
      const labels = arr(field(labelsConn, "nodes"), "issue.labels.nodes").map((l) => str(field(obj(l, "label"), "name"), "label.name"));
      const parentObj = objOrNull(field(n, "parent"), "issue.parent");
      const subsConn = objOrNull(field(n, "subIssues"), "issue.subIssues");
      const subNodes = subsConn === null ? [] : arr(field(subsConn, "nodes"), "issue.subIssues.nodes");
      const subIssues = subNodes.map((s) => {
        const so = obj(s, "subIssue");
        const st = str(field(so, "state"), "subIssue.state");
        return {
          ref: parseGraphRef(so, "subIssue"),
          state: st === "OPEN" ? ("OPEN" as const) : ("CLOSED" as const),
        };
      });
      issues.push({
        ref: { repo, number: num(field(n, "number"), "issue.number") },
        title: str(field(n, "title"), "issue.title"),
        url: str(field(n, "url"), "issue.url"),
        state: str(field(n, "state"), "issue.state") === "OPEN" ? "OPEN" : "CLOSED",
        createdAt: str(field(n, "createdAt"), "issue.createdAt"),
        updatedAt: str(field(n, "updatedAt"), "issue.updatedAt"),
        labels,
        parent: parentObj === null ? null : parseGraphRef(parentObj, "issue.parent"),
        subIssues,
      });
    }
    const pageInfo = obj(field(conn, "pageInfo"), "issues.pageInfo");
    if (!bool(field(pageInfo, "hasNextPage"), "issues.hasNextPage")) break;
    issueCursor = strOrNull(field(pageInfo, "endCursor"), "issues.endCursor");
    if (issueCursor === null) break;
  }

  const prs: RadarPrSnapshot[] = [];
  let prCursor: string | null = null;
  for (;;) {
    const data = obj(
      await graphql(REPO_INFLIGHT_PRS_QUERY, { owner: repo.owner, name: repo.name, cursor: prCursor }),
      "repoInFlightPrs",
    );
    const repoObj = objOrNull(field(data, "repository"), "repository");
    if (repoObj === null) throw new EnvError(`repository ${repoKey(repo)} not found`);
    const defRef = objOrNull(field(repoObj, "defaultBranchRef"), "defaultBranchRef");
    if (defRef !== null) defaultBranch = str(field(defRef, "name"), "defaultBranchRef.name");
    const conn = obj(field(repoObj, "pullRequests"), "pullRequests");
    for (const raw of arr(field(conn, "nodes"), "pullRequests.nodes")) {
      const n = obj(raw, "pr");
      const labelsConn = obj(field(n, "labels"), "pr.labels");
      const labels = arr(field(labelsConn, "nodes"), "pr.labels.nodes").map((l) => str(field(obj(l, "label"), "name"), "label.name"));
      const headRefName = str(field(n, "headRefName"), "pr.headRefName");
      const baseRefName = str(field(n, "baseRefName"), "pr.baseRefName");
      const mergeableRaw = str(field(n, "mergeable"), "pr.mergeable");
      const mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" =
        mergeableRaw === "MERGEABLE" || mergeableRaw === "CONFLICTING" ? mergeableRaw : "UNKNOWN";
      const closingConn = obj(field(n, "closingIssuesReferences"), "pr.closingIssuesReferences");
      const closingIssues = arr(field(closingConn, "nodes"), "pr.closingIssuesReferences.nodes").map((c) =>
        parseGraphRef(obj(c, "closingIssue"), "closingIssue"),
      );
      const commentsConn = obj(field(n, "comments"), "pr.comments");
      let latestKeepaliveAt: string | null = null;
      for (const cRaw of arr(field(commentsConn, "nodes"), "pr.comments.nodes")) {
        const co = obj(cRaw, "comment");
        const cBody = str(field(co, "body"), "comment.body");
        if (!cBody.includes(KEEPALIVE_MARKER)) continue;
        const cAt = str(field(co, "createdAt"), "comment.createdAt");
        if (latestKeepaliveAt === null || cAt > latestKeepaliveAt) latestKeepaliveAt = cAt;
      }
      const commitsConn = obj(field(n, "commits"), "pr.commits");
      const lastCommitNode = arr(field(commitsConn, "nodes"), "pr.commits.nodes").at(-1);
      let headCommittedAt: string | null = null;
      let checks: readonly RadarCheckSnapshot[] = [];
      if (lastCommitNode !== undefined) {
        const commit = obj(field(obj(lastCommitNode, "commitNode"), "commit"), "commit");
        headCommittedAt = strOrNull(field(commit, "committedDate"), "commit.committedDate");
        const rollup = objOrNull(field(commit, "statusCheckRollup"), "statusCheckRollup");
        if (rollup !== null) {
          const ctxNodes = arr(field(obj(field(rollup, "contexts"), "contexts"), "nodes"), "contexts.nodes");
          checks = parseRadarRollupChecks(ctxNodes);
        }
      }
      prs.push({
        ref: { repo, number: num(field(n, "number"), "pr.number") },
        title: str(field(n, "title"), "pr.title"),
        url: str(field(n, "url"), "pr.url"),
        state: "OPEN",
        isDraft: bool(field(n, "isDraft"), "pr.isDraft"),
        body: str(field(n, "body"), "pr.body"),
        headRefName,
        baseRefName,
        defaultBranch,
        mergeable,
        createdAt: str(field(n, "createdAt"), "pr.createdAt"),
        updatedAt: str(field(n, "updatedAt"), "pr.updatedAt"),
        headCommittedAt,
        labels,
        closingIssues,
        checks,
        latestKeepaliveAt,
      });
    }
    const pageInfo = obj(field(conn, "pageInfo"), "pullRequests.pageInfo");
    if (!bool(field(pageInfo, "hasNextPage"), "pullRequests.hasNextPage")) break;
    prCursor = strOrNull(field(pageInfo, "endCursor"), "pullRequests.endCursor");
    if (prCursor === null) break;
  }

  return { defaultBranch, issues, prs, claims: hasCommits ? await listClaims(repo) : [] };
}

const LIVE_RADAR_DEPS: RadarDeps = {
  currentRepo: async () => (await checkoutAt(process.cwd())).repo,
  discoverReposForOwner: discoverOpenInFlightReposForOwner,
  loadRepoInFlight: loadRepoInFlightLive,
  getIssueState: async (ref) => {
    try {
      return await issueState(ref);
    } catch {
      return null;
    }
  },
  isProcessAlive: isProcessAliveDefault,
};

function prAssociatedWithRoot(pr: RadarPrSnapshot, root: RadarIssueSnapshot, branch: string): boolean {
  if (pr.headRefName.toLowerCase() === branch.toLowerCase()) return true;
  if (pr.baseRefName.toLowerCase() === branch.toLowerCase()) return true;
  if (pr.closingIssues.some((c) => sameRef(c, root.ref))) return true;
  for (const sub of root.subIssues) {
    if (pr.closingIssues.some((c) => sameRef(c, sub.ref))) return true;
  }
  const first = firstNonEmptyLine(pr.body);
  if (first !== null) {
    const treeMatch = TREE_FIRST_LINE_RE.exec(first);
    if (treeMatch?.[1] !== undefined) {
      const parsed = parseRef(treeMatch[1], pr.ref.repo);
      if (parsed !== null && sameRef(parsed, root.ref)) return true;
    }
    const closeMatch = CLOSES_FIRST_LINE_RE.exec(first);
    if (closeMatch?.[1] !== undefined) {
      const parsed = parseRef(closeMatch[1], pr.ref.repo);
      if (parsed !== null) {
        if (sameRef(parsed, root.ref)) return true;
        if (root.subIssues.some((s) => sameRef(s.ref, parsed))) return true;
      }
    }
  }
  return false;
}

export async function resolveScopeRepos(
  options: { readonly owners?: readonly string[]; readonly repos?: readonly string[] },
  deps: Pick<RadarDeps, "currentRepo" | "discoverReposForOwner">,
): Promise<Repo[]> {
  const owners = (options.owners ?? []).map(normalizeOwnerArg);
  const explicitRepos = (options.repos ?? []).map(parseRepoArg);
  if (owners.length === 0 && explicitRepos.length === 0) {
    return [await deps.currentRepo()];
  }
  const discovered: Repo[] = [...explicitRepos];
  for (const owner of owners) {
    const ownerRepos = await deps.discoverReposForOwner(owner);
    discovered.push(...ownerRepos);
  }
  return dedupeAndSortRepos(discovered);
}

export async function scanInFlightRadar(
  options: RadarOptions = {},
  depsOverride?: Partial<RadarDeps>,
): Promise<RadarReport> {
  const staleMinutes = options.staleMinutes ?? DEFAULT_STALE_MINUTES;
  const leaseMinutes = options.leaseMinutes ?? DEFAULT_LEASE_MINUTES;
  if (!Number.isFinite(staleMinutes) || staleMinutes <= 0) {
    throw new UsageError("--stale-minutes 必须是正数分钟");
  }
  if (!Number.isFinite(leaseMinutes) || leaseMinutes <= 0) {
    throw new UsageError("--lease-minutes 必须是正数分钟");
  }
  const nowMs = options.now ?? Date.now();
  const deps: RadarDeps = { ...LIVE_RADAR_DEPS, ...depsOverride };
  const conductorDir = options.conductorDir === undefined ? defaultConductorDir() : options.conductorDir;
  const [targetRepos, activeConductorRoots] = await Promise.all([
    resolveScopeRepos(options, deps),
    readActiveConductorRoots(conductorDir, deps.isProcessAlive),
  ]);
  const activeConductorSet = new Set(activeConductorRoots.map((k) => k.toLowerCase()));

  const snapshots = await Promise.all(targetRepos.map((repo) => deps.loadRepoInFlight(repo)));
  const allOpenIssues: RadarIssueSnapshot[] = [];
  const allOpenManagedPrs: RadarPrSnapshot[] = [];
  const openIssueStateByKey = new Map<string, "OPEN" | "CLOSED">();

  for (const snap of snapshots) {
    for (const issue of snap.issues) {
      if (issue.state !== "OPEN" || !hasGhcLabel(issue.labels)) continue;
      allOpenIssues.push(issue);
      openIssueStateByKey.set(refKey(issue.ref).toLowerCase(), "OPEN");
    }
    for (const pr of snap.prs) {
      if (pr.state !== "OPEN" || !isManagedPrSnapshot(pr)) continue;
      allOpenManagedPrs.push(pr);
    }
  }

  const remoteIssueStateCache = new Map<string, "OPEN" | "CLOSED" | null>();
  const getAuthoritativeIssueState = async (ref: Ref): Promise<"OPEN" | "CLOSED" | null> => {
    const key = refKey(ref).toLowerCase();
    const localKnown = openIssueStateByKey.get(key);
    if (localKnown !== undefined) return localKnown;
    if (remoteIssueStateCache.has(key)) return remoteIssueStateCache.get(key) ?? null;
    const state = await deps.getIssueState(ref);
    remoteIssueStateCache.set(key, state);
    return state;
  };

  const anomalies: RadarAnomaly[] = [];

  for (const pr of allOpenManagedPrs) {
    const prRepoKey = repoKey(pr.ref.repo);
    const prRefKey = refKey(pr.ref);
    const isTransitPr = pr.headRefName.startsWith("tree/");
    const isTransitToDefault = isTransitPr && pr.baseRefName === pr.defaultBranch;
    const prActivityMs = maxTimestamp(pr.headCommittedAt, pr.updatedAt);
    const prActivityAge = minutesSince(prActivityMs, nowMs);
    const prUpdatedAge = minutesSince(parseTimestamp(pr.updatedAt), nowMs);

    if (pr.mergeable === "CONFLICTING") {
      anomalies.push({
        kind: "conflicting_pr",
        repo: prRepoKey,
        ref: prRefKey,
        url: pr.url,
        title: pr.title,
        summary: `PR 存在合并冲突（${pr.headRefName} -> ${pr.baseRefName}）`,
        ageMinutes: prActivityAge,
      });
    }

    if (hasLabel(pr.labels, MERGE_QUEUE_LABELS.actionRequired)) {
      anomalies.push({
        kind: "queue_action_required",
        repo: prRepoKey,
        ref: prRefKey,
        url: pr.url,
        title: pr.title,
        summary: `PR 带有 ${MERGE_QUEUE_LABELS.actionRequired} 标签，已退队等待人工或自动恢复`,
        ageMinutes: prUpdatedAge,
      });
    }

    if (hasLabel(pr.labels, MERGE_QUEUE_LABELS.preparing) && hasLabel(pr.labels, MERGE_QUEUE_LABELS.processing)) {
      const leaseActivityMs = maxTimestamp(pr.headCommittedAt, pr.latestKeepaliveAt) ?? parseTimestamp(pr.updatedAt);
      const leaseAge = minutesSince(leaseActivityMs, nowMs);
      if (leaseAge !== null && leaseAge >= leaseMinutes) {
        anomalies.push({
          kind: "queue_lease_expiring",
          repo: prRepoKey,
          ref: prRefKey,
          url: pr.url,
          title: pr.title,
          summary: `持锁中转 PR 距最近活跃/keepalive 已 ${leaseAge} 分钟（阈值 ${leaseMinutes} 分钟），临近租约上限`,
          ageMinutes: leaseAge,
        });
      }
    }

    const activeChecks = pr.checks.filter((c) => !c.name.startsWith("evidence/"));
    const pendingChecks = activeChecks.filter((c) => c.state === "pending");
    const stalledPending: { readonly name: string; readonly age: number }[] = [];
    for (const c of pendingChecks) {
      const startMs = parseTimestamp(c.startedAt) ?? parseTimestamp(pr.headCommittedAt) ?? parseTimestamp(pr.updatedAt);
      const age = minutesSince(startMs, nowMs);
      if (age !== null && age >= staleMinutes) {
        stalledPending.push({ name: c.name, age });
      }
    }
    if (stalledPending.length > 0) {
      const maxAge = Math.max(...stalledPending.map((s) => s.age));
      anomalies.push({
        kind: "queued_check_stalled",
        repo: prRepoKey,
        ref: prRefKey,
        url: pr.url,
        title: pr.title,
        summary: `检查长时间排队/未完成（${stalledPending.map((s) => s.name).join("、")}，已 ${maxAge} 分钟）`,
        ageMinutes: maxAge,
      });
    }

    if (isTransitPr) {
      const rootRef = resolveTransitRootRef(pr, targetRepos);
      const rootKey = rootRef === null ? null : refKey(rootRef);
      const rootActive = rootKey !== null && activeConductorSet.has(rootKey.toLowerCase());

      if (isTransitToDefault) {
        const failedChecks = activeChecks.filter((c) => c.state === "failure");
        if (failedChecks.length > 0) {
          const hasPending = pendingChecks.length > 0;
          const staleReached = prActivityAge !== null && prActivityAge >= staleMinutes;
          if (staleReached || (!hasPending && !rootActive)) {
            anomalies.push({
              kind: "failed_or_cancelled_checks",
              repo: prRepoKey,
              ref: prRefKey,
              url: pr.url,
              title: pr.title,
              summary: `中转 PR 存在失败/取消检查（${failedChecks.map((c) => c.name).join("、")}）`,
              ageMinutes: prActivityAge,
            });
          }
        }
      }

      const rootState = rootRef === null ? null : await getAuthoritativeIssueState(rootRef);
      if (rootState === "CLOSED") {
        anomalies.push({
          kind: "orphan_transit_pr",
          repo: prRepoKey,
          ref: prRefKey,
          url: pr.url,
          title: pr.title,
          summary: `中转 PR 对应的根 issue ${rootKey} 已在 GitHub 关闭，但中转 PR 仍保持 OPEN`,
          ageMinutes: prActivityAge,
        });
      } else if (!rootActive && prActivityAge !== null && prActivityAge >= staleMinutes) {
        anomalies.push({
          kind: "orphan_transit_pr",
          repo: prRepoKey,
          ref: prRefKey,
          url: pr.url,
          title: pr.title,
          summary: `中转 PR 无活跃本地 conductor 守护进程且已静默 ${prActivityAge} 分钟（阈值 ${staleMinutes} 分钟）`,
          ageMinutes: prActivityAge,
        });
      }
    }
  }

  for (const issue of allOpenIssues) {
    if (issue.parent !== null) continue;
    const issueRefKey = refKey(issue.ref);
    if (activeConductorSet.has(issueRefKey.toLowerCase())) continue;
    const branch = treeBranch(issue.ref);
    const hasAssociatedPr = allOpenManagedPrs.some((pr) => prAssociatedWithRoot(pr, issue, branch));
    if (hasAssociatedPr) continue;
    const updatedAge = minutesSince(parseTimestamp(issue.updatedAt), nowMs);
    if (updatedAge !== null && updatedAge >= staleMinutes) {
      anomalies.push({
        kind: "dangling_open_issue",
        repo: repoKey(issue.ref.repo),
        ref: issueRefKey,
        url: issue.url,
        title: issue.title,
        summary: `受管根 issue 无开放关联 PR、无活跃 conductor 且已静默 ${updatedAge} 分钟（阈值 ${staleMinutes} 分钟）`,
        ageMinutes: updatedAge,
      });
    }
  }

  anomalies.sort((a, b) => {
    const repoCmp = a.repo.toLowerCase().localeCompare(b.repo.toLowerCase());
    if (repoCmp !== 0) return repoCmp;
    const refCmp = a.ref.toLowerCase().localeCompare(b.ref.toLowerCase());
    if (refCmp !== 0) return refCmp;
    return a.kind.localeCompare(b.kind);
  });

  return {
    scannedAt: new Date(nowMs).toISOString(),
    repos: targetRepos.map(repoKey),
    openManagedIssues: allOpenIssues.length,
    openManagedPrs: allOpenManagedPrs.length,
    activeConductorRoots,
    claims: snapshots.flatMap((snap) => snap.claims),
    anomalies,
  };
}
