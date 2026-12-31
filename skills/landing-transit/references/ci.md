# 中转分支 CI 转绿

判据：中转 PR 在中转分支当前 HEAD 上的非 `evidence/` 检查全部 success。在标签驱动合并队列仓库，常规单在拿到 `merge-queue: processing` 事务锁且自动 rebase 到最新默认分支后执行（持有 `merge-queue: processing` + `merge-queue: preparing` 期间，CI 失败或经修复交付 PR 推进分支均不释放锁、不退队）；单仓独立 `bug` 根跳过 `preparing` 取锁，直接无锁修绿。检查未结束时先推进不依赖它的工作；确实无事可做时才等，同一 HEAD 累计最多两分钟（排队时间也算），用 `gh pr checks <中转 PR>` 单次查询，间隔不低于 60 秒，不用 `--watch`。到时仍未结束就停止等待，报告中转 PR、最后看到的检查状态与剩余步骤，保留事务锁；检查全绿之前不进入采证或落盘。若中转 PR 在提交落盘后因最终步 rebase 检查失败退队，此时 `tree/*` 已在最新默认分支之上，常规单重新拿到事务锁后（单仓 `bug` 根直接无锁）按本节修绿；修绿后仅当补丁 `u0` 因修复发生变化时，才回到 [evidence.md](evidence.md) 补采/回放过期证据。

## 1. 读失败并在本地复现

1. `gh pr checks <中转 PR>` 列出失败检查，`gh run view <run-id> --log-failed` 取失败日志原行。
2. 在中转分支当前 HEAD 的干净检出上，用 CI 同一个入口（workflow 里实际执行的脚本或命令）与同样的环境条件复现：空 `HOME`、不加载本机 `~/.<tool>` 插件与配置、CI 的环境变量与版本。复现出来才算找到原因。
3. 本机通过、CI 失败本身就是缺陷：测试或门禁依赖了本机状态，修的是这种依赖，不是把它归为「环境问题」放过。

## 2. 每个独立原因一个修复 issue

1. 按失败原因分组：同一个原因导致的多条失败合成一个 issue，不同原因分开，并先判清责任仓库是否属于当前事务仓库集合（单 issue 根为本仓；计划树为建树期规划的计划仓库集合）。
2. **同仓（单 issue 根）或计划树内已计划仓的缺陷**：用 `ghc template --role 发现 --scene <场景>` 起草（现场写中转 PR、失败检查名、HEAD `owner/repo@<sha>` 与日志原行；原因写到责任单元，不写「CI 环境不同」；正文 `## 上下文` 的 `**Repo**` 必须与目标仓一致）：
   - 单个 issue 的中转根：`ghc lint --file <草稿> --repo <owner/repo>` 退出 0 后带 `--label ghc` 创建，按 `../../writing-issue/references/amend.md` 挂为中转根的 sub-issue，`ghc lint <修复 issue>` 退出 0。
   - 计划树根：同样以 `角色：发现` 挂入树根（若属既有角色补拆则按 `../../delivering-issues/references/triage.md`「中途拆分」挂树并同步总体验收），`ghc lint <树根> --tree` 退出 0。
   - 把 `Closes <修复 issue>` 补进对应仓库的中转 PR 正文并 `ghc lint <中转 PR>`；修复 issue 按 `../../delivering-issues/references/pr.md` 走交付 PR → diff 审查 → `ghc land` 合入同一中转分支，合入后回到第 1 节读新 HEAD 的检查。
3. **其他仓库（单 issue 根的非本仓，或计划树计划仓库集合之外的仓库）的新 bug（红线）**：
   - **严禁跨仓挂为当前中转根的 sub-issue**（`sub-issue` 是共享同一中转分支与 2PL 队列锁的事务成员边，跨仓挂单会扩张事务仓库集合并引发跨仓锁耦合与死锁）。
   - 先执行 `gh issue list -R <owner/repo> --state open` 核对目标仓是否已有 open issue；已有则直接等待该上游。
   - 确无 open issue 且目标仓可交付时，按 `../../writing-issue/SKILL.md` 在目标仓用 `ghc issue create --bug` 创建 **`parent = null` 的独立顶层受管 bug issue**（独立单模板 + `ghc` / `bug` 标签，仅在 `原始意图`/`现场` 散文注明发现源，严禁在 `依赖关系` 反向依赖当前中转根或树内节点）。
   - 释放当前任务持有的全部未提交队列锁（移除带 `merge-queue: preparing` 的 PR 锁），通过 `Depends on` / `tally-conductor queue add --after`（或在 conductor 席位经 `tally_file_upstream_issue` 自动带 `bug` 创建并入池 + `tally_wait_upstream` 登记等待，队列锁由 conductor 释放）等待该上游独立单合入默认分支后，再重新按全序取锁并继续推进；中转 PR 已提交合并队列或部分合并后，这类等待会被拒绝或报为过晚；若目标仓为无写权限的第三方外仓，按第 3 节外部阻塞上报。

## 3. 止损

- 同一条中转分支在 3 个不同 HEAD 上检查仍失败时停止循环，向操作员报告：失败检查与日志原行、已合入的修复 PR、每个剩余原因的复现结果与下一步方案。
- 只有外部 owner 的故障可以在此之前报告为阻塞：无写权限的第三方外部仓库缺陷、runner 不可用、权限或认证失败、网络或第三方服务故障。报告写明故障边界与证据，并完成其余可做的部分；本仓及可交付仓库的代码、测试、门禁与配置失败都不属于此类（可交付其他仓库的新 bug 按第 2 节第 3 步独立立单并放锁等待）。
