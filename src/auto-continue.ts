/**
 * 额度用完后到点自动继续（仿 Claude Code）。
 *
 * 会话的一轮因为订阅额度用完（5 小时 / 本周 / 本月限额）出错结束时，从错误信息里读出重置时刻，
 * 到点（多等 1 分钟）后往这个会话发一条「继续」消息，让它接着干。错误信息里没写重置时刻的，
 * 查 opencodex 的配额报告，取已经用满的窗口的重置时刻。
 *
 * - 等待中的会话存在 `$DSH_HOME/dsh-config/auto-continue.json`，DSH 重启后照样会到点继续
 *   （重启期间已经过点的，启动 30 秒后继续）。
 * - 这期间会话开始了新的一轮（你自己接着发了消息、或别的原因），就不再自动继续。
 * - 到点时会话正在跑，也不打扰，直接作废。
 * - 普通的瞬时限流（没有重置时刻、或几分钟内就恢复）交给 DSH 自己的重试，不管。
 *
 * 路由（读要求登录 Cookie；写另需 `x-dsh-config: auto-continue`）：
 * - `GET  /dsh-config/auto-continue`：全部等待中的会话；
 * - `POST /dsh-config/auto-continue/cancel`、`/now`：`{ sessionId }`，取消 / 立即继续。
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Context } from "@deepseek-ai/cordis";
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type {} from "@deepseek-ai/dsh-host-webserver";
import z from "@deepseek-ai/schemastery";
import { fetchOpencodexReport, normalizeOpencodexQuota } from "./usage-api.ts";

export const name = "dsh-config-auto-continue";
export const inject = ["sessions", "agents", "sessionController", "webServer"];

export const ROUTE = "/dsh-config/auto-continue";

export const Config = z.object({
  /** 额度用完后到点自动继续。 */
  enabled: z.boolean().default(true),
  /** 到了重置时刻再等多少秒（服务端时钟、配额刷新的余量）。 */
  graceSeconds: z.number().min(0).default(60),
  /** 恢复得比这更快（分钟）的不算额度用完，交给 DSH 自己的重试。 */
  minWaitMinutes: z.number().min(0).default(2),
  /** 到点时发给会话的消息。 */
  message: z.string().default("（额度已重置，自动继续）请接着刚才没做完的工作继续。"),
});

export interface AutoContinueConfig {
  enabled?: boolean;
  graceSeconds?: number;
  minWaitMinutes?: number;
  message?: string;
}
const HEADER = "x-dsh-config";
const HEADER_VALUE = "auto-continue";
/** 到了重置时刻再多等这么久（服务端时钟、配额刷新的余量）。 */
const GRACE_MS = 60_000;
/** 恢复得这么快的不算「额度用完」，交给 DSH 自己的重试。 */
const MIN_WAIT_MS = 2 * 60_000;
export const CONTINUE_TEXT = "（额度已重置，自动继续）请接着刚才没做完的工作继续。";

export type LimitWindow = "5h" | "weekly" | "unknown";

export interface PendingContinue {
  /** 到点继续的时刻（重置时刻 + 余量）。 */
  readonly at: number;
  /** 额度重置时刻。 */
  readonly resetAt: number;
  readonly window: LimitWindow;
  /** 出错那一轮的序号：之后有新的一轮就作废。 */
  readonly turn: number;
  readonly failedAt: number;
  /** 错误信息摘要（界面上显示）。 */
  readonly reason: string;
}

/* ---------------------------------------------------------------- 解析 */

const LIMIT_TEXT = /usage limit|limit (?:was |has been )?(?:reached|exhausted|exceeded)|limit exhausted|quota|使用上限|限额|额度/i;

function windowOf(message: string): LimitWindow {
  if (/5[\s-]?hour|five[\s-]?hour|5\s*小时|五小时/i.test(message)) return "5h";
  if (/week|month|每周|本周|周限额|月/i.test(message)) return "weekly";
  return "unknown";
}

