/**
 * 终端会话的主区域：kitty 式的标签 + 分屏。
 *
 * 布局（标签与分屏树）存宿主，这里改动后防抖写回。每个窗格一个常驻 DOM 元素，xterm 开在
 * 上面（视图模块按需加载）；分屏树重排时只是把元素挪进新的格子，终端与连接都不断。
 * 快捷键读用户的 kitty `map` 配置，在 xterm 的按键钩子里按多键序列匹配。
 */

import { paneTransport } from "./transport.ts";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  activeTab,
  addTab,
  allPaneIds,
  cycleTab,
  focusedPane,
  focusPane,
  gotoTab,
  initialLayout,
  neighbor,
  newId,
  paneIds,
  removePane,
  selectTab,
  setTabTitle,
  setWeights,
  splitPane,
  tabOfPane,
  type LayoutNode,
  type TerminalLayout,
  type TerminalTab,
} from "../../terminal/layout.ts";
import { effectiveMappings, eventKey, keyBytes, KeySequencer, parseMappings, type KittyAction } from "../../terminal/keymap.ts";
import type { TerminalConfigResponse } from "../../terminal/protocol.ts";
import type { PaneHandle } from "../../terminal-view/index.ts";
import { loadLayout, loadTerminalConfig, loadTerminalView, saveLayout, useTerminals, type TerminalViewModule } from "./store.ts";
import { TERMINAL_CSS } from "./styles.ts";
import { PluginStyle } from "../PluginStyle.tsx";

interface PaneEntry {
  readonly el: HTMLDivElement;
  handle?: PaneHandle;
  starting: boolean;
  disposed: boolean;
  title?: string;
}

/** DSH 当前主题的前景 / 背景（kitty 没配颜色时用）。 */
function themeFallback(el: HTMLElement | null): { background: string; foreground: string } {
  const style = getComputedStyle(el ?? document.body);
  const bg = style.getPropertyValue("--dsw-alias-bg-layer-1").trim() || getComputedStyle(document.body).backgroundColor || "#1e1e1e";
  const fg = style.getPropertyValue("--dsw-alias-label-primary").trim() || style.color || "#d4d4d4";
  return { background: bg, foreground: fg };
}

const KEY_SYMBOLS: Record<string, string> = {
  minus: "-",
  equal: "=",
  backslash: "\\",
  slash: "/",
  left_bracket: "[",
  right_bracket: "]",
  semicolon: ";",
  apostrophe: "'",
  comma: ",",
  period: ".",
  grave: "`",
};

/** 键序列的展示：`ctrl+a` → `Ctrl+A`，`minus` → `-`。 */
export function showKey(key: string): string {
  return key
    .split("+")
    .map((part) => KEY_SYMBOLS[part] ?? (part.length === 1 ? part.toUpperCase() : part.replace(/^./, (c) => c.toUpperCase())))
    .join("+");
}

