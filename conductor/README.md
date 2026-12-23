# conductor (`tally-conductor`)

`conductor` 是 `tally` 的专属独立 daemon issue 处理器，直接 import `skills/gh-contract/src/contract/` 契约层，无终端 pane 依赖、无凭据托管，负责把单 issue 或 issue 树经中转分支自动推进到落盘默认分支。

## 能力边界

- **直接绑定 `ghc` 契约**：通过同仓 TypeScript 直接 import 读取 DAG、检查证据与 review 结论、执行 `ev replay` / `ev publish`、发布 `gate header` 与执行 `land`，不重复实现规则。
- **两类状态机**：每个交付 issue 一个 `Item`（实现 → diff 审查 → 合入中转分支，不等 CI、不采证据；合入遇 rebase 冲突自动回退 `deliver` 席位解冲突），每个中转根（单 issue 或树根）一个 `Transit`（按全序建中转 PR → 严格有序 2PL 逐仓取锁与锁内自动 rebase/冲突解决 → 全仓锁齐后锁内 CI 转绿 → 锁内采证 → 锁内证据审查 → `ghc land --tree` 租约续期并突发提交事务落盘默认分支）。在标签队列（`mouriya-devops/merge-queue`）仓库，daemon 先按仓库规范小写名升序创建仅带 `ghc` 的中转 PR（`openTreePrs`），再严格按同一全序每次仅为首个未就绪仓库调用 `beginTransitTransaction`（清除残留 `merge-queue: action-required` 并原子打上 `merge-queue: preparing` + `merge-queue: ready`），等该仓获得 `merge-queue: processing`、完成自动 rebase 且 `behind_by == 0`、可合并缓存稳定后再推进下一仓（若动态新增低序仓导致逆序持锁，自动先释放高序未提交锁再按全序重取）。若持锁仓自动 rebase 冲突，队列保留 `processing + preparing` 事务锁，daemon 直接在锁内派 `conflict_fix` 席位 rebase、校验持锁标签未丢失后 `--force-with-lease` 推送；可恢复退队（`conflict`、`stale-transaction`、`checks_failed`、`patch_changed`、`checks_cancelled`、`stale`、`update_failed`，同 HEAD 上限 3 次）按全序自动重取锁，不可恢复退队释放未提交 `preparing` 锁后阻塞。全仓持锁对齐后，daemon 在锁内依次推进 `ci_fix`、`acceptance` 与发布证据包后的 `review` 证据审查（`FAIL` 带结论回 `acceptance` 重采），证据审查 `PASS` 后执行 `ghc land --tree`：先落盘无队列 `direct` 仓，再对临近租约上限（≥75 分钟无提交或 keepalive）的持锁标签仓发送 `<!-- merge-queue:keepalive -->` 续期，随后同一次调用突发移除全部标签仓的 `merge-queue: preparing` 提交事务并进入 `waiting_merge_queue` 等待队列校验、squash 落盘与推进下一个排队 PR（原生 Merge Queue 仓在 `ghc land --tree` 阶段入队）。全部确定性操作（生成 diff 审查与证据审查结论首行、合入中转分支、开中转 PR、有序开启/释放队列事务、回放过期 `run` 证据、发布证据包、`ghc land --tree` 提交事务/落盘）由 daemon 直接执行，不消耗模型上下文。
- **席位**：`deliver` 实现交付 PR（含交付 PR 冲突解决），`review` 对交付 PR 只审 diff 并紧扣原 issue 功能要求（不查 diff 外既有代码、不提非功能挑刺），对中转阶段发布的最新证据包只读审查提出者的真实操作自证是否成立、内容是否齐全、能否体现目标达成（不核对来源真伪），`conflict_fix` 在持有的 `processing + preparing` 事务锁内于冲突中转分支执行 `git rebase origin/<base>`、保留双方改动、跑本地验证、推送前复核持锁标签未丢失再 `--force-with-lease` 推送，`ci_fix` 读中转 PR 的失败日志、为每个独立失败写修复 issue 并挂到中转根下（修复再走 `deliver`/`review` 合入中转分支），`acceptance` 在中转分支 HEAD 的只读检出上采证。
- **有界收敛、资源互斥与外部前置等待**：同一中转 HEAD 指纹上的同一步（席位、回放、发布、开关事务、落盘）连续 `maxRunsWithoutProgress` 次没有推进即标记阻塞；交付 PR 的 review 与证据审查各按不同的 FAIL 结论计数、超过 `maxReviewCycles` 交给人工，CI 修复按中转分支不同的失败 HEAD 计数，达到 `maxCiFixCycles` 交给人工；验收返工按 `maxAcceptanceCycles`（默认 `4`）、独立 `bug` 根按 `maxBugAcceptanceCycles`（默认 `3`）、同仓动态发现返工按 `maxDynamicFindingsPerRepo`（默认 `3`）硬熔断，触发 `acceptance_circuit_broken` 自动释放未提交 2PL 锁并转 `awaiting_human`（`retry` 可清零续跑），并按阈值发射 `dynamic_findings_warning`、`repeated_repo_rework_warning`、`resource_hold_warning`（默认 `warnResourceHoldSeconds: 3600`）软告警。共享资源锁支持 `repoResources` 默认映射、跨池作用域一致性校验（禁止同资源名混用 `:acceptance` 与 `:transit`/`:whole`）、进入持锁阶段前在 `pool.lock` 下 0ms 同步租约预检、`paused_for_resource` 放锁与唤醒 `reservations` 软预留防截胡、`$TALLY_SEAT_ID`/`$TALLY_AGENDA_ROOT`/`$TALLY_HELD_RESOURCES` 围栏注入以及 `tally_acquire_resource` 运行时补锁逃生门。席位空闲超过 `seatIdleTimeoutSeconds` 时中止并从会话文件恢复，活跃工具执行期采用 `seatToolTimeoutSeconds`（默认 `1800` 秒），单席位总墙钟上限为 `seatMaxRuntimeSeconds`（默认 `7200` 秒）；`waiting_ci`/`waiting_mergeable` 停滞超时为 `waitStallTimeoutSeconds`（默认 `1200` 秒），`waiting_merge_queue` 停滞超时为 `queueWaitStallTimeoutSeconds`（默认 `7200` 秒）。跨树前置依赖由 issue `## 依赖关系`（`- Depends on: ...`）声明、`queue add` 预检并校验 `ghc` 标签与未入队开放依赖；执行期间或席位发现开放的外部上游 issue 时经 `tally_file_upstream_issue`（可选 `resources` 自动写回正文 `<!-- tally-conductor -->`）与 `tally_wait_upstream` 校验并进入一等 `waiting_external_deps` 状态（释放未提交事务锁、`exit 0` 挂起），待上游在池内关闭、收到 `issues.closed` webhook 或执行 `queue tick` 时由 `pool` 自动清除等待并恢复执行（零稳态 GitHub 轮询）。`stop`、阻塞退出与资源让出（`paused_for_resource`）会释放所有未提交（带 `merge-queue: preparing`）的事务锁而不中止已提交事务；人工 `pause` 保留锁以便 `resume` 继续；`autoLand`、`autoPublishEvidence` 关闭时对应步骤等人工处理。
- **独立 daemon 与暂停恢复**：通过 `tally-conductor` 前台运行或后台常驻，按 issue 树为单位在 `<dataDir>/agendas/<agendaId>/` 独立持久化启动参数与状态机进度；`pause`（单树或 `--all`）优雅暂停并可在超时或 `--force` 下强杀 daemon 及全部席位子进程树，清理临时 worktree 后保存 `paused` 状态；`resume`（单树或 `--all --max-parallel N`）从持久化状态机进度恢复；一棵树完成后（`completed`）永久删除该树的全部持久化记录、worktree 与 session 目录。`tally-launcher` 提供本机启动链接（`http://127.0.0.1:47591/<owner>/<repo>/issues/<N>`）与 GitHub App webhook（webhook 不会唤醒已 `paused` 的树）。
- **跨仓库工作目录、工作区配置与隐藏元信息**：除 CLI 参数（`--workspace`、`--env`、`--harness`、`--prompts-dir`、`--resource`）与全局 `~/.config/tally/conductor.yml` 默认值外，支持工作区级 `<workspace>/.tally/conductor.yml`（仅允许工作区级字段：`env`、`repos`、`promptsDir`、`harness`、`autoReplayEvidence`、`repoResources`，显式拒绝 `dataDir` / `launcher` / `notifications` 等宿主机字段）以及在 issue 正文中用隐藏 HTML 注释 `<!-- tally-conductor ... -->` 声明 `workspace`、`repos`、`env`、`harness`、`promptsDir`、`autoReplayEvidence` 与执行期资源锁 `resources`（`ghc lint` 自动忽略；行为前置依赖只写在 `## 依赖关系` 的 `- Depends on:` 中，隐藏元信息显式拒绝 `after`）。配置优先级固定为 `DEFAULT_POLICY < ~/.config/tally/conductor.yml < <workspace>/.tally/conductor.yml < issue <!-- tally-conductor --> < CLI 参数`。其中 `autoReplayEvidence` 与 `resources` 资源锁完全正交：开启时 daemon 在持锁前提下自动回放过期的 `ghc ev run` 记录，关闭（`autoReplayEvidence: false`）时跳过裸回放直接交由 `acceptance` 席位执行。指定 `workspace` 后，每个席位在独立 worktree 父目录内安全软链兄弟仓库与根级 `AGENTS.md`；多仓树 `ci_fix` 自动切入失败 PR 所在仓库，`acceptance` 与 `replay_evidence` 自动准备全部中转分支 companion checkout 并绑定 worktree 路径与环境。`tally-conductor ls`/`status` 与 `tally-launcher status` 通过零子进程 `codeRev` 检查运行中进程与磁盘检出的版本漂移。
- **离屏 Webhook 告警推送**：在宿主机 `~/.config/tally/conductor.yml` 配置 `notifications` 后，驻留 `tally-launcher` 以零子进程方式增量监听 `<dataDir>/agendas/*/events.jsonl`（启动时游标定位至既有文件末尾，不重放历史事件；捕获 `daemon_blocked`、`acceptance_circuit_broken`、`wait_stalled`、`resource_hold_warning`）、池调度 `dependency_cycle` / `error` 动作以及可选定时 `scanInFlightRadar` 在途异常，在 `coalesceWindowSeconds` 窗口内合并同类突发告警、在 `cooldownSeconds` 冷却期内去重，并附带 `X-Request-ID` 与可选 HMAC-SHA256 V2 签名头（`X-Webhook-Timestamp`、`X-Webhook-Signature-V2`，密钥从 `secretEnv` 指定的环境变量读取）向 `webhookUrl` 发送 HTTP POST JSON。
- **双 Harness（零凭据介入与统一 `worktrees.prepare` 隔离）**：
  - 无论使用 `omp` 还是 `agy`，所有席位的隔离工作树均统一由 `conductor` 在启动前经 `worktrees.prepare` 预建（检测到 `ovnfs` 时优先 `ovnfs new/rm`，否则调用 `omp worktree add` 执行 copy-on-write 克隆与 `post-checkout` 钩子，并安全软链工作区兄弟仓库与根级 `AGENTS.md`）。
  - `omp`（默认 `omp --profile tally`）：通过 `omp --profile <name> --mode rpc` 直接在预建隔离工作树内启动，固定使用 `--session-dir <dataDir>/sessions/<agendaId>` 保存会话（`reopen` 直接通过 `--resume <sessionFile>` 恢复，不泄漏到全局 `~/.omp` 会话目录），进程 stderr 落盘至 `<dataDir>/sessions/<agendaId>/<seatId>.stderr.log`；使用原生全默认 profile，不安装重插件、不读写凭据，便于后期自行在 profile 内定制。
  - `agy` / `oar:antigravity`：在预建隔离工作树内经 `@botiverse/oar` 连接本机 `agy acp`，零改动 `~/.gemini` 与本机默认设置，仅附加无凭据 loopback MCP URL。