const MAX_WAIT: Record<LimitWindow, number> = {
  "5h": 5 * 3_600_000 + 15 * 60_000,
  weekly: 32 * 86_400_000,
  unknown: 32 * 86_400_000,
};

/**
 * 「2026-12-06 07:10:56」这种不带时区的时刻：opencodex（ChatGPT 账号）与智谱都按北京时间写。
 * 依次试北京时间、UTC、本机时区，取第一个落在「出错之后、窗口之内」的。
 */
function resolveWallClock(text: string, offset: string | undefined, failedAt: number, window: LimitWindow): number | undefined {
  const normalized = text.replace(" ", "T");
  if (offset !== undefined) {
    const at = Date.parse(`${normalized}${offset === "Z" ? "Z" : offset.length === 5 ? `${offset.slice(0, 3)}:${offset.slice(3)}` : offset}`);
    return Number.isFinite(at) ? at : undefined;
  }
  const candidates = [Date.parse(`${normalized}+08:00`), Date.parse(`${normalized}Z`), Date.parse(normalized)];
  return candidates.find((at) => Number.isFinite(at) && at > failedAt - 60_000 && at <= failedAt + MAX_WAIT[window]);
}

/** 从错误信息里认出「额度用完、几点重置」（纯函数，测试出口）。不是额度用完返回 null。 */
export function parseLimitReset(
  message: string,
  code: string | undefined,
  failedAt: number,
): { resetAt: number | undefined; window: LimitWindow } | null {
  const limitLike = code === "QUOTA" || LIMIT_TEXT.test(message);
  if (!limitLike) return null;
  const window = windowOf(message);
  const stamp = /(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?)(Z|[+-]\d{2}:?\d{2})?/.exec(message);
  if (stamp !== null && /reset|重置|恢复|available|try again/i.test(message)) {
    const resetAt = resolveWallClock(stamp[1]!, stamp[2], failedAt, window);
    if (resetAt !== undefined) return { resetAt, window };
  }
  // 「resets in 2h 13m」「try again in 3 hours」
  const relative = /(?:reset|try again|available)\D{0,20}?in\s+(?:(\d+)\s*(?:h|hours?|小时))?\s*(?:(\d+)\s*(?:m|min|minutes?|分钟?))?/i.exec(message);
  if (relative !== null && (relative[1] !== undefined || relative[2] !== undefined)) {
    const ms = (Number(relative[1] ?? 0) * 60 + Number(relative[2] ?? 0)) * 60_000;
    return { resetAt: failedAt + ms, window };
  }
  // 明说了是 5 小时 / 周限额、或错误码是 QUOTA，但没写时刻：交给配额报告
  return code === "QUOTA" || window !== "unknown" || /usage limit|exhausted/i.test(message) ? { resetAt: undefined, window } : null;
}

/** opencodex 的模型名 → 配额报告里的供应商。 */
export function quotaProviderOf(provider: string | undefined, model: string | undefined): string | undefined {
  if (provider !== "opencodex" || model === undefined) return undefined;
  const head = model.includes("/") ? model.slice(0, model.indexOf("/")) : "";
  if (head === "anthropic" || head === "cursor" || head === "zai") return head;
  if (head === "" && /^gpt|^o\d|codex/i.test(model)) return "openai";
  return undefined;
}

/** 配额报告里这一家已经用满（≥ 99%）的窗口中最晚的重置时刻。 */
async function quotaResetAt(provider: string): Promise<number | undefined> {
  try {
    const quota = normalizeOpencodexQuota(await fetchOpencodexReport());
    const entry = quota.providers.find((p) => p.provider === provider);
    const full = (entry?.windows ?? []).filter((w) => w.percent >= 99 && w.resetAt > Date.now());
    return full.length === 0 ? undefined : Math.max(...full.map((w) => w.resetAt));
  } catch {
    return undefined;
  }
}

