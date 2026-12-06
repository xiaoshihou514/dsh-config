/**
 * 命令行代理的订阅限额（用量面板下方的圆环）：Claude Code 与 Antigravity（agy）。
 *
 * - Claude Code：用 Claude Code 自己的登录令牌（`~/.claude/.credentials.json`）只读查
 *   `api.anthropic.com/api/oauth/usage`。令牌过期时**不替它刷新**（刷新会轮换令牌，可能把正在
 *   运行的 Claude Code 登出），改用 Claude Code 上次查到、缓存在 `~/.claude.json`
 *   （`cachedUsageUtilization`）里的结果，并标出数据时间。
 * - agy：执行 `agy usage --json`。分两组额度（Gemini 系、Claude 与 GPT 系），各有本周 / 5 小时两个窗口；
 *   圆环画 Gemini 组，另一组写进悬停说明。
 */

import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CliQuotaWindow {
  /** fiveHour | weekly。 */
  id: string;
  label: string;
  /** 已用百分比 0-100。 */
  percent: number;
  /** 重置时刻（epoch 毫秒），未知为 0。 */
  resetAt: number;
}

export interface CliQuota {
  ok: boolean;
  /** unconfigured（没登录 / 没装）、cli（命令失败）、parse、HTTP 状态等。 */
  reason?: string;
  windows: CliQuotaWindow[];
  /** 附加说明行（并入悬停提示）。 */
  extras: string[];
  /** 数据时间（epoch 毫秒）；用的是缓存时才有，用来提示数据旧。 */
  fetchedAt?: number;
}

const time = (value: unknown): number => {
  if (typeof value !== "string" || value === "") return 0;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : 0;
};
const clamp = (n: number) => Math.max(0, Math.min(100, n));

/* ---------------------------------------------------------------- Claude Code */

const CLAUDE_EXTRA_LABELS: Record<string, string> = {
  seven_day_opus: "Opus 本周",
  seven_day_sonnet: "Sonnet 本周",
  seven_day_oauth_apps: "第三方应用本周",
  seven_day_cowork: "Cowork 本周",
};

/** Anthropic 订阅用量接口（或 Claude Code 的缓存）→ 圆环窗口（纯函数，测试出口）。 */
export function normalizeClaudeUsage(value: unknown): Omit<CliQuota, "fetchedAt"> {
  if (value === null || typeof value !== "object") return { ok: false, reason: "parse", windows: [], extras: [] };
  const usage = value as Record<string, { utilization?: unknown; utilization_precise?: unknown; resets_at?: unknown } | null | undefined>;
  const windows: CliQuotaWindow[] = [];
  const pct = (w: { utilization?: unknown; utilization_precise?: unknown }) => {
    const v = typeof w.utilization_precise === "number" ? w.utilization_precise : w.utilization;
    return typeof v === "number" && Number.isFinite(v) ? clamp(v) : undefined;
  };
  for (const [key, id, label] of [
    ["five_hour", "fiveHour", "5小时"],
    ["seven_day", "weekly", "本周"],
  ] as const) {
    const w = usage[key];
    const percent = w ? pct(w) : undefined;
    if (w && percent !== undefined) windows.push({ id, label, percent, resetAt: time(w.resets_at) });
  }
  const extras: string[] = [];
  for (const [key, label] of Object.entries(CLAUDE_EXTRA_LABELS)) {
    const w = usage[key];
    const percent = w ? pct(w) : undefined;
    if (percent !== undefined) extras.push(`${label}：已用 ${Math.round(percent)}%`);
  }
  return windows.length === 0 ? { ok: false, reason: "parse", windows, extras } : { ok: true, windows, extras };
}

const claudeDir = () => process.env["CLAUDE_CONFIG_DIR"] || join(homedir(), ".claude");
/** Claude Code 的全局状态文件：设了 CLAUDE_CONFIG_DIR 时在其中，否则在家目录。 */
const claudeStateFile = () => (process.env["CLAUDE_CONFIG_DIR"] ? join(process.env["CLAUDE_CONFIG_DIR"], ".claude.json") : join(homedir(), ".claude.json"));

async function claudeCached(): Promise<CliQuota | undefined> {
  try {
    const state = JSON.parse(await readFile(claudeStateFile(), "utf8")) as {
      cachedUsageUtilization?: { fetchedAtMs?: unknown; utilization?: unknown };
    };
    const cached = state.cachedUsageUtilization;
    if (cached === undefined) return undefined;
    const quota = normalizeClaudeUsage(cached.utilization);
    // 缓存里的窗口已经过了重置时刻：那之前的用量已清零，之后的不知道，按 0 画（说明里会写数据时间）
    const now = Date.now();
    const windows = quota.windows.map((w) => (w.resetAt > 0 && w.resetAt < now ? { ...w, percent: 0, resetAt: 0 } : w));
    const result = { ...quota, windows };
    return typeof cached.fetchedAtMs === "number" ? { ...result, fetchedAt: cached.fetchedAtMs } : result;
  } catch {
    return undefined;
  }
}