- **Prompt 模板定制**：角色模板位于 `assets/prompts/{deliver,review,review-evidence,ci-fix,conflict-fix,acceptance}.md`（`review-evidence.md` 用于证据审查席位），可通过配置 `routing.promptsDir` 或 `--prompts-dir` 覆盖单个或全部模板。非 review 席位模板统一禁止在 `tally_escalate` 中提出砍需求、拆结果、放宽断言或绕过未落地前置。

## 配置文件（`~/.config/tally/conductor.yml`）

```yaml
dataDir: ~/.local/state/tally-conductor
policy:
  maxConcurrentSeats: 3
  recomputeIntervalSeconds: 60
  ciPollSeconds: 20
  landTimeoutSeconds: 1800
  seatIdleTimeoutSeconds: 600
  seatToolTimeoutSeconds: 1800
  seatMaxRuntimeSeconds: 7200
  waitStallTimeoutSeconds: 1200
  queueWaitStallTimeoutSeconds: 7200
  maxReviewCycles: 3
  maxReplayAttempts: 2
  maxCiFixCycles: 3
  maxRunsWithoutProgress: 3
  warnResourceHoldSeconds: 3600
  maxAcceptanceCycles: 4
  maxBugAcceptanceCycles: 3
  maxDynamicFindingsPerRepo: 3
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
notifications:
  enabled: true
  webhookUrl: https://alerts.example.com/tally
  secretEnv: TALLY_ALERT_WEBHOOK_SECRET
  headers:
    X-Source: tally-launcher
  coalesceWindowSeconds: 15
  cooldownSeconds: 1800
  radarIntervalSeconds: 900
  radarOwners:
    - acme
  radarRepos:
    - acme/app
  radarStaleMinutes: 60
```

