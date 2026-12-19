/**
 * 把命令行编程代理自己的用量记进用量面板：Claude Code 与 Antigravity（agy）。
 *
 * 数据源（2026-12 实测）：
 * - Claude Code：`~/.claude/projects/<目录>/<会话>.jsonl`（含 `<会话>/subagents/*.jsonl`）。
 *   `type: "assistant"` 的行带 `message.usage`；同一条消息按内容块拆成多行、usage 相同，
 *   按 `requestId + message.id` 去重。缓存写分 5 分钟 / 1 小时两档（`cache_creation`）。
 * - agy：`~/.gemini/antigravity-cli/conversations/<会话>.db`（SQLite）。`steps` 表里
 *   `step_type = 15` 的是模型回复，`metadata`（protobuf）里有时间（字段 7.1 秒）、用量
 *   （字段 9：2 未缓存输入 / 5 缓存读 / 3 输出，其中 9 思考 + 10 正文 = 3）与第几次生成
 *   （字段 20.3，缺省为 0）；`gen_metadata` 第 idx 行的字段 1.19 是模型 id；
 *   `trajectory_metadata_blob` 字段 1.1 是工作目录（file:// URI）。
 *
 * 增量读取：Claude 按文件记已读字节数（只读到最后一个完整行），agy 按会话记已读的最大步号。
 * 这份进度存在 usage.json 里（`imports`），与用量一起原子落盘，不会重复记或漏记。
 */

import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

/** 一次模型调用的用量（与面板的记录对应，费用由调用方算）。 */
export interface CliUsage {
  /** 全局唯一：`cc:<requestId>:<messageId>`、`agy:<会话>:<步号>`。 */
  readonly id: string;
  readonly at: number;
  readonly cwd: string | undefined;
  /** 面板里的模型键：`claude-code/<模型>`、`agy/<模型>`。 */
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  /** 缓存写总量（5 分钟 + 1 小时）。 */
  readonly cacheWriteTokens: number;
  /** 其中 1 小时档（Anthropic 按输入价 2 倍计）。 */
  readonly cacheWrite1hTokens: number;
}

/** 导入进度（存在 usage.json 的 `imports` 里）。 */
export interface ImportState {
  claude: Record<string, { offset: number; lastId?: string | undefined }>;
  /** Claude Code 的全部历史已读过一遍（之后新出现的文件里，早于文件创建时间的消息是复制来的历史）。 */
  claudeReady?: boolean;
  agy: Record<string, { step: number; mtime: number }>;
}

export function emptyImportState(): ImportState {
  return { claude: {}, agy: {} };
}

