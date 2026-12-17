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
- **Claude CLI 实测结果**（2.1.345）：
  - `claude -p "/code-review low" --permission-mode plan` 能在只读模式下审查工作区改动，输出包含"文件:行号 + 严重程度"。按分支差异审查的情况还没有验证；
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

### D2. 清单与 hook

- 根目录 `plugin.json` 声明 Agent Plugins `$schema`，包含 `name: "claude-code"`、`version`、`description`、`author`，并在 `extensions["com.openai"].interface` 中写入展示信息。
- `.agents/plugins/marketplace.json` 的 `source.path` 指向 `./`。
- hook 放在默认位置 `hooks/hooks.json`，只有一个 `SessionEnd` 事件，命令为 `node "${PLUGIN_ROOT}/runtime/session-end-hook.mjs"`。
- 不使用 `.codex-plugin/`，原因是官方把它定位为兼容旧格式的退路。

### D3. 执行引擎：一次性的 `claude -p` 进程，后台由 worker 托管

每次运行的启动方式：

```
claude -p <prompt> --output-format stream-json --verbose
       [--session-id <uuid> | --resume <session-id>]
       --permission-mode <plan|auto>
       [--model <m>] [--effort <e>] [--json-schema <schema>]
```

- **会话 ID。** 新会话由运行时用 `crypto.randomUUID()` 预先生成，通过 `--session-id` 传入，并记入任务记录。只有在收到 `result` 事件后，这个会话才被视为"已建立"，任务才算可续接。续接时向 CLI 传 `--resume`。
- **续接的两种方式。** companion 提供两种：`--resume` 取当前会话中最新的可续接任务；`--resume-job <id>` 续接指定的任务，不可续接时直接报错，不改选其他任务。skill 在用户回答"续接"之后，一律用 `--resume-job` 绑定询问时展示的那个候选，候选 ID 来自 `resume-candidate --json`。之所以单独用一个参数、而不是让 `--resume` 接收一个值，是为了避免 `--resume 应用修复` 这样的任务文本被误当成任务 ID。
- **权限模式。** 审查和只读的 rescue 使用 `plan`；可写的 rescue（带 `--write`）使用 `auto`。选 `auto` 的理由：
  - `acceptEdits` 只自动批准文件编辑，`-p` 模式下 Bash 命令会被拒绝，Claude 就跑不了测试；
  - `bypassPermissions` 会绕过所有检查；
  - `auto` 最接近 Codex 的 `workspace-write`：能改文件、能运行命令，同时由分类器拦截危险操作。

  CLI 拒绝 `auto` 时任务记为 `failed`，并附上 CLI 的原因，不会降级为其他模式重试。
- **前台运行。** companion 进程自己以 `detached: true` 启动 `claude`，但不 `unref`，这样 claude 有独立的进程组（组长就是 claude），companion 仍等待它结束。启动后，companion 写入 `job.json`，其中记录：负责记录的进程（companion 自己的 pid 和启动时间）、进程组（claude 的 pid 和启动时间）。事件逐行写入 `events.jsonl`。claude 结束后，由 companion 带着退出码写入终态（D6），并把结果输出到 stdout。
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
- **`review`** 运行 `/code-review` 内置命令：
  - 审查目标是 `working-tree` 时，不附加任何参数，内置审查器默认就审查未提交的改动；
  - 审查目标是 `branch` 时，把 base ref 作为参数附加进去。

  每一种目标类型都要在实施阶段用一个仓库实测：仓库中分别准备已提交、已暂存、未暂存、未跟踪四类可识别的问题；分支目标还要用一个与默认分支分叉的 base 来测，以区分"用了指定的 base"、"用了默认分支"和"直接比较两端"（具体数据见 tasks 5.3）。判定以 `events.jsonl` 中 Claude 实际执行的 git 命令为主证据，报出的问题只作辅证据；从命令中看不出范围时按不支持处理。这次实测是一次冒烟检查，用来发现明显用错基准的情况，信任程度与原版一致（原版直接信任 Codex 原生审查对目标的处理），不追求证明 Claude 读遍了范围内的每个文件，例如未跟踪文件的内容（第 6 轮 F60 据此驳回）。实测证明某种目标类型无法被准确限定时，`review` 对这种目标直接报错，建议改用 `adversarial-review`。这与 codex-plugin-cc 中"内置审查器不支持这个目标"的处理方式相同，不额外写一套备用 prompt。
- **`adversarial-review`** 移植 codex-plugin-cc 的 `prompts/adversarial-review.md`，只把角色从 Codex 改为 Claude，并把审查目标的说明一并填入 prompt。`schemas/review-output.schema.json` 原样沿用，通过 `--json-schema` 传入。
- **只读保证的范围。** 只读由 CLI 的 `plan` 模式提供，覆盖 Claude 自己的工具调用。用户全局配置中的 hook 是用户自己的代码，不在保证范围内。

