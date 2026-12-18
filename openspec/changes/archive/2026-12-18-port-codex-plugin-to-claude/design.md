# Design

## Context

动机见 proposal.md 的 Why 部分，行为契约见 `specs/`。本节只列出影响实现方式的现状和约束。

- **两个参考实现。**
  - codex-plugin-cc 的 companion 约 5300 行，大部分代码用于驱动 `codex app-server`：JSON-RPC 通信、broker 进程、线程和 turn 的跟踪。它的后台 rescue 由一个脱离出去的 `task-worker` 子进程执行，并由该进程写回任务终态。
  - kimi-code-plugin 的运行时只有 758 行，每次调用都是一个一次性进程。后台运行时直接把 `kimi` 脱离出去，没有任何进程负责写回终态。
- **Codex 宿主的现状。** 以下信息已在 0.177.4 上确认：
  - 根目录 `plugin.json` 是推荐格式，`.codex-plugin/plugin.json` 只是兼容旧格式的退路；
  - 插件组件只有 skills、hooks、mcpServers、apps 四类，不能自带子代理；
  - 有 `SessionEnd` hook 事件；
  - 执行 shell 命令时会注入 `CODEX_THREAD_ID`；
  - 只有 hook 进程能拿到 `PLUGIN_ROOT` / `PLUGIN_DATA`，skill 中执行的 shell 命令拿不到；
  - 官方文档说明，hook 只对手动安装的插件生效，且需要用户信任。
  - 更正：宿主验收实测（Codex 0.177.x，`codex features list` 中 `plugin_hooks` 为 `removed`）：插件自带的 hook 不会被加载，`/hooks` 中已安装数为 0；同样的 hook 写在用户级 `hooks.json` 中则会触发。因此本插件不声明 hook，见 D2。
- **Claude CLI 实测结果**（2.1.345）：
  - `claude -p "/code-review low" --permission-mode plan` 能在只读模式下审查工作区改动，输出包含"文件:行号 + 严重程度"。但实施阶段实测（tasks 5.3）发现它不按指定范围审查：工作区目标仍比较 `main...HEAD`，`/code-review <base>` 把 base 当作被审对象，因此 `review` 不再使用它（见 D5）；
  - `--permission-mode auto` 在 `-p` 模式下可以自动执行 Bash 命令，不需要人工确认；
  - `--json-schema` 可以和 `--output-format stream-json --verbose` 同时使用，结构化结果出现在 `type:"result"` 事件的 `structured_output` 字段中；
  - `result` 事件之后还可能有其他事件，比如 `system:ui_status`。

## Goals / Non-Goals

**Goals:**

- 运行时零依赖，只用 Node 标准库，Node ≥ 18.18。
- 和宿主绑定的只有 skill 的措辞和 `harnesses/codex/runtime.md`。运行时 CLI 的参数和行为是稳定的接口，以后接入的宿主共用这一份。
- 判断任务结果、写回终态、分离输出这类确定性的工作放在运行时里做，不写进 prompt 交给模型。

**Non-Goals:**

- 不移植 app-server、broker 或常驻进程协议。
- 不提供 Antigravity 的清单和 harness，只保证以后加一份 harness 就能接入。
- 不做 transfer、Stop review gate 和 rescue 子代理（理由见 proposal.md）。
- 不调整用户的 Claude 全局配置，包括 hooks、插件和 CLAUDE.md。

## Decisions

### D1. 骨架沿用 kimi，功能以 codex-plugin-cc 为准，运行时在 kimi 的基础上改写

- 目录结构、清单、skills 和 harness 的分层照搬 kimi-code-plugin。
- 运行时以 kimi 的 `runtime/` 为基础，替换执行引擎，再补上 codex-companion 中的功能：`--scope`、`--effort`、`--write`、status 的等待和进度显示、会话隔离、`--json` 输出，以及后台 worker。

考虑过的其他方案：

- **整体移植 codex-companion。** 其中八成代码用于和 app-server 通信，Claude 用不到这些。
- **从零开始写。** 会丢掉 kimi 已经在 Codex 上验证过的 harness 细节，例如参数怎么传递、如何等待同一个执行句柄。

### D2. 清单（不声明 hook）

