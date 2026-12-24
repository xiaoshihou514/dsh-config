import { describe, expect, it } from "vitest";
import { digestSession, finishDigest, foldDigest, initDigest } from "../src/office/derive.ts";
import { repairStaleBlankCache } from "../src/office/cache-repair.ts";

const ev = (seq: number, type: string, data: unknown) => ({ seq, time: 1_000 + seq, type, data });

describe("办公室摘要的增量折叠（会话投影用）", () => {
  const events = [
    ev(0, "session/created", {}),
    ev(1, "turn/start", { turn: 1 }),
    ev(2, "step/start", {}),
    ev(3, "tool/call", { name: "bash", callId: "c1", arguments: { command: "ls" } }),
    ev(4, "tool/result", { message: { toolCallId: "c1", isError: true } }),
    ev(5, "assistant/message", { message: { content: [{ type: "text", text: "好的" }], source: { provider: "p", model: "m" } }, usage: { outputTokens: 7 } }),
    ev(6, "turn/end", { reason: { kind: "completed" } }),
    ev(7, "user/message", { source: { kind: "user" }, content: [{ type: "text", text: "继续" }] }),
  ];

  it("逐条折叠与一次性推导结果相同；失败的工具调用标上 failed", () => {
    let state = initDigest("s");
    for (const e of events) state = foldDigest(state, e);
    const folded = finishDigest(state);
    expect(folded).toEqual(digestSession("s", events));
    expect(folded.activity.find((a) => a.kind === "tool")).toMatchObject({ failed: true });
    expect(folded.stats).toMatchObject({ turns: 1, toolCalls: 1, outputTokens: 7, received: 1 });
    expect(folded.firstAt).toBe(1_000);
  });

  it("无关事件返回同一状态引用；状态可原样往返 JSON（投影要落盘）", () => {
    let state = initDigest("s");
    for (const e of events) state = foldDigest(state, e);
    expect(foldDigest(state, ev(9, "plugin:whatever", {}))).toBe(state);
    expect(JSON.parse(JSON.stringify(state))).toEqual(JSON.parse(JSON.stringify(state)));
    expect(finishDigest(JSON.parse(JSON.stringify(state)))).toEqual(finishDigest(state));
  });
});

describe("摘要状态可落盘", () => {
  it("每一步都是无损 JSON（有 undefined 时 DSH 会拒写整个会话的缓存，会话从侧边栏消失）", () => {
    const events = [
      ev(0, "permission/preset", {}),
      ev(1, "model/selection", { provider: "opencodex", model: "gpt-6.3-astra" }),
      ev(2, "session/title", {}),
      ev(3, "subagent/descriptor", {}),
      ev(4, "turn/start", { turn: 1 }),
      ev(5, "request/header", { header: { config: { provider: "opencodex", model: "gpt-6.3-astra" } } }),
      ev(6, "user/message", { source: { kind: "user" }, content: [{ type: "text", text: "你好" }] }),
      ev(7, "assistant/message", { message: { content: [{ type: "text", text: "好" }] } }),
      ev(8, "tool/call", { callId: "c", name: "bash", arguments: "{}" }),
      ev(9, "tool/result", { message: { toolCallId: "c", isError: true } }),
      ev(10, "team/member", { member: { id: "m", name: "n" } }),
      ev(11, "team/task", { task: { id: "t" } }),
      ev(12, "todo/write", { todos: [{}] }),
      ev(13, "turn/end", { reason: { kind: "error" } }),
    ];
    let state = initDigest("s");
    for (const e of events) {
      state = foldDigest(state, e);
      expect(state, e.type).toStrictEqual(JSON.parse(JSON.stringify(state)));
    }
  });
});

describe("修复误标空白的会话缓存", () => {
  it("只重算没加载、缓存标空白的主会话；真空白的不写，单个失败不影响其余", async () => {
    const meta = (blank: boolean) => ({ states: { sessionListMetadata: { blank } } });
    const cached: Record<string, boolean> = { hidden: true, empty: true, fine: false, live: true, child: true, broken: true };
    const opened: string[] = [];
    const written: string[] = [];
    const warnings: string[] = [];
    const ids = await repairStaleBlankCache(
      {
        sessions: { get: (id) => (id === "live" ? {} : undefined) },
        sessionQuery: { listSessions: async () => ["broken", ...Object.keys(cached).filter((k) => k !== "broken")].map((id) => ({ header: { id, ...(id === "child" ? { origin: "subagent" } : {}) } })) },
        sessionData: {
          getStatesFromCache: (h) => meta(cached[h.id]!),
          open: async (id) => {
            opened.push(id);
            if (id === "broken") throw new Error("坏日志");
            return { header: { id }, inheritedEventCount: 0, getStates: () => meta(id === "empty") };
          },
        },
        sessionProjectionCache: { write: async (s) => void written.push((s as { id: string }).id) },
      },
      new AbortController().signal,
      (m) => warnings.push(m),
    );
    expect(opened).toEqual(["broken", "hidden", "empty"]);
    expect(written).toEqual(["hidden"]);
    expect(ids).toEqual(["hidden"]);
    expect(warnings).toHaveLength(1);
  });
});
