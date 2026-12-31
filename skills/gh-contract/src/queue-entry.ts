import { arr, bool, field, num, obj, objOrNull, str } from "./json.ts";
import { EnvError, ghJson, graphql } from "./proc.ts";
import { type Ref, type Repo, refKey, repoKey } from "./ref.ts";

export type QueuePhase = "verifying" | "committed" | "away";

export type QueueEntry = {
  readonly pr: number;
  readonly enteredAt: string;
  readonly phase: QueuePhase;
  readonly bug: boolean;
};

export type StoredEntry = QueueEntry & { readonly id: string; readonly renewedAt: string };

export type Admission = {
  readonly head: string;
  readonly state: "admitted" | "waiting";
  readonly waitingFor: readonly number[];
  readonly base: "clean" | "conflict";
};

export type QueuePlace = {
  readonly entry: StoredEntry | null;
  readonly admission: Admission | null;
};

export type QueueStore = {
  readonly readEntry: (repo: Repo, root: Ref) => Promise<StoredEntry | null>;
  readonly readAdmissions: (repo: Repo, base: string) => Promise<ReadonlyMap<number, Admission>>;
  readonly now: (repo: Repo) => Promise<string>;
  readonly write: (repo: Repo, root: Ref, before: string | null, entry: QueueEntry | null) => Promise<void>;
};

const ABSENT = "0".repeat(40);
const TITLE = "tally queue";

const entryPath = (root: Ref): string => `tally/queue/${root.repo.owner}/${root.repo.name}/${root.number}`;

function jsonOf(message: string, where: string): unknown {
  const start = message.indexOf("{");
  if (start === -1) throw new EnvError(`${where} 的内容不是 JSON`);
  try {
    return JSON.parse(message.slice(start));
  } catch {
    throw new EnvError(`${where} 的内容不是 JSON`);
  }
}

function parsePhase(raw: string, where: string): QueuePhase {
  if (raw === "verifying" || raw === "committed" || raw === "away") return raw;
  throw new EnvError(`${where} 的 phase 无法识别：${raw}`);
}

export function renderEntry({ pr, enteredAt, phase, bug }: QueueEntry): string {
  return `${TITLE}\n\n${JSON.stringify({ pr, enteredAt, phase, bug })}\n`;
}

export function parseStoredEntry(id: string, renewedAt: string, message: string, where: string): StoredEntry {
  const body = obj(jsonOf(message, where), where);
  return {
    id,
    renewedAt,
    pr: num(field(body, "pr"), `${where}.pr`),
    enteredAt: str(field(body, "enteredAt"), `${where}.enteredAt`),
    phase: parsePhase(str(field(body, "phase"), `${where}.phase`), where),
    bug: bool(field(body, "bug"), `${where}.bug`),
  };
}

export function parseAdmissions(message: string, where: string): ReadonlyMap<number, Admission> {
  const prs = obj(field(obj(jsonOf(message, where), where), "prs"), `${where}.prs`);
  return new Map(
    Object.keys(prs).map((key) => {
      const at = `${where}.prs.${key}`;
      const row = obj(field(prs, key), at);
      const state = str(field(row, "state"), `${at}.state`);
      const base = str(field(row, "base"), `${at}.base`);
      if (state !== "admitted" && state !== "waiting") throw new EnvError(`${at}.state 无法识别：${state}`);
      if (base !== "clean" && base !== "conflict") throw new EnvError(`${at}.base 无法识别：${base}`);
      return [
        Number(key),
        {
          head: str(field(row, "head"), `${at}.head`),
          state,
          waitingFor: arr(field(row, "waitingFor"), `${at}.waitingFor`).map((n) => num(n, `${at}.waitingFor`)),
          base,
        },
      ];
    }),
  );
}

type RefCommit = { readonly name: string; readonly id: string; readonly message: string; readonly committedAt: string };

async function readRefs(repo: Repo, prefix: string): Promise<readonly RefCommit[]> {
  const rows = arr(await ghJson(["api", `repos/${repoKey(repo)}/git/matching-refs/${prefix}?per_page=100`]), "matching-refs");
  return Promise.all(
    rows.map(async (raw) => {
      const row = obj(raw, "ref");
      const id = str(field(obj(field(row, "object"), "ref.object"), "sha"), "ref.sha");
      const commit = obj(await ghJson(["api", `repos/${repoKey(repo)}/git/commits/${id}`]), "commit");
      return {
        name: str(field(row, "ref"), "ref.ref"),
        id,
        message: str(field(commit, "message"), "commit.message"),
        committedAt: str(field(obj(field(commit, "committer"), "commit.committer"), "date"), "committer.date"),
      };
    }),
  );
}