export function TerminalWorkspace({ sessionId }: { sessionId: string }) {
  const [viewCss, setViewCss] = useState<string | null>(null);
  const [layout, setLayoutState] = useState<TerminalLayout | null>(null);
  const [config, setConfig] = useState<TerminalConfigResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prefix, setPrefix] = useState<readonly string[]>([]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const layoutRef = useRef<TerminalLayout | null>(null);
  const viewRef = useRef<TerminalViewModule | null>(null);
  const entries = useRef(new Map<string, PaneEntry>());
  const inherit = useRef(new Map<string, string>());
  const wantFocus = useRef(true);
  const consumedCode = useRef<string | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const rootRef = useRef<HTMLDivElement>(null);
  const status = useTerminals((s) => s.byId.get(sessionId));
  const sequencer = useMemo(() => (config === null ? null : new KeySequencer(effectiveMappings(config.mappings))), [config]);
  const sequencerRef = useRef<KeySequencer | null>(null);
  sequencerRef.current = sequencer;

  const flushSave = useCallback(() => {
    if (saveTimer.current === undefined) return;
    clearTimeout(saveTimer.current);
    saveTimer.current = undefined;
    const current = layoutRef.current;
    if (current !== null) void saveLayout(sessionId, current).catch((e: unknown) => console.warn("[dsh-config] 保存终端布局失败", e));
  }, [sessionId]);

  /** 改布局：立即生效，200ms 后写回宿主。`focus` 表示改完把键盘焦点给焦点窗格。 */
  const update = useCallback(
    (change: (layout: TerminalLayout) => TerminalLayout, options: { focus?: boolean } = {}) => {
      const current = layoutRef.current;
      if (current === null) return;
      const next = change(current);
      if (options.focus) wantFocus.current = true;
      if (next === current) {
        if (options.focus) bump();
        return;
      }
      layoutRef.current = next;
      setLayoutState(next);
      clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(flushSave, 200);
    },
    [flushSave],
  );

  // 载入：配置、布局、视图模块
  useEffect(() => {
    let cancelled = false;
    Promise.all([loadTerminalConfig(), loadLayout(sessionId), loadTerminalView()])
      .then(([cfg, res, view]) => {
        if (cancelled) return;
        viewRef.current = view;
        setViewCss(view.VIEW_CSS);
        setConfig(cfg);
        const stored = res.layout !== null && res.layout.tabs.length > 0 ? res.layout : initialLayout();
        layoutRef.current = stored;
        setLayoutState(stored);
        if (stored !== res.layout) void saveLayout(sessionId, stored).catch(() => {});
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      });
    const panes = entries.current;
    return () => {
      cancelled = true;
      flushSave();
      for (const entry of panes.values()) {
        entry.disposed = true;
        entry.handle?.dispose();
        entry.el.remove();
      }
      panes.clear();
    };
  }, [sessionId, flushSave]);

  /** 窗格的常驻元素（格子挂载时取，取不到就建）。 */
  const ensureEntry = useCallback((paneId: string): PaneEntry => {
    let entry = entries.current.get(paneId);
    if (entry === undefined) {
      const el = document.createElement("div");
      el.className = "dsct-pane-body";
      entry = { el, starting: false, disposed: false };
      entries.current.set(paneId, entry);
    }
    return entry;
  }, []);

  const run = useCallback(
    (action: KittyAction, paneId: string) => {
      const current = layoutRef.current;
      if (current === null) return;
      switch (action.kind) {
        case "new_tab": {
          const id = newId("p");
          if (action.cwd === "current") inherit.current.set(id, paneId);
          update((l) => addTab(l, id, newId("t")), { focus: true });
          return;
        }
        case "split": {
          const id = newId("p");
          if (action.cwd === "current") inherit.current.set(id, paneId);
          update((l) => splitPane(l, paneId, action.dir, id), { focus: true });
          return;
        }
        case "neighbor": {
          const tab = tabOfPane(current, paneId);
          if (tab === undefined) return;
          const rects = paneIds(tab.root).flatMap((id) => {
            const el = entries.current.get(id)?.el;
            if (el === undefined) return [];
            const r = el.getBoundingClientRect();
            return [{ id, left: r.left, top: r.top, right: r.right, bottom: r.bottom }];
          });
          const target = neighbor(rects, paneId, action.dir);
          if (target !== undefined) update((l) => focusPane(l, target), { focus: true });
          return;
        }
        case "next_tab":
          update((l) => cycleTab(l, 1), { focus: true });
          return;
        case "previous_tab":
          update((l) => cycleTab(l, -1), { focus: true });
          return;
        case "goto_tab":
          update((l) => gotoTab(l, action.index), { focus: true });
          return;
        case "close_window":
          entries.current.get(paneId)?.handle?.kill();
          update((l) => removePane(l, paneId), { focus: true });
          return;
        case "close_tab": {
          const tab = tabOfPane(current, paneId);
          if (tab === undefined) return;
          const ids = paneIds(tab.root);
          for (const id of ids) entries.current.get(id)?.handle?.kill();
          update((l) => ids.reduce((acc, id) => removePane(acc, id), l), { focus: true });
          return;
        }
        case "set_tab_title": {
          const tab = tabOfPane(current, paneId);
          if (tab !== undefined) setRenaming(tab.id);
          return;
        }
        case "copy":
          entries.current.get(paneId)?.handle?.copySelection();
          return;
        case "paste":
          entries.current.get(paneId)?.handle?.pasteClipboard();
          return;
        case "select_tab":
          setSelecting(true);
          return;
      }
    },
    [update],
  );
  const runRef = useRef(run);
  runRef.current = run;

  /** xterm 按键钩子：返回 false 表示键已被快捷键吃掉。 */
  const onKey = useCallback((event: KeyboardEvent, paneId: string): boolean => {
    const swallow = () => {
      event.preventDefault();
      event.stopPropagation();
      consumedCode.current = event.code;
    };
    if (event.type !== "keydown") {
      // 被吃掉的键，其 keypress / keyup 也不交给 xterm
      if (consumedCode.current !== null && event.code === consumedCode.current) {
        if (event.type === "keyup") consumedCode.current = null;
        return false;
      }
      return true;
    }
    const seq = sequencerRef.current;
    if (seq === null || event.isComposing) return true;
    const key = eventKey(event);
    if (key === null) return true;
    if (seq.pending.length > 0 && key === "escape") {
      seq.reset();
      setPrefix([]);
      swallow();
      return false;
    }
    const result = seq.feed(key);
    switch (result.kind) {
      case "none":
        return true;
      case "pending":
        swallow();
        setPrefix([...seq.pending]);
        return false;
      case "action":
        swallow();
        setPrefix([]);
        runRef.current(result.action, paneId);
        return false;
      case "unmatched": {
        setPrefix([]);
        const bytes = result.prefix.map(keyBytes).filter((b): b is string => b !== null).join("");
        if (bytes !== "") entries.current.get(paneId)?.handle?.input(bytes);
        if (result.swallow) {
          swallow();
          return false;
        }
        return true;
      }
    }
  }, []);

  // 布局里的窗格 ↔ 常驻元素与终端：新的启动，没了的断开
  useEffect(() => {
    const view = viewRef.current;
    if (layout === null || config === null || view === null) return;
    const ids = new Set(allPaneIds(layout));
    for (const [id, entry] of entries.current) {
      if (ids.has(id)) continue;
      entry.disposed = true;
      entry.handle?.dispose();
      entry.el.remove();
      entries.current.delete(id);
    }
    const fallback = themeFallback(rootRef.current);
    for (const id of ids) {
      const entry = ensureEntry(id);
      if (entry.handle !== undefined || entry.starting) continue;
      entry.starting = true;
      view
        .createPane({
          element: entry.el,
          transport: paneTransport,
          sessionId,
          paneId: id,
          inheritFrom: inherit.current.get(id),
          appearance: config.appearance,
          fallback,
          onKey: (event) => onKey(event, id),
          onFocus: () => update((l) => focusPane(l, id)),
          onExit: () => update((l) => removePane(l, id), { focus: true }),
          onTitle: (title) => {
            entry.title = title;
            bump();
          },
        })
        .then((handle) => {
          entry.starting = false;
          if (entry.disposed) {
            handle.dispose();
            return;
          }
          entry.handle = handle;
          inherit.current.delete(id);
          bump();
        })
        .catch((e: unknown) => {
          entry.starting = false;
          setError(e instanceof Error ? e.message : String(e));
        });
    }
  }, [layout, config, sessionId, ensureEntry, onKey, update]);

  // 焦点：布局动作之后把键盘焦点给焦点窗格（终端还没起好就等它起好）
  useEffect(() => {
    if (!wantFocus.current || layout === null || selecting || renaming !== null) return;
    const id = focusedPane(layout);
    const handle = id === undefined ? undefined : entries.current.get(id)?.handle;
    if (handle !== undefined) {
      wantFocus.current = false;
      handle.focus();
    }
  });

  const tabLabel = (tab: TerminalTab): string => {
    if (tab.title !== undefined) return tab.title;
    const entry = entries.current.get(tab.focus);
    if (entry?.title) return entry.title;
    // 刷新后视图里还没有程序设置的标题：先用宿主记下的标题，再用前台命令
    const pane = status?.panes.find((p) => p.id === tab.focus);
    return pane?.title ?? pane?.foreground ?? "shell";
  };

  if (error !== null) {
    return (
      <div ref={rootRef} className="dsct-root">
        <PluginStyle name="terminal" css={TERMINAL_CSS} />
        <div className="dsct-empty">
          <b>终端打不开</b>
          <span>{error}</span>
        </div>
      </div>
    );
  }
  if (layout === null || config === null) {
    return (
      <div ref={rootRef} className="dsct-root">
        <PluginStyle name="terminal" css={TERMINAL_CSS} />
        <div className="dsct-empty">正在连接终端…</div>
      </div>
    );
  }
  const current = activeTab(layout);
  const border = config.appearance.activeBorder;
  const background = config.appearance.theme["background"];
  return (
    <div
      ref={rootRef}
      className="dsct-root"
      style={{
        ...(background === undefined ? {} : { ["--dsct-bg" as string]: background }),
        ...(border === undefined ? {} : { ["--dsct-active" as string]: border }),
        ...(config.appearance.inactiveBorder === undefined ? {} : { ["--dsct-inactive" as string]: config.appearance.inactiveBorder }),
      }}
      data-dsh-terminal={sessionId}
    >
      <PluginStyle name="terminal" css={TERMINAL_CSS} />
      {viewCss !== null && <PluginStyle name="terminal-view" css={viewCss} />}
      <div className="dsct-tabs" role="tablist">
        {layout.tabs.map((tab, index) => (
          <div
            key={tab.id}
            role="tab"
            aria-selected={tab.id === current?.id}
            className={`dsct-tab${tab.id === current?.id ? " on" : ""}`}
            title={`${index + 1}. ${tabLabel(tab)}（双击改名）`}
            onClick={() => update((l) => selectTab(l, tab.id), { focus: true })}
            onDoubleClick={() => setRenaming(tab.id)}
          >
            <span className="dsct-tab-index">{index + 1}</span>
            {renaming === tab.id ? (
              <TabRename
                initial={tab.title ?? ""}
                placeholder={tabLabel(tab)}
                onDone={(title) => {
                  setRenaming(null);
                  if (title !== null) update((l) => setTabTitle(l, tab.id, title), { focus: true });
                  else {
                    wantFocus.current = true;
                    bump();
                  }
                }}
              />
            ) : (
              <span className="dsct-tab-label">{tabLabel(tab)}</span>
            )}
            {paneIds(tab.root).length > 1 && <span className="dsct-tab-count">{paneIds(tab.root).length}</span>}
            <button
              type="button"
              className="dsct-tab-close"
              aria-label="关闭标签"
              title="关闭标签（结束其中所有程序）"
              onClick={(event) => {
                event.stopPropagation();
                run({ kind: "close_tab" }, tab.focus);
              }}
            >
              ×
            </button>
          </div>
        ))}
        <button
          type="button"
          className="dsct-tab-add"
          title="新标签（沿用当前目录）"
          onClick={() => {
            const from = focusedPane(layout);
            if (from === undefined) update((l) => addTab(l, newId("p"), newId("t")), { focus: true });
            else run({ kind: "new_tab", cwd: "current" }, from);
          }}
        >
          ＋
        </button>
        <span className="dsct-hint">
          {prefix.length > 0 ? (
            <span className="dsct-prefix">{prefix.map(showKey).join(" ")} …</span>
          ) : (
            <KeyHints mappings={config.mappings} />
          )}
        </span>
      </div>
      <div className="dsct-stage">
        {layout.tabs.length === 0 ? (
          <div className="dsct-empty">
            <b>所有窗格都已关闭</b>
            <button
              type="button"
              className="dsct-btn"
              onClick={() => update((l) => addTab(l, newId("p"), newId("t")), { focus: true })}
            >
              新开一个终端
            </button>
          </div>
        ) : (
          layout.tabs.map((tab) => (
            <div key={tab.id} className="dsct-tab-body" hidden={tab.id !== current?.id}>
              <SplitView
                node={tab.root}
                path={[]}
                tab={tab}
                multi={tab.root.kind === "split"}
                ensureEntry={ensureEntry}
                onWeights={(path, weights) => update((l) => setWeights(l, tab.id, path, weights))}
                onFocusPane={(id) => update((l) => focusPane(l, id), { focus: true })}
              />
            </div>
          ))
        )}
        {selecting && (
          <TabSelector
            tabs={layout.tabs}
            current={current?.id}
            label={tabLabel}
            onDone={(tabId) => {
              setSelecting(false);
              if (tabId !== null) update((l) => selectTab(l, tabId), { focus: true });
              else {
                wantFocus.current = true;
                bump();
              }
            }}
          />
        )}
      </div>
    </div>
  );
}

