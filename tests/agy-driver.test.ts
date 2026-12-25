import { describe, expect, it } from "vitest";
import { decodeStep, viewTurn, type AgyStep } from "../src/agy/conversation.ts";
import { classifyAgyScreen, pendingInput, sanitizePaste, toolDetails } from "../src/agy/screen.ts";
import { decide, DEFAULT_MEMORY_CONFIG, parseMeminfo, parsePressure, pressureLevel, type SystemMemory } from "../src/agy/memory.ts";
import { AgyInstance, type AgyProc } from "../src/agy/instance.ts";

const G = 1024 ** 3;
const M = 1024 ** 2;

/* ---------------- 会话库 ---------------- */

const varint = (n: number): number[] => {
  const out: number[] = [];
  while (n >= 0x80) {
    out.push((n % 0x80) | 0x80);
    n = Math.floor(n / 0x80);
  }
  out.push(n);
  return out;
};
const lf = (field: number, payload: number[] | string) => {
  const bytes = typeof payload === "string" ? [...Buffer.from(payload, "utf8")] : payload;
  return [...varint(field * 8 + 2), ...varint(bytes.length), ...bytes];
};
const u8 = (b: number[]) => Uint8Array.from(b);

describe("agy 会话库", () => {
  it("按步骤类型取出用户消息、回复、命令与错误", () => {
    expect(decodeStep(4, 14, 3, u8(lf(19, lf(2, "另外再回复一句"))))).toMatchObject({ kind: "user", text: "另外再回复一句" });
    expect(decodeStep(5, 15, 3, u8(lf(20, lf(1, "第二条已收到"))))).toMatchObject({ kind: "reply", text: "第二条已收到" });
    expect(decodeStep(2, 132, 3, u8(lf(140, lf(1, "sleep 8; echo probe-ok"))))).toMatchObject({ kind: "tool", text: "sleep 8; echo probe-ok" });
    const err = decodeStep(9, 17, 3, u8(lf(24, lf(3, [...lf(1, "Individual quota reached."), ...lf(10, '{"retryDelay":"184449.5s"}')]))));
    expect(err).toMatchObject({ kind: "error", text: "Individual quota reached.", retryAfterSec: 184449.5 });
  });

  const s = (idx: number, kind: AgyStep["kind"], status = 3, text?: string): AgyStep => ({ idx, type: 0, status, kind, text });

  it("一轮：找到对应的用户消息，汇总回复；后面有步骤在跑算忙", () => {
    const steps = [s(0, "user", 3, "旧的"), s(1, "reply", 3, "旧回复"), s(2, "user", 3, "新的"), s(3, "tool", 2), s(4, "reply", 8)];
    expect(viewTurn(steps, 1, "新的")).toMatchObject({ userIdx: 2, busy: true, replies: [] });
    const done = [...steps.slice(0, 3), s(3, "tool"), s(4, "reply", 3, "做完了"), s(5, "reply", 3, "补充")];
    expect(viewTurn(done, 1, "新的")).toMatchObject({ userIdx: 2, busy: false, replies: ["做完了", "补充"] });
    expect(viewTurn(done, 1, "对不上").userIdx).toBeUndefined();
  });
});

/* ---------------- 屏幕 ---------------- */

const BAR = "─".repeat(60);
describe("agy 屏幕", () => {
  it("信任提示、空闲、忙", () => {
    expect(classifyAgyScreen(["Do you trust the contents of this project?", "> Yes"])).toBe("trust");
    expect(classifyAgyScreen(["> 你好", BAR, ">", BAR, "? for shortcuts      auto · Claude Opus 5.5 · low"])).toBe("idle");
    expect(classifyAgyScreen(["⣷  Generating...", BAR, ">", BAR, "esc to cancel     auto"])).toBe("busy");
    // 历史里出现「? for shortcuts」字样不算
    expect(classifyAgyScreen(["? for shortcuts 是什么", "⣷  Generating...", "", "esc to cancel"])).toBe("busy");
  });

  it("输入框里还留着没发出去的字", () => {
    expect(pendingInput(["历史", BAR, "> 帮我看看这个文件", BAR, "? for shortcuts"], "帮我看看这个文件")).toBe(true);
    expect(pendingInput(["> 帮我看看这个文件", BAR, ">", BAR, "? for shortcuts"], "帮我看看这个文件")).toBe(false);
  });

  it("粘贴内容去掉控制字符与括号粘贴结束标记", () => {
    expect(sanitizePaste("a\x1b[201~b\r\nc\x07")).toBe("ab\nc");
  });
});

