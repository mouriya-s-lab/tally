---
name: delivering-issues
description: 实现与交付 issue 的场景路由：先 ghc fetch 核对实时状态，再按无代码关闭、单/批量独立 issue、单棵 Issue 树（缓冲分支与总体验收）或交付期契约偏差分流到对应下层 skill。
---

# delivering-issues：issue 交付路由

本 skill 规定会话把 issue 推进到「代码落盘默认分支、issue 已关闭」时的场景分流。不经本会话派工的执行方（如独立 seat）只遵守 `writing-issue`、`writing-pr`、`review-pr` 与 `gh-contract` 的契约。

## 第 0 步：先抓权威状态再分类

对目标 issue 先运行 `ghc fetch <issue> --checkout <要改 repo 的检出>`（CLI 速查见 `../gh-contract/SKILL.md`），不凭来源假定它未完成或必须写代码，按实时状态进入对应下层 skill（只读命中的那 1 份）：

| 实时状态 / 任务形态 | 进入 skill |
|---|---|
| open 但已满足、重复、无效、越界或失去意义；或已关闭但无合并 PR 且无理由 | `../tally-deliver-triage/SKILL.md` |
| 单个独立 issue，或用户给出的一批平铺独立 issue（合入默认分支） | `../tally-deliver-single/SKILL.md` |
| 一棵 Issue 树（含树根、实现 children 与总体验收，经缓冲分支与 tree PR 落盘） | `../tally-deliver-tree/SKILL.md` |
| 实现、采证或审查中遇到结果不成立、本层无入口或跨单元设计缺口 | `../tally-contract-gap/SKILL.md` |

## 跨场景铁律

- **状态以 GitHub 与 git 为准**：本地计划只是索引，压缩或换会话后重新按实时状态核对。
- **每样只跑一次**：实现切片不跑全套测试与 GitHub、review 不重跑证据、合并后不重跑；通过后只经 `ghc land`（树用 `ghc land --tree`）以 squash 落盘。
- **通过后的新问题开新 issue**：取得 `PASS` 后暴露的任何缺陷一律另开新 issue 和新 PR，不在已通过 PR 上重采重审。
- **配套路由**：PR 正文与证明转 `../writing-pr/SKILL.md`；只读审查与落盘转 `../review-pr/SKILL.md`。
