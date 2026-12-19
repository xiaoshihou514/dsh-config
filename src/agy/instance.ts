/**
 * 一个受管的反重力（agy）实例：在终端窗格里以自动模式运行 agy，像人一样往里打字，
 * 从 agy 自己的会话库读进展与回复；进程被重启（内存超限、卡死、崩溃、全机内存危急）后
 * 用 `--conversation <会话 id>` 接回原会话，正在做的那一轮补一句「继续」。
 *
 * 不依赖 DSH 运行时：进程、会话库、时钟都由调用方注入（测试用假的）。
 */

import { classifyAgyScreen, pendingInput, sanitizePaste, type AgyScreenState } from "./screen.ts";
import { viewTurn, type AgyStep } from "./conversation.ts";

export interface AgyProc {
  readonly pid: number;
  readonly startedAt: number;
  exited(): boolean;
  write(data: string): Promise<void>;
  /** 当前屏幕（可见的行）。 */
  screen(): string[];
  /** 结束进程（连同子进程）。 */
  stop(): Promise<void>;
}

export interface AgyInstanceDeps {
  launch(argv: readonly string[]): Promise<AgyProc>;
  discoverConversation(pid: number, startedAt: number): Promise<string | undefined>;
  readSteps(conversationId: string, after: number): AgyStep[] | null;
  /** 拉起前向调度申请（内存、并发）；可能要等。 */
  admit(instance: AgyInstance): Promise<void>;
  /** 会话 id 认出来了 / 变了：调用方存档（重启 DSH 后接回）。 */
  persist(conversationId: string): void;
  log(message: string): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export interface AgyInstanceOptions {
  readonly id: string;
  readonly model?: string | undefined;
  readonly conversationId?: string | undefined;
  readonly continueText?: string | undefined;
  readonly readyTimeoutMs?: number | undefined;
  /** 正在干活却这么久没有任何进展（会话库与屏幕都不变）就当卡死。 */
  readonly stallMs?: number | undefined;
  /** 只剩后台任务时最多等多久没动静（之后先交回已有回复）。 */
  readonly waitCapMs?: number | undefined;
}

export interface AgyTurnResult {
  /** 这一轮 agy 的回复（按顺序的每段正文）。 */
  readonly replies: readonly string[];
  /** 这一轮里的报错（如额度用完）。 */
  readonly errors: readonly { text: string; retryAfterSec?: number | undefined }[];
  /** 这一轮期间重启过几次。 */
  readonly restarts: number;
}

export type AgyInstanceState = "stopped" | "starting" | "idle" | "busy";

export class AgyInstance {
  readonly id: string;
  model: string | undefined;
  conversationId: string | undefined;
  state: AgyInstanceState = "stopped";
  proc: AgyProc | undefined;
  lastUsedAt = 0;
  lastRestartAt = 0;
  /** 调度要求：正在干的这一轮被打断后，等压力回落（ok）再接着干。 */
  suspended = false;
  /** 最近一次状态说明（界面与日志用）。 */
  note = "";
  private chain: Promise<unknown> = Promise.resolve();
  private starting: Promise<AgyProc> | undefined;
  private readonly continueText: string;
  private readonly readyTimeoutMs: number;
  private readonly stallMs: number;
  private readonly waitCapMs: number;

  constructor(
    private readonly deps: AgyInstanceDeps,
    options: AgyInstanceOptions,
  ) {
    this.id = options.id;
    this.model = options.model;
    this.conversationId = options.conversationId;
    this.continueText = options.continueText ?? "继续";
    this.readyTimeoutMs = options.readyTimeoutMs ?? 90_000;
    this.stallMs = options.stallMs ?? 20 * 60_000;
    this.waitCapMs = options.waitCapMs ?? 15 * 60_000;
  }

  get running(): boolean {
    return this.proc !== undefined && !this.proc.exited();
  }

