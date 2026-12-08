# 终端会话

侧边栏里的一个会话可以是「终端会话」：中间不显示原生对话和输入框，而是 kitty 式的多标签、分屏终端。用来跑不能接进 DSH 的命令行编程代理（claude、codex、opencode……），又能留在侧边栏、办公室里统一看。

## 入口

- 侧边栏「新会话」右边的终端图标：在当前会话所在的工作区（没有就用最近的工作区）新建。
- 工作区标题右键菜单「新建终端会话」。
- 终端会话在侧边栏行首有终端标记。
- **和普通会话一样的列表行为**：任一窗格有非回显输出时，宿主向会话列表广播「在跑」（`api-session/status`），行首显示与普通会话相同的转圈动画，停止输出 10 秒后恢复空闲；同时广播最近活动时刻（`api-session/activity`，15 秒节流），参与「最近消息」排序，所属工作区也移到最前（同 `session-activity.ts`）。最近活动时刻存进 `terminal-sessions.json` 的 `activityAt`；浏览器每次订阅终端现状（`dshTerminal.watch`，打开、刷新页面或断线重订时）宿主都把这些状态重播一遍，所以刷新、重启后排序不丢。
- **有意的例外**：建会话时补的一对空回合、借用会话控制器的 `api-session/status` 与 `api-session/activity` 事件，都不是 DSH 给插件的正规接口。保留它们是因为 DSH 没有别的办法让没有回合的会话进侧边栏，也没有给第三方报告「在跑 / 最近活动」的接口；DSH 以后提供了再换。

## 快捷键

读 `~/.config/kitty/kitty.conf`（含 include）里的 `map` 行，读不到时用内置的一组（与用户 kitty 配置相同）。支持的动作：

| kitty 动作 | 效果 |
|---|---|
| `new_tab_with_cwd` / `new_tab` / `launch --type=tab` | 新标签（前者沿用当前窗格目录） |
| `launch --location=hsplit` / `vsplit` | 上下 / 左右分屏；`--cwd=last_reported`、`current` 沿用当前目录 |
| `neighboring_window left/right/up/down` | 按屏幕位置移到相邻窗格 |
| `next_tab` / `previous_tab` / `goto_tab N` | 切标签 |
| `close_window` / `close_tab` | 结束窗格 / 整个标签的进程 |
| `set_tab_title` / `select_tab` | 改标签名（也可双击标签）/ 弹出标签列表 |

多键序列按 kitty 的写法匹配（`ctrl+a>c`）。前缀后按了没映射的键：前缀补发给程序，当前键照常输入；`ctrl+a ctrl+a` 只给程序一个 `ctrl+a`；前缀后按 Esc 取消。标签栏右侧显示正在等的前缀。

外观同样取 kitty 配置：`font_family`、`font_size`、`cursor_shape`、`cursor_blink_interval`、`scrollback_lines`、前景 / 背景 / 选区 / `color0–15`、`active_border_color`（焦点窗格边框）。shell 取 kitty 的 `shell`，其次 fish，再次 bash。

## 结构

| 文件 | 职责 |
|---|---|
| `src/terminal-host.ts` | 宿主插件：建会话、窗格进程（`ctx.subprocess.spawnTerminal` + 无界面终端记屏）、Remote 服务 `dshTerminal`（`TerminalRemote`）、状态推送、布局存取、归档联动；另有静态脚本路由 `/api/dsh-config/terminal-view.js` |
| `src/terminal/layout.ts` | 标签与分屏树的纯函数（宿主与浏览器共用，有单测） |
| `src/terminal/keymap.ts` | kitty `map` 解析、按键规整、多键序列匹配（有单测） |
| `src/terminal/kitty-config.ts` | kitty 配置读取与解析（有单测） |
| `src/terminal/proc.ts` | 从 /proc 读前台命令与当前目录（有单测） |
| `src/terminal/protocol.ts` | `dshTerminal` 的消息与数据形状，忙闲判定 |
| `src/terminal-view/index.ts` | 浏览器 ESM（xterm + fit / webgl / unicode11 / web-links），由 `/api/dsh-config/terminal-view.js` 按需提供；窗格数据经主 bundle 传入的数据通道（`PaneTransport`）收发，自己不连宿主 |
| `src/client/terminal/` | 主区域替换（`conversation.hero.frame` 包装层）、标签分屏界面、侧边栏入口与标记；`store.ts` 订阅终端现状、读写布局、新建；`transport.ts` 是窗格数据通道（`dshTerminal.attach` 双工流） |
| `src/office/terminal.ts` | 办公室里终端会话成员的改写 |

