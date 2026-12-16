// Decodes a graphql-jit plan buffer into annotated rows, following the wire
// format spec: a header, one body (executor or coercer) and a string table.
const decoder = new TextDecoder();
const OPERATIONS = ["query", "mutation", "subscription"];
const BUILTIN_SCALARS = ["", "ID", "String", "Boolean", "Int", "Float"];
const HEADER_BYTES = 10;

/** One decoded record: the bytes it covers and what they mean. */
export interface WireRow {
  start: number;
  end: number;
  depth: number;
  text: string;
  error?: boolean;
  /** Where this record sits in the plan object, like `fields[0].value`. */
  path?: string;
  /** For a string table entry: its index. */
  str?: number;
}

export interface WireDoc {
  bytes: Uint8Array;
  kind: string;
  version: number;
  tableOffset: number;
  stringCount: number;
  strings: string[];
  rows: WireRow[];
}

export const WIRE_HEADER_BYTES = HEADER_BYTES;

export function decodeWire(bytes: Uint8Array): WireDoc {
  const magic = decoder.decode(bytes.subarray(0, 4));
  const doc: WireDoc = {
    bytes,
    kind: "unknown",
    version: bytes[4] ?? 0,
    tableOffset: bytes.length,
    stringCount: 0,
    strings: [],
    rows: [],
  };
  if (bytes.length < HEADER_BYTES || magic !== "GJIT") {
    doc.rows.push({
      start: 0,
      end: Math.min(4, bytes.length),
      depth: 0,
      text: `Not a GJIT buffer (${bytes.length} bytes, starts with ${JSON.stringify(magic)})`,
      error: true,
    });
    return doc;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tableOffset = view.getUint32(5, true);
  const strings = readStrings(bytes, tableOffset);
  const reader = new WireReader(bytes, strings);
  const kind = bytes[9];
  doc.tableOffset = tableOffset;
  doc.stringCount = strings.length;
  doc.strings = strings;
  doc.kind = kind === 0 ? "executor" : kind === 1 ? "coercer" : "unknown";

  reader.header(0, 4, `magic ${JSON.stringify(magic)}`);
  reader.header(4, 5, `version ${bytes[4]}`);
  reader.header(
    5,
    9,
    `string table starts at 0x${hex(tableOffset, 4)} (${bytes.length} bytes in total)`,
  );
  reader.header(9, 10, `plan kind: ${doc.kind}`);

  try {
    if (kind === 0) reader.executor();
    else if (kind === 1) reader.coercer();
    else throw new Error(`unknown plan kind ${kind}`);
    if (reader.pos !== tableOffset) {
      reader.note(
        `body ended at 0x${hex(reader.pos, 4)}, but the string table starts at 0x${hex(tableOffset, 4)}`,
      );
    }
  } catch (error) {
    reader.note(
      `cannot decode further at 0x${hex(reader.pos, 4)}: ${error instanceof Error ? error.message : error}`,
    );
  }

  reader.depth = 0;
  reader.pos = tableOffset;
  try {
    reader.stringTable();
  } catch (error) {
    reader.note(
      `cannot decode the string table: ${error instanceof Error ? error.message : error}`,
    );
  }
  doc.rows = reader.rows;
  return doc;
}

function readStrings(bytes: Uint8Array, offset: number) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const strings: string[] = [];
  let cursor = offset;
  let count = 0;
  for (let shift = 0; cursor < bytes.length && shift < 35; shift += 7) {
    const byte = bytes[cursor++];
    count += (byte & 127) * 2 ** shift;
    if (byte < 128) break;
  }
  for (let index = 0; index < count && cursor + 4 <= bytes.length; index++) {
    const length = view.getUint32(cursor, true);
    cursor += 4;
    strings.push(decoder.decode(bytes.subarray(cursor, cursor + length)));
    cursor += length;
  }
  return strings;
}

