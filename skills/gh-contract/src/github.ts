// GitHub reads and writes through `gh`. Every response is parsed here into the shapes the checks use.

import { tmpdir } from "node:os";
import { arr, bool, field, num, numOrNull, type Obj, obj, objOrNull, str, strOrNull } from "./json.ts";
import { EnvError, ghJson, graphql, run, runOk } from "./proc.ts";
import { type Ref, type Repo, repoKey, sameRepo } from "./ref.ts";

export type Comment = {
  readonly id: number;
  readonly author: string;
  readonly body: string;
  readonly createdAt: string;
  readonly url: string;
};

export type IssueData = {
  readonly ref: Ref;
  readonly nodeId: string;
  readonly title: string;
  readonly state: "OPEN" | "CLOSED";
  readonly stateReason: string | null;
  readonly body: string;
  readonly createdAt: string;
  readonly bodyRev: string;
  readonly url: string;
  readonly parent: Ref | null;
  readonly subIssues: readonly { ref: Ref; state: "OPEN" | "CLOSED"; title: string }[];
  readonly comments: readonly Comment[];
  readonly labels?: readonly string[];
};

export const GHC_LABEL = "ghc";

export function hasGhcLabel(labels: readonly string[] | undefined): boolean {
  return labels?.some((l) => l.toLowerCase() === GHC_LABEL) === true;
}

export const BUG_LABEL = "bug";

export function hasBugLabel(labels: readonly string[] | undefined): boolean {
  return labels?.some((l) => l.toLowerCase() === BUG_LABEL) === true;
}

export async function ensureLabel(
  repo: Repo,
  name: string,
  color = "0e8a16",
  description = "Managed by ghc contract checks",
): Promise<void> {
  const r = await run(
    ["gh", "api", "-X", "POST", `repos/${repoKey(repo)}/labels`, "--input", "-"],
    { stdin: JSON.stringify({ name, color, description }) },
  );
  if (r.code === 0) return;
  const text = `${r.stderr}\n${r.stdout}`;
  if (/already_exists/i.test(text) || /HTTP 422/.test(text)) return;
  const detail = r.stderr.trim() || r.stdout.trim() || `(exit ${r.code}，无输出)`;
  throw new EnvError(`ensure label ${name}: ${detail}`);
}

export const MERGE_QUEUE_LABELS = {
  preparing: "merge-queue: preparing",
  ready: "merge-queue: ready",
  processing: "merge-queue: processing",
  actionRequired: "merge-queue: action-required",
} as const;

export const KEEPALIVE_MARKER = "<!-- merge-queue:keepalive -->";

export type MergeQueueMode = "native" | "label" | "direct";

export type PrQueueSnapshot = {
  readonly state: PrData["state"];
  readonly headRefOid: string;
  readonly mergeable: PrData["mergeable"];
  readonly isInMergeQueue: boolean;
  readonly mergeQueueState: string | null;
  readonly labels: readonly string[];
  readonly latestComment: Comment | null;
};

export type PrData = {
  readonly ref: Ref;
  readonly nodeId?: string;
  readonly title: string;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly isDraft: boolean;
  readonly body: string;
  readonly url: string;
  readonly headRefOid: string;
  readonly headTreeOid?: string | null;
  readonly headRefName: string;
  readonly headRepo: Repo | null;
  readonly baseRefName: string;
  readonly baseRefOid: string;
  readonly mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  readonly mergeStateStatus?: string;
  readonly headCommittedAt?: string;
  readonly defaultBranch: string;
  readonly checks: readonly Check[];
  readonly closingIssues: readonly Ref[];
  readonly files: readonly string[];
  readonly commits: readonly string[];
  readonly comments: readonly Comment[];
  readonly labels?: readonly string[];
  readonly isMergeQueueEnabled?: boolean;
  readonly isInMergeQueue?: boolean;
  readonly mergeQueueEntryState?: string | null;
  readonly autoMergeEnabled?: boolean;
};

export type CheckState = "success" | "pending" | "failure";
export type Check = { readonly name: string; readonly state: CheckState };

function checkRunState(status: string, conclusion: string | null): CheckState {
  if (status !== "COMPLETED") return "pending";
  return conclusion === "SUCCESS" || conclusion === "NEUTRAL" || conclusion === "SKIPPED" ? "success" : "failure";
}

function statusState(state: string): CheckState {
  if (state === "SUCCESS") return "success";
  return state === "PENDING" || state === "EXPECTED" ? "pending" : "failure";
}

type RollupEntry =
  | {
      readonly kind: "CheckRun";
      readonly key: string;
      readonly check: Check;
      readonly databaseId: number | null;
      readonly timestamp: string | null;
    }
  | {
      readonly kind: "StatusContext";
      readonly key: string;
      readonly check: Check;
      readonly timestamp: string | null;
    };

function workflowNameOf(o: Obj): string | null {
  const suite = objOrNull(field(o, "checkSuite"), "check.checkSuite");
  const run = suite === null ? null : objOrNull(field(suite, "workflowRun"), "check.checkSuite.workflowRun");
  const workflow = run === null ? null : objOrNull(field(run, "workflow"), "check.checkSuite.workflowRun.workflow");
  return workflow === null ? null : strOrNull(field(workflow, "name"), "check.checkSuite.workflowRun.workflow.name");
}

