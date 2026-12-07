# 浏览器与宿主的通信（Remote 服务）

插件的浏览器界面与宿主插件之间一律走 DSH 惯用的 Remote 服务（typert，`@Remote` 装饰器）。早先自注册的 HTTP 接口（`/dsh-config/usage`、`/dsh-config/office…`、`/dsh-config/auto-continue…`，写操作要带 `x-dsh-config` 请求头）和终端的 WebSocket 都已去掉。Remote 方法表达不了的整段脚本（按需加载的浏览器 ESM）挂在 DSH 连接层的精确路由 `ctx.connection.fetch.register()` 上（见 `src/remote/script-route.ts`；`/api/` 下，只有本机所有者能取，带 ETag 协商缓存）：

- `/api/dsh-config/office-scene.js`：办公室的 three.js 场景；
- `/api/dsh-config/terminal-view.js`：终端窗格的 xterm 视图。

唯一还用 `webServer` 的是 OpenCode 网页界面的反向代理（`/opencode/*`，`src/opencode-backend.ts`）：它要原样转发任意路径与 SSE 长连接，连接层的精确路由做不了。

## 命名空间

命名空间在 `src/remote/contribution.ts` 的 `NS` 里，宿主类、描述、浏览器类型三处共用。

| 命名空间 | 宿主类（文件） | 方法 |
|---|---|---|
| `dshUsage` | `UsageRemote`（`src/usage-api.ts`） | `watch()` 推送流、`providerStatus(kind)` |
| `dshAutoContinue` | `AutoContinueRemote`（`src/auto-continue.ts`） | `watch()` 推送流、`cancel(sessionId)`、`continueNow(sessionId)` |
| `dshTerminal` | `TerminalRemote`（`src/terminal-host.ts`） | `watch()` 推送流、`config()`、`layout(sessionId)`、`saveLayout(sessionId, layout)`、`create(target)`、`forget(sessionId)`、`attach(sessionId, paneId, from, cols, rows)` 双工流 |
| `dshOffice` | `OfficeRemote`（`src/agent-office.ts`，类型 `src/office/remote-types.ts`） | `snapshot(lead, known)`、`teams()`、`solo(ids, known)`、`leads(ids, known)`、`setOverride(input)`、`models(provider, model)`、`setModel(input)` |
| `dshMemo` | `MemoRemote`（`src/inject-once.ts`） | `read()`、`write(memo)` |

各功能的细节见 [usage-panel.md](usage-panel.md)、[auto-continue.md](auto-continue.md)、[terminal-session.md](terminal-session.md)、[agent-office.md](agent-office.md)。

## 宿主侧

- 服务类继承 `TypertRemoteService`，构造时 `super(ctx, NS.xxx)` 登记到命名空间；方法用 `@Remote`（一次调用）或 `@Remote({ mode: "stream" })`（流）标注。业务实现在 `apply` 里组装好传给类，类只做权限检查与转发（测试可以直接调实现，或在假上下文里截下服务实例，见 `tests/office-remote.test.ts`）。
- 权限：每个方法开头调 `ownerOnly(this.ctx)`（`src/remote/owner.ts`）。调用带着别的身份（如分享观看者）时以 `dshConfig/owner-only` 拒绝，只给本机所有者——这些方法能读本机文件、起 shell、改会话。
- 取消：一次调用的方法先 `signal.throwIfAborted()`；流方法把 `signal` 一路传给推送工具，浏览器断开或取消时结束。
- 返回值：Remote 只收无损 JSON，值为 `undefined` 的可选字段要先去掉，用 `plain()`（`src/remote/json.ts`）。
- 错误：业务拒绝抛 `RemoteError("<命名空间>/<原因>", 文字, {})`，错误码在 `RemoteErrorDetailsMap` 里声明（如 `dshOffice/not-found`、`dshTerminal/not-terminal`、`dshUsage/unknown-provider`、`dshMemo/too-long`）。浏览器拿到 `{ ok: false, error }`，按 `error.code` 区分；其他异常由网关折成内部错误。
- 推送：`Changes<T>`（`src/remote/changes.ts`）。状态变了调 `bump()`；流方法里 `yield* changes.watch(signal, 最短间隔)`——先推当前值，之后有变化才推，连续多次变化合并成一次，可按最短间隔节流（用量 3 秒）。
- 双工流：下行用 `PushQueue<T>`（`src/remote/queue.ts`）——生产方 `push`、流方法 `drain(signal)` 读出、`end()` 后读完即止；上行在流方法里经 `this.ctx.invocation.uplink<T>()` 读（终端 `attach`）。
- 构建：`@Remote` 是 TC39 标准装饰器，tsdown 与 vitest 都不降级它，由 `scripts/tc39-decorators.ts` 对含 `@Remote` 的文件先用 TypeScript 转成 `__esDecorate`（与官方包的产物一致）；`tsdown.config.ts` 与 `vitest.config.ts` 共用这个插件。宿主产物不压缩（`minify: false`）：网关的 SRC 回退从运行中的函数读参数名当线上字段名，压缩后参数名变了就对不上。

