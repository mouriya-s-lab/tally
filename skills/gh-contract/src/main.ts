// ghc: programmatic GitHub issue/PR contracts. Exit 0 ok, 1 a check failed, 2 usage or environment error.
// `ghc ev run` exits with the observed command's status instead.

import { join } from "node:path";
import { amendCommand } from "./amend.ts";
import { type ClaimAction, claimCommand, describeClaim } from "./claim.ts";
import { evAttach, evRun } from "./evidence/capture.ts";
import { evPlan } from "./evidence/plan.ts";
import { evCheck, evPublish, resolvePublishTarget, type Target } from "./evidence/publish.ts";
import { latestPack } from "./evidence/render.ts";
import { evReplay } from "./evidence/replay.ts";
import { fetchWithReport, sceneLines, sceneWarnings } from "./fetch.ts";
import {
  evidenceHeaderFor,
  evidenceReview,
  gateEntries,
  headerFor,
  latestValid,
  parseEvidenceHeader,
  parseEvidenceVerdict,
  verdictText,
} from "./gate.ts";
import { type Comment, getIssue, getPr, objectKind } from "./github.ts";
import { prManaged } from "./managed.ts";
import { landCommand } from "./land.ts";
import { lint, lintDraft } from "./lint.ts";
import { mergeReadyCommand } from "./merge.ts";
import { type CommandStatus, formatErrorText, type JsonEnvelope, splitJsonFlag, writeJson } from "./output.ts";
import { prPatchIds } from "./patch.ts";
import { checkIdentity } from "./pr.ts";
import { EnvError, UsageError } from "./proc.ts";
import { createManagedIssue } from "./contract/probe.ts";
import { parseRefArg, parseRepo, refKey } from "./ref.ts";
import { ROLES, type Role, SCENES, type Scene, SHAPES, type Shape } from "./model.ts";
import { type QueueAction, queueCommand } from "./queue-command.ts";
import { DEFAULT_LEASE_MINUTES, DEFAULT_STALE_MINUTES, type RadarReport, scanInFlightRadar } from "./radar.ts";
import { commitCommand, createCommand, publishCommand, sessionFromEnv } from "./scene.ts";
import { collectDeliveryStats, DEFAULT_STATS_SINCE, type DeliveryStatsReport } from "./stats.ts";
import { renderTemplate, type TemplateSpec } from "./template.ts";

const HELP = `ghc — GitHub issue/PR 内容契约

  ghc fetch <ref> [--out DIR] [--checkout PATH]... [--json]
                                              完整抓取 issue/PR 到本地（默认 /tmp/ghc/<owner>-<repo>-<N>）；
                                              PR 同步保存 diff.patch，issue 还取回原始意图、现场包（解包并对比检出的差异）和 Session 日志位置
  ghc claim <issue> [--show | --takeover <锁 id> | --release] [--json]
                                              领取中转根（子 issue 归到树根）；已被他人占用时退出 1 并报出持有者
  ghc scene create <name> --repo owner/repo [--json]
                                              新建现场包暂存区（调查时用）
  ghc scene commit <name> <path>... [--json]  把调查用到的文件/目录存入暂存区（同仓库同路径后者覆盖）
  ghc scene publish <name> [--json]           发布到 Silo bucket，输出要写进 issue 头部的 现场包/Session 行
  ghc template --scene <场景> | --bug --scene <场景> | --role <角色> --scene <场景> | --shape <树形> | --no-code [--child] | --integration [--scene 基础设施] | --pr
                                              输出 issue 空模板，或普通 PR 正文模板（--pr，无证据要求）
  ghc issue create --repo <owner/repo> --title <t> --body-file <f> [--parent <owner/repo#N>] [--bug] [--json]
                                              校验草稿并通过 ghc 创建带 ghc 标签的 issue（指定 --parent 时挂载为 sub-issue；--bug 用于独立单仓 bug issue，正文须用 bug 模板并同时打 bug 标签）
  ghc amend <issue> --because <bug issue> --body-file <f> [--json]
                                              按已完成的 bug issue 修订受影响 issue 的正文，并在该 issue 上发布带统一 diff 的修订 comment
  ghc lint <ref> [--tree] [--json]            检查 issue / PR / 整棵 issue 树
  ghc lint --file <草稿.md> [--child] [--repo owner/repo] [--json]
                                              发布前离线检查一份 issue 草稿（--child：树内 child）
  ghc lint --dir <草稿目录> [--repo owner/repo] [--json]
                                              发布前离线检查一棵树：root.md + 每个 child 一个 <名字>.md，用 {名字} 互相引用
  ghc ev plan <issue> [--json]                列出该 issue 要采集的证据
  ghc ev run <issue> --result N[,M] --shows "<看点>" --operated "<真实操作自证>" --quote "<输出原文>"... [--face F] [--kind 改|新|删|保持] [--step S]
             [--artifacts DIR] [--checkout PATH]... [--timeout SEC] [--json] -- <command>
  ghc ev run|attach <issue> --accept N …      为「## 服务验收」的一项单独采 accept 记录（替代 --result、--face、--kind、--step，其余参数相同）
  ghc ev attach <issue> --result N[,M] --shows "<看点>" --operated "<真实操作自证>" [--face F] [--kind 改|新|删|保持] [--step S] [--checkout PATH]... [--json] <image|dir>...
  ghc ev check <issue|中转 PR> [--checkout PATH] [--json]
                                              证据是否齐全（issue：对当前检出 HEAD；中转 PR：对其 HEAD）
  ghc ev replay <issue|中转 PR> [--stale-only] [--checkout PATH] [--timeout SEC] [--json]
                                              回放可重跑的过期 run 证据记录
  ghc ev publish <中转 PR|总体验收 issue> [--json]
                                              发布证据包 comment（单 issue 根的中转 PR，或树的总体验收 issue）
  ghc gate header <交付 PR> --result PASS|FAIL|FAIL@Gate1..6 [--design REF] [--json]
                                              diff 审查结论 comment 的第一行（含当前 patch）
  ghc gate header <中转 PR|总体验收 issue> --result PASS|FAIL [--json]
                                              证据审查结论 comment 的第一行（绑定最新证据包）
  ghc gate list <交付 PR|中转 PR|总体验收 issue> [--json]
                                              列出审查结论与有效性（交付 PR 对当前 patch，证据审查对最新证据包）
  ghc queue <enter|leave|show> <中转根> [--json]
                                              给中转根的中转 PR 排标签合并队列、让出排队，或查看是否轮到与在等哪些 PR（show 未轮到时退出 1）
  ghc merge-ready <PR> [--issue <ref>] [--head <sha>] [--json]
                                              树顶带 ghc 标签的交付 PR 需要 --issue <ref> 并走完整契约检查；树顶未打 ghc 标签的 PR 跳过契约检查，仅检查 OPEN/可合并
  ghc merge-ready <中转根> --tree [--json]
                                              中转根合入默认分支前的检查：交付 PR 与全部 sub-issue 已合入中转分支、中转 PR 检查通过、验收证据覆盖当前补丁且最新证据包有证据审查 PASS
  ghc land <PR> [--issue <ref>] [--checkout PATH] [--timeout SEC] [--json]
                                              树顶带 ghc 标签的交付 PR 需要 --issue <ref> 并合入中转分支；树顶未打 ghc 标签的 PR 跳过契约检查，仅托管合并（默认分支按队列或直合）
  ghc land <中转根> --tree [--timeout SEC] [--json]
                                              核对中转根合并前提后，交由仓库 merge queue（原生 / 标签队列）或直接末步 rebase+等检查+squash 合入默认分支，读回中转根与全部 sub-issue CLOSED
  ghc radar [--owner <o>]... [--repo <o/r>]... [--stale-minutes N] [--lease-minutes N] [--conductor-dir DIR] [--fail-on-stall] [--json]
                                              跨仓扫描开放的 ghc issue 与 ghc / tree/* PR，检出孤儿中转 PR、冲突、失败/排队检查、退队、租约临近过期与悬空根单
  ghc stats [--owner <o>]... [--repo <o/r>]... [--since <Nd|Nh|ISO>] [--conductor-dir DIR] [--json]
                                              汇总时间窗内的双轨交付吞吐、周期分位数、返工计数及可选本地 conductor 历史台账

<ref> 写 owner/repo#N 或 github.com 链接。退出码：0 通过，1 检查未通过，2 用法或环境错误（--json 输出统一 JSON 到 stdout）。`;

