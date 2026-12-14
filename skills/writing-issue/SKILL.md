---
name: writing-issue
description: 起草或修订单个 GitHub issue 的场景路由：按可执行场景（--scene）、无代码变更（--no-code）或活跃 issue 修订分流到对应下层 skill；多于 1 个可独立合入 issue 或多专题规划转 writing-complex-issues。
---

# writing-issue：单 issue 立项路由

本 skill 只负责**单个 issue 的场景分流**。下一层 skill 不在全局目录中列出，按同级相对路径 `../<name>/SKILL.md` 只读命中的那 1 份，不预读无关场景。

## 第 0 步：先判规模与场景

| 任务特征 | 进入 skill | 对应模板 / 入口 |
|---|---|---|
| 需要 2 个及以上可独立合入的 issue、或一次提出多个独立大型专题 | `../writing-complex-issues/SKILL.md` | 树形或先做多专题切分 |
| 单个可执行 issue（代码、skill/prompt/rule、lint、基础设施/CI） | `../tally-issue-single/SKILL.md` | `ghc template --scene <界面\|工具行为\|契约与状态\|规则与配置\|基础设施>` |
| 单个无代码变更 issue（只改给人读的 README、设计文档、指南、ADR） | `../tally-issue-nocode/SKILL.md` | `ghc template --no-code` |
| 修订活跃 issue、发布决策/设计修正 comment 或迁移 sub-issue parent | `../tally-issue-amend/SKILL.md` | 替换正文 + append-only comment / sub-issue API |

选不出唯一 `--scene` 说明这是不止一件事，直接转 `../writing-complex-issues/SKILL.md`。

## 跨场景铁律

- **以 `ghc` 为尺**：模板由 `ghc template` 生成，结构/字段/引用由 `ghc lint --file` 与 `ghc lint <issue>` 判定（CLI 速查见 `../gh-contract/SKILL.md`）。
- **调查结果留给实现者**：非私有 repo 用 `ghc scene create/commit/publish` 交入读到的文件（不录命令），私有 repo 删去 `现场包：` 行。
- **有界收敛**：单个 issue 经 `ghc lint --file` 退出码 0 后发布，再 `ghc lint <issue>` 确认即结束，不跑多轮自审。
