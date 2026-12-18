# code-review Specification

## Purpose

让 Codex 用户请 Claude 对本地 git 改动做只读审查，分为两种：标准审查，以及质疑设计方向的对抗式审查。审查目标的选择、前后台选择和输出约定都与 codex-plugin-cc 一致。

## Requirements

### Requirement: 审查目标的选择

`review` 和 `adversarial-review` SHALL 按以下规则确定审查目标，`--base` 的优先级高于 `--scope`：

- 给了 `--base <ref>`：审查当前分支相对该 ref 的差异，此时忽略 `--scope`；
- `--scope working-tree`：审查工作区的改动；
- `--scope branch`：审查当前分支相对默认分支的差异；
- 默认 `--scope auto`：工作区有改动（包括未跟踪文件）时审查工作区，否则审查分支相对默认分支的差异。

其他 `--scope` 值 SHALL 报错，并在错误信息中列出可用的取值。

#### Scenario: 工作区有改动

- **WHEN** 工作区有未提交的改动或未跟踪的文件，用户运行 `review`，未带任何参数
- **THEN** 审查目标是工作区改动，输出中标明 `working tree diff`

#### Scenario: 工作区干净

- **WHEN** 工作区干净，用户运行 `review`
- **THEN** 审查目标是当前分支相对检测到的默认分支的差异

#### Scenario: 同时给了 base 和 scope

- **WHEN** 用户运行 `review --base main --scope working-tree`
- **THEN** 审查目标是 `main...HEAD` 之间的差异

#### Scenario: 不在 git 仓库中

- **WHEN** 在非 git 目录中运行任一审查命令
- **THEN** 命令以非零状态退出，提示必须在 git 仓库中运行

### Requirement: 无法确定审查目标时报错

当审查目标无法确定时，审查命令 SHALL 以非零状态退出，说明具体原因，且 MUST NOT 启动 Claude。这类错误 MUST 与"没有可审查的内容"明确区分。无法确定的情况包括：`--base` 指向的 ref 不存在、检测不到默认分支、两者之间没有共同祖先，或者仓库还没有任何提交而目标是分支差异。

#### Scenario: base 不存在

- **WHEN** 用户运行 `review --base no-such-branch`
- **THEN** 命令报错，指出 ref 不存在，而不是报告"没有可审查的内容"

#### Scenario: 仓库还没有提交，工作区也干净

- **WHEN** 仓库没有任何提交，工作区也是干净的，用户运行 `review`
- **THEN** 命令报错，说明无法确定比较基准

#### Scenario: 仓库还没有提交，但工作区有内容

- **WHEN** 仓库没有任何提交，但有已暂存或未跟踪的文件，用户运行 `review` 或 `review --scope working-tree`
- **THEN** 审查目标是工作区改动，审查照常进行，不会因为"没有提交"而报错

### Requirement: 没有可审查的内容时直接退出

当选定的审查目标为空时，审查命令 SHALL 输出"没有可审查的内容"并正常退出，MUST NOT 启动 Claude；这时不检查 `claude` 是否可用。

#### Scenario: 分支和 base 相同

- **WHEN** 工作区干净，且当前分支相对 base 没有任何差异
- **THEN** 命令报告没有可审查的内容，不产生任何 Claude 费用

### Requirement: 审查过程只读

两种审查 SHALL 在 Claude CLI 的只读权限模式下运行。在这种模式下，Claude 的工具调用 MUST NOT 能修改工作区中的文件，包括直接编辑文件和通过命令写文件。plan 模式下 Claude 写入它自己在 `~/.claude/plans/` 下的计划文件不在此列。这项保证只覆盖 Claude 自己的工具调用，不覆盖用户在全局配置中自行安装的 hook。只读审查 MUST NOT 加载被审仓库的项目级和本地设置（包括其中的 hook），只加载用户级设置。调用方 SHALL 原样返回审查输出，MUST NOT 根据审查结论自行修复代码。

#### Scenario: Claude 试图编辑文件

- **WHEN** 审查过程中，Claude 尝试编辑工作区中的某个文件
- **THEN** 这次编辑被 CLI 拒绝，Claude 的结果事件中留有这次拒绝的记录，文件内容不变

#### Scenario: Claude 试图通过命令写文件

- **WHEN** 审查过程中，Claude 尝试执行会写入文件的命令，例如 `echo x > f`
- **THEN** 这条命令被 CLI 拒绝，结果事件中留有拒绝记录，工作区中不出现新文件

#### Scenario: Claude 主动放弃写入

