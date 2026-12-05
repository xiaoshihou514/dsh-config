import { describe, expect, it } from "vitest";
import {
  activeTab,
  addTab,
  allPaneIds,
  cycleTab,
  focusPane,
  focusedPane,
  gotoTab,
  initialLayout,
  neighbor,
  normalizeLayout,
  removePane,
  setTabTitle,
  setWeights,
  splitPane,
  type PaneRect,
} from "../src/terminal/layout.ts";

const base = () => initialLayout("p-a", "t-1");

describe("终端布局：分屏", () => {
  it("hsplit 上下排列（col），vsplit 左右排列（row），新窗格获得焦点", () => {
    const below = splitPane(base(), "p-a", "col", "p-b");
    expect(activeTab(below)?.root).toEqual({
      kind: "split",
      dir: "col",
      children: [{ kind: "pane", id: "p-a" }, { kind: "pane", id: "p-b" }],
      weights: [1, 1],
    });
    expect(focusedPane(below)).toBe("p-b");
    const beside = splitPane(below, "p-b", "row", "p-c");
    expect(allPaneIds(beside)).toEqual(["p-a", "p-b", "p-c"]);
    const root = activeTab(beside)!.root;
    expect(root.kind === "split" && root.children[1]).toEqual({
      kind: "split",
      dir: "row",
      children: [{ kind: "pane", id: "p-b" }, { kind: "pane", id: "p-c" }],
      weights: [1, 1],
    });
  });

  it("同方向再分：插成兄弟，平分被拆的那一份", () => {
    const one = splitPane(base(), "p-a", "row", "p-b");
    const two = splitPane(one, "p-a", "row", "p-c");
    const root = activeTab(two)!.root;
    expect(root.kind === "split" && root.children.map((c) => (c.kind === "pane" ? c.id : "?"))).toEqual(["p-a", "p-c", "p-b"]);
    expect(root.kind === "split" && root.weights).toEqual([0.5, 0.5, 1]);
  });

  it("关窗格：单子节点的分屏提升，焦点落到前一个窗格", () => {
    const layout = splitPane(splitPane(base(), "p-a", "col", "p-b"), "p-b", "row", "p-c");
    const closed = removePane(layout, "p-c");
    expect(activeTab(closed)!.root).toEqual({
      kind: "split",
      dir: "col",
      children: [{ kind: "pane", id: "p-a" }, { kind: "pane", id: "p-b" }],
      weights: [1, 1],
    });
    expect(focusedPane(closed)).toBe("p-b");
  });

  it("关掉中间那层后，同方向的子分屏并进父节点，占比按比例展开", () => {
    // row[ a, col[ b, row[c, d] ] ]，关 b 后 col 只剩 row[c,d]，提升后与外层 row 合并
    let layout = splitPane(base(), "p-a", "row", "p-b");
    layout = splitPane(layout, "p-b", "col", "p-c");
    layout = splitPane(layout, "p-c", "row", "p-d");
    const closed = removePane(layout, "p-b");
    const root = activeTab(closed)!.root;
    expect(root.kind === "split" && root.dir).toBe("row");
    expect(root.kind === "split" && root.children.map((c) => (c.kind === "pane" ? c.id : "?"))).toEqual(["p-a", "p-c", "p-d"]);
    expect(root.kind === "split" && root.weights).toEqual([1, 0.5, 0.5]);
  });

  it("关掉标签里最后一个窗格：标签删除，切到相邻标签；全关完为空", () => {
    const two = addTab(base(), "p-b", "t-2");
    expect(two.active).toBe("t-2");
    const back = removePane(two, "p-b");
    expect(back.tabs.map((t) => t.id)).toEqual(["t-1"]);
    expect(back.active).toBe("t-1");
    const none = removePane(back, "p-a");
    expect(none.tabs).toEqual([]);
  });

  it("关不存在的窗格不改布局", () => {
    const layout = base();
    expect(removePane(layout, "p-x")).toBe(layout);
  });
});

