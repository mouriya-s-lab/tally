import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MERGE_QUEUE_LABELS,
  type RadarAnomaly,
  type RadarReport,
  scanInFlightRadar as scanInFlightRadarContract,
} from "./contract/index.ts";
import { UsageError } from "./proc.ts";
import {
  type RadarDeps,
  type RadarIssueSnapshot,
  type RadarPrSnapshot,
  readActiveConductorRoots,
  scanInFlightRadar,
} from "./radar.ts";
import type { Repo } from "./ref.ts";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const minsAgo = (m: number): string => new Date(NOW - m * 60_000).toISOString();
const APP: Repo = { owner: "acme", name: "app" };

function baseIssue(overrides: Partial<RadarIssueSnapshot> = {}): RadarIssueSnapshot {
  return {
    ref: { repo: APP, number: 1 },
    title: "Root issue",
    url: "https://github.com/acme/app/issues/1",
    state: "OPEN",
    createdAt: minsAgo(300),
    updatedAt: minsAgo(10),
    labels: ["ghc"],
    parent: null,
    subIssues: [],
    ...overrides,
  };
}

function basePr(overrides: Partial<RadarPrSnapshot> = {}): RadarPrSnapshot {
  return {
    ref: { repo: APP, number: 10 },
    title: "Tree acme/app#1: Root issue",
    url: "https://github.com/acme/app/pull/10",
    state: "OPEN",
    isDraft: false,
    body: "Tree acme/app#1\n\n## 摘要\nx",
    headRefName: "tree/acme-app-1",
    baseRefName: "main",
    defaultBranch: "main",
    mergeable: "MERGEABLE",
    createdAt: minsAgo(200),
    updatedAt: minsAgo(10),
    headCommittedAt: minsAgo(10),
    labels: ["ghc"],
    closingIssues: [{ repo: APP, number: 1 }],
    checks: [{ name: "test", state: "success", conclusion: "SUCCESS", startedAt: minsAgo(12), completedAt: minsAgo(10) }],
    latestKeepaliveAt: null,
    ...overrides,
  };
}

