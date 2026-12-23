# 证明面：`gui`

- 运行中转分支当前 HEAD 的干净检出，在真实界面按真实用户路径操作到目标状态并截屏（Web 用 `ego-browser`，Tern/TUI 用 `tern`；终端原始 ANSI 字节不算画面证据）。
- 用 `ghc ev attach <中转根 issue | 总体验收 issue> --result N[,M] --face gui --step after --shows "<画面具体区域与文字>" --operated "<真实操作自证>" <截图或目录>` 登记（内部经 `gh-attachment` 上传）；若采证者操作界面的命令顺带产出截图目录，可用 `ghc ev run ... --face gui --step after --artifacts <目录> --shows "<看点>" --operated "<真实操作自证>" --quote "<原行>" -- <命令>`。
