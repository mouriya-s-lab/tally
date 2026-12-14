import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { checkoutAt } from "./git.ts";
import { runOk } from "./proc.ts";
import { type PublishDeps, classifyDrift, commitPaths, createScene, driftOf, loadManifest, publishScene, type RepoEntry, sessionFromEnv } from "./scene.ts";
import { roleArnFor } from "./silo.ts";

let root: string;
let repoDir: string;
let externalDir: string;
const previousState = process.env.XDG_STATE_HOME;

const git = (...args: string[]): Promise<string> => runOk(["git", "-C", repoDir, "-c", "user.email=t@example.com", "-c", "user.name=t", ...args]);

beforeAll(async () => {
  root = await mkdtemp("/tmp/ghc-scene-test-");
  process.env.XDG_STATE_HOME = join(root, "state");
  repoDir = join(root, "widgets");
  externalDir = join(root, "elsewhere");
  await mkdir(repoDir, { recursive: true });
  await mkdir(externalDir, { recursive: true });
  await runOk(["git", "init", "-q", repoDir]);
  await git("remote", "add", "origin", "https://github.com/Acme/Widgets.git");
  await Bun.write(join(repoDir, "src", "a.txt"), "one\n");
  await git("add", ".");
  await git("commit", "-q", "-m", "init");
});

