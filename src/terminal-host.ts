/**
 * 终端会话（宿主半侧）。
 *
 * 侧边栏里的一个会话可以是「终端会话」：中间不显示原生对话，而是 kitty 式的多标签、
 * 分屏终端（浏览器半侧见 `client/terminal/`）。本模块负责：
 *
 * - 建会话：经会话控制器新建一个普通 DSH 会话，补一对空回合让它进侧边栏（空白会话
 *   不进列表，也会被「新建会话」复用），改标题，并记进
 *   `$DSH_HOME/dsh-config/terminal-sessions.json`（这份文件就是「哪些会话是终端」的标记）。
 * - 列表：终端有输出时向会话列表广播「在跑」（与普通会话同样的动画）与最近活动时刻（参与按最近
 *   消息排序，存进 `activityAt`，浏览器打开时重播）。
 * - 窗格进程：每个窗格一个伪终端（DSH 自带的 node-pty），默认 kitty 配置里的 shell，
 *   其次 fish，再次 bash。宿主为每个窗格维护一个无界面终端（@xterm/headless）记住屏幕，
 *   浏览器重连时先收一帧快照再接着收输出，所以刷新页面、切换会话都不打断程序。
 *   进程登记在 globalThis 上，插件热重载时不杀进程，只换回调。
 * - 状态：从 /proc 读每个窗格的前台命令与当前目录（办公室用它决定人设与忙闲）。
 * - 布局：标签与分屏由浏览器决定，存在宿主（同一文件），多个页面打开同一会话时以最后
 *   写入为准。窗格退出时宿主也从布局里摘掉它。
 *
 * 路由（读要求登录 Cookie；写另需 `x-dsh-config: terminal`）：
 * - `GET  /dsh-config/terminal/sessions`：终端会话与各窗格现状；
 * - `GET  /dsh-config/terminal/config`：kitty 快捷键、外观、shell；
 * - `GET|PUT /dsh-config/terminal/layout?session=`：布局；
 * - `POST /dsh-config/terminal/create`：`{ workspaceId? , cwd? }` → `{ sessionId }`；
 * - `POST /dsh-config/terminal/forget`：`{ sessionId }`，结束窗格并去掉终端标记（维护用）；
 * - `GET  /dsh-config/terminal/view.js`：按需加载的 xterm 视图（浏览器 ESM）；
 * - `WS   /dsh-config/terminal/ws?session=&pane=&from=&cols=&rows=`：窗格数据流，见 protocol.ts。
 */

import { constants as fsConstants, realpathSync } from "node:fs";
import { access, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { Context } from "@deepseek-ai/cordis";
import type { WebRoute } from "@deepseek-ai/dsh-host-webserver";
import { Terminal as HeadlessTerminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { allPaneIds, ID_PATTERN, normalizeLayout, removePane, type TerminalLayout } from "./terminal/layout.ts";
import { DEFAULT_MAPPINGS } from "./terminal/keymap.ts";
import { loadKittyConfigText, parseKittyConfig, type KittyConfig } from "./terminal/kitty-config.ts";
import { processStartMs, readPaneProcess, type PaneProcess } from "./terminal/proc.ts";
import { argvSessionId, discoverSessionId, keptArgs, RESUMABLE_AGENTS, resumeCommand, sessionExists, sessionModel, type AgentSession, type ResumableAgent } from "./terminal/agent-session.ts";
import { detectAgentModel, KNOWN_AGENTS, MODEL_AWARE_AGENTS } from "./terminal/agent-model.ts";
import {
  TERMINAL_HEADER,
  TERMINAL_HEADER_VALUE,
  TERMINAL_ROUTE,
  type ClientMessage,
  type PaneInfo,
  type ServerMessage,
  type TerminalConfigResponse,
  type TerminalSessionInfo,
} from "./terminal/protocol.ts";

export const name = "dsh-config-terminal";
export const inject = ["webServer", "sessions", "sessionController", "workspaceRegistry"];

/* ---------------- 运行时依赖：从 DSH 安装目录借 node-pty 与 ws ---------------- */

interface IDisposable {
  dispose(): void;
}
interface IPty {
  readonly pid: number;
  onData(listener: (data: string) => void): IDisposable;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): IDisposable;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
}
interface NodePty {
  spawn(
    file: string,
    args: string[],
    options: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> },
  ): IPty;
}
interface WebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (data: Buffer | string) => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "error", listener: (error: Error) => void): void;
}
interface WebSocketServerLike {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, cb: (ws: WebSocketLike) => void): void;
  close(): void;
}
interface WsModule {
  WebSocketServer: new (options: { noServer: true; maxPayload?: number }) => WebSocketServerLike;
}

/**
 * 插件经 link: 安装，Node 从插件真实路径向上找不到 DSH 的依赖；改从 DSH 安装目录解析。
 * 候选锚点：`$DSH_INSTALL_DIR`、CLI 入口脚本、主模块。
 */
