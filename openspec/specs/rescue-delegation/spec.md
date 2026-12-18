# rescue-delegation Specification

## Purpose

让 Codex 在用户授权的范围内，把一项调查、修复或实现任务完整交给 Claude 执行。支持模型和 effort 选择、可写或只读、续接上一次会话，并约定结果如何交付给用户。

## Requirements

### Requirement: 原样转交任务

`rescue` SHALL 把用户的任务文本原样交给 Claude，MUST NOT 改写任务内容或附加额外步骤。控制参数必须写在任务文本之前；从第一个不是控制参数的词、第一个不认识的 `--词`、或单独的 `--` 之后开始，后面的所有内容（包括形如 `--model`、`--write` 的文字）都视为任务文本。控制参数写成 `--选项=值` 时 SHALL 报错。如果没有任务文本且没有指定 `--resume`，调用方 SHALL 先问用户要让 Claude 做什么，问清楚之前 MUST NOT 启动。

#### Scenario: 任务文本里包含类似参数的文字

- **WHEN** 用户运行 `rescue 修复解析器，让它支持 --model 这个参数`
- **THEN** Claude 收到的任务文本中完整保留 `--model 这个参数`，这几个字不会被当作模型选择

#### Scenario: 任务文本以不认识的参数开头

- **WHEN** 用户运行 `rescue --dry-run --write is not working`
- **THEN** `--dry-run --write is not working` 整体作为任务文本，任务以只读模式运行

#### Scenario: 没有给任务

- **WHEN** 用户只运行了 `rescue`，后面什么都没写
- **THEN** Codex 先询问要 Claude 做什么，不会启动任何任务

### Requirement: 只有在已授权修改时才可写

运行时 SHALL 默认只读，只有带 `--write` 时才可写。skill SHALL 只在本次请求已经授权修改时才加 `--write`，例如用户要求修复或实现，或者主动委派的是一项已授权的修复。用户要求只读，或者主动委派的是独立诊断时，MUST NOT 加 `--write`。每次调用（包括 `--resume`）都 SHALL 按本次请求重新判定，MUST NOT 沿用上一次的模式。

#### Scenario: 请求修复

- **WHEN** 用户运行 `rescue 修复失败的测试`
- **THEN** 任务以可写模式运行，Claude 可以修改工作区中的文件

#### Scenario: 只读调查

- **WHEN** 用户运行 `rescue 只调查为什么 CI 变慢，不要改代码`
- **THEN** 任务在只读模式下运行，结束后工作区没有任何改动

#### Scenario: 主动委派诊断

- **WHEN** Codex 在用户没有授权修改的情况下，主动把一项独立诊断交给 Claude
- **THEN** 任务以只读模式运行

#### Scenario: 只读调查之后续接

- **WHEN** 上一次是只读调查，用户接着运行 `rescue --resume 再深入看看`
- **THEN** 本次请求没有授权修改，仍以只读模式运行；只有当用户说 `rescue --resume 照这个结论修掉` 时，才以可写模式运行

### Requirement: 可写模式被 CLI 拒绝时不放宽权限

可写模式使用的权限模式如果被 Claude CLI 拒绝（例如账户或版本不支持），rescue SHALL 报错并说明原因。MUST NOT 自动改用权限更宽的模式重试。

#### Scenario: CLI 不支持该权限模式

- **WHEN** 用户请求修复，而本机 Claude CLI 拒绝了可写模式使用的权限模式
- **THEN** 命令报告 CLI 的拒绝原因，任务记为失败，不会改用更宽的权限重新运行

### Requirement: 模型和 effort 选择

`--model` SHALL 原样传给 Claude CLI，Claude 自带的别名（如 `sonnet`、`opus`、`haiku`）同样可用。`--effort` SHALL 只接受 `low`、`medium`、`high`、`xhigh`、`max`，其他值 SHALL 报错并列出可用的取值。用户没有明确指定时，两个参数都 MUST NOT 传给 CLI，由 Claude 使用自己的默认值。

#### Scenario: 指定模型和 effort

- **WHEN** 用户运行 `rescue --model haiku --effort low 快速看下这个报错`
- **THEN** Claude 用 haiku 模型和 low effort 执行任务

#### Scenario: effort 取值无效

- **WHEN** 用户运行 `rescue --effort minimal ...`
- **THEN** 命令报错，列出 `low, medium, high, xhigh, max`，且不启动任务

