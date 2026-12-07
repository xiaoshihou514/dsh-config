/** 浏览器侧的办公室 Remote 服务 `dshOffice`（宿主 agent-office.ts 的 OfficeRemote）。 */

import type { RemoteResult } from "@deepseek-ai/dsh-typert-protocol";
import type { OfficeRemoteApi } from "../../office/remote-types.ts";
import { NS } from "../../remote/contribution.ts";
import { remoteApi } from "../remote.ts";

/** 办公室服务；宿主插件不在线时抛错（调用方按读取失败处理）。 */
export function officeApi(): OfficeRemoteApi {
  const api = remoteApi(NS.office);
  if (api === undefined) throw new Error("办公室服务未就绪（宿主插件不在线）");
  return api.dshOffice;
}

/** 取出成功值；失败时抛出带宿主错误文字的 Error。 */
export function unwrap<T>(result: RemoteResult<T>): T {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}
