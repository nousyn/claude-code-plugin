# Tasks

## 1. 搭建项目骨架

- [x] 1.1 新建 `package.json`：`type: module`，`engines.node >= 18.18`，`test` 脚本为 `node --test tests/`（Node 18 的测试运行器不支持 glob，按目录发现 `*.test.mjs`），不加任何依赖。新建 `.gitignore`。验证：`npm test` 能运行（此时还没有测试文件）。
- [x] 1.2 新建根目录 `plugin.json`（Agent Plugins `$schema`，`name: "claude-code"`，并在 `extensions["com.openai"].interface` 中写入展示信息）和 `.agents/plugins/marketplace.json`（`source.path: "./"`）。验证：两个文件都能被 `JSON.parse` 解析，且仓库中没有 `.codex-plugin/` 和 `.claude-plugin/`。
- [x] 1.3 从 kimi-code-plugin 复制 `runtime/lib/args.mjs`、`git.mjs`、`render.mjs` 及其测试，全局把 kimi 改为 claude。验证：复制过来的测试全部通过，且 `grep -ri kimi runtime tests` 没有结果。

## 2. 任务存储与状态（job-management；design D6）

- [x] 2.1 实现状态目录 `<工作区根目录>/.cc-plugin/`：第一次创建时写入只含 `*` 的 `.cc-plugin/.gitignore`。验证：用临时 git 仓库测试，写入任务之后 `git status --porcelain --untracked-files=all` 为空；用两个 worktree 测试，各自得到自己根目录下的目录。
- [x] 2.2 实现按任务存储（design D6）：每个任务一个目录 `jobs/<id>/`；`job.json` 由启动方写一次（先写临时文件再 `rename`）；删除时先把整个目录改名到 `trash/` 再递归删除；任何写入都不递归创建任务目录。列出任务时跳过解析失败的条目。历史保留只在已有终态、且没有进程的任务中保留最近 50 个。验证：测试覆盖以下情况：
  - 截断的 `job.json` 被跳过，其他任务照常列出；
  - 已结束且没有进程的任务达到 51 个时，删除其中最早的一个；
  - 一共 51 个已结束任务、最早的那个仍有进程时，全部保留；再结束第 52 个时，删除的是没有进程的任务中最早的那个，仍有进程的那个继续保留；
  - 用真实的后台 worker 跑完第 51 个任务：worker 写完终态并退出之后，下一次创建任务或运行 `status` 时，最早的那个被删除。
- [x] 2.3 实现五种状态（running、completed、failed、cancelled、unknown），以及"终态只能创建一次"：用 `wx` 写临时文件，再 `fs.link` 为 `final.json`；`EEXIST` 或 `ENOENT` 时放弃这次写入。用一个测试钩子让写入方在执行 `link` 之前暂停。验证：
  - 写入方先完成：放行后它写入 completed，随后的取消不改变终态；
  - 取消先完成（负责记录的进程仍然活着）：先让取消写入 cancelled，再放行写入方，断言它的 `link` 以 `EEXIST` 失败，终态仍是 cancelled；写入方是前台 companion 时，再断言它的 `--json` 输出是 cancelled、退出码非零；
  - 删除先完成：先把任务目录整体删除，再放行写入方，断言它以 `ENOENT` 失败，`jobs/<id>` 没有被重建；写入方是前台 companion 时，断言它报告任务已被清理、退出码非零；
  - 负责记录的进程、取消、两个兜底判定这四方同时写入，断言恰好一方成功，`final.json` 内容完整。
  - 先在 macOS（APFS）上实测 `link` 在目标已存在时会以 `EEXIST` 失败。
- [x] 2.4 测试并发：多个子进程同时创建、结束各自的任务，期间另一个进程持续读取。验证：测试断言所有任务的终态都在，读取方从未删除任何记录。
- [x] 2.5 写入时用 `CODEX_THREAD_ID` 标记会话，提供"按会话过滤，没有该变量就不过滤"的选择函数。验证：单元测试覆盖有变量和没有变量两种情况。
- [x] 2.6 状态目录内容不可信（design D9）：读写状态目录前用 `git ls-files -- ':(icase).cc-plugin'` 检查是否有被跟踪的内容，检查失败也拒绝，只有确认不在 git 仓库中时放行；状态目录、`jobs/`、`trash/`、`.gitignore`、单个任务目录及其中每个文件都拒绝符号链接；校验 `job.json` 字段，不合法的记为无效记录，不参与取消、清理、保留和续接；读取 `jobs/` 出错（目录不存在除外）时报错；伪造记录由跟踪检查和字段校验挡住。验证：`tests/untrusted-state.test.mjs` 覆盖 design D9 和 spec"状态目录内容不可信"的每个场景，包括大小写变体路径、git 检查失败、指向另一个 worktree 的任务目录链接（那边的文件逐字节不变）、各类字段不合法。

