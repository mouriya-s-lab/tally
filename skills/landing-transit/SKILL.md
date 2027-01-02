---
name: landing-transit
description: 中转分支收口路由：中转根（单个 issue 或 Issue 树）的交付 PR 全部合入中转分支后，开中转 PR 并排合并队列，轮到后完成冲突解决、CI 转绿、采证与独立证据审查，最后经 ghc land --tree 落盘默认分支；按 CI 修复、采证、证明面与证据审查分流，只读命中的细则。
---

# landing-transit：中转分支收口

接 `../delivering-issues/SKILL.md`：中转根的交付 PR 已全部经 diff 审查合入中转分支 `tree/<owner>-<repo>-<编号>`；中转根是单个 issue 自身或树根。在标签驱动合并队列（`mouriya-devops/merge-queue`）仓库，中转根先排队再验收：队列按分支补丁比对冲突，互不冲突的中转根同时验收、各自落盘；有冲突的按号先后，后来的等先来的合入。前一步没完成不做下一步。由 `conductor/` 驱动时，排队、让出、回放与发布证据包、`ghc land --tree` 和等待由 daemon 执行，`conflict_fix` 席位解决中转分支冲突，`ci_fix` 席位做 CI 修复，`env_prep` 席位在采证前疏通测试环境，`acceptance` 席位采证，`review` 席位做证据审查。

开始前运行 `ghc claim <中转根>`：退出 1 表示由其他会话或 conductor 持有，报告持有者并停止；中转根落盘后锁由 `ghc land <中转根> --tree` 清除。

| 步骤 | 完成判据 | 细则 |
|---|---|---|
| 1. 开中转 PR 并排队 | 每个涉及的 repo 有一个带 `ghc` 的 open 中转 PR，`ghc lint <中转 PR>` 退出 0；`ghc queue show <中转根>` 退出 0（没有标签队列的仓库直接通过） | 下节 |
| 2. CI 转绿 | 全部中转 PR 在当前 HEAD 上的非 `evidence/` 检查全部 success | [ci.md](references/ci.md) |
| 3. 采证 | 每条记录带提出者的真实操作自证，验收目标 `ghc ev check` 退出 0 且已 `ghc ev publish`（无代码变更 issue 不采证） | [evidence.md](references/evidence.md) |
| 4. 证据审查 | 发布证据包的会话在同一任务内派出未参与实现与采证的只读审者（采证者与布置采证的会话不得自己下结论）审查最新证据包，`ghc gate list <中转 PR\|总体验收 issue>` 显示绑定它的结论为 `PASS`；`FAIL` 回步骤 3 按结论重采重发；无代码变更 issue 跳过 | `../review-pr/references/evidence.md` |
| 5. 提交落盘 | `ghc land <中转根> --tree` 落盘全部涉及仓库，并读回中转根与全部 sub-issue `CLOSED` | 末节 |

## 中转 PR 与排队

交付 PR 合入中转分支后（首个交付 PR 合入前中转分支与默认分支相同，开不了 PR），在每个涉及的 repo 开一个带 `--label ghc` 的中转 PR（head = 中转分支，base = 默认分支；不写实现说明与证据，不单审）：

```markdown
Tree <owner>/<repo>#<中转根>

## 摘要

<1–3 句：这次交付了什么。>

## 关闭

Closes <owner>/<repo>#<N>
Closes <owner>/<repo>#<中转根>
```

逐行 `Closes` 本 repo 内全部未关闭的中转 issue：已合入中转分支的交付 issue、CI 修复 issue、总体验收 issue（树），中转根在本 repo 时也写上；之后新挂到中转根的 issue 随即补进正文。

全部中转 PR 开好后运行 `ghc queue enter <中转根>`，再用 `ghc queue show <中转根>` 查看是否轮到。多仓中转根共用一个号，全部仓库都轮到才开始验收。GitHub 原生 Merge Queue 或没有队列的仓库不在此时排队，入队或最终步 rebase 在步骤 5 执行。

- **等待**：`show` 退出 1 时列出要等的 PR，它们合入或让出后重新查看；等待期间不修 CI、不采证。
- **与默认分支冲突**：轮到时队列把中转分支 rebase 到最新默认分支一次；`show` 报与默认分支冲突时，在中转分支 `git rebase origin/<base>` 解冲突、本地验证后 `git push --force-with-lease`，不需要让出。
- **新提交会重新比对**：中转分支或前面的分支有新提交后，队列用新的补丁重新比对；原来轮到的可能变为等待，此时停下验收，轮到后继续。默认分支前进而没有冲突时，验收不受影响。
- **bug PR 优先**：用 bug 模板的中转根排在其他中转根前面。已轮到的中转根若与它冲突，停下验收，等它合入并修订完受影响的 issue；没有冲突的照常进行。
- **让出**：停下或改做别的事时运行 `ghc queue leave <中转根>`，号保留，再次 `enter` 时沿用。连续 90 分钟既没有新提交也没有刷新排队的中转 PR 不再挡住后面的；`leave` 后重新 `enter` 即刷新。
- 排队状态只由 `ghc queue` 与 `ghc land` 写入，不手工增删 `merge-queue:` 标签。

