/**
 * 办公室里的终端会话（纯函数，浏览器用）。
 *
 * 终端会话没有模型事件：宿主的 solo 推导只给得出空闲的兜帽旅人。这里用终端现状
 * （`/dsh-config/terminal/sessions`）改写成员：
 * - 人设：代表窗格的前台程序（claude → Claude、codex → GPT…），在提示符时是兜帽旅人；
 * - 忙闲：最近 {@link BUSY_WINDOW_MS} 内有非回显输出；
 * - 当前动作：在跑的命令；
 * - 不来老板办公室汇报（没有「一轮结束」）。
 * 手动指定过人设的保留手动指定。
 */

import { vendorOfCommand } from "./classify.ts";
import type { OfficeMember } from "./types.ts";
import { leadingPane, sessionBusy, type TerminalSessionInfo } from "../terminal/protocol.ts";

export function terminalMember(member: OfficeMember, info: TerminalSessionInfo, now = Date.now()): OfficeMember {
  const pane = leadingPane(info);
  const foreground = pane?.foreground ?? undefined;
  const running = pane?.running === true;
  const busy = sessionBusy(info, now);
  const agent = running ? foreground : undefined;
  const detectedVendor = vendorOfCommand(agent);
  const vendor = member.overridden?.vendor === true ? member.vendor : detectedVendor;
  const outputAt = Math.max(0, ...info.panes.map((p) => p.lastOutputAt ?? 0));
  const lastActiveAt = Math.max(member.lastActiveAt ?? 0, outputAt, info.createdAt) || undefined;
  const { lastTurn: _lastTurn, current: _current, ...rest } = member;
  return {
    ...rest,
    provider: "terminal",
    model: agent ?? foreground ?? "shell",
    vendor,
    tier: member.overridden?.tier === true ? member.tier : "flagship",
    busy,
    ...(busy
      ? {
          current: {
            kind: "tool" as const,
            category: "shell" as const,
            tool: foreground ?? "shell",
            label: agent !== undefined ? `${agent} 运行中` : `$ ${foreground ?? "shell"}`,
            since: pane?.lastOutputAt ?? now,
          },
        }
      : {}),
    ...(lastActiveAt === undefined ? {} : { lastActiveAt }),
    detected: { vendor: detectedVendor, tier: "flagship", roleKind: member.detected?.roleKind ?? member.roleKind },
    terminal: { foreground, running, panes: info.panes.filter((p) => p.alive).length },
  };
}
