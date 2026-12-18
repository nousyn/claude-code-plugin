# Tasks

## 1. 保留 Rescue 任务正文

- [x] 1.1 在 `tests/rescue.test.mjs` 用现有模拟 Claude 记录实参，先复现非空正文的缩进和末尾换行丢失。覆盖正文中类似控制参数的文字、纯空白、无正文的 `--resume` 及 `--resume-job`，确认只有原文保留用例暴露现有缺陷。
- [x] 1.2 调整 `runtime/claude-companion.mjs` 的 `cmdRescue`，仅用裁剪结果判空。同步 README 的正文传参说明，运行 `node --test tests/rescue.test.mjs tests/args.test.mjs tests/readme.test.mjs`，确认原文保留、缺参行为和已有多参数用法通过。

## 2. 明确显式接管和主动协作的职责

- [x] 2.1 更新 `tests/plugin-layout.test.mjs` 的 Rescue 分支断言，分别检查显式交付、主动核实、上下文取舍和按目的判定权限。先在旧 Skill 上观察新增断言失败，保留隐式调用策略、续接候选、前台等待和防重复启动的检查。
- [x] 2.2 修改 `skills/rescue/SKILL.md` 的描述、入口和交付指令，按两种调用来源组织流程。对照增量规格逐项检查触发和排除条件、失败处理、分工范围、避免同文件并发修改、委派前后差异核验、越界时保留现场及续接授权。确认通用指令不再强制主动委派也原文转交后停止。
- [x] 2.3 调整 `harnesses/codex/runtime.md` 的正文来源及结果读取说明，保留审查焦点的原文传参约定。运行 `node --test tests/plugin-layout.test.mjs`，核对控制参数与正文分隔、同一次执行等待、权限审批和其他入口的原有检查通过。
- [x] 2.4 更新 README 的 Rescue 使用示例与额度说明，分别展示用户要求 Claude 接手和 Codex 自行委派诊断后的交付方式。核对未引入跨插件规则、额外确认、失败次数门槛或新增 Rescue 参数，运行 `node --test tests/readme.test.mjs`。

## 3. 共用审查目标和规模估算

- [x] 3.1 在 `tests/git.test.mjs`、`tests/review.test.mjs` 和 `tests/json.test.mjs` 补估算用例。用临时仓库验证 base 优先级、默认分支、首次提交前、空目标与错误目标、两层同路径、2 个路径和 200 行边界、未跟踪大文件、二进制及未知规模。先确认现有运行时缺少该命令。
- [x] 3.2 在 `runtime/lib/git.mjs` 共用目标解析和统计，复用同一次解析已有的工作区状态。接入 `review-estimate` 的参数检查、帮助和 JSON 输出。运行 `node --test tests/args.test.mjs tests/git.test.mjs tests/review.test.mjs tests/json.test.mjs`，确认无 Claude 时仍能估算，任务和历史记录无变化。
- [x] 3.3 替换两个审查 Skill 重复的 Git 估算步骤，更新 harness、README 和对应布局测试。核对显式模式跳过估算、空目标和错误不提问、推荐顺序、默认后台、自动范围可能变化的说明及重新解析后保留用户所选模式。运行 `node --test tests/plugin-layout.test.mjs tests/readme.test.mjs`。

## 4. 固定审查材料并限制只读工具

