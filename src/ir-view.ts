import {
  WIRE_HEADER_BYTES,
  decodeWire,
  hex,
  type WireDoc,
  type WireRow,
} from "./wire-format";
import {
  buildTree,
  indexPaths,
  nodeForPath,
  type IrNode,
  type Token,
} from "./ir-tree";

type Region = "header" | "body" | "table";

const ROW_BYTES = 16;

const listeners = new WeakMap<HTMLElement, AbortController>();

export interface IrContent {
  /** The plan object the JS planner built. */
  plan: unknown;
  /** The same plan as sent to the WASM compiler. */
  bytes: Uint8Array;
}

/**
 * Draws a plan three ways, linked together: a colour-coded hex dump above a
 * tree of the plan object and a table that explains each record of the bytes.
 */
export function renderIr(container: HTMLElement, content: IrContent) {
  const doc = decodeWire(content.bytes);
  const tree = buildTree(content.plan, doc.strings, doc.kind);
  // Drop the previous render's listeners; they hold the previous plan.
  listeners.get(container)?.abort();
  const controller = new AbortController();
  listeners.set(container, controller);
  // The bytes and the plan share the top row; the explanation is below it.
  const top = el("div", "ir-top");
  top.append(dump(doc), treePane(tree));
  container.dataset.pane ||= "tree";
  container.replaceChildren(
    summary(doc, tree),
    paneSwitch(container),
    top,
    resizeHandle(container, top, controller.signal),
    table(doc),
  );
  link(container, doc, tree, controller.signal);
}

const DEFAULT_TOP_HEIGHT = 260;
const MIN_TOP_HEIGHT = 80;
const MIN_TABLE_HEIGHT = 110;

/**
 * Drag the line between the top row and the table to give the bytes and the
 * plan more or less height. The height is kept on the page, so both plans of a
 * compile and every later compile use it.
 */
function resizeHandle(
  container: HTMLElement,
  top: HTMLElement,
  signal: AbortSignal,
) {
  const handle = el("div", "ir-resize");
  handle.setAttribute("role", "separator");
  handle.setAttribute("aria-orientation", "horizontal");
  handle.setAttribute("aria-label", "Resize the bytes and plan panes");
  handle.tabIndex = 0;

  const root = document.documentElement.style;
  const maxHeight = () => {
    const offset =
      top.getBoundingClientRect().top - container.getBoundingClientRect().top;
    return Math.max(
      MIN_TOP_HEIGHT,
      container.clientHeight - offset - MIN_TABLE_HEIGHT - 20,
    );
  };
  const setHeight = (next: number) => {
    const height = Math.round(
      Math.min(maxHeight(), Math.max(MIN_TOP_HEIGHT, next)),
    );
    root.setProperty("--ir-top", `${height}px`);
    handle.setAttribute("aria-valuenow", String(height));
  };

  handle.addEventListener(
    "pointerdown",
    (event) => {
      event.preventDefault();
      handle.setPointerCapture(event.pointerId);
      const startY = event.clientY;
      const startHeight = top.getBoundingClientRect().height;
      const move = (moved: PointerEvent) =>
        setHeight(startHeight + (moved.clientY - startY));
      const end = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", end);
        handle.removeEventListener("pointercancel", end);
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", end);
      handle.addEventListener("pointercancel", end);
    },
    { signal },
  );
  handle.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      event.preventDefault();
      const current = top.getBoundingClientRect().height || DEFAULT_TOP_HEIGHT;
      setHeight(current + (event.key === "ArrowDown" ? 24 : -24));
    },
    { signal },
  );
  return handle;
}

function paneSwitch(container: HTMLElement) {
  const bar = el("div", "ir-switch");
  for (const [pane, label] of [
    ["dump", "Bytes"],
    ["tree", "Plan"],
    ["table", "Explanation"],
  ]) {
    const button = el("button", "ir-switch-button", label);
    button.type = "button";
    button.dataset.pane = pane;
    button.setAttribute(
      "aria-pressed",
      String(container.dataset.pane === pane),
    );
    button.addEventListener("click", () => {
      container.dataset.pane = pane;
      bar
        .querySelectorAll("button")
        .forEach((b) =>
          b.setAttribute("aria-pressed", String(b.dataset.pane === pane)),
        );
    });
    bar.append(button);
  }
  return bar;
}

