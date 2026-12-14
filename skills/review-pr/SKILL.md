---
name: review-pr
description: PR 独立只读审查与落盘路由：先 ghc fetch 核对 ghc lint 与证据前提，按标准代码/外部面 PR 首次审查、无代码变更 PR 审查或 FAIL/补丁变化增量复核分流，只读命中的 1 份细则。
---

# review-pr：独立审查与落盘路由

由不继承实现上下文的只读审者执行。先 `ghc fetch <PR> --checkout <检出>`（源码与 diff 从本地 checkout 读，不经 GitHub API），确认 `ghc lint <PR>`（及需证据包时 `ghc ev publish <PR>`）已过；Tree PR 不单审（走 `ghc merge-ready <树根> --tree`）。按场景只读命中的 1 份：

| 审查场景 | 细则 |
|---|---|
| 标准代码 / 外部观察面 PR 首次只读审查 | [code.md](references/code.md) |
| 无代码变更 PR 只读审查 | [no-code.md](references/no-code.md) |
| `FAIL` 重试或 patch 变化后的增量复核与止损 | [delta.md](references/delta.md) |

## 共用底线

- **`ghc` 已查项不复核**：模板段落、身份、分支落点、无代码范围与链接、证据记录完整性、非 `evidence/` checks 与 `merge-ready` 均以 `ghc` 为准，不列为审查发现。
- **只读把关不代工**：不改代码、不补证据、不改 PR 正文；以原 issue 为尺，diff 外既有问题或「最好也做」不阻塞本 PR，另按 `../writing-issue/SKILL.md` 开 issue。
- **结论绑定补丁**：结论 comment 发在 PR thread，首行原样放 `ghc gate header <PR> --result <PASS|FAIL>`（`conductor` 审者 seat 改为调 `tally_verdict` 由 daemon 生成并发布）；`patch` 或 `u0`（零上下文 patch-id）等价且 base 未变时 `PASS` 持续有效，不重审。
- **只经 `ghc land` 落盘**：不用 `gh pr merge` 或 merge commit；合并后暴露的任何缺陷另开新 issue 和 PR。