type Flags = { positional: string[]; values: Map<string, string[]>; bools: Set<string>; rest: string[] };

function parseFlags(args: readonly string[], valued: readonly string[], booleans: readonly string[]): Flags {
  const f: Flags = { positional: [], values: new Map(), bools: new Set(), rest: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--") {
      f.rest = args.slice(i + 1);
      break;
    }
    if (valued.includes(a)) {
      const v = args[i + 1];
      if (v === undefined) throw new UsageError(`${a} 缺少值`);
      f.values.set(a, [...(f.values.get(a) ?? []), v]);
      i++;
    } else if (booleans.includes(a)) f.bools.add(a);
    else if (a.startsWith("--")) throw new UsageError(`未知参数 ${a}`);
    else f.positional.push(a);
  }
  return f;
}

const one = (f: Flags, k: string): string | null => f.values.get(k)?.at(-1) ?? null;

const tailArgs = (sub: string | undefined, rest: readonly string[]): string[] => (sub === undefined ? [] : [sub, ...rest]);

function ensureMaxPositional(f: Flags, max: number, label: string): void {
  if (f.positional.length > max) {
    throw new UsageError(`${label} 不接受多余参数：${f.positional.slice(max).join(" ")}`);
  }
}

function acceptOf(f: Flags): number | null {
  const v = one(f, "--accept");
  if (v === null) return null;
  const n = Number(v.trim());
  if (!Number.isInteger(n) || n <= 0) throw new UsageError(`--accept ${v}：一条记录只采一项服务验收，写一个正整数编号`);
  return n;
}

function resultsOf(f: Flags): number[] {
  const v = one(f, "--result");
  if (v === null) return [];
  return v.split(",").map((x) => {
    const n = Number(x.trim());
    if (!Number.isInteger(n) || n <= 0) throw new UsageError(`--result ${v}：结果编号必须是正整数`);
    return n;
  });
}

const CAPTURE_FLAGS = ["--result", "--accept", "--face", "--kind", "--step", "--shows", "--operated", "--quote", "--checkout"];

function captureOptions(f: Flags) {
  const results = resultsOf(f);
  const accept = acceptOf(f);
  if (results.length === 0 && accept === null) throw new UsageError("缺少 --result（预期结果）或 --accept（服务验收）");
  return {
    issue: parseRefArg(f.positional[0], "issue"),
    results,
    accept,
    face: one(f, "--face"),
    kind: one(f, "--kind"),
    step: one(f, "--step"),
    shows: one(f, "--shows"),
    operated: one(f, "--operated"),
    quotes: f.values.get("--quote") ?? [],
    checkouts: f.values.get("--checkout") ?? [],
  };
}

function pick<T extends string>(flag: string, value: string | null, values: readonly T[]): T | null {
  if (value === null) return null;
  const hit = values.find((v) => v === value);
  if (hit === undefined) throw new UsageError(`${flag} ${value}：可选 ${values.join("、")}`);
  return hit;
}

function templateSpec(f: Flags): TemplateSpec {
  const scene: Scene | null = pick("--scene", one(f, "--scene"), SCENES);
  const role: Role | null = pick("--role", one(f, "--role"), ROLES);
  const shape: Shape | null = pick("--shape", one(f, "--shape"), SHAPES);
  const noCode = f.bools.has("--no-code");
  const integration = f.bools.has("--integration");
  const plainPr = f.bools.has("--pr");
  const child = f.bools.has("--child");
  const bug = f.bools.has("--bug");
  if (bug) {
    if (scene === null) throw new UsageError("template --bug 需要 --scene <场景>");
    if (role !== null || shape !== null || noCode || integration || plainPr || child) {
      throw new UsageError("template --bug 只能与 --scene 组合：不能同时使用 --role、--shape、--no-code、--integration、--pr 或 --child");
    }
    return { kind: "bug", scene };
  }
  const infraIntegration = integration && role === null && scene === "基础设施";
  const routes = [(scene !== null || role !== null) && !infraIntegration, shape !== null, noCode, integration, plainPr].filter(Boolean).length;
  if (routes !== 1) throw new UsageError("template 只选一条路由：--scene [--role]、--shape、--no-code [--child]、--integration [--scene 基础设施] 或 --pr");
  if (child && !noCode) throw new UsageError("--child 只用于 --no-code：实现 child 用 --role");
  if (plainPr) return { kind: "plain-pr" };
  if (shape !== null) return { kind: "root", shape };
  if (noCode) return { kind: "no-code", child };
  if (integration) return { kind: "integration", infra: infraIntegration };
  if (scene === null) throw new UsageError("template 缺少 --scene：child 也要选场景");
  return role === null ? { kind: "standalone", scene } : { kind: "child", role, scene };
}

