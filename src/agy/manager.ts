/**
 * 反重力（agy）实例的全局调度：定时（默认 5 秒）看全机内存与每个实例的占用，按 memory.ts 的策略
 * 停掉 / 重启 / 暂停；拉起新实例前要过准入（并发上限、内存余量），不够时先停掉最久没用的空闲实例，
 * 再不够就排队等。
 */

import { decide, type Decision, type InstanceView, type MemoryConfig, type SystemMemory } from "./memory.ts";
import type { AgyInstance } from "./instance.ts";

export interface AgyManagerDeps {
  readSystem(): Promise<SystemMemory>;
  memoryOf(pid: number): Promise<number>;
  log(message: string): void;
  now(): number;
}

export interface AgyInstanceStatus {
  readonly id: string;
  readonly state: string;
  readonly model?: string | undefined;
  readonly conversationId?: string | undefined;
  readonly memoryBytes: number;
  readonly suspended: boolean;
  readonly note: string;
}

export class AgyManager {
  readonly instances = new Map<string, AgyInstance>();
  private readonly memory = new Map<string, number>();
  private waiters: (() => void)[] = [];
  last: (Decision & { system: SystemMemory }) | undefined;
  private ticking: Promise<void> | undefined;
  private closed = false;

  /** 插件卸载：排队中的请求不再等（否则那一轮会一直挂着）。 */
  close(): void {
    this.closed = true;
    const wake = this.waiters;
    this.waiters = [];
    for (const w of wake) w();
  }

  constructor(
    private readonly deps: AgyManagerDeps,
    readonly config: MemoryConfig,
  ) {}

  add(instance: AgyInstance): void {
    this.instances.set(instance.id, instance);
  }

  private view(i: AgyInstance): InstanceView {
    return {
      id: i.id,
      running: i.running,
      busy: i.state === "busy",
      memoryBytes: this.memory.get(i.id) ?? 0,
      startedAt: i.proc?.startedAt ?? 0,
      lastRestartAt: i.lastRestartAt,
      lastUsedAt: i.lastUsedAt,
    };
  }

  /** 一次调度：采样、决定、执行。 */
  tick(): Promise<void> {
    this.ticking ??= (async () => {
      try {
        const system = await this.deps.readSystem();
        for (const i of this.instances.values()) {
          this.memory.set(i.id, i.running && i.proc !== undefined ? await this.deps.memoryOf(i.proc.pid) : 0);
        }
        const decision = decide(system, [...this.instances.values()].map((i) => this.view(i)), this.config, this.deps.now());
        if (decision.level !== this.last?.level) this.deps.log(`全机内存：${decision.level}`);
        this.last = { ...decision, system };
        for (const action of decision.actions) {
          const instance = this.instances.get(action.id);
          if (instance === undefined) continue;
          this.deps.log(`${action.id}: ${action.reason}`);
          if (action.kind === "stop-idle") await instance.stop(action.reason);
          else if (action.kind === "restart-busy") await instance.restart(action.reason);
          else await instance.suspend(action.reason);
        }
        const wake = this.waiters;
        this.waiters = [];
        for (const w of wake) w();
      } catch (error) {
        this.deps.log(`调度出错：${String(error)}`);
      } finally {
        this.ticking = undefined;
      }
    })();
    return this.ticking;
  }

  /**
   * 准入：能拉起就放行；并发已满时先停最久没用的空闲实例；内存不够就等（每次调度后再看）。
   * 被暂停的实例（suspended）要等全机压力回到 ok 才放行。
   */
  async admit(instance: AgyInstance): Promise<void> {
    let announced = false;
    for (;;) {
      if (this.closed) throw new Error("DSH 插件正在重新加载，请重发这条消息");
      await this.tick();
      const decision = this.last;
      const runningOthers = [...this.instances.values()].filter((i) => i !== instance && i.running);
      const full = runningOthers.length >= this.config.maxInstances;
      if (full) {
        const lru = runningOthers.filter((i) => i.state === "idle").sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
        if (lru !== undefined) {
          await lru.stop("并发已满，给新的 agy 让位");
          continue;
        }
      }
      const ok = decision !== undefined && decision.canStart && !full && (!instance.suspended || decision.level === "ok");
      if (ok) return;
      const sys = decision?.system;
      const gib = (b: number) => (b / 1024 ** 3).toFixed(1);
      const note = full
        ? `已有 ${runningOthers.length} 个 agy 在忙，排队等空位`
        : `全机内存${decision?.level === "critical" ? "危急" : "紧张"}（可用 ${gib(sys?.availableBytes ?? 0)}G，交换剩余 ${gib(sys?.swapFreeBytes ?? 0)}G），排队等内存`;
      if (note !== instance.note) instance.note = note;
      if (!announced) {
        announced = true;
        this.deps.log(`${instance.id}: ${instance.note}`);
      }
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
      });
      // 下一次调度由定时器触发（或其他实例停掉时）
    }
  }

  status(): AgyInstanceStatus[] {
    return [...this.instances.values()].map((i) => ({
      id: i.id,
      state: i.state,
      model: i.model,
      conversationId: i.conversationId,
      memoryBytes: this.memory.get(i.id) ?? 0,
      suspended: i.suspended,
      note: i.note,
    }));
  }
}
