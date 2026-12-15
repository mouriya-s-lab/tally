---
name: gh-contract
description: ghc CLI：程序化读取与检查 GitHub issue/PR 内容——完整抓取（含原始意图、现场包与漂移、Session 日志）、现场包采集与发布、issue 模板、issue/PR/树 lint（含发布前离线检查草稿）、证据采集与证据包、review 结论首行、PR 合并前提与 `ghc land` 落盘。writing-issue / writing-complex-issues / writing-pr / review-pr / delivering-issues 要求调用它的地方使用。
disable-model-invocation: true
---

# gh-contract

`ghc` 把 issue/PR 正文按模板解析成类型化内容再检查，`gh` 仍是传输层。凡是 `ghc` 能判定的（模板与段落、观察格式、结果类型、引文是否出自输出、证据和 review 结论对当前补丁是否有效、PR 落在哪个分支、合并前提），以它的输出为准，不人工复核，也不在别处另写一份规则。需要判断的部分按各流程 skill 执行。

`ghc` 在 `PATH` 上，指向本 skill 的 `bin/ghc`；参数以 `ghc help` 或任意子命令的 `--help` / `-h`（如 `ghc ev run --help`、`ghc lint --help`）为准。`<ref>` 写 `owner/repo#N` 或链接；所有命令支持 `--json`（`{ ok, command, status, target?, summary, reasons, warnings, nextSteps, data? }`）。

| 命令 | 何时用 |
|---|---|
| `ghc fetch <ref> [--checkout PATH]...` | 读任何 issue/PR 之前：一次落盘正文、comment、review、timeline、checks、图边、附件，展开契约引用；issue 还写出最近祖先的原始意图 `intent.md`，解开最近祖先的现场包并与检出比较（`scene/drift.json` 与 diff），列出 Session 日志位置（支持 `omp`/`agy`/`claude`/`codex`）；PR 带一个 `--checkout PATH` 时把 PATH 置于 PR head（不存在则克隆），`origin/<base>` 同步到 base，审查从这里读源码与 diff。之后只读本地文件 |
| `ghc scene create/commit/publish` | 写 issue 前的调研：建暂存区、交入文件、上传并输出头部两行；空暂存区、私有 repo、疑似凭据时拒绝上传 |
| `ghc template …` | 起草 issue：输出所选路由的空模板 |
| `ghc lint --file / --dir` | 发布前离线检查草稿或整棵树草稿 |
| `ghc lint <ref> [--tree]` | 发布或修改 issue、PR、树之后 |
| `ghc ev plan <issue>` | 开工前定证据计划 |
| `ghc ev run / attach <issue> …` | 采集一条记录：命令输出带 `--shows` 与 `--quote`，截图带 `--shows` |
| `ghc ev check <issue\|PR>` | 开 PR 前与发布前：逐条报告 linked / stale / invalid / missing 与下一步 |
| `ghc ev replay <issue\|PR> [--stale-only]` | 按原序自动回放已过期且可重跑的 `run` 证据记录；`attach` 与改写措辞的项留待人工重采 |
| `ghc ev publish <PR\|总体验收 issue>` | 发布证据包 comment |
| `ghc gate header <PR> --result …` | review 结论 comment 的第一行 |
| `ghc gate list <PR>` | 各 review 结论对当前补丁是否仍有效 |
| `ghc merge-ready <PR> --issue <ref>` / `<树根> --tree` | 合并前提 |
| `ghc land <PR> --issue <ref>` / `<树根> --tree` | 落盘：必要时 rebase、等检查、squash 合并并读回 |

- 头部 `Session：` 支持 `omp`、`agy`、`claude`、`codex`（`<harness> <会话 id>`）；`ghc template` 与 `ghc scene` 自动检测 `PI_SESSION_ID` / `AGY_CONVERSATION_ID` / `CLAUDE_SESSION_ID` / `CODEX_SESSION_ID`。
- 证据只经 `ghc ev run` / `ghc ev attach` 产生，记录存在 `${XDG_STATE_HOME:-~/.local/state}/ghc/<owner>/<repo>/<N>/`；什么算证明见 `../writing-pr/SKILL.md`。
- 证据与 review 结论都绑定补丁，有效性由 `ghc ev check` 和 `ghc gate list` 计算，`ghc merge-ready` 与 `ghc land` 落盘前复算；不往提交 SHA 写状态，已发出的证据包和结论不改，补丁变化后发新的。
- 截图经 `../gh-attachment/SKILL.md` 上传。
- 树的缓冲分支是 `tree/<树根 owner>-<树根 repo>-<树根编号>`；child 的 PR 在 issue `## 上下文` 的 `**Repo**` 所写 repo 里找，issue 与代码分处两个 repo 时这一行写代码所在的 repo。

退出码：`0` 通过；`1` 检查未通过或落盘未完成；`2` 用法或环境错误。`ghc ev run` 返回被执行命令自己的退出码（超时 124，信号 128），`--quote` 找不到或检出疑似凭据时不保存记录、退出 2。