afterAll(async () => {
  if (previousState === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = previousState;
  await rm(root, { recursive: true, force: true });
});

const acme = { owner: "Acme", name: "Widgets" };

describe("RoleArn", () => {
  test("derives the MinIO role from the client id", () => {
    expect(roleArnFor("silo-ririagent")).toBe("arn:minio:iam:::role/rZT8tC44VYbVSc8SsS0CdUGsfN8");
  });
});

describe("commit", () => {
  test("a repo file committed again replaces its entry, an identical external file dedupes", async () => {
    await createScene("upsert", acme, null);
    const file = join(repoDir, "src", "a.txt");
    const head = (await git("rev-parse", "HEAD")).trim();

    const first = await commitPaths("upsert", [file], null);
    expect(first.items.map((i) => i.action)).toEqual(["added"]);
    const entry = first.manifest.entries[0] as RepoEntry;
    expect(entry).toMatchObject({ kind: "repo", repo: "Acme/Widgets", relPath: "src/a.txt", commit: head, stored: "files/repo/Acme/Widgets/src/a.txt" });

    await Bun.write(file, "two\n");
    const second = await commitPaths("upsert", [file], null);
    expect(second.items.map((i) => i.action)).toEqual(["replaced"]);
    expect(second.manifest.entries).toHaveLength(1);
    expect((second.manifest.entries[0] as RepoEntry).sha256).not.toBe(entry.sha256);
    expect(await Bun.file(join(root, "state", "ghc", "scenes", "upsert", entry.stored)).text()).toBe("two\n");

    await Bun.write(join(externalDir, "first.log"), "same bytes\n");
    await Bun.write(join(externalDir, "second.log"), "same bytes\n");
    const ext = await commitPaths("upsert", [externalDir], null);
    expect(ext.items.map((i) => i.action)).toEqual(["added", "unchanged"]);
    const externals = (await loadManifest("upsert")).entries.filter((e) => e.kind === "external");
    expect(externals).toHaveLength(1);
    expect(externals[0]?.stored).toMatch(/^files\/external\/[0-9a-f]{12}-first\.log$/);
  });

  test("directories are walked without descending into .git", async () => {
    await createScene("walk", acme, null);
    const { manifest } = await commitPaths("walk", [repoDir], null);
    expect(manifest.entries.map((e) => (e.kind === "repo" ? e.relPath : e.name))).toEqual(["src/a.txt"]);
  });
});

describe("drift", () => {
  test("classifies same, changed, deleted and unchecked against a checkout", async () => {
    await createScene("drift", acme, null);
    const file = join(repoDir, "src", "drift.txt");
    await Bun.write(file, "base\n");
    const { manifest } = await commitPaths("drift", [file], null);
    const bundle = join(root, "state", "ghc", "scenes", "drift");
    const entry = manifest.entries[0] as RepoEntry;
    const co = await checkoutAt(repoDir);

    expect((await classifyDrift(entry, bundle, [co])).kind).toBe("same");

    await Bun.write(file, "changed\n");
    const changed = await classifyDrift(entry, bundle, [co]);
    expect(changed.kind).toBe("changed");
    if (changed.kind === "changed") {
      expect(changed.diff).toContain("-base");
      expect(changed.diff).toContain("+changed");
    }

    await rm(file);
    expect((await classifyDrift(entry, bundle, [co])).kind).toBe("deleted");

    expect((await classifyDrift(entry, bundle, [])).kind).toBe("unchecked");
    const other = { path: externalDir, repo: { owner: "other", name: "repo" } };
    expect((await classifyDrift(entry, bundle, [other])).kind).toBe("unchecked");

    const all = await driftOf(manifest, bundle, [co]);
    expect(all.map((d) => d.drift.kind)).toEqual(["deleted"]);
  });
});

describe("publish", () => {
  const neverUpload = (calls: string[]): PublishDeps => ({
    isPrivate: async () => false,
    upload: async (tarPath) => {
      calls.push(tarPath);
      return "https://example.invalid/never";
    },
  });

  test("refuses on a secret hit before anything is uploaded", async () => {
    await createScene("leaky", acme, null);
    await Bun.write(join(externalDir, "env.txt"), `token = ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}\n`);
    await commitPaths("leaky", [join(externalDir, "env.txt")], null);
    const calls: string[] = [];
    const result = await publishScene("leaky", neverUpload(calls));
    expect(result.kind).toBe("refused");
    if (result.kind === "refused") expect(result.reasons.join("\n")).toContain("env.txt");
    expect(calls).toEqual([]);
  });

  test("refuses an empty scene and a private repo without uploading", async () => {
    await createScene("empty", acme, null);
    const calls: string[] = [];
    expect((await publishScene("empty", neverUpload(calls))).kind).toBe("refused");

    await createScene("priv", acme, null);
    await commitPaths("priv", [join(repoDir, "src", "a.txt")], null);
    const priv = await publishScene("priv", { isPrivate: async () => true, upload: neverUpload(calls).upload });
    expect(priv.kind).toBe("refused");
    expect(calls).toEqual([]);
  });

  test("a clean scene uploads one tarball holding the manifest and the files, and records the link", async () => {
    await createScene("clean", acme, { harness: "omp", id: "01a242e9-e7ca-7293-ad65-c68e4c62173e" });
    await commitPaths("clean", [join(repoDir, "src", "a.txt")], null);
    let listing = "";
    const result = await publishScene("clean", {
      isPrivate: async () => false,
      upload: async (tarPath, sha256) => {
        listing = await runOk(["tar", "-tzf", tarPath]);
        return `https://example.invalid/${sha256}.tar.gz`;
      },
    });
    expect(listing).toContain("manifest.json");
    expect(listing).toContain("files/repo/Acme/Widgets/src/a.txt");
    expect(result.kind).toBe("published");
    if (result.kind === "published") {
      expect(result.lines).toEqual([`现场包：${result.url}`, "Session：omp 01a242e9-e7ca-7293-ad65-c68e4c62173e"]);
      expect((await loadManifest("clean")).published?.sha256).toBe(result.sha256);
    }
  });

  test("records and detects multi-harness sessions from environment variables", async () => {
    const id = "7964c7d5-0f7e-4c83-b6cd-961b6d18f5b0";
    expect(sessionFromEnv({ AGY_CONVERSATION_ID: id })).toEqual({ harness: "agy", id });
    expect(sessionFromEnv({ CLAUDE_SESSION_ID: id })).toEqual({ harness: "claude", id });
    expect(sessionFromEnv({ CODEX_SESSION_ID: id })).toEqual({ harness: "codex", id });
    await createScene("agy-scene", acme, { harness: "agy", id });
    expect((await loadManifest("agy-scene")).sessions).toEqual([{ harness: "agy", id }]);
  });
});
