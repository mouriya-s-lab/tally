# comment 层

活跃 issue 的正文只保留当前有效的结论：错误引用、作废前提和过时说明直接替换。裁决依据和范围、契约的变化另发 append-only comment。已落地的 issue/PR 正文、已发布的 comment 和 review thread 不回写。已被引用的编号保持稳定：移出的条款或观察保留编号并写明去向。

## 决策 comment

记录裁决、依据、被否方案及理由、影响了正文哪些段，同时把正文里的留白替换成结论。被 child 继承的条款按 §N 编号（写在条款首行开头），child 用 `owner/repo#<树根> 决策 <comment-id> §N` 引用。全树的决策表落在树根，child 的契约引用指向影响自己的条款。裁决流程见 decision-closure.md。

## 设计修正 comment

操作员修正、审查发现，或跟随 child 发现契约不够用时写。修订落到树根契约与 owner child，不在消费者本地扩展。写「收回 X，改为 Y」、依据和对正文的影响；被取代的条款用新的 §N 重写，正文同步替换，受影响的活跃 child 把契约引用改指新的 comment。旧 comment 保持原文，由新记录明确取代。
