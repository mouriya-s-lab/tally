# conductor (`tally-conductor`)

`conductor` 是 `tally` 的专属独立 daemon issue 处理器，直接 import `skills/gh-contract/src/contract/` 契约层，无终端 pane 依赖、无凭据托管，负责把单 issue 或 issue 树经中转分支自动推进到落盘默认分支。

## 能力边界

- **直接绑定 `ghc` 契约**：通过同仓 TypeScript 直接 import 读取 DAG、检查证据与 review 结论、执行 `ev replay` / `ev publish`、发布 `gate header` 与执行 `land`，不重复实现规则。
- **两类状态机**：每个交付 issue 一个 `Item`（实现 → diff 审查 → 合入中转分支，不等 CI、不采证据；合入遇 rebase 冲突自动回退 `deliver` 席位解冲突），每个中转根（单 issue 或树根）一个 `Transit`（建中转 PR → CI 转绿 → 采证 → 证据审查 → `ghc land --tree` 落盘默认分支）。单仓中转根不取合并队列的事务锁，验收通过后才排队，所以同一仓库的多棵树可以同时验收。多仓中转根在 CI 转绿之前先取齐各仓的事务锁，在标签队列（`mouriya-devops/merge-queue`）仓库，daemon 先按仓库规范小写名升序创建仅带 `ghc` 的中转 PR（`openTreePrs`），再严格按同一全序每次仅为首个未就绪仓库调用 `beginTransitTransaction`（清除残留 `merge-queue: action-required` 并原子打上 `merge-queue: preparing` + `merge-queue: ready`），等该仓获得 `merge-queue: processing`、完成自动 rebase 且 `behind_by == 0`、可合并缓存稳定后再推进下一仓（若动态新增低序仓导致逆序持锁，自动先释放高序未提交锁再按全序重取）。若持锁仓自动 rebase 冲突，队列保留 `processing + preparing` 事务锁，daemon 直接在锁内派 `conflict_fix` 席位 rebase 并推送；可恢复退队（`conflict`、`stale-transaction`、`checks_failed`、`patch_changed`、`checks_cancelled`、`stale`、`update_failed`，同 HEAD 上限 3 次）按全序自动重取锁，不可恢复退队释放未提交 `preparing` 锁后交给主席位。全仓持锁对齐后，daemon 在锁内依次推进 `ci_fix`、`env_prep`、`acceptance` 与发布证据包后的 `review` 证据审查（`FAIL` 带结论回 `acceptance` 重采），证据审查 `PASS` 后执行 `ghc land --tree`：先落盘无队列 `direct` 仓，再对临近租约上限（≥75 分钟无提交或 keepalive）的持锁标签仓发送 `<!-- merge-queue:keepalive -->` 续期，随后同一次调用突发移除全部标签仓的 `merge-queue: preparing` 提交事务并进入 `waiting_merge_queue` 等待队列校验、squash 落盘与推进下一个排队 PR（原生 Merge Queue 仓在 `ghc land --tree` 阶段入队）。全部确定性操作（生成 diff 审查与证据审查结论首行、合入中转分支、开中转 PR、有序开启/释放队列事务、回放过期 `run` 证据、发布证据包、`ghc land --tree` 提交事务/落盘）由 daemon 直接执行，不消耗模型上下文。
- **中转根领取锁**：daemon 派工前领取中转根，与交互式会话的 `ghc claim` 共用一把锁；同一宿主机上同一 `dataDir` 的 daemon 视为同一持有者，重启与 `resume` 后继续持有。已被他人占用时，daemon 立即交给主席位核实：持有者已结束就接管，仍在工作就继续等待，满 `queueWaitStallTimeoutSeconds` 后再核实一次。接管之前不派其他席位、不改动对方的合并队列标签，`status` 给出持有者；daemon 每 `recomputeIntervalSeconds` 重查一次，对方释放后自动领取并继续。`pause` 与等待外部前置时保留锁，`stop` 与树完成时释放；释放失败时记录 `claim_release_failed` 事件。`run --once` 不领取。
- **席位**：`deliver` 实现交付 PR（含交付 PR 冲突解决），`review` 对交付 PR 只审 diff 并紧扣原 issue 功能要求（不查 diff 外既有代码、不提非功能挑刺），对中转阶段发布的最新证据包只读审查提出者的真实操作自证是否成立、内容是否齐全、能否体现目标达成（不核对来源真伪），`conflict_fix` 在冲突的中转分支执行 `git rebase origin/<base>`、保留双方改动、跑本地验证，多仓中转根交接前复核持锁标签并报告是否丢失，`ci_fix` 读中转 PR 的失败日志、为每个独立失败写修复 issue 并挂到中转根下（修复再走 `deliver`/`review` 合入中转分支），`env_prep` 在采证前疏通测试环境，`acceptance` 在中转分支 HEAD 的只读检出上采证。
- **采证前的环境疏通（`env_prep`）**：中转分支的每个 HEAD 在回放或采集证据之前派一次 `env_prep`，由它把测试环境恢复到该 HEAD 需要的状态，并以真实用户的入口确认可用。它使用只读检出，不采证、不改产品代码；产品缺陷登记为 issue，修复合入后在新 HEAD 上重新疏通。它交接时写的报告进入 `acceptance` 的首条提示，持有的 `:acceptance` 资源一直保留到采证结束。`acceptance` 发现环境不可用时调用 `tally_request_environment` 退回疏通，已采的证据保留；每次退回计为 `env_prep` 被卡一次。单 issue 的中转 PR 在疏通或采证期间与目标分支冲突时，当前席位随即停止，先解决冲突再采证，并记录 `evidence_outdated` 事件；issue 树的集成验收不受影响。
- **席位共享信息**：席位用 `tally_share` 留下后续席位用得上的事实。同一棵树内，同一角色的后续席位（包括处理其他 issue 的）能在首条提示和 `tally_seat` 中看到；`env_prep` 与 `acceptance` 互相可见，其余角色之间互不可见。单条最多 4000 字符，疑似含凭据时拒绝写入。首条提示列出最近 40 条，`tally_seat` 返回全部。树完成时汇总成评论发布到根 issue；发布失败时丢弃未发布的内容，并在 `stats` 的输出中列出失败原因。
- **主席位（`lead`）解决一切问题**：每棵树有一个主席位，席位与 daemon 自己解决不了的事都由它查明原因并处理，任务不会停下来等人。
  - 交给它的情况：席位升级、超时、反复失败或推送不了；重试与返工达到上限；等待超时；issue 树不合规、配置错误或连续读取 GitHub 失败；依赖成环；没有任何可执行的步骤；以及「编排顺序与等待」中的通知。
  - 它可以改正 issue 内容、新建 issue、调整依赖、修复推送不了的席位目录和运行环境，并用 `tally_direct` 给每个问题下达指示。指示清零该目标的阻塞与计数，并写进下一个 `deliver`、`ci_fix`、`conflict_fix`、`env_prep` 或 `acceptance` 席位的首条提示；`review` 席位只收到事实，不收到指示。还有问题没有决定或通知没有读过时，它的 `tally_submit` 被拒绝。
  - **接手单个步骤**：任一角色在同一目标的同一步骤被卡满 3 次后，`conductor` 直接派主席位做这一个步骤。
    - 计为被卡一次的情况：席位升级（含超时和崩溃）、启动失败、成果推送不了、交接后仍需同一角色重做、交付 PR 被审查退回（计入 `deliver`）、证据被审查退回（计入 `acceptance`）、测试环境被退回（计入 `env_prep`）。暂停、让出资源和等待外部前置不计。主席位的指示不清零次数，步骤完成或 `retry` 才清零。
    - 接手使用主席位的 harness 和全新会话，检出、工具与资源仍是该角色的，并占用一个 `maxConcurrentSeats` 名额。首条提示和 `tally_seat` 含程序生成的工作范围（目标、可改的分支、可用工具、完成条件）、下一步交给谁，以及前几次被卡的原因。
    - 步骤完成后流程回到正常角色。`review` 同样可以接手，包括审查主席位自己接手完成的工作。
    - 接手后仍没做成时，该目标交回主席位的问题列表，决定之后再由它接手。成果推送不了时先由主席位修好目录，再接手。
  - 处理问题列表时，它在独立于 `maxConcurrentSeats` 的名额中运行，检出只读，不写产品代码，不降低 issue 的结果要求。同一批问题没有变化而再次交给它时，间隔从 60 秒起逐次加倍，最长 30 分钟；第 3 轮起每轮发出 `lead_stuck` 告警，任务继续运行。
  - 同一棵树的其他 issue 照常推进。只有用户执行 `pause` 或 `stop` 才会让任务停住。