const SUBCOMMAND_HELP: Readonly<Record<string, string>> = {
  fetch: `用法：ghc fetch <ref> [--out DIR] [--checkout PATH]... [--json]
完整抓取 issue/PR 到本地（默认 /tmp/ghc/<owner>-<repo>-<N>）；PR 同步写出 diff.patch，issue 还写出原始意图 intent.md、展开现场包与 drift、列出 Session 日志。
issue 的 --checkout 是现场包对比用的已有检出（可多个）；PR 只接受一个 --checkout：路径不存在时克隆该仓库，已有检出须属于同一仓库且已跟踪文件无未提交改动，随后抓取 PR head 与 base，HEAD 切到 PR head（游离），origin/<base> 同步到 base。`,
  claim: `用法：ghc claim <issue> [--show | --takeover <锁 id> | --release] [--json]
领取 issue 所属的中转根（树根，或独立 issue 自身），同一时刻只有一个持有者；本会话已持有时退出 0，被他人占用时退出 1 并报出持有者与锁 id。
--show：只查看持有者。--takeover：确认原持有者已结束后接管，锁 id 必须仍是当前值。--release：释放本会话持有的锁；issue 已关闭时可清除任何遗留锁。`,
  scene: `用法：
  ghc scene create <name> --repo owner/repo [--json]
  ghc scene commit <name> <path>... [--json]
  ghc scene publish <name> [--json]`,
  "scene create": `用法：ghc scene create <name> --repo owner/repo [--json]
新建现场包暂存区（调研一开始运行）。`,
  "scene commit": `用法：ghc scene commit <name> <path>... [--json]
把调研用到的文件/目录存入暂存区（同仓库同路径后者覆盖）。`,
  "scene publish": `用法：ghc scene publish <name> [--json]
上传暂存区到 Silo bucket，输出写入 issue 头部的 现场包/Session 行。`,
  template: `用法：
  ghc template --scene <界面|工具行为|契约与状态|时序与并发|规则与配置|基础设施> [--json]
  ghc template --bug --scene <场景> [--json]
  ghc template --role <owner|跟随|迁移|发现> --scene <场景> [--json]
  ghc template --shape <根因扩散|外部变更|新能力|发现成组|追溯> [--json]
  ghc template --no-code [--child] [--json]
  ghc template --integration [--scene 基础设施] [--json]
  ghc template --pr [--json]`,
  issue: `用法：
  ghc issue create --repo <owner/repo> --title <标题> --body-file <文件|-> [--parent <owner/repo#N>] [--bug] [--json]`,
  "issue create": `用法：ghc issue create --repo <owner/repo> --title <标题> --body-file <文件|-> [--parent <owner/repo#N>] [--bug] [--json]
先离线运行 ghc lint 校验正文，通过后在目标仓库确保 ghc 标签、创建 issue，并在指定 --parent 时通过 addSubIssue 挂载为子 issue；--bug 用于独立单仓 bug issue，正文须用 ghc template --bug --scene <场景> 生成（头部写「类型：bug」，不写「## 依赖关系」），创建时同时打上 bug 标签。`,
  amend: `用法：ghc amend <issue> --because <bug issue> --body-file <文件|-> [--json]
按已完成的 bug issue（头部「类型：bug」且 CLOSED as completed）修订受影响 issue 的正文，校验新正文与 ghc lint --file 一致后在受影响 issue 上发布带统一 diff 的修订 comment；相同修订已存在时不重复发布。`,
  lint: `用法：
  ghc lint <ref> [--tree] [--json]
  ghc lint --file <草稿.md> [--child] [--repo owner/repo] [--json]
  ghc lint --dir <草稿目录> [--repo owner/repo] [--json]`,
  ev: `用法：
  ghc ev plan <issue> [--json]
  ghc ev run <issue> --result N[,M] --shows "<看点>" --operated "<真实操作自证>" --quote "<输出原文>"... [--face F] [--kind 改|新|删|保持] [--step S] [--artifacts DIR] [--checkout PATH]... [--timeout SEC] [--json] -- <command>
  ghc ev attach <issue> --result N[,M] --shows "<看点>" --operated "<真实操作自证>" [--face F] [--kind 改|新|删|保持] [--step S] [--checkout PATH]... [--json] <image|dir>...
  ghc ev run|attach <issue> --accept N …（服务验收，替代 --result、--face、--kind、--step）
  ghc ev check <issue|中转 PR> [--checkout PATH] [--json]
  ghc ev replay <issue|中转 PR> [--stale-only] [--checkout PATH] [--timeout SEC] [--json]
  ghc ev publish <中转 PR|总体验收 issue> [--json]`,
  "ev plan": `用法：ghc ev plan <issue> [--json]
列出每条预期结果的类型、证明面、模板与步骤，以及每项服务验收的采集命令。`,
  "ev run": `用法：ghc ev run <issue> --result N[,M] --shows "<看点>" --operated "<真实操作自证>" --quote "<输出原文>"... [--face F] [--kind 改|新|删|保持] [--step S] [--artifacts DIR] [--checkout PATH]... [--timeout SEC] [--json] -- <command>
执行命令并保存证据记录；--operated 写明谁在哪个真实入口亲手做了什么、看到什么，以及这条记录里哪处能证明；--quote 必须原样出现在输出里，多结果类型不同时分开采集或显式 --kind。
--accept N 代替 --result、--face、--kind、--step：在最近一次 apply 之后以使用者身份操作「## 服务验收」第 N 项的服务，每项单独一条记录。`,
  "ev attach": `用法：ghc ev attach <issue> --result N[,M] --shows "<看点>" --operated "<真实操作自证>" [--face F] [--kind 改|新|删|保持] [--step S] [--checkout PATH]... [--json] <image|dir>...
把截图或媒体目录作为证据记录保存（gui 面常用 --step after）；--operated 写明谁在哪个真实入口亲手做了什么、看到什么，以及截图里哪处能证明。
--accept N 代替 --result、--face、--kind、--step：截图证明「## 服务验收」第 N 项，每项单独一条记录。`,
  "ev check": `用法：ghc ev check <issue|中转 PR> [--checkout PATH] [--json]
检查证据是否齐全（issue 对当前检出 HEAD；中转 PR 对其 HEAD），逐条报告 linked / stale / invalid / missing。`,
  "ev replay": `用法：ghc ev replay <issue|中转 PR> [--stale-only] [--checkout PATH] [--timeout SEC] [--json]
按原采集顺序自动回放已过期且可重跑的 run 记录；attach 截图记录与结果措辞改动的项会留给人工重采。`,
  "ev publish": `用法：ghc ev publish <中转 PR|总体验收 issue> [--json]
发布证据包 comment：单 issue 根的中转 PR，或树的总体验收 issue。`,
  gate: `用法：
  ghc gate header <交付 PR> --result PASS|FAIL|FAIL@Gate1..6 [--design REF] [--json]
  ghc gate header <中转 PR|总体验收 issue> --result PASS|FAIL [--json]
  ghc gate list <交付 PR|中转 PR|总体验收 issue> [--json]`,
  "gate header": `用法：
  ghc gate header <交付 PR> --result PASS|FAIL|FAIL@Gate1..6 [--design REF] [--json]
  ghc gate header <中转 PR|总体验收 issue> --result PASS|FAIL [--json]
交付 PR：生成 diff 审查结论 comment 的第一行（含当前 patch、HEAD、base、issue rev）。
单 issue 根的中转 PR 或树的总体验收 issue：生成证据审查结论 comment 的第一行（绑定最新证据包与它展示的记录集合），落盘前提要求最新证据包有 PASS。`,
  "gate list": `用法：ghc gate list <交付 PR|中转 PR|总体验收 issue> [--json]
交付 PR：列出全部 diff 审查结论的有效性与当前 patch。中转 PR 或总体验收 issue：列出全部证据审查结论，只有绑定最新证据包的结论有效。`,
  "merge-ready": `用法：
  ghc merge-ready <PR> [--issue <ref>] [--head <sha>] [--json]
  ghc merge-ready <中转根> --tree [--json]
树顶带 ghc 标签的交付 PR：需要 --issue <ref>，检查合入中转分支前的全部契约前提（OPEN、可合并、HEAD 固定、身份与落点、当前补丁 PASS）。
树顶未打 ghc 标签的 PR：不需要 --issue，跳过全部契约检查，仅检查 OPEN、可合并与可选 --head，由 ghc 托管合并。
--tree：中转根合入默认分支前的检查（交付 PR 与全部 sub-issue 已合入中转分支、中转 PR 检查通过、验收证据覆盖当前补丁且最新证据包有证据审查 PASS）。`,
  land: `用法：
  ghc land <PR> [--issue <ref>] [--checkout PATH] [--timeout SEC] [--json]
  ghc land <中转根> --tree [--timeout SEC] [--json]
树顶带 ghc 标签的交付 PR：需要 --issue <ref>，rebase 到中转分支、不等检查、squash 合入中转分支，读回 MERGED。
树顶未打 ghc 标签的 PR：不需要 --issue，跳过全部契约检查，仅托管合并（指向默认分支时按仓库 merge queue 或 rebase+等检查+squash 落盘；非默认分支直接 rebase+squash）。
--tree：核对合并前提与验收证据后，交由仓库 merge queue（原生 merge queue / merge-queue 标签队列）入队等待合入，无队列时执行末步 rebase（u0 不变时不重采证据）、等检查与 squash 合入默认分支，最后读回中转根与全部 sub-issue CLOSED。`,
  queue: `用法：ghc queue <enter|leave|show> <中转根> [--json]
enter：给中转根在标签合并队列仓库的全部 open 中转 PR 排队，多仓共用一个号；曾让出的沿用原来的号。
leave：让出尚未提交落盘的排队，号保留。
show：列出每个 PR 是否轮到、在等哪些 PR、是否与默认分支冲突；全部轮到时退出 0，否则退出 1。`,
  radar: `用法：
  ghc radar [--owner <o>]... [--repo <o/r>]... [--stale-minutes <N>] [--lease-minutes <N>] [--conductor-dir <DIR>] [--fail-on-stall] [--json]
跨指定 --owner / --repo（均省略时默认当前 git 仓库 origin）扫描开放的 ghc issue 与 ghc / tree/* PR，识别 7 类停滞/悬空异常：orphan_transit_pr、conflicting_pr、failed_or_cancelled_checks、queued_check_stalled、queue_action_required、queue_lease_expiring、dangling_open_issue。
可选只读参考 --conductor-dir（默认 \${XDG_STATE_HOME:-~/.local/state}/tally-conductor）判断本地是否有活跃 conductor 守护进程；GitHub 开关状态始终以 GitHub 为权威源。默认阈值 --stale-minutes 60、--lease-minutes 75。默认退出 0；传 --fail-on-stall 且检出异常时退出 1。`,
  stats: `用法：
  ghc stats [--owner <o>]... [--repo <o/r>]... [--since <Nd|Nh|ISO>] [--conductor-dir <DIR>] [--json]
按 --since 时间窗（默认 14d，支持 Nd / Nh / Nm / Nw 或 ISO-8601 时间）从 GitHub 权威源汇总目标仓库/组织下的受管根单关闭数、交付 PR 合并数、中转 PR 合并数、当前在途积压数、根单与中转 PR 周期中位数/P90，以及 diff 审查 FAIL、证据审查 FAIL、merge-queue:conflict 与 merge-queue:evicted 返工计数。
当 --conductor-dir（默认 \${XDG_STATE_HOME:-~/.local/state}/tally-conductor）下的 history.jsonl 存在时，按时间窗与仓库范围去重汇总本地 conductor 终态、阶段耗时与席位 token/cost。`,
};

