/**
 * 终端会话（宿主半侧）。
 *
 * 侧边栏里的一个会话可以是「终端会话」：中间不显示原生对话，而是 kitty 式的多标签、
 * 分屏终端（浏览器半侧见 `client/terminal/`）。本模块负责：
 *
 * - 建会话：经会话控制器新建一个普通 DSH 会话，补一对空回合让它进侧边栏（空白会话
 *   不进列表，也会被「新建会话」复用），改标题，并记进
 *   `$DSH_HOME/dsh-config/terminal-sessions.json`（这份文件就是「哪些会话是终端」的标记）。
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
import { readPaneProcess } from "./terminal/proc.ts";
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
  exited: boolean;
  /** 热重载时由新模块替换。 */
  hooks: PaneHooks;
}

interface Registry {
  readonly panes: Map<string, PaneRecord>;
}

const REGISTRY_KEY = Symbol.for("dsh-config.terminal.registry.v1");

function registry(): Registry {
  const holder = globalThis as unknown as Record<symbol, Registry | undefined>;
  holder[REGISTRY_KEY] ??= { panes: new Map() };
  return holder[REGISTRY_KEY]!;
}

/* ---------------- 持久化：哪些会话是终端、布局、窗格目录 ---------------- */

interface StoredSession {
  cwd: string;
  createdAt: number;
  layout?: TerminalLayout;
  /** 窗格最近的当前目录：宿主重启后按它重新拉起 shell。 */
  paneCwd?: Record<string, string>;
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
        ...(layout === null ? {} : { layout }),
        ...(raw.paneCwd !== undefined && typeof raw.paneCwd === "object" ? { paneCwd: { ...raw.paneCwd } } : {}),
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

  const makeHooks = (pane: PaneRecord): PaneHooks => ({
    data(data) {
      pane.headless.write(data);
      const now = Date.now();
      if (now - pane.lastInputAt > ECHO_WINDOW_MS) pane.lastOutputAt = now;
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
      const stored = store.sessions[pane.sessionId];
      if (stored?.layout !== undefined && allPaneIds(stored.layout).includes(pane.id)) {
        stored.layout = removePane(stored.layout, pane.id);
        if (stored.paneCwd !== undefined) delete stored.paneCwd[pane.id];
        scheduleSave();
      }
    },
  });
  // 热重载：已在跑的窗格换成本模块的回调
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
      const candidates = [
        from !== null && from !== "" ? await paneCwd(from) : null,
        stored.paneCwd?.[paneId],
        stored.cwd,
        homedir(),
      ];
      let cwd = homedir();
      for (const candidate of candidates) {
        if (await isDirectory(candidate)) {
          cwd = candidate!;
          break;
        }
      }
      try {
        pane = await spawnPane(sessionId, paneId, cwd, cols, rows);
      } catch (error) {
        logger.warn("启动窗格失败：%s", String(error));
        ws.send(JSON.stringify({ t: "err", message: `启动 shell 失败：${String(error)}` } satisfies ServerMessage));
        ws.close(1011, "spawn failed");
        return;
      }
      (stored.paneCwd ??= {})[paneId] = cwd;
      scheduleSave();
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
  const paneInfo = async (sessionId: string, paneId: string): Promise<PaneInfo> => {
    const pane = panes.get(paneId);
    const stored = store.sessions[sessionId];
    if (pane === undefined || pane.exited) {
      return { id: paneId, alive: false, foreground: null, running: false, cwd: stored?.paneCwd?.[paneId] ?? null };
    }
    const proc = await readPaneProcess(pane.pty.pid, pane.shellName);
    if (proc.cwd !== null && stored !== undefined && stored.paneCwd?.[paneId] !== proc.cwd) {
      (stored.paneCwd ??= {})[paneId] = proc.cwd;
      scheduleSave();
    }
    return {
      id: paneId,
      alive: true,
      foreground: proc.foreground,
      running: proc.running,
      cwd: proc.cwd,
      ...(pane.lastOutputAt === undefined ? {} : { lastOutputAt: pane.lastOutputAt }),
      ...(pane.title === undefined || pane.title === "" ? {} : { title: pane.title }),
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
      // 插件卸载 / 热重载：断开浏览器（会自动重连到新模块），进程保留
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
