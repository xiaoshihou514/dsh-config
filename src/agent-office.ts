/**
 * 智能体办公室（宿主半侧）：Remote 服务 `dshOffice`（{@link OfficeRemote}，只给本机所有者）。
 *
 * - `snapshot(lead, known)`：从 Lead 与各成员会话推导 {@link OfficeSnapshot}。已加载的会话读内存
 *   （最新），未加载的读持久化存储（按存储版本缓存摘要）。带 etag，浏览器轮询时把上次的 etag
 *   作为 known 传回，未变化只回 `{ notModified: true, etag }`；找不到组长报 `dshOffice/not-found`。
 * - `setOverride(input)`：手动指定成员的岗位 / 人设 / 档位（自动识别不准时用），持久化在
 *   `$DSH_HOME/dsh-config/office-overrides.json`，按成员会话 id 记。
 * - `teams()`：组建过团队的会话（Lead），按最近活跃排序；同一文件夹可以有多个团队（各自独立，
 *   前端用组长会话标题区分），供全屏办公室切换项目。
 * - `models(provider, model)`、`setModel(input)`：手动给成员换模型（见 `office/member-model.ts`）。
 * - `solo(ids, known)`：共享办公室的单智能体（浏览器按会话列表选好入选者，这里只处理传入的几个，
 *   按存储版本缓存摘要）。带 etag，同上。
 * - `leads(ids, known)`：老板办公室的组长（浏览器按会话列表挑出 24 小时内活跃的团队，这里只处理
 *   传入的组长及其组员，摘要按存储版本缓存），给出判定「汇报 / 出错 / 等组员」所需的事实。带 etag。
 *
 * 参数、返回值与错误码见 `office/remote-types.ts`。另有 HTTP 路由
 * `GET /api/dsh-config/office-scene.js`（连接层精确路由，只给本机所有者）：按需加载的 three.js 体素场景（ESM，浏览器动态 import），
 * 带 ETag（文件修改时间），浏览器协商缓存；重建后刷新即可生效。
 */

