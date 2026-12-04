# 发布

1. 创建树根取得编号。树根不含 child 编号，children 发布后不必回填。树内新裁决的条款在树根发一条决策 comment，按 §N 编号（[comment-layers.md](comment-layers.md)），把草稿里的 `决策 <comment-id>` 换成它的 id。
2. 按依赖创建 children：先没有上游的（通常是 owner），再有依赖的；每创建一个，把草稿里指向它的 `{名字}` 换成 `owner/repo#N`。编号取创建响应的 URL，不预设连续。
3. 最后创建总体验收。
4. 每个 child 挂成树根的 sub-issue（API 与失败恢复见 `../../writing-issue/references/sub-issue-api.md`），然后 `ghc lint <树根> --tree`。

label 遵守目标 repo 的分类契约，不把别的 repo 的 label 当通用分类。
