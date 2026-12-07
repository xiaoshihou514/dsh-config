# 词元用量面板

> **2026-10-17 适配 dsh 0.2.0-rc.2**：记账来源由 `assistant/chunk`（usage 块）+ `assistant/message` 双路改为**仅 `assistant/message`**（0.2.0 usage 直接挂在事件数据上，chunk 事件已移除）；会话事件读取改用 `session.snapshotEvents()`。入口槽位（`sidebar.footer.action`）与界面不变。

dsh-config 在 DSH Web **侧边栏设置上方的「用量」入口**（`sidebar.footer.action`）中提供词元用量统计，点击打开自绘弹窗。历程：2026-08-17 先挂在「设置 → 插件」卡片，随后改为独立设置分区（`settings.section`），再按用户要求删除分区入口、只保留侧边栏按钮（设置导航图标是壳层硬编码的，外部插件换不了）。

## 数据

- 用量记录保存在 `$DSH_HOME/dsh-config/usage.json`（**v2 结构**：`days` 为按「自然日 ×（项目 × 模型）」提前聚合的桶（费用含峰谷拆分），`today` 仅保留当前自然日逐条明细，跨天自动折叠；v1 全量 `records` 首次加载时自动迁移为 v2）。
- `deepseek-official` 的 `deepseek-flash`（含旧名 `deepseek-v4-flash`）/ `deepseek-v4-pro` 按官方峰谷单价计费，见下文「DeepSeek 峰谷计费」。
- **美元牌价估算档（2026-11-13 起）**：`opencodex`、`openai-codex`、`github-copilot` 下的模型按各家 API 官方牌价**估算**费用——美元价 × 固定汇率折人民币（默认 7.2，插件配置 `usdToCny` 可改），单一价（峰谷规则不适用），费用字段为估算参考值。表在 `usage-api.ts` 的 `USD_PRICE`（2026-12-05 逐项对照官方定价页补齐、核对）。口径：
  - 单位美元/百万词元：输入 / 缓存读 / 缓存写 / 输出；缓存写取短时效档（Anthropic 5 分钟 / OpenAI 30 分钟），官方不列缓存写价的（xAI、Gemini、Kimi、Meta、MAI、Mistral）按输入价计。
  - 键取模型名末段；Copilot 的点号写法（`claude-sonnet-5.5`、`claude-haiku-4.5`）先规整成横线再查。`claude-sonnet-5` 与 `claude-sonnet-5-5` 缓存读价不同（0.20 与 0.10），不要合并。
  - `--fast` 变体（Anthropic fast mode、OpenAI Fast（原 priority processing）、xAI 优先处理）按标准价 ×2 现算，不单列。
  - **长上下文**：单次请求的提示（输入 + 缓存读 + 缓存写）超过阈值时整次按长上下文价——OpenAI 输入与缓存读写 ×2、输出 ×1.5（阈值按模型：gpt-6.2-sol、gpt-6.1-sol、gpt-6.1-terra 为 500K，其余 272K，取自 opencodex 目录的 `pricing.overrides.min_prompt_tokens`）；Grok 超过 200K 全部 ×2；claude-haiku-5-5 超过 100K 为 0.5 / 0.05 / 0.625 / 2.5。
  - **限时价**按记录时间切换（`USD_PROMO`）：gemini-4-carbon / argon 2026-12-01 前 2 / 10、之后 4 / 20；gemini-3.8-flash 2026 年底前 0.75 / 3.75、之后 1.5 / 7.5；mai-code-2 / mai-code-2-flash 促销价到 2027-05-17，之后翻倍。
  - 收录：Claude（fable-5、fable-5-1、fable-5-2、opus-5、opus-5-5、sonnet-5、sonnet-5-5、haiku-5-5、haiku-4-5）、GPT（6.2-sol / astra、6.1-sol / terra、6-sol / astra / luna、5.6-sol / terra / luna、5.3-codex-spark）、Grok 4.6 / 4.7、Gemini 4（carbon、argon、neon、hydrogen）与 3.8-flash、Kimi K3 与 K2.7 Code、muse-spark-1.3、MAI Code（2、2-flash、1.1-flash）、mistral-large-3（已弃用，官方价目表已删，只有第三方价，仅供估算）。
  - **补算历史**：牌价补上后，加载 `usage.json` 时把美元档里费用为 0 的用量补算（`repriceUnpriced`，幂等）：今天的逐条明细按记录精确补；之前的日子只有聚合，算不出单次提示长度，只补没有长上下文档的模型（如 Claude Fable、Opus），GPT、Grok、Haiku 5.5 的历史零费用不补。
  - 无牌价记 0：`daisy/deepseek-v4-flash`（只有人民币价）、`opencodex/nvidia/…`、`cloudflare-workers-ai/…` 等未收录模型。
