# 活跃 issue 修订、comment 层与 sub-issue 操作

## 修订与 comment 层

- **活跃正文**：事实错误、过期引用与作废前提直接替换正文，不留删除线或新旧对照；改后跑 `ghc lint`。改写某条预期结果仅令该条证据过期。
- **不可变记录**：已落地 issue/PR 正文、已发 comment 与 review thread 不回写；移出已被引用的编号时保留原号并写去向。
- **决策 comment**（append-only）：记录裁决、依据、被否方案及理由、影响正文段落；被 child 继承的条款首行标 `§N`，child 在 `必须先读` 引用 `owner/repo#<树根> 决策 <comment-id> §N`。
- **设计修正 comment**（append-only）：写「收回 X，改为 Y」、依据与受影响正文，新条款接续编号 `§N`，同步替换树根与受影响活跃 child 正文和契约引用。

## sub-issue 挂接与 re-parent

一个 issue 只有一个 parent（按问题性质定，另一条线用散文引用）。操作前先 `ghc fetch` 抓取 parent、child 及旧 parent，从本地 payload 取真实 GraphQL node ID（`PARENT_ID`、`CHILD_ID`、`OLD_PARENT_ID`），不凭编号合成 ID。

```bash
# 连接（字符串 ID 用 -f，整数变量用 -F）
gh api graphql -f query='mutation($p:ID!,$c:ID!){addSubIssue(input:{issueId:$p,subIssueId:$c}){subIssue{number title}issue{number title}}}' -f p="$PARENT_ID" -f c="$CHILD_ID"

# re-parent：先移除旧边再执行 addSubIssue
gh api graphql -f query='mutation($p:ID!,$c:ID!){removeSubIssue(input:{issueId:$p,subIssueId:$c}){subIssue{number}}}' -f p="$OLD_PARENT_ID" -f c="$CHILD_ID"
```

变更后重新 `ghc fetch` 核对具体 parent/child 身份与全部边（不单看 `totalCount`）。

| 失败响应 | 处置 |
|---|---|
| `Could not resolve to Issue node with the global id of 'PR_...'` | 误把 PR 当 issue；改用 issue 作中间层或提为 siblings |
| `Sub issue may only have one parent` | 确认归属后 re-parent；否则另一条线仅散文引用 |
| `Issue may not contain duplicate sub-issues` | 已有该边，确认身份后视为幂等 no-op |
| HTTP 504 | 完整读回确认是否生效，未生效再重试 |
