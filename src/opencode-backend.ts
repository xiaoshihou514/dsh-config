/**
 * OpenCode v2 后端桥：拉起并复用 `opencode serve`（v2 API），供模型 adapter
 * 与可选的 `/opencode/*` 调试代理共用。
 *
 * v2 的 serve 不再提供 v1 的匿名 `/session`、`/event` API，而是：
 *  - API 前缀 `/api`（`/api/session`、`/api/event`、`/api/model`…）；
 *  - HTTP Basic 认证，用户名固定 `opencode`，密码由 serve 生成或由
 *    `OPENCODE_SERVER_PASSWORD` 指定；
 *  - 同一进程同时提供 Web UI，未匹配的路径会回落到 SPA。
 *
 * 为了让 dsh 重启后仍能复用上一次拉起的 serve，密码保存在
 * `~/.cache/dsh-opencode/password`（0600），并在 spawn 时通过
 * `OPENCODE_SERVER_PASSWORD` 传给 serve。若 4097 已被别的服务占用（例如
 * 密码未知的旧 serve），就顺延到 4098、4099…，不杀用户进程。
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { readdir, readFile, readlink } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import type {} from "@deepseek-ai/dsh-host-webserver";

export const name = "dsh-config-opencode-backend";
export const inject = ["webServer"];

const HOST = "127.0.0.1";
const ROUTE = "/opencode";
const DEFAULT_CANDIDATE_PORTS = [4097, 4098, 4099, 4100, 4101];
const HEALTH_TIMEOUT_MS = 1_500;
const READY_TIMEOUT_MS = 30_000;
const PASSWORD_FILE = join(homedir(), ".cache", "dsh-opencode", "password");

/** hop-by-hop 头不能转发（RFC 7230 §6.1）。 */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function opencodeBin(): string {
  const local = join(homedir(), ".opencode", "bin", "opencode");
  return existsSync(local) ? local : "opencode";
}

function origin(port: number): string {
  return `http://${HOST}:${port}`;
}

/** 候选端口；`DSH_OPENCODE_PORTS` 仅供测试注入（逗号分隔）。 */
function candidatePorts(): number[] {
  const raw = process.env.DSH_OPENCODE_PORTS;
  if (raw === undefined || raw === "") return DEFAULT_CANDIDATE_PORTS;
  const parsed = raw
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((port) => Number.isInteger(port) && port > 0);
  return parsed.length === 0 ? DEFAULT_CANDIDATE_PORTS : parsed;
}

let passwordCache: string | undefined;

/** serve 的 Basic 密码：优先环境变量，其次持久化文件，最后生成。 */
export function backendPassword(): string {
  if (passwordCache !== undefined) return passwordCache;
  const fromEnv = process.env.OPENCODE_SERVER_PASSWORD;
  if (fromEnv !== undefined && fromEnv !== "") {
    passwordCache = fromEnv;
    return passwordCache;
  }
  try {
    const saved = readFileSync(PASSWORD_FILE, "utf8").trim();
    if (saved !== "") {
      passwordCache = saved;
      return passwordCache;
    }
  } catch {
    // 首次运行：下面生成。
  }
  const created = randomBytes(32).toString("base64url");
  try {
    mkdirSync(dirname(PASSWORD_FILE), { recursive: true });
    writeFileSync(PASSWORD_FILE, created, { mode: 0o600 });
    chmodSync(PASSWORD_FILE, 0o600);
  } catch {
    // 只读 HOME 等：密码仍在本进程内有效。
  }
  passwordCache = created;
  return passwordCache;
}

export function backendAuthHeader(): string {
  return `Basic ${Buffer.from(`opencode:${backendPassword()}`).toString("base64")}`;
}

let active: { origin: string; port: number } | undefined;

/* ---------------- 按需拉起、闲置回收 ----------------
 * serve 连同它拉起的插件进程（如 codegraph）常驻要占三四百兆内存，而免费模型不常用：
 * 只在真正要用时拉起，闲置 IDLE_MS 且没有进行中的请求就结束它，下次用时再拉起
 * （opencode 的会话存在磁盘上，重新拉起后照样能接着用）。 */
let IDLE_MS = 15 * 60_000;
let lastUse = 0;
let inflight = 0;

