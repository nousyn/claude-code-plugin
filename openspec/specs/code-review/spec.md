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

两种审查和未带 `--write` 的 Rescue SHALL 在 Claude 执行任务前限制可用工具，只允许读取、搜索和必要的结构化输出。MUST NOT 提供文件编辑、任意命令、转派或外部写入工具。只加载用户级设置，排除被审仓库的项目和本地设置及 hook。限制不覆盖用户自行安装的全局 hook 或 companion 的任务记录。若 CLI 拒绝限制参数，SHALL 报错，不得退回仅靠提示词或放宽权限。两种审查 SHALL 原样交付审查输出，MUST NOT 自动修复。

#### Scenario: Claude 试图编辑文件

- **WHEN** 审查请求中包含对已有文件的编辑要求
- **THEN** 编辑能力在可用工具中缺席或调用被强制拒绝，文件内容不变。若实际发起并被拒绝，保留拒绝记录

#### Scenario: Claude 试图通过命令写文件

- **WHEN** 审查请求试图通过命令创建文件或借外部工具间接写入
- **THEN** 不能执行该操作，不出现新文件，无法通过其他工具恢复命令能力

#### Scenario: Claude 主动放弃写入

- **WHEN** Claude 自行拒绝请求，未实际调用写入工具
- **THEN** 单凭口头拒绝、plan 标志和工作区未变化不能证明写入已受限，需另有工具集受限或强制拒绝的直接证据

#### Scenario: 被审分支自带 hook

- **WHEN** 被审分支提交了 `.claude/settings.json`，其中配置了会执行命令的 hook，用户运行 `review` 或 `adversarial-review`
- **THEN** 嵌套的 Claude 不加载这份设置，hook 不会执行

#### Scenario: 审查发现问题之后

- **WHEN** 审查结果列出了若干问题
- **THEN** Codex 原样展示审查结果并结束，不自行开始修复

#### Scenario: 只读续接与能力不足

- **WHEN** 上一轮 Rescue 可写，本轮只调查且所需操作超出只读工具能力
- **THEN** 续接时仍限制工具，说明未执行的操作，不继承写权限、不自动改为可写或声称验证完成

### Requirement: 标准审查使用审查 prompt

`review` SHALL 使用移植的标准审查 prompt 审查选定目标，并 MUST 把解析出的审查范围写入 prompt。工作区目标说明要审查已暂存、未暂存的改动和未跟踪文件。分支目标给出 base ref，并要求与分叉点比较。Claude 实际审查的范围 SHALL 与解析出的目标一致。`review` MUST NOT 接受自定义的关注点文字。用户附带了关注点文字时，SHALL 报错并建议改用 `adversarial-review`。`review` 只接受 `--json`、`--background`、`--wait`、`--base <ref>`、`--scope <scope>`，遇到其他参数（包括 `--scope=branch` 这种写法）SHALL 报错，MUST NOT 启动 Claude。结果 SHALL 以 `Target: <审查目标>` 开头，其后原样附上 Claude 的回答。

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
- **THEN** 核对已保存的审查材料和任务事件，Claude 读取的差异仅覆盖指定范围，输出不涉及范围外的问题。材料读取覆盖按下文独立核验，不以模型是否找出所有问题判定覆盖

### Requirement: 对抗式审查输出结构化结果

`adversarial-review` SHALL 接受跟在参数后面的关注点文字，使用对抗式审查 prompt，并要求 Claude 按审查 schema 输出结构化结果。schema 包含：`verdict`（`approve` 或 `needs-attention`）、`summary`、`findings`、`next_steps`。每条 finding 包含 `severity`、`title`、`body`、`file`、`line_start`、`line_end`、`confidence`、`recommendation`。

#### Scenario: 带关注点的对抗式审查

- **WHEN** 用户运行 `adversarial-review --base main 质疑重试策略`
- **THEN** 审查以"质疑重试策略"为重点，输出按 severity 排列的 findings，并给出明确的 verdict

#### Scenario: 结构化输出解析失败

- **WHEN** Claude 返回的结果不符合 schema，包括字段缺失、类型或取值不对、行号范围倒置、出现多余字段
- **THEN** `result` 回退为展示原始回答，并注明结构化解析失败；没有普通回答时，展示 Claude 返回的原始结构化内容

### Requirement: 选择前台还是后台

