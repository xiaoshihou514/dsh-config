/**
 * 终端会话的浏览器入口：
 * - `conversation.hero.frame` 包装层：当前会话是终端会话时，用终端工作区替换「消息流 + 输入框」；
 * - 侧边栏「新建会话」旁的「新建终端会话」按钮、工作区右键菜单里的同名项；
 * - 侧边栏会话行前的终端标记（有输出时高亮）。
 */

import type { Context } from "@deepseek-ai/cordis";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { sessionBusy } from "../../terminal/protocol.ts";
import { createTerminalSession, useTerminals } from "./store.ts";
import { TerminalWorkspace } from "./TerminalWorkspace.tsx";
import { TERMINAL_CSS } from "./styles.ts";
import { PluginStyle } from "../PluginStyle.tsx";

interface WorkspaceItem {
  readonly workspaceId: string;
  readonly path: string;
  readonly sessionIds?: readonly string[];
}

/** 宿主能力（由 apply 注入；没注入时按钮不显示）。 */
interface TerminalHost {
  listWorkspaces(): readonly WorkspaceItem[];
  refreshSessions(): Promise<void>;
  openSession(sessionId: string): void;
}

const terminalHost: { current: TerminalHost | undefined } = { current: undefined };

/**
 * 主对话区当前显示的会话：由 TerminalFrame（包着对话区的 hoc）报告。DSH 没有给第三方读「当前会话」
 * 的接口，而 hero.frame 是根作用域槽位、拿不到会话属性，只能从包装层自己的祖先节点读。
 */
let displayedSession: string | undefined;

function currentSessionId(): string | undefined {
  return displayedSession;
}

/* 新建失败的提示：显示在「新建终端会话」按钮旁（不弹浏览器对话框）。 */
let failure: string | null = null;
const failureListeners = new Set<() => void>();
function reportFailure(error: unknown): void {
  failure = `新建终端会话失败：${error instanceof Error ? error.message : String(error)}`;
  for (const notify of failureListeners) notify();
}
function useFailure(): [string | null, () => void] {
  const [, bump] = useState(0);
  useEffect(() => {
    const notify = () => bump((n) => n + 1);
    failureListeners.add(notify);
    return () => {
      failureListeners.delete(notify);
    };
  }, []);
  return [
    failure,
    () => {
      failure = null;
      for (const notify of failureListeners) notify();
    },
  ];
}

/** 新建终端会话并打开：指定工作区，或当前会话所在工作区，或最近的工作区。 */
export async function openNewTerminal(target?: { workspaceId?: string }): Promise<void> {
  const host = terminalHost.current;
  if (host === undefined) throw new Error("工作区服务未就绪");
  let workspaceId = target?.workspaceId;
  if (workspaceId === undefined) {
    const current = currentSessionId();
    const items = host.listWorkspaces();
    workspaceId = (current === undefined ? undefined : items.find((w) => w.sessionIds?.includes(current))?.workspaceId) ?? items[0]?.workspaceId;
  }
  const sessionId = await createTerminalSession(workspaceId === undefined ? {} : { workspaceId });
  await host.refreshSessions().catch(() => {});
  host.openSession(sessionId);
}

