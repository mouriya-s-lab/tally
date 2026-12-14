# conductor (`tally-conductor`)

`conductor` 是 `tally` 的专属独立 daemon issue 处理器，直接 import `skills/gh-contract/src/contract/` 契约层，无终端 pane 依赖、无凭据托管，负责把单 issue 或 issue 树自动推进到落盘默认分支。

## 能力边界

- **直接绑定 `ghc` 契约**：通过同仓 TypeScript 直接 import 读取 DAG、检查证据与 review 结论、执行 `ev replay` / `ev publish`、发布 `gate header` 与执行 `land`，不重复实现规则。
- **三类状态机**：独立管理单 issue（`Item`）、树内总体验收（`Integration`）与树关闭（`TreeClosure`），确定性操作（自动回放过期 `run` 证据、发布证据包、生成 review 首行、落盘）由 daemon 直接执行，不消耗模型上下文。
- **独立 daemon**：通过 `tally-conductor` 前台运行或后台常驻；`tally-launcher` 提供本机启动链接（`127.0.0.1:47591`）与 GitHub App webhook，直接拉起 detached daemon。
- **双 Harness（零凭据介入）**：
  - `omp`（默认 `omp --profile tally`）：通过 `omp --profile <name> --mode rpc` 直接作为子进程驱动，使用原生全默认 profile，不安装重插件、不读写凭据，便于后期自行在 profile 内定制。
  - `agy` / `oar:antigravity`：经 `@botiverse/oar` 连接本机 `agy acp`，零改动 `~/.gemini` 与本机默认设置，仅附加无凭据 loopback MCP URL。
- **Prompt 模板定制**：角色模板位于 `assets/prompts/{deliver,review,integration}.md`，可通过配置 `routing.promptsDir` 或 `--prompts-dir` 覆盖单个或全部模板。

## 配置文件（`~/.config/tally/conductor.yml`）

```yaml
dataDir: ~/.local/state/tally-conductor
policy:
  maxConcurrentSeats: 3
  recomputeIntervalSeconds: 60
  maxReviewCycles: 3
  maxReplayAttempts: 2
  maxCiFixCycles: 3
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

# 前台运行或后台启动独立 daemon
bun src/runtime/cli.ts run owner/repo#123
bun src/runtime/cli.ts start owner/repo#123 --harness agy

# 查看、停止与读日志
bun src/runtime/cli.ts ls
bun src/runtime/cli.ts status owner/repo#123
bun src/runtime/cli.ts logs owner/repo#123
bun src/runtime/cli.ts stop owner/repo#123

# 安装与管理本机 LaunchAgent 启动器（macOS）
bun src/launcher/cli.ts install
bun src/launcher/cli.ts status
bun src/launcher/cli.ts uninstall
```
