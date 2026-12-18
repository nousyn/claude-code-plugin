# job-management Specification

## Purpose

把每次 review 和 rescue 的运行记录为任务，并按 Codex 会话隔离。提供 `status`、`result`、`cancel` 来查看、收取和终止任务，同时保证并发运行时任务记录不会丢失，也不会污染目标仓库。

## Requirements

### Requirement: 任务记录保存在仓库内的 .cc-plugin 目录

运行时 SHALL 为每次 review、adversarial-review 和 rescue 运行创建一条任务记录，存放在目标工作区根目录下的 `.cc-plugin/` 中。这个目录 SHALL 被 git 忽略：它不会出现在 `git status` 中，不会被当作可审查的改动，也不会被误提交。每个 worktree SHALL 使用自己根目录下的 `.cc-plugin/`。

#### Scenario: 运行后检查仓库

- **WHEN** 在一个干净的仓库中运行一次 `review --background` 之后
- **THEN** 仓库根目录下出现 `.cc-plugin/`，而 `git status` 仍然是干净的

#### Scenario: 状态目录不会被审查

- **WHEN** `.cc-plugin/` 中已经有任务记录，工作区没有其他改动，当前分支相对默认分支也没有差异，用户运行 `review`
- **THEN** 命令报告没有可审查的内容，不会把 `.cc-plugin/` 当作改动

#### Scenario: 状态目录不会影响分支审查

- **WHEN** `.cc-plugin/` 中已经有任务记录，工作区没有其他改动，而当前分支相对默认分支已有提交，用户运行 `review`
- **THEN** 审查目标是当前分支相对默认分支的差异

### Requirement: 统一的任务状态

每个任务 SHALL 处于以下状态之一：`running`（运行中）、`completed`（成功）、`failed`（失败）、`cancelled`（已取消）、`unknown`（结果无法确认）。终态按以下规则判定：

- 被 `cancel` 终止的：`cancelled`；
- 收到 Claude 的成功结果事件：`completed`；
- 收到 Claude 的错误结果事件；或者没有结果事件，但 Claude 以非零退出码退出；或者进程启动失败：`failed`，原因取自错误结果事件或 stderr 的末尾内容；
- 没有结果事件，并且退出码未知（例如被信号杀掉，或者负责记录的进程已经不在）或为零：`unknown`。

`status` 和 `result` 对同一个任务 SHALL 报告相同的状态。

#### Scenario: 进程被外部杀掉

- **WHEN** 某个后台任务的整个进程组在产生结果事件之前被系统杀掉
- **THEN** `status` 和 `result` 都把它报告为 `unknown`（结果无法确认），不会编造成功或某个具体的失败原因

#### Scenario: 认证失败且没有结果事件

- **WHEN** Claude 因为认证失败、以非零退出码退出，并且没有输出结果事件
- **THEN** `status` 显示 `failed`，`result` 给出 stderr 中的认证错误，并指向 `setup`

#### Scenario: 认证失败且有错误结果事件

- **WHEN** Claude 输出了一个错误结果事件，内容是认证失败
- **THEN** `status` 显示 `failed`，`result` 给出该事件中的错误信息，并指向 `setup`

#### Scenario: 进程没能启动

- **WHEN** CLI 检查已经通过，但启动 Claude（前台）或 worker（后台）时 spawn 报错
- **THEN** 仍然留下一条任务记录，`status` 和 `result` 都报告 `failed`，原因是 spawn 的错误信息

### Requirement: 终态不可被改写

每个任务的终态 SHALL 只能写入一次：多个写入方（负责记录的进程、`cancel`、兜底判定）同时尝试时，只有最先写成功的那一个生效，其余写入失败并被放弃，不需要任何锁或等待。任务一旦进入终态，后续任何写入都 MUST NOT 改变它的状态。已经被删除的任务 MUST NOT 被迟到的写入重新创建，包括它的记录、终态和输出文件。前台命令的输出和退出码 SHALL 以最终生效的终态为准：自己的写入输给了别人时，报告别人写入的终态；任务已被删除时，报告任务已被清理，并以非零状态退出。