- **有界收敛、资源互斥与外部前置等待**：以下上限都是交给主席位的条件；该步骤已由主席位接手时，按上文的接手规则处理，不再受席位步骤的次数上限约束。同一中转 HEAD 指纹上的同一步（席位、回放、发布、开关事务、落盘）连续 `maxRunsWithoutProgress` 次没有推进；交付 PR 的 review 与证据审查各按不同的 FAIL 结论计数，超过 `maxReviewCycles`；CI 修复按中转分支不同的失败 HEAD 计数，达到 `maxCiFixCycles`；验收返工按 `maxAcceptanceCycles`（默认 `4`）、独立 `bug` 根按 `maxBugAcceptanceCycles`（默认 `3`）、同仓动态发现返工按 `maxDynamicFindingsPerRepo`（默认 `3`）硬熔断，触发 `acceptance_circuit_broken` 并自动释放未提交 2PL 锁。另按阈值发射 `dynamic_findings_warning`、`repeated_repo_rework_warning`、`resource_hold_warning`（默认 `warnResourceHoldSeconds: 3600`）软告警。共享资源可声明为独占（`<name>:acceptance`）或共享（`<name>:acceptance-shared`）：共享使用者可以同时采证，独占使用者单独使用；资源空出并轮到共享使用者时，正在等待的共享使用者一起开始；同一棵树两种都声明时按独占。共享使用的席位只在自己的隔离实例内操作，要改动公共部分时先用 `tally_acquire_resource` 换成独占。资源空出时先给谁，见「编排顺序与等待」。共享资源锁支持 `repoResources` 默认映射、跨池作用域一致性校验（禁止同资源名混用 `:acceptance` 与 `:transit`/`:whole`）、进入持锁阶段前在 `pool.lock` 下 0ms 同步租约预检、`paused_for_resource` 放锁与唤醒 `reservations` 软预留防截胡、`$TALLY_SEAT_ID`/`$TALLY_AGENDA_ROOT`/`$TALLY_HELD_RESOURCES` 围栏注入以及 `tally_acquire_resource` 运行时补锁逃生门。席位空闲超过 `seatIdleTimeoutSeconds` 时中止并恢复原会话，活跃工具执行期采用 `seatToolTimeoutSeconds`（默认 `1800` 秒），单席位总墙钟上限为 `seatMaxRuntimeSeconds`（默认 `7200` 秒）；`waiting_ci`/`waiting_mergeable` 停滞超时为 `waitStallTimeoutSeconds`（默认 `1200` 秒），`waiting_merge_queue` 停滞超时为 `queueWaitStallTimeoutSeconds`（默认 `7200` 秒）。`queue add` 预检 issue 树，并提示仍开放且未入队的前置。席位发现外部上游缺陷时经 `tally_file_upstream_issue` 立项（可选 `resources` 自动写回正文 `<!-- tally-conductor -->`），经 `tally_wait_upstream` 登记等待。每个 daemon 启动时把自己登记进调度池，因此崩溃或等待中的任务都由 `pool` 重新启动。`stop`、出现新的未决问题与资源让出（`paused_for_resource`）会释放所有未提交（带 `merge-queue: preparing`）的事务锁而不中止已提交事务；用户执行 `pause` 时保留锁以便 `resume` 继续。
- **编排顺序与等待**：树内 issue 的先后和等待关系由主席位决定，`conductor` 把所有树的编排合成一张图来求解。
  - **提交**：主席位用 `tally_order` 提交 issue 的先后、谁等谁、从哪一步开始等，以及给席位的说明；前置可以是本树、其他树或其他仓库的 issue，运行中随时可改。每棵树首次启动时先请主席位编排，它交接之前，还没有 PR 的 issue 不开工；只有一个 issue 且已有 PR 或已合入中转分支的树不请它编排。
  - **先定做法**：主席位编排时确认每个 issue 的做法是否已经确定。正文、引用的决策或现有代码与设计文档已经写明的直接放行；没有写明，而且不同选择会改变用户看到的结果、接口、契约或数据库结构的，由主席位选定并写回 issue 正文；只影响内部写法的留给实现席位。
  - **等待的来源**：issue 正文 `## 依赖关系` 的 `- Depends on:`（只写真实的行为前置）、`queue add --after`（对整棵树生效）、席位的 `tally_wait_upstream`（中转阶段的席位登记的对整棵树生效，记在根 issue 名下），以及主席位提交的等待。执行期的排程只留在 `conductor`，不写进 issue。前置是否完成以 GitHub 为准：树内 issue 合入中转分支、其他 issue 关闭即完成；已完成的前置不影响优先级，也不参与成环。
  - **从哪一步等**：`implement`（开始实现前）、`merge`（交付 PR 合入中转分支前）、`evidence`（取合并队列锁与采证前）、`land`（落盘默认分支前）。所选步骤之前的工作照常进行；主席位没有决定时，普通 issue 从 `implement` 等，总体验收 issue 从 `evidence` 等。新加的等待不打断正在运行的席位，等待期间不占未提交的事务锁。中转 PR 已提交合并队列或正在落盘时，等待拦不住落盘：主席位此时提交的等待会被拒绝，其他途径新增的等待在通知中注明。
  - **通知主席位**：出现主席位没有决定过的前置时通知它，写明等谁、对方做到哪一步、信息来源与时间；某个 issue 在一个步骤上的前置全部完成时，通知受影响的每棵树的主席位各一次，还差一个就不通知。daemon 重启后，没有处理完的通知继续送达，处理过的不再重复。
  - **成环**：会形成环的提交被拒绝并返回环路；由 issue 正文等其他途径形成的环，交给环上每棵树的主席位解开。
  - **先给谁**：资源或名额空出时，依次看是否加急、它后面还排着多长的未完成链、有几棵树在等它、等了多久。等待者的加急与链长会传给挡住它的树。运行中的树不被抢占。
  - **独占与共享**：独占使用者还进不去时，后来的共享使用者可以先用；任何等待者最多被后来者越过 3 次，之后与它冲突的新使用者都排在它后面，它也按加急树的名额上限启动。
  - **停着的树**：没有可做的步骤时，daemon 释放未提交的事务锁并退出，树进入 `waiting_external_deps`，不占名额；前置完成（含 `issues.closed` webhook 与 `queue tick`）、出现新的前置或成环时由 `pool` 重新启动。只为通知主席位而启动的树不需要也不占用共享资源；主席位连续失败时，它在重试间隔内退出并让出名额，到时再启动并重发通知。`status` 列出每条等待，`queue ls` 列出原因与被越过的次数。
