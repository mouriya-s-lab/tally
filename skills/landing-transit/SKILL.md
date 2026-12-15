---
name: landing-transit
description: 中转分支收口路由：中转根（单个 issue 或 Issue 树）的交付 PR 全部合入中转分支后，开中转 PR、把中转分支上的 CI 修到全绿、在中转分支 HEAD 上采证发布、经 ghc land --tree 落盘默认分支；按 CI 修复、采证与证明面分流，只读命中的细则。
---

# landing-transit：中转分支收口

接 `../delivering-issues/SKILL.md`：中转根的交付 PR 已全部经 diff 审查合入中转分支 `tree/<owner>-<repo>-<编号>`；中转根是单个 issue 自身或树根。本阶段按固定顺序推进，交付 PR、中转 CI 与验收采证全部在落盘前完成，前一步没完成不做下一步（由 `conductor/` 驱动时，`ci_fix` 席位做 CI 修复、`acceptance` 席位做采证，开中转 PR、回放与发布证据包、入队/落盘及 `waiting_merge_queue` 被动等待由 daemon 执行）：

| 步骤 | 完成判据 | 细则 |
|---|---|---|
| 1. 中转 PR | 每个涉及的 repo 有一个 open 中转 PR，`ghc lint <中转 PR>` 退出 0 | 下节模板 |
| 2. CI 转绿 | 中转 PR 在中转分支当前 HEAD 上的非 `evidence/` 检查全部 success | [ci.md](references/ci.md) |
| 3. 采证 | 验收目标 `ghc ev check` 退出 0 且已 `ghc ev publish`（无需证据包的情形见细则） | [evidence.md](references/evidence.md) |
| 4. 落盘 | `ghc land <中转根> --tree` 经合并队列（或直接回退）落盘并读回中转根与全部 sub-issue `CLOSED` | 末节 |

## 中转 PR 模板

第一个交付 PR 合入中转分支后（此前中转分支与默认分支相同，开不了 PR），在每个涉及的 repo 开一个带 `--label ghc` 的中转 PR（head = 中转分支，base = 默认分支；`gh pr create --base <默认分支> --head <中转分支> --label ghc ...`，由 `conductor` 自动创建时同样附带 `ghc` 标签；不写实现说明与证据，不单审）：

```markdown
Tree <owner>/<repo>#<中转根>

## 摘要

<1–3 句：这次交付了什么。>

## 关闭

Closes <owner>/<repo>#<N>
Closes <owner>/<repo>#<中转根>
```

逐行 `Closes` 本 repo 内全部未关闭的中转 issue：已合入中转分支的交付 issue、CI 修复 issue、总体验收 issue（树），中转根在本 repo 时也写上；之后新挂到中转根的 issue 随即补进正文。

## 共用底线

- **中转分支的红灯归中转负责人**：中转 PR 上的任何失败检查都是这条中转分支的缺陷，由交付该中转根的会话修到绿，不区分它来自本次改动、默认分支既有失败还是 CI 与本机环境差异；不以「base 本来就红」「不是本 PR 引起」为由停下、请求裁决或等别人修。
- **中转分支只经交付 PR 前进**：修复按 `../delivering-issues/references/pr.md` 走 issue → 交付 PR → diff 审查 → 合入中转分支，不直接向中转分支推提交；例外只有 `ghc land` / 合并队列的最终步自动 rebase 与下文的落盘冲突处理。
- **先绿后采，最终步 rebase 不重复采证**：CI 转绿之前不采证；所有交付 PR、中转 CI 与采证在落盘前完成后，最终步 rebase 只要保持零上下文补丁 `u0` 不变且 rebase 后 CI 通过即直接落盘，不重复采证；仅当补丁实质变化（`u0` 改变）时补采 `ghc ev check` 标出的过期项。
- **落盘只经 `ghc land <中转根> --tree`**；落盘后暴露的缺陷另开新 issue，走新的中转分支。未打 `ghc` 标签的普通 PR 不走中转分支、跳过全部契约检查，直接运行 `ghc land <PR>`（无需 `--issue`）由 `ghc` 按同样的合并队列或直接落盘机制托管合并。

## 落盘

1. 中转 PR 的 `Closes` 覆盖本 repo 内全部未关闭的中转 issue，`ghc lint <中转 PR>` 退出 0。
2. `ghc merge-ready <中转根> --tree` 退出 0 后运行 `ghc land <中转根> --tree`：先核对 `ghc merge-ready <中转根> --tree`，再按仓库顺序（多 repo 先入队/落盘外仓，最后落中转根所在仓）把中转 PR 交由仓库的合并队列完成最终步落盘，最后读回中转根与全部 sub-issue `CLOSED`：
   - **GitHub 原生 Merge Queue**：仓库已启用原生合并队列时直接入队。
   - **标签驱动合并队列（`mouriya-devops/merge-queue`）**：未启原生队列但仓库配置了 `merge-queue: ready` 与 `merge-queue: processing` 标签时，打 `merge-queue: ready` 入队（队列处理中挂 `merge-queue: processing`，异常退队挂 `merge-queue: action-required`），由队列在最终步执行 rebase、`u0` 守恒校验、等待检查并 squash 合并。
   - **直接落盘回退**：仓库未配置合并队列时，`ghc land` 直接执行最终步 rebase 到最新默认分支、等待新 HEAD 检查并 squash 合并。
   - 只要最终步 rebase 保持零上下文补丁 `u0` 不变且 rebase 后检查全绿，即直接落盘默认分支，**不重新采证**。
3. 退队或 `ghc land` 退出 1 时按原因分流：
   - **rebase 后检查失败**：此时中转分支 `tree/*` 已落在最新默认分支之上，直接回步骤 2（[ci.md](references/ci.md)）按修复 sub-issue 与交付 PR 修绿；仅当修复改变了补丁 `u0` 时，才回步骤 3 补采/回放过期证据并重发，再重跑 `ghc land`。
   - **冲突退队或 rebase 冲突**：在中转分支上 rebase 到最新默认分支解决冲突，`git push --force-with-lease` 后回步骤 2；CI 绿后按 `ghc ev check` 补采/回放过期证据并重发，再重跑 `ghc land`。
   - **干净 rebase 但 `u0` 发生变化**：队列或 `ghc land` 拒绝落盘；同步最新中转分支后回步骤 2/3，待 CI 绿且过期证据补采重发后再重跑 `ghc land`。
