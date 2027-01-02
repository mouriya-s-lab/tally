---
name: writing-pr
description: 起草或重试 PR 的场景路由：按受管交付 PR（树顶 issue 带 ghc 标签，代码 / 无代码）或普通 PR（无证据要求、由 ghc 托管合并）分流，只读命中的 1 份细则；受管交付 PR 合入中转分支且不带证据；中转 PR 转 landing-transit。
---

# writing-pr：PR 路由

按 PR 类型只读命中的 1 份细则（`ghc` 命令速查见 `../gh-contract/SKILL.md`）：

| PR 类型 | 细则 |
|---|---|
| 可执行场景 issue 的代码 PR（带 `ghc` 标签，合入中转分支） | [code.md](references/code.md) |
| 无代码变更 PR（交付 `类型：无代码变更` issue，带 `ghc` 标签，合入中转分支） | [no-code.md](references/no-code.md) |
| 普通 PR（所属树顶 issue 未打 `ghc` 标签，或不关联 issue 且自己未打标签；不做契约检查、无证据要求，由 `ghc` 托管合并） | [plain.md](references/plain.md)（模板：`ghc template --pr`） |
| 中转 PR（中转分支合入默认分支，带 `ghc` 标签） | `../landing-transit/SKILL.md` |

## 受管交付 PR 共用底线

- 创建受管交付 PR 时必须带 `--label ghc`，经 `../review-pr/SKILL.md` 只审 diff；是否受管由树顶 issue 的 `ghc` 标签决定，PR 漏打标签仍按受管交付 PR 检查。普通 PR 跳过全部 `ghc` 契约检查，直接走 [plain.md](references/plain.md) 并经 `ghc land <PR>` 托管合并。
- 一个受管交付 PR 交付一个 issue，正文第一行 `Closes <owner>/<repo>#<N>`；base 是该 issue 的中转分支 `tree/<owner>-<repo>-<编号>`（树内 child 用树根编号，单个 issue 用自己的编号），从不是默认分支；禁止 draft；标题正文用中文（代码/路径/命令/输出原样）。
- 正文只写细则规定的段落，不贴日志、截图、证据或仓库检查段；交付 PR 不采证据、不发证据包，PR 自身的 CI 检查不是合入中转分支的门槛（CI 与证据由中转分支负责）。
- 只改尚未 `PASS` 的 open PR；通过后只经 `ghc land <PR> --issue <issue>` 合入中转分支，合入后发现的问题另开 issue 与 PR。
