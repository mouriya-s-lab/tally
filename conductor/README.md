# conductor (`tally-conductor`)

`conductor` 是 `tally` 的专属独立 daemon issue 处理器，直接 import `skills/gh-contract/src/contract/` 契约层，无终端 pane 依赖、无凭据托管，负责把单 issue 或 issue 树经中转分支自动推进到落盘默认分支。

## 能力边界

- **直接绑定 `ghc` 契约**：通过同仓 TypeScript 直接 import 读取 DAG、检查证据与 review 结论、执行 `ev replay` / `ev publish`、发布 `gate header` 与执行 `land`，不重复实现规则。
- **两类状态机**：每个交付 issue 一个 `Item`（实现 → diff 审查 → 合入中转分支，不等 CI、不采证据；合入遇 rebase 冲突自动回退 `deliver` 席位解冲突），每个中转根（单 issue 或树根）一个 `Transit`（开中转 PR 并开启队列事务 → 轮到持有事务锁并自动 rebase → 遇冲突自动释放同树队列锁并派 `conflict_fix` 席位 rebase 推送后重入队 → 锁内 CI 转绿 → 锁内采证 → `ghc land --tree` 提交事务落盘默认分支）。在标签队列（`mouriya-devops/merge-queue`）仓库，daemon 为缺少中转 PR 的仓库自动开 PR（`openTreePrs`）或为未入队及可恢复退队（`stale-transaction`、`checks_failed`、`patch_changed`、`checks_cancelled`、`stale`、`update_failed`）的中转 PR 开启事务（`beginTransitTransaction`，同步清除残留 `merge-queue: action-required` 并原子打上 `merge-queue: preparing` + `merge-queue: ready`），随即进入 `waiting_merge_queue` 被动等待出队；队列自动挂上 `merge-queue: processing` 并 rebase 到最新默认分支后，daemon 在事务锁内依次推进 `ci_fix` 与 `acceptance`，验收就绪后执行 `ghc land --tree` 移除 `merge-queue: preparing` 提交事务并再次进入 `waiting_merge_queue` 等待队列校验、squash 落盘与自动推进下一个排队 PR（持有锁期间默认分支未变动或最终步 rebase 保持 `u0` 不变时不重复采证；原生 Merge Queue 或无队列仓库在 `ghc land --tree` 阶段入队或直接落盘；退队或补丁变化时自动重入队回到 `ci_fix` 并仅补采过期证据）。全部确定性操作（生成 review 首行、合入中转分支、开中转 PR 与开启/释放队列事务、自动回放过期 `run` 证据、发布证据包、`ghc land --tree` 提交事务/落盘）由 daemon 直接执行，不消耗模型上下文。
- **席位**：`deliver` 实现交付 PR（含交付 PR 冲突解决），`review` 只审 diff 并紧扣原 issue 功能要求（不查 diff 外既有代码、不提非功能挑刺），`conflict_fix` 在冲突中转分支上执行 `git rebase origin/<base>`、保留双方改动并跑本地验证后 `--force-with-lease` 推送，`ci_fix` 读中转 PR 的失败日志、为每个独立失败写修复 issue 并挂到中转根下（修复再走 `deliver`/`review` 合入中转分支），`acceptance` 在中转分支 HEAD 的只读检出上采证。
- **有界收敛**：同一 head 上的同一步（席位、回放、发布、落盘）连续 `maxRunsWithoutProgress` 次没有推进即标记阻塞；review 按不同的 FAIL 结论计数，CI 修复按中转分支不同的失败 HEAD 计数，达到 `maxCiFixCycles` 交给人工。席位超过 `seatIdleTimeoutSeconds` 没有任何输出时中止并从会话文件恢复。阻塞项在 issue 关闭或执行 `retry` 前保持阻塞；`autoLand`、`autoPublishEvidence` 关闭时对应步骤等人工处理。
- **独立 daemon 与暂停恢复**：通过 `tally-conductor` 前台运行或后台常驻，按 issue 树为单位在 `<dataDir>/agendas/<agendaId>/` 独立持久化启动参数与状态机进度；`pause`（单树或 `--all`）优雅暂停并可在超时或 `--force` 下强杀 daemon 及全部席位子进程树，清理临时 worktree 后保存 `paused` 状态；`resume`（单树或 `--all --max-parallel N`）从持久化状态机进度恢复；一棵树完成后（`completed`）永久删除该树的全部持久化记录、worktree 与 session 目录。`tally-launcher` 提供本机启动链接（`http://127.0.0.1:47591/<owner>/<repo>/issues/<N>`）与 GitHub App webhook（webhook 不会唤醒已 `paused` 的树）。
- **跨仓库工作目录与隐藏元信息**：除 CLI 参数（`--workspace`、`--env`、`--harness`、`--prompts-dir`）与 `conductor.yml` 默认值外，支持在 issue 正文中用隐藏 HTML 注释 `<!-- tally-conductor ... -->` 声明 `workspace`、`repos`、`env`、`harness`、`promptsDir`（`ghc lint` 自动忽略）。指定 `workspace` 后，每个席位在独立 worktree 父目录内安全软链兄弟仓库与根级 `AGENTS.md`/`TODO.md`；多仓树 `ci_fix` 自动切入失败 PR 所在仓库，`acceptance` 自动准备全部中转分支 companion checkout 并一并传入证据采集。
- **双 Harness（零凭据介入与 `wt` 隔离）**：
  - `omp`（默认 `omp --profile tally`）：通过 `omp --profile <name> --mode rpc` 直接作为子进程驱动，使用原生全默认 profile，不安装重插件、不读写凭据，便于后期自行在 profile 内定制。无论席位是交付还是只读，每次新开会话都强制在非 bare 主检出上经 `omp` 内置 `/wt <branch>` 进入隔离工作树（`OMP_WORKTREE_DIR` 指向该 agenda 的工作树目录），会话重连（`reopen`）直接在已迁入的工作树内恢复而不重复 `/wt`。
  - `agy` / `oar:antigravity`：经 `@botiverse/oar` 连接本机 `agy acp`，零改动 `~/.gemini` 与本机默认设置，仅附加无凭据 loopback MCP URL；其工作树由 `conductor` 使用与 `omp` 相同的 `wt` 隔离机制手动管理（检测到 `ovnfs` 时优先 `ovnfs new/rm`，否则调用 `omp worktree add` 执行 copy-on-write 克隆与 `post-checkout` 钩子）。