function helpTextFor(argv: readonly string[]): string | null {
  const sep = argv.indexOf("--");
  const head = sep === -1 ? argv : argv.slice(0, sep);
  if (head.length === 0) return HELP;
  const [first, second, third] = head;
  if (first === "--help" || first === "-h") return HELP;
  if (first === "help") {
    if (second === undefined) return HELP;
    const pair = third !== undefined ? `${second} ${third}` : null;
    if (pair !== null && SUBCOMMAND_HELP[pair] !== undefined) return SUBCOMMAND_HELP[pair];
    return SUBCOMMAND_HELP[second] ?? HELP;
  }
  const hasHelpFlag = head.some((a) => a === "--help" || a === "-h");
  const isGroupHelp = (first === "ev" || first === "gate" || first === "scene" || first === "issue") && second === "help";
  if (!hasHelpFlag && !isGroupHelp) return null;
  const words = head.filter((a) => a !== "--help" && a !== "-h" && a !== "help" && !a.startsWith("-"));
  const pair = words.length >= 2 ? `${words[0]} ${words[1]}` : null;
  if (pair !== null && SUBCOMMAND_HELP[pair] !== undefined) return SUBCOMMAND_HELP[pair];
  if (words[0] !== undefined && SUBCOMMAND_HELP[words[0]] !== undefined) return SUBCOMMAND_HELP[words[0]];
  return HELP;
}

function commandName(argv: readonly string[]): string {
  if (helpTextFor(argv) !== null) return "help";
  const [cmd, sub] = argv;
  if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h") return "help";
  if (cmd === "ev" || cmd === "gate" || cmd === "scene" || cmd === "issue") return sub === undefined ? cmd : `${cmd} ${sub}`;
  return cmd;
}

function evidenceTargetOf(t: Target): { readonly key: string; readonly comments: readonly Comment[] } {
  return t.kind === "pr" ? { key: refKey(t.pr.ref), comments: t.pr.comments } : { key: refKey(t.issue.ref), comments: t.issue.comments };
}

function evidenceGateHeader(t: Target, result: string, design: string | null, json: boolean): number {
  if (design !== null) throw new UsageError("证据审查结论不带 --design：--design 只用于交付 PR 的 diff 审查结论");
  const verdict = parseEvidenceVerdict(result);
  if (verdict === null) throw new UsageError(`--result「${result}」无效：证据审查结论只能是 PASS 或 FAIL`);
  const { key, comments } = evidenceTargetOf(t);
  const { header, pack, records } = evidenceHeaderFor(comments, key, verdict);
  if (json) {
    writeJson({
      ok: true,
      command: "gate header",
      status: "pass",
      target: { kind: t.kind, ref: key, issue: refKey(t.issue.ref) },
      summary: `已生成 ${key} 的证据审查结论首行（${result}，证据包 ${pack}）`,
      reasons: [],
      warnings: [],
      nextSteps: [`将该行原样放在 ${key} 上证据审查 comment 的第一行发布`],
      data: { header, kind: "evidence", verdict: result, pack, records },
    });
  } else {
    process.stdout.write(`${header}\n`);
  }
  return 0;
}

function evidenceGateList(t: Target, json: boolean): number {
  const { key, comments } = evidenceTargetOf(t);
  const latest = latestPack(comments);
  const entries = comments.flatMap((comment) => {
    const header = parseEvidenceHeader(comment.body);
    return header === null ? [] : [{ comment, header, valid: latest !== null && header.pack === latest.url }];
  });
  const review = latest === null ? null : evidenceReview(comments, latest.url);
  const summary =
    latest === null
      ? `${key}：尚无证据包，无证据审查对象`
      : review?.kind === "passed"
        ? `${key}：最新证据包 ${latest.url} 的证据审查结论为 PASS（${review.verdictUrl}）`
        : review?.kind === "failed"
          ? `${key}：最新证据包 ${latest.url} 的证据审查结论为 FAIL（${review.verdictUrl}），阻断落盘`
          : `${key}：最新证据包 ${latest.url} 尚无证据审查结论`;
  const nextSteps =
    latest === null
      ? [`先运行 ghc ev publish ${key}`]
      : review?.kind === "passed"
        ? []
        : review?.kind === "failed"
          ? [`按 FAIL 结论重采后 ghc ev publish ${key}，再重审新证据包`]
          : [`审查证据后运行 ghc gate header ${key} --result PASS|FAIL 生成结论首行`];
  if (json) {
    writeJson({
      ok: true,
      command: "gate list",
      status: latest === null || review?.kind === "missing" ? "noop" : review?.kind === "failed" ? "warn" : "pass",
      target: { kind: t.kind, ref: key, issue: refKey(t.issue.ref) },
      summary,
      reasons: [],
      warnings: review?.kind === "failed" ? ["当前生效证据审查结论为 FAIL，阻断落盘"] : [],
      nextSteps,
      data: {
        kind: "evidence",
        latestPack: latest?.url ?? null,
        entries: entries.map((e) => ({
          verdict: e.header.verdict.kind === "pass" ? "PASS" : "FAIL",
          pack: e.header.pack,
          records: e.header.records,
          valid: e.valid,
          url: e.comment.url,
          createdAt: e.comment.createdAt,
          author: e.comment.author,
        })),
      },
    });
    return 0;
  }
  for (const e of entries) {
    const state = e.valid ? "有效（绑定最新证据包）" : "失效（绑定的不是最新证据包）";
    process.stdout.write(`evidence\t${e.header.verdict.kind === "pass" ? "PASS" : "FAIL"}\t${state}\t${e.comment.url}\n`);
  }
  process.stdout.write(`${summary}\n`);
  for (const s of nextSteps) process.stdout.write(`下一步：${s}\n`);
  return 0;
}