function treePane(tree: IrNode[]) {
  const pane = el("div", "ir-pane ir-tree");
  pane.setAttribute("role", "tree");
  pane.setAttribute("aria-label", "Plan object");
  tree.forEach((node, index) => {
    const line = el("div", "ir-node wire-r-body");
    line.dataset.node = String(index);
    line.setAttribute("role", "treeitem");
    line.style.paddingLeft = `${6 + node.depth * 14}px`;
    if (node.hasChildren) {
      const toggle = el("button", "ir-toggle", "▾");
      toggle.type = "button";
      toggle.dataset.toggle = String(index);
      toggle.setAttribute("aria-expanded", "true");
      toggle.setAttribute("aria-label", `Collapse ${node.label}`);
      line.append(toggle);
    } else {
      line.append(el("span", "ir-toggle ir-toggle-empty"));
    }
    line.append(el("span", "ir-label", node.label));
    if (node.tokens.length) line.append(" ");
    for (const token of node.tokens) line.append(tokenEl(token));
    pane.append(line);
  });
  return pane;
}

function tokenEl(token: Token) {
  const node = el("span", `ir-tok ir-${token.type}`, token.text);
  if (token.str !== undefined) {
    node.dataset.str = String(token.str);
    node.classList.add("ir-in-table");
  }
  if (token.full) node.title = token.full;
  return node;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function region(doc: WireDoc, offset: number): Region {
  if (offset < WIRE_HEADER_BYTES) return "header";
  return offset < doc.tableOffset ? "body" : "table";
}

function summary(doc: WireDoc, tree: IrNode[]) {
  const strip = el("div", "wire-summary");
  const items: [string, string][] = [
    ["plan", doc.kind],
    ["version", String(doc.version)],
    ["size", `${doc.bytes.length} bytes`],
    ["body", `0x${hex(WIRE_HEADER_BYTES, 4)}–0x${hex(doc.tableOffset, 4)}`],
    ["strings", `${doc.stringCount} from 0x${hex(doc.tableOffset, 4)}`],
    ["tree", `${tree.length} nodes`],
  ];
  for (const [label, value] of items) {
    const item = el("span", "wire-summary-item");
    item.append(el("span", "wire-summary-label", label), el("b", "", value));
    strip.append(item);
  }
  const legend = el("span", "wire-legend");
  for (const name of ["header", "body", "table"] as Region[]) {
    const swatch = el(
      "span",
      `wire-swatch wire-r-${name}`,
      name === "table" ? "string table" : name,
    );
    legend.append(swatch);
  }
  strip.append(legend);
  return strip;
}

function dump(doc: WireDoc) {
  const grid = el("div", "wire-dump");
  grid.setAttribute("role", "img");
  grid.setAttribute("aria-label", "Hex dump of the plan buffer");
  for (let base = 0; base < doc.bytes.length; base += ROW_BYTES) {
    const row = el("div", "wire-dump-row");
    row.append(el("span", "wire-offset", hex(base, 4)));
    const cells = el("span", "wire-cells");
    const text = el("span", "wire-ascii");
    const end = Math.min(base + ROW_BYTES, doc.bytes.length);
    for (let i = base; i < end; i++) {
      const value = doc.bytes[i];
      const cell = el(
        "span",
        `wire-byte wire-r-${region(doc, i)}`,
        hex(value, 2),
      );
      cell.dataset.at = String(i);
      cells.append(cell);
      const printable = value >= 32 && value < 127;
      const ch = el(
        "span",
        printable ? "" : "wire-dim",
        printable ? String.fromCharCode(value) : ".",
      );
      ch.dataset.at = String(i);
      text.append(ch);
    }
    row.append(cells, text);
    grid.append(row);
  }
  return grid;
}

function table(doc: WireDoc) {
  const wrap = el("div", "ir-pane wire-table-wrap");
  const table = el("table", "wire-table");
  const head = el("tr");
  for (const label of ["Offset", "Bytes", "Meaning"])
    head.append(el("th", "", label));
  const thead = el("thead");
  thead.append(head);
  table.append(thead);
  const body = el("tbody");
  doc.rows.forEach((row, index) => {
    const tr = el(
      "tr",
      `wire-row ${row.error ? "wire-error" : `wire-r-${region(doc, row.start)}`}`,
    );
    tr.dataset.row = String(index);
    tr.append(
      el("td", "wire-offset", hex(row.start, 4)),
      bytesCell(doc, row),
      meaningCell(row),
    );
    body.append(tr);
  });
  table.append(body);
  wrap.append(table);
  return wrap;
}

function bytesCell(doc: WireDoc, row: WireRow) {
  const cell = el("td", "wire-bytes");
  const shown = Math.min(row.end - row.start, 8);
  cell.textContent = Array.from(
    doc.bytes.subarray(row.start, row.start + shown),
    (b) => hex(b, 2),
  ).join(" ");
  if (row.end - row.start > shown) {
    const more = el("span", "wire-more", ` +${row.end - row.start - shown}`);
    more.title = Array.from(doc.bytes.subarray(row.start, row.end), (b) =>
      hex(b, 2),
    ).join(" ");
    cell.append(more);
  }
  return cell;
}

// Colours the things a reader looks for: references, labels, numbers, strings.
const TOKEN =
  /("(?:[^"\\]|\\.)*")|(\(str \d+\))|(\b0x[0-9a-f]+\b|\b\d+(?::\d+)?\b)|\b(non-null|always|none|absent|true|false|null|undefined)\b/g;