class WireReader {
  pos = 0;
  depth = 0;
  rows: WireRow[] = [];
  bytes: Uint8Array;
  strings: string[];

  constructor(bytes: Uint8Array, strings: string[]) {
    this.bytes = bytes;
    this.strings = strings;
  }

  // ---- output

  emit(start: number, text: string, path?: string) {
    this.rows.push({ start, end: this.pos, depth: this.depth, text, path });
  }

  header(start: number, end: number, text: string) {
    this.pos = end;
    this.emit(start, text);
  }

  note(text: string) {
    this.rows.push({
      start: this.pos,
      end: this.pos,
      depth: 0,
      text,
      error: true,
    });
  }

  // ---- primitives

  byte() {
    if (this.pos >= this.bytes.length) throw new Error("truncated input");
    return this.bytes[this.pos++];
  }

  uint() {
    let value = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = this.byte();
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error("number longer than five bytes");
  }

  bool() {
    const value = this.byte();
    if (value > 1) throw new Error(`invalid boolean ${value}`);
    return value === 1;
  }

  f64() {
    if (this.pos + 8 > this.bytes.length) throw new Error("truncated input");
    const view = new DataView(
      this.bytes.buffer,
      this.bytes.byteOffset,
      this.bytes.byteLength,
    );
    const value = view.getFloat64(this.pos, true);
    this.pos += 8;
    return Object.is(value, -0) ? "-0" : String(value);
  }

  /** A string table reference, shown as its text and its index. */
  str() {
    const index = this.uint();
    return `${this.plain(index)} (str ${index})`;
  }

  plain(index: number) {
    const text = this.strings[index];
    if (text === undefined) throw new Error(`string ${index} does not exist`);
    return JSON.stringify(text);
  }

  strList() {
    const count = this.count();
    const items: string[] = [];
    for (let i = 0; i < count; i++) items.push(this.plain(this.uint()));
    return `[${items.join(", ")}]`;
  }

  uintList() {
    const count = this.count();
    const items: number[] = [];
    for (let i = 0; i < count; i++) items.push(this.uint());
    return `[${items.join(", ")}]`;
  }

  locations() {
    const count = this.count();
    const items: string[] = [];
    for (let i = 0; i < count; i++) items.push(`${this.uint()}:${this.uint()}`);
    return items.length ? items.join(", ") : "no location";
  }

  /** A length prefix. Every item takes at least one byte. */
  count() {
    const count = this.uint();
    if (count > this.bytes.length - this.pos) {
      throw new Error(`a count of ${count} does not fit in the buffer`);
    }
    return count;
  }

  vec(label: string, path: string, item: (index: number) => void) {
    const at = this.pos;
    const count = this.count();
    this.emit(at, `${label}: ${count}`, path);
    this.depth++;
    for (let i = 0; i < count; i++) item(i);
    this.depth--;
  }

  // ---- executor body

  executor() {
    let at = this.pos;
    const operation = this.byte();
    this.emit(
      at,
      `operation: ${OPERATIONS[operation] ?? "unknown"}`,
      "operation",
    );
    at = this.pos;
    this.emit(at, `root type: ${this.str()}`, "root");
    this.vec("AST field nodes", "nodes", (i) => {
      const start = this.pos;
      const name = this.str();
      const line = this.uint();
      const column = this.uint();
      this.emit(
        start,
        `node ${i}: ${name} at ${line && column ? `${line}:${column}` : "no location"}`,
        `nodes[${i}]`,
      );
    });
    this.vec("shared conditions", "conditions", (i) =>
      this.condition(`condition ${i}`, `conditions[${i}]`),
    );
    this.vec("procedures", "procedures", (i) => {
      const start = this.pos;
      const parent = this.str();
      const nodes = this.uintList();
      this.emit(
        start,
        `procedure ${i}: parent type ${parent}, AST nodes ${nodes}`,
        `procedures[${i}]`,
      );
      this.depth++;
      this.value("completion", `procedures[${i}].value`);
      this.depth--;
    });
    this.vec("root fields", "fields", (i) => this.field(`fields[${i}]`));
  }

