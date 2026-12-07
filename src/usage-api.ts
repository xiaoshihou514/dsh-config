/**
 * 词元用量记账与同源读 API。
 *
 * v2 数据结构：历史数据按「自然日 ×（项目 × 模型）」**提前聚合**持久化
 * （费用含峰谷拆分），只有**今天**保留逐条明细；跨天后旧明细自然折叠进
 * 聚合。读 API 只返回聚合 + 今日明细，响应体比 v1 全量 records 小一两个
 * 数量级；写盘走防抖批量合并，不再每条全量重写。
 *
 * 支持 provider：deepseek-official（官方峰谷计费）；zai-coding-cn（GLM
 * Coding Plan 包月套餐，按智谱国内站 API 牌价估算费用（非高峰 5 折积分）；
 * opencodex / openai-codex / github-copilot（按各家 API 美元牌价估算，固定
 * 汇率 7.2 折人民币，无峰谷；有长上下文档、限时价、--fast 加价，未收录模型记 0，
 * 牌价补上后历史上记 0 的用量在加载时补算）；其余订阅档
 * （OpenCode Free 等）费用恒为 0，只统计词元量。
 */

import { randomUUID } from "node:crypto";
import z from "@deepseek-ai/schemastery";
import { spawn } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { Session, SessionEvent } from "@deepseek-ai/dsh-session";
import type { WebRoute } from "@deepseek-ai/dsh-host-webserver";
import { copilotAuthFile } from "./copilot-auth.ts";
import { fetchAgyQuota, fetchClaudeCodeQuota } from "./usage-cli-quota.ts";
import { cliProject, emptyImportState, normalizeImportState, scanAgy, scanClaudeCode, type CliUsage, type ImportState } from "./usage-cli.ts";

export const name = "dsh-config-usage-api";
export const inject = ["sessions", "webServer"];

const ROUTE = "/dsh-config/usage";
const PROVIDER_ROUTE = "/dsh-config/provider-status";
const HEADER = "x-dsh-config";
const HEADER_VALUE = "usage-calendar";

const OFFICIAL_PROVIDER = "deepseek-official";
/** 订阅档：不按 token 计费，只记账词元量（费用恒 0）。 */
const SUBSCRIPTION_PROVIDERS = new Set([
  "opencode-free",
  "kimi-coding",
  "qwen-token-plan",
  "qwen-token-plan-cn",
  "qwen-token-plan-individual",
  "xiaomi-token-plan-cn",
  "xiaomi-token-plan-ams",
  "xiaomi-token-plan-sgp",
  "opencode-go",
]);

/**
 * 计价订阅档：按供应商 API 牌价**估算**费用（供「如果按量付费要花多少」
 * 参考）。人民币牌价：智谱 GLM Coding Plan（国内站）；美元牌价（按固定
 * 汇率折算）：opencodex / openai-codex / github-copilot 下的模型（见 USD_PRICE），
 * 牌价表中没有的模型仍记 0。
 */
const PRICED_PROVIDERS = new Set(["zai-coding-cn"]);

/** 美元牌价估算档：未命中下表的模型费用记 0（无牌价）。 */
const USD_PRICED_PROVIDERS = new Set([
  "opencodex",
  "openai-codex",
  "github-copilot",
  // 命令行代理自己的用量（usage-cli.ts 从各自的记录里读）：同样按 API 牌价估算
  "claude-code",
  "agy",
]);

/** 美元兑人民币固定折算汇率（估算口径，不随行市浮动）。 */
let USD_CNY = 7.2;

/** 一档美元牌价（美元 / 百万 tokens）：输入 / 缓存读 / 缓存写 / 输出。 */
interface UsdRate {
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly output: number;
}

/** 一个模型的美元牌价；`long`：单次请求的提示（输入 + 缓存读 + 缓存写）超过 `above` 词元时整次按长上下文价。 */
interface UsdPrice extends UsdRate {
  readonly long?: UsdRate & { readonly above: number };
}

const rate = (input: number, cacheRead: number, cacheWrite: number, output: number): UsdRate => ({ input, cacheRead, cacheWrite, output });
const scale = (r: UsdRate, inputTimes: number, outputTimes = inputTimes): UsdRate =>
  rate(r.input * inputTimes, r.cacheRead * inputTimes, r.cacheWrite * inputTimes, r.output * outputTimes);

/** OpenAI 长上下文：输入、缓存读写 ×2，输出 ×1.5（阈值按模型，opencodex 目录 `pricing.overrides.min_prompt_tokens`）。 */
const openai = (r: UsdRate, above: number): UsdPrice => ({ ...r, long: { ...scale(r, 2, 1.5), above } });
/** xAI Grok 长上下文（提示 ≥ 200K）：全部 ×2。 */
const grok = (r: UsdRate): UsdPrice => ({ ...r, long: { ...scale(r, 2), above: 200_000 } });

/**
 * 美元牌价（美元 / 百万 tokens）。键取模型名末段（`opencodex/cursor/grok-4.7` → `grok-4.7`），
 * Copilot 的点号写法（`claude-sonnet-5.5`）先规整成横线（`claude-sonnet-5-5`）。
 * 缓存写取短时效档（Anthropic 5 分钟 / OpenAI 30 分钟）；官方不列缓存写价的（xAI、Gemini、Kimi、
 * Meta、MAI、Mistral、codex-spark）按输入价计。`--fast`（快速 / 优先处理）变体按标准价 ×2 现算
 * （Anthropic fast mode、OpenAI Fast、xAI 优先处理都是 2 倍），不单列。
 *
 * 来源（2026-12-05 逐项核对）：platform.claude.com/docs/en/about-claude/pricing、
 * developers.openai.com/api/docs/pricing、docs.grok.com/developers/pricing、aistudio.google.com/docs/pricing、
 * platform.kimi.ai/docs/pricing/chat、dev.meta.ai/docs/pricing-rate-limits、GitHub Copilot 模型计价文档（MAI）。
 * mistral-large-3 已于 2026-10-31 弃用，官方价目表已删，价格只有第三方（models.dev）数据，仅供估算。
 * 注意 `claude-sonnet-5` 与 `claude-sonnet-5-5` 缓存读价不同（0.20 与 0.10），键按末段精确匹配，不要合并。
 */
