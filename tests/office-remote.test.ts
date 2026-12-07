import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { OfficeRemote } from "../src/agent-office.ts";
import type { LooseEvent } from "../src/office/derive.ts";

let seq = 0;
const ev = (type: string, data: unknown): LooseEvent => ({ type, seq: seq++, time: 1000 + seq, data });

function live(id: string, events: LooseEvent[], header: Record<string, string> = {}) {
  return { id, seq: 1, header: { cwd: "/work/proj", ...header }, inheritedEventCount: 0, ownEvents: () => events };
}

const signal = new AbortController().signal;
let office: OfficeRemote;

beforeAll(async () => {
  // 手动指定会落盘：指到临时目录
  process.env.DSH_HOME = await mkdtemp(join(tmpdir(), "dsh-office-remote-"));
  const { apply } = await import("../src/agent-office.ts");
  const sessions = new Map([
    [
      "L",
      live("L", [
        ev("request/header", { header: { config: { provider: "zai-coding-cn", model: "glm-5.3" } } }),
        ev("team/member", { member: { id: "B", name: "backend-dev", description: "后端", phase: "active" } }),
      ]),
    ],
    ["B", live("B", [ev("subagent/descriptor", { agentProvider: "zai-coding-cn", agentModel: "glm-5.3-flash" })], { parentSession: "L", origin: "subagent" })],
    ["S", live("S", [ev("user/message", { content: [{ type: "text", text: "修前端样式" }], source: { kind: "user" } })])],
  ]);
  const ctx = {
    logger: () => ({ warn: () => undefined }),
    sessions: { get: (id: string) => sessions.get(id), list: () => [...sessions.values()] },
    sessionPersistence: {
      stat: async () => undefined,
      open: async () => {
        throw new Error("不该读盘");
      },
      list: async () => [{ header: { id: "B", parentSession: "L", origin: "subagent" } }],
    },
    webServer: { register: () => () => undefined },
    get: () => undefined,
    effect: () => undefined,
    // Remote 服务构造时向上下文登记自己：这里截下实例直接调用
    reflect: {
      provide: (_name: string, value: unknown) => {
        office = value as OfficeRemote;
      },
    },
  };
  apply(ctx as never);
});

describe("办公室 Remote 服务", () => {
  it("snapshot：带 etag，已知 etag 未变化时只回 notModified", async () => {
    const fresh = await office.snapshot("L", null, signal);
    expect(fresh.notModified).toBe(false);
    if (fresh.notModified) return;
    expect(fresh.snapshot.members.map((m) => m.id)).toEqual(["L", "B"]);
    expect(await office.snapshot("L", fresh.etag, signal)).toEqual({ notModified: true, etag: fresh.etag });
  });

  it("snapshot：找不到组长、缺参数分别报 not-found / bad-request", async () => {
    await expect(office.snapshot("nobody", null, signal)).rejects.toMatchObject({ code: "dshOffice/not-found" });
    await expect(office.snapshot("", null, signal)).rejects.toMatchObject({ code: "dshOffice/bad-request" });
  });

  it("setOverride：保存指定并让快照 etag 变化", async () => {
    const before = await office.snapshot("L", null, signal);
    expect(await office.setOverride({ member: "B", role: "qa" }, signal)).toEqual({ override: { role: "qa" } });
    const after = await office.snapshot("L", before.etag, signal);
    expect(after.notModified).toBe(false);
    if (after.notModified) return;
    expect(after.snapshot.members[1]).toMatchObject({ roleKind: "qa", overridden: { role: true } });
    expect(await office.setOverride({ member: "B", role: null }, signal)).toEqual({ override: null });
    await expect(office.setOverride({ role: "qa" } as never, signal)).rejects.toMatchObject({ code: "dshOffice/bad-request" });
  });

  it("solo：去重、丢掉子代理，etag 省流；ids 不是数组时报错", async () => {
    const fresh = await office.solo(["S", "S", "", "B"], null, signal);
    if (fresh.notModified) throw new Error("应为新数据");
    expect(fresh.members.map((m) => m.id)).toEqual(["S"]);
    expect(await office.solo(["S", "B"], fresh.etag, signal)).toEqual({ notModified: true, etag: fresh.etag });
    await expect(office.solo("S" as never, null, signal)).rejects.toMatchObject({ code: "dshOffice/bad-request" });
  });

  it("leads：组长事实与名册，etag 省流", async () => {
    const fresh = await office.leads(["L", "S"], null, signal);
    if (fresh.notModified) throw new Error("应为新数据");
    expect(fresh.leads.map((f) => [f.member.id, f.memberIds])).toEqual([["L", ["B"]]]);
    expect(fresh.leads[0]!.member.cwd).toBe("/work/proj");
    expect((await office.leads(["L", "S"], fresh.etag, signal)).notModified).toBe(true);
  });

  it("teams：有子会话且名册非空的是团队", async () => {
    const { teams } = await office.teams(signal);
    expect(teams.map((t) => [t.leadId, t.members, t.memberIds])).toEqual([["L", 2, ["B"]]]);
  });

  it("models / setModel：LLM 不在线报 unavailable，参数不合法报 bad-request", async () => {
    await expect(office.models(null, null, signal)).rejects.toMatchObject({ code: "dshOffice/unavailable" });
    await expect(office.setModel({ member: "B" } as never, signal)).rejects.toMatchObject({ code: "dshOffice/bad-request" });
  });

  it("已取消的调用直接拒绝", async () => {
    const aborted = AbortSignal.abort();
    await expect(office.teams(aborted)).rejects.toThrow();
  });
});
