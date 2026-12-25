# 反重力（agy）当组长 / 组员：agy-tui 模型

不走 ACP。agy 以自动模式（`--mode auto`）跑在终端会话的窗格里，插件像人一样往里打字，从 agy 自己的会话库读回复。

ACP、无头流式输出、共享服务的调研与取舍见 [agy-interfaces.md](agy-interfaces.md)。

## 怎么用

- **直接聊**：新会话的模型选「反重力（终端）」组里的模型（如 `Claude Opus 5.5（agy）`）。会话默认显示 DSH 的对话与输入框，会话标题栏右侧的终端图标按钮切换到 agy 的终端（再点一次回到对话）；推理强度就是 agy 的档位（low / medium / high …）。
- **当组员 / 子代理**：组长调 `subagent` 或 `spawn_teammate` 时给 `provider: agy-tui`、`model: <模型族>`（要先加进「子智能体可选模型」`allowedModels`）。组员做完会自动向组长汇报。
- **当组长**：agy 会话的第一条消息前会附上说明，agy 用终端命令 `dsh-tool --session <会话 id> list | help <工具> | <工具> '<JSON>'` 调 DSH 的工具（`subagent`、`send_message`、`list_agents`、团队任务板……），以这个 DSH 会话的智能体身份执行，权限与审批照常。组员的汇报作为新消息送回 agy。

## 送消息与读结果

- 只在 agy 空闲（提示栏「? for shortcuts」）时括号粘贴 + 回车；同一会话的消息排队。
- 只转交真正的消息：你发的、其他智能体发来的、子代理汇报、定时任务。DSH 自己注入的上下文（技能清单、时间、工作目录）不打进 agy。
- 进展、回复、报错读 `~/.gemini/antigravity-cli/conversations/<id>.db`（见 `src/agy/conversation.ts`）。只剩后台任务（提示栏「N task(s)」）时继续等，最多 15 分钟没动静就先交回已有回复。
- 额度用完：报 `QUOTA` 错误并带重置时间，接上「额度用完后到点自动继续」。
- 不报用量：用量面板从 agy 会话库导入，避免记两次。

## 终端里的工具细节

agy 1.6 起默认 `verbosity: medium`，把工具调用合并成「Edited 1 file」这样的摘要。受管的 agy 默认展开（`agyExpandTools`）：

- 启动带 `--settings '{"verbosity":"high"}'`（只对这次会话生效，权限等其余设置照常继承）：每个工具单独一行。
- 命令输出、改动对比只有 Ctrl+O 才展开，没有启动参数；全新会话里按了也没用。所以等屏幕上出现「(ctrl+o to expand)」时替你按一次，之后一直有效。每个进程只按一次，你自己再按 Ctrl+O 折叠就不再动。

## 和其他模型交接（`src/agy/handoff.ts`）

同一个对话可以在反重力和其他模型之间来回换。对方不知道的部分写成 Markdown 放在 `/tmp/dsh-agy-<uid>/`（只有本用户能读，七天前的自动清掉），让接手的模型自己去读：

- **其他 → 反重力**：第一次换过来导出全部历史；换走又换回来只导出中间那段。放在这一轮消息前面。消息与回复保留原文，工具结果过长截断，推理与图片不导出，每轮重复注入的环境信息不带。
- **反重力 → 其他**：DSH 的历史里本来就有反重力的回复，缺的是它的工具操作：从 agy 会话库导出工具名与参数（不含输出）和改过的文件清单，用一条 `agy-handoff` 消息告诉接手的模型。消息里记着导出到第几步，之后每轮开头只补新的。换走时停掉空闲的 agy，有后台任务的留着。
- **压缩**：反重力写不了 DSH 这边的摘要，转给默认模型写；默认也是反重力就用这个对话里最近一个别的模型；都没有就报错。

## 调度、重启与恢复（`src/agy/memory.ts`、`manager.ts`、`instance.ts`）

每 5 秒采样一次（单实例的 cgroup 匿名内存；全机 MemAvailable、交换剩余、`/proc/pressure/memory`）。

| 情况 | 处理 |
|---|---|
| 空闲、启动超过 10 分钟、占用超过软上限 1.8G | 停掉，下次用时 `--conversation` 接回 |
| 占用超过硬上限 3G（启动 1 分钟后） | 正在干活也重启，接回并补「继续」 |
| 空闲超过 30 分钟 | 停掉 |
| 全机紧张（可用 < 2G、交换剩余 < 1G 或有内存压力） | 不再拉起新的（排队），停掉占用最大的空闲实例 |
| 全机危急（可用 < 0.8G 且交换也紧，或 full 压力很高） | 暂停占用最大的在忙实例，压力回到正常后接回并补「继续」 |
| 已有 10 个在跑 | 让最久没用的空闲实例让位，否则排队 |
| 进程崩溃 / 被杀 | 接回原会话：消息没进会话就重发，进了就补「继续」；一轮里最多重启 8 次 |
| 20 分钟没有任何进展 | 当卡死，重启并补「继续」 |

同一实例两次重启至少隔 3 分钟。

## 配置（`dsh-config/terminal-host`）

`agySoftLimitGiB`、`agyHardLimitGiB`、`agyStartGraceMinutes`、`agyTightAvailableGiB`、`agyCriticalAvailableGiB`、`agyMaxInstances`、`agyExpandTools`（默认开）。

## 已知限制

- 屏幕与会话库格式是按 agy 1.6.1 反推的，agy 升级后可能要跟着改。
- 上下文由 agy 自己管：DSH 的压缩、回退不影响 agy 那边的上下文。
- agy 自己的工具调用只显示在终端里，不进 DSH 的轨迹（换成其他模型时会导出成文件）。
