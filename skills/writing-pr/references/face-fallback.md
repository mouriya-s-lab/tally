# 无 `test` 仓回退与树总体验收

- **无 `test` 检查仓库**：全部结果均经 `ghc ev run` 采集（单步骤面可省 `--step`）；构建、lint 与本地测试在送审 HEAD 自查一次，不写进 PR 正文、comment 或证据包。
- **树总体验收 issue**：全部实现 child 合入缓冲分支后，在各涉及 repo 缓冲分支当前提交上运行 `ghc ev run <总体验收 issue> --result N [--face <面>] [--step <步>] --checkout <repo 检出>... --shows "<组合系统真实读数>" --quote "<原行>" -- <命令>`（含 `gui` 同 [face-gui.md](face-gui.md)），不复用 child 证据；`ghc ev check` 退出 0 后 `ghc ev publish <总体验收 issue>`，再回 `../../delivering-issues/references/tree.md` 开 Tree PR。