function parseRollupEntry(o: Obj): RollupEntry {
  const t = str(field(o, "__typename"), "check.__typename");
  if (t === "CheckRun") {
    const name = str(field(o, "name"), "check.name");
    const workflow = workflowNameOf(o);
    const startedAt = strOrNull(field(o, "startedAt"), "check.startedAt");
    const completedAt = strOrNull(field(o, "completedAt"), "check.completedAt");
    return {
      kind: "CheckRun",
      key: `CheckRun\0${workflow ?? ""}\0${name}`,
      check: {
        name,
        state: checkRunState(str(field(o, "status"), "check.status"), strOrNull(field(o, "conclusion"), "check.conclusion")),
      },
      databaseId: numOrNull(field(o, "databaseId"), "check.databaseId"),
      timestamp: startedAt ?? completedAt,
    };
  }
  if (t === "StatusContext") {
    const name = str(field(o, "context"), "status.context");
    return {
      kind: "StatusContext",
      key: `StatusContext\0${name}`,
      check: { name, state: statusState(str(field(o, "state"), "status.state")) },
      timestamp: strOrNull(field(o, "createdAt"), "status.createdAt"),
    };
  }
  throw new EnvError(`unexpected check type ${t}`);
}

function supersedes(prev: RollupEntry, next: RollupEntry): boolean {
  if (prev.kind === "CheckRun" && next.kind === "CheckRun") {
    if (prev.databaseId !== null && next.databaseId !== null) return next.databaseId >= prev.databaseId;
  }
  if (prev.timestamp !== null && next.timestamp !== null) return next.timestamp >= prev.timestamp;
  return true;
}

export function parseRollupChecks(nodes: readonly unknown[]): readonly Check[] {
  const latest = new Map<string, RollupEntry>();
  for (const raw of nodes) {
    const entry = parseRollupEntry(obj(raw, "check"));
    const prev = latest.get(entry.key);
    if (prev === undefined || supersedes(prev, entry)) latest.set(entry.key, entry);
  }
  return [...latest.values()].map((e) => e.check);
}

function rollupOf(core: Obj): {
  readonly head: string | null;
  readonly committedDate: string | null;
  readonly treeOid: string | null;
  readonly checks: readonly Check[];
} {
  const last = arr(field(obj(field(core, "commits"), "commits"), "nodes"), "commits").at(-1);
  if (last === undefined) return { head: null, committedDate: null, treeOid: null, checks: [] };
  const commit = obj(field(obj(last, "c"), "commit"), "commit");
  const head = strOrNull(field(commit, "oid"), "commit.oid");
  const committedDate = strOrNull(field(commit, "committedDate"), "commit.committedDate");
  const tree = objOrNull(field(commit, "tree"), "commit.tree");
  const treeOid = tree === null ? null : strOrNull(field(tree, "oid"), "commit.tree.oid");
  const rollup = objOrNull(field(commit, "statusCheckRollup"), "rollup");
  const nodes = rollup === null ? [] : arr(field(obj(field(rollup, "contexts"), "contexts"), "nodes"), "contexts");
  return { head, committedDate, treeOid, checks: parseRollupChecks(nodes) };
}

const PAGE = "pageInfo { hasNextPage endCursor }";

function repoOf(o: Obj, what: string): Repo {
  const r = obj(field(o, "repository"), what);
  return { owner: str(field(obj(field(r, "owner"), what), "login"), what), name: str(field(r, "name"), what) };
}

function refOf(o: Obj, what: string): Ref {
  return { repo: repoOf(o, what), number: num(field(o, "number"), what) };
}

function state2(v: unknown, what: string): "OPEN" | "CLOSED" {
  const s = str(v, what);
  if (s !== "OPEN" && s !== "CLOSED") throw new EnvError(`${what}: unexpected state ${s}`);
  return s;
}

function parseComment(n: unknown): Comment {
  const o = obj(n, "comment");
  const author = objOrNull(field(o, "author"), "comment.author");
  return {
    id: num(field(o, "databaseId"), "comment.databaseId"),
    author: author === null ? "ghost" : str(field(author, "login"), "comment.author.login"),
    body: str(field(o, "body"), "comment.body"),
    createdAt: str(field(o, "createdAt"), "comment.createdAt"),
    url: str(field(o, "url"), "comment.url"),
  };
}

async function paginateAfter(
  initial: Obj,
  query: string,
  vars: Record<string, string | number | null>,
  pick: (data: unknown) => Obj,
  gql: typeof graphql = graphql,
): Promise<unknown[]> {
  const out: unknown[] = [...arr(field(initial, "nodes"), "nodes")];
  let page = obj(field(initial, "pageInfo"), "pageInfo");
  while (bool(field(page, "hasNextPage"), "hasNextPage")) {
    const after = str(field(page, "endCursor"), "endCursor");
    const conn = pick(await gql(query, { ...vars, after }));
    out.push(...arr(field(conn, "nodes"), "nodes"));
    page = obj(field(conn, "pageInfo"), "pageInfo");
  }
  return out;
}

const node = (data: unknown, kind: "issue" | "pullRequest"): Obj =>
  obj(field(obj(field(obj(data, "data"), "repository"), "repository"), kind), kind);

export async function objectKind(ref: Ref): Promise<"Issue" | "PullRequest"> {
  const data = await graphql(
    "query($o:String!,$n:String!,$num:Int!){repository(owner:$o,name:$n){issueOrPullRequest(number:$num){__typename}}}",
    { o: ref.repo.owner, n: ref.repo.name, num: ref.number },
  );
  const io = objOrNull(field(obj(field(obj(data, "data"), "repository"), "repository"), "issueOrPullRequest"), "issueOrPullRequest");
  if (io === null) throw new EnvError(`${repoKey(ref.repo)}#${ref.number} not found`);
  const t = str(field(io, "__typename"), "__typename");
  if (t !== "Issue" && t !== "PullRequest") throw new EnvError(`unexpected type ${t}`);
  return t;
}

