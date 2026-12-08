/**
 * kitty 快捷键：解析 `map` 行、把浏览器按键事件规整成 kitty 键名、按多键序列匹配。
 *
 * 只认终端会话用得到的动作（标签、分屏、窗格间移动、关闭）；其余 `map` 行忽略。
 * 宿主读 `~/.config/kitty/kitty.conf`（含 include）把 `map` 行交给浏览器，读不到时
 * 用 {@link DEFAULT_MAPPINGS}。
 */

import type { Direction, SplitDir } from "./layout.ts";

export type KittyAction =
  | { readonly kind: "new_tab"; readonly cwd: "current" | "session" }
  | { readonly kind: "split"; readonly dir: SplitDir; readonly cwd: "current" | "session" }
  | { readonly kind: "neighbor"; readonly dir: Direction }
  | { readonly kind: "next_tab" }
  | { readonly kind: "previous_tab" }
  | { readonly kind: "goto_tab"; readonly index: number }
  | { readonly kind: "close_window" }
  | { readonly kind: "close_tab" }
  | { readonly kind: "set_tab_title" }
  | { readonly kind: "select_tab" }
  | { readonly kind: "copy" }
  | { readonly kind: "paste" };

export interface Binding {
  /** 规整后的键序列，如 `["ctrl+a", "c"]`。 */
  readonly keys: readonly string[];
  readonly action: KittyAction;
}

/** 用户 kitty 配置里的那一组（读不到 kitty 配置时用）。 */
export const DEFAULT_MAPPINGS = `
map ctrl+a>c new_tab_with_cwd
map ctrl+a>minus launch --location=hsplit --cwd=last_reported
map ctrl+a>backslash launch --location=vsplit --cwd=last_reported
map ctrl+a>h neighboring_window left
map ctrl+a>l neighboring_window right
map ctrl+a>k neighboring_window up
map ctrl+a>j neighboring_window down
map ctrl+a>n next_tab
map ctrl+a>p previous_tab
map ctrl+a>x close_window
`;

const MOD_ALIASES: Record<string, string> = {
  ctrl: "ctrl",
  control: "ctrl",
  "⌃": "ctrl",
  alt: "alt",
  opt: "alt",
  option: "alt",
  "⌥": "alt",
  shift: "shift",
  "⇧": "shift",
  super: "super",
  cmd: "super",
  command: "super",
  meta: "super",
  "⌘": "super",
};
const MOD_ORDER = ["ctrl", "alt", "shift", "super"];

const KEY_ALIASES: Record<string, string> = {
  "-": "minus",
  "=": "equal",
  "\\": "backslash",
  "[": "left_bracket",
  "]": "right_bracket",
  ";": "semicolon",
  "'": "apostrophe",
  ",": "comma",
  ".": "period",
  "/": "slash",
  "`": "grave",
  esc: "escape",
  return: "enter",
  page_up: "page_up",
  pgup: "page_up",
  pgdn: "page_down",
  arrow_left: "left",
  arrow_right: "right",
  arrow_up: "up",
  arrow_down: "down",
};

/**
 * 规整一个 kitty 键（`ctrl+a`、`shift+minus`、`R`）：修饰键排成固定顺序，单个大写字母
 * 视为 shift+小写，符号换成 kitty 的名字。`kitty_mod` 按 kitty 默认展开为 ctrl+shift。
 */
export function canonicalKey(spec: string): string | null {
  const parts = spec.trim().split("+");
  // 「ctrl++」这类写法：最后一段是空串，键本身是「+」
  if (parts.length > 1 && parts[parts.length - 1] === "") {
    parts.splice(parts.length - 2, 2, "plus");
  }
  let rawKey = parts.pop();
  if (rawKey === undefined || rawKey === "") return null;
  const mods = new Set<string>();
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "kitty_mod") {
      mods.add("ctrl");
      mods.add("shift");
      continue;
    }
    const mod = MOD_ALIASES[lower];
    if (mod === undefined) return null;
    mods.add(mod);
  }
  if (/^[A-Z]$/.test(rawKey)) {
    mods.add("shift");
    rawKey = rawKey.toLowerCase();
  }
  const lowerKey = rawKey.toLowerCase();
  const key = KEY_ALIASES[rawKey] ?? KEY_ALIASES[lowerKey] ?? lowerKey;
  return [...MOD_ORDER.filter((m) => mods.has(m)), key].join("+");
}

