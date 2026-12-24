/**
 * 会话事件 → 办公室快照的纯推导（无 I/O，可单测）。
 *
 * 两步：{@link digestSession} 把一个会话的自有事件压成摘要（活动流、当前
 * 动作、收到的消息、团队名册与任务）；{@link assembleSnapshot} 把 Lead 与
 * 各成员的摘要拼成 {@link OfficeSnapshot}。
 */

import { turnReasonLabel } from "./boss.ts";
import { roleKindOf, tierOf, vendorOf } from "./classify.ts";
import {
  USER_ID,
  type OfficeActivity,
  type OfficeCurrent,
  type OfficeInteraction,
  type OfficeMember,
  type OfficeSnapshot,
  type OfficeTask,
  type OfficeTurnEnd,
  type ToolCategory,
} from "./types.ts";

/** 推导只依赖事件的这几个字段；data 结构按类型宽松读取。 */
export interface LooseEvent {
  readonly type: string;
  readonly seq: number;
  readonly time: number;
  readonly data?: unknown | undefined;
}

const ACTIVITY_LIMIT = 60;
const PREVIEW_LENGTH = 90;
const TEXT_LENGTH = 4000;
const DETAIL_LENGTH = 600;

type Dict = Record<string, unknown>;

function dict(value: unknown): Dict {
  return typeof value === "object" && value !== null ? (value as Dict) : {};
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function clip(text: string, length: number): string {
  const flat = text.length > length ? `${text.slice(0, length)}…` : text;
  return flat;
}

function oneLine(text: string, length: number): string {
  return clip(text.replace(/\s+/g, " ").trim(), length);
}

/** 内容块数组里的纯文本（忽略推理、图片、工具调用）。 */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      const part = dict(block);
      return part.type === "text" ? (str(part.text) ?? "") : "";
    })
    .filter((text) => text.length > 0)
    .join("\n");
}

function reasoningOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      const part = dict(block);
      return part.type === "reasoning" ? (str(part.text) ?? "") : "";
    })
    .join("\n")
    .trim();
}

function parseArgs(raw: unknown): Dict {
  if (typeof raw !== "string") return dict(raw);
  try {
    return dict(JSON.parse(raw));
  } catch {
    return {};
  }
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter((part) => part.length > 0);
  return parts.length === 0 ? path : parts[parts.length - 1]!;
}

/** apply_patch 的补丁里第一个被改的文件。 */
function patchedFile(input: unknown): string | undefined {
  return typeof input === "string" ? /^\*\*\* (?:Update|Add|Delete) File: (.+)$/m.exec(input)?.[1]?.trim() : undefined;
}

/** 智能体之间的消息去掉 DSH 自带的英文套话，只留正文。 */
function relayedBody(text: string): string {
  return text
    .replace(/^(?:Team message from [^:\n]+|(?:Agent|Session) \S+ sent a message):\s*/, "")
    .replace(/\n+Your final answer is delivered [^\n]*(?:\n[^\n]*)?$/, "");
}

/** 子代理收工通知的首句 → 结果（没写 stopReason 的旧记录按句子认）。 */
function settledOutcome(stopReason: string | undefined, summary: string): string {
  if (stopReason !== undefined) return stopReason;
  if (/ failed /.test(summary)) return "error";
  if (/ was stopped /.test(summary)) return "aborted";
  if (/ ran out of room /.test(summary)) return "max-tokens";
  if (/ declined /.test(summary)) return "refusal";
  return "completed";
}

