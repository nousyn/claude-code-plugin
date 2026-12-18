# Spec Delta

## MODIFIED Requirements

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

## ADDED Requirements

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
