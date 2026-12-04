# 离线检查、发布与图维护

## 发布前离线检查

整棵树先写成一个目录里的草稿文件：`root.md` 是树根，其余每个 `.md` 是一个 child。child 之间、child 与树根的引用写成 `{文件名}`（不带 `.md`），例如 `- Depends on: {cli-owner}`、`结果 1 [新]；经由 {cli-owner} {docs}：…`。

```bash
ghc lint --dir <草稿目录> --repo <owner/repo>
```

它按发布后的 `ghc lint <树根> --tree` 检查整棵树：树根模板、每个 child 的模板、角色是否符合树形、跟随是否 Depends on 本树的 owner、恰好一个总体验收 issue 及其组合对象、依赖与「经由」覆盖。诊断里的位置用原文件名。退出码非零就改草稿后重跑。

## 发布顺序

1. 创建树根取得编号。树根正文不含 child 编号，children 发布后不必回填树根。
2. 按依赖创建 children：先没有上游的（通常是 owner），再有依赖的；每创建一个，把草稿里指向它的 `{文件名}` 换成真实引用 `owner/repo#N`。编号取创建响应的 URL，不预设连续。
3. 最后创建总体验收 issue。
4. 把每个 child 挂成树根的 sub-issue，然后 `ghc lint <树根> --tree`。

label 遵守目标 repo 的分类契约，不把别的 repo 的 label 当成通用分类。

读取前用 `ghc fetch` 完整落盘。挂接、re-parent、GraphQL 示例与失败恢复统一见 `writing-issue` skill 的 `references/sub-issue-api.md`（相对本文件为 `../../writing-issue/references/sub-issue-api.md`）。每次变更后核对本地完整 payload 中的具体关系。

## 发布前核对

`ghc lint --dir` 检查模板与图结构；下面这些它判断不了，自己核对：

- 树形选对了：现场与原因真的是一个原因扩散到多处、外部变更、新能力、成组发现或追溯；child 的角色和场景各只有一个。
- 切分按 SKILL.md「切分轴」：children 是实现责任单元而非功能；每项权威契约在树根有语义、唯一 owner 与落地它的 owner child；跟随 child 不本地重定义契约；没有只能 typecheck 的空基座 child。
- 全树没有编排：由谁或哪个 agent、模型实现，实现顺序、并行、分支安排都不在 issue 里。
- 每个 child 的目标能追溯到原始意图、契约或 repo 既有承诺；每条观察是写作者取到的经过；结果用性质描述，最省事的交付钻不过去；正文里没有验证方法、命令或指派给人的步骤。
- 总体验收的每条结果是一项用户功能、可证伪，没有按 child 复述的结果。
- 继承的树内新裁决以契约引用写入且 `ghc fetch` 能展开；权威文档已承载的内容以必读章节引用，没有复写。
- 全文没有未决问题、待定、unknown、「归 PR / 再说」、「清点后再开」占位或指向未来结论的 Depends：写作期缺口都经 decision-closure 取得事实或裁决。
- comment 层已交付，作者自审已做完且发现都已改进正文；issue 里没有审查记录。仅草稿任务可延后，但不宣称树完成。
