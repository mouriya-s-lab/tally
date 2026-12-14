---
name: tally-issue-tree
description: 起草、有界自审并发布单棵可执行 Issue 树（--shape 路由）：按 4 种树形选细则、按责任单元切分 child、有界决策收口、草稿期静态脚本校验 + 最多 1 轮阻塞级自审，ghc lint --tree 通过即收尾。
disable-model-invocation: true
---

# tally-issue-tree：单棵可执行 Issue 树

适用于围绕**单个专题**产出 2 个及以上能各自合入的 issue（改一处让所有调用方同时坏掉、拆不开的，改走 `../tally-issue-single/SKILL.md`；涉及多个独立大型专题的，先走 `../tally-issue-portfolio/SKILL.md`）。观察、原始意图、原因和预期结果的通用写法同 `../tally-issue-single/SKILL.md`，本 skill 只写树特有的判断与收敛边界。

## 1. 先按树形读对应细则（只读命中的 1 份）

| 树形（`--shape`） | 怎么认出来 | child 角色（`--role`） | 细则 |
|---|---|---|---|
| `根因扩散` | 既有 bug/痛点查到原因 A，A 是整套用法的基础，B/C/D 跟着改 | `owner`、`跟随` | [shape-root-cause.md](references/shape-root-cause.md) |
| `外部变更` | 外部系统（上游/平台/依赖/规范）变了，多个不共享代码的单元各自适配 | `迁移` | [shape-external.md](references/shape-external.md) |
| `新能力` | 现在做不到的事，要新立契约，由几个单元协同落地 | `owner`、`跟随` | [shape-feature.md](references/shape-feature.md) |
| `发现成组` | 一次审计、调查或 review 的多条发现，各有原因，按结构根因聚守则 | `发现` | [shape-findings.md](references/shape-findings.md) |

`追溯` 树走 `../tally-issue-amend/SKILL.md`。

## 2. 切分与依赖红线

1. **按责任单元切，不按用户功能切**：每个 child 是一个责任单元（C4 的 container 或 component：部件、边界或入口面）；两个入口共用一个单元就是一个 child。用户功能写进总体验收。一个 child 选不出唯一 `--role` 和 `--scene` 时拆成两个。
2. **契约单 owner**：只列出本次新增/变更且被另一单元依赖的状态与规则（状态空间、生命周期、schema、接口语义、错误分类、所有权）。每项恰有一个 owner（读代码确认）；owner child 在同一 PR 交付契约代码、真实行为与最薄真实入口，不另立只能 typecheck 的空壳基座 child。
3. **child 细则按场景复用**：每个实现 child 按自己的 `--scene` 只读 `../tally-issue-single/references/scene-*.md` 对应那 1 份；无代码 child 读 `../tally-issue-nocode/SKILL.md`。
4. **child 正文要点**：
   - `必须先读`：直接列自己需要的契约引用（`owner/repo#<树根> 决策 <comment-id> §K`）与权威文档路径#章节，不只泛指树根。
   - `目标`：必须追溯到原始意图、契约条款或 repo 既有承诺；追溯不到的「进口目标」（如给内网工具硬加鉴权）不立 child。
   - `预期结果`：用性质表述并写明实际保证机制与适用边界；`跟随` child 在范围边界写明不在本地扩展、复制或重定义所消费契约。
   - 树根「不在范围内」列邻近但不做的事及其归属/理由。
5. **依赖红线**：`Depends on` **只指向已交付行为的后置条件**。以下内容**严禁写入 `Depends on`**：
   - 共享测试环境/试验床占用与交接闸门（属执行期排期）；
   - 不同 child 改到同一批文件（交付期按文件集排批或落盘 rebase 处理）；
   - 某个 issue「将产出的结论」（结论在写作期收口，不留给下游等）。
   child 若需要锁、对账或补偿才能和 sibling 一致，说明 owner 或切分错了，立刻重切。

## 3. 总体验收

树里只有总体验收（`ghc template --integration`）做 e2e：全部实现 child 合入树的缓冲分支后，按用户功能逐项在组合系统上验收，一条结果一项功能（「经由」列该功能经过的 child，且 `ghc lint --tree` 要求全部实现 child 都被覆盖）。总体验收不改代码、无独立 PR，由 tree PR 关闭。

## 4. 写作、有界决策收口与草稿期单轮自审

1. **草稿落盘**：树根写为草稿目录 `root.md`，各 child 写为 `<名字>.md`（草稿间用 `{名字}` 互引），现场包与原始意图只在 `root.md` 写。
2. **有界决策收口**：写作中出现缺口或分叉时按 [decision-closure.md](references/decision-closure.md) 当场收口——只裁决目标级与契约级，单元内实现留给 PR，不在本树内拉进跨专题耦合。
3. **确定性静态核对（0 LLM turns）**：
   - 跑 `ghc lint --dir <目录> --repo <owner/repo>` 到退出码 0；
   - 若草稿引用了大量代码锚点、SHA、文件路径或自定义条款号，用**一个一次性脚本**校验文件/SHA 存在性、占位符（`TBD`/`待定`/`<...>`）与本地路径（`/Users/`、`/tmp/`）零泄漏、引用编号无悬空——**严禁派 LLM 子代理逐条敲 `git show`/`rg` 做静态核对**。
4. **发布前最多 1 轮阻塞级自审**（自审必须在**发布到 GitHub 之前、草稿阶段**完成）：
   - 只检查 4 类 **blocking** 项：
     1. **忠于原意与任务独立性**：有没有违背操作员原始意图、漏掉明确要求、或悄悄引入排期/同文件伪 `Depends on`？
     2. **跨单元契约闭合**：有没有目标级/契约级未决项、自相矛盾、或同一状态出现两个 owner？
     3. **现场与切分站得住**：现场是否亲自取证（或绿地基线属实）、是否误按功能切 child？
     4. **结果无硬洞**：最省事的交付能否钻过、关键 variant 是否被一句概括掩盖？
   - **收敛与止损**：只修 `blocking` 项；行号微调、措辞润色等 `minor` 项**不触发新一轮自审**。修完重跑 `ghc lint --dir` 通过即进入发布。**严禁设定「连续一轮无新发现才结束」**。

## 5. 发布即收尾

按 [publish.md](references/publish.md) 顺序创建树根、发决策 comment、创建 children 与总体验收、挂接 sub-issue，最后跑 `ghc lint <树根> --tree` 退出码 0。

**发布且 `ghc lint --tree` 通过即为本阶段收敛终点**：回报操作员树结构与编号，**禁止发布后自动开启多轮全量自审循环**。后续若确发现实质事实错误或操作员修正衡量尺，只按 `../tally-issue-amend/SKILL.md` 定点修订受影响条目。
