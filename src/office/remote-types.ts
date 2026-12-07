/**
 * 办公室 Remote 服务 `dshOffice`（宿主 agent-office.ts 的 OfficeRemote）的参数、返回值与错误码。
 * 只有类型，宿主与浏览器共用。
 *
 * 失败一律以 Remote 错误返回（浏览器拿到 `{ ok: false, error }`，按 `error.code` 区分）；
 * 成功时的值是原 HTTP 响应体去掉 `ok`，轮询类方法另带 `etag`，与已知 etag 相同时只回
 * `{ notModified: true, etag }`。
 */
import type { RemoteResult } from "@deepseek-ai/dsh-typert-protocol";
import type { OfficeMember, OfficeSnapshot, RoleKind, Tier, Vendor } from "./types.ts";

declare module "@deepseek-ai/dsh-typert-protocol" {
  interface RemoteErrorDetailsMap {
    /** 参数不合法（缺 lead / member、模型选择不合法、模型不可用等）。 */
    "dshOffice/bad-request": Record<string, never>;
    /** 找不到会话（快照的组长、换模型的成员）。 */
    "dshOffice/not-found": Record<string, never>;
    /** 成员会话正被恢复（写入权被别处持有），稍后再试。 */
    "dshOffice/busy": Record<string, never>;
    /** 依赖的宿主服务（LLM、会话存储）不在线。 */
    "dshOffice/unavailable": Record<string, never>;
  }
}

/** 带 ETag 的轮询结果：与浏览器已知的相同时只回 etag。 */
export type Tagged<T> =
  | { readonly notModified: true; readonly etag: string }
  | ({ readonly notModified: false; readonly etag: string } & T);

/** 团队列表的一项。 */
export interface OfficeTeam {
  readonly leadId: string;
  readonly title?: string | undefined;
  readonly cwd?: string | undefined;
  readonly members: number;
  /** 名册：正式组员的会话 id（不在名册里的子会话是临时派的子代理）。 */
  readonly memberIds: readonly string[];
  /** 单位 → 厂商（编队头像用）：组长取自身摘要，组员只取已缓存的摘要（不为此多读）。 */
  readonly vendors: Readonly<Record<string, Vendor>>;
  readonly lastActiveAt?: number | undefined;
  /** 组建时间：最早一名成员的加入时间（同文件夹多个团队时按它排「第 N 队」）。 */
  readonly formedAt: number;
}

/** 老板办公室一名组长的判定事实。 */
export interface LeadFacts {
  readonly member: OfficeMember;
  readonly leadWaiting: boolean;
  readonly memberIds: readonly string[];
  readonly membersRunning: boolean;
  /** 自己没在跑、但子代理在跑的单位（组长与组员，宿主按内存里的会话判定）。 */
  readonly delegatingIds?: readonly string[] | undefined;
  /** 组员 → 厂商（已读到摘要的）。 */
  readonly memberVendors?: Readonly<Record<string, Vendor>> | undefined;
}

/** 成员的手动指定；字段缺省 = 自动识别。 */
export interface OfficeOverride {
  role?: RoleKind;
  vendor?: Vendor;
  tier?: Tier;
}

/** 改手动指定：字段为 null = 恢复自动，缺省 = 不改。 */
export interface OverrideInput {
  readonly member: string;
  readonly role?: RoleKind | null;
  readonly vendor?: Vendor | null;
  readonly tier?: Tier | null;
}

/** 一家供应商的模型（读取失败时带 error）。 */
export interface CatalogGroup {
  readonly provider: string;
  readonly name: string;
  readonly models: readonly { id: string; name: string }[];
  readonly error?: string;
}

export interface ModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

/** 换模型：reasoningEffort 缺省或 null = 用模型默认。 */
export interface SetModelInput {
  readonly member: string;
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string | null;
}

export type ModelsResult =
  | { readonly groups: readonly CatalogGroup[] }
  | { readonly efforts: readonly { id: string; name: string }[]; readonly defaultEffort?: string | undefined };

export type SnapshotResult = Tagged<{ readonly snapshot: OfficeSnapshot }>;
export type SoloResult = Tagged<{ readonly members: readonly OfficeMember[] }>;
export type LeadsResult = Tagged<{ readonly leads: readonly LeadFacts[] }>;

export interface OfficeRemoteApi {
  /** 团队快照（组长 + 名册成员）。known：上次的 etag。 */
  snapshot(lead: string, known: string | null, signal?: AbortSignal): Promise<RemoteResult<SnapshotResult>>;
  /** 组建过团队的会话，最近活跃的在前。 */
  teams(signal?: AbortSignal): Promise<RemoteResult<{ readonly teams: readonly OfficeTeam[] }>>;
  /** 共享办公室入选者的详情（最多 40 个）。 */
  solo(ids: readonly string[], known: string | null, signal?: AbortSignal): Promise<RemoteResult<SoloResult>>;
  /** 老板办公室组长的判定事实（最多 24 个）。 */
  leads(ids: readonly string[], known: string | null, signal?: AbortSignal): Promise<RemoteResult<LeadsResult>>;
  setOverride(input: OverrideInput, signal?: AbortSignal): Promise<RemoteResult<{ readonly override: OfficeOverride | null }>>;
  /** provider、model 都给时返回该模型的推理强度，否则返回分组的模型目录。 */
  models(provider: string | null, model: string | null, signal?: AbortSignal): Promise<RemoteResult<ModelsResult>>;
  setModel(input: SetModelInput, signal?: AbortSignal): Promise<RemoteResult<{ readonly selected: ModelSelection }>>;
}