## 复制粘贴

与 kitty 一致，自带 `ctrl+shift+c`（`copy_to_clipboard`，把选中文字复制到剪贴板）与 `ctrl+shift+v`（`paste_from_clipboard`，按程序是否开了括号粘贴模式发送）。它们排在用户 kitty 配置之前，用户可用同键 `map` 覆盖或 `no_op` 解除，`clear_all_shortcuts yes` 时不加。也认 `copy_or_interrupt`、`copy_and_clear_or_interrupt`、`paste_from_selection`。读剪贴板要浏览器授权，被拒时在终端里提示。

## 接口

Remote 服务 `dshTerminal`（只给本机所有者：shell 以本机用户身份运行；架构见 [remote.md](remote.md)）：

| 方法 | 作用 |
|---|---|
| `watch()` | 推送流：全部终端会话与各窗格现状（存活、前台命令、目录、最近输出、标题、代理与模型）。先推一份，之后宿主每 4 秒刷新窗格、布局变化、新建或去掉会话时重算，有变化才推。订阅时宿主重播会话列表状态（见上）。取代了原来浏览器每 3 秒的轮询 |
| `config()` | kitty 快捷键、外观、shell |
| `layout(sessionId)` / `saveLayout(sessionId, layout)` | 读 / 存标签与分屏布局；保存时不在布局里的窗格结束进程、忘掉目录 |
| `create(target)` | 新建终端会话，`target` 为 `{ workspaceId }` 或 `{ cwd }`，返回会话 id |
| `forget(sessionId)` | 维护用：结束全部窗格并去掉终端标记（会话变回普通会话） |
| `attach(sessionId, paneId, from, cols, rows)` | 窗格双工流。下行：先一帧整屏快照 `snap`，再是输出 `o`、退出 `exit`、启动失败 `err`；上行：输入 `i`、改尺寸 `r`、关闭 `close`。窗格还没有进程时按 `from`（继承目录的窗格，没有为 `null`）拉起 |

错误码：`dshTerminal/not-terminal`（不是终端会话、窗格属于别的会话）、`dshTerminal/bad-layout`。浏览器经 `client/remote.ts` 的 `subscribe` 订阅 `watch`；`attach` 断了 1 秒后重接（被拒为 `not-terminal` 时不再重试），每次接上宿主都先发快照。新建失败时在「新建终端会话」按钮下方弹提示浮层（8 秒后消失），不用浏览器的 `alert`。

## 机制要点

- **标记**：`$DSH_HOME/dsh-config/terminal-sessions.json` 记录哪些会话是终端会话，以及每个会话的布局、各窗格最近的目录。会话本身是普通 DSH 会话，建好后补一对空回合（`turn/start` + `turn/end`），否则空白会话不进侧边栏，还会被「新建会话」复用。只给目录时先找到（或建）该目录的工作区，会话挂在工作区下。
- **主区域**：`conversation.hero.frame` 是包住「消息流 + 输入框」的包装型（高阶组件）槽位。包装层从所在对话区的 `data-conversation-session` 读会话 id，是终端会话就渲染终端，否则原样渲染。
- **进程与重连**：每个窗格一个伪终端，经 DSH 的 `ctx.subprocess.spawnTerminal()` 拉起（进程在 systemd scope 里，结束时连同后台子进程一起收拾，不再从 DSH 安装目录借 node-pty），宿主同时喂给一个 `@xterm/headless` 记住屏幕。浏览器接上（`attach`）先收整屏快照再收增量输出，所以刷新页面、切换会话、窗格在分屏树里挪位置都不打断程序。没有浏览器连着时由无界面终端代答终端查询（光标位置、设备属性），有浏览器时由浏览器回答。窗格句柄登记在 `globalThis` 上，插件热重载只换回调不杀进程（进程归 subprocess 服务所有）；DSH 重启会结束所有进程，之后按记录的目录重新拉起 shell。
- **输出回调**：输出来自子进程的数据事件，这里抛错会成为未捕获异常、让整个 DSH 退出（之前插件重载时就出过一次）。所以广播活动的那段包了 `try`；插件卸载后、新模块接手前，窗格换成只记屏幕的回调（`detachedHooks`），不碰已失效的上下文。
- **新窗格的目录**：`attach` 带 `from`（窗格 id）时，宿主读那个 shell 的 `/proc/<pid>/cwd`。
- **忙闲**：输入后 500ms 内的输出视为回显不算；最近 10 秒有输出算在干活（宿主约 4 秒推一次现状，窗口取宽免得闪）。
- **归档**：有活着的窗格时，`workspace/session-activity` 报为「后台任务」，归档对话框会列出这些终端；选「停止并归档」时 `workspace/session-stop` 结束它们。
- **安全**：全部操作走 Remote 服务，由 DSH 的连接统一做身份检查；每个方法再经 `ownerOnly` 只放行本机所有者（分享观看者等其他身份一律拒绝）。不再有自注册的 HTTP 接口、请求头校验和 WebSocket；剩下的 `/api/dsh-config/terminal-view.js` 只是静态脚本。