### Requirement: 可续接的会话

一个 rescue 任务只有同时满足以下两点才算"可续接"：已经结束，并且运行中已经收到 Claude 的结果事件、且该事件不是认证失败这类启动错误（说明 Claude 会话确实建立了）。哪些结果事件属于启动错误，实施时用真实 CLI 确认。`--resume`、续接前的询问、以及续接候选查询 SHALL 使用同一个判定：在当前工作区中属于当前 Codex 会话的任务里，按结束时间从晚到早找（结束时间相同时，启动较晚的优先），取第一个可续接的任务，不可续接的任务直接跳过。

#### Scenario: 最新的任务没有建立会话

- **WHEN** 当前会话中最新的 rescue 因认证失败而结束，没有收到结果事件，而更早的一次 rescue 已正常完成
- **THEN** `--resume` 续接的是更早那次任务的 Claude 会话

#### Scenario: 最新的任务是认证错误结果

- **WHEN** 当前会话中最新的 rescue 输出了一个认证失败的错误结果事件，而更早的一次 rescue 已正常完成
- **THEN** 最新的任务不可续接，`--resume` 续接的是更早那次任务的 Claude 会话，最新任务的结果中也不出现 `claude --resume` 命令

#### Scenario: 两个 rescue 乱序结束

- **WHEN** T1 先启动，用户又用 `--fresh` 启动了 T2；T2 先结束，T1 后结束，两者都可续接
- **THEN** `--resume`、续接候选查询和续接前的询问都选择 T1，因为它结束得更晚

### Requirement: 续接与新会话

`--resume` SHALL 续接"可续接的会话"中选出的那个 Claude 会话；找不到时 SHALL 报错。当前工作区中属于当前会话的 rescue 任务，如果还有在运行的，或者有已有终态但仍有进程在运行的（例如取消没有成功终止进程），`--resume` SHALL 报错并提示先用 `status` 查看、用 `cancel` 终止。`--fresh` SHALL 始终新开会话，不受正在运行的任务影响。同时给出 `--resume` 和 `--fresh` SHALL 报错。使用 `--resume` 但没有任务文本时，SHALL 使用默认的"继续"指令。

#### Scenario: 续接上一次

- **WHEN** 当前会话已有一个可续接的 rescue 任务，用户运行 `rescue --resume 应用排名第一的修复`
- **THEN** Claude 在同一个会话中继续执行，能看到上一次的上下文

#### Scenario: 没有可续接的会话

- **WHEN** 当前会话从未运行过 rescue，用户使用了 `--resume`
- **THEN** 命令报错，提示没有可续接的会话

#### Scenario: 有任务在运行

- **WHEN** 当前会话有一个 rescue 任务仍在运行
- **THEN** `rescue --resume ...` 报错，而 `rescue --fresh ...` 照常启动一个新任务

#### Scenario: 取消没有终止进程之后续接

- **WHEN** rescue T2 续接了 T1 的 Claude 会话，用户取消 T2 时写入了 `cancelled`，但 Claude 进程没有被终止，随后用户运行 `rescue --resume 继续`
- **THEN** 命令报错，提示 T2 仍有进程在运行；`cancel <T2的ID>` 成功终止进程之后，再次续接才被允许

#### Scenario: 另一个 worktree 中有 rescue 在运行

- **WHEN** 会话 A 在 worktree X 中有一个 rescue 正在运行，又在 worktree Y 中有一个已完成的可续接 rescue，用户在 Y 中运行 `rescue --resume 继续`
- **THEN** 续接 Y 中的那个任务；X 中的任务不可见，也不会阻止这次续接

#### Scenario: 同时给出两个标志

- **WHEN** 用户同时传了 `--resume` 和 `--fresh`
- **THEN** 命令报错，要求只能二选一

### Requirement: 内部续接参数

companion 另有一个内部参数 `--resume-job <id>`，只供 skill 在用户回答"续接"之后使用，不出现在面向用户的参数说明中。它续接指定任务的 Claude 会话：该任务不可续接，或当前工作区中属于当前会话的 rescue 有正在运行或仍有进程的时 SHALL 报错，MUST NOT 改选其他任务。`--resume-job` 必须带非空的任务 ID 和任务文本，缺少任一项时 SHALL 报错，MUST NOT 改为新开会话。`--resume-job` 与 `--resume`、`--fresh` 任意组合使用时 SHALL 报错。