const USD_PRICE: Readonly<Record<string, UsdPrice>> = {
  "claude-fable-5": rate(10, 1, 12.5, 50),
  "claude-fable-5-1": rate(10, 0.25, 12.5, 50),
  "claude-fable-5-2": rate(8, 0.2, 10, 40),
  "claude-opus-5": rate(5, 0.5, 6.25, 25),
  "claude-opus-5-5": rate(4, 0.2, 5, 20),
  "claude-sonnet-5": rate(2, 0.2, 2.5, 10),
  "claude-sonnet-5-5": rate(2, 0.1, 2.5, 10),
  "claude-haiku-5-5": { ...rate(0.1, 0.01, 0.125, 0.5), long: { ...rate(0.5, 0.05, 0.625, 2.5), above: 100_000 } },
  "claude-haiku-4-5": rate(1, 0.1, 1.25, 5),
  "gpt-6.2-astra": openai(rate(8, 0.4, 10, 40), 272_000),
  "gpt-6.2-sol": openai(rate(2, 0.1, 2.5, 10), 500_000),
  "gpt-6.1-sol": openai(rate(2, 0.1, 2.5, 10), 500_000),
  "gpt-6.1-terra": openai(rate(1, 0.05, 1.25, 5), 500_000),
  "gpt-6-astra": openai(rate(10, 1, 12.5, 50), 272_000),
  "gpt-6-sol": openai(rate(2, 0.2, 2.5, 10), 272_000),
  "gpt-6-luna": openai(rate(0.1, 0.01, 0.125, 0.5), 272_000),
  "gpt-5.6-sol": openai(rate(5, 0.5, 6.25, 30), 272_000),
  "gpt-5.6-terra": openai(rate(2, 0.2, 2.5, 12), 272_000),
  "gpt-5.6-luna": openai(rate(0.2, 0.02, 0.25, 1.2), 272_000),
  "gpt-5.3-codex-spark": rate(1.75, 0.175, 1.75, 14),
  "grok-4.7": grok(rate(2, 0.5, 2, 6)),
  "grok-4.6": grok(rate(2, 0.5, 2, 6)),
  // Gemini 4 用元素名作正式产品名；Argon 已弃用（12-15 起转 Carbon 并按 Carbon 价），优惠价见 USD_PROMO
  "gemini-4-carbon": rate(4, 0.2, 4, 20),
  "gemini-4-argon": rate(4, 0.2, 4, 20),
  "gemini-4-neon": rate(3, 0.15, 3, 15),
  "gemini-4-hydrogen": rate(1.5, 0.075, 1.5, 7.5),
  "gemini-3.8-flash": rate(1.5, 0.15, 1.5, 7.5),
  "kimi-k3": rate(3, 0.3, 3, 15),
  "kimi-k2.7-code": rate(0.95, 0.19, 0.95, 4),
  "muse-spark-1.3": rate(1.25, 0.15, 1.25, 4.25),
  "mai-code-2": rate(1, 0.05, 1, 5),
  "mai-code-2-flash": rate(0.1, 0.01, 0.1, 0.5),
  "mai-code-1.1-flash": rate(0.2, 0.02, 0.2, 1.2),
  "mistral-large-3": rate(0.5, 0.05, 0.5, 1.5),
};

/** 限时价（官方公布了起止时间）：`until` 之前（不含）按 `price` 计，之后回到 USD_PRICE。 */
const USD_PROMO: Readonly<Record<string, readonly { readonly until: number; readonly price: UsdPrice }[]>> = {
  // Carbon / Argon 11-30 前优惠 2/10（缓存读按 0.05 倍输入）
  "gemini-4-carbon": [{ until: Date.UTC(2026, 11, 1, 8), price: rate(2, 0.1, 2, 10) }],
  "gemini-4-argon": [{ until: Date.UTC(2026, 11, 1, 8), price: rate(2, 0.1, 2, 10) }],
  // 3.8 Flash 优惠价到 2026-12-31
  "gemini-3.8-flash": [{ until: Date.UTC(2027, 0, 1, 8), price: rate(0.75, 0.075, 0.75, 3.75) }],
  // MAI Code 2 系列促销价到 2027-05-17，之后翻倍
  "mai-code-2": [{ until: Date.UTC(2027, 4, 18), price: rate(0.5, 0.025, 0.5, 2.5) }],
  "mai-code-2-flash": [{ until: Date.UTC(2027, 4, 18), price: rate(0.05, 0.005, 0.05, 0.25) }],
};

/** 模型键的末段：`opencodex/anthropic/claude-opus-5-5` → `claude-opus-5-5`；Copilot 的 `claude-sonnet-5.5` → `claude-sonnet-5-5`。 */
function usdKey(model: string): string {
  const slash = model.lastIndexOf("/");
  const leaf = (slash === -1 ? model : model.slice(slash + 1)).toLowerCase();
  return leaf.replace(/^(claude-[a-z]+-\d+)\.(\d+)/, "$1-$2");
}

/** 某时刻的美元牌价；`--fast` 变体按标准价 ×2（含长上下文档）；未收录返回 undefined（测试出口）。 */
export function usdPriceOf(model: string, at = Date.now()): UsdPrice | undefined {
  const key = usdKey(model);
  const fast = key.endsWith("--fast");
  const base = fast ? key.slice(0, -"--fast".length) : key;
  const price = USD_PROMO[base]?.find((promo) => at < promo.until)?.price ?? USD_PRICE[base];
  if (price === undefined || !fast) return price;
  return { ...scale(price, 2), ...(price.long === undefined ? {} : { long: { ...scale(price.long, 2), above: price.long.above } }) };
}

/**
 * 智谱国内站（bigmodel.cn）API 牌价（元 / 百万 tokens）：缓存命中 / 未命中输入 / 输出。
 * 来源：docs.bigmodel.cn「API 定价」页与 Coding Plan 用量说明（非高峰积分
 *  5 折抵扣）。分档模型（按输入长度分两档，如 glm-5-turbo 输入 ≥32K 为 1.8 / 7 / 26）
 * 按低档计。缓存存储当前限时免费，不计。
 *
 * glm-5.4 的按量 API 价已公布（2026-12-05 核对），与 glm-5.3 相同；此前用积分系数折算的估算价作废。
 */
const ZAI_PRICE = {
  "glm-5.4": { hit: 2, miss: 8, output: 28 },
  "glm-5.3-flash": { hit: 0.23, miss: 0.8, output: 2.8 },
  "glm-5.3-flashx": { hit: 0.57, miss: 2, output: 7 },
  "glm-5.3": { hit: 2, miss: 8, output: 28 },
  "glm-5.2": { hit: 2, miss: 8, output: 28 },
  "glm-5.1": { hit: 1.3, miss: 6, output: 24 },
  "glm-5-turbo": { hit: 1.2, miss: 5, output: 22 },
  "glm-5": { hit: 1, miss: 4, output: 18 },
} as const;

/**
 * 智谱模型的裸名（查 ZAI_PRICE 用）：`zai-coding-cn/glm-5.3` → `glm-5.3`，
 * `opencodex/zai/glm-5.4` → `glm-5.4`；不是智谱模型返回 undefined。
 */
function zaiBareModel(model: string): string | undefined {
  const lower = model.toLowerCase();
  for (const prefix of ["opencodex/zai/", "zai-coding-cn/"]) {
    if (lower.startsWith(prefix)) return lower.slice(prefix.length);
  }
  return lower.startsWith("glm-") ? lower : undefined;
}

/** 智谱峰谷：周一至周五 14:00-18:00（UTC+8）高峰，其余（含周末）闲时。
 *  非高峰时段套餐积分按 50% 抵扣（docs.bigmodel.cn Coding Plan 用量说明）。 */
function isZaiPeak(time: number): boolean {
  const beijing = new Date(time + 8 * 3_600_000);
  const day = beijing.getUTCDay();
  if (day === 0 || day === 6) return false;
  const hour = beijing.getUTCHours();
  return hour >= 14 && hour < 18;
}

/**
 * DeepSeek 官方高峰单价（元 / 百万 tokens），闲时半价。来源：api-docs.deepseek.com/zh-cn/quick_start/pricing。
 * V4.1 Flash 发布时（北京时间 2026-09-10 12:00 生效）flash 档降价，同时高峰改为只算工作日。
 */
