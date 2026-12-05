import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { argvSessionId, discoverSessionId, keptArgs, resumeCommand, sessionExists, sessionModel, shellQuote } from "../src/terminal/agent-session.ts";
import { parseStartTicks } from "../src/terminal/proc.ts";

const ID = "0c5e715c-f25d-440d-9cb6-3cfa356d50a1";

describe("保留的选项", () => {
  it("Claude：权限、模型保留；提示词、旧的 resume / continue 去掉", () => {
    expect(
      keptArgs("claude", ["claude", "--dangerously-skip-permissions", "--model", "opus", "-c", "--resume", "x", "帮我修 bug", "--effort=high"]),
    ).toEqual(["--dangerously-skip-permissions", "--model", "opus", "--effort=high"]);
  });

  it("Codex：resume 子命令与会话 id 去掉，审批 / 沙箱 / 模型保留", () => {
    expect(keptArgs("codex", ["codex", "resume", "01a2", "--yolo", "-m", "gpt-6.2-sol", "-c", "model_reasoning_effort=high"])).toEqual([
      "--yolo",
      "-m",
      "gpt-6.2-sol",
      "-c",
      "model_reasoning_effort=high",
    ]);
  });

  it("agy：-c / --conversation 去掉，模式与模型保留", () => {
    expect(keptArgs("agy", ["agy", "-c", "--mode", "plan", "--conversation", "abc", "--model=Gemini 4 Neon"])).toEqual([
      "--mode",
      "plan",
      "--model=Gemini 4 Neon",
    ]);
  });
});

describe("接着跑的命令", () => {
  it("有记录时用各家的恢复参数，没有记录时重新开一个", () => {
    expect(resumeCommand({ command: "claude", id: ID, args: ["--dangerously-skip-permissions"] }, true)).toBe(
      `claude --dangerously-skip-permissions --resume ${ID}`,
    );
    expect(resumeCommand({ command: "codex", id: ID, args: ["--yolo"] }, true)).toBe(`codex resume --yolo ${ID}`);
    expect(resumeCommand({ command: "agy", id: ID, args: [] }, true)).toBe(`agy --conversation ${ID}`);
    expect(resumeCommand({ command: "claude", id: ID, args: [] }, false)).toBe("claude");
    expect(resumeCommand({ command: "codex", args: ["-m", "gpt-6.2-sol"] }, false)).toBe("codex -m gpt-6.2-sol");
  });

  it("带空格和引号的值加单引号", () => {
    expect(shellQuote("Gemini 4 Neon")).toBe("'Gemini 4 Neon'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote("--model=opus")).toBe("--model=opus");
  });
});

describe("命令行里的会话 id", () => {
  it("三家的恢复参数", () => {
    expect(argvSessionId("claude", ["claude", "--resume", ID])).toBe(ID);
    expect(argvSessionId("claude", ["claude", `--session-id=${ID}`])).toBe(ID);
    expect(argvSessionId("codex", ["codex", "resume", "--yolo", ID])).toBe(ID);
    expect(argvSessionId("agy", ["agy", "-r", ID])).toBe(ID);
    expect(argvSessionId("claude", ["claude", "-c"])).toBeUndefined();
    expect(argvSessionId("codex", ["codex", "resume", "--last"])).toBeUndefined();
  });
});

describe("认会话 id 与检查记录", () => {
  let dir = "";
  const saved = { claude: process.env["CLAUDE_CONFIG_DIR"], codex: process.env["CODEX_HOME"] };
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "agent-session-"));
    process.env["CLAUDE_CONFIG_DIR"] = join(dir, "claude");
    process.env["CODEX_HOME"] = join(dir, "codex");
  });
  afterEach(async () => {
    for (const [key, value] of [["CLAUDE_CONFIG_DIR", saved.claude], ["CODEX_HOME", saved.codex]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });

  it("Claude：读 sessions/<pid>.json；pid 对不上不认；记录在 projects 里才算还在", async () => {
    await mkdir(join(dir, "claude", "sessions"), { recursive: true });
    await writeFile(join(dir, "claude", "sessions", "4242.json"), JSON.stringify({ pid: 4242, sessionId: ID, cwd: "/w" }));
    await writeFile(join(dir, "claude", "sessions", "4343.json"), JSON.stringify({ pid: 1, sessionId: ID }));
    expect(await discoverSessionId("claude", 4242, null)).toBe(ID);
    expect(await discoverSessionId("claude", 4343, null)).toBeUndefined();
    expect(await discoverSessionId("claude", 9999, null)).toBeUndefined();
    expect(await sessionExists("claude", ID)).toBe(false);
    await mkdir(join(dir, "claude", "projects", "-w"), { recursive: true });
    await writeFile(join(dir, "claude", "projects", "-w", `${ID}.jsonl`), "{}\n");
    expect(await sessionExists("claude", ID)).toBe(true);
    // 模型：对话记录里最后一条真实模型（跳过 <synthetic>）
    await writeFile(
      join(dir, "claude", "projects", "-w", `${ID}.jsonl`),
      ['{"message":{"model":"claude-sonnet-5-5"}}', '{"message":{"model":"claude-opus-5-5"}}', '{"message":{"model":"<synthetic>"}}'].join("\n"),
    );
    expect(await sessionModel("claude", ID)).toEqual({ model: "claude-opus-5-5" });
  });

  it("Codex：日志库里该进程最近记下的 thread_id；threads 表里有才算还在", async () => {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as {
      DatabaseSync: new (path: string) => { exec(sql: string): void; close(): void };
    };
    await mkdir(join(dir, "codex"), { recursive: true });
    const logs = new DatabaseSync(join(dir, "codex", "logs_2.sqlite"));
    logs.exec(`CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, thread_id TEXT, process_uuid TEXT);
      INSERT INTO logs (ts, ts_nanos, thread_id, process_uuid) VALUES
        (1000, 0, NULL, 'pid:77:a'),
        (1001, 0, '${ID}', 'pid:77:a'),
        (1002, 0, '11111111-1111-7111-8111-111111111111', 'pid:770:b'),
        (900, 0, '22222222-2222-7222-8222-222222222222', 'pid:77:old');`);
    logs.close();
    expect(await discoverSessionId("codex", 77, 1_000_000)).toBe(ID);
    expect(await discoverSessionId("codex", 78, 1_000_000)).toBeUndefined();
    const state = new DatabaseSync(join(dir, "codex", "state_5.sqlite"));
    state.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, model TEXT, reasoning_effort TEXT); INSERT INTO threads VALUES ('${ID}', 'gpt-6.2-sol', 'high');`);
    state.close();
    expect(await sessionModel("codex", ID)).toEqual({ model: "gpt-6.2-sol", effort: "high" });
    expect(await sessionExists("codex", ID)).toBe(true);
    expect(await sessionExists("codex", "11111111-1111-7111-8111-111111111111")).toBe(false);
    expect(await sessionExists("codex", "not-a-uuid")).toBe(false);
  });
});

describe("/proc 启动时刻", () => {
  it("starttime 是 ) 之后第 20 个字段", () => {
    const fields = ["S", ...Array.from({ length: 18 }, (_, i) => String(i + 1)), "9279780", "0"];
    expect(parseStartTicks(`199647 (claude (x)) ${fields.join(" ")}`)).toBe(9279780);
    expect(parseStartTicks("bad")).toBeNull();
  });
});
