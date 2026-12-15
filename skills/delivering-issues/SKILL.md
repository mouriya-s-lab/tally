---
name: delivering-issues
description: 实现与交付 issue 的场景路由：先 ghc fetch 核对实时状态与现场包漂移，按无代码关闭、逐个交付 PR（只审 diff、合入中转分支）或契约偏差分流，只读命中的 1 份细则；交付 PR 全部合入中转分支后转 landing-transit 收口。
---

# delivering-issues：issue 交付路由

管会话把 issue 推进到「交付 PR 已合入中转分支」的执行流程；中转分支的队列事务收口（开中转 PR 入队取锁、CI 转绿、采证与提交落盘默认分支）是下一步，由 `../landing-transit/SKILL.md` 负责（由 `conductor/` 独立 seat 驱动时，按 seat prompt 调用工具并遵守 `writing-pr`/`review-pr`/`gh-contract`，不自行 `ghc land`）。

先执行 `ghc fetch <issue> --checkout <检出>` 读正文、comment、契约引用、`intent.md` 与现场包（`scene/drift/` 报「一致」的文件直接采信作者调研结论，「变了/已删」按 diff 处理；推理不清读 `Session` 日志）。按实时状态只读命中的 1 份：

| 实时状态 / 场景 | 细则 |
|---|---|
| open 但已满足、重复、无效、越界或失去意义；或无理由误关需重开 | [triage.md](references/triage.md) |
| 单个 issue、平铺的一批独立 issue 或 Issue 树内 child：建中转分支、实现、开交付 PR、只审 diff、合入中转分支 | [pr.md](references/pr.md) |
| 实现或审查中遇到结果不成立、本层无入口或跨单元设计缺口 | [contract-gap.md](references/contract-gap.md) |
| 中转根的交付 PR 全部合入中转分支 | `../landing-transit/SKILL.md` |

## 共用底线

- **权威状态在 GitHub 与 git**：本地计划只作索引，压缩或换会话后重新按实时状态校准；接手旧分支前确认原会话已结束，推送被拒不强推。
- **标签准入**：本流程面向带 `ghc` 标签的受管 issue 与交付 PR（交付 PR 创建时必须带 `--label ghc`）；未打 `ghc` 标签的普通 PR 跳过全部 `ghc` 契约检查、无证据要求，直接走 `../writing-pr/references/plain.md` 并经 `ghc land <PR>` 托管合并。
- **两段分工**：交付 PR 阶段只管实现与 diff 审查，不采证据、不等 CI、不发证据包；CI 转绿与采证只在中转分支上做一次。落盘只经 `ghc land`；`PASS` 后暴露的任何新缺陷一律另开新 issue 和 PR。
- **不为可查的事停下**：能查的自查，设计缺口按 [contract-gap.md](references/contract-gap.md) 裁定记录；仅当缺操作员独有业务/授权事实且无保底不扩权方案，或遇外部 owner/认证/权限/网络/所有权冲突阻塞时停下报告。