interface SplitViewProps {
  readonly node: LayoutNode;
  readonly path: readonly number[];
  readonly tab: TerminalTab;
  readonly multi: boolean;
  readonly ensureEntry: (paneId: string) => PaneEntry;
  readonly onWeights: (path: readonly number[], weights: readonly number[]) => void;
  readonly onFocusPane: (paneId: string) => void;
}

function nodeKey(node: LayoutNode): string {
  return node.kind === "pane" ? node.id : `split:${paneIds(node)[0]}`;
}

function SplitView({ node, path, tab, multi, ensureEntry, onWeights, onFocusPane }: SplitViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  if (node.kind === "pane") {
    return <PaneSlot paneId={node.id} focused={multi && tab.focus === node.id} multi={multi} ensureEntry={ensureEntry} onFocusPane={onFocusPane} />;
  }
  const total = node.weights.reduce((a, b) => a + b, 0) || 1;
  const startDrag = (index: number, event: ReactPointerEvent<HTMLDivElement>) => {
    const container = containerRef.current;
    if (container === null) return;
    event.preventDefault();
    const divider = event.currentTarget;
    divider.setPointerCapture(event.pointerId);
    const rect = container.getBoundingClientRect();
    const size = node.dir === "row" ? rect.width : rect.height;
    const start = node.dir === "row" ? event.clientX : event.clientY;
    const a = node.weights[index - 1] ?? 1;
    const b = node.weights[index] ?? 1;
    const min = total * 0.06;
    const move = (e: PointerEvent) => {
      const delta = (((node.dir === "row" ? e.clientX : e.clientY) - start) / size) * total;
      const nextA = Math.min(a + b - min, Math.max(min, a + delta));
      const weights = [...node.weights];
      weights[index - 1] = nextA;
      weights[index] = a + b - nextA;
      onWeights(path, weights);
    };
    const up = () => {
      divider.removeEventListener("pointermove", move);
      divider.removeEventListener("pointerup", up);
      divider.removeEventListener("pointercancel", up);
    };
    divider.addEventListener("pointermove", move);
    divider.addEventListener("pointerup", up);
    divider.addEventListener("pointercancel", up);
  };
  return (
    <div ref={containerRef} className={`dsct-split ${node.dir}`}>
      {node.children.map((child, i) => (
        <Fragment key={nodeKey(child)}>
          {i > 0 && (
            <div
              className={`dsct-divider ${node.dir}`}
              role="separator"
              aria-orientation={node.dir === "row" ? "vertical" : "horizontal"}
              onPointerDown={(event) => startDrag(i, event)}
            />
          )}
          <div className="dsct-cell" style={{ flex: `${node.weights[i] ?? 1} 1 0` }}>
            <SplitView
              node={child}
              path={[...path, i]}
              tab={tab}
              multi={multi}
              ensureEntry={ensureEntry}
              onWeights={onWeights}
              onFocusPane={onFocusPane}
            />
          </div>
        </Fragment>
      ))}
    </div>
  );
}

