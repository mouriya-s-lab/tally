import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectDeliveryStats as collectDeliveryStatsContract,
  type DeliveryStatsReport,
} from "./contract/index.ts";
import { UsageError } from "./proc.ts";
import type { Repo } from "./ref.ts";
import {
  collectDeliveryStats,
  computeCycleTimeStats,
  parseSinceWindow,
  type StatsDeps,
  type StatsIssueSnapshot,
  type StatsPrSnapshot,
} from "./stats.ts";

const NOW = Date.parse("2026-12-20T12:00:00Z");
const hoursAgo = (h: number): string => new Date(NOW - h * 3_600_000).toISOString();
const minsAgo = (m: number): string => new Date(NOW - m * 60_000).toISOString();
const APP: Repo = { owner: "acme", name: "app" };
const API: Repo = { owner: "acme", name: "api" };

describe("ghc stats", () => {
  test("parses relative and ISO --since windows and computes median/p90 cycle time stats", () => {
    const w14d = parseSinceWindow("14d", NOW);
    expect(w14d.sinceMs).toBe(NOW - 14 * 86_400_000);
    const w24h = parseSinceWindow("24h", NOW);
    expect(w24h.sinceMs).toBe(NOW - 24 * 3_600_000);
    const wIso = parseSinceWindow("2026-12-10T00:00:00Z", NOW);
    expect(wIso.sinceMs).toBe(Date.parse("2026-12-10T00:00:00Z"));
    expect(() => parseSinceWindow("0d", NOW)).toThrow(UsageError);
    expect(() => parseSinceWindow("not-a-window", NOW)).toThrow(UsageError);

    expect(computeCycleTimeStats([])).toEqual({ count: 0, medianMinutes: null, p90Minutes: null });
    expect(computeCycleTimeStats([30])).toEqual({ count: 1, medianMinutes: 30, p90Minutes: 30 });
    expect(computeCycleTimeStats([50, 10, 40, 20, 30])).toEqual({
      count: 5,
      medianMinutes: 30,
      p90Minutes: 46,
    });
  });

  test("aggregates multi-repo throughput, cycle times, rework counters, and deduplicated conductor history", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ghc-stats-unit-"));
    try {
      const rec1 = {
        version: 1,
        recordedAt: hoursAgo(4),
        agendaId: "acme__app__1",
        rootKey: "acme/app#1",
        repos: ["acme/app"],
        outcome: "completed",
        reason: null,
        createdAt: NOW - 6 * 3_600_000,
        finishedAt: NOW - 4 * 3_600_000,
        wallClockMs: 7_200_000,
        itemCount: 2,
        cycles: {
          review: 2,
          ciFix: 1,
          conflictFix: 1,
          acceptance: 1,
          evidenceReview: 2,
          dynamicFindings: 0,
          upstreamIssuesFiled: 0,
        },
        durationsMs: {
          seatActiveMs: 3_000_000,
          resourceWaitMs: 600_000,
          externalWaitMs: 0,
          queueAndCiWaitMs: 1_200_000,
        },
        tokens: {
          seatRuns: 5,
          turns: 40,
          inputTokens: 10000,
          outputTokens: 2000,
          cacheReadTokens: 5000,
          cacheWriteTokens: 1000,
          totalTokens: 18000,
          costUsd: 0.45,
          byRole: {
            deliver: { seatRuns: 2, turns: 20, totalTokens: 10000, costUsd: 0.25 },
            review: { seatRuns: 2, turns: 10, totalTokens: 4000, costUsd: 0.1 },
            acceptance: { seatRuns: 1, turns: 10, totalTokens: 4000, costUsd: 0.1 },
          },
        },
      };
      const rec2 = {
        ...rec1,
        agendaId: "acme__api__2",
        rootKey: "acme/api#2",
        repos: ["acme/api"],
        outcome: "blocked",
        finishedAt: NOW - 2 * 3_600_000,
        wallClockMs: 3_600_000,
        cycles: {
          review: 1,
          ciFix: 0,
          conflictFix: 0,
          acceptance: 0,
          evidenceReview: 0,
          dynamicFindings: 1,
          upstreamIssuesFiled: 1,
        },
        durationsMs: {
          seatActiveMs: 1_000_000,
          resourceWaitMs: 0,
          externalWaitMs: 500_000,
          queueAndCiWaitMs: 300_000,
        },
        tokens: {
          seatRuns: 2,
          turns: 12,
          inputTokens: 4000,
          outputTokens: 1000,
          cacheReadTokens: 1000,
          cacheWriteTokens: 0,
          totalTokens: 6000,
          costUsd: 0.15,
          byRole: {
            deliver: { seatRuns: 1, turns: 8, totalTokens: 4000, costUsd: 0.1 },
            review: { seatRuns: 1, turns: 4, totalTokens: 2000, costUsd: 0.05 },
          },
        },
      };
      const outOfScope = {
        ...rec1,
        agendaId: "other__repo__9",
        rootKey: "other/repo#9",
        repos: ["other/repo"],
        finishedAt: NOW - 1 * 3_600_000,
      };
      const outOfWindow = {
        ...rec1,
        agendaId: "acme__app__99",
        rootKey: "acme/app#99",
        finishedAt: NOW - 30 * 86_400_000,
      };
      writeFileSync(
        join(tmp, "history.jsonl"),
        [
          JSON.stringify(rec1),
          JSON.stringify(rec1),
          JSON.stringify(rec2),
          JSON.stringify(outOfScope),
          JSON.stringify(outOfWindow),
          "not valid json",
          JSON.stringify({ version: 2, agendaId: "bad" }),
        ].join("\n"),
      );

      const appIssues: StatsIssueSnapshot[] = [
        {
          ref: { repo: APP, number: 1 },
          state: "CLOSED",
          createdAt: minsAgo(240),
          closedAt: minsAgo(120),
          updatedAt: minsAgo(120),
          labels: ["ghc"],
          parent: null,
          comments: [],
        },
        {
          ref: { repo: APP, number: 2 },
          state: "CLOSED",
          createdAt: minsAgo(180),
          closedAt: minsAgo(120),
          updatedAt: minsAgo(120),
          labels: ["ghc"],
          parent: { repo: APP, number: 1 },
          comments: [
            {
              body: "Gate 结论 · evidence · FAIL · 证据包 https://github.com/acme/app/issues/2#issuecomment-1 · 记录 aabbccddeeff",
              createdAt: minsAgo(130),
            },
          ],
        },
        {
          ref: { repo: APP, number: 3 },
          state: "OPEN",
          createdAt: hoursAgo(200),
          closedAt: null,
          updatedAt: hoursAgo(100),
          labels: ["ghc"],
          parent: null,
          comments: [],
        },
        {
          ref: { repo: APP, number: 4 },
          state: "CLOSED",
          createdAt: hoursAgo(500),
          closedAt: hoursAgo(400),
          updatedAt: hoursAgo(400),
          labels: ["ghc"],
          parent: null,
          comments: [],
        },
        {
          ref: { repo: APP, number: 5 },
          state: "OPEN",
          createdAt: hoursAgo(5),
          closedAt: null,
          updatedAt: hoursAgo(5),
          labels: ["docs"],
          parent: null,
          comments: [],
        },
      ];

      const appPrs: StatsPrSnapshot[] = [
        {
          ref: { repo: APP, number: 10 },
          state: "MERGED",
          headRefName: "issue/2-impl",
          baseRefName: "tree/acme-app-1",
          createdAt: minsAgo(200),
          mergedAt: minsAgo(150),
          updatedAt: minsAgo(150),
          labels: ["ghc"],
          comments: [
            {
              body: "Gate 结论 · review · FAIL@Gate2 · patch 1111111111111111111111111111111111111111 · HEAD 2222222222222222222222222222222222222222 · base tree/acme-app-1 · issue rev r1 · 设计 无",
              createdAt: minsAgo(160),
            },
            {
              body: "Gate 结论 · review · PASS · patch 1111111111111111111111111111111111111111 · HEAD 2222222222222222222222222222222222222222 · base tree/acme-app-1 · issue rev r1 · 设计 无",
              createdAt: minsAgo(155),
            },
          ],
        },
        {
          ref: { repo: APP, number: 11 },
          state: "MERGED",
          headRefName: "tree/acme-app-1",
          baseRefName: "main",
          createdAt: minsAgo(150),
          mergedAt: minsAgo(120),
          updatedAt: minsAgo(120),
          labels: ["ghc"],
          comments: [
            {
              body: "<!-- merge-queue:conflict head=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa -->",
              createdAt: minsAgo(140),
            },
            {
              body: "<!-- merge-queue:evicted head=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa reason=ci_failed -->",
              createdAt: minsAgo(135),
            },
            {
              body: "Gate 结论 · evidence · FAIL · 证据包 https://github.com/acme/app/pull/11#issuecomment-2 · 记录 112233445566",
              createdAt: minsAgo(132),
            },
          ],
        },
        {
          ref: { repo: APP, number: 12 },
          state: "OPEN",
          headRefName: "tree/acme-app-3",
          baseRefName: "main",
          createdAt: hoursAgo(2),
          mergedAt: null,
          updatedAt: hoursAgo(1),
          labels: ["ghc"],
          comments: [
            {
              body: "<!-- merge-queue:conflict head=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb -->",
              createdAt: hoursAgo(500),
            },
          ],
        },
        {
          ref: { repo: APP, number: 13 },
          state: "MERGED",
          headRefName: "chore/plain",
          baseRefName: "main",
          createdAt: minsAgo(100),
          mergedAt: minsAgo(90),
          updatedAt: minsAgo(90),
          labels: [],
          comments: [],
        },
      ];

      const apiIssues: StatsIssueSnapshot[] = [
        {
          ref: { repo: API, number: 1 },
          state: "CLOSED",
          createdAt: minsAgo(360),
          closedAt: minsAgo(60),
          updatedAt: minsAgo(60),
          labels: ["ghc"],
          parent: null,
          comments: [],
        },
      ];

      const apiPrs: StatsPrSnapshot[] = [
        {
          ref: { repo: API, number: 20 },
          state: "MERGED",
          headRefName: "tree/acme-api-1",
          baseRefName: "main",
          createdAt: minsAgo(150),
          mergedAt: minsAgo(60),
          updatedAt: minsAgo(60),
          labels: ["ghc"],
          comments: [],
        },
      ];

      const deps: StatsDeps = {
        currentRepo: async () => APP,
        discoverReposForOwner: async () => [API, APP],
        loadRepoStats: async (repo) => (repo.name === "app" ? { issues: appIssues, prs: appPrs } : { issues: apiIssues, prs: apiPrs }),
      };

      const report: DeliveryStatsReport = await collectDeliveryStats(
        { repos: ["acme/app", "acme/api"], since: "14d", conductorDir: tmp, now: NOW },
        deps,
      );

      expect(report.repos).toEqual(["acme/api", "acme/app"]);
      expect(report.totals.rootsClosed).toBe(2);
      expect(report.totals.deliveryPrsMerged).toBe(1);
      expect(report.totals.transitPrsMerged).toBe(2);
      expect(report.totals.openBacklogRoots).toBe(1);
      expect(report.totals.openInFlightPrs).toBe(1);
      expect(report.totals.rootLeadTime).toEqual({ count: 2, medianMinutes: 210, p90Minutes: 282 });
      expect(report.totals.transitCycleTime).toEqual({ count: 2, medianMinutes: 60, p90Minutes: 84 });
      expect(report.totals.rework).toEqual({
        diffReviewFails: 1,
        evidenceReviewFails: 2,
        queueConflicts: 1,
        queueEvictions: 1,
      });

      const appRow = report.byRepo.find((r) => r.repo === "acme/app");
      expect(appRow?.rootsClosed).toBe(1);
      expect(appRow?.rootLeadTime).toEqual({ count: 1, medianMinutes: 120, p90Minutes: 120 });
      expect(appRow?.transitCycleTime).toEqual({ count: 1, medianMinutes: 30, p90Minutes: 30 });

      expect(report.conductorTelemetry.available).toBe(true);
      if (report.conductorTelemetry.available) {
        expect(report.conductorTelemetry.records).toBe(2);
        expect(report.conductorTelemetry.outcomes).toEqual({
          completed: 1,
          blocked: 1,
          awaiting_human: 0,
          stopped: 0,
        });
        expect(report.conductorTelemetry.cycles).toEqual({
          review: 3,
          ciFix: 1,
          conflictFix: 1,
          acceptance: 1,
          evidenceReview: 2,
          dynamicFindings: 1,
          upstreamIssuesFiled: 1,
        });
        expect(report.conductorTelemetry.durationsMs).toEqual({
          wallClockMs: 10_800_000,
          seatActiveMs: 4_000_000,
          resourceWaitMs: 600_000,
          externalWaitMs: 500_000,
          queueAndCiWaitMs: 1_500_000,
        });
        expect(report.conductorTelemetry.tokens.totalTokens).toBe(24000);
        expect(report.conductorTelemetry.tokens.costUsd).toBe(0.6);
        expect(report.conductorTelemetry.tokens.byRole.deliver).toEqual({
          seatRuns: 3,
          turns: 28,
          totalTokens: 14000,
          costUsd: 0.35,
        });
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("falls back gracefully when history.jsonl is absent and re-exports collectDeliveryStats via contract/index.ts", async () => {
    expect(collectDeliveryStatsContract).toBe(collectDeliveryStats);
    const deps: StatsDeps = {
      currentRepo: async () => APP,
      discoverReposForOwner: async () => [APP],
      loadRepoStats: async () => ({ issues: [], prs: [] }),
    };
    const report = await collectDeliveryStats(
      { repos: ["acme/app"], since: "7d", conductorDir: join(tmpdir(), "nonexistent-tally-conductor-dir"), now: NOW },
      deps,
    );
    expect(report.conductorTelemetry).toEqual({ available: false });
    expect(report.totals.rootsClosed).toBe(0);
    expect(report.totals.rootLeadTime).toEqual({ count: 0, medianMinutes: null, p90Minutes: null });
  });

  test("ghc stats CLI works end-to-end with --since, --conductor-dir, --json, help, and error handling", () => {
    const tmp = mkdtempSync(join(tmpdir(), "ghc-stats-cli-"));
    try {
      const fakeBin = join(tmp, "bin");
      mkdirSync(fakeBin, { recursive: true });
      const conductorDir = join(tmp, "conductor");
      mkdirSync(conductorDir, { recursive: true });
      const nowMs = Date.now();
      const createdIso = new Date(nowMs - 120 * 60_000).toISOString();
      const closedIso = new Date(nowMs - 60 * 60_000).toISOString();

      writeFileSync(
        join(conductorDir, "history.jsonl"),
        `${JSON.stringify({
          version: 1,
          recordedAt: closedIso,
          agendaId: "acme__app__5",
          rootKey: "acme/app#5",
          repos: ["acme/app"],
          outcome: "completed",
          reason: null,
          createdAt: nowMs - 120 * 60_000,
          finishedAt: nowMs - 60 * 60_000,
          wallClockMs: 3_600_000,
          itemCount: 1,
          cycles: {
            review: 1,
            ciFix: 0,
            conflictFix: 0,
            acceptance: 1,
            evidenceReview: 1,
            dynamicFindings: 0,
            upstreamIssuesFiled: 0,
          },
          durationsMs: {
            seatActiveMs: 1_200_000,
            resourceWaitMs: 0,
            externalWaitMs: 0,
            queueAndCiWaitMs: 300_000,
          },
          tokens: {
            seatRuns: 2,
            turns: 15,
            inputTokens: 5000,
            outputTokens: 1000,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 6000,
            costUsd: 0.12,
            byRole: {},
          },
        })}\n`,
      );

      const fakeGh = [
        "#!/bin/sh",
        'if [ "$1" = api ] && [ "$2" = graphql ]; then',
        '  body=$(cat)',
        '  case "$body" in',
        '    *filterBy:*)',
        `      printf '%s\\n' '{"data":{"repository":{"issues":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"number":5,"state":"CLOSED","createdAt":"${createdIso}","closedAt":"${closedIso}","updatedAt":"${closedIso}","labels":{"nodes":[{"name":"ghc"}]},"parent":null,"comments":{"nodes":[]}}]}}}}'`,
        '      exit 0 ;;',
        '    *issues\\(states:*)',
        '      printf \'%s\\n\' \'{"data":{"repository":{"issues":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}\'',
        '      exit 0 ;;',
        '    *pullRequests\\(states:\\ \\[OPEN\\]*)',
        '      printf \'%s\\n\' \'{"data":{"repository":{"pullRequests":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[]}}}}\'',
        '      exit 0 ;;',
        '    *pullRequests\\(states:\\ \\[MERGED*)',
        `      printf '%s\\n' '{"data":{"repository":{"pullRequests":{"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"number":15,"state":"MERGED","headRefName":"tree/acme-app-5","baseRefName":"main","createdAt":"${createdIso}","mergedAt":"${closedIso}","updatedAt":"${closedIso}","labels":{"nodes":[{"name":"ghc"}]},"comments":{"nodes":[{"body":"<!-- merge-queue:conflict head=cccccccccccccccccccccccccccccccccccccccc -->","createdAt":"${closedIso}"}]}}]}}}}'`,
        '      exit 0 ;;',
        '  esac',
        'fi',
        'echo "unexpected gh args: $*" >&2',
        'exit 1',
      ].join("\n");
      writeFileSync(join(fakeBin, "gh"), fakeGh);
      chmodSync(join(fakeBin, "gh"), 0o755);

      const env = { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` };
      const mainPath = join(import.meta.dir, "main.ts");

      const help = Bun.spawnSync([process.execPath, mainPath, "stats", "--help"], { env });
      expect(help.exitCode).toBe(0);
      expect(help.stdout.toString()).toContain("ghc stats");
      expect(help.stdout.toString()).toContain("--since");

      const topHelp = Bun.spawnSync([process.execPath, mainPath, "help"], { env });
      expect(topHelp.exitCode).toBe(0);
      expect(topHelp.stdout.toString()).toContain("ghc radar");
      expect(topHelp.stdout.toString()).toContain("ghc stats");

      const run = Bun.spawnSync(
        [process.execPath, mainPath, "stats", "--repo", "acme/app", "--since", "7d", "--conductor-dir", conductorDir, "--json"],
        { env },
      );
      expect(run.exitCode).toBe(0);
      const parsed = JSON.parse(run.stdout.toString()) as {
        ok: boolean;
        command: string;
        status: string;
        data: DeliveryStatsReport;
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.command).toBe("stats");
      expect(parsed.status).toBe("pass");
      expect(parsed.data.totals.rootsClosed).toBe(1);
      expect(parsed.data.totals.transitPrsMerged).toBe(1);
      expect(parsed.data.totals.rework.queueConflicts).toBe(1);
      expect(parsed.data.conductorTelemetry.available).toBe(true);
      if (parsed.data.conductorTelemetry.available) {
        expect(parsed.data.conductorTelemetry.records).toBe(1);
      }

      const textRun = Bun.spawnSync(
        [process.execPath, mainPath, "stats", "--repo", "acme/app", "--conductor-dir", join(tmp, "absent")],
        { env },
      );
      expect(textRun.exitCode).toBe(0);
      expect(textRun.stdout.toString()).toContain("未发现 history.jsonl");

      const badSince = Bun.spawnSync([process.execPath, mainPath, "stats", "--repo", "acme/app", "--since", "bad", "--json"], {
        env,
      });
      expect(badSince.exitCode).toBe(2);
      expect(JSON.parse(badSince.stdout.toString())).toMatchObject({ ok: false, command: "stats", status: "error" });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