const PEAK_PRICE = {
  flashV4: { hit: 0.1, miss: 3, output: 9 },
  flash: { hit: 0.04, miss: 2, output: 8 },
  pro: { hit: 0.3, miss: 9, output: 27 },
} as const;
/** V4.1 Flash 新价与「只有工作日有高峰」的生效时刻。 */
const DEEPSEEK_V41_AT = Date.UTC(2026, 8, 10, 4);
/** 闲时为高峰半价。 */
const OFF_RATIO = 0.5;

/**
 * 高峰时段按北京时间（UTC+8，无夏令时）：9:00-12:00、14:00-18:00。V4.1 起只算周一至周五
 * （法定节假日官方也算闲时，这里不认节假日，按工作日高峰计）。
 */
function isPeak(time: number): boolean {
  const beijing = new Date(time + 8 * 3_600_000);
  if (time >= DEEPSEEK_V41_AT && (beijing.getUTCDay() === 0 || beijing.getUTCDay() === 6)) return false;
  const hour = beijing.getUTCHours();
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18);
}

/** 单条记录的费用拆分（元）；订阅档恒为 0（不按 token 计费）。 */
function costOf(
  provider: string,
  model: string,
  at: number,
  record: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    /** 缓存写里 1 小时档的部分（Anthropic 按输入价 2 倍；Claude Code 默认用这一档）。 */
    cacheWrite1hTokens?: number;
  },
): { cost: number; peakCost: number; offCost: number } {
  if (SUBSCRIPTION_PROVIDERS.has(provider))
    return { cost: 0, peakCost: 0, offCost: 0 };
  const cacheRead = record.cacheReadTokens ?? 0;
  const cacheWrite = record.cacheWriteTokens ?? 0;
  // 美元牌价估算档（opencodex / openai-codex / github-copilot 下的
  // claude、gpt、grok、kimi 系）：单一价、无峰谷；牌价表未收录记 0。
  if (USD_PRICED_PROVIDERS.has(provider) && zaiBareModel(model) === undefined) {
    const found = usdPriceOf(model, at);
    if (found === undefined) return { cost: 0, peakCost: 0, offCost: 0 };
    // 长上下文：这次请求的提示（输入 + 缓存读 + 缓存写）超过阈值时整次按长上下文价
    const prompt = record.inputTokens + cacheRead + cacheWrite;
    const price: UsdRate = found.long !== undefined && prompt > found.long.above ? found.long : found;
    // 1 小时档缓存写：按输入价 2 倍，替换掉按 5 分钟档算的那部分
    const write1h = Math.min(cacheWrite, record.cacheWrite1hTokens ?? 0);
    const cost =
      ((record.inputTokens + cacheWrite) * price.input +
        cacheRead * price.cacheRead +
        cacheWrite * (price.cacheWrite - price.input) +
        write1h * (2 * price.input - price.cacheWrite) +
        record.outputTokens * price.output) /
      1_000_000 *
      USD_CNY;
    return { cost, peakCost: 0, offCost: 0 };
  }
  // 智谱 GLM Coding Plan：旧供应商 zai-coding-cn，以及迁到 opencodex 下的
  // `opencodex/zai/<模型>`。按 API 人民币牌价估算，非高峰时段积分 5 折
  // 抵扣（费用随之减半），峰/闲拆分反映真实消耗差。
  if (
    PRICED_PROVIDERS.has(provider) ||
    (provider === "opencodex" && zaiBareModel(model) !== undefined)
  ) {
    const bare = zaiBareModel(model);
    const price =
      bare === undefined
        ? undefined
        : ZAI_PRICE[bare as keyof typeof ZAI_PRICE];
    if (bare === undefined || price === undefined)
      return { cost: 0, peakCost: 0, offCost: 0 };
    // 基础积分折算；非高峰时段积分按 50% 抵扣（费用随之减半）。
    const base =
      (cacheRead * price.hit +
        (record.inputTokens + cacheWrite) * price.miss +
        record.outputTokens * price.output) /
      1_000_000;
    return isZaiPeak(at)
      ? { cost: base, peakCost: base, offCost: 0 }
      : { cost: base * 0.5, peakCost: 0, offCost: base * 0.5 };
  }
  // 0.2.0 起官方 flash 模型更名为 deepseek-flash（原 deepseek-v4-flash，现路由到 V4.1 Flash），
  // 两者按同一 flash 档峰谷价计，V4.1 生效前按旧价。
  const flash = at >= DEEPSEEK_V41_AT ? PEAK_PRICE.flash : PEAK_PRICE.flashV4;
  const price =
    model === "deepseek-v4-pro"
      ? PEAK_PRICE.pro
      : model === "deepseek-v4-flash" || model === "deepseek-flash"
        ? flash
        : undefined;
  if (price === undefined) return { cost: 0, peakCost: 0, offCost: 0 };
  const peak =
    (cacheRead * price.hit +
      (record.inputTokens + cacheWrite) * price.miss +
      record.outputTokens * price.output) /
    1_000_000;
  const off = peak * OFF_RATIO;
  const tier = isPeak(at) ? "peak" : "off";
  const cost = tier === "peak" ? peak : off;
  return {
    cost,
    peakCost: tier === "peak" ? cost : 0,
    offCost: tier === "off" ? cost : 0,
  };
}

interface UsageRecord {
  id: string;
  at: number;
  project: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: number;
  peakCost: number;
  offCost: number;
}

/** 一天内一个（项目 × 模型）组合的聚合。 */
interface CellSummary {
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  peakCost: number;
  offCost: number;
}

/** 一天的聚合：总量 + 按项目 / 按模型 / 按「项目×模型」分桶（供筛选）。 */
interface DaySummary {
  total: CellSummary;
  byProject: Record<string, CellSummary>;
  byModel: Record<string, CellSummary>;
  cells: Record<string, CellSummary>;
}

interface UsageFile {
  version: 2;
  days: Record<string, DaySummary>;
  /** 仅当前自然日的逐条明细；跨天后折叠进 days。 */
  today: UsageRecord[];
  /** 命令行代理用量的导入进度（与用量一起落盘，见 usage-cli.ts）；读接口不返回。 */
  imports?: ImportState;
}

function emptyCell(): CellSummary {
  return {
    calls: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    peakCost: 0,
    offCost: 0,
  };
}

function addCell(target: CellSummary, source: CellSummary): void {
  target.calls += source.calls;
  target.input += source.input;
  target.output += source.output;
  target.cacheRead += source.cacheRead;
  target.cacheWrite += source.cacheWrite;
  target.cost += source.cost;
  target.peakCost += source.peakCost;
  target.offCost += source.offCost;
}

function cellOf(record: UsageRecord): CellSummary {
  return {
    calls: 1,
    input: record.inputTokens,
    output: record.outputTokens,
    cacheRead: record.cacheReadTokens,
    cacheWrite: record.cacheWriteTokens,
    cost: record.cost,
    peakCost: record.peakCost,
    offCost: record.offCost,
  };
}

function dayKeyOf(time: number): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function dataPath(): string {
  return join(
    process.env.DSH_HOME?.trim() || join(homedir(), ".dsh"),
    "dsh-config",
    "usage.json",
  );
}

