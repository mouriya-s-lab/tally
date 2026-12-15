# 代码 PR 首次只读审查

## 三项检查（只读 diff，紧扣 issue 功能要求，不跑测试、不看证据与 CI）

以原 issue 的 `## 预期结果`、`## 范围边界` 与 `## 目标` 为唯一标尺，优先直接读 `ghc fetch <PR>` 落盘的 `diff.patch`（或本地 checkout 的 `git diff origin/<base>...HEAD`），不是标签或他人转述：

1. **diff 满足 issue 功能要求且未引入回归**：逐条对照原 issue 的 `## 预期结果` 与 `## 范围边界`，只沿 diff 核实改动真正满足要求、守住不变边界（含「不应残留」已清、无越界改动），且 diff 自身未引入确定的功能 bug、回归、破坏已有契约或泄漏凭据。仅在为理解 diff 某一行时查阅其直接调用或定义上下文，不审查 diff 之外的既有代码。
2. **随 PR 测试覆盖 issue 声明的可测试面预期结果**：只核对原 issue 声明的可测试面（`cli`/`service`/`library`/`data`）结果是否有随 PR 提交的测试；读随 PR 测试代码与 fixture，判断它驱动真实入口、断言本次改动才产生的行为（非 mock 拼装或照抄实现），且实现说明列的测试文件与用例名存在（不另外检出改前代码）。外部面结果标「中转阶段采证」即可，不要求为 issue 未声明的场景补写额外测试。
3. **diff 无自增垃圾，`## 实现说明` 与 diff 属实**：diff 自身没有新增死代码、无意义兼容兜底、旧别名、废弃 re-export、脚手架或越界改动（issue 明确要求保留的除外）；`## 实现说明` 反映 diff 事实且未自行放行跨单元契约偏离（事实一致即通过，不因措辞挑刺）。

## 禁止找茬（非阻塞边界）

以下情况一律不得判 `FAIL`，也不作为阻塞项提出：

- 脱离 issue 功能要求臆造的「潜在风险」「假想边界」「万一以后……」「最好顺便支持……」；
- 命名、格式、风格、拆函数/抽抽象等主观重构偏好；
- diff 之外既有代码的问题（确需跟进另按 `../../writing-issue/SKILL.md` 开新 issue，不阻塞本 PR）；
- `## 实现说明` 措辞不够完美但事实与 diff 一致；
- 要求为 issue 未声明的场景补写额外测试。

## 粒度、派发与裁决

- **粒度**：标准 PR 由 1 名（极大型跨模块 PR 至多 2–3 名）只读审者完成，不过度切碎。若由会话下派只读子代理，给齐 PR/patch/base/head/`ghc fetch` 路径（及必要时的 checkout 路径）、issue 边界、实现说明与只读边界；子代理只交带 `file:line` 的阻塞级发现，主审核实后发裁决（agent 名不进 PR comment）。
- **结论正文**：首行 `ghc gate header <PR> --result <PASS|FAIL>`，后附全部阻塞项（一次列全，每条标明 `file:line` 与对应的 issue 条款或确定缺陷）与下一步责任人。

| 裁决 | 动作 |
|---|---|
| `PASS` | 只经 `ghc land <PR> --issue <issue>` 合入中转分支并读回 MERGED（issue 在中转 PR 合入默认分支时关闭） |
| `FAIL` | 全部阻塞项一次列清；作者原分支修完后走 [delta.md](delta.md) |
| Needs PR-thread response / issue split / Blocked | 分别要求补 PR 评论、拆 issue/child、挂具名外部 blocker（存在连贯剩余交付物必须开 child，不靠 parent 标签强关） |
