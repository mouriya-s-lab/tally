---
name: landing-transit
description: 中转分支收口路由：中转根（单个 issue 或 Issue 树）的交付 PR 全部合入中转分支后，开中转 PR 并按有序 2PL 逐仓取事务锁、锁内完成自动 rebase 与冲突解决、锁内修绿 CI、采证发布并经独立证据审查、经 ghc land --tree 租约续期并突发提交事务落盘默认分支；按 CI 修复、采证、证明面与证据审查分流，只读命中的细则。
---

# landing-transit：中转分支收口

接 `../delivering-issues/SKILL.md`：中转根的交付 PR 已全部经 diff 审查合入中转分支 `tree/<owner>-<repo>-<编号>`；中转根是单个 issue 自身或树根。本阶段把标签驱动合并队列（`mouriya-devops/merge-queue`）当作默认分支的串行事务锁，按全局仓库有序两阶段锁（Ordered 2PL）推进，前一步没完成不做下一步（由 `conductor/` 驱动时，`conflict_fix` 席位在持锁状态下解决中转分支冲突、`ci_fix` 席位做 CI 修复、`env_prep` 席位在采证前疏通测试环境、`acceptance` 席位做采证、`review` 席位做证据审查，开中转 PR、有序开启/释放队列事务、回放与发布证据包、`ghc land --tree` 租约续期与突发提交/落盘及 `waiting_merge_queue` 等待由 daemon 执行）：

开始前运行 `ghc claim <中转根>`：退出 1 表示由其他会话或 conductor 持有，报告持有者并停止；中转根落盘后锁由 `ghc land <中转根> --tree` 清除。

| 步骤 | 完成判据 | 细则 |
|---|---|---|
| 1. 开中转 PR 并按全序取锁对齐 | 每个涉及的 repo 有一个带 `ghc` 的 open 中转 PR，`ghc lint <中转 PR>` 退出 0；常规标签队列仓库已按规范小写名升序依次拿到 `merge-queue: processing` + `merge-queue: preparing` 事务锁、完成自动 rebase 或锁内解冲突，且 `behind_by == 0`、可合并缓存已稳定；单仓独立 `bug` 根跳过 `preparing` 取锁，直接无锁进入步骤 2 | 下节模板与队列事务 |
| 2. 锁内 CI 转绿 | 全部中转 PR 在当前 HEAD 上的非 `evidence/` 检查全部 success | [ci.md](references/ci.md) |
| 3. 锁内采证 | 每条记录带提出者的真实操作自证，验收目标 `ghc ev check` 退出 0 且已 `ghc ev publish`（无代码变更 issue 不采证） | [evidence.md](references/evidence.md) |
| 4. 锁内证据审查 | 发布证据包的会话在同一任务内派出未参与实现与采证的只读审者（采证者与布置采证的会话不得自己下结论）审查最新证据包，`ghc gate list <中转 PR\|总体验收 issue>` 显示绑定它的结论为 `PASS`；`FAIL` 回步骤 3 按结论重采重发；无代码变更 issue 跳过 | `../review-pr/references/evidence.md` |
| 5. 续期并突发提交落盘 | `ghc land <中转根> --tree` 先落盘 `direct` 仓、续期临近过期租约、突发提交全部标签仓事务（或入原生队列）并读回中转根与全部 sub-issue `CLOSED` | 末节 |

## 中转 PR 模板与队列事务

交付 PR 合入中转分支后（首个交付 PR 合入前中转分支与默认分支相同，开不了 PR），在每个涉及的 repo 开一个带 `--label ghc` 的中转 PR（head = 中转分支，base = 默认分支；不写实现说明与证据，不单审）：

- **创建与取锁解耦**：`openTreePrs` 按仓库规范小写名升序创建中转 PR，常规单仅打 `ghc` 标签、不批量打 `merge-queue: preparing` + `merge-queue: ready`，随后由 `beginTransitTransaction` 按同一全序逐仓开启事务，避免跨树环路死锁；单仓独立 `bug` 根（带 `ghc` + `bug` 标签）创建中转 PR 时同步打上 `ghc` + `bug` 标签并走无锁快速通道（多仓树不自动同步 `bug` 标签，维持严格 2PL）。
- **单仓 `bug` 根快速通道（免 `preparing` 锁 + Tier-0 抢占合入）**：单仓受管 `bug` 根在标签队列仓库**跳过 `merge-queue: preparing` 事务锁**，不阻塞于在途常规事务锁，直接无锁修绿 CI、解冲突（无需持有 `processing` + `preparing`）并采证发布；若在排队或持锁中途在线补打 `bug` 标签，`assessTransit` 自动释放旧的未提交 `merge-queue: preparing` 锁后直通验证。落盘时 `ghc land <中转根> --tree` 确保 PR 带 `bug` 后打 `merge-queue: ready`（不打 `preparing`），经 `mouriya-devops/merge-queue` Tier-0 抢占通道优先合入默认分支（抢占仍带 `preparing` 的未提交常规 PR，后者自动跟进 rebase 且不丢锁）。
- **GitHub 原生 Merge Queue 或未配置队列的仓库**：创建时仅带 `--label ghc`（单仓 `bug` 根带 `ghc` + `bug`），入队或最终步 rebase 在步骤 4（`ghc land <中转根> --tree`）执行。