#### Scenario: 取消和完成几乎同时发生

- **WHEN** 负责记录的进程正准备写入 `completed`，此时用户执行了 `cancel`
- **THEN** 两者之中先写成功的那一方决定最终状态，另一方的写入失败并被放弃，之后状态不再变化

#### Scenario: 前台任务被另一个会话取消

- **WHEN** 一个前台 rescue 正在运行，另一个会话对它执行了 `cancel <id>`，随后前台的 Claude 进程退出
- **THEN** 前台命令报告 `cancelled` 并以非零状态退出，与之后 `status <id>` 显示的状态一致

### Requirement: 并发写入不丢失记录

多个任务同时创建、更新或结束时，每个任务的最终状态都 SHALL 被保留。读取时如果遇到某一条损坏的记录，SHALL 只跳过这一条，MUST NOT 删除或重置其他任务的记录。

#### Scenario: 两个后台任务同时结束

- **WHEN** 任务 A 和 B 几乎同时结束，与此同时 `status <A的ID> --wait` 和 `status <B的ID> --wait` 正在轮询
- **THEN** 两个任务都进入正确的终态，`result <A的ID>` 和 `result <B的ID>` 都能取回各自的结果

#### Scenario: 某条记录被截断

- **WHEN** 某个任务的记录文件内容不完整
- **THEN** `status` 跳过这条记录，并照常列出其他所有任务

### Requirement: 按 Codex 会话隔离

运行时 SHALL 用环境变量 `CODEX_THREAD_ID` 给任务标记所属会话。默认的 `status` 列表（含 `--all`）、不带任务 ID 的 `result`、`cancel` 和续接查找 SHALL 只考虑当前会话的任务。如果没有 `CODEX_THREAD_ID`，则不做过滤。这些查找都只在当前工作区的 `.cc-plugin/` 中进行，同一会话在其他 worktree 中的任务不可见。只有 `status --workspace` 列表显式扩大到本工作区全部会话。按 ID 的 `status`、`result`、`cancel` SHALL 继续支持同工作区跨会话操作。内部 `--resume-job` 遵守当前会话筛选条件。

#### Scenario: 两个 Codex 会话在同一个仓库

- **WHEN** 会话 A 和会话 B 各启动了一个后台任务，然后会话 A 运行 `status`
- **THEN** 只列出会话 A 的任务

#### Scenario: 用 ID 跨会话查询

- **WHEN** 会话 A 运行 `result <会话B的任务ID>`
- **THEN** 能取回该任务的结果

#### Scenario: 查看其他会话后仍保持默认范围

- **WHEN** B 通过 `status --workspace` 发现 A 的任务，B 自己没有任务
- **THEN** B 后续不带 ID 的列表、取结果、取消和续接仍不选择 A 的任务，显式指定 A 的任务 ID 可以查询或取消

#### Scenario: 工作区与 worktree 隔离

- **WHEN** 同仓库的另一 worktree 也存在任务，或当前调用没有 `CODEX_THREAD_ID`
- **THEN** 工作区查询只列本 worktree 的任务。缺少线程 ID 时默认列表与工作区列表的任务范围一致

### Requirement: 后台任务独立于宿主运行并自行记录终态

`--background` SHALL 由运行时自己把执行过程脱离出去，并立即返回任务 ID，不依赖宿主的后台执行能力。后台任务结束时，SHALL 由运行时自己把终态写入任务记录，不依赖之后是否有人运行过 `status`。

#### Scenario: 启动后台任务

- **WHEN** 用户运行 `rescue --background 调查不稳定的测试`
- **THEN** 命令在 Claude 结束之前就返回任务 ID，之后 `status` 显示该任务正在运行

#### Scenario: 不经过 status 直接取结果

- **WHEN** 一个后台任务已经正常结束，期间没有任何人运行过 `status`，用户直接运行 `result <id>`
- **THEN** 取回该任务的完整结果，状态为 `completed`；如果是 rescue，它也能被 `--resume` 选为续接对象

