import { compareDiff } from "./github.ts";
import { field, obj, str } from "./json.ts";
import { EnvError, run, runOk } from "./proc.ts";
import { type Ref, refKey, repoKey } from "./ref.ts";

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

const DIFF_TOO_LARGE = /HTTP 406|too_large/;

export async function prDiff(pr: Ref, exec: typeof runOk = runOk): Promise<string> {
  const target = [String(pr.number), "--repo", repoKey(pr.repo)];
  try {
    return await exec(["gh", "pr", "diff", ...target, "--color", "never"]);
  } catch (error) {
    if (!(error instanceof EnvError) || !DIFF_TOO_LARGE.test(error.message)) throw error;
  }
  const ends = obj(JSON.parse(await exec(["gh", "pr", "view", ...target, "--json", "baseRefOid,headRefOid"])), "pr");
  return compareDiff(pr.repo, str(field(ends, "baseRefOid"), "baseRefOid"), str(field(ends, "headRefOid"), "headRefOid"), exec);
}

export async function prPatchIds(pr: Ref): Promise<PatchIds> {
  return patchIdsOfDiff(await prDiff(pr));
}

const mergedPatchIds = new Map<string, Promise<PatchIds>>();

export function mergedPrPatchIds(pr: Ref): Promise<PatchIds> {
  const key = refKey(pr);
  const hit = mergedPatchIds.get(key);
  if (hit !== undefined) return hit;
  const pending = prPatchIds(pr);
  mergedPatchIds.set(key, pending);
  pending.catch(() => mergedPatchIds.delete(key));
  return pending;
}