```markdown
Tree <owner>/<repo>#<中转根>

## 摘要

<1–3 句：这次交付了什么。>

## 关闭

Closes <owner>/<repo>#<N>
Closes <owner>/<repo>#<中转根>
```

逐行 `Closes` 本 repo 内全部未关闭的中转 issue：已合入中转分支的交付 issue、CI 修复 issue、总体验收 issue（树），中转根在本 repo 时也写上；之后新挂到中转根的 issue 随即补进正文。

**有序 2PL 事务锁生命周期（标签队列仓库）**：

1. **逐仓按全序取锁（Growing Phase）**：按 `owner/repo` 小写字典序依次处理每个未就绪的标签队列仓库；每次仅对首个未就绪仓库打 `merge-queue: preparing` + `merge-queue: ready`（清除残留 `merge-queue: action-required`），等该仓拿到 `merge-queue: processing`、完成自动 rebase（`behind_by == 0`）且可合并缓存稳定后再推进下一仓。若因新增低序仓出现逆序持锁，先释放高序仓未提交锁，再按全序重取。
2. **锁内自动 rebase 与锁内解冲突（Step 1）**：出队获得 `merge-queue: processing` + `merge-queue: preparing` 后，队列自动将中转分支 rebase 到最新默认分支；若 rebase 冲突，队列保留事务锁并标记 `<!-- merge-queue:conflict head=<sha> -->`，由 `conflict_fix` 席位（或中转负责人）**直接在持锁状态下** rebase 解冲突、本地验证、推送前通过 `gh pr view <num> --repo <repo> --json labels` 复核 `merge-queue: processing` 与 `merge-queue: preparing` 仍在且无 `action-required` 后再 `git push --force-with-lease`。不主动放锁解冲突，避免放锁后再次落后默认分支。
3. **锁内保护与可恢复退队**：持有 `merge-queue: processing` + `merge-queue: preparing` 期间——CI 红灯或经修复 sub-issue / 交付 PR 推进中转分支（`synchronize`）均**不释放事务锁、不退队**，队列也不会在提交前提前合并。若发生可恢复退队（`conflict`、`stale-transaction`、`stale`、`checks_failed`、`checks_cancelled`、`patch_changed`、`update_failed` 且同 HEAD 未达 3 次），按全序重新取锁恢复；不可恢复退队（`fork_pr`、未知原因或同 HEAD 达 3 次）释放所有未提交（带 `preparing`）锁后阻塞。
4. **中止与超时回收**：主动停止事务时仅释放仍带 `merge-queue: preparing` 的未提交 PR 锁（移除 `ready`、`processing`、`preparing`），绝不中止已提交（已移除 `preparing`）的 PR；超过租约无活动由 watchdog 回收并标记 `merge-queue: action-required`。

## 共用底线

