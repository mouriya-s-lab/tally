# 核查与无代码关闭

以下 5 类情形不建分支、不开 PR，但必须在最新 `main`（树内 child 在中转分支）亲自取证后，在 issue 发结论 comment（写类别、基准 `owner/repo@<sha>`、取证事实与关联链接），关闭并读回 `CLOSED`：

| 类别 | 必备取证 |
|---|---|
| `already-satisfied` | 基准提交与真实复现/读回证明原问题已消除或结果已满足，附相关 PR/提交链接 |
| `duplicate` | 指向承载同一目标的规范 issue 或已合并 PR |
| `invalid` | 经真实入口或源码证实原现场/前提不成立 |
| `out-of-scope` | 写明归属边界与承接 issue（若有） |
| `moot` | 附使原目标作废的上游变化、替代架构或退役链接 |

- **误关重开**：已关闭但既无合并 PR 也无关闭理由 → `gh issue reopen`，重新按实时状态分类。
- **中途拆分**：按 `../../writing-issue/SKILL.md` 起草新 issue 并改写原范围；树内新 child 用 `ghc template --role <角色> --scene <场景>` 起草、挂树并补进总体验收的组合对象与依赖。运行时挂入当前根的拆分或 `角色：发现` child 仅限同仓（或计划树中转阶段的树内已计划仓），**严禁把其他仓库（单 issue 非本仓或计划树外仓库）的新 bug 跨仓挂为 sub-issue**；其他仓库新 bug 须在目标仓立 `parent = null` 的独立顶层受管 issue 并等待其合入默认分支（见 `../SKILL.md` 共用底线）。
- 已无代码关闭的 child 不再写入中转 PR 的 `Closes`。
