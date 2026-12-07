# 额度用完后到点自动继续

仿 Claude Code：会话的一轮因为订阅额度用完（5 小时 / 本周 / 本月限额）出错停下时，记下重置时刻，到点后往这个会话发一条「继续」消息让它接着干。

## 怎么认

宿主 `src/auto-continue.ts` 监听 `turn/end`（`reason.kind === "error"`），用 `parseLimitReset` 看错误信息：

| 来源 | 错误信息（实例） | 重置时刻 |
|---|---|---|
| opencodex（ChatGPT 账号） | `Usage limit reached for 5 hour. Your limit will reset at 2026-12-06 07:10:56` | 北京时间 |
| opencodex | `Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-12-09 03:06:24` | 北京时间 |
| 智谱 | `已达到 5 小时的使用上限。您的限额将在 2026-11-21 09:01:56 重置。` | 北京时间 |

- 不带时区的时刻依次按北京时间、UTC、本机时区试，取第一个落在「出错之后、窗口之内」（5 小时限额 5 小时 15 分内，周 / 月限额 32 天内）的；都不合理就不采信。也认带时区的时刻和「try again in 2h 30m」这种相对时长。
- 额度用完但没写时刻（错误码 `QUOTA`，或明说 5 小时 / 周限额）：查 opencodex 的配额报告，取这家已用满（≥ 99%）窗口里最晚的重置时刻（模型名 → 供应商见 `quotaProviderOf`）。
- 普通瞬时限流（`Rate limit reached for requests`，没有重置时刻）、或 2 分钟内就恢复的，不管，交给 DSH 自己的重试。

## 到点

- 重置时刻再等 1 分钟，用 `agent.followup()` 发一条用户消息「（额度已重置，自动继续）请接着刚才没做完的工作继续。」（来源标为 `schedule`，与 DSH 定时提醒同一种），`sessions.flush()` 落盘。会话没加载时先经会话控制器载入。
- 期间会话开始了新的一轮（你自己发了消息等）就作废；到点时会话正在跑也作废。
- 等待中的会话存在 `$DSH_HOME/dsh-config/auto-continue.json`，DSH 重启后读回、照样到点继续（过点的启动 30 秒后继续）。读存档期间新记下的计划优先。

## 配置

插件行 `dsh-config/auto-continue` 的配置（`Config`）：

| 项 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 关掉后不再记新的计划（已记下的照样到点继续，可在提示条上取消） |
| `graceSeconds` | `60` | 到了重置时刻再等多少秒 |
| `minWaitMinutes` | `2` | 恢复得比这更快的不算额度用完，交给 DSH 自己的重试 |
| `message` | 上面那句 | 到点时发给会话的消息 |

## 界面

等待期间，这个会话输入框上方（`conversation.input.dock`）显示「5 小时限额用完了，将在 今天 22:33（2小时57分后）自动继续」，带「立即继续」「取消」。悬停看原始错误信息。

接口：Remote 服务 `dshAutoContinue`（`AutoContinueRemote`，只给本机所有者，见 [remote.md](remote.md)）——`watch()` 推送流，先推一份全部等待中的会话（会话 id → 计划），之后计划有增删就推；`cancel(sessionId)`、`continueNow(sessionId)`，会话不在等待中时返回 `false`。提示条（`src/client/AutoContinueDock.tsx`）经 `subscribe` 订阅，不轮询。

## 验证

- 单测 `tests/auto-continue.test.ts`：上表三种真实错误信息、瞬时限流不算、带时区 / 相对时长、时刻不合理不采信；假宿主上验证到点发送、开始新一轮作废、正在运行作废、重启后从存档恢复。
- 浏览器：在存档里放一条假计划，重新加载插件后输入框上方出现提示条，真实点击「取消」后提示条消失、计划清空。