/* ---------------- 内存调度 ---------------- */

const cfg = DEFAULT_MEMORY_CONFIG;
const sys = (over: Partial<SystemMemory> = {}): SystemMemory => ({
  availableBytes: 6 * G,
  swapTotalBytes: 8 * G,
  swapFreeBytes: 4 * G,
  pressureSome: 0,
  pressureFull: 0,
  ...over,
});
const NOW = 10_000_000;
const inst = (id: string, over: Partial<{ busy: boolean; mem: number; age: number; running: boolean }> = {}) => ({
  id,
  running: over.running ?? true,
  busy: over.busy ?? false,
  memoryBytes: over.mem ?? 400 * M,
  startedAt: NOW - (over.age ?? 60 * 60_000),
  lastRestartAt: 0,
  lastUsedAt: NOW - 60_000,
});

describe("内存调度", () => {
  it("读 /proc/meminfo 与内存压力", () => {
    expect(parseMeminfo("MemAvailable:    5434880 kB\nSwapTotal:       8388604 kB\nSwapFree:        2489344 kB\n")).toEqual({
      availableBytes: 5434880 * 1024,
      swapTotalBytes: 8388604 * 1024,
      swapFreeBytes: 2489344 * 1024,
    });
    expect(parsePressure("some avg10=3.50 avg60=0.00 avg300=0.12 total=1\nfull avg10=1.20 avg60=0 avg300=0 total=1")).toEqual({ pressureSome: 3.5, pressureFull: 1.2 });
  });

  it("压力等级", () => {
    expect(pressureLevel(sys(), cfg)).toBe("ok");
    expect(pressureLevel(sys({ availableBytes: 1.2 * G }), cfg)).toBe("tight");
    // 交换用满但内存充足（2026-12-19 实况：可用 2.4G、交换剩 0.25G）不算紧张；内存也少了才算
    expect(pressureLevel(sys({ availableBytes: 2.4 * G, swapFreeBytes: 0.25 * G }), cfg)).toBe("ok");
    expect(pressureLevel(sys({ availableBytes: 1.7 * G, swapFreeBytes: 0.25 * G }), cfg)).toBe("tight");
    expect(pressureLevel(sys({ availableBytes: 2.1 * G, swapFreeBytes: 0.2 * G }), cfg)).toBe("ok");
    expect(pressureLevel(sys({ availableBytes: 0.5 * G, swapFreeBytes: 0.5 * G }), cfg)).toBe("critical");
    expect(pressureLevel(sys({ pressureFull: 50 }), cfg)).toBe("critical");
  });

  it("软上限只在空闲且过了启动宽限期时停；刚启动的不动", () => {
    expect(decide(sys(), [inst("a", { mem: 2 * G })], cfg, NOW).actions).toEqual([{ kind: "stop-idle", id: "a", reason: expect.any(String) }]);
    expect(decide(sys(), [inst("a", { mem: 2 * G, age: 60_000 })], cfg, NOW).actions).toEqual([]);
    expect(decide(sys(), [inst("a", { mem: 2 * G, busy: true })], cfg, NOW).actions).toEqual([]);
  });

  it("硬上限：忙也重启（启动一分钟后）", () => {
    expect(decide(sys(), [inst("a", { mem: 3.2 * G, busy: true })], cfg, NOW).actions[0]?.kind).toBe("restart-busy");
    expect(decide(sys(), [inst("a", { mem: 3.2 * G, busy: true, age: 10_000 })], cfg, NOW).actions).toEqual([]);
  });

  it("全机紧张：停占用最大的空闲实例、不再拉起新的；危急且都在忙：暂停占用最大的", () => {
    const tight = decide(sys({ availableBytes: 1.2 * G }), [inst("a", { mem: 600 * M }), inst("b", { mem: 900 * M }), inst("c", { busy: true, mem: 2 * G })], cfg, NOW);
    expect(tight.actions).toEqual([{ kind: "stop-idle", id: "b", reason: expect.any(String) }]);
    expect(tight.canStart).toBe(false);
    const critical = decide(sys({ availableBytes: 0.5 * G, swapFreeBytes: 0.2 * G }), [inst("a", { busy: true, mem: 1 * G }), inst("b", { busy: true, mem: 1.5 * G })], cfg, NOW);
    expect(critical.actions).toEqual([{ kind: "suspend-busy", id: "b", reason: expect.any(String) }]);
  });

  it("并发上限与启动余量", () => {
    const ten = Array.from({ length: 10 }, (_, i) => inst(`i${i}`));
    expect(decide(sys(), ten, cfg, NOW).canStart).toBe(false);
    expect(decide(sys(), ten.slice(0, 9), cfg, NOW).canStart).toBe(true);
    expect(decide(sys({ availableBytes: 1.8 * G }), [], cfg, NOW).canStart).toBe(false);
    expect(decide(sys({ availableBytes: 2.4 * G, swapFreeBytes: 0.25 * G }), [], cfg, NOW).canStart).toBe(true);
  });
});

