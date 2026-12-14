# Issue 树交付（缓冲分支、总体验收与 Tree PR）

## 1. 缓冲分支与 child 交付

1. 每个涉及代码的 repo 从各自默认分支最新提交建并推送缓冲分支 `tree/<树根 owner>-<树根 repo>-<树根编号>`。
2. 按树根依赖图与 `Depends on` 判定就绪 child（上游已合入缓冲分支或无依赖），同批就绪 child 按文件集相交分批并行（相交只排先后，不改 `Depends on`）。
3. 每个 child 的切片并行、证据计划与单次构建测试纪律同 [standalone.md](standalone.md) 第 1–2 节，但 **PR 的 base 必须是缓冲分支**，经 `../../writing-pr/SKILL.md` 与 `../../review-pr/SKILL.md` 通过后只经 `ghc land <PR> --issue <child>` 合入缓冲分支（合入非默认分支不会自动关闭 child，属正常预期）。
4. 交付期遇到设计缺口转 [contract-gap.md](contract-gap.md)，设计修正合入缓冲分支；已 `PASS` 且补丁等价的 PR 照常合入，受修正影响的新改动另开 child。

## 2. 总体验收（树里唯一的 e2e）

全部实现 child 合入缓冲分支且无未合入设计修正后：
1. 在各涉及 repo 缓冲分支的**当前提交**上，按 `../../writing-pr/references/evidence.md` 与 `../../writing-pr/references/face-fallback.md` 采集每条用户功能结果的真实 e2e 证据（**不复用 child 证据**）。
2. `ghc ev check <总体验收 issue>` 退出 0 → `ghc ev publish <总体验收 issue>` 发布证据包。
3. 发现组合缺陷时，用 `ghc template --role <角色> --scene <场景>` 另开修复 child 挂树并补进总体验收；修复合入缓冲分支后按 `ghc ev check` 标出的过期项用 `ghc ev replay --stale-only` 或手动补采并重发。

## 3. Tree PR 模板与 `ghc land --tree`

总体验收证据包齐全后，在每个涉及的 repo 开一个 Tree PR（head = 缓冲分支，base = 默认分支；无实现说明、无证据包、不单审）：

```markdown
Tree <owner>/<repo>#<树根>

## 摘要

<1–3 句：这棵树交付了什么。>

## 关闭

Closes <owner>/<repo>#<N>（<合入缓冲分支的 PR 链接>）
Closes <owner>/<repo>#<总体验收 issue>（证据包 <链接>）
Closes <owner>/<repo>#<树根>
```

逐行 `Closes` 本 repo 内全部未关闭的树内 issue（树根所在 repo 还关闭树根）。每个 Tree PR 跑 `ghc lint <PR>`，整树跑 `ghc merge-ready <树根> --tree`，最后运行 `ghc land <树根> --tree`（自动先落外仓、最后落树根仓，并读回全树 `CLOSED`）。
