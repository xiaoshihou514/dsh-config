/**
 * 终端会话（浏览器半侧）的数据：哪些会话是终端、各窗格现状、kitty 配置、布局读写、新建。
 *
 * 会话与窗格现状经 Remote 流 dshTerminal.watch 推来（有变化才推），终端视图和办公室共用这一份。
 */

import { useSyncExternalStore } from "react";
import type { TerminalLayout } from "../../terminal/layout.ts";
import {
  TERMINAL_ROUTE,
  type TerminalConfigResponse,
  type TerminalLayoutResponse,
  type TerminalSessionInfo,
} from "../../terminal/protocol.ts";
import { NS } from "../../remote/contribution.ts";
import { remoteApi, subscribe } from "../remote.ts";

export interface TerminalSnapshot {
  /** 至少成功取到过一次。 */
  readonly loaded: boolean;
  readonly byId: ReadonlyMap<string, TerminalSessionInfo>;
}

let snapshot: TerminalSnapshot = { loaded: false, byId: new Map() };
const listeners = new Set<() => void>();
let unsubscribe: (() => void) | undefined;

function publish(next: TerminalSnapshot): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

export function subscribeTerminals(listener: () => void): () => void {
  listeners.add(listener);
  unsubscribe ??= subscribe(NS.terminal, "terminal sessions", (api, signal) => api.dshTerminal.watch(signal), (sessions) => {
    publish({ loaded: true, byId: new Map(sessions.map((s) => [s.id, s])) });
  });
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      unsubscribe?.();
      unsubscribe = undefined;
    }
  };
}

export function terminalSnapshot(): TerminalSnapshot {
  return snapshot;
}

/** 订阅终端会话（选择器结果需可用 Object.is 比较，或自行保证引用稳定）。 */
export function useTerminals<T>(select: (snapshot: TerminalSnapshot) => T): T {
  return useSyncExternalStore(subscribeTerminals, () => select(snapshot), () => select(snapshot));
}

/** 新建后在宿主推送前就认作终端会话（视图不必等）。 */
export function rememberTerminal(info: TerminalSessionInfo): void {
  if (snapshot.byId.has(info.id)) return;
  const byId = new Map(snapshot.byId);
  byId.set(info.id, info);
  publish({ loaded: snapshot.loaded, byId });
}

function terminalApi() {
  const api = remoteApi(NS.terminal);
  if (api === undefined) throw new Error("终端服务未加载");
  return api.dshTerminal;
}

async function unwrap<T>(result: Promise<{ ok: true; value: T } | { ok: false; error: { message: string } }>, what: string): Promise<T> {
  const settled = await result;
  if (!settled.ok) throw new Error(`${what}：${settled.error.message}`);
  return settled.value;
}

let configPromise: Promise<TerminalConfigResponse> | undefined;

/** kitty 配置（一个页面只取一次；失败下次再取）。 */
export function loadTerminalConfig(): Promise<TerminalConfigResponse> {
  configPromise ??= unwrap(terminalApi().config(), "读取终端配置失败").catch((error: unknown) => {
    configPromise = undefined;
    throw error;
  });
  return configPromise;
}

export function loadLayout(sessionId: string): Promise<TerminalLayoutResponse> {
  return unwrap(terminalApi().layout(sessionId), "读取终端布局失败");
}

export async function saveLayout(sessionId: string, layout: TerminalLayout): Promise<void> {
  await unwrap(terminalApi().saveLayout(sessionId, layout), "保存终端布局失败");
}

/** 新建终端会话：宿主建好会话并标记，返回会话 id。 */
export async function createTerminalSession(target: { workspaceId?: string; cwd?: string }): Promise<string> {
  const sessionId = await unwrap(terminalApi().create(target), "新建终端会话失败");
  rememberTerminal({ id: sessionId, cwd: target.cwd ?? "", createdAt: Date.now(), panes: [] });
  return sessionId;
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