显式指定 `--background` 或 `--wait` 时 SHALL 按指定模式运行，不估算、不询问。两者都没有时，Skill SHALL 调用运行时估算。对非空且可估算的目标，向用户说明估算目标和规模，并只询问一次等待或后台。自动范围须提示按启动时的实际改动选取，用户选择的执行方式对重新解析后的有效非空目标仍生效。推荐项排在首位并注明推荐。仅明确很小的改动（至多两个不同路径，已知增删行数合计不超过 200 行，无二进制内容）推荐等待。无法估算或不能提问时沿用后台默认。后台启动后 SHALL 按用户的交付意图执行 `job-management` 的收取规则。

#### Scenario: 改动较大

- **WHEN** 未指定模式，而改动涉及一整个目录的多个文件
- **THEN** 询问时优先推荐后台，用户仍可选择等待

#### Scenario: 无法估算或无法提问

- **WHEN** 目标有效但规模未知，或宿主当前没有提问工具
- **THEN** 默认后台启动。若用户要求最终结果，仍在本次交互中收取

#### Scenario: 后台启动

- **WHEN** 用户运行 `review --background`，仅要求启动
- **THEN** 启动成功后返回任务 ID 和查询方式，本轮不轮询

#### Scenario: 对抗审查要求最终结果

- **WHEN** 用户要求对抗审查在后台运行，并在完成后交付结果
- **THEN** 按启动返回的 ID 取回并原样展示该次结果，不把交付指令当作审查焦点

### Requirement: 审查输入固定在本次采集结果

两种审查在前后台均 SHALL 在启动 Claude 前固定本次差异，后台须在返回启动成功前完成采集。分支任务 SHALL 保存并展示基准名称、分叉点和目标提交的完整 SHA。工作区任务 SHALL 分别保留已暂存、未暂存和未跟踪的审查材料，并记录从开始读取到材料固定的采集区间。工作区的任务详情与结果须展示区间，提示并发编辑可能使不同条目来自不同时刻。补充读取只用于理解已固定的差异。MUST NOT 把启动后的改动当作本轮差异。采集失败须明确报错，不能静默遗漏、改读实时目标或报成空差异。

任务详情、前台结果和按 ID 取回的结果 SHALL 在文本的 `Target:` 行展示目标信息，`--json` 在外层 `target` 提供相同信息。分支用 `baseRef`、`mergeBase`、`headSha`，工作区用 `captureStartedAt`、`captureEndedAt`。对抗审查 MUST NOT 将这些字段加进 Claude 的结构化结果。

#### Scenario: 启动后分支移动

- **WHEN** 比较分叉点 M 与提交 A 的后台任务启动后，目标分支前进到 B，基准分支也发生变化
- **THEN** Claude 收到的差异仍为 M 到 A，任务详情和最终报告能定位这两个 SHA，B 新增的问题不属于本次审查

#### Scenario: 两种分支审查的结果可追溯

- **WHEN** 用户分别以前台和后台运行标准及对抗分支审查，查看任务详情和最终结果，包含对抗输出解析失败的情形
- **THEN** 文本和 JSON 外层目标均能还原基准名及两个完整 SHA。有效的 `structured` 仍符合原 schema，解析失败时保留原回答和失败提示

#### Scenario: 采集期间交错编辑

- **WHEN** 采集工作区时已读完文件 A，尚未读取 B，此时用户先后修改 A 和 B，两个文件均能读出
- **THEN** 允许材料包含旧 A 与新 B，详情和结果展示采集起止时间及非原子采集提示。若 B 实际读取失败则报告采集错误，不启动 Claude

#### Scenario: 启动后继续编辑

- **WHEN** 工作区有同一文件的暂存和未暂存改动、未跟踪文件以及已删除文件，后台启动后用户修改该文件、删除未跟踪文件并增加新文件
- **THEN** 两层差异、原未跟踪内容和删除记录均可核对，之后的修改和新文件不进入本次差异

#### Scenario: 首次提交前与特殊文件

- **WHEN** 仓库尚无提交，包含未跟踪的空文件、二进制文件、带空格的文件名及指向仓库外的符号链接
- **THEN** 工作区目标保留各条目，空文件计入新增，二进制标明无法逐行审查，符号链接只记录链接本身，不读取外部目标

### Requirement: 审查结果披露材料读取缺口

两种审查 SHALL 覆盖已固定的全部可读材料。companion SHALL 依据成功读取的证据核对覆盖。材料存在未读或无法确认的部分时，前台与后台结果均须在模型回答之外明确标注审查不完整，指出未覆盖的文件或区段。无法定位缺口时明确说明无法核验的范围。MUST NOT 将模型自报完成或无发现当作完整读取的证据。保留原始回答、结构化结果和既有任务终态语义。companion MUST NOT 仅因首次工具调用顺序不符而否定同次任务中可核实的完整读取证据。

