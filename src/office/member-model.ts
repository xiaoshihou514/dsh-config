/**
 * 手动给团队成员换模型（宿主侧）。
 *
 * 原生模型选择器对「子智能体会话」整体禁用，宿主的 `selectModel` 远程接口也拒绝子智能体拥有的
 * 会话（而且会顺手把选择存成默认模型）。模型选择本身只是会话里的一条 `model/selection` 事件：
 * 它优先于创建时的 `agentOptions`，下一步起生效，续跑时也沿用。这里直接对成员的 Agent 记一条，
 * 不改默认模型。成员没加载（dsh 重启后还没被组长恢复）时，以写模式打开它的持久化日志追加这条事件：
 * 恢复时原生按事件折叠模型选择，会用上最后一条。写模式独占写入权，会话正被别处持有时会被拒绝，不会冲突。
 *
 * 经办公室 Remote 服务（`dshOffice`，见 agent-office.ts）调用：
 * - `models(null, null)`：已注册的供应商及其模型（分组，失败的供应商带 error）→ `{ groups }`。
 * - `models(provider, model)`：该模型可选的推理强度与默认值 → `{ efforts, defaultEffort? }`。
 * - `setModel({ member, provider, model, reasoningEffort? })`：换模型 → `{ selected }`。
 */

import type { Context } from "@deepseek-ai/cordis";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";
import type { CatalogGroup, ModelSelection, ModelsResult } from "./remote-types.ts";

const CATALOG_TTL_MS = 60_000;

type Selection = ModelSelection;

interface LlmLike {
  listProviders(): { id: string; name: string }[];
  listModels(provider: string): Promise<{ id: string; name: string; description?: string }[]>;
  resolveModelInfo(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ reasoning?: { efforts: readonly { id: string; name: string }[]; defaultEffort?: string } }>;
  resolveCallConfig(config: Selection, signal?: AbortSignal): Promise<unknown>;
}

interface AgentLike {
  readonly id: string;
  readonly model?: { select(selection: Selection): void };
}

interface SessionLike {
  readonly header: { readonly parentSession?: string };
  append(type: string, data: unknown): unknown;
}

interface StoredEvent {
  readonly type: string;
  readonly seq: number;
  readonly time: number;
  readonly data: unknown;
}

interface WriteHandleLike {
  read(): Promise<{ readonly events: readonly StoredEvent[] }>;
  append(events: readonly StoredEvent[]): Promise<void>;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export interface PersistenceLike {
  open(id: string, access: "write"): Promise<WriteHandleLike>;
}

/** 没加载的会话：在持久化日志末尾追加一条模型选择（seq 接在最后一条之后）。 */
export async function appendStoredSelection(persistence: PersistenceLike, id: string, selection: Selection, now = Date.now()): Promise<void> {
  const handle = await persistence.open(id, "write");
  try {
    const { events } = await handle.read();
    const seq = events.length === 0 ? 0 : events[events.length - 1]!.seq + 1;
    await handle.append([{ type: "model/selection", seq, time: now, data: selection }]);
    await handle.flush();
  } finally {
    await handle.close().catch(() => {});
  }
}

export type { CatalogGroup };

/** 校验请求体；不合法返回错误文字。 */
export function parseSelection(input: unknown): { member: string; selection: Selection } | string {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return "请求体不是对象";
  const value = input as Record<string, unknown>;
  const text = (key: string, max: number): string | undefined => {
    const raw = value[key];
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    return trimmed.length === 0 || trimmed.length > max ? undefined : trimmed;
  };
  const member = text("member", 200);
  const provider = text("provider", 200);
  const model = text("model", 300);
  const effort = text("reasoningEffort", 100);
  if (member === undefined) return "缺少 member";
  if (provider === undefined || model === undefined) return "缺少 provider / model";
  if (value.reasoningEffort !== undefined && value.reasoningEffort !== null && effort === undefined)
    return "reasoningEffort 不合法";
  return { member, selection: { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) } };
}

/** 换模型的两个操作（OfficeRemote 的 models / setModel 委托到这里）；失败抛 Remote 错误。 */
export interface MemberModel {
  models(provider: unknown, model: unknown): Promise<ModelsResult>;
  setModel(input: unknown): Promise<{ selected: Selection }>;
}

export function createMemberModel(ctx: Context): MemberModel {
  const llm = () => ctx.get("llm" as never) as LlmLike | undefined;
  const agents = () => ctx.get("agents" as never) as { get(id: string): AgentLike | undefined } | undefined;
  const sessions = () => ctx.get("sessions" as never) as { get(id: string): SessionLike | undefined } | undefined;
  const persistence = () => ctx.get("sessionPersistence" as never) as PersistenceLike | undefined;
  const requireLlm = (): LlmLike => {
    const service = llm();
    if (service === undefined) throw new RemoteError("dshOffice/unavailable", "LLM 服务不可用", {});
    return service;
  };

  let catalog: { at: number; value: Promise<CatalogGroup[]> } | undefined;
  const loadCatalog = (service: LlmLike): Promise<CatalogGroup[]> => {
    if (catalog !== undefined && Date.now() - catalog.at < CATALOG_TTL_MS) return catalog.value;
    const value = Promise.all(
      service.listProviders().map(async (provider): Promise<CatalogGroup> => {
        try {
          const models = await service.listModels(provider.id);
          return { provider: provider.id, name: provider.name, models: models.map((m) => ({ id: m.id, name: m.name })) };
        } catch (error) {
          return { provider: provider.id, name: provider.name, models: [], error: String(error) };
        }
      }),
    );
    catalog = { at: Date.now(), value };
    value.catch(() => {
      catalog = undefined;
    });
    return value;
  };

  return {
    async models(provider, model) {
      const service = requireLlm();
      if (typeof provider === "string" && typeof model === "string") {
        const info = await service.resolveModelInfo(provider, model);
        return {
          efforts: info.reasoning?.efforts.map((e) => ({ id: e.id, name: e.name })) ?? [],
          defaultEffort: info.reasoning?.defaultEffort,
        };
      }
      return { groups: await loadCatalog(service) };
    },

    async setModel(input) {
      const parsed = parseSelection(input);
      if (typeof parsed === "string") throw new RemoteError("dshOffice/bad-request", parsed, {});
      const { member, selection } = parsed;
      const service = requireLlm();
      try {
        // 线路、推理强度不合法时这里就报错，不写进会话
        await service.resolveCallConfig(selection);
      } catch (error) {
        throw new RemoteError("dshOffice/bad-request", `模型不可用：${error instanceof Error ? error.message : String(error)}`, {});
      }
      const agent = agents()?.get(member);
      if (agent?.model !== undefined) {
        agent.model.select(selection);
        return { selected: selection };
      }
      const session = sessions()?.get(member);
      if (session !== undefined) {
        session.append("model/selection", selection);
        return { selected: selection };
      }
      // 没加载：直接写进它的日志，恢复时生效
      const store = persistence();
      if (store === undefined) throw new RemoteError("dshOffice/unavailable", "会话存储不可用", {});
      try {
        await appendStoredSelection(store, member, selection);
      } catch (error) {
        const name = error instanceof Error ? error.name : "";
        if (/Owned/.test(name)) throw new RemoteError("dshOffice/busy", "这个成员正在被恢复，稍后再试一次", {});
        if (/NotFound/.test(name)) throw new RemoteError("dshOffice/not-found", "找不到这个成员的会话", {});
        throw error;
      }
      return { selected: selection };
    },
  };
}
