---
name: tally-review-delta
description: FAIL 重试或 patch id 变化后的增量复核、有界止损升级、ghc land 落盘处理与 issue 关闭资格裁决。
disable-model-invocation: true
---

# tally-review-delta：增量复核、有界止损与落盘

适用于：① `FAIL` 后作者在原分支改完提交的新 patch；② `ghc land` 过程中因解冲突或干净 rebase 导致 patch id 变化；③ `PASS` 后的落盘与关闭资格核验。

## 1. 结论有效性规则（以 `ghc gate list <PR>` 为准）

- `PASS` 在 **patch id 不变**且 base 未变时持续有效——无冲突 rebase 仅改变 HEAD 不触发重审与重采。
- patch id 变化（解冲突修改本 PR hunk、追加提交、rebase 改变补丁）→ 原结论失效，进入**增量复核**。
- `FAIL` 后作者修订 issue 正文会作废旧 `FAIL`，按修订后结果重新复核。

## 2. 增量复核纪律与有界止损

1. **只审变化部分，严禁重跑全量审查**：对照上次审查后的增量 diff 与作者重试评论，只复核：
   - 上轮 `FAIL` 列出的全部失败项是否已修实；
   - 本次新增/修改的 hunk 是否引入新回归或冗余；
   - `ghc ev check` 要求重采的新证据记录是否成立。
   - **单次增量复核由 1 名只读 reviewer 完成，不拆成多个并行切片。**
2. **有界止损（防 4–5 轮无限打转）**：
   - 若连续 **2 轮**针对同一核心阻塞仍未收敛（如双方对契约语义、观察边界或结果可验收性理解持续冲突），**立即停止在 PR 里继续 `FAIL → 改稿 → FAIL` 循环**；
   - 判定根因：属于契约沉默/结果不成立 → 转 `../tally-contract-gap/SKILL.md` 裁定并修订源头；属于环境/外部阻塞或需操作员裁决 → 标为 `Blocked` 并向操作员报告事实与冲突点。
3. 发出新结论 comment，首行同样原样放 `ghc gate header <PR> --result <PASS|FAIL>`。

## 3. 落盘（只经 `ghc land`）

- 独立 issue 与树内 child PR：`ghc land <PR> --issue <ref>`；
- 整棵树 Tree PR：`ghc land <树根> --tree`（先落树根外 repo，最后落树根所在 repo）。
- 严禁自行 `gh pr merge` 或使用 merge commit。
- `ghc land` 退出 1 的两种 rebase 情况：
  - **rebase 冲突**：交付会话在 PR 分支自行 rebase 解冲突并推送 → 增量复核 → 重新 `ghc land`；
  - **干净 rebase 但改变了 patch id**（`ghc land` 已推送）→ 增量复核 → 重新 `ghc land`。
- 合并后暴露的任何缺陷一律按 `../writing-issue/SKILL.md` 开新 issue 和新 PR，绝不回写已合并 PR。

## 4. 关闭资格

| 对象 | 关闭成立条件 |
|---|---|
| 独立 issue | 实现 PR 已 `ghc land <PR> --issue <issue>` 以 `--squash --delete-branch` 合入且读回 MERGED + issue CLOSED；或已按 `../tally-deliver-triage/SKILL.md` 发布无代码关闭理由 |
| 树内 child | child PR 已 `ghc land` 合入缓冲分支（不关 issue），且 Tree PR 已 `ghc land <树根> --tree` 合入默认分支并读回全树 CLOSED |
| 树根 | `ghc merge-ready <树根> --tree` 通过且 `ghc land <树根> --tree` 落盘读回；无 PR child 均有可引用的无代码关闭理由 |
| Blocked | 外部 blocker 具体且已发布解除条件（不关闭，保持阻塞记录） |
| 存在连贯剩余交付物 | 必须另开 child 承载，不得靠 parent 标签强行关闭 |
