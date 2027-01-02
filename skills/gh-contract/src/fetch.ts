// `ghc fetch`: the complete issue/PR to local files, attachments downloaded, contract references expanded.

import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { type Checkout, checkoutAt, checkoutDetached, cloneRepo, fetchRefs, headOf, isClean } from "./git.ts";
import { type Comment, getIssue, getPr, type IssueData, objectKind, type PrData } from "./github.ts";
import { issueManaged, prManaged } from "./managed.ts";
import { type Harness, type IssueMeta, parseIssue, parseMeta, type SceneBundle, sceneOf, type SessionRef } from "./issue.ts";
import { arr, bool, field, obj, str } from "./json.ts";
import { prDiff } from "./patch.ts";
import { EnvError, graphql, run, UsageError } from "./proc.ts";
import { type Ref, refKey, type Repo, repoKey, sameRepo } from "./ref.ts";
import { type Claim, claimRoot, readClaim } from "./claim.ts";
import { countDrift, type DriftCounts, driftOf, parseManifest, quintEntriesOf } from "./scene.ts";

const PAGE = "pageInfo { hasNextPage endCursor }";

async function pages(query: string, vars: Record<string, string | number | null>, path: readonly string[]): Promise<unknown[]> {
  const out: unknown[] = [];
  let after: string | null = null;
  for (;;) {
    let cur: unknown = await graphql(query, { ...vars, after });
    for (const k of path) cur = field(obj(cur, k), k);
    const conn = obj(cur, "connection");
    out.push(...arr(field(conn, "nodes"), "nodes"));
    const page = obj(field(conn, "pageInfo"), "pageInfo");
    if (!bool(field(page, "hasNextPage"), "hasNextPage")) return out;
    after = str(field(page, "endCursor"), "endCursor");
  }
}

const TIMELINE_ITEM = `__typename
  ... on CrossReferencedEvent { createdAt actor { login } source { __typename ... on Issue { number url } ... on PullRequest { number url } } }
  ... on ConnectedEvent { createdAt actor { login } subject { __typename ... on Issue { number url } ... on PullRequest { number url } } }
  ... on DisconnectedEvent { createdAt actor { login } subject { __typename ... on Issue { number url } ... on PullRequest { number url } } }
  ... on ClosedEvent { createdAt actor { login } stateReason closer { __typename ... on PullRequest { number url } ... on Commit { oid } } }
  ... on ReopenedEvent { createdAt actor { login } }
  ... on LabeledEvent { createdAt actor { login } label { name } }
  ... on UnlabeledEvent { createdAt actor { login } label { name } }
  ... on AssignedEvent { createdAt actor { login } }
  ... on RenamedTitleEvent { createdAt actor { login } previousTitle currentTitle }
  ... on ReferencedEvent { createdAt actor { login } commit { oid } }`;

const PR_TIMELINE_ITEM = `${TIMELINE_ITEM}
  ... on HeadRefForcePushedEvent { createdAt actor { login } beforeCommit { oid } afterCommit { oid } }
  ... on MergedEvent { createdAt actor { login } commit { oid } }
  ... on ReviewRequestedEvent { createdAt actor { login } }`;

async function issueExtras(ref: Ref): Promise<Record<string, unknown>> {
  const v = { o: ref.repo.owner, n: ref.repo.name, num: ref.number };
  const meta = await graphql(
    `query($o:String!,$n:String!,$num:Int!){repository(owner:$o,name:$n){issue(number:$num){
      labels(first:100){ nodes { name } } assignees(first:100){ nodes { login } } author { login } }}}`,
    v,
  );
  const timeline = await pages(
    `query($o:String!,$n:String!,$num:Int!,$after:String){repository(owner:$o,name:$n){issue(number:$num){
      timelineItems(first:100, after:$after){ ${PAGE} nodes { ${TIMELINE_ITEM} } } }}}`,
    v,
    ["repository", "issue", "timelineItems"],
  );
  return { meta: field(obj(field(obj(meta, "data"), "repository"), "repository"), "issue"), timeline };
}