- 智谱 GLM 按国内站 API 牌价估算费用（元/百万词元，缓存命中/未命中输入/输出）：`glm-5.3-flash` 0.23/0.8/2.8、`glm-5.3-flashx` 0.57/2/7、`glm-5.4`、`glm-5.3` 与 `glm-5.2` 2/8/28、`glm-5.1` 1.3/6/24、`glm-5-turbo` 1.2/5/22、`glm-5` 1/4/18。分档模型按低档计；未收录的 GLM 模型记 0。两条线路共用这一张表（`zaiBareModel` 剥掉供应商前缀后查表）：
  - 旧线路 `zai-coding-cn/glm-*`：2026-10-17 起计价，此前记 0、历史不回填；历史记录保留不迁移。
  - 新线路 `opencodex/zai/glm-*`（2026-11-24 起，智谱迁到 opencodex 代理下）：人民币价，**不乘美元汇率**；峰谷同样生效。
  - **峰谷口径**（两条线路一致）：工作日 14:00–18:00（北京时间）为高峰、按全额；其余时段与周末按 5 折（Coding Plan 非高峰积分 5 折抵扣）。峰/闲拆分记入 `peakCost` / `offCost`。
  - `glm-5.4` 的按量 API 价已公布（2026-12-05 核对），与 glm-5.3 相同（2 / 8 / 28）；此前按积分系数折算的估算价作废。
  - `glm-5.3-flash` 官方 11 月 24 日至 12 月 24 日有限时系数减半活动，按要求未纳入，仍按上表全价。
- 其余订阅档（`opencode-free` 及同类免费/token-plan）费用记 0，只统计词元量；筛选标签为 `provider/model`（opencodex 为三段复合名，如 `opencodex/anthropic/claude-opus-5-5`）。
- `opencodex` 2026-11-13 起纳入记账（此前该供应商所有事件被白名单丢弃，属漏记缺陷）；历史漏记部分已用一次性回填脚本补齐（脚本已删除，需要时从提交 f15b21e 取回 `scripts/backfill-usage.mjs`；必须在 dsh 停机时运行，宿主运行中会用内存状态覆盖外部修改）。
- 缓存写入按缓存未命中输入计费。
- 记录以 `sessionId:turn:step` 去重；0.2.0 起 usage 直接挂在 `assistant/message` 事件数据上，逐条各记一条。
- 前端不轮询：面板打开时经 Remote 流 `dshUsage.watch` 订阅（见 [remote.md](remote.md)），宿主先推一份当前用量（不含导入进度 `imports`），之后有新记录才推，最快 3 秒一次；面板关上即退订。

## 命令行代理的用量（Claude Code、Antigravity）

`src/usage-cli.ts` 从两家命令行代理自己的记录里读用量。**打开用量面板时才读**：`dshUsage.watch` 订阅期间，打开时增量读一轮，之后每分钟一轮（同一时间只跑一轮，10 秒内不重复读）；读到新用量就随推送到面板。面板没打开时不读。插件配置 `importClaudeCode`、`importAgy`（默认都开）可分别关掉。第一次会读完全部历史：

| 来源 | 记录在哪 | 怎么读 | 面板里的模型键 |
|---|---|---|---|
| Claude Code | `~/.claude/projects/**/*.jsonl`（含子代理 `subagents/`） | `type: assistant` 行的 `message.usage`；同一条消息按内容块拆成多行，按 `requestId + message.id` 去重；缓存写分 5 分钟 / 1 小时两档 | `claude-code/<模型>` |
| Antigravity（agy） | `~/.gemini/antigravity-cli/conversations/<会话>.db` | `steps` 表 `step_type = 15` 的 protobuf 元数据：时间 7.1、用量 9（2 未缓存输入 / 5 缓存读 / 3 输出）、生成序号 20.3；模型取 `gen_metadata` 字段 1.19，工作目录取 `trajectory_metadata_blob` 字段 1.1 | `agy/<模型>`（去掉 `-tiered-xhigh`、`-high`、`-a` 这类后缀） |

