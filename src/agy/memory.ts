/**
 * 反重力（agy）的内存调度：单进程软 / 硬上限 + 全机内存、交换余量与内存压力（PSI）。
 *
 * agy 有内存泄漏，长跑会涨到 1G 以上；你开了多少个也不知道，所以除了每个进程自己的上限，
 * 还要看全机：可用内存（MemAvailable）、交换剩余、内存压力（/proc/pressure/memory）。
 *
 * 压力等级：
 * - ok：一切正常；
 * - tight：可用内存或交换不宽裕、或有内存压力：不再拉起新的 agy（排队），空闲的按占用从大到小逐个停掉
 *   （停掉不等于丢失：下次要用时接回原会话）；
 * - critical：快要卡死：连正在干活的也停掉占用最大的那个，等压力回落再接回原会话并补一句「继续」。
 *
 * 单进程：
 * - 软上限（默认 1.8G）：只在空闲时、且启动超过宽限期（默认 10 分钟）后才重启，不打断工作；
 * - 硬上限（默认 3G）：正在干活也重启并补「继续」，但启动一分钟内不动（刚启动的读取峰值）；
 * - 同一实例两次重启至少隔冷却时间（默认 3 分钟）。
 */

import { readFile } from "node:fs/promises";

export interface MemoryConfig {
  softLimitBytes: number;
  hardLimitBytes: number;
  startGraceMs: number;
  hardGraceMs: number;
  restartCooldownMs: number;
  /** 可用内存低于它算紧张。 */
  tightAvailableBytes: number;
  /** 可用内存低于它（且交换也紧或压力大）算危急。 */
  criticalAvailableBytes: number;
  /** 交换剩余低于它算紧张（没有交换时不看）。 */
  tightSwapFreeBytes: number;
  /** 内存压力 some avg10（百分比）达到它算紧张。 */
  tightPressure: number;
  /** 内存压力 full avg10 达到它算危急。 */
  criticalPressure: number;
  /** 紧张时只停占用超过它的空闲实例（太小的停了也没用）。 */
  idleStopFloorBytes: number;
  /** 拉起一个新 agy 预计要的内存（启动约 350M）。 */
  startCostBytes: number;
  maxInstances: number;
  /** 空闲多久就停掉（下次用时接回原会话）；0 为不停。 */
  idleStopMs: number;
}

const G = 1024 ** 3;
const M = 1024 ** 2;

export const DEFAULT_MEMORY_CONFIG: MemoryConfig = {
  softLimitBytes: 1.8 * G,
  hardLimitBytes: 3 * G,
  startGraceMs: 10 * 60_000,
  hardGraceMs: 60_000,
  restartCooldownMs: 3 * 60_000,
  tightAvailableBytes: 1.5 * G,
  criticalAvailableBytes: 600 * M,
  tightSwapFreeBytes: 1 * G,
  tightPressure: 10,
  criticalPressure: 20,
  idleStopFloorBytes: 500 * M,
  startCostBytes: 500 * M,
  maxInstances: 10,
  idleStopMs: 30 * 60_000,
};

export interface SystemMemory {
  availableBytes: number;
  swapTotalBytes: number;
  swapFreeBytes: number;
  /** /proc/pressure/memory some avg10（%）；读不到为 0。 */
  pressureSome: number;
  /** full avg10（%）。 */
  pressureFull: number;
}

export type PressureLevel = "ok" | "tight" | "critical";

export function pressureLevel(sys: SystemMemory, cfg: MemoryConfig): PressureLevel {
  const swapLow = sys.swapTotalBytes > 0 ? sys.swapFreeBytes < cfg.tightSwapFreeBytes : true;

  if (sys.availableBytes < cfg.criticalAvailableBytes && (swapLow || sys.pressureFull >= cfg.criticalPressure)) return "critical";
  if (sys.pressureFull >= cfg.criticalPressure * 2) return "critical";
  // 交换快满只在内存也不宽裕时才算紧张（很多机器交换常年用满，但可用内存还很充足）
  if (
    sys.availableBytes < cfg.tightAvailableBytes ||
    (swapLow && sys.availableBytes < cfg.tightAvailableBytes * 1.2) ||
    sys.pressureSome >= cfg.tightPressure
  )
    return "tight";
  return "ok";
}

export interface InstanceView {
  readonly id: string;
  /** 进程在跑（停着的不参与回收）。 */
  readonly running: boolean;
  readonly busy: boolean;
  readonly memoryBytes: number;
  readonly startedAt: number;
  readonly lastRestartAt: number;
  /** 最近一次被用（发消息或回复）的时刻。 */
  readonly lastUsedAt: number;
}

export type MemoryAction =
  | { readonly kind: "stop-idle"; readonly id: string; readonly reason: string }
  | { readonly kind: "restart-busy"; readonly id: string; readonly reason: string }
  | { readonly kind: "suspend-busy"; readonly id: string; readonly reason: string };

export interface Decision {
  readonly level: PressureLevel;
  readonly actions: readonly MemoryAction[];
  /** 现在能不能再拉起一个 agy。 */
  readonly canStart: boolean;
}

const fmt = (b: number) => `${(b / G).toFixed(2)}G`;

