/**
 * 插件样式：交给 React 管理的 `<style>`（React 19 按 href 去重、提到 head，卸载时一并收走），
 * 不由插件自己往页面里插节点。
 */

import { createElement } from "react";

export function PluginStyle({ name, css }: { name: string; css: string }) {
  return createElement("style", { href: `dsh-config-${name}`, precedence: "dsh-config" } as never, css);
}
