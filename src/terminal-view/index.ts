/**
 * 终端窗格视图（浏览器 ESM，按需加载，不进主 client bundle）。
 *
 * 不依赖 React：主 bundle 里的终端工作区（client/terminal/）给每个窗格一个 DOM 元素，
 * 本模块在上面开一个 xterm，经主 bundle 给的数据通道（Remote 双工流）接上宿主的窗格。断线自动
 * 重连，重连后宿主先发整屏快照，所以窗格元素在页面里挪位置、刷新页面都不丢内容。
 */

import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import xtermCss from "virtual:xterm-css";
import type { TerminalAppearance } from "../terminal/kitty-config.ts";
import type { ClientMessage, ServerMessage } from "../terminal/protocol.ts";

/** 窗格数据通道（由主 bundle 经 Remote 实现，见 client/terminal/transport.ts）。 */
export interface PaneTransport {
  open(
    params: { sessionId: string; paneId: string; from: string | null; cols: number; rows: number },
    onMessage: (message: ServerMessage) => void,
    onFatal: (reason: string) => void,
  ): { send(message: ClientMessage): void; close(): void };
}

export interface PaneOptions {
  readonly element: HTMLElement;
  readonly transport: PaneTransport;
  readonly sessionId: string;
  readonly paneId: string;
  /** 新窗格从哪个窗格继承当前目录（只在第一次连接时带）。 */
  readonly inheritFrom?: string | undefined;
  readonly appearance: TerminalAppearance;
  /** kitty 没配颜色时用 DSH 当前主题的前景 / 背景。 */
  readonly fallback: { readonly background: string; readonly foreground: string };
  /** 返回 false 表示这个键事件由调用方处理（快捷键），xterm 不再处理。 */
  readonly onKey: (event: KeyboardEvent) => boolean;
  readonly onFocus: () => void;
  readonly onExit: () => void;
  readonly onTitle: (title: string) => void;
}

export interface PaneHandle {
  focus(): void;
  /** 按元素尺寸重排行列（元素大小变化时会自动调用）。 */
  fit(): void;
  /** 直接发给程序（例如补发被吞掉的前缀键）。 */
  input(data: string): void;
  /** 把选中的文字复制到剪贴板（kitty 的 copy_to_clipboard）；没选中时什么也不做。 */
  copySelection(): void;
  /** 从剪贴板粘贴（kitty 的 paste_from_clipboard；程序开了括号粘贴模式时按括号粘贴发送）。 */
  pasteClipboard(): void;
  /** 结束 shell 进程（kitty 的 close_window）。 */
  kill(): void;
  /** 只断开视图，进程保留。 */
  dispose(): void;
}

/** xterm 自带样式 + 窗格内边距（视图脚本加载后由主 bundle 交给 React 管理的样式节点）。 */
export const VIEW_CSS = `${xtermCss}
.dsct-xterm { position: absolute; inset: 4px 2px 2px 6px; }
.dsct-xterm .xterm-viewport { scrollbar-width: thin; }
`;

async function fontsReady(family: string, size: number): Promise<void> {
  const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
  if (fonts === undefined) return;
  const first = family.split(",")[0]!.trim();
  await Promise.race([
    Promise.all([fonts.load(`${size}px ${first}`), fonts.load(`bold ${size}px ${first}`)]).catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ]);
}

/** 字体：kitty 的 font_family 在前，再接 Nerd Font 符号与通用等宽字体。 */
export function fontStack(family: string | undefined): string {
  const quote = (name: string) => (/^[\w-]+$/.test(name) ? name : `"${name.replace(/"/g, "")}"`);
  const names = [family, "Symbols Nerd Font Mono", "JetBrains Mono", "Fira Code", "Menlo", "Consolas", "monospace"]
    .filter((n): n is string => n !== undefined && n !== "")
    .filter((n, i, all) => all.indexOf(n) === i);
  return names.map((n) => (n === "monospace" ? n : quote(n))).join(", ");
}