describe("ghc radar", () => {
  test("classifies all 7 anomaly kinds accurately and ignores unlabeled non-tree objects", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ghc-radar-unit-"));
    try {
      mkdirSync(join(tmp, "agendas", "acme__app__5"), { recursive: true });
      writeFileSync(
        join(tmp, "agendas", "acme__app__5", "daemon.pid"),
        JSON.stringify({ pid: process.pid, rootKey: "acme/app#5", agendaId: "acme__app__5" }),
      );
      mkdirSync(join(tmp, "agendas", "acme__app__1"), { recursive: true });
      writeFileSync(
        join(tmp, "agendas", "acme__app__1", "daemon.pid"),
        JSON.stringify({ pid: 999991, rootKey: "acme/app#1", agendaId: "acme__app__1" }),
      );

      const issues: RadarIssueSnapshot[] = [
        baseIssue({ ref: { repo: APP, number: 1 }, title: "Active with transit PR", updatedAt: minsAgo(90) }),
        baseIssue({ ref: { repo: APP, number: 2 }, title: "Dangling stale root", updatedAt: minsAgo(120) }),
        baseIssue({ ref: { repo: APP, number: 3 }, title: "Fresh root", updatedAt: minsAgo(15) }),
        baseIssue({
          ref: { repo: APP, number: 4 },
          title: "Child issue",
          parent: { repo: APP, number: 1 },
          updatedAt: minsAgo(200),
        }),
        baseIssue({ ref: { repo: APP, number: 5 }, title: "Managed by live conductor", updatedAt: minsAgo(180) }),
        baseIssue({
          ref: { repo: APP, number: 6 },
          title: "Root with open delivery PR for child",
          updatedAt: minsAgo(180),
          subIssues: [{ ref: { repo: APP, number: 60 }, state: "OPEN" }],
        }),
        baseIssue({
          ref: { repo: APP, number: 7 },
          title: "Unlabeled stale issue",
          labels: ["enhancement"],
          updatedAt: minsAgo(500),
        }),
      ];

      const prs: RadarPrSnapshot[] = [
        basePr({
          ref: { repo: APP, number: 11 },
          title: "Conflicting delivery PR",
          body: "Closes acme/app#60\n\n## 摘要\nx",
          headRefName: "issue/60-fix",
          baseRefName: "tree/acme-app-6",
          mergeable: "CONFLICTING",
          updatedAt: minsAgo(20),
          headCommittedAt: minsAgo(20),
          closingIssues: [{ repo: APP, number: 60 }],
        }),
        basePr({
          ref: { repo: APP, number: 12 },
          title: "Action required transit PR",
          body: "Tree acme/app#5\n\n## 摘要\nx",
          headRefName: "tree/acme-app-5",
          labels: ["ghc", MERGE_QUEUE_LABELS.actionRequired],
          updatedAt: minsAgo(15),
          headCommittedAt: minsAgo(15),
        }),
        basePr({
          ref: { repo: APP, number: 13 },
          title: "Lease expiring transit PR",
          body: "Tree acme/app#5\n\n## 摘要\nx",
          headRefName: "tree/acme-app-5",
          labels: ["ghc", MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
          updatedAt: minsAgo(5),
          headCommittedAt: minsAgo(95),
          latestKeepaliveAt: minsAgo(80),
        }),
        basePr({
          ref: { repo: APP, number: 14 },
          title: "Failed check transit PR",
          body: "Tree acme/app#1\n\n## 摘要\nx",
          headRefName: "tree/acme-app-1",
          updatedAt: minsAgo(10),
          headCommittedAt: minsAgo(10),
          checks: [
            { name: "test", state: "failure", conclusion: "FAILURE", startedAt: minsAgo(12), completedAt: minsAgo(10) },
            { name: "evidence/gui", state: "failure", conclusion: "FAILURE", startedAt: minsAgo(12), completedAt: minsAgo(10) },
          ],
        }),
        basePr({
          ref: { repo: APP, number: 15 },
          title: "Queued check stalled PR",
          body: "Tree acme/app#5\n\n## 摘要\nx",
          headRefName: "tree/acme-app-5",
          updatedAt: minsAgo(15),
          headCommittedAt: minsAgo(15),
          checks: [
            { name: "build", state: "pending", conclusion: null, startedAt: minsAgo(75), completedAt: null },
          ],
        }),
        basePr({
          ref: { repo: APP, number: 16 },
          title: "Orphan transit PR with closed root",
          body: "Tree acme/app#99\n\n## 摘要\nx",
          headRefName: "tree/acme-app-99",
          updatedAt: minsAgo(5),
          headCommittedAt: minsAgo(5),
          closingIssues: [{ repo: APP, number: 99 }],
        }),
        basePr({
          ref: { repo: APP, number: 17 },
          title: "Orphan stale transit PR without conductor",
          body: "Tree acme/app#1\n\n## 摘要\nx",
          headRefName: "tree/acme-app-1",
          updatedAt: minsAgo(95),
          headCommittedAt: minsAgo(95),
        }),
        basePr({
          ref: { repo: APP, number: 18 },
          title: "Unlabeled normal PR",
          body: "Plain change",
          headRefName: "feat/plain",
          baseRefName: "main",
          labels: [],
          mergeable: "CONFLICTING",
          updatedAt: minsAgo(200),
          headCommittedAt: minsAgo(200),
        }),
      ];

      const deps: RadarDeps = {
        currentRepo: async () => APP,
        discoverReposForOwner: async () => [APP],
        loadRepoInFlight: async () => ({ defaultBranch: "main", issues, prs, claims: [] }),
        getIssueState: async (ref) => (ref.number === 99 ? "CLOSED" : "OPEN"),
        isProcessAlive: (pid) => pid === process.pid,
      };

      const report: RadarReport = await scanInFlightRadar(
        { repos: ["acme/app"], staleMinutes: 60, leaseMinutes: 75, conductorDir: tmp, now: NOW },
        deps,
      );

      expect(report.repos).toEqual(["acme/app"]);
      expect(report.openManagedIssues).toBe(6);
      expect(report.openManagedPrs).toBe(7);
      expect(report.activeConductorRoots).toEqual(["acme/app#5"]);

      const byKind = (kind: RadarAnomaly["kind"]) => report.anomalies.filter((a) => a.kind === kind);

      expect(byKind("conflicting_pr").map((a) => a.ref)).toEqual(["acme/app#11"]);
      expect(byKind("queue_action_required").map((a) => a.ref)).toEqual(["acme/app#12"]);
      expect(byKind("queue_lease_expiring").map((a) => a.ref)).toEqual(["acme/app#13"]);
      expect(byKind("queue_lease_expiring")[0]?.ageMinutes).toBe(80);
      expect(byKind("failed_or_cancelled_checks").map((a) => a.ref)).toEqual(["acme/app#14"]);
      expect(byKind("queued_check_stalled").map((a) => a.ref)).toEqual(["acme/app#15"]);
      expect(byKind("queued_check_stalled")[0]?.ageMinutes).toBe(75);
      expect(byKind("orphan_transit_pr").map((a) => a.ref)).toEqual(["acme/app#16", "acme/app#17"]);
      expect(byKind("dangling_open_issue").map((a) => a.ref)).toEqual(["acme/app#2"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("respects keepalive lease refresh, evidence/ check exclusion, and GitHub authority over local conductor", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ghc-radar-auth-"));
    try {
      mkdirSync(join(tmp, "agendas", "acme__app__50"), { recursive: true });
      writeFileSync(
        join(tmp, "agendas", "acme__app__50", "daemon.pid"),
        JSON.stringify({ pid: process.pid, rootKey: "acme/app#50", agendaId: "acme__app__50" }),
      );

      const deps: RadarDeps = {
        currentRepo: async () => APP,
        discoverReposForOwner: async () => [APP],
        loadRepoInFlight: async () => ({
          defaultBranch: "main",
          claims: [],
          issues: [],
          prs: [
            basePr({
              ref: { repo: APP, number: 51 },
              body: "Tree acme/app#50\n\n## 摘要\nx",
              headRefName: "tree/acme-app-50",
              labels: ["ghc", MERGE_QUEUE_LABELS.preparing, MERGE_QUEUE_LABELS.processing],
              updatedAt: minsAgo(90),
              headCommittedAt: minsAgo(100),
              latestKeepaliveAt: minsAgo(10),
              checks: [
                { name: "evidence/manual", state: "failure", conclusion: "FAILURE", startedAt: minsAgo(10), completedAt: minsAgo(9) },
                { name: "test", state: "success", conclusion: "SUCCESS", startedAt: minsAgo(10), completedAt: minsAgo(9) },
              ],
              closingIssues: [{ repo: APP, number: 50 }],
            }),
          ],
        }),
        getIssueState: async () => "CLOSED",
        isProcessAlive: (pid) => pid === process.pid,
      };

      const report = await scanInFlightRadar({ repos: ["acme/app"], conductorDir: tmp, now: NOW }, deps);
      expect(report.openManagedIssues).toBe(0);
      expect(report.activeConductorRoots).toEqual(["acme/app#50"]);
      expect(report.anomalies.map((a) => a.kind)).toEqual(["orphan_transit_pr"]);
      expect(report.anomalies[0]?.summary).toContain("已在 GitHub 关闭");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("readActiveConductorRoots filters dead pids and terminal states and degrades cleanly when absent", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ghc-radar-conductor-"));
    try {
      expect(await readActiveConductorRoots(join(tmp, "missing"))).toEqual([]);
      expect(await readActiveConductorRoots(null)).toEqual([]);

      mkdirSync(join(tmp, "agendas", "a"), { recursive: true });
      writeFileSync(join(tmp, "agendas", "a", "daemon.pid"), JSON.stringify({ pid: 101, rootKey: "acme/app#1" }));
      writeFileSync(join(tmp, "agendas", "a", "state.json"), JSON.stringify({ rootKey: "acme/app#1", status: "running" }));

      mkdirSync(join(tmp, "agendas", "b"), { recursive: true });
      writeFileSync(join(tmp, "agendas", "b", "daemon.pid"), JSON.stringify({ pid: 102, rootKey: "acme/app#2" }));
      writeFileSync(join(tmp, "agendas", "b", "state.json"), JSON.stringify({ rootKey: "acme/app#2", status: "completed" }));

      mkdirSync(join(tmp, "agendas", "c"), { recursive: true });
      writeFileSync(join(tmp, "agendas", "c", "daemon.pid"), JSON.stringify({ pid: 103, rootKey: "acme/app#3" }));

      writeFileSync(
        join(tmp, "pool.json"),
        JSON.stringify({
          version: 1,
          entries: [
            { rootKey: "acme/app#3", status: "running" },
            { rootKey: "acme/api#4", status: "running", pid: 104 },
          ],
        }),
      );

      const roots = await readActiveConductorRoots(tmp, (pid) => pid === 101 || pid === 104);
      expect(roots).toEqual(["acme/api#4", "acme/app#1"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("re-exports scanInFlightRadar via contract/index.ts and rejects invalid options", async () => {
    expect(scanInFlightRadarContract).toBe(scanInFlightRadar);
    await expect(scanInFlightRadar({ staleMinutes: 0 })).rejects.toBeInstanceOf(UsageError);
    await expect(scanInFlightRadar({ leaseMinutes: -5 })).rejects.toBeInstanceOf(UsageError);
    await expect(scanInFlightRadar({ repos: ["not-a-repo"] })).rejects.toBeInstanceOf(UsageError);
  });

  test("ghc radar CLI runs end-to-end with --owner, --fail-on-stall, --json, help, and non-git error", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ghc-radar-cli-"));
    try {
      const fakeBin = join(tmp, "bin");
      mkdirSync(fakeBin, { recursive: true });
      const conductorDir = join(tmp, "conductor");
      mkdirSync(conductorDir, { recursive: true });
      const oldIso = new Date(Date.now() - 120 * 60_000).toISOString();

      const fakeGh = [
        "#!/bin/sh",
        'if [ "$1" = api ] && [ "$2" = graphql ]; then',
        '  body=$(cat)',
        '  case "$body" in',
        '    *ownerDiscover*|*treeHeadPrs*)',
        '      printf \'%s\\n\' \'{"data":{"issues":{"nodes":[{"repository":{"nameWithOwner":"acme/app","isArchived":false}},{"repository":{"nameWithOwner":"acme/old","isArchived":true}}]},"ghcPrs":{"nodes":[]},"treeHeadPrs":{"nodes":[]},"treeBasePrs":{"nodes":[]}}}\'',
        '      exit 0 ;;',
        '    *issues\\(states:*)',
        `      printf '%s\\n' '{"data":{"repository":{"defaultBranchRef":{"name":"main"},"issues":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"number":8,"title":"Stale root","url":"https://github.com/acme/app/issues/8","state":"OPEN","createdAt":"${oldIso}","updatedAt":"${oldIso}","labels":{"nodes":[{"name":"ghc"}]},"parent":null,"subIssues":{"nodes":[]}}]}}}}'`,
        '      exit 0 ;;',
        '    *pullRequests\\(states:*)',
        `      printf '%s\\n' '{"data":{"repository":{"defaultBranchRef":{"name":"main"},"pullRequests":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"number":21,"title":"Conflicting PR","url":"https://github.com/acme/app/pull/21","state":"OPEN","isDraft":false,"body":"Closes acme/app#99","headRefName":"issue/99","baseRefName":"tree/acme-app-99","mergeable":"CONFLICTING","createdAt":"${oldIso}","updatedAt":"${oldIso}","labels":{"nodes":[{"name":"ghc"},{"name":"merge-queue: preparing"},{"name":"merge-queue: processing"}]},"closingIssuesReferences":{"nodes":[]},"commits":{"nodes":[{"commit":{"committedDate":"${oldIso}","statusCheckRollup":{"contexts":{"nodes":[]}}}}]}}]}}}}'`,
        '      exit 0 ;;',
        '  esac',
        'fi',
        'case "$2" in',
        '  *git/matching-refs/tally/claim/*) echo "[]"; exit 0 ;;',
        `  *git/matching-refs/tally/queue/*) echo '[{"ref":"refs/tally/queue/acme/app/99","object":{"sha":"q1"}}]'; exit 0 ;;`,
        `  *git/commits/q1) printf '%s\\n' '${JSON.stringify({
          message: JSON.stringify({ pr: 21, enteredAt: oldIso, phase: "verifying", bug: false }),
          committer: { date: oldIso },
        })}'; exit 0 ;;`,
        "esac",
        'echo "unexpected gh args: $*" >&2',
        'exit 1',
      ].join("\n");
      writeFileSync(join(fakeBin, "gh"), fakeGh);
      chmodSync(join(fakeBin, "gh"), 0o755);

      const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` };
      const mainPath = join(import.meta.dir, "main.ts");

      const help = Bun.spawnSync([process.execPath, mainPath, "radar", "--help"], { env });
      expect(help.exitCode).toBe(0);
      expect(help.stdout.toString()).toContain("ghc radar");
      expect(help.stdout.toString()).toContain("--fail-on-stall");

      const warnRun = Bun.spawnSync(
        [process.execPath, mainPath, "radar", "--owner", "acme", "--conductor-dir", conductorDir, "--json"],
        { env },
      );
      expect(warnRun.exitCode).toBe(0);
      const warnJson = JSON.parse(warnRun.stdout.toString()) as {
        ok: boolean;
        command: string;
        status: string;
        warnings: string[];
        data: RadarReport;
      };
      expect(warnJson.ok).toBe(true);
      expect(warnJson.command).toBe("radar");
      expect(warnJson.status).toBe("warn");
      expect(warnJson.data.repos).toEqual(["acme/app"]);
      expect(warnJson.data.anomalies.map((a) => a.kind)).toEqual([
        "conflicting_pr",
        "queue_lease_expiring",
        "dangling_open_issue",
      ]);

      const failRun = Bun.spawnSync(
        [process.execPath, mainPath, "radar", "--owner", "acme", "--conductor-dir", conductorDir, "--fail-on-stall", "--json"],
        { env },
      );
      expect(failRun.exitCode).toBe(1);
      const failJson = JSON.parse(failRun.stdout.toString()) as { ok: boolean; status: string; reasons: string[] };
      expect(failJson.ok).toBe(false);
      expect(failJson.status).toBe("fail");
      expect(failJson.reasons.length).toBe(3);

      const nonGit = Bun.spawnSync([process.execPath, mainPath, "radar", "--json"], { cwd: tmp, env });
      expect(nonGit.exitCode).toBe(2);
      expect(JSON.parse(nonGit.stdout.toString())).toMatchObject({ ok: false, command: "radar", status: "error" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
