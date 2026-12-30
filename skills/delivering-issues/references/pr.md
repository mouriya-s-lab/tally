# 逐个交付 PR：中转分支、实现、只审 diff、合入中转分支

## 1. 中转分支

- 建分支或接续已有分支前，本会话已用 `ghc claim <issue>` 持有该中转根；平铺的一批独立 issue 逐个领取，已被占用的跳过并报告。
- 每个顶层 issue（单个 issue 或树根）在代码所在的每个 repo 有一条中转分支 `tree/<owner>-<repo>-<编号>`：树内 child 用树根的 owner、repo 与编号，单个 issue 用它自己的。不存在时从该 repo 默认分支最新提交建并推送。
- 所有交付 PR 的 base 都是中转分支，从不直接合入默认分支；中转分支到默认分支只经 `../../landing-transit/SKILL.md`。
- 平铺的一批独立 issue 各有各的中转分支，互不等待。

## 2. 开工前准备

1. **已有 PR 核对**：open 且已有本会话可维护 PR → 沿用原分支与 PR；已有他人无权维护 PR → 不改其分支，另开 PR 并在旧 PR 留 comment 说明与链接。
2. **就绪与排批**：单个 issue 的 `Depends on` 已合入默认分支；树内 child 的上游已合入中转分支或无依赖。开工前从各就绪 issue 的 `Anchors` 与预计改动文件列出文件集（含共享注册表、路由、锁文件等）：文件集不相交的同批并行（各自独立分支与 PR）；**文件集相交的排进先后批次，但相交只决定先后、绝不写进 `Depends on`**。
3. **测试计划**：按 issue `## 影响范围` 分清哪些结果要随 PR 提交行为测试、中转阶段以其运行输出为证据（`cli`/`service`/`library`/`data`），哪些在中转阶段以真实操作采证（`gui`/`iac`/`agent-config`）；测试不写进 GitHub 托管 runner 的 CI；某条结果在本层无入口时立刻转 [contract-gap.md](contract-gap.md)。计划留本地，不写进 issue；用户只问计划时汇报后停下。

## 3. 小改直写与切片并行

仅改动很小且紧耦合时由会话自己写；其余按文件/状态归属切片在隔离工作区并行，不把整个 issue 扔给单个子代理：

- 先由会话提交共享类型与接口，再同时派出各切片；每个文件恰属一个切片（冲突即切错，重划归属）；
- 任务自足（写 issue 链接、切片目标、拥有文件清单、接口与契约条款位置、不做的事）；
- 实现切片**不跑 repo 构建/lint/测试套件、不推送、不开 PR、不写 GitHub、不改清单外文件**；契约不够用时上报会话；
- 全部切片回 issue 分支后由会话整合提交。

## 4. 交付闭环（base = 中转分支）

1. 整合后在 issue 分支跑一次构建、lint 与行为测试套件（途中疑点只跑单点探针）。
2. 按 `../../writing-pr/SKILL.md` 开交付 PR（必须带 `--label ghc`）并 `ghc lint <PR>`。PR 自身的 CI 检查无论红绿都不是本阶段的门槛，不等它、不为它停下。
3. 按 `../../review-pr/SKILL.md` 走独立只读 diff 审查（review 期间不向该分支推送）；收到发现逐条查证一次修完，驳回项写依据与命令输出。
4. 取得有效 `PASS` 后只经 `ghc land <PR> --issue <issue>` 合入中转分支并读回 MERGED（issue 在中转 PR 合入默认分支时关闭）。
5. 同一中转根的交付 PR 全部合入后，转 `../../landing-transit/SKILL.md`。设计修正同样以交付 PR 合入中转分支（见 [contract-gap.md](contract-gap.md)）。
