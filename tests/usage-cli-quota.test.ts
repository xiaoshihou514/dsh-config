import { describe, expect, it } from "vitest";
import { normalizeAgyUsage, normalizeClaudeUsage } from "../src/usage-cli-quota.ts";

describe("Claude Code 订阅限额", () => {
  it("5 小时与本周映射成双环，按模型的周限额进说明，空项忽略", () => {
    const quota = normalizeClaudeUsage({
      five_hour: { utilization: 12, utilization_precise: 12.4, resets_at: "2026-12-06T14:00:00+00:00" },
      seven_day: { utilization: 79, utilization_precise: 78.5, resets_at: "2026-12-10T09:59:59.966547+00:00" },
      seven_day_opus: { utilization: 30 },
      seven_day_sonnet: null,
      extra_usage: { is_enabled: false },
    });
    expect(quota).toEqual({
      ok: true,
      windows: [
        { id: "fiveHour", label: "5小时", percent: 12.4, resetAt: Date.parse("2026-12-06T14:00:00Z") },
        { id: "weekly", label: "本周", percent: 78.5, resetAt: Date.parse("2026-12-10T09:59:59.966Z") },
      ],
      extras: ["Opus 本周：已用 30%"],
    });
  });

  it("5 小时窗口没开始（resets_at 为空）时重置时刻记 0；什么都没有算解析失败", () => {
    expect(normalizeClaudeUsage({ five_hour: { utilization: 0, resets_at: null } }).windows[0]?.resetAt).toBe(0);
    expect(normalizeClaudeUsage({}).ok).toBe(false);
    expect(normalizeClaudeUsage(null).ok).toBe(false);
  });
});

/** 2026-12-06 `agy usage --json` 实际输出（描述已删）。 */
const AGY = {
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.95, reset_time: "2026-12-12T21:53:24Z" },
            { id: "gemini-5h", window: "5h", remaining_fraction: 0.975, reset_time: "2026-12-06T12:53:24Z" },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-10T20:53:56Z" },
            { id: "3p-5h", window: "5h", disabled: true, remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
};

describe("Antigravity 订阅限额", () => {
  it("圆环画 Gemini 组（剩余比例换成已用百分比），Claude 与 GPT 组进说明，停用的窗口不算", () => {
    const quota = normalizeAgyUsage(AGY);
    expect(quota.ok).toBe(true);
    expect(quota.windows.map((w) => [w.id, Math.round(w.percent * 10) / 10, w.resetAt])).toEqual([
      ["weekly", 5, Date.parse("2026-12-12T21:53:24Z")],
      ["fiveHour", 2.5, Date.parse("2026-12-06T12:53:24Z")],
    ]);
    expect(quota.extras).toEqual(["圆环为 Gemini 组额度", "Claude 与 GPT：本周已用 100%"]);
  });

  it("格式不对算解析失败", () => {
    expect(normalizeAgyUsage({ command: { data: {} } }).ok).toBe(false);
    expect(normalizeAgyUsage("x").ok).toBe(false);
  });
});
