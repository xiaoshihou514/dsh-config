/**
 * 按需加载的浏览器脚本（终端 xterm 视图、办公室 3D 场景）：挂在 DSH 连接层的精确路由
 * `ctx.connection.fetch.register()` 上（`/api/` 下，只有本机所有者能取），带协商缓存。
 * 这类整段脚本不是 Remote 方法能表达的，官方给的正是这个扩展点。
 */

import { readFile, stat } from "node:fs/promises";
import type { Context } from "@deepseek-ai/cordis";

export const SCRIPT_PREFIX = "/api/dsh-config";

interface ConnectionLike {
  fetch: {
    register(route: {
      path: string;
      methods: readonly string[];
      requestBody: "buffered" | "streaming";
      fetch(request: Request): Promise<Response>;
    }): () => void;
  };
}

/** 注册一个脚本路由（`/api/dsh-config/<name>`），内容取自 file。 */
export function registerScript(ctx: Context, name: string, file: string, warn: (message: string) => void): void {
  const connection = (ctx as unknown as { get(name: string): unknown }).get("connection") as ConnectionLike | undefined;
  if (connection === undefined) {
    warn(`没有连接层服务，脚本 ${name} 不可用`);
    return;
  }
  ctx.effect(
    () =>
      connection.fetch.register({
        path: `${SCRIPT_PREFIX}/${name}`,
        methods: ["GET"],
        requestBody: "buffered",
        async fetch(request) {
          try {
            const info = await stat(file);
            const etag = `"${info.mtimeMs.toString(36)}-${info.size.toString(36)}"`;
            if (request.headers.get("if-none-match") === etag) {
              return new Response(null, { status: 304, headers: { etag, "cache-control": "no-cache" } });
            }
            return new Response(await readFile(file), {
              status: 200,
              headers: {
                etag,
                "cache-control": "no-cache",
                "content-type": "text/javascript; charset=utf-8",
                "x-content-type-options": "nosniff",
              },
            });
          } catch (error) {
            warn(`读取脚本 ${name} 失败：${String(error)}`);
            return new Response("not found", { status: 404 });
          }
        },
      }),
    `dsh-config: script ${name}`,
  );
}
