/**
 * 命令行编程代理的会话：认出窗格里的代理在用哪个会话，重启后用对应的参数接着跑。
 *
 * 认会话（宿主定时看在跑的代理进程）：
 * - Claude Code：`~/.claude/sessions/<pid>.json` 里的 `sessionId`（每个进程一份，换会话会更新）；
 * - Codex：`~/.codex/logs_2.sqlite` 里该进程（`process_uuid` 以 `pid:<pid>:` 开头）最近记下的 `thread_id`；
 * - Antigravity（agy）：进程打开着的 `~/.gemini/antigravity-cli/presence/<会话 id>.lock`。
 * 还没发过消息的新会话各家都不落盘，认不出 id，重启后就重新开一个同样的代理。
 *
 * 接着跑：`claude --resume <id>`、`codex resume <id>`、`agy --conversation <id>`；
 * 原命令里的权限、模型等选项按白名单保留（不保留提示词之类的位置参数，免得重启时又发一遍）。
 */

import { access, open, readdir, readFile, readlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

export type ResumableAgent = "claude" | "codex" | "agy";

export const RESUMABLE_AGENTS: ReadonlySet<string> = new Set<ResumableAgent>(["claude", "codex", "agy"]);

/** 重启后要接着跑的代理。 */
export interface AgentSession {
  readonly command: ResumableAgent;
  /** 代理自己的会话 id；还没落盘的新会话为 undefined。 */
  readonly id?: string | undefined;
  /** 保留下来的选项（白名单）。 */
  readonly args: readonly string[];
}

interface FlagSpec {
  /** 不带值的开关。 */
  readonly bool: ReadonlySet<string>;
  /** 带一个值的选项。 */
  readonly valued: ReadonlySet<string>;
}

const FLAGS: Record<ResumableAgent, FlagSpec> = {
  claude: {
    bool: new Set(["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--verbose"]),
    valued: new Set(["--model", "--permission-mode", "--agent", "--effort"]),
  },
  codex: {
    bool: new Set([
      "--dangerously-bypass-approvals-and-sandbox",
      "--yolo",
      "--full-auto",
      "--approve-for-me",
      "--search",
      "--oss",
      "--no-alt-screen",
    ]),
    valued: new Set(["-m", "--model", "-s", "--sandbox", "-a", "--ask-for-approval", "-p", "--profile", "-c", "--config", "--enable", "--disable"]),
  },
  agy: {
    bool: new Set(["--dangerously-skip-permissions", "--sandbox"]),
    valued: new Set(["--model", "--mode", "--effort", "--agent", "--project"]),
  },
};

/** 从代理的 argv 里挑出要保留的选项（纯函数，测试出口）。`argv[0]` 是程序本身。 */
export function keptArgs(command: ResumableAgent, argv: readonly string[]): string[] {
  const spec = FLAGS[command];
  const out: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf("=");
    const name = arg.startsWith("-") && eq > 0 ? arg.slice(0, eq) : arg;
    if (spec.bool.has(name) && eq < 0) out.push(arg);
    else if (spec.valued.has(name)) {
      if (eq > 0) out.push(arg);
      else if (i + 1 < argv.length) {
        out.push(arg, argv[i + 1]!);
        i++;
      }
    }
  }
  return out;
}

/**
 * 命令行里显式给出的会话 id（`claude --resume <id>`、`codex resume <id>`、`agy --conversation <id>`）。
 * 刚接着跑起来、代理还没把会话写进各自的存储时，靠它不丢 id（纯函数，测试出口）。
 */
export function argvSessionId(command: ResumableAgent, argv: readonly string[]): string | undefined {
  const flags: Record<ResumableAgent, readonly string[]> = {
    claude: ["--resume", "-r", "--session-id"],
    codex: [],
    agy: ["--conversation", "--resume", "-r"],
  };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf("=");
    if (eq > 0 && flags[command].includes(arg.slice(0, eq)) && UUID.test(arg.slice(eq + 1))) return arg.slice(eq + 1);
    if (flags[command].includes(arg) && UUID.test(argv[i + 1] ?? "")) return argv[i + 1];
  }
  if (command === "codex") {
    const at = argv.indexOf("resume");
    if (at > 0) return argv.slice(at + 1).find((a) => UUID.test(a));
  }
  return undefined;
}

/** shell 单引号转义（fish 与 bash 都认）。 */
export function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * 重启后在新 shell 里输入的命令（纯函数，测试出口）。
 * @param exists - 会话 id 对应的记录在代理那边还在；不在（或没有 id）时重新开一个。
 */
export function resumeCommand(session: AgentSession, exists: boolean): string {
  const args = [...session.args];
  const id = exists ? session.id : undefined;
  let words: string[];
  switch (session.command) {
    case "claude":
      words = ["claude", ...args, ...(id === undefined ? [] : ["--resume", id])];
      break;
    case "codex":
      words = id === undefined ? ["codex", ...args] : ["codex", "resume", ...args, id];
      break;
    case "agy":
      words = ["agy", ...args, ...(id === undefined ? [] : ["--conversation", id])];
      break;
  }
  return words.map(shellQuote).join(" ");
}