export async function fetchClaudeCodeQuota(): Promise<CliQuota> {
  let token: string | undefined;
  let expiresAt = 0;
  try {
    const credentials = JSON.parse(await readFile(join(claudeDir(), ".credentials.json"), "utf8")) as {
      claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown };
    };
    const oauth = credentials.claudeAiOauth;
    if (typeof oauth?.accessToken === "string") token = oauth.accessToken;
    if (typeof oauth?.expiresAt === "number") expiresAt = oauth.expiresAt;
  } catch {
    // 没登录：下面用缓存兜底
  }
  if (token !== undefined && expiresAt > Date.now() + 60_000) {
    try {
      const response = await fetch("https://api.anthropic.com/api/oauth/usage", {
        headers: { authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", "user-agent": "dsh-config" },
        signal: AbortSignal.timeout(8_000),
      });
      if (response.ok) {
        const quota = normalizeClaudeUsage(await response.json());
        if (quota.ok) return quota;
      }
    } catch {
      // 网络问题：用缓存
    }
  }
  return (await claudeCached()) ?? { ok: false, reason: token === undefined ? "unconfigured" : "expired", windows: [], extras: [] };
}

/* ---------------------------------------------------------------- agy */

interface AgyBucket {
  window?: unknown;
  remaining_fraction?: unknown;
  reset_time?: unknown;
  disabled?: unknown;
}

/** 组名的中文简写。 */
function agyGroupLabel(name: string): string {
  if (/gemini/i.test(name)) return "Gemini";
  if (/claude|gpt/i.test(name)) return "Claude 与 GPT";
  return name;
}

/** `agy usage --json` 的输出 → 圆环窗口（纯函数，测试出口）。圆环画 Gemini 组，其余组写进说明。 */
export function normalizeAgyUsage(value: unknown): CliQuota {
  const groups = (value as { command?: { data?: { groups?: unknown } } } | null)?.command?.data?.groups;
  if (!Array.isArray(groups)) return { ok: false, reason: "parse", windows: [], extras: [] };
  const windowsOf = (buckets: unknown): (CliQuotaWindow & { disabled: boolean })[] =>
    (Array.isArray(buckets) ? (buckets as AgyBucket[]) : []).flatMap((b) => {
      const id = b.window === "5h" ? "fiveHour" : b.window === "weekly" ? "weekly" : undefined;
      if (id === undefined || typeof b.remaining_fraction !== "number") return [];
      return [
        {
          id,
          label: id === "fiveHour" ? "5小时" : "本周",
          percent: clamp((1 - b.remaining_fraction) * 100),
          resetAt: time(b.reset_time),
          disabled: b.disabled === true,
        },
      ];
    });
  const parsed = (groups as { name?: unknown; buckets?: unknown }[]).map((g) => ({
    name: agyGroupLabel(typeof g.name === "string" ? g.name : "?"),
    windows: windowsOf(g.buckets),
  }));
  const main = parsed.find((g) => g.name === "Gemini") ?? parsed[0];
  if (main === undefined || main.windows.length === 0) return { ok: false, reason: "parse", windows: [], extras: [] };
  const extras: string[] = [];
  for (const group of parsed) {
    const live = group.windows.filter((w) => !w.disabled);
    if (group === main) {
      if (parsed.length > 1) extras.push(`圆环为 ${group.name} 组额度`);
      continue;
    }
    const parts = live.map((w) => `${w.label}已用 ${Math.round(w.percent)}%`);
    extras.push(`${group.name}：${parts.length > 0 ? parts.join("，") : "无数据"}`);
  }
  return { ok: true, windows: main.windows.filter((w) => !w.disabled).map(({ disabled: _d, ...w }) => w), extras };
}

/** 定位 agy（DSH_AGY_BIN 可覆盖）。 */
const agyBin = () => process.env["DSH_AGY_BIN"]?.trim() || "agy";

export async function fetchAgyQuota(): Promise<CliQuota> {
  try {
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(agyBin(), ["usage", "--json"], { timeout: 15_000 });
      let out = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        out += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`agy 退出码 ${code}`))));
    });
    return normalizeAgyUsage(JSON.parse(output));
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return { ok: false, reason: missing ? "unconfigured" : "cli", windows: [], extras: [] };
  }
}
