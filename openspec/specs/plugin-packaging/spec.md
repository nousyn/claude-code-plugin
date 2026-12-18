# plugin-packaging Specification

## Purpose

定义 `claude-code` 插件如何被 Codex 发现、安装和调用，并划清流程（skill）、宿主适配（harness）与执行（运行时）三层之间的边界，使以后接入新宿主时无需改动运行时。

## Requirements

### Requirement: 仓库根目录即插件根目录

插件 SHALL 以仓库根目录作为插件根目录，在根目录提供符合 Agent Plugins schema 的 `plugin.json`，并在 `.agents/plugins/marketplace.json` 中登记一个 `source.path` 指向根目录的条目。插件 MUST NOT 需要构建步骤、`dist/` 目录或第三方依赖。

#### Scenario: 从仓库安装

- **WHEN** 用户在 Codex 中把本仓库添加为 marketplace，然后安装 `claude-code`
- **THEN** Codex 加载根目录 `plugin.json`，并能发现全部 7 个 skill，过程中无需执行任何安装或构建命令

#### Scenario: 不提供旧版兼容清单

- **WHEN** 检查仓库内容
- **THEN** 仓库中不存在 `.codex-plugin/plugin.json`，也不存在 `.claude-plugin/` 清单

### Requirement: 提供七个 skill 入口

插件 SHALL 提供七个 skill：`setup`、`review`、`adversarial-review`、`rescue`、`status`、`result`、`cancel`。每个 skill 只描述流程和用户意图；执行一律通过同一个 companion 运行时完成。

#### Scenario: 列出 skill

- **WHEN** 插件安装完成后，在 Codex 中查看插件的 skill
- **THEN** 能看到上述七个 skill，且名称与 codex-plugin-cc 的同名命令一一对应

### Requirement: 只能显式调用的 skill

`review`、`adversarial-review`、`status`、`result`、`cancel` SHALL 只在用户明确点名时运行，Codex MUST NOT 自行决定调用它们。`setup` 和 `rescue` SHALL 允许 Codex 根据上下文自行调用。Rescue 的适用条件由 `rescue-delegation` 定义。插件 MUST NOT 探测其他插件或规定跨插件选择、优先级和调度规则，这些决定由宿主管理。已明确要求交付结果的任务可由原 Skill 内部调用 companion 查询该 ID，不触发其他 Skill。

#### Scenario: 用户没有提出审查

- **WHEN** 用户请求的是与审查无关的编码工作
- **THEN** Codex 不会自行调用 `review` 或 `adversarial-review`

#### Scenario: 主动委派

- **WHEN** 用户的任务已经授权修改，而且是受阻的修复或委派有明确收益的实质性实现
- **THEN** Codex 可以在用户没有点名的情况下调用 `rescue`

#### Scenario: 由宿主决定插件选择

- **WHEN** 宿主为任务选择可用插件
- **THEN** 本插件只声明自身能力和适用条件，行为不依赖其他插件的安装情况

#### Scenario: 同一次委托中收取结果

- **WHEN** 用户要求后台审查并在完成后给出结果
- **THEN** 审查入口调用同一个任务的状态和结果命令，无需用户再点名 `status` 或 `result` Skill

### Requirement: 运行时不感知宿主

companion 运行时 SHALL 从自身的安装位置定位 prompt 和 schema 等资源，并以目标项目作为工作目录执行。运行时 MUST NOT 接收宿主参数，也 MUST NOT 按宿主类型走不同的分支。与宿主相关的工具用法 SHALL 只写在 `harnesses/<host>/` 下。

#### Scenario: 从任意目录调用

- **WHEN** 在目标项目目录中，用运行时脚本的绝对路径调用任意子命令
- **THEN** 运行时能找到自身的资源文件，并把目标项目作为审查或任务的工作区

#### Scenario: 接入新宿主

- **WHEN** 以后需要支持一个新宿主
- **THEN** 只需新增该宿主的清单和 `harnesses/<host>/runtime.md`，运行时代码无需任何改动

### Requirement: 不声明 hook

插件 MUST NOT 声明任何 hook。本插件不依赖宿主加载 hook，会话结束时不会自动清理任务。

#### Scenario: 检查插件文件

- **WHEN** 检查插件目录
- **THEN** 其中没有 `hooks/` 目录，清单中也没有 hook 声明

### Requirement: 宿主交互语言

在两种审查、Rescue 和任务管理中，Codex 自行组织的说明、提问、选项和操作提示 SHALL 跟随用户当前语言。固定的选项语义、先后顺序和推荐标记 SHALL 保持一致，可使用等义译文。命令、参数、ID、机器字段和要求原样交付的结果或错误 MUST NOT 翻译或改写。

#### Scenario: 中文用户收到英文原始结果

- **WHEN** 中文用户要求等待 Claude 的审查结果，Claude 返回英文回答
- **THEN** Codex 的询问使用中文，原样展示英文结果并保留其中可复制的命令
