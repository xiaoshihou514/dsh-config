/**
 * 「agy-tui」模型供应商：选了它的 DSH 会话，每一轮交给一个受管的反重力终端去做——
 * 把这一轮新收到的消息像人一样打进 agy，等它做完，把回复交回 DSH。工具、上下文都由 agy 自己管，
 * DSH 这边只看到一问一答。agy 的用量由「用量」面板从它自己的会话库导入，这里不再报用量，免得记两次。
 *
 * 模型 id 取 `agy models` 的列表；带档位后缀（-low / -medium / -high / -xhigh / -max）的合并成一个模型，
 * 档位做成推理强度。
 */

import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { LlmAdapter, LlmError } from "@deepseek-ai/dsh-llm";
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from "@deepseek-ai/dsh-llm";
import type { AgyTurnResult } from "./instance.ts";
import { AGY_PROVIDER, handoffPreface, renderMessages, unseenByAgy, writeHandoff } from "./handoff.ts";

export { AGY_PROVIDER };
const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max"] as const;

export interface AgyModelFamily {
  readonly id: string;
  readonly name: string;
  /** 可选档位（按 agy 给的顺序）；没有档位的为空。 */
  readonly efforts: readonly string[];
}

/** 把 `agy models` 的输出（id \t 名称）归并成模型族（纯函数，测试出口）。 */
export function parseAgyModels(text: string): AgyModelFamily[] {
  const families = new Map<string, { name: string; efforts: string[] }>();
  for (const line of text.split("\n")) {
    const [id, name] = line.split("\t").map((s) => s.trim());
    if (id === undefined || id === "" || name === undefined || /\s/.test(id)) continue;
    const m = /^(.*)-(none|low|medium|high|xhigh|max)$/.exec(id);
    const base = m === null ? id : m[1]!;
    const family = families.get(base) ?? { name: m === null ? (name ?? base) : (name ?? base).replace(/\s*\((none|low|medium|high|xhigh|max)\)\s*$/i, ""), efforts: [] };
    if (m !== null) family.efforts.push(m[2]!);
    families.set(base, family);
  }
  const order = (e: string) => EFFORTS.indexOf(e as never);
  return [...families].map(([id, f]) => ({ id, name: f.name, efforts: [...f.efforts].sort((a, b) => order(a) - order(b)) }));
}

/** 模型族 + 推理强度 → agy 的模型 id（纯函数，测试出口）。 */
export function agyModelId(families: readonly AgyModelFamily[], model: string, effort: string | undefined): string {
  const family = families.find((f) => f.id === model);
  if (family === undefined || family.efforts.length === 0) return model;
  const pick = effort !== undefined && family.efforts.includes(effort) ? effort : family.efforts.includes("high") ? "high" : family.efforts.at(-1)!;
  return `${model}-${pick}`;
}

const FALLBACK_MODELS = `gemini-4-neon-low\tGemini Neon (Low)
gemini-4-neon-medium\tGemini Neon (Medium)
gemini-4-neon-high\tGemini Neon (High)
gemini-4-neon-xhigh\tGemini Neon (XHigh)
gemini-4-hydrogen-low\tGemini Hydrogen (Low)
gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)
gemini-4-hydrogen-high\tGemini Hydrogen (High)
claude-opus-5-5-low\tClaude Opus 5.5 (Low)
claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)
claude-opus-5-5-high\tClaude Opus 5.5 (High)`;

const cachePath = () => join(process.env["DSH_HOME"]?.trim() || join(homedir(), ".dsh"), "dsh-config", "agy-models.txt");

/** 读模型列表：一天内用缓存，否则问一次 agy（失败退回缓存 / 内置列表）。 */
export async function loadAgyModels(): Promise<AgyModelFamily[]> {
  const path = cachePath();
  let cached: string | undefined;
  try {
    const text = await readFile(path, "utf8");
    const [stamp, ...rest] = text.split("\n");
    cached = rest.join("\n");
    if (Date.now() - Number(stamp) < 86_400_000 && parseAgyModels(cached).length > 0) return parseAgyModels(cached);
  } catch {
    // 没有缓存
  }
  const fresh = await new Promise<string | undefined>((resolve) => {
    execFile("agy", ["models"], { timeout: 30_000, env: { ...process.env, AGY_WRAP_DISABLE: "1" } }, (error, stdout) => resolve(error ? undefined : stdout));
  });
  if (fresh !== undefined && parseAgyModels(fresh).length > 0) {
    await mkdir(dirname(path), { recursive: true }).catch(() => {});
    await writeFile(path, `${Date.now()}\n${fresh}`).catch(() => {});
    return parseAgyModels(fresh);
  }
  return parseAgyModels(cached ?? FALLBACK_MODELS);
}

type Message = GenerateOptions["messages"][number];

function textOf(message: Message): string {
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
}

/**
 * 这一轮要打给 agy 的内容：最后一条助手消息之后真正的消息（你发的、组长 / 组员发的、子代理汇报、定时任务）。
 * DSH 自己注入的上下文（技能清单、时间提示、工作目录……）不打进 agy：agy 有自己的一套（纯函数，测试出口）。
 */