- **进度**存在 `usage.json` 的 `imports` 里（Claude 按文件记已读字节数与最后一条消息 id，agy 按会话记已读的最大步号与修改时间），与用量一起原子落盘；读接口不返回它。
- **跨文件重复**：一轮里读到的 id 全局去重；全部历史读过一遍之后，新出现的文件里早于其创建时间的消息（分叉、续写复制来的历史）跳过。首次导入时同一轮内也有 9 条跨文件重复被先前版本记了两次（约 ¥6），已知、未回滚。
- **费用**：两家都按 API 牌价估算（同上文美元档）；Claude Code 默认用 1 小时档缓存，这部分按输入价 2 倍计。
- **项目**：工作目录最后一段，与 DSH 会话同名的项目会合在一起。
- 不单设来源筛选：命令行用量与 DSH 用量混在一起统计，按模型（`claude-code/…`、`agy/…`）或项目筛选即可区分。
- **限额圆环**（`src/usage-cli-quota.ts`，面板下方 Copilot 之后，`dshUsage.providerStatus("claude-code" | "agy")`，60 秒缓存）：
  - Claude Code：用它自己的登录令牌（`~/.claude/.credentials.json`）只读查 `api.anthropic.com/api/oauth/usage`，双环为 5 小时 / 本周，Opus、Sonnet 等按模型的周限额进悬停说明。令牌过期时**不替它刷新**（刷新会轮换令牌，可能把正在运行的 Claude Code 登出），改用 `~/.claude.json` 里 Claude Code 上次查到的缓存（`cachedUsageUtilization`），说明里写数据时间；缓存里已过重置时刻的窗口按 0 画。
  - Antigravity：执行 `agy usage --json`，额度分 Gemini 组与 Claude 与 GPT 组，各有本周 / 5 小时；圆环画 Gemini 组，另一组写进说明，停用的窗口（如周额度用完后 5 小时额度停用）不画。

## DeepSeek 峰谷计费

DeepSeek 官方 2026-08-17 起改用峰谷计价，闲时价格为高峰的一半（元 / 百万词元）。北京时间 2026-09-10 12:00 起 V4.1 Flash 上线（`deepseek-flash`，旧名 `deepseek-v4-flash` 路由到它）并降价，高峰也改为只算**工作日**（周一至周五 9:00-12:00、14:00-18:00；周末与法定节假日全天闲时——这里不认节假日，节假日按工作日计）：

| 模型 | 生效 | 缓存命中 高峰 / 闲时 | 未命中输入 高峰 / 闲时 | 输出 高峰 / 闲时 |
| --- | --- | --- | --- | --- |
| deepseek-flash / deepseek-v4-flash | 2026-09-10 12:00 起 | 0.04 / 0.02 | 2.0 / 1.0 | 8.0 / 4.0 |
| deepseek-v4-flash | 此前（每天都有高峰） | 0.10 / 0.05 | 3.0 / 1.5 | 9.0 / 4.5 |
| deepseek-v4-pro | 不变 | 0.30 / 0.15 | 9.0 / 4.5 | 27.0 / 13.5 |

来源：api-docs.deepseek.com/zh-cn/quick_start/pricing 与 2026-09-10 的 V4.1 Flash 发布公告。宿主 `isPeak()` 用 UTC+8（北京时区无夏令时）判定，每条记录按自身发生时间取对应单价；「实际费用」卡片同时展示高峰 / 闲时费用拆分。

## 实现

- 宿主半侧：`src/usage-api.ts`（记账 + Remote 服务 `dshUsage`，即 `UsageRemote`，只给本机所有者）：
  - `watch()`：推送流，用量有变化才推（`Changes`，最短间隔 3 秒）；订阅期间导入命令行用量（见上）。
  - `providerStatus(kind)`：一家供应商的余额 / 限额，`kind` 为 `deepseek`、`zai`、`copilot`、`opencodex`、`claude-code`、`agy`，宿主持凭据代取、60 秒缓存；未知的 `kind` 报 `dshUsage/unknown-provider`。面板打开时读一遍，之后每分钟重读。
  - 插件配置（`Config`）：`usdToCny`（美元折人民币汇率，默认 7.2）、`importClaudeCode`、`importAgy`（是否导入两家命令行用量，默认开）。
