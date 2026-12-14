# 外部观察面 PR、无 `test` 回退与总体验收采证

适用：含 `gui`/`iac`/`agent-config` 任一外部面（每外部面至少 1 条结果经 `ghc ev` 观察，其余可测试面仍走 `test`）、无 `test` 仓回退，或树总体验收。按实际涉及的面顺读对应细则：

| 证明面 / 场景 | 细则 |
|---|---|
| `gui`（Web / Tern / TUI 截图） | [face-gui.md](face-gui.md) |
| `iac`（有序 `preview → apply → readback`） | [face-iac.md](face-iac.md) |
| `agent-config`（真实加载本分支配置的会话） | [face-agent-config.md](face-agent-config.md) |
| 无 `test` 仓回退 或 树总体验收 e2e | [face-fallback.md](face-fallback.md) |

## 采证纪律

1. **先提交再采证**：工作区必须干净；先跑 `ghc ev plan <issue>` 确认每条结果的模板与步骤。
2. **对照现场，按型采证**（只在改动后检出上采集，对照 issue `## 现场`）：`[改]` 原入口同输入新读数；`[新]` 新入口及全部 variant；`[删]` 原入口拒绝/缺席且「不应残留」查不到；`[保持]` 路径上保持原样。一次合并多条用 `--result N,M`，但不同类型需分开采或显式 `--kind`；多面 issue 加 `--face`。
3. **`--shows` 与 `--quote`**：`--shows` 写具体读数或画面区域（不写「功能正常」）；`ghc ev run` 的 `--quote` 必须原样出现在输出里，且 **`ghc ev run` 会当场扫描疑似凭据，命中直接拒存退出 2**（换成不打印凭据的命令重采）。
4. **证据边界**：经真实入口观察，不交一次性取证脚本/mock/stub/构建与 lint 输出；不手写输出。观察不到时分清原因：仅观察方式不对则在 PR 内直接换入口重采；结果本身不成立或本层无入口转 `../../delivering-issues/references/contract-gap.md`。
5. **代码/HEAD 变动后的复用与回放**：`ghc ev check` 支持 L0/L1/L2 等价（相同 tree、`patch-id`/`patch-id -U0` 等价或仅改文档不失效；本地未推送会提示先 `git push`）。确需重采时，先跑 **`ghc ev replay <issue|PR> --stale-only`** 自动按序重跑过期 `run` 记录，仅人工补采 `attach` 截图或措辞已改的项。

## 标准 PR 正文、发布与重试

PR 正文使用标准结构（第一行 `Closes <owner>/<repo>#<N>`，`## 摘要` 1–3 句，`## 实现说明` 写清机制、可测试面对应测试文件与用例名、不变边界、契约与切换、实现选择与未验证风险；不贴日志/截图）：

```bash
ghc ev check <issue>        # 退出码 0 才开 PR
git push -u origin <branch>
gh pr create --repo <owner>/<repo> --base <base> --title "<中文标题>" --body-file <body-file>
ghc lint <PR>
ghc ev publish <PR>         # 总体验收 issue 跑 ghc ev publish <总体验收 issue>
```

`FAIL` 后续用原分支与 PR，提交后 `ghc ev check <PR>` → `ghc ev replay <PR> --stale-only`（必要时补采手动项）→ `ghc ev publish <PR>`，发重试评论：

```markdown
## 重试意图

本次重试处理 <review comment URL>，续用 <issue 链接> 的现有 branch / PR。
计划动作：<收窄改动、契约更正或换用观察方式>

## 实现变化

<本次改变的不变边界、机制、契约或切换，正文已同步；未改实现写「无」。>

## 证据

HEAD <sha> 的证据包 <ghc ev publish 输出的 comment 链接>。
```
