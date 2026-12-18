# rescue-delegation Specification

## Purpose

让 Codex 在用户授权的范围内，把一项调查、修复或实现任务完整交给 Claude 执行。支持模型和 effort 选择、可写或只读、续接上一次会话，并约定结果如何交付给用户。

## Requirements

### Requirement: 原样转交任务

用户显式调用 `rescue` 时，Codex SHALL 把用户提供的任务正文原样交给 Claude，MUST NOT 改写任务内容或附加额外步骤。显式调用和主动委派的控制参数均须写在任务文本之前。从第一个不是控制参数的词、第一个不认识的 `--词`、或单独的 `--` 之后开始，后面的所有内容（包括形如 `--model`、`--write` 的文字）都视为任务文本。控制参数写成 `--选项=值` 时 SHALL 报错。如果没有任务文本且没有指定 `--resume`，调用方 SHALL 先问用户要让 Claude 做什么，问清楚之前 MUST NOT 启动。

#### Scenario: 任务文本里包含类似参数的文字

- **WHEN** 用户运行 `rescue 修复解析器，让它支持 --model 这个参数`
- **THEN** Claude 收到的任务文本中完整保留 `--model 这个参数`，这几个字不会被当作模型选择

#### Scenario: 任务文本以不认识的参数开头

- **WHEN** 用户运行 `rescue --dry-run --write is not working`
- **THEN** `--dry-run --write is not working` 整体作为任务文本，任务以只读模式运行

#### Scenario: 没有给任务

- **WHEN** 用户只运行了 `rescue`，后面什么都没写
- **THEN** Codex 先询问要 Claude 做什么，不会启动任何任务

#### Scenario: 用户直接提供多行任务

- **WHEN** 用户把带缩进和末尾换行的多行任务作为一个完整正文参数交给 `rescue`
- **THEN** Claude CLI 收到同样的正文，包括首尾空白和换行，不附加 Codex 的分析或验收步骤

#### Scenario: 正文只有空白

- **WHEN** 用户只提供空白正文且未选择 `--resume`
- **THEN** Codex 先询问任务，直接调用 companion 则报缺少任务，均不启动 Claude

### Requirement: 只有在已授权修改时才可写

运行时 SHALL 默认使用与两种审查相同的只读工具限制，只有带 `--write` 时才可写。Codex SHALL 仅在用户已授权修改且本次交给 Claude 的工作确实要求修复或实现时加 `--write`。只读请求、独立诊断、根因调查、第二意见和备选方案 MUST NOT 加 `--write`。每次调用（包括 `--resume` 和按候选 ID 续接）都 SHALL 重新判断。主动委派时 Codex SHALL 将修改限定在用户授权和分配范围的交集，MUST NOT 与 Claude 同时编辑相同文件。Codex SHALL 对照委派前已有改动和执行后的实际差异核实范围，即使执行失败也要检查。发现越界或无法区分来源时，须暂停依赖这些改动的后续工作，说明涉及的路径、差异和不确定性，不自动回滚或宣称修复完成。

#### Scenario: 请求修复

- **WHEN** 用户运行 `rescue 修复失败的测试`
- **THEN** 任务以可写模式运行，Claude 可以修改工作区中的文件

#### Scenario: 只读调查

- **WHEN** 用户运行 `rescue 只调查为什么 CI 变慢，不要改代码`
- **THEN** 任务在只读模式下运行，Claude 无法修改项目文件，companion 按原约定记录任务

#### Scenario: 主动委派诊断

- **WHEN** Codex 在用户没有授权修改的情况下，主动把一项独立诊断交给 Claude
- **THEN** 任务以只读模式运行

#### Scenario: 只读调查之后续接

- **WHEN** 上一次是只读调查，用户接着运行 `rescue --resume 再深入看看`
- **THEN** 本次请求没有授权修改，仍以只读模式运行。只有当用户说 `rescue --resume 照这个结论修掉` 时，才以可写模式运行

#### Scenario: 整体修复已授权，本次仅要第二意见

- **WHEN** 用户允许修复失败用例，Codex 仅委派 Claude 调查根因或提出替代方案
- **THEN** 本次不加 `--write`，即使同一 Claude 会话上次可写

#### Scenario: 委派部分实现

- **WHEN** 用户允许修改解析器和测试，Codex 只把解析器修复交给 Claude
- **THEN** Codex 给本次修复加 `--write`，明确限定 Claude 只改解析器，等待其结束后再编辑同一文件