- 根目录 `plugin.json` 声明 Agent Plugins `$schema`，包含 `name: "claude-code"`、`version`、`description`、`author`，并在 `extensions["com.openai"].interface` 中写入展示信息。
- `.agents/plugins/marketplace.json` 的 `source.path` 指向 `./`。
- 不声明 hook。最初的设计是用 `SessionEnd` hook 在会话结束时终止并删除该会话的任务；宿主验收实测（Codex 0.177.x，`codex features list` 中 `plugin_hooks` 为 `removed`）：插件自带的 hook 不会被加载，`/hooks` 中已安装数为 0；同样的 hook 写在用户级 `hooks.json` 中则会触发。让 `setup` 把 hook 写进用户的 `~/.codex/hooks.json` 会改动用户全局配置，不采用。与 kimi 一致：任务记录保留到被 `cancel` 或按历史保留规则过期，仍在运行的任务由 D7 的存活检查正确显示。
- 不使用 `.codex-plugin/`，原因是官方把它定位为兼容旧格式的退路。

### D3. 执行引擎：一次性的 `claude -p` 进程，后台由 worker 托管

每次运行的启动方式：

```
claude -p <prompt> --output-format stream-json --verbose
       [--session-id <uuid> | --resume <session-id>]
       --permission-mode <plan|auto>
       [--model <m>] [--effort <e>] [--json-schema <schema>]
```

- **会话 ID。** 新会话由运行时用 `crypto.randomUUID()` 预先生成，通过 `--session-id` 传入，不写入任务记录：会话 ID 以结果事件中的 `session_id` 为准，随终态记录。只有在收到 `result` 事件后，这个会话才被视为"已建立"，任务才算可续接。续接时向 CLI 传 `--resume`。
- **续接的两种方式。** companion 提供两种：`--resume` 取当前会话中最新的可续接任务；`--resume-job <id>` 续接指定的任务，不可续接时直接报错，不改选其他任务。skill 在用户回答"续接"之后，一律用 `--resume-job` 绑定询问时展示的那个候选，候选 ID 来自 `resume-candidate --json`。之所以单独用一个参数、而不是让 `--resume` 接收一个值，是为了避免 `--resume 应用修复` 这样的任务文本被误当成任务 ID。
- **权限模式。** 审查和只读的 rescue 使用 `plan`；可写的 rescue（带 `--write`）使用 `auto`。选 `auto` 的理由：
  - `acceptEdits` 只自动批准文件编辑，`-p` 模式下 Bash 命令会被拒绝，Claude 就跑不了测试；
  - `bypassPermissions` 会绕过所有检查；
  - `auto` 最接近 Codex 的 `workspace-write`：能改文件、能运行命令，同时由分类器拦截危险操作。

  CLI 拒绝 `auto` 时任务记为 `failed`，并附上 CLI 的原因，不会降级为其他模式重试。
- **前台运行。** companion 进程自己以 `detached: true` 启动 `claude`，但不 `unref`，这样 claude 有独立的进程组（组长就是 claude），companion 仍等待它结束。启动后，companion 写入 `job.json`，其中记录：负责记录的进程（companion 自己的 pid 和启动时间）、进程组（claude 的 pid 和启动时间）。事件逐行写入 `events.jsonl`。claude 结束后，由 companion 带着退出码写入终态（D6），并把结果输出到 stdout。companion 收到 SIGINT、SIGTERM 或 SIGHUP 时按取消处理：先以"只能创建一次"的方式写入 `cancelled`，再按 D7 的归属核对和信号步骤终止 claude 的进程组；终止失败时不再等待，照常输出终态（`cancelled`，并标明仍有进程），以非零状态退出。这里先写终态再核对，与 D7 的 `cancel` 顺序不同：前台 companion 是这个进程组的启动方，写入的是它自己任务的终态，不会误伤别的任务。
- **后台运行。** companion 先把本次请求写入任务目录下的 `request.json`，再以 `detached: true` 启动一个 `claude-companion.mjs worker --job-id <id>` 子进程。worker 是新进程组的组长，`claude` 作为它的子进程处于同一个进程组。companion 拿到 worker 的 pid 后写入 `job.json`（负责记录的进程和进程组组长都是 worker），然后返回任务 ID。worker 只读取 `request.json`，等待 claude 结束后带着退出码写入终态。这与 codex-plugin-cc 的 `task-worker` 是同一种做法：任务终态不依赖之后是否有人运行 `status`。
- **启动时间**：用 `ps -o lstart= -p <pid>` 读取，用于 D7 的归属核对。实施时先实测输出格式。
- **spawn 失败**：CLI 检查通过之后，启动 claude（前台）或 worker（后台）时 spawn 报错，companion 仍写入 `job.json`（不含进程组信息），紧接着以"只能创建一次"的方式写入 `failed` 终态，原因是 spawn 的错误信息，然后以非零状态退出。worker 自己启动 claude 失败时同理，由 worker 写入 `failed`。
- **前台输出以终态为准**：companion 写入终态时如果输给了别人（`EEXIST`），就读取已有的 `final.json`，按它输出并设置退出码；任务目录已被删除（`ENOENT`）时，报告任务已被清理，以非零状态退出。所以前台命令的输出始终与之后的 `status` 一致。

