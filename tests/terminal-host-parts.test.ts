import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadKittyConfigText, parseKittyConfig } from "../src/terminal/kitty-config.ts";
import { commandName, parseTpgid } from "../src/terminal/proc.ts";

describe("kitty 配置", () => {
  it("取 map 行、字体、光标、配色、shell", () => {
    const config = parseKittyConfig(`
# 注释
map ctrl+a>c new_tab_with_cwd
font_family      Fira Code
font_size 15.0
cursor_shape beam
cursor_blink_interval 0
shell fish
background           #1F2224
foreground #a8aeb4
color1               #d89e98
color15 #9ba2a7
color16 #000000
selection_background #44494c
active_border_color   #738b58
url_color #42868d
`);
    expect(config.mappings).toBe("map ctrl+a>c new_tab_with_cwd");
    expect(config.shell).toBe("fish");
    expect(config.appearance).toEqual({
      fontFamily: "Fira Code",
      fontSize: 15,
      cursorStyle: "bar",
      cursorBlink: false,
      activeBorder: "#738b58",
      theme: {
        background: "#1F2224",
        foreground: "#a8aeb4",
        red: "#d89e98",
        brightWhite: "#9ba2a7",
        selectionBackground: "#44494c",
      },
    });
  });

  it("空配置全部缺省", () => {
    expect(parseKittyConfig("")).toEqual({ mappings: "", appearance: { theme: {} } });
  });

  it("展开 include（相对路径、嵌套、防环），没有 kitty.conf 返回 null", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kitty-"));
    try {
      await mkdir(join(dir, "sub"));
      await writeFile(join(dir, "kitty.conf"), "include sub/a.conf\nfont_size 12\n");
      await writeFile(join(dir, "sub", "a.conf"), "map ctrl+a>x close_window\ninclude b.conf\n");
      await writeFile(join(dir, "sub", "b.conf"), "include a.conf\nshell bash\n");
      const text = await loadKittyConfigText(dir);
      const config = parseKittyConfig(text ?? "");
      expect(config.mappings).toBe("map ctrl+a>x close_window");
      expect(config.shell).toBe("bash");
      expect(config.appearance.fontSize).toBe(12);
      expect(await loadKittyConfigText(join(dir, "missing"))).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("/proc 解析", () => {
  it("tpgid：命令名带括号和空格也能数对", () => {
    expect(parseTpgid("4321 (fish) S 4000 4321 4321 34817 5555 4194304 0 0")).toBe(5555);
    expect(parseTpgid("77 (my (odd) cmd) S 1 77 77 34817 77 0")).toBe(77);
    expect(parseTpgid("garbage")).toBeNull();
  });

  it("命令名：解释器跑脚本取脚本名，通用入口往上找包名", () => {
    expect(commandName(["/home/u/.local/bin/claude"])).toBe("claude");
    expect(commandName(["node", "/usr/lib/node_modules/@openai/codex/bin/codex.js"])).toBe("codex");
    expect(commandName(["node", "--no-warnings", "/home/u/.local/npm/bin/gemini"])).toBe("gemini");
    expect(commandName(["node", "/x/node_modules/@google/gemini-cli/dist/index.js"])).toBe("gemini-cli");
    expect(commandName(["-fish"])).toBe("fish");
    expect(commandName(["python3", "-m"])).toBe("python3");
    expect(commandName([])).toBeNull();
  });
});
