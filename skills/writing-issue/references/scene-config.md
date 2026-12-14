# `--scene 规则与配置`

- **观察**：lint/门禁/脚本在真实样本上运行并原样记录诊断输出；skill/prompt/rule/agent 定义在加载该配置的真实 agent 会话中记录触发与行为偏差。
- **现场包**：规则或配置文件、触发问题的样本、门禁输出或会话片段。
- **影响范围**：skill、prompt、rule、agent 定义标 `agent-config`；纯脚本/门禁按入口标 `cli` 或 `library`。
