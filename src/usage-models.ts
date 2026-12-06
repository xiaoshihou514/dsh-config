/**
 * 用量面板的模型家族名。
 *
 * 筛选和图例都按家族归并：剥掉 provider 前缀后，取模型名里的家族。
 * `x-preview` 本身带横线，不能切在第一个「-」上。
 */

/** 家族名本身带「-」，或藏在路径最后一段里。长的放前面。 */
const FAMILY_PREFIXES = [
  "x-preview",
  "deepseek",
  "claude",
  "mimo",
  "kimi",
  "grok",
  "nemotron",
  "glm",
  "gpt",
] as const;

/** 路径最后一段才是模型名（`provider/cursor/grok-4.7` → `grok-4.7`）。 */
function modelLeaf(model: string): string {
  const slash = model.lastIndexOf("/");
  const leaf = slash === -1 ? model : model.slice(slash + 1);
  return leaf.toLowerCase().replace(/^@/, "");
}

/** 筛选用、图例用的家族名。 */
export function modelGroupKey(model: string): string {
  const leaf = modelLeaf(model);
  const prefix = FAMILY_PREFIXES.find(
    (item) =>
      leaf === item ||
      leaf.startsWith(`${item}-`) ||
      leaf.includes(`-${item}-`) ||
      leaf.includes(`-${item}`),
  );
  if (prefix !== undefined) return prefix;
  const dash = leaf.indexOf("-");
  return dash === -1 ? leaf : leaf.slice(0, dash);
}

/** 用量来源：DSH 自己的会话，或命令行代理（usage-cli.ts 导入，模型键带来源前缀）。 */
export const SOURCE_ALL = "全部来源";

export function usageSource(model: string): string {
  if (model.startsWith("claude-code/")) return "Claude Code";
  if (model.startsWith("agy/")) return "Antigravity";
  return "DSH";
}

interface CellLike {
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  peakCost: number;
  offCost: number;
}

interface DayLike {
  total: CellLike;
  byProject: Record<string, CellLike>;
  byModel: Record<string, CellLike>;
  cells: Record<string, CellLike>;
}

function emptyLike(): CellLike {
  return { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, peakCost: 0, offCost: 0 };
}

function addLike(target: CellLike, source: CellLike): void {
  target.calls += source.calls;
  target.input += source.input;
  target.output += source.output;
  target.cacheRead += source.cacheRead;
  target.cacheWrite += source.cacheWrite;
  target.cost += source.cost;
  target.peakCost += source.peakCost;
  target.offCost += source.offCost;
}

/**
 * 只留某个来源的用量：从「项目 × 模型」桶重建每天的总计、按项目、按模型（纯函数）。
 * 选「全部来源」时原样返回。
 */
export function filterDaysBySource<D extends DayLike>(days: Readonly<Record<string, D>>, source: string): Record<string, D> {
  if (source === SOURCE_ALL) return days as Record<string, D>;
  const out: Record<string, D> = {};
  for (const [key, day] of Object.entries(days)) {
    const next: DayLike = { total: emptyLike(), byProject: {}, byModel: {}, cells: {} };
    for (const [cellKey, cell] of Object.entries(day.cells)) {
      const index = cellKey.indexOf("\u0000");
      if (index === -1) continue;
      const project = cellKey.slice(0, index);
      const model = cellKey.slice(index + 1);
      if (usageSource(model) !== source) continue;
      next.cells[cellKey] = cell;
      addLike(next.total, cell);
      addLike((next.byProject[project] ??= emptyLike()), cell);
      addLike((next.byModel[model] ??= emptyLike()), cell);
    }
    if (next.total.calls > 0) out[key] = next as D;
  }
  return out;
}
