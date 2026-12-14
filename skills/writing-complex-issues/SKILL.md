---
name: writing-complex-issues
description: 复杂立项与 Issue 树场景路由：先区分多独立专题规划（防跨树耦合与单会话失控）、单棵可执行 Issue 树（--shape 4 种树形）与追溯/修订，再路由到对应下层 skill。单个 issue 转 writing-issue。
---

# writing-complex-issues：复杂立项与 Issue 树路由

本 skill 只负责**复杂立项的场景分流与防失控红线**。下一层 skill 按同级相对路径 `../<name>/SKILL.md` 只读命中的那 1 份。

## 第 0 步：先判场景（严禁把多个独立大任务塞进同一棵树）

| 任务特征 | 进入 skill | 对应模板 / 动作 |
|---|---|---|
| 只有一个独立可合入的改动（或改一处让所有调用方同时坏掉、拆不开） | `../writing-issue/SKILL.md` | 单 issue |
| 一次提出**多个独立大型任务 / 多专题跨仓规划** | `../tally-issue-portfolio/SKILL.md` | 先出轻量总纲拆独立专题，一树一独立干净会话 |
| 围绕**单个专题**拆出 2+ 个可独立合入的 child（`根因扩散` / `外部变更` / `新能力` / `发现成组`） | `../tally-issue-tree/SKILL.md` | `ghc template --shape <树形>` + `--role` + `--integration` |
| 组织已落地工作的 `追溯` 树、修订活跃树、发设计修正 comment 或 re-parent | `../tally-issue-amend/SKILL.md` | `ghc template --shape 追溯` / comment 层 |

## 跨场景防失控红线

- **独立任务不耦合**：`Depends on` 只表达已交付行为的后置条件；共享测试环境/试验床排期、跨任务同文件修改严禁写入 `Depends on`。
- **确定性核对不派 LLM**：草稿静态校验交 `ghc lint --dir` 与一次性脚本（SHA/路径存在性、占位符与本地路径零泄漏、引用完整性），严禁派 LLM 子代理逐条敲 `git show`/`rg` 查锚点。
- **发布前有界收敛**：草稿期最多 1 轮阻塞级自审（首查原始意图与独立性，0 blocking 即发布）；**严禁设定「连续一轮无新发现才结束」**，发布且 `ghc lint --tree` 通过即收尾。
- **按需查工具**：`ghc` 参数与退出码见 `../gh-contract/SKILL.md`。