## 共用底线

- **中转分支的红灯归中转负责人**：中转 PR 上的任何失败检查都是这条中转分支的缺陷，由交付该中转根的会话修到绿，不区分它来自本次改动、默认分支既有失败还是 CI 与本机环境差异；不以「base 本来就红」「不是本 PR 引起」为由停下、请求裁决或等别人修。
- **中转分支只经交付 PR 前进**：修复按 `../delivering-issues/references/pr.md` 走 issue → 交付 PR → diff 审查 → 合入中转分支，不直接向中转分支推提交；例外只有合并队列 / `ghc land` 的自动 rebase 与解决默认分支冲突的 rebase。
- **中转根的仓库集合不可运行时扩张（跨仓新 bug 红线）**：仓库集合在立项/建树期已固定（单 issue 根为本仓，计划树为建树期规划的计划仓库集合）。中转修 CI 或采证期间发现**其他仓库**（该集合之外的仓库）的新 bug 时，**严禁跨仓挂为当前中转根的 sub-issue**：先查目标仓是否已有 open issue，确无 open issue 且属可交付仓库时在目标仓按 `../writing-issue/SKILL.md` 用 bug 模板创建独立顶层 bug issue，随后 `ghc queue leave <中转根>`，经 `Depends on` / `tally-conductor queue add --after`（或在 conductor 席位经 `tally_file_upstream_issue` 创建并入池 + `tally_wait_upstream` 登记等待，排队由 conductor 让出）等待该上游合入默认分支后再重新排队；中转 PR 已提交合并队列或部分合并后，这类等待会被拒绝或报为过晚。**同仓（或计划树中转阶段的树内已计划仓）** 的新发现 bug 仍走 `角色：发现` child 挂入当前根，合入同一中转分支。
- **先轮到、先绿后采，落盘不重复采证**：轮到之前不修 CI、不采证；CI 转绿之前不采证；最终步 rebase 保持零上下文补丁 `u0` 不变且检查通过即直接落盘，不重复采证与证据审查；仅当补丁实质变化（`u0` 改变）时补采 `ghc ev check` 标出的过期项，重新发布的证据包须重新经证据审查。
- **落盘只经 `ghc land <中转根> --tree`**；落盘后暴露的缺陷另开新 issue，走新的中转分支。普通 PR 不走中转分支，见 `../writing-pr/references/plain.md`。

## 提交落盘

1. 中转 PR 的 `Closes` 覆盖本 repo 内全部未关闭的中转 issue，`ghc lint <中转 PR>` 退出 0。
2. `ghc merge-ready <中转根> --tree` 与 `ghc queue show <中转根>` 都退出 0 后运行 `ghc land <中转根> --tree`（已合入中转分支的交付 PR 缺少有效 `PASS` 时两者都拒绝，按 `../review-pr/SKILL.md` 在该 PR 上补审）：
   - **没有队列的仓库先落盘**（同组内先外仓后根仓）；任一个失败就返回阻塞，不提交任何标签队列仓。
   - **标签队列仓库**：把全部仓库的排队记录改为已提交，由队列完成最终 rebase、校验与 squash 落盘。中转根改为已提交而冲突的 bug PR 尚未合入时，它等 bug PR 先合入。
   - **GitHub 原生 Merge Queue**：此时入队等待队列落盘。
3. 中转根是 bug issue 时，落盘后先按 `../writing-issue/references/amend.md` 修订正文不再成立的开放 issue，再运行 `ghc queue leave <中转根>`；在此之前与它冲突的中转根一直等待，最长 90 分钟。
4. 被队列移出（`merge-queue: action-required`）或 `ghc land` 退出 1 时按原因分流：
   - **可恢复**（`conflict`、`stale`、`checks_failed`、`checks_cancelled`、`patch_changed`、`update_failed`）：`ghc queue enter <中转根>` 重新排队，轮到后解冲突、修绿，补采过期证据并重审，再重跑 `ghc land`。
   - **不可恢复**（`fork_pr`、未知原因或同一 HEAD 连续 3 次被移出）：`ghc queue leave <中转根>` 并转人工介入。
   - **没有队列的仓库冲突或 `u0` 改变**：在对应中转分支解决冲突或同步最新 HEAD，CI 绿且过期证据补采重发并经证据审查 `PASS` 后再重跑 `ghc land`。