- **独立 daemon 与暂停恢复**：通过 `tally-conductor` 前台运行或后台常驻，按 issue 树为单位在 `<dataDir>/agendas/<agendaId>/` 独立持久化启动参数与状态机进度；`pause`（单树或 `--all`）优雅暂停并可在超时或 `--force` 下强杀 daemon 及全部席位子进程树，清理 `omp` 席位的临时 worktree、停止遗留的 dim App Server 后保存 `paused` 状态（保留的席位目录不动，见下文）；`resume`（单树或 `--all --max-parallel N`）从持久化状态机进度恢复；一棵树完成后（`completed`）先发布席位共享信息的汇总，再永久删除该树的全部持久化记录、worktree、保留的席位目录与 session 目录。`tally-launcher` 提供本机启动链接（`http://127.0.0.1:47591/<owner>/<repo>/issues/<N>`）与 GitHub App webhook（webhook 不会唤醒已 `paused` 的树）。
- **跨仓库工作目录、工作区配置与隐藏元信息**：除 CLI 参数（`--workspace`、`--env`、`--harness`、`--prompts-dir`、`--resource`）与全局 `~/.config/tally/conductor.yml` 默认值外，支持工作区级 `<workspace>/.tally/conductor.yml`（仅允许工作区级字段：`env`、`repos`、`promptsDir`、`harness`、`autoReplayEvidence`、`repoResources`、`environments`，显式拒绝 `dataDir` / `launcher` / `notifications` / `gateway` 等宿主机字段）以及在 issue 正文中用隐藏 HTML 注释 `<!-- tally-conductor ... -->` 声明 `workspace`、`repos`、`env`、`harness`、`promptsDir`、`autoReplayEvidence` 与执行期资源锁 `resources`（`ghc lint` 自动忽略；行为前置依赖只写在 `## 依赖关系` 的 `- Depends on:` 中，隐藏元信息显式拒绝 `after`）。配置优先级固定为 `DEFAULT_POLICY < ~/.config/tally/conductor.yml < <workspace>/.tally/conductor.yml < issue <!-- tally-conductor --> < CLI 参数`。其中 `autoReplayEvidence` 与 `resources` 资源锁完全正交：开启时 daemon 在持锁前提下自动回放过期的 `ghc ev run` 记录，关闭（`autoReplayEvidence: false`）时跳过裸回放直接交由 `acceptance` 席位执行。指定 `workspace` 后，每个席位在独立 worktree 父目录内安全软链兄弟仓库与根级 `AGENTS.md`；多仓树 `ci_fix` 自动切入失败 PR 所在仓库，`acceptance` 与 `replay_evidence` 自动准备全部中转分支 companion checkout 并绑定 worktree 路径与环境。`tally-conductor ls`/`status` 与 `tally-launcher status` 通过零子进程 `codeRev` 检查运行中进程与磁盘检出的版本漂移。
- **离屏 Webhook 告警推送**：在宿主机 `~/.config/tally/conductor.yml` 配置 `notifications` 后，驻留 `tally-launcher` 以零子进程方式增量监听 `<dataDir>/agendas/*/events.jsonl`（启动时游标定位至既有文件末尾，不重放历史事件；捕获 `lead_stuck`、`seat_unpublished`、`acceptance_circuit_broken`、`wait_stalled`、`resource_hold_warning`）、池调度 `dependency_cycle` / `error` 动作以及可选定时 `scanInFlightRadar` 在途异常，在 `coalesceWindowSeconds` 窗口内合并同类突发告警、在 `cooldownSeconds` 冷却期内去重，并附带 `X-Request-ID` 与可选 HMAC-SHA256 V2 签名头（`X-Webhook-Timestamp`、`X-Webhook-Signature-V2`，密钥从 `secretEnv` 指定的环境变量读取）向 `webhookUrl` 发送 HTTP POST JSON。
- **席位 Harness**：支持 `omp`、`agy`、`dim`，七个席位角色都可以使用其中任一个，写其他名称时配置报错并列出这三个。新增 harness 时，在 `HarnessSpec` 中加一种配置，在 `conductor/src/harness/` 下加一个模块，并在该目录的登记表中加一项。隔离工作树统一由 `conductor` 经 `worktrees.prepare` 预建（检测到 `ovnfs` 时优先 `ovnfs new/rm`，否则调用 `omp worktree add` 执行 copy-on-write 克隆与 `post-checkout` 钩子，并安全软链工作区兄弟仓库与根级 `AGENTS.md`）。
  - `omp` / `omp:<profile>`（默认 `omp:tally`）：通过 `omp --profile <name> --mode rpc` 直接在预建隔离工作树内启动，固定使用 `--session-dir <dataDir>/sessions/<agendaId>` 保存会话（`reopen` 直接通过 `--resume <sessionFile>` 恢复，不泄漏到全局 `~/.omp` 会话目录），进程 stderr 落盘至 `<dataDir>/sessions/<agendaId>/<seatId>.stderr.log`；其余行为由 profile 决定，可自行在 profile 内定制。要让席位派出的子代理也收到工作区与仓库的指令文件，profile 需在 `disabledProviders` 中关闭 `agents-md` 与 `claude-md`，并在 `extensions` 中加载 `repo-rules` 扩展。
  - `agy`：连接本机 `agy acp`，使用 `agy` 自己的登录，零改动 `~/.gemini`。
  - `dim`：连接本机 `dim` 命令（可用环境变量 `OAR_DIM_BIN` 指定其他路径）。每个席位目录在 `<dataDir>/dim/` 下有自己的 dim home，不读写 `~/.dimcode`；`dataDir` 过长、使其中的套接字路径超出系统上限时拒绝启动；席位命令能看到席位环境变量，看不到网关 token。
  - 所有 harness 的席位都收到配置中的 `env` 以及 `TALLY_SEAT_ID`、`TALLY_AGENDA_ROOT`、`TALLY_HELD_RESOURCES`，会话重开时按当时持有的资源重新取值。
