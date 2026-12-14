# sub-issue API

## 前置：完整上下文与真实 ID

先用 `ghc fetch`（`../../gh-contract/SKILL.md`）完整抓取 parent、child 及已有 parent 的对象和附件到本地，核对 repo、issue 身份与当前边。从本地 payload 取得真实 GraphQL node ID，分别设置 `PARENT_ID`、`CHILD_ID`（re-parent 另设 `OLD_PARENT_ID`）。不要只查 `issue { id }`，不要凭编号合成 ID；ID 不可用时先报告缺口。

仅对已授权的目标图操作。parent 与 child 都必须是 Issue；同 org 跨 repo 可连接，closed parent 与 closed child 也可连接，不需要改 body。

## 连接

```bash
gh api graphql -f query='
  mutation($p:ID!,$c:ID!){addSubIssue(input:{issueId:$p,subIssueId:$c}){
    subIssue{number title}issue{number title}}}' \
  -f p="$PARENT_ID" -f c="$CHILD_ID"
```

`-f` 用于字符串 ID；需要整数 GraphQL 变量时用 `-F`，否则报 `Variable $num of type Int! was provided invalid value`。

mutation 响应不代替验证。图变化后重新 `ghc fetch` 受影响对象，确认具体 parent/child 身份及所有边，不单靠 `subIssues.totalCount` 判断。

## re-parent

先确认正确归属并记录迁移理由，再从旧 parent 移除并连接新 parent：

```bash
gh api graphql -f query='
  mutation($p:ID!,$c:ID!){removeSubIssue(input:{issueId:$p,subIssueId:$c}){
    subIssue{number}}}' -f p="$OLD_PARENT_ID" -f c="$CHILD_ID"
```

随后用新 `PARENT_ID` 执行 `addSubIssue` 并完整读回复核。若第二步失败，child 可能已无 parent；先核对状态，再完成目标连接或恢复旧边。不复制 child，不改写已落地 body。

## 失败恢复

| 响应 | 处置 |
|---|---|
| `Could not resolve to Issue node with the global id of 'PR_...'` | 误把 PR 当 issue，修正树：用 issue 作中间层或把 children 提为 siblings |
| `Sub issue may only have one parent` | 明确归属后 re-parent；若保留现有 parent，另一条线仅散文引用 |
| `Issue may not contain duplicate sub-issues` | 已有该边；确认身份后视为幂等 no-op |
| HTTP 504 | 结果未知，完整读回确认边；未生效再重试同一调用，避免盲目重复迁移 |
