/**
 * 窗格数据通道：经 Remote 双工流 dshTerminal.attach 接上宿主的窗格（在主 bundle 里，因为只有这里
 * 拿得到 Remote；按需加载的 xterm 视图只拿到这个接口）。连接断了由网关重连，宿主插件重载后
 * 隔一秒重新接；每次接上宿主都先发一帧快照。
 */

import type { RemoteStreamHandle } from "@deepseek-ai/dsh-typert-protocol";
import type { PaneTransport } from "../../terminal-view/index.ts";
import type { ClientMessage, ServerMessage } from "../../terminal/protocol.ts";
import { NS } from "../../remote/contribution.ts";
import { remoteApi } from "../remote.ts";

export const paneTransport: PaneTransport = {
  open(params, onMessage, onFatal) {
    const lifetime = new AbortController();
    let handle: RemoteStreamHandle<ServerMessage, ClientMessage> | undefined;
    let from = params.from;
    let size = { cols: params.cols, rows: params.rows };
    void (async () => {
      while (!lifetime.signal.aborted) {
        const api = remoteApi(NS.terminal);
        if (api === undefined) {
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          continue;
        }
        const stream = api.$stream<ServerMessage>({
          name: `dsh-config terminal ${params.paneId}`,
          open: (signal) => {
            handle = api.dshTerminal.attach(params.sessionId, params.paneId, from, size.cols, size.rows, signal);
            from = null;
            return handle;
          },
          ended: () => new Error("终端窗格流结束"),
        });
        const stop = () => void stream.dispose();
        lifetime.signal.addEventListener("abort", stop, { once: true });
        let exited = false;
        try {
          for await (const item of stream) {
            if (item.value.t === "snap") item.accept();
            if (item.value.t === "exit") exited = true;
            onMessage(item.value);
          }
        } catch (error) {
          const code = (error as { code?: unknown }).code;
          if (code === "dshTerminal/not-terminal") {
            onFatal(`终端连接被拒绝（${(error as Error).message}）`);
            return;
          }
        } finally {
          lifetime.signal.removeEventListener("abort", stop);
          handle = undefined;
        }
        if (exited || lifetime.signal.aborted) return;
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    })();
    return {
      send(message) {
        if (message.t === "r") size = { cols: message.cols, rows: message.rows };
        try {
          handle?.send(message);
        } catch {
          // 流正在重连：丢掉这一条（重连后宿主发整屏快照）
        }
      },
      close() {
        lifetime.abort();
      },
    };
  },
};
