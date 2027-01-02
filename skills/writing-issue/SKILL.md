---
name: writing-issue
description: 起草或修订单个 GitHub issue 的场景路由：按 6 种可执行场景（--scene）、无代码变更（--no-code）或活跃 issue 修订分流，只读命中的 1 份细则；2+ 个可独立合入的 issue 或多专题规划转 writing-complex-issues。
---

# writing-issue：单 issue 路由

管不在树里、由一个交付 PR 实现的 issue；选不出唯一场景或需拆出 2+ 个可独立合入的 issue 时，转 `../writing-complex-issues/SKILL.md`。按表只读命中的 1 份细则：

| 场景 / 路由 | 模板 / 动作 | 细则 |
|---|---|---|
| `界面`（TUI / Tern / Web 组件、布局、文案位置） | `ghc template --scene 界面` | [scene-gui.md](references/scene-gui.md) |
| `工具行为`（工具、命令、CLI 逻辑与返回） | `ghc template --scene 工具行为` | [scene-cli.md](references/scene-cli.md) |
| `契约与状态`（无交错爆炸的运行时状态、生命周期、协议、schema） | `ghc template --scene 契约与状态` | [scene-contract.md](references/scene-contract.md) |
| `时序与并发`（并发交错、异步时序、中断重试、崩溃恢复、多方状态机，须立项前 Quint 先行建模验证） | `ghc template --scene 时序与并发` | [scene-concurrency.md](references/scene-concurrency.md) |
| `规则与配置`（lint、门禁、skill/prompt/rule、settings） | `ghc template --scene 规则与配置` | [scene-config.md](references/scene-config.md) |
| `基础设施`（IaC、CI、发布、部署） | `ghc template --scene 基础设施` | [scene-iac.md](references/scene-iac.md) |
| 独立 bug（以上任一场景的缺陷，须能独立解决） | `ghc template --bug --scene <场景>` | 该场景的细则 |
| 无代码变更（只改给人读的 README、设计文档、指南、ADR） | `ghc template --no-code` | [no-code.md](references/no-code.md) |
| 活跃 issue 修订、决策/设计修正 comment、sub-issue 迁移 | 替换正文 / append-only comment | [amend.md](references/amend.md) |

## 可执行单 issue 共用流程

bug 模板的头部是 `类型：bug`，没有 `## 依赖关系`：bug issue 必须独立解决，不等待任何 issue，只作独立顶层 issue。它的中转 PR 在合并队列里排在其他中转根前面，与它冲突的中转根要等它合入，所以需要先等别的改动、或本身不是缺陷的工作用常规模板。

1. 调研一开始 `ghc scene create <名> --repo <owner/repo>`，边查边 `ghc scene commit <名> <文件>...`（只交文件不录命令；`时序与并发` 场景必须先完成 Quint `.qnt` 建模与穷举验证并将 `.qnt` 模型与验证产物交入现场包），查完 `ghc scene publish <名>` 填入头部（`时序与并发` 必填 `现场包：`）。`ghc` 用法见 `../gh-contract/SKILL.md`。
2. **原始意图**：从 `Session` 会话总结人和 AI 定稿后的结论（含人否掉的「不做 X」），不摘抄原话、不写讨论经过。
3. **现场**：亲自取证写经过不写评价（入口写基准提交 `owner/repo@<sha>` 与环境），后续每段都能指回观察，指不回去的删掉；复现不出来的 bug 不立 issue，操作员说法与观察不符时按观察写并在会话告知。
4. **目标与原因**：目标写现场哪件事不再发生或变成什么；原因写到责任单元的状态、规则、不变量或缺失能力（不写改法），外部 owner 状态写依赖或请求 owner、不在消费侧另立副本。
5. **预期结果**：标 `[改|新|删|保持]` 写能被证伪的表现（不写验证步骤）；需要真实操作验证的结果写使用者从哪个真实入口做什么、看到什么，不写「某命令或套件通过」；仅作用于部分路径时补 `[保持]`；裁决了状态空间或错误分类时逐个写 variant；承接上游结果注明「承接 `owner/repo#K` 结果 N」。
6. **校验发布**：`ghc lint --file <草稿> --repo <owner/repo>` 退出 0 → `ghc issue create --repo <owner/repo> --title "<中文标题>" --body-file <草稿>`（bug 模板加 `--bug`，同时打 `ghc` + `bug` 标签；常规单也可用 `gh issue create --repo <owner/repo> --label ghc --title "<中文标题>" --body-file <草稿>`）→ `ghc lint <issue>` 退出 0 即收尾（跨 repo 必须拆分；issue 开在声明被改对象的 repo 且与 `## 上下文` 的 `**Repo**` 一致；受管 issue 必须打 `ghc` 标签，未打 `ghc` 标签的 issue 会被 `ghc` 跳过所有契约检查）。
7. **运行时发现的其他仓新 bug**：在其他 issue/树的交付或中转期间发现**其他仓库**（单 issue 根的非本仓，或计划树的计划仓库集合之外的仓库）的新 bug 时，先查目标仓是否已有 open issue；确无 open issue 且属可交付仓库时，按本流程在目标仓用 bug 模板与 `ghc issue create --repo <owner/repo> --title "<中文标题>" --body-file <草稿> --bug` 创建 **`parent = null` 的独立顶层 bug issue**（仅在 `原始意图`/`现场` 散文注明发现源，**严禁挂为原任务的 sub-issue**），由原任务通过 `Depends on` / `tally-conductor queue add --after`（或在 conductor 席位经 `tally_file_upstream_issue` 创建并入池 + `tally_wait_upstream` 登记等待）等待本单合入默认分支。
8. **bug 合入后修订受影响的 issue**：某个 open issue 的正文因这次修复不再成立时，按 [amend.md](references/amend.md) 用 `ghc amend` 精确修订。