- **模型接入**：三种 harness 都可以用 `model` 与 `effort` 指定模型和推理强度，省略时使用各自的默认值。
  - `omp`：模型、供应商、登录与回退链都由 omp 自己的配置（profile 与目标仓库的 `.omp/`）决定，`conductor` 不改写也不限制。`model` 与 `effort` 原样传给 `omp --model` 与 `--thinking`，`model` 可以是 `<provider>/<model>` 或 `@<角色>`；请求失败时换用的模型写在 omp 配置的 `retry.fallbackChains`。
  - `agy`：`model` 与 `effort` 填 `agy` 提供的模型和推理强度，例如 `gemini-4-hydrogen` 与 `high`。
  - `dim`：经全局配置 `gateway` 指定的本机 omp auth gateway 请求模型，不使用自己的登录。`conductor` 每次打开会话时从 `gateway.tokenFile` 读取 token，不把它写进命令行、配置文件、日志、状态或事件。网关不可达、拒绝 token，或所需模型不在网关清单中时，拒绝启动该席位并给出原因。`model` 填网关模型清单中的 id，默认 `anthropic/claude-sonnet-5-6`；`effort` 默认 `low`，可取 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。
- **可写席位必须提交并推送**：`deliver` 与 `conflict_fix` 在自己的分支上工作，成果只经远端分支交接。
  - `tally_submit`、`tally_open_pr`、`tally_wait_upstream` 以及会让席位让出的 `tally_acquire_resource`，在生效前由 `conductor` 提交 worktree 内剩余的全部改动（仓库 git 钩子照常运行，提交说明取 `summary`）并推送到该分支，历史改写后同样推送；远端有该席位尚未纳入的提交时拒绝推送；曾推送过的远端分支已不存在（通常是 PR 已落盘或关闭）时不重新创建，还有新改动则返回失败；仓库默认分支从不直接推送。失败时工具返回原因且不产生其他效果，席位修正后重新调用。`tally_escalate` 同样先尝试，失败也接受升级。
  - 席位因暂停、停止、超时、崩溃或升级而结束后，daemon 立即提交并推送剩余改动；daemon 启动、`pause`、`stop`、树完成以及从池中移除已关闭的 issue 时，对遗留目录同样先推送再清理；向同一仓库的同一分支派工前也先推送各目录中的遗留改动，任务改用另一分支时先把旧改动推送到原分支。该分支上已有运行中的席位时拒绝再启动一个。
  - 推送不了时（例如钩子失败、未完成的 rebase、远端拒绝、网络不可用）保留该目录，记录 `seat_unpublished` 事件并交给主席位，内容含目录、分支、原因与处理办法；推送成功之前，该分支不派给其他 harness 或其他目录。目录与对话都保留的席位（`agy`、`dim`）在主席位下达指示后回到原目录继续原对话，首条提示说明推送不了的原因，修正后照常经 `tally` 工具提交并推送。`omp` 席位以及目录或会话已不存在的席位不能继续，由主席位在该目录内修正原因、提交并推送，再下达指示。