- **中转分支的红灯归中转负责人**：中转 PR 上的任何失败检查都是这条中转分支的缺陷，由交付该中转根的会话修到绿，不区分它来自本次改动、默认分支既有失败还是 CI 与本机环境差异；不以「base 本来就红」「不是本 PR 引起」为由停下、请求裁决或等别人修。
- **中转分支只经交付 PR 前进**：修复按 `../delivering-issues/references/pr.md` 走 issue → 交付 PR → diff 审查 → 合入中转分支，不直接向中转分支推提交；例外只有合并队列 / `ghc land` 的自动 rebase 与持锁 rebase 冲突处理。
- **中转事务仓库集合不可运行时扩张（跨仓新 bug 红线）**：中转根的事务仓库集合在立项/建树期已固定（单 issue 根为本仓，计划树为建树期规划的计划仓库集合）。中转修 CI 或采证期间发现**其他仓库**（该集合之外的仓库）的新 bug 时，**严禁跨仓挂为当前中转根的 sub-issue**（避免跨仓锁耦合与死锁）：先查目标仓是否已有 open issue，确无 open issue 且属可交付仓库时在目标仓按 `../writing-issue/SKILL.md` 用 `ghc issue create --bug` 创建 `parent = null` 的独立顶层受管 bug issue（打 `ghc` + `bug` 标签，仅在 `原始意图`/`现场` 散文注明发现源，严禁在 `依赖关系` 反向依赖当前任务），随后释放当前未提交的 2PL 队列锁（移除带 `merge-queue: preparing` 的 PR 锁），经 `Depends on` / `tally-conductor queue add --after`（或在 conductor 席位经 `tally_file_upstream_issue` 自动带 `bug` 创建并入池 + `tally_wait_upstream` 登记等待，队列锁由 conductor 释放）等待该上游独立单合入默认分支后再重取锁继续；中转 PR 已提交合并队列或部分合并后，这类等待会被拒绝或报为过晚。**同仓（或计划树中转阶段的树内已计划仓）** 的新发现 bug 仍走 `角色：发现` child 挂入当前根，合入同一中转分支。
- **全仓取锁对齐、先绿后采，提交不重复采证**：常规标签队列仓库在全部仓按全序拿到 `merge-queue: processing` + `merge-queue: preparing` 并对齐最新默认分支前不修 CI、不采证（单仓 `bug` 根免 `preparing` 锁直接进入先绿后采）；CI 转绿之前不采证；验收完成后提交事务时，持有锁期间默认分支未变动或最终步 rebase 保持零上下文补丁 `u0` 不变且检查通过即直接落盘，不重复采证与证据审查；仅当补丁实质变化（`u0` 改变）时补采 `ghc ev check` 标出的过期项，重新发布的证据包须重新经证据审查。
- **落盘只经 `ghc land <中转根> --tree`**；落盘后暴露的缺陷另开新 issue，走新的中转分支。未打 `ghc` 标签的普通 PR 不走中转分支、不带 `merge-queue: preparing`、跳过全部契约检查，直接运行 `ghc land <PR>`（无需 `--issue`）由 `ghc` 按仓库队列配置走自动提交落盘；普通紧急热修 PR 打上 `bug` 标签后跑 `ghc land <PR>` 同享 `merge-queue` Tier-0 抢占通道。

## 提交事务并落盘

1. 中转 PR 的 `Closes` 覆盖本 repo 内全部未关闭的中转 issue，`ghc lint <中转 PR>` 退出 0。
2. `ghc merge-ready <中转根> --tree` 退出 0 后运行 `ghc land <中转根> --tree`：先核对 `ghc merge-ready <中转根> --tree`，再按如下顺序提交落盘，最后读回中转根与全部 sub-issue `CLOSED`：
   - **Pivot-First（`direct` 仓优先）**：先执行无合并队列的 `direct` 仓（同组内先外仓后根仓）；若任一 `direct` 仓落盘失败，立即返回阻塞且不触碰任何标签队列仓。
   - **提交前租约续期**：在移除任何标签仓 `merge-queue: preparing` 之前，检查每个持有 `preparing + processing` 的标签仓最近活动时间（`max(headCommittedAt, 最新 <!-- merge-queue:keepalive --> 评论时间)`）；若已满 75 分钟，先发表 `<!-- merge-queue:keepalive -->` 评论续期，确保突发提交窗口内不被 watchdog 回收。
   - **突发提交（标签驱动合并队列）**：常规事务在同一次调用内按外仓优先、根仓在后的顺序，连续移除全部标签仓的 `merge-queue: preparing`（保留 `ready`/`processing`，清除残留 `action-required`），交由队列完成校验、squash 落盘并推进下一个排队 PR；单仓 `bug` 根不带 `merge-queue: preparing`，确保 PR 已打 `bug` 标签后直接打 `merge-queue: ready`（清除残留 `action-required`）经 Tier-0 抢占合入。
   - **GitHub 原生 Merge Queue**：仓库已启用原生合并队列时，在此时入队等待队列落盘。
3. 遇到冲突、退队或 `ghc land` 退出 1 时按原因分流：
   - **持锁自动 rebase 冲突（`preparing + processing` 仍在且 `behind_by > 0`）**：保持事务锁不释放，由 `conflict_fix` 席位（或中转负责人）在原中转分支 rebase 解冲突、本地验证、推送前复核 `processing + preparing` 仍在后 `git push --force-with-lease`，随后按步骤 2 修绿 CI、按 `ghc ev check` 补采/回放过期证据并重发、按步骤 4 重审，再进入步骤 5。
   - **可恢复退队（带 `merge-queue: action-required` 且原因为 `conflict` / `stale-transaction` / `checks_failed` / `patch_changed` / `checks_cancelled` / `stale` / `update_failed`）**：按步骤 1 严格全序重新开启事务取锁；若处于提交阶段且有更高序仓仍在提交中，等待其合入后再按全序重取锁。取锁对齐后按步骤 2/3/4 修绿、补采过期证据并重审，再重跑 `ghc land`。
   - **不可恢复退队（`fork_pr`、未知原因或同 HEAD 连续 3 次退队）**：释放本树所有未提交（带 `preparing`）锁并转人工介入。
   - **直接仓冲突或 `u0` 发生变化**：在对应中转分支解决冲突或同步最新 HEAD，CI 绿且过期证据补采重发并经证据审查 `PASS` 后再重跑 `ghc land`。
