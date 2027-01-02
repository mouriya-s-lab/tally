# 无代码变更（`--no-code`）

仅用于只改给人读的文本（README、设计文档、指南、ADR）；涉及可执行代码、CI、IaC、skill/prompt/rule，或文档计数需由代码派生并由测试守护的，均走可执行场景。

- **模板**：独立用 `ghc template --no-code`；树内 child 用 `ghc template --no-code --child`（不写 `现场包：` 与 `## 原始意图`）。
- **正文**：现场原样引用当前文档正文（附 `owner/repo@<sha>`）；目标写读者能做出的正确判断或操作；范围逐行列出确切文件路径（PR diff 不可超出）；预期结果写改完后文档明确陈述的语义并在关联文档间保持一致。
- **发布**：独立 issue 经 `ghc lint --file` 退出 0 后带 `--label ghc` 创建并 `ghc lint <issue>` 确认；树内 child 随树走 `ghc lint --dir`，创建时同样带 `--label ghc`。树顶 issue 未打 `ghc` 标签时，`ghc` 跳过整棵树的所有契约检查。