### D4. 结果判定、状态映射与进度提取

- **结果判定。** 在 `events.jsonl` 中查找 `type === "result"` 的那一条事件，不能取最后一行，因为它后面可能还有其他事件。
- **状态映射**（与 job-management spec 中的"统一的任务状态"对应）：

  | 情况 | 终态 |
  | --- | --- |
  | 已有 `final.json` | 保持不变，不再判定 |
  | 有 `result` 事件，`is_error === false` 且 `subtype === "success"` | `completed`，取 `result` 字段，有 `structured_output` 时一并取出 |
  | 有 `result` 事件，但不满足上一行 | `failed`，原因取自该事件的错误信息 |
  | 没有 `result` 事件，claude 的退出码已知且不为零 | `failed`，原因取自 `stderr.log` 的末尾内容（例如认证错误、CLI 拒绝 `auto` 权限模式） |
  | 进程启动失败（例如 spawn 报错） | `failed` |
  | 没有 `result` 事件，退出码为零，或者退出码未知（被信号杀掉，或者负责记录的进程已经不在） | `unknown` |

  只有负责记录的进程（前台时是 companion，后台时是 worker）能拿到 claude 的退出码。D7 的兜底判定拿不到退出码：有 `result` 事件时照常按前三行判定（成功为 `completed`，错误为 `failed`）；没有 `result` 事件时只能判为 `unknown`。

- **进度提取。** 从 `assistant` 事件中的 `tool_use` 块生成进度行，例如"Running: npm test"、"Editing: src/x.ts"，任务的阶段（phase）也由此推断。

### D5. 审查的实现

- **审查目标解析。** 移植 codex-plugin-cc 的 `resolveReviewTarget`：`--base` 优先于 `--scope`。在此基础上补充：
  - 先用 `git rev-parse --verify` 校验 ref；
  - 校验 merge-base 是否存在；
  - 检查仓库是否已有提交。

  这三项检查只在目标是分支差异时进行。任一项不满足就报出具体原因，与"没有可审查的内容"区分开。目标是工作区时不需要比较基准；在还没有任何提交的仓库中，用 `git status --porcelain --untracked-files=all` 判断工作区是否有内容。
- **`review`** 移植 kimi-code-plugin 的 `runtime/prompts/review.md`：角色改为 Claude，删去 `.kimi-plugin/` 的排除说明（状态目录已对 git 不可见），把"自行收集改动"的步骤改为按解析后的审查目标写入范围说明，与 `adversarial-review` 共用同一套范围描述：工作区目标说明要审查已暂存、未暂存的改动和未跟踪文件，不与任何 ref 比较；分支目标给出 base ref，要求与分叉点比较（`git diff <base>...HEAD`）。输出为纯文本，不使用 `--json-schema`。`review` 仍不接受关注点文字，与 codex-plugin-cc 保持一致。

  原方案是调用内置 `/code-review`。实施阶段实测（tasks 5.3，记录在 `docs/verification.md`）两种目标类型都无法准确限定，因此改为自有 prompt。范围是否准确仍按 tasks 5.3 的方法用真实 CLI 冒烟检查：以 `events.jsonl` 中 Claude 实际执行的 git 命令为主证据，报出的问题只作辅证据；从命令中看不出范围时按不确定处理。这是冒烟检查，用来发现明显用错基准的情况，不追求证明 Claude 读遍了范围内的每个文件，例如未跟踪文件的内容（第 6 轮 F60 据此驳回）。