function modelOf(provider: string, model: string): string | undefined {
  if (provider === OFFICIAL_PROVIDER) {
    // 0.2.0 起官方 flash 模型更名为 deepseek-flash；旧名兼容历史。
    return model === "deepseek-v4-pro" ||
      model === "deepseek-v4-flash" ||
      model === "deepseek-flash"
      ? model
      : undefined;
  }
  // 计价订阅档与免费订阅档一样以「provider/model」复合名入账（筛选标签、
  // 聚合桶保持同一形态，历史数据不分裂）。
  if (
    (SUBSCRIPTION_PROVIDERS.has(provider) ||
      PRICED_PROVIDERS.has(provider) ||
      USD_PRICED_PROVIDERS.has(provider)) &&
    model !== ""
  )
    return `${provider}/${model}`;
  return undefined;
}

function projectName(cwd: string | undefined): string {
  return cwd === undefined ? "未指定项目" : basename(cwd) || cwd;
}

function isRecord(value: unknown): value is UsageRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const record = value as Partial<UsageRecord>;
  return (
    typeof record.id === "string" &&
    typeof record.at === "number" &&
    typeof record.project === "string" &&
    typeof record.model === "string" &&
    [
      record.inputTokens,
      record.outputTokens,
      record.cacheReadTokens,
      record.cacheWriteTokens,
      record.cost,
      record.peakCost,
      record.offCost,
    ].every(
      (count) =>
        typeof count === "number" && Number.isFinite(count) && count >= 0,
    )
  );
}

function isCell(value: unknown): value is CellSummary {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const cell = value as Partial<CellSummary>;
  return [
    "calls",
    "input",
    "output",
    "cacheRead",
    "cacheWrite",
    "cost",
    "peakCost",
    "offCost",
  ].every((key) => {
    const n = (cell as Record<string, unknown>)[key];
    return typeof n === "number" && Number.isFinite(n) && n >= 0;
  });
}

function emptyFile(): UsageFile {
  return { version: 2, days: {}, today: [] };
}

/** 把一条记录折叠进聚合（迁移或实时记账共用）。 */
function foldRecord(
  file: UsageFile,
  record: UsageRecord,
  todayKey: string,
): void {
  const key = dayKeyOf(record.at);
  const day = (file.days[key] ??= {
    total: emptyCell(),
    byProject: {},
    byModel: {},
    cells: {},
  });
  const cell = cellOf(record);
  addCell(day.total, cell);
  const projectBucket = (day.byProject[record.project] ??= emptyCell());
  addCell(projectBucket, cell);
  const modelBucket = (day.byModel[record.model] ??= emptyCell());
  addCell(modelBucket, cell);
  const cellKey = `${record.project}\u0000${record.model}`;
  const bucket = (day.cells[cellKey] ??= emptyCell());
  addCell(bucket, cell);
  if (key === todayKey) file.today.push(record);
}

/** 历史裸名模型桶 → 现行复合名键（早期订阅模型未加 provider 前缀时代入账的）。 */
const LEGACY_MODEL_KEYS: Record<string, string> = {
  "mimo-v2.5-free": "opencode-free/mimo-v2.5-free",
  "x-preview-f-free": "opencode-free/x-preview-f-free",
  "gpt-5.6-luna": "openai-codex/gpt-5.6-luna",
  "gpt-5.3-codex-spark": "openai-codex/gpt-5.3-codex-spark",
};

/** 把一天的裸名模型桶并入复合名桶（幂等：无裸名时什么都不做）。 */
function normalizeModelBuckets(day: DaySummary): void {
  for (const [bare, full] of Object.entries(LEGACY_MODEL_KEYS)) {
    const cell = day.byModel[bare];
    if (cell === undefined) continue;
    const target = (day.byModel[full] ??= emptyCell());
    addCell(target, cell);
    delete day.byModel[bare];
    for (const key of Object.keys(day.cells)) {
      const index = key.indexOf("\u0000");
      if (index === -1 || key.slice(index + 1) !== bare) continue;
      const source = day.cells[key];
      if (source === undefined) continue;
      const newKey = `${key.slice(0, index)}\u0000${full}`;
      const targetCell = (day.cells[newKey] ??= emptyCell());
      addCell(targetCell, source);
      delete day.cells[key];
    }
  }
}

/**
 * 补算历史上因牌价表没收录而记 0 的美元档用量（幂等：只动费用为 0 的桶 / 记录）。
 * - 今天的逐条明细按记录现算（精确），差额加进当天各聚合桶；
 * - 之前的日子只有「项目 × 模型」聚合，算不出单次请求的提示长度，所以只补没有长上下文档的模型
 *   （如 Claude Fable、Opus），按当天正午的限时价计；有长上下文档的（GPT、Grok、Haiku 5.5）不补。
 * 返回补了多少个桶 / 记录（测试出口）。
 */
function repriceUnpriced(file: UsageFile, todayKey: string): number {
  let changed = 0;
  const providerOf = (model: string) => model.slice(0, Math.max(0, model.indexOf("/")));
  const addDelta = (day: DaySummary, project: string, model: string, delta: number) => {
    for (const cell of [day.total, (day.byProject[project] ??= emptyCell()), (day.byModel[model] ??= emptyCell()), (day.cells[`${project}\u0000${model}`] ??= emptyCell())]) {
      cell.cost += delta;
    }
  };
  for (const record of file.today) {
    if (record.cost !== 0 || !USD_PRICED_PROVIDERS.has(providerOf(record.model))) continue;
    const { cost } = costOf(providerOf(record.model), record.model, record.at, record);
    if (cost <= 0) continue;
    record.cost = cost;
    const day = file.days[dayKeyOf(record.at)];
    if (day !== undefined) addDelta(day, record.project, record.model, cost);
    changed++;
  }
  for (const [key, day] of Object.entries(file.days)) {
    if (key === todayKey) continue;
    const [y, m, d] = key.split("-").map(Number);
    const noon = new Date(y!, m! - 1, d!, 12).getTime();
    for (const [cellKey, cell] of Object.entries(day.cells)) {
      if (cell.cost !== 0 || cell.calls === 0) continue;
      const index = cellKey.indexOf("\u0000");
      if (index === -1) continue;
      const project = cellKey.slice(0, index);
      const model = cellKey.slice(index + 1);
      if (!USD_PRICED_PROVIDERS.has(providerOf(model)) || zaiBareModel(model) !== undefined) continue;
      const price = usdPriceOf(model, noon);
      if (price === undefined || price.long !== undefined) continue;
      const cost =
        ((cell.input + cell.cacheWrite) * price.input +
          cell.cacheRead * price.cacheRead +
          cell.cacheWrite * (price.cacheWrite - price.input) +
          cell.output * price.output) /
        1_000_000 *
        USD_CNY;
      if (cost <= 0) continue;
      // cells 本身也在 addDelta 里加，所以这里不先改它
      addDelta(day, project, model, cost);
      changed++;
    }
  }
  return changed;
}

