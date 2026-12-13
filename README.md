# trusted-iteration

可信的迭代：GitHub 上从 issue 到落盘的一整套契约。五个流程 skill 规定 issue、issue 树、PR、证据与审查怎样写、怎样判定；`ghc` 把 issue/PR 正文按模板解析成类型化内容，检查其中有确定答案的部分，并负责证据采集、review 结论绑定补丁与 `ghc land` 落盘；`gh-attachment` 把截图和录屏上传成 GitHub 附件。

[`dispatch/`](dispatch/README.md) 是为这套契约定制的 omp profile 与状态机派工。omp profile `ti` 只带 dispatch、omp-ask-ng 和下表七个 skill；dispatch 在其中把一棵 issue 树编成持久工单，按工作流状态机给每张工单的每个状态分配一次性的 seat 会话，每个效果都回读 GitHub 确认后才推进。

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
npx skills add mouriya-s-lab/trusted-iteration --skill writing-issue writing-complex-issues delivering-issues writing-pr review-pr gh-contract gh-attachment --global --agent codex claude-code antigravity antigravity-cli --yes
ln -sfn ~/.agents/skills/gh-contract/bin/ghc ~/.local/bin/ghc
```

Codex、Claude Code 与 omp 读 `~/.agents/skills/` 的安装副本，Antigravity 与 Antigravity CLI 读 `~/.gemini/config/skills/` 的副本。`~/.local/bin` 需在 `PATH` 上。`ghc` 软链指向安装副本，之后更新 skill 不必重建软链：

```bash
npx skills update writing-issue writing-complex-issues delivering-issues writing-pr review-pr gh-contract gh-attachment --global --yes
```

### `ti` profile 与 dispatch

装好上面的 skill 后，在本仓库的检出目录运行一次（另需 `omp` 与 Tern，启动器只支持 macOS）：

```bash
cd dispatch && bun install && bun src/launcher/cli.ts install
```

它创建 omp profile `ti`（`~/.omp/profiles/ti`）：以 `omp plugin link` 接入这个检出的 `dispatch/`，安装提供 `--afk-solver` 的 omp-ask-ng，把 skill 限定为 `skills/` 下的七个；然后安装启动器 LaunchAgent（`127.0.0.1:47591`）。issue 里的启动链接经启动器在 Tern 新标签页运行 `omp --profile ti --dispatch <owner>/<repo>#<number>`。`ti` profile 有自己的凭据与模型配置，第一次点启动链接前先运行一次 `omp --profile ti`，走完 omp 的首次设置（登录模型提供方、选模型）；没走完时，协调者标签页会先停在这个设置上。工作流、seat 与设置见 [dispatch/README.md](dispatch/README.md)。

## 开发

```bash
bun test
cd dispatch && bun run check && bun run test
```

根目录的 `bunfig.toml` 把根目录的 `bun test` 限定在 `skills/`；`dispatch/` 是独立的 bun 包，有自己的 `bun.lock`。`.github/workflows/test.yml` 在 PR（`main` 与 `tree/**`）、合并队列和推送 `main` 时依次运行这两组命令，检查名为 `test`。
