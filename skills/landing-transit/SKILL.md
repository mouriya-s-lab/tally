---
name: landing-transit
description: 中转分支收口路由：中转根（单个 issue 或 Issue 树）的交付 PR 全部合入中转分支后，开中转 PR、把中转分支上的 CI 修到全绿、在中转分支 HEAD 上采证发布、经 ghc land --tree 落盘默认分支；按 CI 修复、采证与证明面分流，只读命中的细则。
---

# landing-transit：中转分支收口

接 `../delivering-issues/SKILL.md`：中转根的交付 PR 已全部经 diff 审查合入中转分支 `tree/<owner>-<repo>-<编号>`；中转根是单个 issue 自身或树根。本阶段按固定顺序推进，前一步没完成不做下一步（由 `conductor/` 驱动时，`ci_fix` 席位做 CI 修复、`acceptance` 席位做采证，开中转 PR、回放与发布证据包、落盘由 daemon 执行）：

| 步骤 | 完成判据 | 细则 |
|---|---|---|
| 1. 中转 PR | 每个涉及的 repo 有一个 open 中转 PR，`ghc lint <中转 PR>` 退出 0 | 下节模板 |
| 2. CI 转绿 | 中转 PR 在中转分支当前 HEAD 上的非 `evidence/` 检查全部 success | [ci.md](references/ci.md) |
| 3. 采证 | 验收目标 `ghc ev check` 退出 0 且已 `ghc ev publish`（无需证据包的情形见细则） | [evidence.md](references/evidence.md) |
| 4. 落盘 | `ghc land <中转根> --tree` 读回中转根与全部 sub-issue `CLOSED` | 末节 |

## 中转 PR 模板

第一个交付 PR 合入中转分支后（此前中转分支与默认分支相同，开不了 PR），在每个涉及的 repo 开一个中转 PR（head = 中转分支，base = 默认分支；不写实现说明与证据，不单审）：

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
- **中转分支只经交付 PR 前进**：修复按 `../delivering-issues/references/pr.md` 走 issue → 交付 PR → diff 审查 → 合入中转分支，不直接向中转分支推提交；例外只有 `ghc land` 的自动 rebase 与下文的落盘冲突处理。
- **先绿后采**：CI 转绿之前不采证；采证后中转分支 HEAD 又变时，只补采 `ghc ev check` 标出的过期项。
- **落盘只经 `ghc land <中转根> --tree`**；落盘后暴露的缺陷另开新 issue，走新的中转分支。

## 落盘

1. 中转 PR 的 `Closes` 覆盖本 repo 内全部未关闭的中转 issue，`ghc lint <中转 PR>` 退出 0。
2. `ghc merge-ready <中转根> --tree` 退出 0 后运行 `ghc land <中转根> --tree`：它把中转分支 rebase 到最新默认分支、等新 HEAD 的检查、squash 合入（多 repo 先落外仓，最后落中转根所在仓），并读回中转根与全部 sub-issue `CLOSED`。
3. `ghc land` 退出 1 时：
   - 检查失败，或干净 rebase 改变了补丁：回到步骤 2，CI 绿后补采过期证据、重发证据包，再重跑 `ghc land`。
   - rebase 冲突：在中转分支上 rebase 到最新默认分支解决冲突，`git push --force-with-lease` 后回到步骤 2。
