/**
 * 让终端里的反重力（agy）调用 DSH 的工具：招子代理 / 组员、发消息、任务板……
 *
 * 不走 MCP / ACP：agy 用它自己的终端工具运行命令行 `dsh-tool`，像人一样敲命令。命令经本机 Unix 套接字
 * （仅本用户可读写，另有每次启动随机生成的口令）发给插件，插件以那个 DSH 会话的智能体身份执行同名工具
 * （`ctx.tools.execute`，与模型自己调用走同一条管线：参数校验、权限、审批都照常），把结果文本打印出来。
 *
 * agy 的命令可能跑在它共享的服务进程里，拿不到窗格的环境变量，所以命令行也从 `bridge.json` 读套接字与口令，
 * 会话 id 用 `--session` 显式给出（写在给 agy 的说明里）。
 */

import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export interface BridgeTool {
  readonly name: string;
  readonly description?: string | undefined;
  readonly parameters?: unknown;
}

export interface BridgeHost {
  /** 这个会话的智能体能用的工具。 */
  tools(sessionId: string): BridgeTool[] | undefined;
  /** 以这个会话的智能体身份执行一个工具。 */
  call(sessionId: string, name: string, args: unknown, signal: AbortSignal): Promise<{ isError: boolean; text: string }>;
  log(message: string): void;
}

export interface BridgeInfo {
  readonly socket: string;
  readonly token: string;
  readonly cli: string;
}

const dshHome = () => process.env["DSH_HOME"]?.trim() || join(homedir(), ".dsh");

export function bridgeDir(): string {
  return join(dshHome(), "dsh-config", "agy-bridge");
}

/** 给 agy 的说明（每个 agy 会话第一条消息前附上）。 */
export function bridgePreamble(info: BridgeInfo, sessionId: string): string {
  const cmd = `${info.cli} --session ${sessionId}`;
  return [
    "[DSH 协作说明]",
    `你运行在 DeepSeek Harness（DSH）里，是 DSH 会话 ${sessionId} 的执行者。`,
    "DSH 的协作工具（启动子代理 / 招组员、给其他智能体发消息、查看成员、团队任务板等）通过终端命令调用：",
    `- 列出可用工具：${cmd} list`,
    `- 查看某个工具的说明与参数：${cmd} help <工具名>`,
    `- 调用：${cmd} <工具名> '<JSON 参数>'`,
    "子代理 / 组员的汇报、其他智能体发来的消息，会作为新消息发到你这里；需要等它们时结束这一轮即可，不必轮询。",
    "以下是这一轮的消息：",
    "",
  ].join("\n");
}

const CLI = `#!/usr/bin/env node
// DSH 工具命令行（由 dsh-config 生成）：dsh-tool [--session <id>] list | help <工具> | <工具> '<JSON>' | <工具> -（从标准输入读 JSON）
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
let session = process.env.DSH_AGY_SESSION;
const i = args.indexOf("--session");
if (i >= 0) { session = args[i + 1]; args.splice(i, 2); }
let info = {};
try { info = JSON.parse(fs.readFileSync(path.join(__dirname, "bridge.json"), "utf8")); } catch {}
const socket = process.env.DSH_TOOL_SOCKET || info.socket;
const token = process.env.DSH_TOOL_TOKEN || info.token;
if (!session || !socket || !token) { console.error("dsh-tool: 缺少会话 id（--session）或 DSH 没在运行"); process.exit(2); }
const [op, ...rest] = args;
if (!op) { console.error("用法：dsh-tool --session <id> list | help <工具> | <工具> '<JSON 参数>'"); process.exit(2); }
let request;
if (op === "list") request = { op: "list" };
else if (op === "help") request = { op: "help", name: rest[0] };
else {
  let raw = rest.join(" ").trim();
  if (raw === "-") raw = fs.readFileSync(0, "utf8");
  let parsed = {};
  if (raw !== "") { try { parsed = JSON.parse(raw); } catch (e) { console.error("dsh-tool: 参数不是合法的 JSON：" + e.message); process.exit(2); } }
  request = { op: "call", name: op, args: parsed };
}
const conn = net.createConnection(socket);
let buf = "";
conn.on("connect", () => conn.write(JSON.stringify({ ...request, token, session }) + "\\n"));
conn.on("data", (d) => { buf += d; });
conn.on("error", (e) => { console.error("dsh-tool: 连不上 DSH（" + e.message + "）"); process.exit(3); });
conn.on("end", () => {
  let res;
  try { res = JSON.parse(buf); } catch { console.error("dsh-tool: 回应无法解析"); process.exit(3); }
  if (res.text) process.stdout.write(res.text.endsWith("\\n") ? res.text : res.text + "\\n");
  process.exit(res.ok ? 0 : 1);
});
`;

