# claude-readiness Specification

## Purpose

在调用 Claude 之前，确认本机的 Claude Code CLI 已安装并已登录。缺失时给出可执行的修复办法，避免在审查或任务执行中途才失败。具体功能（例如内置 `/code-review`、可写模式所用的权限模式）是否可用，不在 setup 的检查范围内，由对应命令在运行时失败并给出提示。

## Requirements

### Requirement: setup 报告就绪状态

`setup` SHALL 报告以下信息：`claude` 是否可执行及其版本、是否已登录、本机是否有可用的 npm。运行时 SHALL 提供 `--json` 输出，其中包含上述每一项的检查结果。

#### Scenario: 一切就绪

- **WHEN** `claude` 已安装且已登录，用户运行 `setup`
- **THEN** 输出显示已就绪，并列出 `claude` 的版本

#### Scenario: 已安装但未登录

- **WHEN** `claude` 已安装但没有登录
- **THEN** 输出显示未就绪，并提示用户运行 `claude auth login`

#### Scenario: 在宿主沙箱中检查登录

- **WHEN** `setup` 在 Codex 沙箱中运行（环境变量 `CODEX_SANDBOX` 存在），登录检查失败
- **THEN** 输出不直接断言未登录，而是提示沙箱可能挡住了登录检查，需要以提权方式重新运行 `setup`

### Requirement: 缺少 CLI 时询问是否安装

当 `claude` 不可用而 npm 可用时，`setup` SHALL 通过宿主的提问机制询问用户一次是否安装。选项依次为 `Install Claude Code (Recommended)` 和 `Skip for now`。只有用户选择安装后，才 SHALL 执行 `npm install -g @anthropic-ai/claude-code`，并在安装完成后重新检查。npm 执行失败时 SHALL 仍展示重新检查的结果和失败原因，并以非零状态退出，与"检查发现未就绪"区分开。

#### Scenario: 用户同意安装

- **WHEN** `claude` 缺失、npm 可用，且用户选择安装
- **THEN** 执行 npm 全局安装，然后重新运行检查，并展示新的检查结果

#### Scenario: 安装失败

- **WHEN** 用户选择安装，但 npm 安装失败
- **THEN** 展示重新检查的结果和安装失败的原因，`setup` 以非零状态退出

#### Scenario: 无法提问或用户跳过

- **WHEN** `claude` 缺失，但宿主当前没有提问工具，或者用户选择跳过
- **THEN** 不执行任何安装，展示原来的检查结果和手动安装命令

#### Scenario: npm 也不可用

- **WHEN** `claude` 和 npm 都不可用
- **THEN** 不询问是否安装，只报告缺失并给出安装指引

### Requirement: 其他命令在执行前确认 CLI 可用

`review`、`adversarial-review`、`rescue` 在需要启动 Claude 时 SHALL 先确认 `claude` 可执行。审查目标为空时不启动 Claude，按"没有可审查的内容"正常退出，不做这项检查。不可执行时 SHALL 以非零状态退出，错误信息中指向 `setup`，并且 MUST NOT 创建任何任务记录。

#### Scenario: 未安装就发起审查

- **WHEN** `claude` 不在 PATH 中，用户在有可审查改动的仓库中运行 `review`
- **THEN** 命令立即失败，提示用户运行插件的 `setup`，也不会留下"运行中"的任务