/** 工具名 → 大类 + 一句中文描述。 */
export function describeTool(
  name: string,
  rawArgs: unknown,
): { category: ToolCategory; label: string } {
  const args = parseArgs(rawArgs);
  const path = str(args.path) ?? str(args.file_path) ?? str(args.file) ?? patchedFile(args.input);
  /** 收件的智能体（0.2.1-rc.2 起参数名是 agent，旧日志是 target / agent_id）。 */
  const peer = () => {
    const name = str(args.agent) ?? str(args.target) ?? str(args.agent_id);
    // 旧版按会话 id 发：一长串 id 没有意义
    return name === undefined || /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-/.test(name) ? "组员" : name === "lead" ? "组长" : name;
  };
  switch (name) {
    case "bash":
    case "pwsh":
    case "shell":
    case "bash_output":
    case "bash_input":
    case "run_code": {
      const description = str(args.description);
      const command = str(args.command) ?? "";
      return {
        category: "shell",
        label: description ?? (command ? `$ ${oneLine(command, 60)}` : "运行命令"),
      };
    }
    case "read":
    case "read_file":
    case "view_image":
    case "ls":
    case "list_dir":
      return { category: "read", label: path ? `阅读 ${basename(path)}` : "阅读文件" };
    case "read_image":
      return { category: "read", label: path ? `看图 ${basename(path)}` : "看图" };
    case "document_render":
    case "document_convert":
    case "document_recalculate":
      return { category: "read", label: `处理文档 ${basename(str(args.input) ?? "")}`.trim() };
    case "list_mcp_resources":
    case "list_mcp_resource_templates":
    case "read_mcp_resource":
      return { category: "read", label: "查阅外部资料" };
    case "edit":
    case "multi_edit":
    case "write":
    case "write_file":
    case "str_replace_editor":
    case "apply_patch":
      return {
        category: "edit",
        label: path ? `修改 ${basename(path)}` : name === "write" ? "写入文件" : "修改代码",
      };
    case "grep":
    case "glob":
    case "find":
    case "search":
      return {
        category: "search",
        label: `搜索 ${oneLine(str(args.pattern) ?? str(args.query) ?? "", 40)}`.trim(),
      };
    case "web_fetch":
    case "fetch":
      return { category: "web", label: `浏览 ${oneLine(str(args.url) ?? "网页", 50)}` };
    case "lsp":
      return { category: "search", label: "查代码符号" };
    case "session_search":
    case "session_event_search":
    case "session_event_read":
    case "session_event_trace":
    case "session_trace":
    case "list_session":
      return { category: "search", label: "查阅会话记录" };
    case "web_search": {
      const queries = Array.isArray(args.queries) ? args.queries.filter((q) => typeof q === "string") : [];
      return { category: "web", label: `检索 ${oneLine(str(args.query) ?? queries.join("、"), 40)}`.trim() };
    }
    case "spawn_teammate":
      return { category: "team", label: `招募 ${str(args.name) ?? "组员"}` };
    case "send_message":
      return { category: "team", label: `发消息给 ${peer()}` };
    case "wait_agent":
      return { category: "wait", label: "等待组员进展" };
    case "list_agents":
      return { category: "team", label: "查看成员状态" };
    case "interrupt_agent":
      return { category: "team", label: `打断 ${peer()}` };
    case "list_subagent_models":
      return { category: "team", label: "查看可选模型" };
    case "present":
      return { category: "team", label: "交付文件" };
    case "team_task_create":
      return { category: "plan", label: `新建任务 ${oneLine(str(args.subject) ?? "", 30)}`.trim() };
    case "team_task_update":
      return { category: "plan", label: "更新任务" };
    case "team_task_list":
    case "team_task_get":
      return { category: "plan", label: "查看任务板" };
    case "todo_write":
      return { category: "plan", label: "更新待办清单" };
    case "ask_user_question":
      return { category: "team", label: "向你提问" };
    case "job_output":
    case "job_list":
      return { category: "shell", label: "查看后台任务输出" };
    case "job_kill":
      return { category: "shell", label: "停止后台任务" };
    case "workflow":
      return { category: "team", label: "运行工作流" };
    case "subagent":
    case "subagent_fork":
      return { category: "team", label: `派活给 ${str(args.name) ?? oneLine(str(args.description) ?? "临时助手", 30)}` };
    case "skill":
      return { category: "read", label: `查阅技能 ${str(args.name) ?? ""}`.trim() };
    case "get_goal":
    case "create_goal":
    case "update_goal":
      return { category: "plan", label: "整理目标" };
    case "exit_plan_mode":
      return { category: "plan", label: "提交计划" };
    case "schedule_create":
    case "schedule_edit":
    case "schedule_list":
    case "schedule_view":
      return { category: "plan", label: "安排定时任务" };
    case "working_directory":
      return { category: "shell", label: "切换目录" };
    case "enter_worktree":
    case "exit_worktree":
      return { category: "shell", label: "切换工作树" };
    case "plugin_manager":
    case "plugin_market":
    case "cordis_inspect":
      return { category: "other", label: "管理插件" };
    default:
      if (name.startsWith("terminal_") || name.startsWith("user_terminal_")) return { category: "shell", label: "操作终端" };
      if (name.startsWith("stagehand_")) return { category: "web", label: "操作浏览器" };
      return { category: "other", label: name };
  }
}