async function main(argv: readonly string[], json: boolean): Promise<number> {
  const help = helpTextFor(argv);
  if (help !== null) {
    if (json) {
      writeJson({
        ok: true,
        command: "help",
        status: "pass",
        summary: "ghc CLI usage",
        reasons: [],
        warnings: [],
        nextSteps: [],
        data: { help },
      });
    } else {
      process.stdout.write(`${help}\n`);
    }
    return 0;
  }
  const [cmd, sub, ...rest] = argv;
  switch (cmd) {
    case "fetch": {
      const f = parseFlags(tailArgs(sub, rest), ["--out", "--checkout"], []);
      ensureMaxPositional(f, 1, "fetch");
      const outDir = one(f, "--out");
      if (outDir === "") throw new UsageError("--out 不能为空");
      const report = await fetchWithReport(parseRefArg(f.positional[0], "ref"), outDir, f.values.get("--checkout") ?? []);
      const failedAttachments = report.attachments.filter((a) => a.error !== null);
      const failedRefs = report.contractRefs.filter((c) => c.error !== null);
      const warnings = [
        ...failedAttachments.map((a) => `附件下载失败：${a.url}（${a.error}）`),
        ...failedRefs.map((c) => `契约引用展开失败：${c.ref}（${c.error}）`),
        ...sceneWarnings(report),
      ];
      const attOk = report.attachments.length - failedAttachments.length;
      const refOk = report.contractRefs.length - failedRefs.length;
      const summary =
        report.kind === "Issue"
          ? `已抓取 ${report.ref} (Issue) 到 ${report.dir}：body.md、${report.comments} 条 comment、${report.timeline} 条 timeline、${attOk}/${report.attachments.length} 个附件、${refOk}/${report.contractRefs.length} 条契约引用`
          : `已抓取 ${report.ref} (PullRequest) 到 ${report.dir}：body.md${report.diffFile === null ? "" : "、diff.patch"}、${report.comments} 条 comment、${report.reviews} 条 review、${report.reviewThreads} 条 thread、${report.timeline} 条 timeline、${attOk}/${report.attachments.length} 个附件${report.checkout === null ? "" : `；检出 ${report.checkout.path} 位于 PR head ${report.checkout.head}，base ${report.checkout.base}`}`;
      const nextSteps =
        warnings.length > 0
          ? [`检查失败的附件/引用详情（${join(report.dir, "payload.json")}）后可重跑 ghc fetch ${report.ref}`]
          : [];
      const status: CommandStatus = warnings.length > 0 ? "warn" : "pass";
      if (json) {
        writeJson({
          ok: true,
          command: "fetch",
          status,
          target: { kind: report.kind === "Issue" ? "issue" : "pr", ref: report.ref },
          summary,
          reasons: [],
          warnings,
          nextSteps,
          data: report,
        });
      } else {
        process.stdout.write(`${report.dir}\n`);
        process.stderr.write(`ghc fetch: ${summary}\n`);
        if (!report.ghcManaged) {
          process.stderr.write("  树顶未打 ghc 标签：不做契约检查，ghc 仅托管合并（普通 PR 模板：ghc template --pr）\n");
        }
        if (report.claim !== null) process.stderr.write(`  领取：${describeClaim(report.claim)}\n`);
        for (const l of sceneLines(report)) process.stderr.write(`  ${l}\n`);
        for (const w of warnings) process.stderr.write(`WARN  ${w}\n`);
        for (const s of nextSteps) process.stderr.write(`下一步：${s}\n`);
      }
      return 0;
    }
    case "claim": {
      const f = parseFlags(tailArgs(sub, rest), ["--takeover"], ["--show", "--release"]);
      ensureMaxPositional(f, 1, "claim");
      const expected = one(f, "--takeover");
      const actions: ClaimAction[] = [
        ...(f.bools.has("--show") ? [{ kind: "show" } as const] : []),
        ...(f.bools.has("--release") ? [{ kind: "release" } as const] : []),
        ...(expected !== null ? [{ kind: "takeover", expected } as const] : []),
      ];
      if (actions.length > 1) throw new UsageError("--show、--takeover 与 --release 只能选一个");
      return claimCommand(parseRefArg(f.positional[0], "issue"), actions[0] ?? { kind: "acquire" }, json);
    }
    case "scene": {
      const f = parseFlags(rest, ["--repo"], []);
      if (sub !== "create" && one(f, "--repo") !== null) throw new UsageError(`scene ${sub ?? ""} 不接受 --repo：现场包的 repo 在 create 时定下`);
      switch (sub) {
        case "create": {
          ensureMaxPositional(f, 1, "scene create");
          const name = f.positional[0];
          const repo = one(f, "--repo");
          if (name === undefined) throw new UsageError("scene create 缺少 <name>");
          if (repo === null) throw new UsageError("scene create 缺少 --repo owner/repo");
          return createCommand(name, repo, json);
        }
        case "commit": {
          const [name, ...paths] = f.positional;
          if (name === undefined) throw new UsageError("scene commit 缺少 <name>");
          return commitCommand(name, paths, json);
        }
        case "publish": {
          ensureMaxPositional(f, 1, "scene publish");
          const name = f.positional[0];
          if (name === undefined) throw new UsageError("scene publish 缺少 <name>");
          return publishCommand(name, json);
        }
        default:
          throw new UsageError(`未知子命令 scene ${sub ?? ""}；可用 create、commit、publish`);
      }
    }
    case "template": {
      const f = parseFlags(tailArgs(sub, rest), ["--scene", "--role", "--shape"], ["--no-code", "--child", "--integration", "--pr", "--bug"]);
      ensureMaxPositional(f, 0, "template");
      const detected = sessionFromEnv();
      const session = detected === null ? "<omp|agy|claude|codex> <会话 id>" : `${detected.harness} ${detected.id}`;
      const spec = templateSpec(f);
      const text = renderTemplate(spec, session);
      if (json) {
        writeJson({
          ok: true,
          command: "template",
          status: "pass",
          summary: spec.kind === "plain-pr" ? "普通 PR 模板（无证据要求）" : "issue 模板",
          reasons: [],
          warnings: [],
          nextSteps: [],
          data: { text },
        });
      } else {
        process.stdout.write(text);
      }
      return 0;
    }
    case "lint": {
      const f = parseFlags(tailArgs(sub, rest), ["--file", "--dir", "--repo"], ["--tree", "--child"]);
      ensureMaxPositional(f, 1, "lint");
      const file = one(f, "--file");
      const dir = one(f, "--dir");
      if (file !== null || dir !== null) {
        if (file !== null && dir !== null) throw new UsageError("--file 与 --dir 只能选一个");
        if (f.positional.length > 0 || f.bools.has("--tree")) throw new UsageError("离线检查草稿时不写 <ref> 或 --tree");
        if (dir !== null && f.bools.has("--child")) throw new UsageError("--child 只用于 --file：--dir 里除 root.md 外都是 child");
        return lintDraft({ file, dir, repo: one(f, "--repo"), child: f.bools.has("--child"), json });
      }
      if (one(f, "--repo") !== null || f.bools.has("--child")) throw new UsageError("--repo 与 --child 只用于 --file / --dir 草稿检查");
      return lint(parseRefArg(f.positional[0], "ref"), f.bools.has("--tree"), { json });
    }
    case "ev": {
      switch (sub) {
        case "plan": {
          const f = parseFlags(rest, [], []);
          ensureMaxPositional(f, 1, "ev plan");
          return evPlan(parseRefArg(f.positional[0], "issue"), { json });
        }
        case "run": {
          const f = parseFlags(rest, [...CAPTURE_FLAGS, "--artifacts", "--timeout"], []);
          if (f.positional.length > 1) {
            throw new UsageError(`多余的位置参数「${f.positional.slice(1).join(" ")}」：要执行的命令必须放在 -- 之后`, {
              nextSteps: ['用法：ghc ev run <issue> --result N --shows "<看点>" --operated "<真实操作自证>" --quote "<输出原文>" -- <command>'],
            });
          }
          const t = one(f, "--timeout");
          const timeout = t === null ? null : Number(t);
          if (timeout !== null && (!Number.isFinite(timeout) || timeout <= 0)) throw new UsageError("--timeout 必须是正数秒");
          return evRun({ ...captureOptions(f), artifacts: one(f, "--artifacts"), timeoutSeconds: timeout, argv: f.rest, json });
        }
        case "attach": {
          const f = parseFlags(rest, CAPTURE_FLAGS, []);
          return evAttach({ ...captureOptions(f), files: f.positional.slice(1), json });
        }
        case "check": {
          const f = parseFlags(rest, ["--checkout"], []);
          ensureMaxPositional(f, 1, "ev check");
          return evCheck(parseRefArg(f.positional[0], "issue 或中转 PR"), { json, checkout: one(f, "--checkout") });
        }
        case "replay": {
          const f = parseFlags(rest, ["--checkout", "--timeout"], ["--stale-only", "--all"]);
          ensureMaxPositional(f, 1, "ev replay");
          const t = one(f, "--timeout");
          const timeout = t === null ? null : Number(t);
          if (timeout !== null && (!Number.isFinite(timeout) || timeout <= 0)) throw new UsageError("--timeout 必须是正数秒");
          return evReplay(parseRefArg(f.positional[0], "issue 或中转 PR"), {
            staleOnly: !f.bools.has("--all"),
            checkout: one(f, "--checkout"),
            timeoutSeconds: timeout,
            json,
          });
        }
        case "publish": {
          const f = parseFlags(rest, [], []);
          ensureMaxPositional(f, 1, "ev publish");
          return evPublish(parseRefArg(f.positional[0], "中转 PR 或总体验收 issue"), { json });
        }
        default:
          throw new UsageError(`未知的 ev 子命令「${sub ?? ""}」，可选：plan、run、attach、check、replay、publish`);
      }
    }
    case "gate": {
      if (sub !== "header" && sub !== "list") {
        throw new UsageError(`未知的 gate 子命令「${sub ?? ""}」，可选：header、list`);
      }
      if (sub === "header") {
        const f = parseFlags(rest, ["--result", "--design"], []);
        ensureMaxPositional(f, 1, "gate header");
        const result = one(f, "--result");
        if (result === null) throw new UsageError("gate header 需要 --result（交付 PR：PASS、FAIL 或 FAIL@Gate1..FAIL@Gate6；证据审查：PASS 或 FAIL）");
        const ref = parseRefArg(f.positional[0], "交付 PR、中转 PR 或总体验收 issue");
        const design = one(f, "--design");
        if ((await objectKind(ref)) === "Issue") return evidenceGateHeader(await resolvePublishTarget(ref), result, design, json);
        const pr = await getPr(ref);
        if (!(await prManaged(pr, getIssue))) {
          const prKey = refKey(pr.ref);
          const summary = `${prKey} 的树顶未打 ghc 标签，不做 review Gate 检查，ghc 仅托管合并；普通 PR 模板见 ghc template --pr`;
          const nextSteps = ["普通 PR 模板（无证据要求）：ghc template --pr", `托管合并：ghc land ${prKey}`];
          if (json) {
            writeJson({
              ok: true,
              command: "gate header",
              status: "noop",
              target: { kind: "pr", ref: prKey },
              summary,
              reasons: [],
              warnings: [],
              nextSteps,
              data: { skipped: true, reason: "unlabeled" },
            });
          } else {
            process.stdout.write(`${summary}\n`);
          }
          return 0;
        }
        const target = checkIdentity(pr, null).target;
        if (target === null) {
          throw new UsageError("PR 正文第一行没有 Closes，无法确定 issue", {
            nextSteps: ["在 PR 正文第一行加上 Closes owner/repo#N"],
          });
        }
        if (target.kind === "tree") return evidenceGateHeader(await resolvePublishTarget(ref), result, design, json);
        const issue = await getIssue(target.issue);
        const { patchId: patch, patchIdU0: patchU0 } = await prPatchIds(pr.ref);
        const header = headerFor(pr, issue, result, design, patch, patchU0);
        if (json) {
          writeJson({
            ok: true,
            command: "gate header",
            status: "pass",
            target: { kind: "pr", ref: refKey(pr.ref), issue: refKey(issue.ref) },
            summary: `已生成 ${refKey(pr.ref)} 的 Gate 结论首行（${result}，patch ${patch.slice(0, 7)}）`,
            reasons: [],
            warnings: [],
            nextSteps: ["将该行原样放在 review comment 的第一行发布"],
            data: { header, verdict: result, patch, patchU0, head: pr.headRefOid, base: pr.baseRefName, issueRev: issue.bodyRev, design },
          });
        } else {
          process.stdout.write(`${header}\n`);
        }
        return 0;
      }
      const f = parseFlags(rest, [], []);
      ensureMaxPositional(f, 1, "gate list");
      const listRef = parseRefArg(f.positional[0], "交付 PR、中转 PR 或总体验收 issue");
      if ((await objectKind(listRef)) === "Issue") return evidenceGateList(await resolvePublishTarget(listRef), json);
      const pr = await getPr(listRef);
      if (!(await prManaged(pr, getIssue))) {
        const prKey = refKey(pr.ref);
        const summary = `${prKey} 的树顶未打 ghc 标签，不做 review Gate 检查，ghc 仅托管合并；普通 PR 模板见 ghc template --pr`;
        const nextSteps = ["普通 PR 模板（无证据要求）：ghc template --pr", `托管合并：ghc land ${prKey}`];
        if (json) {
          writeJson({
            ok: true,
            command: "gate list",
            status: "noop",
            target: { kind: "pr", ref: prKey },
            summary,
            reasons: [],
            warnings: [],
            nextSteps,
            data: { skipped: true, reason: "unlabeled" },
          });
        } else {
          process.stdout.write(`${summary}\n`);
        }
        return 0;
      }
      const target = checkIdentity(pr, null).target;
      if (target === null) {
        throw new UsageError("PR 正文第一行没有 Closes，无法确定 issue", {
          nextSteps: ["在 PR 正文第一行加上 Closes owner/repo#N"],
        });
      }
      if (target.kind === "tree") return evidenceGateList(await resolvePublishTarget(listRef), json);
      const issue = await getIssue(target.issue);
      const { patchId: patch, patchIdU0: patchU0 } = await prPatchIds(pr.ref);
      const entries = gateEntries(pr, issue, patch, patchU0);
      const active = latestValid(entries);
      const prKey = refKey(pr.ref);
      const warnings =
        entries.length > 0 && active === null
          ? [`全部 ${entries.length} 条 review 结论均已失效`]
          : active !== null && active.header.verdict.kind !== "pass"
            ? [`当前生效结论为 ${verdictText(active.header.verdict)}，阻断合并`]
            : [];
      const nextSteps =
        entries.length === 0
          ? [`完成审查后运行 ghc gate header ${prKey} --result PASS|FAIL 生成结论首行`]
          : active === null
            ? [`复核变更后运行 ghc gate header ${prKey} --result PASS|FAIL 发布新结论`]
            : active.header.verdict.kind !== "pass"
              ? ["按 review 意见修复后重审并发布新的 PASS 结论"]
              : [];
      const status: CommandStatus =
        entries.length === 0 ? "noop" : active === null ? "warn" : "pass";
      const summary =
        entries.length === 0
          ? `${prKey}：尚无 review Gate 结论（当前 patch ${patch.slice(0, 7)}，base ${pr.baseRefName}）`
          : active === null
            ? `${prKey}：共 ${entries.length} 条 review 结论，当前均已失效（当前 patch ${patch.slice(0, 7)}）`
            : `${prKey}：共 ${entries.length} 条 review 结论，当前生效 ${verdictText(active.header.verdict)}（${active.comment.url}）`;
      if (json) {
        writeJson({
          ok: true,
          command: "gate list",
          status,
          target: { kind: "pr", ref: prKey, issue: refKey(issue.ref) },
          summary,
          reasons: [],
          warnings,
          nextSteps,
          data: {
            current: { patch, head: pr.headRefOid, base: pr.baseRefName, issueRev: issue.bodyRev },
            latestValid: active
              ? {
                  verdict: verdictText(active.header.verdict),
                  patch: active.header.patch,
                  url: active.comment.url,
                }
              : null,
            entries: entries.map((e) => ({
              verdict: verdictText(e.header.verdict),
              patch: e.header.patch,
              head: e.header.head,
              base: e.header.base,
              issueRev: e.header.issueRev,
              design: e.header.design,
              valid: e.stale.length === 0,
              isLatestValid: active?.comment.id === e.comment.id,
              stale: e.stale,
              url: e.comment.url,
              createdAt: e.comment.createdAt,
              author: e.comment.author,
            })),
          },
        });
        return 0;
      }
      if (entries.length === 0) {
        process.stdout.write(`${summary}\n`);
      } else {
        for (const e of entries) {
          const vText = verdictText(e.header.verdict);
          const state =
            e.stale.length === 0
              ? active?.comment.id === e.comment.id
                ? "有效（当前生效）"
                : "有效（已被更新结论覆盖）"
              : `失效（${e.stale.join("；")}）`;
          process.stdout.write(`review\t${vText}\tpatch ${e.header.patch.slice(0, 7)}\t${state}\t${e.comment.url}\n`);
        }
        process.stdout.write(`${summary}\n`);
      }
      process.stdout.write(`当前 patch ${patch}（base ${pr.baseRefName}，HEAD ${pr.headRefOid.slice(0, 7)}）\n`);
      for (const s of nextSteps) process.stdout.write(`下一步：${s}\n`);
      return 0;
    }
    case "issue": {
      if (sub !== "create") {
        throw new UsageError(sub === undefined ? "issue 需要子命令：create" : `未知子命令 issue ${sub}；运行 ghc help issue 查看用法`);
      }
      const f = parseFlags(rest, ["--repo", "--title", "--body-file", "--parent"], ["--bug"]);
      ensureMaxPositional(f, 0, "issue create");
      const rawRepo = one(f, "--repo");
      if (rawRepo === null) throw new UsageError("issue create 缺少 --repo <owner/repo>");
      const repo = parseRepo(rawRepo);
      if (repo === null) throw new UsageError(`--repo ${rawRepo}：格式应为 owner/repo`);
      const title = one(f, "--title");
      if (title === null || title.trim() === "") throw new UsageError("issue create 缺少 --title");
      const bodyFile = one(f, "--body-file");
      if (bodyFile === null || bodyFile.trim() === "") throw new UsageError("issue create 缺少 --body-file");
      const body = bodyFile === "-" ? await new Response(Bun.stdin.stream()).text() : await Bun.file(bodyFile).text();
      const rawParent = one(f, "--parent");
      const parent = rawParent === null ? null : parseRefArg(rawParent, "--parent");
      const bug = f.bools.has("--bug");
      if (bug && parent !== null) {
        throw new UsageError("issue create --bug 仅用于独立单仓 issue，不能与 --parent 同时使用");
      }
      const created = await createManagedIssue({ repo, title, body, parent, ...(bug ? { bug: true } : {}) });
      const key = refKey(created.issue.ref);
      const labelDesc = bug ? "--label ghc,bug" : "--label ghc";
      const summary =
        parent === null
          ? `已创建 ${key}（${labelDesc}）：${created.issue.url}`
          : `已创建 ${key}（${labelDesc}）并挂载到 ${refKey(parent)}：${created.issue.url}`;
      if (json) {
        writeJson({
          ok: true,
          command: "issue create",
          status: "pass",
          target: { kind: "issue", ref: key },
          summary,
          reasons: [],
          warnings: [],
          nextSteps: [],
          data: {
            ref: key,
            number: created.issue.ref.number,
            nodeId: created.issue.nodeId,
            url: created.issue.url,
            parent: parent === null ? null : refKey(parent),
            labels: created.issue.labels ?? (bug ? ["ghc", "bug"] : ["ghc"]),
          },
        });
        return 0;
      }
      process.stdout.write(`${summary}\n`);
      return 0;
    }
    case "amend": {
      const f = parseFlags(tailArgs(sub, rest), ["--because", "--body-file"], []);
      ensureMaxPositional(f, 1, "amend");
      const affected = parseRefArg(f.positional[0], "受影响的 issue");
      const becauseRaw = one(f, "--because");
      if (becauseRaw === null) throw new UsageError("amend 缺少 --because <bug issue>");
      const bug = parseRefArg(becauseRaw, "--because");
      const bodyFile = one(f, "--body-file");
      if (bodyFile === null || bodyFile.trim() === "") throw new UsageError("amend 缺少 --body-file");
      const body = bodyFile === "-" ? await new Response(Bun.stdin.stream()).text() : await Bun.file(bodyFile).text();
      return amendCommand(affected, bug, body, json);
    }
    case "merge-ready": {
      const f = parseFlags(tailArgs(sub, rest), ["--issue", "--head"], ["--tree"]);
      ensureMaxPositional(f, 1, "merge-ready");
      const isTree = f.bools.has("--tree");
      if (isTree && (one(f, "--issue") !== null || one(f, "--head") !== null)) {
        throw new UsageError("merge-ready --tree 不能与 --issue 或 --head 同时使用");
      }
      const ref = parseRefArg(f.positional[0], "PR 或中转根");
      const issueArg = one(f, "--issue");
      return mergeReadyCommand(ref, {
        tree: isTree,
        issue: isTree || issueArg === null ? null : parseRefArg(issueArg, "--issue"),
        head: one(f, "--head"),
        json,
      });
    }
    case "land": {
      const f = parseFlags(tailArgs(sub, rest), ["--issue", "--checkout", "--timeout"], ["--tree"]);
      ensureMaxPositional(f, 1, "land");
      const isTree = f.bools.has("--tree");
      if (isTree && (one(f, "--issue") !== null || one(f, "--checkout") !== null)) {
        throw new UsageError("land --tree 不能与 --issue 或 --checkout 同时使用");
      }
      const raw = one(f, "--timeout");
      const timeoutSeconds = raw === null ? 1800 : Number(raw);
      if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) throw new UsageError("--timeout 必须是正数秒");
      const ref = parseRefArg(f.positional[0], "PR 或中转根");
      const issueArg = one(f, "--issue");
      return landCommand(ref, {
        tree: isTree,
        issue: isTree || issueArg === null ? null : parseRefArg(issueArg, "--issue"),
        checkout: one(f, "--checkout"),
        pollSeconds: 20,
        timeoutSeconds,
        json,
      });
    }
    case "queue": {
      const actions: Readonly<Record<string, QueueAction>> = { enter: "enter", leave: "leave", show: "show" };
      const action = sub === undefined ? undefined : actions[sub];
      if (action === undefined) throw new UsageError("queue 需要一个动作：enter、leave 或 show");
      const f = parseFlags(rest, [], []);
      ensureMaxPositional(f, 1, "queue");
      return queueCommand(parseRefArg(f.positional[0], "中转根"), action, json);
    }
    case "radar": {
      const f = parseFlags(
        tailArgs(sub, rest),
        ["--owner", "--repo", "--stale-minutes", "--lease-minutes", "--conductor-dir"],
        ["--fail-on-stall"],
      );
      ensureMaxPositional(f, 0, "radar");
      const rawStale = one(f, "--stale-minutes");
      const staleMinutes = rawStale === null ? DEFAULT_STALE_MINUTES : Number(rawStale);
      if (!Number.isFinite(staleMinutes) || staleMinutes <= 0) throw new UsageError("--stale-minutes 必须是正数分钟");
      const rawLease = one(f, "--lease-minutes");
      const leaseMinutes = rawLease === null ? DEFAULT_LEASE_MINUTES : Number(rawLease);
      if (!Number.isFinite(leaseMinutes) || leaseMinutes <= 0) throw new UsageError("--lease-minutes 必须是正数分钟");
      const failOnStall = f.bools.has("--fail-on-stall");
      const conductorDir = one(f, "--conductor-dir");
      const report = await scanInFlightRadar({
        owners: f.values.get("--owner") ?? [],
        repos: f.values.get("--repo") ?? [],
        staleMinutes,
        leaseMinutes,
        ...(conductorDir !== null ? { conductorDir } : {}),
      });
      return emitRadarOutput(report, failOnStall, json);
    }
    case "stats": {
      const f = parseFlags(
        tailArgs(sub, rest),
        ["--owner", "--repo", "--since", "--conductor-dir"],
        [],
      );
      ensureMaxPositional(f, 0, "stats");
      const conductorDir = one(f, "--conductor-dir");
      const report = await collectDeliveryStats({
        owners: f.values.get("--owner") ?? [],
        repos: f.values.get("--repo") ?? [],
        since: one(f, "--since") ?? DEFAULT_STATS_SINCE,
        ...(conductorDir !== null ? { conductorDir } : {}),
      });
      return emitStatsOutput(report, json);
    }
    default:
      throw new UsageError(`未知命令 ${cmd}；运行 ghc help 查看用法`);
  }
}

