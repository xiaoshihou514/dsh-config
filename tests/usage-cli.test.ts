import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agyModelName,
  agyStepUsage,
  emptyImportState,
  normalizeImportState,
  parseClaudeLine,
  scanAgy,
  scanClaudeCode,
  type CliUsage,
} from "../src/usage-cli.ts";
import { pricing } from "../src/usage-api.ts";
import { filterDaysBySource, usageSource } from "../src/usage-models.ts";

/** 2026-11-25 实际记录里的一行（内容块已删）。 */
const claudeLine = (over: { id?: string; requestId?: string; model?: string; output?: number; timestamp?: string } = {}) =>
  JSON.stringify({
    type: "assistant",
    uuid: "4d06408b",
    requestId: over.requestId ?? "req_011ChPdoJFhZQrMTzEVnCpqA",
    timestamp: over.timestamp ?? "2026-11-25T12:19:59.676Z",
    cwd: "/home/u/Playground/scratch/sheji",
    sessionId: "80afe213",
    message: {
      id: over.id ?? "msg_011ChPdoJY4rTK81x49vddmn",
      model: over.model ?? "claude-opus-5-5",
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 16565,
        cache_read_input_tokens: 28570,
        output_tokens: over.output ?? 338,
        cache_creation: { ephemeral_1h_input_tokens: 16000, ephemeral_5m_input_tokens: 565 },
      },
    },
  });

describe("Claude Code 对话记录", () => {
  it("带用量的助手消息解析成一条用量（缓存写分出 1 小时档）", () => {
    expect(parseClaudeLine(claudeLine())).toEqual({
      id: "cc:req_011ChPdoJFhZQrMTzEVnCpqA:msg_011ChPdoJY4rTK81x49vddmn",
      at: Date.parse("2026-11-25T12:19:59.676Z"),
      cwd: "/home/u/Playground/scratch/sheji",
      model: "claude-code/claude-opus-5-5",
      inputTokens: 2,
      outputTokens: 338,
      cacheReadTokens: 28570,
      cacheWriteTokens: 16565,
      cacheWrite1hTokens: 16000,
    });
  });

  it("占位消息、用户消息、坏行不算", () => {
    expect(parseClaudeLine(claudeLine({ model: "<synthetic>" }))).toBeNull();
    expect(parseClaudeLine(JSON.stringify({ type: "user", message: { usage: {} } }))).toBeNull();
    expect(parseClaudeLine('{"type":"assistant","usage":')).toBeNull();
  });

  describe("增量读取", () => {
    let dir = "";
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "cc-usage-"));
      await mkdir(join(dir, "-w", "s1", "subagents"), { recursive: true });
    });
    afterEach(() => rm(dir, { recursive: true, force: true }));

    it("同一条消息拆成的多行只记一次；进度记到最后一个完整行；子代理记录也读；再读只读新增", async () => {
      const file = join(dir, "-w", "s1.jsonl");
      // 一条消息拆成三行 + 第二条消息 + 半行（还没写完）
      await writeFile(file, `${claudeLine()}\n${claudeLine()}\n${claudeLine()}\n${claudeLine({ id: "msg_2", requestId: "req_2" })}\n{"type":"assis`);
      await writeFile(join(dir, "-w", "s1", "subagents", "agent-a.jsonl"), `${claudeLine({ id: "msg_sub", requestId: "req_sub" })}\n`);
      const state = emptyImportState();
      const got: CliUsage[] = [];
      expect(await scanClaudeCode(state, (u) => got.push(u), dir)).toBe(3);
      expect(got.map((u) => u.id).sort()).toEqual(["cc:req_011ChPdoJFhZQrMTzEVnCpqA:msg_011ChPdoJY4rTK81x49vddmn", "cc:req_2:msg_2", "cc:req_sub:msg_sub"]);
      // 补完半行之后、第二条消息的重复行出现在下一轮开头：不重复记
      await appendFile(file, `${claudeLine({ id: "msg_2", requestId: "req_2" }).slice('{"type":"assis'.length)}\n${claudeLine({ id: "msg_3", requestId: "req_3" })}\n`);
      const more: CliUsage[] = [];
      expect(await scanClaudeCode(state, (u) => more.push(u), dir)).toBe(1);
      expect(more[0]?.id).toBe("cc:req_3:msg_3");
      expect(await scanClaudeCode(state, () => {}, dir)).toBe(0);
    });

    it("跨文件重复：同一轮里只记一次；历史读过之后新出现的分叉文件里复制来的旧消息跳过", async () => {
      await writeFile(join(dir, "-w", "a.jsonl"), `${claudeLine()}\n`);
      await writeFile(join(dir, "-w", "b.jsonl"), `${claudeLine()}\n`);
      const state = emptyImportState();
      expect(await scanClaudeCode(state, () => {}, dir)).toBe(1);
      expect(state.claudeReady).toBe(true);
      // 分叉出的新文件：带着旧消息（时间早于文件创建）+ 一条新消息
      const now = new Date().toISOString();
      await writeFile(
        join(dir, "-w", "fork.jsonl"),
        `${claudeLine({ id: "old", requestId: "r-old" })}\n${claudeLine({ id: "new", requestId: "r-new", timestamp: now })}\n`,
      );
      const got: CliUsage[] = [];
      expect(await scanClaudeCode(state, (u) => got.push(u), dir)).toBe(1);
      expect(got[0]?.id).toBe("cc:r-new:new");
    });

    it("文件被改写变短：不回头重读，进度移到末尾", async () => {
      const file = join(dir, "-w", "s1.jsonl");
      await writeFile(file, `${claudeLine()}\n${claudeLine({ id: "m2", requestId: "r2" })}\n`);
      const state = emptyImportState();
      await scanClaudeCode(state, () => {}, dir);
      await writeFile(file, `${claudeLine({ id: "m9", requestId: "r9" })}\n`);
      expect(await scanClaudeCode(state, () => {}, dir)).toBe(0);
      expect(state.claude[file]?.offset).toBe(Buffer.byteLength(`${claudeLine({ id: "m9", requestId: "r9" })}\n`));
    });
  });
});

