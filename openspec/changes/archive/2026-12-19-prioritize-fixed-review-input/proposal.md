# Proposal

## Why

atelier 反馈，Claude 在一次对抗审查中读完了焦点指定的五个文件，却只用 Grep 搜索固定差异，导致插件报告覆盖未知，工作流暂停。现有两种提示词都要求完整读取，但未明确第一步操作，对抗审查还先展示用户焦点，容易让模型把补充调查当作材料读取。

## What Changes

- 两种审查都在审查方法和用户焦点之前集中给出固定材料路径与读取要求，明确首次工具调用须用 Read 读取本次材料，逐行读完后再补充调查。
- 保留用户焦点，明确 Grep、Glob 和读取目标源文件均不能替代读取固定材料。要求 Claude 在输出前自查，补读遗漏或说明无法读取的区段。
- 沿用实际读取证据核验覆盖。仅靠搜索或读取其他文件仍提示覆盖未知，同次任务后续完整补读仍可确认覆盖。

## Capabilities

### New Capabilities

无。

### Modified Capabilities

- `code-review` 为标准和对抗审查增加统一的固定材料优先读取指令，明确指令顺序与结果核验的关系。

## Impact

涉及 `runtime/claude-companion.mjs`、`runtime/prompts/` 下的两份审查模板和 `tests/review.test.mjs`。保持 CLI、只读工具集、材料采集、覆盖检测、任务状态和输出格式兼容。无需改动 atelier 或增加外部依赖。
