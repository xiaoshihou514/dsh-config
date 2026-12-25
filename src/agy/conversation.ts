/**
 * 读反重力（agy）的会话库：`~/.gemini/antigravity-cli/conversations/<会话 id>.db`（SQLite）。
 *
 * `steps` 表一行一步，`step_payload` 是 protobuf（格式无文档，2026-12 实测 agy 1.6.1）：
 * - 类型 14：你发的消息，正文在 19.2；
 * - 类型 101：系统注入的消息（如子代理汇报），正文在 114.1；
 * - 类型 15：模型的一次生成，回复正文在 20.1（20.8 同文），每个工具调用一个 20.7（.2 名称、.3 参数 JSON）；
 * - 类型 132：执行工具（命令行在 140.1）；
 * - 类型 17：错误，提示在 24.3.1，RetryInfo 在 24.3.10（含 retryDelay）。
 * `status`：2 = 工具在跑、8 = 正在生成，3 / 5 / 6 = 已结束。
 */

import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { decodeProto, pick, protoText } from "../usage-cli.ts";

export type AgyStepKind = "user" | "system" | "reply" | "tool" | "error" | "other";

export interface AgyStep {
  readonly idx: number;
  readonly type: number;
  readonly status: number;
  readonly kind: AgyStepKind;
  /** user / system：消息正文；reply：回复正文；tool：命令行；error：错误提示。 */
  readonly text?: string | undefined;
  /** reply：这次生成里的工具调用。 */
  readonly calls?: readonly { readonly name: string; readonly args: string }[] | undefined;
  /** error：服务端建议的重试等待（秒）。 */
  readonly retryAfterSec?: number | undefined;
}

/** 还在进行中的步骤状态。 */
export const BUSY_STATUSES: ReadonlySet<number> = new Set([1, 2, 8]);

export function agyConversationPath(id: string): string {
  return join(homedir(), ".gemini", "antigravity-cli", "conversations", `${id}.db`);
}

const nonEmpty = (s: string | undefined) => (s === undefined || s.trim() === "" ? undefined : s);

/** 解码一行（纯函数，测试出口）。 */
export function decodeStep(idx: number, type: number, status: number, payload: Uint8Array | undefined): AgyStep {
  const base = { idx, type, status };
  if (payload === undefined) return { ...base, kind: "other" };
  switch (type) {
    case 14:
      return { ...base, kind: "user", text: protoText(pick(payload, 19, 2)) };
    case 101:
      return { ...base, kind: "system", text: protoText(pick(payload, 114, 1)) };
    case 15: {
      const body = pick(payload, 20)?.bytes;
      const calls = (body === undefined ? [] : (decodeProto(body) ?? []))
        .filter((f) => f.field === 7 && f.bytes !== undefined)
        .map((f) => ({ name: protoText(pick(f.bytes, 2)) ?? "", args: protoText(pick(f.bytes, 3)) ?? "" }))
        .filter((c) => c.name !== "");
      return {
        ...base,
        kind: "reply",
        text: nonEmpty(protoText(pick(payload, 20, 1))) ?? nonEmpty(protoText(pick(payload, 20, 8))),
        ...(calls.length === 0 ? {} : { calls }),
      };
    }
    case 132:
      return { ...base, kind: "tool", text: protoText(pick(payload, 140, 1)) };
    case 17: {
      const message = protoText(pick(payload, 24, 3, 1));
      // RetryInfo 是 JSON 文本，可能出现在第二个 24.3.10 里：直接在整段字节里找
      const all = new TextDecoder().decode(payload);
      const delay = /"retryDelay":"(\d+(?:\.\d+)?)s"/.exec(all);
      return { ...base, kind: "error", text: message, ...(delay === null ? {} : { retryAfterSec: Number(delay[1]) }) };
    }
    default:
      return { ...base, kind: "other" };
  }
}

type Db = { prepare(sql: string): { all(...args: unknown[]): Record<string, unknown>[] }; close(): void };

/** 读会话库里 idx 大于 after 的步骤（读不到返回 null：库还没建、正被写锁住等）。 */
export function readAgySteps(conversationId: string, after = -1, path = agyConversationPath(conversationId)): AgyStep[] | null {
  let db: Db | undefined;
  try {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
      DatabaseSync: new (p: string, o: { readOnly: boolean }) => Db;
    };
    db = new DatabaseSync(path, { readOnly: true });
    return db
      .prepare("SELECT idx, step_type, status, step_payload FROM steps WHERE idx > ? ORDER BY idx")
      .all(after)
      .map((r) =>
        decodeStep(
          Number(r["idx"]),
          Number(r["step_type"]),
          Number(r["status"]),
          r["step_payload"] instanceof Uint8Array ? (r["step_payload"] as Uint8Array) : undefined,
        ),
      );
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

/** 会话库里最后一步的序号（只查一个数，便宜）；读不到为 undefined。 */
export function lastAgyStep(conversationId: string, path = agyConversationPath(conversationId)): number | undefined {
  let db: Db | undefined;
  try {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
      DatabaseSync: new (p: string, o: { readOnly: boolean }) => Db;
    };
    db = new DatabaseSync(path, { readOnly: true });
    const value = db.prepare("SELECT max(idx) AS last FROM steps").all()[0]?.["last"];
    return typeof value === "number" ? value : undefined;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

export interface TurnView {
  /** 这条消息对应的「你发的消息」步骤（找不到为 undefined）。 */
  readonly userIdx?: number | undefined;
  /** 之后有步骤还在进行中。 */
  readonly busy: boolean;
  /** 之后的回复正文（按顺序，非空）。 */
  readonly replies: readonly string[];
  readonly errors: readonly { text: string; retryAfterSec?: number | undefined }[];
  readonly lastIdx: number;
}

/**
 * 看一轮的进展（纯函数，测试出口）：从 since 之后第一条「你发的消息」起（matchText 给出时要求正文一致），
 * 汇总之后的回复、错误与是否还在进行。
 */
export function viewTurn(steps: readonly AgyStep[], since: number, matchText?: string): TurnView {
  const norm = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
  // 只比开头：agy 可能截断、改写空白，或把排队的几条消息合在一起
  const head = (s: string) => s.slice(0, 60);
  const same = (a: string, b: string) => a === b || a.startsWith(head(b)) || b.startsWith(head(a));
  const user = steps.find(
    (s) => s.idx > since && s.kind === "user" && (matchText === undefined || (norm(s.text) !== "" && same(norm(s.text), norm(matchText)))),
  );
  const lastIdx = steps.reduce((m, s) => Math.max(m, s.idx), since);
  if (user === undefined) return { busy: steps.some((s) => s.idx > since && BUSY_STATUSES.has(s.status)), replies: [], errors: [], lastIdx };
  const after = steps.filter((s) => s.idx > user.idx);
  return {
    userIdx: user.idx,
    busy: BUSY_STATUSES.has(user.status) || after.some((s) => BUSY_STATUSES.has(s.status)),
    replies: after.flatMap((s) => (s.kind === "reply" && s.text !== undefined ? [s.text] : [])),
    errors: after.flatMap((s) => (s.kind === "error" && s.text !== undefined ? [{ text: s.text, retryAfterSec: s.retryAfterSec }] : [])),
    lastIdx,
  };
}
