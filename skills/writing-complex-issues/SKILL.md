---
name: writing-complex-issues
description: 复杂立项与 Issue 树路由：先区分多独立专题规划、4 种可执行树形（--shape）与追溯树，只读命中的 1 份细则；单 PR 可闭合的任务转 writing-issue。
---

# writing-complex-issues：Issue 树与复杂立项路由

围绕同一专题产出 2+ 个可独立合入的 issue 时建树（拆不开的单个改动转 `../writing-issue/SKILL.md`；互不相关的问题不强行同树）。按表只读命中的 1 份细则：

| 场景 / 树形 | 模板 / 动作 | 细则 |
|---|---|---|
| 一次提出多个独立大型专题 / 跨仓路线图 | 先切独立专题，一树一独立会话 | [portfolio.md](references/portfolio.md) |
| `根因扩散`（既有 bug 追到根因 A，消费方 B/C/D 跟着改） | `ghc template --shape 根因扩散` | [shape-root-cause.md](references/shape-root-cause.md) |
| `外部变更`（上游/平台变化，多不共享代码的单元各自适配） | `ghc template --shape 外部变更` | [shape-external.md](references/shape-external.md) |
| `新能力`（绿地新能力/新契约，多部件协同落地） | `ghc template --shape 新能力` | [shape-feature.md](references/shape-feature.md) |
| `发现成组`（审计/review 多条发现，按结构根因聚守则） | `ghc template --shape 发现成组` | [shape-findings.md](references/shape-findings.md) |
| `追溯`（事后归档已落地工作） | `ghc template --shape 追溯` | [retroactive.md](references/retroactive.md) |

## 单棵可执行树共用流程

观察、原始意图、原因和预期结果写法遵循 `../writing-issue/SKILL.md`；各 child 按 `--scene` 读 `../writing-issue/references/scene-*.md`（无代码 child 读 `../writing-issue/references/no-code.md`）。

1. **按责任单元切分**：每个 child 对应一个责任单元（部件、边界或入口面），不按用户功能切；用户功能写入 `--integration` 总体验收（含 `iac` 面时用 `--integration --scene 基础设施`，多一段 `## 服务验收`）。每项跨单元状态/规则恰有 1 个 owner（读代码确认）；owner 在同 PR 交付契约代码、真实行为与最薄真实入口，不另立空壳基座 child。child 若需锁、对账或补偿才能与 sibling 一致，说明切分或 owner 有误，直接重切。
2. **依赖只写行为后置**：`Depends on` 仅指向已交付行为的后置条件；共享测试环境排期与同文件修改由交付期分批处理，不写进依赖图。
3. **写作期只收口目标级与契约级分叉**：会改变操作员观察结果或迫使另一单元同步改动的分叉必须在树根裁决（单元内部命名/结构留给 PR）；可查事实当场查实，操作员独有业务/授权取舍一次问清，追溯不到既有承诺的进口目标不立 child。
4. **草稿期离线检查 + 单轮阻塞核对**：草稿目录放 `root.md` 与 `<名字>.md`（草稿间用 `{名字}` 互引，现场包与原始意图只在 `root.md` 写；含 `场景：时序与并发` 的 child 时，立项前先行验证通过的全部 `.qnt` 模型须已打入 `root.md` 的 `现场包：`）。跑 `ghc lint --dir <目录> --repo <owner/repo>` 退出 0 后，发布前对照原始意图做**最多 1 轮阻塞级核对**（只拦任务独立性被破坏、跨单元契约未闭合或冲突、现场站不住、结果存在硬洞四类问题；措辞与微调不返工）。
5. **按序发布即收尾**（树内全部受管 issue 创建时必须带 `--label ghc`；是否受管只由树根的 `ghc` 标签决定，树根未打时整棵树跳过所有契约检查）：
   1. `gh issue create --label ghc` 创建树根（范围不含 child 编号，发布后不回填）；
   2. 有新裁决条款时在树根发 append-only 决策 comment（条款首行标 `§N`，替换草稿中的 `决策 <comment-id>`）；
   3. 按上游到下游依次以 `gh issue create --label ghc` 创建 children，每建一个把其余草稿的 `{名字}` 替换为真实 `owner/repo#N`；
   4. 以 `gh issue create --label ghc` 创建总体验收 issue；
   5. 按 `../writing-issue/references/amend.md` 挂接全部 sub-issue，跑 `ghc lint <树根> --tree` 退出 0 即完成并回报结果（后续实质修订走 `amend.md`）；要自动部署的基础设施树此时才按 `../writing-issue/references/scene-iac.md` 给树根打 `iac:deploy`。
6. **建树期多仓拓扑与运行时边界**：建树期按本流程规划的多仓树（`owner`/`跟随`/`迁移`/`总体验收` 与 `发现成组`）在发布时即确定该树的计划仓库集合；后续交付或中转修 CI/采证期间若发现**计划仓库集合之外**的其他仓库新 bug，**严禁跨仓挂入本树作为 sub-issue**，须在目标仓按 `../writing-issue/SKILL.md` 创建 `parent = null` 的独立顶层受管 issue 并等待其合入默认分支（仅树内已计划仓在中转阶段的新发现 bug 仍以 `角色：发现` child 挂入树根，详见 `../writing-issue/references/amend.md`）。
