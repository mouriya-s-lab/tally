# tally

`tally` 是一个可信的 GitHub issue–PR 工作流程，把从需求立项到代码落盘默认分支的完整链路做成可核验、可恢复、有界收敛的工程闭环：

1. **立项（Issue / Issue 树）**：在真实会话中调查现状、保留现场包与原始意图，按场景与责任单元拆分成可独立交付的 issue 或 issue 树，在写作期收口关键契约决策，保持独立任务解耦并有界收敛。
2. **逐个交付 PR（Delivery PR）**：以 GitHub 与 git 的实际状态为准按依赖推进；动手前用 `ghc claim` 领取中转根，同一时刻只有一个会话或 conductor 处理它；每个 issue 的交付 PR 合入它的中转分支（单个 issue 用自己的，树内 child 用树根的），只经与实现上下文隔离的只读 diff 审查（仅审 diff、紧扣原 issue 功能要求，不查 diff 外既有代码、不提主观挑刺），取得绑定补丁的 `PASS` 后经 `ghc land` 合入中转分支，不等 CI、不采证据。
3. **中转分支收口（Transit）**：合并队列作为默认分支的串行事务锁，从收口起步即生效。中转根的交付 PR 全部合入中转分支、开出中转 PR 的那一刻，即在标签驱动合并队列（`mouriya-devops/merge-queue`）仓库打上 `merge-queue: preparing` + `merge-queue: ready` 入队排队（同一时间仅一个中转 PR 持有 `merge-queue: processing` 事务锁，后续中转 PR 被动等待，避免在过期默认分支上浪费修复与采证）；轮到出队时，队列自动挂上 `merge-queue: processing` 并自动 rebase 到最新默认分支、触发新 HEAD 检查，在事务锁内把 CI 修到全绿（红灯一律以修复 issue 与交付 PR 修掉，修 CI 与推送均不释放锁、不退队，也不提前合并）并按证明分层验收——可测试面由随交付 PR 提交并经中转 PR `test` 检查的行为测试证明，外部观察面与树的总体验收由 `ghc ev` 记录证明，发布的证据包再经不继承采证上下文的只读审者审查提出者的真实操作自证是否成立、内容是否齐全、能否体现目标达成（不核对来源真伪），取得绑定该证据包的 `PASS`——全部完成后经 `ghc land --tree` 提交事务（移除 `merge-queue: preparing`）交由队列完成最终校验、squash 落盘默认分支、读回关闭并自动出队 rebase 下一个中转 PR；若持有锁期间默认分支未变动，或最终步 rebase 保持零上下文补丁 `u0` 不变且检查通过，直接落盘不重复采证（GitHub 原生 Merge Queue 或未配置队列的仓库在 `ghc land --tree` 阶段入队或执行最终步 rebase 与落盘）。

本仓库统一维护这套工作流的三个部分：

- **路由与场景 Skill（`skills/`）**：6 个流程路由 skill（`writing-issue`、`writing-complex-issues`、`delivering-issues`、`writing-pr`、`review-pr`、`landing-transit`）各自按交付步骤、模板路由与证明分层 1 跳导向 `references/` 下对应的单场景细则（5 种 `--scene`、4 种 `--shape`、多专题规划、4 类证明面等），避免无关规则进入上下文；另配 `gh-contract` 与 `gh-attachment` 两个工具 skill。
- **确定性核验 CLI（`ghc`）**：按 `ghc` 标签准入——带 `ghc` 标签的受管 issue / PR 走完整程序化契约核验（模板解析、结构与依赖检查、现场包与漂移对比、中转根领取锁 `ghc claim`、证据采集/回放与 L0–L2 补丁等价校验、diff 审查结论绑定补丁与证据审查结论绑定证据包、交付 PR 与中转 PR 的合并前提与 `ghc land` 落盘），并内置跨仓在途异常巡检 `ghc radar` 与双轨交付周期/返工统计 `ghc stats`；未打 `ghc` 标签的 issue / PR 跳过全部契约检查，`ghc` 仅经 `ghc land <PR>` 托管合并，并提供无证据要求的普通 PR 模板 `ghc template --pr`。
- **专属状态机处理器（[`conductor/`](conductor/README.md)）**：面向 `tally` 工作流的独立 daemon issue 处理器，直接 import `ghc` 契约层，无 pane 依赖、无凭据托管，席位可使用 `omp`、`agy` 或 `dim`；除 `agy` 外，模型请求都经本机 omp auth gateway。

### Skill 清单

| Skill | 职责与 1 跳场景细则（`references/`） |
|---|---|
| [`writing-issue`](skills/writing-issue/SKILL.md) | 单 issue 路由 → 5 种 `--scene`、`no-code`、`amend`（修订/comment 层/sub-issue） |
| [`writing-complex-issues`](skills/writing-complex-issues/SKILL.md) | Issue 树与多专题路由 → `portfolio`（多专题解耦）、4 种 `--shape`、`retroactive`（追溯） |
| [`delivering-issues`](skills/delivering-issues/SKILL.md) | 交付路由 → `triage`（无代码关闭）、`pr`（中转分支、实现、只审 diff、合入中转分支）、`contract-gap` |
| [`writing-pr`](skills/writing-pr/SKILL.md) | PR 路由 → `code`（带 `ghc` 标签的可执行场景代码 PR，可测试面随 PR 测试）、`no-code`（带 `ghc` 标签的无代码变更 PR）、`plain`（未打 `ghc` 标签的普通 PR，无证据要求，经 `ghc land` 托管合并） |
| [`review-pr`](skills/review-pr/SKILL.md) | 只读审查路由（紧扣 issue 功能要求、禁止挑刺）→ 交付 PR 的 `code`（首次审查）、`no-code`、`delta`（增量复核、止损与合入中转分支），中转证据包的 `evidence`（真实操作自证、内容齐全、目标达成，不核对来源真伪） |
| [`landing-transit`](skills/landing-transit/SKILL.md) | 中转分支收口路由 → 开中转 PR 与事务入队、`ci`（锁内 CI 转绿）、`evidence`（锁内 `gui`/`iac`/`agent-config`/回退与总体验收采证）、证据审查（转 `review-pr` 的 `evidence`）、`ghc land --tree`（提交事务并落盘） |
| [`gh-contract`](skills/gh-contract/SKILL.md) | 隐藏工具 skill：`ghc` CLI 抓取、中转根领取锁、issue 与普通 PR 模板、lint、证据采集/回放、diff 审查与证据审查结论首行、合并前提与落盘（带 `ghc` 标签全量校验，未打标签仅托管合并），以及跨仓在途巡检 `ghc radar` 与双轨交付统计 `ghc stats` |
| [`gh-attachment`](skills/gh-attachment/SKILL.md) | 上传图片与视频为 GitHub 附件，`ghc ev` 经它上传证据截图 |

