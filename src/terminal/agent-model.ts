/**
 * 从终端屏幕文字认出命令行编程代理正在用的模型（纯函数，宿主用）。
 *
 * 各家界面里模型写在哪（2026-12 实测，见 tests/terminal-agent-model.test.ts 里的屏幕样本）：
 * - Claude Code：开头的信息框「Opus 5.5 with high effort · Claude Team」；换模型后会写
 *   「Set model to …」。对话多了信息框会滚走，所以宿主记住最近一次认出的结果。
 * - Codex：底部状态行「GPT-6.2-Sol high · ~/目录」，换模型随时更新。
 * - Antigravity（agy）：底部状态行「auto · Gemini 4 Neon · high」，开头信息框「Gemini 4 Neon (High)」。
 * 都是从下往上找，取最新的一处。
 */

export interface AgentModel {
  /** 界面上写的模型名（如「Opus 5.5」「GPT-6.2-Sol」「Gemini 4 Neon」）。 */
  readonly model: string;
  /** 推理强度（low / medium / high / xhigh / max…），界面上没写为 undefined。 */
  readonly effort?: string | undefined;
}

const EFFORT = "(minimal|low|medium|high|xhigh|max)";

/** 能认出模型的代理命令。 */
export const MODEL_AWARE_AGENTS = new Set(["claude", "codex", "agy"]);

/** 认得的命令行编程代理（前台是它们时才算「在跑代理」，提示符回来后记住最后一个）。 */
export const KNOWN_AGENTS = new Set(["claude", "codex", "agy", "antigravity", "gemini", "opencode", "kimi", "qwen", "crush", "aider", "cursor-agent", "amp", "droid", "goose"]);

function lastMatch(lines: readonly string[], pick: (line: string) => AgentModel | null): AgentModel | null {
  for (let i = lines.length - 1; i >= 0; i--) {
    const found = pick(lines[i]!);
    if (found !== null) return found;
  }
  return null;
}

const tidy = (text: string) => text.replace(/\s+/g, " ").trim();

function claude(lines: readonly string[]): AgentModel | null {
  return lastMatch(lines, (line) => {
    const set = /Set model to\s+(.+?)(?:\s+\(|\s+with\s|\s+and\s|$)/i.exec(line);
    if (set !== null) {
      const effort = new RegExp(`with ${EFFORT} effort`, "i").exec(line)?.[1]?.toLowerCase();
      return { model: tidy(set[1]!), effort };
    }
    // 信息框：「Opus 5.5 with high effort · Claude Team」「Sonnet 5.5 · Claude Pro」
    const header = new RegExp(
      `((?:Claude\\s+)?(?:Opus|Sonnet|Haiku|Fable|Mythos)(?:\\s+\\d+(?:\\.\\d+)*)?)(?:\\s+with\\s+${EFFORT}\\s+effort)?\\s+·\\s+(?:Claude|API|Anthropic)`,
      "i",
    ).exec(line);
    if (header !== null) return { model: tidy(header[1]!), effort: header[2]?.toLowerCase() };
    return null;
  });
}

function codex(lines: readonly string[]): AgentModel | null {
  return lastMatch(lines, (line) => {
    // 状态行：「GPT-6.2-Sol high · ~/目录」；旧版信息框：「model: gpt-5-codex high」
    const status = new RegExp(`^\\s*((?:gpt|o\\d|codex)[\\w.\\-]*)(?:\\s+${EFFORT})?\\s+·\\s`, "i").exec(line);
    if (status !== null) return { model: status[1]!, effort: status[2]?.toLowerCase() };
    const header = new RegExp(`model:\\s+([\\w.\\-]+)(?:\\s+${EFFORT})?`, "i").exec(line);
    if (header !== null) return { model: header[1]!, effort: header[2]?.toLowerCase() };
    return null;
  });
}

const AGY_MODEL = "((?:Gemini|Claude|GPT|Gemma|Grok|Kimi|Qwen|GLM|DeepSeek)[\\w .\\-]*?)";

function agy(lines: readonly string[]): AgentModel | null {
  return lastMatch(lines, (line) => {
    // 状态行：「auto · Gemini 4 Neon · high」
    const status = new RegExp(`·\\s*${AGY_MODEL}\\s*·\\s*${EFFORT}\\s*$`, "i").exec(line);
    if (status !== null) return { model: tidy(status[1]!), effort: status[2]!.toLowerCase() };
    // 信息框：「Gemini 4 Neon (High)」
    const header = new RegExp(`^[^A-Za-z]*${AGY_MODEL}\\s*\\(${EFFORT}\\)\\s*$`, "i").exec(line);
    if (header !== null) return { model: tidy(header[1]!), effort: header[2]!.toLowerCase() };
    return null;
  });
}

/** 按代理命令从屏幕文字认模型；认不出返回 null。 */
export function detectAgentModel(agent: string, lines: readonly string[]): AgentModel | null {
  switch (agent) {
    case "claude":
      return claude(lines);
    case "codex":
      return codex(lines);
    case "agy":
      return agy(lines);
    default:
      return null;
  }
}
