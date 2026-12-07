/** Remote 方法的权限：dsh-config 的方法只给本机所有者用（分享观看者等其他身份一律拒绝）。 */

import type { Context } from "@deepseek-ai/cordis";
import { principalOf, RemoteError } from "@deepseek-ai/dsh-typert-protocol";

declare module "@deepseek-ai/dsh-typert-protocol" {
  interface RemoteErrorDetailsMap {
    /** 只有本机所有者能调用 dsh-config 的方法。 */
    "dshConfig/owner-only": Record<string, never>;
  }
}

export function ownerOnly(ctx: Context): void {
  if (principalOf((ctx as unknown as { invocation?: never }).invocation) !== undefined) {
    throw new RemoteError("dshConfig/owner-only", "只有本机所有者能操作", {});
  }
}