const COMMENT_FIELDS = "nodes { databaseId author { login } body createdAt url }";

export async function issueState(
  ref: Ref,
  deps?: { readonly ghJson?: typeof ghJson },
): Promise<"OPEN" | "CLOSED"> {
  const fetchJson = deps?.ghJson ?? ghJson;
  const data = obj(await fetchJson(["api", `/repos/${repoKey(ref.repo)}/issues/${ref.number}`]), "issue");
  return state2(str(field(data, "state"), "issue.state").toUpperCase(), "issue.state");
}

export async function getIssue(
  ref: Ref,
  deps?: { readonly graphql?: typeof graphql },
): Promise<IssueData> {
  const gql = deps?.graphql ?? graphql;
  const v = { o: ref.repo.owner, n: ref.repo.name, num: ref.number };
  const core = node(
    await gql(
      `query($o:String!,$n:String!,$num:Int!){repository(owner:$o,name:$n){issue(number:$num){
        id title state stateReason body createdAt lastEditedAt url
        labels(first:100){ nodes { name } }
        parent { number repository { name owner { login } } }
        comments(first:100){ ${PAGE} ${COMMENT_FIELDS} }
        subIssues(first:100){ ${PAGE} nodes { number state title repository { name owner { login } } } }
      }}}`,
      v,
    ),
    "issue",
  );
  const comments = await paginateAfter(
    obj(field(core, "comments"), "comments"),
    `query($o:String!,$n:String!,$num:Int!,$after:String){repository(owner:$o,name:$n){issue(number:$num){
      comments(first:100, after:$after){ ${PAGE} ${COMMENT_FIELDS} } }}}`,
    v,
    (d) => obj(field(node(d, "issue"), "comments"), "comments"),
    gql,
  );
  const subs = await paginateAfter(
    obj(field(core, "subIssues"), "subIssues"),
    `query($o:String!,$n:String!,$num:Int!,$after:String){repository(owner:$o,name:$n){issue(number:$num){
      subIssues(first:100, after:$after){ ${PAGE} nodes { number state title repository { name owner { login } } } } }}}`,
    v,
    (d) => obj(field(node(d, "issue"), "subIssues"), "subIssues"),
    gql,
  );
  const parent = objOrNull(field(core, "parent"), "parent");
  const createdAt = str(field(core, "createdAt"), "createdAt");
  const labelNodes = arr(field(obj(field(core, "labels"), "labels"), "nodes"), "labels.nodes");
  const labels = labelNodes.map((n) => str(field(obj(n, "label"), "name"), "label.name"));
  return {
    ref,
    nodeId: str(field(core, "id"), "id"),
    title: str(field(core, "title"), "title"),
    state: state2(field(core, "state"), "state"),
    stateReason: strOrNull(field(core, "stateReason"), "stateReason"),
    body: str(field(core, "body"), "body"),
    createdAt,
    bodyRev: strOrNull(field(core, "lastEditedAt"), "lastEditedAt") ?? createdAt,
    url: str(field(core, "url"), "url"),
    parent: parent === null ? null : refOf(parent, "parent"),
    subIssues: subs.map((s) => {
      const o = obj(s, "subIssue");
      return { ref: refOf(o, "subIssue"), state: state2(field(o, "state"), "subIssue.state"), title: str(field(o, "title"), "subIssue.title") };
    }),
    comments: comments.map(parseComment),
    labels,
  };
}

