import { describe, expect, it } from "vitest";
import { parseLimitReset, quotaProviderOf } from "../src/auto-continue.ts";
import { clockLabel } from "../src/client/AutoContinueDock.tsx";

/** 会话日志里实际出现过的错误（出错时刻取自同一条事件）。 */
const CASES = {
  codex5h: {
    message: 'opencodex API error (429): {"code":"rate_limit_exceeded","message":"Usage limit reached for 5 hour. Your limit will reset at 2026-12-06 07:10:56","param":null,"type":"rate_limit_exceeded"}',
    code: "QUOTA",
    at: 1796502371029,
  },
  weekly: {
    message: 'opencodex API error (429): {"code":"rate_limit_exceeded","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-12-09 03:06:24","param":null,"type":"rate_limit_exceeded"}',
    code: "RATE_LIMIT",
    at: 1796587045165,
  },
  zhipu: {
    message: '429: {"code":"1308","message":"已达到 5 小时的使用上限。您的限额将在 2026-11-21 09:01:56 重置。"}',
    code: "RATE_LIMIT",
    at: 1795208665109,
  },
  transient: {
    message: 'opencodex API error (429): {"code":"rate_limit_exceeded","message":"Rate limit reached for requests","param":null,"type":"rate_limit_exceeded"}',
    code: "RATE_LIMIT",
    at: 1796182860458,
  },
};

describe("认出额度用完与重置时刻", () => {
  it("opencodex 的 5 小时限额：时刻按北京时间", () => {
    const c = CASES.codex5h;
    expect(parseLimitReset(c.message, c.code, c.at)).toEqual({ resetAt: Date.parse("2026-12-06T07:10:56+08:00"), window: "5h" });
  });

  it("周 / 月限额", () => {
    const c = CASES.weekly;
    expect(parseLimitReset(c.message, c.code, c.at)).toEqual({ resetAt: Date.parse("2026-12-09T03:06:24+08:00"), window: "weekly" });
  });

  it("智谱的中文提示", () => {
    const c = CASES.zhipu;
    expect(parseLimitReset(c.message, c.code, c.at)).toEqual({ resetAt: Date.parse("2026-11-21T09:01:56+08:00"), window: "5h" });
  });

  it("普通的瞬时限流不算", () => {
    const c = CASES.transient;
    expect(parseLimitReset(c.message, c.code, c.at)).toBeNull();
    expect(parseLimitReset("Request timed out.", "TIMEOUT", 0)).toBeNull();
  });

  it("带时区的时刻按时区；相对时长；额度用完但没写时刻交给配额报告", () => {
    expect(parseLimitReset("usage limit reached, resets at 2026-12-08T10:00:00Z", "RATE_LIMIT", Date.parse("2026-12-08T06:00:00Z"))?.resetAt).toBe(
      Date.parse("2026-12-08T10:00:00Z"),
    );
    expect(parseLimitReset("Usage limit reached. Try again in 2h 30m", "RATE_LIMIT", 1_000)?.resetAt).toBe(1_000 + 150 * 60_000);
    expect(parseLimitReset("Weekly usage limit exhausted", "RATE_LIMIT", 0)).toEqual({ resetAt: undefined, window: "weekly" });
  });

  it("时刻不合情理（早于出错、超出窗口）时不采信", () => {
    // 5 小时限额却写了三天后的时刻：所有时区都落不进窗口
    expect(parseLimitReset("Usage limit reached for 5 hour. Your limit will reset at 2026-12-09 07:10:56", "QUOTA", Date.parse("2026-12-06T00:00:00Z"))?.resetAt).toBeUndefined();
  });
});

describe("配额报告里的供应商", () => {
  it("按 opencodex 的模型名", () => {
    expect(quotaProviderOf("opencodex", "anthropic/claude-opus-5-5")).toBe("anthropic");
    expect(quotaProviderOf("opencodex", "gpt-6.2-sol")).toBe("openai");
    expect(quotaProviderOf("opencodex", "zai/glm-5.4")).toBe("zai");
    expect(quotaProviderOf("opencodex", "github-copilot/kimi-k3")).toBeUndefined();
    expect(quotaProviderOf("deepseek-official", "deepseek-flash")).toBeUndefined();
  });
});

