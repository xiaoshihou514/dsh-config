import { describe, expect, it } from "vitest";
import { digestSession, finishDigest, foldDigest, initDigest } from "../src/office/derive.ts";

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