### D6. 任务存储：每个任务一个目录，记录只写一次，终态只能创建一次

- **状态目录**：`<工作区根目录>/.cc-plugin/`（用户的选择，沿用 kimi 的"状态放在仓库内"，只是改了名字）。每个任务一个目录 `jobs/<id>/`，其中包含：
  - `request.json`：后台任务的请求参数，只供 worker 读取；
  - `job.json`：任务的元数据（类型、会话、参数、负责记录的进程、进程组）；
  - `final.json`：终态，存在即表示任务已结束；
  - `events.jsonl` 和 `stderr.log`。

  工作区根目录由 `git rev-parse --show-toplevel` 得到，因此每个 worktree 天然各用各的目录。
- **对 git 不可见**：第一次创建目录时，在里面写入一个只含 `*` 的 `.cc-plugin/.gitignore`。这样整个目录对 git 不可见，`git status`、未跟踪文件的检测、以及 Claude 内置的 `/code-review` 都看不到它，也不会被误提交。kimi 的做法是在审查逻辑和 prompt 里排除 `.kimi-plugin/`，但我们没法控制内置的 `/code-review`，所以改用这种自我忽略的方式。这样做也不需要改动用户的 `.gitignore` 或 `.git/info/exclude`。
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
- **进程组归属核对**（`ownsGroup`，尽力而为，保证强度与原版一致）：`process.kill(-pgid, 0)` 成功，并且 pid 等于 `pgid` 的进程要么已经不存在，要么它的启动时间与 `job.json` 中记录的一致。组长还在但启动时间不一致，说明进程组 ID 已被复用，不属于这个任务。所有发信号的地方都先做这个核对。原版 codex-plugin-cc 直接按记录的 pid 结束进程树，不做任何复用检测；这里只多做了"组长还在时核对启动时间"这一步，其余已知限制见风险部分。
- **负责记录的进程是否还在**（`recorderAlive`）：`process.kill(pid, 0)` 成功，并且启动时间一致。
- **统一的状态判断**（`inspect`），所有命令共用，包括 `status`、`result`、`cancel`、`resume-candidate`、`--resume`、`--resume-job`、rescue 启动前的检查、历史保留和会话清理：
  - 有 `final.json`：状态取自它；另外报告 `ownsGroup` 的结果，作为"是否还有进程"。续接的检查（`--resume`、`--resume-job`、`resume-candidate`）把"仍有进程"和 `running` 同样看待；
  - 没有 `final.json`，但 `recorderAlive` 或 `ownsGroup`：`running`；
  - 两者都不成立：当场按 D4 的规则读取 `events.jsonl` 做兜底判定，以"只能创建一次"的方式写入 `final.json`，再返回它。

  因为只有负责记录的进程已经不在时才会兜底，前台 companion 还活着时，任何读取方都不会抢先写入 `unknown`。
- **取消**：没有 `final.json` 时先尝试创建 `cancelled` 终态（输给了别人也没关系，保留已有终态）；然后只要 `ownsGroup` 成立，就向进程组发 `SIGTERM`，等待 3 秒后仍在则发 `SIGKILL`，再仍在就报错并以非零状态退出，终态保留已经生效的那个。对已有终态但仍有进程的任务，同样执行这一步，但不改变终态。
- `session-end-hook.mjs` 从 hook 的输入中读取 `session_id` 和 `cwd`，由 `cwd` 推算出工作区根目录和其中的 `.cc-plugin/`。只处理这个工作区，与原版 codex-plugin-cc 的清理范围一致。对其中属于该会话的每个任务：
  - `ownsGroup` 成立时，按"取消"的方式终止；终止失败的任务保留不删，记下 ID；
  - 其余任务按 D6 的方式整体删除；
  - 有终止失败的任务时，hook 以非零状态退出，并在 stderr 列出这些 ID。
- **历史保留**：在每次创建新任务时、以及 `status` 列出任务时执行。只在已有终态并且 `ownsGroup` 不成立的任务中，按结束时间保留最近 50 个，更早的按 D6 的方式删除。后台 worker 写入终态时自己仍在进程组中，所以它的任务要到下一次检查时才计入上限，清理会延后一次。
- **续接候选的排序**：按 `final.json` 中记录的结束时间从晚到早，结束时间相同时按启动时间从晚到早。

### D8. skill、harness 与 JSON 输出

