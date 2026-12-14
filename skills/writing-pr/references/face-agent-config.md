# 证明面：`agent-config`

- 在干净提交上启动**真实加载本分支配置**的 agent 会话，触发改动的 skill/rule/prompt/agent 行为（仅静态 `grep` 或单测不算会话证据）。
- 采集命令：`ghc ev run <issue> --result N --face agent-config --step session --shows "<加载本分支配置后的可观察读数>" --quote "<原行>" -- <运行/读回会话命令>`。