/* ---------------- 各家的存储位置 ---------------- */

const claudeDir = () => process.env["CLAUDE_CONFIG_DIR"] || join(homedir(), ".claude");
const codexDir = () => process.env["CODEX_HOME"] || join(homedir(), ".codex");
const agyDir = () => join(homedir(), ".gemini", "antigravity-cli");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SqliteDatabase = {
  prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> | undefined };
  close(): void;
};

/** Node 自带的 node:sqlite（22.13 起不需开关）；没有时返回 null。 */
function openSqlite(path: string): SqliteDatabase | null {
  try {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
      DatabaseSync: new (path: string, options: { readOnly: boolean }) => SqliteDatabase;
    };
    return new DatabaseSync(path, { readOnly: true });
  } catch {
    return null;
  }
}

function sqliteGet(path: string, sql: string, ...params: unknown[]): Record<string, unknown> | undefined {
  const db = openSqlite(path);
  if (db === null) return undefined;
  try {
    return db.prepare(sql).get(...params);
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

/**
 * 认出在跑的代理进程正在用的会话 id；认不出为 undefined。
 * @param startedAt - 进程启动时刻（epoch 毫秒），Codex 按它缩小日志范围。
 */
export async function discoverSessionId(command: ResumableAgent, pid: number, startedAt: number | null): Promise<string | undefined> {
  switch (command) {
    case "claude": {
      try {
        const parsed = JSON.parse(await readFile(join(claudeDir(), "sessions", `${pid}.json`), "utf8")) as { pid?: unknown; sessionId?: unknown };
        return parsed.pid === pid && typeof parsed.sessionId === "string" && UUID.test(parsed.sessionId) ? parsed.sessionId : undefined;
      } catch {
        return undefined;
      }
    }
    case "codex": {
      const since = startedAt === null ? 0 : Math.floor(startedAt / 1000) - 5;
      const row = sqliteGet(
        join(codexDir(), "logs_2.sqlite"),
        "SELECT thread_id FROM logs WHERE ts >= ? AND process_uuid LIKE ? AND thread_id IS NOT NULL ORDER BY ts DESC, ts_nanos DESC LIMIT 1",
        since,
        `pid:${pid}:%`,
      );
      const id = row?.["thread_id"];
      return typeof id === "string" && UUID.test(id) ? id : undefined;
    }
    case "agy": {
      const dir = `/proc/${pid}/fd`;
      const fds = await readdir(dir).catch(() => [] as string[]);
      for (const fd of fds) {
        const target = await readlink(join(dir, fd)).catch(() => "");
        const match = /antigravity-cli\/presence\/([0-9a-f-]{36})\.lock$/i.exec(target);
        if (match !== null && UUID.test(match[1]!)) return match[1];
      }
      return undefined;
    }
  }
}

const exists = (path: string) => access(path).then(() => true, () => false);

/** 会话记录在代理那边还在（能接着跑）。 */
export async function sessionExists(command: ResumableAgent, id: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  switch (command) {
    case "claude": {
      const projects = join(claudeDir(), "projects");
      const dirs = await readdir(projects).catch(() => [] as string[]);
      for (const dir of dirs) if (await exists(join(projects, dir, `${id}.jsonl`))) return true;
      return false;
    }
    case "codex":
      return sqliteGet(join(codexDir(), "state_5.sqlite"), "SELECT 1 AS found FROM threads WHERE id = ?", id) !== undefined;
    case "agy":
      return exists(join(agyDir(), "conversations", `${id}.db`));
  }
}

/**
 * 从代理自己的存储读会话最近用的模型（屏幕上认不出时用，如 Claude 接着跑时信息框已滚走）：
 * Claude 取对话记录末尾最后一条带模型的消息，Codex 取 threads 表；agy 只靠屏幕。
 */
export async function sessionModel(command: ResumableAgent, id: string): Promise<{ model: string; effort?: string | undefined } | undefined> {
  if (!UUID.test(id)) return undefined;
  switch (command) {
    case "claude": {
      const projects = join(claudeDir(), "projects");
      for (const dir of await readdir(projects).catch(() => [] as string[])) {
        const file = join(projects, dir, `${id}.jsonl`);
        if (!(await exists(file))) continue;
        const handle = await open(file, "r");
        try {
          const { size } = await handle.stat();
          const length = Math.min(size, 256 * 1024);
          const buffer = Buffer.alloc(length);
          await handle.read(buffer, 0, length, size - length);
          const models = [...buffer.toString("utf8").matchAll(/"model":"(claude-[^"]+)"/g)];
          const last = models[models.length - 1]?.[1];
          return last === undefined ? undefined : { model: last };
        } finally {
          await handle.close();
        }
      }
      return undefined;
    }
    case "codex": {
      const row = sqliteGet(join(codexDir(), "state_5.sqlite"), "SELECT model, reasoning_effort FROM threads WHERE id = ?", id);
      const model = row?.["model"];
      const effort = row?.["reasoning_effort"];
      return typeof model === "string" && model !== "" ? { model, effort: typeof effort === "string" ? effort : undefined } : undefined;
    }
    case "agy":
      return undefined;
  }
}
