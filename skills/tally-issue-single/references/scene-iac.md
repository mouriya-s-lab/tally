# 场景细则：`--scene 基础设施`

适用于 IaC（OpenTofu/Ansible）、CI workflow、发布流水线、主机与集群部署。

## 归属先判

- app 部署归 km（workload repo）还是 IaC，先按 `personal-infra-routing` 规则判清；issue 开在声明被改对象的 repo，不要把 km app 的改动塞进 IaC issue。

## 观察取法

- 从真实的 `plan` / `preview` 输出、CI workflow 日志或基础设施资源实时读回取证，原样记录关键 diff、资源状态或失败日志；不靠读 `.tf`/`.yaml` 脑补运行态。
- 凭据遵循拥有方注入（如 `bao-exec`），绝不把 secret 写入观察正文或现场包。

## 现场包交什么

- `plan`/`apply` 输出、workflow 运行日志、资源读回结果（先脱敏，无凭据）。
- **私有 repo 禁止上传现场包**：`ghc scene publish` 会拒绝私有 repo，直接删去模板头部的 `现场包：` 行，并在观察里给出必要的脱敏原文摘录。

## 影响范围与测试形态

- 影响范围包含 `iac`（外部面，交付时须按序交 `preview → apply → readback`）。
- `iac` 不允许 `最薄入口`：独立 issue 写 `e2e`，树内 child 写 `集成`。