## 安装

需要 `bun`、`git` 与已登录的 `gh`。

```bash
npx skills add mouriya-s-lab/tally --skill '*' --global --agent codex claude-code antigravity antigravity-cli --yes
ln -sfn ~/.agents/skills/gh-contract/bin/ghc ~/.local/bin/ghc
```

Codex、Claude Code 与 omp 读 `~/.agents/skills/` 的安装副本，Antigravity 与 Antigravity CLI 读 `~/.gemini/config/skills/` 的副本（`gh-contract` 标 `disable-model-invocation: true`，由流程 skill 按需引用）。`~/.local/bin` 需在 `PATH` 上。`ghc` 软链指向安装副本，之后更新 skill 不必重建软链：

```bash
npx skills update --source mouriya-s-lab/tally --discover --global --yes
```

### `conductor` 独立 daemon 与启动器

装好上面的 skill 后，在本仓库的检出目录运行一次（启动器 LaunchAgent 仅支持 macOS）：

```bash
cd conductor && bun install && bun src/launcher/cli.ts install
```

`conductor` 自身作为独立 daemon 运行（不在终端 pane 中启动），配置位于 `~/.config/tally/conductor.yml`：

- 使用 `omp` harness（默认）时调用独立的 `omp --profile tally`，沿用 profile 的模型选择，可自行在 profile 内定制；`conductor` 不修改 `~/.omp` 下的配置文件。
- 使用 `agy` harness 时连接本机 `agy acp`，使用 `agy` 自己的登录，不改动本机默认设置与凭据。
- 使用 `dim` harness 时连接本机安装的 `dim`，不使用 `~/.dimcode` 中的登录与设置。
- `omp` 与 `dim` harness 需要本机运行 omp auth gateway，默认地址 `http://127.0.0.1:4000`、token 文件 `~/.omp/auth-gateway.token`，可在配置的 `gateway` 中修改。
- 启动器 LaunchAgent 监听 `127.0.0.1:47591` 与可选 GitHub App webhook，直接以 detached daemon 拉起 `tally-conductor`。

详细配置、语义 DSL 与命令见 [conductor/README.md](conductor/README.md)。

## 开发

```bash
bun test
cd conductor && bun run check && bun run test
cd conductor && bun run e2e:omp
```

根目录的 `bunfig.toml` 把根目录的 `bun test` 限定在 `skills/`；`conductor/` 是独立的 bun 包，有自己的 `bun.lock`。`.github/workflows/test.yml` 在 PR（`main` 与 `tree/**`）、合并队列和推送 `main` 时依次运行前两组命令，检查名为 `test`。`bun run e2e:omp` 用本机 `omp --profile tally` 跑一次真实 RPC 席位（打开会话、模型调用 host tool、`--resume` 恢复），经默认地址的 omp auth gateway 调用模型，不进 CI，改动 `omp` 接入或升级 `omp` 后手动运行。

## Q&A

1. 为什么会选择中转分支再合入？
   
一个大型任务中，为了并行拆分为了独立的小issue，更方便ai描述局部的任务要求，同时这带来了证据采集的压力。中转分支的核心目的是一次性做完所有的证据采集，并且连带有机会解决ci红和插入大型测试的运行时机。避免在独立小任务中浪费时间。

2. 为什么会有现场包？
   
规划issue的agent自己已经读过大部分的代码所以才能写出来任务要求，对于已经核实的部分不应该再由任务实现者重复核实，只要没有变动就直接相信前人，而绝大多数模型，特别是deepseek，对于明说了可信但是还是会核查一次，浪费时间。同时，现场包本身相当于必读线索索引，你甚至可以做到，现场包做成强制注入逼迫ai读，来达到更稳定的迭代防止漏读造成线索遗失的错误判断，现在没有这样做。整个现场包是一个锦上添花的功能，不算很重要。

3. 为什么交付 PR 的审查故意只审diff
   
在审查中能遵守本分不没事找茬的模型太少，而是否正确也不应该依赖模型对抗审查，良好的测试才是正确做法。不过因为这一点，如果你的项目本身底子很差，不会因为更严谨的任务要求和证据层带来屎山清理的效果。

4. 为什么强制要求证据层
   
证据层的核心不是给人看，而是通过ai因为需要采集证据所以必须运行到此处逼迫ai通过无论什么方式把编写的功能点跑在这，一定程度上是变相强制e2e。证据审查只看提出者的真实操作自证是否成立、证据包内容是否齐全、能否体现目标达成，不核对来源真伪。造假手法列不完，所以不靠规则去堵，而是由提出者举证：证不出是真实操作就不通过。
