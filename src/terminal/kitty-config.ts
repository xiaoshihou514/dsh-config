/**
 * 读用户的 kitty 配置，让网页终端与 kitty 手感一致：快捷键（`map`）、字体、光标、配色、
 * 默认 shell、回滚行数。只认用得到的几项，其余忽略；读不到时全部用默认值。
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export interface TerminalAppearance {
  readonly fontFamily?: string;
  /** kitty 的 font_size（pt）；浏览器按 px 用。 */
  readonly fontSize?: number;
  readonly cursorStyle?: "block" | "bar" | "underline";
  readonly cursorBlink?: boolean;
  readonly scrollback?: number;
  /** 前景 / 背景 / 光标 / 选区 / color0–15，键名用 xterm 的 ITheme。 */
  readonly theme: Readonly<Record<string, string>>;
  readonly activeBorder?: string;
  readonly inactiveBorder?: string;
}

export interface KittyConfig {
  /** 全部 `map` 行（按出现顺序，含 include 进来的）。 */
  readonly mappings: string;
  readonly appearance: TerminalAppearance;
  /** `shell` 选项（如 `fish`），没有为 undefined。 */
  readonly shell?: string;
}

const ANSI = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
];

const THEME_KEYS: Record<string, string> = {
  foreground: "foreground",
  background: "background",
  cursor: "cursor",
  cursor_text_color: "cursorAccent",
  selection_background: "selectionBackground",
  selection_foreground: "selectionForeground",
};

const COLOR = /^#(?:[\da-f]{3}|[\da-f]{6})$/i;

/** 解析已经展开 include 的配置文本（纯函数，测试出口）。 */
export function parseKittyConfig(text: string): KittyConfig {
  const mappings: string[] = [];
  const theme: Record<string, string> = {};
  let fontFamily: string | undefined;
  let fontSize: number | undefined;
  let cursorStyle: TerminalAppearance["cursorStyle"];
  let cursorBlink: boolean | undefined;
  let scrollback: number | undefined;
  let activeBorder: string | undefined;
  let inactiveBorder: string | undefined;
  let shell: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const space = line.search(/\s/);
    const key = space < 0 ? line : line.slice(0, space);
    const value = space < 0 ? "" : line.slice(space).trim();
    if (key === "map") {
      mappings.push(line);
      continue;
    }
    const color = value.split(/\s+/)[0] ?? "";
    const themeKey = THEME_KEYS[key];
    if (themeKey !== undefined && COLOR.test(color)) theme[themeKey] = color;
    const ansi = /^color(\d{1,2})$/.exec(key);
    if (ansi !== null && Number(ansi[1]) < 16 && COLOR.test(color)) theme[ANSI[Number(ansi[1])]!] = color;
    switch (key) {
      case "font_family":
        if (value !== "" && value !== "monospace") fontFamily = value;
        break;
      case "font_size": {
        const n = Number(value);
        if (Number.isFinite(n) && n >= 6 && n <= 72) fontSize = n;
        break;
      }
      case "cursor_shape":
        cursorStyle = value === "beam" ? "bar" : value === "underline" ? "underline" : value === "block" ? "block" : cursorStyle;
        break;
      case "cursor_blink_interval": {
        const n = Number(value);
        if (Number.isFinite(n)) cursorBlink = n !== 0;
        break;
      }
      case "scrollback_lines": {
        const n = Number(value);
        if (Number.isInteger(n) && n > 0) scrollback = Math.min(n, 100_000);
        break;
      }
      case "active_border_color":
        if (COLOR.test(color)) activeBorder = color;
        break;
      case "inactive_border_color":
        if (COLOR.test(color)) inactiveBorder = color;
        break;
      case "shell":
        if (value !== "" && value !== ".") shell = value;
        break;
    }
  }
  return {
    mappings: mappings.join("\n"),
    ...(shell === undefined ? {} : { shell }),
    appearance: {
      theme,
      ...(fontFamily === undefined ? {} : { fontFamily }),
      ...(fontSize === undefined ? {} : { fontSize }),
      ...(cursorStyle === undefined ? {} : { cursorStyle }),
      ...(cursorBlink === undefined ? {} : { cursorBlink }),
      ...(scrollback === undefined ? {} : { scrollback }),
      ...(activeBorder === undefined ? {} : { activeBorder }),
      ...(inactiveBorder === undefined ? {} : { inactiveBorder }),
    },
  };
}

/** kitty 配置目录：`$KITTY_CONFIG_DIRECTORY` → `$XDG_CONFIG_HOME/kitty` → `~/.config/kitty`。 */
export function kittyConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env["KITTY_CONFIG_DIRECTORY"]) return env["KITTY_CONFIG_DIRECTORY"];
  return join(env["XDG_CONFIG_HOME"] || join(homedir(), ".config"), "kitty");
}

/** 读 kitty.conf 并展开 include（相对路径按所在文件目录，最多 8 层，防环）。 */
export async function loadKittyConfigText(dir = kittyConfigDir()): Promise<string | null> {
  const seen = new Set<string>();
  const expand = async (file: string, depth: number): Promise<string | null> => {
    if (depth > 8 || seen.has(file)) return "";
    seen.add(file);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      return depth === 0 ? null : "";
    }
    const out: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*include\s+(.+?)\s*$/.exec(line);
      if (m === null) {
        out.push(line);
        continue;
      }
      const target = m[1]!.replace(/^~(?=\/)/, homedir());
      out.push((await expand(isAbsolute(target) ? target : join(dirname(file), target), depth + 1)) ?? "");
    }
    return out.join("\n");
  };
  return expand(join(dir, "kitty.conf"), 0);
}
