/** 办公室与 DSH 0.3.0 的事件、会话列表格式的兼容（样本取自真实日志）。 */
import { describe, expect, it } from "vitest";
import { bossStateOf } from "../src/office/boss.ts";
import { tierOf } from "../src/office/classify.ts";
import { describeTool, digestSession } from "../src/office/derive.ts";
import { pickSolo, terminalActivity } from "../src/client/office/shared.ts";
import { busyUnits } from "../src/client/office/projects.ts";

const ev = (seq: number, type: string, data: unknown) => ({ seq, time: 1_000 + seq, type, data });
const user = (seq: number, source: object, ...texts: string[]) =>
  ev(seq, "user/message", { source, content: texts.map((text) => ({ type: "text", text })) });

describe("工具描述", () => {
  it("改了名的参数与新工具", () => {
    expect(describeTool("send_message", '{"agent":"neon-03","message":"x"}').label).toBe("发消息给 neon-03");
    expect(describeTool("send_message", '{"agent":"lead","message":"x"}').label).toBe("发消息给 组长");
    expect(describeTool("send_message", '{"target":"旧参数"}').label).toBe("发消息给 旧参数");
    expect(describeTool("interrupt_agent", '{"agent":"memory"}').label).toBe("打断 memory");
    expect(describeTool("subagent", '{"name":"env","description":"提升画质"}').label).toBe("派活给 env");
    expect(describeTool("web_search", '{"queries":["甲","乙"]}').label).toBe("检索 甲、乙");
    expect(describeTool("read_image", '{"file_path":"/a/b.png"}')).toEqual({ category: "read", label: "看图 b.png" });
    expect(describeTool("apply_patch", { input: "*** Begin Patch\n*** Update File: src/a.ts\n@@" }).label).toBe("修改 a.ts");
    expect(describeTool("terminal_send", "{}").category).toBe("shell");
  });
});

describe("子代理收工通知", () => {
  const settled = (stopReason: string | undefined, ...texts: string[]) =>
    digestSession("lead", [user(0, { kind: "subagent-settled", senderSessionId: "m", ...(stopReason === undefined ? {} : { stopReason }) }, ...texts)]).received.map((r) => r.text);
  const failed = "Background subagent guige failed before it finished.";

  it("失败、中止、超长都给出中文结果，旧记录没有 stopReason 也认得", () => {
    expect(settled("error", failed, "It left no closing message.", "Subagent failure (code: QUOTA; HTTP status: 429)")).toEqual(["没做完（出错）\nSubagent failure (code: QUOTA; HTTP status: 429)"]);
    expect(settled(undefined, failed, "It left no closing message.")).toEqual(["没做完（出错）"]);
    expect(settled("error", failed, "It sent you a message just before finishing, so its closing message is omitted.")).toEqual(["没做完（出错）"]);
    expect(settled("aborted", "Background subagent x was stopped before it finished.", "It left no closing message.")).toEqual(["没做完（手动停止）"]);
    expect(settled(undefined, "Background subagent x ran out of room before it finished.", "It left no closing message.")).toEqual(["没做完（超出长度上限）"]);
  });

  it("正常收工：有正文就记，没有就不重复记", () => {
    const done = "Background subagent x finished and will do no further work unless you send it more.";
    expect(settled("completed", done, "Its closing message:", "做完了\n第二行")).toEqual(["做完了\n第二行"]);
    expect(settled("completed", done, "It left no closing message.")).toEqual([]);
  });
});

describe("你直接跟组员说话", () => {
  it("记作你的指令，而不是丢掉", () => {
    const d = digestSession("m", [
      user(0, { kind: "agent-message", senderSessionId: "lead" }, "Agent lead sent a message: ", "负责路线03"),
      user(1, { kind: "user" }, "先看这个"),
    ], "lead");
    expect(d.received.map((r) => [r.kind, r.from, r.text])).toEqual([["spawn", "lead", "负责路线03"], ["instruction", "user", "先看这个"]]);
  });
});

describe("回合结束原因", () => {
  it("你自己按停的不算出错、不来汇报；真出错的带说明", () => {
    const aborted = digestSession("s", [ev(0, "turn/start", {}), ev(1, "turn/end", { reason: { kind: "aborted" } })]);
    expect(aborted.activity.at(-1)).toMatchObject({ kind: "turn", label: "本轮结束：手动停止" });
    expect(bossStateOf({ leadRunning: false, leadWaiting: false, membersRunning: false, lastTurn: aborted.lastTurn })).toBeNull();
    const error = digestSession("s", [ev(0, "turn/start", {}), ev(1, "turn/end", { reason: { kind: "error", error: { message: "额度用完", code: "QUOTA" } } })]);
    expect(error.lastTurn).toMatchObject({ ok: false, reason: "error", detail: "额度用完" });
    expect(bossStateOf({ leadRunning: false, leadWaiting: false, membersRunning: false, lastTurn: error.lastTurn })).toBe("error");
  });
});

describe("浏览器会话列表", () => {
  const NOW = Date.now();
  it("父会话字段是 parentId：子代理在跑算派它的人在忙", () => {
    const byId = { lead: {}, kid: { parentId: "lead", origin: "subagent" }, grandKid: { parentId: "kid", origin: "subagent", running: true } };
    expect([...busyUnits({ byId }, new Set(["lead"]))]).toEqual(["lead"]);
  });

  it("旁支对话不单独入座；agy-tui 会话按普通会话看，不当终端", () => {
    const byId = { a: { updatedAt: NOW }, side: { origin: "side", parentId: "a", updatedAt: NOW } };
    expect(pickSolo({ ids: ["a", "side"], byId }, new Set(), NOW).ids).toEqual(["a"]);
    const info = (agy: boolean) => ({ id: "t", cwd: "/", createdAt: NOW, panes: [], agy });
    expect(terminalActivity({ byId: new Map([["t", info(true)]]) } as never, NOW).size).toBe(0);
    expect(terminalActivity({ byId: new Map([["t", info(false)]]) } as never, NOW).size).toBe(1);
  });
});

it("Gemini Helium 算快速档", () => {
  expect(tierOf("gemini-helium")).toBe("fast");
  expect(tierOf("gemini-4-neon")).toBe("flagship");
});