async function prExtras(ref: Ref): Promise<Record<string, unknown>> {
  const v = { o: ref.repo.owner, n: ref.repo.name, num: ref.number };
  const pr = ["repository", "pullRequest"];
  const meta = await graphql(
    `query($o:String!,$n:String!,$num:Int!){repository(owner:$o,name:$n){pullRequest(number:$num){
      labels(first:100){ nodes { name } } assignees(first:100){ nodes { login } } author { login }
      reviewRequests(first:100){ nodes { requestedReviewer { __typename ... on User { login } ... on Team { name } } } }
      commits(last:1){ nodes { commit { oid statusCheckRollup { state contexts(first:100){ nodes {
        __typename ... on CheckRun { name status conclusion detailsUrl } ... on StatusContext { context state description targetUrl } } } } } } }
    }}}`,
    v,
  );
  const reviews = await pages(
    `query($o:String!,$n:String!,$num:Int!,$after:String){repository(owner:$o,name:$n){pullRequest(number:$num){
      reviews(first:100, after:$after){ ${PAGE} nodes { databaseId author { login } state body submittedAt url commit { oid } } } }}}`,
    v,
    [...pr, "reviews"],
  );
  const threads = await pages(
    `query($o:String!,$n:String!,$num:Int!,$after:String){repository(owner:$o,name:$n){pullRequest(number:$num){
      reviewThreads(first:50, after:$after){ ${PAGE} nodes { isResolved isOutdated path line
        comments(first:100){ nodes { databaseId author { login } body createdAt url diffHunk } } } } }}}`,
    v,
    [...pr, "reviewThreads"],
  );
  const timeline = await pages(
    `query($o:String!,$n:String!,$num:Int!,$after:String){repository(owner:$o,name:$n){pullRequest(number:$num){
      timelineItems(first:100, after:$after){ ${PAGE} nodes { ${PR_TIMELINE_ITEM} } } }}}`,
    v,
    [...pr, "timelineItems"],
  );
  return { meta: field(obj(field(obj(meta, "data"), "repository"), "repository"), "pullRequest"), reviews, reviewThreads: threads, timeline };
}

const ATTACHMENT = /https:\/\/(?:github\.com\/user-attachments\/(?:assets|files)\/[^\s)"'<>]+|(?:private-)?user-images\.githubusercontent\.com\/[^\s)"'<>]+)/g;

export type AttachmentReport = { readonly url: string; readonly file: string | null; readonly error: string | null };
export type ContractRefReport = { readonly ref: string; readonly file: string | null; readonly error: string | null };

async function downloadAttachments(texts: readonly string[], dir: string): Promise<AttachmentReport[]> {
  const urls = [...new Set(texts.flatMap((t) => [...t.matchAll(ATTACHMENT)].map((m) => m[0])))];
  const out: AttachmentReport[] = [];
  if (urls.length > 0) await mkdir(dir, { recursive: true });
  for (const [i, url] of urls.entries()) {
    const name = `${String(i + 1).padStart(3, "0")}-${url.split("/").at(-1)?.split("?")[0] ?? "file"}`;
    const file = join(dir, name);
    const existing = Bun.file(file);
    if ((await existing.exists()) && existing.size > 0) {
      out.push({ url, file, error: null });
      continue;
    }
    const r = await run(["curl", "-fsSL", "--max-time", "60", "-o", file, url]);
    out.push(r.code === 0 ? { url, file, error: null } : { url, file: null, error: r.stderr.trim() || `curl exit ${r.code}` });
  }
  return out;
}

/** The text of clause §K in a decision comment: from the line that opens with §K to the next §-numbered line. */
export function clauseText(body: string, k: number): string | null {
  const lines = body.split(/\r?\n/);
  const opens = (l: string, n?: number): boolean => new RegExp(`^\\s*(?:#{1,6}\\s*|[-*]\\s*|\\*\\*)?§\\s*${n ?? "\\d+"}(?!\\d)`).test(l);
  const start = lines.findIndex((l) => opens(l, k));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (opens(lines[i] as string)) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n").trim();
}

async function expandRefs(
  issue: { readonly ref: Ref; readonly body: string; readonly parent: Ref | null },
  dir: string,
): Promise<ContractRefReport[]> {
  const parsed = parseIssue(issue.body, { repo: issue.ref.repo, hasParent: issue.parent !== null });
  const refs = parsed.value?.contractRefs ?? [];
  const out: ContractRefReport[] = [];
  if (refs.length > 0) await mkdir(dir, { recursive: true });
  for (const c of refs) {
    const label = `${refKey(c.issue)} 决策 ${c.commentId} §${c.clause}`;
    const r = await run(["gh", "api", `repos/${repoKey(c.issue.repo)}/issues/comments/${c.commentId}`, "--jq", ".body"]);
    if (r.code !== 0) {
      out.push({ ref: label, file: null, error: `无法读取 comment ${c.commentId}：${r.stderr.trim()}` });
      continue;
    }
    const text = clauseText(r.stdout, c.clause);
    if (text === null) {
      out.push({ ref: label, file: null, error: `comment ${c.commentId} 里没有 §${c.clause}` });
      continue;
    }
    const file = join(dir, `${c.issue.repo.owner}-${c.issue.repo.name}-${c.issue.number}-${c.commentId}-s${c.clause}.md`);
    await Bun.write(file, `<!-- ${label} -->\n${text}\n`);
    out.push({ ref: label, file, error: null });
  }
  return out;
}

async function writeComments(dir: string, comments: readonly Comment[]): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (const c of comments) {
    await Bun.write(join(dir, `${c.createdAt.replace(/[:]/g, "")}-${c.id}.md`), `<!-- ${c.author} · ${c.createdAt} · ${c.url} -->\n${c.body}\n`);
  }
}

