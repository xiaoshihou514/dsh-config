# 终端会话

侧边栏里的一个会话可以是「终端会话」：中间不显示原生对话和输入框，而是 kitty 式的多标签、分屏终端。用来跑不能接进 DSH 的命令行编程代理（claude、codex、opencode……），又能留在侧边栏、办公室里统一看。

## 入口

- 侧边栏「新会话」右边的终端图标：在当前会话所在的工作区（没有就用最近的工作区）新建。
- 工作区标题右键菜单「新建终端会话」。
- 终端会话在侧边栏行首有终端标记，任一窗格最近 10 秒有输出时高亮。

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
| `src/terminal-host.ts` | 宿主插件：建会话、窗格进程（DSH 自带 node-pty + 无界面终端记屏）、WebSocket、状态、布局存取、归档联动 |
| `src/terminal/layout.ts` | 标签与分屏树的纯函数（宿主与浏览器共用，有单测） |
| `src/terminal/keymap.ts` | kitty `map` 解析、按键规整、多键序列匹配（有单测） |
| `src/terminal/kitty-config.ts` | kitty 配置读取与解析（有单测） |
| `src/terminal/proc.ts` | 从 /proc 读前台命令与当前目录（有单测） |
| `src/terminal/protocol.ts` | 路由、消息、数据形状，忙闲判定 |
| `src/terminal-view/index.ts` | 浏览器 ESM（xterm + fit / webgl / unicode11 / web-links），由 `/dsh-config/terminal/view.js` 按需提供 |
| `src/client/terminal/` | 主区域替换（`conversation.hero.frame` 包装层）、标签分屏界面、侧边栏入口与标记、数据轮询 |
| `src/office/terminal.ts` | 办公室里终端会话成员的改写 |

## 机制要点

- **标记**：`$DSH_HOME/dsh-config/terminal-sessions.json` 记录哪些会话是终端会话，以及每个会话的布局、各窗格最近的目录。会话本身是普通 DSH 会话，建好后补一对空回合（`turn/start` + `turn/end`），否则空白会话不进侧边栏，还会被「新建会话」复用。只给目录时先找到（或建）该目录的工作区，会话挂在工作区下。
- **主区域**：`conversation.hero.frame` 是包住「消息流 + 输入框」的 hoc 槽位。包装层从所在对话区的 `data-conversation-session` 读会话 id，是终端会话就渲染终端，否则原样渲染。
- **进程与重连**：每个窗格一个伪终端，宿主同时喂给一个 `@xterm/headless` 记住屏幕。浏览器连上先收整屏快照再收增量输出，所以刷新页面、切换会话、窗格在分屏树里挪位置都不打断程序。没有浏览器连着时由无界面终端代答终端查询（光标位置、设备属性），有浏览器时由浏览器回答。进程登记在 `globalThis` 上，插件热重载只换回调不杀进程；DSH 重启会结束所有进程，之后按记录的目录重新拉起 shell。
- **新窗格的目录**：带 `from=<窗格 id>` 连接时，宿主读那个 shell 的 `/proc/<pid>/cwd`。
- **忙闲**：输入后 500ms 内的输出视为回显不算；最近 10 秒有输出算在干活（办公室轮询 3 秒，窗口取宽免得闪）。
- **归档**：有活着的窗格时，`workspace/session-activity` 报为「后台任务」，归档对话框会列出这些终端；选「停止并归档」时 `workspace/session-stop` 结束它们。
- **安全**：路由走 DSH 的登录 Cookie；写操作另需 `x-dsh-config: terminal` 请求头；WebSocket 只接受同源 Origin。

## 办公室

终端会话按单智能体进共享办公室：人设看代表窗格（有程序在跑的优先，其次最近有输出的）的前台命令——claude → Claude、codex → GPT、gemini → Gemini、kimi → Kimi、qwen → 通义，其他程序与提示符时是兜帽旅人；忙闲按终端输出；当前动作写「claude 运行中」；名牌与卡片写程序名，「打开对话」换成「打开终端」（⌨）。没有「一轮结束」，所以不进老板办公室汇报。

## 验证

- 单测：`tests/terminal-*.test.ts`、`tests/office-terminal.test.ts`。
- 浏览器：真实按键（CDP `Input.dispatchKeyEvent`）验证过 `ctrl+a` 前缀的新标签、上下 / 左右分屏、目录继承、窗格移动、上一个标签、关闭窗格、`ctrl+a ctrl+a` 补发，以及刷新后布局与屏幕恢复；办公室用真实光标点击验证终端成员的人设与忙闲。