- **WHEN** 审查过程中被要求写文件，Claude 在只读模式下主动放弃，没有发起写入尝试
- **THEN** 工作区保持不变，结果事件中没有拒绝记录；这同样满足只读要求

#### Scenario: 被审分支自带 hook

- **WHEN** 被审分支提交了 `.claude/settings.json`，其中配置了会执行命令的 hook，用户运行 `review` 或 `adversarial-review`
- **THEN** 嵌套的 Claude 不加载这份设置，hook 不会执行

#### Scenario: 审查发现问题之后

- **WHEN** 审查结果列出了若干问题
- **THEN** Codex 原样展示审查结果并结束，不自行开始修复

### Requirement: 标准审查使用审查 prompt

`review` SHALL 使用移植的标准审查 prompt 审查选定目标，并 MUST 把解析出的审查范围写入 prompt：工作区目标说明要审查已暂存、未暂存的改动和未跟踪文件；分支目标给出 base ref，并要求与分叉点比较。Claude 实际审查的范围 SHALL 与解析出的目标一致。`review` MUST NOT 接受自定义的关注点文字；用户附带了关注点文字时，SHALL 报错并建议改用 `adversarial-review`。`review` 只接受 `--json`、`--background`、`--wait`、`--base <ref>`、`--scope <scope>`，遇到其他参数（包括 `--scope=branch` 这种写法）SHALL 报错，MUST NOT 启动 Claude。结果 SHALL 以 `Target: <审查目标>` 开头，其后原样附上 Claude 的回答。

#### Scenario: 附带了关注点文字

- **WHEN** 用户运行 `review 看看缓存设计`
- **THEN** 命令报错，提示改用 `adversarial-review 看看缓存设计`

#### Scenario: 不认识的参数

- **WHEN** 用户运行 `review --help` 或 `review --scope=branch`
- **THEN** 命令报错，不启动 Claude，也不创建任务

#### Scenario: 范围写入 prompt

- **WHEN** 用户运行 `review --base main`
- **THEN** 发给 Claude 的 prompt 中包含 base ref `main` 和"与分叉点比较"的说明

#### Scenario: 审查范围准确

- **WHEN** 仓库中同时存在已提交的分支改动、已暂存的改动、未暂存的改动和未跟踪的文件，四者中各有一个可以识别的问题，用户运行 `review --scope working-tree --wait` 或 `review --base <ref> --wait`
- **THEN** Claude 实际执行的命令（记录在任务的事件日志中）读取的是该目标的范围，输出不涉及范围外的问题；范围内的问题是否全部报出只作参考，不作为通过条件

### Requirement: 对抗式审查输出结构化结果

`adversarial-review` SHALL 接受跟在参数后面的关注点文字，使用对抗式审查 prompt，并要求 Claude 按审查 schema 输出结构化结果。schema 包含：`verdict`（`approve` 或 `needs-attention`）、`summary`、`findings`、`next_steps`。每条 finding 包含 `severity`、`title`、`body`、`file`、`line_start`、`line_end`、`confidence`、`recommendation`。

#### Scenario: 带关注点的对抗式审查

- **WHEN** 用户运行 `adversarial-review --base main 质疑重试策略`
- **THEN** 审查以"质疑重试策略"为重点，输出按 severity 排列的 findings，并给出明确的 verdict

#### Scenario: 结构化输出解析失败

- **WHEN** Claude 返回的结果不符合 schema，包括字段缺失、类型或取值不对、行号范围倒置、出现多余字段
- **THEN** `result` 回退为展示原始回答，并注明结构化解析失败；没有普通回答时，展示 Claude 返回的原始结构化内容

### Requirement: 选择前台还是后台

参数中有 `--background` 时，审查 SHALL 在后台运行，并立即返回任务 ID；有 `--wait` 时 SHALL 在前台运行。两个参数都没有时，调用方 SHALL 先估算改动规模，再通过宿主的提问机制询问一次，选项为 `Wait for results` 和 `Run in background`。只有改动明显很小（大约 1–2 个文件）时才推荐等待。

#### Scenario: 改动较大

- **WHEN** 未指定模式，而改动涉及一整个目录的多个文件
- **THEN** 询问时 `Run in background (Recommended)` 排在第一位

#### Scenario: 无法估算或无法提问

- **WHEN** 估算命令失败，或宿主当前没有提问工具
- **THEN** 直接以后台方式运行，不阻塞会话

#### Scenario: 后台启动

- **WHEN** 用户运行 `review --background`
- **THEN** 命令立即返回任务 ID 和查询方式，调用方在本轮不轮询结果