function dshRequire(): NodeJS.Require {
  const real = (path: string | undefined): string | undefined => {
    if (path === undefined || path === "") return undefined;
    try {
      return realpathSync(path);
    } catch {
      return undefined;
    }
  };
  // CLI 入口通常是 npm bin 目录里的符号链接，要先解析到安装目录里的真实文件
  const anchors = [
    process.env["DSH_INSTALL_DIR"] ? join(process.env["DSH_INSTALL_DIR"], "package.json") : undefined,
    real(process.argv[1]),
  ].filter((a): a is string => a !== undefined && a !== "");
  let lastError: unknown;
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor);
      req.resolve("node-pty");
      return req;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`找不到 DSH 自带的 node-pty：${String(lastError)}`);
}

/* ---------------- 进程登记（跨热重载保留） ---------------- */

interface Client {
  readonly ws: WebSocketLike;
  /** 快照发出前到达的输出先攒着。 */
  pending: ServerMessage[] | null;
}

interface PaneHooks {
  data(data: string): void;
  exit(code: number | null): void;
}

interface PaneRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly shellName: string;
  readonly pty: IPty;
  readonly headless: HeadlessTerminal;
  readonly serialize: SerializeAddon;
  readonly clients: Set<Client>;
  cols: number;
  rows: number;
  lastOutputAt?: number;
  lastInputAt: number;
  title?: string;
  /** 最近跑的命令行编程代理与认出的模型（回到提示符后保留）。 */
  agent?: { command: string; model?: string | undefined; effort?: string | undefined };
  /** 在跑的代理进程：pid、启动时刻、认出的会话 id、上次查 id 的时刻（Codex 查库要节流）。 */
  agentProc?: { pid: number; startedAt: number | null; id?: string | undefined; checkedAt: number } | undefined;
  /** 最近一次读 /proc 的结果（定时刷新，状态接口直接用）。 */
  proc?: { at: number; value: PaneProcess };
  exited: boolean;
  /** 热重载时由新模块替换。 */
  hooks: PaneHooks;
}

interface Registry {
  readonly panes: Map<string, PaneRecord>;
  /** 插件正在卸载（DSH 退出或热重载）：这时窗格退出不改布局、不清「要接着跑的代理」。 */
  unloading: boolean;
}

const REGISTRY_KEY = Symbol.for("dsh-config.terminal.registry.v1");

function registry(): Registry {
  const holder = globalThis as unknown as Record<symbol, Registry | undefined>;
  holder[REGISTRY_KEY] ??= { panes: new Map(), unloading: false };
  return holder[REGISTRY_KEY]!;
}

/* ---------------- 持久化：哪些会话是终端、布局、窗格目录 ---------------- */

interface StoredSession {
  cwd: string;
  createdAt: number;
  /** 最近一次有输出（非回显）的时刻：会话列表按它排序（重启、刷新后也保持）。 */
  activityAt?: number;
  layout?: TerminalLayout;
  /** 窗格最近的当前目录：宿主重启后按它重新拉起 shell。 */
  paneCwd?: Record<string, string>;
  /** 窗格里在跑的命令行编程代理与它的会话：宿主重启后在新 shell 里接着跑。 */
  paneAgent?: Record<string, AgentSession>;
}

interface StoreFile {
  version: 1;
  sessions: Record<string, StoredSession>;
}

function dshHome(): string {
  return process.env["DSH_HOME"]?.trim() || join(homedir(), ".dsh");
}

function storePath(): string {
  return join(dshHome(), "dsh-config", "terminal-sessions.json");
}

function validAgents(raw: Record<string, unknown>): Record<string, AgentSession> {
  const out: Record<string, AgentSession> = {};
  for (const [paneId, value] of Object.entries(raw)) {
    if (value === null || typeof value !== "object") continue;
    const v = value as { command?: unknown; id?: unknown; args?: unknown };
    if (typeof v.command !== "string" || !RESUMABLE_AGENTS.has(v.command)) continue;
    const args = Array.isArray(v.args) ? v.args.filter((a): a is string => typeof a === "string") : [];
    out[paneId] = { command: v.command as ResumableAgent, ...(typeof v.id === "string" ? { id: v.id } : {}), args };
  }
  return out;
}

async function loadStore(): Promise<StoreFile> {
  try {
    const parsed = JSON.parse(await readFile(storePath(), "utf8")) as Partial<StoreFile>;
    const sessions: Record<string, StoredSession> = {};
    for (const [id, raw] of Object.entries(parsed.sessions ?? {})) {
      if (raw === null || typeof raw !== "object" || typeof raw.cwd !== "string") continue;
      const layout = raw.layout === undefined ? null : normalizeLayout(raw.layout);
      sessions[id] = {
        cwd: raw.cwd,
        createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0,
        ...(typeof raw.activityAt === "number" ? { activityAt: raw.activityAt } : {}),
        ...(layout === null ? {} : { layout }),
        ...(raw.paneCwd !== undefined && typeof raw.paneCwd === "object" ? { paneCwd: { ...raw.paneCwd } } : {}),
        ...(raw.paneAgent !== undefined && typeof raw.paneAgent === "object" ? { paneAgent: validAgents(raw.paneAgent) } : {}),
      };
    }
    return { version: 1, sessions };
  } catch {
    return { version: 1, sessions: {} };
  }
}