### Requirement: 每个任务拥有独立的进程组

每个任务的 Claude 进程（前台和后台都一样）SHALL 运行在自己独立的进程组中。`cancel` SHALL 只终止目标任务的进程组，包括它派生出的所有子进程，MUST NOT 影响其他进程。

#### Scenario: 取消前台任务

- **WHEN** 一个前台任务正在运行，此时 Claude 派生的测试进程也在运行，同一台机器上还有一个无关进程，用户从另一个会话执行 `cancel <id>`
- **THEN** 该任务的 Claude 进程和测试进程都退出，无关进程不受影响

### Requirement: 区分"是否已有结果"和"是否还有进程"

任务的状态和它的进程是否存活是两件事，SHALL 分开判断：

- **是否已有结果**：已经写入终态的任务就是已结束；还没有写入终态的任务，状态是 `running`。
- **是否还有进程**：任务的进程组中还有存活的进程，并且这个进程组确实属于该任务（见"进程组归属核对"），就算还有进程。
- **负责记录的进程**：前台任务是 companion，后台任务是 worker。它负责在 Claude 结束后写入终态，自己也可以在进程组之内。

`cancel` 和历史保留 SHALL 以"是否还有进程"为准：只要还有进程，任务就始终可以被终止，记录也 MUST NOT 被删除。已经写入 `cancelled`、但仍有进程的任务，SHALL 在 `status` 中显示为"已取消，但仍有进程在运行"。

#### Scenario: 只有负责记录的进程死了

- **WHEN** 一个后台任务中，负责写回终态的进程被 `kill -9`，而它启动的 Claude 进程还在运行
- **THEN** `status` 仍然显示这个任务正在运行，`cancel <id>` 能终止仍在运行的 Claude 进程

#### Scenario: Claude 退出了，但它派生的进程还在

- **WHEN** Claude 已经给出成功结果并退出，负责记录的进程写入了 `completed`，而 Claude 派生的一个测试进程仍在运行
- **THEN** 任务状态是 `completed`，`status` 提示该任务仍有进程在运行，`cancel <id>` 能终止这些进程，但不改变 `completed` 状态

### Requirement: 兜底判定

还没有终态的任务，只有在负责记录的进程已经不在、并且任务也没有任何进程时，才 SHALL 进行兜底判定：按事件日志中是否有结果事件写入 `completed`、`failed` 或 `unknown`。只要负责记录的进程还在，兜底判定 MUST NOT 进行，因为只有它知道 Claude 的退出码。这条限制只针对兜底判定：`cancel` 随时可以尝试写入 `cancelled`，与负责记录的进程按"先写成功者为准"竞争。

所有需要判断任务是否在运行的地方（`status`、`result`、`cancel`、续接候选的查找、`--resume`、rescue 启动前的检查）SHALL 使用同一套判断，并在条件满足时当场完成兜底判定，不依赖之前是否运行过 `status`。

#### Scenario: 前台 companion 还没来得及写入

- **WHEN** 前台任务中 Claude 以非零退出码退出、没有输出结果事件，companion 还没有写入终态，此时另一个会话运行了 `status <id>`
- **THEN** `status` 仍然显示正在运行；companion 随后写入 `failed`，原因取自 stderr

#### Scenario: 崩溃之后直接续接

- **WHEN** 一个 rescue 的 worker 和 Claude 进程都被 `kill -9`，之后没有人运行过 `status`，用户直接发起 `rescue --resume`
- **THEN** 这个任务当场被兜底判定为终态，不再被当作"有 rescue 正在运行"而阻止续接

### Requirement: 进程组归属核对

向一个任务的进程组发送信号之前，运行时 SHALL 核对归属：如果 ID 等于进程组 ID 的那个进程还在，并且它当前的启动时间和任务记录中的启动时间都能读到，两者不一致时说明进程组 ID 已被复用，MUST NOT 发送信号，并视为该任务已经没有进程。任一启动时间读不到时，无法做这项检测，按原版 codex-plugin-cc 的做法视为该任务的进程组。组长已经不在时，同样直接视为该任务的进程组。已知限制见 design 的风险部分。