  argv(): string[] {
    return [
      "--mode",
      "auto",
      ...(this.model === undefined ? [] : ["--model", this.model]),
      ...(this.conversationId === undefined ? [] : ["--conversation", this.conversationId]),
    ];
  }

  /** 确保进程在跑且界面就绪。 */
  ensureRunning(): Promise<AgyProc> {
    if (this.proc !== undefined && !this.proc.exited()) return Promise.resolve(this.proc);
    this.starting ??= (async () => {
      try {
        this.state = "starting";
        await this.deps.admit(this);
        this.suspended = false;
        this.note = this.conversationId === undefined ? "正在启动 agy" : "正在启动 agy，接回原会话";
        const proc = await this.deps.launch(this.argv());
        this.proc = proc;
        await this.waitReady(proc);
        this.note = "agy 已就绪";
        if (this.state === "starting") this.state = "idle";
        return proc;
      } catch (error) {
        if (this.state === "starting") this.state = "stopped";
        throw error;
      } finally {
        this.starting = undefined;
      }
    })();
    return this.starting;
  }

  private async waitReady(proc: AgyProc): Promise<void> {
    const t0 = this.deps.now();
    let trusts = 0;
    while (this.deps.now() - t0 < this.readyTimeoutMs) {
      if (proc.exited()) throw new Error("agy 启动后马上退出了");
      const state = classifyAgyScreen(proc.screen());
      if (state === "trust" && trusts < 3) {
        trusts++;
        this.deps.log(`${this.id}: 信任当前目录`);
        await proc.write("\r");
        await this.deps.sleep(1500);
        continue;
      }
      if (state === "idle") return;
      await this.deps.sleep(500);
    }
    await proc.stop().catch(() => {});
    throw new Error("agy 界面在规定时间内没有就绪");
  }

  /** 停掉进程（空闲回收）；下次用时接回原会话。 */
  async stop(reason: string): Promise<void> {
    const proc = this.proc;
    if (proc === undefined) return;
    this.deps.log(`${this.id}: 停止（${reason}）`);
    this.note = reason;
    this.proc = undefined;
    this.lastRestartAt = this.deps.now();
    if (this.state !== "busy") this.state = "stopped";
    await proc.stop().catch(() => {});
  }

  /** 正在干活也重启（硬上限、卡死）：发消息的循环会接回原会话并补「继续」。 */
  async restart(reason: string): Promise<void> {
    await this.stop(reason);
  }

  /** 全机内存危急：暂停正在干的这一轮，等压力回落再接着干。 */
  async suspend(reason: string): Promise<void> {
    this.suspended = true;
    await this.stop(reason);
  }

  /** 发一条消息，等这一轮做完，返回回复（同一实例的消息排队依次发）。 */
  send(text: string): Promise<AgyTurnResult> {
    const run = this.chain.then(() => this.sendNow(text));
    this.chain = run.catch(() => {});
    return run;
  }

  private async type(proc: AgyProc, text: string): Promise<void> {
    await proc.write(`\x1b[200~${sanitizePaste(text)}\x1b[201~`);
    await this.deps.sleep(300);
    await proc.write("\r");
  }

  private lastIdx(): number {
    if (this.conversationId === undefined) return -1;
    const steps = this.deps.readSteps(this.conversationId, -1);
    return steps === null ? -1 : steps.reduce((m, s) => Math.max(m, s.idx), -1);
  }