export async function createPane(options: PaneOptions): Promise<PaneHandle> {
  const { appearance } = options;
  const fontFamily = fontStack(appearance.fontFamily);
  const fontSize = appearance.fontSize ?? 14;
  await fontsReady(fontFamily, fontSize);

  const theme: ITheme = {
    background: options.fallback.background,
    foreground: options.fallback.foreground,
    ...appearance.theme,
  };
  const term = new Terminal({
    allowProposedApi: true,
    fontFamily,
    fontSize,
    lineHeight: 1.1,
    cursorStyle: appearance.cursorStyle ?? "block",
    cursorBlink: appearance.cursorBlink ?? false,
    scrollback: appearance.scrollback ?? 5000,
    theme,
    macOptionIsMeta: true,
    allowTransparency: false,
    drawBoldTextInBrightColors: false,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const unicode = new Unicode11Addon();
  term.loadAddon(unicode);
  term.unicode.activeVersion = "11";
  term.loadAddon(new WebLinksAddon((event, uri) => {
    event.preventDefault();
    window.open(uri, "_blank", "noopener");
  }));

  const host = document.createElement("div");
  host.className = "dsct-xterm";
  options.element.append(host);
  term.open(host);
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    term.loadAddon(webgl);
  } catch {
    // 没有 WebGL 时用默认的 DOM 渲染
  }
  term.attachCustomKeyEventHandler((event) => options.onKey(event));
  term.textarea?.addEventListener("focus", () => options.onFocus());
  term.onTitleChange((title) => options.onTitle(title));

  let disposed = false;
  let exited = false;
  let channel: { send(message: ClientMessage): void; close(): void } | undefined;

  const sendMessage = (message: ClientMessage): void => {
    channel?.send(message);
  };

  let hidden = true;
  const doFit = (): void => {
    if (disposed) return;
    if (host.clientWidth === 0 || host.clientHeight === 0) {
      hidden = true;
      return;
    }
    // 从隐藏（切走的标签）变回可见：WebGL 画面要整屏重画，否则光标等不出现
    if (hidden) {
      hidden = false;
      term.refresh(0, term.rows - 1);
    }
    const before = `${term.cols}x${term.rows}`;
    try {
      fit.fit();
    } catch {
      return;
    }
    if (`${term.cols}x${term.rows}` !== before) sendMessage({ t: "r", cols: term.cols, rows: term.rows });
  };

  const connect = (): void => {
    doFit();
    channel = options.transport.open(
      { sessionId: options.sessionId, paneId: options.paneId, from: options.inheritFrom ?? null, cols: term.cols, rows: term.rows },
      (message) => {
        if (disposed) return;
        if (message.t === "o") term.write(message.d);
        else if (message.t === "snap") {
          term.reset();
          if (message.cols !== term.cols || message.rows !== term.rows) term.resize(message.cols, message.rows);
          term.write(message.data, () => doFit());
        } else if (message.t === "exit") {
          if (exited) return;
          exited = true;
          options.onExit();
        } else if (message.t === "err") {
          term.write(`\r\n\x1b[31m${message.message}\x1b[0m\r\n`);
        }
      },
      (reason) => {
        if (!disposed) term.write(`\r\n\x1b[31m${reason}\x1b[0m\r\n`);
      },
    );
  };

  term.onData((data) => sendMessage({ t: "i", d: data }));
  term.onBinary((data) => sendMessage({ t: "i", d: data }));

  let frame = 0;
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(doFit);
  });
  observer.observe(host);
  connect();

  return {
    focus() {
      term.focus();
      term.refresh(0, term.rows - 1);
    },
    fit: doFit,
    input: (data) => sendMessage({ t: "i", d: data }),
    copySelection() {
      const text = term.getSelection();
      if (text === "") return;
      void navigator.clipboard?.writeText(text).catch(() => {
        // 没有剪贴板权限：退回旧接口（xterm 的隐藏输入框里放上选区再复制）
        const area = term.textarea;
        if (area === undefined) return;
        const previous = area.value;
        area.value = text;
        area.select();
        document.execCommand("copy");
        area.value = previous;
      });
    },
    pasteClipboard() {
      void navigator.clipboard
        ?.readText()
        .then((text) => {
          if (text !== "" && !disposed) term.paste(text);
        })
        .catch(() => {
          term.write("\r\n\x1b[33m浏览器没有给剪贴板读取权限：请在地址栏允许剪贴板，或用右键菜单粘贴\x1b[0m\r\n");
        });
    },
    kill() {
      sendMessage({ t: "close" });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
      channel?.close();
      term.dispose();
      host.remove();
    },
  };
}