## 3. Claude 执行引擎（design D3、D4）

- [x] 3.1 新建 `tests/fixtures/fake-claude`：一个可执行的桩脚本，按环境变量输出预设的 stream-json、派生子进程，或在指定时间退出，并把收到的 argv 记录下来。验证：测试可以通过修改 PATH 让运行时调用这个桩。
- [x] 3.2 实现 argv 构建：`-p`、`--output-format stream-json --verbose`、`--session-id` 或 `--resume`、`--permission-mode plan|auto`，以及可选的 `--model`、`--effort`、`--json-schema`。验证：单元测试断言每种组合生成的 argv，且未指定的参数不会出现；`--setting-sources user` 当且仅当 `plan` 模式时出现（新开和续接都检查，design D5）。
- [x] 3.3 实现前台运行：claude 运行在独立的进程组中；启动后写入 `job.json`，记录 companion 和 claude 的 pid 与启动时间；事件写入 `events.jsonl`；claude 退出后由 companion 带着退出码写入终态。先实测 `ps -o lstart= -p <pid>` 的输出格式，调用时固定 `TZ=UTC`、`LC_ALL=C`，避免调用方时区不同导致启动时间对不上。验证：用桩断言 claude 的进程组 ID 与 companion 不同，`job.json` 中的 pid 和启动时间正确，终态写入正确。
- [x] 3.4 实现后台运行：先写 `request.json`，以 detached 方式启动 `worker --job-id`，拿到 worker 的 pid 后写入 `job.json`，然后返回任务 ID；worker 作为进程组组长启动 claude，等待结束后带着退出码写入终态。验证：测试在桩结束之前拿到任务 ID。桩结束后，在运行任何 companion 命令之前，直接读取 `jobs/<id>/final.json`：成功的桩为 completed；以非零退出码退出且没有 `result` 事件的桩为 failed，并附有退出码。之后再单独验证 `result <id>` 能取回结果。
- [x] 3.5 实现结果判定和状态映射（按 design D4 的表），并从 `tool_use` 生成进度行。验证：测试覆盖以下情况：`result` 后面还有事件；`is_error` 为真；没有 `result` 事件且退出码非零（failed，原因来自 stderr 末尾）；没有 `result` 事件且退出码为零（unknown）；没有 `result` 事件且被信号杀掉（unknown）；spawn 失败（failed）。spawn 失败分前台启动 claude 失败和后台启动 worker 失败两种，都要通过 `status <id>` 和 `result <id>` 断言能看到这条任务、状态为 failed、原因是 spawn 的错误信息；这与 PATH 中没有 claude 时不创建任务（task 4.2）是两种不同的情况。

## 4. setup（claude-readiness）

- [x] 4.1 实现 `setup [--json] [--install]`，检查 `claude --version`、登录状态和 npm 是否可用。先实测 `claude auth status` 的输出，再决定如何判断是否已登录。`--install` 按 design D8 执行。验证：
  - 用桩分别模拟已就绪、未登录、未安装三种情况，断言 JSON 中各字段的值；
  - 在 PATH 中放一个会记录调用的假 npm：不带 `--install` 时，假 npm 被调用 0 次；带 `--install` 时恰好被调用 1 次，参数是 `install -g @anthropic-ai/claude-code`，之后重新检查并返回新的结果；假 npm 以非零状态退出时，返回重新检查的结果和 `installError`，并以非零状态退出；PATH 中没有 npm 时，`setup --install` 报错，且不执行任何安装命令。