function emitRadarOutput(report: RadarReport, failOnStall: boolean, json: boolean): number {
  const hasAnomalies = report.anomalies.length > 0;
  const failed = failOnStall && hasAnomalies;
  const status: CommandStatus = !hasAnomalies ? "pass" : failed ? "fail" : "warn";
  const summary = hasAnomalies
    ? `扫描 ${report.repos.length} 个仓库（open 受管 issue ${report.openManagedIssues}，PR ${report.openManagedPrs}）：检出 ${report.anomalies.length} 条在途异常`
    : `扫描 ${report.repos.length} 个仓库（open 受管 issue ${report.openManagedIssues}，PR ${report.openManagedPrs}）：无停滞或悬空异常`;
  const anomalyLines = report.anomalies.map((a) => `[${a.kind}] ${a.ref}: ${a.summary}`);
  const nextSteps = hasAnomalies
    ? ["按异常条目排查对应 PR/issue（冲突、失败检查、队列退队、租约续期或清理孤儿中转 PR）"]
    : [];
  if (json) {
    writeJson({
      ok: !failed,
      command: "radar",
      status,
      summary,
      reasons: failed ? anomalyLines : [],
      warnings: !failed && hasAnomalies ? anomalyLines : [],
      nextSteps,
      data: report,
    });
    return failed ? 1 : 0;
  }
  process.stdout.write(`${summary}\n`);
  if (report.activeConductorRoots.length > 0) {
    process.stdout.write(`活跃本地 conductor：${report.activeConductorRoots.join(", ")}\n`);
  }
  for (const c of report.claims) process.stdout.write(`领取：${describeClaim(c)}\n`);
  for (const a of report.anomalies) {
    const age = a.ageMinutes === null ? "-" : `${a.ageMinutes}m`;
    process.stdout.write(`[${a.kind}]\t${a.ref}\t${age}\t${a.summary}\t${a.url}\n`);
  }
  for (const step of nextSteps) process.stdout.write(`下一步：${step}\n`);
  return failed ? 1 : 0;
}

