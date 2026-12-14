# AGENTS.md

本仓库是 `writing-issue`、`writing-complex-issues`、`delivering-issues`、`writing-pr`、`review-pr`、`gh-contract`、`gh-attachment` 七个 skill、`ghc` CLI 与 `dispatch/`（omp profile `tally` 与状态机派工）的源头。安装方式与 skill 职责见 [README.md](README.md)，dispatch 的行为见 [dispatch/README.md](dispatch/README.md)。

## 改动后部署到本机

改动进入 `main` 后，由 agent 在同一任务内部署，不留给用户执行：

1. 运行 README「安装」一节的 `npx skills update … --global --yes`。`~/.agents/skills/<name>` 与 `~/.gemini/config/skills/<name>` 是安装副本，不在里面改文件。
2. 核对：两处副本的内容都是新版本；`~/.local/bin/ghc` 指向 `~/.agents/skills/gh-contract/bin/ghc`，`ghc help` 能运行。
3. dispatch：`tally` profile 链接的是本机检出的 `dispatch/`（`omp --profile tally plugin list` 中 `omp-dispatch` 的路径），该检出回到 `main` 即部署了新代码，此后启动的协调会话与 seat 使用它。改了 `dispatch/src/launcher/`（启动器与 `tally-profile.ts`）时，在该检出的 `dispatch/` 下运行 `bun src/launcher/cli.ts install`，重建 profile 并重启启动器。

## 跨仓库引用

`Mouriya-Emma/skills` 的全局 rule 与其中的其他 skill 按名字引用本仓库的 skill 和 `ghc` 子命令。改名、删除 skill 或改变 `ghc` 子命令时，同一任务内修改那边的引用。

## 本地自测

提交前在根目录运行 `bun test`，改了 `dispatch/` 时再在 `dispatch/` 下运行 `bun run check` 与 `bun run test`；CI 的 `test` 检查运行同样的命令。
