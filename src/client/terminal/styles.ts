/** 终端会话主区域的样式（沿用 DSH 的 `--dsw-*` 配色；终端区用 kitty 背景色）。 */
export const TERMINAL_CSS = `
.dsct-root {
  --dsct-bg: var(--dsw-alias-bg-layer-1, #1e1e1e);
  --dsct-active: var(--dsw-alias-state-business-primary, #4d6bfe);
  --dsct-inactive: var(--dsw-alias-border-l2, #444);
  position: relative;
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  height: 100%;
  overflow: hidden;
}
.dsct-tabs {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
  height: 32px;
  padding: 0 8px;
  border-bottom: 0.5px solid var(--dsw-alias-border-l2);
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  user-select: none;
  overflow: hidden;
}
.dsct-tab {
  display: flex;
  align-items: center;
  gap: 6px;
  max-width: 220px;
  height: 24px;
  padding: 0 4px 0 8px;
  border-radius: var(--dsw-radius-sm, 6px);
  cursor: pointer;
  white-space: nowrap;
}
.dsct-tab:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsct-tab.on {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-2);
  box-shadow: inset 0 -2px 0 var(--dsct-active);
}
.dsct-tab-index {
  flex: none;
  min-width: 14px;
  text-align: center;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-tertiary);
}
.dsct-tab-label { overflow: hidden; text-overflow: ellipsis; }
.dsct-tab-count {
  flex: none;
  padding: 0 5px;
  border-radius: 999px;
  font-size: 10px;
  background: var(--dsw-alias-bg-layer-3, rgba(127,127,127,.2));
}
.dsct-tab-close, .dsct-tab-add {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: inherit;
  font: inherit;
  line-height: 1;
  cursor: pointer;
}
.dsct-tab-close { opacity: 0; }
.dsct-tab:hover .dsct-tab-close, .dsct-tab.on .dsct-tab-close { opacity: .7; }
.dsct-tab-close:hover, .dsct-tab-add:hover { opacity: 1; background: var(--dsw-alias-interactive-bg-hover); }
.dsct-tab-add { width: 24px; height: 24px; font-size: 14px; }
.dsct-tab-input {
  width: 120px;
  height: 20px;
  padding: 0 4px;
  border: 1px solid var(--dsct-active);
  border-radius: 4px;
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  outline: none;
}
.dsct-hint {
  margin-left: auto;
  display: flex;
  gap: 12px;
  overflow: hidden;
  white-space: nowrap;
  color: var(--dsw-alias-label-tertiary);
}
.dsct-hint-item { display: inline-flex; align-items: center; gap: 4px; }
.dsct-hint kbd {
  padding: 0 4px;
  border-radius: 4px;
  border: 0.5px solid var(--dsw-alias-border-l2);
  font: 11px/16px ui-monospace, SFMono-Regular, Menlo, monospace;
}
.dsct-prefix {
  padding: 1px 8px;
  border-radius: 999px;
  color: var(--dsct-bg);
  background: var(--dsct-active);
  font: 600 11px/16px ui-monospace, SFMono-Regular, Menlo, monospace;
}
.dsct-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  background: var(--dsct-bg);
}
.dsct-tab-body { position: absolute; inset: 0; display: flex; }
.dsct-tab-body[hidden] { display: none; }
.dsct-split { flex: 1; display: flex; min-width: 0; min-height: 0; }
.dsct-split.row { flex-direction: row; }
.dsct-split.col { flex-direction: column; }
.dsct-cell { position: relative; display: flex; min-width: 0; min-height: 0; }
/* 分隔线：画 1px，可拖的范围两侧各外扩 3px */
.dsct-divider { position: relative; flex: none; background: var(--dsct-inactive); opacity: .55; }
.dsct-divider.row { width: 1px; cursor: col-resize; }
.dsct-divider.col { height: 1px; cursor: row-resize; }
.dsct-divider::before { content: ""; position: absolute; z-index: 1; }
.dsct-divider.row::before { inset: 0 -3px; }
.dsct-divider.col::before { inset: -3px 0; }
.dsct-divider:hover { opacity: 1; background: var(--dsct-active); }
.dsct-pane { position: relative; flex: 1; min-width: 0; min-height: 0; }
.dsct-pane.framed::after {
  content: "";
  position: absolute;
  inset: 0;
  pointer-events: none;
  border: 1px solid transparent;
}
.dsct-pane.framed.focused::after { border-color: var(--dsct-active); }
.dsct-pane-body { position: absolute; inset: 0; }
.dsct-empty {
  margin: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  color: var(--dsw-alias-label-secondary);
  font-size: 13px;
}
.dsct-btn {
  padding: 6px 14px;
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-md, 8px);
  background: var(--dsw-alias-button-elevated-fill);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  cursor: pointer;
}
.dsct-btn:hover { background: var(--dsw-alias-button-floating-hover); }
.dsct-selector {
  position: absolute;
  top: 16px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 5;
  min-width: 260px;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  border-radius: var(--dsw-radius-md, 8px);
  border: 0.5px solid var(--dsw-alias-border-l3);
  background: var(--dsw-alias-bg-layer-2, #2a2a2a);
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 8px 24px rgba(0,0,0,.35);
  font-size: 13px;
  outline: none;
}
.dsct-selector b { padding: 2px 6px 6px; }
.dsct-selector small { padding: 6px 6px 0; color: var(--dsw-alias-label-tertiary); }
.dsct-selector-item { display: flex; gap: 8px; padding: 4px 6px; border-radius: 4px; cursor: pointer; }
.dsct-selector-item.on, .dsct-selector-item:hover { background: var(--dsw-alias-interactive-bg-hover); }

/* 侧边栏：终端会话行前的标记 */
.dsct-row-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  color: var(--dsw-alias-label-tertiary);
}
.dsct-row-mark.busy { color: var(--dsw-alias-state-business-primary, #4d6bfe); }
/* 新建会话按钮旁的「新建终端会话」 */
.dsct-new {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  padding: 0;
  box-sizing: border-box;
  border: 0.5px solid transparent;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.dsct-new.wide {
  width: 38px;
  height: 38px;
  border-color: var(--dsw-alias-border-l3);
  background: var(--dsw-alias-button-elevated-fill);
}
.dsct-new:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsct-new.wide:hover { background: var(--dsw-alias-button-floating-hover); }
.dsct-new:disabled { opacity: .5; cursor: progress; }
.dsct-failure {
  position: fixed; z-index: 1000; max-width: 320px; padding: 8px 12px; border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-error);
  border: 0.5px solid var(--dsw-alias-border-l2); box-shadow: 0 6px 20px rgba(0,0,0,.18);
  font-size: 12px; line-height: 1.5; cursor: pointer;
}
.dsct-agy-flip { position: relative; height: 100%; min-height: 0; min-width: 0; overflow: hidden; }
.dsct-agy-face { position: absolute; inset: 0; display: flex; flex-direction: column; min-height: 0; transition: opacity .18s ease; }
.dsct-agy-face > * { flex: 1 1 auto; min-height: 0; }
/* 隐藏的一面保留尺寸（终端不会被缩成 0 行 0 列），只是看不见、点不到 */
.dsct-agy-flip.show-chat .dsct-agy-term, .dsct-agy-flip.show-terminal .dsct-agy-chat { visibility: hidden; opacity: 0; pointer-events: none; }
.dsct-agy-toggle { position: absolute; top: 10px; left: 14px; z-index: 5; display: inline-flex; align-items: center; gap: 5px; padding: 3px 10px; border-radius: 999px; font-size: 12px; line-height: 18px; cursor: pointer; border: 1px solid var(--dsh-color-border, rgba(127,127,127,.35)); background: var(--dsh-color-bg-elevated, rgba(255,255,255,.92)); color: inherit; box-shadow: 0 1px 4px rgba(0,0,0,.12); }
.dsct-agy-flip.show-terminal .dsct-agy-toggle { top: auto; left: auto; bottom: 12px; right: 18px; background: rgba(40,44,52,.92); color: #dfe3ea; border-color: rgba(255,255,255,.18); }
.dsct-agy-toggle:hover { border-color: var(--dsh-color-primary, #4c8bf5); }
`;