function PaneSlot({
  paneId,
  focused,
  multi,
  ensureEntry,
  onFocusPane,
}: {
  paneId: string;
  focused: boolean;
  multi: boolean;
  ensureEntry: (paneId: string) => PaneEntry;
  onFocusPane: (paneId: string) => void;
}) {
  const slotRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const slot = slotRef.current;
    if (slot === null) return;
    const entry = ensureEntry(paneId);
    if (entry.el.parentElement !== slot) slot.append(entry.el);
    entry.handle?.fit();
  });
  return (
    <div
      ref={slotRef}
      className={`dsct-pane${multi ? " framed" : ""}${focused ? " focused" : ""}`}
      data-pane={paneId}
      onMouseDown={() => onFocusPane(paneId)}
    />
  );
}

function TabRename({ initial, placeholder, onDone }: { initial: string; placeholder: string; onDone: (title: string | null) => void }) {
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const finish = (title: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(title);
  };
  return (
    <input
      className="dsct-tab-input"
      autoFocus
      value={value}
      placeholder={placeholder}
      onChange={(event) => setValue(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Enter") finish(value);
        else if (event.key === "Escape") finish(null);
      }}
      onBlur={() => finish(value)}
    />
  );
}

function TabSelector({
  tabs,
  current,
  label,
  onDone,
}: {
  tabs: readonly TerminalTab[];
  current: string | undefined;
  label: (tab: TerminalTab) => string;
  onDone: (tabId: string | null) => void;
}) {
  const [index, setIndex] = useState(() => Math.max(0, tabs.findIndex((t) => t.id === current)));
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <div
      ref={ref}
      className="dsct-selector"
      tabIndex={-1}
      onBlur={() => onDone(null)}
      onKeyDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const n = Number(event.key);
        if (Number.isInteger(n) && n >= 1 && n <= tabs.length) onDone(tabs[n - 1]!.id);
        else if (event.key === "Escape") onDone(null);
        else if (event.key === "Enter") onDone(tabs[index]?.id ?? null);
        else if (event.key === "j" || event.key === "ArrowDown") setIndex((i) => Math.min(tabs.length - 1, i + 1));
        else if (event.key === "k" || event.key === "ArrowUp") setIndex((i) => Math.max(0, i - 1));
      }}
    >
      <b>选择标签</b>
      {tabs.map((tab, i) => (
        <div
          key={tab.id}
          className={`dsct-selector-item${i === index ? " on" : ""}`}
          onMouseDown={(event) => {
            event.preventDefault();
            onDone(tab.id);
          }}
        >
          <span className="dsct-tab-index">{i + 1}</span>
          {label(tab)}
        </div>
      ))}
      <small>数字键直接跳，j / k 选择，Enter 确定，Esc 取消</small>
    </div>
  );
}

/** 标签栏右侧的快捷键提示：只列分屏与新标签。 */
function KeyHints({ mappings }: { mappings: string }) {
  const hints = useMemo(() => {
    const bindings = parseMappings(mappings);
    const find = (test: (a: KittyAction) => boolean) => bindings.find((b) => test(b.action))?.keys.map(showKey).join(" ");
    return [
      ["新标签", find((a) => a.kind === "new_tab")],
      ["上下分屏", find((a) => a.kind === "split" && a.dir === "col")],
      ["左右分屏", find((a) => a.kind === "split" && a.dir === "row")],
      ["关闭", find((a) => a.kind === "close_window")],
    ].filter((h): h is [string, string] => h[1] !== undefined);
  }, [mappings]);
  return (
    <>
      {hints.map(([label, keys]) => (
        <span key={label} className="dsct-hint-item">
          <kbd>{keys}</kbd>
          {label}
        </span>
      ))}
    </>
  );
}
