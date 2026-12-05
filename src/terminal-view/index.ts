/**
 * 终端窗格视图（浏览器 ESM，按需加载，不进主 client bundle）。
 *
 * 不依赖 React：主 bundle 里的终端工作区（client/terminal/）给每个窗格一个 DOM 元素，
 * 本模块在上面开一个 xterm，连宿主的 `/dsh-config/terminal/ws`。断线自动重连，重连后
 * 宿主先发整屏快照，所以窗格元素在页面里挪位置、刷新页面都不丢内容。
 */

import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import xtermCss from "virtual:xterm-css";
import type { TerminalAppearance } from "../terminal/kitty-config.ts";
import type { ClientMessage, ServerMessage } from "../terminal/protocol.ts";

export interface PaneOptions {
  readonly element: HTMLElement;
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
  /** 结束 shell 进程（kitty 的 close_window）。 */
  kill(): void;
  /** 只断开视图，进程保留。 */
  dispose(): void;
}

let stylesInstalled = false;

/** xterm 自带样式 + 窗格内边距；只装一次。 */
export function installStyles(): void {
  if (stylesInstalled) return;
  stylesInstalled = true;
  const style = document.createElement("style");
  style.dataset["dshConfig"] = "terminal-view";
  style.textContent = `${xtermCss}
.dsct-xterm { position: absolute; inset: 4px 2px 2px 6px; }
.dsct-xterm .xterm-viewport { scrollbar-width: thin; }
`;
  document.head.append(style);
}

function wsUrl(params: Record<string, string>): string {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${location.host}/dsh-config/terminal/ws?${new URLSearchParams(params).toString()}`;
}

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
  installStyles();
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

  let socket: WebSocket | undefined;
  let disposed = false;
  let exited = false;
  let firstConnect = true;
  let retry = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const sendMessage = (message: ClientMessage): void => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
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
    if (disposed || exited) return;
    doFit();
    const params: Record<string, string> = {
      session: options.sessionId,
      pane: options.paneId,
      cols: String(term.cols),
      rows: String(term.rows),
    };
    if (firstConnect && options.inheritFrom !== undefined) params["from"] = options.inheritFrom;
    firstConnect = false;
    const ws = new WebSocket(wsUrl(params));
    socket = ws;
    ws.onmessage = (event) => {
      let message: ServerMessage;
      try {
        message = JSON.parse(String(event.data)) as ServerMessage;
      } catch {
        return;
      }
      if (message.t === "o") term.write(message.d);
      else if (message.t === "snap") {
        retry = 0;
        term.reset();
        if (message.cols !== term.cols || message.rows !== term.rows) term.resize(message.cols, message.rows);
        term.write(message.data, () => doFit());
      } else if (message.t === "exit") {
        exited = true;
        options.onExit();
      } else if (message.t === "err") {
        term.write(`\r\n\x1b[31m${message.message}\x1b[0m\r\n`);
      }
    };
    ws.onclose = (event) => {
      if (socket === ws) socket = undefined;
      if (disposed || exited) return;
      if (event.code === 4404 || event.code === 4403) {
        term.write(`\r\n\x1b[31m终端连接被拒绝（${event.reason || event.code}）\x1b[0m\r\n`);
        return;
      }
      retry = Math.min(retry + 1, 6);
      retryTimer = setTimeout(connect, 250 * 2 ** retry);
    };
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
    kill() {
      sendMessage({ t: "close" });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(retryTimer);
      cancelAnimationFrame(frame);
      observer.disconnect();
      socket?.close(1000, "view closed");
      term.dispose();
      host.remove();
    },
  };
}
