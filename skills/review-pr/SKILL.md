---
name: review-pr
description: PR 独立只读审查与落盘路由：先 ghc fetch 确认 ghc lint 与证据前提，按标准代码/外部面 PR 首次审查、无代码变更 PR 审查或 FAIL/补丁变化增量复核分流到对应下层 skill。
---

# review-pr：独立审查与落盘路由

本 skill 负责 PR 审查的场景分流。一个 PR 的审查由不继承实现上下文的只读审者执行，结论以 `ghc gate header` 锁定在当前 patch id 上，patch id 不变不重审。

## 第 0 步：先查前提再路由

1. 用 `ghc fetch <PR> --checkout <检出>` 抓取完整 payload 到本地（CLI 速查见 `../gh-contract/SKILL.md`）。
2. 确认前提：`ghc lint <PR>` 退出码 0；按证明分层需要证据包时 `ghc ev publish <PR>` 已发布。Tree PR 没有实现与证据，不单独审查（走 `ghc merge-ready <树根> --tree`）。
3. 按审查场景只读命中的 1 个下层 skill：

| 审查场景 | 进入 skill |
|---|---|
| 标准代码 / 外部观察面 PR 首次只读审查 | `../tally-review-code/SKILL.md` |
| 无代码变更 PR 只读审查 | `../tally-review-nocode/SKILL.md` |
| `FAIL` 重试或 patch id 变化后的增量复核、止损升级、`ghc land` 落盘与关闭资格 | `../tally-review-delta/SKILL.md` |

## 跨场景铁律

- **`ghc` 已查项不复核**：模板段落、身份、分支落点、无代码文件范围与相对链接、证据记录完整性、非 `evidence/` checks 与 `merge-ready` 均以 `ghc` 为准。
- **只读把关不代工**：不改代码、不补证据、不改 PR 正文，以原 issue 为尺审当前 patch。
- **有界收敛**：单次审查不过度切碎；增量复核只看变化 patch，连续 2 轮同类核心阻塞未收敛即转 `../tally-contract-gap/SKILL.md` 升级，不在 PR 内无限打转。
- **只经 `ghc land` 落盘**：不自行 `gh pr merge`，不用 merge commit；合并后新问题另开 issue 与 PR。