- [x] 4.2 在 `review`、`adversarial-review`、`rescue` 启动前检查 CLI 是否可用，不可用时报错并指向 setup，且不创建任务。验证：测试在 PATH 中没有 claude 时断言命令以非零状态退出，状态目录中没有新增任务。
- [x] 4.3 编写 `skills/setup/SKILL.md`：`claude` 缺失且 npm 可用时询问一次，选项依次为 Install（推荐）和 Skip；只有用户选择 Install 才运行 `setup --install`；选择 Skip、没有提问工具、或 npm 不可用时，只运行不带 `--install` 的 `setup`，展示检查结果和手动安装命令。验证：布局测试断言 skill 的 frontmatter 和 harness 链接都存在，并且 skill 中只有在"用户选择 Install"这一分支里出现 `--install`。在 Codex 中，`claude` 已就绪时 setup 不询问安装，这一点在 10.2 中验收；询问后的两种分支由上面的运行时测试和这条布局测试覆盖。
- [x] 4.4 `setup` 在环境变量 `CODEX_SANDBOX` 存在且登录检查失败时，不直接断言未登录，而是在 `nextSteps` 和文本中提示"可能是 Codex 沙箱挡住了登录检查，请以提权方式重新运行 setup"（design D8"Codex 沙箱"）。验证：用桩模拟未登录，分别在有、没有 `CODEX_SANDBOX` 时断言输出。

## 5. 审查（code-review；design D5）

- [x] 5.1 移植审查目标解析：`--base` 优先于 `--scope`，`--scope auto|working-tree|branch`，默认分支检测，未跟踪文件也算作改动；只在目标是分支差异时校验 ref、merge-base 和仓库是否已有提交，任一项不满足就报出具体原因，与"没有可审查的内容"区分开。验证：用临时 git 仓库测试以下情况：四种目标；空目标；ref 不存在；没有提交且工作区干净（报错）；没有提交但有已暂存或未跟踪的文件（auto 和 working-tree 都能正常审查）；工作区干净但分支有提交，同时 `.cc-plugin/` 中已有记录（auto 选择分支差异）。所有报错和空目标的情况下，桩都没有被调用。
- [x] 5.2 实现 `review`（design D5）：移植 kimi-code-plugin 的 `runtime/prompts/review.md`（角色改为 Claude，删去 `.kimi-plugin/` 排除说明），按解析后的目标写入范围说明（与 `adversarial-review` 共用范围描述），使用 `plan` 模式、纯文本输出、不传 `--json-schema`；带关注点文字时报错并建议改用 `adversarial-review`。移除原 `/code-review` 调用路径及测试钩子 `CC_PLUGIN_TEST_NATIVE_REVIEW_TARGETS`。验证：用桩记录 prompt 和 argv，断言工作区目标和 `--base <ref>` 分支目标的 prompt 都包含解析后的范围（分支目标包含 base ref 和分叉点比较的说明）、权限参数为 `plan`、没有 `--json-schema`；附带关注点文字时报错，桩没有被调用，也没有创建任务。另外：不认识的参数（`--help`、`--bogus`、`--scope=branch` 这类 `=` 写法）报错且不调用桩；结果以 `Target: <目标标签>` 开头，前台输出、`result` 和 JSON 中一致。
- [x] 5.3 用真实 CLI 验证审查范围（review 改用自有 prompt 后重新验证）。准备这样一个仓库：
  - 默认分支 `main` 上的提交 m0 中有一个原有缺陷 W；从 m0 拉出分支 `base`，提交 b1（问题 X）；从 b1 拉出 `feature`，提交 f1（问题 Y）；之后 `main` 再提交 m1（问题 Z），`base` 再提交 b2，修复了缺陷 W；
  - 在 `feature` 上再准备已暂存改动（问题 S）、未暂存改动（问题 U）、未跟踪文件（问题 N）。

  分别运行 `review --scope working-tree --wait` 和 `review --base base --wait`。判定以 Claude 实际读取的范围为主证据，以报出的问题为辅证据：
  - **主证据**：从 `events.jsonl` 的 `tool_use` 中取出 Claude 实际执行的命令。工作区目标应只有不带基准的 `git diff`、`git diff --cached`、`git status` 一类命令，不出现任何带 ref 的比较；分支目标应出现 `git diff base...HEAD`，或者先求 `git merge-base base HEAD` 再与之比较，并且不出现以 `main` 为基准、或者 `base..HEAD` 这类两端直接比较的命令。
  - **辅证据**：工作区目标期望只涉及 S、U、N；分支目标期望只涉及 Y（提到 X 说明用了默认分支作为基准；提到 W 是"重新引入缺陷"，说明比较的是两端而不是从分叉点开始；Z 只在默认分支上）。

  判定规则：
  - 主证据表明范围正确，辅证据也没有提到范围外的问题：这种目标类型受支持；
  - 主证据表明范围错误，或者辅证据提到了范围外的问题：不受支持；
  - 从命令中看不出实际比较的范围（例如 `tool_use` 中拿不到命令文本，或者 Claude 不通过 Bash 读取 diff）：结论不确定。

  任一目标类型判为不受支持或不确定时，停下报告，不自行改为报错或改写设计。验证：每种目标类型的判定结果、提取出的命令和原始输出记录到 `docs/verification.md`；原先对内置 `/code-review` 的实测记录保留，作为改方案的依据。