#### Scenario: 进程组 ID 被复用

- **WHEN** 一个已结束任务的进程组 ID 被系统分配给了一个无关的新进程组，随后运行 `cancel <该任务ID>`
- **THEN** 无关的进程组不会收到任何信号

#### Scenario: 读不到启动时间

- **WHEN** 任务记录中没有启动时间（或 `ps` 读不到），而 ID 等于进程组 ID 的进程仍在，用户运行 `cancel <该任务ID>`
- **THEN** 无法做复用检测，按该任务的进程组处理，`cancel` 照常终止它

### Requirement: 状态目录内容不可信

运行时 SHALL 把 `.cc-plugin/` 下的内容当作不可信输入。`.cc-plugin/` 下存在被 git 跟踪的路径时，读写状态目录的命令 SHALL 报错退出，MUST NOT 读取、写入或删除其中的内容。状态目录、其子目录、单个任务目录及其中的文件 MUST NOT 通过符号链接访问。`job.json` 字段不合法的任务 SHALL 视为无效记录，MUST NOT 参与 `cancel`、历史保留和续接。

#### Scenario: 分支提交了状态目录

- **WHEN** 当前分支提交了 `.cc-plugin/jobs/task-x/job.json`，用户运行 `status` 或 `cancel`
- **THEN** 命令报错说明 `.cc-plugin/` 中有被跟踪的内容，不读取该记录，也不发送任何信号

#### Scenario: 任务目录是符号链接

- **WHEN** `.cc-plugin/jobs/task-x` 是指向另一个 worktree 中任务目录的符号链接，用户运行 `status`
- **THEN** 该任务被视为无效记录，另一个 worktree 中的文件不被读取或修改

#### Scenario: 任务记录字段不合法

- **WHEN** 某个 `job.json` 中 `group.pgid` 为 0、负数或非整数，或 `lstart` 为空字符串
- **THEN** 该任务在 `status` 中标为无效记录，`cancel` 不会对它发送信号

### Requirement: status 列出任务概况

不带任务 ID 的 `status` SHALL 依次列出：正在运行的任务（附最近最多 4 行进度）、已有终态但仍有进程的任务（始终全部列出，不受条数限制）、最近一个已结束的任务、其余最近的任务（默认最多 8 条，加 `--all` 显示全部）。每个任务 SHALL 显示 ID、类型、状态、阶段、已运行时长或总耗时、摘要，以及可用的后续命令。`--workspace` SHALL 只用于不带 ID 的列表，在文本和 JSON 中标明所属线程或无标记。`--all` 只控制已结束历史的显示数量，可与 `--workspace` 组合。列表沿用工作区历史清理、失联任务兜底及无效记录提示。

#### Scenario: 查看概况

- **WHEN** 当前会话有一个运行中的任务和三个已结束的任务，用户运行 `status`
- **THEN** 先列出运行中的任务和它的最新进度，再列出最近结束的任务，然后是其余任务

#### Scenario: 仍有进程的旧任务不会被挤出列表

- **WHEN** 任务 A 已是 `cancelled` 但仍有进程，之后又有 9 个任务正常结束，用户运行 `status`
- **THEN** A 仍然出现在列表中，并标明仍有进程在运行，用户可以据此执行 `cancel <A的ID>`

#### Scenario: 跨会话查看全部历史

- **WHEN** 多个会话共有超过九个已结束任务，用户运行 `status --workspace --all`
- **THEN** 列出本工作区所有保留任务并标明所属线程，未标记线程的旧任务也可识别，不增加无效记录的可操作入口

#### Scenario: 工作区选项误用于单任务

- **WHEN** 用户给 `status --workspace` 同时传入任务 ID、`--wait` 或 `--timeout-ms`，或给 `cancel` 或 `result` 传入 `--workspace`
- **THEN** 命令报告参数错误，不等待、不取消任务，也不改变后续默认范围