## 认模型

宿主每 4 秒看一遍各窗格（不需要开着页面）。前台是 claude / codex / agy 时从屏幕认模型（`terminal/agent-model.ts`）：

| 代理 | 屏幕上认哪里 |
|---|---|
| Claude Code | 开头信息框「Opus 5.5 with high effort · Claude Team」，换模型后的「Set model to …」 |
| Codex | 底部状态行「GPT-6.2-Sol high · ~/目录」 |
| Antigravity（agy） | 底部状态行「auto · Gemini 4 Neon · high」，开头信息框「Gemini 4 Neon (High)」 |

屏幕上认不出（如 Claude 接着跑时信息框已滚走）时读代理自己的记录：Claude 对话记录里最后一条消息的模型，Codex `state_5.sqlite` 的 `threads.model`。认出的结果按窗格记住，回到提示符后仍保留到跑别的代理为止。

## 重启后接着跑

宿主定时记下每个窗格里在跑的代理、它的会话 id 和要保留的选项（存进 `terminal-sessions.json` 的 `paneAgent`；回到提示符就删掉）。会话 id 的来源（`terminal/agent-session.ts`）：

| 代理 | 会话 id 从哪来 | 接着跑的命令 |
|---|---|---|
| Claude Code | `~/.claude/sessions/<pid>.json` 的 `sessionId` | `claude --resume <id>` |
| Codex | `~/.codex/logs_2.sqlite` 里该进程（`pid:<pid>:`）最近记下的 `thread_id` | `codex resume <id>` |
| agy | 进程打开着的 `~/.gemini/antigravity-cli/presence/<id>.lock` | `agy --conversation <id>` |

命令行里显式给了 id（`--resume`、`codex resume <id>`、`--conversation`）时也认。选项按白名单保留（权限、沙箱、模型、推理强度、模式等），不保留提示词之类的位置参数，免得重启时又发一遍。

DSH 重新启动后**不会立刻恢复**：等你打开那个终端会话时，记着在跑代理的窗格才拉起 shell，等 300ms 后输入接着跑的命令；会话在代理那边已经没有记录（还没发过消息的新会话不落盘）时就重新开一个同样的代理。插件卸载时（DSH 退出或热重载）窗格退出不改布局、不删记录，所以退出时被一起结束的进程下次能恢复；正常 `exit` 或关闭窗格才从布局里摘掉。

## 办公室

终端会话按单智能体进共享办公室：人设与档位看认出的模型（agy 里选了 Claude 模型就是 Claude），认不出模型时按代理命令（claude → Claude、codex → GPT、agy / gemini → Gemini、kimi → Kimi、qwen → 通义）；正在跑的代理优先，其次最近跑过的；从没跑过代理的终端是兜帽旅人；忙闲按终端输出；当前动作写「claude 运行中」；名牌与卡片写程序名，「打开对话」换成「打开终端」（⌨）。没有「一轮结束」，所以不进老板办公室汇报。

## 验证

- 单测：`tests/terminal-*.test.ts`、`tests/office-terminal.test.ts`（屏幕样本是 2026-12-05 实拍的 claude 2.1.333、codex 0.174.0、agy 1.5.24 界面）。
- 重启恢复：在独立的 `DSH_HOME` 里用假宿主加载构建好的 `lib/terminal-host.js`，存档里记三个窗格分别在跑 claude / codex / agy，加载后三个进程都以接着跑的命令启动，模型认得出，id 不丢。
- 浏览器：真实按键（CDP `Input.dispatchKeyEvent`）验证过 `ctrl+a` 前缀的新标签、上下 / 左右分屏、目录继承、窗格移动、上一个标签、关闭窗格、`ctrl+a ctrl+a` 补发，以及刷新后布局与屏幕恢复；办公室用真实光标点击验证终端成员的人设与忙闲。