/** 标记一次使用（刷新闲置计时）。 */
export function touchBackend(): void {
  lastUse = Date.now();
}

/** 进行中的请求期间不回收；返回释放函数。 */
export function holdBackend(): () => void {
  inflight++;
  touchBackend();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    inflight--;
    touchBackend();
  };
}

/** 在 port 上监听的进程 pid（读 /proc/net/tcp* 找 socket inode，再找持有它的进程）。 */
async function listenerPid(port: number): Promise<number | undefined> {
  const hex = port.toString(16).toUpperCase().padStart(4, "0");
  const inodes = new Set<string>();
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    const text = await readFile(table, "utf8").catch(() => "");
    for (const line of text.split("\n").slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length > 9 && cols[1]?.endsWith(`:${hex}`) && cols[3] === "0A") inodes.add(cols[9]!);
    }
  }
  if (inodes.size === 0) return undefined;
  for (const entry of await readdir("/proc").catch(() => [] as string[])) {
    if (!/^\d+$/.test(entry)) continue;
    const fds = await readdir(`/proc/${entry}/fd`).catch(() => [] as string[]);
    for (const fd of fds) {
      const target = await readlink(`/proc/${entry}/fd/${fd}`).catch(() => "");
      const match = /^socket:\[(\d+)\]$/.exec(target);
      if (match !== null && inodes.has(match[1]!)) return Number(entry);
    }
  }
  return undefined;
}

/** 结束当前的 serve（连同它的子进程组）；只结束确认是 `opencode serve` 的进程。 */
async function stopBackend(): Promise<boolean> {
  const current = active;
  if (current === undefined) return false;
  const pid = await listenerPid(current.port);
  if (pid === undefined) return false;
  const cmdline = (await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")).split("\0");
  if (!cmdline.some((arg) => /opencode/.test(arg)) || !cmdline.includes("serve")) return false;
  active = undefined;
  booting = undefined;
  try {
    // detached 拉起的 serve 自成进程组：连同插件子进程一起结束
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return false;
    }
  }
  return true;
}

/** 闲置检查（apply 里每分钟一次）。 */
async function reapIdle(log: (message: string) => void): Promise<void> {
  if (active === undefined || booting === undefined || inflight > 0) return;
  if (IDLE_MS === 0 || Date.now() - lastUse < IDLE_MS) return;
  if (await stopBackend()) log(`opencode serve 闲置 ${IDLE_MS / 60_000} 分钟，已结束（下次用时再拉起）`);
}

/** 当前后端地址；仅可在 `ensureBackend()` 成功之后调用。 */
export function backendBaseUrl(): string {
  if (active === undefined) throw new Error("opencode backend is not ready");
  return active.origin;
}

type PortState = "ready" | "busy" | "down";

/** `ready`：密码匹配的 v2 serve；`busy`：端口有别的服务；`down`：无人监听。 */
async function probe(port: number): Promise<PortState> {
  try {
    const response = await fetch(`${origin(port)}/api/session?limit=1`, {
      headers: { authorization: backendAuthHeader() },
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    return response.ok ? "ready" : "busy";
  } catch {
    return "down";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spawnServer(port: number): void {
  spawn(opencodeBin(), ["serve", "--port", String(port), "--hostname", HOST], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, OPENCODE_SERVER_PASSWORD: backendPassword() },
  }).unref();
}

let booting: Promise<void> | undefined;

/**
 * 确保有一个可认证的 v2 serve（进程级单例）：先复用候选端口上密码匹配的
 * 实例，否则从第一个空闲端口拉起。全部失败时抛错，调用方决定如何呈现。
 */
export function ensureBackend(): Promise<void> {
  touchBackend();
  booting ??= (async () => {
    for (const port of candidatePorts()) {
      const state = await probe(port);
      if (state === "ready") {
        active = { origin: origin(port), port };
        return;
      }
      if (state === "busy") continue;
      spawnServer(port);
      const deadline = Date.now() + READY_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if ((await probe(port)) === "ready") {
          active = { origin: origin(port), port };
          return;
        }
        await sleep(300);
      }
    }
    throw new Error(
      "opencode v2 backend unavailable: install opencode or start `opencode serve`",
    );
  })().catch((error: unknown) => {
    // 允许下一次请求重试（比如用户刚刚安装/启动了 opencode）。
    booting = undefined;
    throw error;
  });
  return booting;
}

function upstreamHeaders(
  headers: IncomingMessage["headers"],
  extra: OutgoingHttpHeaders,
  port: number,
): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower)) continue;
    // 只代理 opencode 自己的请求；浏览器 cookie/dsh 鉴权头与 serve 无关。
    if (lower === "cookie" || lower === "authorization") continue;
    out[key] = value;
  }
  Object.assign(out, extra);
  out.host = `${HOST}:${port}`;
  return out;
}