- **`adversarial-review`** 移植 codex-plugin-cc 的 `prompts/adversarial-review.md`，只把角色从 Codex 改为 Claude，并把审查目标的说明一并填入 prompt。`schemas/review-output.schema.json` 原样沿用，通过 `--json-schema` 传入。
- **只读保证的范围。** 只读由 CLI 的 `plan` 模式提供，覆盖 Claude 自己对工作区的工具调用。plan 模式允许 Claude 写入它自己的计划文件（`~/.claude/plans/` 下），这在工作区之外，不在保证范围内（实测记录见 `docs/verification.md`）。用户全局配置中的 hook 是用户自己的代码，不在保证范围内。只读运行（`review`、`adversarial-review`、不带 `--write` 的 `rescue`）一律加 `--setting-sources user`：`-p` 会跳过工作区信任确认，若加载被审仓库的项目级/本地设置，改动本身携带的 hook 就能在审查时执行命令。可写 `rescue` 是用户授权的修改任务，仍加载全部设置来源。
- **只读的验收标准。** 以 init 事件中的 `permissionMode` 为 `plan`、工作区前后没有变化为准。Claude 实际发起了写入尝试时，结果事件的 `permission_denials` 中必须有对应的拒绝记录；Claude 在 plan 模式下主动放弃尝试、因而没有拒绝记录时，同样视为通过。此时依赖的是 Claude Code 自身对 plan 模式的保证，我们不另行复核（实测中 Claude 在 plan 模式下一律主动放弃写入，拿不到拒绝记录）。

### D6. 任务存储：每个任务一个目录，记录只写一次，终态只能创建一次

- **状态目录**：`<工作区根目录>/.cc-plugin/`（用户的选择，沿用 kimi 的"状态放在仓库内"，只是改了名字）。每个任务一个目录 `jobs/<id>/`，其中包含：
  - `request.json`：后台任务的请求参数，只供 worker 读取；
  - `job.json`：任务的元数据（类型、会话、参数、负责记录的进程、进程组）；
  - `final.json`：终态，存在即表示任务已结束；
  - `events.jsonl` 和 `stderr.log`。

  工作区根目录由 `git rev-parse --show-toplevel` 得到，因此每个 worktree 天然各用各的目录。
- **对 git 不可见**：第一次创建目录时，在里面写入一个只含 `*` 的 `.cc-plugin/.gitignore`。这样整个目录对 git 不可见，`git status`、未跟踪文件的检测、以及 Claude 审查时执行的 git 命令都看不到它，也不会被误提交。kimi 的做法是在审查逻辑和 prompt 里排除 `.kimi-plugin/`；改用这种自我忽略的方式后，审查逻辑和 prompt 都不需要再专门排除。这样做也不需要改动用户的 `.gitignore` 或 `.git/info/exclude`。
- **`job.json` 只写一次**：由启动任务的 companion 在拿到进程 pid 之后写入一次（先写临时文件再 `rename`），之后没有任何进程再修改它。所以它不存在并发写入。列出任务时读取 `jobs/*/job.json`，解析失败的条目单独跳过；`job.json` 还没写入的任务不会被列出（这时 companion 也还没有返回任务 ID）。
- **终态只能创建一次**：写入终态的一方先在任务目录里用 `wx` 方式写一个临时文件 `final.json.tmp-<pid>-<随机串>`，再用 `fs.link` 把它链接为 `final.json`，最后删掉临时文件。
  - `link` 在目标已存在时以 `EEXIST` 失败：说明别人先写了终态，这次写入直接放弃；
  - 任务目录已被删除时，写临时文件就会以 `ENOENT` 失败：这次写入同样放弃。

  所以负责记录的进程、`cancel`、兜底判定之间不需要协调：谁先创建成功，谁的终态生效。