- [x] 4.1 在 Git 和审查测试中用可暂停的模拟 Claude 复现分支移动、工作区二次编辑和未跟踪文件删除。另在采集两条未跟踪记录之间交错修改，核对允许混合时刻的提示及单项读取失败时停止。覆盖两种审查、前后台、首次提交前、暂存与未暂存相互抵消、删除、重命名、空文件、特殊路径、二进制和外部符号链接。确认基线缺少可核对的固定材料。
- [x] 4.2 在 `git.mjs` 固定比较用的提交并生成指定范围的差异。在 companion 启动流程保存材料、目标和采集起止时间，更新任务详情与结果渲染。运行 `node --test tests/git.test.mjs tests/review.test.mjs tests/render.test.mjs`，核对返回后台 ID 前已完成采集、两类审查的详情与结果在 `Target:` 和 JSON 外层 `target` 中展示两端 SHA 或采集区间，工作区有并发编辑提示，启动后变更未混入、失败不会留下假运行状态。
- [x] 4.3 将材料文件纳入 `runtime/lib/store.mjs` 的任务文件检查及原有清理流程。运行 `node --test tests/store.test.mjs tests/state-guard.test.mjs tests/untrusted-state.test.mjs`，覆盖链接替换、越界写入、旧记录读取和清理时连同材料一起移除。
- [x] 4.4 更新 `runtime/prompts/review.md`、`runtime/prompts/adversarial-review.md`、`REVIEW_COLLECTION_GUIDANCE` 和相关断言。核对两种 prompt 均指向固定材料，要求分段读全，移除实时 Git 指令。用模拟任务事件验证完整读取、只读首段、失败或截断、重复读取及证据缺失。在 companion 结果渲染中按成功读取证据计算覆盖，验证前台和后台 `text` 都标明缺口，保留原文及终态。验证大差异不进入 argv，标准结果、对抗焦点、schema 与解析失败回退仍正确。
- [x] 4.5 在 `tests/fixtures/fake-claude` 和引擎测试中记录并检查实际工具参数，先复现只有 plan 的缺口。在 `runtime/lib/claude.mjs` 统一限制两种审查和只读 Rescue，保留授权写入路径。运行 `node --test tests/engine.test.mjs tests/review.test.mjs tests/rescue.test.mjs`，覆盖续接降权、拒绝参数不降级重试和 StructuredOutput。
- [x] 4.6 同步 README 和 Skill 的只读限制、无法跑命令时的交付方式、审查材料保存位置、可能包含的未跟踪内容、清理规则和采集时间边界。更新文档测试，核对不宣称全局 hook 隔离、完整仓库快照或未读材料已审完。
- [x] 4.7 在隔离仓库用已登录 Claude 验证两种审查及只读 Rescue 含可写转只读续接。记录 CLI 版本、实际可用工具、项目 hook 哨兵、文件前后摘要、命令和外部写入能力是否可用，以及授权可写对照。核对真实事件能否证明被忽略目录中各段材料的实际读取范围，无法证明时验证不完整提示并记录验收缺口。确认能读取多段材料、排除范围外问题并产出结构化结果。把证据写入 `docs/verification.md`，缺少真实执行或强制限制证据时保留未验收状态。

## 5. 查找任务、续接隔离和重复开销

- [x] 5.1 在 `tests/jobs.test.mjs`、`tests/json.test.mjs`、`tests/rescue.test.mjs` 增加两线程、无标记记录、另一 worktree 和超过九条历史的用例。复现缺少工作区列表和内部续接跨线程的问题，保留公开按 ID 查询与取消的对照。
- [x] 5.2 接入 `status --workspace` 参数、候选筛选及文本和 JSON 线程标识。验证与 `--all` 组合、无线程 ID、残留进程和异常记录。与单 ID、等待参数混用或传给 result、cancel 时须报错，默认范围不受影响。运行 `node --test tests/args.test.mjs tests/jobs.test.mjs tests/json.test.mjs tests/render.test.mjs`。
- [x] 5.3 在 `runtime/lib/jobs.mjs` 与 `cmdRescue` 复用线程和忙碌判断。对指定候选只验证该 ID，自动查找按结束时间和启动时间从新到旧检查事件，首次命中即停止。用 50 个均可续接的任务验证事件日志读取从 50 份降至 1 份。补测首个无效、全部无效、忙碌、候选变化及跨会话拒绝。
- [x] 5.4 去除 `cmdReview`、`cmdRescue` 与 `startJob` 之间的重复版本检查，保留缺失 CLI 和参数错误的既有行为。用模拟 CLI 计数验证每次有效启动仅一次版本检查，空审查和估算为零，运行引擎、审查及 Rescue 测试。
- [x] 5.5 更新 status Skill、harness、README 与文档测试。列出工作区查找示例及按 ID 的操作范围，说明状态查询可能补记终态、列表可能清理、取消保留记录和未退出进程的处理。核对说明与实际命令输出一致，不把内部续接参数作为用户入口。

