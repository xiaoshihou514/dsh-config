/**
 * 项目忙闲（浏览器端，从原生会话列表算，零扫描）。
 *
 * 概念模型：可视化的单位只有组长、组员（组长开着团队模式时的具名子代理，或旧版 `team/member` 名册里的）、单智能体（顶层独立会话）。
 * 子代理 = 不在名册里的 subagent 会话（组长、组员、单智能体用工具临时派的），不单独出现——
 * 不占格子、不入座、不去老板办公室；它在跑，就算派它的那个单位在跑（沿子代理链往上找最近的单位）。
 */

import { useMemo } from "react";
import type { SessionListLike, SessionRowLike } from "./shared.ts";

/** 一组单位的人手：几个、几个在跑；团队另记组长是否在跑（组长单位排第一个）。 */
export interface Crew {
  readonly total: number;
  readonly running: number;
  readonly leadOn?: boolean | undefined;
  /** 单位清单（编队逐个画头像）：组长在最前。 */
  readonly units?: readonly CrewUnit[] | undefined;
}

export interface CrewUnit {
  readonly id: string;
  readonly on: boolean;
  readonly lead?: boolean | undefined;
}

export interface SoloProject extends Crew {
  readonly cwd: string;
  /** 入选的单智能体会话（按共享办公室的顺序：在跑的在前）。 */
  readonly ids: readonly string[];
}

export interface ProjectActivity {
  /** 组长 id → 团队（组长 + 名册组员）。 */
  readonly teams: Readonly<Record<string, Crew>>;
  /** 单智能体项目：在跑的在前，其次人多的在前。 */
  readonly soloProjects: readonly SoloProject[];
  /** 共享办公室合计。 */
  readonly shared: Crew;
}

export interface TeamRoster {
  readonly leadId: string;
  readonly memberIds?: readonly string[] | undefined;
}

/**
 * 会话归属的单位：自己是单位就是自己；否则沿子代理链（`origin === "subagent"`）往上，
 * 第一个是单位的祖先；链断了（父会话不在列表里）就停在链顶。
 */
export function unitOf(byId: Readonly<Record<string, SessionRowLike | undefined>>, id: string, units: ReadonlySet<string>): string {
  let current = id;
  for (let depth = 0; depth < 32; depth += 1) {
    if (units.has(current)) return current;
    const row = byId[current];
    const parent = row?.parentSessionId;
    if (row?.origin !== "subagent" || parent === undefined || byId[parent] === undefined) return current;
    current = parent;
  }
  return current;
}

/** 在跑的单位：自己在跑，或它的任意层级子代理在跑。 */
export function busyUnits(state: SessionListLike | undefined, units: ReadonlySet<string>): Set<string> {
  const byId = state?.byId ?? {};
  const busy = new Set<string>();
  for (const [id, row] of Object.entries(byId)) {
    if (row?.running !== true) continue;
    const unit = unitOf(byId, id, units);
    if (units.has(unit)) busy.add(unit);
  }
  return busy;
}

/** 所有单位：各团队的组长与名册组员、单智能体。 */
export function unitSet(teams: readonly TeamRoster[], soloIds: readonly string[]): Set<string> {
  const units = new Set<string>(soloIds);
  for (const team of teams) {
    units.add(team.leadId);
    for (const id of team.memberIds ?? []) units.add(id);
  }
  return units;
}