/* ---------------- 实例：发消息、等回复、重启后接着干 ---------------- */

class FakeAgy {
  steps: AgyStep[] = [];
  procs: FakeProc[] = [];
  convo = "conv-1";
}

class FakeProc implements AgyProc {
  dead = false;
  typed: string[] = [];
  busyUntil = 0;
  constructor(
    readonly world: FakeAgy,
    readonly pid: number,
    readonly startedAt: number,
    private readonly clock: { t: number },
    readonly argv: readonly string[],
    private readonly behaviour: (proc: FakeProc, text: string) => void,
  ) {}
  exited() {
    return this.dead;
  }
  async write(data: string) {
    if (this.dead) throw new Error("dead");
    const m = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(data);
    if (m !== null) this.typed.push(m[1]!);
    else if (data === "\r" && this.typed.length > 0) this.behaviour(this, this.typed.at(-1)!);
  }
  screen() {
    return [this.clock.t < this.busyUntil ? "esc to cancel" : "? for shortcuts"];
  }
  async stop() {
    this.dead = true;
  }
}

function setup(behaviour: (proc: FakeProc, text: string) => void, options: { expandTools?: boolean } = {}) {
  const clock = { t: 1_000_000 };
  const world = new FakeAgy();
  const logs: string[] = [];
  const instance = new AgyInstance(
    {
      launch: async (argv) => {
        const p = new FakeProc(world, 100 + world.procs.length, clock.t, clock, argv, behaviour);
        world.procs.push(p);
        return p;
      },
      discoverConversation: async () => world.convo,
      readSteps: (_id, after) => world.steps.filter((s) => s.idx > after),
      admit: async () => {},
      persist: () => {},
      log: (m) => logs.push(m),
      now: () => clock.t,
      sleep: async (ms) => {
        clock.t += ms;
      },
    },
    { id: "agy-1", model: "claude-opus-5-5-low", stallMs: 60_000, ...options },
  );
  return { instance, world, clock, logs };
}

