# 证明面：`agent-config`

- 在中转分支当前 HEAD 的干净检出上启动**真实加载该检出配置**的 agent 会话，触发改动的 skill/rule/prompt/agent 行为（仅静态 `grep` 或单测不算会话证据）。
- 采集命令：`ghc ev run <中转根 issue | 总体验收 issue> --result N --face agent-config --step session --shows "<加载中转分支配置后的可观察读数>" --operated "<真实操作自证>" --quote "<原行>" -- <运行/读回会话命令>`。