export async function getPr(
  ref: Ref,
  deps?: { readonly graphql?: typeof graphql },
): Promise<PrData> {
  const gql = deps?.graphql ?? graphql;
  const v = { o: ref.repo.owner, n: ref.repo.name, num: ref.number };
  const core = node(
    await gql(
      `query($o:String!,$n:String!,$num:Int!){repository(owner:$o,name:$n){pullRequest(number:$num){
        id title state isDraft body url headRefOid headRefName baseRefName baseRefOid mergeable mergeStateStatus
        isMergeQueueEnabled isInMergeQueue mergeQueueEntry { state } autoMergeRequest { mergeMethod }
        labels(first:100){ nodes { name } }
        headRepository { name owner { login } }
        repository { defaultBranchRef { name } }
        commits(last:1){ nodes { commit { oid committedDate tree { oid } statusCheckRollup { contexts(last:100){ nodes { __typename
          ... on CheckRun { databaseId name status conclusion startedAt completedAt checkSuite { workflowRun { workflow { name } } } }
          ... on StatusContext { context state createdAt } } } } } } }
        closingIssuesReferences(first:100){ ${PAGE} nodes { number repository { name owner { login } } } }
        files(first:100){ ${PAGE} nodes { path } }
        allCommits: commits(first:100){ ${PAGE} nodes { commit { oid } } }
        comments(first:100){ ${PAGE} ${COMMENT_FIELDS} }
      }}}`,
      v,
    ),
    "pullRequest",
  );
  const pick = (k: string) => (d: unknown) => obj(field(node(d, "pullRequest"), k), k);
  const closing = await paginateAfter(
    obj(field(core, "closingIssuesReferences"), "closingIssuesReferences"),
    `query($o:String!,$n:String!,$num:Int!,$after:String){repository(owner:$o,name:$n){pullRequest(number:$num){
      closingIssuesReferences(first:100, after:$after){ ${PAGE} nodes { number repository { name owner { login } } } } }}}`,
    v,
    pick("closingIssuesReferences"),
    gql,
  );
  const files = await paginateAfter(
    obj(field(core, "files"), "files"),
    `query($o:String!,$n:String!,$num:Int!,$after:String){repository(owner:$o,name:$n){pullRequest(number:$num){
      files(first:100, after:$after){ ${PAGE} nodes { path } } }}}`,
    v,
    pick("files"),
    gql,
  );
  const commits = await paginateAfter(
    obj(field(core, "allCommits") ?? field(core, "commits"), "commits"),
    `query($o:String!,$n:String!,$num:Int!,$after:String){repository(owner:$o,name:$n){pullRequest(number:$num){
      commits(first:100, after:$after){ ${PAGE} nodes { commit { oid } } } }}}`,
    v,
    pick("commits"),
    gql,
  );
  const comments = await paginateAfter(
    obj(field(core, "comments"), "comments"),
    `query($o:String!,$n:String!,$num:Int!,$after:String){repository(owner:$o,name:$n){pullRequest(number:$num){
      comments(first:100, after:$after){ ${PAGE} ${COMMENT_FIELDS} } }}}`,
    v,
    pick("comments"),
    gql,
  );
  const state = str(field(core, "state"), "state");
  if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") throw new EnvError(`unexpected PR state ${state}`);
  const mergeable = str(field(core, "mergeable"), "mergeable");
  if (mergeable !== "MERGEABLE" && mergeable !== "CONFLICTING" && mergeable !== "UNKNOWN") throw new EnvError(`unexpected mergeable ${mergeable}`);
  const mergeStateStatus = strOrNull(field(core, "mergeStateStatus"), "mergeStateStatus");
  const headRepo = objOrNull(field(core, "headRepository"), "headRepository");
  const rollup = rollupOf(core);
  const checks = rollup.checks;
  const defaultRef = objOrNull(field(obj(field(core, "repository"), "repository"), "defaultBranchRef"), "defaultBranchRef");
  const labelNodes = arr(field(obj(field(core, "labels"), "labels"), "nodes"), "labels.nodes");
  const labels = labelNodes.map((n) => str(field(obj(n, "label"), "name"), "label.name"));
  const isMergeQueueEnabled = bool(field(core, "isMergeQueueEnabled"), "isMergeQueueEnabled");
  const isInMergeQueue = bool(field(core, "isInMergeQueue"), "isInMergeQueue");
  const mqEntry = objOrNull(field(core, "mergeQueueEntry"), "mergeQueueEntry");
  const mergeQueueEntryState = mqEntry === null ? null : str(field(mqEntry, "state"), "mergeQueueEntry.state");
  const autoMergeEnabled = objOrNull(field(core, "autoMergeRequest"), "autoMergeRequest") !== null;
  return {
    ref,
    nodeId: str(field(core, "id"), "id"),
    title: str(field(core, "title"), "title"),
    state,
    isDraft: bool(field(core, "isDraft"), "isDraft"),
    body: str(field(core, "body"), "body"),
    url: str(field(core, "url"), "url"),
    headRefOid: str(field(core, "headRefOid"), "headRefOid"),
    headTreeOid: rollup.treeOid,
    headRefName: str(field(core, "headRefName"), "headRefName"),
    headRepo:
      headRepo === null
        ? null
        : { owner: str(field(obj(field(headRepo, "owner"), "owner"), "login"), "owner"), name: str(field(headRepo, "name"), "name") },
    baseRefName: str(field(core, "baseRefName"), "baseRefName"),
    baseRefOid: str(field(core, "baseRefOid"), "baseRefOid"),
    mergeable,
    ...(mergeStateStatus !== null ? { mergeStateStatus } : {}),
    ...(rollup.committedDate !== null ? { headCommittedAt: rollup.committedDate } : {}),
    defaultBranch: defaultRef === null ? "" : str(field(defaultRef, "name"), "defaultBranchRef.name"),
    checks,
    closingIssues: closing.map((c) => refOf(obj(c, "closing"), "closing")),
    files: files.map((f) => str(field(obj(f, "file"), "path"), "file.path")),
    commits: commits.map((c) => str(field(obj(field(obj(c, "c"), "commit"), "commit"), "oid"), "oid")),
    comments: comments.map(parseComment),
    labels,
    isMergeQueueEnabled,
    isInMergeQueue,
    mergeQueueEntryState,
    autoMergeEnabled,
  };
}

export type MergedPr = { readonly ref: Ref; readonly body: string; readonly headRefOid: string; readonly mergeCommit: string; readonly mergedAt: string };

/** PRs merged into `base` (GitHub also marks a PR merged when another PR merges its head commit). */
export async function mergedPrsInto(repo: Repo, base: string): Promise<MergedPr[]> {
  return mergedPrs(repo, ["--base", base]);
}

export async function mergedPrsFrom(repo: Repo, head: string): Promise<MergedPr[]> {
  return mergedPrs(repo, ["--head", head]);
}