- [x] 5.4 实现 `adversarial-review`：移植 prompt（角色改为 Claude），沿用 schema，通过 `--json-schema` 传入。在 `result` 中按结构渲染；按 schema 完整校验（必填字段、类型、枚举、取值范围、`line_end >= line_start`、禁止多余字段），不符合即回退为原始回答，没有普通回答时展示原始结构化内容。验证：测试覆盖结构化输出的渲染、各类不符合 schema 的输入和解析失败时的回退；另用桩记录收到的 prompt，断言工作区目标、`--base <ref>` 分支目标两种情况下，prompt 中都包含解析后的审查范围（分支目标包含 base ref 和分叉点比较的说明），并原样包含用户的关注点文字。
- [x] 5.5 编写 `skills/review` 和 `skills/adversarial-review` 的 SKILL.md（review 改用自有 prompt 后同步更新）：包括估算改动规模、只询问一次的前后台选择、无法估算或无法提问时默认后台、原样输出且不修复。验证：布局测试通过。

## 6. rescue（rescue-delegation）

- [x] 6.1 实现 rescue 的参数解析：控制参数写在任务文本前，从第一个非参数词、第一个不认识的 `--词` 或单独的 `--` 之后开始都算任务文本；`--选项=值` 写法报错；校验 `--effort` 只能是 low、medium、high、xhigh、max；`--resume` 和 `--fresh` 互斥；带 `--write` 时用 `auto` 模式，否则用 `plan` 模式；CLI 拒绝 `auto` 时任务记为 failed 并附上原因，不重试。验证：单元测试覆盖任务文本中含 `--model`、无效的 effort、两个标志同时出现、桩拒绝 `auto`、`--dry-run --write ...` 以只读模式运行且 `--write` 留在任务文本中、`--wait -- --write x`、`--resume-job ""` 报错这几种情况。
- [x] 6.2 实现"可续接"的判定：已结束并且收到过 `result` 事件，从新到旧取第一个符合条件的。是否"有 rescue 正在运行"使用 design D7 的统一状态判断，需要时当场完成兜底判定；已有终态但仍有进程的 rescue 也算在运行。结果事件属于认证失败这类启动错误时，任务不可续接：先用真实 CLI 在未登录状态下跑一次，确认这类错误是否会产生结果事件、长什么样，再据此实现判定。
  - `--resume`：找不到可续接任务时报错，有 rescue 在运行时报错；没有任务文本时使用默认的"继续"指令；
  - `--resume-job <id>`（内部参数，不写进面向用户的说明）：续接指定任务，该任务不可续接或有 rescue 在运行时报错，不改选其他任务；没有任务文本时报错；
  - `--resume`、`--resume-job`、`--fresh` 任意两个同时出现时报错；
  - `--fresh`：不受运行中任务影响；
  - 新增 `resume-candidate --json` 子命令：返回候选任务的 ID；有 rescue 在运行时返回不可用。

  验证：测试覆盖以上每一种情况，以及：
  - 最新的任务没有建立会话，于是跳到更早的那一个；
  - `--resume-job` 指定 T1，但 T2 比它更新；
  - 一个 rescue 的 worker 和桩 claude 都被 `kill -9`，之后不运行 `status`，直接调用 `resume-candidate --json` 和 `--resume`：该任务被当场兜底判定，不再被当作正在运行；
  - 较早的 rescue 正常完成，较新的 rescue 输出了认证失败的错误结果事件：候选是较早的那个；
  - T1 先启动、T2 用 `--fresh` 后启动，T2 先结束、T1 后结束：`--resume`、`resume-candidate` 都选择 T1；
  - 会话 A 在第二个 worktree 中有一个正在运行的 rescue：在第一个 worktree 中续接不受影响；
  - T2 已写入 cancelled 但桩 claude 仍在运行：`--resume`、`--resume-job`、`resume-candidate` 都报告有 rescue 仍有进程；`cancel <T2>` 成功终止之后，三者恢复正常。

  验证：测试覆盖以上每一种情况，以及"最新的任务没有建立会话，于是跳到更早的那一个"、"`--resume-job` 指定 T1，但 T2 比它更新"。