#### Scenario: 主动委派越界且工作区已有修改

- **WHEN** 委派前测试文件已有用户改动，Codex 只委派解析器修复，Claude 还改写测试并新增未分配文件，随后报告成功或异常退出
- **THEN** Codex 对照原有改动指出测试和新增文件的范围异常，区分已确认与无法归因的差异，保留现场，不覆盖用户修改、不继续依赖越界结果或报告任务已完成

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

companion 另有一个内部参数 `--resume-job <id>`，只供 skill 在用户回答"续接"之后使用，不出现在面向用户的参数说明中。它只续接当前工作区中符合当前会话筛选条件的指定任务。指定 ID 属于另一 Codex 线程时 SHALL 报错，不启动 Claude。没有线程 ID 时沿用不做会话过滤的规则。该任务不可续接，或当前工作区中当前会话仍有 Rescue 正在运行或留有进程时 SHALL 报错，MUST NOT 改选其他任务。`--resume-job` 必须带非空的任务 ID 和任务文本，缺少任一项时 SHALL 报错，MUST NOT 改为新开会话。`--resume-job` 与 `--resume`、`--fresh` 任意组合使用时 SHALL 报错。

#### Scenario: 内部续接参数缺少任务文本

- **WHEN** companion 收到 `rescue --resume-job <id>`，后面没有任务文本
- **THEN** 命令报错，不启动 Claude

#### Scenario: 查看其他会话不授予内部续接资格

- **WHEN** 会话 B 从工作区列表发现会话 A 的可续接任务，向内部续接参数传入 A 的 ID
- **THEN** 拒绝续接，不改选 B 的其他任务，不启动 Claude，显式按 ID 查询仍可用

### Requirement: 有可续接会话时先询问

当用户既没有给 `--resume` 也没有给 `--fresh`，当前工作区中属于当前会话的任务里存在可续接的 rescue，并且没有 rescue 正在运行或仍有进程时，调用方 SHALL 通过宿主的提问机制询问一次，选项为 `Continue current Claude session` 和 `Start a new Claude session`，按用户语言使用等义措辞。如果用户的话明显是在接着上一次做（例如"继续"、"接着做"、"应用那个修复"），续接选项 SHALL 排在第一位并标注推荐。否则新开选项排在第一位。用户选择续接时，SHALL 按询问时展示的那个任务 ID、通过 `--resume-job` 续接。如果执行时该任务已经不可续接，或者有 rescue 正在运行，SHALL 报错，MUST NOT 改选其他任务。

#### Scenario: 用户在接着做

- **WHEN** 存在可续接的任务，用户说"rescue 继续深挖"
- **THEN** 询问时 “继续当前 Claude 会话（推荐）”排在第一位

#### Scenario: 无法提问

- **WHEN** 存在可续接的任务，但宿主当前没有提问工具
- **THEN** 新开会话执行，不阻塞等待

#### Scenario: 有 rescue 正在运行

- **WHEN** 存在一个更早的可续接任务，同时当前会话有一个 rescue 正在运行，用户发起一个没有带 `--resume` 或 `--fresh` 的新 rescue
- **THEN** 不询问，直接新开会话

#### Scenario: 询问期间候选发生了变化

- **WHEN** 询问时展示的是任务 T1，用户回答之前，另一个 rescue 任务 T2 结束并成为最新的可续接任务，然后用户选择续接
- **THEN** 仅续接 T1 对应的 Claude 会话

### Requirement: 执行模式与交付

用户明确要求通过 Rescue 把任务交给 Claude 时，Claude SHALL 接手该任务及其验证。显式调用默认前台，Codex SHALL 等待并原样返回结果，不加前言、总结、二次验证或后续修复。显式 `--background` 启动成功时 companion SHALL 立即返回任务 ID 和查询方式。用户同时要求最终结果时，Codex SHALL 按 `job-management` 的后台交付规则等待原任务并原样交付。Codex 自行选择 Rescue 协助原任务时，SHALL 在前台等待同一次执行，核实结果、继续剩余工作并对最终交付负责。两种路径均 MUST NOT 为同一项委派重复启动 Rescue。

#### Scenario: 前台完成

- **WHEN** 用户运行 `rescue --wait 修复这个拼写错误`
- **THEN** Codex 等 Claude 结束后，原样展示 Claude 的最终回答

#### Scenario: 主动委派