export function newUserText(messages: readonly Message[]): string {
  return unseenByAgy(messages, false)
    .fresh.map(textOf)
    .filter((t) => t.trim() !== "")
    .join("\n\n");
}

function hms(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${h}h${m}m`;
}

/** 换模型换到一半：上一个模型的工具刚跑完、没有新消息。 */
const RESUME_TEXT = "上一个模型做到一半换成了你：请接着把这一轮做完。";

export interface AgyTurnRunner {
  /**
   * 跑一轮。
   * @param preface - 按 agy 那边是不是全新的会话，给出放在消息前面的接手说明（不需要时为空串）。
   */
  run(
    sessionId: string,
    model: string,
    text: string,
    signal: AbortSignal | undefined,
    preface: (newConversation: boolean) => Promise<string>,
  ): Promise<AgyTurnResult>;
  /** 把压缩（写历史摘要）转给普通模型：agy 的上下文不在 DSH 这边，写不了。 */
  summarize(options: GenerateOptions): AsyncIterable<StreamChunk>;
  /** 这个会话的 agy 现在在做什么（排队、启动、接回……），显示成思考过程。 */
  status(sessionId: string): string | undefined;
}

export class AgyTuiAdapter extends LlmAdapter {
  families: AgyModelFamily[] = parseAgyModels(FALLBACK_MODELS);

  constructor(private readonly runner: AgyTurnRunner) {
    super();
    void loadAgyModels().then((f) => {
      this.families = f;
    });
  }

  override providerInfo(provider: string) {
    return { id: provider, name: "反重力（终端）" };
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return this.families.map((f) => ({ provider, id: f.id, name: `${f.name}（agy）` }));
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const family = this.families.find((f) => f.id === model);
    const efforts = family?.efforts ?? [];
    return {
      provider,
      id: model,
      name: family?.name ?? model,
      context: { contextWindow: 1_000_000 },
      defaultMaxTokens: 64_000,
      inputModalities: ["text"],
      ...(efforts.length === 0
        ? {}
        : {
            reasoning: {
              efforts: efforts.map((e) => ({ id: e as never, name: e })),
              defaultEffort: (efforts.includes("high") ? "high" : efforts.at(-1)) as never,
            },
          }),
    };
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // 辅助请求不交给 agy：压缩转给普通模型（换到窗口小的模型时 DSH 要先压缩，拿到空摘要会切换失败），标题取消息开头
    if (options.purpose === "compaction") {
      yield* this.runner.summarize(options);
      return;
    }
    if (options.purpose !== undefined) {
      yield { type: "finish", reason: { kind: "stop" } };
      return;
    }
    if (options.sessionId === undefined) throw new LlmError("agy-tui 需要在会话里使用", "INVALID_REQUEST");
    const sessionId = String(options.sessionId);
    const unfinished = options.messages.at(-1)?.role === "tool";
    const text = newUserText(options.messages) || (unfinished ? RESUME_TEXT : "");
    if (text === "") {
      yield { type: "finish", reason: { kind: "stop" } };
      return;
    }
    const model = agyModelId(this.families, options.model, options.reasoningEffort as string | undefined);
    // 等待期间把进展（排队等内存、启动、接回……）当思考过程显示，免得看起来像卡住
    const preface = async (newConversation: boolean): Promise<string> => {
      const { unseen } = unseenByAgy(options.messages, newConversation);
      if (unseen.length === 0) return "";
      const body = renderMessages(unseen);
      return handoffPreface(await writeHandoff(sessionId, "对话交接：反重力没有参与的部分", body), body, newConversation);
    };
    let settled: { ok: true; value: AgyTurnResult } | { ok: false; error: unknown } | undefined;
    const pending = this.runner.run(sessionId, model, text, options.signal, preface).then(
      (value) => (settled = { ok: true, value }),
      (error: unknown) => (settled = { ok: false, error }),
    );
    let shown = "";
    while (settled === undefined) {
      await Promise.race([pending, new Promise((resolve) => setTimeout(resolve, 1000))]);
      const note = this.runner.status(sessionId) ?? "";
      if (note !== "" && note !== shown) {
        yield { type: "reasoning-delta", index: 0, text: `${shown === "" ? "" : "\n"}${note}` };
        shown = note;
      }
    }
    if (!settled.ok) throw settled.error;
    const result = settled.value;
    const reply = result.replies.join("\n\n").trim();
    if (reply === "" && result.errors.length > 0) {
      const last = result.errors.at(-1)!;
      const quota = /quota|RESOURCE_EXHAUSTED|429/i.test(last.text);
      const resets = /resets? in/i.test(last.text) || last.retryAfterSec === undefined ? "" : ` Resets in ${hms(last.retryAfterSec)}.`;
      throw new LlmError(`agy：${last.text}${resets}`, quota ? "QUOTA" : "SERVER");
    }
    if (reply !== "") yield { type: "text-delta", index: shown === "" ? 0 : 1, text: reply };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}