import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@deepseek-ai/cordis";
import { Remote, RemoteError, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import {
  assembleSnapshot,
  digestSession,
  finishDigest,
  foldDigest,
  initDigest,
  type DigestState,
  memberFromDigest,
  type LooseEvent,
  type SessionDigest,
} from "./office/derive.ts";
import { ROLE_LABEL, TIER_LABEL, VENDOR_LABEL, vendorOf } from "./office/classify.ts";
import { createMemberModel } from "./office/member-model.ts";
import type {
  LeadFacts,
  LeadsResult,
  ModelsResult,
  ModelSelection,
  OfficeOverride as Override,
  OfficeTeam,
  OverrideInput,
  SetModelInput,
  SnapshotResult,
  SoloResult,
} from "./office/remote-types.ts";
import type { OfficeMember, OfficeSnapshot } from "./office/types.ts";
import { NS } from "./remote/contribution.ts";
import { ownerOnly } from "./remote/owner.ts";
import { registerScript } from "./remote/script-route.ts";
import { repairStaleBlankCache, type CacheRepairServices } from "./office/cache-repair.ts";

export const name = "dsh-config-agent-office";
export const inject = ["sessions", "sessionPersistence", "connection"];

/** 会话投影：办公室摘要的折叠状态（只在宿主内用，不下发浏览器：状态可达数百 KB，每条事件都推会很费）。 */
const DIGEST_PROJECTION = "dshConfigOfficeDigest";

interface DigestProjectionState {
  /** 还要跳过的 fork 继承前缀条数（摘要只看会话自有事件）。 */
  readonly skip: number;
  readonly digest: DigestState;
}

const digestProjectionDefinition = {
  key: DIGEST_PROJECTION,
  // 状态是本插件自己写出的纯 JSON；只做最基本的形状检查
  stateSchema: {
    parse(value: unknown): DigestProjectionState {
      const v = value as Partial<DigestProjectionState> | null;
      if (v === null || typeof v !== "object" || typeof v.skip !== "number" || typeof v.digest !== "object" || v.digest === null) {
        throw new Error("办公室摘要投影状态无效");
      }
      return v as DigestProjectionState;
    },
  },
  init(header: { id: string; origin?: string; parentSession?: string }, inheritedEventCount: number): DigestProjectionState {
    return {
      skip: Number(inheritedEventCount) || 0,
      digest: initDigest(header.id, header.origin === "subagent" ? header.parentSession : undefined),
    };
  },
  apply(state: DigestProjectionState, event: LooseEvent): DigestProjectionState {
    if (state.skip > 0) return { ...state, skip: state.skip - 1 };
    const digest = foldDigest(state.digest, event);
    return digest === state.digest ? state : { ...state, digest };
  },
  // 状态含义变了就加一，旧缓存重算。2：名册改从 subagent/catalog + 团队模式得出；3：收工通知、回合结束原因、工具描述跟上 0.3.0
  stateVersion: 3,
};

/** 老板办公室一次最多处理的组长数。 */
const LEADS_LIMIT = 24;
/** 共享办公室一次最多处理的会话数（浏览器端截断到 24 人，这里留余量）。 */
const SOLO_LIMIT = 40;
/** 会话 id 的长度上限。 */
const ID_MAX = 200;

function overridesFile(): string {
  return join(process.env.DSH_HOME?.trim() || join(homedir(), ".dsh"), "dsh-config", "office-overrides.json");
}

/** 套用手动指定，并在 `detected` 里留下自动识别的结果供界面显示。 */
export function applyOverrides(snapshot: OfficeSnapshot, overrides: Readonly<Record<string, Override>>): OfficeSnapshot {
  return {
    ...snapshot,
    members: snapshot.members.map((member): OfficeMember => {
      const o = overrides[member.id];
      const detected = { vendor: member.vendor, tier: member.tier, roleKind: member.roleKind };
      if (o === undefined) return { ...member, detected };
      return {
        ...member,
        vendor: o.vendor ?? member.vendor,
        tier: o.tier ?? member.tier,
        // 组长的岗位固定
        roleKind: member.role === "lead" ? "lead" : (o.role ?? member.roleKind),
        detected,
        overridden: { role: o.role !== undefined && member.role !== "lead", vendor: o.vendor !== undefined, tier: o.tier !== undefined },
      };
    }),
  };
}

/** 宿主内存中的会话（只用到这几个成员）。 */
interface LiveSession {
  readonly id: string;
  readonly seq: number;
  readonly header: { readonly cwd?: string; readonly parentSession?: string; readonly origin?: string };
  readonly inheritedEventCount: number;
  ownEvents(): readonly LooseEvent[];
}

interface ReadHandle {
  readonly header: { readonly cwd?: string; readonly parentSession?: string; readonly origin?: string };
  readonly inheritedEventCount: number;
  read(): Promise<{ readonly events: readonly LooseEvent[] }>;
  close(): Promise<void>;
}

interface PersistenceLike {
  stat(id: string): Promise<{ readonly revision: unknown; readonly eventCount?: number } | undefined>;
  open(id: string, access: "read"): Promise<ReadHandle>;
  list(): Promise<readonly { readonly header: { readonly id: string; readonly cwd?: string; readonly parentSession?: string; readonly origin?: string } }[]>;
}

interface SessionsLike {
  get(id: string): LiveSession | undefined;
  /** 内存里的全部会话（正在跑的子代理一定在内存里）。 */
  list?(): readonly LiveSession[];
}

interface CachedDigest {
  readonly key: string;
  readonly digest: SessionDigest;
  readonly cwd?: string | undefined;
  /** 派生会话（文件头 `origin` 为 "subagent" 子代理或 "side" 旁支对话）：不单独成为单位。 */
  readonly subagent?: boolean | undefined;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    [NS.office]: OfficeRemote;
  }
}

