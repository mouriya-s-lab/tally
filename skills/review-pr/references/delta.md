# 增量复核、止损与 `ghc land` 落盘

## 1. 有效性判定（以 `ghc gate list <PR>` 为准）

- `PASS` 在 `patch` 或 `u0`（零上下文 patch-id）匹配且 base 未变时持续有效；无害 rebase 不重审不重采。
- 补丁实质变化（改本 PR hunk、追加代码提交、rebase 改补丁）→ 原结论失效，进入增量复核；`FAIL` 后修订 issue 正文会作废旧 `FAIL`。

## 2. 增量复核与止损

- **只审变化部分**：由 1 名只读审者对照上次审查后的增量 diff 与重试评论，只复核：① 上轮 `FAIL` 失败项是否修实；② 本次新增/修改 hunk 是否引入回归或冗余；③ 重采/回放的新证据是否成立。不重跑全量审查，不拆多切片。
- **2 轮止损升级**：若连续 2 轮针对同一核心阻塞仍未收敛，停止在 PR 内继续 `FAIL → 重试` 循环——属契约沉默或结果不成立转 `../../delivering-issues/references/contract-gap.md` 裁定修订源头；属外部阻塞或需操作员拍板标 `Blocked` 并报告冲突点。
- 新结论同样以 `ghc gate header <PR> --result <PASS|FAIL>` 开头发布。

## 3. `ghc land` 落盘与异常处理

- 独立 issue / 树内 child：`ghc land <PR> --issue <ref>`；整棵树：`ghc land <树根> --tree`（先落外仓，最后落树根仓）。
- `ghc land` 因 **rebase 冲突**退出 1 → 交付会话在 PR 分支解冲突推送 → 增量复核 → 重跑 `ghc land`。
- `ghc land` 因 **干净 rebase 但改变了补丁**退出 1（它已推送）→ 增量复核 → 重跑 `ghc land`。
- 关闭资格：独立 issue 读回 MERGED + CLOSED（或已按 `../../delivering-issues/references/triage.md` 发布无代码关闭理由）；树内 child 与树根在 `ghc land <树根> --tree` 后读回全树 CLOSED。
