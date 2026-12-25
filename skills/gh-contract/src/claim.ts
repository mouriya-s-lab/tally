import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { getIssue, issueState } from "./github.ts";
import { isHarness, type Harness } from "./issue.ts";
import { arr, field, obj, objOrNull, str } from "./json.ts";
import { type CommandStatus, writeJson } from "./output.ts";
import { EnvError, ghJson, graphql, UsageError } from "./proc.ts";
import { type Ref, type Repo, refKey, repoKey } from "./ref.ts";
import { sessionFromEnv } from "./scene.ts";

export type ClaimHolder =
  | { readonly kind: "conductor"; readonly host: string; readonly instance: string }
  | { readonly kind: "agent"; readonly host: string; readonly harness: Harness; readonly session: string };

export type Claim = {
  readonly root: Ref;
  readonly id: string;
  readonly holder: ClaimHolder;
  readonly claimedAt: string;
};

export type ClaimOutcome =
  | { readonly kind: "acquired"; readonly claim: Claim }
  | { readonly kind: "already"; readonly claim: Claim }
  | { readonly kind: "held"; readonly claim: Claim }
  | { readonly kind: "changed"; readonly claim: Claim | null };

export type ReleaseOutcome =
  | { readonly kind: "released"; readonly claim: Claim }
  | { readonly kind: "none" }
  | { readonly kind: "held"; readonly claim: Claim };

export type ClaimSnapshot = { readonly repoId: string; readonly tree: string | null; readonly claim: Claim | null };

export type ClaimStore = {
  readonly read: (root: Ref) => Promise<ClaimSnapshot>;
  readonly commit: (repo: Repo, tree: string, message: string) => Promise<string>;
  readonly swap: (repoId: string, root: Ref, before: string | null, after: string | null) => Promise<void>;
};

const ABSENT = "0".repeat(40);
const TITLE = "tally claim";
const CLAIM_REF_PREFIX = "refs/tally/claim/";

export const claimRoot = (issue: { readonly ref: Ref; readonly parent: Ref | null }): Ref => issue.parent ?? issue.ref;

export function conductorHolder(dataDir: string): ClaimHolder {
  return { kind: "conductor", host: hostname(), instance: createHash("sha256").update(dataDir).digest("hex").slice(0, 12) };
}

export function agentHolder(env: Record<string, string | undefined> = process.env): ClaimHolder | null {
  const session = sessionFromEnv(env);
  return session === null ? null : { kind: "agent", host: hostname(), harness: session.harness, session: session.id };
}

export function sameHolder(a: ClaimHolder, b: ClaimHolder): boolean {
  if (a.kind === "conductor") return b.kind === "conductor" && a.host === b.host && a.instance === b.instance;
  return b.kind === "agent" && a.harness === b.harness && a.session === b.session;
}

export function describeHolder(holder: ClaimHolder): string {
  return holder.kind === "conductor"
    ? `conductor ${holder.instance}@${holder.host}`
    : `${holder.harness} 会话 ${holder.session}@${holder.host}`;
}

export const describeClaim = (claim: Claim): string =>
  `${refKey(claim.root)} 由 ${describeHolder(claim.holder)} 于 ${claim.claimedAt} 领取（锁 ${claim.id}）`;

export function renderClaimMessage(holder: ClaimHolder, claimedAt: string): string {
  return `${TITLE}\n\n${JSON.stringify({ holder, claimedAt })}\n`;
}

function parseHolder(raw: unknown): ClaimHolder {
  const o = obj(raw, "claim.holder");
  const kind = str(field(o, "kind"), "claim.holder.kind");
  const host = str(field(o, "host"), "claim.holder.host");
  switch (kind) {
    case "conductor":
      return { kind, host, instance: str(field(o, "instance"), "claim.holder.instance") };
    case "agent": {
      const harness = str(field(o, "harness"), "claim.holder.harness");
      if (!isHarness(harness)) throw new EnvError(`claim.holder.harness「${harness}」未知`);
      return { kind, host, harness, session: str(field(o, "session"), "claim.holder.session") };
    }
    default:
      throw new EnvError(`claim.holder.kind「${kind}」未知`);
  }
}

export function parseClaim(root: Ref, id: string, message: string): Claim {
  const where = `${repoKey(root.repo)} 的 ${CLAIM_REF_PREFIX}${root.number}`;
  if (!message.startsWith(`${TITLE}\n\n`)) throw new EnvError(`${where} 指向的 commit ${id} 不是领取记录`);
  let raw: unknown;
  try {
    raw = JSON.parse(message.slice(TITLE.length));
  } catch {
    throw new EnvError(`${where} 的领取记录不是合法 JSON`);
  }
  const o = obj(raw, "claim");
  return { root, id, holder: parseHolder(field(o, "holder")), claimedAt: str(field(o, "claimedAt"), "claim.claimedAt") };
}

type ClaimRef = { readonly number: number; readonly id: string };