/** OfficeRemote 背后的实现（apply 里组装；参数来自线上，各自校验）。 */
export interface OfficeBackend {
  snapshot(lead: unknown, known: unknown): Promise<SnapshotResult>;
  teams(): Promise<{ teams: OfficeTeam[] }>;
  solo(ids: unknown, known: unknown): Promise<SoloResult>;
  leads(ids: unknown, known: unknown): Promise<LeadsResult>;
  setOverride(input: unknown): Promise<{ override: Override | null }>;
  models(provider: unknown, model: unknown): Promise<ModelsResult>;
  setModel(input: unknown): Promise<{ selected: ModelSelection }>;
}

/**
 * 办公室的 Remote 服务 `dshOffice`，只给本机所有者。参数名与 `remote/contribution.ts` 登记的一致
 * （网关从源码推断），浏览器侧类型见 `office/remote-types.ts` 的 OfficeRemoteApi。
 */
export class OfficeRemote extends TypertRemoteService {
  constructor(
    ctx: Context,
    private readonly backend: OfficeBackend,
  ) {
    super(ctx, NS.office);
  }

  @Remote
  async snapshot(lead: string, known: string | null, signal: AbortSignal): Promise<SnapshotResult> {
    signal.throwIfAborted();
    ownerOnly(this.ctx);
    return this.backend.snapshot(lead, known);
  }

  @Remote
  async teams(signal: AbortSignal): Promise<{ teams: OfficeTeam[] }> {
    signal.throwIfAborted();
    ownerOnly(this.ctx);
    return this.backend.teams();
  }

  @Remote
  async solo(ids: readonly string[], known: string | null, signal: AbortSignal): Promise<SoloResult> {
    signal.throwIfAborted();
    ownerOnly(this.ctx);
    return this.backend.solo(ids, known);
  }

  @Remote
  async leads(ids: readonly string[], known: string | null, signal: AbortSignal): Promise<LeadsResult> {
    signal.throwIfAborted();
    ownerOnly(this.ctx);
    return this.backend.leads(ids, known);
  }

  @Remote
  async setOverride(input: OverrideInput, signal: AbortSignal): Promise<{ override: Override | null }> {
    signal.throwIfAborted();
    ownerOnly(this.ctx);
    return this.backend.setOverride(input);
  }

  @Remote
  async models(provider: string | null, model: string | null, signal: AbortSignal): Promise<ModelsResult> {
    signal.throwIfAborted();
    ownerOnly(this.ctx);
    return this.backend.models(provider, model);
  }

  @Remote
  async setModel(input: SetModelInput, signal: AbortSignal): Promise<{ selected: ModelSelection }> {
    signal.throwIfAborted();
    ownerOnly(this.ctx);
    return this.backend.setModel(input);
  }
}

/** 派生会话：子代理与旁支对话。 */
const isDerived = (origin: string | undefined): boolean => origin === "subagent" || origin === "side";

/** 合法的会话 id（非空字符串，不超过 {@link ID_MAX}）。 */
function isId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= ID_MAX;
}

/** 浏览器传来的 id 列表：去空白、去重、丢掉不合法的，截到 limit 个。 */
function idList(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) throw new RemoteError("dshOffice/bad-request", "ids 应为字符串数组", {});
  const ids = value.flatMap((id) => (typeof id === "string" ? [id.trim()] : [])).filter(isId);
  return [...new Set(ids)].slice(0, limit);
}