describe("提示条的时刻", () => {
  it("今天 / 明天 / 日期", () => {
    const now = new Date(2026, 11, 7, 19, 0).getTime();
    expect(clockLabel(new Date(2026, 11, 7, 23, 5).getTime(), now)).toBe("今天 23:05");
    expect(clockLabel(new Date(2026, 11, 8, 3, 7).getTime(), now)).toBe("明天 03:07");
    expect(clockLabel(new Date(2026, 11, 9, 3, 7).getTime(), now)).toBe("12月9日 周三 03:07");
  });
});

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, vi } from "vitest";
import { apply, CONTINUE_TEXT } from "../src/auto-continue.ts";

describe("宿主：到点继续、作废、重启后恢复", () => {
  let home = "";
  const saved = process.env["DSH_HOME"];
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "auto-continue-"));
    process.env["DSH_HOME"] = home;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date("2026-12-05T20:26:11Z"));
  });
  afterEach(async () => {
    vi.useRealTimers();
    if (saved === undefined) delete process.env["DSH_HOME"];
    else process.env["DSH_HOME"] = saved;
    await rm(home, { recursive: true, force: true });
  });

  const setup = () => {
    let onEvent: ((session: unknown, event: unknown) => void) | undefined;
    const sent: unknown[] = [];
    const agent = { status: "idle" as "idle" | "running", session: {}, followup: (m: unknown) => sent.push(m) };
    const disposers: (() => void)[] = [];
    apply({
      logger: () => ({ info: () => undefined, warn: () => undefined }),
      on: (_: string, fn: typeof onEvent) => (onEvent = fn),
      effect: (fn: () => unknown) => {
        const d = fn();
        if (typeof d === "function") disposers.push(d as () => void);
      },
      webServer: { register: () => () => undefined },
      agents: { get: () => agent },
      sessions: { flush: async () => true },
      sessionController: { resolveAgent: async () => ({ agent }) },
    } as never);
    const session = { id: "s1", requestContext: () => ({ provider: "opencodex", model: "gpt-6.2-sol" }) };
    const fail = (turn: number) =>
      onEvent?.(session, { type: "turn/end", time: Date.now(), data: { turn, reason: { kind: "error", error: { code: "QUOTA", message: CASES.codex5h.message } } } });
    return { agent, sent, fail, start: () => onEvent?.(session, { type: "turn/start", time: Date.now(), data: { turn: 9 } }), dispose: () => disposers.forEach((d) => d()) };
  };
  /** 等真实的文件读写落定（setImmediate 不被假时钟接管）。 */
  const flush = async () => {
    for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(0);
  };
  const stored = async (): Promise<Record<string, { at: number }>> => {
    try {
      return JSON.parse(await readFile(join(home, "dsh-config", "auto-continue.json"), "utf8")).sessions;
    } catch {
      return {};
    }
  };
  /** 反复让出事件循环，直到条件成立（磁盘读写在线程池里，负载高时要等久一点）。 */
  const until = async (cond: () => Promise<boolean> | boolean) => {
    for (let i = 0; i < 5000; i++) {
      if (await cond()) return;
      await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error("等待超时");
  };

  it("到了重置时刻再过 1 分钟发「继续」；存档随之清空", async () => {
    const { sent, fail } = setup();
    fail(3);
    await until(async () => (await stored())["s1"] !== undefined);
    expect((await stored())["s1"]?.at).toBe(Date.parse("2026-12-06T07:10:56+08:00") + 60_000);
    await vi.advanceTimersByTimeAsync(Date.parse("2026-12-06T07:10:56+08:00") - Date.now() + 30_000);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(sent).toHaveLength(1);
    expect(JSON.stringify(sent[0])).toContain(CONTINUE_TEXT);
    await until(async () => Object.keys(await stored()).length === 0);
  });

  it("期间开始了新的一轮就作废；到点时正在运行也作废", async () => {
    const a = setup();
    a.fail(3);
    await flush();
    a.start();
    await vi.advanceTimersByTimeAsync(4 * 3_600_000);
    expect(a.sent).toHaveLength(0);
    a.dispose();
    const b = setup();
    b.fail(4);
    await flush();
    b.agent.status = "running";
    await vi.advanceTimersByTimeAsync(4 * 3_600_000);
    expect(b.sent).toHaveLength(0);
  });

  it("重启后（重新加载）从存档恢复并照样到点继续", async () => {
    const first = setup();
    first.fail(3);
    await until(async () => (await stored())["s1"] !== undefined);
    first.dispose();
    const second = setup();
    // 存档读回、重新计时之后，推进时钟直到发出
    await until(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      return second.sent.length === 1;
    });
    expect(second.sent).toHaveLength(1);
  });
});
