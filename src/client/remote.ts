/**
 * 浏览器侧调用宿主 Remote 服务：挂载手写的描述（`../remote/contribution.ts`），并提供
 * 「订阅一个推送流、断线自动重连」的小工具。
 */

import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-api-gateway/client";
import type { RemoteResult, RemoteStreamHandle } from "@deepseek-ai/dsh-typert-protocol";
import { contribution, NS } from "../remote/contribution.ts";
import type { PendingContinue } from "../auto-continue.ts";
import type { ProviderKind, VisibleUsage } from "../usage-api.ts";
import type { TerminalLayout } from "../terminal/layout.ts";
import type {
  ClientMessage,
  ServerMessage,
  TerminalConfigResponse,
  TerminalLayoutResponse,
  TerminalSessionInfo,
} from "../terminal/protocol.ts";

declare module "@deepseek-ai/dsh-typert-protocol" {
  interface TypertRemoteNamespaceMap {
    dshAutoContinue: {
      watch(signal?: AbortSignal): RemoteStreamHandle<Record<string, PendingContinue>, never>;
      cancel(sessionId: string, signal?: AbortSignal): Promise<RemoteResult<boolean>>;
      continueNow(sessionId: string, signal?: AbortSignal): Promise<RemoteResult<boolean>>;
    };
    dshTerminal: {
      watch(signal?: AbortSignal): RemoteStreamHandle<TerminalSessionInfo[], never>;
      config(signal?: AbortSignal): Promise<RemoteResult<TerminalConfigResponse>>;
      layout(sessionId: string, signal?: AbortSignal): Promise<RemoteResult<TerminalLayoutResponse>>;
      saveLayout(sessionId: string, layout: TerminalLayout, signal?: AbortSignal): Promise<RemoteResult<void>>;
      create(target: { workspaceId?: string; cwd?: string }, signal?: AbortSignal): Promise<RemoteResult<string>>;
      forget(sessionId: string, signal?: AbortSignal): Promise<RemoteResult<boolean>>;
      attach(
        sessionId: string,
        paneId: string,
        from: string | null,
        cols: number,
        rows: number,
        signal?: AbortSignal,
      ): RemoteStreamHandle<ServerMessage, ClientMessage>;
    };
    dshUsage: {
      watch(signal?: AbortSignal): RemoteStreamHandle<VisibleUsage, never>;
      providerStatus(kind: ProviderKind, signal?: AbortSignal): Promise<RemoteResult<unknown>>;
    };
    // dshOffice：办公室（类型见 ../office/remote-types.ts）
    dshOffice: import("../office/remote-types.ts").OfficeRemoteApi;
    dshMemo: {
      read(signal?: AbortSignal): Promise<RemoteResult<string>>;
      write(memo: string, signal?: AbortSignal): Promise<RemoteResult<string>>;
    };
  }
}

type RemoteApi = Context["remote"];
type Namespace = (typeof NS)[keyof typeof NS];

/**
 * 每个命名空间各自的可用 Remote：宿主对应插件在线时才有（浏览器要在注入了 `remote.<命名空间>`
 * 的上下文里才能访问它）。某个宿主插件被关掉只影响它自己。
 */
const available = new Map<Namespace, RemoteApi>();
const ready = new Set<() => void>();

/** 某命名空间当前可用的 Remote（宿主插件不在线时为 undefined）。 */
export function remoteApi(ns: Namespace): RemoteApi | undefined {
  return available.get(ns);
}

/** 挂载 dsh-config 的 Remote 描述，并为每个命名空间注入一次；返回卸载函数。 */
export async function mountRemote(ctx: Context): Promise<() => Promise<void>> {
  const unmount = await ctx.remote.$mount(contribution);
  const forks = Object.values(NS).map((ns) =>
    ctx.inject([`remote.${ns}`] as never, (scoped: Context) => {
      available.set(ns, scoped.remote);
      for (const wake of [...ready]) wake();
      scoped.effect(() => () => {
        if (available.get(ns) === scoped.remote) available.delete(ns);
      }, `dsh-config: remote ${ns}`);
    }),
  );
  return async () => {
    for (const fork of forks) await fork.dispose();
    await unmount();
  };
}

function whenReady(ns: Namespace, signal: AbortSignal): Promise<RemoteApi | undefined> {
  const now = available.get(ns);
  if (now !== undefined) return Promise.resolve(now);
  return new Promise((resolve) => {
    const wake = () => {
      const api = available.get(ns);
      if (api === undefined && !signal.aborted) return;
      ready.delete(wake);
      signal.removeEventListener("abort", wake);
      resolve(api);
    };
    ready.add(wake);
    signal.addEventListener("abort", wake, { once: true });
  });
}

/**
 * 订阅一个「每次变化推一份完整值」的宿主流：连接断了由网关重连；宿主插件重载、流被终止时
 * 隔几秒重新订阅。返回取消订阅的函数。
 */
export function subscribe<T>(
  ns: Namespace,
  name: string,
  open: (api: RemoteApi, signal: AbortSignal) => AsyncIterable<T>,
  onValue: (value: T) => void,
): () => void {
  const lifetime = new AbortController();
  void (async () => {
    while (!lifetime.signal.aborted) {
      const api = await whenReady(ns, lifetime.signal);
      if (api === undefined) return;
      const stream = api.$stream<T>({
        name: `dsh-config ${name}`,
        open: (signal) => open(api, signal),
        ended: () => new Error(`dsh-config ${name} 流结束`),
      });
      const stop = () => void stream.dispose();
      lifetime.signal.addEventListener("abort", stop, { once: true });
      try {
        for await (const item of stream) {
          item.accept();
          onValue(item.value);
        }
      } catch (error) {
        // 宿主重载或拒绝：稍后重订
        console.warn(`[dsh-config] ${name} 订阅中断，稍后重试：`, error);
      } finally {
        lifetime.signal.removeEventListener("abort", stop);
      }
      if (lifetime.signal.aborted) return;
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
  })();
  return () => lifetime.abort();
}