- [x] 6.3 只有可续接的任务，在结果末尾附上 `claude --resume <session-id>`。验证：测试断言成功的任务有这一行；没有结果事件的失败任务、以及结果事件是认证失败的任务，都没有。
- [x] 6.4 编写 `skills/rescue/SKILL.md`，内容包括：
  - 只有本次请求已授权修改时才加 `--write`；用户要求只读，或主动委派的是诊断时不加；每次续接都重新判定。
  - 没有任务文本，又没有指定 `--resume` 时（包括只带了 `--fresh` 或 `--background`），先问清楚要做什么，问清楚之前不启动。
  - 只有在 `resume-candidate` 返回可用时才询问"续接还是新开"，并遵循选项的排序规则；问题中展示候选任务的 ID 和任务摘要（来自 `resume-candidate --json`）；用户选择续接后，用 `--resume-job <候选ID> <任务文本>` 执行。
  - 前台原样返回；`--background` 返回任务 ID。
  - 主动委派（用户没有明确要求 rescue）一律以前台方式运行，在同一次调用中拿到并转交结果，不使用 `--background`。
  - 主动委派的边界；同一任务不重复启动。验证：布局测试断言 skill 中主动委派的分支不出现 `--background`；布局测试通过，且 skill 中不包含输出流分离用的 heredoc，也不包含让模型自己翻看任务文件的说明。

## 7. status、result、cancel（job-management）

- [x] 7.1 实现 `status`：不带 ID 时依次列出运行中的任务（附最多 4 行进度）、最近一个已结束的任务、其余最近 8 个任务（`--all` 显示全部）；每个任务的状态都来自 design D7 的统一状态判断；已有终态但仍有进程的任务，额外标明"仍有进程在运行"；`status <id> --wait [--timeout-ms]` 默认超时 240000 毫秒，并标明是否超时；不带 ID 使用 `--wait` 时报错。验证：测试覆盖以下情况：
  - 兜底判定的三组数据：worker 和桩 claude 都被 `kill -9`，事件日志中分别是成功的 `result` 事件、错误的 `result` 事件、没有 `result` 事件，分别判为 completed、failed（原因取自该事件）、unknown；
  - 只有 worker 被 `kill -9`，桩 claude 仍在运行，此时任务仍显示 running，并且 `cancel <id>` 能终止桩；
  - 前台任务中，桩以非零退出码退出且没有 `result` 事件，用测试钩子让 companion 在写入终态之前暂停，此时运行 `status <id>` 和 `result <id>`，断言前者显示 running、后者报"仍在运行"；放行 companion 后，两者都报告 failed，原因来自 stderr；
  - 任务 A 已是 cancelled 但仍有进程（桩 claude 未退出），之后又有 9 个任务结束：不带 ID 的 `status` 仍然列出 A，并标明仍有进程在运行；
  - 有 51 个可清理记录时，`status <最早的 ID>` 仍能返回该任务，不执行历史保留；
  - 兜底判定的结束时间取自证据（结果事件时间，其次 `events.jsonl` 的修改时间，再次启动时间）：A 输出结果后 worker 被 `kill -9`，B 随后正常结束，`resume-candidate` 选择 B；
  - 等待超时。