  field(path: string) {
    const start = this.pos;
    const id = this.uint();
    const key = this.str();
    const name = this.str();
    const nodes = this.uintList();
    this.emit(
      start,
      `field ${id}: response key ${key}, schema field ${name}, AST nodes ${nodes}`,
      path,
    );
    this.depth++;
    this.condition("included when", `${path}.include`);
    const at = this.pos;
    const hasResolver = this.bool();
    this.emit(
      at,
      hasResolver
        ? "resolver: called with the arguments below"
        : "resolver: none, reads the property of the parent value",
      `${path}.resolver`,
    );
    if (hasResolver) this.args(`${path}.resolver`);
    this.value("completion", `${path}.value`);
    this.depth--;
  }

  condition(label: string, path: string) {
    const at = this.pos;
    const tag = this.byte();
    switch (tag) {
      case 0:
        return this.emit(at, `${label}: always`, path);
      case 1: {
        const skip = this.boolOperand();
        const include = this.boolOperand();
        return this.emit(
          at,
          `${label}: @skip(if: ${skip}) and @include(if: ${include})`,
          path,
        );
      }
      case 2:
      case 3: {
        const count = this.count();
        this.emit(
          at,
          `${label}: ${tag === 2 ? "all" : "any"} of ${count}`,
          path,
        );
        this.depth++;
        for (let i = 0; i < count; i++) {
          this.condition("part", `${path}.parts[${i}]`);
        }
        this.depth--;
        return;
      }
      case 4:
        return this.emit(at, `${label}: shared condition ${this.uint()}`, path);
      default:
        throw new Error(`unknown condition tag ${tag}`);
    }
  }

  boolOperand() {
    const tag = this.byte();
    switch (tag) {
      case 0:
        return "absent";
      case 1:
        return "false";
      case 2:
        return "true";
      case 3:
        return `variable $${JSON.parse(this.plain(this.uint()))}`;
      default:
        throw new Error(`unknown operand tag ${tag}`);
    }
  }

  value(label: string, path: string) {
    const at = this.pos;
    const tag = this.byte();
    if (tag === 0) return this.emit(at, `${label}: __typename`, path);
    if (tag === 5) {
      const type = this.str();
      const procedure = this.uint();
      return this.emit(
        at,
        `${label}: call procedure ${procedure} for concrete type ${type}`,
        path,
      );
    }
    if (tag > 5) throw new Error(`unknown completion tag ${tag}`);

    const flags = this.byte();
    const nonNull = flags & 1 ? ", non-null" : "";
    if (tag === 3) {
      this.emit(at, `${label}: list${nonNull}`, path);
      this.depth++;
      this.value("item", `${path}.item`);
      this.depth--;
      return;
    }
    const type = this.str();
    if (tag === 1) {
      return this.emit(
        at,
        `${label}: leaf ${type}${nonNull}${flags & 2 ? ", raw (not serialized)" : ""}`,
        path,
      );
    }
    if (tag === 2) {
      this.emit(
        at,
        `${label}: object ${type}${nonNull}${flags & 2 ? ", isTypeOf checked" : ""}`,
        path,
      );
      this.depth++;
      this.vec("fields", `${path}.fields`, (i) =>
        this.field(`${path}.fields[${i}]`),
      );
      this.depth--;
      return;
    }
    this.emit(
      at,
      `${label}: abstract ${type}${nonNull}${flags & 2 ? ", synchronous dispatch" : ""}`,
      path,
    );
    this.depth++;
    this.vec("cases, one per possible type", `${path}.cases`, (i) =>
      this.value("case", `${path}.cases[${i}]`),
    );
    this.depth--;
  }

