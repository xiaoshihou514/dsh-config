/**
 * 模型列表里隐藏已经没有额度的模型。
 *
 * 定时看 opencodex 的配额报告与 GitHub Copilot 的配额，按模型所属的那份额度判断：
 * - `anthropic/*`：5 小时、本周任一用满；Fable 另有按模型的周限额（`displayWindows` 里的 Fable）。
 * - `cursor/*`：Cursor 分两份——自家模型（Grok、Composer 等，报告里的 First-party models）与
 *   其余经 API 计费的模型（API usage），各看各的。
 * - 不带前缀的 `gpt-*`（ChatGPT 账号）：5 小时、本周。
 * - `zai/*`：5 小时、本周。
 * - `github-copilot/*`：高级请求额度用完（非不限量）时全部隐藏。
 * daisy、OpenCode 免费模型等没有配额数据的不动。读不到配额、或窗口已过重置时刻的，一律照常显示。
 *
 * DSH 没有给第三方过滤模型目录的扩展点，这里包装 `ctx.llm.listModels`（模型目录、子代理可选模型、
 * 选模型时的校验都经过它；插件卸载时还原）。哪些模型被隐藏变化时，发 `llm/models-updated`
 * 让浏览器刷新模型列表。
 */

import type { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import { fetchCopilotUsage, fetchOpencodexReport, normalizeOpencodexQuota, type CopilotUsage, type OpencodexQuota } from "./usage-api.ts";

export const name = "dsh-config-quota-filter";
export const inject = ["llm"];

/** 经 opencodex 接入的那个供应商（模型 id 带厂商前缀）。 */
const PROVIDER = "opencodex";

export const Config = z.object({
  /** 在模型列表里隐藏额度用完的模型。 */
  enabled: z.boolean().default(true),
  /** 已用百分比达到多少算用完。 */
  thresholdPercent: z.number().min(1).max(100).default(100),
  /** 多少秒查一次配额。 */
  pollSeconds: z.number().min(30).default(120),
});

export interface QuotaFilterConfig {
  enabled?: boolean;
  thresholdPercent?: number;
  pollSeconds?: number;
}

/** Cursor 自家计费的模型（其余走 API usage）。 */
export function cursorFirstParty(model: string): boolean {
  return /^(grok|composer|cursor)/i.test(model);
}

/** 某个窗口算不算用满：到阈值且还没过重置时刻（重置时刻未知时只看百分比）。 */
function full(window: { percent: number; resetAt: number } | undefined, threshold: number, now: number): boolean {
  return window !== undefined && window.percent >= threshold && (window.resetAt <= 0 || window.resetAt > now);
}

/**
 * 判断一个 opencodex 模型此刻是否没有额度（纯函数，测试出口）。
 * @returns 没有额度时给出原因，否则 undefined。
 */
export function exhaustedReason(
  modelId: string,
  quota: OpencodexQuota | undefined,
  copilot: CopilotUsage | undefined,
  threshold: number,
  now: number,
): string | undefined {
  const slash = modelId.indexOf("/");
  const vendor = slash === -1 ? "" : modelId.slice(0, slash);
  const model = slash === -1 ? modelId : modelId.slice(slash + 1);
  const report = (provider: string) => (quota?.ok === true ? quota.providers.find((p) => p.provider === provider) : undefined);
  const mainWindowsFull = (provider: string) => {
    const entry = report(provider);
    const hit = entry?.windows.find((w) => w.id !== "monthly" && full(w, threshold, now));
    return hit === undefined ? undefined : `${provider} ${hit.label}额度用完`;
  };
  if (vendor === "anthropic") {
    const main = mainWindowsFull("anthropic");
    if (main !== undefined) return main;
    const extra = report("anthropic")?.extras.find((e) => model.toLowerCase().includes(e.label.toLowerCase()) && full(e, threshold, now));
    return extra === undefined ? undefined : `anthropic ${extra.label} 周额度用完`;
  }
  if (vendor === "cursor") {
    const label = cursorFirstParty(model) ? "first-party" : "api";
    const extra = report("cursor")?.extras.find((e) => e.label.toLowerCase().includes(label) && full(e, threshold, now));
    return extra === undefined ? undefined : `cursor ${extra.label} 额度用完`;
  }
  if (vendor === "" && /^(gpt|o\d|codex)/i.test(model)) return mainWindowsFull("openai");
  if (vendor === "zai") return mainWindowsFull("zai");
  if (vendor === "github-copilot") {
    const premium = copilot?.ok === true ? copilot.quotas?.find((q) => q.id === "premium_interactions") : undefined;
    if (premium === undefined || premium.unlimited || premium.overagePermitted) return undefined;
    return 100 - premium.percentRemaining >= threshold ? "Copilot 高级请求额度用完" : undefined;
  }
  return undefined;
}

interface LlmLike {
  listModels(provider: string): Promise<{ id: string }[]>;
}

export function apply(ctx: Context, config: QuotaFilterConfig = {}): void {
  if (config.enabled === false) return;
  const threshold = config.thresholdPercent ?? 100;
  const logger = ctx.logger("dsh-config-quota-filter");
  const llm = (ctx as unknown as { llm: LlmLike }).llm;
  let quota: OpencodexQuota | undefined;
  let copilot: CopilotUsage | undefined;
  let hiddenKey = "";

  const original = llm.listModels;
  const wrapped = async function (this: unknown, provider: string) {
    const models = await original.call(llm, provider);
    if (provider !== PROVIDER) return models;
    const now = Date.now();
    return models.filter((m) => exhaustedReason(m.id, quota, copilot, threshold, now) === undefined);
  };
  Object.defineProperty(llm, "listModels", { value: wrapped, configurable: true, writable: true });

  const refresh = async (): Promise<void> => {
    const [nextQuota, nextCopilot] = await Promise.all([
      fetchOpencodexReport().then(normalizeOpencodexQuota).catch(() => undefined),
      fetchCopilotUsage().catch(() => undefined),
    ]);
    // 读失败时保留上一次的结果（避免一次网络抖动让模型忽隐忽现），但会随重置时刻自动放行
    if (nextQuota?.ok === true) quota = nextQuota;
    if (nextCopilot?.ok === true) copilot = nextCopilot;
    let all: { id: string }[] = [];
    try {
      all = await original.call(llm, PROVIDER);
    } catch {
      return;
    }
    const now = Date.now();
    const hidden = all.flatMap((m) => {
      const reason = exhaustedReason(m.id, quota, copilot, threshold, now);
      return reason === undefined ? [] : [`${m.id}（${reason}）`];
    });
    const key = hidden.join("\n");
    if (key === hiddenKey) return;
    hiddenKey = key;
    logger.info(hidden.length === 0 ? "模型列表：没有额度用完的模型" : "模型列表隐藏额度用完的模型：\n%s", key);
    (ctx as unknown as { emit(name: string, provider: string): void }).emit("llm/models-updated", PROVIDER);
  };

  void refresh();
  const timer = setInterval(() => void refresh().catch(() => {}), (config.pollSeconds ?? 120) * 1000);
  ctx.effect(
    () => () => {
      clearInterval(timer);
      if (llm.listModels === wrapped) delete (llm as unknown as Record<string, unknown>)["listModels"];
      try {
        (ctx as unknown as { emit(name: string, provider: string): void }).emit("llm/models-updated", PROVIDER);
      } catch {
        // 卸载中
      }
    },
    "dsh-config: quota filter",
  );
}