- **保留的席位目录与继续对话**：`agy` 与 `dim` 席位结束后保留 `<dataDir>/seats/<agendaId>/` 下的工作目录。同一目标的同一角色在同一仓库以同一 harness 再次派工时，在原目录继续原对话（只改 `model` 或 `effort` 不影响继续）；不同角色之间不共用对话。`omp` 席位每次派工都新建 worktree 和对话，席位结束且成果已推送即删除 worktree；角色中途换用 `omp` 不影响之前保留的目录与对话，换回后继续使用。
  - 再次派工时，只读席位的检出移到所需提交并丢弃其中的改动；可写席位自己目录中的遗留改动先提交并推送，再移到所需提交；推送不了时原样保留，差异与原因写进首条提示。目录或会话已不存在时，在新目录开始新对话。目录无法更新时拒绝启动，目录与对话记录不变。
  - 目录在暂停、daemon 重启、资源让出以及 daemon 收到 `SIGTERM` / `SIGINT` 时保留，在树完成或执行 `stop` 时删除；`stop` 同时清除对话记录。工作无法推送到远端分支的检出不删除，`pause` / `stop` 的输出给出路径与原因；全部落盘后仍有这样的检出时，树不算完成，由主席位先处理这些改动。
  - dim 的 App Server 随席位结束而停止；daemon 启动、`pause` 与 `stop` 也会停止遗留的 App Server。停止失败时保留对应的 dim home；停止成功之前，同一目录的再次派工会被拒绝。
  - 席位进程或 App Server 停止失败、保留的席位目录或 dim home 删除失败时，记录 `harness_stop_failed` 事件，`pause` / `stop` 的输出（含 `--json`）给出原因，App Server 停止失败时附手动停止命令；树完成时的失败写入 `history.jsonl` 中该树的记录，并在 `stats` 的输出中列出。
