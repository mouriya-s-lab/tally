---
name: tally-pr-testable
description: 纯可测试面代码 PR（cli/service/library/data，且仓库有 test 检查）：免 ghc ev 证据包，由随 PR 提交的真实行为/集成测试证明每条结果，配标准 PR 实现说明模板与重试评论。
disable-model-invocation: true
---

# tally-pr-testable：纯可测试面代码 PR

适用于 **issue 影响范围全为可测试面（`cli`、`service`、`library`、`data`）且目标仓库有 `test` CI 检查**的 PR。**本路径完全不需要采集或发布 `ghc ev` 证据包**（若含 `gui`/`iac`/`agent-config` 任一面或仓库无 `test` 检查，改走 `../tally-pr-evidence/SKILL.md`）。

## 1. 行为测试证明要求

- PR 上名为 `test` 的检查为 `success` 时，每条预期结果由**随本 PR 提交的行为或集成测试**证明：
  - 驱动真实入口或真实本地依赖（CLI、HTTP 接口、控制面、真实本地存储等），按 issue 声明的「测试形态」运行；
  - `[改]`、`[新]`、`[删]` 对应的测试必须**去掉本次改动即失败**；`[保持]` 由覆盖该路径的测试守着；
  - mock、stub、只固定内部实现或照抄实现的测试不算证明。
- 在 PR 正文 `## 实现说明` 中**逐条写明每条预期结果对应的测试文件与用例名**，让 reviewer 直接按路径审读。

## 2. 标准 PR 正文模板

```markdown
Closes <owner>/<repo>#<N>

## 摘要

<1–3 句改动结果。>

## 实现说明

<只写实际相关的项，不复制 issue 的 Why，不逐文件复述 diff：>
- **机制**：改在哪个责任单元、用了什么机制、怎样消除 issue 写明的原因而非只压症状；附关键文件 + 符号。
- **测试**：每条预期结果（结果 1..K）对应的测试文件与用例名，以及驱动的真实入口。
- **不变边界**：改动只作用于部分人群/入口/状态时，写明不受影响方靠哪个符号、分支或类型守住（对应 `[保持]` 标编号）。
- **契约**：维护或消费的契约落在哪个符号，确认未在本地扩展或重定义。
- **切换**：同步迁移的调用方、删除的旧路径与兜底；未迁移项写原因与承接 issue。
- **阅读入口**：diff 含中心逻辑与机械改动时指明核心改动位置。
- **实现选择与偏离**：单元内方案取舍；比较过 2+ 方案的写分叉/裁决/依据/被否方案及理由；会改观察结果或跨单元契约的偏离禁止在 PR 自行放行。
- **未验证与风险**：未覆盖路径或推断而未观察的行为如实标出。
```

- 正文**不写证据、日志、截图或仓库检查段**（`ghc lint <PR>` 会报 error）。
- base 分支：独立 issue 合默认分支；树内 child 合缓冲分支 `tree/<树根 owner>-<树根 repo>-<树根编号>`。

## 3. 创建、校验与重试评论

```bash
git push -u origin <branch>
gh pr create --repo <owner>/<repo> --base <base> --title "<中文标题>" --body-file <body-file>
ghc lint <PR>
```

- 确认 `ghc lint <PR>` 退出码 0、diff 单一连贯且实现说明与当前 HEAD 一致即可送 `../review-pr/SKILL.md`（若跑 `ghc ev publish <PR>`，它只会提示无需证据包）。
- **FAIL 后重试**：续用原分支与 PR，一次修完并同步更新 PR 正文的实现说明，再发重试评论：

```markdown
## 重试意图

本次重试处理 <review comment URL>，续用 <issue 链接> 的现有 branch / PR。
计划动作：<收窄的改动或契约更正>

## 实现变化

<本次重试改变了哪些不变边界、机制、测试、契约或切换，正文已同步；未改实现写「无」。>
```
