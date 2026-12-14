---
name: delivering-issues
description: 实现与交付 issue 的场景路由：先 ghc fetch 核对实时状态与现场包漂移，按无代码关闭、单/批量独立 issue、单棵 Issue 树或契约偏差分流，只读命中的 1 份细则。
---

# delivering-issues：issue 交付路由

管会话把 issue 推进到「代码落盘默认分支、issue 已关闭」的执行流程（由 `conductor/` 独立 seat 驱动时，按 seat prompt 调用工具并遵守 `writing-pr`/`review-pr`/`gh-contract`，不自行 `ghc land`）。

先执行 `ghc fetch <issue> --checkout <检出>` 读正文、comment、契约引用、`intent.md` 与现场包（`scene/drift/` 报「一致」的文件直接采信作者调研结论，「变了/已删」按 diff 处理；推理不清读 `Session` 日志）。按实时状态只读命中的 1 份：

| 实时状态 / 场景 | 细则 |
|---|---|
| open 但已满足、重复、无效、越界或失去意义；或无理由误关需重开 | [triage.md](references/triage.md) |
| 单个独立 issue，或平铺的一批独立 issue（合入默认分支） | [standalone.md](references/standalone.md) |
| 一棵 Issue 树（缓冲分支 → child 合入缓冲 → 总体验收 → Tree PR） | [tree.md](references/tree.md) |
| 实现、采证或审查中遇到结果不成立、本层无入口或跨单元设计缺口 | [contract-gap.md](references/contract-gap.md) |

## 共用底线

- **权威状态在 GitHub 与 git**：本地计划只作索引，压缩或换会话后重新按实时状态校准；接手旧分支前确认原会话已结束，推送被拒不强推。
- **每样只跑一次**：实现切片不跑全套构建/测试与 GitHub、review 不重跑证据、落盘只经 `ghc land`（树用 `--tree`）；`PASS` 后暴露的任何新缺陷一律另开新 issue 和 PR。
- **不为可查的事停下**：能查的自查，设计缺口按 [contract-gap.md](references/contract-gap.md) 裁定记录；仅当缺操作员独有业务/授权事实且无保底不扩权方案，或遇外部 owner/认证/权限/网络/所有权冲突阻塞时停下报告。