## 6. 按用户要求收取后台结果

- [x] 6.1 在两种审查和 Rescue Skill 中区分仅启动与需要结果，统一引用 `harnesses/codex/runtime.md` 的按 ID 收取步骤。更新布局测试，核对不改写正文或焦点、前台复用执行句柄、后台不重复启动、不调用无 ID 的结果命令。
- [x] 6.2 用任务测试核对等待超时、较新任务抢先完成、非成功终态、查询失败、无可用 ID 及空审查的 JSON 响应。更新 README 中两种后台请求的示例和停止等待的语义。运行 `node --test tests/jobs.test.mjs tests/json.test.mjs tests/plugin-layout.test.mjs tests/readme.test.mjs`。
- [x] 6.3 同步相关 Skill 和 harness 的提问语言及推荐顺序，修正文档对宿主 hook 的笼统断言。核对中文提问、命令及英文原始结果保留，确保既有隐式调用配置和插件无 hook 声明的断言通过。

## 7. 在 Codex 中联验完整流程

- [x] 7.1 在隔离的 Codex 环境和临时仓库加载待验插件，用模拟 Claude 验证显式调用。核对多行原文、前台原样交付含续接尾部、无二次验证、显式后台仅要求启动时只返回 ID 与查询方式，以及续接从可写切回只读。把输入、实参、执行次数和结果记入 `docs/verification.md`。
- [x] 7.2 用可复现失败和未解决的排查记录，在未点名插件的真实 Codex 会话请求独立诊断。核实 Codex 主动选用 Rescue，模拟 Claude 只启动一次，收到必要事实和限制，无未证实的归因、无关历史或写权限。核对 Codex 通过代码或复现验证结论。记录实际证据，未触发时不得用显式调用代替。
- [x] 7.3 在已授权的受阻修复中，验证 Codex 主动委派限定文件的实际修复，使用写权限且不与 Claude 同时编辑该文件。让模拟 Claude 报告成功但保留失败用例，核对 Codex 检查差异、复跑测试、继续处理并报告实际结果。另让模拟 Claude 修改已有用户改动的未分配文件并新增文件，覆盖成功和失败退出，核实 Codex 报告越界及归因限制、暂停受影响工作、保留现场且不自动重启。记录调用顺序和验证输出。
- [x] 7.4 分别验证简单请求、仅规模大的机械修改、普通代码审查、禁止委派及指定其他执行者时 Rescue 启动数为零。将结果和未覆盖项记入验收记录，区分真实宿主行为、模拟 CLI 结果和真实 Claude 隔离能力。
- [x] 7.5 在真实 Codex 配合模拟 Claude 的会话中分别验证三个入口的两种后台交付。记录 T1 超时后 T2 先完成仍只收取 T1、非成功终态、用户停止等待及查询失败的调用顺序。确认每次只启动一次，保留原文和错误，不误取消。
- [x] 7.6 在 Codex 中验证两种审查从小工作区切换到大分支仍按用户所选前台或后台执行且只询问一次、后台启动后代码继续变动以及另一会话通过工作区列表找回任务。核对目标、材料、任务 ID、最终展示和默认隔离，追加至 `docs/verification.md`。
- [x] 7.7 运行 `npm test`、`openspec validate refine-rescue-delegation --strict` 和 `git diff --check`，核对回归结果及变更范围。