async function claimRefs(repo: Repo, prefix: string): Promise<readonly ClaimRef[]> {
  const raw = await ghJson(["api", `repos/${repoKey(repo)}/git/matching-refs/tally/claim/${prefix}?per_page=100`]);
  return arr(raw, "matching-refs").map((r) => {
    const o = obj(r, "ref");
    return {
      number: Number(str(field(o, "ref"), "ref.ref").slice(CLAIM_REF_PREFIX.length)),
      id: str(field(obj(field(o, "object"), "ref.object"), "sha"), "ref.sha"),
    };
  });
}

async function loadClaim(repo: Repo, ref: ClaimRef): Promise<Claim> {
  const commit = obj(await ghJson(["api", `repos/${repoKey(repo)}/git/commits/${ref.id}`]), "commit");
  return parseClaim({ repo, number: ref.number }, ref.id, str(field(commit, "message"), "commit.message"));
}

export async function listClaims(repo: Repo): Promise<readonly Claim[]> {
  return Promise.all((await claimRefs(repo, "")).map((ref) => loadClaim(repo, ref)));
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

export const CLAIM_STORE: ClaimStore = {
  read: async (root) => {
    const data = obj(await graphql(REPO_QUERY, { owner: root.repo.owner, name: root.repo.name }), "claim");
    const repository = objOrNull(field(data, "repository"), "repository");
    if (repository === null) throw new EnvError(`仓库 ${repoKey(root.repo)} 不存在或无权访问`);
    const branch = objOrNull(field(repository, "defaultBranchRef"), "defaultBranchRef");
    const repoId = str(field(repository, "id"), "repository.id");
    if (branch === null) return { repoId, tree: null, claim: null };
    const ref = (await claimRefs(root.repo, String(root.number))).find((r) => r.number === root.number);
    return {
      repoId,
      tree: str(field(obj(field(obj(field(branch, "target"), "branch.target"), "tree"), "branch.tree"), "oid"), "tree.oid"),
      claim: ref === undefined ? null : await loadClaim(root.repo, ref),
    };
  },
  commit: async (repo, tree, message) => {
    const created = obj(
      await ghJson(["api", "-X", "POST", `repos/${repoKey(repo)}/git/commits`, "--input", "-"], JSON.stringify({ message, tree, parents: [] })),
      "commit",
    );
    return str(field(created, "sha"), "commit.sha");
  },
  swap: async (repoId, root, before, after) => {
    await graphql(SWAP_MUTATION, {
      repo: repoId,
      name: `${CLAIM_REF_PREFIX}${root.number}`,
      before: before ?? ABSENT,
      after: after ?? ABSENT,
    });
  },
};

async function place(root: Ref, holder: ClaimHolder, seen: ClaimSnapshot, store: ClaimStore): Promise<ClaimOutcome> {
  if (seen.tree === null) throw new EnvError(`${repoKey(root.repo)} 是空仓库，无法领取`);
  const claimedAt = new Date().toISOString();
  const id = await store.commit(root.repo, seen.tree, renderClaimMessage(holder, claimedAt));
  const claim: Claim = { root, id, holder, claimedAt };
  try {
    await store.swap(seen.repoId, root, seen.claim?.id ?? null, id);
    return { kind: "acquired", claim };
  } catch (error) {
    const current = (await store.read(root)).claim;
    if (current?.id === id) return { kind: "acquired", claim };
    if (current?.id === seen.claim?.id) throw error;
    return current === null ? { kind: "changed", claim: null } : { kind: "held", claim: current };
  }
}

export async function acquireClaim(root: Ref, holder: ClaimHolder, store: ClaimStore = CLAIM_STORE): Promise<ClaimOutcome> {
  const seen = await store.read(root);
  if (seen.claim === null) return place(root, holder, seen, store);
  return { kind: sameHolder(seen.claim.holder, holder) ? "already" : "held", claim: seen.claim };
}

export async function takeOverClaim(root: Ref, holder: ClaimHolder, expected: string, store: ClaimStore = CLAIM_STORE): Promise<ClaimOutcome> {
  const seen = await store.read(root);
  if (seen.claim === null || seen.claim.id !== expected) return { kind: "changed", claim: seen.claim };
  return place(root, holder, seen, store);
}

async function removeClaim(root: Ref, seen: ClaimSnapshot, claim: Claim, store: ClaimStore): Promise<ReleaseOutcome> {
  try {
    await store.swap(seen.repoId, root, claim.id, null);
  } catch (error) {
    const current = (await store.read(root)).claim;
    if (current?.id === claim.id) throw error;
    if (current !== null) return { kind: "held", claim: current };
  }
  return { kind: "released", claim };
}

export async function releaseClaim(root: Ref, holder: ClaimHolder, store: ClaimStore = CLAIM_STORE): Promise<ReleaseOutcome> {
  const seen = await store.read(root);
  if (seen.claim === null) return { kind: "none" };
  if (!sameHolder(seen.claim.holder, holder)) return { kind: "held", claim: seen.claim };
  return removeClaim(root, seen, seen.claim, store);
}

export async function clearClosedClaim(root: Ref, store: ClaimStore = CLAIM_STORE): Promise<ReleaseOutcome> {
  const seen = await store.read(root);
  return seen.claim === null ? { kind: "none" } : removeClaim(root, seen, seen.claim, store);
}

export const readClaim = async (root: Ref, store: ClaimStore = CLAIM_STORE): Promise<Claim | null> => (await store.read(root)).claim;

export type ClaimAction =
  | { readonly kind: "acquire" }
  | { readonly kind: "show" }
  | { readonly kind: "takeover"; readonly expected: string }
  | { readonly kind: "release" };

type ClaimReport = {
  readonly ok: boolean;
  readonly status: CommandStatus;
  readonly summary: string;
  readonly nextSteps: readonly string[];
  readonly claim: Claim | null;
};

function requireAgent(): ClaimHolder {
  const holder = agentHolder();
  if (holder === null) {
    throw new UsageError("无法识别当前会话：缺少 PI_SESSION_ID / AGY_CONVERSATION_ID / CLAUDE_SESSION_ID / CODEX_SESSION_ID");
  }
  return holder;
}

function reportOutcome(root: Ref, outcome: ClaimOutcome): ClaimReport {
  const key = refKey(root);
  switch (outcome.kind) {
    case "acquired":
      return { ok: true, status: "pass", summary: `已领取：${describeClaim(outcome.claim)}`, nextSteps: [], claim: outcome.claim };
    case "already":
      return { ok: true, status: "noop", summary: `已持有：${describeClaim(outcome.claim)}`, nextSteps: [], claim: outcome.claim };
    case "held":
      return {
        ok: false,
        status: "fail",
        summary: `已被占用：${describeClaim(outcome.claim)}`,
        nextSteps: ["停止处理该中转根", `仅在确认持有者已结束后接管：ghc claim ${key} --takeover ${outcome.claim.id}`],
        claim: outcome.claim,
      };
    case "changed":
      return {
        ok: false,
        status: "fail",
        summary: outcome.claim === null ? `${key} 的锁已被释放，未接管` : `锁已变化，未接管：${describeClaim(outcome.claim)}`,
        nextSteps: [outcome.claim === null ? `重新领取：ghc claim ${key}` : `重新核对持有者：ghc claim ${key} --show`],
        claim: outcome.claim,
      };
  }
}

function reportRelease(root: Ref, outcome: ReleaseOutcome): ClaimReport {
  switch (outcome.kind) {
    case "released":
      return { ok: true, status: "pass", summary: `已释放 ${refKey(root)}`, nextSteps: [], claim: null };
    case "none":
      return { ok: true, status: "noop", summary: `${refKey(root)} 未被领取`, nextSteps: [], claim: null };
    case "held":
      return { ok: false, status: "fail", summary: `不是本会话持有，未释放：${describeClaim(outcome.claim)}`, nextSteps: [], claim: outcome.claim };
  }
}

async function perform(root: Ref, action: ClaimAction): Promise<ClaimReport> {
  if (action.kind === "show") {
    const claim = await readClaim(root);
    return {
      ok: true,
      status: claim === null ? "noop" : "pass",
      summary: claim === null ? `${refKey(root)} 未被领取` : describeClaim(claim),
      nextSteps: [],
      claim,
    };
  }
  const agendaRoot = process.env.TALLY_AGENDA_ROOT;
  if (agendaRoot !== undefined && agendaRoot !== "") {
    if (action.kind !== "acquire" || agendaRoot.toLowerCase() !== refKey(root).toLowerCase()) {
      throw new UsageError(`本席位由 conductor 派出，${agendaRoot} 的锁由 conductor 管理；席位不领取、接管或释放锁`);
    }
    return { ok: true, status: "noop", summary: `${agendaRoot} 由派出本席位的 conductor 持有`, nextSteps: [], claim: await readClaim(root) };
  }
  switch (action.kind) {
    case "acquire":
      return reportOutcome(root, await acquireClaim(root, requireAgent()));
    case "takeover":
      return reportOutcome(root, await takeOverClaim(root, requireAgent(), action.expected));
    case "release":
      return reportRelease(root, (await issueState(root)) === "CLOSED" ? await clearClosedClaim(root) : await releaseClaim(root, requireAgent()));
  }
}

export async function claimCommand(ref: Ref, action: ClaimAction, json: boolean): Promise<number> {
  const root = claimRoot(await getIssue(ref));
  const report = await perform(root, action);
  if (json) {
    writeJson({
      ok: report.ok,
      command: "claim",
      status: report.status,
      target: { kind: "issue", ref: refKey(root) },
      summary: report.summary,
      reasons: report.ok ? [] : [report.summary],
      warnings: [],
      nextSteps: report.nextSteps,
      data: { claim: report.claim },
    });
  } else {
    process.stdout.write(`${report.summary}\n`);
    for (const step of report.nextSteps) process.stdout.write(`下一步：${step}\n`);
  }
  return report.ok ? 0 : 1;
}
