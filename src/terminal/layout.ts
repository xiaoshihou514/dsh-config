/**
 * 终端会话的标签与分屏布局（纯函数，宿主与浏览器共用）。
 *
 * 一个终端会话有若干标签，每个标签是一棵分屏树：叶子是窗格（一个 shell），
 * 内部节点按方向排列子节点。方向沿用 kitty 的叫法：
 *  - `hsplit`（上下排列，分隔线水平）→ `col`；
 *  - `vsplit`（左右排列，分隔线竖直）→ `row`。
 * 所有操作都返回新对象，不改入参。
 */

export type SplitDir = "row" | "col";

export type LayoutNode =
  | { readonly kind: "pane"; readonly id: string }
  | {
      readonly kind: "split";
      readonly dir: SplitDir;
      readonly children: readonly LayoutNode[];
      /** 与 children 一一对应的占比（正数，不要求和为 1）。 */
      readonly weights: readonly number[];
    };

export interface TerminalTab {
  readonly id: string;
  /** 手动设置的标签标题（`set_tab_title`）；没有时由前台程序 / 窗口标题决定。 */
  readonly title?: string | undefined;
  readonly root: LayoutNode;
  /** 标签内获得焦点的窗格。 */
  readonly focus: string;
}

export interface TerminalLayout {
  readonly version: 1;
  readonly tabs: readonly TerminalTab[];
  /** 当前标签 id。 */
  readonly active: string;
}

export type Direction = "left" | "right" | "up" | "down";

