# 普通 PR（不受管，由 `ghc` 托管合并）

适用于不走 `ghc` 契约流程的普通 PR：所属树顶 issue 未打 `ghc` 标签，或不关联任何 issue。关联受管树的 PR 不加标签也按受管交付 PR 检查，改走 [code.md](code.md) 或 [no-code.md](no-code.md)。普通 PR **不打 `ghc` 标签**、**不做任何契约检查**（`ghc lint`、`ghc ev`、`ghc gate` 直接跳过并退出 0）、**无任何证据要求**（不运行 `ghc ev`、不附证据包）。

可直接指向默认分支或任意目标分支，由 `ghc` 托管合并。

## 正文模板（`ghc template --pr`）

运行 `ghc template --pr` 输出：

```markdown
## 摘要

<1–3 句：本次改动的目的与结果。>

## 改动说明

- <核心改动点与影响范围>

## 关联（可选）

- Closes <owner>/<repo>#<N>
```

## 发布与托管合并

```bash
git push -u origin <branch>
gh pr create --repo <owner>/<repo> --base <目标分支> --title "<中文标题>" --body-file <body-file>
ghc land <PR>
```

- 创建时**不要**加 `--label ghc`。
- 合并前可按需运行 `ghc merge-ready <PR>`（无需 `--issue`），仅核对 `OPEN` 与 `MERGEABLE`。
- 运行 `ghc land <PR>`（无需 `--issue`）跳过全部契约检查，仅托管合并：指向默认分支时按仓库配置自动经 GitHub 原生 Merge Queue、`mouriya-devops/merge-queue` 标签队列（直接打 `merge-queue: ready` 自动提交；紧急热修 PR 打 `bug` 标签后跑 `ghc land <PR>` 排在其他 PR 前面）或直接 rebase + squash 落盘；指向非默认分支时直接 rebase + squash。