function describe(tool: BridgeTool): string {
  return `${tool.name}\n\n${tool.description ?? ""}\n\n参数（JSON Schema）：\n${JSON.stringify(tool.parameters ?? {}, null, 2)}`;
}

/** 启动桥：写命令行与 bridge.json，开套接字。返回关闭函数。 */
export async function startToolBridge(host: BridgeHost): Promise<{ info: BridgeInfo; close: () => Promise<void> }> {
  const dir = bridgeDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
  const socket = join(dir, `dsh-${process.pid}.sock`);
  const token = randomBytes(24).toString("hex");
  const cli = join(dir, "dsh-tool");
  await rm(socket, { force: true });
  await writeFile(cli, CLI, { mode: 0o755 });
  await chmod(cli, 0o755);
  await writeFile(join(dir, "bridge.json"), JSON.stringify({ socket, token }), { mode: 0o600 });

  const sockets = new Set<Socket>();
  const server: Server = createServer((conn) => {
    sockets.add(conn);
    const controller = new AbortController();
    conn.on("close", () => {
      sockets.delete(conn);
      controller.abort();
    });
    conn.on("error", () => {});
    let buffer = "";
    let handled = false;
    const reply = (ok: boolean, text: string) => {
      conn.end(JSON.stringify({ ok, text }));
    };
    conn.on("data", (chunk) => {
      if (handled) return;
      buffer += chunk.toString("utf8");
      if (buffer.length > 4_000_000) return reply(false, "请求太大");
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      handled = true;
      let request: { op?: string; token?: string; session?: string; name?: string; args?: unknown };
      try {
        request = JSON.parse(buffer.slice(0, nl)) as typeof request;
      } catch {
        return reply(false, "请求无法解析");
      }
      if (request.token !== token) return reply(false, "口令不对（DSH 可能已重启：重新运行命令即可）");
      const session = request.session ?? "";
      const tools = host.tools(session);
      if (tools === undefined) return reply(false, `DSH 里没有会话 ${session}（或它当前没有在运行的智能体）`);
      if (request.op === "list") {
        return reply(true, tools.map((t) => `${t.name}\t${(t.description ?? "").split("\n")[0]!.slice(0, 120)}`).join("\n"));
      }
      if (request.op === "help") {
        const tool = tools.find((t) => t.name === request.name);
        return tool === undefined ? reply(false, `没有工具 ${request.name ?? ""}`) : reply(true, describe(tool));
      }
      if (request.op === "call" && typeof request.name === "string") {
        if (!tools.some((t) => t.name === request.name)) return reply(false, `没有工具 ${request.name}；用 list 查看可用工具`);
        host.log(`agy 会话 ${session} 调用 DSH 工具 ${request.name}`);
        host
          .call(session, request.name, request.args ?? {}, controller.signal)
          .then((r) => reply(!r.isError, r.text))
          .catch((error: unknown) => reply(false, `调用失败：${error instanceof Error ? error.message : String(error)}`));
        return;
      }
      return reply(false, "未知请求");
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => resolve());
  });
  await chmod(socket, 0o600).catch(() => {});
  return {
    info: { socket, token, cli },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(socket, { force: true }).catch(() => {});
    },
  };
}

/** 工具结果的内容块 → 文本。 */
export function contentText(content: readonly { type: string; text?: string }[]): string {
  return content
    .map((block) => (block.type === "text" ? (block.text ?? "") : `[${block.type}]`))
    .join("\n")
    .trim();
}

export const newCallId = (): string => `agy-${randomUUID()}`;
