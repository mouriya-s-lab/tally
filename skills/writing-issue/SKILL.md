---
name: writing-issue
description: 起草或修订单个 GitHub issue：按场景取模板（ghc template），调研时用 ghc scene 留下现场包，从人和 AI 的整段对话总结原始意图，用亲自取到的观察写现场，再由现场推出目标、原因和带类型的预期结果，发布前 ghc lint --file。相关 issue 树转 writing-complex-issues。
---

# writing-issue

本 skill 管不在树里的单个 issue；两个及以上相关 issue 用 `writing-complex-issues`。issue 把作者的调研交给实现者：实现者核对环境没变就照做，变了的地方在实现时处理，不重新调查。

## 流程

1. 选路由，取模板：只改给人读的文本（README、设计文档、指南、ADR）用 `ghc template --no-code`；其余（代码、skill、prompt、rule、agent 定义）按下表选一个场景，`ghc template --scene <场景>`。选不出唯一的场景，说明这是不止一件事，拆成树。
2. 调研一开始 `ghc scene create <名字> --repo <owner/repo>`，边查边 `ghc scene commit <名字> <文件>...` 交入用到的文件，查完 `ghc scene publish <名字>`，把输出的两行换进模板头部。只交文件，不录命令：试错过程在会话里，实现者按 Session 去读。
3. 填模板，规则见下文。正文中文，标识符、路径、API 保留英文，引文和工具输出保持原样。
4. `ghc lint --file <草稿> --repo <owner/repo>` 到退出码 0，`gh issue create --body-file <草稿>`，再 `ghc lint <issue>`。

| 场景 | 改的是什么 | 观察从哪里取 | 现场包交什么 |
|---|---|---|---|
| `界面` | TUI、Tern、Web 上怎么画：组件、布局、文案位置 | 真实会话（`tern`、`ego-browser` skill），每条观察贴图 | 截图原件、`tern ctl tree` 或 DOM 导出、重放用的输入 |
| `工具行为` | 工具、命令、CLI 的参数处理、执行逻辑和返回内容 | 真实调用 | 调用参数、完整输出、日志 |
| `契约与状态` | 运行时状态、生命周期、协议、跨单元的数据结构或时序、配置 schema | 读取状态的真实入口 | 状态转储、payload、协议消息、源文件 |
| `规则与配置` | lint、门禁、检查脚本，skill、prompt、rule 文本，settings | 跑门禁；agent 配置用加载它的真实会话 | 规则文件、被检查的样本、门禁输出、会话片段 |
| `基础设施` | IaC、CI、发布、部署 | plan、workflow 运行、资源读回 | plan/apply 输出、workflow 日志、读回结果 |

## 原始意图

从 Session 所列会话里人和 AI 的整段对话总结：人说的、AI 提出而人没有反驳的、人明确否掉的都是意图。写定稿后的结论，不摘抄原话，不写讨论经过；人否掉的方向写成「不做 X」。

## 现场

现场是判断 issue 要干什么的参照，后面每一段都要能指回某条观察，指不回去的句子删掉。

- **亲自取到。** 自己复现、运行、打开界面或读日志，原样记录，入口写明基准提交 `owner/repo@<sha>` 和环境。读代码推演出的「会发生什么」不是观察，复现不出来就不写 issue。操作员的说法和观察不符时，按观察写，并在会话里告诉操作员。
- **写经过，不写评价。** 不写「体验不好」，写哪一次、做了什么、结果是什么、多花了多少；对象写实际的那一个，不写「代表性 X」。
- 新功能写现在怎么做、哪一次做不到；重构写哪几次改动暴露了痛点；删除写要删的东西在哪、谁还在用。
- 缺的事实现在取得（复现、读日志、查历史 issue 与 PR，或按 [decision-closure](../writing-complex-issues/references/decision-closure.md) 派 subagent）；只有操作员知道的经过直接问操作员。

## 从现场往后推

- **目标**：现场里的哪件事不再发生或变成什么，谁在哪里观察到。现场没提到的改进不加。
- **原因**：写到责任单元的哪项状态、规则、不变量或缺失的能力，带写作期查证的证据；不写改法（写「值在 Y 处未经 parse 跨域」，不写「在 Y 加校验」）。状态的 owner 在别处时，写本 issue 依赖或请求 owner，不在消费侧另立副本。
- **决策**：会改变操作员观察结果的分叉在写作期裁决，结论写进目标和结果；单元内部实现留给 PR。正文不含未决项，也不写编排（谁实现、顺序、分支），交付流程本身是改动对象时除外。
- **预期结果**：每条写现场里的哪一幕之后变成什么，并标类型。`[改]` 已有行为变了，`[新]` 做不到的事能做了，`[删]` 入口、行为或数据不再存在，`[保持]` 改动路径上正常的行为不变。类型是给交付方的参考，实际不同时按实际采集。
  - 改动只作用于部分人群、入口或状态时，另写一条 `[保持]` 给其余部分。
  - 裁决了状态空间或错误分类时逐个 variant 写可观察表现，不用「出错时给出提示」概括。
  - 能被证伪：设想最省事的交付，问题没解决也能说达到了，就写得更具体。
  - 不写怎样验证：入口、输入、期望的字面读数由交付方在实现后决定。
  - 上游移交来的结果写成本 issue 的一条，注明「承接 `owner/repo#K` 结果 N」，不再移交。
- **影响范围**：skill、prompt、rule、agent 定义是 `agent-config`；`library` 经消费它的真实入口观察。跨 repo 必须拆分。
- **无代码变更**的「范围」列出确切文件，PR 的 diff 不能超出；要多改先改这份清单。

## 归属与修订

- issue 开在声明被改对象的 repo；app 部署归 km 还是 IaC 按 `personal-infra-routing` 规则判定。
- 一个 issue 只有一个 parent，另一条线用散文引用；挂接与失败恢复见 [sub-issue-api.md](references/sub-issue-api.md)。
- 作者直接替换自己活跃 issue 里的错误和过时内容；裁决与范围变化另发 comment（[comment-layers.md](../writing-complex-issues/references/comment-layers.md)）。改写一条结果只让这条结果的证据过期。已落地的记录不回写。
