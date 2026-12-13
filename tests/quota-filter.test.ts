import { describe, expect, it } from "vitest";
import { cursorFirstParty, exhaustedReason } from "../src/quota-filter.ts";
import { normalizeOpencodexQuota } from "../src/usage-api.ts";

const NOW = 1797170575000;
/** 2026-12-13 实际的 ocx provider quota --json（节选）。 */
const quota = normalizeOpencodexQuota({
  reports: [
    { provider: "cursor", quota: { monthlyPercent: 16.5, monthlyResetAt: 1799307160000, customWindows: [
      { label: "First-party models", percent: 8.1, resetAt: 1799307160000 },
      { label: "API usage", percent: 100, resetAt: 1799307160000 },
    ] } },
    { provider: "anthropic", quota: { fiveHourPercent: 28, fiveHourResetAt: 1797179400925, weeklyPercent: 25, weeklyResetAt: 1797332400925,
      displayWindows: [{ label: "Fable", scope: "model", percent: 100, resetAt: 1797332400925 }] } },
    { provider: "openai", quota: { weeklyPercent: 60 } },
    { provider: "zai", quota: { fiveHourPercent: 0, weeklyPercent: 100, weeklyResetAt: 1797361584998 } },
  ],
});
const hidden = (id: string, copilot?: Parameters<typeof exhaustedReason>[2]) => exhaustedReason(id, quota, copilot, 100, NOW) !== undefined;

describe("隐藏额度用完的模型", () => {
  it("Cursor：API usage 用完只藏走 API 的模型，Grok 等自家模型照常", () => {
    expect(cursorFirstParty("grok-4.7--fast")).toBe(true);
    expect(hidden("cursor/claude-opus-5-5")).toBe(true);
    expect(hidden("cursor/gemini-4-neon")).toBe(true);
    expect(hidden("cursor/grok-4.7")).toBe(false);
    expect(hidden("cursor/grok-4.6--fast")).toBe(false);
  });

  it("Anthropic：Fable 的按模型周额度用完只藏 Fable", () => {
    expect(hidden("anthropic/claude-fable-5-2")).toBe(true);
    expect(hidden("anthropic/claude-opus-5-5")).toBe(false);
  });

  it("智谱周额度用完全藏；ChatGPT 没用完不藏；没有配额数据的不动", () => {
    expect(hidden("zai/glm-5.4")).toBe(true);
    expect(hidden("gpt-6.2-sol--fast")).toBe(false);
    expect(hidden("daisy/gpt-6-sol")).toBe(false);
    expect(exhaustedReason("cursor/claude-opus-5-5", undefined, undefined, 100, NOW)).toBeUndefined();
  });

  it("过了重置时刻就放行（即使配额报告还没更新）", () => {
    expect(exhaustedReason("zai/glm-5.4", quota, undefined, 100, 1797361584998 + 1)).toBeUndefined();
  });

  it("Copilot：高级请求用完且不允许超额时全藏", () => {
    const q = (percentRemaining: number, extra = {}) => ({ ok: true, quotas: [{ id: "premium_interactions", entitlement: 300, remaining: 0, used: 300, percentRemaining, unlimited: false, overagePermitted: false, ...extra }] });
    expect(hidden("github-copilot/kimi-k3", q(0))).toBe(true);
    expect(hidden("github-copilot/kimi-k3", q(46))).toBe(false);
    expect(hidden("github-copilot/kimi-k3", q(0, { overagePermitted: true }))).toBe(false);
  });
});
