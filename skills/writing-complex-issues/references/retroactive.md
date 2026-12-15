# `--shape 追溯`

仅用于事后归档已落地工作（无现场包、无总体验收）：

- `ghc template --shape 追溯`，范围列出已落地项与真实 issue/PR 链接，时间线写日期、节点与来源。
- 不写未来时预期结果，不回写已落地 issue/PR 正文；经 `ghc lint --file` 通过后带 `--label ghc` 发布，按需挂 sub-issue 再 `ghc lint <树根> --tree`。
