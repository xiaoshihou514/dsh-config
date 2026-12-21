# 反重力（agy）当组长 / 组员：agy-tui 模型

不走 ACP。agy 以自动模式（`--mode auto`）跑在终端会话的窗格里，插件像人一样往里打字，从 agy 自己的会话库读回复。

## 怎么用

- **直接聊**：新会话的模型选「反重力（终端）」组里的模型（如 `Claude Opus 5.5（agy）`）。会话默认显示 DSH 的对话与输入框，左上角「agy 终端」按钮翻转到 agy 的终端（终端里右下角「对话」翻回来）；推理强度就是 agy 的档位（low / medium / high …）。
- **当组员 / 子代理**：组长调 `subagent` 或 `spawn_teammate` 时给 `provider: agy-tui`、`model: <模型族>`（要先加进「子智能体可选模型」`allowedModels`）。组员做完会自动向组长汇报。
- **当组长**：agy 会话的第一条消息前会附上说明，agy 用终端命令 `dsh-tool --session <会话 id> list | help <工具> | <工具> '<JSON>'` 调 DSH 的工具（`subagent`、`send_message`、`list_agents`、团队任务板……），以这个 DSH 会话的智能体身份执行，权限与审批照常。组员的汇报作为新消息送回 agy。

## 送消息与读结果

- 只在 agy 空闲（提示栏「? for shortcuts」）时括号粘贴 + 回车；同一会话的消息排队。
- 只转交真正的消息：你发的、其他智能体发来的、子代理汇报、定时任务。DSH 自己注入的上下文（技能清单、时间、工作目录）不打进 agy。
- 进展、回复、报错读 `~/.gemini/antigravity-cli/conversations/<id>.db`（见 `src/agy/conversation.ts`）。只剩后台任务（提示栏「N task(s)」）时继续等，最多 15 分钟没动静就先交回已有回复。
- 额度用完：报 `QUOTA` 错误并带重置时间，接上「额度用完后到点自动继续」。
- 不报用量：用量面板从 agy 会话库导入，避免记两次。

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

`agySoftLimitGiB`、`agyHardLimitGiB`、`agyStartGraceMinutes`、`agyTightAvailableGiB`、`agyCriticalAvailableGiB`、`agyMaxInstances`。

## 已知限制

- 屏幕与会话库格式是按 agy 1.6.1 反推的，agy 升级后可能要跟着改。
- 上下文由 agy 自己管：DSH 的压缩、回退对这类会话不起作用。
- agy 自己的工具调用只显示在终端里，不进 DSH 的轨迹。