- **Prompt 模板定制**：角色模板位于 `assets/prompts/{lead,deliver,review,review-evidence,ci-fix,conflict-fix,env-prep,acceptance}.md`（`review-evidence.md` 用于证据审查席位），可通过配置 `routing.promptsDir` 或 `--prompts-dir` 覆盖单个或全部模板。`deliver`、`ci_fix`、`conflict_fix`、`env_prep` 与 `acceptance` 模板统一禁止在 `tally_escalate` 中提出砍需求、拆结果、放宽断言或绕过未落地前置。

## 配置文件（`~/.config/tally/conductor.yml`）

```yaml
dataDir: ~/.local/state/tally-conductor
gateway:
  url: http://127.0.0.1:4000
  tokenFile: ~/.omp/auth-gateway.token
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
  routing:
    default: omp:tally
    roles:
      review:
        kind: agy
        model: gemini-4-hydrogen
        effort: high
      ci_fix: dim
      acceptance:
        kind: dim
        effort: medium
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
 environments:
   env-a:
     probe: ./scripts/env-load.sh env-a
     maxLoad: 8
     minMemoryFreeMb: 4096
     minDiskFreeMb: 20480
     timeoutMs: 5000
 ```
 
 `environments` 为每个候选环境配置探针：`probe` 是在 `sh -c` 下执行的只读命令，标准输出返回 JSON `{ "online": true, "load": 1.2, "memoryFreeMb": 6000, "diskFreeMb": 30000 }`；`online: false`、非零退出、超时或缺少配置都视为不可用。`load`、`memoryFreeMb`、`diskFreeMb` 分别与 `maxLoad`、`minMemoryFreeMb`、`minDiskFreeMb` 比较，通过后按余量正常化求和，选择得分最高的候选（同分按声明顺序）。`timeoutMs` 省略时为 5000。
 
 `gateway` 供 `dim` 席位使用，只能写在这份全局配置中，只接受 `url` 与 `tokenFile`，示例中的值就是默认值；token 本身不写进配置。

