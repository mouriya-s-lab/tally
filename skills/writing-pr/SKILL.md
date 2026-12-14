---
name: writing-pr
description: 起草或重试 open PR 与交付证明的场景路由：按纯可测试面（免 ghc ev）、外部面/无 test 回退/总体验收（ghc ev）、无代码变更 PR 或 Tree PR 分流，只读命中的 1 份细则。
---

# writing-pr：PR 与证明路由

按 PR 类型与证明分层只读命中的 1 份细则（`ghc` 命令速查见 `../gh-contract/SKILL.md`）：

| PR 类型 / 证明分层 | 细则 |
|---|---|
| 纯可测试面代码 PR（影响范围仅含 `cli`/`service`/`library`/`data`，且仓库有 `test` 检查） | [testable.md](references/testable.md)（免 `ghc ev`） |
| 外部观察面 PR（含 `gui`/`iac`/`agent-config`）、无 `test` 仓回退，或树总体验收采证 | [evidence.md](references/evidence.md) |
| 无代码变更 PR（交付 `类型：无代码变更` issue） | [no-code.md](references/no-code.md) |
| Tree PR（缓冲分支合入默认分支） | `../delivering-issues/references/tree.md` |

## 共用底线

- 一个 PR 交付一个 issue，正文第一行 `Closes <owner>/<repo>#<N>`（Tree PR 为 `Tree <owner>/<repo>#<树根>`）；禁止 draft；标题正文用中文（代码/路径/命令/输出原样）；树内 child base 为缓冲分支 `tree/<root>`，独立 issue 为默认分支。
- 标准 PR 正文只写 `## 摘要` 与 `## 实现说明`，不贴日志、截图或仓库检查段。
- 只改尚未 `PASS` 的 open PR；通过后只经 `ghc land` 落盘，合并后新问题另开 issue 与 PR。
