# Proposal

## Why

[openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) 让 Claude Code 用户可以把代码审查和任务交给 Codex。现在要反过来：让 Codex 用户在会话中把审查和任务交给本机的 Claude Code CLI（`claude`）。

[nousyn/kimi-code-plugin](https://github.com/nousyn/kimi-code-plugin) 已经验证了"Codex 插件调用外部 CLI"这套骨架是可行的。但它受 Kimi CLI 的能力限制，删减或降级了原版的一些功能，例如 effort、强制只读、结构化输出、review 范围选择、status 等待和会话隔离。Claude CLI 的能力与 Codex CLI 接近，这些功能可以补回来。

本次变更的思路是：骨架沿用 kimi，功能以 codex-plugin-cc 为准，同时为以后接入 Antigravity 等宿主保留扩展点。

## What Changes

- 新建一个 Codex 插件，名为 `claude-code`。仓库根目录就是插件根目录，提供根目录 `plugin.json`（Agent Plugins schema）和 `.agents/plugins/marketplace.json`，无需构建，零依赖。
- 提供 7 个 skill，命令、参数和交互行为对齐 codex-plugin-cc：`setup`、`review`、`adversarial-review`、`rescue`、`status`、`result`、`cancel`。
- 新建零依赖的 companion 运行时 `runtime/claude-companion.mjs`：
  - 以一次性的 `claude -p --output-format stream-json` 进程执行 Claude；
  - 自己负责后台 detach、任务落盘、进度提取和结果判定；
  - 不包含任何宿主判断。
- `review` 使用移植自 kimi-code-plugin 的标准审查 prompt，并把解析后的审查范围写入 prompt（实测内置 `/code-review` 无法按指定范围审查）；`adversarial-review` 使用移植过来的对抗式 prompt，配合 `--json-schema` 输出结构化结果。两者都在只读权限下运行，并且不加载被审仓库的项目级和本地设置，避免被审改动自带的 hook 在审查时执行。
- `rescue` 支持以下能力：
  - `--model` 和 `--effort`；
  - 可写与只读两种模式：运行时不带 `--write` 时就是只读，skill 只在本次请求已授权修改时才加 `--write`；
  - `--resume` 和 `--fresh`；
  - 未指定 `--resume` / `--fresh`、存在可续接的任务、并且没有 rescue 正在运行时，先询问"继续上一个会话还是新开"；选择续接时，续接的就是询问时展示的那个任务。
- 任务用 `CODEX_THREAD_ID` 标记所属会话。不提供会话结束 hook：宿主验收发现 Codex 不加载插件自带的 hook（design D2），与 kimi 一致，任务记录保留到被 `cancel` 或按历史保留规则过期。
- 宿主适配说明放在 `harnesses/codex/runtime.md`，skill 本身不写宿主相关的工具调用。
- 相对 kimi 骨架的修正：
  - 任务存储改为每个任务一个目录，记录采用原子写入，终态只能写入一次；
  - 运行时提供 `--json` 输出，并自行判定任务结果；
  - 状态目录由 `.kimi-plugin/` 改名为 `.cc-plugin/`，并且让 git 忽略它，不再需要在审查逻辑里专门排除；
  - 只保留 Codex 一个宿主的清单和 harness；
  - 状态目录的内容按不可信输入处理（design D9）：被 git 跟踪的内容、符号链接、格式不对的记录一律拒绝。
- 明确不做的功能：
  - `transfer`（把 Codex 会话转为 Claude 会话）；
  - Stop review gate（每轮结束自动复核）；
  - rescue 转发子代理（Codex 插件不支持自带子代理）。

## Capabilities

### New Capabilities

- `plugin-packaging`：插件清单、marketplace、skill 发现与调用策略，以及宿主适配层的边界。
- `claude-readiness`：检查 `claude` CLI 是否安装和登录，缺失时提供安装引导。
- `code-review`：只读的 review 和 adversarial-review，包括审查目标的选择、前台或后台的选择，以及输出约定。
- `rescue-delegation`：把任务交给 Claude 执行，包括写权限、模型和 effort、会话续接，以及交付约定。
- `job-management`：任务的落盘、会话隔离、`status` / `result` / `cancel`。

### Modified Capabilities

（无。这是一个新项目，`openspec/specs/` 下目前没有任何 spec。）

## Impact

- **新增文件**：仓库全部内容，包括 `plugin.json`、`.agents/plugins/marketplace.json`、`skills/*`、`harnesses/codex/runtime.md`、`runtime/**`、`tests/**`、`README.md`。
- **外部依赖**：
  - 本机需要 Node.js ≥ 18.18；
  - 需要已登录的 Claude Code CLI；
  - Codex 需要支持根目录 `plugin.json`（已在 0.177.4 上确认）。
- **运行时写入**：只写目标工作区根目录下的 `.cc-plugin/`，该目录对 git 不可见。
- **费用**：每次 review 或 rescue 都会消耗用户的 Claude 额度。例如一次很小的 review 实测约 0.19 美元。
