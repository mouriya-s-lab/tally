# 活跃 issue 修订、comment 层与 sub-issue 操作

## 修订与 comment 层

- **活跃正文**：事实错误、过期引用与作废前提直接替换正文，不留删除线或新旧对照；改后跑 `ghc lint`。改写某条预期结果仅令该条证据过期。
- **bug 修复使正文不再成立**：bug issue 合入关闭后，只改受影响的句子，用 `ghc amend <issue> --because <bug issue> --body-file <新正文>` 写回；它替换正文并回复 diff，其余由负责该 issue 的会话或 conductor 主席位处理。由负责该 bug issue 的一方修改；与它冲突的中转根等修改结束才继续，交互会话改完后运行 `ghc queue leave <bug issue>`（没有要改的也运行），conductor 自动处理。
- **不可变记录**：已落地 issue/PR 正文、已发 comment 与 review thread 不回写；移出已被引用的编号时保留原号并写去向。
- **决策 comment**（append-only）：记录裁决、依据、被否方案及理由、影响正文段落；被 child 继承的条款首行标 `§N`，child 在 `必须先读` 引用 `owner/repo#<树根> 决策 <comment-id> §N`。
- **设计修正 comment**（append-only）：写「收回 X，改为 Y」、依据与受影响正文，新条款接续编号 `§N`，同步替换树根与受影响活跃 child 正文和契约引用。

## sub-issue 挂接与 re-parent

**事务边界红线（区分「建树期多仓拓扑」与「运行时发现其他仓新 bug」）**：`sub-issue` 随同一中转根一起排队、验收和落盘，不是「由谁发现」的溯源标签。
- **建树期多仓拓扑保持不变**：按 `../../writing-complex-issues/SKILL.md` 建树时规划的多仓 child（`owner`/`跟随`/`迁移`/`总体验收` 与 `发现成组`）照常挂接，锁定该树的计划仓库集合。
- **运行时发现其他仓新 bug 严禁挂 sub-issue**：交付或中转验收/修 CI 期间发现**其他仓库**（单 issue 根的非本仓，或计划树的计划仓库集合之外的仓库）的新 bug 时，**严禁调用 `addSubIssue` 跨仓挂为当前 issue/树的 sub-issue**（跨仓挂单会扩张中转根的仓库集合）。须先查目标仓是否已有 open issue；已有则直接等待上游；确无 open issue 且属可交付仓库时，按 `../SKILL.md` 在目标仓用 bug 模板创建 **`parent = null` 的独立顶层 bug issue**（在 `原始意图`/`现场` 散文注明发现源），当前任务通过 `Depends on` / `tally-conductor queue add --after`（或在 conductor 席位经 `tally_file_upstream_issue` 创建并入池 + `tally_wait_upstream` 登记等待，排队由 conductor 让出）等待其合入默认分支后继续。
- **同仓（或计划树中转阶段的树内已计划仓）** 的运行时新发现 bug 仍以 `角色：发现` child 挂入当前根，合入同一中转分支；每个受管 issue 的托管仓必须与其 `## 上下文` 的 `**Repo**` 一致。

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