/** 读进来的进度可能是旧版本或被手改过：逐项校验。 */
export function normalizeImportState(value: unknown): ImportState {
  const state = emptyImportState();
  if (value === null || typeof value !== "object") return state;
  const raw = value as { claude?: unknown; agy?: unknown };
  if ((raw as { claudeReady?: unknown }).claudeReady === true) state.claudeReady = true;
  if (raw.claude !== null && typeof raw.claude === "object") {
    for (const [path, entry] of Object.entries(raw.claude as Record<string, unknown>)) {
      const e = entry as { offset?: unknown; lastId?: unknown } | null;
      if (e === null || typeof e !== "object" || typeof e.offset !== "number" || e.offset < 0) continue;
      state.claude[path] = { offset: e.offset, ...(typeof e.lastId === "string" ? { lastId: e.lastId } : {}) };
    }
  }
  if (raw.agy !== null && typeof raw.agy === "object") {
    for (const [id, entry] of Object.entries(raw.agy as Record<string, unknown>)) {
      const e = entry as { step?: unknown; mtime?: unknown } | null;
      if (e === null || typeof e !== "object" || typeof e.step !== "number") continue;
      state.agy[id] = { step: e.step, mtime: typeof e.mtime === "number" ? e.mtime : 0 };
    }
  }
  return state;
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

/* ---------------------------------------------------------------- Claude Code */

/** 解析 Claude Code 对话记录的一行；不是带用量的助手消息返回 null（纯函数，测试出口）。 */
export function parseClaudeLine(line: string): CliUsage | null {
  if (!line.includes('"assistant"') || !line.includes('"usage"')) return null;
  let entry: {
    type?: unknown;
    timestamp?: unknown;
    cwd?: unknown;
    requestId?: unknown;
    message?: { id?: unknown; model?: unknown; usage?: Record<string, unknown> };
  };
  try {
    entry = JSON.parse(line);
  } catch {
    return null;
  }
  const message = entry.message;
  const usage = message?.usage;
  if (entry.type !== "assistant" || usage === undefined || typeof message?.model !== "string") return null;
  // <synthetic> 是 Claude Code 自己生成的占位消息（中断、错误），不是真实调用
  if (!message.model.startsWith("claude-")) return null;
  const at = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
  if (!Number.isFinite(at)) return null;
  const creation = (usage["cache_creation"] ?? {}) as Record<string, unknown>;
  const write = num(usage["cache_creation_input_tokens"]);
  const write1h = Math.min(write, num(creation["ephemeral_1h_input_tokens"]));
  const messageId = typeof message.id === "string" ? message.id : "";
  const requestId = typeof entry.requestId === "string" ? entry.requestId : "";
  return {
    id: `cc:${requestId}:${messageId}`,
    at,
    cwd: typeof entry.cwd === "string" ? entry.cwd : undefined,
    model: `claude-code/${message.model}`,
    inputTokens: num(usage["input_tokens"]),
    outputTokens: num(usage["output_tokens"]),
    cacheReadTokens: num(usage["cache_read_input_tokens"]),
    cacheWriteTokens: write,
    cacheWrite1hTokens: write1h,
  };
}

async function listJsonl(dir: string, depth = 0): Promise<string[]> {
  if (depth > 3) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listJsonl(path, depth + 1)));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(path);
  }
  return out;
}

/** 从 offset 读到最后一个完整行，逐行回调；返回新的 offset。 */
async function readNewLines(path: string, offset: number, size: number, onLine: (line: string) => void): Promise<number> {
  let consumed = offset;
  let rest = "";
  const stream = createReadStream(path, { start: offset, end: size - 1, encoding: "utf8", highWaterMark: 1 << 20 });
  for await (const chunk of stream as AsyncIterable<string>) {
    const text = rest + chunk;
    const lines = text.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      consumed += Buffer.byteLength(line, "utf8") + 1;
      if (line !== "") onLine(line);
    }
  }
  return consumed;
}

export function claudeProjectsDir(): string {
  return join(process.env["CLAUDE_CONFIG_DIR"] || join(homedir(), ".claude"), "projects");
}

/**
 * 读 Claude Code 新增的用量。文件变短（被改写）时不回头重读，只把进度移到文件末尾。
 *
 * 跨文件的重复：分叉（`--fork-session`）、续写时新文件会带上旧会话的历史消息。本轮读到的 id
 * 全局去重；全部历史读过一遍之后，新出现的文件里早于其创建时间的消息一律当作复制来的历史跳过。
 * @returns 本轮读到的条数。
 */
