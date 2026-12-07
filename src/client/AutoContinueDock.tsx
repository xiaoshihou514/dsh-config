/**
 * 输入框上方的提示条：这个会话额度用完了、几点自动继续，可以取消或立即继续（宿主见 auto-continue.ts）。
 */

import { useEffect, useState, useSyncExternalStore } from "react";

interface Pending {
  at: number;
  resetAt: number;
  window: "5h" | "weekly" | "unknown";
  reason: string;
}

const ROUTE = "/dsh-config/auto-continue";
let snapshot: Record<string, Pending> = {};
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;

async function refresh(): Promise<void> {
  try {
    const response = await fetch(ROUTE, { cache: "no-store" });
    if (!response.ok) return;
    const body = (await response.json()) as { sessions?: Record<string, Pending> };
    const next = body.sessions ?? {};
    if (JSON.stringify(next) !== JSON.stringify(snapshot)) {
      snapshot = next;
      for (const listener of listeners) listener();
    }
  } catch {
    // 宿主没装这个模块：不显示
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    const loop = () => {
      void refresh().finally(() => {
        if (listeners.size > 0) timer = setTimeout(loop, 15_000);
      });
    };
    loop();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) clearTimeout(timer);
  };
}

async function act(action: "cancel" | "now", sessionId: string): Promise<void> {
  await fetch(`${ROUTE}/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-dsh-config": "auto-continue" },
    body: JSON.stringify({ sessionId }),
  }).catch(() => undefined);
  await refresh();
}

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

/** 「今天 14:02」「明天 09:10」「12月9日 周三 03:07」（测试出口）。 */
export function clockLabel(at: number, now = Date.now()): string {
  const date = new Date(at);
  const hm = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diff = Math.round((day(date) - day(new Date(now))) / 86_400_000);
  if (diff === 0) return `今天 ${hm}`;
  if (diff === 1) return `明天 ${hm}`;
  return `${date.getMonth() + 1}月${date.getDate()}日 周${WEEKDAYS[date.getDay()]} ${hm}`;
}

function remaining(ms: number): string {
  const minutes = Math.max(0, Math.ceil(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  return days > 0 ? `${days}天${hours}小时` : hours > 0 ? `${hours}小时${mins}分` : `${mins}分钟`;
}

const WINDOW_LABEL = { "5h": "5 小时限额", weekly: "周 / 月限额", unknown: "额度" } as const;

export function AutoContinueDock({ sessionId }: { sessionId?: string }) {
  const plan = useSyncExternalStore(subscribe, () => (sessionId === undefined ? undefined : snapshot[sessionId]));
  const [, tick] = useState(0);
  useEffect(() => {
    if (plan === undefined) return;
    const id = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(id);
  }, [plan]);
  if (plan === undefined || sessionId === undefined) return null;
  const button = {
    padding: "2px 10px",
    border: "0.5px solid var(--dsw-alias-border-l3)",
    borderRadius: 6,
    background: "var(--dsw-alias-button-elevated-fill)",
    color: "var(--dsw-alias-label-primary)",
    font: "inherit",
    cursor: "pointer",
  } as const;
  return (
    <div
      role="status"
      title={plan.reason}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 10,
        margin: "0 auto 8px",
        padding: "8px 12px",
        width: "var(--dsh-chat-content-width, 100%)",
        maxWidth: "100%",
        boxSizing: "border-box",
        borderRadius: 10,
        border: "0.5px solid var(--dsw-alias-border-l2)",
        background: "var(--dsw-alias-bg-layer-2)",
        color: "var(--dsw-alias-label-secondary)",
        fontSize: 13,
      }}
    >
      <span aria-hidden="true">⏳</span>
      <span style={{ flex: 1, minWidth: 0 }}>
        {WINDOW_LABEL[plan.window]}用完了，将在 <b style={{ color: "var(--dsw-alias-label-primary)" }}>{clockLabel(plan.at)}</b>
        （{remaining(plan.at - Date.now())}后）自动继续
      </span>
      <button type="button" style={button} onClick={() => void act("now", sessionId)}>
        立即继续
      </button>
      <button type="button" style={button} onClick={() => void act("cancel", sessionId)}>
        取消
      </button>
    </div>
  );
}
