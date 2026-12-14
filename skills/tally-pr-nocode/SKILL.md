---
name: tally-pr-nocode
description: 无代码变更 PR（交付 --no-code issue）：使用要点模板逐条标注（结果 N），diff 严禁超出 issue 范围文件清单，经 ghc lint 与 ghc ev publish 发布检查结果。
disable-model-invocation: true
---

# tally-pr-nocode：无代码变更 PR

适用于交付 `类型：无代码变更` issue 的 PR。**不采 `ghc ev run/attach` 运行证据**，diff 严禁超出 issue `## 范围` 列出的确切文件清单（需要多改先改 issue 范围清单）。

## 1. 无代码变更 PR 模板

每段用无序列表，一个 bullet 概括一个要点：写**思路与语义变化**（新增了哪条规则、收窄了哪个边界、删了什么及原因），**不按文件或行复述 diff，不贴改前改后原文**。兑现某条预期结果的要点末尾标 `（结果 N）`，每条结果都要有对应标注。

```markdown
Closes <owner>/<repo>#<N>

## 摘要

<1–3 句：这次文档更新解决 issue 的什么问题。>

## 做了什么

- <哪份文档的哪部分语义变了，同步核对了哪些关联文档>（结果 1）

## 调整思路

- <原有内容的问题或矛盾、依据、取舍与被否方案>

## 增加

- <新增的规则、概念、流程或章节要点>

## 减少

- <删除或收窄的内容及原因；无则写「无」>
```

## 2. 发布与重试评论

```bash
git push -u origin <branch>
gh pr create --repo <owner>/<repo> --base <base> --title "<中文标题>" --body-file <body-file>
ghc lint <PR>           # 校验身份、文件范围清单、Markdown 相对链接与（结果 N）标注
ghc ev publish <PR>     # 发布无代码检查结果 comment
```

- **FAIL 后重试**：在原分支改完、同步更新 PR 正文，再发重试评论（写 `## 重试意图`，随后按 `做了什么 / 调整思路 / 增加 / 减少` 概括本次变化）。
