/**
 * The listbox keyboard model shared by Select, the role menu and the loop
 * browser (Stepista design rules: "listbox con modelo de teclado real").
 * Options are laid out in columns (one column for a plain list); Up/Down
 * walk the reading order and wrap, Left/Right jump to the neighbouring
 * column at the same row, Home/End go to the ends, letters type ahead.
 */
export type ListboxLayout = {
  /** Number of options in each column, in reading order. */
  columns: readonly number[];
};

export type ListboxMove = { kind: "move"; index: number } | { kind: "close" } | { kind: "none" };

function columnOf(layout: ListboxLayout, index: number): { col: number; row: number; start: number } {
  let start = 0;
  for (let col = 0; col < layout.columns.length; col++) {
    const size = layout.columns[col] ?? 0;
    if (index < start + size) return { col, row: index - start, start };
    start += size;
  }
  return { col: 0, row: 0, start: 0 };
}

export function listboxKey(key: string, index: number, layout: ListboxLayout): ListboxMove {
  const count = layout.columns.reduce((a, b) => a + b, 0);
  if (count === 0) return key === "Escape" ? { kind: "close" } : { kind: "none" };
  const current = Math.min(Math.max(index, 0), count - 1);
  switch (key) {
    case "Escape":
      return { kind: "close" };
    case "ArrowDown":
      return { kind: "move", index: (current + 1) % count };
    case "ArrowUp":
      return { kind: "move", index: (current - 1 + count) % count };
    case "Home":
      return { kind: "move", index: 0 };
    case "End":
      return { kind: "move", index: count - 1 };
    case "ArrowRight":
    case "ArrowLeft": {
      if (layout.columns.length < 2) return { kind: "none" };
      const { col, row } = columnOf(layout, current);
      const n = layout.columns.length;
      const target = (col + (key === "ArrowRight" ? 1 : -1) + n) % n;
      const start = layout.columns.slice(0, target).reduce((a, b) => a + b, 0);
      const size = layout.columns[target] ?? 1;
      return { kind: "move", index: start + Math.min(row, size - 1) };
    }
    default:
      return { kind: "none" };
  }
}

/** First label after `from` (wrapping) that starts with `prefix`, or -1. */
export function typeahead(labels: readonly string[], from: number, prefix: string): number {
  const p = prefix.toLowerCase();
  if (!p) return -1;
  for (let step = 1; step <= labels.length; step++) {
    const i = (from + step) % labels.length;
    if ((labels[i] ?? "").toLowerCase().startsWith(p)) return i;
  }
  return -1;
}
