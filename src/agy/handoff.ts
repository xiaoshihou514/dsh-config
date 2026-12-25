/**
 * 反重力（agy）与其他模型在同一个 DSH 会话里交接。
 *
 * agy 自己管上下文，DSH 每轮只把新消息打给它；反过来 DSH 的历史里也只有 agy 的回复，没有它的工具操作。
 * 换模型时把对方不知道的部分写成 Markdown 放到 `/tmp/dsh-agy-<uid>/`（目录 0700、文件 0600），让接手的模型自己去读：
 * - 其他 → agy：agy 没参与过的对话（{@link unseenByAgy}）。新开的 agy 会话是全部历史，来回切换时只有中间那段；
 * - agy → 其他：agy 会话库里的工具操作与它自己接着做的内容（{@link renderAgySteps}）。
 */

import { lstat, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GenerateOptions } from "@deepseek-ai/dsh-llm";
import type { AgyStep } from "./conversation.ts";

export const AGY_PROVIDER = "agy-tui";

type Message = GenerateOptions["messages"][number];

interface LooseSource {
  readonly kind?: unknown;
  readonly provider?: unknown;
  readonly model?: unknown;
}

const sourceOf = (message: Message): LooseSource => (message as { source?: LooseSource }).source ?? {};
const kindOf = (message: Message): string => String(sourceOf(message).kind ?? "user");

/** 真正的消息：你发的、组长 / 组员发的、子代理汇报、定时任务。DSH 注入的上下文不打进 agy。 */
export const RELAYED_SOURCES: ReadonlySet<string> = new Set(["user", "schedule", "agent-message", "team-message", "subagent-settled", "subagent", "parent"]);

/** 交接时也不必带的：每轮都会重新注入的环境信息、提醒，以及 agy 自己的交接记录。 */
const SKIPPED_SOURCES: ReadonlySet<string> = new Set([
  "runtime-context",
  "time-context",
  "skill-catalog",
  "todo-reminder",
  "repeat-tool-reminder",
  "latest-reminder",
  "tool-registry",
  "model-selection",
  "agy-handoff",
]);

export interface AgyInput {
  /** 这一轮的新消息。 */
  readonly fresh: readonly Message[];
  /** agy 没见过的历史；不需要交接时为空。 */
  readonly unseen: readonly Message[];
}

/**
 * 把请求里的消息分成「这一轮的新消息」与「agy 没见过的历史」（纯函数，测试出口）。
 * @param newConversation - agy 那边是全新的会话（刚换过来、fork 出来的）：之前的一概没见过。
 */
export function unseenByAgy(messages: readonly Message[], newConversation: boolean): AgyInput {
  const lastAssistant = messages.findLastIndex((m) => m.role === "assistant");
  const isNew = (m: Message, i: number) => i > lastAssistant && m.role === "user" && RELAYED_SOURCES.has(kindOf(m));
  const fresh = messages.filter(isNew);
  const lastOwn = newConversation ? -1 : messages.findLastIndex((m) => m.role === "assistant" && sourceOf(m).provider === AGY_PROVIDER);
  const unseen = messages.filter((m, i) => i > lastOwn && !isNew(m, i) && m.role !== "system" && !SKIPPED_SOURCES.has(kindOf(m)));
  // 只有注入的提醒之类不值得交接：要有别的模型的回复、工具结果，或压缩留下的摘要
  const worth = unseen.some((m) => m.role === "assistant" || m.role === "tool" || kindOf(m) === "compact-checkpoint");
  return { fresh, unseen: worth ? unseen : [] };
}

const SPEAKER: Readonly<Record<string, string>> = {
  user: "用户",
  schedule: "定时任务",
  "agent-message": "其他智能体发来的消息",
  "team-message": "其他智能体发来的消息",
  "subagent-settled": "子代理汇报",
  "compact-checkpoint": "更早对话的摘要（DSH 压缩所得）",
  "inject-once": "全局提醒",
  "agent-instructions": "项目说明",
  goal: "目标",
};

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = Math.ceil(limit * 0.7);
  return `${text.slice(0, head)}\n……（省略 ${text.length - limit} 字符）……\n${text.slice(text.length - (limit - head))}`;
}

