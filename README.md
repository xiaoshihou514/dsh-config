# dsh-config

个人dsh配置

- 词元用量统计（含 Claude Code、Antigravity 命令行用量）（[说明](docs/agent/usage-panel.md)）
- DeepSeek、智谱额度显示
- opencode 免费模型接入
- 提示词备忘录
- 上下文溢出自动压缩
- 智能体办公室（团队 3D 可视化）（[说明](docs/agent/agent-office.md)）
- 团队招人可按成员指定模型（[说明](docs/agent/team-model.md)）
- 终端会话：侧边栏里的会话可以是 kitty 式多标签分屏终端，用来跑命令行编程代理（[说明](docs/agent/terminal-session.md)）
- 额度用完后到点自动继续（[说明](docs/agent/auto-continue.md)）
- 模型列表隐藏额度用完的模型（Claude 含 Fable 周额度、Cursor 的 API 与 Grok 等自家模型分开、ChatGPT、智谱、Copilot 高级请求），重置后自动恢复

浏览器界面与宿主插件之间全部走 DSH 的 Remote 服务（`@Remote`），不再自注册 HTTP 接口、不开 WebSocket；架构与「怎么加一个方法」见 [remote.md](docs/agent/remote.md)。

## 可调参数

在插件管理器里各插件行的配置中修改（每行都有中英文标题、说明与图标，见 `locale/` 与 `icon.svg`）：

| 插件行 | 参数 |
|---|---|
| `dsh-config/usage-api` | `usdToCny`（美元折人民币汇率，默认 7.2）、`importClaudeCode`、`importAgy`（打开用量面板时是否导入两家命令行用量，默认开） |
| `dsh-config/auto-continue` | `enabled`、`graceSeconds`（到点后再等几秒，默认 60）、`minWaitMinutes`（恢复快于几分钟不算额度用完，默认 2）、`message`（到点发的消息） |
| `dsh-config/opencode-backend` | `idleMinutes`（opencode serve 闲置几分钟后结束，默认 15，0 为不回收） |
| `dsh-config/session-activity` | `promoteWorkspace`（会话有活动时把所属工作区移到侧边栏最前，默认开） |
| `dsh-config/terminal-host` | `idleAfterSeconds`（停止输出多少秒后转圈变回空闲，默认 10）、`activityThrottleSeconds`（最近活动时刻最快多少秒推进一次，默认 15） |
| `dsh-config/quota-filter` | `enabled`、`thresholdPercent`（已用到多少算用完，默认 100）、`pollSeconds`（多少秒查一次配额，默认 120） |

`dsh-config/opencode`（Clash 自动换节点、限流重试）、`dsh-config/overflow-recovery`（`maxOverflowCompactions`）、`dsh-config/inject-once`（`prompt`，备忘录本身在该行的配置页里编辑）的参数见各自源码的 `Config`。
