/**
 * 认反重力（agy 1.6.1）终端界面的状态（纯函数）。界面最下面一行是提示栏：
 * 空闲时左边是「? for shortcuts」，忙时是「esc to cancel」；首次进入陌生目录时先问「Do you trust the contents of this project?」。
 */

/** waiting：回合本身停了，但还有后台任务（状态栏「N task(s)」），agy 等它们做完会自己接着干。 */
export type AgyScreenState = "trust" | "idle" | "busy" | "waiting" | "unknown";

export function classifyAgyScreen(lines: readonly string[]): AgyScreenState {
  const text = lines.join("\n");
  if (/Do you trust the contents of this project\?/.test(text)) return "trust";
  // 只看最后几行非空行（提示栏）：上方的历史里可能恰好出现这些字样
  const tail = lines
    .map((l) => l.trimEnd())
    .filter((l) => l !== "")
    .slice(-3)
    .join("\n");
  if (/esc to cancel/i.test(tail)) return "busy";
  if (/\? for shortcuts/.test(tail)) return /\b\d+ task\(s\)/.test(tail) ? "waiting" : "idle";
  return "unknown";
}

/** 输入框里还留着没发出去的字（回车没生效）：看「> 」开头的输入行。 */
export function pendingInput(lines: readonly string[], text: string): boolean {
  const head = text.replace(/\s+/g, " ").trim().slice(0, 24);
  if (head === "") return false;
  const bars = lines.map((l, i) => ({ l, i })).filter(({ l }) => /^─{10,}/.test(l.trim()));
  // 输入框夹在最后两条横线之间
  const last = bars.at(-1);
  const prev = bars.at(-2);
  if (last === undefined || prev === undefined) return false;
  const box = lines.slice(prev.i + 1, last.i).join(" ").replace(/\s+/g, " ");
  return box.includes(head);
}

/** 粘贴前清理：去掉控制字符（括号粘贴的结束标记等），统一换行。 */
export function sanitizePaste(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\x1b\[20[01]~/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}