- **skill** 只写流程：什么时候问用户、问什么、选前台还是后台、何时加 `--write`、怎么交付结果。开头用一行链接指向 `harnesses/codex/runtime.md`，不再像 kimi 那样写一段"判断当前宿主"的说明。
- **harness** 负责宿主相关的部分：如何从 skill 的安装位置推算插件根目录、用哪个执行工具、如何等待同一个执行句柄、提问工具不可用时怎么办。
- **`--json` 模式**下，stdout 只写一个 JSON 对象，stderr 不写任何内容；错误也以 `{ "error": ... }` 的形式写到 stdout，同时退出码不为零。进度只写入任务日志。这样即使宿主把两个输出流合并，得到的仍是一个可以解析的对象。kimi rescue skill 中那段用来分离 stdout 和 stderr 的 Node heredoc，以及让模型自己翻看任务文件判断成败的说明，都删掉。
- **安装**：companion 提供 `setup --install`：npm 不可用时报错且不执行任何命令；否则执行一次 `npm install -g @anthropic-ai/claude-code`，然后重新检查并返回新的结果。不带 `--install` 的 `setup` 永远不执行安装。是否加 `--install` 由 setup skill 在询问之后决定，这样"征得同意才安装"这件事，运行时这一侧可以用假的 npm 来测试。
- **调用策略**：`review`、`adversarial-review`、`status`、`result`、`cancel` 在 `agents/openai.yaml` 中设置 `policy.allow_implicit_invocation: false`；`setup` 和 `rescue` 设为 `true`。

## Risks / Trade-offs

以下三项是用户确认"按原版的保证强度"之后明确接受的限制，原版 codex-plugin-cc 同样不处理：

- **[进程组 ID 被复用、并且新的组长已经退出。]** 这时 `ownsGroup` 会把一个无关的进程组当作任务自己的，`cancel` 或会话清理可能向它发信号。需要同时满足"旧任务的进程组已全部退出""系统把同一个 ID 分给了新的进程组""新组长已退出而组员仍在"三个条件。
  → 接受。原版不做任何复用检测，这里至少挡住了组长仍在的那种情况。
- **[启动方在 spawn 之后、写入 `job.json` 之前死掉。]** 这段窗口只有几毫秒。如果恰好在这时死掉，启动的进程不会出现在任务列表中，`cancel` 和会话清理都找不到它。
  → 接受。原版也是先启动、后写记录。
- **[进程探测得不出确定结论。]** 本插件启动的进程都属于当前用户，`process.kill(pid, 0)` 返回 `EPERM` 只会出现在其他用户的进程上，因此直接视为"不是这个任务的进程"。`ps` 执行失败时，视为无法核对启动时间，按"组长已不在"处理。
  → 接受，不引入"无法判断"这一额外状态。

- **[同一会话中两个续接请求同时发起，可能都通过"没有 rescue 正在运行"的检查。]** 要彻底防住，需要一把跨任务、长时间持有的锁，它同样会遇到持锁进程死掉后如何安全回收的问题。Codex 在同一个会话中是顺序调用 skill 的，这种并发在实际使用中几乎不会发生。
  → 不做互斥，只在这里记录。

- **[嵌套的 Claude 会加载用户的全局配置。]** 实测中，`claude -p` 会触发用户自己的 SessionStart hooks 和全局插件，审查输出的风格也会被改变，例如末尾出现"Not checked"这一行。
  → 这是用户自己的配置，予以保留。README 中说明这一点，只读保证的范围也写明不包括这些 hook。
- **[`/code-review` 可能无法准确限定分支差异。]** 
  → 实施阶段实测每一种目标类型。无法限定的目标类型直接报错，并建议改用 `adversarial-review`。
- **[`/code-review` 依赖 CLI 版本。]** 旧版 `claude` 中可能没有这个内置命令。
  → `review` 失败时把 CLI 的错误原样展示出来，并提示升级。
- **[`auto` 权限模式可能因账户或版本不同而不可用。]** 
  → rescue 失败并给出原因，不会降级重试。
- **[`allow_implicit_invocation` 没有出现在官方文档中。]** 
  → 实施阶段在 Codex 中实测。如果不生效，就在 skill 的 description 中写明"只在用户明确要求时使用"作为替代约束。
- **[hook 不一定会运行。]** 只有用户信任插件后 hook 才会执行。
  → 由 D7 的进程存活检查兜底，结果只是会话结束时不会自动终止和清理任务。
- **[Codex 沙箱可能阻止 `claude` 联网，或阻止它读写 `~/.claude`。]** 
  → 安装验收时实测。被阻止时，在 harness 中说明需要用户批准提权或放宽沙箱，插件不会自行绕过。
- **[费用。]** 每次审查或 rescue 都会消耗 Claude 额度。
  → 审查是显式调用的；rescue 的主动委派受 spec 中"主动委派的边界"约束。

## Open Questions

- `SessionEnd` 输入中的 `session_id` 是否与 `CODEX_THREAD_ID` 相同？如果不同，hook 需要改成从 transcript 路径或其他字段推导会话 ID，但不影响整体方案。
- Codex App 中关闭一个会话时会不会触发 `SessionEnd`？还是只有退出 CLI 时才触发？两种情况下 D7 的兜底机制都成立。
