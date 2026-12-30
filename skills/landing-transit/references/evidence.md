# 中转分支采证

CI 转绿之后（常规标签队列仓库处于 `merge-queue: processing` + `merge-queue: preparing` 事务锁内；单仓独立 `bug` 根免 `preparing` 锁直接采证），在每个涉及 repo 中转分支当前 HEAD 的干净检出上采证。验收目标按中转根区分：

| 中转根 | 记录采在 | 检查与发布 |
|---|---|---|
| 树根 | 总体验收 issue | `ghc ev check <总体验收 issue>` → `ghc ev publish <总体验收 issue>` |
| 单个可执行场景 issue | 中转根 issue | `ghc ev check <中转 PR>` → `ghc ev publish <中转 PR>` |
| 单个无代码变更 issue | 不采证 | 直接落盘 |

## 证明分层

- **单个 issue**：每条结果都要有 `ghc ev` 记录，声明的每个面至少有 1 条结果经它观察。可测试面（`cli`/`service`/`library`/`data`）的记录是采证者实际运行交付 PR 随附行为测试的输出；外部面（`gui`/`iac`/`agent-config`）的记录是真实操作。测试是否通过只由证据包与证据审查裁定，CI 检查的红绿不算证明。
- **树**：总体验收的每条结果都经 `ghc ev` 观察组合系统，不用测试输出代替。
- **服务验收**：issue 的 `## 服务验收` 每条另要一条 `accept` 记录，内容是以使用者身份操作该服务，不用测试输出代替。

按实际涉及的面顺读对应细则：

| 证明面 / 场景 | 细则 |
|---|---|
| `gui`（Web / Tern / TUI 截图） | [face-gui.md](face-gui.md) |
| `iac`（有序 `preview → apply → readback`，之后逐项服务验收 `accept`） | [face-iac.md](face-iac.md) |
| `agent-config`（真实加载中转分支配置的会话） | [face-agent-config.md](face-agent-config.md) |
| `cli`/`service`/`library`/`data`（行为测试输出） | [face-testable.md](face-testable.md) |
| 树总体验收 | [tree-acceptance.md](tree-acceptance.md) |

## 采证纪律