export async function scanClaudeCode(state: ImportState, onUsage: (usage: CliUsage) => void, root = claudeProjectsDir()): Promise<number> {
  let count = 0;
  const seenThisScan = new Set<string>();
  for (const path of await listJsonl(root)) {
    const info = await stat(path).catch(() => null);
    if (info === null) continue;
    const progress = state.claude[path] ?? { offset: 0 };
    if (info.size < progress.offset) {
      state.claude[path] = { offset: info.size };
      continue;
    }
    if (info.size === progress.offset) continue;
    let lastId = progress.lastId;
    const fresh = state.claude[path] === undefined;
    const notBefore = state.claudeReady === true && fresh ? (info.birthtimeMs || info.mtimeMs) - 60_000 : 0;
    const offset = await readNewLines(path, progress.offset, info.size, (line) => {
      const usage = parseClaudeLine(line);
      // 同一条消息拆成的多行只记第一行（跨轮靠 lastId，本轮靠 seenThisScan，后者也挡住跨文件重复）
      if (usage === null || usage.id === lastId || seenThisScan.has(usage.id)) return;
      seenThisScan.add(usage.id);
      lastId = usage.id;
      if (usage.at < notBefore) return;
      onUsage(usage);
      count++;
    });
    state.claude[path] = { offset, ...(lastId === undefined ? {} : { lastId }) };
  }
  state.claudeReady = true;
  return count;
}

/* ---------------------------------------------------------------- agy */

export type Field = { readonly field: number; readonly varint?: number; readonly bytes?: Uint8Array };

/** 最小的 protobuf 解码：只解一层，返回字段列表；格式不对返回 null。 */
export function decodeProto(buffer: Uint8Array): Field[] | null {
  const out: Field[] = [];
  let i = 0;
  const varint = (): number => {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (i >= buffer.length || shift > 63) throw new Error("varint");
      const byte = buffer[i++]!;
      result += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return result;
      shift += 7;
    }
  };
  try {
    while (i < buffer.length) {
      const key = varint();
      const field = Math.floor(key / 8);
      const wire = key % 8;
      if (field === 0) return null;
      if (wire === 0) out.push({ field, varint: varint() });
      else if (wire === 2) {
        const length = varint();
        if (i + length > buffer.length) return null;
        out.push({ field, bytes: buffer.subarray(i, i + length) });
        i += length;
      } else if (wire === 1) i += 8;
      else if (wire === 5) i += 4;
      else return null;
    }
  } catch {
    return null;
  }
  return out;
}

/** 按路径取嵌套字段（每层取第一个）。 */
export function pick(buffer: Uint8Array | undefined, ...path: number[]): Field | undefined {
  let current = buffer;
  let found: Field | undefined;
  for (const field of path) {
    if (current === undefined) return undefined;
    found = decodeProto(current)?.find((f) => f.field === field);
    current = found?.bytes;
  }
  return found;
}

export const protoText = (field: Field | undefined): string | undefined =>
  field?.bytes === undefined ? undefined : new TextDecoder().decode(field.bytes);

/** agy 一次模型回复（steps.metadata）里的用量、时间与第几次生成；不是带用量的回复返回 null（测试出口）。 */
export function agyStepUsage(metadata: Uint8Array): { at: number; gen: number; input: number; cacheRead: number; output: number } | null {
  const usage = pick(metadata, 9)?.bytes;
  const seconds = pick(metadata, 7, 1)?.varint ?? pick(metadata, 6, 1)?.varint ?? pick(metadata, 1, 1)?.varint;
  if (usage === undefined || seconds === undefined) return null;
  const fields = decodeProto(usage) ?? [];
  const value = (n: number) => fields.find((f) => f.field === n)?.varint ?? 0;
  return {
    at: seconds * 1000,
    gen: pick(metadata, 20, 3)?.varint ?? 0,
    input: value(2),
    cacheRead: value(5),
    output: value(3),
  };
}

/** gen_metadata 行里的模型 id（字段 1.19）。 */
export function agyGenModel(data: Uint8Array): string | undefined {
  return protoText(pick(data, 1, 19));
}

/** trajectory_metadata_blob 里的工作目录（字段 1.1，file:// URI）。 */
export function agyWorkspace(data: Uint8Array): string | undefined {
  const uri = protoText(pick(data, 1, 1));
  if (uri === undefined) return undefined;
  try {
    return uri.startsWith("file://") ? fileURLToPath(uri) : uri;
  } catch {
    return undefined;
  }
}