function quintSceneNotes(issueBody: string, hasParent: boolean, repo: Repo, scene: SceneReport | null): string[] {
  if (sceneOf(issueBody) !== "时序与并发") return [];
  if (scene === null) {
    return ["场景「时序与并发」缺少现场包：立项前须先完成 Quint 建模验证并通过 ghc scene publish 提交现场包"];
  }
  if (scene.outcome.kind !== "extracted") return [];
  const qnts = scene.outcome.quintFiles ?? [];
  if (qnts.length === 0) {
    return [`现场包 ${scene.url} 内没有任何 .qnt 模型文件（场景「时序与并发」要求先行验证的 Quint 模型随现场包提交）`];
  }
  const parsed = parseIssue(issueBody, { repo, hasParent }).value;
  if (parsed?.kind === "standard" && parsed.quintModel !== null && parsed.quintModel.files.length > 0) {
    const missing = parsed.quintModel.files.filter((file) => {
      const norm = file.replace(/^\.\/+/, "");
      const base = basename(norm);
      return !qnts.some((q) => q.relOrName === norm || q.relOrName.endsWith(`/${norm}`) || basename(q.relOrName) === base);
    });
    if (missing.length > 0) {
      return [`现场包内缺少「## 模型」声明的 .qnt 文件：${missing.join("、")}（现场包现有 .qnt：${qnts.map((q) => q.label).join("、")}）`];
    }
  }
  return [];
}

const MAX_PARENT_DEPTH = 5;

type Held = { readonly from: string; readonly meta: IssueMeta };