export interface DigestTeamMember {
  readonly id: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly phase: "provisioning" | "active" | "failed";
  readonly error?: string | undefined;
  readonly at: number;
  readonly joinedAt: number;
}

export interface SessionDigest {
  readonly id: string;
  readonly title?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** 有已开始未结束的步骤。 */
  readonly open: boolean;
  readonly current?: OfficeCurrent | undefined;
  readonly activity: readonly OfficeActivity[];
  readonly stats: OfficeMember["stats"];
  readonly firstAt?: number | undefined;
  readonly lastActiveAt?: number | undefined;
  /** 最近一轮的结束（之后又开了新一轮则没有）。 */
  readonly lastTurn?: OfficeTurnEnd | undefined;
  /** 本会话收到的交流（to = 本会话）。 */
  readonly received: readonly OfficeInteraction[];
  /** 仅 Lead：团队名册（每个成员最后一次快照）。 */
  readonly team: readonly DigestTeamMember[];
  readonly tasks: readonly (OfficeTask & { ownerId?: string | undefined })[];
  readonly todos: readonly OfficeTask[];
}

interface OpenCall {
  readonly callId: string;
  readonly name: string;
  readonly category: ToolCategory;
  readonly label: string;
  readonly at: number;
}

type TaskEntry = OfficeTask & { ownerId?: string | undefined };
type ActivityEntry = OfficeActivity & { failed?: boolean | undefined; callId?: string | undefined };

/** 收到的交流最多留这么多条（投影状态要落盘，不能无限长；计数另记）。 */
const RECEIVED_LIMIT = 200;

/**
 * 摘要的折叠状态（纯 JSON，可作会话投影的状态落盘）：{@link foldDigest} 逐条事件更新，
 * {@link finishDigest} 得出 {@link SessionDigest}。
 */
export interface DigestState {
  readonly id: string;
  readonly parentId?: string | undefined;
  readonly activity: readonly ActivityEntry[];
  readonly received: readonly OfficeInteraction[];
  readonly receivedCount: number;
  /** 旧版 DSH 的团队名册（`team/member`，0.2.1-rc.2 起不再写）。 */
  readonly team: Readonly<Record<string, DigestTeamMember>>;
  /** 具名的直接子代理（`subagent/catalog`）：开着团队模式时就是组员。 */
  readonly crew: Readonly<Record<string, DigestTeamMember>>;
  /** 团队模式（`team/mode`；与 DSH 一致：没表过态但用过任务板也算开）。 */
  readonly teamMode?: boolean | undefined;
  readonly tasks: Readonly<Record<string, TaskEntry>>;
  readonly todos: readonly OfficeTask[];
  /** 未结束的工具调用（按开始顺序）。 */
  readonly openCalls: readonly OpenCall[];
  readonly title?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  /** 手动换的模型（`model/selection`），下一次请求用上之前优先显示它。 */
  readonly selected?: { provider: string; model: string; effort?: string | undefined } | undefined;
  readonly stepOpen: boolean;
  readonly stepSince: number;
  readonly turns: number;
  readonly steps: number;
  readonly toolCalls: number;
  readonly sent: number;
  readonly outputTokens: number;
  readonly firstAt?: number | undefined;
  readonly lastActiveAt?: number | undefined;
  /** 最近一轮开始的时刻（没有为 null）。 */
  readonly lastTurnStart: number | null;
  readonly lastTurn?: OfficeTurnEnd | undefined;
  readonly spawnSeen: boolean;
}

