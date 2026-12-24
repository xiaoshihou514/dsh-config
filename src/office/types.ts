/**
 * 智能体办公室的宿主 ↔ 浏览器数据契约（纯类型，无运行时依赖）。
 *
 * 宿主从 Lead 与各成员会话的事件日志推导出 {@link OfficeSnapshot}，浏览器
 * 经 Remote 方法 `dshOffice.snapshot` 取得后交给 3D 场景与侧栏渲染。
 */

/** 厂商：决定体素人设（发色、服饰、标志性配件）。 */
export type Vendor =
  | "claude"
  | "gpt"
  | "gemini"
  | "grok"
  | "kimi"
  | "qwen"
  | "glm"
  | "deepseek"
  | "other";

/** 档位：旗舰按人设全装建模，快速为小只简装。 */
export type Tier = "flagship" | "fast";

/** 岗位：决定手持道具、工牌颜色与工位摆设。 */
export type RoleKind =
  | "lead"
  | "frontend"
  | "backend"
  | "qa"
  | "reviewer"
  | "docs"
  | "design"
  | "devops"
  | "data"
  | "general";

/** 工具调用的大类：决定显示器画面与动作。 */
export type ToolCategory =
  | "shell"
  | "read"
  | "edit"
  | "search"
  | "web"
  | "team"
  | "plan"
  | "wait"
  | "other";

/** 成员此刻在做什么（只对运行中的成员有意义）。 */
export interface OfficeCurrent {
  readonly kind: "thinking" | "tool" | "waiting";
  readonly category?: ToolCategory | undefined;
  readonly tool?: string | undefined;
  readonly label: string;
  readonly since: number;
}

/** 成员活动流里的一条。 */
export interface OfficeActivity {
  readonly at: number;
  readonly kind: "tool" | "say" | "think" | "receive" | "turn" | "error";
  readonly category?: ToolCategory | undefined;
  readonly tool?: string | undefined;
  readonly label: string;
  /** 较长的正文（消息、回复），已截断。 */
  readonly detail?: string | undefined;
  /** 工具结果是否出错；未返回时缺省。 */
  readonly failed?: boolean | undefined;
}

export interface OfficeMemberStats {
  readonly turns: number;
  readonly steps: number;
  readonly toolCalls: number;
  readonly sent: number;
  readonly received: number;
  readonly outputTokens: number;
}

/** 最近一轮的结束（之后没有新开一轮时才有）：组长一轮结束、整个团队都停下来时就是在等你回复。 */
export interface OfficeTurnEnd {
  readonly at: number;
  readonly ok: boolean;
  /** 非正常结束的原因（DSH 的 turn/end 原因：error、aborted、interrupted、max-tokens、blocked……）。 */
  readonly reason?: string | undefined;
  /** 出错时的说明。 */
  readonly detail?: string | undefined;
}

export interface OfficeMember {
  readonly id: string;
  readonly name: string;
  readonly role: "lead" | "teammate";
  readonly description?: string | undefined;
  readonly phase: "provisioning" | "active" | "failed";
  readonly error?: string | undefined;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  /** 当前（或手动换上、下一步生效）的推理强度；没有记录时为空（用模型默认）。 */
  readonly reasoningEffort?: string | undefined;
  readonly vendor: Vendor;
  readonly tier: Tier;
  readonly roleKind: RoleKind;
  /** 宿主侧判断：会话已加载且有未结束的步骤。浏览器会用实时状态覆盖。 */
  readonly busy: boolean;
  readonly current?: OfficeCurrent | undefined;
  readonly lastActiveAt?: number | undefined;
  readonly lastTurn?: OfficeTurnEnd | undefined;
  readonly joinedAt?: number | undefined;
  readonly stats: OfficeMemberStats;
  /** 自动识别的人设 / 档位 / 岗位（有手动指定时与上面不同）。 */
  readonly detected?: { readonly vendor: Vendor; readonly tier: Tier; readonly roleKind: RoleKind } | undefined;
  /** 哪些字段是手动指定的。 */
  readonly overridden?: { readonly role: boolean; readonly vendor: boolean; readonly tier: boolean } | undefined;
  /** 共享办公室（单智能体）：会话所在文件夹。 */
  readonly cwd?: string | undefined;
  /** 共享办公室（单智能体）：项目显示名；有它时名牌显示「角色名·项目名」。 */
  readonly project?: string | undefined;
  /** 自己没在跑，但它派的子代理（任意层级）在跑：可视化里算它在干活（子代理不单独出现）。 */
  readonly delegating?: boolean | undefined;
  /** 老板办公室：组长来汇报的原因（见 `office/boss.ts`）。 */
  readonly boss?: "report" | "error" | "waiting" | undefined;
  /** 终端会话（见 `office/terminal.ts`）：没有模型事件，人设与忙闲由终端里跑的程序决定。 */
  readonly terminal?: OfficeTerminal | undefined;
}

/** 终端会话成员的终端现状。 */
export interface OfficeTerminal {
  /** 代表窗格的前台命令（提示符时是 shell 名）。 */
  readonly foreground?: string | undefined;
  /** 前台有程序在跑（不在提示符）。 */
  readonly running: boolean;
  /** 活着的窗格数。 */
  readonly panes: number;
  /** 决定人设的命令行编程代理（在跑的，或最近跑过的）与认出的模型。 */
  readonly agent?: { readonly command: string; readonly model?: string | undefined; readonly running: boolean } | undefined;
}

/** 成员之间（含你本人）的一次交流。`from`/`to` 是成员 id，你本人为 `"user"`。 */
export interface OfficeInteraction {
  readonly id: string;
  readonly at: number;
  readonly from: string;
  readonly to: string;
  readonly kind: "spawn" | "message" | "report" | "instruction";
  readonly preview: string;
  readonly text: string;
}

export interface OfficeTask {
  readonly id: string;
  readonly subject: string;
  readonly status: "pending" | "in_progress" | "completed";
  readonly ownerName?: string | undefined;
}

export interface OfficeSnapshot {
  readonly leadId: string;
  readonly title?: string | undefined;
  readonly cwd?: string | undefined;
  /** 项目显示名（浏览器按工作区标题填入）；缺省用文件夹名。 */
  readonly projectName?: string | undefined;
  readonly generatedAt: number;
  readonly members: readonly OfficeMember[];
  readonly interactions: readonly OfficeInteraction[];
  /** 共享任务板；为空时用 Lead 的待办清单代替（`source: "todo"`）。 */
  readonly tasks: readonly OfficeTask[];
  readonly taskSource: "team" | "todo" | "none";
  /** 老板办公室：正在干活、没有待处理事项的团队 / 单智能体项目（墙屏下半区用）。 */
  readonly working?: readonly OfficeWorking[] | undefined;
  /** 老板办公室：没进屋（门外排队）的人数——房间限流后只在左栏与墙屏列出。 */
  readonly outside?: number | undefined;
}

/** 你本人在交流图里的固定 id。 */
export const USER_ID = "user";

/** 一个正在干活的项目（老板办公室墙屏）：组名与人手（整棵子代理树口径）。 */
export interface OfficeWorking {
  readonly name: string;
  readonly kind: "team" | "solo";
  readonly running: number;
  readonly total: number;
  /** 团队：组长自己（或他派的子代理）在跑。 */
  readonly leadOn?: boolean | undefined;
}
