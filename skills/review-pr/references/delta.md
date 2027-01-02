# 增量复核、止损与合入中转分支

## 1. 有效性判定（以 `ghc gate list <PR>` 为准）

- `PASS` 在 `patch` 或 `u0`（零上下文 patch-id）匹配且 base 未变时持续有效；无害 rebase 不重审。
- 补丁实质变化（改本 PR hunk、追加代码提交、rebase 改补丁）→ 原结论失效，进入增量复核；`FAIL` 后修订 issue 正文会作废旧 `FAIL`。

## 2. 增量复核与止损

- **只审上次结论之后的增量 diff**：由 1 名只读审者对照上次审查后的增量 diff 与重试评论，只复核：① 上轮 `FAIL` 列出的阻塞功能/测试缺陷是否修实；② 本次新增/修改 hunk 是否引入确定的功能 bug、回归或自增死代码/兜底垃圾（`场景：时序与并发` 下若修改了受模型约束的状态/守卫/转移 hunk 或修订了现场包 `.qnt` 模型，须复核其与模型一致并在模型变动时重跑 `quint` 穷举验证附输出与可达状态数）。不重跑全量审查，不拆多切片，不看证据与 CI。
- **严禁在未改动 hunk 上新发挑刺**：禁止对未改动 hunk 事后追加新挑刺，也禁止脱离原 issue 功能要求提出假想风险、风格偏好或范围外测试要求。
- **2 轮止损升级**：若连续 2 轮针对同一核心阻塞仍未收敛，停止在 PR 内继续 `FAIL → 重试` 循环——属契约沉默或结果不成立转 `../../delivering-issues/references/contract-gap.md` 裁定修订源头；属外部阻塞或需操作员拍板标 `Blocked` 并报告冲突点。
- 新结论同样以 `ghc gate header <PR> --result <PASS|FAIL>` 开头发布。

## 3. `ghc land` 合入中转分支与异常处理

- `ghc land <PR> --issue <issue>`：必要时 rebase 到中转分支最新提交，不等检查，squash 合入并读回 MERGED。
- 因 **rebase 冲突**退出 1 → 交付会话在 PR 分支解冲突推送 → 增量复核 → 重跑 `ghc land`。
- 因 **干净 rebase 但改变了补丁**退出 1（它已推送）→ 增量复核 → 重跑 `ghc land`。
- issue 的关闭在中转 PR 落盘时由 `ghc land <中转根> --tree` 读回（见 `../../landing-transit/SKILL.md`）。
