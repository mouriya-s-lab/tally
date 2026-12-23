# 证明面：`iac`

- 按时间顺序采集三步（每步 `ghc ev run <中转根 issue | 总体验收 issue> --result N --face iac --step <preview|apply|readback> --shows "<读数>" --operated "<真实操作自证>" --quote "<原行>" -- <命令>`）：
  1. `preview`：中转分支当前 HEAD 干净检出上的 plan / dry-run；
  2. `apply`：真实执行变更；
  3. `readback`：从目标基础设施/控制面读回声明功能真实可用（容器 running 或 HTTP 200 不算）。
- 凭据走拥有方注入（如 `bao-exec`），命令输出严禁打印 secret；`apply` 后无故改写 issue 结果措辞会令已采记录摘要失效。
