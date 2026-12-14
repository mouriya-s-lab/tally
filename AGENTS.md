# AGENTS.md

`tally` 是一个可信的 GitHub issue–PR 工作流程，把从立项、实现、证明、独立审查到落盘默认分支的完整交付链路做成可核验、可恢复、有界收敛的工程闭环。本仓库维护这套工作流的三个部分：

1. **路由与场景 Skill（`skills/`）**：5 个顶层薄路由（`writing-issue`、`writing-complex-issues`、`delivering-issues`、`writing-pr`、`review-pr`）、15 个按场景拆分的下层隐藏 skill（`tally-*`，标 `disable-model-invocation: true`）及其 1:1 模板细则，以及 `gh-contract`、`gh-attachment` 两个工具 skill。
2. **确定性核验 CLI（`ghc`）**：位于 `skills/gh-contract/`，负责模板、结构检查、现场包、证据、补丁绑定与落盘读回。
3. **专属状态机处理器（`dispatch/`）**：面向 `tally` 工作流的 omp profile `tally` 与状态机派工引擎（详见 [dispatch/README.md](dispatch/README.md)）。

安装方式与各 skill 职责见 [README.md](README.md)。

## 工作流与 Skill 设计原则

修改或扩展本仓库的 skill 与 `ghc` 时必须遵守以下原则：

- **减负与路由**：agent 会把 skill 中的可选项当成必选项。用清晰的场景路由与模板收窄决策空间，删除冗余和跨 skill 重复陈述。
- **确定性核验归 `ghc`，工程判断归 skill**：凡能由程序确定性检查的事项（模板段落、引用、静态锚点、漂移、证据有效性、补丁绑定、合并前提与落盘读回）收进 `ghc` 或确定性脚本，不在 skill 里重写规则，也不引导 agent 派 LLM 逐条执行静态核对。
- **每个环节必须有界收敛**：立项、决策收口、自审、交付重试与审查复核都必须给出明确的停止条件、严重度门槛与止损边界。禁止设定“连续一轮无新发现才结束”这类不可收敛的终止条件，禁止用多轮全量自审无限返工或撑爆会话上下文。
- **保持独立任务解耦**：issue 间的 `Depends on` 只表达真实的行为后置依赖；共享环境排期、文件重叠串行等执行期调度不得写入 issue 依赖图，避免把多个独立任务耦合成串行长链。
- **席位隔离与回读确认**：issue、PR、证据、review 结论与合入状态一律以 GitHub 和 git 的读回结果为准；实现与审查上下文隔离；证据与结论跟随实质变更判定有效性，避免无害变动触发重复采证与重复审查。
- **面向真实执行面**：工作流同时服务于交互式会话、多子代理协作与 `dispatch/` 状态机执行，不隐含单一调用方假设。

## 改动后部署到本机

改动进入 `main` 后，由 agent 在同一任务内部署，不留给用户执行：

1. 运行 README「安装」一节的 `npx skills update --source mouriya-s-lab/tally --discover --global --yes`（或新增 skill 时运行 `npx skills add mouriya-s-lab/tally --skill '*' --global --agent codex claude-code antigravity antigravity-cli --yes`）。`~/.agents/skills/<name>` 与 `~/.gemini/config/skills/<name>` 是安装副本，不在里面改文件。
2. 核对：两处副本都含最新全部 skill；`~/.local/bin/ghc` 指向 `~/.agents/skills/gh-contract/bin/ghc`，`ghc help` 与子命令 `--help` 都能运行。
3. dispatch：`tally` profile 链接的是本机检出的 `dispatch/`（`omp --profile tally plugin list` 中 `omp-dispatch` 的路径），该检出回到 `main` 即部署了新代码，此后启动的协调会话与 seat 使用它。改了 `dispatch/src/launcher/`（启动器与 `tally-profile.ts`）或**增删了 `skills/` 下的 skill 目录**时，在该检出的 `dispatch/` 下运行 `bun src/launcher/cli.ts install`，重建 profile（更新 `skills.includeSkills`）并重启启动器。

## 跨仓库引用

`Mouriya-Emma/skills` 的全局 rule 与其中的其他 skill 按名字引用本仓库的 skill 和 `ghc` 子命令。改名、删除 skill 或改变 `ghc` 子命令时，同一任务内修改那边的引用。

## 本地自测

提交前在根目录运行 `bun test`，改了 `dispatch/` 时再在 `dispatch/` 下运行 `bun run check` 与 `bun run test`；CI 的 `test` 检查运行同样的命令。
