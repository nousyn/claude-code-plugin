# Claude Code Plugin

通过本机的 [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) 审查 Git 改动、检验设计假设，或将排查和修复任务委派给 Claude。

当前支持的宿主是 **Codex**。下文以 Codex 为例介绍安装和使用方法。

## 环境要求

- macOS 或 Linux，暂不支持 Windows
- Node.js 18.18 及以上版本
- Git（用于代码审查）
- 已登录的 Claude Code CLI（`claude`）。如果尚未安装，可先安装插件，再用 `setup` 检查环境

插件无需构建，也无需安装额外的 npm 依赖。

## 在 Codex 中安装

使用支持插件的 Codex 版本，在终端中添加插件市场并安装插件。

```bash
codex plugin marketplace add nousyn/claude-code-plugin
codex plugin add claude-code@claude-code
```

如果已将仓库克隆到本地，可在仓库根目录用 `codex plugin marketplace add "$PWD"` 替换第一条命令。

## 快速上手

在 Codex 中打开要审查的项目，先输入 `$claude-code:setup`。如果缺少 Claude Code 且 npm 可用，Codex 会询问是否安装。如果尚未登录，在终端运行 `claude auth login`，再检查一次。

然后在 Codex 对话中任选一行试用。

```text
$claude-code:review --wait
$claude-code:adversarial-review --base main 重点检查重试是否会导致重复扣款
$claude-code:rescue 排查解析器为什么会跳过第一行，只分析原因
```

## 技能

| 技能 | 用途 | Codex 可主动调用 |
| --- | --- | :---: |
| `setup` | 检查 Claude Code 安装和登录状态 | 是 |
| `review` | 只读审查代码改动，返回文本报告 | 否 |
| `adversarial-review` | 针对设计假设和失败场景做只读审查，返回结论和结构化问题清单 | 否 |
| `rescue` | 委派诊断、修复或实现任务 | 是 |
| `status` | 列出任务、查看进度或等待指定任务 | 否 |
| `result` | 取回已结束任务的结果 | 否 |
| `cancel` | 停止任务或清理仍在运行的进程 | 否 |

### 代码审查

`review` 只接受参数。想指定审查重点时，用 `adversarial-review`，把关注点写在所有参数之后。两者都不会自动修复问题。

| 参数 | 审查范围 |
| --- | --- |
| 省略或 `--scope auto` | 有未提交改动时只审工作区，否则审查当前分支 |
| `--scope working-tree` | 已暂存、未暂存的改动和未被 Git 忽略的未跟踪文件 |
| `--scope branch` | 从当前分支与默认分支的分叉点到当前提交的差异 |
| `--base main` | 从与 `main` 的分叉点到当前提交的差异，优先于 `--scope` |

**工作区有改动时，默认审查不会包含分支上已经提交的改动。** 如果两部分都要检查，请分别运行工作区审查和分支审查。

用 `--wait` 等待结果，或用 `--background` 在后台运行。省略时，Codex 会先估算范围和规模。改动不超过 2 个路径、增删合计不超过 200 行且不含二进制文件时，推荐等待。其他情况推荐后台运行。正式启动时会重新确定范围，保留你选的执行方式。

审查以启动前保存的差异为准。若结果标有 `Review incomplete`，说明有部分材料无法确认已读完，即使没有发现问题，也请先核对报告中标出的范围。

### Rescue 委派

| 方式 | 谁负责执行和验证 |
| --- | --- |
| **显式委派** | 你点名 Rescue 或明确让 Claude 接手时，Claude 按原文执行并验证。Codex 原样返回结果和可用的续接命令。 |
| **主动协作** | 修复受阻、需要第二意见或分工能带来明确收益时，Codex 可以把必要背景交给 Claude，随后核实结果并继续完成原任务。 |

Codex 不会仅因改动量大就主动委派。希望全程由 Codex 处理时，可以直接说“这次不要委派给 Claude”。

```text
$claude-code:rescue --fresh 调查解析器跳过第一行的原因
$claude-code:rescue --resume --write 按刚才的结论修复解析器并运行相关测试
```

`--fresh` 新开 Claude 会话，`--resume` 续接当前 Codex 会话中最近可续接的任务。两者都省略时，有可用会话且宿主能提问，Codex 会询问是否续接。**每次调用都重新判断写权限**，只有你已授权且本次确实需要修改时才使用 `--write`。诊断和方案建议保持只读。

### 后台任务

只要求后台启动时，Codex 返回任务 ID 和查询方式。若同时要求完成后给出结果，Codex 会在当前对话中等待并取回同一 ID 的结果。例如“用 Claude Code 的 review 在后台审查当前改动，完成后把报告发给我”。两种审查和显式 Rescue 都支持这两种用法。

```text
$claude-code:review --background
$claude-code:status
$claude-code:status --workspace --all
$claude-code:status <任务ID> --wait
$claude-code:result <任务ID>
$claude-code:cancel <任务ID>
```

将 `<任务ID>` 换成启动时返回的 ID。列表默认只显示当前 Codex 会话的任务。换了会话后，用 `status --workspace` 查找同一工作树中的任务，加 `--all` 可列出全部保留的历史记录。等待、取结果或取消时直接使用 ID，不加 `--workspace`。

停止等待不会取消任务，也不会安排稍后通知。需要终止任务时再用 `cancel`。

## 权限与隐私

- 审查和委派会使用你的 **Claude 额度**。Claude Code 可将任务正文、代码差异和读取的相关内容发送给配置的模型服务。工作区审查可能包含未跟踪文件的内容，请先检查是否有敏感信息。
- **只读模式**下，Claude 只能读取和搜索，不能通过工具执行命令、运行测试、编辑文件、委派任务或调用外部工具。只读时不加载项目和本地设置，用户级 hook 仍可能执行。可写 Rescue 使用 Claude 的 `auto` 模式。
- 访问网络、登录凭据或终止后台进程时，Codex 会申请授权。审批被拒后停止，不会绕过限制。
- 插件在每个工作树的 `.cc-plugin/` 保存任务、日志和审查材料，默认由 Git 忽略。取消任务会保留记录。创建任务或列出状态时，保留最近 50 个已结束且无残留进程的任务。退出会话不会清空记录。

## 开发

插件将技能流程、宿主适配和任务执行分为三层。[`skills/`](skills/) 定义工作流程，[`harnesses/`](harnesses/) 描述如何使用各宿主的工具，[`runtime/`](runtime/) 统一调用 Claude Code 并管理任务。接入新宿主时，可通过宿主清单和 `harnesses/<host>/runtime.md` 复用现有运行时。

在仓库根目录运行 `npm test`。如需在终端直接调用插件，参见[命令行参考](docs/cli.md)。真实 Claude Code 和 Codex 的测试环境及结果见[验收记录](docs/verification.md)。

## 致谢

本项目参考了 [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc) 的审查与委派流程，以及 [nousyn/kimi-code-plugin](https://github.com/nousyn/kimi-code-plugin) 的插件结构。