/** 从包装层自己的位置读所在对话区的会话 id，并跟着它变。 */
function useHostSession(anchor: RefObject<HTMLElement | null>): string | undefined {
  const [sessionId, setSessionId] = useState<string | undefined>(undefined);
  useLayoutEffect(() => {
    const body = anchor.current?.closest("[data-conversation-session]") ?? anchor.current?.closest("[data-conversation-content]");
    if (body === null || body === undefined) return;
    const read = () => {
      const id = body.getAttribute("data-conversation-session") ?? undefined;
      displayedSession = id;
      setSessionId(id);
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(body, { attributes: true, attributeFilter: ["data-conversation-session"] });
    return () => observer.disconnect();
  }, [anchor]);
  return sessionId;
}

/** `conversation.hero.frame` 包装层。 */
export function TerminalFrame({ children }: { hero: boolean; children?: ReactNode }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const sessionId = useHostSession(anchor);
  const kind = useTerminals((s) => {
    const info = sessionId === undefined ? undefined : s.byId.get(sessionId);
    return info === undefined ? "none" : info.agy === true ? "agy" : "terminal";
  });
  return (
    <>
      <span ref={anchor} hidden data-dsh-config="terminal-anchor" />
      {kind === "terminal" && sessionId !== undefined ? (
        <TerminalWorkspace key={sessionId} sessionId={sessionId} />
      ) : kind === "agy" && sessionId !== undefined ? (
        // agy-tui 会话：上面看 agy 在终端里干活，下面照常用 DSH 的对话与输入框（发给 agy 的消息走这里）
        <AgySplit sessionId={sessionId}>{children}</AgySplit>
      ) : (
        children
      )}
    </>
  );
}

const SPLIT_KEY = "dsh-config.agy-split";
const readRatio = (): number => {
  const value = Number(globalThis.localStorage?.getItem(SPLIT_KEY));
  return Number.isFinite(value) && value >= 0.2 && value <= 0.8 ? value : 0.55;
};

/** agy-tui 会话：左边 agy 的终端，右边 DSH 的对话与输入框，中间的分隔条可拖动（比例记在本机）。 */
function AgySplit({ sessionId, children }: { sessionId: string; children?: ReactNode }) {
  const root = useRef<HTMLDivElement>(null);
  const [ratio, setRatio] = useState(readRatio);
  const [dragging, setDragging] = useState(false);
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const box = root.current?.getBoundingClientRect();
    if (box === undefined) return;
    setDragging(true);
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    let latest = ratio;
    const move = (e: PointerEvent) => {
      latest = Math.min(0.8, Math.max(0.2, (e.clientX - box.left) / box.width));
      setRatio(latest);
    };
    const up = () => {
      setDragging(false);
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      target.removeEventListener("pointercancel", up);
      globalThis.localStorage?.setItem(SPLIT_KEY, String(latest));
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
    target.addEventListener("pointercancel", up);
  };
  return (
    <div ref={root} className={`dsct-agy-split${dragging ? " dragging" : ""}`}>
      <PluginStyle name="terminal" css={TERMINAL_CSS} />
      <div className="dsct-agy-term" style={{ flexBasis: `${ratio * 100}%` }}>
        <TerminalWorkspace key={sessionId} sessionId={sessionId} />
      </div>
      <div
        className="dsct-agy-divider"
        role="separator"
        aria-orientation="vertical"
        title="拖动调整宽度，双击恢复"
        onPointerDown={onPointerDown}
        onDoubleClick={() => {
          setRatio(0.55);
          globalThis.localStorage?.removeItem(SPLIT_KEY);
        }}
      />
      <div className="dsct-agy-chat">{children}</div>
    </div>
  );
}

function TerminalGlyph({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" stroke="currentColor" strokeWidth="1.2" />
      <path d="M4.5 6l2 2-2 2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M8 10.5h3.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
    </svg>
  );
}

/** 侧边栏会话行前：终端会话的标记（任一窗格最近有输出时高亮）。 */
export function TerminalRowMark({ sessionId }: { sessionId: string }) {
  const state = useTerminals((s) => {
    const info = s.byId.get(sessionId);
    return info === undefined ? "none" : sessionBusy(info) ? "busy" : "idle";
  });
  if (state === "none") return null;
  return (
    <span className={`dsct-row-mark${state === "busy" ? " busy" : ""}`} title={state === "busy" ? "终端会话 · 有输出" : "终端会话"}>
      <PluginStyle name="terminal" css={TERMINAL_CSS} />
      <TerminalGlyph size={13} />
    </span>
  );
}

/** 失败提示：浮在按钮下方（固定定位的浮层按约定挂到 body 上），8 秒后自动消失。 */
function FailureNotice({ text, anchor, onClose }: { text: string; anchor: HTMLElement | null; onClose: () => void }) {
  useEffect(() => {
    const timer = setTimeout(onClose, 8_000);
    return () => clearTimeout(timer);
  }, [text, onClose]);
  const rect = anchor?.getBoundingClientRect();
  return createPortal(
    <div role="alert" className="dsct-failure" style={{ left: rect?.left ?? 16, top: (rect?.bottom ?? 56) + 6 }} onClick={onClose}>
      {text}
    </div>,
    document.body,
  );
}

/** 「新建会话」旁的「新建终端会话」按钮（hoc：原按钮照常渲染）。 */
export function NewTerminalAction({ wide, children }: { wide: boolean; children?: ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [error, dismiss] = useFailure();
  const anchor = useRef<HTMLButtonElement>(null);
  const [ready, setReady] = useState(terminalHost.current !== undefined);
  useEffect(() => {
    if (ready) return;
    const timer = setInterval(() => {
      if (terminalHost.current !== undefined) setReady(true);
    }, 500);
    return () => clearInterval(timer);
  }, [ready]);
  return (
    <>
      <PluginStyle name="terminal" css={TERMINAL_CSS} />
      {children}
      {ready && (
        <button
          type="button"
          ref={anchor}
          className={`dsct-new${wide ? " wide" : ""}`}
          aria-label="新建终端会话"
          title="新建终端会话（在当前工作区开 shell，可跑命令行编程代理）"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            openNewTerminal()
              .catch(reportFailure)
              .finally(() => setBusy(false));
          }}
        >
          <TerminalGlyph size={wide ? 16 : 18} />
        </button>
      )}
      {error !== null && (
        <FailureNotice text={error} anchor={anchor.current} onClose={dismiss} />
      )}
    </>
  );
}

