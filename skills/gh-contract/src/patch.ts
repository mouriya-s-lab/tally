import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneRepo, fetchRefs } from "./git.ts";
import { prCommitRange } from "./github.ts";
import { EnvError, type ProcResult, run, runOk } from "./proc.ts";
import { type Ref, type Repo, repoKey } from "./ref.ts";

export type PatchId = string;

export const EMPTY_PATCH: PatchId = "0".repeat(40);

const PATCH_ID = /^[0-9a-f]{40}$/;

export const isPatchId = (s: string): s is PatchId => PATCH_ID.test(s);

export type PatchIds = {
  readonly patchId: PatchId;
  readonly patchIdU0: PatchId;
};

export function stripDiffContext(diff: string): string {
  if (diff.trim() === "") return "";
  const lines = diff.split("\n");
  const out: string[] = [];
  let inHunk = false;
  let inBinary = false;
  let hunkLines: string[] = [];

  const flushHunk = (): void => {
    if (hunkLines.length === 0) return;
    let oldCount = 0;
    let newCount = 0;
    for (const line of hunkLines) {
      if (line.startsWith("-")) oldCount += 1;
      else if (line.startsWith("+")) newCount += 1;
    }
    out.push(`@@ -1,${oldCount} +1,${newCount} @@`);
    out.push(...hunkLines);
    hunkLines = [];
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flushHunk();
      inHunk = false;
      inBinary = false;
      out.push(line);
      continue;
    }
    if (inBinary) {
      out.push(line);
      if (line === "") inBinary = false;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith("@@ ")) {
        inHunk = true;
        continue;
      }
      if (line === "GIT binary patch") inBinary = true;
      out.push(line);
      continue;
    }
    if (line.startsWith("@@ ")) {
      flushHunk();
      continue;
    }
    if (line.startsWith(" ")) {
      flushHunk();
      continue;
    }
    if (line.startsWith("+") || line.startsWith("-") || line.startsWith("\\")) {
      hunkLines.push(line);
      continue;
    }
    flushHunk();
    inHunk = false;
    out.push(line);
  }
  flushHunk();
  return out.join("\n");
}

export async function patchIdOfDiff(diff: string): Promise<PatchId> {
  if (diff.trim() === "") return EMPTY_PATCH;
  const r = await run(["git", "patch-id", "--stable"], { stdin: diff });
  if (r.code !== 0) throw new EnvError(`git patch-id (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim() || "(无输出)"}`);
  const id = r.stdout.trim().split(/\s+/)[0] ?? "";
  if (!isPatchId(id)) throw new EnvError(`git patch-id: unexpected output ${JSON.stringify(r.stdout.trim())}`);
  return id;
}

export async function patchIdU0OfDiff(diff: string): Promise<PatchId> {
  return patchIdOfDiff(stripDiffContext(diff));
}

export async function patchIdsOfDiff(diff: string): Promise<PatchIds> {
  const [patchId, patchIdU0] = await Promise.all([patchIdOfDiff(diff), patchIdU0OfDiff(diff)]);
  return { patchId, patchIdU0 };
}

async function localDiff(path: string, baseRef: string, head: string): Promise<string> {
  const base = (await runOk(["git", "-C", path, "merge-base", baseRef, head])).trim();
  return runOk([
    "git",
    "-C",
    path,
    "-c",
    "diff.algorithm=myers",
    "-c",
    "diff.renames=false",
    "-c",
    "diff.noprefix=false",
    "diff",
    "--no-ext-diff",
    "--no-color",
    `${base}..${head}`,
  ]);
}

export async function localPatchId(path: string, baseRef: string, head = "HEAD"): Promise<PatchId> {
  return patchIdOfDiff(await localDiff(path, baseRef, head));
}

export async function localPatchIds(path: string, baseRef: string, head = "HEAD"): Promise<PatchIds> {
  return patchIdsOfDiff(await localDiff(path, baseRef, head));
}

const DIFF_TOO_LARGE = /too_large|diff exceeded the maximum number of/;

async function clonedDiff(repo: Repo, base: string, head: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "ghc-diff-"));
  try {
    const dir = join(root, "repo.git");
    await cloneRepo(repo, dir, ["--bare", "--filter=blob:none"]);
    await fetchRefs(dir, "origin", [`+${base}:refs/ghc/base`, `+${head}:refs/ghc/head`]);
    return await localDiff(dir, "refs/ghc/base", "refs/ghc/head");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function orClonedDiff(rendered: ProcResult, repo: Repo, range: () => Promise<{ readonly base: string; readonly head: string }>): Promise<ProcResult> {
  if (rendered.code === 0 || !DIFF_TOO_LARGE.test(rendered.stderr)) return rendered;
  const { base, head } = await range();
  return { code: 0, stdout: await clonedDiff(repo, base, head), stderr: "" };
}

function diffText(r: ProcResult, what: string): string {
  if (r.code === 0) return r.stdout;
  throw new EnvError(`${what} failed (exit ${r.code}): ${r.stderr.trim() || r.stdout.trim() || "(无 stdout/stderr 输出)"}`);
}

export async function prDiff(pr: Ref): Promise<ProcResult> {
  const rendered = await run(["gh", "pr", "diff", String(pr.number), "--repo", repoKey(pr.repo), "--color", "never"]);
  return orClonedDiff(rendered, pr.repo, () => prCommitRange(pr));
}

export async function compareDiff(repo: Repo, base: string, head: string): Promise<string> {
  const rendered = await run(["gh", "api", `repos/${repoKey(repo)}/compare/${base}...${head}`, "-H", "Accept: application/vnd.github.diff"]);
  return diffText(await orClonedDiff(rendered, repo, async () => ({ base, head })), `compare ${repoKey(repo)} ${base}...${head}`);
}

export async function prPatchIds(pr: Ref): Promise<PatchIds> {
  return patchIdsOfDiff(diffText(await prDiff(pr), `gh pr diff ${pr.number} --repo ${repoKey(pr.repo)}`));
}
