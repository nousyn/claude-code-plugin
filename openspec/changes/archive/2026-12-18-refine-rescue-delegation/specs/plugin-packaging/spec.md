# Spec Delta

## MODIFIED Requirements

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

### Requirement: 不声明 hook

插件 MUST NOT 声明任何 hook。本插件不依赖宿主加载 hook，会话结束时不会自动清理任务。

#### Scenario: 检查插件文件

- **WHEN** 检查插件目录
- **THEN** 其中没有 `hooks/` 目录，清单中也没有 hook 声明

## ADDED Requirements

### Requirement: 宿主交互语言

在两种审查、Rescue 和任务管理中，Codex 自行组织的说明、提问、选项和操作提示 SHALL 跟随用户当前语言。固定的选项语义、先后顺序和推荐标记 SHALL 保持一致，可使用等义译文。命令、参数、ID、机器字段和要求原样交付的结果或错误 MUST NOT 翻译或改写。

#### Scenario: 中文用户收到英文原始结果

- **WHEN** 中文用户要求等待 Claude 的审查结果，Claude 返回英文回答
- **THEN** Codex 的询问使用中文，原样展示英文结果并保留其中可复制的命令