/**
 * agy 的模型 id → 面板模型名：去掉档位与变体后缀（`gemini-4-hydrogen-tiered-xhigh` → `gemini-4-hydrogen`，
 * `claude-opus-5-5-high` → `claude-opus-5-5`，`gemini-4-neon-a` → `gemini-4-neon`）（测试出口）。
 */
export function agyModelName(id: string | undefined): string {
  if (id === undefined || id === "") return "unknown";
  return id
    .toLowerCase()
    .replace(/-tiered-[a-z]+$/, "")
    .replace(/-(minimal|low|medium|high|xhigh|max)$/, "")
    .replace(/-[a-z]$/, "");
}

export function agyConversationsDir(): string {
  return join(homedir(), ".gemini", "antigravity-cli", "conversations");
}

type SqliteDatabase = {
  prepare(sql: string): { all(...params: unknown[]): Record<string, unknown>[] };
  close(): void;
};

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

const bytes = (value: unknown): Uint8Array | undefined => (value instanceof Uint8Array ? value : undefined);

/**
 * 读 agy 新增的用量：只看修改时间变了的会话库，只取步号大于上次的回复。
 * @returns 本轮读到的条数。
 */
export async function scanAgy(state: ImportState, onUsage: (usage: CliUsage) => void, root = agyConversationsDir()): Promise<number> {
  let count = 0;
  const names = await readdir(root).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.endsWith(".db")) continue;
    const id = name.slice(0, -3);
    const path = join(root, name);
    const info = await stat(path).catch(() => null);
    if (info === null) continue;
    const progress = state.agy[id] ?? { step: -1, mtime: 0 };
    // WAL 模式下新写入先进 -wal 文件：两者取较新的修改时间
    const wal = await stat(`${path}-wal`).catch(() => null);
    const mtime = Math.max(info.mtimeMs, wal?.mtimeMs ?? 0);
    if (mtime === progress.mtime) continue;
    const db = openSqlite(path);
    if (db === null) continue;
    try {
      const steps = db.prepare("SELECT idx, metadata FROM steps WHERE step_type = 15 AND idx > ? ORDER BY idx").all(progress.step);
      let last = progress.step;
      if (steps.length > 0) {
        const models = new Map<number, string>();
        for (const row of db.prepare("SELECT idx, data FROM gen_metadata").all()) {
          const data = bytes(row["data"]);
          if (data !== undefined && typeof row["idx"] === "number") models.set(row["idx"], agyModelName(agyGenModel(data)));
        }
        const meta = db.prepare("SELECT data FROM trajectory_metadata_blob").all()[0];
        const metaBytes = bytes(meta?.["data"]);
        const cwd = metaBytes === undefined ? undefined : agyWorkspace(metaBytes);
        for (const row of steps) {
          const idx = typeof row["idx"] === "number" ? row["idx"] : -1;
          last = Math.max(last, idx);
          const metadata = bytes(row["metadata"]);
          const usage = metadata === undefined ? null : agyStepUsage(metadata);
          if (usage === null || usage.input + usage.output + usage.cacheRead === 0) continue;
          onUsage({
            id: `agy:${id}:${idx}`,
            at: usage.at,
            cwd,
            model: `agy/${models.get(usage.gen) ?? "unknown"}`,
            inputTokens: usage.input,
            outputTokens: usage.output,
            cacheReadTokens: usage.cacheRead,
            cacheWriteTokens: 0,
            cacheWrite1hTokens: 0,
          });
          count++;
        }
      }
      state.agy[id] = { step: last, mtime };
    } catch {
      // 会话库正被写入或格式变了：这轮跳过，下轮再试
    } finally {
      db.close();
    }
  }
  return count;
}

/** 面板里的项目名：工作目录最后一段（与 DSH 会话一致）。 */
export function cliProject(cwd: string | undefined): string {
  return cwd === undefined ? "未指定项目" : basename(cwd) || cwd;
}
