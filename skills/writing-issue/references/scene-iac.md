# `--scene 基础设施`

- **归属先判**：app 部署归 km（workload repo）还是 IaC，先按 `personal-infra-routing` 判清；issue 开在声明被改对象的 repo。
- **观察**：取真实的 `plan`/`preview` 输出、CI workflow 日志或资源实时读回，不靠读声明文件脑补运行态；凭据走拥有方注入，绝不进观察与现场包。
- **现场包**：脱敏后的 plan/workflow/读回记录；私有 repo 直接删去头部 `现场包：` 行。
- **影响范围**：包含 `iac`。