async function load(path: string): Promise<UsageFile> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
      return emptyFile();
    const candidate = parsed as Partial<UsageFile> & { records?: unknown };
    // v1 → v2 迁移：全量 records 折叠为按天聚合，今天的保留明细。
    if (Array.isArray(candidate.records)) {
      const file = emptyFile();
      const todayKey = dayKeyOf(Date.now());
      for (const entry of candidate.records) {
        if (!isRecord(entry)) continue;
        // v1 记录没有费用字段：按 provider 补算。v1 只记 deepseek-official。
        const costs = costOf(OFFICIAL_PROVIDER, entry.model, entry.at, entry);
        foldRecord(file, { ...entry, ...costs }, todayKey);
      }
      return file;
    }
    if (candidate.version === 2) {
      const days: Record<string, DaySummary> = {};
      for (const [key, day] of Object.entries(candidate.days ?? {})) {
        if (day === null || typeof day !== "object" || !isCell(day.total))
          continue;
        const buckets = (
          field: "byProject" | "byModel" | "cells",
        ): Record<string, CellSummary> => {
          const out: Record<string, CellSummary> = {};
          for (const [bucketKey, cell] of Object.entries(
            (day as unknown as Record<string, unknown>)[field] ?? {},
          )) {
            if (isCell(cell)) out[bucketKey] = cell;
          }
          return out;
        };
        days[key] = {
          total: day.total,
          byProject: buckets("byProject"),
          byModel: buckets("byModel"),
          cells: buckets("cells"),
        };
        normalizeModelBuckets(days[key]);
      }
      const file: UsageFile = {
        version: 2,
        days,
        today: Array.isArray(candidate.today)
          ? candidate.today.filter(isRecord)
          : [],
        imports: normalizeImportState(candidate.imports),
      };
      repriceUnpriced(file, dayKeyOf(Date.now()));
      return file;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return emptyFile();
}

async function save(path: string, value: UsageFile): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temporary, path);
}

/** 计费拆分（测试出口）：单条记录按供应商价目表算费用。 */
export const pricing = { costOf };

/** 裸名模型桶归一（测试出口）。 */
export const migration = { normalizeModelBuckets, repriceUnpriced };

// ===== 供应商状态代理（DeepSeek 余额 / 智谱套餐配额 / Copilot 配额）=====

/** 单条余额：币种与金额。 */
interface BalanceItem {
  currency: string;
  total: number;
  granted: number;
  toppedUp: number;
}

interface DeepseekBalance {
  ok: boolean;
  /** unconfigured（未配置密钥）/ HTTP n / network */
  reason?: string;
  isAvailable?: boolean;
  balances?: BalanceItem[];
}

interface QuotaWindow {
  /** 窗口标签：5h / 168h(周) 等。 */
  label: string;
  used: number;
  total: number;
  remaining: number;
  pct: number;
  /** 重置时刻（epoch ms）。 */
  resetAt: number;
}

interface ZaiQuota {
  ok: boolean;
  reason?: string;
  /** 套餐档位（如 Lite / Pro / Max）。 */
  level?: string;
  windows?: QuotaWindow[];
}

/** 从宿主凭据存储解析一个引用的值。 */
async function resolveCredential(
  ctx: Context,
  ref: string,
): Promise<string | undefined> {
  const credentials = ctx.get("credentials") as
    | { resolve(ref: string): Promise<{ value: string } | undefined> }
    | undefined;
  const resolved = await credentials?.resolve(ref);
  return resolved?.value;
}

/** 60 秒缓存包装：余额/配额变化慢，前端轮询不必每次打上游。 */
function cached<T>(fetcher: () => Promise<T>): () => Promise<T> {
  let entry: { at: number; value: T } | null = null;
  return async () => {
    if (entry !== null && Date.now() - entry.at < 60_000) return entry.value;
    const value = await fetcher();
    entry = { at: Date.now(), value };
    return value;
  };
}

