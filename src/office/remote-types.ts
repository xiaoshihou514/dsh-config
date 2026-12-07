/** 办公室 Remote 服务（宿主 agent-office.ts 的 OfficeRemote）在浏览器侧的类型。由办公室改造时补全。 */
import type { RemoteResult } from "@deepseek-ai/dsh-typert-protocol";

export interface OfficeRemoteApi {
  snapshot(lead: string, known: string | null, signal?: AbortSignal): Promise<RemoteResult<unknown>>;
  teams(signal?: AbortSignal): Promise<RemoteResult<unknown>>;
  solo(ids: readonly string[], known: string | null, signal?: AbortSignal): Promise<RemoteResult<unknown>>;
  leads(ids: readonly string[], known: string | null, signal?: AbortSignal): Promise<RemoteResult<unknown>>;
  setOverride(input: unknown, signal?: AbortSignal): Promise<RemoteResult<unknown>>;
  models(provider: string | null, model: string | null, signal?: AbortSignal): Promise<RemoteResult<unknown>>;
  setModel(input: unknown, signal?: AbortSignal): Promise<RemoteResult<unknown>>;
}
