/**
 * 终端会话（浏览器半侧）的数据：哪些会话是终端、各窗格现状、kitty 配置、布局读写、新建。
 *
 * 会话列表 3 秒轮询一次（页面隐藏时 15 秒），终端视图和办公室共用这一份。
 */

import { useSyncExternalStore } from "react";
import type { TerminalLayout } from "../../terminal/layout.ts";
import {
  TERMINAL_HEADER,
  TERMINAL_HEADER_VALUE,
  TERMINAL_ROUTE,
  type TerminalConfigResponse,
  type TerminalLayoutResponse,
  type TerminalSessionInfo,
} from "../../terminal/protocol.ts";

export interface TerminalSnapshot {
  /** 至少成功取到过一次。 */
  readonly loaded: boolean;
  readonly byId: ReadonlyMap<string, TerminalSessionInfo>;
}

let snapshot: TerminalSnapshot = { loaded: false, byId: new Map() };
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
let inflight: Promise<void> | undefined;
/** 本页请宿主重播终端状态的次数：前两次轮询都请求（第一次时会话列表可能还没载入）。 */
let announced = 0;

function publish(next: TerminalSnapshot): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

/** 同样的会话与窗格状态不重发，免得订阅者白白重渲染。 */
function sameSessions(a: ReadonlyMap<string, TerminalSessionInfo>, b: ReadonlyMap<string, TerminalSessionInfo>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, info] of a) {
    const other = b.get(id);
    if (other === undefined || JSON.stringify(other) !== JSON.stringify(info)) return false;
  }
  return true;
}

/** 立即取一次（新建会话后、首次挂载时调用）。 */
export function refreshTerminals(): Promise<void> {
  inflight ??= (async () => {
    try {
      // 本页头两次取：请宿主把终端会话的「在跑」与最近活动时刻重新广播给会话列表
      const response = await fetch(`${TERMINAL_ROUTE}/sessions${announced < 2 ? "?announce=1" : ""}`, { cache: "no-store" });
      if (response.ok) announced++;
      if (!response.ok) return;
      const body = (await response.json()) as { ok: boolean; sessions?: TerminalSessionInfo[] };
      if (!body.ok || !Array.isArray(body.sessions)) return;
      const byId = new Map(body.sessions.map((s) => [s.id, s]));
      if (!snapshot.loaded || !sameSessions(snapshot.byId, byId)) publish({ loaded: true, byId });
    } catch {
      // 宿主没装终端模块或网络中断：保持上一次的结果
    } finally {
      inflight = undefined;
    }
  })();
  return inflight;
}

function schedule(): void {
  clearTimeout(timer);
  const delay = typeof document !== "undefined" && document.visibilityState === "hidden" ? 15_000 : 3_000;
  timer = setTimeout(() => {
    void refreshTerminals().finally(() => {
      if (listeners.size > 0) schedule();
    });
  }, delay);
}

export function subscribeTerminals(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    void refreshTerminals();
    schedule();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) clearTimeout(timer);
  };
}

export function terminalSnapshot(): TerminalSnapshot {
  return snapshot;
}

/** 订阅终端会话（选择器结果需可用 Object.is 比较，或自行保证引用稳定）。 */
export function useTerminals<T>(select: (snapshot: TerminalSnapshot) => T): T {
  return useSyncExternalStore(subscribeTerminals, () => select(snapshot), () => select(snapshot));
}

/** 新建后在下一次轮询前就认作终端会话（视图不必等）。 */
export function rememberTerminal(info: TerminalSessionInfo): void {
  if (snapshot.byId.has(info.id)) return;
  const byId = new Map(snapshot.byId);
  byId.set(info.id, info);
  publish({ loaded: snapshot.loaded, byId });
}

const writeHeaders = { "content-type": "application/json", [TERMINAL_HEADER]: TERMINAL_HEADER_VALUE };

let configPromise: Promise<TerminalConfigResponse> | undefined;

/** kitty 配置（一个页面只取一次；失败下次再取）。 */
export function loadTerminalConfig(): Promise<TerminalConfigResponse> {
  configPromise ??= fetch(`${TERMINAL_ROUTE}/config`, { cache: "no-store" })
    .then(async (response) => {
      if (!response.ok) throw new Error(`读取终端配置失败：HTTP ${response.status}`);
      return (await response.json()) as TerminalConfigResponse;
    })
    .catch((error: unknown) => {
      configPromise = undefined;
      throw error;
    });
  return configPromise;
}

export async function loadLayout(sessionId: string): Promise<TerminalLayoutResponse> {
  const response = await fetch(`${TERMINAL_ROUTE}/layout?session=${encodeURIComponent(sessionId)}`, { cache: "no-store" });
  if (!response.ok) throw new Error(`读取终端布局失败：HTTP ${response.status}`);
  return (await response.json()) as TerminalLayoutResponse;
}

export async function saveLayout(sessionId: string, layout: TerminalLayout): Promise<void> {
  const response = await fetch(`${TERMINAL_ROUTE}/layout?session=${encodeURIComponent(sessionId)}`, {
    method: "PUT",
    headers: writeHeaders,
    body: JSON.stringify(layout),
  });
  if (!response.ok) throw new Error(`保存终端布局失败：HTTP ${response.status}`);
}

/** 新建终端会话：宿主建好会话并标记，返回会话 id。 */
export async function createTerminalSession(target: { workspaceId?: string; cwd?: string }): Promise<string> {
  const response = await fetch(`${TERMINAL_ROUTE}/create`, {
    method: "POST",
    headers: writeHeaders,
    body: JSON.stringify(target),
  });
  const body = (await response.json().catch(() => ({}))) as { ok?: boolean; sessionId?: string; error?: string };
  if (!response.ok || body.ok !== true || typeof body.sessionId !== "string") {
    throw new Error(body.error ?? `新建终端会话失败：HTTP ${response.status}`);
  }
  rememberTerminal({ id: body.sessionId, cwd: target.cwd ?? "", createdAt: Date.now(), panes: [] });
  void refreshTerminals();
  return body.sessionId;
}

/** 按需加载的 xterm 视图模块（宿主路由提供的浏览器 ESM）。 */
export type TerminalViewModule = typeof import("../../terminal-view/index.ts");

let viewPromise: Promise<TerminalViewModule> | undefined;

export function loadTerminalView(): Promise<TerminalViewModule> {
  const url: string = `${TERMINAL_ROUTE}/view.js`;
  viewPromise ??= (import(/* @vite-ignore */ url) as Promise<TerminalViewModule>).catch((error: unknown) => {
    viewPromise = undefined;
    throw error;
  });
  return viewPromise;
}
