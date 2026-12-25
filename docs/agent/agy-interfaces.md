# 反重力（agy）的程序接口：调研备忘

2026-12-25 调研，agy 1.6.4。**现状不变**：仍用终端模拟输入（见 [agy-tui.md](agy-tui.md)）。这里记下以后想换掉界面解析时的依据。每条标明来源：〔官方〕文档或条款，〔实测〕本机测过，〔报告〕别人在官方仓库报的问题，没有复现过。

## 结论

- 想不解析界面，首选 ACP（`agy acp --process-per-session`），其次无头流式输出。
- 不用 `agy server`：它是给终端界面共用的后台，没有公开的程序接口，本机上内存很大。
- 换成哪种都仍然需要现在的内存调度与重启恢复。

## 条款

[现行条款](https://antigravity.google/terms)与[常见问题](https://antigravity.google/docs/faq)〔官方，2026-11-30 前后更新〕：

- 明确允许：通过受支持的接口运行未修改的 agy——用第三方界面包装（举例就是 ACP）、被别的工具当工具或子代理调用、无头模式、自定义智能体 / MCP / 技能 / 钩子 / 插件。
- 禁止：在官方运行时之外直接使用它的登录凭证（反代属于这类）；修改或绕过运行时；把它当外部智能体循环的纯模型接口转发；多人共用、转售额度。
- 违反的后果是停用 Antigravity，可以申诉，不影响谷歌账号。

注意：

- 终端模拟输入、共享服务的内部接口都没有被点名允许。最初「终端模拟比 ACP 稳妥」的判断，在条款更新后不再成立。
- 我们在 DSH 里把 agy 注册成「模型供应商」，但工具与上下文都由 agy 自己管，更接近「被别的工具当子代理调用」。这是我们自己的理解，不是官方答复。别把它改成只转发模型请求。
- 条款更新后仍有停用投诉：[#2474](https://github.com/google-antigravity/antigravity-cli/issues/2474)（12-11，三个付费号，自称只用了插件与自动化提示词）〔报告〕。

## ACP

[官方文档](https://antigravity.google/docs/ide/extensions/acp)。`agy acp` 在标准输入输出上讲 JSON-RPC，协议版本 1，沿用本机 agy 的登录、设置与权限规则。

### 参数

| 参数 | 作用 |
|---|---|
| `--process-per-session` | 每个会话一个独立进程（编辑器从 ACP 注册表安装时默认就带） |
| `--add-dir`、`--agent`、`--sandbox` | 同终端版 |
| `--dangerously-skip-permissions` | 不再询问权限 |
| `--log-file` | 日志位置；默认 `~/.gemini/antigravity-cli/log/acp-*.log` |

参数写在 `acp` 后面。

### 能力

- 会话：`session/new`、`load`、`resume`、`list`、`fork`、`close`。`resume` 不重放历史。找不到会话返回 `-32002`，没登录返回 `-32000`。终端版的会话也在 `list` 里，可以接着用〔官方〕。
- 会话选项：`model`、`thought_level`、`mode`（`default` / `accept-edits` / `auto` / `plan`）〔官方〕。
- 一轮进行中再发 `session/prompt` 是「插话」，不是新开一轮；取消会结束未完成的工具调用〔官方〕。
- 工具调用、改动对比、权限请求、提问都是结构化的；`/usage` 不耗模型额度〔官方〕。
- 可以按会话传入 stdio 或 HTTP 的 MCP 服务，不写进全局配置〔官方〕。现在的 `dsh-tool` 命令行桥可以换成它。
- 握手返回里还有 `_meta.antigravity`：`systemPrompt.append`、`turnUsage`、`autoReview`〔实测，1.6.1 握手，没有实际用过〕。

握手示例：

```sh
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}' | timeout 25 agy acp
```

### 已知问题〔报告〕

- [#2443](https://github.com/google-antigravity/antigravity-cli/issues/2443)（1.5.27，Windows）：子代理读图片、视频后内存涨到 11～30GB，结束后不释放。
- [#2302](https://github.com/google-antigravity/antigravity-cli/issues/2302)（1.5.25）：单进程多会话时，工作目录与 `AGENTS.md` 在会话之间互相带入，关掉会话也不清。所以要用 `--process-per-session`。
- [oh-my-pi #21757](https://github.com/can1357/oh-my-pi/issues/21757)：客户端不回收空闲进程，182 个进程占了 23.6GB。空闲回收要自己做。
- [#2661](https://github.com/google-antigravity/antigravity-cli/issues/2661)（1.5.32）：`manage_task` 杀不干净子进程树。

### 和现在的终端方案比

- 得到：不用解析屏幕和会话库，不怕界面改版；权限可以接 DSH 的审批；工具调用可以显示在 DSH 对话里。
- 失去：没有 agy 的终端画面，也不能直接在终端里接管。
- 没弄清：agy 自己的定时任务、后台任务结束后自动接着做的内容，在两轮之间会不会推送过来；内存涨幅。

### 要试的话

只开一个进程，放进限了内存的 systemd scope（例如 `MemoryMax=1G`），等别的 agy 闲下来再跑。先看：内存随轮次的变化、后台任务与定时任务、`session/resume` 接回、额度用完时的报错格式。

## 无头流式输出

`agy --input-format stream-json --output-format stream-json`，[官方文档](https://antigravity.google/docs/cli/headless)。每行一个 JSON，一个进程可以连续多轮，`--conversation` 接回会话，工具名、参数、输出都有。

- 后台任务没结束时整轮不返回，1.6.1 仍有人遇到：[#2541](https://github.com/google-antigravity/antigravity-cli/issues/2541)〔报告〕。组员常用后台任务，这条影响最大。
- 工具输出截到约 10KB 且不提示：[#2774](https://github.com/google-antigravity/antigravity-cli/issues/2774)〔报告〕。
- 提问会被自动用空答案回掉：[#1896](https://github.com/google-antigravity/antigravity-cli/issues/1896)〔报告〕。

## 共享服务 `agy server`

[官方文档](https://antigravity.google/docs/cli/agent-view)，1.6.0 起，默认关闭（`sharedServer: "off"`）。只监听本机，多个 `agy --server` 界面共用，关掉界面任务不断；无头模式不能连；不会因空闲自动退出。地址与口令写在 `~/.gemini/antigravity-cli/daemon/cli-server.json`。程序里有内部接口（发消息、订阅状态等），没有找到公开文档。

内存〔实测，各一次，小模型反复跑一条输出约 6 万行的命令；数字是匿名内存加交换〕：

| | 刚启动 | 干活 |
|---|---|---|
| 独立终端进程 | 244～257MB | 8 轮后 238MB |
| 共享服务 | 2171MB | 连 3 个界面 3024MB，6 轮后 4869MB，随后断开 |

断开的原因没有查到，系统日志里没看到内存不足的记录。启动就这么大，可能与本机有 5273 个历史会话（16GB）有关，没有证实。那次测试把整机内存压到危急，调度暂停了正在干活的 agy：**以后测内存先加上限**。

## 内存的其他线索〔报告〕

- 接回长会话的内存随历史长度增长，压缩也不减少：[#2264](https://github.com/google-antigravity/antigravity-cli/issues/2264)，1.6.4 仍有人确认。
- 子代理结束后内存与文件句柄不释放，到进程退出为止：[#2017](https://github.com/google-antigravity/antigravity-cli/issues/2017)。
- 后台任务输出很多时占用猛涨：[#2530](https://github.com/google-antigravity/antigravity-cli/issues/2530)。