export function initDigest(id: string, parentId?: string): DigestState {
  return {
    id,
    ...(parentId === undefined ? {} : { parentId }),
    activity: [],
    received: [],
    receivedCount: 0,
    team: {},
    crew: {},
    tasks: {},
    todos: [],
    openCalls: [],
    stepOpen: false,
    stepSince: 0,
    turns: 0,
    steps: 0,
    toolCalls: 0,
    sent: 0,
    outputTokens: 0,
    lastTurnStart: null,
    spawnSeen: false,
  };
}

function interactionOf(event: LooseEvent, from: string, to: string, kind: OfficeInteraction["kind"], text: string): OfficeInteraction {
  return {
    id: `${to}:${event.seq}`,
    at: event.time,
    from,
    to,
    kind,
    preview: oneLine(text, PREVIEW_LENGTH),
    text: clip(text.trim(), TEXT_LENGTH),
  };
}

function withActivity(state: DigestState, entry: ActivityEntry): readonly ActivityEntry[] {
  const next = [...state.activity, entry];
  return next.length > ACTIVITY_LIMIT ? next.slice(next.length - ACTIVITY_LIMIT) : next;
}

function withReceived(state: DigestState, item: OfficeInteraction): Pick<DigestState, "received" | "receivedCount"> {
  const next = [...state.received, item];
  return { received: next.length > RECEIVED_LIMIT ? next.slice(next.length - RECEIVED_LIMIT) : next, receivedCount: state.receivedCount + 1 };
}

/** 事件类型白名单：其余事件原样返回同一状态（投影据此跳过下游计算）。 */
const DIGEST_EVENTS = new Set([
  "session/title",
  "subagent/descriptor",
  "model/selection",
  "request/header",
  "turn/start",
  "turn/end",
  "step/start",
  "step/end",
  "assistant/message",
  "tool/call",
  "tool/result",
  "user/message",
  "team/member",
  "team/mode",
  "team/task",
  "subagent/catalog",
  "todo/write",
]);

/**
 * 去掉值为 undefined 的字段。DSH 存投影缓存时要求状态是无损的 JSON，任何一个投影里有 undefined，
 * 整个会话的缓存（含标题、是否空白）都会被拒绝写入，侧边栏就会把会话当成空白而隐藏。
 */
