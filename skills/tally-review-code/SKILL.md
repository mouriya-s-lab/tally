---
name: tally-review-code
description: 标准代码与外部面 PR 首次只读审查：只读隔离边界、不复核 ghc 已查项、五个问题（机制/测试/冗余/证据包/风险）、合理粒度不切碎、ghc gate header 绑定 patch 与裁决落盘。
disable-model-invocation: true
---

# tally-review-code：标准 PR 首次只读审查

适用于代码与外部观察面 PR 的首次审查（无代码变更 PR 走 `../tally-review-nocode/SKILL.md`；`FAIL` 重试或 patch id 变化后的复核走 `../tally-review-delta/SKILL.md`）。

## 1. 前提与边界

- **前置**：`ghc lint <PR>` 退出码 0；按证明分层需要证据包时 `ghc ev publish <PR>` 已发布。先 `ghc fetch <PR> --checkout <检出>`，源码与 diff 从本地 checkout 读，不经 GitHub API 拉代码。
- **不重复确认 `ghc` 已查项**：首行 `Closes`、base 分支落点、正文必需段落、每条结果在当前 patch 上有无有效记录、非 `evidence/` checks 是否全 success、`ghc merge-ready` 合并前提——全由 `ghc` 判定，reviewer 不复核、不列为审查发现。
- **把关不代工**：不替作者补代码、测试、截图或 PR 正文；自己补跑的结果不算作者证据。
- **以原 issue 为尺**：只审原 issue 现场、原因、预期结果与范围边界，以及本 diff 自身引入的回归/越界/凭据或垃圾泄漏；diff 之外的既有问题和「最好也做」不阻塞本 PR，另按 `../writing-issue/SKILL.md` 开 issue 附链接。
- **观察方式归 PR，产品要求归 issue**：证据看不出结果时要求在 PR 内换观察补采，不改 issue；只有结果本身与事实矛盾才要求修正 issue（不放行、不迁就实现改结果）。

## 2. 五个问题（逐条回答，只读不跑测试/证据）

判据是仓库里的代码、测试、证据包与 PR 正文，不是标签或他人转述。

1. **机制消除原因，守住不变边界**：沿关键调用与数据路径核实 diff 真正消除 issue 写明的原因而非压症状；未受影响方被符号、分支或类型挡在改动外；权威状态仍单 owner，消费契约未在本地扩展/复制/重定义；旧路径切换完成，「不应残留」已清除；无越界改动、无 secret 或运行时文件泄漏。
2. **随 PR 提交的测试真能证明**：读测试代码与 fixture，判断它驱动真实入口、断言本次改动才产生的行为（改动前不可能过），非 mock 拼装或照抄实现；实现说明列出的文件与用例名存在（不另外检出改前代码）。
3. **没有该删的冗余**：无兼容分支、兜底路径、旧别名、废弃 re-export、脚手架、死代码或过时注释（除非 issue 明确要求保留）。
4. **外部面与回退的证据包能看出结果**：按每条记录的 `--shows`、引文和截图核对读数是否证明预期结果本身而非更弱性质；按 `[改|新|删|保持]` 对照现场；负例走拒绝路径；`iac` 有序三步成立；`agent-config` 会话能读出加载的新配置。既无 `test` 证明也无有效记录的结果不通过。
5. **当前 patch 能否合并，还漏了什么风险**：结论绑定当前 patch id，列明未覆盖范围与推断未观察项；blocked 须写明具体 blocker 与已发布的解除条件。

同时核对 **`## 实现说明`**：是否真正回答了机制、不变边界、契约、切换与实现取舍且与 diff 属实（核对说明，不重审代码）；跨单元契约偏离未在 PR 自行放行。

## 3. 执行粒度与派发规范

- **保持精炼，禁止过度切碎**：一次标准 PR 审查由 1 名（或极大型跨模块 PR 至多 2–3 名）不继承实现上下文的只读 reviewer 完成；**严禁把单 PR 审查切碎成十几个慢速子切片**。
- 若由当前会话下派只读子代理，输入给齐：PR 链接、当前 patch id、base/head commit、本地 checkout、`ghc fetch` 落盘路径、issue 原因与证明分层、作者实现说明与证据包、只读边界（不改代码/不补证据/不写 GitHub/不推送合并）。子代理只产出带 `file:line` 或证据编号的发现，裁决由主审核实后发出，agent 名不写进 PR comment。

## 4. 发布结论与裁决

结论 comment 发在 PR thread，**第一行原样放 `ghc gate header <PR> --result <PASS|FAIL>` 输出**，其后列全部失败项（一次列全）、依据的 `file:line` 或证据编号、已确认与未确认范围、下一步责任人。

| 裁决 | 条件与后续 |
|---|---|
| `PASS` | 五个问题全通过；发出 `PASS` 结论后只经 `ghc land <PR> --issue <issue>` 落盘，patch id 不变不重审不重采 |
| `FAIL` | 任一问题不成立；全部要求一次列清，待作者原分支修完后走 `../tally-review-delta/SKILL.md` 增量复核 |
| Needs PR-thread response | 反馈只在 issue 或本地 handoff 处理，要求补 PR 评论 |
| Needs issue split | PR 为拼盘或 parent 留有连贯剩余交付物 |
| Do not close / Blocked | 证明不足或存在具体外部 blocker |