export function apply(ctx: Context): void {
  const logger = ctx.logger("dsh-config-agent-office");
  const sessions = (ctx as unknown as { sessions: SessionsLike }).sessions;
  const persistence = (ctx as unknown as { sessionPersistence: PersistenceLike })
    .sessionPersistence;
  const cache = new Map<string, CachedDigest>();
  // 被旧版摘要投影拖累、停在「空白」的会话列表缓存：重算一遍，让会话回到侧边栏
  // （这几个服务在 DSH 启动时可能晚于本插件就绪，用 inject 等齐）
  const repairListCache = (): void => {
    ctx.inject(["sessions", "sessionQuery", "sessionData", "sessionProjectionCache"] as never, (scoped: Context) => {
      const controller = new AbortController();
      scoped.effect(() => () => controller.abort(), "dsh-config: list cache repair");
      void repairStaleBlankCache(scoped as unknown as CacheRepairServices, controller.signal, (m) => logger.warn(m)).then(
        (ids) => {
          if (ids.length > 0) logger.info("已修复 %d 个被误当成空白的会话：%s", ids.length, ids.join("、"));
        },
        (error: unknown) => logger.warn("检查会话列表缓存失败：%s", String(error)),
      );
    });
  };
  // 办公室摘要的会话投影（DSH 的核心服务；万一没有就退回每次重扫事件）
  let digestProjection: { stateOf(session: unknown): DigestState | undefined } | undefined;
  const projections = (ctx as unknown as { get(name: string): unknown }).get("sessionProjections") as
    | { register(definition: unknown): Promise<{ stateOf(session: unknown): DigestProjectionState; dispose(): unknown }> }
    | undefined;
  if (projections !== undefined) {
    void projections
      .register(digestProjectionDefinition)
      .then((handle) => {
        digestProjection = {
          stateOf: (session) => {
            try {
              return handle.stateOf(session).digest;
            } catch {
              return undefined;
            }
          },
        };
        ctx.effect(() => () => {
          digestProjection = undefined;
          void handle.dispose();
        }, "dsh-config: office digest projection");
        repairListCache();
      })
      .catch((error: unknown) => logger.warn("注册办公室摘要投影失败：%s", String(error)));
  }

  // ---- 手动指定
  let overrides: Record<string, Override> = {};
  let overridesVersion = 0;
  const overridesLoaded = readFile(overridesFile(), "utf8")
    .then((text) => {
      const parsed = JSON.parse(text) as { members?: Record<string, Override> };
      overrides = parsed.members ?? {};
    })
    .catch(() => {});
  let saving: Promise<void> = Promise.resolve();
  const saveOverrides = () => {
    saving = saving.then(async () => {
      const file = overridesFile();
      await mkdir(join(file, ".."), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify({ version: 1, members: overrides }, null, 2));
      await rename(tmp, file);
    }).catch((error) => logger.warn("保存成员指定失败：%s", String(error)));
    return saving;
  };

  /** 读一个会话的摘要；返回缓存键（变化即重算）。读不到返回 undefined。 */
  async function digestOf(
    id: string,
    parentId: string | undefined,
  ): Promise<{ digest: SessionDigest; key: string; cwd?: string | undefined; subagent?: boolean | undefined; loaded: boolean } | undefined> {
    const live = sessions.get(id);
    if (live !== undefined) {
      const key = `live:${live.seq}`;
      const hit = cache.get(id);
      if (hit?.key === key) return { ...hit, loaded: true };
      // 已加载的会话：读会话投影增量折叠好的状态，不再每次重扫全部事件
      const state = digestProjection?.stateOf(live);
      const digest = state !== undefined ? finishDigest(state) : digestSession(id, live.ownEvents(), parentId);
      const entry = { key, digest, cwd: live.header.cwd, subagent: isDerived(live.header.origin) };
      cache.set(id, entry);
      return { ...entry, loaded: true };
    }
    let stat;
    try {
      stat = await persistence.stat(id);
    } catch (error) {
      logger.warn("读取会话 %s 状态失败：%s", id, String(error));
      return undefined;
    }
    if (stat === undefined) return undefined;
    const key = `disk:${String(stat.revision)}:${stat.eventCount ?? ""}`;
    const hit = cache.get(id);
    if (hit?.key === key) return { ...hit, loaded: false };
    let handle: ReadHandle | undefined;
    try {
      handle = await persistence.open(id, "read");
      const { events } = await handle.read();
      const own = events.slice(handle.inheritedEventCount);
      const digest = digestSession(id, own, parentId);
      const entry = { key, digest, cwd: handle.header.cwd, subagent: isDerived(handle.header.origin) };
      cache.set(id, entry);
      return { ...entry, loaded: false };
    } catch (error) {
      logger.warn("读取会话 %s 失败：%s", id, String(error));
      return undefined;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  /**
   * 子代理在跑的单位：遍历内存里有未结束步骤的子代理会话，沿派出链往上找到第一个单位（组长、组员、
   * 单智能体）。只看内存里的会话，不读磁盘。
   */
  async function delegatingUnits(units: ReadonlySet<string>): Promise<Set<string>> {
    const out = new Set<string>();
    for (const live of sessions.list?.() ?? []) {
      if (units.has(live.id) || live.header.origin !== "subagent") continue;
      const result = await digestOf(live.id, live.header.parentSession);
      if (result?.digest.open !== true) continue;
      let id = live.header.parentSession;
      for (let depth = 0; depth < 32 && id !== undefined; depth += 1) {
        if (units.has(id)) {
          out.add(id);
          break;
        }
        const parent = sessions.get(id);
        if (parent === undefined || parent.header.origin !== "subagent") break;
        id = parent.header.parentSession;
      }
    }
    return out;
  }

  /** 给自己没在跑、但子代理在跑的成员标上 delegating，并算作在干活。 */
  function withDelegating(member: OfficeMember, delegating: ReadonlySet<string>): OfficeMember {
    if (!delegating.has(member.id) || member.busy) return member;
    return {
      ...member,
      busy: true,
      delegating: true,
      current: { kind: "tool", category: "wait", label: "子代理在干活", since: Date.now() },
    };
  }

  async function snapshot(leadId: string) {
    const lead = await digestOf(leadId, undefined);
    if (lead === undefined) return undefined;
    const members = new Map<string, SessionDigest>();
    const loaded = new Set<string>();
    const keys = [lead.key];
    if (lead.loaded) loaded.add(leadId);
    await Promise.all(
      lead.digest.team.map(async (entry) => {
        const result = await digestOf(entry.id, leadId);
        if (result === undefined) return;
        members.set(entry.id, result.digest);
        if (result.loaded) loaded.add(entry.id);
      }),
    );
    for (const entry of lead.digest.team) keys.push(cache.get(entry.id)?.key ?? "-");
    const delegating = await delegatingUnits(new Set([leadId, ...lead.digest.team.map((e) => e.id)]));
    await overridesLoaded;
    const etag = `"${hash(`${leadId}|${keys.join("|")}|${[...loaded].sort().join(",")}|d${[...delegating].sort().join(",")}|o${overridesVersion}`)}"`;
    return {
      etag,
      build: () => {
        const assembled = applyOverrides(
          assembleSnapshot({
            leadId,
            lead: lead.digest,
            cwd: lead.cwd,
            members,
            loaded,
            now: Date.now(),
          }),
          overrides,
        );
        return { ...assembled, members: assembled.members.map((m) => withDelegating(m, delegating)) };
      },
    };
  }

  const memberModel = createMemberModel(ctx);

  /** 带日志的失败：业务拒绝（Remote 错误）原样抛出，其余记一笔再抛。 */
  const logged = async <T>(label: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof RemoteError)) logger.warn("%s失败：%s", label, String(error));
      throw error;
    }
  };

  const backend: OfficeBackend = {
    snapshot: (lead, known) =>
      logged("生成办公室快照", async () => {
        if (!isId(lead)) throw new RemoteError("dshOffice/bad-request", "缺少 lead 参数", {});
        const result = await snapshot(lead);
        if (result === undefined) throw new RemoteError("dshOffice/not-found", "找不到该会话", {});
        if (known === result.etag) return { notModified: true, etag: result.etag };
        return { notModified: false, etag: result.etag, snapshot: result.build() };
      }),

    /**
     * 团队列表：有子会话的顶层会话才可能是 Lead；读其日志（按存储版本缓存摘要），
     * 名册非空的就是一个团队。
     */
    teams: () =>
      logged("列出团队", async () => {
        const stored = await persistence.list();
        const parents = new Set<string>();
        for (const { header } of stored)
          if (header.origin === "subagent" && header.parentSession !== undefined) parents.add(header.parentSession);
        const teams: OfficeTeam[] = [];
        await Promise.all(
          [...parents].map(async (id) => {
            const result = await digestOf(id, undefined);
            // 子代理自己再派的人算它的子代理，不另成一队
            if (result === undefined || result.subagent === true || result.digest.team.length === 0) return;
            const memberTimes = result.digest.team.map((m) => cache.get(m.id)?.digest.lastActiveAt ?? m.at);
            teams.push({
              leadId: id,
              title: result.digest.title,
              cwd: result.cwd,
              members: result.digest.team.length + 1,
              memberIds: result.digest.team.map((m) => m.id),
              vendors: Object.fromEntries([
                [id, vendorOf(result.digest.provider, result.digest.model)],
                ...result.digest.team.flatMap((m) => {
                  const d = cache.get(m.id)?.digest;
                  return d?.model === undefined ? [] : [[m.id, vendorOf(d.provider, d.model)] as const];
                }),
              ]),
              lastActiveAt: Math.max(result.digest.lastActiveAt ?? 0, ...memberTimes),
              formedAt: Math.min(...result.digest.team.map((m) => m.at)),
            });
          }),
        );
        // 一个文件夹可以同时有多个团队（各开各的会话），全部列出、互不取代。
        teams.sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0));
        return { teams };
      }),

    setOverride: async (input) => {
      const value = (input !== null && typeof input === "object" ? input : {}) as {
        member?: unknown;
        role?: unknown;
        vendor?: unknown;
        tier?: unknown;
      };
      const member = value.member;
      if (!isId(member)) throw new RemoteError("dshOffice/bad-request", "缺少 member", {});
      // null = 恢复自动；undefined = 不改
      const pick = <T extends string>(field: unknown, allowed: Record<T, string>): T | null | undefined => {
        if (field === undefined) return undefined;
        if (field === null) return null;
        return typeof field === "string" && field in allowed ? (field as T) : undefined;
      };
      const next: Override = { ...overrides[member] };
      const role = pick(value.role, ROLE_LABEL);
      const vendor = pick(value.vendor, VENDOR_LABEL);
      const tier = pick(value.tier, TIER_LABEL);
      if (role === null) delete next.role;
      else if (role !== undefined) next.role = role;
      if (vendor === null) delete next.vendor;
      else if (vendor !== undefined) next.vendor = vendor;
      if (tier === null) delete next.tier;
      else if (tier !== undefined) next.tier = tier;
      await overridesLoaded;
      if (Object.keys(next).length === 0) delete overrides[member];
      else overrides[member] = next;
      overridesVersion += 1;
      await saveOverrides();
      return { override: overrides[member] ?? null };
    },

    /**
     * 共享办公室：入选的单智能体由浏览器从原生会话列表筛好（顶层、非团队、在跑或 24 小时内活跃），
     * 这里只给每个人补模型、当前动作、最近一轮——不枚举会话，不做全量扫描。
     */
    solo: (rawIds, known) =>
      logged("生成共享办公室", async () => {
        const ids = idList(rawIds, SOLO_LIMIT);
        const results = await Promise.all(ids.map(async (id) => ({ id, result: await digestOf(id, undefined) })));
        const delegating = await delegatingUnits(new Set(ids));
        await overridesLoaded;
        const keys = results.map(({ id, result }) => `${id}=${result?.key ?? "-"}${result?.loaded === true ? "+" : ""}`);
        const etag = `"${hash(`solo|${keys.join("|")}|d${[...delegating].sort().join(",")}|o${overridesVersion}`)}"`;
        if (known === etag) return { notModified: true, etag };
        const members = results.flatMap(({ id, result }) => {
          // 子代理不是单智能体：不入座、不来老板办公室（浏览器端判定兜不住父会话不在列表里的情况）
          if (result === undefined || result.subagent === true) return [];
          const title = result.digest.title;
          const member = memberFromDigest(
            result.digest,
            { id, name: title ?? id.slice(0, 8), role: "teammate", description: title, phase: "active", joinedAt: result.digest.firstAt },
            result.loaded,
          );
          return [{ ...member, cwd: result.cwd }];
        });
        const snapshot: OfficeSnapshot = {
          leadId: "",
          generatedAt: Date.now(),
          members,
          interactions: [],
          tasks: [],
          taskSource: "none",
        };
        return {
          notModified: false,
          etag,
          members: applyOverrides(snapshot, overrides).members.map((m) => withDelegating(m, delegating)),
        };
      }),

    /**
     * 老板办公室：入选的组长由浏览器从原生会话列表挑好（24 小时内团队有活动），这里只为它们
     * 读组长与组员的摘要（已加载读内存，未加载按存储版本缓存），给出判定所需的事实——不枚举会话。
     */
    leads: (rawIds, known) =>
      logged("生成老板办公室", async () => {
        const ids = idList(rawIds, LEADS_LIMIT);
        const results = await Promise.all(
          ids.map(async (id) => {
            const lead = await digestOf(id, undefined);
            if (lead === undefined || lead.digest.team.length === 0) return { id, lead: undefined, members: [] };
            const members = await Promise.all(
              lead.digest.team.map(async (entry) => ({ id: entry.id, result: await digestOf(entry.id, id) })),
            );
            return { id, lead, members };
          }),
        );
        const delegating = await delegatingUnits(
          new Set(results.flatMap(({ id, members }) => [id, ...members.map((m) => m.id)])),
        );
        await overridesLoaded;
        const keys = results.map(
          ({ id, lead, members }) =>
            `${id}=${lead?.key ?? "-"}${lead?.loaded === true ? "+" : ""}:${members
              .map((m) => `${m.result?.key ?? "-"}${m.result?.loaded === true ? "+" : ""}`)
              .join(",")}`,
        );
        const etag = `"${hash(`leads|${keys.join("|")}|d${[...delegating].sort().join(",")}|o${overridesVersion}`)}"`;
        if (known === etag) return { notModified: true, etag };
        const leads = results.flatMap(({ id, lead, members }): LeadFacts[] => {
          if (lead === undefined) return [];
          const title = lead.digest.title;
          const member = memberFromDigest(
            lead.digest,
            { id, name: "组长", role: "lead", description: title, phase: "active", joinedAt: lead.digest.firstAt },
            lead.loaded,
          );
          const [withOverride] = applyOverrides(
            { leadId: id, generatedAt: 0, members: [member], interactions: [], tasks: [], taskSource: "none" },
            overrides,
          ).members;
          return [
            {
              member: { ...withDelegating(withOverride!, delegating), cwd: lead.cwd },
              leadWaiting: lead.digest.current?.kind === "waiting",
              memberIds: members.map((m) => m.id),
              memberVendors: Object.fromEntries(
                members.flatMap((m) =>
                  m.result?.digest.model === undefined ? [] : [[m.id, vendorOf(m.result.digest.provider, m.result.digest.model)]],
                ),
              ),
              membersRunning: members.some(
                (m) => delegating.has(m.id) || (m.result !== undefined && m.result.loaded && m.result.digest.open),
              ),
              /** 自己没在跑、但子代理在跑的单位（组长与组员）：浏览器并进在跑判定。 */
              delegatingIds: [id, ...members.map((m) => m.id)].filter((x) => delegating.has(x)),
            },
          ];
        });
        return { notModified: false, etag, leads };
      }),

    models: (provider, model) => logged("读取模型列表", () => memberModel.models(provider, model)),
    setModel: (input) => logged("给成员换模型", () => memberModel.setModel(input)),
  };
  new OfficeRemote(ctx, backend);

  // 按需加载的 three.js 体素场景（浏览器 ESM）
  registerScript(ctx, "office-scene.js", fileURLToPath(new URL("./office-scene.js", import.meta.url)), (m) => logger.warn(m));
}

/** FNV-1a，用于 ETag。 */
function hash(text: string): string {
  let value = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 0x01000193);
  }
  return (value >>> 0).toString(36);
}
