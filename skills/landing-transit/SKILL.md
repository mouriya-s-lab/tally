---
name: landing-transit
description: 中转分支收口路由：中转根（单个 issue 或 Issue 树）的交付 PR 全部合入中转分支后，开中转 PR 并以事务锁入队、出队自动 rebase 后在锁内修绿 CI 与采证发布、经 ghc land --tree 提交事务落盘默认分支；按 CI 修复、采证与证明面分流，只读命中的细则。
---

# landing-transit：中转分支收口

接 `../delivering-issues/SKILL.md`：中转根的交付 PR 已全部经 diff 审查合入中转分支 `tree/<owner>-<repo>-<编号>`；中转根是单个 issue 自身或树根。本阶段把标签驱动合并队列（`mouriya-devops/merge-queue`）当作默认分支的串行事务锁，从收口起步即入队，按固定顺序推进，前一步没完成不做下一步（由 `conductor/` 驱动时，`conflict_fix` 席位做中转分支冲突解决、`ci_fix` 席位做 CI 修复、`acceptance` 席位做采证，开中转 PR、开启/释放队列事务、回放与发布证据包、`ghc land --tree` 提交事务/落盘及 `waiting_merge_queue` 被动等待由 daemon 执行）：

| 步骤 | 完成判据 | 细则 |
|---|---|---|
| 1. 开中转 PR 并入队取锁 | 每个涉及的 repo 有一个 open 中转 PR，`ghc lint <中转 PR>` 退出 0；标签队列仓库已带 `merge-queue: preparing` + `merge-queue: ready` 入队，拿到 `merge-queue: processing` 事务锁并完成自动 rebase（无冲突） | 下节模板与队列事务 |
| 2. 锁内 CI 转绿 | 中转 PR 在中转分支当前 HEAD 上的非 `evidence/` 检查全部 success | [ci.md](references/ci.md) |
| 3. 锁内采证 | 验收目标 `ghc ev check` 退出 0 且已 `ghc ev publish`（无需证据包的情形见细则） | [evidence.md](references/evidence.md) |
| 4. 提交事务并落盘 | `ghc land <中转根> --tree` 提交事务（或经原生队列/直接回退）落盘并读回中转根与全部 sub-issue `CLOSED` | 末节 |

## 中转 PR 模板与队列事务

交付 PR 合入中转分支后（首个交付 PR 合入前中转分支与默认分支相同，开不了 PR），在每个涉及的 repo 开一个带 `--label ghc` 的中转 PR（head = 中转分支，base = 默认分支；不写实现说明与证据，不单审）：

- **标签驱动合并队列仓库（`mouriya-devops/merge-queue`）**：开中转 PR 的那一刻即开启事务（`BEGIN`）——`openTreePrs` / `conductor` 自动为中转 PR 原子打上 `ghc` + `merge-queue: preparing` + `merge-queue: ready`（已有 open 中转 PR 未入队时由 `beginTransitTransaction` 补打 `preparing` + `ready`）；人工开中转 PR 时同步带上：
  `gh pr create --base <默认分支> --head <中转分支> --label ghc --label "merge-queue: preparing" --label "merge-queue: ready" ...`
- **GitHub 原生 Merge Queue 或未配置队列的仓库**：创建时仅带 `--label ghc`，入队或最终步 rebase 在步骤 4（`ghc land <中转根> --tree`）执行。

```markdown
Tree <owner>/<repo>#<中转根>

## 摘要

<1–3 句：这次交付了什么。>

## 关闭

Closes <owner>/<repo>#<N>
Closes <owner>/<repo>#<中转根>
```

逐行 `Closes` 本 repo 内全部未关闭的中转 issue：已合入中转分支的交付 issue、CI 修复 issue、总体验收 issue（树），中转根在本 repo 时也写上；之后新挂到中转根的 issue 随即补进正文。

**队列等待与事务锁生命周期（标签队列仓库）**：

1. **排队等待（串行化）**：同一时间仅一个中转 PR 持有 `merge-queue: processing` 事务锁；后续中转 PR 带 `merge-queue: preparing` + `merge-queue: ready` 在队列中被动等待，不在过期默认分支上浪费 CI 修复与采证。
2. **出队自动 rebase（`ACTIVE`）**：前序 PR 落盘默认分支后，队列全自动出队下一个中转 PR、挂上 `merge-queue: processing` 事务锁并自动 `rebase` 到最新默认分支，触发新 HEAD 上的 CI 检查，开启步骤 2 与步骤 3。
3. **锁内保护与冲突让锁**：持有 `merge-queue: processing` + `merge-queue: preparing` 期间——CI 红灯或经修复 sub-issue / 交付 PR 推进中转分支（`synchronize`）均**不释放事务锁、不退队**，队列也不会在提交前提前合并；若自动 rebase 与默认分支冲突，队列释放 `processing` 与 `ready`、标记 `merge-queue: action-required` 并评论冲突文件（让其他排队 PR 继续），由 `conflict_fix` 席位（或中转负责人）在原中转分支 rebase 解冲突并 `git push --force-with-lease` 后清除 `action-required` 重新入队取锁继续。
4. **中止与超时回收**：需主动放弃本轮事务时，移除 `merge-queue: ready`（或关闭 PR）即回滚释放锁并自动推进队列；超时无活动由 watchdog 回收并标记 `merge-queue: action-required`。