/** `--key=value` 形式的选项。 */
function option(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === `--${name}`) return args[i + 1];
    if (arg.startsWith(`--${name}=`)) return arg.slice(name.length + 3);
  }
  return undefined;
}

/** 解析动作部分（`map` 行键序列之后的内容）；不支持的动作返回 null。 */
export function parseAction(text: string): KittyAction | null {
  const words = text.trim().split(/\s+/);
  const [name, ...args] = words;
  switch (name) {
    case "new_tab_with_cwd":
      return { kind: "new_tab", cwd: "current" };
    case "new_tab":
      return { kind: "new_tab", cwd: "session" };
    case "new_window_with_cwd":
      return { kind: "split", dir: "row", cwd: "current" };
    case "new_window":
      return { kind: "split", dir: "row", cwd: "session" };
    case "launch": {
      const cwd = option(args, "cwd");
      const inherit = cwd === "current" || cwd === "last_reported" || cwd === "oldest";
      const type = option(args, "type");
      const location = option(args, "location");
      if (type === "tab") return { kind: "new_tab", cwd: inherit ? "current" : "session" };
      if (type !== undefined && type !== "window") return null;
      if (location === "hsplit") return { kind: "split", dir: "col", cwd: inherit ? "current" : "session" };
      if (location === "vsplit" || location === "split" || location === undefined) {
        return { kind: "split", dir: "row", cwd: inherit ? "current" : "session" };
      }
      return null;
    }
    case "neighboring_window": {
      const dir = args[0];
      if (dir === "left" || dir === "right" || dir === "up" || dir === "down") return { kind: "neighbor", dir };
      if (dir === "top") return { kind: "neighbor", dir: "up" };
      if (dir === "bottom") return { kind: "neighbor", dir: "down" };
      return null;
    }
    case "next_tab":
      return { kind: "next_tab" };
    case "previous_tab":
      return { kind: "previous_tab" };
    case "goto_tab": {
      const n = Number(args[0]);
      return Number.isInteger(n) && n >= 1 ? { kind: "goto_tab", index: n } : null;
    }
    case "close_window":
      return { kind: "close_window" };
    case "close_tab":
      return { kind: "close_tab" };
    case "set_tab_title":
      return { kind: "set_tab_title" };
    case "select_tab":
      return { kind: "select_tab" };
    case "copy_to_clipboard":
    case "copy_or_interrupt":
    case "copy_and_clear_or_interrupt":
      return { kind: "copy" };
    case "paste_from_clipboard":
    case "paste_from_selection":
      return { kind: "paste" };
    default:
      return null;
  }
}

/**
 * kitty 自带的快捷键（用户配置之前生效，用户可用同键的 `map` 覆盖或 `no_op` 解除；
 * kitty 的 `clear_all_shortcuts yes` 也会去掉它们）。
 */
export const BUILTIN_MAPPINGS = `
map ctrl+shift+c copy_to_clipboard
map ctrl+shift+v paste_from_clipboard
`;

/** 实际生效的映射：kitty 自带的在前，用户配置在后。 */
export function effectiveMappings(conf: string): Binding[] {
  if (/^\s*clear_all_shortcuts\s+(yes|y|true)\s*$/m.test(conf)) return parseMappings(conf);
  return parseMappings(`${BUILTIN_MAPPINGS}\n${conf}`);
}

/** 从 kitty 配置文本里取出支持的 `map` 行（后写的同键覆盖先写的；动作 `no_op` 解除映射）。 */
export function parseMappings(conf: string): Binding[] {
  const byKeys = new Map<string, Binding | null>();
  for (const rawLine of conf.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("map ")) continue;
    const rest = line.slice(4).trim();
    const space = rest.search(/\s/);
    if (space < 0) continue;
    let keyPart = rest.slice(0, space);
    let actionPart = rest.slice(space).trim();
    // `map --when-focus-on ... keys action` 等带选项的写法：跳过选项
    while (keyPart.startsWith("--")) {
      const next = actionPart.search(/\s/);
      if (next < 0) break;
      keyPart = actionPart.slice(0, next);
      actionPart = actionPart.slice(next).trim();
    }
    const keys = keyPart.split(">").map(canonicalKey);
    if (keys.length === 0 || keys.some((k) => k === null)) continue;
    const id = keys.join(">");
    const action = parseAction(actionPart);
    if (action === null) {
      // 显式解除（no_op / discard_event）或不支持的动作：之前同键的映射作废
      byKeys.set(id, null);
      continue;
    }
    byKeys.set(id, { keys: keys as string[], action });
  }
  return [...byKeys.values()].filter((b): b is Binding => b !== null);
}