/* ---------------------------------------------------------------- 存储 */

function storePath(): string {
  return join(process.env["DSH_HOME"]?.trim() || join(homedir(), ".dsh"), "dsh-config", "auto-continue.json");
}

async function loadPending(): Promise<Map<string, PendingContinue>> {
  try {
    const raw = JSON.parse(await readFile(storePath(), "utf8")) as { sessions?: Record<string, PendingContinue> };
    const out = new Map<string, PendingContinue>();
    for (const [id, p] of Object.entries(raw.sessions ?? {})) {
      if (p !== null && typeof p === "object" && typeof p.at === "number" && typeof p.turn === "number") out.set(id, p);
    }
    return out;
  } catch {
    return new Map();
  }
}

/* ---------------------------------------------------------------- 宿主 */

interface LiveSession {
  readonly id: string;
  requestContext(): { provider: string; model: string } | undefined;
}

interface AgentLike {
  readonly status: "idle" | "running";
  readonly session: unknown;
  followup(message: unknown): void;
}

function respondJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as unknown;
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function apply(ctx: Context, config: AutoContinueConfig = {}): void {
  const logger = ctx.logger("dsh-config-auto-continue");
  const graceMs = (config.graceSeconds ?? GRACE_MS / 1000) * 1000;
  const minWaitMs = (config.minWaitMinutes ?? MIN_WAIT_MS / 60_000) * 60_000;
  const continueText = config.message ?? CONTINUE_TEXT;
  const host = ctx as unknown as {
    agents: { get(id: string): AgentLike | undefined };
    sessions: { flush(session: unknown): Promise<boolean> };
    sessionController: { resolveAgent(id: string): Promise<{ agent: AgentLike } | { error: { message?: string } }> };
  };
  const pending = new Map<string, PendingContinue>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let saving: Promise<void> = Promise.resolve();
  const save = (): void => {
    saving = saving
      .then(async () => {
        const path = storePath();
        await mkdir(dirname(path), { recursive: true });
        const tmp = `${path}.${process.pid}.tmp`;
        await writeFile(tmp, `${JSON.stringify({ version: 1, sessions: Object.fromEntries(pending) }, null, 2)}\n`, { mode: 0o600 });
        await rename(tmp, path);
      })
      .catch((error) => logger.warn("保存自动继续计划失败：%s", String(error)));
  };

  const clear = (sessionId: string, why: string): void => {
    const timer = timers.get(sessionId);
    if (timer !== undefined) clearTimeout(timer);
    timers.delete(sessionId);
    if (pending.delete(sessionId)) {
      logger.info("会话 %s 不再自动继续：%s", sessionId, why);
      save();
    }
  };

  const fire = async (sessionId: string): Promise<void> => {
    const plan = pending.get(sessionId);
    if (plan === undefined) return;
    timers.delete(sessionId);
    try {
      let agent = host.agents.get(sessionId);
      if (agent === undefined) {
        const resolved = await host.sessionController.resolveAgent(sessionId);
        if ("error" in resolved) throw new Error(resolved.error.message ?? "无法载入会话");
        agent = resolved.agent;
      }
      // 期间会话又开了新的一轮：作废（clear 由 turn/start 监听做，这里只防并发）
      if (!pending.has(sessionId)) return;
      if (agent.status === "running") {
        clear(sessionId, "到点时会话正在运行");
        return;
      }
      pending.delete(sessionId);
      save();
      agent.followup(createUserMessage({ content: [{ type: "text", text: continueText }], source: { kind: "schedule" } } as never));
      await host.sessions.flush(agent.session);
      logger.info("会话 %s 额度已重置，自动继续", sessionId);
    } catch (error) {
      logger.warn("会话 %s 自动继续失败：%s", sessionId, String(error));
      clear(sessionId, "继续失败");
    }
  };

  const arm = (sessionId: string, plan: PendingContinue): void => {
    const old = timers.get(sessionId);
    if (old !== undefined) clearTimeout(old);
    // setTimeout 最长约 24.8 天；更远的分段等
    const delay = Math.max(30_000, plan.at - Date.now());
    timers.set(
      sessionId,
      setTimeout(() => {
        if (Date.now() + 1_000 < plan.at) arm(sessionId, plan);
        else void fire(sessionId);
      }, Math.min(delay, 2_000_000_000)),
    );
  };

  // 读存档期间可能已经记下了新的计划：合并，新记的优先
  void loadPending().then((loaded) => {
    let restored = 0;
    for (const [id, plan] of loaded) {
      if (pending.has(id)) continue;
      pending.set(id, plan);
      arm(id, plan);
      restored++;
    }
    if (restored > 0) logger.info("恢复 %d 个等待额度重置的会话", restored);
  });

  ctx.on("session/event", (session: LiveSession, event: { type: string; time: number; data: unknown }) => {
    if (event.type === "turn/start") {
      if (pending.has(session.id)) clear(session.id, "会话开始了新的一轮");
      return;
    }
    if (event.type !== "turn/end" || config.enabled === false) return;
    const data = event.data as { turn?: number; reason?: { kind?: string; error?: { message?: unknown; code?: unknown } } };
    if (data.reason?.kind !== "error") return;
    const message = typeof data.reason.error?.message === "string" ? data.reason.error.message : "";
    const code = typeof data.reason.error?.code === "string" ? data.reason.error.code : undefined;
    const parsed = parseLimitReset(message, code, event.time);
    if (parsed === null) return;
    const turn = data.turn ?? 0;
    void (async () => {
      let resetAt = parsed.resetAt;
      if (resetAt === undefined) {
        const context = session.requestContext();
        const provider = quotaProviderOf(context?.provider, context?.model);
        if (provider !== undefined) resetAt = await quotaResetAt(provider);
      }
      if (resetAt === undefined || resetAt - event.time < minWaitMs) return;
      const plan: PendingContinue = {
        at: resetAt + graceMs,
        resetAt,
        window: parsed.window,
        turn,
        failedAt: event.time,
        reason: message.replace(/\s+/g, " ").slice(0, 200),
      };
      pending.set(session.id, plan);
      save();
      arm(session.id, plan);
      logger.info("会话 %s 额度用完，将于 %s 自动继续", session.id, new Date(plan.at).toISOString());
    })();
  });

  const writeAllowed = (request: IncomingMessage) => request.headers[HEADER] === HEADER_VALUE;
  ctx.effect(
    () =>
      (ctx as unknown as { webServer: { register(route: unknown): () => void } }).webServer.register({
        kind: "prefix",
        path: ROUTE,
        handler: async (request: IncomingMessage, response: ServerResponse) => {
          const sub = new URL(request.url ?? "/", "http://x").pathname.slice(ROUTE.length);
          if (sub === "" && request.method === "GET") {
            respondJson(response, 200, { ok: true, sessions: Object.fromEntries(pending) });
            return;
          }
          if ((sub === "/cancel" || sub === "/now") && request.method === "POST") {
            if (!writeAllowed(request)) {
              respondJson(response, 403, { ok: false, error: "forbidden" });
              return;
            }
            const sessionId = String((await readJson(request))["sessionId"] ?? "");
            if (!pending.has(sessionId)) {
              respondJson(response, 404, { ok: false, error: "没有等待中的自动继续" });
              return;
            }
            if (sub === "/cancel") clear(sessionId, "手动取消");
            else await fire(sessionId);
            respondJson(response, 200, { ok: true });
            return;
          }
          respondJson(response, 404, { ok: false, error: "not found" });
        },
      }),
    "dsh-config: auto-continue API",
  );
  ctx.effect(
    () => () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    },
    "dsh-config: auto-continue timers",
  );
}
