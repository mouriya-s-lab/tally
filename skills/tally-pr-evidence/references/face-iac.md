# 外部证明面：`iac`

适用于 OpenTofu、Ansible、Komodo/km 声明、CI workflow 与主机集群配置。

## 强制有序三步：`preview → apply → readback`

`ghc ev check` 会严格校验每条 `iac` 结果均具备且**按时间先后顺序**完成以下三步：

1. **`--step preview`**：在提交后的干净检出上运行 dry-run / plan（如 `tofu plan`、`ansible-playbook --check --diff`、Komodo preview）。
2. **`--step apply`**：真实执行部署/变更（如 `tofu apply`、`ansible-playbook`、同步部署）。
3. **`--step readback`**：从真实目标基础设施/控制面/API/主机读回生效后的实际状态（容器 running 或 HTTP 200 不算声明功能可用，要验证真实声明能力）。

```bash
ghc ev run <issue> --result N --face iac --step preview  --shows "<plan 变更摘要>" --quote "<原行>" -- <preview 命令>
ghc ev run <issue> --result N --face iac --step apply    --shows "<apply 完成摘要>" --quote "<原行>" -- <apply 命令>
ghc ev run <issue> --result N --face iac --step readback --shows "<真实读回数值>"   --quote "<原行>" -- <readback 命令>
```

## 防踩坑

- **凭据与脱敏**：凭据只经拥有方注入（如 `bao-exec`）；严禁命令输出打印 secret，否则 `ghc ev publish` 会拒绝发布。
- **避免中途改写已采结果文案**：`ghc` 对每条结果文字计算摘要；若在 `apply` 之后修改 issue 的某条结果措辞，该条已采的 `preview`/`apply`/`readback` 会全部变 `stale`。确需改写结果时只改有问题的那一条，切勿无故润色已采证结果的文字。