/* ---------------- shell 选择 ---------------- */

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function which(command: string): Promise<string | null> {
  if (command.includes("/")) return (await isExecutable(command)) ? command : null;
  for (const dir of (process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, command);
    if (await isExecutable(candidate)) return candidate;
  }
  return null;
}

/** kitty 的 `shell` 选项 → fish → bash → `$SHELL` → /bin/sh。 */
async function resolveShell(preferred: string | undefined): Promise<string> {
  const candidates = [preferred?.split(/\s+/)[0], "fish", "bash", process.env["SHELL"], "/bin/sh"];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === "") continue;
    const found = await which(candidate);
    if (found !== null) return found;
  }
  return "/bin/sh";
}

async function isDirectory(path: string | null | undefined): Promise<boolean> {
  if (path === null || path === undefined || path === "") return false;
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/* ---------------- HTTP 小工具 ---------------- */

function respondJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage, limit = 256 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > limit) throw new Error("请求体过大");
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
}

/** 浏览器发起的跨站 WebSocket 会带别人的 Origin：只接受与 Host 同源的。 */
function sameOrigin(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

/** 无界面终端当前屏幕及其上方 60 行的文字（认模型用）。 */
function screenLines(term: HeadlessTerminal): string[] {
  const buffer = term.buffer.active;
  const end = Math.min(buffer.length, buffer.baseY + term.rows);
  const lines: string[] = [];
  for (let i = Math.max(0, end - term.rows - 60); i < end; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
  return lines;
}

const clamp = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = Number(value);
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/** 输入后这么久内的输出视为回显，不算「程序在干活」。 */
const ECHO_WINDOW_MS = 500;

interface SessionController {
  create(request: { workspaceId?: string; cwd?: string }): Promise<{ sessionId: string }>;
  resolveAgent(sessionId: string): Promise<{ agent: unknown } | { error: { message?: string } }>;
  rename(request: { sessionId: string; title: string }): Promise<unknown>;
}

interface WorkspaceRegistry {
  create(path: string): Promise<{ id: string; attachSession(sessionId: string): Promise<void> }>;
  get(id: string): { attachSession(sessionId: string): Promise<void> } | undefined;
}

interface LiveSession {
  readonly header: { readonly cwd?: string };
  append(type: string, data: unknown): unknown;
}

export function apply(ctx: Context): void {
  const logger = ctx.logger("dsh-config-terminal");
  const host = ctx as unknown as {
    sessionController: SessionController;
    workspaceRegistry: WorkspaceRegistry;
    sessions: { get(id: string): LiveSession | undefined };
    webServer: {
      register(route: WebRoute): () => void;
      registerUpgrade(route: {
        path: string;
        handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void>;
      }): () => void;
    };
  };
  const req = dshRequire();
  const pty = req("node-pty") as NodePty;
  const { WebSocketServer } = req("ws") as WsModule;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
  const panes = registry().panes;

  /* ----- 持久化 ----- */
  let store: StoreFile = { version: 1, sessions: {} };
  const ready = loadStore().then((loaded) => {
    store = loaded;
  });
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let saving: Promise<void> = Promise.resolve();
  const saveNow = (): Promise<void> => {
    saving = saving.then(async () => {
      const path = storePath();
      await mkdir(join(dshHome(), "dsh-config"), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp`;
      await writeFile(tmp, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
      await rename(tmp, path);
    }).catch((error) => logger.warn("保存终端会话失败：%s", String(error)));
    return saving;
  };
  const scheduleSave = (): void => {
    if (saveTimer !== undefined) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      void saveNow();
    }, 300);
  };

  /* ----- kitty 配置 ----- */
  let configCache: { at: number; value: KittyConfig } | undefined;
  const kittyConfig = async (): Promise<KittyConfig> => {
    if (configCache !== undefined && Date.now() - configCache.at < 5_000) return configCache.value;
    const text = await loadKittyConfigText().catch(() => null);
    const parsed = parseKittyConfig(text ?? "");
    const value: KittyConfig = parsed.mappings.trim() === "" ? { ...parsed, mappings: DEFAULT_MAPPINGS.trim() } : parsed;
    configCache = { at: Date.now(), value };
    return value;
  };

  /* ----- 窗格 ----- */
  const send = (client: Client, message: ServerMessage): void => {
    if (client.pending !== null) {
      client.pending.push(message);
      return;
    }
    if (client.ws.readyState === 1) client.ws.send(JSON.stringify(message));
  };
  const broadcast = (pane: PaneRecord, message: ServerMessage): void => {
    for (const client of pane.clients) send(client, message);
  };

  /* ----- 会话列表：正在输出的动画（running）与按最近输出排序（activity） ----- */
  const emit = (ctx as unknown as { emit(name: string, ...args: unknown[]): void }).emit.bind(ctx);
  /** 正在输出的终端会话 → 停止输出后转空闲的定时器。 */
  const runningSessions = new Map<string, ReturnType<typeof setTimeout>>();
  /** 上次广播 activity 的时刻（节流）。 */
  const activityEmittedAt = new Map<string, number>();
  const ACTIVITY_THROTTLE_MS = 15_000;
  const IDLE_AFTER_MS = 10_000;

  const setRunning = (sessionId: string, running: boolean): void => {
    emit("api-session/status", sessionId, running);
  };
  const emitActivity = (sessionId: string, at: number): void => {
    activityEmittedAt.set(sessionId, at);
    emit("api-session/activity", sessionId, at);
  };

  /** 终端有了非回显输出：列表里显示在跑，按最近输出排序（节流）。 */
  const noteOutput = (sessionId: string, now: number): void => {
    const stored = store.sessions[sessionId];
    if (stored === undefined) return;
    const timer = runningSessions.get(sessionId);
    if (timer === undefined) {
      setRunning(sessionId, true);
      void promoteWorkspace(stored.cwd);
    } else clearTimeout(timer);
    runningSessions.set(
      sessionId,
      setTimeout(() => {
        runningSessions.delete(sessionId);
        setRunning(sessionId, false);
        // 停下时补一次 activity，排序落在最后一次输出的时刻
        const last = store.sessions[sessionId]?.activityAt;
        if (last !== undefined) emitActivity(sessionId, last);
      }, IDLE_AFTER_MS),
    );
    if (now - (activityEmittedAt.get(sessionId) ?? 0) >= ACTIVITY_THROTTLE_MS) emitActivity(sessionId, now);
    if (now - (stored.activityAt ?? 0) >= ACTIVITY_THROTTLE_MS) {
      stored.activityAt = now;
      scheduleSave();
    } else stored.activityAt = now;
  };

  /** 与 session-activity.ts 一致：会话有活动时，所属工作区移到注册表顺序最前。 */
  const promoteWorkspace = async (cwd: string): Promise<void> => {
    const registry = (ctx as unknown as {
      workspaceRegistry?: { resolveByPath(path: string): Promise<{ id: string } | undefined>; list(): { id: string }[]; insertBefore(id: string, beforeId?: string): Promise<unknown> };
    }).workspaceRegistry;
    try {
      const workspace = await registry?.resolveByPath(cwd);
      if (registry === undefined || workspace === undefined) return;
      const ordered = registry.list();
      if (ordered[0]?.id !== workspace.id) await registry.insertBefore(workspace.id, ordered[0]?.id);
    } catch {
      // 工作区顺序只是锦上添花
    }
  };

  /**
   * 浏览器刚打开（或刷新）时，会话列表从宿主读的是普通会话的状态：终端会话既不显示在跑，
   * 排序也只看创建时间。这里把终端的状态重新广播一遍。
   */
  const announce = (): void => {
    for (const [sessionId, stored] of Object.entries(store.sessions)) {
      if (stored.activityAt !== undefined) emitActivity(sessionId, stored.activityAt);
      if (runningSessions.has(sessionId)) setRunning(sessionId, true);
    }
  };

  const makeHooks = (pane: PaneRecord): PaneHooks => ({
    data(data) {
      pane.headless.write(data);
      const now = Date.now();
      if (now - pane.lastInputAt > ECHO_WINDOW_MS) {
        pane.lastOutputAt = now;
        noteOutput(pane.sessionId, now);
      }
      broadcast(pane, { t: "o", d: data });
    },
    exit(code) {
      if (pane.exited) return;
      pane.exited = true;
      broadcast(pane, { t: "exit", code });
      for (const client of pane.clients) client.ws.close(1000, "exit");
      pane.clients.clear();
      panes.delete(pane.id);
      pane.headless.dispose();
      // DSH 退出时进程会一起结束：布局与要接着跑的代理都留着，下次启动按它们恢复
      if (registry().unloading) return;
      const stored = store.sessions[pane.sessionId];
      if (stored?.layout !== undefined && allPaneIds(stored.layout).includes(pane.id)) {
        stored.layout = removePane(stored.layout, pane.id);
        if (stored.paneCwd !== undefined) delete stored.paneCwd[pane.id];
        if (stored.paneAgent !== undefined) delete stored.paneAgent[pane.id];
        scheduleSave();
      }
    },
  });
  // 热重载：已在跑的窗格换成本模块的回调
  registry().unloading = false;
  for (const pane of panes.values()) pane.hooks = makeHooks(pane);

  const spawnPane = async (sessionId: string, paneId: string, cwd: string, cols: number, rows: number): Promise<PaneRecord> => {
    const config = await kittyConfig();
    const shell = await resolveShell(config.shell);
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith("DSH_SESSION") && key !== "ELECTRON_RUN_AS_NODE") env[key] = value;
    }
    Object.assign(env, { TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "dsh-terminal", DSH_TERMINAL_SESSION: sessionId });
    const child = pty.spawn(shell, [], { name: "xterm-256color", cols, rows, cwd, env });
    const headless = new HeadlessTerminal({
      cols,
      rows,
      scrollback: config.appearance.scrollback ?? 5000,
      allowProposedApi: true,
    });
    const serialize = new SerializeAddon();
    headless.loadAddon(serialize as never);
    const pane: PaneRecord = {
      id: paneId,
      sessionId,
      shellName: basename(shell),
      pty: child,
      headless,
      serialize,
      clients: new Set(),
      cols,
      rows,
      lastInputAt: 0,
      exited: false,
      hooks: { data: () => {}, exit: () => {} },
    };
    pane.hooks = makeHooks(pane);
    // 查询应答（光标位置、设备属性……）：有浏览器连着时由浏览器的终端回答，没人连着时由无界面终端代答
    headless.onData((data) => {
      if (pane.clients.size === 0 && !pane.exited) child.write(data);
    });
    headless.onTitleChange((title) => {
      pane.title = title;
    });
    child.onData((data) => pane.hooks.data(data));
    child.onExit(({ exitCode }) => pane.hooks.exit(exitCode));
    panes.set(paneId, pane);
    logger.info("终端窗格 %s 启动：%s（%s）", paneId, shell, cwd);
    return pane;
  };

  const paneCwd = async (paneId: string): Promise<string | null> => {
    const pane = panes.get(paneId);
    if (pane === undefined || pane.exited) return null;
    return (await readPaneProcess(pane.pty.pid, pane.shellName)).cwd;
  };

  const killPane = (pane: PaneRecord): void => {
    try {
      pane.pty.kill("SIGHUP");
    } catch (error) {
      logger.warn("关闭窗格 %s 失败：%s", pane.id, String(error));
    }
  };

  /** 同一窗格同时只拉起一次（浏览器重连与启动时的恢复可能撞在一起）。 */
  const spawning = new Map<string, Promise<PaneRecord>>();

  /**
   * 拉起窗格的 shell（已在跑就直接返回）：目录依次取 from 窗格的当前目录、记下的目录、会话目录、家目录；
   * 记下的「在跑的代理」在新 shell 里接着跑。
   */
  const ensurePane = (sessionId: string, paneId: string, cols: number, rows: number, from?: string): Promise<PaneRecord> => {
    const running = panes.get(paneId);
    if (running !== undefined && !running.exited) return Promise.resolve(running);
    const pending = spawning.get(paneId);
    if (pending !== undefined) return pending;
    const task = (async () => {
      const stored = store.sessions[sessionId];
      if (stored === undefined) throw new Error("不是终端会话");
      const candidates = [from === undefined ? null : await paneCwd(from), stored.paneCwd?.[paneId], stored.cwd, homedir()];
      let cwd = homedir();
      for (const candidate of candidates) {
        if (await isDirectory(candidate)) {
          cwd = candidate!;
          break;
        }
      }
      const pane = await spawnPane(sessionId, paneId, cwd, cols, rows);
      (stored.paneCwd ??= {})[paneId] = cwd;
      scheduleSave();
      const restore = stored.paneAgent?.[paneId];
      if (restore !== undefined) {
        const found = restore.id !== undefined && (await sessionExists(restore.command, restore.id));
        const line = resumeCommand(restore, found);
        await new Promise((resolve) => setTimeout(resolve, 300));
        if (!pane.exited) {
          logger.info("窗格 %s 恢复代理：%s", paneId, line);
          pane.pty.write(`${line}\r`);
        }
      }
      return pane;
    })().finally(() => spawning.delete(paneId));
    spawning.set(paneId, task);
    return task;
  };

  /* ----- WebSocket ----- */
  const attach = async (ws: WebSocketLike, params: URLSearchParams): Promise<void> => {
    await ready;
    const sessionId = params.get("session") ?? "";
    const paneId = params.get("pane") ?? "";
    const stored = store.sessions[sessionId];
    if (stored === undefined || !ID_PATTERN.test(paneId)) {
      ws.close(4404, "not a terminal session");
      return;
    }
    const cols = clamp(params.get("cols"), 2, 1000, 80);
    const rows = clamp(params.get("rows"), 1, 500, 24);
    let pane = panes.get(paneId);
    if (pane !== undefined && pane.sessionId !== sessionId) {
      ws.close(4403, "pane belongs to another session");
      return;
    }
    if (pane === undefined) {
      const from = params.get("from");
      try {
        pane = await ensurePane(sessionId, paneId, cols, rows, from === null || from === "" ? undefined : from);
      } catch (error) {
        logger.warn("启动窗格失败：%s", String(error));
        ws.send(JSON.stringify({ t: "err", message: `启动 shell 失败：${String(error)}` } satisfies ServerMessage));
        ws.close(1011, "spawn failed");
        return;
      }
    } else if (pane.cols !== cols || pane.rows !== rows) {
      pane.cols = cols;
      pane.rows = rows;
      pane.pty.resize(cols, rows);
      pane.headless.resize(cols, rows);
    }
    const record = pane;
    const client: Client = { ws, pending: [] };
    record.clients.add(client);
    // 等无界面终端处理完已收到的输出再拍快照；拍快照之后到的输出在 pending 里补发
    record.headless.write("", () => {
      const pending = client.pending ?? [];
      client.pending = null;
      send(client, { t: "snap", data: record.serialize.serialize(), cols: record.cols, rows: record.rows });
      for (const message of pending) send(client, message);
    });
    ws.on("message", (raw) => {
      let message: ClientMessage;
      try {
        message = JSON.parse(String(raw)) as ClientMessage;
      } catch {
        return;
      }
      if (record.exited) return;
      if (message.t === "i" && typeof message.d === "string") {
        record.lastInputAt = Date.now();
        record.pty.write(message.d);
      } else if (message.t === "r") {
        const c = clamp(message.cols, 2, 1000, record.cols);
        const r = clamp(message.rows, 1, 500, record.rows);
        if (c !== record.cols || r !== record.rows) {
          record.cols = c;
          record.rows = r;
          record.pty.resize(c, r);
          record.headless.resize(c, r);
        }
      } else if (message.t === "close") {
        killPane(record);
      }
    });
    ws.on("close", () => {
      record.clients.delete(client);
    });
    ws.on("error", () => {
      record.clients.delete(client);
    });
  };

  const upgradeRoute = {
    path: `${TERMINAL_ROUTE}/ws`,
    handler: (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (!sameOrigin(request)) {
        socket.destroy();
        return;
      }
      const params = new URL(request.url ?? "/", "http://x").searchParams;
      wss.handleUpgrade(request, socket, head, (ws) => {
        attach(ws, params).catch((error) => {
          logger.warn("终端连接失败：%s", String(error));
          ws.close(1011, "attach failed");
        });
      });
    },
  };

  /* ----- 归档：有活着的窗格就算会话还有活动；带「停止并归档」时结束这些进程 ----- */
  const events = ctx as unknown as {
    on(
      name: "workspace/session-activity",
      listener: (
        request: { sessionId: string },
        next: () => Promise<readonly { kind: string; items?: readonly { id: string; label?: string }[] }[]>,
      ) => Promise<readonly { kind: string; items?: readonly { id: string; label?: string }[] }[]>,
    ): () => void;
    on(name: "workspace/session-stop", listener: (request: { sessionId: string }) => void): () => void;
  };
  const alivePanes = (sessionId: string) => [...panes.values()].filter((p) => p.sessionId === sessionId && !p.exited);
  events.on("workspace/session-activity", async (request, next) => {
    const rest = await next();
    const alive = alivePanes(request.sessionId);
    if (alive.length === 0) return rest;
    // 借用「后台任务」这一类：归档对话框会列出这些终端，并提供「停止并归档」
    return [{ kind: "job", items: alive.map((p) => ({ id: p.id, label: `终端：${p.title || p.shellName}` })) }, ...rest];
  });
  events.on("workspace/session-stop", (request) => {
    for (const pane of alivePanes(request.sessionId)) killPane(pane);
  });

  /* ----- 状态 ----- */
  /**
   * 读一个窗格的现状并更新：前台代理与认出的模型、代理会话（重启后接着跑用）、当前目录。
   * 定时器每 4 秒刷一遍活着的窗格；状态接口用最近一次的结果（太旧才现读）。
   */
  const refreshPane = async (pane: PaneRecord): Promise<PaneProcess> => {
    const proc = await readPaneProcess(pane.pty.pid, pane.shellName);
    pane.proc = { at: Date.now(), value: proc };
    const stored = store.sessions[pane.sessionId];
    const command = proc.running ? proc.foreground : null;
    // 前台是命令行编程代理：记下它，并从屏幕认模型（认不出时保留之前认出的）
    if (command !== null && KNOWN_AGENTS.has(command)) {
      if (pane.agent?.command !== command) pane.agent = { command };
      const found = MODEL_AWARE_AGENTS.has(command) ? detectAgentModel(command, screenLines(pane.headless)) : null;
      if (found !== null) pane.agent = { command, model: found.model, effort: found.effort };
    }
    // 能接着跑的代理：认会话 id，记进存档；回到提示符（或换成别的程序）就不再接着跑
    if (stored !== undefined) {
      if (command !== null && RESUMABLE_AGENTS.has(command) && proc.foregroundPid !== undefined) {
        const agent = command as ResumableAgent;
        const pid = proc.foregroundPid;
        if (pane.agentProc?.pid !== pid) pane.agentProc = { pid, startedAt: await processStartMs(pid), checkedAt: 0 };
        const tracked = pane.agentProc;
        // Codex 查日志库，30 秒一次；另两家读小文件，每次都看（会话中途换了也跟得上）
        if (agent !== "codex" || Date.now() - tracked.checkedAt > 30_000) {
          tracked.checkedAt = Date.now();
          tracked.id = (await discoverSessionId(agent, pid, tracked.startedAt)) ?? tracked.id ?? argvSessionId(agent, proc.argv ?? []);
        }
        // 屏幕上认不出模型（如 Claude 接着跑时信息框已滚走）：读代理自己的会话记录
        if (pane.agent?.command === agent && pane.agent.model === undefined && tracked.id !== undefined) {
          const fromStore = await sessionModel(agent, tracked.id).catch(() => undefined);
          if (fromStore !== undefined) pane.agent = { command: agent, model: fromStore.model, effort: fromStore.effort };
        }
        const next: AgentSession = { command: agent, ...(tracked.id === undefined ? {} : { id: tracked.id }), args: keptArgs(agent, proc.argv ?? []) };
        if (JSON.stringify(stored.paneAgent?.[pane.id]) !== JSON.stringify(next)) {
          (stored.paneAgent ??= {})[pane.id] = next;
          scheduleSave();
        }
      } else if (proc.foreground !== null && stored.paneAgent?.[pane.id] !== undefined) {
        delete stored.paneAgent[pane.id];
        pane.agentProc = undefined;
        scheduleSave();
      }
      if (proc.cwd !== null && stored.paneCwd?.[pane.id] !== proc.cwd) {
        (stored.paneCwd ??= {})[pane.id] = proc.cwd;
        scheduleSave();
      }
    }
    return proc;
  };

  const refreshTimer = setInterval(() => {
    for (const pane of panes.values()) {
      if (!pane.exited) void refreshPane(pane).catch(() => {});
    }
  }, 4_000);

  const paneInfo = async (sessionId: string, paneId: string): Promise<PaneInfo> => {
    const pane = panes.get(paneId);
    const stored = store.sessions[sessionId];
    if (pane === undefined || pane.exited) {
      return { id: paneId, alive: false, foreground: null, running: false, cwd: stored?.paneCwd?.[paneId] ?? null };
    }
    const proc = pane.proc !== undefined && Date.now() - pane.proc.at < 1_500 ? pane.proc.value : await refreshPane(pane);
    const command = proc.running ? proc.foreground : null;
    return {
      id: paneId,
      alive: true,
      foreground: proc.foreground,
      running: proc.running,
      cwd: proc.cwd,
      ...(pane.lastOutputAt === undefined ? {} : { lastOutputAt: pane.lastOutputAt }),
      ...(pane.title === undefined || pane.title === "" ? {} : { title: pane.title }),
      ...(pane.agent === undefined
        ? {}
        : { agent: { ...pane.agent, running: command !== null && command === pane.agent.command } }),
    };
  };

  const sessionInfo = async (id: string, stored: StoredSession): Promise<TerminalSessionInfo> => ({
    id,
    cwd: stored.cwd,
    createdAt: stored.createdAt,
    panes: await Promise.all((stored.layout === undefined ? [] : allPaneIds(stored.layout)).map((paneId) => paneInfo(id, paneId))),
  });

  /* ----- 建会话 ----- */
  const createSession = async (input: { workspaceId?: string; cwd?: string }): Promise<string> => {
    const controller = host.sessionController;
    // 会话要挂在工作区下才进侧边栏：只给了目录时找到（或建）该目录的工作区
    let workspaceId = input.workspaceId;
    if (workspaceId === undefined && input.cwd !== undefined) workspaceId = (await host.workspaceRegistry.create(input.cwd)).id;
    const { sessionId } = await controller.create(workspaceId !== undefined ? { workspaceId } : {});
    const resolved = await controller.resolveAgent(sessionId);
    if ("error" in resolved) throw new Error(resolved.error.message ?? "无法载入新会话");
    const session = host.sessions.get(sessionId);
    if (session === undefined) throw new Error("新会话没有载入");
    // 空白会话（还没有回合）不进侧边栏列表，还会被「新建会话」复用：补一对空回合
    session.append("turn/start", { turn: 1 });
    session.append("turn/end", { turn: 1, reason: { kind: "completed" } });
    const cwd = session.header.cwd ?? input.cwd ?? homedir();
    store.sessions[sessionId] = { cwd, createdAt: Date.now() };
    await saveNow();
    await controller.rename({ sessionId, title: `终端 · ${basename(cwd) || cwd}` }).catch((error) => {
      logger.warn("终端会话改名失败：%s", String(error));
    });
    return sessionId;
  };

  /* ----- 路由 ----- */
  const viewFile = fileURLToPath(new URL("./terminal-view.js", import.meta.url));
  const writeAllowed = (request: IncomingMessage) => request.headers[TERMINAL_HEADER] === TERMINAL_HEADER_VALUE;

  const route: WebRoute = {
    kind: "prefix",
    path: TERMINAL_ROUTE,
    handler: async (request, response) => {
      const url = new URL(request.url ?? "/", "http://x");
      const sub = url.pathname.slice(TERMINAL_ROUTE.length);
      try {
        await ready;
        if (sub === "/sessions" && request.method === "GET") {
          if (url.searchParams.get("announce") === "1") announce();
          const sessions = await Promise.all(Object.entries(store.sessions).map(([id, s]) => sessionInfo(id, s)));
          respondJson(response, 200, { ok: true, sessions });
          return;
        }
        if (sub === "/config" && request.method === "GET") {
          const config = await kittyConfig();
          const body: TerminalConfigResponse = {
            ok: true,
            mappings: config.mappings,
            appearance: config.appearance,
            shell: await resolveShell(config.shell),
          };
          respondJson(response, 200, body);
          return;
        }
        if (sub === "/layout") {
          const sessionId = url.searchParams.get("session") ?? "";
          const stored = store.sessions[sessionId];
          if (stored === undefined) {
            respondJson(response, 404, { ok: false, error: "不是终端会话" });
            return;
          }
          if (request.method === "GET") {
            respondJson(response, 200, { ok: true, layout: stored.layout ?? null, cwd: stored.cwd });
            return;
          }
          if (request.method === "PUT") {
            if (!writeAllowed(request)) {
              respondJson(response, 403, { ok: false, error: "forbidden" });
              return;
            }
            const layout = normalizeLayout(await readJson(request));
            if (layout === null) {
              respondJson(response, 400, { ok: false, error: "布局无效" });
              return;
            }
            stored.layout = layout;
            // 不在布局里的窗格：关掉进程、忘掉目录
            const keep = new Set(allPaneIds(layout));
            for (const pane of panes.values()) if (pane.sessionId === sessionId && !keep.has(pane.id)) killPane(pane);
            if (stored.paneCwd !== undefined) {
              for (const paneId of Object.keys(stored.paneCwd)) if (!keep.has(paneId)) delete stored.paneCwd[paneId];
            }
            scheduleSave();
            respondJson(response, 200, { ok: true });
            return;
          }
        }
        if (sub === "/create" && request.method === "POST") {
          if (!writeAllowed(request)) {
            respondJson(response, 403, { ok: false, error: "forbidden" });
            return;
          }
          const body = ((await readJson(request)) ?? {}) as { workspaceId?: unknown; cwd?: unknown };
          const input: { workspaceId?: string; cwd?: string } = {};
          if (typeof body.workspaceId === "string" && body.workspaceId !== "") input.workspaceId = body.workspaceId;
          else if (typeof body.cwd === "string" && body.cwd !== "") input.cwd = body.cwd;
          const sessionId = await createSession(input);
          respondJson(response, 200, { ok: true, sessionId });
          return;
        }
        if (sub === "/forget" && request.method === "POST") {
          // 维护用：结束会话的所有窗格并去掉终端标记（会话本身保留，变回普通会话）
          if (!writeAllowed(request)) {
            respondJson(response, 403, { ok: false, error: "forbidden" });
            return;
          }
          const body = ((await readJson(request)) ?? {}) as { sessionId?: unknown };
          const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
          if (store.sessions[sessionId] === undefined) {
            respondJson(response, 404, { ok: false, error: "不是终端会话" });
            return;
          }
          for (const pane of alivePanes(sessionId)) killPane(pane);
          delete store.sessions[sessionId];
          await saveNow();
          respondJson(response, 200, { ok: true });
          return;
        }
        if (sub === "/view.js" && request.method === "GET") {
          const info = await stat(viewFile);
          const etag = `"${info.mtimeMs.toString(36)}-${info.size.toString(36)}"`;
          if (request.headers["if-none-match"] === etag) {
            response.writeHead(304, { etag, "cache-control": "no-cache" }).end();
            return;
          }
          response.writeHead(200, {
            "cache-control": "no-cache",
            "content-type": "text/javascript; charset=utf-8",
            "x-content-type-options": "nosniff",
            etag,
          });
          response.end(await readFile(viewFile));
          return;
        }
        respondJson(response, 404, { ok: false, error: "not found" });
      } catch (error) {
        logger.warn("终端接口 %s 出错：%s", sub, String(error));
        if (!response.headersSent) respondJson(response, 500, { ok: false, error: String(error) });
        else response.end();
      }
    },
  };
  ctx.effect(() => host.webServer.register(route), "dsh-config: terminal API");
  ctx.effect(() => host.webServer.registerUpgrade(upgradeRoute), "dsh-config: terminal stream");
  ctx.effect(
    () => () => {
      // 插件卸载 / 热重载：断开浏览器（会自动重连到新模块），进程保留；之后的窗格退出不改存档
      registry().unloading = true;
      for (const [sessionId, timer] of runningSessions) {
        clearTimeout(timer);
        setRunning(sessionId, false);
      }
      runningSessions.clear();
      clearInterval(refreshTimer);
      for (const pane of panes.values()) {
        for (const client of pane.clients) client.ws.close(1012, "reload");
        pane.clients.clear();
      }
      wss.close();
      if (saveTimer !== undefined) {
        clearTimeout(saveTimer);
        void saveNow();
      }
    },
    "dsh-config: terminal",
  );
}
