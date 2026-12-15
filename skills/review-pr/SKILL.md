---
name: review-pr
description: 交付 PR 独立只读 diff 审查与合入中转分支路由：先 ghc fetch 核对 ghc lint 前提，按代码 PR 首次审查、无代码变更 PR 审查或 FAIL/补丁变化增量复核分流，只读命中的 1 份细则；不审证据、不看 CI。
---

# review-pr：交付 PR 的 diff 审查与合入

由不继承实现上下文的只读审者执行。先 `ghc fetch <PR> --checkout <检出>`（源码与 diff 从本地 checkout 读，不经 GitHub API），确认 `ghc lint <PR>` 已过；中转 PR 不单审（CI 与证据由 `../landing-transit/SKILL.md` 负责）。按场景只读命中的 1 份：

| 审查场景 | 细则 |
|---|---|
| 代码 PR 首次只读审查 | [code.md](references/code.md) |
| 无代码变更 PR 只读审查 | [no-code.md](references/no-code.md) |
| `FAIL` 重试或 patch 变化后的增量复核与止损 | [delta.md](references/delta.md) |

## 共用底线

- **只审 diff**：判据是 diff、它触及的代码与随 PR 测试、PR 正文与原 issue；不审证据，不看 PR 的 CI 检查，检查红绿不进结论（中转分支负责 CI 转绿与采证）。
- **`ghc` 已查项不复核**：模板段落、身份、分支落点、无代码范围与链接以 `ghc` 为准，不列为审查发现。
- **只读把关不代工**：不改代码、不改 PR 正文；以原 issue 为尺，diff 外既有问题或「最好也做」不阻塞本 PR，另按 `../writing-issue/SKILL.md` 开 issue。
- **结论绑定补丁**：结论 comment 发在 PR thread，首行原样放 `ghc gate header <PR> --result <PASS|FAIL>`（`conductor` 审者 seat 改为调 `tally_verdict` 由 daemon 生成并发布）；`patch` 或 `u0`（零上下文 patch-id）等价且 base 未变时 `PASS` 持续有效，不重审。
- **只经 `ghc land <PR> --issue <issue>` 合入中转分支**：不用 `gh pr merge` 或 merge commit；合入后暴露的任何缺陷另开新 issue 和 PR。
