/**
 * 终端会话（宿主半侧）。
 *
 * 侧边栏里的一个会话可以是「终端会话」：中间不显示原生对话，而是 kitty 式的多标签、
 * 分屏终端（浏览器半侧见 `client/terminal/`）。本模块负责：
 *
 * - 建会话：经会话控制器新建一个普通 DSH 会话，记一对空回合让它进侧边栏（DSH 只把有过回合的
 *   会话放进列表，没有别的正规办法），改标题，并记进
 *   `$DSH_HOME/dsh-config/terminal-sessions.json`（这份文件就是「哪些会话是终端」的标记）。
 * - 列表：终端有输出时向会话列表广播「在跑」与最近活动时刻（与普通会话同样的动画与排序；
 *   DSH 没有给第三方报告活动的接口，这里借用会话控制器的两个事件，浏览器打开时重播）。
 * - 窗格进程：每个窗格一个伪终端，经 DSH 的 `ctx.subprocess.spawnTerminal()` 拉起（在 systemd
 *   scope 里，结束时连同后台子进程一起收拾），默认 kitty 配置里的 shell，其次 fish，再次 bash。
 *   宿主为每个窗格维护一个无界面终端（@xterm/headless）记住屏幕，浏览器重连时先收一帧快照再接着
 *   收输出，所以刷新页面、切换会话都不打断程序。窗格句柄登记在 globalThis 上，插件热重载时不杀
 *   进程，只换回调（进程归 subprocess 服务所有，与本插件的生命周期无关）。
 * - 状态：从 /proc 读每个窗格的前台命令与当前目录（办公室用它决定人设与忙闲）。
 * - 布局：标签与分屏由浏览器决定，存在宿主（同一文件），多个页面打开同一会话时以最后
 *   写入为准。窗格退出时宿主也从布局里摘掉它。
 *
 * 浏览器经 Remote 服务 `dshTerminal` 调用：watch（终端会话与窗格现状推送流）、config、layout、
 * saveLayout、create、forget、attach（窗格双工流：下行快照与输出，上行输入、改尺寸、关闭）。
 * 按需加载的 xterm 视图脚本挂在连接层的 `/api/dsh-config/terminal-view.js`（只给本机所有者）。
 */

