# tally

`tally` 是一个可信的 GitHub issue–PR 工作流程，把从需求立项到代码落盘默认分支的完整链路做成可核验、可恢复、有界收敛的工程闭环：

1. **立项（Issue / Issue 树）**：在真实会话中调查现状、保留现场包与原始意图，按场景与责任单元拆分成可独立交付的 issue 或 issue 树，在写作期收口关键契约决策，保持独立任务解耦并有界收敛。
2. **交付与证明（Delivery & PR）**：以 GitHub 与 git 的实际状态为准按依赖推进，按证明分层交验——可测试面由随 PR 提交并经 `test` 检查的行为测试证明，外部观察面与总体验收由 `ghc ev` 记录证明；树内 child 先合入缓冲分支，经总体验收后由 tree PR 统一落盘。
3. **独立审查与落盘（Review & Land）**：实现与审查上下文隔离，只读审查按补丁给出绑定补丁的结论，满足合并前提后只经 `ghc land` 以 squash 合并并读回关闭。

本仓库统一维护这套工作流的三个部分：

- **流程与工具 Skill（`skills/`）**：五个流程 skill 定义 issue、issue 树、交付、PR 证明与审查的工程判断与边界；`gh-contract` 与 `gh-attachment` 提供配套工具入口。
- **确定性核验 CLI（`ghc`）**：把模板解析、结构与依赖检查、现场包与漂移对比、证据采集与校验、review 结论补丁绑定、合并前提与 `ghc land` 落盘等所有有确定答案的环节收进程序化检查，不靠人工或模型重复核对。
- **专属状态机处理器（[`dispatch/`](dispatch/README.md)）**：面向 `tally` 工作流定制的 omp profile `tally` 与状态机派工引擎，把 issue 树编成持久工单，按状态轮换隔离 seat 驱动收敛，每次效果都回读 GitHub 确认后推进。

| Skill | 职责 |
|---|---|
| [`writing-issue`](skills/writing-issue/SKILL.md) | 起草或修订单个 issue：场景模板、现场包、原始意图、带类型的预期结果 |
| [`writing-complex-issues`](skills/writing-complex-issues/SKILL.md) | 把相关任务或多个发现组织成 issue 树，写作期收口决策 |
| [`delivering-issues`](skills/delivering-issues/SKILL.md) | 实现单个、多个 issue 或一棵 issue 树 |
| [`writing-pr`](skills/writing-pr/SKILL.md) | PR 正文、closing link、按证明分层交证据 |
| [`review-pr`](skills/review-pr/SKILL.md) | 每个 PR 一次只读审查，结论绑定补丁，裁决 issue 关闭资格 |
| [`gh-contract`](skills/gh-contract/SKILL.md) | `ghc` CLI：抓取、模板、lint、证据、review 结论首行、合并前提与落盘 |
| [`gh-attachment`](skills/gh-attachment/SKILL.md) | 上传图片与视频为 GitHub 附件，`ghc ev` 经它上传证据截图 |

## 安装

需要 `bun`、`git` 与已登录的 `gh`。

```bash
npx skills add mouriya-s-lab/tally --skill writing-issue writing-complex-issues delivering-issues writing-pr review-pr gh-contract gh-attachment --global --agent codex claude-code antigravity antigravity-cli --yes
ln -sfn ~/.agents/skills/gh-contract/bin/ghc ~/.local/bin/ghc
```

Codex、Claude Code 与 omp 读 `~/.agents/skills/` 的安装副本，Antigravity 与 Antigravity CLI 读 `~/.gemini/config/skills/` 的副本。`~/.local/bin` 需在 `PATH` 上。`ghc` 软链指向安装副本，之后更新 skill 不必重建软链：

```bash
npx skills update writing-issue writing-complex-issues delivering-issues writing-pr review-pr gh-contract gh-attachment --global --yes
```

### `tally` profile 与 dispatch

装好上面的 skill 后，在本仓库的检出目录运行一次（另需 `omp` 与 Tern，启动器只支持 macOS）：

```bash
cd dispatch && bun install && bun src/launcher/cli.ts install
```

它创建 omp profile `tally`（`~/.omp/profiles/tally`）：以 `omp plugin link` 接入这个检出的 `dispatch/`，安装提供 `--afk-solver` 的 omp-ask-ng，把 skill 限定为 `skills/` 下的七个；然后安装启动器 LaunchAgent（`127.0.0.1:47591`）。issue 里的启动链接经启动器在 Tern 新标签页运行 `omp --profile tally --dispatch <owner>/<repo>#<number>`。`tally` profile 有自己的凭据与模型配置，第一次点启动链接前先运行一次 `omp --profile tally`，走完 omp 的首次设置（登录模型提供方、选模型）；没走完时，协调者标签页会先停在这个设置上。工作流、seat 与设置见 [dispatch/README.md](dispatch/README.md)。

## 开发

```bash
bun test
cd dispatch && bun run check && bun run test
```

根目录的 `bunfig.toml` 把根目录的 `bun test` 限定在 `skills/`；`dispatch/` 是独立的 bun 包，有自己的 `bun.lock`。`.github/workflows/test.yml` 在 PR（`main` 与 `tree/**`）、合并队列和推送 `main` 时依次运行这两组命令，检查名为 `test`。