/** 一次调度决定（纯函数，测试出口）：每次最多处理一个全局压力动作，免得一下停太多。 */
export function decide(sys: SystemMemory, instances: readonly InstanceView[], cfg: MemoryConfig, now: number): Decision {
  const level = pressureLevel(sys, cfg);
  const actions: MemoryAction[] = [];
  const touched = new Set<string>();
  const running = instances.filter((i) => i.running);
  const cooled = (i: InstanceView) => now - i.lastRestartAt >= cfg.restartCooldownMs;

  // 单进程上限
  for (const i of running) {
    const uptime = now - i.startedAt;
    if (i.memoryBytes >= cfg.hardLimitBytes && uptime >= cfg.hardGraceMs && cooled(i)) {
      actions.push(
        i.busy
          ? { kind: "restart-busy", id: i.id, reason: `占用 ${fmt(i.memoryBytes)} 超过硬上限` }
          : { kind: "stop-idle", id: i.id, reason: `占用 ${fmt(i.memoryBytes)} 超过硬上限` },
      );
      touched.add(i.id);
    } else if (!i.busy && i.memoryBytes >= cfg.softLimitBytes && uptime >= cfg.startGraceMs && cooled(i)) {
      actions.push({ kind: "stop-idle", id: i.id, reason: `空闲且占用 ${fmt(i.memoryBytes)} 超过软上限` });
      touched.add(i.id);
    } else if (!i.busy && cfg.idleStopMs > 0 && now - Math.max(i.lastUsedAt, i.startedAt) >= cfg.idleStopMs) {
      actions.push({ kind: "stop-idle", id: i.id, reason: `空闲超过 ${Math.round(cfg.idleStopMs / 60_000)} 分钟` });
      touched.add(i.id);
    }
  }

  // 全机压力：先停空闲的（占用大的先），危急时再停正在干活的
  if (level !== "ok") {
    const idle = running
      .filter((i) => !i.busy && !touched.has(i.id) && i.memoryBytes >= cfg.idleStopFloorBytes)
      .sort((a, b) => b.memoryBytes - a.memoryBytes);
    if (idle[0] !== undefined) {
      actions.push({ kind: "stop-idle", id: idle[0].id, reason: `全机内存${level === "critical" ? "危急" : "紧张"}，停掉空闲的 agy（${fmt(idle[0].memoryBytes)}）` });
      touched.add(idle[0].id);
    } else if (level === "critical") {
      const busy = running.filter((i) => i.busy && !touched.has(i.id)).sort((a, b) => b.memoryBytes - a.memoryBytes);
      if (busy[0] !== undefined) {
        actions.push({ kind: "suspend-busy", id: busy[0].id, reason: `全机内存危急，暂停占用最大的 agy（${fmt(busy[0].memoryBytes)}），压力回落后接着干` });
      }
    }
  }

  const room = running.length - actions.filter((a) => a.kind !== "restart-busy").length < cfg.maxInstances;
  const canStart = room && level === "ok" && sys.availableBytes - cfg.startCostBytes >= cfg.tightAvailableBytes;
  return { level, actions, canStart };
}

/* ---------------------------------------------------------------- 读系统 */

export function parseMeminfo(text: string): Pick<SystemMemory, "availableBytes" | "swapTotalBytes" | "swapFreeBytes"> {
  const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? 0) * 1024;
  return { availableBytes: kb("MemAvailable"), swapTotalBytes: kb("SwapTotal"), swapFreeBytes: kb("SwapFree") };
}

export function parsePressure(text: string): Pick<SystemMemory, "pressureSome" | "pressureFull"> {
  const avg = (kind: string) => Number(new RegExp(`^${kind} avg10=([\\d.]+)`, "m").exec(text)?.[1] ?? 0);
  return { pressureSome: avg("some"), pressureFull: avg("full") };
}

export async function readSystemMemory(): Promise<SystemMemory> {
  const [meminfo, pressure] = await Promise.all([
    readFile("/proc/meminfo", "utf8").catch(() => ""),
    readFile("/proc/pressure/memory", "utf8").catch(() => ""),
  ]);
  return { ...parseMeminfo(meminfo), ...parsePressure(pressure) };
}

/**
 * 一个进程所在 cgroup 的匿名内存（不含页缓存）；窗格进程跑在各自的 systemd scope 里，
 * 所以就是这个 agy 的占用。读不到 cgroup 时退回进程自身的 RssAnon。
 */
export async function processMemory(pid: number): Promise<number> {
  try {
    const cg = (await readFile(`/proc/${pid}/cgroup`, "utf8")).split("\n").find((l) => l.startsWith("0::"))?.slice(3);
    // 只认窗格自己的 scope（dsh-terminal-*）；没跑在独立 scope 里时 cgroup 是整个 DSH 的，不能用
    if (cg !== undefined && /dsh-terminal-/.test(cg)) {
      const stat = await readFile(`/sys/fs/cgroup${cg}/memory.stat`, "utf8");
      const anon = /^anon (\d+)/m.exec(stat);
      if (anon !== null) return Number(anon[1]);
    }
  } catch {
    // 退回 RssAnon
  }
  try {
    const status = await readFile(`/proc/${pid}/status`, "utf8");
    return Number(/^RssAnon:\s+(\d+)/m.exec(status)?.[1] ?? 0) * 1024;
  } catch {
    return 0;
  }
}