function withoutUndefined<T extends object>(value: T): T {
  if (!Object.values(value).includes(undefined)) return value;
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/** 折叠一条事件（纯函数；与摘要无关的事件返回同一引用）。结果总是纯 JSON，不含 undefined。 */
export function foldDigest(state: DigestState, event: LooseEvent): DigestState {
  const next = foldEvent(state, event);
  return next === state ? state : withoutUndefined(next);
}

function foldEvent(state: DigestState, event: LooseEvent): DigestState {
  // 第一条事件（不论类型）记作首次出现的时刻，与一次性推导一致
  if (!DIGEST_EVENTS.has(event.type)) return state.firstAt === undefined ? { ...state, firstAt: event.time } : state;
  const data = dict(event.data);
  const base: DigestState = state.firstAt === undefined ? { ...state, firstAt: event.time } : state;
  switch (event.type) {
    case "session/title":
      return { ...base, title: str(data.title) ?? base.title };
    case "subagent/descriptor":
      return {
        ...base,
        provider: str(data.agentProvider) ?? base.provider,
        model: str(data.agentModel) ?? base.model,
        effort: str(data.agentReasoningEffort) ?? base.effort,
      };
    case "model/selection": {
      const p = str(data.provider);
      const m = str(data.model);
      if (p === undefined || m === undefined) return base;
      return { ...base, selected: withoutUndefined({ provider: p, model: m, effort: str(data.reasoningEffort) }) };
    }
    case "request/header": {
      const config = dict(dict(data.header).config);
      const provider = str(config.provider) || base.provider;
      const model = str(config.model) || base.model;
      const selected = base.selected !== undefined && base.selected.provider === provider && base.selected.model === model ? undefined : base.selected;
      return { ...base, provider, model, effort: str(config.reasoningEffort), selected };
    }
    case "turn/start":
      return { ...base, turns: base.turns + 1, lastActiveAt: event.time, lastTurnStart: event.time };
    case "turn/end": {
      const reason = str(dict(data.reason).kind);
      const ok = reason === "completed" || reason === undefined;
      const message = str(dict(dict(data.reason).error).message);
      const detail = ok || message === undefined ? {} : { detail: clip(message, DETAIL_LENGTH) };
      return {
        ...base,
        stepOpen: false,
        openCalls: [],
        lastTurn: { at: event.time, ok, ...(ok ? {} : { reason }), ...detail },
        activity: withActivity(base, {
          at: event.time,
          // 你自己按停的不算出错
          kind: ok || reason === "aborted" ? "turn" : "error",
          label: ok ? "本轮完成" : `本轮结束：${turnReasonLabel(reason)}`,
          ...detail,
        }),
      };
    }
    case "step/start":
      return { ...base, steps: base.steps + 1, stepOpen: true, stepSince: event.time, lastActiveAt: event.time };
    case "step/end":
      return base.stepOpen ? { ...base, stepOpen: false } : base;
    case "assistant/message": {
      const message = dict(data.message);
      const source = dict(message.source);
      const usage = dict(data.usage);
      const next: DigestState = {
        ...base,
        lastActiveAt: event.time,
        provider: str(source.provider) || base.provider,
        model: str(source.model) || base.model,
        outputTokens: base.outputTokens + (typeof usage.outputTokens === "number" ? usage.outputTokens : 0),
      };
      const text = textOf(message.content).trim();
      if (text.length > 0) {
        return { ...next, activity: withActivity(next, { at: event.time, kind: "say", label: oneLine(text, PREVIEW_LENGTH), detail: clip(text, DETAIL_LENGTH) }) };
      }
      const thought = reasoningOf(message.content);
      if (thought.length === 0) return next;
      return { ...next, activity: withActivity(next, { at: event.time, kind: "think", label: oneLine(thought, PREVIEW_LENGTH), detail: clip(thought, DETAIL_LENGTH) }) };
    }
    case "tool/call": {
      const name = str(data.name) ?? "tool";
      const callId = str(data.callId) ?? `${event.seq}`;
      const { category, label } = describeTool(name, data.arguments);
      return {
        ...base,
        lastActiveAt: event.time,
        toolCalls: base.toolCalls + 1,
        sent: base.sent + (name === "send_message" ? 1 : 0),
        openCalls: [...base.openCalls.filter((c) => c.callId !== callId), { callId, name, category, label, at: event.time }],
        activity: withActivity(base, { at: event.time, kind: "tool", category, tool: name, label, callId }),
      };
    }
    case "tool/result": {
      const message = dict(data.message);
      const callId = str(message.toolCallId) ?? str(dict(message.source).callId);
      if (callId === undefined) return base;
      const failed = message.isError === true;
      return {
        ...base,
        openCalls: base.openCalls.filter((c) => c.callId !== callId),
        activity: base.activity.map((entry) => {
          if (entry.callId !== callId) return entry;
          const { callId: _done, ...rest } = entry;
          return failed ? { ...rest, failed: true } : rest;
        }),
      };
    }
    case "user/message": {
      const source = dict(data.source);
      const kind = str(source.kind);
      const text = textOf(data.content);
      if (kind === "agent-message") {
        const sender = str(source.senderSessionId) ?? "";
        const body = relayedBody(text);
        // 新版 DSH 的招募指令也是智能体消息：组长发来的第一条就是
        if (sender === base.parentId && !base.spawnSeen) {
          return { ...base, spawnSeen: true, ...withReceived(base, interactionOf(event, sender, base.id, "spawn", body)) };
        }
        return {
          ...base,
          ...withReceived(base, interactionOf(event, sender, base.id, "message", body)),
          activity: withActivity(base, { at: event.time, kind: "receive", label: oneLine(body, PREVIEW_LENGTH), detail: clip(body, DETAIL_LENGTH) }),
        };
      }
      if (kind === "subagent-settled") {
        const sender = str(source.senderSessionId) ?? "";
        const [summary = ""] = text.split("\n", 1);
        const outcome = settledOutcome(str(source.stopReason), summary);
        const rest = text
          .replace(/^Background subagent \S+ [^\n]*\n?/, "")
          // 收工前刚发过消息：通知里没有正文，汇报已作为那条消息记下
          .replace(/^(?:It sent you a message just before finishing|It left no closing message)[^\n]*\n?/, "")
          .replace(/^Its closing message:\s*/, "")
          .trim();
        if (outcome === "completed" && rest === "") return base;
        const body = outcome === "completed" ? rest : `没做完（${turnReasonLabel(outcome)}）${rest === "" ? "" : `\n${rest}`}`;
        return { ...base, ...withReceived(base, interactionOf(event, sender, base.id, "report", body)) };
      }
      if (kind === "user") {
        // 旧版：子会话的首条用户消息是组长的招募指令。其余（含新版组员收到的）都是你亲自下的指令。
        if (base.parentId !== undefined && !base.spawnSeen) {
          return { ...base, spawnSeen: true, ...withReceived(base, interactionOf(event, base.parentId, base.id, "spawn", relayedBody(text))) };
        }
        return {
          ...base,
          ...withReceived(base, interactionOf(event, USER_ID, base.id, "instruction", text)),
          activity: withActivity(base, { at: event.time, kind: "receive", label: oneLine(text, PREVIEW_LENGTH), detail: clip(text, DETAIL_LENGTH) }),
        };
      }
      return base;
    }
    case "team/member": {
      const member = dict(data.member);
      const memberId = str(member.id);
      const name = str(member.name);
      const phase = str(member.phase);
      if (memberId === undefined || name === undefined) return base;
      const prior = base.team[memberId];
      const entry: DigestTeamMember = {
        id: memberId,
        name,
        ...(str(member.description) === undefined ? {} : { description: str(member.description) }),
        phase: phase === "active" || phase === "failed" ? phase : "provisioning",
        ...(str(member.error) === undefined ? {} : { error: str(member.error) }),
        at: event.time,
        joinedAt: prior?.joinedAt ?? event.time,
      };
      // 先删再加：名册顺序按最后一次快照（与之前用 Map 时一致：已存在的保留原位）
      return { ...base, team: { ...base.team, [memberId]: entry } };
    }
    case "team/mode":
      return { ...base, teamMode: data.enabled === true };
    case "subagent/catalog": {
      const childId = str(data.childId);
      const name = str(data.name);
      // 没有名字的是旧版的普通子代理（那时组员另记在 team/member）；外部执行没有会话，也不算
      if (childId === undefined || name === undefined || data.mode !== "continuable") return base;
      const description = str(data.label);
      const joinedAt = typeof data.childCreatedAt === "number" ? data.childCreatedAt : event.time;
      const entry: DigestTeamMember = { id: childId, name, ...(description === undefined ? {} : { description }), phase: "active", at: event.time, joinedAt };
      return { ...base, crew: { ...base.crew, [childId]: entry } };
    }
    case "team/task": {
      const task = dict(data.task);
      const taskId = str(task.id);
      const status = str(task.status);
      const teamMode = base.teamMode ?? true;
      if (taskId === undefined) return base;
      if (status === "deleted") {
        if (base.tasks[taskId] === undefined) return base;
        const { [taskId]: _removed, ...rest } = base.tasks;
        return { ...base, teamMode, tasks: rest };
      }
      const ownerId = str(task.ownerId);
      const entry: TaskEntry = {
        id: taskId,
        subject: str(task.subject) ?? taskId,
        status: status === "in_progress" || status === "completed" ? status : "pending",
        ...(ownerId === undefined ? {} : { ownerId }),
      };
      return { ...base, teamMode, tasks: { ...base.tasks, [taskId]: entry } };
    }
    case "todo/write": {
      const list = Array.isArray(data.todos) ? data.todos : [];
      const todos = list.map((raw, index): OfficeTask => {
        const todo = dict(raw);
        const status = str(todo.status);
        return {
          id: `todo-${index + 1}`,
          subject: str(todo.content) ?? "",
          status: status === "in_progress" || status === "completed" ? status : "pending",
        };
      });
      return { ...base, todos };
    }
    default:
      return state;
  }
}

/** 折叠状态 → 摘要。 */
export function finishDigest(state: DigestState): SessionDigest {
  let current: OfficeCurrent | undefined;
  if (state.stepOpen) {
    const pending = state.openCalls.at(-1);
    current =
      pending !== undefined
        ? { kind: pending.category === "wait" ? "waiting" : "tool", category: pending.category, tool: pending.name, label: pending.label, since: pending.at }
        : { kind: "thinking", label: "思考中…", since: state.stepSince };
  }
  const lastTurnStart = state.lastTurnStart ?? -Infinity;
  return {
    id: state.id,
    title: state.title,
    provider: state.selected?.provider ?? state.provider,
    model: state.selected?.model ?? state.model,
    reasoningEffort: state.selected !== undefined ? state.selected.effort : state.effort,
    open: state.stepOpen,
    current,
    activity: state.activity.map(({ callId: _c, ...entry }) => entry),
    stats: {
      turns: state.turns,
      steps: state.steps,
      toolCalls: state.toolCalls,
      sent: state.sent,
      received: state.receivedCount,
      outputTokens: state.outputTokens,
    },
    firstAt: state.firstAt,
    lastActiveAt: state.lastActiveAt,
    lastTurn: state.lastTurn !== undefined && state.lastTurn.at >= lastTurnStart ? state.lastTurn : undefined,
    received: state.received,
    team: Object.values(state.teamMode === true ? { ...state.team, ...state.crew } : state.team),
    tasks: Object.values(state.tasks),
    todos: state.todos,
  };
}

/**
 * 压缩一个会话的自有事件（一次性折叠；宿主用会话投影增量折叠，见 agent-office.ts）。
 * @param id - 会话 id。
 * @param events - 会话自有事件（fork 继承的前缀须已剔除）。
 * @param parentId - 子会话的父会话（Lead）id；首条无来源的用户消息视作 Lead 的招募指令。
 */
export function digestSession(id: string, events: readonly LooseEvent[], parentId?: string): SessionDigest {
  let state = initDigest(id, parentId);
  for (const event of events) state = foldDigest(state, event);
  return finishDigest(state);
}

/** 运行时补充：会话是否已加载在内存（未加载的成员不可能在跑）。 */
export interface AssembleInput {
  readonly leadId: string;
  readonly lead: SessionDigest;
  readonly cwd?: string | undefined;
  /** 成员 id → 摘要；读不到的成员缺省。 */
  readonly members: ReadonlyMap<string, SessionDigest>;
  readonly loaded: ReadonlySet<string>;
  readonly now: number;
  readonly interactionLimit?: number | undefined;
}

/** 成员的名册信息（摘要之外的部分）。 */
export interface MemberBase {
  readonly id: string;
  readonly name: string;
  readonly role: "lead" | "teammate";
  readonly description?: string | undefined;
  readonly phase: OfficeMember["phase"];
  readonly error?: string | undefined;
  readonly joinedAt?: number | undefined;
}

/**
 * 摘要 + 名册信息 → 成员（模型认厂商 / 档位，名字与描述认岗位）。
 * @param loaded - 会话已加载在内存（未加载的不可能在跑）。
 */
export function memberFromDigest(digest: SessionDigest | undefined, base: MemberBase, loaded: boolean): OfficeMember {
  const busy = digest !== undefined && digest.open && loaded;
  return {
    ...base,
    provider: digest?.provider,
    model: digest?.model,
    reasoningEffort: digest?.reasoningEffort,
    vendor: vendorOf(digest?.provider, digest?.model),
    tier: tierOf(digest?.model),
    roleKind: roleKindOf(base.role, base.name, base.description),
    busy,
    current: busy ? digest?.current : undefined,
    lastActiveAt: digest?.lastActiveAt,
    lastTurn: digest?.lastTurn,
    stats: digest?.stats ?? {
      turns: 0,
      steps: 0,
      toolCalls: 0,
      sent: 0,
      received: 0,
      outputTokens: 0,
    },
  };
}

export function assembleSnapshot(input: AssembleInput): OfficeSnapshot {
  const { leadId, lead, members, loaded } = input;
  const names = new Map<string, string>([[leadId, "lead"]]);
  for (const entry of lead.team) names.set(entry.id, entry.name);

  const memberOf = (digest: SessionDigest | undefined, base: MemberBase): OfficeMember =>
    memberFromDigest(digest, base, loaded.has(base.id));
  const roster: OfficeMember[] = [
    memberOf(lead, {
      id: leadId,
      name: "lead",
      role: "lead",
      description: "项目经理",
      phase: "active",
      joinedAt: lead.firstAt,
    }),
    ...lead.team.map((entry) =>
      memberOf(members.get(entry.id), {
        id: entry.id,
        name: entry.name,
        role: "teammate",
        description: entry.description,
        phase: entry.phase,
        error: entry.error,
        joinedAt: entry.joinedAt,
      }),
    ),
  ];

  const known = new Set(roster.map((member) => member.id));
  const interactions: OfficeInteraction[] = [];
  const collect = (digest: SessionDigest | undefined) => {
    for (const item of digest?.received ?? []) {
      // 只保留团队内部（含你本人）的交流；外部子代理的回报不算。
      if (item.from !== USER_ID && !known.has(item.from)) continue;
      interactions.push(item);
    }
  };
  collect(lead);
  for (const entry of lead.team) collect(members.get(entry.id));
  // 子会话日志里缺少招募记录时（如读取失败），用名册补一条招募。
  for (const entry of lead.team) {
    if (interactions.some((item) => item.to === entry.id && item.kind === "spawn")) continue;
    interactions.push({
      id: `${entry.id}:spawn`,
      at: entry.joinedAt,
      from: leadId,
      to: entry.id,
      kind: "spawn",
      preview: entry.description ?? "加入团队",
      text: entry.description ?? "",
    });
  }
  interactions.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const limit = input.interactionLimit ?? 200;

  let tasks: OfficeTask[];
  let taskSource: OfficeSnapshot["taskSource"];
  if (lead.tasks.length > 0) {
    tasks = lead.tasks.map(({ ownerId, ...task }) => ({
      ...task,
      ownerName: ownerId === undefined ? undefined : (names.get(ownerId) ?? ownerId),
    }));
    taskSource = "team";
  } else if (lead.todos.length > 0) {
    tasks = [...lead.todos];
    taskSource = "todo";
  } else {
    tasks = [];
    taskSource = "none";
  }

  return {
    leadId,
    title: lead.title,
    cwd: input.cwd,
    generatedAt: input.now,
    members: roster,
    interactions: interactions.slice(-limit),
    tasks,
    taskSource,
  };
}
