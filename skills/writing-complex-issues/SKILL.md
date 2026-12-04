---
name: writing-complex-issues
description: 将相关任务或审计、调查、review 的多个发现组织成 issue 树：按树形取树根模板，按实现责任切 child 并给每个 child 选一个角色和场景（ghc template），写作期收口目标级与契约级决策，发布前 ghc lint --dir 离线检查整棵树。单个 issue 用 writing-issue。
---

# writing-complex-issues

同一方向或同一次调查产出两个及以上能各自合入的 issue 就是树（改一处就让所有调用方同时坏掉、拆不开的，是一个 issue）：契约、共享原因、依赖只在树根有位置，平铺发布后无处回填。互不相关的发现不强行同树，parent 按问题性质定。观察、原始意图、原因、结果的写法同 `writing-issue`，本 skill 只写树特有的判断。

## 流程

1. 选树形，`ghc template --shape <树形>` 写成草稿目录里的 `root.md`。现场包和原始意图只在树根写，child 由 `ghc fetch` 从树根取。
2. 按下文「切分」定 child，每个 child 选一个角色和一个场景，`ghc template --role <角色> --scene <场景>` 写成 `<名字>.md`；只改文档的 child 用 `--no-code --child`。再写一个 `--integration` 的总体验收。草稿之间用 `{名字}` 互相引用。
3. 写作中的缺口按 [decision-closure.md](references/decision-closure.md) 当场收口；`ghc lint --dir <目录> --repo <owner/repo>` 到退出码 0。
4. 按 [mechanics.md](references/mechanics.md) 发布，`ghc lint <树根> --tree`。
5. 按 [adversarial-review.md](references/adversarial-review.md) 自审，发现直接改正文。

| 树形 | 怎么认出来 | child 的角色 |
|---|---|---|
| `根因扩散` | 一个 bug 或痛点查到原因 A，A 是整套用法的基础，B、C、D 跟着要改 | owner、跟随 |
| `外部变更` | 外部系统（上游、平台、依赖、规范）变了，几个不共享代码的单元各自适配 | 迁移 |
| `新能力` | 现在做不到的事，要新立契约，由几个单元一起实现 | owner、跟随 |
| `发现成组` | 一次审计、调查或 review 的多条发现，各有原因，按共同守则归组 | 发现 |
| `追溯` | 组织已落地的工作 | 无 |

| 角色 | 担什么 |
|---|---|
| `owner` | 落地或改变一项权威契约，或承载本次变更的中心逻辑 |
| `跟随` | 消费 owner 已定的契约：调用方、入口面、旧用法迁移 |
| `迁移` | 一个单元对外部变更的适配 |
| `发现` | 一条发现，自带原因，落到树根的一条守则 |

一个 child 选不出唯一的角色和场景，就拆成两个。

## 切分

每个 child 是一个责任单元（C4 的 container 或 component：部件、边界或入口面），不是一项用户功能；两个入口共用一个单元就是一个 child。按功能切，每个 child 会各自定义共享的类型、状态和错误分类，最后由先合入者事实定义；功能写进总体验收。

1. 列出本次新增或变更、被另一单元依赖的状态与规则：状态空间、生命周期、schema、接口语义、错误分类、所有权。每项恰有一个 owner，即创建并维护它的部件，靠读代码确认；外部系统拥有的只写来源与本系统的适配部件。
2. 跟随 child 写出前，它依赖的契约已在树根裁决。
3. owner child 在同一 PR 交付契约的代码、真实行为和一条经真实入口的最薄路径，不另立只能 typecheck 的基座 child；跟随 child Depends on 它实际需要的 owner 后置条件。依赖写全也不多写：交付方据此并行。
4. 契约只在 owner 处修订：跟随 child 发现契约不够用，走设计修正回到树根，不本地扩展。

child 需要锁、对账、补偿或同步才能和 sibling 保持一致，说明 owner 或切分错了，回到第 1 步。

## 总体验收

树里只有总体验收做 e2e：全部实现 child 合入树的缓冲分支后，按用户功能逐项在组合系统上验收，一条结果一项功能，写用户从哪个真实入口完成什么，不按 child 复述；「经由」写这项功能经过哪些 child。它不改代码、没有自己的 PR，由 tree PR 关闭，证据只在缓冲分支的当前提交上用 `ghc ev` 采集。验收发现组合缺陷时另开修复 issue 挂到树下，修复合入后重跑。

## 树特有的写法

- 跨单元契约在树根裁决、写明 owner，只钉协作所需的最小语义；单元内部命名、算法、组织留给 PR。判据：不同选择会改变操作员观察结果（目标级）或迫使另一单元同步改变（契约级）就必须在树上收口。
- 树内新裁决的条款落在决策 comment 里，child 在「必须先读」用 `owner/repo#<树根> 决策 <comment-id> §K` 引用，`ghc fetch` 展开原文；不复写。
- 权威文档（设计文档、规范、ADR、README、外部标准）已承载的内容只写路径 + 章节锚点 + 用途。本树裁决改变权威文档时，由 owner child 在同一 PR 更新它。
- 树根的段落写法见 [umbrella-body.md](references/umbrella-body.md)，child 与总体验收见 [child-body.md](references/child-body.md)，comment 层见 [comment-layers.md](references/comment-layers.md)。

## 完成

除用户明确只要草稿外，正文、comment 层和自审都在本会话做完；自审连续一轮无新发现才结束，过程回报操作员，不写进 issue。操作员修正衡量尺时，先实证检查新解释，再重扫全部产出。