- **删除**：先把整个任务目录 `rename` 到 `.cc-plugin/trash/<id>-<随机串>`，再递归删除。改名是原子操作，之后迟到的写入都会因为目录不存在而失败。任何写入都 MUST NOT 用递归方式创建任务目录，因此已删除的任务不会被重建。
- **为什么不用锁**：第 2 轮曾改为每个任务一个 `O_EXCL` 锁文件。但持锁进程死掉后，锁必须被回收；两个进程同时回收时，后到者会删掉先到者新建的锁，串行化随之失效，要安全回收又需要另一把锁。用"终态只能创建一次"加上"整体改名删除"，就完全不需要锁。
- **为什么不沿用 kimi 的单个 `jobs.json`**：kimi 写入时没有加锁，也不是原子写入，读到坏文件时还会把整个文件挪走重来。一旦轮询读取和任务结束时的写入撞在一起，所有任务记录都会丢失。

### D7. 会话隔离、存活判断、清理与兜底

- 运行时读取 `process.env.CODEX_THREAD_ID` 写入 `job.json`。原版用 SessionStart hook 往环境变量里注入会话 ID，这一步在这里不需要。
- **进程组归属核对**（`ownsGroup`）：`pgid` 为大于 1 的整数，并且 `process.kill(-pgid, 0)` 成功。pid 等于 `pgid` 的进程（组长）已经不存在时，按原版做法视为该任务的进程组；组长还在时，若当前和记录中的启动时间都能读到，两者一致才属于本任务，不一致说明进程组 ID 已被复用，不属于本任务；任一启动时间读不到（例如 Codex 沙箱禁止运行 `ps`，实测见 `docs/verification.md`），按原版 codex-plugin-cc 和 kimi 的做法视为属于本任务。所有发信号的地方都先做这个核对。原版两者都直接按记录的 pid 发信号，不做任何复用检测；这里只在启动时间可读时多做一步复用检测，其余已知限制见风险部分。
- **负责记录的进程是否还在**（`recorderAlive`）：`process.kill(pid, 0)` 成功，并且启动时间一致；当前或记录中的启动时间读不到时按"还在"处理，宁可晚一点兜底，也不在负责记录的进程可能还活着时抢先写入终态。
- **统一的状态判断**（`inspect`），所有命令共用，包括 `status`、`result`、`cancel`、`resume-candidate`、`--resume`、`--resume-job`、rescue 启动前的检查和历史保留：
  - 有 `final.json`：状态取自它；另外报告 `ownsGroup` 的结果，作为"是否还有进程"。续接的检查（`--resume`、`--resume-job`、`resume-candidate`）把"仍有进程"和 `running` 同样看待；
  - 没有 `final.json`，但 `recorderAlive` 或 `ownsGroup`：`running`；
  - 两者都不成立：当场按 D4 的规则读取 `events.jsonl` 做兜底判定，以"只能创建一次"的方式写入 `final.json`，再返回它。

  因为只有负责记录的进程已经不在时才会兜底，前台 companion 还活着时，任何读取方都不会抢先写入 `unknown`。
- **取消**：没有 `final.json` 时先尝试创建 `cancelled` 终态（输给了别人也没关系，保留已有终态）；然后只要 `ownsGroup` 成立，就向进程组发 `SIGTERM`，等待 3 秒后仍在则发 `SIGKILL`，再仍在就报错并以非零状态退出，终态保留已经生效的那个。对已有终态但仍有进程的任务，同样执行这一步，但不改变终态。
- **历史保留**：在每次创建新任务时、以及不带 ID 的 `status` 列出任务时执行，`status <id>` 不执行。只统计已有终态的任务：没有终态的崩溃任务，要等某次统一状态判断（例如 `status` 列表）为它写入终态后才计入。在已有终态并且 `ownsGroup` 不成立的任务中，按结束时间保留最近 50 个，更早的按 D6 的方式删除。后台 worker 写入终态时自己仍在进程组中，所以它的任务要到下一次检查时才计入上限，清理会延后一次。
- **续接候选的排序**：按 `final.json` 中记录的结束时间从晚到早，结束时间相同时按启动时间从晚到早。

### D8. skill、harness 与 JSON 输出