function meaningCell(row: WireRow) {
  const cell = el("td", "wire-meaning");
  const indent = el("span", "wire-indent");
  indent.style.paddingLeft = `${row.depth * 14}px`;
  cell.append(indent);
  const split = row.text.indexOf(": ");
  const label =
    split > 0 && split < 34 && !row.text.slice(0, split).includes('"')
      ? split + 1
      : 0;
  if (label) cell.append(el("span", "wire-label", row.text.slice(0, label)));
  const rest = row.text.slice(label);
  let last = 0;
  TOKEN.lastIndex = 0;
  for (let match = TOKEN.exec(rest); match; match = TOKEN.exec(rest)) {
    const at = match.index;
    if (at > last) cell.append(rest.slice(last, at));
    const kind = match[1]
      ? "string"
      : match[2]
        ? "ref"
        : match[3]
          ? "number"
          : "keyword";
    cell.append(el("span", `wire-${kind}`, match[0]));
    last = at + match[0].length;
  }
  if (last < rest.length) cell.append(rest.slice(last));
  return cell;
}

// Hovering highlights; clicking selects and brings the other panes to the
// selection. The selection stays until another click or Escape.
function link(
  container: HTMLElement,
  doc: WireDoc,
  tree: IrNode[],
  signal: AbortSignal,
) {
  const dumpPane = container.querySelector<HTMLElement>(".wire-dump")!;
  const tablePane = container.querySelector<HTMLElement>(".wire-table-wrap")!;
  const treeEl = container.querySelector<HTMLElement>(".ir-tree")!;
  const rowEls = Array.from(
    container.querySelectorAll<HTMLElement>("tr[data-row]"),
  );
  const nodeEls = Array.from(treeEl.querySelectorAll<HTMLElement>(".ir-node"));
  const byteEls = new Map<number, HTMLElement[]>();
  container.querySelectorAll<HTMLElement>("[data-at]").forEach((node) => {
    const at = Number(node.dataset.at);
    byteEls.set(at, [...(byteEls.get(at) ?? []), node]);
  });

  // Which tree node shows a record, and the records that a node stands for.
  const index = indexPaths(tree);
  const rowNode = doc.rows.map((row) =>
    row.path === undefined || row.error ? -1 : nodeForPath(index, row.path),
  );
  const nodeRows: number[][] = tree.map(() => []);
  rowNode.forEach((node, row) => {
    if (node >= 0) nodeRows[node].push(row);
  });
  // A node that no record points at stands for its parent's records.
  tree.forEach((node, i) => {
    if (!nodeRows[i].length && node.parent >= 0) {
      nodeRows[i] = nodeRows[node.parent];
    }
  });
  const strRow = new Map<number, number>();
  doc.rows.forEach((row, i) => {
    if (row.str !== undefined) strRow.set(row.str, i);
  });

  interface Target {
    rows: number[];
    nodes: number[];
    strs: number[];
  }
  const rowAt = (at: number) => {
    let found = -1;
    for (let i = 0; i < doc.rows.length; i++) {
      const row = doc.rows[i];
      if (!row.error && at >= row.start && at < row.end) found = i;
    }
    return found;
  };
  const forRow = (row: number): Target => {
    const record = doc.rows[row];
    return {
      rows: [row],
      nodes: rowNode[row] >= 0 ? [rowNode[row]] : [],
      strs: record?.str !== undefined ? [record.str] : [],
    };
  };
  const targetOf = (element: HTMLElement): Target | undefined => {
    const token = element.closest<HTMLElement>("[data-str]");
    const node = element.closest<HTMLElement>("[data-node]");
    if (node && !element.closest("[data-toggle]")) {
      const n = Number(node.dataset.node);
      if (token) {
        // A string stands for its own table entry, not for the whole node.
        const s = Number(token.dataset.str);
        const at = strRow.get(s);
        return { rows: at === undefined ? [] : [at], nodes: [n], strs: [s] };
      }
      return { rows: [...nodeRows[n]], nodes: [n], strs: [] };
    }
    const tr = element.closest<HTMLElement>("tr[data-row]");
    if (tr) return forRow(Number(tr.dataset.row));
    const byte = element.closest<HTMLElement>("[data-at]");
    if (byte) {
      const row = rowAt(Number(byte.dataset.at));
      return row >= 0 ? forRow(row) : undefined;
    }
    return undefined;
  };

  const mark = (target: Target, className: string) => {
    for (const row of target.rows) {
      const record = doc.rows[row];
      rowEls[row]?.classList.add(className);
      for (let at = record.start; at < record.end; at++) {
        byteEls.get(at)?.forEach((node) => node.classList.add(className));
      }
    }
    for (const n of target.nodes) nodeEls[n]?.classList.add(className);
    for (const s of target.strs) {
      treeEl
        .querySelectorAll(`[data-str="${s}"]`)
        .forEach((node) => node.classList.add(className));
    }
  };
  const unmark = (className: string) => {
    container
      .querySelectorAll(`.${className}`)
      .forEach((node) => node.classList.remove(className));
  };

  // Sets a pane's own scroll position, so the page never moves.
  const reveal = (
    pane: HTMLElement,
    node: HTMLElement | undefined,
    inset = 0,
  ) => {
    if (!node || !pane.clientHeight) return;
    const offset =
      node.getBoundingClientRect().top - pane.getBoundingClientRect().top;
    pane.scrollTop += offset - inset - (pane.clientHeight - inset) / 2;
  };

  // Collapsing hides a node's descendants.
  const collapsed = new Set<number>();
  const hidden: boolean[] = [];
  const applyCollapse = () => {
    tree.forEach((node, i) => {
      const parent = node.parent;
      hidden[i] = parent >= 0 && (hidden[parent] || collapsed.has(parent));
      nodeEls[i].hidden = hidden[i];
    });
  };
  const expandTo = (n: number) => {
    let changed = false;
    for (let p = tree[n]?.parent ?? -1; p >= 0; p = tree[p].parent) {
      if (collapsed.delete(p)) {
        changed = true;
        const toggle = nodeEls[p].querySelector<HTMLElement>("[data-toggle]");
        toggle?.setAttribute("aria-expanded", "true");
        if (toggle) toggle.textContent = "▾";
      }
    }
    if (changed) applyCollapse();
  };

  let selected: Target | undefined;
  const key = (target: Target) =>
    `${target.rows.join(",")}|${target.nodes.join(",")}|${target.strs.join(",")}`;
  const select = (
    target: Target | undefined,
    from: "dump" | "tree" | "table",
  ) => {
    unmark("is-selected");
    selected = target;
    if (!target) return;
    target.nodes.forEach(expandTo);
    mark(target, "is-selected");
    const row = target.rows[0];
    if (row === undefined && target.nodes[0] === undefined) return;
    if (from !== "dump" && row !== undefined) {
      reveal(dumpPane, byteEls.get(doc.rows[row].start)?.[0]);
    }
    if (from !== "table" && row !== undefined) {
      const head = tablePane.querySelector<HTMLElement>("thead");
      reveal(tablePane, rowEls[row], head?.offsetHeight ?? 0);
    }
    if (from !== "tree" && target.nodes[0] !== undefined) {
      reveal(treeEl, nodeEls[target.nodes[0]]);
    }
  };

  container.addEventListener(
    "mouseover",
    (event) => {
      unmark("is-linked");
      const target = targetOf(event.target as HTMLElement);
      if (target) mark(target, "is-linked");
    },
    { signal },
  );
  container.addEventListener("mouseleave", () => unmark("is-linked"), {
    signal,
  });
  container.addEventListener(
    "click",
    (event) => {
      const element = event.target as HTMLElement;
      const toggle = element.closest<HTMLElement>("[data-toggle]");
      if (toggle) {
        const n = Number(toggle.dataset.toggle);
        const open = collapsed.has(n);
        if (open) collapsed.delete(n);
        else collapsed.add(n);
        toggle.setAttribute("aria-expanded", String(open));
        toggle.textContent = open ? "▾" : "▸";
        applyCollapse();
        return;
      }
      const from = element.closest("[data-node]")
        ? "tree"
        : element.closest("tr[data-row]")
          ? "table"
          : "dump";
      const target = targetOf(element);
      if (!target || (selected && key(selected) === key(target))) {
        select(undefined, from);
      } else select(target, from);
    },
    { signal },
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && selected && !container.hidden) {
        select(undefined, "dump");
      }
    },
    { signal },
  );
}
