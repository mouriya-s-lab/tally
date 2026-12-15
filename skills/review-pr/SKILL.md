---
name: review-pr
description: 交付 PR 独立只读 diff 审查与合入中转分支路由：先 ghc fetch 核对 ghc lint 前提，只审 diff 且紧扣 issue 功能要求，按代码 PR 首次审查、无代码变更 PR 审查或 FAIL/补丁变化增量复核分流，只读命中的 1 份细则；不审证据、不看 CI。
---

# review-pr：交付 PR 的 diff 审查与合入

由不继承实现上下文的只读审者执行，仅面向带 `ghc` 标签的受管交付 PR（未打 `ghc` 标签的普通 PR 跳过全部 `ghc` 契约检查，直接经 `ghc land <PR>` 托管合并）。先运行 `ghc fetch <PR>`（PR diff 已落盘为本地 `diff.patch`；仅在需要查阅 diff hunk 直接引用的符号定义或调用上下文时才加 `--checkout <检出>`），确认 `ghc lint <PR>` 已过；中转 PR 不单审（CI 与证据由 `../landing-transit/SKILL.md` 负责）。按场景只读命中的 1 份：

| 审查场景 | 细则 |
|---|---|
| 代码 PR 首次只读审查 | [code.md](references/code.md) |
| 无代码变更 PR 只读审查 | [no-code.md](references/no-code.md) |
| `FAIL` 重试或 patch 变化后的增量复核与止损 | [delta.md](references/delta.md) |

## 共用底线

- **只审 diff**：审查对象仅限本 PR 的 diff（`diff.patch` / `git diff origin/<base>...HEAD`）、随 PR 测试、PR 正文与原 issue；只有为了理解 diff 中某一行才允许查阅其直接调用/定义上下文，**严禁审查或追责 diff 之外的既有代码**；不审证据，不看 PR 的 CI 检查，检查红绿不进结论（中转分支负责 CI 转绿与采证）。
- **紧扣 issue 功能要求，严禁没事找事找茬**：以原 issue 的 `## 预期结果`、`## 范围边界` 与 `## 目标` 为唯一标尺。
  - **仅以下 3 类可判 `FAIL`**：
    1. diff 未满足某条预期结果、违反范围边界（含「不应残留」「不在范围」），或 diff 自身引入确定的功能 bug、回归、破坏已有契约或泄漏凭据；
    2. issue 声明的可测试面结果缺少随 PR 提交且真能断言该行为的测试；
    3. diff 自身新增的死代码、无意义兼容兜底或越界改动，或 `## 实现说明` 与 diff 事实相矛盾。
  - **以下一律禁止作为 `FAIL` 理由（也不作阻塞项提出）**：
    - 脱离 issue 功能要求臆造的「潜在风险」「假想边界」「万一以后……」「最好顺便支持……」；
    - 命名、格式、风格、拆函数/抽抽象等主观重构偏好；
    - diff 之外既有代码的问题；
    - `## 实现说明` 措辞不够完美但事实与 diff 一致；
    - 要求为 issue 未声明的场景补写额外测试。
- **`ghc` 已查项不复核**：模板段落、身份、分支落点、无代码范围与链接以 `ghc` 为准，不列为审查发现。
- **只读把关不代工**：不改代码、不改 PR 正文；diff 外确需跟进的既有问题另按 `../writing-issue/SKILL.md` 开 issue，不阻塞本 PR。
- **结论绑定补丁**：结论 comment 发在 PR thread，首行原样放 `ghc gate header <PR> --result <PASS|FAIL>`（`conductor` 审者 seat 改为调 `tally_verdict` 由 daemon 生成并发布）；`patch` 或 `u0`（零上下文 patch-id）等价且 base 未变时 `PASS` 持续有效，不重审。
- **只经 `ghc land <PR> --issue <issue>` 合入中转分支**：不用 `gh pr merge` 或 merge commit；合入后暴露的任何缺陷另开新 issue 和 PR。