- **skill** 只写流程：什么时候问用户、问什么、选前台还是后台、何时加 `--write`、怎么交付结果。开头用一行链接指向 `harnesses/codex/runtime.md`，不再像 kimi 那样写一段"判断当前宿主"的说明。
- **harness** 负责宿主相关的部分：如何从 skill 的安装位置推算插件根目录、用哪个执行工具、如何等待同一个执行句柄、提问工具不可用时怎么办。
- **`--json` 模式**下，stdout 只写一个 JSON 对象，stderr 不写任何内容；错误也以 `{ "error": ... }` 的形式写到 stdout，同时退出码不为零。进度只写入任务日志。这样即使宿主把两个输出流合并，得到的仍是一个可以解析的对象。kimi rescue skill 中那段用来分离 stdout 和 stderr 的 Node heredoc，以及让模型自己翻看任务文件判断成败的说明，都删掉。
- **安装**：companion 提供 `setup --install`：npm 不可用时报错且不执行任何命令；否则执行一次 `npm install -g @anthropic-ai/claude-code`，然后重新检查并返回新的结果；npm 执行失败时仍返回重新检查的结果，同时带上 `installError` 字段并以非零状态退出，与"检查发现未就绪"（退出码 0）区分开。不带 `--install` 的 `setup` 永远不执行安装。是否加 `--install` 由 setup skill 在询问之后决定，这样"征得同意才安装"这件事，运行时这一侧可以用假的 npm 来测试。
- **参数解析**：`rescue` 和 `adversarial-review` 只认自己的控制参数，第一个不认识的 `--词`、或单独的 `--` 之后的内容一律算任务文本，所以任务文本里出现的 `--write` 不会开启写权限。其他命令只接受各自白名单内的参数，未知参数、多余的位置参数、空的任务 ID 都报错，因此 `cancel --help` 之类的输入不会落入"结束唯一活跃任务"的分支。`--选项=值` 的写法一律报错，要求写成空格分隔；原版接受这种写法，这里为了让解析规则只有一种而收紧。
- **Codex 沙箱**：实测 Codex 默认沙箱（seatbelt）下，`claude` 读不到登录状态、也不能联网，`ps` 被禁止运行。harness 写明：会启动 Claude 的命令（`setup`、`review`、`adversarial-review`、`rescue`）一开始就申请提权运行，并说明原因（需要联网和读取 Claude 的登录凭据）；`cancel` 也申请提权（沙箱内无法向沙箱外的进程发信号）；`status`、`result` 不需要。`setup` 检测到 `CODEX_SANDBOX` 环境变量、同时登录检查失败时，在结果中提示"可能是沙箱挡住了登录检查，请以提权方式重新运行 setup"，不直接断言未登录。kimi 的 harness 同样依赖宿主的提权流程，不做特殊处理。
- **调用策略**：`review`、`adversarial-review`、`status`、`result`、`cancel` 在 `agents/openai.yaml` 中设置 `policy.allow_implicit_invocation: false`；`setup` 和 `rescue` 设为 `true`。

### D9. 威胁模型：工作区内容不可信

插件的主要用途之一是审查别人的改动，因此 checkout 下来的分支内容按不可信处理。对方可以提交任意文件，包括 `.cc-plugin/` 下的文件和符号链接（自我忽略的 `.gitignore` 只对未跟踪文件生效）。规则：

- **拒绝被跟踪的状态目录**：`.cc-plugin/` 下只要有被 git 跟踪的路径（`git ls-files -- ':(icase).cc-plugin'` 非空，按大小写不敏感匹配），所有会读写状态目录的命令都报错退出，说明原因，不读取、不写入、不删除其中任何内容。这是主防线：伪造的任务记录只能通过提交进入工作区。
- **不跟随符号链接**：状态目录、`jobs/`、`trash/`、`.gitignore`、单个任务目录 `jobs/<id>` 及其中的每个文件（`job.json`、`final.json`、`request.json`、`events.jsonl`、`stderr.log`），在读、写、删之前都用 `lstat` 确认是普通目录或普通文件。公共目录不合格时命令报错退出；单个任务目录或其文件不合格时，该任务视为无效记录。
- **校验任务记录**：`job.json` 的 `id` 与目录名一致，`kind` 为已知取值，`recorder.pid` 和 `group.pgid` 为大于 1 的整数，`lstart` 为非空字符串或 `null`（`null` 表示启动时没读到启动时间，此时不做复用检测，见 D7；`group` 为 `null` 表示从未启动进程，合法）。校验失败的记录不参与 `cancel`、历史保留和续接，`status` 中标为无效记录、不给出可操作命令。