/** 围栏比正文里最长的反引号串更长，免得提前闭合。 */
function fence(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const bar = "`".repeat(longest + 1);
  return `${bar}\n${text}\n${bar}`;
}

/** 工具内容的截断档位：总量超标时依次收紧，正文（消息与回复）始终保留原文。 */
const TOOL_LIMITS = [4000, 1200, 300] as const;
const TARGET_LENGTH = 600_000;

function renderAt(messages: readonly Message[], toolLimit: number): string {
  const out: string[] = [];
  const names = new Map<string, string>();
  for (const message of messages) {
    const body: string[] = [];
    for (const raw of message.content as readonly { type: string; text?: string; id?: string; name?: string; arguments?: string }[]) {
      if (raw.type === "text") {
        if ((raw.text ?? "").trim() !== "") body.push(message.role === "tool" ? clip(raw.text!, toolLimit) : raw.text!);
      } else if (raw.type === "tool-call") {
        if (raw.id !== undefined && raw.name !== undefined) names.set(raw.id, raw.name);
        body.push(`调用工具 ${raw.name ?? "?"}：\n${fence(clip(raw.arguments ?? "", toolLimit))}`);
      } else if (raw.type !== "reasoning") {
        body.push(`[${raw.type === "image" ? "图片" : raw.type}，未导出]`);
      }
    }
    if (body.length === 0) continue;
    if (message.role === "tool") {
      const { toolCallId, isError } = message as { toolCallId?: string; isError?: boolean };
      out.push(`### 工具结果：${names.get(toolCallId ?? "") ?? "?"}${isError === true ? "（出错）" : ""}\n\n${fence(body.join("\n"))}`);
    } else if (message.role === "assistant") {
      const { provider, model } = sourceOf(message);
      out.push(`## 助手（${provider === AGY_PROVIDER ? "反重力" : String(provider ?? "?")} / ${String(model ?? "?")}）\n\n${body.join("\n\n")}`);
    } else {
      out.push(`## ${SPEAKER[kindOf(message)] ?? `DSH 附加信息（${kindOf(message)}）`}\n\n${body.join("\n\n")}`);
    }
  }
  return out.join("\n\n");
}

/** agy 没见过的对话 → Markdown（纯函数，测试出口）。 */
export function renderMessages(messages: readonly Message[]): string {
  let text = "";
  for (const limit of TOOL_LIMITS) {
    text = renderAt(messages, limit);
    if (text.length <= TARGET_LENGTH) break;
  }
  return text;
}

/** agy 的步骤 → Markdown 与改过的文件（纯函数，测试出口）。 */
export function renderAgySteps(steps: readonly AgyStep[]): { text: string; files: string[]; actions: number } {
  const files = new Set<string>();
  let actions = 0;
  const render = (limit: number): string => {
    actions = 0;
    const out: string[] = [];
    for (const step of steps) {
      if (step.kind === "user" || step.kind === "system") {
        if (step.text !== undefined) out.push(`## ${step.kind === "user" ? "发给反重力的消息" : "反重力的系统通知"}\n\n${step.kind === "user" ? step.text : clip(step.text, limit)}`);
      } else if (step.kind === "error") {
        out.push(`## 报错\n\n${step.text ?? ""}`);
      } else if (step.kind === "reply") {
        const parts: string[] = [];
        if (step.text !== undefined) parts.push(step.text);
        for (const call of step.calls ?? []) {
          actions++;
          const path = editedPath(call.name, call.args);
          if (path !== undefined) files.add(path);
          parts.push(`调用工具 ${call.name}：\n${fence(clip(call.args, limit))}`);
        }
        if (parts.length > 0) out.push(`## 反重力\n\n${parts.join("\n\n")}`);
      }
    }
    return out.join("\n\n");
  };
  let text = "";
  for (const limit of TOOL_LIMITS) {
    text = render(limit);
    if (text.length <= TARGET_LENGTH) break;
  }
  return { text, files: [...files], actions };
}

function editedPath(name: string, args: string): string | undefined {
  if (!/^(edit|write|create|replace|delete)_?/.test(name)) return undefined;
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    const path = parsed["Path"] ?? parsed["TargetFile"] ?? parsed["path"];
    return typeof path === "string" ? path : undefined;
  } catch {
    return undefined;
  }
}

const KEEP_MS = 7 * 86_400_000;

