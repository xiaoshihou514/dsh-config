/**
 * 修复过期的会话列表缓存。
 *
 * 侧边栏对没加载的会话只看 DSH 的投影缓存；缓存停在「还没发过消息」的时候，会话会被当成空白而隐藏
 * （2026-12-07 至 12-24 之间，办公室摘要投影的状态里带 undefined，缓存一直写不进去）。
 * 这里把缓存里标着空白、又没加载的会话按日志重算一遍，确实有内容的写回缓存。只读日志，不改会话。
 */

interface Header {
  readonly id: string;
  readonly origin?: string | undefined;
}

interface States {
  readonly states: Readonly<Record<string, unknown>>;
}

interface SessionDataView {
  readonly header: Header;
  readonly inheritedEventCount: number;
  getStates(keys?: readonly string[]): States;
}

export interface CacheRepairServices {
  readonly sessions: { get(id: string): unknown };
  readonly sessionQuery: { listSessions(): Promise<readonly { header: Header }[]> };
  readonly sessionData: {
    getStatesFromCache(header: Header, keys?: readonly string[]): States | undefined;
    open(id: string, options: { mode: "read"; signal?: AbortSignal }): Promise<SessionDataView>;
  };
  readonly sessionProjectionCache: { write(session: unknown): Promise<void> };
}

const KEY = "sessionListMetadata";

const isBlank = (states: States | undefined): boolean => (states?.states[KEY] as { blank?: unknown } | undefined)?.blank === true;

/** 返回修好的会话 id；单个会话失败只记日志。 */
export async function repairStaleBlankCache(services: CacheRepairServices, signal: AbortSignal, warn: (message: string) => void): Promise<string[]> {
  const { sessions, sessionQuery, sessionData, sessionProjectionCache } = services;
  const repaired: string[] = [];
  for (const { header } of await sessionQuery.listSessions()) {
    if (signal.aborted) break;
    // 子代理本来就不进侧边栏；已加载的会话由 DSH 自己写缓存
    if (header.origin === "subagent" || header.origin === "side" || sessions.get(header.id) !== undefined) continue;
    if (!isBlank(sessionData.getStatesFromCache(header, [KEY]))) continue;
    try {
      const data = await sessionData.open(header.id, { mode: "read", signal });
      if (isBlank(data.getStates([KEY]))) continue;
      // 读日志期间会话被打开了：交给 DSH 自己写
      if (signal.aborted || sessions.get(header.id) !== undefined) continue;
      await sessionProjectionCache.write({
        id: header.id,
        header: data.header,
        inheritedEventCount: data.inheritedEventCount,
        readonlyView: () => data,
      });
      repaired.push(header.id);
    } catch (error) {
      if (!signal.aborted) warn(`重算会话 ${header.id} 的列表缓存失败：${String(error)}`);
    }
  }
  return repaired;
}
