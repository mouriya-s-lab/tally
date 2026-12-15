---
name: writing-pr
description: 起草或重试交付 PR 的场景路由：按可执行场景 issue 的代码 PR 或无代码变更 PR 分流，只读命中的 1 份细则；交付 PR 合入中转分支，不带证据；中转 PR 转 landing-transit。
---

# writing-pr：交付 PR 路由

交付 PR 把一个 issue 的实现合入它的中转分支，经 `../review-pr/SKILL.md` 只审 diff。按 PR 类型只读命中的 1 份细则（`ghc` 命令速查见 `../gh-contract/SKILL.md`）：

| PR 类型 | 细则 |
|---|---|
| 可执行场景 issue 的代码 PR | [code.md](references/code.md) |
| 无代码变更 PR（交付 `类型：无代码变更` issue） | [no-code.md](references/no-code.md) |
| 中转 PR（中转分支合入默认分支） | `../landing-transit/SKILL.md` |

## 共用底线

- 一个 PR 交付一个 issue，正文第一行 `Closes <owner>/<repo>#<N>`；base 是该 issue 的中转分支 `tree/<owner>-<repo>-<编号>`（树内 child 用树根编号，单个 issue 用自己的编号），从不是默认分支；禁止 draft；标题正文用中文（代码/路径/命令/输出原样）。
- 正文只写细则规定的段落，不贴日志、截图、证据或仓库检查段；交付 PR 不采证据、不发证据包，PR 自身的 CI 检查不是合入中转分支的门槛（CI 与证据由中转分支负责）。
- 只改尚未 `PASS` 的 open PR；通过后只经 `ghc land <PR> --issue <issue>` 合入中转分支，合入后发现的问题另开 issue 与 PR。