- **Prompt 模板定制**：角色模板位于 `assets/prompts/{deliver,review,ci-fix,acceptance}.md`，可通过配置 `routing.promptsDir` 或 `--prompts-dir` 覆盖单个或全部模板。

## 配置文件（`~/.config/tally/conductor.yml`）

```yaml
dataDir: ~/.local/state/tally-conductor
policy:
  maxConcurrentSeats: 3
  recomputeIntervalSeconds: 60
  ciPollSeconds: 20
  landTimeoutSeconds: 1800
  seatIdleTimeoutSeconds: 600
  maxReviewCycles: 3
  maxReplayAttempts: 2
  maxCiFixCycles: 3
  maxRunsWithoutProgress: 3
  autoReplayEvidence: true
  autoPublishEvidence: true
  autoLand: true
  routing:
    default: omp:tally
    roles:
      review: agy
    promptsDir: ~/.config/tally/prompts
launcher:
  linkPort: 47591
  webhookHost: 127.0.0.1
  webhookPort: 47592
  githubTrigger: link
  githubTriggerAssociations:
    - OWNER
    - MEMBER
    - COLLABORATOR
```

## 常用命令

```bash
cd conductor && bun install

# 前台运行或后台启动独立 daemon；--once 只对照 GitHub 推导一次并保存状态
bun src/runtime/cli.ts run owner/repo#123
bun src/runtime/cli.ts run owner/repo#123 --once --json
bun src/runtime/cli.ts start owner/repo#123 --workspace /path/to/workspace --harness omp:tally

# 暂停（单树或全部；--force 立即强杀进程树）与恢复（支持 --max-parallel）
bun src/runtime/cli.ts pause owner/repo#123
bun src/runtime/cli.ts pause --all --force
bun src/runtime/cli.ts resume owner/repo#123
bun src/runtime/cli.ts resume --all --max-parallel 2

# 已停止/暂停的 agenda：清除阻塞与重试计数后重新启动
bun src/runtime/cli.ts retry owner/repo#123

# 查看、停止与读日志
bun src/runtime/cli.ts ls
bun src/runtime/cli.ts status owner/repo#123
bun src/runtime/cli.ts logs owner/repo#123
bun src/runtime/cli.ts stop owner/repo#123 --force

# 安装与管理本机 LaunchAgent 启动器（macOS）
bun src/launcher/cli.ts install
bun src/launcher/cli.ts status
bun src/launcher/cli.ts uninstall
```
