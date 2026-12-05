/** opencode v2 接入：零配置目录兜底与适配器解析。 */

import { describe, expect, it } from "vitest";
import {
  PROVIDER,
  createOpencodeAdapter,
  directoryFromLocation,
  limitFailure,
} from "../src/opencode-provider.ts";

describe("OpenCode 限流识别", () => {
  it("识别 opencode 的 free-limit / rate-limit 错误类型", () => {
    expect(limitFailure({ type: "provider.free-limit", message: "x" })).toBe(
      "provider.free-limit",
    );
    expect(limitFailure({ type: "provider.rate-limit" })).toBe(
      "provider.rate-limit",
    );
    expect(limitFailure({ error: { type: "provider.free-limit" } })).toBe(
      "provider.free-limit",
    );
  });

  it("兜底识别 429 / rate limit 文本", () => {
    expect(limitFailure("Provider request failed with HTTP 429")).toBe(
      "Provider request failed with HTTP 429",
    );
    expect(limitFailure({ message: "Free usage limit reached" })).toBeDefined();
    expect(
      limitFailure({ message: "model_context_window_exceeded" }),
    ).toBeUndefined();
    expect(
      limitFailure({ type: "provider.auth", message: "invalid key" }),
    ).toBeUndefined();
  });
});

describe("OpenCode 工作区目录", () => {
  it("采用 location.get 解析出的规范目录", () => {
    expect(
      directoryFromLocation(
        {
          location: { directory: "/workspace/app" },
          data: {
            directory: "/workspace/app",
            project: {
              id: "prj_app",
              directory: "/workspace/app",
              canonical: "/workspace/app",
            },
          },
        },
        "/tmp/link",
      ),
    ).toBe("/workspace/app");
  });
});

describe("OpenCode v2 适配器", () => {
  it("后端不可达时目录回落内置 free 清单", async () => {
    const models = await createOpencodeAdapter().listModels(PROVIDER);
    expect(models.map((model) => model.id)).toEqual([
      "deepseek-v4.1-flash-free",
      "flint-40b-free",
      "hy4-flash-free",
      "iceman-free",
      "mimo-v2.6-flash-free",
      "nemotron-3.5-lightning-free",
      "nemotron-3.5-super-vl-free",
      "seaglass-alpha-free",
      "subq-savant-1.4-free",
      "tidepool-alpha-free",
      "tinsel-alpha-free",
    ]);
    expect(models.every((model) => model.provider === PROVIDER)).toBe(true);
  });

  it("resolveModel 声明上下文容量、默认输出上限与推理等级", async () => {
    const adapter = createOpencodeAdapter();
    const resolved = await adapter.resolveModel(
      PROVIDER,
      "opencode/deepseek-v4.1-flash-free",
    );
    expect(resolved).toMatchObject({
      provider: PROVIDER,
      id: "opencode/deepseek-v4.1-flash-free",
      context: { contextWindow: 200_000 },
      defaultMaxTokens: 32_000,
    });
    expect(resolved.reasoning?.efforts.map((effort) => effort.id)).toContain(
      "high",
    );
  });
});