### 工作区级配置（`<workspace>/.tally/conductor.yml`）

当任务解析出 `workspace` 时，若存在 `<workspace>/.tally/conductor.yml`，`conductor` 会自动加载其中的工作区级覆盖（文件不存在时静默跳过；显式拒绝 `dataDir`、`launcher`、`notifications` 等宿主机字段）：

```yaml
env:
  APP_ENV: staging
repos:
  acme/app: app
promptsDir: ./prompts
harness: omp:tally
autoReplayEvidence: false
repoResources:
  acme/e2e:
    - testbed:acceptance
```

`autoReplayEvidence` 默认为 `true`（仅由显式配置控制，不会被 `resources` 资源锁静默覆写）；当某项目的采证前置步骤无法纳入 `ghc ev run` 独立重放时，可在 `<workspace>/.tally/conductor.yml` 或 issue `<!-- tally-conductor -->` 中显式设为 `false`。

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

# 查看、统计、停止与读日志
bun src/runtime/cli.ts ls
bun src/runtime/cli.ts status owner/repo#123
bun src/runtime/cli.ts stats --days 7
bun src/runtime/cli.ts logs owner/repo#123
bun src/runtime/cli.ts stop owner/repo#123 --force

# 安装与管理本机 LaunchAgent 启动器（macOS）
bun src/launcher/cli.ts install
bun src/launcher/cli.ts status
bun src/launcher/cli.ts uninstall
```
