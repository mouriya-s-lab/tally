import { copyFile, mkdir, mkdtemp, readdir, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { scanSecrets } from "./evidence/secrets.ts";
import type { Checkout } from "./git.ts";
import { isHarness, type Harness, type SessionRef } from "./issue.ts";
import { arr, field, num, obj, str } from "./json.ts";
import { type CommandStatus, type JsonEnvelope, writeJson } from "./output.ts";
import { EnvError, run, UsageError } from "./proc.ts";
import { parseRepo, type Repo, repoFromRemote, repoKey, sameRepo } from "./ref.ts";
import { uploadScene } from "./silo.ts";

export type RepoEntry = {
  readonly kind: "repo";
  readonly repo: string;
  readonly commit: string;
  readonly relPath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly stored: string;
};
export type ExternalEntry = {
  readonly kind: "external";
  readonly name: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly stored: string;
};
export type Entry = RepoEntry | ExternalEntry;
export type Published = { readonly url: string; readonly sha256: string; readonly at: string };
export type Manifest = {
  readonly version: 1;
  readonly name: string;
  readonly repo: string;
  readonly createdAt: string;
  readonly sessions: readonly SessionRef[];
  readonly entries: readonly Entry[];
  readonly published: Published | null;
};

const NAME = /^[A-Za-z0-9_.-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function safePath(v: unknown, what: string): string {
  const p = str(v, what);
  if (p === "" || p.startsWith("/") || p.split("/").includes("..")) throw new EnvError(`${what}「${p}」不是现场包内的安全相对路径`);
  return p;
}

export function parseEntry(raw: unknown): Entry {
  const o = obj(raw, "entry");
  const kind = str(field(o, "kind"), "entry.kind");
  const common = {
    sha256: str(field(o, "sha256"), "entry.sha256"),
    bytes: num(field(o, "bytes"), "entry.bytes"),
    stored: safePath(field(o, "stored"), "entry.stored"),
  };
  switch (kind) {
    case "repo":
      return {
        kind,
        repo: str(field(o, "repo"), "entry.repo"),
        commit: str(field(o, "commit"), "entry.commit"),
        relPath: safePath(field(o, "relPath"), "entry.relPath"),
        ...common,
      };
    case "external":
      return { kind, name: str(field(o, "name"), "entry.name"), ...common };
    default:
      throw new EnvError(`manifest entry.kind「${kind}」未知`);
  }
}

export function parseManifest(raw: unknown): Manifest {
  const o = obj(raw, "manifest");
  const version = field(o, "version");
  if (version !== 1) throw new EnvError(`manifest.version ${String(version)} 不受支持（只认 1）`);
  const published = field(o, "published");
  const pub = published === null || published === undefined ? null : obj(published, "manifest.published");
  return {
    version: 1,
    name: str(field(o, "name"), "manifest.name"),
    repo: str(field(o, "repo"), "manifest.repo"),
    createdAt: str(field(o, "createdAt"), "manifest.createdAt"),
    sessions: arr(field(o, "sessions"), "manifest.sessions").map((s) => {
      const so = obj(s, "session");
      const harness = str(field(so, "harness"), "session.harness");
      if (!isHarness(harness)) throw new EnvError(`session.harness「${harness}」未知`);
      return { harness, id: str(field(so, "id"), "session.id") } as const;
    }),
    entries: arr(field(o, "entries"), "manifest.entries").map(parseEntry),
    published:
      pub === null
        ? null
        : {
            url: str(field(pub, "url"), "published.url"),
            sha256: str(field(pub, "sha256"), "published.sha256"),
            at: str(field(pub, "at"), "published.at"),
          },
  };
}

export const scenesRoot = (): string => join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "ghc", "scenes");
export const sceneDir = (name: string): string => join(scenesRoot(), name);

export async function loadManifest(name: string): Promise<Manifest> {
  const file = Bun.file(join(sceneDir(name), "manifest.json"));
  if (!(await file.exists())) throw new UsageError(`现场包「${name}」不存在`, { nextSteps: [`ghc scene create ${name} --repo <owner/repo>`] });
  let raw: unknown;
  try {
    raw = JSON.parse(await file.text());
  } catch (e) {
    throw new EnvError(`${file.name} 不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
  }
  return parseManifest(raw);
}

async function saveManifest(m: Manifest): Promise<void> {
  await Bun.write(join(sceneDir(m.name), "manifest.json"), `${JSON.stringify(m, null, 2)}\n`);
}

const ENV_SESSION_KEYS: readonly (readonly [Harness, string])[] = [
  ["omp", "PI_SESSION_ID"],
  ["agy", "AGY_CONVERSATION_ID"],
  ["claude", "CLAUDE_SESSION_ID"],
  ["codex", "CODEX_SESSION_ID"],
];

export function sessionFromEnv(env: Record<string, string | undefined> = process.env): SessionRef | null {
  for (const [harness, key] of ENV_SESSION_KEYS) {
    const id = env[key]?.trim();
    if (id !== undefined && UUID.test(id)) return { harness, id };
  }
  return null;
}

const withSession = (sessions: readonly SessionRef[], s: SessionRef | null): SessionRef[] =>
  s === null || sessions.some((x) => x.harness === s.harness && x.id === s.id) ? [...sessions] : [...sessions, s];

export async function createScene(
  name: string,
  repo: Repo,
  session: SessionRef | null,
): Promise<{ readonly dir: string; readonly manifest: Manifest }> {
  if (!NAME.test(name)) throw new UsageError(`现场包名「${name}」只能用字母、数字、_ . -`);
  const dir = sceneDir(name);
  if (await Bun.file(join(dir, "manifest.json")).exists()) throw new UsageError(`现场包「${name}」已存在：${dir}`);
  await mkdir(join(dir, "files"), { recursive: true });
  const manifest: Manifest = {
    version: 1,
    name,
    repo: repoKey(repo),
    createdAt: new Date().toISOString(),
    sessions: withSession([], session),
    entries: [],
    published: null,
  };
  await saveManifest(manifest);
  return { dir, manifest };
}

export async function listFiles(path: string): Promise<string[]> {
  let top;
  try {
    top = await stat(path);
  } catch {
    throw new UsageError(`${path} 不存在`);
  }
  if (top.isFile()) return [path];
  if (!top.isDirectory()) throw new UsageError(`${path} 不是文件或目录`);
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name === ".git") continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) out.push(p);
    }
  };
  await walk(path);
  return out;
}

type Origin = { readonly top: string; readonly repo: Repo; readonly commit: string };

async function originOf(file: string, cache: Map<string, Origin | null>): Promise<Origin | null> {
  const dir = dirname(file);
  const hit = cache.get(dir);
  if (hit !== undefined) return hit;
  const top = await run(["git", "-C", dir, "rev-parse", "--show-toplevel"]);
  let origin: Origin | null = null;
  if (top.code === 0) {
    const root = await realpath(top.stdout.trim());
    const remote = await run(["git", "-C", root, "remote", "get-url", "origin"]);
    const repo = remote.code === 0 ? repoFromRemote(remote.stdout) : null;
    const head = await run(["git", "-C", root, "rev-parse", "HEAD"]);
    if (repo !== null && head.code === 0) origin = { top: root, repo, commit: head.stdout.trim() };
  }
  cache.set(dir, origin);
  return origin;
}

const sanitize = (name: string): string => name.replace(/[^A-Za-z0-9_.-]/g, "_");

export type CommitAction = "added" | "replaced" | "unchanged";
export type CommitItem = { readonly source: string; readonly entry: Entry; readonly action: CommitAction };

const sameRepoPath = (a: Entry, b: RepoEntry): boolean =>
  a.kind === "repo" && a.relPath === b.relPath && a.repo.toLowerCase() === b.repo.toLowerCase();

export async function commitPaths(
  name: string,
  paths: readonly string[],
  session: SessionRef | null,
): Promise<{ readonly manifest: Manifest; readonly items: readonly CommitItem[] }> {
  let manifest = await loadManifest(name);
  const dir = sceneDir(name);
  const files = (await Promise.all(paths.map(listFiles))).flat();
  if (files.length === 0) throw new UsageError("没有可提交的文件");
  const cache = new Map<string, Origin | null>();
  const items: CommitItem[] = [];
  for (const source of files) {
    const real = await realpath(source);
    const content = await Bun.file(real).bytes();
    const sha256 = new Bun.CryptoHasher("sha256").update(content).digest("hex");
    const origin = await originOf(real, cache);
    let entry: Entry;
    if (origin !== null) {
      const relPath = relative(origin.top, real);
      entry = {
        kind: "repo",
        repo: repoKey(origin.repo),
        commit: origin.commit,
        relPath,
        sha256,
        bytes: content.byteLength,
        stored: `files/repo/${origin.repo.owner}/${origin.repo.name}/${relPath}`,
      };
    } else {
      entry = {
        kind: "external",
        name: basename(real),
        sha256,
        bytes: content.byteLength,
        stored: `files/external/${sha256.slice(0, 12)}-${sanitize(basename(real))}`,
      };
    }
    if (entry.kind === "external") {
      const existing = manifest.entries.find((e) => e.kind === "external" && e.sha256 === sha256);
      if (existing !== undefined) {
        items.push({ source, entry: existing, action: "unchanged" });
        continue;
      }
    }
    const target = join(dir, entry.stored);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(real, target);
    const replaced = entry.kind === "repo" && manifest.entries.some((e) => sameRepoPath(e, entry as RepoEntry));
    const rest = manifest.entries.filter((e) => !(entry.kind === "repo" && sameRepoPath(e, entry)));
    manifest = { ...manifest, entries: [...rest, entry], published: null };
    items.push({ source, entry, action: replaced ? "replaced" : "added" });
  }
  manifest = { ...manifest, sessions: withSession(manifest.sessions, session) };
  await saveManifest(manifest);
  return { manifest, items };
}

export type PublishDeps = {
  readonly upload: (tarPath: string, sha256: string) => Promise<string>;
};

export const liveDeps: PublishDeps = {
  upload: uploadScene,
};

export type PublishResult =
  | { readonly kind: "refused"; readonly reasons: readonly string[] }
  | { readonly kind: "published"; readonly url: string; readonly sha256: string; readonly bytes: number; readonly lines: readonly string[] };

const isBinary = (bytes: Uint8Array): boolean => bytes.subarray(0, 8192).includes(0);

const entryLabel = (e: Entry): string => (e.kind === "repo" ? `${e.repo}:${e.relPath}` : e.name);

export type QuintSceneEntry = {
  readonly label: string;
  readonly relOrName: string;
  readonly stored: string;
};

export function quintEntriesOf(manifest: Manifest): QuintSceneEntry[] {
  return manifest.entries
    .filter((e) => (e.kind === "repo" ? e.relPath : e.name).toLowerCase().endsWith(".qnt"))
    .map((e) => ({
      label: entryLabel(e),
      relOrName: e.kind === "repo" ? e.relPath : e.name,
      stored: e.stored,
    }));
}

export function missingQuintFiles(manifest: Manifest, declared: readonly string[]): string[] {
  const available = quintEntriesOf(manifest);
  return declared.filter((file) => {
    const norm = file.replace(/^\.\/+/, "");
    const base = basename(norm);
    return !available.some(
      (q) => q.relOrName === norm || q.relOrName.endsWith(`/${norm}`) || q.stored.endsWith(`/${norm}`) || basename(q.relOrName) === base,
    );
  });
}

export async function findPublishedManifestBySha256(sha256: string): Promise<Manifest | null> {
  const root = scenesRoot();
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = Bun.file(join(root, entry.name, "manifest.json"));
    if (!(await file.exists())) continue;
    try {
      const parsed = parseManifest(JSON.parse(await file.text()));
      if (parsed.published?.sha256 === sha256) return parsed;
    } catch {}
  }
  return null;
}

export async function secretReasons(name: string, manifest: Manifest): Promise<string[]> {
  const reasons: string[] = [];
  for (const e of manifest.entries) {
    const bytes = await Bun.file(join(sceneDir(name), e.stored)).bytes();
    if (isBinary(bytes)) continue;
    for (const h of scanSecrets(entryLabel(e), new TextDecoder().decode(bytes))) {
      reasons.push(`${h.where} 第 ${h.line} 行疑似 ${h.kind}`);
    }
  }
  return reasons;
}

export function bodyLines(url: string, sessions: readonly SessionRef[]): string[] {
  const lines = [`现场包：${url}`];
  if (sessions.length > 0) lines.push(`Session：${sessions.map((s) => `${s.harness} ${s.id}`).join(", ")}`);
  return lines;
}

async function buildTarball(name: string, manifest: Manifest, workDir: string): Promise<string> {
  await Bun.write(join(workDir, "manifest.json"), `${JSON.stringify({ ...manifest, published: null }, null, 2)}\n`);
  const out = join(workDir, `${name}.tar.gz`);
  const r = await run(["tar", "-czf", out, "-C", sceneDir(name), "files", "-C", workDir, "manifest.json"], { env: { COPYFILE_DISABLE: "1" } });
  if (r.code !== 0) throw new EnvError(`tar 打包失败：${r.stderr.trim()}`);
  return out;
}

export async function publishScene(name: string, deps: PublishDeps): Promise<PublishResult> {
  const manifest = await loadManifest(name);
  if (manifest.entries.length === 0) return { kind: "refused", reasons: ["现场包没有任何条目，先 ghc scene commit"] };
  const repo = parseRepo(manifest.repo);
  if (repo === null) throw new EnvError(`manifest.repo「${manifest.repo}」不是 owner/name`);
  const reasons = await secretReasons(name, manifest);
  if (reasons.length > 0) return { kind: "refused", reasons };
  const workDir = await mkdtemp("/tmp/ghc-scene-");
  try {
    const tarPath = await buildTarball(name, manifest, workDir);
    const bytes = await Bun.file(tarPath).bytes();
    const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    const url = await deps.upload(tarPath, sha256);
    await saveManifest({ ...manifest, published: { url, sha256, at: new Date().toISOString() } });
    return { kind: "published", url, sha256, bytes: bytes.byteLength, lines: bodyLines(url, manifest.sessions) };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export type Drift =
  | { readonly kind: "same" }
  | { readonly kind: "changed"; readonly diff: string }
  | { readonly kind: "deleted" }
  | { readonly kind: "unchecked"; readonly reason: string };

export type EntryDrift = { readonly entry: RepoEntry; readonly drift: Drift };
export type DriftCounts = { readonly same: number; readonly changed: number; readonly deleted: number; readonly unchecked: number; readonly reference: number };

export async function classifyDrift(entry: RepoEntry, bundleDir: string, checkouts: readonly Checkout[]): Promise<Drift> {
  const repo = parseRepo(entry.repo);
  if (repo === null) return { kind: "unchecked", reason: `条目仓库「${entry.repo}」不是 owner/name` };
  const co = checkouts.find((c) => sameRepo(c.repo, repo));
  if (co === undefined) return { kind: "unchecked", reason: `没有 ${entry.repo} 的检出（用 --checkout PATH 指定）` };
  const local = join(co.path, entry.relPath);
  const localFile = Bun.file(local);
  if (!(await localFile.exists())) return { kind: "deleted" };
  const stored = join(bundleDir, entry.stored);
  const [a, b] = await Promise.all([Bun.file(stored).bytes(), localFile.bytes()]);
  if (a.byteLength === b.byteLength && a.every((v, i) => v === b[i])) return { kind: "same" };
  const diff = await run(["git", "diff", "--no-index", "--no-color", "--", entry.stored, local], { cwd: bundleDir });
  return { kind: "changed", diff: diff.stdout };
}

export async function driftOf(manifest: Manifest, bundleDir: string, checkouts: readonly Checkout[]): Promise<EntryDrift[]> {
  const out: EntryDrift[] = [];
  for (const e of manifest.entries) if (e.kind === "repo") out.push({ entry: e, drift: await classifyDrift(e, bundleDir, checkouts) });
  return out;
}

export function countDrift(manifest: Manifest, drifts: readonly EntryDrift[]): DriftCounts {
  const n = (k: Drift["kind"]): number => drifts.filter((d) => d.drift.kind === k).length;
  return {
    same: n("same"),
    changed: n("changed"),
    deleted: n("deleted"),
    unchecked: n("unchecked"),
    reference: manifest.entries.filter((e) => e.kind === "external").length,
  };
}

type Emit = {
  readonly json: boolean;
  readonly command: string;
  readonly ok: boolean;
  readonly status: CommandStatus;
  readonly summary: string;
  readonly reasons?: readonly string[];
  readonly warnings?: readonly string[];
  readonly nextSteps?: readonly string[];
  readonly data: Record<string, unknown>;
  readonly text: () => void;
};

function emit(e: Emit): void {
  if (e.json) {
    const envelope: JsonEnvelope = {
      ok: e.ok,
      command: e.command,
      status: e.status,
      summary: e.summary,
      reasons: e.reasons ?? [],
      warnings: e.warnings ?? [],
      nextSteps: e.nextSteps ?? [],
      data: e.data,
    };
    writeJson(envelope);
  } else {
    e.text();
    for (const w of e.warnings ?? []) process.stderr.write(`WARN  ${w}\n`);
    for (const s of e.nextSteps ?? []) process.stderr.write(`下一步：${s}\n`);
  }
}

export async function createCommand(name: string, repoText: string, json: boolean): Promise<number> {
  const repo = parseRepo(repoText);
  if (repo === null) throw new UsageError(`--repo「${repoText}」应写成 owner/repo`);
  const session = sessionFromEnv();
  const { dir, manifest } = await createScene(name, repo, session);
  const warnings = session === null ? ["没有找到会话 id（PI_SESSION_ID / AGY_CONVERSATION_ID / CLAUDE_SESSION_ID / CODEX_SESSION_ID），现场包不会记录 Session"] : [];
  emit({
    json,
    command: "scene create",
    ok: true,
    status: warnings.length > 0 ? "warn" : "pass",
    summary: `已创建现场包 ${name}（${manifest.repo}）：${dir}`,
    warnings,
    nextSteps: [`ghc scene commit ${name} <路径>...`],
    data: { dir, manifest },
    text: () => process.stdout.write(`${dir}\n`),
  });
  return 0;
}

export async function commitCommand(name: string, paths: readonly string[], json: boolean): Promise<number> {
  if (paths.length === 0) throw new UsageError("scene commit 需要至少一个文件或目录");
  const { manifest, items } = await commitPaths(name, paths, sessionFromEnv());
  emit({
    json,
    command: "scene commit",
    ok: true,
    status: "pass",
    summary: `现场包 ${name} 现有 ${manifest.entries.length} 个条目（本次处理 ${items.length} 个文件）`,
    nextSteps: [`ghc scene publish ${name}`],
    data: { items, entries: manifest.entries.length },
    text: () => {
      for (const i of items) process.stdout.write(`${i.action}\t${i.entry.kind}\t${i.entry.stored}\n`);
      process.stdout.write(`共 ${manifest.entries.length} 个条目\n`);
    },
  });
  return 0;
}

export async function publishCommand(name: string, json: boolean, deps: PublishDeps = liveDeps): Promise<number> {
  const result = await publishScene(name, deps);
  switch (result.kind) {
    case "refused":
      emit({
        json,
        command: "scene publish",
        ok: false,
        status: "fail",
        summary: `拒绝发布现场包 ${name}，没有上传任何东西`,
        reasons: result.reasons,
        data: {},
        text: () => {
          process.stderr.write(`ghc scene publish: 拒绝发布 ${name}，没有上传任何东西\n`);
          for (const r of result.reasons) process.stderr.write(`FAIL  ${r}\n`);
        },
      });
      return 1;
    case "published":
      emit({
        json,
        command: "scene publish",
        ok: true,
        status: "pass",
        summary: `已发布现场包 ${name}（${result.bytes} 字节）：${result.url}`,
        nextSteps: ["把下面两行写进 issue 头部（第一个 ## 之前）"],
        data: { url: result.url, sha256: result.sha256, bytes: result.bytes, lines: result.lines },
        text: () => process.stdout.write(`${result.lines.join("\n")}\n`),
      });
      return 0;
  }
}