  args(path: string) {
    this.depth++;
    const at = this.pos;
    this.emit(at, `literal bindings: ${this.uint()}`, `${path}.literals`);
    this.vec("argument values", `${path}.values`, (i) => {
      const start = this.pos;
      const name = this.str();
      this.emit(start, `argument ${name} =`, `${path}.values[${i}]`);
      this.depth++;
      this.input(`${path}.values[${i}].value`);
      this.depth--;
    });
    this.vec("literals parsed at run time", `${path}.parsed`, (i) => {
      const start = this.pos;
      const parser = this.uint();
      const arg = this.str();
      const type = this.str();
      const printed = this.str();
      const locations = this.locations();
      this.emit(
        start,
        `parser ${parser}: argument ${arg} of type ${type}, printed ${printed}, at ${locations}`,
        `${path}.parsed[${i}]`,
      );
    });
    this.vec("variable uses", `${path}.variables`, (i) => {
      const start = this.pos;
      const name = this.str();
      const target = this.strList();
      const tag = this.byte();
      let check: string;
      if (tag === 0) check = "unchecked";
      else if (tag === 1) {
        check = `non-null with default, null message ${this.str()}, at ${this.locations()}`;
      } else if (tag === 2) {
        const nullMessage = this.str();
        const missingMessage = this.str();
        check = `non-null, null message ${nullMessage}, missing message ${missingMessage}, at ${this.locations()}`;
      } else throw new Error(`unknown requirement tag ${tag}`);
      this.emit(
        start,
        `variable ${name} goes to arguments${target}; ${check}`,
        `${path}.variables[${i}]`,
      );
    });
    this.depth--;
  }

  input(path: string) {
    const at = this.pos;
    const tag = this.byte();
    switch (tag) {
      case 0:
        return this.emit(at, "hole (absent array element)", path);
      case 1:
        return this.emit(at, "null", path);
      case 2:
        return this.emit(at, "undefined", path);
      case 3:
        return this.emit(at, "false", path);
      case 4:
        return this.emit(at, "true", path);
      case 5:
        return this.emit(at, `number ${this.f64()}`, path);
      case 6:
        return this.emit(at, `date, ${this.f64()} ms since the epoch`, path);
      case 7:
        return this.emit(at, `string ${this.str()}`, path);
      case 8: {
        const count = this.count();
        this.emit(at, `list of ${count}`, path);
        this.depth++;
        for (let i = 0; i < count; i++) this.input(`${path}.items[${i}]`);
        this.depth--;
        return;
      }
      case 9: {
        const nullProto = this.bool();
        const count = this.count();
        this.emit(
          at,
          `object with ${count} entries${nullProto ? ", null prototype" : ""}`,
          path,
        );
        this.depth++;
        for (let i = 0; i < count; i++) {
          const start = this.pos;
          this.emit(start, `key ${this.str()}:`, `${path}.entries[${i}]`);
          this.depth++;
          this.input(`${path}.entries[${i}].value`);
          this.depth--;
        }
        this.depth--;
        return;
      }
      case 10:
        return this.emit(
          at,
          `bound value ${this.uint()} (a live value held by JS)`,
          path,
        );
      case 11:
        return this.emit(at, `result of parser ${this.uint()}`, path);
      case 12:
        return this.emit(
          at,
          `call bound value ${this.uint()} with no arguments`,
          path,
        );
      case 13:
        return this.emit(
          at,
          `call result of parser ${this.uint()} with no arguments`,
          path,
        );
      default:
        throw new Error(`unknown input tag ${tag}`);
    }
  }

  // ---- coercer body