/** 注册槽位、右键菜单与宿主能力。 */
export function registerTerminal(ctx: Context): void {
  const slots = ctx.slots as unknown as {
    inject(name: string, factory: () => unknown): void;
    register(options: Record<string, unknown>, component: unknown): unknown;
  };
  slots.inject("conversation.hero.frame", () =>
    slots.register({ name: "conversation.hero.frame", id: "dsh-config-terminal" }, TerminalFrame),
  );
  slots.inject("sidebar.session.action", () =>
    slots.register({ name: "sidebar.session.action", id: "dsh-config-terminal" }, NewTerminalAction),
  );
  slots.inject("sidebar.session.row.leading", () =>
    slots.register({ name: "sidebar.session.row.leading", id: "dsh-config-terminal" }, TerminalRowMark),
  );
  ctx.inject(["uiWorkspace", "workspaces", "sessions"], (scoped) => {
    const services = scoped as unknown as {
      uiWorkspace: { openSession(target: unknown): void };
      workspaces: { list: { getSnapshot(): { items: readonly WorkspaceItem[] } } };
      sessions: { refresh(): Promise<void> };
    };
    terminalHost.current = {
      listWorkspaces: () => services.workspaces.list.getSnapshot().items,
      refreshSessions: () => services.sessions.refresh(),
      openSession: (id) => services.uiWorkspace.openSession(id),
    };
    scoped.effect(() => () => {
      terminalHost.current = undefined;
    }, "dsh-config: terminal host");
  });
  ctx.inject(["contextMenus"], (scoped) => {
    const menus = (scoped as unknown as {
      contextMenus: {
        register(contribution: {
          id: string;
          target: string;
          order: number;
          resolve(target: { workspaceId: string }): readonly { id: string; label: string; run: () => void | Promise<void> }[];
        }): () => void;
      };
    }).contextMenus;
    scoped.effect(
      () =>
        menus.register({
          id: "dsh-config.terminal.new",
          target: "workspace",
          order: 50,
          resolve: ({ workspaceId }) => [
            {
              id: "new-terminal",
              label: "新建终端会话",
              run: () =>
                openNewTerminal({ workspaceId }).catch(reportFailure),
            },
          ],
        }),
      "dsh-config: terminal workspace menu",
    );
  });
}
