/**
 * 办公室里的终端会话（纯函数，浏览器用）。
 *
 * 终端会话没有模型事件：宿主的 solo 推导只给得出空闲的兜帽旅人。这里用终端现状
 * （Remote 流 `dshTerminal.watch` 推来的会话与窗格现状）改写成员：
 * - 人设与档位：终端里的命令行编程代理（claude、codex、agy…）界面上写的模型
 *   （宿主从屏幕认出，如「Opus 5.5」「GPT-6.2-Sol」「Gemini 4 Neon」）；认不出模型时按代理命令
 *   （claude → Claude、codex → GPT、agy → Gemini）；回到提示符后仍按最近跑过的代理；
 *   从没跑过代理的终端是兜帽旅人；
 * - 忙闲：最近 {@link BUSY_WINDOW_MS} 内有非回显输出；
 * - 当前动作：在跑的代理与模型，或在跑的命令；
 * - 不来老板办公室汇报（没有「一轮结束」）。
 * 手动指定过人设 / 档位的保留手动指定。
 */

import { tierOf, vendorOf, vendorOfCommand } from "./classify.ts";
import type { OfficeMember, Tier, Vendor } from "./types.ts";
import { leadingPane, sessionAgent, sessionBusy, type PaneAgent, type TerminalSessionInfo } from "../terminal/protocol.ts";

/** 代理 → 人设：先看模型名，认不出再看命令。 */
export function agentVendor(agent: PaneAgent | undefined): Vendor {
  if (agent === undefined) return "other";
  if (agent.model !== undefined) {
    const byModel = vendorOf(undefined, agent.model);
    if (byModel !== "other") return byModel;
  }
  return vendorOfCommand(agent.command);
}

export function agentTier(agent: PaneAgent | undefined): Tier {
  return agent?.model === undefined ? "flagship" : tierOf(agent.model);
}

/** 代理的显示：「claude · Opus 5.5」，认不出模型时只写命令。 */
export function agentLabel(agent: PaneAgent): string {
  return agent.model === undefined ? agent.command : `${agent.command} · ${agent.model}`;
}

export function terminalMember(member: OfficeMember, info: TerminalSessionInfo, now = Date.now()): OfficeMember {
  const pane = leadingPane(info);
  const agent = sessionAgent(info);
  const foreground = pane?.foreground ?? undefined;
  const running = pane?.running === true;
  const busy = sessionBusy(info, now);
  const detectedVendor = agentVendor(agent);
  const detectedTier = agentTier(agent);
  const vendor = member.overridden?.vendor === true ? member.vendor : detectedVendor;
  const tier = member.overridden?.tier === true ? member.tier : detectedTier;
  const outputAt = Math.max(0, ...info.panes.map((p) => p.lastOutputAt ?? 0));
  const lastActiveAt = Math.max(member.lastActiveAt ?? 0, outputAt, info.createdAt) || undefined;
  const label = agent?.running === true ? `${agentLabel(agent)} 运行中` : `$ ${foreground ?? "shell"}`;
  const { lastTurn: _lastTurn, current: _current, reasoningEffort: _effort, ...rest } = member;
  return {
    ...rest,
    provider: agent?.command ?? "terminal",
    model: agent?.model ?? agent?.command ?? foreground ?? "shell",
    ...(agent?.effort === undefined ? {} : { reasoningEffort: agent.effort }),
    vendor,
    tier,
    busy,
    ...(busy
      ? {
          current: {
            kind: "tool" as const,
            category: "shell" as const,
            tool: agent?.running === true ? agent.command : (foreground ?? "shell"),
            label,
            since: pane?.lastOutputAt ?? now,
          },
        }
      : {}),
    ...(lastActiveAt === undefined ? {} : { lastActiveAt }),
    detected: { vendor: detectedVendor, tier: detectedTier, roleKind: member.detected?.roleKind ?? member.roleKind },
    terminal: {
      foreground,
      running,
      panes: info.panes.filter((p) => p.alive).length,
      ...(agent === undefined ? {} : { agent: { command: agent.command, model: agent.model, running: agent.running } }),
    },
  };
}
