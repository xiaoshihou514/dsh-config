/** 反重力与其他模型在同一会话里交接。 */
import { mkdir, mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decodeStep, type AgyStep } from "../src/agy/conversation.ts";
import { handbackNotice, handedBackUpTo, handoffPreface, renderAgySteps, renderMessages, summaryRoute, unseenByAgy, writeHandoff } from "../src/agy/handoff.ts";

const user = (text: string, kind = "user") => ({ role: "user", content: [{ type: "text", text }], source: { kind } });
const bot = (text: string, provider: string, ...calls: { id: string; name: string; arguments: string }[]) => ({
  role: "assistant",
  content: [{ type: "text", text }, ...calls.map((c) => ({ type: "tool-call", ...c }))],
  source: { kind: "model", provider, model: `${provider}-model` },
});
const tool = (id: string, text: string) => ({ role: "tool", toolCallId: id, content: [{ type: "text", text }], source: { kind: "tool", callId: id } });
const split = (messages: object[], fresh = false) => {
  const r = unseenByAgy(messages as never, fresh);
  const texts = (list: readonly { content: readonly unknown[] }[]) => list.map((m) => (m.content[0] as { text: string }).text);
  return { fresh: texts(r.fresh), unseen: texts(r.unseen) };
};

describe("反重力没见过的部分", () => {
  it("其他模型 → 反重力：之前的全部历史，去掉每轮重复注入的环境信息", () => {
    const messages = [user("环境", "runtime-context"), user("全局提醒", "inject-once"), user("一"), bot("答一", "opencodex"), user("二"), user("时间", "time-context")];
    expect(split(messages, true)).toEqual({ fresh: ["二"], unseen: ["全局提醒", "一", "答一"] });
  });

  it("一直是反重力：没有要交接的，注入的提醒不算", () => {
    expect(split([user("一"), bot("答", "agy-tui"), user("提醒", "inject-once"), user("二")]).unseen).toEqual([]);
    expect(split([user("提醒", "inject-once"), user("第一句")], true).unseen).toEqual([]);
  });

  it("反重力 → 其他 → 反重力：只补中间那段", () => {
    const messages = [user("一"), bot("反重力答", "agy-tui"), user("交接", "agy-handoff"), user("二"), bot("别人答", "opencodex"), user("三")];
    expect(split(messages)).toEqual({ fresh: ["三"], unseen: ["二", "别人答"] });
  });

  it("fork 出来的反重力会话：继承的反重力回复也没见过", () => {
    expect(split([user("一"), bot("原会话的反重力答", "agy-tui"), user("二")], true).unseen).toEqual(["一", "原会话的反重力答"]);
  });

  it("中间被压缩过：摘要也交接；换到一半的工具结果也交接", () => {
    expect(split([user("摘要", "compact-checkpoint"), user("新")])).toEqual({ fresh: ["新"], unseen: ["摘要"] });
    expect(split([user("一"), bot("我来跑", "opencodex", { id: "c", name: "bash", arguments: "{}" }), tool("c", "跑完了")], true)).toEqual({ fresh: [], unseen: ["一", "我来跑", "跑完了"] });
  });
});