- 浏览器半侧：`src/client/index.ts`（侧边栏入口注册）与 `src/client/UsageSection.tsx`（面板界面，经 `client/remote.ts` 的 `subscribe` 订阅用量）。
- 入口：注册 `sidebar.footer.action`（id `usage`、order 0），在**设置入口上方**渲染自带图标的「用量」按钮（宽栏图标+文字、窄栏圆形图标，样式逐项对齐设置触发器 `.trigger`），点击打开自绘弹窗（`src/client/UsageTrigger.tsx`，外壳逐项对齐设置弹窗 SettingsRoot：`bg-layer-2`、无边框、lv3 阴影、54px 顶栏、官方关闭按钮）。图标由插件自己控制，不依赖壳层按 id 硬编码的图标映射。
- 图标：`src/client/icons.tsx` 从 `@deepseek-ai/dsh-client-ui-primitives`（`src/icons`，ic*ds*\* 字形）**内联**了 5 个 SVG。不直接 import 该包：其已发布 lib 没有 icons-only 子入口，根入口会连带 markdown/katex 图（含 `katex.min.css` 实引），tsdown 无法打包（需 `@tsdown/css`），且 `treeshake: { moduleSideEffects: false }` 挡不住 css-guard 的加载。

## 界面（2026-08-17 重做，参考 Codex 用量页）

- 顶部 5 个指标卡：累计词元数 / 单日峰值词元 / 累计费用 / 当前连续天数 / 最长连续天数（连续天数按本地日聚合，截至最近有记录的一天）。
- 「词元活动」卡片内 GitHub 式热力图，按词元量分 5 级着色（0 级为 `--dsw-alias-bg-layer-2`，1-4 级把 `--dsw-alias-state-success-primary` 混入，随主题自适应）：
  - 每日：一年 52 周 × 7 天，列向铺满整行（flex 拉伸，格约 11px 见方），左侧一~日全星期标签，下方月份标签（某月的 1 号落在哪一周就在哪一列标注，百分比定位）。
  - 每周：16 周分 4 列 × 4 行、每列纵向堆叠 4 周，列向铺满宽度（宽条），下方每列标注月份。
  - 每月：12 个月 6×2，26px 色块，块下标注月份。
  - 未来日期与无记录色块不可点击（半透明）。
- 点击色块：下方四张汇总大字卡（费用 / 词元总数 / 输入输出 / 缓存命中）同步切换为该日 / 周 / 月的数据，上方显示「X 合计 + 取消选择」；选中块带蓝色描边。切换视图/筛选清除选中。
- **筛选组合**：项目 + 模型两个下拉可同时生效（AND 组合），作用于指标卡、三种视图的热力图、区间汇总与点击明细——全部由同一 `filtered` 派生，天然组合。
- 底部保留区间汇总卡（费用 / 词元总数 / 输入输出 / 缓存命中）与峰谷计费说明。

## 供应商限额圆环（`QuotaRing`，2026-11-20 复核定稿）