harness 可以写成字符串 `omp`、`omp:<profile>`、`agy`、`dim`，或写成对象：`{kind: omp, profile, model, effort}`、`{kind: agy, model, effort}`、`{kind: dim, model, effort}`，除 `kind` 外的字段都可省略。`policy.routing.default` 与 `policy.routing.roles.<角色>`、工作区配置和 issue 隐藏元信息的 `harness`，以及 `run` / `start` / `queue add` 的 `--harness`（对象写成 JSON）都接受这些形式。工作区、issue 与命令行的设置只替换默认 harness，`routing.roles` 中单独指定的角色不受影响。

### 工作区级配置（`<workspace>/.tally/conductor.yml`）

当任务解析出 `workspace` 时，若存在 `<workspace>/.tally/conductor.yml`，`conductor` 会自动加载其中的工作区级覆盖（文件不存在时静默跳过；显式拒绝 `dataDir`、`launcher`、`notifications`、`gateway` 等宿主机字段）：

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

多个可互换的环境用 `|` 声明为一组资源，例如 `env-a|env-b:acceptance` 或 `env-a|env-b:acceptance-shared`；候选按 `environments` 中各自的实时负载选择，只占用选中的一个，离线或超过阈值的候选不参与选择。issue 或命令行单独指定组内某一个环境时只使用该环境，覆盖工作区默认的任选组；只写一个资源名时仍是原来的独占、共享或整树资源。分到的环境记录在队列条目（`granted`）与席位环境变量 `TALLY_HELD_RESOURCES` 中，重试、恢复与重启后沿用；席位确认环境不可用时释放它并改选其他候选，全部候选不可用时排队并写明原因。
 
 `autoReplayEvidence` 默认为 `true`（仅由显式配置控制，不会被 `resources` 资源锁静默覆写）；当某项目的采证前置步骤无法纳入 `ghc ev run` 独立重放时，可在 `<workspace>/.tally/conductor.yml` 或 issue `<!-- tally-conductor -->` 中显式设为 `false`。