/* ---------------- agy：用最小的 protobuf 编码造测试数据 ---------------- */

const varint = (n: number): number[] => {
  const out: number[] = [];
  while (n >= 0x80) {
    out.push((n % 0x80) | 0x80);
    n = Math.floor(n / 0x80);
  }
  out.push(n);
  return out;
};
const vField = (field: number, value: number) => [...varint(field * 8), ...varint(value)];
const lField = (field: number, payload: number[] | string) => {
  const bytes = typeof payload === "string" ? [...Buffer.from(payload, "utf8")] : payload;
  return [...varint(field * 8 + 2), ...varint(bytes.length), ...bytes];
};
const u8 = (bytes: number[]) => Uint8Array.from(bytes);

/** 一次模型回复的 steps.metadata：时间（7.1）、用量（9）、第几次生成（20.3）。 */
const stepMeta = (seconds: number, gen: number, usage: { input: number; cacheRead?: number; output: number }) =>
  u8([
    ...lField(1, vField(1, seconds - 3)),
    ...lField(7, vField(1, seconds)),
    ...lField(9, [...vField(1, 1531), ...vField(2, usage.input), ...vField(3, usage.output), ...(usage.cacheRead ? vField(5, usage.cacheRead) : []), ...vField(6, 24), ...vField(9, 1), ...vField(10, usage.output - 1)]),
    ...lField(20, [...lField(1, "traj"), ...(gen > 0 ? vField(3, gen) : []), ...lField(4, "conv")]),
  ]);