async function mergedPrs(repo: Repo, branchFilter: readonly string[]): Promise<MergedPr[]> {
  const rows = arr(
    await ghJson(["pr", "list", "--repo", repoKey(repo), ...branchFilter, "--state", "merged", "--limit", "500", "--json", "number,body,headRefOid,mergeCommit,mergedAt"]),
    "prs",
  );
  return rows.map((r) => {
    const o = obj(r, "pr");
    return {
      ref: { repo, number: num(field(o, "number"), "pr.number") },
      body: str(field(o, "body"), "pr.body"),
      headRefOid: str(field(o, "headRefOid"), "pr.headRefOid"),
      mergeCommit: str(field(obj(field(o, "mergeCommit"), "pr.mergeCommit"), "oid"), "pr.mergeCommit.oid"),
      mergedAt: str(field(o, "mergedAt"), "pr.mergedAt"),
    };
  });
}

/** PRs whose head branch is `head`, in the given state. */
export async function prsFrom(repo: Repo, head: string, state: "open" | "merged"): Promise<Ref[]> {
  const rows = arr(await ghJson(["pr", "list", "--repo", repoKey(repo), "--head", head, "--state", state, "--json", "number"]), "prs");
  return rows.map((r) => ({ repo, number: num(field(obj(r, "pr"), "number"), "pr.number") }));
}

const verifiedRepos = new Set<string>();

async function ensureRepoExistsOn404(repo: Repo): Promise<void> {
  const key = repoKey(repo);
  if (verifiedRepos.has(key)) return;
  const check = await run(["gh", "api", `repos/${key}`, "--jq", ".id"]);
  if (check.code === 0) {
    verifiedRepos.add(key);
    return;
  }
  if (/HTTP 404/.test(check.stderr)) throw new EnvError(`仓库 ${key} 不存在或当前 token 无权限访问`);
  const detail = check.stderr.trim() || check.stdout.trim() || `(exit ${check.code}，无输出)`;
  throw new EnvError(`无法检查仓库 ${key}：${detail}`);
}