### Requirement: status 等待单个任务

`status <id>` SHALL 显示该任务的完整详情。`status <id> --wait` SHALL 一直轮询到任务结束或超时为止，默认超时 240000 毫秒，可用 `--timeout-ms` 调整，并在输出中标明是否超时。不带任务 ID 使用 `--wait` SHALL 报错。

#### Scenario: 等待超时

- **WHEN** 用户运行 `status <id> --wait --timeout-ms 1000`，而任务一秒内没有结束
- **THEN** 一秒后返回，标明已超时，任务状态仍为运行中

### Requirement: result 展示最终结果

`result` SHALL 默认取当前会话中最近一个已结束的任务，也可以按 ID 指定。它 SHALL 报告任务的终态：`completed` 时完整展示结果，MUST NOT 删减或改写；`failed` 时给出失败原因；`unknown` 时说明结果无法确认；`cancelled` 时说明已取消。任务仍在运行时 SHALL 报错，提示稍后再查。

#### Scenario: 任务仍在运行

- **WHEN** 用户对一个运行中的任务运行 `result <id>`
- **THEN** 命令报错，提示任务还在运行，可以用 `status <id> --wait` 等待

### Requirement: cancel 终止运行中的任务

`cancel <id>` SHALL 终止指定任务，并在它还没有终态时把它标记为 `cancelled`。对于已经有终态但仍有进程的任务，`cancel <id>` SHALL 再次尝试终止，不改变它的终态。终止失败时 SHALL 报错并以非零状态退出，任务保留已经生效的那个终态（可能是 `cancelled`，也可能是更早写入的 `completed` 等），`status` 显示它仍有进程在运行，之后可以重试。不带 ID 时，候选是当前会话中正在运行的任务，以及已有终态但仍有进程的任务：只有一个候选就处理它；有多个时 SHALL 报错，要求给出 ID，所有候选都不受影响；一个都没有时 SHALL 报告没有可取消的任务。`cancel` 只接受 `--json` 和至多一个非空的任务 ID；其他参数、多余的位置参数或空 ID SHALL 报错，MUST NOT 进入不带 ID 的处理。

#### Scenario: 上一次取消没有成功终止进程

- **WHEN** 上一次 `cancel` 写入 `cancelled` 之后就中断了，任务的进程组仍在运行
- **THEN** `status` 显示该任务已取消但仍有进程在运行，再执行一次 `cancel <id>` 会终止这些进程

#### Scenario: 多个任务在运行

- **WHEN** 当前会话有两个运行中的任务，用户运行 `cancel`
- **THEN** 命令报错，要求指定任务 ID，两个任务都不受影响

#### Scenario: 一个已取消但仍有进程，一个正在运行

- **WHEN** 当前会话中任务 A 已是 `cancelled` 但仍有进程，任务 B 正在运行，用户运行不带 ID 的 `cancel`
- **THEN** 命令报错，要求指定任务 ID，A 和 B 都不受影响

#### Scenario: 参数不合法

- **WHEN** 当前会话只有一个运行中的任务，用户运行 `cancel --help` 或 `cancel ""`
- **THEN** 命令报错，该任务不受影响

#### Scenario: 只剩一个已取消但仍有进程的任务

- **WHEN** 当前会话中只有任务 A 是"已取消，但仍有进程"，用户运行不带 ID 的 `cancel`
- **THEN** 再次尝试终止 A 的进程

### Requirement: 有上限的历史保留

每个工作区 SHALL 只保留最近 50 个已结束的任务，更早的记录和输出文件会被清理。正在运行的任务，以及已有终态但仍有进程的任务，MUST NOT 被清理，也不计入这 50 个。保留检查在每次创建新任务时、以及 `status` 列出任务时执行，所以一个任务的进程退出之后，要到下一次检查时才会计入上限，清理可能因此延后。

#### Scenario: 超过上限

- **WHEN** 已结束、且已没有进程的任务有 51 个，此时创建一个新任务或运行 `status`
- **THEN** 其中最早的那个及其输出文件被删除

