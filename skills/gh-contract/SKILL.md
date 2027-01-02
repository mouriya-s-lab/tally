---
name: gh-contract
description: ghc CLI：程序化读取与检查 GitHub issue/PR 内容——完整抓取（含原始意图、现场包与漂移、Session 日志）、中转根领取锁、现场包采集与发布、issue 与普通 PR 模板、issue/PR/树 lint（含发布前离线检查草稿）、证据采集与证据包、diff 审查与证据审查结论首行、合并前提与 `ghc land` 落盘。树顶 issue 带 `ghc` 标签时整棵树的 issue 与 PR 走完整契约检查，否则跳过全部契约检查仅托管合并。writing-issue / writing-complex-issues / delivering-issues / writing-pr / review-pr / landing-transit 要求调用它的地方使用。
disable-model-invocation: true
---

# gh-contract

`ghc` 把 issue/PR 正文按模板解析成类型化内容再检查，`gh` 仍是传输层。凡是 `ghc` 能判定的（模板与段落、观察格式、结果类型、引文是否出自输出、证据和 diff 审查结论对当前补丁是否有效、证据审查结论是否绑定最新证据包、PR 落在哪个分支、合并前提），以它的输出为准，不人工复核，也不在别处另写一份规则。需要判断的部分按各流程 skill 执行。

**`ghc` 标签准入**：只看树顶 issue（沿父 issue 向上，直到没有父 issue 的那个）的 `ghc` 标签，它决定整棵树的 issue 与 PR 是否受管；下游对象自己有没有标签不影响判断。PR 经正文首行、关闭的 issue 与 `tree/…` 分支找到树顶，不关联任何 issue 的 PR 才看自己的标签。
- **树顶带 `ghc` 标签**：树内全部 issue / PR 走完整 `ghc` 契约流程（`ghc lint`、`ghc ev`、`ghc gate`、`ghc merge-ready`、`ghc land`）。凡由 `writing-issue`、`writing-complex-issues`、`writing-pr`（代码 / 无代码交付 PR）、`landing-transit`（中转 PR）或 `conductor` 创建的受管 issue / PR，创建时必须打上 `--label ghc`；在配置了 `mouriya-devops/merge-queue` 标签队列的仓库，中转 PR 创建时仅打 `ghc` 标签，再用 `ghc queue enter <中转根>` 排队，轮到后才验收。独立单仓 bug issue 用 `ghc template --bug` 起草、`ghc issue create --bug` 创建。
- **树顶未打 `ghc` 标签**：**不做任何契约检查**（`ghc lint`、`ghc ev`、`ghc gate` 直接跳过并退出 0），**`ghc` 只托管合并**——直接运行 `ghc land <PR>`（无需 `--issue`）或 `ghc merge-ready <PR>`，由 `ghc` 按仓库配置自动走原生 Merge Queue、`mouriya-devops/merge-queue` 标签队列（直接打 `merge-queue: ready` 自动提交；紧急热修 PR 打 `bug` 标签后跑 `ghc land <PR>` 排在其他 PR 前面）或直接 rebase + squash 落盘；普通 PR 正文使用 `ghc template --pr`（无任何证据要求）。

`ghc` 在 `PATH` 上，指向本 skill 的 `bin/ghc`；参数以 `ghc help` 或任意子命令的 `--help` / `-h`（如 `ghc ev run --help`、`ghc lint --help`）为准。`<ref>` 写 `owner/repo#N` 或链接；所有命令支持 `--json`（`{ ok, command, status, target?, summary, reasons, warnings, nextSteps, data? }`）。

