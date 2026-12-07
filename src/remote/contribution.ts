/**
 * 浏览器侧的 Remote 描述（手写，不用代码生成器）。
 *
 * 宿主侧的服务类用 `@Remote` 标方法，网关从源码推断参数名（SRC 模式）；浏览器侧要挂一份
 * 「严格 codec」的描述才能调用（见 DSH 文档 api-gateway「SRC 回退」）。这里的 codec 只为满足
 * 挂载检查，不在浏览器里解析（参数都是普通 JSON）。
 *
 * 这个文件只有纯数据，宿主与浏览器都能引用；增减宿主方法时同步改这里。
 */

import type { InvocationDescriptor, TypertRemoteContribution } from "@deepseek-ai/dsh-typert-protocol";

const PACKAGE = "dsh-config";

const codec = (name: string) =>
  ({
    mode: "strict",
    typeSymbol: `${PACKAGE}#${name}`,
    create: () => {
      throw new Error("dsh-config: 手写的 codec 不在浏览器里解析");
    },
  }) as const;

function method(
  namespace: string,
  name: string,
  params: readonly string[],
  extra: { stream?: boolean; uplink?: string } = {},
): InvocationDescriptor {
  return {
    id: `${PACKAGE}#${namespace}/${name}`,
    service: namespace,
    namespace,
    method: name,
    invocation: { kind: "direct" },
    parameters: params.map((p) => ({ name: p, wire: p, source: "json", codec: codec(`${namespace}.${name}.${p}`) })),
    cancellation: { parameter: "signal" },
    result: { mode: "src-json" },
    ...(extra.stream ? { mode: "stream" } : {}),
    ...(extra.uplink === undefined ? {} : { uplink: { codec: codec(extra.uplink) } }),
  } as unknown as InvocationDescriptor;
}

export const NS = {
  autoContinue: "dshAutoContinue",
  terminal: "dshTerminal",
  usage: "dshUsage",
  office: "dshOffice",
  memo: "dshMemo",
} as const;

export const contribution: TypertRemoteContribution = {
  package: PACKAGE,
  descriptors: [
    method(NS.autoContinue, "watch", [], { stream: true }),
    method(NS.autoContinue, "cancel", ["sessionId"]),
    method(NS.autoContinue, "continueNow", ["sessionId"]),

    method(NS.terminal, "watch", [], { stream: true }),
    method(NS.terminal, "config", []),
    method(NS.terminal, "layout", ["sessionId"]),
    method(NS.terminal, "saveLayout", ["sessionId", "layout"]),
    method(NS.terminal, "create", ["target"]),
    method(NS.terminal, "forget", ["sessionId"]),
    method(NS.terminal, "attach", ["sessionId", "paneId", "from", "cols", "rows"], { stream: true, uplink: "dshTerminal.input" }),

    method(NS.usage, "watch", [], { stream: true }),
    method(NS.usage, "providerStatus", ["kind"]),

    method(NS.office, "snapshot", ["lead", "known"]),
    method(NS.office, "teams", []),
    method(NS.office, "solo", ["ids", "known"]),
    method(NS.office, "leads", ["ids", "known"]),
    method(NS.office, "setOverride", ["input"]),
    method(NS.office, "models", ["provider", "model"]),
    method(NS.office, "setModel", ["input"]),

    method(NS.memo, "read", []),
    method(NS.memo, "write", ["memo"]),
  ],
};