这条威胁模型不覆盖用户全局配置中的 hook（D5），也不覆盖可写 `rescue` 对工作区的修改。

**覆盖范围与已知缺口**（防护按尽力而为实现，以下是明确的边界）：

- **覆盖**：通过 git 提交进入工作区的状态目录内容，包括大小写不同的路径（`.CC-PLUGIN/` 在不区分大小写的文件系统上就是 `.cc-plugin/`）；状态目录各层的符号链接；格式不对的任务记录；git 检查本身失败或读取 `jobs/` 目录出错（一律拒绝，不当作"没有内容"）。
- **不覆盖**：用户已经运行了分支里的代码之后的情况，例如跑过分支自带的构建脚本或测试，或者让可写 `rescue` 执行过分支里的命令。这些代码可以直接写入未跟踪的状态文件（包括 git 无法提交的硬链接），插件无从分辨。这和在不可信分支上运行任何命令是同一个风险等级。
- **已知缺口**（不修，记录在此）：
  - 调用方自己的环境变量会影响 git 检查：设置了 `GIT_LITERAL_PATHSPECS=1` 时大小写不敏感匹配失效；`GIT_DIR` 指向无效位置时被当作不在 git 仓库中而放行。环境变量由用户控制，不在"分支内容不可信"的威胁模型内。
  - 单个状态文件（`job.json`、`events.jsonl` 等）读取出错（例如权限不足）时按文件不存在处理：`job.json` 读不到的任务不会被列出；`events.jsonl` 读不到时，兜底判定可能写入 `unknown`。只有读取 `jobs/` 目录本身出错时才拒绝。
  - 任务运行期间，用户切换到一个提交了 `.cc-plugin/` 的分支时，负责记录的进程写入终态前不会再做一次跟踪检查。
- **可用性代价**：git 检查失败时所有读写状态目录的命令都拒绝执行；状态目录中出现被跟踪内容、或公共路径（状态目录本身、`jobs/`、`trash/`、`.gitignore`）是符号链接时整体拒绝，需要用户按报错提示清理；单个任务目录或其中的文件是符号链接时，只把该任务记为无效记录，其他任务照常处理。
- **根源**：这一整类问题来自 D6 把状态放在仓库内（沿用 kimi）。codex-plugin-cc 把状态放在仓库外（插件数据目录或系统临时目录，按工作区真实路径哈希区分），结构上没有这类问题，kimi 放在仓库内但不做任何防护。把状态迁出仓库需要推翻 D6，并先确认 Codex 插件是否有对应的数据目录，留作后续 change。

## Risks / Trade-offs

以下三项最初是用户确认"按原版的保证强度"之后接受的限制，原版 codex-plugin-cc 同样不处理；第三项已按 D9 收紧：

- **[进程组 ID 被复用、并且新的组长已经退出。]** 这时 `ownsGroup` 会把一个无关的进程组当作任务自己的，`cancel` 可能向它发信号。需要同时满足"旧任务的进程组已全部退出""系统把同一个 ID 分给了新的进程组""新组长已退出而组员仍在"三个条件。
  → 接受。原版不做任何复用检测，这里至少挡住了组长仍在的那种情况。
- **[启动方在 spawn 之后、写入 `job.json` 之前死掉，或者写入失败（例如磁盘已满）。]** 死掉的窗口只有几毫秒；写入失败时命令会报错，但已经启动的进程不会被结束。两种情况下，启动的进程都不会出现在任务列表中，`cancel` 找不到它。
  → 接受。原版也是先启动、后写记录。
