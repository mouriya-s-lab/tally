# 回退仓库与树总体验收采证

## 1. 无 `test` CI 检查的仓库（回退路径）

当目标仓库尚未接入名为 `test` 的 CI 检查时，**全部结果（含 `cli`、`service`、`library`、`data`）均经 `ghc ev run` 采集**，不可既无 `test` 检查又无证据包：

- 按 `ghc ev plan <issue>` 逐条采集（单步骤面可省略 `--step`）；
- 构建、lint 与本地测试在送审 HEAD 上自查一次即可，其输出不写入 PR 正文、comment 或证据包。

## 2. 树的总体验收 issue（树里唯一的 e2e）

- 只在**全部实现 child 已合入缓冲分支**、且无未合入设计修正之后采集；**不复用任何 child 的测试或证据**。
- 在各涉及 repo 缓冲分支的当前提交上执行采集（跨仓时可传多个 `--checkout <path>`）：

```bash
ghc ev run <总体验收 issue> --result N [--face <面>] [--step <步>] \
  --checkout <repo1 检出> [--checkout <repo2 检出>] \
  --shows "<用户从真实入口观察到的组合系统读数>" --quote "<原行>" -- <命令>
```

- 含 `gui` 画面结果时同样走 [face-gui.md](face-gui.md) 的 `ghc ev attach`。
- 全部功能结果采齐后运行 `ghc ev check <总体验收 issue>`（退出码 0）→ `ghc ev publish <总体验收 issue>`，再回 `../../tally-deliver-tree/SKILL.md` 开 Tree PR。