describe("受管 agy 实例", () => {
  it("发消息、等这一轮做完、取回回复；第二条排队，接在后面", async () => {
    const { instance, world, clock } = setup((proc, text) => {
      const n = world.steps.length;
      world.steps.push({ idx: n, type: 14, status: 3, kind: "user", text });
      world.steps.push({ idx: n + 1, type: 15, status: 3, kind: "reply", text: `回：${text}` });
      proc.busyUntil = clock.t + 3_000;
    });
    const [a, b] = await Promise.all([instance.send("第一条"), instance.send("第二条")]);
    expect(a.replies).toEqual(["回：第一条"]);
    expect(b.replies).toEqual(["回：第二条"]);
    expect(world.procs[0]!.argv).toEqual(["--mode", "auto", "--model", "claude-opus-5-5-low"]);
  });

  it("这一轮中途进程被停：接回原会话（--conversation）并补「继续」", async () => {
    let round = 0;
    const { instance, world, clock } = setup((proc, text) => {
      round++;
      const n = world.steps.length;
      world.steps.push({ idx: n, type: 14, status: 3, kind: "user", text });
      if (round === 1) {
        world.steps.push({ idx: n + 1, type: 132, status: 2, kind: "tool" });
        proc.busyUntil = Number.POSITIVE_INFINITY;
        // 5 秒后被内存调度停掉
        setTimeout(() => void instance.restart("超过硬上限"), 0);
      } else {
        world.steps[n - 1] = { ...world.steps[n - 1]!, status: 6 };
        world.steps.push({ idx: n + 1, type: 15, status: 3, kind: "reply", text: "接着做完了" });
        proc.busyUntil = clock.t + 2_000;
      }
    });
    const result = await instance.send("长任务");
    expect(result.restarts).toBe(1);
    expect(result.replies).toEqual(["接着做完了"]);
    expect(world.procs[1]!.argv).toContain("--conversation");
    expect(world.procs[1]!.typed).toEqual(["继续"]);
  });

  it("消息还没进会话就被停：重启后重发原消息，不发「继续」", async () => {
    let launched = 0;
    const { instance, world, clock } = setup((proc, text) => {
      launched++;
      if (launched === 1) {
        proc.dead = true;
        return;
      }
      const n = world.steps.length;
      world.steps.push({ idx: n, type: 14, status: 3, kind: "user", text });
      world.steps.push({ idx: n + 1, type: 15, status: 3, kind: "reply", text: "好" });
      proc.busyUntil = clock.t + 1_000;
    });
    const result = await instance.send("你好");
    expect(result.replies).toEqual(["好"]);
    expect(world.procs[1]!.typed).toEqual(["你好"]);
  });

  it("卡死：长时间没有进展就重启并补「继续」", async () => {
    let round = 0;
    const { instance, world, clock, logs } = setup((proc, text) => {
      round++;
      const n = world.steps.length;
      world.steps.push({ idx: n, type: 14, status: 3, kind: "user", text });
      if (round === 1) {
        world.steps.push({ idx: n + 1, type: 15, status: 8, kind: "reply" });
        proc.busyUntil = Number.POSITIVE_INFINITY;
      } else {
        world.steps[n - 1] = { ...world.steps[n - 1]!, status: 6 };
        world.steps.push({ idx: n + 1, type: 15, status: 3, kind: "reply", text: "恢复后完成" });
        proc.busyUntil = clock.t + 1_000;
      }
    });
    const result = await instance.send("会卡住的任务");
    expect(result.replies).toEqual(["恢复后完成"]);
    expect(logs.some((l) => l.includes("卡死"))).toBe(true);
  });
});

import { agyModelId, newUserText, parseAgyModels } from "../src/agy/provider.ts";

