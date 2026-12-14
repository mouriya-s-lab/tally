---
name: tally-issue-nocode
description: 起草无代码变更 issue（独立 --no-code 与树内 --no-code --child）：只改给人读的文档、指南、ADR 或设计文本，写确切文件清单与语义结果。
disable-model-invocation: true
---

# tally-issue-nocode：无代码变更 issue

只用于改给人读的文本（README、设计文档、指南、ADR），**不改任何可执行代码、CI、IaC、lint、skill、prompt、rule 或 agent 定义**（那些走可执行场景；文档里的计数类内容要改成由代码派生并由测试守护时，也是实现 issue 而非无代码变更）。

## 流程

1. 取模板：独立 issue 用 `ghc template --no-code`；树内 child 用 `ghc template --no-code --child`。
2. 独立无代码 issue 若需要把对照样本留给实现者，可用 `ghc scene` 留现场包（私有仓删去 `现场包：` 行）；树内 child 不写 `现场包：` 与 `## 原始意图`（继承树根）。
3. 按下节填模板：
   - **现场**：入口写读哪份文档的哪一节（附基准提交 `owner/repo@<sha>`），看到原样引用当前正文，本该写读者应读到的正确语义。
   - **目标**：读者读完文档后能做出什么正确判断或操作。
   - **范围**：逐行列出 repo 内要改或新建的**确切文件路径**（不写 glob）；交付 PR 的 diff 严禁超出此清单。
   - **预期结果**：每条写改完后文档明确陈述的一条语义，不标 `[改|新|删|保持]`，并在关联文档间保持语义一致。
   - **范围边界**：写明不改的部分及其归属。
4. 独立 issue 用 `ghc lint --file <草稿> --repo <owner/repo>` 退出码 0 后 `gh issue create` 再 `ghc lint <issue>` 即结束；树内 child 随树草稿一起走 `ghc lint --dir`。
