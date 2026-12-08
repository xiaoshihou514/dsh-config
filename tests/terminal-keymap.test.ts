import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAPPINGS,
  KeySequencer,
  canonicalKey,
  eventKey,
  keyBytes,
  parseAction,
  parseMappings,
  type KeyLike,
} from "../src/terminal/keymap.ts";

const key = (code: string, k: string, mods: Partial<KeyLike> = {}): KeyLike => ({
  code,
  key: k,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...mods,
});

describe("kitty 键名", () => {
  it("修饰键排序、别名、大写字母视为 shift", () => {
    expect(canonicalKey("ctrl+a")).toBe("ctrl+a");
    expect(canonicalKey("shift+ctrl+A")).toBe("ctrl+shift+a");
    expect(canonicalKey("R")).toBe("shift+r");
    expect(canonicalKey("cmd+opt+-")).toBe("alt+super+minus");
    expect(canonicalKey("kitty_mod+t")).toBe("ctrl+shift+t");
    expect(canonicalKey("ctrl++")).toBe("ctrl+plus");
    expect(canonicalKey("hyper+a")).toBeNull();
  });

  it("浏览器按键按物理键位规整（shift 改写字符不影响键名）", () => {
    expect(eventKey(key("KeyA", "a", { ctrlKey: true }))).toBe("ctrl+a");
    expect(eventKey(key("Minus", "_", { shiftKey: true }))).toBe("shift+minus");
    expect(eventKey(key("Backslash", "\\"))).toBe("backslash");
    expect(eventKey(key("Digit3", "#", { shiftKey: true }))).toBe("shift+3");
    expect(eventKey(key("KeyR", "R", { shiftKey: true }))).toBe("shift+r");
    expect(eventKey(key("ControlLeft", "Control", { ctrlKey: true }))).toBeNull();
  });

  it("前缀补发字节：ctrl+字母 → 控制字符", () => {
    expect(keyBytes("ctrl+a")).toBe("\x01");
    expect(keyBytes("ctrl+left_bracket")).toBe("\x1b");
    expect(keyBytes("alt+a")).toBeNull();
  });
});

describe("kitty 动作", () => {
  it("launch 的位置与目录", () => {
    expect(parseAction("launch --location=hsplit --cwd=last_reported")).toEqual({ kind: "split", dir: "col", cwd: "current" });
    expect(parseAction("launch --location vsplit")).toEqual({ kind: "split", dir: "row", cwd: "session" });
    expect(parseAction("launch --type=tab --cwd=current")).toEqual({ kind: "new_tab", cwd: "current" });
    expect(parseAction("launch --type=os-window")).toBeNull();
    expect(parseAction("neighboring_window top")).toEqual({ kind: "neighbor", dir: "up" });
    expect(parseAction("goto_tab 3")).toEqual({ kind: "goto_tab", index: 3 });
    expect(parseAction("goto_tab -1")).toBeNull();
    expect(parseAction("scroll_page_up")).toBeNull();
  });

  it("用户那组映射全部认得", () => {
    const bindings = parseMappings(DEFAULT_MAPPINGS);
    expect(bindings.map((b) => [b.keys.join(">"), b.action.kind])).toEqual([
      ["ctrl+a>c", "new_tab"],
      ["ctrl+a>minus", "split"],
      ["ctrl+a>backslash", "split"],
      ["ctrl+a>h", "neighbor"],
      ["ctrl+a>l", "neighbor"],
      ["ctrl+a>k", "neighbor"],
      ["ctrl+a>j", "neighbor"],
      ["ctrl+a>n", "next_tab"],
      ["ctrl+a>p", "previous_tab"],
      ["ctrl+a>x", "close_window"],
    ]);
  });

  it("后写的覆盖先写的，no_op 解除映射，不支持的动作忽略", () => {
    const bindings = parseMappings(`
map ctrl+a>c new_tab
map ctrl+a>c new_tab_with_cwd
map ctrl+a>x close_window
map ctrl+a>x no_op
map ctrl+shift+u kitten unicode_input
# map ctrl+a>z close_tab
`);
    expect(bindings).toEqual([{ keys: ["ctrl+a", "c"], action: { kind: "new_tab", cwd: "current" } }]);
  });
});

describe("多键序列", () => {
  const seq = () => new KeySequencer(parseMappings(DEFAULT_MAPPINGS));

  it("前缀 → 等待 → 命中", () => {
    const s = seq();
    expect(s.feed("ctrl+a")).toEqual({ kind: "pending" });
    expect(s.pending).toEqual(["ctrl+a"]);
    expect(s.feed("minus")).toEqual({ kind: "action", action: { kind: "split", dir: "col", cwd: "current" } });
    expect(s.pending).toEqual([]);
  });

  it("不是前缀的键照常交给终端", () => {
    expect(seq().feed("ctrl+c")).toEqual({ kind: "none" });
    expect(seq().feed("x")).toEqual({ kind: "none" });
  });

  it("前缀后接未映射的键：补发前缀，当前键照常处理", () => {
    const s = seq();
    s.feed("ctrl+a");
    expect(s.feed("e")).toEqual({ kind: "unmatched", prefix: ["ctrl+a"], swallow: false });
    expect(s.pending).toEqual([]);
  });

  it("ctrl+a ctrl+a：只给程序一个 ctrl+a", () => {
    const s = seq();
    s.feed("ctrl+a");
    expect(s.feed("ctrl+a")).toEqual({ kind: "unmatched", prefix: ["ctrl+a"], swallow: true });
    expect(s.feed("c")).toEqual({ kind: "none" });
  });
});

import { effectiveMappings as effective } from "../src/terminal/keymap.ts";

describe("kitty 自带的复制粘贴快捷键", () => {
  it("默认有 ctrl+shift+c / ctrl+shift+v", () => {
    const bindings = effective("map ctrl+a>c new_tab_with_cwd");
    expect(bindings.find((b) => b.keys.join(">") === "ctrl+shift+c")?.action).toEqual({ kind: "copy" });
    expect(bindings.find((b) => b.keys.join(">") === "ctrl+shift+v")?.action).toEqual({ kind: "paste" });
  });

  it("用户可用 no_op 解除，clear_all_shortcuts 去掉全部自带", () => {
    expect(effective("map ctrl+shift+c no_op").some((b) => b.keys.join(">") === "ctrl+shift+c")).toBe(false);
    expect(effective("clear_all_shortcuts yes\nmap ctrl+a>c new_tab").some((b) => b.action.kind === "paste")).toBe(false);
  });
});
