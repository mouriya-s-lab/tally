# 证明面：`gui`

- 提交全部代码后，在真实界面按真实用户路径操作到目标状态并截屏（Web 用 `ego-browser`，Tern/TUI 用 `tern`；终端原始 ANSI 字节不算画面证据）。
- 用 `ghc ev attach <issue> --result N[,M] --face gui --step after --shows "<画面具体区域与文字>" <截图或目录>` 登记（内部经 `gh-attachment` 上传）；若命令顺带产出截图目录，可用 `ghc ev run ... --face gui --step after --artifacts <目录> --shows "<看点>" --quote "<原行>" -- <命令>`。