## 常用命令

```bash
cd conductor && bun install

# 前台运行或后台启动独立 daemon；--once 只对照 GitHub 推导一次并保存状态
bun src/runtime/cli.ts run owner/repo#123
bun src/runtime/cli.ts run owner/repo#123 --once --json
bun src/runtime/cli.ts start owner/repo#123 --workspace /path/to/workspace --harness omp:tally
bun src/runtime/cli.ts start owner/repo#123 --harness '{"kind":"dim","effort":"medium"}'

# 暂停（单树或全部；--force 立即强杀进程树）与恢复（支持 --max-parallel）
bun src/runtime/cli.ts pause owner/repo#123
bun src/runtime/cli.ts pause --all --force
bun src/runtime/cli.ts resume owner/repo#123
bun src/runtime/cli.ts resume --all --max-parallel 2

# 已停止/暂停的 agenda：清除未决问题与重试计数后重新启动
bun src/runtime/cli.ts retry owner/repo#123

# 查看、统计、读日志与停止（stop 会删除保留的席位目录并清除对话记录）
bun src/runtime/cli.ts ls
bun src/runtime/cli.ts status owner/repo#123
bun src/runtime/cli.ts stats --since 7d
bun src/runtime/cli.ts logs owner/repo#123
bun src/runtime/cli.ts stop owner/repo#123 --force

# 安装与管理本机 LaunchAgent 启动器（macOS）
bun src/launcher/cli.ts install
bun src/launcher/cli.ts status
bun src/launcher/cli.ts uninstall
```
