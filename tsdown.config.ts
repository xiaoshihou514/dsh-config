import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "tsdown";
import { tc39Decorators } from "./scripts/tc39-decorators.ts";

const clientExternals = ["react", "react/jsx-runtime", "react-dom", "@deepseek-ai/dsh-client-ui-primitives/client"];

/** `virtual:xterm-css`：xterm 自带样式的文本（终端视图注入页面；tsdown 不处理 .css 导入）。 */
const xtermCss = {
  name: "xterm-css",
  resolveId(id: string) {
    return id === "virtual:xterm-css" ? "\0xterm-css" : null;
  },
  load(id: string) {
    if (id !== "\0xterm-css") return null;
    const file = join(process.cwd(), "node_modules/@xterm/xterm/css/xterm.css");
    return { code: `export default ${JSON.stringify(readFileSync(file, "utf8"))};`, moduleType: "js" as const };
  },
};

export default defineConfig([
  {
    entry: {
      index: "src/index.ts",
      "usage-api": "src/usage-api.ts",
      opencode: "src/opencode-provider.ts",
      "opencode-backend": "src/opencode-backend.ts",
      "inject-once": "src/inject-once.ts",
      "overflow-recovery": "src/overflow-recovery.ts",
      "session-activity": "src/session-activity.ts",
      "agent-office": "src/agent-office.ts",
      "team-model": "src/team-model.ts",
      "terminal-host": "src/terminal-host.ts",
      "auto-continue": "src/auto-continue.ts",
      "quota-filter": "src/quota-filter.ts",
    },
    dts: true,
    fixedExtension: false,
    format: "esm",
    outDir: "lib",
    platform: "node",
    splitting: false,
    // Remote 方法的参数名就是线上字段名：不能压缩
    minify: false,
    plugins: [tc39Decorators],
  },
  {
    // 办公室 3D 场景：浏览器 ESM，由宿主路由按需提供，不进主 client bundle。
    entry: { "office-scene": "src/office-scene/index.ts" },
    outDir: "lib",
    format: "esm",
    platform: "browser",
    dts: false,
    clean: false,
    splitting: false,
    minify: true,
    noExternal: () => true,
  },
  {
    // 终端窗格视图：浏览器 ESM（xterm），由宿主路由按需提供，不进主 client bundle。
    entry: { "terminal-view": "src/terminal-view/index.ts" },
    outDir: "lib",
    format: "esm",
    platform: "browser",
    dts: false,
    clean: false,
    splitting: false,
    minify: true,
    noExternal: () => true,
    plugins: [xtermCss],
  },
  {
    entry: { client: "src/client/index.ts" },
    outDir: "lib",
    format: "cjs",
    platform: "browser",
    dts: false,
    clean: false,
    splitting: false,
    external: clientExternals,
    noExternal: (id: string) =>
      clientExternals.includes(id) ? undefined : true,
    outputOptions: {
      entryFileNames: "client.js",
      banner:
        "window.__ModuleLoader__.load({ id: 'dsh-config', factory: (require) => {",
      footer: "return module.exports; } });",
      intro: "var module = { exports: {} }; var exports = module.exports;",
    },
  },
]);