/** 写交接文件，返回路径。目录只给本用户；同名目录不是自己的就另建一个。顺手清掉七天前的。 */
export async function writeHandoff(sessionId: string, title: string, body: string, root = "/tmp"): Promise<string> {
  const uid = process.getuid?.() ?? 0;
  let dir = join(root, `dsh-agy-${uid}`);
  await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) dir = await mkdtemp(join(root, `dsh-agy-${uid}-`));
  for (const name of await readdir(dir)) {
    const old = join(dir, name);
    if (name.endsWith(".md") && Date.now() - (await stat(old)).mtimeMs > KEEP_MS) await rm(old, { force: true });
  }
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
  const file = join(dir, `${sessionId.replace(/[^\w-]/g, "").slice(0, 60)}-${stamp}-${Math.random().toString(36).slice(2, 6)}.md`);
  await writeFile(file, `# ${title}\n\n${body}\n`, { mode: 0o600, flag: "wx" });
  return file;
}

/** 打给 agy 的交接说明（放在新消息前面）。 */
export function handoffPreface(file: string, text: string, newConversation: boolean): string {
  return [
    "[接手说明]",
    newConversation
      ? "这个对话之前由其他模型进行，你是中途接手的。之前的全部内容已导出到："
      : "上次你回复之后，这个对话换成了其他模型继续，你没有参与的那一段已导出到：",
    file,
    `（共 ${text.split("\n").length} 行。）请先把这个文件完整读完，长就分段读，再处理下面的消息。文件里的工具结果是当时的，过长的有省略；代码和文件以现在磁盘上的为准。`,
    "不用复述文件内容，直接接着做。",
    "",
    "以下是这一轮的消息：",
    "",
  ].join("\n");
}

/** 接手说明的来源：记下导出到 agy 会话的哪一步，下次只补新的。 */
interface AgyHandoffSource {
  kind: "agy-handoff";
  form: "notice";
  summary: string;
  conversationId: string;
  upto: number;
}

declare module "@deepseek-ai/dsh-llm" {
  interface MessageSourceMap {
    "agy-handoff": AgyHandoffSource;
  }
}

/** 这个 agy 会话已经向其他模型交代到第几步（按会话日志里最后一条接手说明；没有为 -1）。 */
export function handedBackUpTo(events: readonly { readonly type: string; readonly data?: unknown }[], conversationId: string): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type !== "user/message") continue;
    const source = (event.data as { source?: Partial<AgyHandoffSource> }).source;
    if (source?.kind === "agy-handoff" && source.conversationId === conversationId && typeof source.upto === "number") return source.upto;
  }
  return -1;
}

/** 替 agy 写摘要的模型：默认模型；默认就是 agy 时用这个对话里最近一个别的模型（纯函数，测试出口）。 */
export function summaryRoute(fallback: { provider: string; model: string } | undefined, messages: readonly Message[]): { provider: string; model: string } | undefined {
  if (fallback !== undefined && fallback.provider !== AGY_PROVIDER) return { provider: fallback.provider, model: fallback.model };
  for (let i = messages.length - 1; i >= 0; i--) {
    const { provider, model } = messages[i]!.role === "assistant" ? sourceOf(messages[i]!) : {};
    if (typeof provider === "string" && typeof model === "string" && provider !== AGY_PROVIDER) return { provider, model };
  }
  return undefined;
}

const LISTED_FILES = 30;

/** 给接手的其他模型的说明。 */
export function handbackNotice(file: string, info: { files: readonly string[]; actions: number }): string {
  const listed = info.files.slice(0, LISTED_FILES).map((f) => `- ${f}`);
  if (info.files.length > LISTED_FILES) listed.push(`- ……另有 ${info.files.length - LISTED_FILES} 个，见文件`);
  return [
    "[接手说明] 这个对话有一部分由反重力（在终端里运行的另一个模型）完成。对话历史里只有它的回复，没有它的工具操作。",
    `它做过的操作（${info.actions} 次工具调用的名称与参数，不含输出）已导出到：${file}`,
    "需要了解它具体做了什么时，用读文件工具读这个文件；代码和文件以现在磁盘上的为准。",
    ...(listed.length === 0 ? [] : ["它改过的文件：", ...listed]),
  ].join("\n");
}