  coercer() {
    const at = this.pos;
    this.emit(
      at,
      `dependencies: ${this.uint()} (live values held by JS)`,
      "dependencyCount",
    );
    this.vec("variables", "variables", (i) => {
      const start = this.pos;
      const name = this.str();
      const ownKeyOnly = this.bool();
      const locations = this.locations();
      this.emit(
        start,
        `variable ${name}${ownKeyOnly ? ", own key only" : ""}, defined at ${locations}`,
        `variables[${i}]`,
      );
      this.depth++;
      this.coercionInput(`variables[${i}]`);
      this.depth--;
    });
    this.vec("input object parsers", "parsers", (i) => {
      const start = this.pos;
      const name = this.str();
      const oneOf = this.bool();
      this.emit(
        start,
        `parser ${i}: input object ${name}${oneOf ? ", @oneOf" : ""}`,
        `parsers[${i}]`,
      );
      this.depth++;
      this.vec("fields", `parsers[${i}].fields`, (j) => {
        const fieldAt = this.pos;
        const field = `parsers[${i}].fields[${j}]`;
        this.emit(fieldAt, `field ${this.str()}:`, field);
        this.depth++;
        this.coercionInput(field);
        this.depth--;
      });
      this.depth--;
    });
  }

  coercionInput(owner: string) {
    // A list continues into its item plan, which has no default of its own.
    let plan = `${owner}.plan`;
    let at = this.pos;
    const tag = this.byte();
    if (tag === 0) this.emit(at, "default: none", `${plan}.default`);
    else if (tag === 1) {
      this.emit(at, "default: constant", `${plan}.default`);
      this.depth++;
      this.input(`${plan}.default.value`);
      this.depth--;
    } else if (tag === 2) {
      const dependency = this.uint();
      this.emit(
        at,
        `default: coerce the literal again with dependency ${dependency}, message suffix ${this.str()}`,
        `${plan}.default`,
      );
    } else throw new Error(`unknown default tag ${tag}`);

    let layers = 0;
    for (;;) {
      at = this.pos;
      const nonNull = this.bool();
      const type = this.str();
      const kind = this.byte();
      const prefix = `type ${type}${nonNull ? ", non-null" : ""}: `;
      if (kind === 0) {
        this.emit(at, `${prefix}list, the next layer is its items`, plan);
        this.depth++;
        layers++;
        plan += ".value.item";
        continue;
      }
      if (kind >= 1 && kind <= 5) {
        this.emit(
          at,
          `${prefix}built-in scalar ${BUILTIN_SCALARS[kind]}`,
          plan,
        );
      } else if (kind === 6) {
        const name = this.str();
        this.emit(
          at,
          `${prefix}custom scalar ${name}, parse with dependency ${this.uint()}`,
          plan,
        );
      } else if (kind === 7) {
        const name = this.str();
        this.emit(
          at,
          `${prefix}enum ${name}, look up with dependency ${this.uint()}`,
          plan,
        );
      } else if (kind === 8) {
        this.emit(at, `${prefix}input object, parser ${this.uint()}`, plan);
      } else throw new Error(`unknown type tag ${kind}`);
      break;
    }
    this.depth -= layers;
  }

  // ---- string table

  stringTable() {
    const at = this.pos;
    const count = this.count();
    this.emit(at, `string table: ${count} strings`);
    this.depth++;
    for (let i = 0; i < count; i++) {
      const start = this.pos;
      if (this.pos + 4 > this.bytes.length) throw new Error("truncated input");
      const view = new DataView(
        this.bytes.buffer,
        this.bytes.byteOffset,
        this.bytes.byteLength,
      );
      const length = view.getUint32(this.pos, true);
      this.pos += 4;
      if (this.pos + length > this.bytes.length)
        throw new Error("truncated input");
      const text = decoder.decode(
        this.bytes.subarray(this.pos, this.pos + length),
      );
      this.pos += length;
      this.emit(start, `str ${i} = ${JSON.stringify(text)} (length ${length})`);
      this.rows[this.rows.length - 1].str = i;
    }
    this.depth--;
    if (this.pos !== this.bytes.length) {
      this.note(
        `${this.bytes.length - this.pos} unread bytes after the string table`,
      );
    }
  }
}

export function hex(value: number, width: number) {
  return value.toString(16).padStart(width, "0");
}
