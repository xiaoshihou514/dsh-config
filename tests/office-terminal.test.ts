import { describe, expect, it } from "vitest";
import { vendorOfCommand } from "../src/office/classify.ts";
import { terminalMember } from "../src/office/terminal.ts";
import type { OfficeMember } from "../src/office/types.ts";
import { pickSolo, terminalActivity } from "../src/client/office/shared.ts";
import { BUSY_WINDOW_MS, leadingPane, sessionBusy, type PaneInfo, type TerminalSessionInfo } from "../src/terminal/protocol.ts";

const NOW = 1_800_000_000_000;

const pane = (over: Partial<PaneInfo> & { id: string }): PaneInfo => ({
  alive: true,
  foreground: "fish",
  running: false,
  cwd: "/w",
  ...over,
});

const info = (panes: PaneInfo[], createdAt = NOW - 3_600_000): TerminalSessionInfo => ({ id: "s", cwd: "/w", createdAt, panes });

/** 宿主 solo 推导给终端会话的样子：没有模型事件，兜帽旅人、空闲。 */
const blankMember: OfficeMember = {
  id: "s",
  name: "终端 · w",
  role: "lead",
  phase: "active",
  vendor: "other",
  tier: "flagship",
  roleKind: "general",
  busy: false,
  lastTurn: { at: NOW - 5_000, ok: true },
  stats: { turns: 1, steps: 0, toolCalls: 0, sent: 0, received: 0, outputTokens: 0 },
  cwd: "/w",
};

describe("终端命令 → 人设", () => {
  it("常见命令行编程代理", () => {
    expect(vendorOfCommand("claude")).toBe("claude");
    expect(vendorOfCommand("codex")).toBe("gpt");
    expect(vendorOfCommand("gemini-cli")).toBe("gemini");
    expect(vendorOfCommand("kimi")).toBe("kimi");
    expect(vendorOfCommand("qwen")).toBe("qwen");
    expect(vendorOfCommand("agy")).toBe("gemini");
    expect(vendorOfCommand("opencode")).toBe("other");
    expect(vendorOfCommand("fish")).toBe("other");
    expect(vendorOfCommand(undefined)).toBe("other");
  });
});

describe("终端会话的忙闲", () => {
  it("窗口内有输出算忙，窗口外、死掉的窗格不算", () => {
    expect(sessionBusy(info([pane({ id: "a", lastOutputAt: NOW - 2_000 })]), NOW)).toBe(true);
    expect(sessionBusy(info([pane({ id: "a", lastOutputAt: NOW - BUSY_WINDOW_MS - 1 })]), NOW)).toBe(false);
    expect(sessionBusy(info([pane({ id: "a", alive: false, lastOutputAt: NOW })]), NOW)).toBe(false);
  });

  it("代表窗格：有命令在跑的优先，其次最近输出", () => {
    const panes = [
      pane({ id: "a", lastOutputAt: NOW - 100 }),
      pane({ id: "b", foreground: "claude", running: true, lastOutputAt: NOW - 50_000 }),
      pane({ id: "c", foreground: "codex", running: true, lastOutputAt: NOW - 1_000 }),
    ];
    expect(leadingPane(info(panes))?.id).toBe("c");
  });
});

