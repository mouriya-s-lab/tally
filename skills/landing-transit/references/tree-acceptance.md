# 树总体验收采证

在各涉及 repo 中转分支当前 HEAD 的检出上运行 `ghc ev run <总体验收 issue> --result N [--face <面>] [--step <步>] --checkout <repo 检出>... --shows "<组合系统真实读数>" --operated "<真实操作自证>" --quote "<原行>" -- <命令>`（含 `gui` 同 [face-gui.md](face-gui.md)）；`ghc ev check <总体验收 issue>` 退出 0 后 `ghc ev publish <总体验收 issue>`。