/** 纯函数：从会话列表算项目忙闲。 */
export function projectActivity(
  state: SessionListLike | undefined,
  teams: readonly TeamRoster[],
  soloIds: readonly string[],
  /** 额外算在跑的单位（宿主按内存会话判定的「子代理在干活」，浏览器会话列表看不全时补上）。 */
  extraBusy: readonly string[] = [],
): ProjectActivity {
  const byId = (state?.byId ?? {}) as Readonly<Record<string, (SessionRowLike & { cwd?: string }) | undefined>>;
  const busy = busyUnits(state, unitSet(teams, soloIds));
  for (const id of extraBusy) busy.add(id);
  const out: Record<string, Crew> = {};
  for (const team of teams) {
    const members = team.memberIds ?? [];
    const leadOn = busy.has(team.leadId);
    const units: CrewUnit[] = [{ id: team.leadId, on: leadOn, lead: true }, ...members.map((id) => ({ id, on: busy.has(id) }))];
    out[team.leadId] = { total: units.length, running: units.filter((u) => u.on).length, leadOn, units };
  }
  const groups = new Map<string, { ids: string[]; running: number }>();
  for (const id of soloIds) {
    const cwd = byId[id]?.cwd ?? "";
    const group = groups.get(cwd) ?? { ids: [], running: 0 };
    group.ids.push(id);
    if (busy.has(id)) group.running += 1;
    groups.set(cwd, group);
  }
  const soloProjects = [...groups]
    .map(([cwd, g]) => ({ cwd, ids: g.ids, total: g.ids.length, running: g.running, units: g.ids.map((id) => ({ id, on: busy.has(id) })) }))
    .sort((a, b) => Number(b.running > 0) - Number(a.running > 0) || b.total - a.total || a.cwd.localeCompare(b.cwd));
  const shared = {
    total: soloProjects.reduce((n, p) => n + p.total, 0),
    running: soloProjects.reduce((n, p) => n + p.running, 0),
    units: soloProjects.flatMap((p) => p.units),
  };
  return { teams: out, soloProjects, shared };
}

type UseSessions = (selector: (state: SessionListLike | undefined) => string) => string;

/** 订阅会话列表：选择器只返回结果 JSON，会话列表其他变化不触发重渲染。 */
export function useProjectActivity(
  useSessions: UseSessions | undefined,
  teams: readonly TeamRoster[],
  soloIds: readonly string[],
  extraBusy: readonly string[] = [],
): ProjectActivity {
  const key =
    useSessions?.((state) => JSON.stringify(projectActivity(state, teams, soloIds, extraBusy))) ??
    JSON.stringify(projectActivity(undefined, teams, soloIds, extraBusy));
  return useMemo(() => JSON.parse(key) as ProjectActivity, [key]);
}

/** 这些单位里哪些因子代理（或自己）在跑而算在跑——并进场景、老板办公室的在跑判定。 */
export function useBusyUnits(useSessions: UseSessions | undefined, units: ReadonlySet<string>): ReadonlySet<string> {
  const key = useSessions?.((state) => [...busyUnits(state, units)].sort().join(",")) ?? "";
  return useMemo(() => new Set(key === "" ? [] : key.split(",")), [key]);
}

/** 团队在项目里的身份：文件夹、组长会话标题、组建时间。 */
export interface TeamIdentity {
  readonly leadId: string;
  readonly cwd?: string | undefined;
  readonly title?: string | undefined;
  readonly formedAt?: number | undefined;
}

/**
 * 同一文件夹里有多个团队时各自的区分名（纯函数）：组长会话标题；没有标题、或与同文件夹
 * 别的团队重名时用组建先后「第 N 队」。文件夹里只有一个团队的不在结果里（只显示项目名）。
 */
export function teamSuffixes(teams: readonly TeamIdentity[]): Map<string, string> {
  const byCwd = new Map<string, TeamIdentity[]>();
  for (const team of teams) {
    const key = team.cwd ?? `#${team.leadId}`;
    byCwd.set(key, [...(byCwd.get(key) ?? []), team]);
  }
  const out = new Map<string, string>();
  for (const group of byCwd.values()) {
    if (group.length < 2) continue;
    const ordered = [...group].sort((a, b) => (a.formedAt ?? 0) - (b.formedAt ?? 0) || a.leadId.localeCompare(b.leadId));
    const count = new Map<string, number>();
    for (const team of ordered) {
      const title = team.title?.trim();
      if (title) count.set(title, (count.get(title) ?? 0) + 1);
    }
    ordered.forEach((team, index) => {
      const title = team.title?.trim();
      out.set(team.leadId, title && count.get(title) === 1 ? title : `第 ${index + 1} 队`);
    });
  }
  return out;
}
