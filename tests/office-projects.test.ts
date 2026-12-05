import { describe, expect, it } from "vitest";
import { busyUnits, projectActivity, teamSuffixes, unitOf } from "../src/client/office/projects.ts";

const sub = (parent: string, extra: object = {}) => ({ parentSessionId: parent, origin: "subagent", ...extra });

describe("项目忙闲：单位只有组长、组员、单智能体，子代理只让派它的单位亮", () => {
  const state = {
    byId: {
      L1: {},
      m1: sub("L1"), // 组员（在名册里）
      m2: sub("L1"),
      m1x: sub("m1", { running: true }), // 组员派的子代理在跑 → 组员 m1 在跑
      lx: sub("L1"), // 组长派的子代理（不在名册），空闲
      lxx: sub("lx", { running: true }), // 子代理的子代理在跑 → 组长在跑
      a: { cwd: "/p/notes" },
      ax: sub("a", { running: true }), // 单智能体派的子代理在跑 → a 在跑
      b: { cwd: "/p/notes", running: true },
      c: { cwd: "/p/paper" },
    },
  };
  const teams = [{ leadId: "L1", memberIds: ["m1", "m2"] }];
  it("沿子代理链找最近的单位", () => {
    const units = new Set(["L1", "m1", "m2", "a"]);
    expect(unitOf(state.byId, "m1x", units)).toBe("m1");
    expect(unitOf(state.byId, "lxx", units)).toBe("L1");
    expect(unitOf(state.byId, "ax", units)).toBe("a");
    expect([...busyUnits(state, units)].sort()).toEqual(["L1", "a", "m1"]);
  });
  it("团队人手 = 组长 + 名册组员，子代理不占位", () => {
    expect(projectActivity(state, teams, []).teams.L1).toEqual({
      total: 3,
      running: 2,
      leadOn: true,
      units: [
        { id: "L1", on: true, lead: true },
        { id: "m1", on: true },
        { id: "m2", on: false },
      ],
    });
  });
  it("单智能体项目按文件夹分组，子代理不占位；共享办公室合计", () => {
    const act = projectActivity(state, teams, ["a", "b", "c"]);
    expect(act.soloProjects.map(({ units: _u, ...rest }) => rest)).toEqual([
      { cwd: "/p/notes", ids: ["a", "b"], total: 2, running: 2 },
      { cwd: "/p/paper", ids: ["c"], total: 1, running: 0 },
    ]);
    expect(act.soloProjects[1]?.units).toEqual([{ id: "c", on: false }]);
    expect(act.shared.total).toBe(3);
    expect(act.shared.running).toBe(2);
    expect(act.shared.units?.map((u) => u.id)).toEqual(["a", "b", "c"]);
  });
  it("宿主判定的「子代理在干活」（浏览器列表里看不到子代理时）也让父单位亮", () => {
    const quiet = { byId: { a: { cwd: "/p/sheji" } } };
    expect(projectActivity(quiet, [], ["a"]).soloProjects[0]?.running).toBe(0);
    expect(projectActivity(quiet, [], ["a"], ["a"]).soloProjects[0]?.running).toBe(1);
  });
});

describe("同一文件夹多个团队的区分名", () => {
  it("文件夹里只有一个团队时不带区分名", () => {
    expect(teamSuffixes([{ leadId: "A", cwd: "/p/a", title: "前端" }, { leadId: "B", cwd: "/p/b" }]).size).toBe(0);
  });
  it("多个团队用组长会话标题；没标题或同名的按组建先后编「第 N 队」", () => {
    const names = teamSuffixes([
      { leadId: "C", cwd: "/p/a", title: "重复", formedAt: 3 },
      { leadId: "A", cwd: "/p/a", title: "前端重构", formedAt: 1 },
      { leadId: "B", cwd: "/p/a", formedAt: 2 },
      { leadId: "D", cwd: "/p/a", title: "重复", formedAt: 4 },
      { leadId: "E", cwd: "/p/b", title: "独苗" },
    ]);
    expect(Object.fromEntries(names)).toEqual({ A: "前端重构", B: "第 2 队", C: "第 3 队", D: "第 4 队" });
  });
  it("没有文件夹的团队各算各的", () => {
    expect(teamSuffixes([{ leadId: "A" }, { leadId: "B" }]).size).toBe(0);
  });
});
