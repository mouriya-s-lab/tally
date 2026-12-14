---
name: tally-issue-amend
description: 修订活跃 issue、发布决策/设计修正 comment、创建追溯树（--shape 追溯）以及挂接或迁移 sub-issue（re-parent）。
disable-model-invocation: true
---

# tally-issue-amend：修订、comment 层、追溯树与 sub-issue 迁移

适用于已发布活跃 issue 的维护，以及归档已落地工作的 `追溯` 树。

## 1. 活跃 issue 修订与 comment 层

- **直接替换活跃正文**：活跃 issue 里的事实错误、过期引用、作废前提直接替换正文，不留删除线或新旧对照；改动后跑 `ghc lint <issue>`（树内改了结构跑 `ghc lint <树根> --tree`）。改写某条预期结果只会使该条结果的证据过期。
- **不可变记录**：已落地的 issue/PR 正文、已发布的 comment 与 review thread **严禁回写**。
- **已被引用的编号保持稳定**：移出条款或观察时保留原编号并写明去向。
- **决策 comment**（append-only）：记录裁决、依据、被否方案及理由、影响了正文哪些段；条款首行以 `§N` 编号，供 child 在 `必须先读` 用 `owner/repo#<树根> 决策 <comment-id> §N` 引用。
- **设计修正 comment**（append-only）：操作员修正、审查发现实质缺陷或跟随 child 发现契约不足时发布。写清「收回 X，改为 Y」、依据与受影响的正文段；被取代条款用新 `§N` 接续编号重写，同时同步替换树根与受影响活跃 child 的正文和契约引用（不改旧 comment 原文）。

## 2. 追溯树（`--shape 追溯`）

仅用于事后组织已经落地的工作，不用于新开工任务：

1. 取模板：`ghc template --shape 追溯`（无 `现场包：`、无总体验收）。
2. `范围` 列出已落地项及真实 issue/PR 链接，不写未来时结果，不回写已落地 issue/PR 正文；`时间线` 按日期列落地节点与来源。
3. 校验发布：`ghc lint --file <草稿> --repo <owner/repo>` → `gh issue create` → 按需挂接 sub-issue → `ghc lint <树根> --tree`。

## 3. sub-issue 挂接与 re-parent

- 一个 issue 只能有一个 parent；parent 按问题性质定（契约债挂债务树根，回归是独立 bug 不挂），另一条关联线用散文引用。
- 审查中发现 child 性质不符时移出树并留更正记录，保持旧引用可解析。
- 具体 GraphQL node ID 获取、`addSubIssue`、`removeSubIssue`、完整读回与失败恢复见 [sub-issue-api.md](references/sub-issue-api.md)。