describe("办公室成员改写", () => {
  it("跑着 claude 但没认出模型：按命令给 Claude 人设、在干活、当前动作是它，不带「一轮结束」", () => {
    const member = terminalMember(
      blankMember,
      info([pane({ id: "a", foreground: "claude", running: true, lastOutputAt: NOW - 1_000, agent: { command: "claude", running: true } })]),
      NOW,
    );
    expect(member.vendor).toBe("claude");
    expect(member.busy).toBe(true);
    expect(member.current).toMatchObject({ kind: "tool", category: "shell", tool: "claude", label: "claude 运行中" });
    expect(member.lastTurn).toBeUndefined();
    expect(member.terminal).toEqual({ foreground: "claude", running: true, panes: 1, agent: { command: "claude", model: undefined, running: true } });
    expect(member.lastActiveAt).toBe(NOW - 1_000);
  });

  it("认出模型：人设、档位、推理强度按模型；当前动作写模型", () => {
    const sonnet = terminalMember(
      blankMember,
      info([pane({ id: "a", foreground: "claude", running: true, lastOutputAt: NOW - 1_000, agent: { command: "claude", model: "Sonnet 5.5", effort: "high", running: true } })]),
      NOW,
    );
    expect([sonnet.vendor, sonnet.tier, sonnet.model, sonnet.reasoningEffort]).toEqual(["claude", "fast", "Sonnet 5.5", "high"]);
    expect(sonnet.current?.label).toBe("claude · Sonnet 5.5 运行中");
    // agy 里选了 Claude 模型：人设跟模型走，不跟命令走
    const agyClaude = terminalMember(
      blankMember,
      info([pane({ id: "a", foreground: "agy", running: true, agent: { command: "agy", model: "Claude Opus 5.5", running: true } })]),
      NOW,
    );
    expect([agyClaude.vendor, agyClaude.tier]).toEqual(["claude", "flagship"]);
    const codex = terminalMember(
      blankMember,
      info([pane({ id: "a", foreground: "codex", running: true, agent: { command: "codex", model: "GPT-6.2-Sol", running: true } })]),
      NOW,
    );
    expect([codex.vendor, codex.tier]).toEqual(["gpt", "flagship"]);
  });

  it("回到提示符：仍按最近跑过的代理与模型给人设，但空闲、没有当前动作", () => {
    const member = terminalMember(
      blankMember,
      info([pane({ id: "a", lastOutputAt: NOW - 60_000, agent: { command: "codex", model: "GPT-6.2-Sol", running: false } })]),
      NOW,
    );
    expect([member.vendor, member.busy, member.current, member.model]).toEqual(["gpt", false, undefined, "GPT-6.2-Sol"]);
  });

  it("从没跑过代理：兜帽旅人", () => {
    const member = terminalMember(blankMember, info([pane({ id: "a", lastOutputAt: NOW - 60_000 })]), NOW);
    expect(member.vendor).toBe("other");
    expect(member.busy).toBe(false);
    expect(member.current).toBeUndefined();
    expect(member.model).toBe("fish");
  });

  it("多个窗格：正在跑的代理优先于别的窗格跑过的", () => {
    const member = terminalMember(
      blankMember,
      info([
        pane({ id: "a", lastOutputAt: NOW - 100, agent: { command: "claude", model: "Opus 5.5", running: false } }),
        pane({ id: "b", foreground: "agy", running: true, lastOutputAt: NOW - 5_000, agent: { command: "agy", model: "Gemini 4 Neon", running: true } }),
      ]),
      NOW,
    );
    expect(member.vendor).toBe("gemini");
  });

  it("手动指定的人设保留", () => {
    const pinned: OfficeMember = { ...blankMember, vendor: "kimi", overridden: { role: false, vendor: true, tier: false } };
    const member = terminalMember(pinned, info([pane({ id: "a", foreground: "claude", running: true, agent: { command: "claude", running: true } })]), NOW);
    expect(member.vendor).toBe("kimi");
    expect(member.detected?.vendor).toBe("claude");
  });
});

describe("共享办公室选人", () => {
  it("终端会话：原生列表里没在跑、很久没更新，也按终端输出算在跑 / 最近活跃", () => {
    const state = {
      ids: ["term", "old-term", "chat"],
      byId: {
        term: { updatedAt: NOW - 5 * 86_400_000 },
        "old-term": { updatedAt: NOW - 5 * 86_400_000 },
        chat: { updatedAt: NOW - 3_600_000 },
      },
    };
    const terminals = terminalActivity(
      {
        loaded: true,
        byId: new Map([
          ["term", { id: "term", cwd: "/w", createdAt: NOW - 5 * 86_400_000, panes: [pane({ id: "a", lastOutputAt: NOW - 1_000 })] }],
          ["old-term", { id: "old-term", cwd: "/w", createdAt: NOW - 5 * 86_400_000, panes: [] }],
        ]),
      },
      NOW,
    );
    expect(pickSolo(state, new Set(), NOW, terminals).ids).toEqual(["term", "chat"]);
  });

  it("没有终端标记的空白会话仍然不入选，有标记的入选", () => {
    const state = { ids: ["blank", "term"], byId: { blank: { blank: true, updatedAt: NOW }, term: { blank: true, updatedAt: NOW } } };
    const terminals = new Map([["term", { busy: false, at: NOW }]]);
    expect(pickSolo(state, new Set(), NOW, terminals).ids).toEqual(["term"]);
  });
});
