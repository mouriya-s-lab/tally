# 证明面：`iac`

## 预期结果

- 按时间顺序采集三步（每步 `ghc ev run <中转根 issue | 总体验收 issue> --result N --face iac --step <preview|apply|readback> --shows "<读数>" --operated "<真实操作自证>" --quote "<原行>" -- <命令>`）：
  1. `preview`：中转分支当前 HEAD 干净检出上的 plan / dry-run；
  2. `apply`：真实执行变更；
  3. `readback`：从目标基础设施/控制面读回变更后的状态，与预期结果逐项对应。

## 服务验收

`apply` 之后，issue `## 服务验收` 的每一条单独采一条 `accept` 记录：

```bash
ghc ev run <中转根 issue | 总体验收 issue> --accept N --shows "<读数>" --operated "<真实操作自证>" --quote "<原行>" -- <以使用者身份操作该服务>
ghc ev attach <中转根 issue | 总体验收 issue> --accept N --shows "<画面看点>" --operated "<真实操作自证>" <截图>
```

- 从该条写明的入口完成写明的动作并看到写明的结果；容器 running、端口可连、首页 200 不算。
- 重新 `apply` 之后，更早的 `accept` 记录失效，重新采集。
- 实际受影响的服务不在清单里时，先按 `../../writing-issue/references/amend.md` 补进 issue 再采。
- issue 没有 `## 服务验收` 段时，在 `readback` 里证明声明的功能真实可用。

## 共同要求

- 凭据走拥有方注入（如 `bao-exec`），命令输出严禁打印 secret；`apply` 后无故改写 issue 结果措辞或服务验收措辞会令已采记录摘要失效。