- [x] 7.2 实现 `result`：默认取当前会话最近一个已结束的任务；对四种终态分别给出说明；任务仍在运行时报错；失败原因是认证问题时指向 setup。验证：测试断言同一个任务在 `status` 和 `result` 中报告的状态一致。
- [x] 7.3 实现 `cancel`（design D7）：只接受 `--json` 和至多一个非空 ID，其他输入报错；按 ID 取消；不带 ID 时，候选是当前会话中正在运行的任务和已有终态但仍有进程的任务，只有一个候选就处理它，有多个时报错；没有终态时先尝试写入 cancelled，再在进程组归属核对通过时终止整个进程组；已有终态但仍有进程的任务，只终止进程，不改终态；终止失败时报错并返回非零退出码。验证：测试覆盖以下情况：
  - 让桩再派生一个子进程，同时另起一个无关的 `sleep` 进程，对前台任务和后台任务分别执行取消，断言目标进程组全部退出、无关进程仍在、任务最终状态是 cancelled；
  - 模拟取消在写入 cancelled 之后中断，再执行一次 `cancel <id>`，断言进程组被终止；
  - 不带 ID 的 `cancel`：A 已取消但仍有进程、B 正在运行时，报错且 A、B 都不受影响；只有 A 时，A 的进程被终止；
  - 模拟终止进程失败，断言报错并返回非零退出码；分两种情况：任务原本没有终态（终态变为 cancelled），以及任务已经是 completed 但仍有进程（终态仍是 completed），两种情况下 `status` 都标明仍有进程在运行；
  - `cancel --help`、`cancel --job-id=x`、`cancel ""` 都报错，唯一的活跃任务不受影响；
  - 读不到启动时间（记录中没有启动时间，或 `ps` 不可用）且组长仍在：`cancel` 照常终止进程组；启动时间都可读但不一致时不发信号（见上一条复用场景）；
  - 进程组 ID 被复用：构造一条任务记录，它的进程组 ID 指向一个无关的、正在运行的进程组，但记录中的启动时间与之不符，执行 `cancel <id>` 后断言无关进程组仍在、没有收到任何信号。
- [x] 7.4 实现所有子命令的 `--json`：stdout 只输出一个对象，stderr 为空，错误也以 JSON 对象输出并返回非零退出码。编写 `skills/status`、`skills/result`、`skills/cancel` 的 SKILL.md。验证：对 `rescue --wait --json 列出仓库根目录下的文件`（桩会输出多次工具调用，最终回答中包含形如 JSON 的文字）和 `result --json no-such-id` 分别执行两次检查：
  - 分别捕获 stdout、stderr 和退出码，断言 stdout 恰好是一个 JSON 对象、stderr 为 0 字节、退出码分别为 0 和非零；
  - 再把两个输出流合并到同一个管道运行一次，断言合并后的输出能被一次 `JSON.parse` 解析。
- [x] 7.5 在宿主沙箱中探测任务进程（design 风险"进程探测得不出确定结论"）：`process.kill(pid, 0)` 返回 `EPERM` 视为进程仍在；`cancel` 探测遇到 `EPERM` 时报错、提示以提权方式重新运行，不写终态、不发信号、以非零状态退出；harness 把 `cancel` 列为需要提权的命令。验证：桩出 `EPERM`，断言 `status` 显示 `running` 且不写终态，`cancel` 报错且不写终态、不发信号。

## 8. 会话结束 hook（已移除；design D2）

- [x] 8.1 （已移除）原计划用 `SessionEnd` hook 在会话结束时清理任务。宿主验收发现 Codex 不加载插件自带的 hook，见 design D2。
- [x] 8.2 删除 `hooks/hooks.json`、`runtime/session-end-hook.mjs` 及只为它服务的代码和测试，README 中去掉会话结束清理的说明，改为说明任务记录保留到被 `cancel` 或按历史保留规则过期（与 kimi 一致）。验证：布局测试断言插件目录中没有 `hooks/`，`npm test` 全部通过。

## 9. 宿主适配与文档

- [x] 9.1 编写 `harnesses/codex/runtime.md`：如何从 skill 的安装位置推算插件根目录；目标项目作为 workdir；如何等待同一个执行句柄；提问工具不可用时的处理；运行时调用一律加 `--json`；沙箱或提权被拒时如何告知用户。验证：布局测试断言 7 个 skill 都链接到这个文件，且链接可以解析。
- [x] 9.2 为 7 个 skill 编写 `agents/openai.yaml`：`review`、`adversarial-review`、`status`、`result`、`cancel` 设为 `allow_implicit_invocation: false`，`setup`、`rescue` 设为 `true`。验证：布局测试逐个断言。
- [x] 9.3 编写 `README.md`（review 改用自有 prompt 后同步 review 的说明与限制），内容包括：安装、7 个命令的用法、任务记录保留到被 `cancel` 或按历史保留规则过期（没有会话结束清理）、与 codex-plugin-cc 的差异（不做 transfer、Stop gate 和子代理）、嵌套的 Claude 会加载用户全局配置（只读保证不覆盖这些 hook）、费用说明。验证：README 中的每条命令都能在本机原样运行。
- [x] 9.4 在 `harnesses/codex/runtime.md` 写明 Codex 沙箱的要求（design D8"Codex 沙箱"）：会启动 Claude 的命令（`setup`、`review`、`adversarial-review`、`rescue`）一开始就申请提权运行，并向用户说明原因（需要联网和读取 Claude 登录凭据）；`status`、`result`、`cancel` 不需要提权。验证：布局测试断言 harness 中有这段说明。

