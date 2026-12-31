---
name: delivering-issues
description: 实现与交付 issue 的场景路由：先 ghc fetch 核对实时状态与现场包漂移，按无代码关闭、逐个交付 PR（只审 diff、合入中转分支）或契约偏差分流，只读命中的 1 份细则；交付 PR 全部合入中转分支后转 landing-transit 收口。
---

# delivering-issues：issue 交付路由

管会话把 issue 推进到「交付 PR 已合入中转分支」的执行流程；中转分支的队列事务收口（开中转 PR 入队取锁、CI 转绿、采证、证据审查与提交落盘默认分支）是下一步，由 `../landing-transit/SKILL.md` 负责（由 `conductor/` 独立 seat 驱动时，按 seat prompt 调用工具并遵守 `writing-pr`/`review-pr`/`gh-contract`，不自行 `ghc land`）。

先执行 `ghc fetch <issue> --checkout <检出>` 读正文、comment、契约引用、`intent.md` 与现场包（`scene/drift/` 报「一致」的文件直接采信作者调研结论，「变了/已删」按 diff 处理；推理不清读 `Session` 日志）。按实时状态只读命中的 1 份：

| 实时状态 / 场景 | 细则 |
|---|---|
| open 但已满足、重复、无效、越界或失去意义；或无理由误关需重开 | [triage.md](references/triage.md) |
| 单个 issue、平铺的一批独立 issue 或 Issue 树内 child：建中转分支、实现、开交付 PR、只审 diff、合入中转分支 | [pr.md](references/pr.md) |
| 实现或审查中遇到结果不成立、本层无入口或跨单元设计缺口 | [contract-gap.md](references/contract-gap.md) |
| 中转根的交付 PR 全部合入中转分支 | `../landing-transit/SKILL.md` |

实现或收口前先运行 `ghc claim <issue>` 领取它的中转根（树内 child 归到树根，一个中转根同一时刻只有一个会话处理）：退出 1 表示已被其他会话或 conductor 占用，报告持有者并停止，不建分支、不开 PR；派给子代理的切片由领取的会话负责，子代理不领取。conductor 席位不领取，锁由 conductor 持有。

## 共用底线

- **权威状态在 GitHub 与 git**：本地计划只作索引，压缩或换会话后重新按实时状态校准；接手旧分支前确认原会话已结束，再用 `ghc claim <issue> --takeover <锁 id>` 接管，推送被拒不强推；放弃处理时运行 `ghc claim <issue> --release`，落盘成功时由 `ghc land <中转根> --tree` 清除。
- **标签准入**：本流程面向带 `ghc` 标签的受管 issue 与交付 PR（交付 PR 创建时必须带 `--label ghc`）；未打 `ghc` 标签的普通 PR 跳过全部 `ghc` 契约检查、无证据要求，直接走 `../writing-pr/references/plain.md` 并经 `ghc land <PR>` 托管合并（普通紧急热修 PR 打 `bug` 标签后跑 `ghc land <PR>` 同享 `merge-queue` Tier-0 抢占通道）。
- **两段分工**：交付 PR 阶段只管实现与 diff 审查，不采证据、不等 CI、不发证据包；CI 转绿、采证与证据审查只在中转分支上做一次。落盘只经 `ghc land`；`PASS` 后暴露的任何新缺陷一律另开新 issue 和 PR。
- **运行时跨仓新 bug 严禁挂 sub-issue**：`sub-issue` 是共享同一中转分支与有序 2PL 合并队列锁的事务成员边，仅在建树期由 `../writing-complex-issues/SKILL.md` 规划多仓拓扑（`owner`/`跟随`/`迁移`/`总体验收`/`发现成组`）；交付期间发现**其他仓库**（单 issue 根的非本仓，或计划树的计划仓库集合之外的仓库）的新 bug 时，**严禁跨仓挂为当前 issue/树的 sub-issue**。
  - 先查目标仓是否已有 open issue（`gh issue list -R <owner/repo> --state open`）；已有则直接等待上游（`Depends on` / `tally-conductor queue add --after`，或在 conductor 席位调 `tally_wait_upstream` 登记等待——若该上游为未打 `bug` 的独立单仓受管单，conductor 自动补打 `bug` 并入池）。
  - 确无 open issue 且属可交付仓库时，在目标仓按 `../writing-issue/SKILL.md` 用 `ghc issue create --bug` 创建 `parent = null` 的独立顶层受管 bug issue（独立单模板 + `ghc` / `bug` 标签，仅在 `原始意图`/`现场` 散文注明发现源，严禁在 `依赖关系` 反向依赖当前任务），再由当前任务通过 `Depends on` / `tally-conductor queue add --after`（或在 conductor 席位经 `tally_file_upstream_issue` 自动带 `bug` 创建并入池 + `tally_wait_upstream` 登记等待并释放未提交队列锁）等待其经免 `preparing` 锁快速通道合入默认分支后继续；若目标仓为无写权限的第三方外部仓库，按外部阻塞上报。
  - **同仓**（单 issue 根或单仓交付席位本仓）的运行时新发现 bug 仍走 `角色：发现` child 挂入当前根，合入同一中转分支；多仓计划树内涉及另一已计划仓的缺口走树内依赖或 [contract-gap.md](references/contract-gap.md)，不由单仓交付席位跨仓挂 child。
- **不为可查的事停下**：能查的自查，设计缺口按 [contract-gap.md](references/contract-gap.md) 裁定记录；仅当缺操作员独有业务/授权事实且无保底不扩权方案，或遇外部 owner/认证/权限/网络/所有权冲突阻塞时停下报告。
