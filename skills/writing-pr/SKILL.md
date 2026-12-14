---
name: writing-pr
description: 起草或重试 open PR 与交付证明的场景路由：按纯可测试面（免 ghc ev）、外部观察面/无 test 回退/总体验收（ghc ev）、无代码变更 PR 或 Tree PR 分流到对应下层 skill。
---

# writing-pr：PR 与证明分层路由

本 skill 按 PR 交付对象的类型与证明分层路由到对应的下层 skill，**只读命中的那 1 份**，避免可测试面被 `ghc ev` 规则干扰或无代码 PR 混入代码采证流程。

## 第 0 步：按证明面与 PR 类型路由

| PR 类型 / 证明分层 | 进入 skill | 证明方式 |
|---|---|---|
| 纯可测试面代码 PR（影响范围仅含 `cli`/`service`/`library`/`data`，且仓库有 `test` 检查） | `../tally-pr-testable/SKILL.md` | 随 PR 提交的真实行为/集成测试（**免 `ghc ev`**） |
| 外部观察面 PR（含 `gui`/`iac`/`agent-config` 任一面）、仓库无 `test` 检查回退、或树总体验收采证 | `../tally-pr-evidence/SKILL.md` | `ghc ev run/attach` + `check` + `publish`（同时含可测试面时其余仍走 `test`） |
| 无代码变更 PR（交付 `类型：无代码变更` issue） | `../tally-pr-nocode/SKILL.md` | 无代码要点模板 + `ghc lint` + `ghc ev publish` |
| Tree PR（把树的缓冲分支 `tree/<root>` 合入默认分支） | `../tally-deliver-tree/SKILL.md` | 总体验收证据包 + `ghc merge-ready --tree` |

## 跨场景铁律

- **身份唯一**：一个 PR 交付一个 issue，正文第一行 `Closes <owner>/<repo>#<N>`（Tree PR 为 `Tree <owner>/<repo>#<树根>`）；**禁止 draft PR**；中文标题与正文（代码/路径/输出原样）。
- **正文干净**：标准 PR 正文只写 `## 摘要` 与 `## 实现说明`，不贴日志、截图或检查结果（`ghc lint <PR>` 报 error）。
- **不可变与落盘**：只修改尚未取得 `PASS` 的 open PR；通过后只经 `ghc land` 落盘，合并后新问题另开 issue 与 PR。`ghc` 命令速查见 `../gh-contract/SKILL.md`。
