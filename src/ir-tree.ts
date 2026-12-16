// A tree of a plan object. Every property gets its own row, nested where the
// plan is nested; only short lists of plain values share a row. The `path` of
// each node is the path the wire decoder reports, which links the tree to the
// bytes.

export type TokenType = "key" | "str" | "tag" | "num" | "kw" | "loc" | "punct";

export interface Token {
  type: TokenType;
  text: string;
  /** For a string that is stored in the string table: its index. */
  str?: number;
  /** The whole text when `text` was shortened. */
  full?: string;
}

export interface IrNode {
  path: string;
  depth: number;
  parent: number;
  label: string;
  tokens: Token[];
  hasChildren: boolean;
}

const MAX_DEPTH = 400;
const MAX_TEXT = 72;

type Obj = Record<string, unknown>;

function isObject(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A source location, {line, column}, is written as `line:column`. */
function isLoc(value: unknown): value is { line: number; column: number } {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === 2 &&
    typeof value.line === "number" &&
    typeof value.column === "number"
  );
}

function isAtom(value: unknown) {
  return value === null || typeof value !== "object" || isLoc(value);
}

function isInlineArray(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.every(isAtom);
}

function entries(value: Obj) {
  return Object.entries(value).filter(([, item]) => item !== undefined);
}

/** Values that the wire stores as a tag byte, not as a string table entry. */
function isTag(key: string, parent: Obj | undefined) {
  return (
    key === "kind" ||
    key === "operation" ||
    (key === "scalar" && parent?.kind === "builtin")
  );
}

export function buildTree(
  plan: unknown,
  strings: string[],
  title: string,
): IrNode[] {
  const nodes: IrNode[] = [];
  const stringIndex = new Map<string, number>();
  strings.forEach((text, index) => {
    if (!stringIndex.has(text)) stringIndex.set(text, index);
  });

  const punct = (text: string): Token => ({ type: "punct", text });

  function atom(value: unknown, key: string, parent: Obj | undefined): Token {
    if (value === null) return { type: "kw", text: "null" };
    if (typeof value === "boolean") return { type: "kw", text: String(value) };
    if (typeof value === "number") {
      return { type: "num", text: Object.is(value, -0) ? "-0" : String(value) };
    }
    if (typeof value === "string") {
      if (isTag(key, parent)) return { type: "tag", text: value };
      const quoted = JSON.stringify(value);
      const text =
        quoted.length > MAX_TEXT
          ? quoted.slice(0, MAX_TEXT - 1) + '…"'
          : quoted;
      const token: Token = { type: "str", text };
      if (text !== quoted) token.full = quoted;
      const index = stringIndex.get(value);
      if (index !== undefined) token.str = index;
      return token;
    }
    if (isLoc(value)) {
      return { type: "loc", text: `${value.line}:${value.column}` };
    }
    return { type: "kw", text: String(value) };
  }

  function list(value: unknown[], key: string, parent: Obj | undefined) {
    const tokens: Token[] = [punct("[")];
    value.forEach((item, i) => {
      if (i > 0) tokens.push(punct(", "));
      tokens.push(atom(item, key, parent));
    });
    tokens.push(punct("]"));
    return tokens;
  }

  function add(
    value: unknown,
    path: string,
    label: string,
    depth: number,
    parent: number,
    key = "",
    owner?: Obj,
  ) {
    const index = nodes.length;
    const node: IrNode = {
      path,
      depth,
      parent,
      label,
      tokens: [],
      hasChildren: false,
    };
    nodes.push(node);
    if (depth > MAX_DEPTH) {
      node.tokens = [{ type: "kw", text: "… nested too deeply to show" }];
      return;
    }
    if (isObject(value) && !isLoc(value)) {
      const own = entries(value);
      if (!own.length) {
        node.tokens = [{ type: "punct", text: "{}" }];
        return;
      }
      for (const [name, item] of own) {
        const next = path ? `${path}.${name}` : name;
        if (Array.isArray(item) && !isInlineArray(item)) {
          item.forEach((element, i) =>
            add(
              element,
              `${next}[${i}]`,
              `${name}[${i}]`,
              depth + 1,
              index,
              name,
              value,
            ),
          );
        } else {
          add(item, next, name, depth + 1, index, name, value);
        }
      }
      node.hasChildren = true;
    } else if (Array.isArray(value)) {
      if (isInlineArray(value)) {
        node.tokens = list(value, key, owner);
      } else {
        value.forEach((element, i) =>
          add(element, `${path}[${i}]`, `[${i}]`, depth + 1, index),
        );
        node.hasChildren = true;
      }
    } else {
      node.tokens = [atom(value, key, owner)];
    }
  }

  add(plan, "", title, 0, -1);
  return nodes;
}

/** The node that shows a wire record: its own, or the closest one above it. */
export function nodeForPath(index: Map<string, number>, path: string): number {
  let current = path;
  for (;;) {
    const found = index.get(current);
    if (found !== undefined) return found;
    const cut = Math.max(current.lastIndexOf("."), current.lastIndexOf("["));
    if (cut < 0) return index.get("") ?? -1;
    current = current.slice(0, cut);
  }
}

export function indexPaths(nodes: IrNode[]) {
  const index = new Map<string, number>();
  nodes.forEach((node, i) => {
    if (!index.has(node.path)) index.set(node.path, i);
  });
  return index;
}
