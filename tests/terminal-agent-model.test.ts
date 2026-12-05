import { describe, expect, it } from "vitest";
import { detectAgentModel } from "../src/terminal/agent-model.ts";

/** 2026-12-05 在 120×40 伪终端里实际启动各代理拍下的屏幕（邮箱已替换）。 */
const CLAUDE = `
 ▐▛███▛█   Claude Code v2.1.333
▝▜██████▀  Opus 5.5 with high effort · Claude Team
 ▝▝   ▝▝   ~/Playground/scratch
────────────────────────────────────────────────────────────
❯ Try "refactor <filepath>"
────────────────────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle)
`.split("\n");

const CODEX = `
  >_ OpenAI Codex (v0.174.0)
     ~/Playground/github/dsh
  To get started, describe a task or try one of these commands:
  /model - choose what model and reasoning effort to use
› Ask Codex to do anything
  GPT-6.2-Sol high · ~/Playground/github/dsh
  ← for agents · ? for shortcuts
`.split("\n");

const AGY = `
      ▄▀▀▄        Antigravity CLI 1.5.24
     ▀▀▀▀▀▀       user@example.com (Google AI Ultra)
    ▀▀▀▀▀▀▀▀      Gemini 4 Neon (High)
   ▄▀▀    ▀▀▄     ~/Playground/github/dsh
> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)
? for shortcuts                                                auto · Gemini 4 Neon · high
`.split("\n");

describe("从屏幕认模型", () => {
  it("Claude Code：信息框里的模型与推理强度", () => {
    expect(detectAgentModel("claude", CLAUDE)).toEqual({ model: "Opus 5.5", effort: "high" });
  });

  it("Claude Code：换模型后以最新的「Set model to」为准", () => {
    const lines = [...CLAUDE, "> /model", "  ⎿  Set model to Sonnet 5.5 (claude-sonnet-5-5)"];
    expect(detectAgentModel("claude", lines)).toEqual({ model: "Sonnet 5.5", effort: undefined });
  });

  it("Claude Code：对话里随口提到模型名不算", () => {
    expect(detectAgentModel("claude", ["⏺ 我觉得 Opus 5.5 比 Sonnet 强"])).toBeNull();
  });

  it("Codex：底部状态行；旧版信息框的 model:", () => {
    expect(detectAgentModel("codex", CODEX)).toEqual({ model: "GPT-6.2-Sol", effort: "high" });
    expect(detectAgentModel("codex", ["│ model:     gpt-5-codex medium   /model to change │"])).toEqual({
      model: "gpt-5-codex",
      effort: "medium",
    });
    expect(detectAgentModel("codex", ["  /model - choose what model and reasoning effort to use"])).toBeNull();
  });

  it("Antigravity：底部状态行优先，没有时看信息框", () => {
    expect(detectAgentModel("agy", AGY)).toEqual({ model: "Gemini 4 Neon", effort: "high" });
    expect(detectAgentModel("agy", AGY.slice(0, 4))).toEqual({ model: "Gemini 4 Neon", effort: "high" });
    expect(detectAgentModel("agy", ["? for shortcuts    auto · Claude Sonnet 5.5 · medium"])).toEqual({
      model: "Claude Sonnet 5.5",
      effort: "medium",
    });
  });

  it("不认识的代理、空屏返回 null", () => {
    expect(detectAgentModel("opencode", CODEX)).toBeNull();
    expect(detectAgentModel("claude", [])).toBeNull();
  });
});