1. **检出与计划**：每个涉及 repo 检出中转分支当前 HEAD，工作区干净；`ghc ev plan <中转根 issue | 总体验收 issue>` 确认每条结果的模板与步骤，以及要采的服务验收。
2. **对照现场，按型采证**（对照 issue `## 现场`）：`[改]` 原入口同输入新读数；`[新]` 新入口及全部 variant；`[删]` 原入口拒绝/缺席且「不应残留」查不到；`[保持]` 路径上保持原样。一次合并多条用 `--result N,M`，但不同类型需分开采或显式 `--kind`；多面 issue 加 `--face`。
3. **`--shows`、`--operated` 与 `--quote`**：`--shows` 写具体读数或画面区域（不写「功能正常」）；`--operated` 写第 4 步的真实操作自证；`ghc ev run` 的 `--quote` 必须原样出现在输出里，且 **`ghc ev run` 会当场扫描疑似凭据，命中直接拒存退出 2**（换成不打印凭据的命令重采）。
4. **真实操作由提出者自证**：单个 issue 的可测试面按 [face-testable.md](face-testable.md) 以测试运行自证；其余结果（外部面、树的总体验收与服务验收）不分 Web、CLI、服务、部署还是 agent 配置，都由采证者以该功能使用者的身份，在真实运行的系统上从使用者的入口逐步操作并亲自看到结果；被验证的功能本身就是命令时，使用者运行它并读取原样输出就是真实操作；用另一套程序去操作和判定被验证的功能，或转述别处的运行结果，都不是真实操作。`--operated` 写明谁在哪个真实入口做了什么、看到什么，并指出同一条记录的命令、输出、引文或截图里哪一处能证明；审者只按记录能证明的内容裁定，证不出来就是 `FAIL`。issue 把结果写成「某命令或套件通过」时仍须真实操作，先按 `../../writing-issue/references/amend.md` 改写该结果再采。观察不到时分清原因：仅观察方式不对则直接换入口重采；结果本身不成立或本层无入口转 `../../delivering-issues/references/contract-gap.md`。
5. **采证暴露新 bug 的归属与放锁（红线）**：
   - **同仓（单 issue 根）或计划树内已计划仓的缺陷**：以 `角色：发现` 挂入当前中转根，按 `../../delivering-issues/references/pr.md` 经新交付 PR 合入同一中转分支并把 `Closes <修复 issue>` 补进对应中转 PR（持锁推进不退队），修完后按第 6 步回放或补采过期项。
   - **其他仓库（单 issue 根的非本仓，或计划树计划仓库集合之外的仓库）的新 bug**：**严禁跨仓挂为当前中转根的 sub-issue**（跨仓挂单会引入外仓 2PL 锁耦合与死锁）。先查目标仓是否已有 open issue（`gh issue list -R <owner/repo> --state open`），已有则直接等待；确无 open issue 且属可交付仓库时，按 `../../writing-issue/SKILL.md` 在目标仓用 `ghc issue create --bug` 创建 **`parent = null` 的独立顶层受管 bug issue**（独立单模板 + `ghc` / `bug` 标签，仅在 `原始意图`/`现场` 散文注明发现源，严禁在 `依赖关系` 反向依赖当前任务）。在 conductor 席位调用 `tally_file_upstream_issue` 时，`resources` 为可选参数（需独占共享试验床或共享执行资源验证时传 `["<resource>:acceptance"]`，纯工作树/隔离进程自足验证时可省略或传 `[]`；严禁在 shell 内轮询等待上游单关闭）。随后释放当前持有的全部未提交队列锁（移除带 `merge-queue: preparing` 的 PR 锁），经 `Depends on` / `tally-conductor queue add --after`（或 `tally_wait_upstream` 提权并放锁挂起）等待该上游独立单合入默认分支后，再重取锁完成采证与落盘；若早退前修改过外部共享状态应按项目规范复位，新获锁的验收席位开工前须视共享环境为脏态显式核对并准备所需目标状态后再采证；无写权限的第三方外仓缺陷按外部阻塞上报。
   - **共享执行资源围栏**：在 conductor 席位中操作工作树之外的共享试验床或共享执行资源前，必须确认 `$TALLY_HELD_RESOURCES` 包含对应资源名；若初始未持有但实跑发现需要独占该共享资源，必须先调用 `tally_acquire_resource` 申请锁（空闲则当场获锁并继续，被占用则优雅放锁挂起等待 `paused_for_resource`），严禁无锁操作共享资源。
6. **HEAD 变动后的复用与回放**：`ghc ev check` 支持 L0/L1/L2 等价（相同 tree、`patch-id`/`patch-id -U0` 等价或仅改文档不失效）。采证、发布与证据审查在持有事务锁、CI 转绿后完成，随后运行 `ghc land --tree` 提交事务落盘；持有锁期间默认分支未变动，或最终步 rebase 保持零上下文补丁 `u0` 不变且检查通过时，直接落盘**不重新采证**。只有解冲突、CI 修复或 rebase 本身确实改变了 `u0`（使 `ghc ev check` 标出过期项）时，才先跑 **`ghc ev replay <目标> --stale-only`** 自动按序重跑过期 `run` 记录，仅人工补采 `attach` 截图或措辞已改的项，再重新发布并重新经证据审查。

## 发布

```bash
ghc ev check <目标>     # 退出码 0 才发布
ghc ev publish <目标>   # 目标：单个 issue 用中转 PR，树用总体验收 issue
```

发布不是终点：发布证据包的会话在同一任务内派出未参与实现与采证的只读审者，按 `../../review-pr/references/evidence.md` 审查最新证据包；采证者与布置采证的会话不得自己下结论，没有结论时如实报告「证据未审」，不报完成。`PASS` 后回 `../SKILL.md` 提交事务并落盘；`FAIL` 时按结论列出的结果重采（结果本身不成立按第 5 步与 `../../delivering-issues/references/contract-gap.md` 处理），再发布并重审。