function formatMinutesPair(median: number | null, p90: number | null): string {
  if (median === null && p90 === null) return "-";
  return `median ${median ?? "-"}m / p90 ${p90 ?? "-"}m`;
}

function emitStatsOutput(report: DeliveryStatsReport, json: boolean): number {
  const t = report.totals;
  const summary = `统计 ${report.repos.length} 个仓库（自 ${report.since}）：关闭根单 ${t.rootsClosed}，合入交付 PR ${t.deliveryPrsMerged}，合入中转 PR ${t.transitPrsMerged}，在途积压根单 ${t.openBacklogRoots} / PR ${t.openInFlightPrs}`;
  if (json) {
    writeJson({
      ok: true,
      command: "stats",
      status: "pass",
      summary,
      reasons: [],
      warnings: [],
      nextSteps: [],
      data: report,
    });
    return 0;
  }
  process.stdout.write(`${summary}\n`);
  process.stdout.write(
    `周期：根单 ${formatMinutesPair(t.rootLeadTime.medianMinutes, t.rootLeadTime.p90Minutes)}（n=${t.rootLeadTime.count}）；中转 PR ${formatMinutesPair(t.transitCycleTime.medianMinutes, t.transitCycleTime.p90Minutes)}（n=${t.transitCycleTime.count}）\n`,
  );
  process.stdout.write(
    `返工：diff FAIL ${t.rework.diffReviewFails}，evidence FAIL ${t.rework.evidenceReviewFails}，队列冲突 ${t.rework.queueConflicts}，队列退队 ${t.rework.queueEvictions}\n`,
  );
  for (const r of report.byRepo) {
    process.stdout.write(
      `  ${r.repo}\trootsClosed=${r.rootsClosed}\tdeliveryMerged=${r.deliveryPrsMerged}\ttransitMerged=${r.transitPrsMerged}\topenRoots=${r.openBacklogRoots}\topenPrs=${r.openInFlightPrs}\tdiffFail=${r.rework.diffReviewFails}\tevFail=${r.rework.evidenceReviewFails}\tconflict=${r.rework.queueConflicts}\tevict=${r.rework.queueEvictions}\n`,
    );
  }
  if (report.conductorTelemetry.available) {
    const c = report.conductorTelemetry;
    process.stdout.write(
      `本地 conductor 台账：${c.records} 条（completed=${c.outcomes.completed}, blocked=${c.outcomes.blocked}, awaiting_human=${c.outcomes.awaiting_human}, stopped=${c.outcomes.stopped}），tokens=${c.tokens.totalTokens}，cost=$${c.tokens.costUsd}\n`,
    );
  } else {
    process.stdout.write("本地 conductor 台账：未发现 history.jsonl（仅输出 GitHub 权威统计）\n");
  }
  return 0;
}

const rawArgs = process.argv.slice(2);
const { json, rest } = splitJsonFlag(rawArgs);
const cmdLabel = commandName(rest);

try {
  process.exitCode = await main(rest, json);
} catch (e) {
  const kind: "usage" | "env" = e instanceof UsageError ? "usage" : "env";
  const message = e instanceof Error ? e.message : String(e);
  const diagnostics = e instanceof UsageError || e instanceof EnvError ? e.diagnostics : [];
  const nextSteps = e instanceof UsageError || e instanceof EnvError ? e.nextSteps : [];
  if (json) {
    const envelope: JsonEnvelope = {
      ok: false,
      command: cmdLabel,
      status: "error",
      summary: message,
      reasons: diagnostics.length > 0 ? diagnostics : [message],
      warnings: [],
      nextSteps,
    };
    writeJson(envelope);
  } else {
    process.stderr.write(formatErrorText(cmdLabel, kind, message, diagnostics, nextSteps));
  }
  process.exitCode = 2;
}
