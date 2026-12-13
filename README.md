# trusted-iteration

可信的迭代：GitHub 上从 issue 到落盘的一整套契约。五个流程 skill 规定 issue、issue 树、PR、证据与审查怎样写、怎样判定；`ghc` 把 issue/PR 正文按模板解析成类型化内容，检查其中有确定答案的部分，并负责证据采集、review 结论绑定补丁与 `ghc land` 落盘；`gh-attachment` 把截图和录屏上传成 GitHub 附件。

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

## 开发

```bash
bun test
```

`.github/workflows/test.yml` 在 PR（`main` 与 `tree/**`）、合并队列和推送 `main` 时运行同一个 `bun test`，检查名为 `test`。
