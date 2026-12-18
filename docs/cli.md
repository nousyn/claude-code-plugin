# Claude Code 插件命令行参考

[返回使用指南](../README.md)

插件的技能调用同一个 Node.js 脚本。下面的命令以插件仓库本身为目标，在仓库根目录运行。**要操作其他项目，请在目标项目中执行，并把脚本路径换成绝对路径**。当前工作目录决定了审查哪个项目、把任务记录保存在哪里。

## 检查环境

```bash
node runtime/claude-companion.mjs setup
```

`setup` 检查 CLI 和登录状态。只有显式加上 `--install` 才会尝试通过 npm 安装缺失的 Claude Code。沙箱可能限制凭据访问，无法确认登录状态时请在终端重新检查。

## 审查

```bash
node runtime/claude-companion.mjs review-estimate --json --scope working-tree
node runtime/claude-companion.mjs review --scope working-tree
node runtime/claude-companion.mjs adversarial-review --wait -- '检查异常处理是否遗漏资源释放'
```

- `review` 只接受 `--json`、`--background`、`--wait`、`--base <ref>` 和 `--scope auto|working-tree|branch`。`adversarial-review` 还接受审查重点。参数和值用空格分开，`--scope=branch` 会报错。
- 直接调用脚本默认在前台等待。加 `--background` 只启动任务，记录返回的 ID 后自行查询。Codex 对话中的模式选择和等待结果由技能负责。
- `review-estimate --json` 只估算范围和规模，不调用 Claude，也不创建或清理任务。可以传 `--base` 和 `--scope`，规则与正式审查相同。

在 Codex 中省略执行模式时，估算报错或目标为空会直接返回原始提示，不提问、不启动 Claude。估算调用没有可用响应时默认后台运行。对于有效的非空目标，若规模未知或宿主无法提问，也默认后台运行。否则 Codex 只询问一次。用户作答后，启动时会按原参数重新确定范围并保留所选模式。

### 审查材料和覆盖范围

两种审查在启动 Claude 前将差异保存到 `.cc-plugin/jobs/<id>/review-input.txt`。分支审查在 `Target:` 行和 JSON 外层 `target` 中显示基准名称、分叉点和目标提交的完整 SHA。工作区审查分别保存已暂存、未暂存的差异及未跟踪文件内容，并显示采集起止时间。采集期间若有人同时编辑，材料可能包含不同时刻的内容。

- 符号链接只记录链接指向的路径，不读取目标文件。二进制文件会标明逐行审查的限制。
- 路径、链接指向的路径或文本补丁无法用 UTF-8 表示时，采集会报错。Linux 上采集未跟踪文件需要挂载 procfs，能访问 `/proc/self/fd`。
- Claude 分段读取已保存的材料。补充读取源码只用于理解本次差异。若成功读取的记录无法证明覆盖完整，结果会显示 `Review incomplete`，列出未确认的行或提示覆盖范围未知。即使模型给出 `approve`，也请先检查此提示。

## Rescue

```bash
node runtime/claude-companion.mjs rescue --wait -- '解释这个仓库的主要功能'
node runtime/claude-companion.mjs resume-candidate
```

| 参数 | 行为 |
| --- | --- |
| `--wait` / `--background` | 前台等待或后台启动 |
| `--write` | 本次任务使用 Claude 的 `auto` 模式，允许修改文件。仅在已授权修改时使用 |
| `--model <model>` | 将模型名称或别名原样传给 Claude Code |
| `--effort <level>` | 支持 `low`、`medium`、`high`、`xhigh`、`max` |
| `--fresh` / `--resume` | 新开或续接会话，二者互斥。只有 `--resume` 可以省略任务正文 |

将控制参数放在正文前。Rescue 和对抗审查遇到第一个普通词、无法识别的 `--词` 或单独的 `--` 后，余下内容按正文处理。比如 `rescue -- '解释 --write 的含义'` 保持只读。要保留 Rescue 正文的缩进和尾部换行，请在 `--` 后用一个参数传入全文。多个正文参数会用空格连接。

`resume-candidate` 查看当前可续接的任务。仍有 Rescue 在运行或有残留进程时不能续接。已建立 Claude 会话的任务会附带 `claude --resume <session-id>`，可在终端直接续接。这里的 Claude 会话 ID 与插件任务 ID 不同。

## 查询与取消

```bash
node runtime/claude-companion.mjs status
node runtime/claude-companion.mjs status --workspace --all
node runtime/claude-companion.mjs result
```

| 子命令 | 用途 |
| --- | --- |
| `status [--workspace] [--all]` | 查看列表。`--workspace` 切换到同一工作树的全部会话，`--all` 显示全部保留的历史 |
| `status <id> [--wait] [--timeout-ms <ms>]` | 查看指定任务。等待默认 240000 毫秒，超时后可用同一 ID 继续等待 |
| `result [<id>]` | 取回指定任务的结果。省略 ID 时选择最近结束的任务 |
| `cancel [<id>]` | 终止指定任务的进程组。省略 ID 时仅在恰好有一个可取消任务时执行 |

`--workspace` 不能与任务 ID、`--wait` 或 `--timeout-ms` 同用。默认列表、无 ID 的操作和 Rescue 续接按 `CODEX_THREAD_ID` 筛选。缺少该变量时默认范围为当前工作树。指定任务 ID 后，可跨会话查看、取回或取消同一工作树中的任务。

需要取消时优先指定 ID。以下命令会停止当前范围内唯一的活动任务，没有任务或有多个候选时会报错。

```bash
node runtime/claude-companion.mjs cancel
```

### 脚本调用

将 `--json` 紧跟在子命令后，标准输出为一个 JSON 对象。后台启动成功后保存 `id`，用 `status --json <id> --wait` 等待。若 `status` 仍为 `running` 且 `timedOut` 为真，可以继续等待。结束后用 `result --json <id>` 获取同一任务的结果。

查询命令退出码为 0 只表示查询成功。检查任务的 `status` 和 `text`，留意 `failed`、`cancelled` 和 `unknown`。对抗审查的结构化结果位于 `structured`，解析失败时会给出提示和原始回答。

## 权限与本地状态

两种审查和只读 Rescue 使用 Claude 的 `plan` 模式，只提供 `Read`、`Glob`、`Grep`。对抗审查还提供 `StructuredOutput`。若 CLI 拒绝所选权限，任务失败，不会放宽权限重试。Codex 会为环境检查、审查、Rescue 和取消任务申请沙箱外执行权限。估算、查询状态和取回结果无需提权。

- 插件在 `.cc-plugin/` 中写入忽略规则。若 Git 已跟踪目录内的文件，或无法确认跟踪状态，插件会拒绝访问这些任务记录。先用 `git ls-files -- .cc-plugin` 核对，并保留需要的本地记录。
- 插件不跟随状态目录内的符号链接。任务目录或记录文件为符号链接、任务字段无效时，`status` 会标记无效记录，插件不会取消、清理或续接该任务。
- `status` 和 `result` 可能补记已退出进程的任务终态。清理历史时会一并删除过期任务的审查材料。插件没有会话结束时自动清理的 hook。
- 取消后仍有进程时，可以再次执行 `cancel <id>`。如果检测到进程组组长的启动时间与记录不同，插件不会发送信号。无法读取启动时间时，插件按原任务处理该进程组，无法排除 ID 复用。