- **[进程探测得不出确定结论。]** `process.kill(pid, 0)` 返回 `EPERM` 视为进程仍在（与 kimi 一致）。宿主验收实测：在 Codex 沙箱里探测提权后在沙箱外启动的进程，`kill(pid, 0)` 返回 `EPERM`，`kill(-pgid, 0)` 返回 `ESRCH`；曾把 `EPERM` 当作"不是这个任务的进程"，导致沙箱里的 `status` 把正在运行的任务兜底判成 `unknown`，真实结果因终态只写一次而丢失。沙箱里看不到进程组，也无法发信号，所以 `cancel` 在探测中遇到 `EPERM` 时报错，提示以提权方式重新运行，不写终态、不发信号，以非零状态退出；harness 要求 `cancel` 申请提权。`ps` 执行失败或记录中没有启动时间时，无法做复用检测：组长不在，按"组长已不在"处理；组长还在，按属于本任务处理。Codex 的默认沙箱禁止运行 `ps`，在沙箱里启动的任务都记不到启动时间，所以这是常见情况，不是边角。
  → 接受，与原版一致。曾按 D9 收紧为"无法核对就不发信号"，宿主验收发现这会让 Codex 沙箱里的 `cancel` 和会话清理全部失效，因此恢复原版做法。伪造的任务记录由 D9 的跟踪检查和记录校验挡住。

- **[同一会话中两个续接请求同时发起，可能都通过"没有 rescue 正在运行"的检查。]** 要彻底防住，需要一把跨任务、长时间持有的锁，它同样会遇到持锁进程死掉后如何安全回收的问题。Codex 在同一个会话中是顺序调用 skill 的，这种并发在实际使用中几乎不会发生。
  → 不做互斥，只在这里记录。

- **[审查输出 schema 允许 `approve` 同时带有 findings。]** 
  → 接受。schema 按 D5 原样沿用 codex-plugin-cc，不另加约束；渲染时照常列出 findings。
- **[启动和查询路径上有重复的同步子进程调用和重复扫描。]** 例如每次启动任务会执行两次 `claude --version`，自动选择审查目标时会执行两次 `git status`，不带 ID 的 `status` 会扫描任务目录多次，续接查询会解析每个已结束 rescue 的事件日志。
  → 接受。只影响启动和查询的耗时，已有终态的任务数量受历史保留上限（50 个）约束（没有终态的崩溃任务在被判定前不计入），不影响正确性。

- **[默认分支按名称推断完整 ref。]** 本地恰好有一个名为 `origin/main` 的分支时，默认分支可能解析到错误的基准；两个审查 skill 估算改动规模时仍使用短分支名，同名 tag 可能影响前后台的建议。
  → 接受。需要刻意构造的分支或 tag 名称；审查本身使用完整 ref，常见的同名 tag 情况已处理。

- **[嵌套的 Claude 会加载用户的全局配置。]** 实测中，`claude -p` 会触发用户自己的 SessionStart hooks 和全局插件，审查输出的风格也会被改变，例如末尾出现"Not checked"这一行。
  → 这是用户自己的配置，予以保留。README 中说明这一点，只读保证的范围也写明不包括这些 hook。
- **[审查范围依赖 Claude 遵守 prompt。]** 自有 prompt 只能描述范围，Claude 仍可能自行扩大比较范围。
  → 实施阶段用真实 CLI 对两种目标类型做冒烟检查（tasks 5.3）。
- **[`auto` 权限模式可能因账户或版本不同而不可用。]** 
  → rescue 失败并给出原因，不会降级重试。
- **[`allow_implicit_invocation` 没有出现在官方文档中。]** 
  → 实施阶段在 Codex 中实测。如果不生效，就在 skill 的 description 中写明"只在用户明确要求时使用"作为替代约束。
- **[没有会话结束清理。]** 宿主不加载插件 hook（D2），会话结束后仍在运行的后台任务不会被自动终止，记录也不会被自动删除。
  → 接受，与 kimi 一致。仍在运行的任务在 `status` 中照常显示，可以 `cancel`；已结束的记录按历史保留规则过期。
- **[Codex 沙箱可能阻止 `claude` 联网，或阻止它读写 `~/.claude`。]** 
  → 安装验收时实测。被阻止时，在 harness 中说明需要用户批准提权或放宽沙箱，插件不会自行绕过。
- **[费用。]** 每次审查或 rescue 都会消耗 Claude 额度。
  → 审查是显式调用的；rescue 的主动委派受 spec 中"主动委派的边界"约束。

## Open Questions

- （已关闭）`SessionEnd` 的 `session_id` 与 `CODEX_THREAD_ID` 是否一致：实测用户级 hook 收到的 `session_id` 就是会话的 thread id；但插件 hook 不被加载，本插件不再使用 hook，问题不再适用。