## 共用底线

- **中转分支的红灯归中转负责人**：中转 PR 上的任何失败检查都是这条中转分支的缺陷，由交付该中转根的会话修到绿，不区分它来自本次改动、默认分支既有失败还是 CI 与本机环境差异；不以「base 本来就红」「不是本 PR 引起」为由停下、请求裁决或等别人修。
- **中转分支只经交付 PR 前进**：修复按 `../delivering-issues/references/pr.md` 走 issue → 交付 PR → diff 审查 → 合入中转分支，不直接向中转分支推提交；例外只有合并队列 / `ghc land` 的自动 rebase 与下文的 rebase 冲突处理。
- **先取锁、先绿后采，提交不重复采证**：标签队列仓库在拿到 `merge-queue: processing` 事务锁并完成自动 rebase 之前不修 CI、不采证；CI 转绿之前不采证；验收完成后提交事务时，若持有锁期间默认分支未变动，或最终步 rebase 保持零上下文补丁 `u0` 不变且检查通过即直接落盘，不重复采证；仅当补丁实质变化（`u0` 改变）时补采 `ghc ev check` 标出的过期项。
- **落盘只经 `ghc land <中转根> --tree`**；落盘后暴露的缺陷另开新 issue，走新的中转分支。未打 `ghc` 标签的普通 PR 不走中转分支、不带 `merge-queue: preparing`、跳过全部契约检查，直接运行 `ghc land <PR>`（无需 `--issue`）由 `ghc` 按仓库队列配置走自动提交落盘。

## 提交事务并落盘

1. 中转 PR 的 `Closes` 覆盖本 repo 内全部未关闭的中转 issue，`ghc lint <中转 PR>` 退出 0。
2. `ghc merge-ready <中转根> --tree` 退出 0 后运行 `ghc land <中转根> --tree`：先核对 `ghc merge-ready <中转根> --tree`，再按仓库顺序（多 repo 先外仓、最后中转根所在仓）提交落盘，最后读回中转根与全部 sub-issue `CLOSED`：
   - **标签驱动合并队列（`mouriya-devops/merge-queue`）**：`ghc land <中转根> --tree` **移除 `merge-queue: preparing`** 提交事务（保留 `merge-queue: ready` / `processing`，清除可能残留的 `merge-queue: action-required`），由队列完成最终校验与 squash 落盘默认分支，并**自动触发下一个排队中转 PR 出队与 rebase**。
   - **GitHub 原生 Merge Queue**：仓库已启用原生合并队列时，在此时直接入队等待队列落盘。
   - **直接落盘回退**：仓库未配置合并队列时，`ghc land` 直接执行最终步 rebase 到最新默认分支、等待新 HEAD 检查并 squash 合并。
   - 持有锁期间默认分支未变动，或最终步 rebase 保持零上下文补丁 `u0` 不变且检查全绿时，直接落盘默认分支，**不重新采证**。
3. 遇到冲突、退队或 `ghc land` 退出 1 时按原因分流：
   - **队列自动 rebase 冲突（标记 `merge-queue: action-required` 并评论冲突文件）**：由 `conflict_fix` 席位（或中转负责人）释放同树其余中转 PR 持有的队列锁后，在原中转分支 rebase 到最新默认分支解冲突、本地验证并通过 `git push --force-with-lease` 推送，随后清除 `action-required` 重新开启事务入队回步骤 2，CI 绿后按 `ghc ev check` 补采/回放过期证据并重发，再进入步骤 4。
   - **提交后检查失败或超时退队（带 `merge-queue: action-required`）**：标签队列仓库先按步骤 1 重新开启事务入队并拿到 `merge-queue: processing` 事务锁；中转分支 `tree/*` 已在最新默认分支之上时直接按步骤 2（[ci.md](references/ci.md)）修绿，仅当修复改变了补丁 `u0` 时才回步骤 3 补采/回放过期证据并重发，再重跑 `ghc land`。
   - **提交后冲突退队或直接 rebase 冲突**：在中转分支上 rebase 到最新默认分支解决冲突并 `git push --force-with-lease`，标签队列仓库重新入队取锁后回步骤 2；CI 绿后按 `ghc ev check` 补采/回放过期证据并重发，再重跑 `ghc land`。
   - **提交后干净 rebase 但 `u0` 发生变化**：队列或 `ghc land` 拒绝落盘；同步最新中转分支并重新持有事务锁后回步骤 2/3，待 CI 绿且过期证据补采重发后再重跑 `ghc land`。