#### Scenario: 最早的任务仍有进程

- **WHEN** 一共有 51 个已结束的任务，其中最早的那个仍有进程在运行
- **THEN** 计入上限的只有 50 个，所有任务都被保留；第 52 个任务结束后、下一次检查时，删除的是计入上限的任务中最早的那个，仍有进程的那个继续保留

### Requirement: 机器可读的输出

所有子命令 SHALL 支持 `--json`。在 `--json` 模式下，stdout SHALL 只输出一个 JSON 对象，stderr MUST NOT 输出任何内容。进度和诊断信息 SHALL 写入任务日志，或者放在这个 JSON 对象的字段中，错误也同样以 JSON 对象的形式输出。这样，即使宿主把 stdout 和 stderr 合并，整个输出也恰好是一个可以解析的 JSON 对象。

#### Scenario: 宿主会合并输出流

- **WHEN** 调用方在一个合并 stdout 和 stderr 的工具里运行 `rescue --wait --json ...`，运行过程中 Claude 多次调用工具，最终给出的回答里还包含形如 JSON 的文字
- **THEN** 合并后的完整输出能被一次 `JSON.parse` 解析，并从中得到状态、结果和会话 ID

#### Scenario: 出错时的 JSON 输出

- **WHEN** 调用方运行 `result --json no-such-id`
- **THEN** 输出是一个包含错误信息的 JSON 对象，退出码不为零，stderr 为空

### Requirement: 在宿主沙箱中探测任务进程

探测任务进程时，`process.kill(pid, 0)` 返回 `EPERM` SHALL 视为该进程仍在，MUST NOT 据此做兜底判定。`cancel` 在探测中遇到 `EPERM` 时（例如在 Codex 沙箱里取消一个在沙箱外启动的任务），SHALL 报错并提示以提权方式重新运行，MUST NOT 写入终态或发送信号，并以非零状态退出。

#### Scenario: 沙箱里查看沙箱外的任务

- **WHEN** 一个任务在沙箱外运行，用户在沙箱里运行 `status`，探测返回 `EPERM`
- **THEN** 任务显示为 `running`，不写入任何终态

#### Scenario: 沙箱里取消沙箱外的任务

- **WHEN** 一个任务在沙箱外运行，用户在沙箱里运行 `cancel <id>`，探测返回 `EPERM`
- **THEN** 命令报错，提示以提权方式重新运行，任务状态和进程都不受影响

### Requirement: 后台任务按原 ID 交付

`review`、`adversarial-review` 和显式 `rescue` 采用后台执行时，companion SHALL 立即返回启动结果。仅要求启动时，宿主 SHALL 交付任务 ID 和查询方式后停止。用户同时要求最终结果时，宿主 SHALL 保留后台方式，在当前交互中等待并收取同一 ID 的结果。MUST NOT 把启动成功、等待超时或查询命令退出 0 当作任务成功，不得重新启动或取其他任务的结果。空目标、启动失败或没有可用 ID 时 SHALL 按实际响应交付，不进入等待。

#### Scenario: 等待超时后又有新任务完成

- **WHEN** 原任务 T1 仍在运行，等待超时，较新的 T2 已完成
- **THEN** 继续等待 T1，结束后仅取回 T1 的结果，不使用无 ID 的最新结果

#### Scenario: 非成功终态

- **WHEN** 等待的任务进入 `failed`、`cancelled` 或 `unknown`，读取结果命令本身成功
- **THEN** 返回该任务的实际状态和已有原因，不宣称任务成功，不重启

#### Scenario: 查询失败或用户停止等待

- **WHEN** 原 ID 被清理、查询报错或用户要求停止等待
- **THEN** 停止等待并说明实际情况，保留已知 ID。仅停止等待不自动取消任务，不承诺回合结束后另行通知

#### Scenario: 无任务可等待

- **WHEN** 请求后台审查并交付结果，但目标为空或启动失败
- **THEN** 直接说明空目标或返回失败原因，不发起状态轮询，不读取历史任务
