---
name: tally-review-nocode
description: 无代码变更 PR 只读审查：核对要点属实性、调整思路与取舍、关联文档语义一致性，不套代码/测试/证据包条款，用 ghc gate header 发结论并经 ghc land 落盘。
disable-model-invocation: true
---

# tally-review-nocode：无代码变更 PR 只读审查

适用于交付 `类型：无代码变更` issue 的 PR。不套代码测试或 `ghc ev` 证据包条款；`ghc lint <PR>` 已校验的身份、文件范围清单、Markdown 相对链接与 `（结果 N）` 标注不再复核。

## 审查要点（只读）

1. **要点概括语义而非复述 diff**：每个要点写清规则、边界、概念或流程的语义变化；「优化了措辞」「更新了文档」类空泛要点视同缺失。
2. **与 diff 属实且无遗漏**：正文所述变化与实际 diff 一致，没有虚报或漏报实质语义改动。
3. **调整思路与取舍站得住**：写清原有矛盾/问题、依据、取舍与被否方案；没有残留互相矛盾的新旧双轨指导或无意义的变更流水账。
4. **关联文档一致**：对照 issue 预期结果与仓库关联文档，确认没有改了一处却留下另一处口径冲突。
5. **风险与边界**：未超出 issue 范围边界，没有把本应由编译器/测试约束的代码实现细节写进文档。

## 发布结论与落盘

- 第一行原样放 `ghc gate header <PR> --result <PASS|FAIL>` 输出，发在 PR thread。
- `PASS` 后只经 `ghc land <PR> --issue <issue>` 落盘并读回关闭；`FAIL` 后作者修完走 `../tally-review-delta/SKILL.md` 增量复核。
