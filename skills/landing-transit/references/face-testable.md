# 可测试面采证：行为测试的运行输出

适用于单个 issue 的 `cli`/`service`/`library`/`data` 结果；树的总体验收走 [tree-acceptance.md](tree-acceptance.md)。

- 测试取交付 PR 随附、`## 实现说明` 列出的测试文件与用例；在仓库规定的测试运行位置（本机、专用测试机或测试集群）实际运行，不引用 CI 检查结果，也不为采证把测试写进 GitHub 托管 runner 的 CI。
- 采集命令：`ghc ev run <中转根 issue> --result N[,M] [--face <面>] [--step <步>] --shows "<用例断言的行为与读数>" --operated "<谁在哪个检出上运行了哪个测试文件与用例、它驱动哪个真实入口>" --quote "<该用例通过的原行>" -- <只运行该测试文件与用例的命令>`；步骤以 `ghc ev plan <中转根 issue>` 列出的为准。
- 输出须显示该用例确实执行并通过、退出状态为 0；测试工具默认不打印用例名时，用它的逐条输出选项。
- **结果写明页面上看到的内容**（文字、按钮、列表、数量，或某项不出现、自动更新）时，测试输出看不到页面，要在运行的系统上亲自操作该页面并截图。issue 声明了 `gui` 时按 [face-gui.md](face-gui.md) 登记；没有声明时 `ghc` 拒收 `--face gui`，改为同一个面的两个步骤分开放：例如 `service` 用 `--step request` 放测试输出，再用 `ghc ev attach <中转根 issue> --result N[,M] --face service --step log --shows "<画面具体区域与文字>" --operated "<真实操作自证>" <截图或目录>` 放截图。只有一个步骤的面用 `ghc ev run ... --artifacts <目录>` 把两者放进同一条记录。同一步骤只有最新一条记录进证据包，两者不能放在同一步骤。
- 构建、lint、类型检查的输出不证明任何结果，不进证据包。
- 用例失败即结果不成立，按 [evidence.md](evidence.md) 采证纪律第 5 步处理，不改断言、不跳过用例。