- **WHEN** Codex 在修复卡住后主动把任务委派给 Claude
- **THEN** Codex 前台取回 Claude 的结果，核对实际改动和相关测试，继续原任务并交付验证结论，无需用户调用 `status` 或 `result`

#### Scenario: 执行失败

- **WHEN** Claude 进程以错误结束，例如登录已失效
- **THEN** 显式调用报告运行时给出的错误原因并停止。主动委派时 Codex 说明失败，核对可能已有的改动，在授权内继续可完成的工作或说明阻塞。两种路径均不自动重启 Claude

#### Scenario: 显式后台启动

- **WHEN** 用户指定 `rescue --background` 且只要求启动任务
- **THEN** 启动成功后返回该任务的 ID 和查询方式，本轮不轮询，不把启动成功说成任务已完成

#### Scenario: 显式后台并要求最终结果

- **WHEN** 用户要求“用 Rescue 后台调查，完成后把结果给我”
- **THEN** Codex 保持后台执行，在本次交互中按启动返回的 ID 取回并原样交付最终结果和已有的续接提示

#### Scenario: 主动委派的结论与证据不符

- **WHEN** Claude 声称问题已经解决，但 Codex 复跑原失败用例仍然失败
- **THEN** Codex 不把 Claude 的回答当作成功证据，继续授权范围内的排查或修复，交付实际验证结果及未解决事项

### Requirement: 结果附带续接命令

当任务已经建立 Claude 会话（即可续接）时，companion 的 rescue 结果 SHALL 附带会话 ID 和可复制的 `claude --resume <session-id>` 命令。没有建立会话的任务 MUST NOT 给出续接命令。显式调用原样保留结果尾部。主动委派后的主会话答复由 Codex 根据原任务组织，无需复制该尾部。

#### Scenario: 在 Claude 中接着聊

- **WHEN** 一个 rescue 任务正常完成后，用户查看结果
- **THEN** 结果末尾给出 `claude --resume <session-id>`，在终端执行即可进入同一个 Claude 会话

#### Scenario: 没有建立会话

- **WHEN** 任务在 Claude 产生结果事件之前就失败了
- **THEN** 结果中不出现 `claude --resume` 命令

### Requirement: 主动委派的边界

Codex SHALL 仅在修复受阻、已有调查未定位根因、需要独立诊断、第二意见或备选实现方案，或 Claude 参与实质性实现有明确收益时自行决定是否调用 `rescue`。MUST NOT 仅因规模大而委派，也不得主动委派简单请求或用 Rescue 替代普通代码审查。用户禁止委派或明确指定其他执行者时 MUST NOT 主动调用。无需固定失败次数或额外的委派确认，仍 SHALL 遵守宿主审批和既有续接选择流程。

#### Scenario: 简单请求

- **WHEN** 用户请求改一个变量名
- **THEN** Codex 自己完成，不调用 `rescue`

#### Scenario: 调查受阻

- **WHEN** 已有排查无法解释可复现的失败，用户希望独立诊断，未要求具体执行者
- **THEN** Codex 可以直接选择 Rescue，不要求先失败若干次，也不另问是否同意委派

#### Scenario: 大量重复修改

- **WHEN** 任务涉及很多文件，但已有明确的机械替换方式，委派没有额外收益
- **THEN** Codex 不因文件多而主动调用 Rescue

#### Scenario: 普通审查或用户限制

- **WHEN** 用户只要求普通代码审查、明确禁止委派或明确指定其他执行者
- **THEN** Codex 不主动启动 Rescue，现有审查入口仍遵守显式调用规则

### Requirement: 主动委派的上下文

主动委派时，Codex SHALL 把交给 Claude 的具体工作说明清楚，可按需整理任务目标、授权边界、已验证事实、相关文件和验收条件。MUST NOT 自动转交完整宿主会话历史。需要独立诊断时 SHALL 提供可核对的现象和证据，避免用未经证实的推断引导结论。

#### Scenario: 多轮讨论后的局部委派

- **WHEN** 用户说“按刚才的方案继续”，此前已约定只改解析器、保持接口不变并通过指定测试，Codex 决定委派该修复
- **THEN** Claude 收到可以独立理解的修复目标、文件范围、接口限制和测试要求，不包含无关对话

#### Scenario: 独立诊断保留事实

- **WHEN** 已确认某用例失败，Codex 怀疑缓存有问题但尚无证据
- **THEN** Claude 收到失败现象、复现条件和已核实的排查结果，任务不预设缓存是根因