describe("终端布局：标签", () => {
  it("新标签插在当前标签之后；next / previous 循环；goto 越界不动", () => {
    let layout = addTab(base(), "p-b", "t-2");
    layout = cycleTab(layout, -1);
    expect(layout.active).toBe("t-1");
    layout = addTab(layout, "p-c", "t-3");
    expect(layout.tabs.map((t) => t.id)).toEqual(["t-1", "t-3", "t-2"]);
    expect(cycleTab(layout, 1).active).toBe("t-2");
    expect(cycleTab(cycleTab(layout, 1), 1).active).toBe("t-1");
    expect(gotoTab(layout, 3).active).toBe("t-2");
    expect(gotoTab(layout, 9)).toBe(layout);
  });

  it("焦点切到别的标签的窗格时连标签一起切", () => {
    const layout = addTab(base(), "p-b", "t-2");
    const focused = focusPane(layout, "p-a");
    expect(focused.active).toBe("t-1");
    expect(focusedPane(focused)).toBe("p-a");
  });

  it("标签标题：去首尾空白，空串清除", () => {
    const titled = setTabTitle(base(), "t-1", "  构建  ");
    expect(titled.tabs[0]?.title).toBe("构建");
    expect(setTabTitle(titled, "t-1", " ").tabs[0]?.title).toBeUndefined();
  });

  it("改分屏占比：按路径定位，个数不符或非正数不改", () => {
    const layout = splitPane(base(), "p-a", "row", "p-b");
    const resized = setWeights(layout, "t-1", [], [3, 1]);
    const root = activeTab(resized)!.root;
    expect(root.kind === "split" && root.weights).toEqual([3, 1]);
    expect(activeTab(setWeights(layout, "t-1", [], [1]))!.root).toEqual(activeTab(layout)!.root);
    expect(activeTab(setWeights(layout, "t-1", [], [0, 1]))!.root).toEqual(activeTab(layout)!.root);
  });
});

describe("终端布局：相邻窗格", () => {
  // ┌───a───┬──b──┐
  // ├───c───┤     │
  // └───────┴─────┘
  const rects: PaneRect[] = [
    { id: "a", left: 0, top: 0, right: 100, bottom: 50 },
    { id: "c", left: 0, top: 51, right: 100, bottom: 100 },
    { id: "b", left: 101, top: 0, right: 200, bottom: 100 },
  ];
  it("四个方向", () => {
    expect(neighbor(rects, "a", "right")).toBe("b");
    expect(neighbor(rects, "c", "right")).toBe("b");
    expect(neighbor(rects, "a", "down")).toBe("c");
    expect(neighbor(rects, "c", "up")).toBe("a");
    expect(neighbor(rects, "a", "left")).toBeUndefined();
    expect(neighbor(rects, "b", "up")).toBeUndefined();
  });
  it("往左时选垂直方向重叠最多的", () => {
    const tall: PaneRect[] = [
      { id: "a", left: 0, top: 0, right: 100, bottom: 30 },
      { id: "c", left: 0, top: 31, right: 100, bottom: 100 },
      { id: "b", left: 101, top: 20, right: 200, bottom: 100 },
    ];
    expect(neighbor(tall, "b", "left")).toBe("c");
  });
});

describe("终端布局：外部输入校验", () => {
  it("去掉无效节点、重复窗格与非法 id，焦点与当前标签修正", () => {
    const layout = normalizeLayout({
      version: 1,
      active: "nope",
      tabs: [
        {
          id: "t-1",
          focus: "missing",
          root: {
            kind: "split",
            dir: "row",
            weights: [2, -1, 1],
            children: [{ kind: "pane", id: "p-a" }, { kind: "pane", id: "p-a" }, { kind: "pane", id: "p-b" }],
          },
        },
        { id: "bad id!", root: { kind: "pane", id: "p-c" }, focus: "p-c" },
        { id: "t-2", root: { kind: "weird" } },
      ],
    });
    expect(layout).toEqual({
      version: 1,
      active: "t-1",
      tabs: [
        {
          id: "t-1",
          focus: "p-a",
          root: { kind: "split", dir: "row", children: [{ kind: "pane", id: "p-a" }, { kind: "pane", id: "p-b" }], weights: [2, 1] },
        },
      ],
    });
    expect(normalizeLayout(null)).toBeNull();
    expect(normalizeLayout({ tabs: "x" })).toBeNull();
  });
});