const readRef = async (repo: Repo, path: string): Promise<RefCommit | null> =>
  (await readRefs(repo, path)).find((r) => r.name === `refs/${path}`) ?? null;

export async function listEntries(repo: Repo): Promise<readonly StoredEntry[]> {
  return (await readRefs(repo, "tally/queue/")).map((r) => parseStoredEntry(r.id, r.committedAt, r.message, `${repoKey(repo)} 的排队记录 ${r.name}`));
}

const REPO_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    id
    defaultBranchRef { target { ... on Commit { tree { oid } } } }
  }
}`;

const SWAP_MUTATION = `mutation($repo: ID!, $name: GitRefname!, $before: GitObjectID!, $after: GitObjectID!) {
  updateRefs(input: { repositoryId: $repo, refUpdates: [{ name: $name, beforeOid: $before, afterOid: $after, force: true }] }) { clientMutationId }
}`;

async function repoFacts(repo: Repo): Promise<{ readonly id: string; readonly tree: string }> {
  const data = obj(await graphql(REPO_QUERY, { owner: repo.owner, name: repo.name }), "queue");
  const repository = objOrNull(field(data, "repository"), "repository");
  if (repository === null) throw new EnvError(`仓库 ${repoKey(repo)} 不存在或无权访问`);
  const branch = objOrNull(field(repository, "defaultBranchRef"), "defaultBranchRef");
  if (branch === null) throw new EnvError(`${repoKey(repo)} 是空仓库，无法排队`);
  return {
    id: str(field(repository, "id"), "repository.id"),
    tree: str(field(obj(field(obj(field(branch, "target"), "branch.target"), "tree"), "branch.tree"), "oid"), "tree.oid"),
  };
}

async function createCommit(repo: Repo, tree: string, message: string): Promise<{ readonly id: string; readonly at: string }> {
  const created = obj(
    await ghJson(
      ["api", "-X", "POST", `repos/${repoKey(repo)}/git/commits`, "--input", "-"],
      JSON.stringify({ message, tree, parents: [] }),
    ),
    "commit",
  );
  return {
    id: str(field(created, "sha"), "commit.sha"),
    at: str(field(obj(field(created, "committer"), "commit.committer"), "date"), "committer.date"),
  };
}

export const QUEUE_STORE: QueueStore = {
  readEntry: async (repo, root) => {
    const found = await readRef(repo, entryPath(root));
    return found === null ? null : parseStoredEntry(found.id, found.committedAt, found.message, `${repoKey(repo)} 的排队记录 ${refKey(root)}`);
  },
  readAdmissions: async (repo, base) => {
    const found = await readRef(repo, `merge-queue/admission/${base}`);
    return found === null ? new Map() : parseAdmissions(found.message, `${repoKey(repo)} 的放行记录`);
  },
  now: async (repo) => (await createCommit(repo, (await repoFacts(repo)).tree, TITLE)).at,
  write: async (repo, root, before, entry) => {
    const facts = await repoFacts(repo);
    const after = entry === null ? ABSENT : (await createCommit(repo, facts.tree, renderEntry(entry))).id;
    await graphql(SWAP_MUTATION, { repo: facts.id, name: `refs/${entryPath(root)}`, before: before ?? ABSENT, after });
  },
};

export async function enterQueue(root: Ref, prs: readonly Ref[], bug: boolean, store: QueueStore = QUEUE_STORE): Promise<void> {
  const places = await Promise.all(prs.map(async (pr) => ({ pr, entry: await store.readEntry(pr.repo, root) })));
  const known = places.flatMap(({ entry }) => (entry === null ? [] : [entry.enteredAt])).sort()[0];
  const first = prs[0];
  if (first === undefined) return;
  const enteredAt = known ?? (await store.now(first.repo));
  for (const { pr, entry } of places) {
    await store.write(pr.repo, root, entry?.id ?? null, { pr: pr.number, enteredAt, phase: "verifying", bug });
  }
}

export async function moveInQueue(
  root: Ref,
  prs: readonly Ref[],
  phase: Exclude<QueuePhase, "verifying">,
  store: QueueStore = QUEUE_STORE,
): Promise<void> {
  for (const pr of prs) {
    const entry = await store.readEntry(pr.repo, root);
    if (entry === null) {
      if (phase === "away") continue;
      throw new EnvError(`${refKey(pr)} 没有排队记录，不能提交落盘`);
    }
    if (entry.phase !== phase) await store.write(pr.repo, root, entry.id, { ...entry, phase });
  }
}

export type LeftPlace = { readonly pr: Ref; readonly bug: boolean };

export async function leaveQueue(root: Ref, repos: readonly Repo[], store: QueueStore = QUEUE_STORE): Promise<readonly LeftPlace[]> {
  const left: LeftPlace[] = [];
  for (const repo of repos) {
    const entry = await store.readEntry(repo, root);
    if (entry === null) continue;
    await store.write(repo, root, entry.id, null);
    left.push({ pr: { repo, number: entry.pr }, bug: entry.bug });
  }
  return left;
}

function placeOf(pr: Ref, entry: StoredEntry | null, admissions: ReadonlyMap<number, Admission>): QueuePlace {
  const own = entry !== null && entry.pr === pr.number ? entry : null;
  return { entry: own, admission: own === null ? null : (admissions.get(pr.number) ?? null) };
}

export async function readPlace(root: Ref, pr: Ref, base: string, store: QueueStore = QUEUE_STORE): Promise<QueuePlace> {
  const [entry, admissions] = await Promise.all([store.readEntry(pr.repo, root), store.readAdmissions(pr.repo, base)]);
  return placeOf(pr, entry, admissions);
}

export type OpenPlace = QueuePlace & { readonly pr: Ref; readonly head: string | null };

export type OpenPlacesDeps = {
  readonly ask: (query: string, variables: Record<string, string>) => Promise<unknown>;
  readonly readAdmissions: QueueStore["readAdmissions"];
};

const USUAL_BASE = "main";

const placesQuery = (repos: readonly Repo[]): string => `query($head: String!, $branch: String!, $entry: String!, $admission: String!, ${repos
  .map((_, i) => `$o${i}: String!, $n${i}: String!`)
  .join(", ")}) {
${repos
  .map(
    (_, i) => `  r${i}: repository(owner: $o${i}, name: $n${i}) {
    head: ref(qualifiedName: $head) { target { oid } }
    pullRequests(headRefName: $branch, states: OPEN, first: 20) { nodes { number baseRefName } }
    entry: object(expression: $entry) { ...stored }
    admission: object(expression: $admission) { ...stored }
  }`,
  )
  .join("\n")}
}
fragment stored on Commit { oid committedDate message }`;

export async function openPlaces(
  root: Ref,
  repos: readonly Repo[],
  branch: string,
  deps: OpenPlacesDeps = { ask: graphql, readAdmissions: QUEUE_STORE.readAdmissions },
): Promise<readonly OpenPlace[]> {
  if (repos.length === 0) return [];
  const data = obj(
    await deps.ask(placesQuery(repos), {
      head: `refs/heads/${branch}`,
      branch,
      entry: `refs/${entryPath(root)}`,
      admission: `refs/merge-queue/admission/${USUAL_BASE}`,
      ...Object.fromEntries(repos.flatMap(({ owner, name }, i) => [[`o${i}`, owner], [`n${i}`, name]])),
    }),
    "queue places",
  );
  const places = await Promise.all(
    repos.map(async (repo, i) => {
      const where = repoKey(repo);
      const row = obj(field(data, `r${i}`), where);
      const head = objOrNull(field(row, "head"), `${where}.head`);
      const entry = objOrNull(field(row, "entry"), `${where}.entry`);
      const admission = objOrNull(field(row, "admission"), `${where}.admission`);
      const stored =
        entry === null
          ? null
          : parseStoredEntry(
              str(field(entry, "oid"), "entry.oid"),
              str(field(entry, "committedDate"), "entry.committedDate"),
              str(field(entry, "message"), "entry.message"),
              `${where} 的排队记录 ${refKey(root)}`,
            );
      const usual =
        admission === null ? new Map<number, Admission>() : parseAdmissions(str(field(admission, "message"), "admission.message"), `${where} 的放行记录`);
      return Promise.all(
        arr(field(obj(field(row, "pullRequests"), `${where}.pullRequests`), "nodes"), `${where}.pullRequests`).map(async (raw): Promise<OpenPlace> => {
          const found = obj(raw, "pullRequest");
          const pr: Ref = { repo, number: num(field(found, "number"), "pullRequest.number") };
          const base = str(field(found, "baseRefName"), "pullRequest.baseRefName");
          return {
            pr,
            head: head === null ? null : str(field(obj(field(head, "target"), "head.target"), "oid"), "head.oid"),
            ...placeOf(pr, stored, base === USUAL_BASE ? usual : await deps.readAdmissions(repo, base)),
          };
        }),
      );
    }),
  );
  return places.flat();
}

export const RENEW_AFTER_MS = 45 * 60_000;

export async function renewEntry(root: Ref, pr: Ref, nowMs: number, store: QueueStore = QUEUE_STORE): Promise<boolean> {
  const entry = await store.readEntry(pr.repo, root);
  if (entry === null || entry.phase !== "verifying" || nowMs - Date.parse(entry.renewedAt) < RENEW_AFTER_MS) return false;
  await store.write(pr.repo, root, entry.id, entry);
  return true;
}
