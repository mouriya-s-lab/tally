# tally

`tally` 是一个可信的 GitHub issue–PR 工作流程，把从需求立项到代码落盘默认分支的完整链路做成可核验、可恢复、有界收敛的工程闭环：

1. **立项（Issue / Issue 树）**：在真实会话中调查现状、保留现场包与原始意图，按场景与责任单元拆分成可独立交付的 issue 或 issue 树，在写作期收口关键契约决策，保持独立任务解耦并有界收敛。
2. **交付与证明（Delivery & PR）**：以 GitHub 与 git 的实际状态为准按依赖推进，按证明分层交验——可测试面由随 PR 提交并经 `test` 检查的行为测试证明，外部观察面与总体验收由 `ghc ev` 记录证明；树内 child 先合入缓冲分支，经总体验收后由 tree PR 统一落盘。
3. **独立审查与落盘（Review & Land）**：实现与审查上下文隔离，只读审查按补丁给出绑定补丁的结论，满足合并前提后只经 `ghc land` 以 squash 合并并读回关闭。

本仓库统一维护这套工作流的三个部分：

- **路由与场景 Skill（`skills/`）**：5 个顶层薄路由 skill（`writing-issue`、`writing-complex-issues`、`delivering-issues`、`writing-pr`、`review-pr`）按任务规模、模板路由与证明分层把会话精确导向对应的下层隐藏场景 skill（`tally-*`，标 `disable-model-invocation: true`）及其 1:1 模板细则（5 种 `--scene`、4 种 `--shape`、4 类外部证明面），避免无关场景规则污染上下文；另配 `gh-contract` 与 `gh-attachment` 两个工具 skill。
- **确定性核验 CLI（`ghc`）**：把模板解析、结构与依赖检查、现场包与漂移对比、证据采集与校验、review 结论补丁绑定、合并前提与 `ghc land` 落盘等所有有确定答案的环节收进程序化检查，不靠人工或模型重复核对。
- **专属状态机处理器（[`dispatch/`](dispatch/README.md)）**：面向 `tally` 工作流定制的 omp profile `tally` 与状态机派工引擎，把 issue 树编成持久工单，按状态轮换隔离 seat 驱动收敛，每次效果都回读 GitHub 确认后推进。

### 顶层入口与工具 Skill

| Skill | 职责与路由下层 |
|---|---|
| [`writing-issue`](skills/writing-issue/SKILL.md) | 单 issue 立项路由 → `tally-issue-single`（5 种 `--scene` 细则）、`tally-issue-nocode`、`tally-issue-amend` |
| [`writing-complex-issues`](skills/writing-complex-issues/SKILL.md) | 复杂立项与 Issue 树路由 → `tally-issue-portfolio`（多专题解耦）、`tally-issue-tree`（4 种 `--shape` 细则 + 草稿期单轮阻塞自审）、`tally-issue-amend` |
| [`delivering-issues`](skills/delivering-issues/SKILL.md) | 交付路由 → `tally-deliver-triage`（核查与无代码关闭）、`tally-deliver-single`、`tally-deliver-tree`（缓冲分支/总体验收/Tree PR）、`tally-contract-gap` |
| [`writing-pr`](skills/writing-pr/SKILL.md) | PR 与证明分层路由 → `tally-pr-testable`（纯可测试面免 `ghc ev`）、`tally-pr-evidence`（`gui`/`iac`/`agent-config`/回退细则）、`tally-pr-nocode` |
| [`review-pr`](skills/review-pr/SKILL.md) | 独立只读审查与落盘路由 → `tally-review-code`、`tally-review-nocode`、`tally-review-delta`（增量复核与止损、`ghc land`、关闭资格） |
| [`gh-contract`](skills/gh-contract/SKILL.md) | 隐藏工具 skill：`ghc` CLI 抓取、模板、lint、证据、review 结论首行、合并前提与落盘 |
| [`gh-attachment`](skills/gh-attachment/SKILL.md) | 上传图片与视频为 GitHub 附件，`ghc ev` 经它上传证据截图 |

## 安装

需要 `bun`、`git` 与已登录的 `gh`。

```bash
npx skills add mouriya-s-lab/tally --skill '*' --global --agent codex claude-code antigravity antigravity-cli --yes
ln -sfn ~/.agents/skills/gh-contract/bin/ghc ~/.local/bin/ghc
```

Codex、Claude Code 与 omp 读 `~/.agents/skills/` 的安装副本，Antigravity 与 Antigravity CLI 读 `~/.gemini/config/skills/` 的副本（`tally-*` 与 `gh-contract` 均标 `disable-model-invocation: true`，不占用全局可见 skill 列表，由 5 个顶层路由按相对路径按需加载）。`~/.local/bin` 需在 `PATH` 上。`ghc` 软链指向安装副本，之后更新 skill（含同步新增的下层场景 skill）不必重建软链：

```bash
npx skills update --source mouriya-s-lab/tally --discover --global --yes
```

### `tally` profile 与 dispatch

装好上面的 skill 后，在本仓库的检出目录运行一次（另需 `omp` 与 Tern，启动器只支持 macOS）：

```bash
cd dispatch && bun install && bun src/launcher/cli.ts install
```

它创建 omp profile `tally`（`~/.omp/profiles/tally`）：以 `omp plugin link` 接入这个检出的 `dispatch/`，安装提供 `--afk-solver` 的 omp-ask-ng，把 `skills.includeSkills` 设为 `skills/` 下的全部 skill（含顶层路由与下层隐藏场景 skill）；然后安装启动器 LaunchAgent（`127.0.0.1:47591`）。issue 里的启动链接经启动器在 Tern 新标签页运行 `omp --profile tally --dispatch <owner>/<repo>#<number>`。`tally` profile 有自己的凭据与模型配置，第一次点启动链接前先运行一次 `omp --profile tally`，走完 omp 的首次设置（登录模型提供方、选模型）；没走完时，协调者标签页会先停在这个设置上。工作流、seat 与设置见 [dispatch/README.md](dispatch/README.md)。

## 开发

```bash
bun test
cd dispatch && bun run check && bun run test
```

根目录的 `bunfig.toml` 把根目录的 `bun test` 限定在 `skills/`；`dispatch/` 是独立的 bun 包，有自己的 `bun.lock`。`.github/workflows/test.yml` 在 PR（`main` 与 `tree/**`）、合并队列和推送 `main` 时依次运行这两组命令，检查名为 `test`。