async function fetchDeepseekBalance(ctx: Context): Promise<DeepseekBalance> {
  const key = await resolveCredential(ctx, "DEEPSEEK_API_KEY");
  if (key === undefined || key.length === 0)
    return { ok: false, reason: "unconfigured" };
  try {
    const response = await fetch("https://api.deepseek.com/user/balance", {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return { ok: false, reason: `HTTP ${response.status}` };
    const parsed = (await response.json()) as {
      is_available?: boolean;
      balance_infos?: {
        currency?: string;
        total_balance?: string;
        granted_balance?: string;
        topped_up_balance?: string;
      }[];
    };
    return {
      ok: true,
      isAvailable: parsed.is_available === true,
      balances: (parsed.balance_infos ?? []).map((info) => ({
        currency: info.currency ?? "",
        total: Number(info.total_balance ?? 0),
        granted: Number(info.granted_balance ?? 0),
        toppedUp: Number(info.topped_up_balance ?? 0),
      })),
    };
  } catch {
    return { ok: false, reason: "network" };
  }
}

async function fetchZaiQuota(ctx: Context): Promise<ZaiQuota> {
  const key = await resolveCredential(ctx, "ZAI_CODING_CN_API_KEY");
  if (key === undefined || key.length === 0)
    return { ok: false, reason: "unconfigured" };
  try {
    const response = await fetch(
      "https://bigmodel.cn/api/monitor/usage/quota/limit",
      {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (!response.ok) return { ok: false, reason: `HTTP ${response.status}` };
    const parsed = (await response.json()) as {
      code?: number;
      data?: {
        level?: string;
        limits?: {
          type?: string;
          unit?: number;
          number?: number;
          usage?: number;
          currentValue?: number;
          remaining?: number;
          percentage?: number;
          nextResetTime?: number;
        }[];
      };
    };
    if (parsed.code !== 200)
      return { ok: false, reason: `code ${parsed.code}` };
    const windows = (parsed.data?.limits ?? [])
      .filter((limit) => limit.type === "CREDIT_LIMIT")
      .map((limit) => ({
        label:
          limit.unit === 3
            ? `${limit.number ?? 1}时`
            : limit.unit === 6
              ? (limit.number ?? 1) === 1
                ? "周"
                : `${limit.number}w`
              : `u${limit.unit}x${limit.number}`,
        used: limit.currentValue ?? 0,
        total: limit.usage ?? 0,
        remaining: limit.remaining ?? 0,
        pct: Math.max(0, Math.min(100, Math.round(limit.percentage ?? 0))),
        resetAt: limit.nextResetTime ?? 0,
      }))
      .sort((a, b) => a.resetAt - b.resetAt);
    return {
      ok: true,
      ...(parsed.data?.level !== undefined ? { level: parsed.data.level } : {}),
      windows,
    };
  } catch {
    return { ok: false, reason: "network" };
  }
}

/** Copilot 一个配额窗口的精简快照。 */
interface CopilotQuotaWindow {
  /** 配额名：premium_interactions / chat / completions。 */
  id: string;
  /** 配额总量（积分）；unlimited 时为 0。 */
  entitlement: number;
  /** 剩余量（可为负：免费档用超后挂账）。 */
  remaining: number;
  /** 已用量（credits_used）。 */
  used: number;
  /** 剩余百分比（0-100，负值截为 0）。 */
  percentRemaining: number;
  unlimited: boolean;
  overagePermitted: boolean;
}

interface CopilotUsage {
  ok: boolean;
  /** unconfigured（未登录）/ HTTP n / network */
  reason?: string;
  /** 套餐档（copilot_plan：individual / business / enterprise …）。 */
  plan?: string;
  /** 具体 SKU（access_type_sku，如 free_engaged_oss_quota）。 */
  sku?: string;
  /** 配额重置日（ISO 日期，无时刻，GitHub 按自然月重置）。 */
  resetDate?: string;
  quotas?: CopilotQuotaWindow[];
}

/** 把 copilot_internal/user 响应精简成用量卡需要的字段（测试出口）。 */
export function normalizeCopilotUsage(parsed: unknown): CopilotUsage {
  if (parsed === null || typeof parsed !== "object") return { ok: false };
  const raw = parsed as {
    copilot_plan?: unknown;
    access_type_sku?: unknown;
    quota_reset_date?: unknown;
    quota_snapshots?: Record<string, unknown>;
  };
  const windows: CopilotQuotaWindow[] = [];
  for (const id of ["premium_interactions", "chat", "completions"]) {
    const snapshot = raw.quota_snapshots?.[id];
    if (snapshot === null || typeof snapshot !== "object") continue;
    const quota = snapshot as Record<string, unknown>;
    const number = (key: string): number =>
      typeof quota[key] === "number" && Number.isFinite(quota[key])
        ? (quota[key] as number)
        : 0;
    windows.push({
      id,
      entitlement: number("entitlement"),
      remaining: number("remaining"),
      used: number("credits_used"),
      percentRemaining: Math.max(0, Math.min(100, number("percent_remaining"))),
      unlimited: quota.unlimited === true,
      overagePermitted: quota.overage_permitted === true,
    });
  }
  const plan =
    typeof raw.copilot_plan === "string" && raw.copilot_plan.length > 0
      ? raw.copilot_plan
      : undefined;
  const sku =
    typeof raw.access_type_sku === "string" && raw.access_type_sku.length > 0
      ? raw.access_type_sku
      : undefined;
  const resetDate =
    typeof raw.quota_reset_date === "string" && raw.quota_reset_date.length > 0
      ? raw.quota_reset_date
      : undefined;
  return {
    ok: true,
    ...(plan !== undefined ? { plan } : {}),
    ...(sku !== undefined ? { sku } : {}),
    ...(resetDate !== undefined ? { resetDate } : {}),
    quotas: windows,
  };
}

// ===== opencodex 配额（spawn 本地 CLI 读 JSON，凭据零接触）=====

/** opencodex 一个供应商的限额窗口：5 小时 / 本周 / 本月。 */
export interface OpencodexWindow {
  /** fiveHour | weekly | monthly。 */
  id: string;
  label: string;
  /** 已用百分比 0-100。 */
  percent: number;
  /** 重置时刻（epoch ms），未知为 0。 */
  resetAt: number;
}

export interface OpencodexProviderQuota {
  provider: string;
  windows: OpencodexWindow[];
  /** 附加小字窗口（如 cursor 的 First-party models / API usage）。 */
  extras: { label: string; percent: number; resetAt: number }[];
}

export interface OpencodexQuota {
  ok: boolean;
  /** cli（CLI 不存在或执行失败）/ parse（输出不是预期 JSON）。 */
  reason?: string;
  providers: OpencodexProviderQuota[];
}

/**
 * 重置时刻统一成 epoch 毫秒：opencodex 各来源单位不一（聚合里当前账号的
 * `*ResetAt` 是秒），小于 1e12 的正数按秒换算；无效为 0。
 */
function epochMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return value < 1e12 ? value * 1000 : value;
}

/** 把 `opencodex provider quota --json` 报告精简成前端需要的窗口（测试出口）。 */
export function normalizeOpencodexQuota(parsed: unknown): OpencodexQuota {
  if (parsed === null || typeof parsed !== "object") return { ok: false, reason: "parse", providers: [] };
  const reports = (parsed as { reports?: unknown }).reports;
  if (!Array.isArray(reports)) return { ok: false, reason: "parse", providers: [] };
  const providers: OpencodexProviderQuota[] = [];
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  for (const entry of reports) {
    if (entry === null || typeof entry !== "object") continue;
    const report = entry as {
      provider?: unknown;
      quota?: Record<string, unknown> | undefined;
      aggregation?: unknown;
    };
    if (typeof report.provider !== "string" || report.quota === undefined)
      continue;
    const quota = report.quota;
    // 多账号聚合（如 openai）的顶层 quota 不带重置时刻，要到 aggregation 里找：
    // 先取窗口的 nextRecoveryAt（聚合口径），再取当前账号自己的 *ResetAt。
    const aggregation = record(report.aggregation);
    const accountQuota = record(record(aggregation?.["currentAccount"])?.["quota"]);
    const windowKey = (id: string) => (id === "fiveHour" ? "fiveHour" : id === "weekly" ? "weekly" : "monthly");
    const resetOf = (id: string, direct: unknown): number => {
      const key = windowKey(id);
      for (const candidate of [
        direct,
        record(aggregation?.[key])?.["nextRecoveryAt"],
        accountQuota?.[`${key}ResetAt`],
      ]) {
        const at = epochMs(candidate);
        if (at > 0) return at;
      }
      return 0;
    };
    const windows: OpencodexWindow[] = [];
    const push = (
      id: string,
      label: string,
      percent: unknown,
      resetAt: unknown,
    ): void => {
      if (typeof percent !== "number" || !Number.isFinite(percent)) return;
      windows.push({
        id,
        label,
        percent: Math.max(0, Math.min(100, percent)),
        resetAt: resetOf(id, resetAt),
      });
    };
    if (report.provider === "anthropic") {
      push("fiveHour", "5小时", quota.fiveHourPercent, quota.fiveHourResetAt);
      push("weekly", "本周", quota.weeklyPercent, quota.weeklyResetAt);
    } else if (report.provider === "openai") {
      push("fiveHour", "5小时", quota.fiveHourPercent, quota.fiveHourResetAt);
      push("weekly", "本周", quota.weeklyPercent, quota.weeklyResetAt);
    } else if (report.provider === "zai") {
      // 智谱迁到 opencodex 下之后，配额也从这里取（原 kind=zai 的直连接口
      // 仍保留给还没迁移的旧线路）。
      push("fiveHour", "5小时限额", quota.fiveHourPercent, quota.fiveHourResetAt);
      push("weekly", "本周限额", quota.weeklyPercent, quota.weeklyResetAt);
    } else if (report.provider === "cursor") {
      push("monthly", "本月", quota.monthlyPercent, quota.monthlyResetAt);
    } else {
      continue;
    }
    if (windows.length === 0) continue;
    const extras: OpencodexProviderQuota["extras"] = [];
    // cursor 的 customWindows、anthropic 的 displayWindows（按模型的周限额，如 Fable）
    // 都是同形的附加窗口：label / percent / resetAt。
    for (const custom of [quota.customWindows, quota.displayWindows]) {
      if (!Array.isArray(custom)) continue;
      for (const item of custom) {
        if (item === null || typeof item !== "object") continue;
        const extra = item as { label?: unknown; percent?: unknown; resetAt?: unknown };
        if (typeof extra.label !== "string") continue;
        if (typeof extra.percent !== "number" || !Number.isFinite(extra.percent)) continue;
        extras.push({
          label: extra.label,
          percent: Math.max(0, Math.min(100, extra.percent)),
          resetAt: epochMs(extra.resetAt),
        });
      }
    }
    providers.push({ provider: report.provider, windows, extras });
  }
  return { ok: true, providers };
}

/** 定位 opencodex CLI（DSH_OPENCODEX_BIN 可覆盖，默认取 PATH）。 */
function opencodexBin(): string {
  return process.env.DSH_OPENCODEX_BIN?.trim() || "opencodex";
}

/** 执行本地 CLI 取配额报告；失败抛错由调用方降级。 */
export async function fetchOpencodexReport(): Promise<unknown> {
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(opencodexBin(), ["provider", "quota", "--json"], {
      timeout: 8_000,
    });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(out) : reject(new Error(`opencodex 退出码 ${code}`)),
    );
  });
  return JSON.parse(output) as unknown;
}

