# 外部证明面：`agent-config`

适用于 skill、prompt、rule、agent 定义与 harness 配置改动。

## 采证步骤（`--step session`）

1. 在提交后的干净分支/worktree 上，启动**真实加载本分支配置**的 agent 会话（如真实 `omp` / `agy` / `claude` / `codex` 会话，或指向本分支配置的隔离会话）。
2. 触发被改动的 skill 路由、rule 拦截、prompt 行为或 agent 配置，确认真实会话读出了新配置并表现出预期行为。
3. 采集证据记录：

```bash
ghc ev run <issue> --result N --face agent-config --step session \
  --shows "<真实加载本分支配置后的可观察行为与读数>" \
  --quote "<输出或会话读回中的原样行>" \
  -- <运行/读回真实会话的命令>
```

- 只对静态 markdown 文本做 `grep` 或单测不算 `agent-config` 的真实会话证据；必须体现配置已被目标 harness 加载并产生真实行为。