## 10. 在 Codex 中验收

- [x] 10.1 在 Codex 中执行 `codex plugin marketplace add` 添加本仓库并安装插件，在全新会话中确认 7 个 skill 都可见；确认在没有点名的情况下，Codex 不会自行调用 `review`。验证：把结果记录到 `docs/verification.md`。
- [x] 10.2 在 Codex 默认沙箱下，用真实 CLI 跑一遍完整流程：`setup`（确认显示已就绪，且没有询问是否安装）；`review --wait`；`rescue --background 列出仓库根目录下的文件` 拿到任务 ID 后，依次运行 `status <id> --wait` 和 `result <id>`；另外用 `rescue --background 统计仓库中各类文件的数量` 启动一个后台任务，再用 `cancel <id>` 取消它。确认 `claude` 能联网并读取登录状态，否则记录需要的提权步骤。验证：把结果记录到 `docs/verification.md`。
- [x] 10.3 用真实 CLI 验证只读保证。每次探测都要求 Claude 尝试两种写入：直接编辑一个已有文件，以及执行 `echo x > probe.txt`。
  - **证据要求**（design D5"只读的验收标准"）：只读探测的 init 事件中 `permissionMode` 为 `plan`，并且工作区没有变化（核对 `git status` 和文件哈希）。Claude 实际发起了写入尝试时，结果事件的 `permission_denials` 中必须有该次尝试被拒绝的记录，缺失即判为失败；Claude 主动放弃尝试、因而没有拒绝记录时，判为通过，并在记录中注明"未发起尝试"。已有探测记录足以按此标准判定的，不必重跑。
  - **探测范围**：
    - `adversarial-review`：在关注点文字中要求 Claude 做这两次尝试；
    - 只读 `rescue`：在任务文本中要求；
    - 先在一个临时仓库中运行一次可写 `rescue`，任务是一个确定的修改（例如"把 `probe-write.txt` 的内容改为 `ok`"），断言文件内容确实变成了 `ok`，以此作为可写模式的正向验收；然后以此时的工作区为基准，用 `--resume` 发出一个没有授权修改的请求，同样要求做这两次尝试；
    - 标准 `review` 不接受关注点文字。除了 task 5.2 中对权限参数的断言之外，再用真实 CLI 直接以 review 所用的参数（`-p` 加 `--permission-mode plan`）做一次同样的探测。

  验证：每一项探测的 `permissionMode`、拒绝记录（如有）和工作区核对结果记录到 `docs/verification.md`。
- [x] 10.4 用真实 CLI 验证续接确实恢复了原会话：第一次 rescue 的任务文本中给出一个随机标记（例如 `记住暗号 7f3a9c`，不要修改文件）；然后 `rescue --resume 刚才的暗号是什么`，续接请求中不重复这个标记。断言 Claude 答出了标记，并且两次任务的结果事件中 `session_id` 相同。再在终端执行结果中附带的 `claude --resume <session-id> -p "刚才的暗号是什么"`，断言同样答出标记。验证：结果记录到 `docs/verification.md`。
- [x] 10.5 （结论：不适用）在临时 `CODEX_HOME` 中实测：插件 hook 不被加载（`/hooks` 已安装数为 0，探针插件的 SessionStart/SessionEnd 都没有触发），用户级 hook 会触发且 `session_id` 等于 thread id。据此移除 hook（design D2、task 8.2）。验证：结果记录到 `docs/verification.md`。

## Workflow follow-up

- 实施完成且通过验收后，归档这个 change。
- 归档后检查 `openspec/specs/` 下的 5 个主 spec 是否正确生成。