const CODE_NAMES: Record<string, string> = {
  Minus: "minus",
  Equal: "equal",
  Backslash: "backslash",
  IntlBackslash: "backslash",
  BracketLeft: "left_bracket",
  BracketRight: "right_bracket",
  Semicolon: "semicolon",
  Quote: "apostrophe",
  Comma: "comma",
  Period: "period",
  Slash: "slash",
  Backquote: "grave",
  Space: "space",
  Enter: "enter",
  NumpadEnter: "enter",
  Escape: "escape",
  Tab: "tab",
  Backspace: "backspace",
  Delete: "delete",
  Insert: "insert",
  Home: "home",
  End: "end",
  PageUp: "page_up",
  PageDown: "page_down",
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
};

export interface KeyLike {
  readonly code: string;
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly metaKey: boolean;
}

/** 浏览器按键 → kitty 键名（按物理键位，不受 shift 改写字符影响）；纯修饰键返回 null。 */
export function eventKey(event: KeyLike): string | null {
  if (["Control", "Shift", "Alt", "Meta", "AltGraph", "CapsLock", "OS"].includes(event.key)) return null;
  let key: string | undefined;
  const code = event.code;
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3).toLowerCase();
  else if (/^Digit\d$/.test(code)) key = code.slice(5);
  else if (/^F\d{1,2}$/.test(code)) key = code.toLowerCase();
  else key = CODE_NAMES[code];
  if (key === undefined) {
    const k = event.key;
    if (k.length === 0 || k === "Unidentified" || k === "Dead") return null;
    key = KEY_ALIASES[k] ?? k.toLowerCase();
  }
  const mods = [event.ctrlKey && "ctrl", event.altKey && "alt", event.shiftKey && "shift", event.metaKey && "super"].filter(
    (m): m is string => m !== false,
  );
  return [...mods, key].join("+");
}

/** 前缀未匹配时要补发给程序的字节（只认 ctrl+字母 / ctrl+若干符号）；补发不了返回 null。 */
export function keyBytes(key: string): string | null {
  const match = /^ctrl\+([a-z]|left_bracket|backslash|right_bracket|space)$/.exec(key);
  if (match === null) return null;
  const name = match[1]!;
  if (name.length === 1) return String.fromCharCode(name.charCodeAt(0) - 96);
  return { left_bracket: "\x1b", backslash: "\x1c", right_bracket: "\x1d", space: "\x00" }[name] ?? null;
}

export type FeedResult =
  /** 不是任何序列的开头，照常交给终端。 */
  | { readonly kind: "none" }
  /** 序列还没完，吞掉这个键等下一个。 */
  | { readonly kind: "pending" }
  /** 完整命中。 */
  | { readonly kind: "action"; readonly action: KittyAction }
  /**
   * 之前吞掉的前缀没能凑成序列：`prefix` 要补发给程序；`swallow` 为假时当前键照常交给终端，
   * 为真（又按了一次前缀，如 ctrl+a ctrl+a）时当前键吞掉——合起来只给程序一个前缀键。
   */
  | { readonly kind: "unmatched"; readonly prefix: readonly string[]; readonly swallow: boolean };

/** 多键序列匹配器：按键逐个喂进来。 */
export class KeySequencer {
  private buffer: string[] = [];

  constructor(private readonly bindings: readonly Binding[]) {}

  get pending(): readonly string[] {
    return this.buffer;
  }

  reset(): void {
    this.buffer = [];
  }

  feed(key: string): FeedResult {
    const seq = [...this.buffer, key];
    const candidates = this.bindings.filter(
      (b) => b.keys.length >= seq.length && seq.every((k, i) => b.keys[i] === k),
    );
    const exact = candidates.find((b) => b.keys.length === seq.length);
    if (exact !== undefined) {
      this.buffer = [];
      return { kind: "action", action: exact.action };
    }
    if (candidates.length > 0) {
      this.buffer = seq;
      return { kind: "pending" };
    }
    const prefix = this.buffer;
    this.buffer = [];
    if (prefix.length === 0) return { kind: "none" };
    return { kind: "unmatched", prefix, swallow: prefix.length === 1 && prefix[0] === key };
  }
}