async function fetchOpencodexQuota(lastGood: {
  value: OpencodexQuota | null;
}): Promise<OpencodexQuota> {
  try {
    const quota = normalizeOpencodexQuota(await fetchOpencodexReport());
    if (quota.ok) lastGood.value = quota;
    return quota.ok ? quota : (lastGood.value ?? quota);
  } catch {
    return lastGood.value ?? { ok: false, reason: "cli", providers: [] };
  }
}

/** Copilot 凭据里的 GitHub OAuth 长效令牌（copilot_internal API 用它鉴权）。 */
async function readCopilotRefreshToken(): Promise<string | undefined> {  try {
    const parsed: unknown = JSON.parse(
      await readFile(copilotAuthFile(), "utf8"),
    );
    if (parsed === null || typeof parsed !== "object") return undefined;
    const token = (parsed as { refresh?: unknown }).refresh;
    return typeof token === "string" && token.length > 0 ? token : undefined;
  } catch {
    return undefined;
  }
}

async function fetchCopilotUsage(): Promise<CopilotUsage> {
  const token = await readCopilotRefreshToken();
  if (token === undefined) return { ok: false, reason: "unconfigured" };
  try {
    const response = await fetch(
      "https://api.github.com/copilot_internal/user",
      {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "user-agent": "dsh-config",
        },
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (!response.ok) return { ok: false, reason: `HTTP ${response.status}` };
    return normalizeCopilotUsage(await response.json());
  } catch {
    return { ok: false, reason: "network" };
  }
}

/** 带标准头的 JSON 响应。 */
function respondJson(
  response: {
    writeHead(code: number, headers?: Record<string, string>): unknown;
    end(body?: string): unknown;
  },
  body: unknown,
): void {
  response.writeHead(200, {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

export const Config = z.object({
  /** 美元牌价折人民币的固定汇率（估算口径）。 */
  usdToCny: z.number().min(0.01).default(7.2),
  /** 打开用量面板时导入 Claude Code 的命令行用量。 */
  importClaudeCode: z.boolean().default(true),
  /** 打开用量面板时导入 Antigravity（agy）的命令行用量。 */
  importAgy: z.boolean().default(true),
});

export interface UsageConfig {
  usdToCny?: number;
  importClaudeCode?: boolean;
  importAgy?: boolean;
}

export function apply(ctx: Context, config: UsageConfig = {}): void {
  USD_CNY = config.usdToCny ?? 7.2;
  const headers = new WeakMap<object, Header>();
  const path = dataPath();
  let file: UsageFile = emptyFile();
  let loaded = load(path).then((value) => {
    // today 只保留当前自然日：跨天启动时旧 today 残留（已进各天聚合）应剔除，
    // 避免"今天"的明细错乱混入历史天。
    const tKey = dayKeyOf(Date.now());
    value.today = Array.isArray(value.today)
      ? value.today.filter((record) => dayKeyOf(record.at) === tKey)
      : [];
    file = value;
    refreshCache(value);
  });
  let todayKey = dayKeyOf(Date.now());
  // 防抖批量写盘：变更后 2s 内合并一次写，避免每条记录全量重写文件。
  let dirty = false;
  let saveTimer: NodeJS.Timeout | undefined;
  let writes = Promise.resolve();

  const scheduleSave = (): void => {
    dirty = true;
    if (saveTimer !== undefined) return;
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      if (!dirty) return;
      dirty = false;
      writes = writes
        .then(() => save(path, file))
        .catch((error: unknown) => {
          ctx
            .logger("dsh-config")
            .warn(
              "无法保存 Token 用量：%s",
              error instanceof Error ? error.message : String(error),
            );
        });
    }, 2_000);
  };

  // 惰性序列化缓存 + etag：空闲轮询直接 304，零 payload。
  let serialized: string | null = null;
  let etag = "";

  // 修订号：导入的历史用量只改已有日子的聚合，天数和今日条数都不变，etag 要靠它变
  let revision = 0;
  const refreshCache = (next: UsageFile): void => {
    const last = next.today[next.today.length - 1];
    revision++;
    etag = `${revision}:${Object.keys(next.days).length}:${next.today.length}:${last?.id ?? ""}`;
    serialized = null;
  };

  const account = (session: Session, event: SessionEvent): void => {
    if (event.type === "request/header") {
      headers.set(session, event.data.header.config);
      return;
    }
    let usage:
      | {
          inputTokens: number;
          outputTokens: number;
          cacheReadTokens?: number;
          cacheWriteTokens?: number;
        }
      | undefined;
    let turn: number | undefined;
    let step: number | undefined;
    // 0.2.0：usage 直接挂在 assistant/message 事件数据上（旧的
    // assistant/chunk 事件已移除，attempt 事件不携带 usage）。
    if (event.type === "assistant/message" && event.data.usage !== undefined) {
      usage = event.data.usage;
      turn = event.data.turn;
      step = event.data.step;
    }
    if (usage === undefined || turn === undefined || step === undefined) return;
    // 路由来源优先用 session 持久化的 request/context（跨重启可靠，重启后
    // headers WeakMap 会因历史事件不重放而缺失，导致漏记）；回退 WeakMap。
    const context = session.requestContext();
    const header: { provider: string; model: string } | undefined =
      context !== undefined &&
      context.provider.length > 0 &&
      context.model.length > 0
        ? { provider: context.provider, model: context.model }
        : headers.get(session);
    const model = modelOf(header?.provider ?? "", header?.model ?? "");
    if (model === undefined) return;
    const provider = header?.provider ?? "";
    const id = `${session.id}:${turn}:${step}`;
    const costs = costOf(provider, model, event.time, usage);
    const record: UsageRecord = {
      id,
      at: event.time,
      project: projectName(session.header.cwd),
      model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens ?? 0,
      cacheWriteTokens: usage.cacheWriteTokens ?? 0,
      ...costs,
    };
    addRecord(record);
  };

  /**
   * 记一条用量：当天的进逐条明细（同 id 覆盖），更早的日子只进聚合（导入的历史记录）。
   */
  const addRecord = (record: UsageRecord): void => {
    const id = record.id;
    const key = dayKeyOf(record.at);
    // 跨天检测：today 明细只保留当前自然日。
    const nowKey = dayKeyOf(Date.now());
    if (nowKey !== todayKey) {
      todayKey = nowKey;
      file.today = file.today.filter((entry) => dayKeyOf(entry.at) === nowKey);
    }
    if (key !== todayKey) {
      foldRecord(file, record, todayKey);
      void loaded.then(() => {
        refreshCache(file);
        scheduleSave();
      });
      return;
    }
    // 幂等：同 turn/step 重复事件（如重放）只折叠一次。
    const existing = file.today.findIndex((entry) => entry.id === id);
    const day = (file.days[key] ??= {
      total: emptyCell(),
      byProject: {},
      byModel: {},
      cells: {},
    });
    const cell = cellOf(record);
    const cellKey = `${record.project}\u0000${record.model}`;
    if (existing >= 0) {
      // 覆盖：按旧记录的 project/model 撤销对应分桶，再累加新值。
      // 注意：分桶一律直接操作 day 属性，不能缓存引用——覆盖分支里
      // 重新赋值会让旧引用指向被替换对象，导致分桶累加失效（历史 bug）。
      const old = file.today[existing];
      if (old !== undefined) {
        const oldCell = cellOf(old);
        day.total = subtractCell(day.total, oldCell);
        const oldProjectBucket = day.byProject[old.project];
        if (oldProjectBucket !== undefined)
          day.byProject[old.project] = subtractCell(oldProjectBucket, oldCell);
        const oldModelBucket = day.byModel[old.model];
        if (oldModelBucket !== undefined)
          day.byModel[old.model] = subtractCell(oldModelBucket, oldCell);
        const oldCellKey = `${old.project}\u0000${old.model}`;
        const oldBucket = day.cells[oldCellKey];
        if (oldBucket !== undefined)
          day.cells[oldCellKey] = subtractCell(oldBucket, oldCell);
        file.today[existing] = record;
      }
    } else {
      file.today.push(record);
    }
    addCell(day.total, cell);
    const projectBucket = (day.byProject[record.project] ??= emptyCell());
    addCell(projectBucket, cell);
    const modelBucket = (day.byModel[record.model] ??= emptyCell());
    addCell(modelBucket, cell);
    const bucket = (day.cells[cellKey] ??= emptyCell());
    addCell(bucket, cell);
    void loaded.then(() => {
      refreshCache(file);
      scheduleSave();
    });
  };

  ctx.on("session/event", account);

  // 命令行代理（Claude Code、agy）自己的用量：打开用量面板时才读（面板开着时随它的轮询增量读，
  // 首次会读完全部历史）。同一时间只跑一轮，10 秒内不重复读。
  let importing: Promise<void> | undefined;
  let importedAt = 0;
  const importCli = (): Promise<void> => {
    if (importing !== undefined) return importing;
    if (Date.now() - importedAt < 10_000) return Promise.resolve();
    importing = runImport().finally(() => {
      importedAt = Date.now();
      importing = undefined;
    });
    return importing;
  };
  const runImport = async (): Promise<void> => {
    try {
      await loaded;
      const state = (file.imports ??= emptyImportState());
      const before = JSON.stringify(state);
      let added = 0;
      const onUsage = (usage: CliUsage): void => {
        const provider = usage.model.slice(0, usage.model.indexOf("/"));
        addRecord({
          id: usage.id,
          at: usage.at,
          project: cliProject(usage.cwd),
          model: usage.model,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          ...costOf(provider, usage.model, usage.at, usage),
        });
        added++;
      };
      if (config.importClaudeCode !== false) await scanClaudeCode(state, onUsage);
      if (config.importAgy !== false) await scanAgy(state, onUsage);
      // 进度变了也要落盘（即使这轮没有新用量，文件被改写时进度会前移）；什么都没变就不动缓存
      if (added > 0) refreshCache(file);
      if (added > 0 || JSON.stringify(state) !== before) scheduleSave();
      if (added > 0) ctx.logger("dsh-config").info("导入命令行代理用量 %d 条", added);
    } catch (error) {
      ctx.logger("dsh-config").warn("导入命令行代理用量失败：%s", error instanceof Error ? error.message : String(error));
    }
  };

  // 供应商状态代理：DeepSeek 余额 + 智谱套餐配额 + Copilot 配额（宿主持
  // 凭据代取，60 秒缓存）。
  const deepseekBalance = cached(() => fetchDeepseekBalance(ctx));
  const zaiQuota = cached(() => fetchZaiQuota(ctx));
  const copilotUsage = cached(() => fetchCopilotUsage());
  const opencodexLastGood: { value: OpencodexQuota | null } = { value: null };
  const opencodexQuota = cached(() => fetchOpencodexQuota(opencodexLastGood));
  // 命令行代理的订阅限额（Claude Code、agy）
  const claudeCodeQuota = cached(() => fetchClaudeCodeQuota());
  const agyQuota = cached(() => fetchAgyQuota());
  const providerRoute: WebRoute = {
    kind: "exact",
    path: PROVIDER_ROUTE,
    handler: async (request, response) => {
      if (request.headers[HEADER] !== HEADER_VALUE) {
        response.writeHead(403).end();
        return;
      }
      if (request.method !== "GET") {
        response.writeHead(405).end();
        return;
      }
      const kind = new URL(request.url ?? "/", "http://x").searchParams.get(
        "kind",
      );
      const payload =
        kind === "zai"
          ? await zaiQuota()
          : kind === "copilot"
            ? await copilotUsage()
            : kind === "opencodex"
              ? await opencodexQuota()
              : kind === "claude-code"
                ? await claudeCodeQuota()
                : kind === "agy"
                  ? await agyQuota()
                  : await deepseekBalance();
      respondJson(response, payload);
    },
  };
  ctx.effect(
    () => ctx.webServer.register(providerRoute),
    "dsh-config: provider status API",
  );

  const route: WebRoute = {
    kind: "exact",
    path: ROUTE,
    handler: async (request, response) => {
      if (request.headers[HEADER] !== HEADER_VALUE) {
        response.writeHead(403).end();
        return;
      }
      if (request.method !== "GET") {
        response.writeHead(405).end();
        return;
      }
      // 面板来取数据时顺带读命令行代理的新用量：最多等 3 秒（增量通常很快），
      // 没读完就先回现有数据，读完的部分下一次轮询（15 秒）就能拿到。
      await Promise.race([importCli(), new Promise((resolve) => setTimeout(resolve, 3_000))]);
      if (etag !== "" && request.headers["if-none-match"] === etag) {
        response.writeHead(304).end();
        return;
      }
      await loaded;
      if (serialized === null) {
        const { imports: _imports, ...visible } = file;
        serialized = JSON.stringify({ ok: true, ...visible });
      }
      response.writeHead(200, {
        "cache-control": "no-store",
        "content-type": "application/json; charset=utf-8",
        "x-content-type-options": "nosniff",
        etag,
      });
      response.end(serialized);
    },
  };
  ctx.effect(
    () => ctx.webServer.register(route),
    "dsh-config: token calendar API",
  );
}

interface Header {
  provider: string;
  model: string;
}

function subtractCell(target: CellSummary, source: CellSummary): CellSummary {
  return {
    calls: target.calls - source.calls,
    input: target.input - source.input,
    output: target.output - source.output,
    cacheRead: target.cacheRead - source.cacheRead,
    cacheWrite: target.cacheWrite - source.cacheWrite,
    cost: target.cost - source.cost,
    peakCost: target.peakCost - source.peakCost,
    offCost: target.offCost - source.offCost,
  };
}