describe("Antigravity 会话库", () => {
  it("模型 id 去掉档位与变体后缀", () => {
    expect(agyModelName("gemini-4-hydrogen-tiered-xhigh")).toBe("gemini-4-hydrogen");
    expect(agyModelName("gemini-4-neon-a")).toBe("gemini-4-neon");
    expect(agyModelName("claude-opus-5-5-high")).toBe("claude-opus-5-5");
    expect(agyModelName("gemini-4-neon")).toBe("gemini-4-neon");
    expect(agyModelName(undefined)).toBe("unknown");
  });

  it("从回复步骤的元数据里取时间、生成序号与用量（2 未缓存输入 / 5 缓存读 / 3 输出）", () => {
    expect(agyStepUsage(stepMeta(1796243965, 1, { input: 17767, cacheRead: 19368, output: 329 }))).toEqual({
      at: 1796243965_000,
      gen: 1,
      input: 17767,
      cacheRead: 19368,
      output: 329,
    });
    expect(agyStepUsage(stepMeta(1796243962, 0, { input: 19367, output: 371 }))?.gen).toBe(0);
    expect(agyStepUsage(u8(lField(1, vField(1, 5))))).toBeNull();
  });

  describe("增量读取", () => {
    let dir = "";
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "agy-usage-"));
    });
    afterEach(() => rm(dir, { recursive: true, force: true }));

    it("只读回复步骤，按生成序号配模型，工作目录做项目；再读只读新增步骤", async () => {
      const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
        DatabaseSync: new (path: string) => { exec(sql: string): void; prepare(sql: string): { run(...a: unknown[]): void }; close(): void };
      };
      const path = join(dir, "conv-1.db");
      const db = new DatabaseSync(path);
      db.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB);
        CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
        CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);`);
      const insertStep = db.prepare("INSERT INTO steps VALUES (?, ?, ?)");
      insertStep.run(0, 101, u8(lField(1, vField(1, 1))));
      insertStep.run(1, 15, stepMeta(1796243962, 0, { input: 19367, output: 371 }));
      insertStep.run(2, 132, u8([]));
      insertStep.run(3, 15, stepMeta(1796243965, 1, { input: 100, cacheRead: 19368, output: 329 }));
      const insertGen = db.prepare("INSERT INTO gen_metadata VALUES (?, ?)");
      insertGen.run(0, u8(lField(1, lField(19, "gemini-4-hydrogen-tiered-xhigh"))));
      insertGen.run(1, u8(lField(1, lField(19, "claude-opus-5-5-high"))));
      db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(u8(lField(1, lField(1, "file:///home/u/Playground/scratch/goldbach"))));
      db.close();

      const state = emptyImportState();
      const got: CliUsage[] = [];
      expect(await scanAgy(state, (u) => got.push(u), dir)).toBe(2);
      expect(got).toEqual([
        { id: "agy:conv-1:1", at: 1796243962_000, cwd: "/home/u/Playground/scratch/goldbach", model: "agy/gemini-4-hydrogen", inputTokens: 19367, outputTokens: 371, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0 },
        { id: "agy:conv-1:3", at: 1796243965_000, cwd: "/home/u/Playground/scratch/goldbach", model: "agy/claude-opus-5-5", inputTokens: 100, outputTokens: 329, cacheReadTokens: 19368, cacheWriteTokens: 0, cacheWrite1hTokens: 0 },
      ]);
      expect(state.agy["conv-1"]?.step).toBe(3);
      // 没改过：不重读
      expect(await scanAgy(state, () => {}, dir)).toBe(0);
      // 新增一步，并改了修改时间
      const again = new DatabaseSync(path);
      again.prepare("INSERT INTO steps VALUES (?, ?, ?)").run(4, 15, stepMeta(1796243970, 1, { input: 5, output: 7 }));
      again.close();
      state.agy["conv-1"]!.mtime = 0;
      const more: CliUsage[] = [];
      expect(await scanAgy(state, (u) => more.push(u), dir)).toBe(1);
      expect(more[0]?.id).toBe("agy:conv-1:4");
    });
  });
});

describe("导入进度与计价", () => {
  it("进度读回时逐项校验", () => {
    expect(normalizeImportState({ claude: { a: { offset: 5, lastId: "x" }, b: { offset: -1 } }, agy: { c: { step: 3 } } })).toEqual({
      claude: { a: { offset: 5, lastId: "x" } },
      agy: { c: { step: 3, mtime: 0 } },
    });
    expect(normalizeImportState(null)).toEqual(emptyImportState());
  });

  it("Claude Code 按 API 价估算，1 小时档缓存写按输入价 2 倍", () => {
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 100_000, cacheWrite1hTokens: 60_000 };
    // opus-5-5：5 分钟档 5、1 小时档 8（输入 4 × 2）
    const cost = pricing.costOf("claude-code", "claude-code/claude-opus-5-5", Date.UTC(2026, 11, 3), usage).cost;
    expect(cost).toBeCloseTo((0.04 * 5 + 0.06 * 8) * 7.2, 10);
  });

  it("agy 用的模型按牌价算（Gemini 4 Neon 3 / 15）", () => {
    const cost = pricing.costOf("agy", "agy/gemini-4-neon", Date.UTC(2026, 11, 3), { inputTokens: 100_000, outputTokens: 100_000, cacheReadTokens: 0 }).cost;
    expect(cost).toBeCloseTo((0.3 + 1.5) * 7.2, 10);
  });
});

describe("按来源筛选", () => {
  const cell = (calls: number, cost: number) => ({ calls, input: 0, output: calls, cacheRead: 0, cacheWrite: 0, cost, peakCost: 0, offCost: 0 });
  it("来源由模型键前缀决定；筛选后按「项目 × 模型」桶重建当天总计", () => {
    expect(usageSource("claude-code/claude-opus-5-5")).toBe("Claude Code");
    expect(usageSource("agy/gemini-4-neon")).toBe("Antigravity");
    expect(usageSource("opencodex/anthropic/claude-opus-5-5")).toBe("DSH");
    const days = {
      "2026-12-05": {
        total: cell(6, 6),
        byProject: { a: cell(6, 6) },
        byModel: { "claude-code/claude-opus-5-5": cell(2, 2), "opencodex/gpt-6.2-sol": cell(4, 4) },
        cells: { "a\u0000claude-code/claude-opus-5-5": cell(2, 2), "a\u0000opencodex/gpt-6.2-sol": cell(4, 4) },
      },
      "2026-12-04": { total: cell(1, 1), byProject: { b: cell(1, 1) }, byModel: { "opencodex/gpt-6.2-sol": cell(1, 1) }, cells: { "b\u0000opencodex/gpt-6.2-sol": cell(1, 1) } },
    };
    const cc = filterDaysBySource(days, "Claude Code");
    expect(Object.keys(cc)).toEqual(["2026-12-05"]);
    expect(cc["2026-12-05"]!.total.calls).toBe(2);
    expect(Object.keys(cc["2026-12-05"]!.byModel)).toEqual(["claude-code/claude-opus-5-5"]);
    expect(filterDaysBySource(days, "DSH")["2026-12-05"]!.byProject["a"]!.cost).toBe(4);
    expect(filterDaysBySource(days, "全部来源")).toBe(days);
  });
});
