# 无 `test` 仓库与树总体验收

- **无 `test` 检查的仓库**：单个 issue 的全部结果均经 `ghc ev run` 采集（单步骤面可省 `--step`）；构建、lint 与本地测试的输出不进证据包。
- **树总体验收 issue**：在各涉及 repo 中转分支当前 HEAD 的检出上运行 `ghc ev run <总体验收 issue> --result N [--face <面>] [--step <步>] --checkout <repo 检出>... --shows "<组合系统真实读数>" --operated "<真实操作自证>" --quote "<原行>" -- <命令>`（含 `gui` 同 [face-gui.md](face-gui.md)）；`ghc ev check <总体验收 issue>` 退出 0 后 `ghc ev publish <总体验收 issue>`。