  private async sendNow(text: string): Promise<AgyTurnResult> {
    let proc = await this.ensureRunning();
    this.state = "busy";
    this.lastUsedAt = this.deps.now();
    let restarts = 0;
    let since = this.lastIdx();
    let match: string | undefined = text;
    let userIdx: number | undefined;
    let typedAt = this.deps.now();
    let resent = false;
    let reEntered = false;
    let stable = 0;
    let lastChange = this.deps.now();
    let lastSignature = "";
    try {
      await this.type(proc, text);
      for (;;) {
        await this.deps.sleep(1000);
        // 进程没了（被调度停掉、内存超限重启、崩溃）：接回原会话再接着干
        if (this.proc !== proc || proc.exited()) {
          restarts++;
          if (restarts > 8) throw new Error("agy 这一轮里反复重启，放弃");
          this.deps.log(`${this.id}: 进程已结束，接回原会话${userIdx === undefined ? "并重发消息" : "并补「继续」"}`);
          proc = await this.ensureRunning();
          this.state = "busy";
          this.note = userIdx === undefined ? "agy 已接回，重发消息" : "agy 已接回，补「继续」";
          if (userIdx === undefined) {
            // 消息可能已经进了会话库（只是还没认出来）：先看一眼
            const view = this.conversationId === undefined ? undefined : viewTurn(this.deps.readSteps(this.conversationId, since) ?? [], since, match);
            if (view?.userIdx !== undefined) userIdx = view.userIdx;
            else await this.type(proc, text);
          } else {
            await this.type(proc, this.continueText);
          }
          typedAt = this.deps.now();
          lastChange = this.deps.now();
          stable = 0;
          continue;
        }
        if (this.conversationId === undefined) {
          const found = await this.deps.discoverConversation(proc.pid, proc.startedAt);
          if (found !== undefined) {
            this.conversationId = found;
            this.deps.persist(found);
          }
        }
        const steps = this.conversationId === undefined ? null : this.deps.readSteps(this.conversationId, since);
        const view = viewTurn(steps ?? [], since, userIdx === undefined ? match : undefined);
        const lines = proc.screen();
        const screen: AgyScreenState = classifyAgyScreen(lines);
        const signature = `${view.lastIdx}|${view.busy}|${lines.join("\n").length}|${lines.at(-1) ?? ""}`;
        if (signature !== lastSignature) {
          lastSignature = signature;
          lastChange = this.deps.now();
        }
        if (userIdx === undefined) {
          if (view.userIdx !== undefined) {
            this.note = "agy 已收到消息，正在处理";
            userIdx = view.userIdx;
            since = userIdx - 1;
            match = undefined;
            this.lastUsedAt = this.deps.now();
          } else {
            const waited = this.deps.now() - typedAt;
            if (!reEntered && waited > 8_000 && screen === "idle" && pendingInput(lines, text)) {
              reEntered = true;
              this.deps.log(`${this.id}: 回车没生效，再按一次`);
              await proc.write("\r");
            } else if (!resent && waited > 60_000 && screen === "idle" && !pendingInput(lines, text)) {
              resent = true;
              this.deps.log(`${this.id}: 消息没有进会话，重发一次`);
              await this.type(proc, text);
              typedAt = this.deps.now();
            } else if (waited > 150_000) {
              throw new Error("消息没能送进 agy");
            }
            continue;
          }
        }
        const done = !view.busy && screen === "idle";
        stable = done ? stable + 1 : 0;
        if (stable >= 2) {
          this.lastUsedAt = this.deps.now();
          return { replies: view.replies, errors: view.errors, restarts };
        }
        // 只剩后台任务（如开着的开发服务器）：等它们，但太久没动静就先把已有回复交回去
        if (!view.busy && screen === "waiting") {
          this.note = "agy 在等后台任务";
          if (this.deps.now() - lastChange > this.waitCapMs) {
            this.deps.log(`${this.id}: 后台任务久未结束，先交回已有回复`);
            return { replies: view.replies, errors: view.errors, restarts };
          }
          continue;
        }
        if (this.deps.now() - lastChange > this.stallMs) {
          this.deps.log(`${this.id}: ${Math.round(this.stallMs / 60_000)} 分钟没有任何进展，当卡死处理`);
          lastChange = this.deps.now();
          await this.restart("卡死");
        }
      }
    } finally {
      if (this.state === "busy") this.state = this.running ? "idle" : "stopped";
      if (this.running) this.note = "";
    }
  }
}