describe("agy-tui 模型供应商", () => {
  it("agy models 归并成模型族，档位做推理强度", () => {
    const f = parseAgyModels("Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\ngemini-4-neon-low\tGemini Neon (Low)\ngemini-pro-orchestrator-neon\tOrchestrator (Neon)\ngemini-pro-orchestrator\tOrchestrator (Carbon)\n");
    expect(f).toEqual([
      { id: "gemini-4-neon", name: "Gemini Neon", efforts: ["low", "high"] },
      { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", efforts: [] },
      { id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", efforts: [] },
    ]);
    expect(agyModelId(f, "gemini-4-neon", "low")).toBe("gemini-4-neon-low");
    expect(agyModelId(f, "gemini-4-neon", undefined)).toBe("gemini-4-neon-high");
    expect(agyModelId(f, "gemini-pro-orchestrator", "high")).toBe("gemini-pro-orchestrator");
  });

  it("只转交上一条回复之后真正的消息，DSH 注入的上下文不打进 agy", () => {
    const m = (role: string, text: string, kind?: string) => ({ role, content: [{ type: "text", text }], ...(kind === undefined ? {} : { source: { kind } }) });
    const messages = [m("user", "旧"), m("assistant", "旧回复"), m("user", "<system-reminder>技能清单</system-reminder>", "runtime-context"), m("user", "新消息", "user"), m("user", "组长：再查一下", "agent-message")];
    expect(newUserText(messages as never)).toBe("新消息\n\n组长：再查一下");
  });
});

describe("后台任务", () => {
  it("状态栏有「N task(s)」时算在等后台任务", () => {
    expect(classifyAgyScreen([">", "? for shortcuts      auto · Claude Opus 5.5 · low · 1 task(s) · /tasks"])).toBe("waiting");
  });

  it("回合停了但还有后台任务：等它做完再交回（包括后台任务结束后 agy 自己接着说的话）", async () => {
    const { instance, world, clock } = setup((proc, text) => {
      const n = world.steps.length;
      world.steps.push({ idx: n, type: 14, status: 3, kind: "user", text });
      world.steps.push({ idx: n + 1, type: 15, status: 3, kind: "reply", text: "已在后台运行，完成后回复" });
      const waitingUntil = clock.t + 40_000;
      proc.screen = () => {
        if (clock.t < waitingUntil) return ["? for shortcuts · 1 task(s) · /tasks"];
        if (world.steps.length === n + 2) world.steps.push({ idx: n + 2, type: 15, status: 3, kind: "reply", text: "bg-77" });
        return ["? for shortcuts"];
      };
    });
    const result = await instance.send("后台跑");
    expect(result.replies).toEqual(["已在后台运行，完成后回复", "bg-77"]);
  });
});

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as pjoin } from "node:path";
import { execFile } from "node:child_process";
import { startToolBridge } from "../src/agy/tool-bridge.ts";

describe("dsh-tool 命令行桥", () => {
  it("列工具、看说明、以会话身份调用；口令或会话不对就拒绝", async () => {
    process.env["DSH_HOME"] = await mkdtemp(pjoin(tmpdir(), "dsh-bridge-"));
    const calls: unknown[] = [];
    const bridge = await startToolBridge({
      tools: (sid) => (sid === "s1" ? [{ name: "send_message", description: "给智能体发消息\n第二行", parameters: { type: "object" } }] : undefined),
      call: async (sid, name, args) => {
        calls.push([sid, name, args]);
        return { isError: false, text: "已发送" };
      },
      log: () => {},
    });
    const run = (...args: string[]) =>
      new Promise<{ code: number; out: string; err: string }>((resolve) =>
        execFile(process.execPath, [bridge.info.cli, ...args], { env: { PATH: process.env["PATH"] ?? "" } }, (e, out, err) =>
          resolve({ code: (e as { code?: number } | null)?.code ?? 0, out, err }),
        ),
      );
    try {
      expect((await run("--session", "s1", "list")).out).toBe("send_message\t给智能体发消息\n");
      expect((await run("--session", "s1", "help", "send_message")).out).toContain('"type": "object"');
      const ok = await run("--session", "s1", "send_message", '{"agent":"a","message":"hi"}');
      expect(ok).toMatchObject({ code: 0, out: "已发送\n" });
      expect(calls).toEqual([["s1", "send_message", { agent: "a", message: "hi" }]]);
      expect((await run("--session", "nope", "list")).code).toBe(1);
      expect((await run("--session", "s1", "rm_rf", "{}")).code).toBe(1);
    } finally {
      await bridge.close();
      delete process.env["DSH_HOME"];
    }
  });
});

describe("空闲回收", () => {
  it("空闲超过 30 分钟就停掉", () => {
    const idle = { ...inst("a"), lastUsedAt: NOW - 31 * 60_000 };
    expect(decide(sys(), [idle], cfg, NOW).actions[0]).toMatchObject({ kind: "stop-idle", id: "a" });
    expect(decide(sys(), [{ ...idle, lastUsedAt: NOW - 5 * 60_000 }], cfg, NOW).actions).toEqual([]);
  });
});

describe("与 agy 自己的活动同步", () => {
  it("agy 正忙（自己的定时任务）时先等它空下来再打字；它自己说的话下一轮一并交回", async () => {
    let busyUntil = 0;
    const { instance, world, clock } = setup((proc, text) => {
      expect(clock.t).toBeGreaterThanOrEqual(busyUntil);
      const n = world.steps.length;
      world.steps.push({ idx: n, type: 14, status: 3, kind: "user", text });
      world.steps.push({ idx: n + 1, type: 15, status: 3, kind: "reply", text: `回：${text}` });
      proc.busyUntil = clock.t + 2_000;
    });
    await instance.send("第一条");
    // agy 自己被子代理通知唤醒，做了一轮
    world.steps.push({ idx: world.steps.length, type: 101, status: 3, kind: "system", text: "[Message] 子代理完成" });
    world.steps.push({ idx: world.steps.length, type: 15, status: 3, kind: "reply", text: "子代理的结果已汇总" });
    busyUntil = clock.t + 30_000;
    world.procs[0]!.busyUntil = busyUntil;
    const second = await instance.send("第二条");
    expect(second.replies).toEqual(["（在这之前 agy 自己接着做了一些事：）\n\n子代理的结果已汇总", "回：第二条"]);
  });

  it("认不出消息落进会话库时不报错、不重发", async () => {
    const { instance, world, clock } = setup((proc) => {
      const n = world.steps.length;
      world.steps.push({ idx: n, type: 14, status: 3, kind: "user", text: "被 agy 改写过的内容" });
      world.steps.push({ idx: n + 1, type: 15, status: 3, kind: "reply", text: "照样做完了" });
      proc.busyUntil = clock.t + 1_000;
    });
    const result = await instance.send("原始消息");
    expect(result.replies).toEqual(["照样做完了"]);
    expect(world.procs[0]!.typed).toEqual(["原始消息"]);
  });
});

describe("展开工具细节", () => {
  it("认得折叠与展开的提示（窄终端里提示会折行）", () => {
    expect(toolDetails(["● Read(a.ts) (ctrl+o to", "  expand)"])).toBe("collapsed");
    expect(toolDetails(["● Bash(ls) (ctrl+o to collapse)", "● x (ctrl+o to expand)"])).toBe("expanded");
    expect(toolDetails(["? for shortcuts"])).toBeUndefined();
  });

  it("出现可展开的工具才按，每个进程只按一次；你自己折叠后不再动", async () => {
    const keys: string[] = [];
    let hint = "";
    const { instance, world, clock } = setup((proc, text) => {
      const n = world.steps.length;
      world.steps.push({ idx: n, type: 14, status: 3, kind: "user", text }, { idx: n + 1, type: 15, status: 3, kind: "reply", text: "好" });
      hint = "(ctrl+o to expand)";
      proc.busyUntil = clock.t + 3_000;
      proc.screen = () => [hint, clock.t < proc.busyUntil ? "esc to cancel" : "? for shortcuts"];
      const write = proc.write.bind(proc);
      proc.write = async (data) => (data === "\x0f" ? void keys.push("ctrl+o") : write(data));
    }, { expandTools: true });
    await instance.send("第一条");
    expect(keys).toEqual(["ctrl+o"]);
    await instance.send("第二条");
    expect(keys).toEqual(["ctrl+o"]);
    expect(world.procs[0]!.argv).toEqual(["--mode", "auto", "--model", "claude-opus-5-5-low", "--settings", '{"verbosity":"high"}']);
  });
});
