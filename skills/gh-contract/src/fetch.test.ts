import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { type CheckoutPlan, placeReviewCheckout, planReviewCheckout } from "./fetch.ts";
import { run, runOk, UsageError } from "./proc.ts";

const GITHUB_URL = "https://github.com/acme/app.git";
const repo = { owner: "acme", name: "app" };

let root: string;
let seed: string;
let upstream: string;
let prHead: string;
let commits = 0;

const git = (dir: string, ...args: string[]): Promise<string> => runOk(["git", "-C", dir, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args]);
const rev = async (dir: string, r = "HEAD"): Promise<string> => (await git(dir, "rev-parse", r)).trim();
async function advanceBase(): Promise<string> {
  commits += 1;
  await Bun.write(join(seed, "base.txt"), `${commits}\n`);
  await git(seed, "add", "base.txt");
  await git(seed, "commit", "-q", "-m", `base ${commits}`);
  await git(seed, "push", "-q", upstream, "main");
  return rev(seed);
}

async function cloneAs(name: string, originUrl: string): Promise<string> {
  const dir = join(root, name);
  await runOk(["git", "clone", "-q", "--no-tags", upstream, dir]);
  await git(dir, "remote", "set-url", "origin", originUrl);
  return dir;
}

async function plan(paths: readonly string[]): Promise<CheckoutPlan> {
  const p = await planReviewCheckout(repo, paths);
  if (p === null) throw new Error("planReviewCheckout returned null for a non-empty path list");
  return p;
}

async function expectDetachedReview(path: string, baseTip: string): Promise<void> {
  expect(await rev(path)).toBe(prHead);
  expect((await run(["git", "-C", path, "symbolic-ref", "-q", "HEAD"])).code).not.toBe(0);
  expect(await rev(path, "origin/main")).toBe(baseTip);
  expect((await git(path, "diff", "--name-only", "origin/main...HEAD")).trim()).toBe("feature.txt");
}

beforeAll(async () => {
  root = await mkdtemp("/tmp/ghc-fetch-test-");
  seed = join(root, "seed");
  upstream = join(root, "upstream.git");
  await runOk(["git", "init", "-q", "-b", "main", seed]);
  await Bun.write(join(seed, "a.txt"), "one\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "-q", "-m", "init");
  await git(seed, "switch", "-q", "-c", "feature");
  await Bun.write(join(seed, "feature.txt"), "feature\n");
  await git(seed, "add", "feature.txt");
  await git(seed, "commit", "-q", "-m", "feature");
  prHead = await rev(seed);
  await git(seed, "switch", "-q", "main");
  await runOk(["git", "init", "-q", "--bare", "-b", "main", upstream]);
  await git(seed, "push", "-q", upstream, "main", `${prHead}:refs/pull/7/head`);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("PR review checkout", () => {
  test("a missing path is cloned and left detached on the PR head with origin/<base> at the base tip", async () => {
    const baseTip = await advanceBase();
    const path = join(root, "fresh", "review");
    const p = await plan([path]);
    expect(p).toEqual({ kind: "clone", path });

    const placed = await placeReviewCheckout(p, { ref: { repo, number: 7 }, headRefOid: prHead, baseRefName: "main" }, async (_repo, dir) => {
      await runOk(["git", "clone", "-q", "--no-tags", upstream, dir]);
    });

    expect(placed).toEqual({ path, head: prHead, base: "origin/main" });
    await expectDetachedReview(path, baseTip);
  });

  test("a clean checkout of the PR's repo is moved in place to the PR head and its stale origin/<base> is refreshed", async () => {
    const dir = await cloneAs("existing", GITHUB_URL);
    const branchTip = await rev(dir);
    const baseTip = await advanceBase();
    expect(await rev(dir, "origin/main")).toBe(branchTip);

    const p = await plan([dir]);
    expect(p).toEqual({ kind: "reuse", path: realpathSync(dir) });
    await git(dir, "config", `url.${upstream}.insteadOf`, GITHUB_URL);

    const placed = await placeReviewCheckout(p, { ref: { repo, number: 7 }, headRefOid: prHead, baseRefName: "main" });

    expect(placed).toEqual({ path: realpathSync(dir), head: prHead, base: "origin/main" });
    await expectDetachedReview(dir, baseTip);
    expect(await rev(dir, "refs/heads/main")).toBe(branchTip);
  });

  test("a non-checkout, another repo's checkout, a checkout with tracked changes, or several paths are refused before HEAD moves", async () => {
    const plain = join(root, "plain");
    await mkdir(plain, { recursive: true });
    await expect(planReviewCheckout(repo, [plain])).rejects.toThrow(UsageError);
    await expect(planReviewCheckout(repo, [plain])).rejects.toThrow("is not inside a git checkout");

    const other = await cloneAs("other", "https://github.com/other/repo.git");
    const otherHead = await rev(other);
    await expect(planReviewCheckout(repo, [other])).rejects.toThrow("--checkout 指向 other/repo，PR 属于 acme/app");
    expect(await rev(other)).toBe(otherHead);

    const dirty = await cloneAs("dirty", GITHUB_URL);
    const dirtyHead = await rev(dirty);
    await Bun.write(join(dirty, "a.txt"), "edited\n");
    await expect(planReviewCheckout(repo, [dirty])).rejects.toThrow("有未提交的改动");
    expect(await rev(dirty)).toBe(dirtyHead);
    expect(await Bun.file(join(dirty, "a.txt")).text()).toBe("edited\n");

    await expect(planReviewCheckout(repo, [plain, dirty])).rejects.toThrow("PR 只接受一个 --checkout，收到 2 个");
  });
});
