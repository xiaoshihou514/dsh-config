/**
 * 从 Linux /proc 读终端窗格的现状：shell 当前目录、前台进程（终端里正在跑的命令）。
 *
 * 前台进程组：`/proc/<shell>/stat` 的 tpgid 字段。回到提示符时等于 shell 自己的 pid，
 * 跑命令时是该命令的进程组组长。命令名取它的 argv：解释器（node、bun、python…）
 * 跑脚本时取脚本名，例如 `node …/bin/codex.js` → `codex`。
 */

import { readFile, readlink } from "node:fs/promises";

/** 解析 /proc/<pid>/stat，取 tpgid（终端前台进程组）。命令名里可能有括号和空格，所以从最后一个「)」之后数。 */
export function parseTpgid(stat: string): number | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  // 「) 」之后依次是 state ppid pgrp session tty_nr tpgid
  const fields = stat.slice(close + 2).split(" ");
  const tpgid = Number(fields[5]);
  return Number.isInteger(tpgid) ? tpgid : null;
}

const INTERPRETERS = new Set(["node", "nodejs", "bun", "deno", "python", "python3", "ruby", "perl", "sh", "bash", "env", "uv", "uvx", "npx", "pnpx", "tsx"]);
const SCRIPT_EXT = /\.(?:[cm]?js|ts|py|rb|pl|sh)$/;
const GENERIC = new Set(["index", "cli", "main", "bin", "run", "entry"]);

function base(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? path;
}

/** argv → 命令名（纯函数，测试出口）。 */
export function commandName(argv: readonly string[]): string | null {
  const first = argv[0];
  if (first === undefined || first === "") return null;
  let name = base(first).replace(/^-/, "");
  if (INTERPRETERS.has(name)) {
    const script = argv.slice(1).find((arg) => arg !== "" && !arg.startsWith("-"));
    if (script !== undefined) {
      let scriptName = base(script).replace(SCRIPT_EXT, "");
      // `node …/node_modules/@google/gemini-cli/dist/index.js` 这类：往上找包名
      if (GENERIC.has(scriptName)) {
        const pkg = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(script);
        if (pkg !== null) scriptName = base(pkg[1]!);
      }
      name = scriptName;
    }
  }
  return name === "" ? null : name;
}

export interface PaneProcess {
  /** 前台命令名；在提示符时是 shell 本身的名字。 */
  readonly foreground: string | null;
  /** 前台进程组组长的 pid 与完整 argv（有命令在跑时才有）。 */
  readonly foregroundPid?: number | undefined;
  readonly argv?: readonly string[] | undefined;
  /** 前台不是 shell（有命令在跑）。 */
  readonly running: boolean;
  /** shell 的当前目录（读不到为 null）。 */
  readonly cwd: string | null;
}

/** 读 shell 进程的现状；进程不在了或不是 Linux 时各项为 null。 */
export async function readPaneProcess(shellPid: number, shellName: string): Promise<PaneProcess> {
  const cwd = await readlink(`/proc/${shellPid}/cwd`).catch(() => null);
  const stat = await readFile(`/proc/${shellPid}/stat`, "utf8").catch(() => null);
  const tpgid = stat === null ? null : parseTpgid(stat);
  if (tpgid === null || tpgid <= 0 || tpgid === shellPid) {
    return { foreground: stat === null ? null : shellName, running: false, cwd };
  }
  const cmdline = await readFile(`/proc/${tpgid}/cmdline`, "utf8").catch(() => null);
  const argv = cmdline === null ? [] : cmdline.split("\0").filter((part, i, all) => part !== "" || i < all.length - 1);
  return { foreground: commandName(argv) ?? shellName, running: true, cwd, foregroundPid: tpgid, argv };
}

/** 解析 /proc/<pid>/stat 的 starttime（开机后的时钟滴答数，第 22 个字段）。 */
export function parseStartTicks(stat: string): number | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const ticks = Number(stat.slice(close + 2).split(" ")[19]);
  return Number.isFinite(ticks) ? ticks : null;
}

/** 进程启动时刻（epoch 毫秒）；读不到为 null。Linux 的 USER_HZ 固定为 100。 */
export async function processStartMs(pid: number): Promise<number | null> {
  const [stat, uptime] = await Promise.all([
    readFile(`/proc/${pid}/stat`, "utf8").catch(() => null),
    readFile("/proc/uptime", "utf8").catch(() => null),
  ]);
  const ticks = stat === null ? null : parseStartTicks(stat);
  const up = uptime === null ? NaN : Number(uptime.split(" ")[0]);
  if (ticks === null || !Number.isFinite(up)) return null;
  return Date.now() - up * 1000 + (ticks / 100) * 1000;
}
