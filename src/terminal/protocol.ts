/** 终端会话：宿主与浏览器之间的路由、消息与数据形状。 */

import type { TerminalLayout } from "./layout.ts";
import type { TerminalAppearance } from "./kitty-config.ts";

export const TERMINAL_ROUTE = "/dsh-config/terminal";
/** 写操作要求的请求头（防跨站请求）。 */
export const TERMINAL_HEADER = "x-dsh-config";
export const TERMINAL_HEADER_VALUE = "terminal";

/** 一个窗格的现状（宿主从 /proc 与输出时间推出）。 */
export interface PaneInfo {
  readonly id: string;
  /** shell 进程还在。 */
  readonly alive: boolean;
  /** 前台命令名（提示符时是 shell 名）。 */
  readonly foreground: string | null;
  /** 有命令在前台跑（不在提示符）。 */
  readonly running: boolean;
  readonly cwd: string | null;
  /** 最近一次「不是回显」的输出时间（输入后 500ms 内的输出不算）。 */
  readonly lastOutputAt?: number | undefined;
  /** 程序设置的窗口标题（OSC 0/2）。 */
  readonly title?: string | undefined;
  /**
   * 这个窗格最近跑的命令行编程代理（claude、codex、agy…）与从屏幕认出的模型。
   * 代理退出、回到提示符后仍保留（`running` 为假），直到跑别的代理。
   */
  readonly agent?: PaneAgent | undefined;
}

export interface PaneAgent {
  readonly command: string;
  /** 界面上写的模型名（认不出为 undefined）。 */
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  /** 代理此刻在前台。 */
  readonly running: boolean;
}

export interface TerminalSessionInfo {
  readonly id: string;
  readonly cwd: string;
  readonly createdAt: number;
  /** 布局里的窗格，按标签顺序；没打开过的会话为空。 */
  readonly panes: readonly PaneInfo[];
}

export interface TerminalSessionsResponse {
  readonly ok: true;
  readonly sessions: readonly TerminalSessionInfo[];
}

export interface TerminalConfigResponse {
  readonly ok: true;
  /** kitty `map` 行（读不到 kitty 配置时为内置默认）。 */
  readonly mappings: string;
  readonly appearance: TerminalAppearance;
  /** 新窗格用的 shell（绝对路径）。 */
  readonly shell: string;
}

export interface TerminalLayoutResponse {
  readonly ok: true;
  readonly layout: TerminalLayout | null;
  readonly cwd: string;
}

/** 宿主 → 浏览器。 */
export type ServerMessage =
  /** 连上后的第一帧：当前屏幕（含回滚）的重放数据。 */
  | { readonly t: "snap"; readonly data: string; readonly cols: number; readonly rows: number }
  | { readonly t: "o"; readonly d: string }
  | { readonly t: "exit"; readonly code: number | null }
  | { readonly t: "err"; readonly message: string };

/** 浏览器 → 宿主。 */
export type ClientMessage =
  | { readonly t: "i"; readonly d: string }
  | { readonly t: "r"; readonly cols: number; readonly rows: number }
  | { readonly t: "close" };

/** 「在干活」的判定窗口：最近这么久内有非回显输出。办公室轮询 3 秒一次，取宽一点免得闪。 */
export const BUSY_WINDOW_MS = 10_000;

/** 终端会话是否在干活（任一窗格最近有输出）。 */
export function sessionBusy(info: TerminalSessionInfo, now = Date.now()): boolean {
  return info.panes.some((p) => p.alive && p.lastOutputAt !== undefined && now - p.lastOutputAt <= BUSY_WINDOW_MS);
}

/**
 * 决定人设的代理：正在跑的代理优先（其中最近有输出的优先），其次代表窗格最近跑过的，
 * 再次任一窗格最近跑过的；都没有为 undefined。
 */
export function sessionAgent(info: TerminalSessionInfo): PaneAgent | undefined {
  const alive = info.panes.filter((p) => p.alive && p.agent !== undefined);
  const running = alive.filter((p) => p.agent!.running).sort((a, b) => (b.lastOutputAt ?? 0) - (a.lastOutputAt ?? 0));
  if (running[0] !== undefined) return running[0].agent;
  return leadingPane(info)?.agent ?? alive[0]?.agent;
}

/**
 * 代表这个终端会话的窗格：有命令在跑的优先，其中最近有输出的优先；都没有时取第一个。
 * 办公室用它决定人设（前台命令）与当前动作。
 */
export function leadingPane(info: TerminalSessionInfo): PaneInfo | undefined {
  const alive = info.panes.filter((p) => p.alive);
  const score = (p: PaneInfo) => (p.running ? 1e15 : 0) + (p.lastOutputAt ?? 0);
  return [...alive].sort((a, b) => score(b) - score(a))[0] ?? info.panes[0];
}