import { constants as fsConstants } from "node:fs";
import { access, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StringDecoder } from "node:string_decoder";
import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import type { SubprocessRuntime, SubprocessTerminalHandle } from "@deepseek-ai/dsh-subprocess";
import { Remote, RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { Changes } from "./remote/changes.ts";
import { NS } from "./remote/contribution.ts";
import { ownerOnly } from "./remote/owner.ts";
import { PushQueue } from "./remote/queue.ts";
import { plain } from "./remote/json.ts";
import { registerScript } from "./remote/script-route.ts";
import { Terminal as HeadlessTerminal } from "@xterm/headless";
import { SerializeAddon } from "@xterm/addon-serialize";
import { addTab, allPaneIds, ID_PATTERN, initialLayout, newId, normalizeLayout, removePane, type TerminalLayout } from "./terminal/layout.ts";
import { AgyInstance, type AgyProc } from "./agy/instance.ts";
import { AgyManager } from "./agy/manager.ts";
import { DEFAULT_MEMORY_CONFIG, processMemory, readSystemMemory, type MemoryConfig } from "./agy/memory.ts";
import { lastAgyStep, readAgySteps } from "./agy/conversation.ts";
import { classifyAgyScreen } from "./agy/screen.ts";
import { handbackNotice, handedBackUpTo, renderAgySteps, summaryRoute, writeHandoff } from "./agy/handoff.ts";
import { createUserMessage, LlmError } from "@deepseek-ai/dsh-llm";
import type { GenerateOptions, StreamChunk } from "@deepseek-ai/dsh-llm";
import type { PreStepDecision } from "@deepseek-ai/dsh-agent";
import { AGY_PROVIDER, AgyTuiAdapter } from "./agy/provider.ts";
import { bridgePreamble, contentText, newCallId, startToolBridge, type BridgeInfo, type BridgeTool } from "./agy/tool-bridge.ts";
import { DEFAULT_MAPPINGS } from "./terminal/keymap.ts";
import { loadKittyConfigText, parseKittyConfig, type KittyConfig } from "./terminal/kitty-config.ts";
import { processStartMs, readPaneProcess, type PaneProcess } from "./terminal/proc.ts";
import { argvSessionId, discoverSessionId, keptArgs, RESUMABLE_AGENTS, resumeCommand, sessionExists, sessionModel, type AgentSession, type ResumableAgent } from "./terminal/agent-session.ts";
import { detectAgentModel, KNOWN_AGENTS, MODEL_AWARE_AGENTS } from "./terminal/agent-model.ts";
import {

  type ClientMessage,
  type PaneInfo,
  type ServerMessage,
  type TerminalConfigResponse,
  type TerminalLayoutResponse,
  type TerminalSessionInfo,
} from "./terminal/protocol.ts";

export const name = "dsh-config-terminal";
export const inject = ["sessions", "sessionController", "workspaceRegistry", "subprocess", "connection"];

/* ---------------- 进程登记（跨热重载保留） ---------------- */

interface Client {
  readonly queue: PushQueue<ServerMessage>;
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
  /** subprocess 服务给的伪终端句柄（进程归该服务所有）。 */
  readonly term: SubprocessTerminalHandle;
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
  /** 受管的 agy 窗格：所属 DSH 会话。进程退出不摘布局、不发退出消息（调度会接回）。 */
  managed?: string | undefined;
  startedAt?: number | undefined;
}

interface Registry {
  readonly panes: Map<string, PaneRecord>;
  /** 插件正在卸载（DSH 退出或热重载）：这时窗格退出不改布局、不清「要接着跑的代理」。 */
  unloading: boolean;
}

const REGISTRY_KEY = Symbol.for("dsh-config.terminal.registry.v2");

function registry(): Registry {
  const holder = globalThis as unknown as Record<symbol, Registry | undefined>;
  holder[REGISTRY_KEY] ??= { panes: new Map(), unloading: false };
  return holder[REGISTRY_KEY]!;
}

/** 插件卸载后到新模块接手前用的回调：只记屏幕、记退出，不碰任何服务。 */
function detachedHooks(pane: PaneRecord): PaneHooks {
  return {
    data(data) {
      pane.headless.write(data);
    },
    exit() {
      pane.exited = true;
      registry().panes.delete(pane.id);
    },
  };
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
  /** 由 agy-tui 模型驱动的会话：受管 agy 窗格与它的会话 id、模型。 */
  agy?: { paneId: string; conversationId?: string | undefined; model?: string | undefined };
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

function validAgy(value: unknown): StoredSession["agy"] {
  if (value === null || typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v["paneId"] !== "string" || !ID_PATTERN.test(v["paneId"])) return undefined;
  return {
    paneId: v["paneId"],
    ...(typeof v["conversationId"] === "string" && /^[\w-]{8,64}$/.test(v["conversationId"]) ? { conversationId: v["conversationId"] } : {}),
    ...(typeof v["model"] === "string" ? { model: v["model"] } : {}),
  };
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
        ...(validAgy(raw.agy) === undefined ? {} : { agy: validAgy(raw.agy)! }),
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

declare module "@deepseek-ai/cordis" {
  interface Context {
    [NS.terminal]: TerminalRemote;
  }
}

declare module "@deepseek-ai/dsh-typert-protocol" {
  interface RemoteErrorDetailsMap {
    "dshTerminal/not-terminal": Record<string, never>;
    "dshTerminal/bad-layout": Record<string, never>;
  }
}

interface TerminalImpl {
  watch(signal: AbortSignal): Promise<AsyncIterable<readonly TerminalSessionInfo[]>>;
  config(): Promise<TerminalConfigResponse>;
  layout(sessionId: string): Promise<TerminalLayoutResponse>;
  saveLayout(sessionId: string, layout: unknown): Promise<void>;
  create(target: { workspaceId?: unknown; cwd?: unknown } | null): Promise<string>;
  forget(sessionId: string): Promise<boolean>;
  attach(
    sessionId: string,
    paneId: string,
    from: string | null,
    cols: number,
    rows: number,
    input: AsyncIterable<ClientMessage>,
    signal: AbortSignal,
  ): AsyncIterable<ServerMessage>;
}

/** 终端会话的 Remote 服务（只给本机所有者：shell 以本机用户身份运行）。 */
export class TerminalRemote extends TypertRemoteService {
  constructor(
    ctx: Context,
    private readonly impl: TerminalImpl,
  ) {
    super(ctx, NS.terminal);
  }

  /** 终端会话与各窗格现状：先推一份，之后有变化就推。 */
  @Remote({ mode: "stream" })
  async *watch(signal: AbortSignal): AsyncIterable<readonly TerminalSessionInfo[]> {
    ownerOnly(this.ctx);
    yield* await this.impl.watch(signal);
  }

  /** kitty 快捷键、外观、shell。 */
  @Remote
  async config(signal: AbortSignal): Promise<TerminalConfigResponse> {
    signal.throwIfAborted();
    ownerOnly(this.ctx);
    return plain(await this.impl.config());
  }

  @Remote
  async layout(sessionId: string, signal: AbortSignal): Promise<TerminalLayoutResponse> {
    signal.throwIfAborted();
    ownerOnly(this.ctx);
    return plain(await this.impl.layout(sessionId));
  }

  @Remote
  async saveLayout(sessionId: string, layout: unknown, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    ownerOnly(this.ctx);
    await this.impl.saveLayout(sessionId, layout);
  }

  /** 新建终端会话：`{ workspaceId }` 或 `{ cwd }`，返回会话 id。 */
  @Remote
  async create(target: { workspaceId?: unknown; cwd?: unknown } | null, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    ownerOnly(this.ctx);
    return this.impl.create(target);
  }

  /** 维护用：结束会话的所有窗格并去掉终端标记。 */
  @Remote
  async forget(sessionId: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    ownerOnly(this.ctx);
    return this.impl.forget(sessionId);
  }

  /**
   * 窗格双工流：下行先一帧快照，再是输出、退出；上行是输入、改尺寸、关闭。
   * 窗格还没有进程时按 from（继承目录的窗格）拉起。
   */
  @Remote({ mode: "stream" })
  attach(sessionId: string, paneId: string, from: string | null, cols: number, rows: number, signal: AbortSignal): AsyncIterable<ServerMessage> {
    ownerOnly(this.ctx);
    const invocation = (this.ctx as unknown as { invocation: { uplink<T>(): AsyncIterable<T> } }).invocation;
    return this.impl.attach(sessionId, paneId, from, clamp(cols, 2, 1000, 80), clamp(rows, 1, 500, 24), invocation.uplink<ClientMessage>(), signal);
  }
}

export const Config = z.object({
  /** 反重力（agy-tui）单进程软上限（GiB）：空闲且启动超过宽限期后才重启。 */
  agySoftLimitGiB: z.number().min(0.1).default(1.8),
  /** 单进程硬上限（GiB）：正在干活也重启并补「继续」。 */
  agyHardLimitGiB: z.number().min(1).default(3),
  /** 启动后多少分钟内不因软上限重启。 */
  agyStartGraceMinutes: z.number().min(0).default(10),
  /** 全机可用内存低于多少（GiB）算紧张：不再拉起新的 agy，停掉空闲的。 */
  agyTightAvailableGiB: z.number().min(0.2).default(2),
  /** 全机可用内存低于多少（GiB）（且交换也紧或压力大）算危急：连正在干活的也暂停。 */
  agyCriticalAvailableGiB: z.number().min(0.1).default(0.8),
  /** 最多同时跑几个受管 agy。 */
  agyMaxInstances: z.number().min(1).max(32).default(10),
  /** 受管 agy 的终端里展开工具细节（命令输出、改动对比）。 */
  agyExpandTools: z.boolean().default(true),
  /** 终端停止输出多少秒后，侧边栏的转圈动画变回空闲。 */
  idleAfterSeconds: z.number().min(1).default(10),
  /** 列表「最近活动」时刻最快多少秒推进一次（广播与落盘的节流）。 */
  activityThrottleSeconds: z.number().min(1).default(15),
});

interface TerminalHostConfig {
  idleAfterSeconds?: number;
  activityThrottleSeconds?: number;
  agySoftLimitGiB?: number;
  agyHardLimitGiB?: number;
  agyStartGraceMinutes?: number;
  agyTightAvailableGiB?: number;
  agyCriticalAvailableGiB?: number;
  agyMaxInstances?: number;
  agyExpandTools?: boolean;
}

function memoryConfig(config: TerminalHostConfig): Partial<MemoryConfig> {
  const G = 1024 ** 3;
  const out: Partial<MemoryConfig> = {};
  if (config.agySoftLimitGiB !== undefined) out.softLimitBytes = config.agySoftLimitGiB * G;
  if (config.agyHardLimitGiB !== undefined) out.hardLimitBytes = config.agyHardLimitGiB * G;
  if (config.agyStartGraceMinutes !== undefined) out.startGraceMs = config.agyStartGraceMinutes * 60_000;
  if (config.agyTightAvailableGiB !== undefined) out.tightAvailableBytes = config.agyTightAvailableGiB * G;
  if (config.agyCriticalAvailableGiB !== undefined) out.criticalAvailableBytes = config.agyCriticalAvailableGiB * G;
  if (config.agyMaxInstances !== undefined) out.maxInstances = config.agyMaxInstances;
  return out;
}

export function apply(ctx: Context, config: TerminalHostConfig = {}): void {
  const logger = ctx.logger("dsh-config-terminal");
  const host = ctx as unknown as {
    sessionController: SessionController;
    workspaceRegistry: WorkspaceRegistry;
    sessions: { get(id: string): LiveSession | undefined };
    subprocess: SubprocessRuntime;
  };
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
    client.queue.push(message);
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
  const ACTIVITY_THROTTLE_MS = (config.activityThrottleSeconds ?? 15) * 1000;
  const IDLE_AFTER_MS = (config.idleAfterSeconds ?? 10) * 1000;

  const setRunning = (sessionId: string, running: boolean): void => {
    try {
      emit("api-session/status", sessionId, running);
    } catch {
      // 上下文已失效（插件卸载中）
    }
  };
  const emitActivity = (sessionId: string, at: number): void => {
    activityEmittedAt.set(sessionId, at);
    try {
      emit("api-session/activity", sessionId, at);
    } catch {
      // 同上
    }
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
    try {
      // 读服务也放在 try 里：插件卸载后上下文失效，读服务会同步抛错
      const registry = (ctx as unknown as {
        workspaceRegistry?: { resolveByPath(path: string): Promise<{ id: string } | undefined>; list(): { id: string }[]; insertBefore(id: string, beforeId?: string): Promise<unknown> };
      }).workspaceRegistry;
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
        // 受管 agy 的会话在跑由 DSH 自己的回合状态表示，这里不再广播
        if (pane.managed !== undefined) {
          broadcast(pane, { t: "o", d: data });
          return;
        }
        // 输出回调来自子进程的数据事件：这里抛错会成为未捕获异常、让整个 DSH 退出，必须兜住
        try {
          noteOutput(pane.sessionId, now);
        } catch (error) {
          logger.warn("终端活动广播失败：%s", String(error));
        }
      }
      broadcast(pane, { t: "o", d: data });
    },
    exit(code) {
      if (pane.exited) return;
      pane.exited = true;
      if (pane.managed !== undefined) {
        // 受管 agy：不发退出（浏览器会把窗格从布局里删掉），断开后浏览器重连会看到「已停止」提示
        for (const client of pane.clients) client.queue.end();
        pane.clients.clear();
        panes.delete(pane.id);
        pane.headless.dispose();
        return;
      }
      broadcast(pane, { t: "exit", code });
      for (const client of pane.clients) client.queue.end();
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

  const spawnPane = async (
    sessionId: string,
    paneId: string,
    cwd: string,
    cols: number,
    rows: number,
    command?: readonly string[],
    extraEnv?: Record<string, string>,
  ): Promise<PaneRecord> => {
    const config = await kittyConfig();
    const shell = command?.[0] ?? (await resolveShell(config.shell));
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !key.startsWith("DSH_SESSION") && key !== "ELECTRON_RUN_AS_NODE") env[key] = value;
    }
    Object.assign(env, { TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "dsh-terminal", DSH_TERMINAL_SESSION: sessionId });
    if (command !== undefined) Object.assign(env, { AGY_WRAP_DISABLE: "1", __AGY_WRAPPED: "1" }, extraEnv ?? {});
    const term = await host.subprocess.spawnTerminal({
      argv: command === undefined ? [shell] : [...command],
      cwd,
      env,
      cols,
      rows,
      terminalType: "xterm-256color",
      shellActivity: false,
      graceMs: 2_000,
    });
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
      startedAt: Date.now(),
      shellName: basename(shell),
      term,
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
      if (pane.clients.size === 0 && !pane.exited) void term.write(data).catch(() => {});
    });
    headless.onTitleChange((title) => {
      pane.title = title;
    });
    // 输出必须一直读（有背压：没人读时 shell 会卡在写输出上）
    const decoder = new StringDecoder("utf8");
    term.output.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (text !== "") pane.hooks.data(text);
    });
    void term.done.then(
      (outcome) => pane.hooks.exit((outcome as { exitCode?: number | null }).exitCode ?? null),
      () => pane.hooks.exit(null),
    );
    panes.set(paneId, pane);
    logger.info("终端窗格 %s 启动：%s（%s）", paneId, shell, cwd);
    return pane;
  };

  const paneCwd = async (paneId: string): Promise<string | null> => {
    const pane = panes.get(paneId);
    if (pane === undefined || pane.exited) return null;
    return (await readPaneProcess(pane.term.pid, pane.shellName)).cwd;
  };

  const killPane = (pane: PaneRecord): void => {
    pane.term.terminate().catch((error: unknown) => logger.warn("关闭窗格 %s 失败：%s", pane.id, String(error)));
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
          void pane.term.write(`${line}\r`).catch(() => {});
        }
      }
      return pane;
    })().finally(() => spawning.delete(paneId));
    spawning.set(paneId, task);
    return task;
  };

  /* ----- 窗格数据流（Remote attach） ----- */
  const resizePane = (pane: PaneRecord, cols: number, rows: number): void => {
    if (cols === pane.cols && rows === pane.rows) return;
    pane.cols = cols;
    pane.rows = rows;
    void pane.term.resize(cols, rows).catch(() => {});
    pane.headless.resize(cols, rows);
  };

  /** 接上一个窗格：先推快照再推输出；上行的输入、改尺寸、关闭交给 handle。 */
  async function* attachPane(
    sessionId: string,
    paneId: string,
    from: string | null,
    cols: number,
    rows: number,
    input: AsyncIterable<ClientMessage>,
    signal: AbortSignal,
  ): AsyncIterable<ServerMessage> {
    await ready;
    if (store.sessions[sessionId] === undefined || !ID_PATTERN.test(paneId)) {
      throw new RemoteError("dshTerminal/not-terminal", "不是终端会话", {});
    }
    let pane = panes.get(paneId);
    if (pane !== undefined && pane.sessionId !== sessionId) {
      throw new RemoteError("dshTerminal/not-terminal", "窗格属于别的会话", {});
    }
    // 受管 agy 窗格没在跑：不由浏览器拉起（调度决定），先显示说明，等它起来后结束本次连接让浏览器重连
    if ((pane === undefined || pane.exited) && store.sessions[sessionId]?.agy?.paneId === paneId) {
      const note = agyHost.instances.get(sessionId)?.note ?? "";
      yield {
        t: "snap",
        data: `\x1b[2J\x1b[H\x1b[90m反重力（agy）当前没有运行${note === "" ? "" : `：${note}`}。\r\n有新消息时会自动接回原会话。\x1b[0m\r\n`,
        cols,
        rows,
      };
      await new Promise<void>((resolve) => {
        const done = () => {
          agyStartWaiters.get(paneId)?.delete(done);
          signal.removeEventListener("abort", done);
          resolve();
        };
        let set = agyStartWaiters.get(paneId);
        if (set === undefined) agyStartWaiters.set(paneId, (set = new Set()));
        set.add(done);
        signal.addEventListener("abort", done, { once: true });
      });
      return;
    }
    if (pane === undefined || pane.exited) {
      try {
        pane = await ensurePane(sessionId, paneId, cols, rows, from === null || from === "" ? undefined : from);
      } catch (error) {
        logger.warn("启动窗格失败：%s", String(error));
        yield { t: "err", message: `启动 shell 失败：${String(error)}` };
        return;
      }
    } else resizePane(pane, cols, rows);
    const record = pane;
    const client: Client = { queue: new PushQueue<ServerMessage>(), pending: [] };
    record.clients.add(client);
    // 等无界面终端处理完已收到的输出再拍快照；拍快照之后到的输出在 pending 里补发
    record.headless.write("", () => {
      const pending = client.pending ?? [];
      client.pending = null;
      client.queue.push({ t: "snap", data: record.serialize.serialize(), cols: record.cols, rows: record.rows });
      for (const message of pending) client.queue.push(message);
    });
    void (async () => {
      try {
        for await (const message of input) {
          if (record.exited) break;
          if (message.t === "i" && typeof message.d === "string") {
            record.lastInputAt = Date.now();
            void record.term.write(message.d).catch(() => {});
          } else if (message.t === "r") {
            resizePane(record, clamp(message.cols, 2, 1000, record.cols), clamp(message.rows, 1, 500, record.rows));
          } else if (message.t === "close") killPane(record);
        }
      } catch {
        // 浏览器断开：下行也随之结束
      }
    })();
    try {
      yield* client.queue.drain(signal);
    } finally {
      record.clients.delete(client);
    }
  }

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
    const proc = await readPaneProcess(pane.term.pid, pane.shellName);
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

  // 定时刷新活着的窗格；现状有变化就推给订阅的浏览器（watch）
  const refreshTimer = setInterval(() => {
    void (async () => {
      await Promise.all([...panes.values()].filter((p) => !p.exited).map((p) => refreshPane(p).catch(() => {})));
      await publish();
    })();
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
    ...(stored.agy === undefined ? {} : { agy: true }),
    panes: await Promise.all((stored.layout === undefined ? [] : allPaneIds(stored.layout)).map((paneId) => paneInfo(id, paneId))),
  });

  let current: readonly TerminalSessionInfo[] = [];
  let currentJson = "[]";
  const changes = new Changes<readonly TerminalSessionInfo[]>(() => current);
  /** 重算全部终端会话的现状；变了就推送。 */
  const publish = async (): Promise<void> => {
    await ready;
    const next = await Promise.all(Object.entries(store.sessions).map(([id, s]) => sessionInfo(id, s)));
    const json = JSON.stringify(next);
    if (json === currentJson) return;
    current = JSON.parse(json) as TerminalSessionInfo[];
    currentJson = json;
    changes.bump();
  };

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

  /* ----- 受管反重力（agy-tui 模型） ----- */
  const agyStartWaiters = new Map<string, Set<() => void>>();
  const procOf = (pane: PaneRecord): AgyProc => ({
    pid: pane.term.pid,
    startedAt: pane.startedAt ?? Date.now(),
    exited: () => pane.exited,
    write: async (data) => {
      await pane.term.write(data);
    },
    screen: () => {
      const buffer = pane.headless.buffer.active;
      const lines: string[] = [];
      for (let i = buffer.baseY; i < buffer.baseY + pane.headless.rows; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
      return lines;
    },
    stop: () => pane.term.terminate(),
  });
  const agyHost = {
    instances: new Map<string, AgyInstance>(),
  };
  const agyManager = new AgyManager(
    { readSystem: readSystemMemory, memoryOf: processMemory, log: (m) => logger.info("agy %s", m), now: () => Date.now() },
    { ...DEFAULT_MEMORY_CONFIG, ...memoryConfig(config) },
  );

  /** 这个 DSH 会话的受管 agy（没有就建：会话标成终端会话，布局里放一个 agy 窗格）。 */
  const agyFor = async (ownerId: string): Promise<AgyInstance> => {
    await ready;
    const existing = agyHost.instances.get(ownerId);
    if (existing !== undefined) return existing;
    let stored = store.sessions[ownerId];
    if (stored === undefined) {
      const cwd = (host.sessions.get(ownerId) as { header?: { cwd?: string } } | undefined)?.header?.cwd ?? homedir();
      const paneId = newId("p");
      stored = store.sessions[ownerId] = { cwd, createdAt: Date.now(), layout: initialLayout(paneId), agy: { paneId } };
      await saveNow();
      void publish();
    }
    const entry = (stored.agy ??= { paneId: newId("p") });
    const owner = stored;
    const instance = new AgyInstance(
      {
        launch: async (argv) => {
          // 布局里没有这个窗格（被关掉了）：放回最前面的新标签
          if (owner.layout === undefined || !allPaneIds(owner.layout).includes(entry.paneId)) {
            owner.layout = owner.layout === undefined ? initialLayout(entry.paneId) : addTab(owner.layout, entry.paneId, newId("t"));
            scheduleSave();
          }
          const cwd = (await isDirectory(owner.cwd)) ? owner.cwd : homedir();
          const bridgeEnv: Record<string, string> =
            bridge === undefined
              ? {}
              : {
                  DSH_AGY_SESSION: ownerId,
                  DSH_TOOL_SOCKET: bridge.socket,
                  DSH_TOOL_TOKEN: bridge.token,
                  PATH: `${dirname(bridge.cli)}${delimiter}${process.env["PATH"] ?? ""}`,
                };
          const pane = await spawnPane(ownerId, entry.paneId, cwd, 120, 40, ["agy", ...argv], bridgeEnv);
          pane.managed = ownerId;
          for (const wake of [...(agyStartWaiters.get(entry.paneId) ?? [])]) wake();
          void publish();
          return procOf(pane);
        },
        discoverConversation: (pid, startedAt) => discoverSessionId("agy", pid, startedAt),
        readSteps: (id, after) => readAgySteps(id, after),
        admit: (i) => agyManager.admit(i),
        persist: (id) => {
          entry.conversationId = id;
          scheduleSave();
        },
        log: (m) => logger.info("agy %s", m),
        now: () => Date.now(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      },
      { id: ownerId, model: entry.model, conversationId: entry.conversationId, expandTools: config.agyExpandTools ?? true },
    );
    // 热重载：窗格还在跑就接上
    const alive = panes.get(entry.paneId);
    if (alive !== undefined && !alive.exited) {
      alive.managed = ownerId;
      instance.proc = procOf(alive);
      instance.state = "idle";
    }
    agyHost.instances.set(ownerId, instance);
    agyManager.add(instance);
    return instance;
  };

  const agyRunner = {
    status: (ownerId: string) => agyHost.instances.get(ownerId)?.note,
    summarize: (options: GenerateOptions): AsyncIterable<StreamChunk> => {
      const get = (service: string) => (ctx as unknown as { get(name: string): unknown }).get(service);
      const route = summaryRoute(
        (get("agentDefaultModel") as { currentSelection(): { provider: string; model: string } } | undefined)?.currentSelection(),
        options.messages,
      );
      if (route === undefined) {
        throw new LlmError("反重力不能写历史摘要，也没有别的模型可用：请把默认模型设成非反重力的，再重试", "INVALID_REQUEST");
      }
      const { reasoningEffort: _effort, ...rest } = options;
      return (get("llm") as { stream(options: GenerateOptions): AsyncIterable<StreamChunk> }).stream({ ...rest, ...route });
    },
    run: async (ownerId: string, model: string, text: string, signal: AbortSignal | undefined, preface: (newConversation: boolean) => Promise<string>) => {
      const instance = await agyFor(ownerId);
      if (instance.model !== model) {
        // 换模型：空闲时停掉，下次按新模型接回原会话
        instance.model = model;
        const entry = store.sessions[ownerId]?.agy;
        if (entry !== undefined) entry.model = model;
        scheduleSave();
        if (instance.running && instance.state !== "busy") await instance.stop("换模型");
      }
      // 新的 agy 会话：第一条消息前附上 DSH 协作说明（怎么用 dsh-tool）；中途接手的再附上没参与过的对话
      const fresh = instance.conversationId === undefined;
      const intro = await preface(fresh);
      const turn = instance.send(`${fresh && bridge !== undefined ? bridgePreamble(bridge, ownerId) : ""}${intro}${text}`);
      if (signal === undefined) return turn;
      return await new Promise<Awaited<typeof turn>>((resolve, reject) => {
        const abort = () => {
          // 取消：在 agy 里按 Esc 停下这一轮
          void instance.proc?.write("\x1b").catch(() => {});
          reject(new Error("aborted"));
        };
        if (signal.aborted) return abort();
        signal.addEventListener("abort", abort, { once: true });
        turn.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
      });
    },
  };
  const llm = (ctx as unknown as { get(name: string): unknown }).get("llm") as
    | { registerAdapter(providers: string[], adapter: unknown): () => void }
    | undefined;
  if (llm !== undefined) {
    ctx.effect(() => llm.registerAdapter([AGY_PROVIDER], new AgyTuiAdapter(agyRunner)), "dsh-config: agy-tui provider");
  }
  // 从 agy 换到其他模型：把 agy 做过的操作导出，告诉接手的模型去哪里读
  ctx.on("agent/pre-step", async ({ agent, step, signal, modelSelection }, next): Promise<PreStepDecision> => {
    const decision = await next();
    if (decision.kind === "reject" || decision.messages.length === 0 || signal.aborted || modelSelection.provider === AGY_PROVIDER) return decision;
    const conversationId = store.sessions[agent.id]?.agy?.conversationId;
    if (conversationId === undefined) return decision;
    const switched = agent.session.requestHeader()?.config.provider === AGY_PROVIDER;
    // 换过来的那一步必看；之后每轮开头再看一次（agy 的后台任务可能还在自己接着做）
    if (!switched && step !== 1) return decision;
    try {
      if (switched) await parkAgy(agent.id);
      const last = lastAgyStep(conversationId);
      const from = handedBackUpTo(agent.session.snapshotEvents(), conversationId);
      if (last === undefined || last <= from) return decision;
      const steps = readAgySteps(conversationId, from) ?? [];
      const rendered = renderAgySteps(steps);
      if (rendered.actions === 0) return decision;
      const file = await writeHandoff(agent.id, "反重力做过的操作", rendered.text);
      signal.throwIfAborted();
      const upto = steps.reduce((m, s) => Math.max(m, s.idx), from);
      return {
        kind: "enter",
        messages: [
          ...decision.messages,
          createUserMessage({
            content: [{ type: "text", text: handbackNotice(file, rendered) }],
            source: { kind: "agy-handoff", form: "notice", summary: `反重力的 ${rendered.actions} 次操作已导出`, conversationId, upto },
          }),
        ],
      };
    } catch (error) {
      if (signal.aborted) throw error;
      logger.warn("导出反重力的操作记录失败：%s", String(error));
      return decision;
    }
  });
  /** 换走之后停掉空闲的 agy，免得两个模型同时干活；还有后台任务在跑就留着。 */
  const parkAgy = async (ownerId: string): Promise<void> => {
    const instance = agyHost.instances.get(ownerId);
    if (instance?.proc === undefined || instance.state === "busy" || classifyAgyScreen(instance.proc.screen()) !== "idle") return;
    await instance.stop("已换成其他模型");
  };
  // agy 调 DSH 工具的桥（dsh-tool 命令行 + 本机套接字）
  let bridge: BridgeInfo | undefined;
  const services = ctx as unknown as {
    get(name: string): unknown;
  };
  type ToolsLike = {
    getAll(scope?: unknown): readonly BridgeTool[];
    execute(input: unknown): Promise<{ results: readonly { result: { isError: boolean; content: { type: string; text?: string }[] } }[] }>;
  };
  type AgentsLike = { get(id: string): unknown };
  void startToolBridge({
    tools: (sessionId) => {
      const agent = (services.get("agents") as AgentsLike | undefined)?.get(sessionId);
      const tools = services.get("tools") as ToolsLike | undefined;
      if (agent === undefined || tools === undefined) return undefined;
      return tools.getAll(agent).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
    },
    call: async (sessionId, name, args, signal) => {
      const agent = (services.get("agents") as AgentsLike | undefined)?.get(sessionId);
      const tools = services.get("tools") as ToolsLike | undefined;
      if (agent === undefined || tools === undefined) return { isError: true, text: "会话的智能体不在运行" };
      const batch = await tools.execute({
        calls: [{ type: "tool-call", id: newCallId(), name, arguments: JSON.stringify(args) }],
        signal,
        agent,
      });
      const result = batch.results[0]?.result;
      return result === undefined ? { isError: true, text: "没有结果" } : { isError: result.isError, text: contentText(result.content) };
    },
    log: (m) => logger.info("%s", m),
  }).then(
    (started) => {
      bridge = started.info;
      try {
        ctx.effect(() => () => void started.close(), "dsh-config: agy tool bridge");
      } catch {
        // 插件已经在卸载：直接关掉
        bridge = undefined;
        void started.close();
      }
    },
    (error: unknown) => logger.warn("agy 工具桥启动失败：%s", String(error)),
  );

  const agyTimer = setInterval(() => void agyManager.tick(), 5_000);
  ctx.effect(
    () => () => {
      clearInterval(agyTimer);
      agyManager.close();
    },
    "dsh-config: agy scheduler",
  );

  /* ----- Remote 服务 ----- */
  new TerminalRemote(ctx, {
    watch: async (signal) => {
      await publish();
      // 新打开的页面：把终端会话的「在跑」与最近活动时刻重新广播给会话列表
      announce();
      return changes.watch(signal);
    },
    config: async () => {
      const config = await kittyConfig();
      return { ok: true, mappings: config.mappings, appearance: config.appearance, shell: await resolveShell(config.shell) };
    },
    layout: async (sessionId) => {
      await ready;
      const stored = store.sessions[sessionId];
      if (stored === undefined) throw new RemoteError("dshTerminal/not-terminal", "不是终端会话", {});
      return { ok: true, layout: stored.layout ?? null, cwd: stored.cwd };
    },
    saveLayout: async (sessionId, raw) => {
      await ready;
      const stored = store.sessions[sessionId];
      if (stored === undefined) throw new RemoteError("dshTerminal/not-terminal", "不是终端会话", {});
      const layout = normalizeLayout(raw);
      if (layout === null) throw new RemoteError("dshTerminal/bad-layout", "布局无效", {});
      stored.layout = layout;
      // 不在布局里的窗格：关掉进程、忘掉目录
      const keep = new Set(allPaneIds(layout));
      for (const pane of panes.values()) if (pane.sessionId === sessionId && !keep.has(pane.id)) killPane(pane);
      if (stored.paneCwd !== undefined) {
        for (const paneId of Object.keys(stored.paneCwd)) if (!keep.has(paneId)) delete stored.paneCwd[paneId];
      }
      scheduleSave();
      void publish();
    },
    create: async (target) => {
      await ready;
      const input: { workspaceId?: string; cwd?: string } = {};
      if (typeof target?.workspaceId === "string" && target.workspaceId !== "") input.workspaceId = target.workspaceId;
      else if (typeof target?.cwd === "string" && target.cwd !== "") input.cwd = target.cwd;
      const sessionId = await createSession(input);
      void publish();
      return sessionId;
    },
    forget: async (sessionId) => {
      // 维护用：结束会话的所有窗格并去掉终端标记（会话本身保留，变回普通会话）
      await ready;
      if (store.sessions[sessionId] === undefined) return false;
      for (const pane of alivePanes(sessionId)) killPane(pane);
      delete store.sessions[sessionId];
      await saveNow();
      void publish();
      return true;
    },
    attach: attachPane,
  });

  /* ----- 按需加载的 xterm 视图（浏览器 ESM） ----- */
  registerScript(ctx, "terminal-view.js", fileURLToPath(new URL("./terminal-view.js", import.meta.url)), (m) => logger.warn(m));
  ctx.effect(
    () => () => {
      // 插件卸载 / 热重载：断开浏览器（会自动重连到新模块），进程保留；之后的窗格退出不改存档
      registry().unloading = true;
      // 卸载后到新模块接手前，窗格输出只记进屏幕，不再碰本模块（已失效）的上下文
      for (const pane of panes.values()) pane.hooks = detachedHooks(pane);
      for (const [sessionId, timer] of runningSessions) {
        clearTimeout(timer);
        setRunning(sessionId, false);
      }
      runningSessions.clear();
      clearInterval(refreshTimer);
      for (const pane of panes.values()) {
        // 断开浏览器（会自动重新订阅到新模块）
        for (const client of pane.clients) client.queue.end();
        pane.clients.clear();
      }
      if (saveTimer !== undefined) {
        clearTimeout(saveTimer);
        void saveNow();
      }
    },
    "dsh-config: terminal",
  );
}