- 一行并排：DeepSeek 余额卡（文字，保持原样）→ opencodex（Claude / ChatGPT / 智谱 / Cursor）→ Copilot。除 DeepSeek 外，每张卡都是「上圆环、下厂商名」，没有标题头；圆环统一 `RING_SIZE = 72`。
- 智谱已迁到 opencodex 下（2026-11-24），独立的智谱卡已去掉，配额取 opencodex 配额输出里的 `zai` 项（`fiveHourPercent` / `fiveHourResetAt` / `weeklyPercent` / `weeklyResetAt`）；组装逻辑是导出的纯函数 `zaiRingWindows`（组件与测试共用）。宿主侧 `providerStatus("zai")` 的直连查询保留，给还没迁移的旧线路用，但面板不再单独展示它。
- opencodex 卡的四个位置固定都渲染：配额里缺某一家（未登录 / 未配置）时，那一家落「未配置」灰环并把原因写进浮窗，而不是整个消失；opencodex 命令不可用时四环都落「不可用」。
- 形态：有 5 小时窗口时上半环画 5 小时、下半环画周/月；只有一个窗口时画整环。中心数字恒为下半环（周/月）的已用百分比。智谱缺 5 小时窗口时补 0% 占位（`missing`），始终保持双环。
- 间隙：上下弧端点取 ±12°，**底轨也分上下两段画**（整圈底轨会把间隙填平），扣掉圆头线帽后 72px 下约有 5px 净间隙。
- 配色全部用 `--dsw-*` 主题变量：弧色按剩余量走 success / warn / error，底轨为 `interactive-bg-hover`。智谱峰谷**只用中心数字颜色**表示（高峰 `state-warn-primary` 橙、闲时 `state-success-primary` 绿，不用任何符号），说明写进浮窗末行。
- 占位：读取中 / 失败 / 未配置 / 不限量 / 宿主旧版都画灰环，中心放短词（读取中、不可用、未配置、不限量、—），具体原因进浮窗。
- 悬停浮窗：
  - 命中判定挂在圆环外层方块上，按极坐标算（`ringHit`：距圆心 26~55 个 viewBox 单位算环带，dy<0 选上半环），环心数字区和环外不出浮窗。中心数字层必须 `pointer-events: none`，否则它 `inset: 0` 盖满整个 svg，事件到不了判定逻辑（fadf08c 之前的实际故障）。
  - 浮窗内容逐行：「厂商 · 指标名」（加粗）/ 已用（有总量时为「已用 x / y（p%）」）/ 重置时间 / 附加说明（Cursor 附加窗口、Claude 按模型的周限额、智谱峰谷、Copilot 套餐）。
  - 重置时间（`resetLine` / `resetClock`）：「2天18时35分后重置（12月4日 周五 14:42）」——倒计时加本地具体时刻（今天 / 明天 / 「M月D日 周X」，跨年带年份）；已过点但数据还没刷新时写「已于 … 重置，等待刷新」；拿不到时「重置时间未知」。附加窗口与主窗口重置时刻不同（相差 ≥1 分钟）时在该行末尾另注「，… 重置」。
  - 重置时刻来源（2026-12-01 补全，宿主 `normalizeOpencodexQuota`，统一成 epoch 毫秒，小于 1e12 的按秒换算）：各窗口先取 `quota.*ResetAt`；ChatGPT 的聚合报告顶层不带重置时刻，依次退到 `aggregation.<窗口>.nextRecoveryAt`、`aggregation.currentAccount.quota.*ResetAt`（后者单位是秒）。Claude 的 `displayWindows`（按模型的周限额，如 Fable）与 Cursor 的 `customWindows` 一样进 `extras`。Copilot 的 `quota_reset_date` 按 UTC 零点换算（`resetEpoch`，GitHub 每月 1 日 00:00 UTC 重置）。DeepSeek 余额没有重置概念。
  - 浮窗经 `createPortal` 挂到 `document.body`，`zIndex: 1100` 高于用量弹窗（1000），`width: max-content` 定宽后测量，贴近视口右/下缘时翻到光标另一侧；容器滚动时自动收起。
- 复核方法：浏览器里用**真实光标坐标**（如 playwright `page.mouse.move`）验证，不要对 svg/path 直接派发事件——直接派发会绕过遮挡层，得出假阳性。

## 构建与验证底线

```sh
pnpm install
pnpm run build   # 生成 lib/（Host ESM + 浏览器 client.js）
pnpm run check   # tsc --noEmit
```

交互与视觉类改动（源自限额圆环三轮返工的复盘，即日起新默认）：

1. 交互验证走真实输入路径：坐标驱动真实光标（page.mouse.move / 等价手段）让浏览器做命中测试，禁止对目标元素直接派发事件；用 elementFromPoint 确认事件实际落点。
2. 脚本化/程序化编辑必须断言每处替换确实发生，静默失败等于没改。
3. 提交信息逐条对照 git show 的 diff 核实后撰写。
4. 测试测组件真实导出的函数/逻辑（如 `ringHit`），不在测试里另写一遍算法。
5. 提验附「真实光标验证截图 + 正反断言测试」（该出的出、不该出的不出）。

web profile 通过 `link:` 安装本 checkout。client bundle 的真实机制（dsh-client-modules + dsh-client-hmr）：bundle 内容在宿主内存中持有**一份缓冲**（首次 GET 时读盘），靠 client-hmr 每 500ms 对文件 mtime/ctime/size 轮询，变化时经 `clientModules.rebuilt()` 重读重组，combo URL 带 rev 参数自动失效浏览器缓存——正常情况下重建后刷新页面即可生效，无需重启服务；但 assets 目录才是真正按请求读盘，且若 HMR 轮询因异常停摆（`pollWatches` 的 publish 在 try 之外），后续构建需要重启 dsh 才能生效。