| 命令 | 何时用 |
|---|---|
| `ghc fetch <ref> [--checkout PATH]...` | 读任何 issue/PR 之前：一次落盘正文、comment、review、timeline、checks、图边、附件，展开契约引用；issue 还写出最近祖先的原始意图 `intent.md`，解开最近祖先的现场包并与检出比较（`scene/drift.json` 与 diff），列出 Session 日志位置（支持 `omp`/`agy`/`claude`/`codex`）；PR 同时在本地写出 `diff.patch`，需要查阅 diff hunk 引用的符号上下文时再带 `--checkout PATH`（把 PATH 置于 PR head，不存在则克隆，`origin/<base>` 同步到 base）。之后只读本地文件 |
| `ghc claim <issue> [--show \| --takeover <锁 id> \| --release]` | 实现或收口前领取 issue 所属的中转根，与 conductor 共用一把锁；已被占用时退出 1 并报出持有者。锁是 issue 所在仓库的 `refs/tally/claim/<中转根编号>`，网页上看不到，用 `--show`、`ghc fetch` 或 `ghc radar` 查看；不会自动过期，确认持有者已结束后才 `--takeover` |
| `ghc scene create/commit/publish` | 写 issue 前的调研与先行建模：建暂存区、交入文件（`时序与并发` 必含先行验证通过的 `.qnt` 模型）、上传 Silo 并输出头部两行；空暂存区或疑似凭据时拒绝上传 |
| `ghc template …` | 起草受管 issue（`--scene` / `--bug --scene` / `--shape` / `--no-code` / `--role` / `--integration`，基础设施树的总体验收加 `--scene 基础设施`）或普通 PR（`--pr`，无证据要求）：输出对应空模板 |
| `ghc issue create --repo <r> --title <t> --body-file <f> [--parent <ref>] [--bug]` | 离线校验草稿后创建带 `ghc` 标签的受管 issue（传 `--parent` 挂载为 sub-issue；`--bug` 与 bug 模板必须同时使用，只用于独立顶层 issue，同时打 `bug` 标签） |
| `ghc amend <issue> --because <bug issue> --body-file <f>` | bug issue 合入关闭后，把受影响的 open issue 正文改为新版本：先按 `ghc lint --file` 校验，再替换正文并回复带 diff 的 comment；正文在此期间被别人改过时停止写入 |
| `ghc lint --file / --dir` | 发布前离线检查草稿或整棵树草稿 |
| `ghc lint <ref> [--tree]` | 发布或修改受管 issue、PR、树之后校验契约；树顶未打 `ghc` 标签时直接跳过并退出 0 |
| `ghc ev plan <issue>` | 中转阶段采证前定证据计划（树顶未打 `ghc` 标签时跳过并退出 0） |
| `ghc ev run / attach <issue> --result N \| --accept N …` | 在中转分支 HEAD 检出上为预期结果或一项服务验收采集一条记录：命令输出带 `--shows`、`--operated`（真实操作自证）与 `--quote`，截图带 `--shows` 与 `--operated`（树顶未打 `ghc` 标签时跳过并退出 0） |
| `ghc ev check <issue\|中转 PR>` | 发布前：逐条报告 linked / stale / invalid / missing 与下一步（树顶未打 `ghc` 标签时跳过并退出 0） |
| `ghc ev replay <issue\|中转 PR> [--stale-only]` | 按原序自动回放已过期且可重跑的 `run` 证据记录；`attach` 与改写措辞的项留待人工重采（树顶未打 `ghc` 标签时跳过并退出 0） |
| `ghc ev publish <中转 PR\|总体验收 issue>` | 发布证据包 comment（单个 issue 发在中转 PR，树发在总体验收 issue；树顶未打 `ghc` 标签时跳过并退出 0） |
| `ghc gate header <交付 PR> --result …` | diff 审查结论 comment 的第一行（树顶未打 `ghc` 标签时跳过并退出 0） |
| `ghc gate header <中转 PR\|总体验收 issue> --result PASS\|FAIL` | 证据审查结论 comment 的第一行，绑定最新证据包与它展示的记录集合 |
| `ghc gate list <交付 PR\|中转 PR\|总体验收 issue>` | 交付 PR 的 diff 审查结论对当前补丁是否仍有效；中转 PR 或总体验收 issue 的证据审查结论是否绑定最新证据包（树顶未打 `ghc` 标签时跳过并退出 0） |
| `ghc queue enter / leave / show <中转根>` | 在标签合并队列仓库给中转根排队、让出排队（号保留；对已落盘的 bug 中转根则结束它对冲突中转根的阻挡）、查看是否轮到与在等哪些 PR（`show` 未轮到或与默认分支冲突时退出 1）；conductor 席位只能 `show` |
| `ghc merge-ready <PR> [--issue <ref>]` | 受管交付 PR 须带 `--issue <ref>`（校验身份、落点、有效 `PASS`，不看检查与证据）；普通 PR 直接传 `<PR>`（跳过全部契约检查，仅核对 `OPEN` 与 `MERGEABLE`） |
| `ghc merge-ready <中转根> --tree` | 中转 PR 落盘默认分支的前提：中转根带 `ghc` 标签时核对交付全部合入、每个已合入中转分支的交付 PR 都有有效的 diff 审查 `PASS`（含 issue 已关闭的）、中转 PR 检查全绿、证据覆盖当前补丁且最新证据包有证据审查 `PASS`；未打 `ghc` 标签时跳过契约检查仅核对中转分支 PR 可合并 |
| `ghc land <PR> [--issue <ref>]` | 受管交付 PR 须带 `--issue <ref>`（必要时 rebase、不等检查、squash 合入中转分支并读回 MERGED）；普通 PR 直接传 `<PR>`（跳过全部契约检查，仅托管合并：指向默认分支按仓库配置走原生 Merge Queue / `mouriya-devops/merge-queue` 标签队列直接打 `merge-queue: ready` 自动提交，带 `bug` 标签的排在其他 PR 前面 / 直接 rebase + squash，指向非默认分支直接 rebase + squash） |
| `ghc land <中转根> --tree` | 中转 PR 提交落盘：中转根带 `ghc` 标签时先核对 `ghc merge-ready <中转根> --tree`，再先落盘没有队列的仓库（失败不提交任何标签队列仓）；标签队列仓库须已排队，把排队记录改为已提交后由队列落盘，最后读回全部 `CLOSED`；在 GitHub 原生 Merge Queue 仓库直接入队；未打 `ghc` 标签时跳过契约检查直接托管合并对应中转分支 PR |
| `ghc radar [--owner <o>]... [--repo <o/r>]... [--stale-minutes N] [--lease-minutes N] [--conductor-dir DIR] [--fail-on-stall]` | 跨仓扫描目标范围（未传 `--owner`/`--repo` 时默认当前 git 仓库 `origin`）下开放的 `ghc` issue 与 `ghc` / `tree/*` PR，识别 7 类停滞或悬空异常（`orphan_transit_pr`、`conflicting_pr`、`failed_or_cancelled_checks`、`queued_check_stalled`、`queue_action_required`、`queue_lease_expiring`、`dangling_open_issue`）；可选只读参考 `--conductor-dir` 判断本地是否有活跃 `conductor` 守护进程，GitHub 开关状态始终以 GitHub 为权威源；默认退出 `0`，传 `--fail-on-stall` 且存在异常时退出 `1` |
| `ghc stats [--owner <o>]... [--repo <o/r>]... [--since <Nd\|Nh\|ISO>] [--conductor-dir DIR]` | 按时间窗（默认 `14d`）从 GitHub 权威源汇总目标范围内的受管根单关闭数、交付 PR 合并数、中转 PR 合并数、当前在途积压数、根单与中转 PR 周期中位数/P90，以及 diff 审查 `FAIL`、证据审查 `FAIL`、`merge-queue:conflict` 与 `merge-queue:evicted` 返工计数；当 `<conductor-dir>/history.jsonl` 存在时按范围去重关联本地 `conductor` 终态、阶段耗时与席位 token/cost 汇总，文件不存在时优雅回退仅输出 GitHub 统计 |