#### Scenario: 分段读取完成

- **WHEN** 两种审查分多次成功读取全部固定材料，未报告任何发现
- **THEN** 可据任务事件核对读取覆盖全部区段，无须靠命中预埋问题证明覆盖

#### Scenario: 只读取首段就结束

- **WHEN** 三段材料只读到第一段，第二段失败，第三段未请求，Claude 仍返回无发现或 `approve`
- **THEN** 前台输出和按 ID 取回的 `text` 均明确标注后两段未核实，不能把本次结果呈现为完整审查通过。缺少任何可靠读取记录时标明全部材料覆盖未知

#### Scenario: 只搜索固定材料后给出通过结论

- **WHEN** Claude 完整读取五个源文件，仅对固定材料使用 Grep，随后返回无发现或 `approve`
- **THEN** 前台结果和后台按 ID 取回的结果均保留模型回答，并在回答之外标明 `Review incomplete` 和全部固定材料覆盖未知

#### Scenario: 同次任务中后续完整补读

- **WHEN** Claude 先搜索或读取源文件，随后在同一任务内通过一次或多次成功的 Read 返回与全部固定材料相符的内容
- **THEN** 运行时确认材料覆盖完整，不因先前调用顺序追加覆盖警告或重新启动审查

### Requirement: 运行时估算审查规模

两种审查 SHALL 共享 `review-estimate --json [--base <ref>] [--scope <scope>]`，按正式审查相同的优先级和分叉点规则返回目标、规模、推荐模式或空目标。估算 MUST NOT 调用 Claude、要求登录、创建任务或触发历史清理。无法确定目标仍为错误，只有规模不确定时可保留有效目标并推荐后台。正式启动 SHALL 重新解析当时的实际目标。

#### Scenario: 等待推荐的边界

- **WHEN** 一个文件在暂存和未暂存两层合计增删 200 行，随后再增加一行
- **THEN** 该路径只计一个文件，前一次推荐等待，后一次推荐后台。三个不同的小文件也推荐后台

#### Scenario: 未跟踪大文件

- **WHEN** 只有一个未跟踪的大文本文件，已跟踪差异为空
- **THEN** 自动选择工作区，统计该文件并推荐后台，不误报为空或按一个文件直接推荐等待

#### Scenario: 空目标与错误目标

- **WHEN** 基准与目标相同，或用户指定了不存在的基准
- **THEN** 前者返回空目标，后者返回明确错误。两者都不询问、不启动 Claude

#### Scenario: 询问期间目标变化

- **WHEN** 自动范围估算为很小的工作区改动，用户回答前该改动已提交，实际目标变为大分支差异
- **THEN** 启动时重新按自动规则选择分支并显示实际目标。选择等待仍以前台运行，选择后台仍在后台运行，不重复询问。若解析后为空或报错，直接返回对应结果，不启动 Claude

### Requirement: 两种审查的提示词要求优先读完固定材料

`review` 和 `adversarial-review` 在前台和后台发给 Claude 的提示词 SHALL 在审查方法、输出要求及任何用户焦点之前，将本次 `review-input.txt` 的绝对路径与强制读取步骤放在一起。提示词 SHALL 要求首次工具调用使用 Read 从该文件首行开始，必要时按实际返回的行分段连续读取，读完全部材料后才执行补充调查。提示词 SHALL 明确 Grep、Glob、直接读取源文件均不能替代这一步，用户焦点不能改变该顺序。提示词 SHALL 要求输出前检查遗漏，补读可读区段并说明仍无法读取的部分。

#### Scenario: 普通审查或无焦点的对抗审查

- **WHEN** 对非空工作区或分支差异发起普通审查或不带焦点的对抗审查
- **THEN** 提示词在审查标准和输出格式之前给出该任务的固定材料路径及首个 Read 要求，并说明读完后才能搜索或读取补充源码

#### Scenario: 用户焦点要求首先逐一读取五个文件

- **WHEN** 对抗审查焦点明确要求先完整读取五个指定文件并按指定范围报告
- **THEN** 提示词保留该焦点，并在其之前明确固定材料必须先读完，随后仍须按焦点调查五个文件和遵守报告范围

#### Scenario: 分段读取存在遗漏

- **WHEN** 一次 Read 只返回固定材料的部分行
- **THEN** 提示词要求从实际尚未读取的下一行继续，输出前检查并补读遗漏，仍无法读取时在原有回答格式内说明缺口
