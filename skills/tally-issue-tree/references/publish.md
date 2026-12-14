# 发布与树根决策 comment

前提：草稿目录已过 `ghc lint --dir <目录> --repo <owner/repo>`（退出码 0）且草稿期单轮阻塞自审 0 blocking。

## 发布顺序

1. **创建树根**：`gh issue create --repo <owner/repo> --title "<中文标题>" --body-file root.md`，取得树根编号。树根范围按责任单元列，不含 child 编号，发布后不回填。
2. **发布树根决策 comment**（树内有新裁决条款时）：
   - 发一条 append-only comment，记录裁决、依据、被否方案及理由、影响的正文段落；
   - 被 child 继承的条款在首行开头按 `§1`、`§2`… 编号；
   - 把各 child 草稿里的 `决策 <comment-id>` 替换为该 comment 的真实数字 ID。
3. **按上游到下游顺序创建 children**：先无上游的（通常是 `owner`、`迁移`、`发现`），再创建下游 `跟随` child；每创建一个，把其余草稿指向它的 `{名字}` 替换为真实 `owner/repo#N`（编号取自创建输出，不预设连续）。
4. **创建总体验收 issue**：把全部 `{名字}` 替换为真实编号后发布。
5. **挂接 sub-issue**：按 `../../tally-issue-amend/references/sub-issue-api.md` 用 GraphQL `addSubIssue` 把全部 child（含总体验收）挂到树根下。
6. **整树校验**：运行 `ghc lint <树根> --tree` 确认退出码 0。

label 只用目标 repo 已定义的分类，不把别的 repo 的 label 当通用分类。校验通过即本阶段完成，回报操作员树结构与链接。