## 浏览器侧

- `src/remote/contribution.ts`：手写的 Remote 描述（纯数据，宿主与浏览器都能引用）。浏览器的 Remote 拒绝挂载没有严格 codec 的描述，而本插件不跑 Typert 代码生成器，所以每个方法手写一条：参数名、是否为流（`stream`）、上行 codec（`uplink`），取消参数固定为 `signal`。这里的 codec 只为通过挂载检查，不在浏览器里解析（参数都是普通 JSON）。
- `src/client/remote.ts`：
  - `mountRemote(ctx)`：`client/index.ts` 的 `apply` 最后调用。先 `ctx.remote.$mount(contribution)` 挂载描述，再按命名空间各注入一次 `remote.<命名空间>`——宿主对应插件在线时才可用，关掉某个宿主插件只影响它自己。挂载失败（宿主版本太旧）只打警告，不影响其余界面。
  - `remoteApi(ns)`：某命名空间当前可用的 Remote，宿主插件不在线时为 `undefined`。
  - `subscribe(ns, name, open, onValue)`：订阅「每次变化推一份完整值」的流。用 `$stream` 打开，连接断了由网关重连；宿主插件重载、流被终止时隔 3 秒重新订阅（宿主插件不在线就等它上线）。用量面板、自动继续提示条、终端会话列表都用它。
  - `TypertRemoteNamespaceMap` 的声明合并：浏览器侧各方法的类型（办公室的在 `src/office/remote-types.ts` 的 `OfficeRemoteApi`）。
- 终端窗格的双工流不走 `subscribe`，由 `src/client/terminal/transport.ts` 自己管：断了 1 秒后重接，每次接上宿主先发整屏快照。
- 办公室没有推送流：读取方法（`snapshot`、`solo`、`leads`、`teams`）仍由浏览器按原频率轮询，前三个带 `known`（上次拿到的 etag），没变化只回 `{ notModified: true, etag }`。

## 怎么加一个方法

1. **宿主**：在对应服务类里加方法，标 `@Remote`（流用 `@Remote({ mode: "stream" })`），开头 `ownerOnly(this.ctx)`，一次调用的再 `signal.throwIfAborted()`；结果过一遍 `plain()`。参数有几条规矩（SRC 回退只从运行中的函数读参数名，不读 TypeScript 类型）：
   - 参数名就是线上字段名，必须与 `contribution.ts` 登记的完全一致：网关要求传来的字段集合与描述一致，多一个少一个都拒。
   - 最后一个参数叫 `signal`（描述里 `cancellation: { parameter: "signal" }`），不写进登记的参数表。
   - 只用简单标识符参数：不用解构、默认值、剩余参数；可有可无的值用 `null` 表示（如 `known: string | null`），SRC 不推断可选参数。
   - 不要起 `agent`、`session` 这类与网关已登记的查找项同名的参数（会被当成要在宿主解析的对象）；会话 id 用 `sessionId`。
   - 参数值来自浏览器，宿主自己校验，不合法抛 `RemoteError`；新错误码在 `RemoteErrorDetailsMap` 里声明。
2. **描述**：`src/remote/contribution.ts` 加一行 `method(NS.xxx, "方法名", ["参数1", …])`；流加 `{ stream: true }`，双工流再加 `uplink`。新命名空间要加进 `NS`，宿主文件里 `declare module "@deepseek-ai/cordis"` 给 `Context` 补 `[NS.xxx]: 服务类`。
3. **浏览器类型**：在 `src/client/remote.ts` 的 `TypertRemoteNamespaceMap` 补签名——一次调用返回 `Promise<RemoteResult<T>>`，流返回 `RemoteStreamHandle<下行, 上行>`，末尾 `signal?: AbortSignal`。
4. **调用**：`remoteApi(NS.xxx)?.xxx.方法(…)`，看 `result.ok`；推送流用 `subscribe`。
5. **验证**：`pnpm run check`、`pnpm test`；构建后重载宿主插件、刷新页面。