describe("导出内容", () => {
  it("消息原文保留，工具结果过长截断，推理不导出，围栏不会被正文里的反引号闭合", () => {
    const long = "x".repeat(20_000);
    const text = renderMessages([user("很长".repeat(5000)), bot("看看", "opencodex", { id: "c", name: "bash", arguments: '{"command":"ls"}' }), tool("c", `\`\`\`\n${long}`)] as never);
    expect(text).toContain("很长".repeat(5000));
    expect(text).toContain("调用工具 bash");
    expect(text).toContain("### 工具结果：bash");
    expect(text).toMatch(/省略 \d+ 字符/);
    expect(text).toContain("````\n```");
    expect(text.length).toBeLessThan(16_000);
  });

  it("总量太大时收紧工具内容，不丢消息", () => {
    const messages = Array.from({ length: 400 }, (_, i) => [bot(`第${i}步`, "opencodex", { id: `c${i}`, name: "bash", arguments: "{}" }), tool(`c${i}`, "y".repeat(5000))]).flat();
    const text = renderMessages(messages as never);
    expect(text.length).toBeLessThan(700_000);
    expect(text).toContain("第399步");
  });

  it("反重力的操作：工具名、参数、改过的文件", () => {
    const steps: AgyStep[] = [
      { idx: 1, type: 14, status: 3, kind: "user", text: "改一下" },
      { idx: 2, type: 15, status: 3, kind: "reply", text: "好", calls: [{ name: "edit_file", args: '{"Path":"/a/b.ts"}' }, { name: "run_command", args: '{"CommandLine":"ls"}' }] },
      { idx: 3, type: 132, status: 3, kind: "tool", text: "ls" },
    ];
    const r = renderAgySteps(steps);
    expect(r).toMatchObject({ files: ["/a/b.ts"], actions: 2 });
    expect(r.text).toContain("调用工具 run_command");
    expect(handbackNotice("/tmp/x.md", r)).toContain("- /a/b.ts");
  });

  it("从会话库的一步里解出多个工具调用", () => {
    const enc = (field: number, body: Buffer) => Buffer.concat([Buffer.from([(field << 3) | 2]), len(body.length), body]);
    const len = (n: number) => (n < 128 ? Buffer.from([n]) : Buffer.from([(n & 127) | 128, n >> 7]));
    // 字段号大于 15 要两个字节的标签
    const enc20 = (body: Buffer) => Buffer.concat([Buffer.from([0xa2, 0x01]), len(body.length), body]);
    const call = (name: string, args: string) => enc(7, Buffer.concat([enc(2, Buffer.from(name)), enc(3, Buffer.from(args))]));
    const step = decodeStep(5, 15, 3, enc20(Buffer.concat([enc(1, Buffer.from("说明")), call("read_file", "{}"), call("run_command", '{"CommandLine":"ls"}')])));
    expect(step).toMatchObject({ kind: "reply", text: "说明", calls: [{ name: "read_file" }, { name: "run_command", args: '{"CommandLine":"ls"}' }] });
  });
});

describe("交接文件与记录", () => {
  it("写在只有自己能读的目录里；同名目录权限不对就另建", async () => {
    const root = await mkdtemp(join(tmpdir(), "handoff-"));
    const file = await writeHandoff("session-1/../x", "标题", "正文", root);
    expect(file.startsWith(join(root, `dsh-agy-${process.getuid!()}`))).toBe(true);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(file, ".."))).mode & 0o777).toBe(0o700);
    expect(await readFile(file, "utf8")).toContain("正文");
    const other = await mkdtemp(join(tmpdir(), "handoff-"));
    await mkdir(join(other, `dsh-agy-${process.getuid!()}`), { mode: 0o755 });
    expect((await stat(join(await writeHandoff("s", "t", "b", other), ".."))).mode & 0o777).toBe(0o700);
    expect(handoffPreface(file, "a\nb", true)).toContain(file);
  });

  it("只认同一个反重力会话的上次交代位置", () => {
    const events = [{ type: "user/message", data: { source: { kind: "agy-handoff", conversationId: "a", upto: 7 } } }, { type: "turn/end" }];
    expect(handedBackUpTo(events, "a")).toBe(7);
    expect(handedBackUpTo(events, "b")).toBe(-1);
  });

  it("替写摘要：默认模型优先；默认也是反重力就找对话里最近的别的模型", () => {
    const messages = [bot("x", "opencodex"), bot("y", "agy-tui")] as never;
    expect(summaryRoute({ provider: "zai", model: "glm" }, messages)).toEqual({ provider: "zai", model: "glm" });
    expect(summaryRoute({ provider: "agy-tui", model: "g" }, messages)).toEqual({ provider: "opencodex", model: "opencodex-model" });
    expect(summaryRoute(undefined, [bot("y", "agy-tui")] as never)).toBeUndefined();
  });
});