#### Scenario: 内部续接参数缺少任务文本

- **WHEN** companion 收到 `rescue --resume-job <id>`，后面没有任务文本
- **THEN** 命令报错，不启动 Claude

### Requirement: 有可续接会话时先询问

当用户既没有给 `--resume` 也没有给 `--fresh`，当前工作区中属于当前会话的任务里存在可续接的 rescue，并且没有 rescue 正在运行或仍有进程时，调用方 SHALL 通过宿主的提问机制询问一次，选项为 `Continue current Claude session` 和 `Start a new Claude session`。如果用户的话明显是在接着上一次做（例如"继续"、"接着做"、"应用那个修复"），续接选项 SHALL 排在第一位并标注推荐；否则新开选项排在第一位。用户选择续接时，SHALL 按询问时展示的那个任务 ID、通过 `--resume-job` 续接；如果执行时该任务已经不可续接，或者有 rescue 正在运行，SHALL 报错，MUST NOT 改选其他任务。

#### Scenario: 用户在接着做

- **WHEN** 存在可续接的任务，用户说"rescue 继续深挖"
- **THEN** 询问时 `Continue current Claude session (Recommended)` 排在第一位

#### Scenario: 无法提问

- **WHEN** 存在可续接的任务，但宿主当前没有提问工具
- **THEN** 新开会话执行，不阻塞等待

#### Scenario: 有 rescue 正在运行

- **WHEN** 存在一个更早的可续接任务，同时当前会话有一个 rescue 正在运行，用户发起一个没有带 `--resume` 或 `--fresh` 的新 rescue
- **THEN** 不询问，直接新开会话

#### Scenario: 询问期间候选发生了变化

- **WHEN** 询问时展示的是任务 T1，用户回答之前，另一个 rescue 任务 T2 结束并成为最新的可续接任务，然后用户选择续接
- **THEN** 续接的是 T1 对应的 Claude 会话，而不是 T2

### Requirement: 执行模式与交付

`rescue` SHALL 默认在前台运行，等 Claude 结束后原样返回结果，不加任何前言、总结或后续动作。指定 `--background` 时 SHALL 立即返回任务 ID 和查询方式。Codex 主动委派（用户没有明确要求调用 rescue）时，SHALL 一律在前台运行，在同一次调用中拿到结果，不使用后台模式。调用方 MUST NOT 为同一项任务重复启动 rescue。

#### Scenario: 前台完成

- **WHEN** 用户运行 `rescue --wait 修复这个拼写错误`
- **THEN** Codex 等 Claude 结束后，原样展示 Claude 的最终回答

#### Scenario: 主动委派

- **WHEN** Codex 在修复卡住后主动把任务委派给 Claude
- **THEN** 以前台方式运行，Codex 在同一次调用中拿到并转交 Claude 的结果，不需要用户再调用 `status` 或 `result`

#### Scenario: 执行失败

- **WHEN** Claude 进程以错误结束，例如登录已失效
- **THEN** 调用方报告运行时给出的错误原因并停止，不会重新启动任务

### Requirement: 结果附带续接命令

当任务已经建立 Claude 会话（即可续接）时，rescue 的结果 SHALL 附带该会话 ID，以及可以直接复制执行的 `claude --resume <session-id>` 命令。没有建立会话的任务 MUST NOT 给出续接命令。

#### Scenario: 在 Claude 中接着聊

- **WHEN** 一个 rescue 任务正常完成后，用户查看结果
- **THEN** 结果末尾给出 `claude --resume <session-id>`，在终端执行即可进入同一个 Claude 会话

#### Scenario: 没有建立会话

- **WHEN** 任务在 Claude 产生结果事件之前就失败了
- **THEN** 结果中不出现 `claude --resume` 命令

### Requirement: 主动委派的边界

Codex SHALL 只在以下情况主动调用 `rescue`：修复卡住了、需要一份独立诊断（尤其是前面的调查没有结果时）、或者需要大量实现工作。对于主会话自己很快就能完成的简单请求，Codex MUST NOT 主动委派。

#### Scenario: 简单请求

- **WHEN** 用户请求改一个变量名
- **THEN** Codex 自己完成，不调用 `rescue`
