# 外部证明面：`gui`

适用于 Web、Tern、TUI 等以渲染画面呈现结果的外部观察面。

## 采证步骤

1. **先提交全部代码改动**，确保工作区干净后再启动界面采证（避免边改代码边截图导致整轮作废）。
2. 在真实界面按真实用户路径操作到目标状态并截图：
   - Web 应用：按 `ego-browser` skill 操作真实浏览器完成登录、交互、提交与状态核对后截屏；
   - Tern / TUI：按 `tern` skill 在真实 Tern 窗格或无头服务中渲染截图。**终端原始 ANSI 字节读不出画面，不能代替截图**。
3. 登记截图证据（`ghc` 内部经 `gh-attachment` 上传为 GitHub 附件）：

```bash
ghc ev attach <issue> --result N[,M] --face gui --step after --shows "<指向画面具体区域与文字的看点>" <截图路径或目录>
```

- 若同时运行命令输出了截图目录，可用 `ghc ev run ... --face gui --step after --artifacts <目录> --shows "<看点>" --quote "<输出原文>" -- <命令>`。
- `--shows` 必须指向画面上的具体区域与文字（例如「右上角状态徽章显示已同步，底部列表不再包含旧条目」），不带 `--quote` 的 `ev attach` 靠看点与画面让 reviewer 直接核验。
