# 场景细则：`--scene 界面`

适用于 TUI、Tern、Web 上怎么画：组件、布局、交互状态、文案位置与视觉表现。

## 观察取法

- 必须在真实运行会话里取得：Web 用 `ego-browser` skill，Tern/TUI 用 `tern` skill。
- **每条观察必须贴图**（`ghc lint` 硬检查）：经 `gh-attachment` skill 上传截图后用 `![<画面说明>](<URL>)` 贴在 `- 看到：` 下。
- 入口写清页面路由/面板状态、视口或终端尺寸、基准提交 `owner/repo@<sha>`；「看到」写画面上实际呈现的区域与文字，「本该」写期望的布局或交互结果。

## 现场包交什么

- 截图原件（png/webp 等）。
- `tern ctl tree` 或 DOM/布局快照导出。
- 复现该画面状态所用的输入或 fixture 文件。

## 影响范围与测试形态

- 影响范围包含 `gui`；独立 issue 测试形态写 `e2e`，树内 child 写 `集成`（`gui` 不允许 `最薄入口`）。