/** 窗格与标签 id：`[\w-]`，浏览器与 Node 都有 crypto.randomUUID。 */
export function newId(prefix: "p" | "t"): string {
  return `${prefix}-${globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export const ID_PATTERN = /^[\w-]{1,64}$/;

/** 只有一个窗格的新标签。 */
export function singleTab(paneId: string, tabId: string): TerminalTab {
  return { id: tabId, root: { kind: "pane", id: paneId }, focus: paneId };
}

/** 新会话的初始布局：一个标签一个窗格。 */
export function initialLayout(paneId = newId("p"), tabId = newId("t")): TerminalLayout {
  return { version: 1, tabs: [singleTab(paneId, tabId)], active: tabId };
}

/** 子树里的窗格，按从左到右、从上到下的顺序。 */
export function paneIds(node: LayoutNode): string[] {
  return node.kind === "pane" ? [node.id] : node.children.flatMap(paneIds);
}

export function allPaneIds(layout: TerminalLayout): string[] {
  return layout.tabs.flatMap((tab) => paneIds(tab.root));
}

export function activeTab(layout: TerminalLayout): TerminalTab | undefined {
  return layout.tabs.find((tab) => tab.id === layout.active) ?? layout.tabs[0];
}

export function tabOfPane(layout: TerminalLayout, paneId: string): TerminalTab | undefined {
  return layout.tabs.find((tab) => paneIds(tab.root).includes(paneId));
}

/** 当前标签的焦点窗格。 */
export function focusedPane(layout: TerminalLayout): string | undefined {
  return activeTab(layout)?.focus;
}

function replaceTab(layout: TerminalLayout, tab: TerminalTab): TerminalLayout {
  return { ...layout, tabs: layout.tabs.map((t) => (t.id === tab.id ? tab : t)) };
}

/**
 * 把 `paneId` 沿 `dir` 一分为二，新窗格排在它后面并获得焦点。父节点方向相同时
 * 直接插成兄弟（占比平分被拆的那一份），否则就地换成新的分屏节点。
 */
export function splitPane(layout: TerminalLayout, paneId: string, dir: SplitDir, newPaneId: string): TerminalLayout {
  const tab = tabOfPane(layout, paneId);
  if (tab === undefined) return layout;
  const fresh: LayoutNode = { kind: "pane", id: newPaneId };
  const visit = (node: LayoutNode): LayoutNode => {
    if (node.kind === "pane") {
      return node.id === paneId ? { kind: "split", dir, children: [node, fresh], weights: [1, 1] } : node;
    }
    const index = node.children.findIndex((child) => child.kind === "pane" && child.id === paneId);
    if (index >= 0 && node.dir === dir) {
      const half = (node.weights[index] ?? 1) / 2;
      return {
        ...node,
        children: [...node.children.slice(0, index + 1), fresh, ...node.children.slice(index + 1)],
        weights: [...node.weights.slice(0, index), half, half, ...node.weights.slice(index + 1)],
      };
    }
    return { ...node, children: node.children.map(visit) };
  };
  return { ...replaceTab(layout, { ...tab, root: visit(tab.root), focus: newPaneId }), active: tab.id };
}

/** 去掉一个窗格；空分屏折叠，单子节点的分屏提升，空标签删除，焦点落到相邻窗格。 */
export function removePane(layout: TerminalLayout, paneId: string): TerminalLayout {
  const tab = tabOfPane(layout, paneId);
  if (tab === undefined) return layout;
  const order = paneIds(tab.root);
  const prune = (node: LayoutNode): LayoutNode | null => {
    if (node.kind === "pane") return node.id === paneId ? null : node;
    const kept: { child: LayoutNode; weight: number }[] = [];
    node.children.forEach((child, i) => {
      const next = prune(child);
      if (next !== null) kept.push({ child: next, weight: node.weights[i] ?? 1 });
    });
    if (kept.length === 0) return null;
    if (kept.length === 1) return kept[0]!.child;
    // 方向相同的子分屏并进来，避免越拆越深
    const children: LayoutNode[] = [];
    const weights: number[] = [];
    for (const { child, weight } of kept) {
      if (child.kind === "split" && child.dir === node.dir) {
        const total = child.weights.reduce((a, b) => a + b, 0) || 1;
        child.children.forEach((c, i) => {
          children.push(c);
          weights.push((weight * (child.weights[i] ?? 1)) / total);
        });
      } else {
        children.push(child);
        weights.push(weight);
      }
    }
    return { ...node, children, weights };
  };
  const root = prune(tab.root);
  if (root === null) {
    const index = layout.tabs.findIndex((t) => t.id === tab.id);
    const tabs = layout.tabs.filter((t) => t.id !== tab.id);
    const active =
      layout.active === tab.id ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? "") : layout.active;
    return { ...layout, tabs, active };
  }
  let focus = tab.focus;
  if (focus === paneId) {
    const left = order.slice(0, order.indexOf(paneId)).reverse();
    const rest = paneIds(root);
    focus = left.find((id) => rest.includes(id)) ?? rest[0]!;
  }
  return replaceTab(layout, { ...tab, root, focus });
}

/** 在当前标签之后新开一个标签并切过去。 */
export function addTab(layout: TerminalLayout, paneId: string, tabId: string): TerminalLayout {
  const index = layout.tabs.findIndex((t) => t.id === layout.active);
  const tab = singleTab(paneId, tabId);
  const tabs = [...layout.tabs];
  tabs.splice(index < 0 ? tabs.length : index + 1, 0, tab);
  return { ...layout, tabs, active: tabId };
}

/** 前后切换标签（循环）。 */
export function cycleTab(layout: TerminalLayout, delta: number): TerminalLayout {
  if (layout.tabs.length === 0) return layout;
  const index = Math.max(0, layout.tabs.findIndex((t) => t.id === layout.active));
  const next = (((index + delta) % layout.tabs.length) + layout.tabs.length) % layout.tabs.length;
  return { ...layout, active: layout.tabs[next]!.id };
}

/** 跳到第 n 个标签（从 1 起；超出范围不动）。 */
export function gotoTab(layout: TerminalLayout, n: number): TerminalLayout {
  const tab = layout.tabs[n - 1];
  return tab === undefined ? layout : { ...layout, active: tab.id };
}

export function selectTab(layout: TerminalLayout, tabId: string): TerminalLayout {
  return layout.tabs.some((t) => t.id === tabId) ? { ...layout, active: tabId } : layout;
}

/** 让窗格获得焦点，并切到它所在的标签。 */
export function focusPane(layout: TerminalLayout, paneId: string): TerminalLayout {
  const tab = tabOfPane(layout, paneId);
  if (tab === undefined) return layout;
  if (tab.focus === paneId && layout.active === tab.id) return layout;
  return { ...replaceTab(layout, { ...tab, focus: paneId }), active: tab.id };
}

export function setTabTitle(layout: TerminalLayout, tabId: string, title: string | undefined): TerminalLayout {
  const tab = layout.tabs.find((t) => t.id === tabId);
  if (tab === undefined) return layout;
  const trimmed = title?.trim();
  const { title: _old, ...rest } = tab;
  return replaceTab(layout, trimmed ? { ...rest, title: trimmed } : rest);
}

/** 改某个分屏节点的占比（拖分隔线）：`path` 是从根到该节点的子节点下标。 */
export function setWeights(layout: TerminalLayout, tabId: string, path: readonly number[], weights: readonly number[]): TerminalLayout {
  const tab = layout.tabs.find((t) => t.id === tabId);
  if (tab === undefined) return layout;
  const visit = (node: LayoutNode, depth: number): LayoutNode => {
    if (node.kind === "pane") return node;
    if (depth === path.length) {
      return weights.length === node.children.length && weights.every((w) => Number.isFinite(w) && w > 0)
        ? { ...node, weights: [...weights] }
        : node;
    }
    const at = path[depth]!;
    return { ...node, children: node.children.map((child, i) => (i === at ? visit(child, depth + 1) : child)) };
  };
  return replaceTab(layout, { ...tab, root: visit(tab.root, 0) });
}

export interface PaneRect {
  readonly id: string;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/**
 * kitty 的 `neighboring_window`：在 `dir` 方向上、与当前窗格在垂直方向有重叠的窗格里，
 * 取最近的；距离相同取重叠最多的。没有就返回 undefined。
 */
export function neighbor(rects: readonly PaneRect[], from: string, dir: Direction): string | undefined {
  const origin = rects.find((r) => r.id === from);
  if (origin === undefined) return undefined;
  const EPS = 2;
  let best: { id: string; gap: number; overlap: number } | undefined;
  for (const r of rects) {
    if (r.id === from) continue;
    let gap: number;
    let overlap: number;
    if (dir === "left" || dir === "right") {
      gap = dir === "left" ? origin.left - r.right : r.left - origin.right;
      overlap = Math.min(origin.bottom, r.bottom) - Math.max(origin.top, r.top);
    } else {
      gap = dir === "up" ? origin.top - r.bottom : r.top - origin.bottom;
      overlap = Math.min(origin.right, r.right) - Math.max(origin.left, r.left);
    }
    if (gap < -EPS || overlap <= 0) continue;
    if (best === undefined || gap < best.gap - EPS || (Math.abs(gap - best.gap) <= EPS && overlap > best.overlap)) {
      best = { id: r.id, gap, overlap };
    }
  }
  return best?.id;
}

function normalizeNode(value: unknown, seen: Set<string>, depth: number): LayoutNode | null {
  if (depth > 32 || value === null || typeof value !== "object") return null;
  const node = value as Record<string, unknown>;
  if (node["kind"] === "pane") {
    const id = node["id"];
    if (typeof id !== "string" || !ID_PATTERN.test(id) || seen.has(id)) return null;
    seen.add(id);
    return { kind: "pane", id };
  }
  if (node["kind"] !== "split" || (node["dir"] !== "row" && node["dir"] !== "col")) return null;
  const rawChildren = Array.isArray(node["children"]) ? node["children"] : [];
  const rawWeights = Array.isArray(node["weights"]) ? node["weights"] : [];
  const children: LayoutNode[] = [];
  const weights: number[] = [];
  rawChildren.forEach((child, i) => {
    const next = normalizeNode(child, seen, depth + 1);
    if (next === null) return;
    children.push(next);
    const w = rawWeights[i];
    weights.push(typeof w === "number" && Number.isFinite(w) && w > 0 ? w : 1);
  });
  if (children.length === 0) return null;
  if (children.length === 1) return children[0]!;
  return { kind: "split", dir: node["dir"], children, weights };
}

/** 校验并规整外部传入的布局（宿主收 PUT、浏览器读缓存时用）；无效返回 null。 */
export function normalizeLayout(value: unknown): TerminalLayout | null {
  if (value === null || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw["tabs"])) return null;
  const seen = new Set<string>();
  const tabs: TerminalTab[] = [];
  for (const item of raw["tabs"]) {
    if (item === null || typeof item !== "object") continue;
    const t = item as Record<string, unknown>;
    const id = t["id"];
    if (typeof id !== "string" || !ID_PATTERN.test(id) || tabs.some((x) => x.id === id)) continue;
    const root = normalizeNode(t["root"], seen, 0);
    if (root === null) continue;
    const ids = paneIds(root);
    const focus = typeof t["focus"] === "string" && ids.includes(t["focus"]) ? t["focus"] : ids[0]!;
    const title = typeof t["title"] === "string" && t["title"].trim() !== "" ? t["title"].trim().slice(0, 200) : undefined;
    tabs.push(title === undefined ? { id, root, focus } : { id, title, root, focus });
  }
  const active = typeof raw["active"] === "string" && tabs.some((t) => t.id === raw["active"]) ? raw["active"] : (tabs[0]?.id ?? "");
  return { version: 1, tabs, active };
}
