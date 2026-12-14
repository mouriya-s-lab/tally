---
name: tally-deliver-triage
description: 核查 issue 实时状态、无需代码直接关闭（已满足/重复/无效/越界/失效）、重开误关 issue，以及实现中途改判无需代码或拆分。
disable-model-invocation: true
---

# tally-deliver-triage：核查与无代码关闭

适用于「先核实 issue 问题是否仍存在、不存在直接关闭」，或交付前/实现中发现无需改代码、需要拆分或误关需重开的情形。

## 1. 无代码关闭（不建分支、不开 PR）

以下 5 种情形可不经 PR 直接关闭 issue，但**必须先在当前基准代码/真实环境取证**：

| 关闭类别 | 必须附带的证据 |
|---|---|
| `already-satisfied`（已满足） | 基准提交 `owner/repo@<sha>` 与真实复现/运行读回，证明原现场问题不再存在或预期结果已满足；关联已合并的 PR/提交链接（如有） |
| `duplicate`（重复） | 指向承载同一目标的规范 issue 或已合并 PR 链接 |
| `invalid`（无效） | 经真实入口或源码核实的反证，说明前提或现场不成立 |
| `out-of-scope`（不在范围） | 说明归属边界及承接 issue 链接（若有） |
| `moot`（失去意义） | 说明使原目标作废的上游变化、架构替换或退役事实（附提交/PR/issue 链接） |

操作步骤：
1. 用 `ghc fetch <issue> --checkout <检出>` 读清原现场、原始意图与预期结果。
2. 亲自在当前最新 `main`（或对应缓冲分支）验证全部预期结果或复现条件，留下可核验的命令、输出或读回事实。
3. 在 issue 上发布结论 comment（写明类别、核实基准 `owner/repo@<sha>`、取证事实与关联链接），然后关闭 issue（`gh issue close` 指定 `--reason completed` 或 `--reason "not planned"`）并读回确认 `CLOSED`。
4. 若它是树内 child，关闭后不影响其余 child；后续开 tree PR 时不再 `Closes` 已关闭的 child。

## 2. 误关重开与中途拆分

- **已关闭但既无合并 PR 也无关闭理由**：重新打开 issue（`gh issue reopen`），再按 `../delivering-issues/SKILL.md` 实时状态表重新分类。
- **实现中途发现需要拆分**：按 `../writing-issue/SKILL.md` 起草新 issue 并同步改写原 issue 的范围；树内新 child 用 `ghc template --role <角色> --scene <场景>` 起草，挂到树下并同步加入总体验收的组合对象与依赖。