/** Tip of a remote branch, or null when it does not exist. */
export async function branchHead(repo: Repo, branch: string): Promise<string | null> {
  const r = await run(["gh", "api", `repos/${repoKey(repo)}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, "--jq", ".object.sha"]);
  if (r.code === 0) return r.stdout.trim();
  if (/HTTP 404/.test(r.stderr)) {
    await ensureRepoExistsOn404(repo);
    return null;
  }
  const detail = r.stderr.trim() || r.stdout.trim() || `(exit ${r.code}，无输出)`;
  throw new EnvError(`branch ${branch}: ${detail}`);
}

export async function compareDiff(repo: Repo, base: string, head: string): Promise<string> {
  return runOk(["gh", "api", `repos/${repoKey(repo)}/compare/${base}...${head}`, "-H", "Accept: application/vnd.github.diff"]);
}

export async function compareCommitSubjects(repo: Repo, head: string): Promise<readonly string[]> {
  const base = await repoDefaultBranch(repo);
  const rows = arr(
    await ghJson(["api", `repos/${repoKey(repo)}/compare/${base}...${head}`, "--jq", '[.commits[].commit.message | split("\\n")[0]]']),
    "compare.commits",
  );
  return rows.map((x) => str(x, "compare.commit.subject"));
}

export async function repoDefaultBranch(repo: Repo): Promise<string> {
  const res = obj(await ghJson(["api", `repos/${repoKey(repo)}`, "--jq", "{branch: .default_branch}"]), "repo");
  return str(field(res, "branch"), "repo.default_branch");
}

export type PrChecks = { readonly head: string; readonly checks: readonly Check[] };

export async function prChecks(ref: Ref): Promise<PrChecks> {
  const core = node(
    await graphql(
      `query($o:String!,$n:String!,$num:Int!){repository(owner:$o,name:$n){pullRequest(number:$num){
        commits(last:1){ nodes { commit { oid tree { oid } statusCheckRollup { contexts(last:100){ nodes { __typename
          ... on CheckRun { databaseId name status conclusion startedAt completedAt checkSuite { workflowRun { workflow { name } } } }
          ... on StatusContext { context state createdAt } } } } } } }
      }}}`,
      { o: ref.repo.owner, n: ref.repo.name, num: ref.number },
    ),
    "pullRequest",
  );
  const rollup = rollupOf(core);
  return { head: rollup.head ?? "", checks: rollup.checks };
}

export type PrState = {
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly headRefOid: string;
  readonly baseRefName: string;
  readonly defaultBranch: string;
};

export async function prState(ref: Ref): Promise<PrState> {
  const data = await graphql(
    `query($o:String!,$n:String!,$num:Int!){repository(owner:$o,name:$n){pullRequest(number:$num){state headRefOid baseRefName}
      defaultBranchRef{name}}}`,
    { o: ref.repo.owner, n: ref.repo.name, num: ref.number },
  );
  const core = node(data, "pullRequest");
  const state = str(field(core, "state"), "state");
  if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") throw new EnvError(`unexpected PR state ${state}`);
  const repoObj = obj(field(obj(data, "data"), "repository"), "repository");
  const def = objOrNull(field(repoObj, "defaultBranchRef"), "defaultBranchRef");
  return {
    state,
    headRefOid: str(field(core, "headRefOid"), "headRefOid"),
    baseRefName: str(field(core, "baseRefName"), "baseRefName"),
    defaultBranch: def === null ? "" : str(field(def, "name"), "defaultBranchRef.name"),
  };
}

export async function squashMerge(ref: Ref, head: string): Promise<{ readonly ok: boolean; readonly output: string }> {
  const r = await run(["gh", "pr", "merge", String(ref.number), "--repo", repoKey(ref.repo), "--squash", "--delete-branch", "--match-head-commit", head], { cwd: tmpdir() });
  const output = r.stderr.trim() || r.stdout.trim();
  return { ok: r.code === 0, output: r.code === 0 ? output : output || `gh pr merge exited ${r.code} with no output` };
}

/** Post a new comment on an issue or PR; returns its URL. */
export async function postComment(ref: Ref, body: string): Promise<string> {
  const res = obj(
    await ghJson(["api", "-X", "POST", `repos/${repoKey(ref.repo)}/issues/${ref.number}/comments`, "--input", "-"], JSON.stringify({ body })),
    "comment",
  );
  return str(field(res, "html_url"), "comment.html_url");
}

/** Merge base of two commits, from the compare API. */
export async function mergeBaseRemote(repo: Repo, base: string, head: string): Promise<string> {
  const res = obj(await ghJson(["api", `repos/${repoKey(repo)}/compare/${base}...${head}`, "--jq", "{sha: .merge_base_commit.sha}"]), "compare");
  return str(field(res, "sha"), "compare.merge_base_commit.sha");
}

/** True when `ancestor` is reachable from `descendant` (or equal), using the compare API. */
export async function isAncestorRemote(repo: Repo, ancestor: string, descendant: string): Promise<boolean> {
  const res = obj(await ghJson(["api", `repos/${repoKey(repo)}/compare/${ancestor}...${descendant}`, "--jq", "{status: .status}"]), "compare");
  const status = str(field(res, "status"), "compare.status");
  return status === "ahead" || status === "identical";
}

/** Paths touched between two commits; `partial` when the list may be missing some (a renamed file lists both its old and new path). */
export type Changes = { readonly kind: "all" | "partial"; readonly files: readonly string[] };

/** The compare API returns at most this many files for a range, however many changed. */
const COMPARE_FILE_LIMIT = 300;

/** Paths changed from `from` to `to` (`from` an ancestor of `to`), from the compare API. */
export async function changedFilesRemote(repo: Repo, from: string, to: string): Promise<Changes> {
  const pages = arr(await ghJson(["api", `repos/${repoKey(repo)}/compare/${from}...${to}?per_page=100`, "--paginate", "--slurp"]), "compare pages");
  const files = pages.flatMap((p) =>
    arr(field(obj(p, "compare"), "files"), "compare.files").flatMap((f) => {
      const o = obj(f, "compare.file");
      const name = str(field(o, "filename"), "compare.file.filename");
      const previous = strOrNull(field(o, "previous_filename"), "compare.file.previous_filename");
      return previous === null ? [name] : [name, previous];
    }),
  );
  return { kind: files.length >= COMPARE_FILE_LIMIT ? "partial" : "all", files };
}

/** File content at a commit, or null when the path does not exist there. */
export async function fileAt(repo: Repo, sha: string, path: string): Promise<string | null> {
  const r = await run(["gh", "api", `repos/${repoKey(repo)}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${sha}`, "-H", "Accept: application/vnd.github.raw"]);
  if (r.code === 0) return r.stdout;
  if (/HTTP 404/.test(r.stderr)) {
    await ensureRepoExistsOn404(repo);
    return null;
  }
  const detail = r.stderr.trim() || r.stdout.trim() || `(exit ${r.code}，无输出)`;
  throw new EnvError(`contents ${path}@${sha}: ${detail}`);
}

export async function repoDatabaseId(repo: Repo): Promise<number> {
  const res = obj(await ghJson(["api", `repos/${repoKey(repo)}`, "--jq", "{id: .id}"]), "repo");
  return num(field(res, "id"), "repo.id");
}

export type RepoMergeQueueDeps = {
  readonly hasLabel: (repo: Repo, label: string) => Promise<boolean>;
};

const mergeQueueModeCache = new Map<string, Exclude<MergeQueueMode, "native">>();

export function resetMergeQueueModeCache(): void {
  mergeQueueModeCache.clear();
}

const defaultRepoMergeQueueDeps: RepoMergeQueueDeps = {
  hasLabel: async (repo, label) => {
    const r = await run(["gh", "api", `repos/${repoKey(repo)}/labels/${encodeURIComponent(label)}`]);
    if (r.code === 0) return true;
    if (/HTTP 404/.test(r.stderr)) return false;
    const detail = r.stderr.trim() || r.stdout.trim() || `(exit ${r.code}，无输出)`;
    throw new EnvError(`label ${label}: ${detail}`);
  },
};

export async function repoHasLabelMergeQueue(
  repo: Repo,
  deps: RepoMergeQueueDeps = defaultRepoMergeQueueDeps,
): Promise<boolean> {
  const key = repoKey(repo);
  const cached = mergeQueueModeCache.get(key);
  if (cached !== undefined) return cached === "label";
  const mode: Exclude<MergeQueueMode, "native"> =
    (await deps.hasLabel(repo, MERGE_QUEUE_LABELS.ready)) && (await deps.hasLabel(repo, MERGE_QUEUE_LABELS.processing))
      ? "label"
      : "direct";
  mergeQueueModeCache.set(key, mode);
  return mode === "label";
}

export async function repoMergeQueueMode(
  repo: Repo,
  pr: PrData,
  deps: RepoMergeQueueDeps = defaultRepoMergeQueueDeps,
): Promise<MergeQueueMode> {
  if (pr.isMergeQueueEnabled === true) return "native";
  return (await repoHasLabelMergeQueue(repo, deps)) ? "label" : "direct";
}

export async function enqueueNativeMergeQueue(
  prNodeId: string,
  expectedHeadOid: string,
): Promise<{ readonly ok: boolean; readonly output: string }> {
  if (prNodeId === "") return { ok: false, output: "PR 缺少 GraphQL nodeId，无法加入原生 merge queue" };
  try {
    const data = await graphql(
      "mutation($id:ID!,$head:GitObjectID!){ enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head}){ mergeQueueEntry { id state } } }",
      { id: prNodeId, head: expectedHeadOid },
    );
    const payload = obj(field(obj(data, "data"), "enqueuePullRequest"), "enqueuePullRequest");
    const entry = objOrNull(field(payload, "mergeQueueEntry"), "mergeQueueEntry");
    const state = entry === null ? "QUEUED" : str(field(entry, "state"), "mergeQueueEntry.state");
    return { ok: true, output: state };
  } catch (e) {
    const output = e instanceof Error ? e.message : String(e);
    return { ok: false, output };
  }
}

export async function addLabels(ref: Ref, labels: readonly string[]): Promise<void> {
  if (labels.length === 0) return;
  await runOk(["gh", "api", "-X", "POST", `repos/${repoKey(ref.repo)}/issues/${ref.number}/labels`, "--input", "-"], {
    stdin: JSON.stringify({ labels }),
  });
}

export async function addLabel(ref: Ref, label: string): Promise<void> {
  await addLabels(ref, [label]);
}

export async function removeLabel(ref: Ref, label: string): Promise<void> {
  const r = await run(["gh", "api", "-X", "DELETE", `repos/${repoKey(ref.repo)}/issues/${ref.number}/labels/${encodeURIComponent(label)}`]);
  if (r.code === 0 || /HTTP 404/.test(r.stderr)) return;
  const detail = r.stderr.trim() || r.stdout.trim() || `(exit ${r.code}，无输出)`;
  throw new EnvError(`remove label ${label}: ${detail}`);
}

export async function prQueueSnapshot(ref: Ref): Promise<PrQueueSnapshot> {
  const core = node(
    await graphql(
      `query($o:String!,$n:String!,$num:Int!){repository(owner:$o,name:$n){pullRequest(number:$num){
        state headRefOid mergeable isInMergeQueue mergeQueueEntry { state }
        labels(first:100){ nodes { name } }
        comments(last:1){ ${COMMENT_FIELDS} }
      }}}`,
      { o: ref.repo.owner, n: ref.repo.name, num: ref.number },
    ),
    "pullRequest",
  );
  const state = str(field(core, "state"), "state");
  if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") throw new EnvError(`unexpected PR state ${state}`);
  const mergeable = str(field(core, "mergeable"), "mergeable");
  if (mergeable !== "MERGEABLE" && mergeable !== "CONFLICTING" && mergeable !== "UNKNOWN") {
    throw new EnvError(`unexpected mergeable ${mergeable}`);
  }
  const mqEntry = objOrNull(field(core, "mergeQueueEntry"), "mergeQueueEntry");
  const labelNodes = arr(field(obj(field(core, "labels"), "labels"), "nodes"), "labels.nodes");
  const commentNodes = arr(field(obj(field(core, "comments"), "comments"), "nodes"), "comments.nodes");
  const lastComment = commentNodes.at(-1);
  return {
    state,
    headRefOid: str(field(core, "headRefOid"), "headRefOid"),
    mergeable,
    isInMergeQueue: bool(field(core, "isInMergeQueue"), "isInMergeQueue"),
    mergeQueueState: mqEntry === null ? null : str(field(mqEntry, "state"), "mergeQueueEntry.state"),
    labels: labelNodes.map((n) => str(field(obj(n, "label"), "name"), "label.name")),
    latestComment: lastComment === undefined ? null : parseComment(lastComment),
  };
}

export async function prMergeable(ref: Ref): Promise<PrData["mergeable"]> {
  const core = node(
    await graphql(
      "query($o:String!,$n:String!,$num:Int!){repository(owner:$o,name:$n){pullRequest(number:$num){mergeable}}}",
      { o: ref.repo.owner, n: ref.repo.name, num: ref.number },
    ),
    "pullRequest",
  );
  const mergeable = str(field(core, "mergeable"), "mergeable");
  if (mergeable !== "MERGEABLE" && mergeable !== "CONFLICTING" && mergeable !== "UNKNOWN") {
    throw new EnvError(`unexpected mergeable ${mergeable}`);
  }
  return mergeable;
}

export type PrQueueWatch = {
  readonly open: boolean;
  readonly labels: readonly string[];
};

export async function prQueueWatchRest(
  ref: Ref,
  deps?: { readonly ghJson?: typeof ghJson },
): Promise<PrQueueWatch> {
  const fetchJson = deps?.ghJson ?? ghJson;
  const data = obj(await fetchJson(["api", `/repos/${repoKey(ref.repo)}/issues/${ref.number}`]), "issue");
  const rawState = str(field(data, "state"), "issue.state").toLowerCase();
  if (rawState !== "open" && rawState !== "closed") {
    throw new EnvError(`issue.state: unexpected value ${rawState}`);
  }
  const rows = arr(field(data, "labels"), "issue.labels");
  const labels = rows.map((row) => str(field(obj(row, "label"), "name"), "label.name"));
  return { open: rawState === "open", labels };
}

export async function prLabelsRest(
  ref: Ref,
  deps?: { readonly ghJson?: typeof ghJson },
): Promise<readonly string[]> {
  const fetchJson = deps?.ghJson ?? ghJson;
  const rows = arr(await fetchJson(["api", `/repos/${repoKey(ref.repo)}/issues/${ref.number}/labels?per_page=100`]), "labels");
  return rows.map((row) => str(field(obj(row, "label"), "name"), "label.name"));
}

export async function prMergeableRest(
  ref: Ref,
  deps?: { readonly ghJson?: typeof ghJson },
): Promise<PrData["mergeable"]> {
  const fetchJson = deps?.ghJson ?? ghJson;
  const data = obj(await fetchJson(["api", `/repos/${repoKey(ref.repo)}/pulls/${ref.number}`]), "pull");
  const raw = field(data, "mergeable");
  if (raw === true) return "MERGEABLE";
  if (raw === false) return "CONFLICTING";
  if (raw === null || raw === undefined) return "UNKNOWN";
  throw new EnvError(`pull.mergeable: unexpected value ${String(raw)}`);
}

export async function prBehindBy(
  ref: Ref,
  base: string,
  head: string,
  deps?: { readonly ghJson?: typeof ghJson },
): Promise<number | null> {
  const fetchJson = deps?.ghJson ?? ghJson;
  const data = obj(
    await fetchJson(["api", `/repos/${repoKey(ref.repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`]),
    "compare",
  );
  return numOrNull(field(data, "behind_by"), "compare.behind_by");
}

export async function postQueueKeepalive(
  ref: Ref,
  deps?: { readonly postComment?: (ref: Ref, body: string) => Promise<string> },
): Promise<void> {
  await (deps?.postComment ?? postComment)(ref, KEEPALIVE_MARKER);
}

export async function createManagedIssueOnGitHub(
  repo: Repo,
  title: string,
  body: string,
  labels: readonly string[],
  deps?: { readonly ghJson?: typeof ghJson },
): Promise<{ readonly ref: Ref; readonly nodeId: string; readonly url: string }> {
  const fetchJson = deps?.ghJson ?? ghJson;
  const res = obj(
    await fetchJson(
      ["api", "-X", "POST", `/repos/${repoKey(repo)}/issues`, "--input", "-"],
      JSON.stringify({ title, body, labels }),
    ),
    "issue",
  );
  return {
    ref: { repo, number: num(field(res, "number"), "issue.number") },
    nodeId: str(field(res, "node_id"), "issue.node_id"),
    url: str(field(res, "html_url"), "issue.html_url"),
  };
}

export async function attachSubIssueOnGitHub(
  parentNodeId: string,
  childNodeId: string,
  deps?: { readonly graphql?: typeof graphql },
): Promise<void> {
  const gql = deps?.graphql ?? graphql;
  await gql(
    "mutation($parentId:ID!,$childId:ID!){ addSubIssue(input:{issueId:$parentId,subIssueId:$childId}){ issue { id } subIssue { id } } }",
    { parentId: parentNodeId, childId: childNodeId },
  );
}

export async function createOrUpdatePrOnGitHub(
  args: {
    readonly repo: Repo;
    readonly head: string;
    readonly base: string;
    readonly title: string;
    readonly body: string;
    readonly labels: readonly string[];
    readonly existingPr?: Ref | null;
  },
  deps?: {
    readonly ghJson?: typeof ghJson;
    readonly addLabels?: typeof addLabels;
  },
): Promise<{ readonly ref: Ref; readonly url: string }> {
  const fetchJson = deps?.ghJson ?? ghJson;
  const applyLabels = deps?.addLabels ?? addLabels;
  const repoSlug = repoKey(args.repo);
  let targetNumber: number | null = null;
  if (args.existingPr != null && sameRepo(args.existingPr.repo, args.repo)) {
    const current = obj(await fetchJson(["api", `/repos/${repoSlug}/pulls/${args.existingPr.number}`]), "pull");
    if (str(field(current, "state"), "pull.state").toLowerCase() === "open") {
      targetNumber = args.existingPr.number;
    }
  }
  if (targetNumber === null) {
    const existing = arr(
      await fetchJson([
        "api",
        `/repos/${repoSlug}/pulls?state=open&head=${encodeURIComponent(`${args.repo.owner}:${args.head}`)}&base=${encodeURIComponent(args.base)}&per_page=10`,
      ]),
      "pulls",
    );
    const first = existing[0];
    if (first !== undefined) {
      targetNumber = num(field(obj(first, "pull"), "number"), "pull.number");
    }
  }
  let prRef: Ref;
  let url: string;
  if (targetNumber !== null) {
    const updated = obj(
      await fetchJson(
        ["api", "-X", "PATCH", `/repos/${repoSlug}/pulls/${targetNumber}`, "--input", "-"],
        JSON.stringify({ title: args.title, body: args.body, base: args.base }),
      ),
      "pull",
    );
    prRef = { repo: args.repo, number: num(field(updated, "number"), "pull.number") };
    url = str(field(updated, "html_url"), "pull.html_url");
  } else {
    const created = obj(
      await fetchJson(
        ["api", "-X", "POST", `/repos/${repoSlug}/pulls`, "--input", "-"],
        JSON.stringify({ title: args.title, body: args.body, head: args.head, base: args.base, draft: false }),
      ),
      "pull",
    );
    prRef = { repo: args.repo, number: num(field(created, "number"), "pull.number") };
    url = str(field(created, "html_url"), "pull.html_url");
  }
  if (args.labels.length > 0) await applyLabels(prRef, args.labels);
  return { ref: prRef, url };
}