- 头部 `Session：` 支持 `omp`、`agy`、`claude`、`codex`（`<harness> <会话 id>`）；`ghc template` 与 `ghc scene` 自动检测 `PI_SESSION_ID` / `AGY_CONVERSATION_ID` / `CLAUDE_SESSION_ID` / `CODEX_SESSION_ID`。
- 证据只经 `ghc ev run` / `ghc ev attach` 产生，记录存在 `${XDG_STATE_HOME:-~/.local/state}/ghc/<owner>/<repo>/<N>/`；什么算证明见 `../landing-transit/references/evidence.md`。
- 证据与 diff 审查结论绑定补丁，证据审查结论绑定证据包，有效性由 `ghc ev check` 和 `ghc gate list` 计算，`ghc merge-ready` 与 `ghc land` 落盘前核对；最终步 rebase 保持 `u0` 不变时不重复采证；不往提交 SHA 写状态，已发出的证据包和结论不改，补丁或证据包变化后发新的。
- 截图经 `../gh-attachment/SKILL.md` 上传。
- 中转分支是 `tree/<中转根 owner>-<中转根 repo>-<中转根编号>`：树内 child 的中转根是树根，顶层 issue 的中转根是它自己；交付 PR 在 issue `## 上下文` 的 `**Repo**` 所写 repo 里找，issue 与代码分处两个 repo 时这一行写代码所在的 repo。

退出码：`0` 通过；`1` 检查未通过或落盘未完成；`2` 用法或环境错误。`ghc ev run` 返回被执行命令自己的退出码（超时 124，信号 128），`--quote` 找不到或检出疑似凭据时不保存记录、退出 2。
