# 中转分支 CI 转绿

判据：中转 PR 在中转分支当前 HEAD 上的非 `evidence/` 检查全部 success。在标签驱动合并队列仓库，本步在拿到 `merge-queue: processing` 事务锁且自动 rebase 到最新默认分支后执行；持有 `merge-queue: processing` + `merge-queue: preparing` 期间，CI 失败或经修复交付 PR 推进分支（`synchronize`）均不释放锁、不退队。等检查用阻塞式 `gh pr checks <中转 PR> --watch`，不写 `sleep` 轮询。若中转 PR 在提交落盘后因最终步 rebase 检查失败退队，此时 `tree/*` 已在最新默认分支之上，标签队列仓库重新拿到事务锁后直接按本节修绿；修绿后仅当补丁 `u0` 因修复发生变化时，才回到 [evidence.md](evidence.md) 补采/回放过期证据。

## 1. 读失败并在本地复现

1. `gh pr checks <中转 PR>` 列出失败检查，`gh run view <run-id> --log-failed` 取失败日志原行。
2. 在中转分支当前 HEAD 的干净检出上，用 CI 同一个入口（workflow 里实际执行的脚本或命令）与同样的环境条件复现：空 `HOME`、不加载本机 `~/.<tool>` 插件与配置、CI 的环境变量与版本。复现出来才算找到原因。
3. 本机通过、CI 失败本身就是缺陷：测试或门禁依赖了本机状态，修的是这种依赖，不是把它归为「环境问题」放过。

## 2. 每个独立原因一个修复 issue

1. 按失败原因分组：同一个原因导致的多条失败合成一个 issue，不同原因分开。
2. 用 `ghc template --role <角色> --scene <场景>` 起草（现场写中转 PR、失败检查名、HEAD `owner/repo@<sha>` 与日志原行；原因写到责任单元，不写「CI 环境不同」）：
   - 单个 issue 的中转根：角色 `发现`，`ghc lint --file <草稿> --repo <owner/repo>` 退出 0 后带 `--label ghc` 创建，按 `../../writing-issue/references/amend.md` 挂为中转根的 sub-issue，`ghc lint <修复 issue>` 退出 0。
   - 树根：按 `../../delivering-issues/references/triage.md`「中途拆分」挂树（角色取树形允许的角色，补进总体验收的 `Depends on`、组合对象与相关结果的「经由」），`ghc lint <树根> --tree` 退出 0。
3. 把 `Closes <修复 issue>` 补进中转 PR 正文，`ghc lint <中转 PR>`。
4. 修复 issue 按 `../../delivering-issues/references/pr.md` 走交付 PR → diff 审查 → `ghc land` 合入中转分支；合入后回到第 1 节读新 HEAD 的检查。

## 3. 止损

- 同一条中转分支在 3 个不同 HEAD 上检查仍失败时停止循环，向操作员报告：失败检查与日志原行、已合入的修复 PR、每个剩余原因的复现结果与下一步方案。
- 只有外部 owner 的故障可以在此之前报告为阻塞：runner 不可用、权限或认证失败、网络或第三方服务故障。报告写明故障边界与证据，并完成其余可做的部分；代码、测试、门禁与配置的失败都不属于此类。