async function metaChain(core: IssueData): Promise<{ readonly chain: readonly Held[]; readonly notes: readonly string[] }> {
  const chain: Held[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  let cur: IssueData = core;
  for (let depth = 0; depth <= MAX_PARENT_DEPTH; depth++) {
    const key = refKey(cur.ref);
    if (seen.has(key)) {
      notes.push(`parent 链在 ${key} 处成环，停止向上追溯`);
      break;
    }
    seen.add(key);
    const parsed = parseMeta(cur.body);
    for (const d of parsed.diagnostics) notes.push(`${key} ${d.where}：${d.message}`);
    if (parsed.value !== null) chain.push({ from: key, meta: parsed.value });
    const parent = cur.parent;
    if (parent === null) break;
    try {
      cur = await getIssue(parent);
    } catch (e) {
      notes.push(`无法读取 parent ${refKey(parent)}：${e instanceof Error ? e.message : String(e)}`);
      break;
    }
  }
  return { chain, notes };
}

export type IntentReport = { readonly from: string; readonly file: string };
export type ChangedFile = { readonly label: string; readonly diffFile: string };
export type QuintModelFile = { readonly label: string; readonly relOrName: string; readonly path: string };
export type SceneOutcome =
  | {
      readonly kind: "extracted";
      readonly dir: string;
      readonly drift: DriftCounts;
      readonly changed: readonly ChangedFile[];
      readonly quintFiles?: readonly QuintModelFile[];
    }
  | { readonly kind: "failed"; readonly error: string };
export type SceneReport = { readonly url: string; readonly sha256: string; readonly from: string; readonly outcome: SceneOutcome };
export type SessionReport = { readonly harness: Harness; readonly id: string; readonly from: string; readonly log: string | null };

async function writeIntent(chain: readonly Held[], dir: string): Promise<IntentReport | null> {
  for (const h of chain) {
    if (h.meta.intent === null) continue;
    const file = join(dir, "intent.md");
    await Bun.write(file, `<!-- 原始意图 · ${h.from} -->\n${h.meta.intent}\n`);
    return { from: h.from, file };
  }
  return null;
}

async function listTar(tarPath: string, verbose: boolean): Promise<string[]> {
  const r = await run(["tar", verbose ? "-tvzf" : "-tzf", tarPath]);
  if (r.code !== 0) throw new EnvError(`现场包不是合法的 tar.gz：${r.stderr.trim()}`);
  return r.stdout.split("\n").filter((l) => l !== "");
}

async function assertSafeTar(tarPath: string): Promise<void> {
  for (const name of await listTar(tarPath, false)) {
    if (name.startsWith("/") || name.split("/").includes("..")) throw new EnvError(`现场包含不安全的路径「${name}」，未解包`);
  }
  for (const line of await listTar(tarPath, true)) {
    if (!"-d".includes(line[0] ?? "?")) throw new EnvError(`现场包含非普通文件条目「${line}」，未解包`);
  }
}

export async function fetchScene(args: {
  readonly bundle: SceneBundle;
  readonly from: string;
  readonly dir: string;
  readonly checkouts: readonly Checkout[];
}): Promise<SceneReport> {
  const { bundle, from, dir, checkouts } = args;
  const outcome = await (async (): Promise<SceneOutcome> => {
    try {
      await mkdir(dir, { recursive: true });
      const tarPath = join(dir, "scene.tar.gz");
      const tarFile = Bun.file(tarPath);
      const cached =
        (await tarFile.exists()) &&
        new Bun.CryptoHasher("sha256").update(await tarFile.bytes()).digest("hex") === bundle.sha256;
      if (!cached) {
        const got = await run(["curl", "-fsSL", "--max-time", "120", "-o", tarPath, bundle.url]);
        if (got.code !== 0) throw new EnvError(`下载现场包失败：${got.stderr.trim() || `curl exit ${got.code}`}`);
        const actual = new Bun.CryptoHasher("sha256").update(await Bun.file(tarPath).bytes()).digest("hex");
        if (actual !== bundle.sha256) throw new EnvError(`现场包 sha256 ${actual} 与链接声明的 ${bundle.sha256} 不符，未解包`);
      }
      await assertSafeTar(tarPath);
      const sceneDir = join(dir, "scene");
      await rm(sceneDir, { recursive: true, force: true });
      await mkdir(sceneDir, { recursive: true });
      const x = await run(["tar", "-xzf", tarPath, "-C", sceneDir]);
      if (x.code !== 0) throw new EnvError(`解包现场包失败：${x.stderr.trim()}`);
      const manifest = parseManifest(JSON.parse(await Bun.file(join(sceneDir, "manifest.json")).text()));
      const drifts = await driftOf(manifest, sceneDir, checkouts);
      const changed: ChangedFile[] = [];
      for (const d of drifts) {
        if (d.drift.kind !== "changed") continue;
        const diffFile = join(sceneDir, "drift", d.entry.repo.replaceAll("/", "-"), `${d.entry.relPath}.diff`);
        await Bun.write(diffFile, d.drift.diff);
        changed.push({ label: `${d.entry.repo}:${d.entry.relPath}`, diffFile });
      }
      const counts = countDrift(manifest, drifts);
      const quintFiles: QuintModelFile[] = quintEntriesOf(manifest).map((q) => ({
        label: q.label,
        relOrName: q.relOrName,
        path: join(sceneDir, q.stored),
      }));
      await Bun.write(
        join(sceneDir, "drift.json"),
        `${JSON.stringify(
          {
            counts,
            entries: drifts.map((d) => ({
              repo: d.entry.repo,
              relPath: d.entry.relPath,
              commit: d.entry.commit,
              verdict: d.drift.kind,
              reason: d.drift.kind === "unchecked" ? d.drift.reason : null,
              diffFile: changed.find((c) => c.label === `${d.entry.repo}:${d.entry.relPath}`)?.diffFile ?? null,
            })),
            reference: manifest.entries.filter((e) => e.kind === "external").map((e) => ({ name: e.kind === "external" ? e.name : "", stored: e.stored })),
          },
          null,
          2,
        )}\n`,
      );
      return { kind: "extracted", dir: sceneDir, drift: counts, changed, quintFiles };
    } catch (e) {
      return { kind: "failed", error: e instanceof Error ? e.message : String(e) };
    }
  })();
  return { url: bundle.url, sha256: bundle.sha256, from, outcome };
}

async function sessionLog(ref: SessionRef): Promise<string | null> {
  switch (ref.harness) {
    case "omp": {
      const root = join(homedir(), ".omp", "agent", "sessions");
      if (!existsSync(root)) return null;
      for await (const hit of new Bun.Glob(`*/*_${ref.id}.jsonl`).scan({ cwd: root, absolute: true })) return hit;
      return null;
    }
    case "agy": {
      const hit = join(homedir(), ".gemini", "antigravity-cli", "brain", ref.id, ".system_generated", "logs", "transcript.jsonl");
      return (await Bun.file(hit).exists()) ? hit : null;
    }
    case "claude": {
      const root = join(homedir(), ".claude", "projects");
      if (!existsSync(root)) return null;
      for await (const hit of new Bun.Glob(`*/${ref.id}.jsonl`).scan({ cwd: root, absolute: true })) return hit;
      return null;
    }
    case "codex": {
      const root = join(homedir(), ".codex", "sessions");
      if (!existsSync(root)) return null;
      for await (const hit of new Bun.Glob(`**/*${ref.id}.jsonl`).scan({ cwd: root, absolute: true })) return hit;
      return null;
    }
  }
}

async function reportSessions(chain: readonly Held[]): Promise<SessionReport[]> {
  const seen = new Map<string, { ref: SessionRef; from: string }>();
  for (const h of chain) {
    for (const s of h.meta.sessions) {
      const key = `${s.harness}:${s.id}`;
      if (!seen.has(key)) seen.set(key, { ref: s, from: h.from });
    }
  }
  return Promise.all([...seen.values()].map(async (s) => ({ harness: s.ref.harness, id: s.ref.id, from: s.from, log: await sessionLog(s.ref) })));
}

async function resolveCheckouts(paths: readonly string[]): Promise<Checkout[]> {
  if (paths.length > 0) return Promise.all(paths.map(checkoutAt));
  try {
    return [await checkoutAt(process.cwd())];
  } catch {
    return [];
  }
}

type CheckoutPlan = { readonly kind: "clone"; readonly path: string } | { readonly kind: "reuse"; readonly path: string };

export type ReviewCheckout = { readonly path: string; readonly head: string; readonly base: string };

async function planReviewCheckout(repo: Repo, paths: readonly string[]): Promise<CheckoutPlan | null> {
  if (paths.length > 1) throw new UsageError(`PR 只接受一个 --checkout，收到 ${paths.length} 个`);
  const [raw] = paths;
  if (raw === undefined) return null;
  const path = resolve(raw);
  if (!existsSync(path)) return { kind: "clone", path };
  const co = await checkoutAt(path);
  if (!sameRepo(co.repo, repo)) throw new UsageError(`--checkout 指向 ${repoKey(co.repo)}，PR 属于 ${repoKey(repo)}`);
  if (!(await isClean(co.path))) throw new UsageError(`--checkout ${co.path} 有未提交的改动：先提交或清理，ghc fetch 只把干净检出切到 PR head`);
  return { kind: "reuse", path: co.path };
}

async function placeReviewCheckout(plan: CheckoutPlan, pr: PrData): Promise<ReviewCheckout> {
  if (plan.kind === "clone") await cloneRepo(pr.ref.repo, plan.path);
  await fetchRefs(plan.path, "origin", [`+refs/heads/${pr.baseRefName}:refs/remotes/origin/${pr.baseRefName}`, `refs/pull/${pr.ref.number}/head`]);
  await checkoutDetached(plan.path, pr.headRefOid);
  return { path: plan.path, head: await headOf(plan.path), base: `origin/${pr.baseRefName}` };
}

export type FetchReport = {
  readonly dir: string;
  readonly kind: "Issue" | "PullRequest";
  readonly ref: string;
  readonly ghcManaged: boolean;
  readonly diffFile: string | null;
  readonly comments: number;
  readonly reviews: number;
  readonly reviewThreads: number;
  readonly timeline: number;
  readonly attachments: readonly { url: string; file: string | null; error: string | null }[];
  readonly contractRefs: readonly { ref: string; file: string | null; error: string | null }[];
  readonly intent: IntentReport | null;
  readonly scene: SceneReport | null;
  readonly sessions: readonly SessionReport[];
  readonly notes: readonly string[];
  readonly checkout: ReviewCheckout | null;
  readonly claim: Claim | null;
};

export async function fetchWithReport(ref: Ref, outDir: string | null, checkoutPaths: readonly string[] = []): Promise<FetchReport> {
  const dir = outDir ?? join("/tmp", "ghc", `${ref.repo.owner}-${ref.repo.name}-${ref.number}`);
  await mkdir(dir, { recursive: true });
  const kind = await objectKind(ref);
  let core: IssueData | PrData;
  let extras: Record<string, unknown>;
  let ghcManaged = false;
  const texts: string[] = [];
  let diffFile: string | null = null;
  let reviewsCount = 0;
  let threadsCount = 0;
  let contractRefs: { ref: string; file: string | null; error: string | null }[] = [];
  let intent: IntentReport | null = null;
  let scene: SceneReport | null = null;
  let sessions: SessionReport[] = [];
  const notes: string[] = [];
  let checkout: ReviewCheckout | null = null;
  let claim: Claim | null = null;
  if (kind === "Issue") {
    const checkouts = await resolveCheckouts(checkoutPaths);
    const issue = await getIssue(ref);
    core = issue;
    ghcManaged = await issueManaged(issue, getIssue);
    extras = await issueExtras(ref);
    claim = await readClaim(claimRoot(issue)).catch((e: unknown) => {
      notes.push(`无法读取领取锁：${e instanceof Error ? e.message : String(e)}`);
      return null;
    });
    if (ghcManaged) {
      contractRefs = await expandRefs(issue, join(dir, "refs"));
      const walked = await metaChain(issue);
      notes.push(...walked.notes);
      intent = await writeIntent(walked.chain, dir);
      const held = walked.chain.find((h) => h.meta.scene !== null);
      if (held?.meta.scene) scene = await fetchScene({ bundle: held.meta.scene, from: held.from, dir, checkouts });
      notes.push(...quintSceneNotes(issue.body, issue.parent !== null, issue.ref.repo, scene));
      sessions = await reportSessions(walked.chain);
    }
    extras.contractRefs = contractRefs;
  } else {
    const plan = await planReviewCheckout(ref.repo, checkoutPaths);
    const pr = await getPr(ref);
    core = pr;
    ghcManaged = await prManaged(pr, getIssue);
    extras = await prExtras(ref);
    try {
      const diff = await prDiff(ref);
      const path = join(dir, "diff.patch");
      await Bun.write(path, diff);
      diffFile = path;
    } catch (e) {
      notes.push(`无法抓取 PR diff：${e instanceof Error ? e.message : String(e)}`);
    }
    const reviews = arr(extras.reviews, "reviews").map((r) => str(field(obj(r, "review"), "body"), "review.body"));
    const threads = arr(extras.reviewThreads, "threads");
    reviewsCount = reviews.length;
    threadsCount = threads.length;
    const threadBodies = threads.flatMap((t) =>
      arr(field(obj(field(obj(t, "thread"), "comments"), "comments"), "nodes"), "thread.comments").map((c) => str(field(obj(c, "c"), "body"), "c.body")),
    );
    texts.push(...reviews, ...threadBodies);
    if (plan !== null) checkout = await placeReviewCheckout(plan, pr);
  }
  texts.push(core.body, ...core.comments.map((c) => c.body));
  await Bun.write(join(dir, "body.md"), `${core.body}\n`);
  await writeComments(join(dir, "comments"), core.comments);
  const attachments = await downloadAttachments(texts, join(dir, "attachments"));
  extras.attachments = attachments;
  await Bun.write(join(dir, "payload.json"), `${JSON.stringify({ kind, fetchedAt: new Date().toISOString(), core, ...extras }, null, 2)}\n`);
  const timeline = Array.isArray(extras.timeline) ? extras.timeline.length : 0;
  return {
    dir,
    kind,
    ref: refKey(ref),
    ghcManaged,
    diffFile,
    comments: core.comments.length,
    reviews: reviewsCount,
    reviewThreads: threadsCount,
    timeline,
    attachments,
    contractRefs,
    intent,
    scene,
    sessions,
    notes,
    checkout,
    claim,
  };
}

export function sceneWarnings(report: Pick<FetchReport, "notes" | "scene">): string[] {
  const out = [...report.notes];
  if (report.scene?.outcome.kind === "failed") out.push(`现场包 ${report.scene.url} 未能展开：${report.scene.outcome.error}`);
  return out;
}

export function sceneLines(report: Pick<FetchReport, "intent" | "scene" | "sessions">): string[] {
  const lines: string[] = [];
  if (report.intent !== null) lines.push(`原始意图：${report.intent.file}（来自 ${report.intent.from}）`);
  const s = report.scene;
  if (s !== null && s.outcome.kind === "extracted") {
    const d = s.outcome.drift;
    lines.push(`现场包：${s.outcome.dir}（来自 ${s.from}；与检出对比：相同 ${d.same}、改动 ${d.changed}、已删 ${d.deleted}、未核对 ${d.unchecked}，参考文件 ${d.reference}；明细 ${join(s.outcome.dir, "drift.json")}）`);
    for (const c of s.outcome.changed) lines.push(`  改动 ${c.label}：${c.diffFile}`);
    for (const q of s.outcome.quintFiles ?? []) lines.push(`  Quint 模型 ${q.label}：${q.path}`);
  }
  for (const x of report.sessions) {
    if (x.log === null) lines.push(`Session ${x.harness} ${x.id}（来自 ${x.from}）：本机没有日志`);
    else if (x.harness === "omp") lines.push(`Session omp ${x.id}（来自 ${x.from}）：${x.log}，可用 session://${x.id} 读取`);
    else lines.push(`Session ${x.harness} ${x.id}（来自 ${x.from}）：${x.log}`);
  }
  return lines;
}

export type MaterializeIssueSlice = {
  readonly ref: Ref;
  readonly body: string;
  readonly parent: Ref | null;
  readonly comments: readonly Comment[];
};

export type MaterializeIssueInput = {
  readonly issue: MaterializeIssueSlice;
  readonly parentIssues?: readonly MaterializeIssueSlice[];
  readonly outDir: string;
  readonly checkouts?: readonly string[];
};

export type MaterializeIssueDeps = {
  readonly fetchScene: typeof fetchScene;
  readonly downloadAttachments: (texts: readonly string[], dir: string) => Promise<AttachmentReport[]>;
  readonly expandRefs: (
    issue: { readonly ref: Ref; readonly body: string; readonly parent: Ref | null },
    dir: string,
  ) => Promise<ContractRefReport[]>;
  readonly resolveCheckouts: (paths: readonly string[]) => Promise<Checkout[]>;
  readonly reportSessions: (chain: readonly Held[]) => Promise<SessionReport[]>;
};

export type MaterializedIssueContext = {
  readonly dir: string;
  readonly rewrittenBody: string;
  readonly scene: SceneReport | null;
  readonly attachments: readonly AttachmentReport[];
  readonly contractRefs: readonly ContractRefReport[];
  readonly intent: IntentReport | null;
  readonly sessions: readonly SessionReport[];
  readonly notes: readonly string[];
  readonly warnings: readonly string[];
  readonly lines: readonly string[];
};

export function rewriteBodyLocalPaths(
  body: string,
  opts: {
    readonly attachments: readonly { readonly url: string; readonly file: string | null }[];
    readonly scene: SceneReport | null;
  },
): string {
  let rewritten = body;
  const pairs: { readonly from: string; readonly to: string }[] = [];
  if (opts.scene !== null && opts.scene.outcome.kind === "extracted") {
    pairs.push({ from: opts.scene.url, to: opts.scene.outcome.dir });
  }
  for (const a of opts.attachments) {
    if (a.file !== null) pairs.push({ from: a.url, to: a.file });
  }
  pairs.sort((a, b) => b.from.length - a.from.length);
  for (const pair of pairs) {
    if (pair.from !== "") rewritten = rewritten.replaceAll(pair.from, pair.to);
  }
  return rewritten;
}

function metaChainFromSlices(slices: readonly MaterializeIssueSlice[]): { readonly chain: readonly Held[]; readonly notes: readonly string[] } {
  const chain: Held[] = [];
  const notes: string[] = [];
  const seen = new Set<string>();
  for (const slice of slices) {
    const key = refKey(slice.ref);
    if (seen.has(key)) continue;
    seen.add(key);
    const parsed = parseMeta(slice.body);
    for (const d of parsed.diagnostics) notes.push(`${key} ${d.where}：${d.message}`);
    if (parsed.value !== null) chain.push({ from: key, meta: parsed.value });
  }
  return { chain, notes };
}

async function resolveMaterializeCheckouts(paths: readonly string[], notes: string[]): Promise<Checkout[]> {
  const out: Checkout[] = [];
  for (const p of paths) {
    try {
      out.push(await checkoutAt(p));
    } catch (e) {
      notes.push(`检出 ${p} 未用于现场包漂移核对：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

export async function materializeIssueContext(
  input: MaterializeIssueInput,
  deps: Partial<MaterializeIssueDeps> = {},
): Promise<MaterializedIssueContext> {
  const dir = input.outDir;
  await mkdir(dir, { recursive: true });
  const walked = metaChainFromSlices([input.issue, ...(input.parentIssues ?? [])]);
  const notes = [...walked.notes];
  const intent = await writeIntent(walked.chain, dir);
  const held = walked.chain.find((h) => h.meta.scene !== null);
  let scene: SceneReport | null = null;
  if (held?.meta.scene) {
    const checkoutPaths = input.checkouts ?? [];
    const checkouts = deps.resolveCheckouts
      ? await deps.resolveCheckouts(checkoutPaths)
      : await resolveMaterializeCheckouts(checkoutPaths, notes);
    scene = await (deps.fetchScene ?? fetchScene)({ bundle: held.meta.scene, from: held.from, dir, checkouts });
  }
  notes.push(...quintSceneNotes(input.issue.body, input.issue.parent !== null, input.issue.ref.repo, scene));
  const sessions = await (deps.reportSessions ?? reportSessions)(walked.chain);
  const texts = [input.issue.body, ...input.issue.comments.map((c) => c.body)];
  const attachments = await (deps.downloadAttachments ?? downloadAttachments)(texts, join(dir, "attachments"));
  const contractRefs = await (deps.expandRefs ?? expandRefs)(input.issue, join(dir, "refs"));
  const rewrittenBody = rewriteBodyLocalPaths(input.issue.body, { attachments, scene });
  await Bun.write(join(dir, "body.md"), `${rewrittenBody}\n`);
  const commentsDir = join(dir, "comments");
  if (input.issue.comments.length > 0) {
    const rewrittenComments = input.issue.comments.map((c) => ({
      ...c,
      body: rewriteBodyLocalPaths(c.body, { attachments, scene }),
    }));
    await writeComments(commentsDir, rewrittenComments);
  }
  const warnings = [
    ...attachments.filter((a) => a.error !== null).map((a) => `附件下载失败：${a.url}（${a.error}）`),
    ...contractRefs.filter((c) => c.error !== null).map((c) => `契约引用展开失败：${c.ref}（${c.error}）`),
    ...sceneWarnings({ notes, scene }),
  ];
  const lines = [
    ...sceneLines({ intent, scene, sessions }),
    ...contractRefs.filter((c) => c.file !== null).map((c) => `决策条款 ${c.ref}：${c.file}`),
    ...attachments.filter((a) => a.file !== null).map((a) => `附件 ${a.file}（原链接 ${a.url}）`),
    ...(input.issue.comments.length > 0 ? [`评论（${input.issue.comments.length} 条）：${commentsDir}`] : []),
  ];
  return {
    dir,
    rewrittenBody,
    scene,
    attachments,
    contractRefs,
    intent,
    sessions,
    notes,
    warnings,
    lines,
  };
}

export async function fetchAll(ref: Ref, outDir: string | null): Promise<string> {
  return (await fetchWithReport(ref, outDir)).dir;
}