function proxyRequest(request: IncomingMessage, response: ServerResponse): void {
  if (active === undefined) {
    response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    response.end("opencode backend unavailable");
    return;
  }
  forwardTo(
    { host: HOST, port: active.port, route: ROUTE, prefix: "/api" },
    request,
    response,
    { authorization: backendAuthHeader() },
  );
}

/**
 * 把 `/opencode/*` 转发到 upstream（导出以便单测真实流式行为）。
 * `prefix` 用于补上 v2 的 `/api`；`extraHeaders` 注入 Basic 认证。
 */
export function forwardTo(
  upstreamTarget: { host: string; port: number; route: string; prefix?: string },
  request: IncomingMessage,
  response: ServerResponse,
  extraHeaders: OutgoingHttpHeaders = {},
): void {
  const url = new URL(request.url ?? "/", "http://x");
  const tail = url.pathname.slice(upstreamTarget.route.length) || "/";
  const path = `${upstreamTarget.prefix ?? ""}${tail}${url.search}`;
  const upstream = httpRequest(
    {
      host: upstreamTarget.host,
      port: upstreamTarget.port,
      method: request.method,
      path,
      headers: upstreamHeaders(request.headers, extraHeaders, upstreamTarget.port),
    },
    (incoming) => {
      const headers: OutgoingHttpHeaders = {};
      for (const [key, value] of Object.entries(incoming.headers)) {
        if (value === undefined) continue;
        if (HOP_BY_HOP.has(key.toLowerCase())) continue;
        headers[key] = value;
      }
      response.writeHead(incoming.statusCode ?? 502, headers);
      // SSE 必须立刻把响应头交给浏览器，否则 EventSource 会一直等 body。
      response.flushHeaders();
      incoming.pipe(response);
    },
  );

  upstream.on("error", () => {
    if (!response.headersSent) {
      response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
      response.end("opencode backend unavailable");
      return;
    }
    response.destroy();
  });

  // 浏览器关闭面板 / 切走时终止上游长连接（尤其是 /event）。
  response.on("close", () => {
    if (!response.writableEnded) upstream.destroy();
  });

  if (request.method === "GET" || request.method === "HEAD") {
    upstream.end();
  } else {
    request.pipe(upstream);
  }
}

export const Config = z.object({
  /** opencode serve 闲置多少分钟后结束（下次用时再拉起）；0 表示不回收。 */
  idleMinutes: z.number().min(0).default(15),
});

export function apply(ctx: Context, config: { idleMinutes?: number } = {}): void {
  IDLE_MS = (config.idleMinutes ?? 15) * 60_000;
  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: "prefix",
        path: ROUTE,
        handler: async (request, response) => {
          const release = holdBackend();
          response.on("close", release);
          try {
            await ensureBackend();
          } catch {
            release();
            response.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
            response.end("opencode backend unavailable");
            return;
          }
          proxyRequest(request, response);
        },
      }),
    "dsh-config: opencode backend proxy",
  );
  // 不再启动时就拉起 serve；但之前（上一个模块实例或上次 DSH）拉起的还在跑的话，认领它，
  // 让闲置回收能管到它
  void (async () => {
    if (active !== undefined) return;
    for (const port of candidatePorts()) {
      if ((await probe(port)) === "ready") {
        active = { origin: origin(port), port };
        booting = Promise.resolve();
        touchBackend();
        return;
      }
    }
  })();
  const logger = ctx.logger("dsh-config-opencode-backend");
  const timer = setInterval(() => void reapIdle((message) => logger.info(message)), 60_000);
  ctx.effect(() => () => clearInterval(timer), "dsh-config: opencode idle reaper");
}
