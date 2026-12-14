# 场景细则：`--scene 规则与配置`

适用于 lint、静态门禁、检查脚本、settings，以及 skill、prompt、rule、agent 定义文本。

## 观察取法

- lint/门禁/脚本：在真实样本上跑一次门禁，原样记录样本位置、退出码与诊断输出。
- skill/prompt/rule/agent 定义：在加载该配置的真实 agent 会话里观察实际触发与行为偏差，原样引用会话片段或输出。

## 现场包交什么

- 规则或配置文件本身、触发问题的样本文件、门禁输出或会话片段。

## 影响范围与测试形态

- skill、prompt、rule、agent 定义的影响范围标 `agent-config`（外部面，交付时走真实加载会话证据）；纯 lint/脚本按实际入口标 `cli` 或 `library`。
- `agent-config` 不允许 `最薄入口`：独立 issue 写 `e2e`，树内 child 写 `集成`。
