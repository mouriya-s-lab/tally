---
name: tally-deliver-tree
description: 交付单棵 Issue 树（单仓或跨仓）：建缓冲分支 tree/<root>、child 并行经 ghc land 合入缓冲分支、全 child 合入后采总体验收 e2e、组合缺陷挂修复 child、开 Tree PR 并经 ghc land --tree 落盘关闭整树。
disable-model-invocation: true
---

# tally-deliver-tree：Issue 树交付与 Tree PR 落盘

适用于交付一棵有树根、实现 children 与总体验收的 issue 树（单个 child 的切片、构建、单 PR 节奏同 `../tally-deliver-single/SKILL.md`，本 skill 规定树专属的缓冲分支、总体验收与 Tree PR 闭环）。

## 1. 状态流转

```mermaid
stateDiagram-v2
    [*] --> Buffer: 每个涉及的 repo 从默认分支建缓冲分支 tree/<root>
    Buffer --> Buffer: 就绪 child 并行交付，PR 经 ghc land 合入缓冲分支
    Buffer --> Integration: 全部实现 child 已合入缓冲分支
    Integration --> Buffer: 发现组合缺陷，另开修复 child 挂树
    Integration --> TreePr: 总体验收 e2e 证据包在缓冲分支当前提交采齐发布
    TreePr --> [*]: 逐仓开 Tree PR，ghc land <树根> --tree 落盘并读回全关
```

## 2. 缓冲分支与 child 并行交付

1. **缓冲分支名由 `ghc` 决定**：`tree/<树根 owner>-<树根 repo>-<树根编号>`。每个涉及代码的 repo 都从各自默认分支最新提交建该缓冲分支并推送。
2. **child 就绪与排批**：
   - 按树根依赖图与各 child 的 `Depends on` 判定就绪（上游已合入缓冲分支或无依赖）；
   - 同批就绪 child 仍按**文件集相交**分批并行（文件重叠先串行但不改 `Depends on`）；
   - **每个 child PR 的 base 必须是缓冲分支**（不是默认分支），经 `../writing-pr/SKILL.md` 与 `../review-pr/SKILL.md` 通过后只经 `ghc land <PR> --issue <child>` 合入缓冲分支。GitHub 不会在合入非默认分支时关闭 child issue，这是正常预期。
3. **交付期遇到设计缺口**：转 `../tally-contract-gap/SKILL.md` 裁决并把设计修正合入缓冲分支；已 `PASS` 且 patch 不变的 PR 照常落盘，受修正影响的新增改动另开 child。

## 3. 总体验收（树里唯一的 e2e）

全部实现 child 合入缓冲分支、且没有未合入的设计修正之后：
1. 在各涉及 repo 缓冲分支的**当前提交**上，按 `../tally-pr-evidence/SKILL.md`（及 `../tally-pr-evidence/references/face-fallback.md`）执行 `ghc ev run <总体验收 issue> --checkout <各 repo 检出>` 采集每条用户功能结果的真实 e2e 证据，**不复用 child 的证据**。
2. 跑 `ghc ev check <总体验收 issue>` 退出码 0 → `ghc ev publish <总体验收 issue>` 发布证据包。
3. **发现组合缺陷**：用 `ghc template --role <角色> --scene <场景>` 另开修复 child 挂到树下、加入总体验收的组合对象与依赖；修复 PR 经 `ghc land` 合入缓冲分支后，缓冲分支提交变化，`ghc ev check` 会标出过期项，在新提交上重采发布。

## 4. Tree PR 模板与 `ghc land --tree`

总体验收证据包齐全后，在**每个涉及的 repo** 开一个 Tree PR（head = 缓冲分支，base = 默认分支）。Tree PR 没有自己的实现说明、证据包和单独审查，合并前提由 `ghc merge-ready <树根> --tree` 校验。

```markdown
Tree <owner>/<repo>#<树根>

## 摘要

<1–3 句：这棵树交付了什么。>

## 关闭

Closes <owner>/<repo>#<N>（<合入缓冲分支的 PR 链接>）
Closes <owner>/<repo>#<总体验收 issue>（证据包 <链接>）
Closes <owner>/<repo>#<树根>
```

- 逐行 `Closes` **本 repo** 内全部未关闭的树内 issue（已无代码关闭的 child 不再写）；树根所在 repo 的 Tree PR 还关闭树根。
- 开完后每个 Tree PR 跑 `ghc lint <PR>`，整树跑 `ghc merge-ready <树根> --tree`。
- 落盘只运行 `ghc land <树根> --tree`：自动先落树根之外 repo 的 Tree PR，最后落树根所在 repo，并读回树内全部 issue 为 `CLOSED`。
