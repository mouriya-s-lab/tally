---
name: tally-issue-single
description: 起草或发布单个可执行 issue（--scene 路由）：选 5 种场景之一取模板与细则、用 ghc scene 留现场包、总结原始意图、从现场推出目标/原因/带类型预期结果，ghc lint 通过即发布。
disable-model-invocation: true
---

# tally-issue-single：单个可执行 issue

管不在树里、由单个 PR 闭合的可执行 issue（代码、基础设施、规则/配置）。选不出唯一场景说明不止一件事，改走 `../writing-complex-issues/SKILL.md`。

## 1. 先按场景读对应细则（只读命中的 1 份）

| 场景（`--scene`） | 改的是什么 | 细则 |
|---|---|---|
| `界面` | TUI、Tern、Web 上的组件、布局、文案位置 | [scene-gui.md](references/scene-gui.md) |
| `工具行为` | 工具、命令、CLI 的参数处理、执行逻辑与返回内容 | [scene-cli.md](references/scene-cli.md) |
| `契约与状态` | 运行时状态、生命周期、协议、跨单元数据结构/时序、配置 schema | [scene-contract.md](references/scene-contract.md) |
| `规则与配置` | lint、门禁、检查脚本，skill、prompt、rule 文本，settings | [scene-config.md](references/scene-config.md) |
| `基础设施` | IaC、CI、发布、部署 | [scene-iac.md](references/scene-iac.md) |

## 2. 执行步骤

1. 取空模板：`ghc template --scene <场景>`。
2. 调研一开始 `ghc scene create <名字> --repo <owner/repo>`，边查边 `ghc scene commit <名字> <文件>...` 交入读到的文件，查完 `ghc scene publish <名字>` 把输出的 `现场包`/`Session` 两行填进头部。只交文件不录命令；**私有 repo 不上传现场包，直接删去头部 `现场包：` 行**。
3. `Session` 写成 `<omp|agy|claude|codex> <会话 id>`。
4. 按下节填完模板（正文中文，标识符/路径/API 保留英文，引文和输出原样）。
5. `ghc lint --file <草稿> --repo <owner/repo>` 退出码 0 → `gh issue create --repo <owner/repo> --title "<中文标题>" --body-file <草稿>` → `ghc lint <issue>` 确认退出码 0 即结束。单个 issue 不跑多轮自审。

## 3. 正文写法

- **原始意图**：从 `Session` 会话里人和 AI 的整段对话总结定稿结论（人说的、AI 提出且人未反驳的、人否掉的都算；否掉的方向写「不做 X」），不摘抄原话、不写讨论经过。
- **现场**：后续每一段都要指回某条观察，指不回去的删掉。
  - 亲自取到：实测复现、运行、打开界面或读日志，入口写基准提交 `owner/repo@<sha>` 与环境。读代码推演出的「会发生什么」不算观察，复现不出来不立 bug issue；新功能写现在怎么做与哪次做不到；重构写哪几次改动暴露痛点；删除写要删对象在哪与谁还在用。
  - 写经过不写评价（写哪一次、做了什么、结果是什么，不写「体验不好」或「代表性 X」）；操作员说法与观察不符时按观察写并在会话里说明。
  - 缺的可查事实当场查清，只有操作员知道的业务事实直接问操作员。
- **目标**：现场里的哪件事不再发生或变成什么，谁在哪里观察到；不夹带现场没提到的改进。
- **上下文**：只写 `- **Repo**: \`owner/repo\`` 与 `- **Anchors**: ...` 两行。
- **原因**：写到责任单元的哪项状态、规则、不变量或缺失能力并附查证证据；不写改法。状态 owner 在别处时写本 issue 依赖或请求 owner，不在消费侧另立副本。
- **预期结果**：每条指明现场哪一幕之后变成什么，并标 `[改]` / `[新]` / `[删]` / `[保持]`（交付方按实际核对）。
  - 改动只作用于部分入口/人群/状态时，补一条 `[保持]` 给其余部分。
  - 裁决了状态空间或错误分类时逐个 variant 写可观察表现，不用「出错时提示」概括。
  - 能被证伪：假设最省事的实现钻空子时能被这条结果挡住。
  - 不写验证方法（具体输入与读数由交付方定）；承接上游移交的结果注明「承接 `owner/repo#K` 结果 N」。
- **影响范围与归属**：`skill`/`prompt`/`rule`/agent 定义归 `agent-config`；`library` 经消费它的真实入口观察；跨 repo 必须拆分；issue 开在声明被改对象的 repo。
