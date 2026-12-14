---
name: tally-pr-evidence
description: 外部观察面 PR（gui/iac/agent-config）、无 test 检查仓回退与树总体验收采证：按面读取对应细则、先提交再 ghc ev run/attach、--shows 与 --quote 校验、ghc ev check/publish 与标准 PR 模板。
disable-model-invocation: true
---

# tally-pr-evidence：外部面 PR、无 `test` 回退与总体验收采证

适用于以下三类必须经 `ghc ev` 交付运行证据的场景（纯可测试面且有 `test` CI 的 PR 走 `../tally-pr-testable/SKILL.md`）：
1. issue 影响范围包含 `gui`、`iac`、`agent-config` 任一外部观察面（每个外部面至少一条结果经 `ghc ev` 观察，同时含可测试面时其余结果仍可由 `test` 证明）；
2. 目标仓库没有 `test` CI 检查（全部结果回退到 `ghc ev`）；
3. 树的总体验收 issue（全部功能结果在缓冲分支当前提交经 `ghc ev` 采集，不复用 child 证据）。

## 1. 先按命中的面读对应细则（只读实际涉及的面）

| 场景 / 证明面 | 必读细则 |
|---|---|
| `gui`（Tern / Web / TUI 界面截图） | [face-gui.md](references/face-gui.md) |
| `iac`（OpenTofu / Ansible / CI / 部署） | [face-iac.md](references/face-iac.md) |
| `agent-config`（skill / prompt / rule / agent 定义） | [face-agent-config.md](references/face-agent-config.md) |
| 无 `test` 仓回退 或 树总体验收 e2e | [face-fallback.md](references/face-fallback.md) |

## 2. 通用采证纪律与防踩坑

1. **先提交再采证**：工作区有未提交的 tracked 改动时 `ghc ev run/attach` 会拒绝保存；先跑完本地构建/lint/测试并提交，再在干净提交上采证。
2. **先看计划**：运行 `ghc ev plan <issue>` 核对每条结果的类型、面与步骤。
3. **按结果类型对照现场**（改动前现场就是 issue 的 `## 现场`，只在实现后的检出上采集）：
   - `[改]`：经原入口、同输入观察改动后的新读数，对照现场那一幕；
   - `[新]`：经新入口观察新能力；逐个写了 variant 的每个都要观察到；
   - `[删]`：经原入口观察拒绝/缺席，且「不应残留」查不到；
   - `[保持]`：经被改代码路径观察它与现场一致。
   - **防踩坑**：一次命令同时证明多条结果用 `--result N,M`，但**不同类型（如 `[改]` 与 `[新]`）不能混在同一次未指定 `--kind` 的调用里**——分开采集或显式传 `--kind`；多面 issue 用 `--face <面>` 指明。
4. **`--shows` 与 `--quote` 铁律**：
   - `--shows` 用一句话写明 reviewer 读哪一行/哪块区域/哪个数（「第 3 行 `status: rejected`，exit 2」），**不写空泛结论**（「功能正常」）。
   - `ghc ev run` 的 `--quote` 必须**原样逐字**出现在命令输出里（找不到直接不保存、退出 2）；先用短探针确认输出精确片段，再跑 `ghc ev run`，避免因引文不匹配反复重跑重型命令。
5. **证据成立边界**：必须经真实入口观察；一次性取证脚本、mock、stub、driver 输出不进记录；构建与 lint 不进证据包（走 PR checks）；不手写输出、不挪用别次结果；**PR 正文不贴日志或截图**；发现疑似凭据 `ghc ev publish` 会拒绝，换成不打印凭据的命令重采。
6. **观察不到时**：
   - 仅观察方式不对 → 直接在 PR 内换入口/输入重采，不改 issue；
   - 结果本身与事实不符或本层无入口 → 不迁就实现改结果，转 `../tally-contract-gap/SKILL.md` 处理，该条如实缺失，其余照常采集。

## 3. 创建 PR、发布证据包与重试

标准 PR 正文模板（`Closes` + `## 摘要` + `## 实现说明`）与 `../tally-pr-testable/SKILL.md` 相同（不含证据/日志/截图段；同时有可测试面结果时照常写清对应测试文件与用例名）。

```bash
ghc ev check <issue>        # 退出码 0 才开 PR
git push -u origin <branch>
gh pr create --repo <owner>/<repo> --base <base> --title "<中文标题>" --body-file <body-file>
ghc lint <PR>
ghc ev publish <PR>         # 总体验收 issue 跑 ghc ev publish <总体验收 issue>
```

- **FAIL 后重试**：续用原分支与 PR，修完提交后跑 `ghc ev check <PR>`，**只重采报过期/缺失/无效的项**，再 `ghc ev publish <PR>`，发重试评论：

```markdown
## 重试意图

本次重试处理 <review comment URL>，续用 <issue 链接> 的现有 branch / PR。
计划动作：<收窄的改动、契约更正或换用的观察方式>

## 实现变化

<本次重试改变了哪些不变边界、机制、契约或切换，正文已同步；未改实现写「无」。>

## 证据

HEAD <sha> 的证据包 <ghc ev publish 输出的 comment 链接>。
```
