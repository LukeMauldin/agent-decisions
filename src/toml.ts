/**
 * A zero-dependency TOML 1.0 subset parser that runs on Bun and Node.js.
 *
 * Supported: comments; bare, quoted, and dotted keys; basic, literal, and
 * multi-line strings; integers (decimal, hex, octal, binary); floats
 * (including inf and nan); booleans; arrays; inline tables; tables; and
 * arrays of tables. Offset/local date-times are rejected, because no
 * agent-decisions file uses them. Duplicate keys and table redefinitions are
 * errors, as in TOML 1.0. Inline tables accept newlines and a trailing comma
 * (TOML 1.1), matching Bun.TOML.parse.
 */

export class TomlError extends SyntaxError {
  readonly line: number;
  readonly column: number;

  constructor(message: string, line: number, column: number) {
    super(`${message} at line ${line}, column ${column}`);
    this.name = "TomlError";
    this.line = line;
    this.column = column;
  }
}

export type TomlTable = { [key: string]: TomlValue };
export type TomlValue = string | number | boolean | TomlValue[] | TomlTable;

/** How a table came to exist, which decides whether it may be extended or redefined. */
type TableKind = "root" | "header" | "implicit" | "dotted" | "inline" | "array-element";

const BARE_KEY = /[A-Za-z0-9_-]/;

class Parser {
  private pos = 0;
  private readonly kinds = new WeakMap<object, TableKind>();
  /** Arrays created by [[header]]; every other array is immutable once parsed. */
  private readonly tableArrays = new WeakSet<object>();
  /** Inline tables and static arrays may not be extended after their definition. */
  private readonly frozen = new WeakSet<object>();

  private readonly src: string;

  constructor(src: string) {
    this.src = src;
  }

  parse(): TomlTable {
    const root: TomlTable = {};
    this.kinds.set(root, "root");
    let current = root;
    if (this.src.charCodeAt(0) === 0xfeff) this.pos = 1;
    for (;;) {
      this.skipBlank();
      if (this.pos >= this.src.length) break;
      const ch = this.src[this.pos];
      if (ch === "[") {
        current = this.src[this.pos + 1] === "[" ? this.tableArrayHeader(root) : this.tableHeader(root);
      } else {
        this.keyValue(current, false);
      }
      this.endOfLine();
    }
    return root;
  }

  // ---------- errors and positions ----------

  private fail(message: string, at: number = this.pos): never {
    let line = 1;
    let column = 1;
    for (let i = 0; i < at && i < this.src.length; i += 1) {
      if (this.src[i] === "\n") {
        line += 1;
        column = 1;
      } else {
        column += 1;
      }
    }
    throw new TomlError(message, line, column);
  }

  // ---------- whitespace, comments, newlines ----------

  private skipWs(): void {
    while (this.src[this.pos] === " " || this.src[this.pos] === "\t") this.pos += 1;
  }

  private comment(): void {
    if (this.src[this.pos] !== "#") return;
    this.pos += 1;
    while (this.pos < this.src.length && this.src[this.pos] !== "\n") {
      const code = this.src.charCodeAt(this.pos);
      if (code === 0x0d && this.src[this.pos + 1] === "\n") break;
      if ((code < 0x20 && code !== 0x09) || code === 0x7f) this.fail("control character in comment");
      this.pos += 1;
    }
  }

  /** Consume one newline if present. */
  private newline(): boolean {
    if (this.src[this.pos] === "\n") {
      this.pos += 1;
      return true;
    }
    if (this.src[this.pos] === "\r" && this.src[this.pos + 1] === "\n") {
      this.pos += 2;
      return true;
    }
    return false;
  }

  /** Skip whitespace, comments, and blank lines between statements. */
  private skipBlank(): void {
    for (;;) {
      this.skipWs();
      this.comment();
      if (!this.newline()) return;
    }
  }

  /** Whitespace, comments, and newlines inside arrays. */
  private skipArrayBlank(): void {
    for (;;) {
      this.skipWs();
      this.comment();
      if (!this.newline()) return;
    }
  }

  private endOfLine(): void {
    this.skipWs();
    this.comment();
    if (this.pos >= this.src.length) return;
    if (!this.newline()) this.fail("expected a newline after the statement");
  }

  // ---------- keys ----------

  private simpleKey(): string {
    const ch = this.src[this.pos];
    if (ch === '"') {
      if (this.src.startsWith('"""', this.pos)) this.fail("multi-line strings cannot be keys");
      return this.basicString();
    }
    if (ch === "'") {
      if (this.src.startsWith("'''", this.pos)) this.fail("multi-line strings cannot be keys");
      return this.literalString();
    }
    const start = this.pos;
    while (this.pos < this.src.length && BARE_KEY.test(this.src[this.pos] as string)) this.pos += 1;
    if (this.pos === start) this.fail("expected a key");
    return this.src.slice(start, this.pos);
  }

  private keyPath(): string[] {
    const keys = [this.simpleKey()];
    for (;;) {
      this.skipWs();
      if (this.src[this.pos] !== ".") return keys;
      this.pos += 1;
      this.skipWs();
      keys.push(this.simpleKey());
    }
  }

  // ---------- tables ----------

  private isTable(value: unknown): value is TomlTable {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  private define(table: TomlTable, key: string, value: TomlValue): void {
    Object.defineProperty(table, key, { value, writable: true, enumerable: true, configurable: true });
  }

  private newTable(kind: TableKind): TomlTable {
    const table: TomlTable = {};
    this.kinds.set(table, kind);
    return table;
  }

  /** Walk the intermediate segments of a [header] path, creating implicit tables. */
  private descendForHeader(root: TomlTable, keys: readonly string[], at: number): TomlTable {
    let node = root;
    for (const key of keys) {
      const existing = Object.hasOwn(node, key) ? node[key] : undefined;
      if (existing === undefined) {
        const created = this.newTable("implicit");
        this.define(node, key, created);
        node = created;
      } else if (Array.isArray(existing)) {
        if (!this.tableArrays.has(existing)) this.fail(`key "${key}" is a static array, not a table`, at);
        node = existing[existing.length - 1] as TomlTable;
      } else if (this.isTable(existing)) {
        if (this.frozen.has(existing)) this.fail(`inline table "${key}" cannot be extended`, at);
        node = existing;
      } else {
        this.fail(`key "${key}" is already a value, not a table`, at);
      }
    }
    return node;
  }

  private tableHeader(root: TomlTable): TomlTable {
    const at = this.pos;
    this.pos += 1;
    this.skipWs();
    const keys = this.keyPath();
    this.skipWs();
    if (this.src[this.pos] !== "]") this.fail("expected ] to close the table header");
    this.pos += 1;
    const parent = this.descendForHeader(root, keys.slice(0, -1), at);
    const last = keys[keys.length - 1] as string;
    const existing = Object.hasOwn(parent, last) ? parent[last] : undefined;
    if (existing === undefined) {
      const table = this.newTable("header");
      this.define(parent, last, table);
      return table;
    }
    if (this.isTable(existing) && this.kinds.get(existing) === "implicit") {
      this.kinds.set(existing, "header");
      return existing;
    }
    return this.fail(`table [${keys.join(".")}] is defined more than once`, at);
  }

  private tableArrayHeader(root: TomlTable): TomlTable {
    const at = this.pos;
    this.pos += 2;
    this.skipWs();
    const keys = this.keyPath();
    this.skipWs();
    if (!this.src.startsWith("]]", this.pos)) this.fail("expected ]] to close the array-of-tables header");
    this.pos += 2;
    const parent = this.descendForHeader(root, keys.slice(0, -1), at);
    const last = keys[keys.length - 1] as string;
    const existing = Object.hasOwn(parent, last) ? parent[last] : undefined;
    const element = this.newTable("array-element");
    if (existing === undefined) {
      const array: TomlValue[] = [element];
      this.tableArrays.add(array);
      this.define(parent, last, array);
      return element;
    }
    if (Array.isArray(existing) && this.tableArrays.has(existing)) {
      existing.push(element);
      return element;
    }
    return this.fail(`[[${keys.join(".")}]] conflicts with an existing value`, at);
  }

  /** Parse `key = value` into `table`. Dotted keys create tables of kind "dotted". */
  private keyValue(table: TomlTable, inline: boolean): void {
    const at = this.pos;
    const keys = this.keyPath();
    this.skipWs();
    if (this.src[this.pos] !== "=") this.fail("expected = after the key");
    this.pos += 1;
    this.skipWs();
    const value = this.value();
    let node = table;
    for (const key of keys.slice(0, -1)) {
      const existing = Object.hasOwn(node, key) ? node[key] : undefined;
      if (existing === undefined) {
        const created = this.newTable(inline ? "inline" : "dotted");
        this.define(node, key, created);
        node = created;
      } else if (this.isTable(existing) && this.kinds.get(existing) === (inline ? "inline" : "dotted") && !this.frozen.has(existing)) {
        node = existing;
      } else {
        this.fail(`key "${key}" cannot be extended with a dotted key`, at);
      }
    }
    const last = keys[keys.length - 1] as string;
    if (Object.hasOwn(node, last)) this.fail(`key "${keys.join(".")}" is defined more than once`, at);
    this.define(node, last, value);
  }

  // ---------- values ----------

  private value(): TomlValue {
    const ch = this.src[this.pos];
    if (ch === '"') return this.src.startsWith('"""', this.pos) ? this.multilineBasicString() : this.basicString();
    if (ch === "'") return this.src.startsWith("'''", this.pos) ? this.multilineLiteralString() : this.literalString();
    if (ch === "[") return this.array();
    if (ch === "{") return this.inlineTable();
    if (this.src.startsWith("true", this.pos) && this.terminates(this.pos + 4)) {
      this.pos += 4;
      return true;
    }
    if (this.src.startsWith("false", this.pos) && this.terminates(this.pos + 5)) {
      this.pos += 5;
      return false;
    }
    return this.number();
  }

  /** True when a scalar token may end at `index`. */
  private terminates(index: number): boolean {
    if (index >= this.src.length) return true;
    const ch = this.src[index] as string;
    return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "," || ch === "]" || ch === "}" || ch === "#";
  }

  private number(): number {
    const rest = this.src.slice(this.pos, this.pos + 128);
    if (/^\d{4}-\d{2}-\d{2}|^\d{2}:\d{2}/.test(rest)) this.fail("dates and times are not supported");
    const patterns: readonly [RegExp, (text: string) => number][] = [
      [/^0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*/, (t) => Number.parseInt(t.slice(2).replaceAll("_", ""), 16)],
      [/^0o[0-7](?:_?[0-7])*/, (t) => Number.parseInt(t.slice(2).replaceAll("_", ""), 8)],
      [/^0b[01](?:_?[01])*/, (t) => Number.parseInt(t.slice(2).replaceAll("_", ""), 2)],
      [/^[+-]?(?:inf|nan)/, (t) => (t.endsWith("nan") ? Number.NaN : t.startsWith("-") ? -Infinity : Infinity)],
      [
        /^[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?/,
        // Integers have no negative zero; adding 0 maps -0 to 0 as Bun does.
        (t) => (/[.eE]/.test(t) ? Number(t.replaceAll("_", "")) : Number(t.replaceAll("_", "")) + 0),
      ],
    ];
    for (const [pattern, convert] of patterns) {
      const match = pattern.exec(rest);
      if (match === null) continue;
      const text = match[0];
      if (!this.terminates(this.pos + text.length)) continue;
      this.pos += text.length;
      return convert(text);
    }
    return this.fail("expected a value");
  }

  private array(): TomlValue[] {
    this.pos += 1;
    const items: TomlValue[] = [];
    for (;;) {
      this.skipArrayBlank();
      if (this.src[this.pos] === "]") {
        this.pos += 1;
        break;
      }
      items.push(this.value());
      this.skipArrayBlank();
      if (this.src[this.pos] === ",") {
        this.pos += 1;
        continue;
      }
      this.skipArrayBlank();
      if (this.src[this.pos] !== "]") this.fail("expected , or ] in array");
      this.pos += 1;
      break;
    }
    this.frozen.add(items);
    return items;
  }

  /**
   * Inline tables follow TOML 1.1 as Bun.TOML.parse does: newlines, comments,
   * and a trailing comma are allowed between the braces.
   */
  private inlineTable(): TomlTable {
    this.pos += 1;
    const table = this.newTable("inline");
    for (;;) {
      this.skipArrayBlank();
      if (this.src[this.pos] === "}") {
        this.pos += 1;
        break;
      }
      this.keyValue(table, true);
      this.skipArrayBlank();
      if (this.src[this.pos] === ",") {
        this.pos += 1;
        continue;
      }
      if (this.src[this.pos] !== "}") this.fail("expected , or } in inline table");
      this.pos += 1;
      break;
    }
    this.freeze(table);
    return table;
  }

  private freeze(table: TomlTable): void {
    this.frozen.add(table);
    for (const value of Object.values(table)) {
      if (this.isTable(value)) this.freeze(value);
    }
  }

  // ---------- strings ----------

  private checkChar(code: number, multiline: boolean): void {
    if (code === 0x09) return;
    if (multiline && code === 0x0a) return;
    if (code < 0x20 || code === 0x7f) this.fail("control character in string");
  }

  private escape(): string {
    const ch = this.src[this.pos];
    this.pos += 1;
    switch (ch) {
      case "b":
        return "\b";
      case "t":
        return "\t";
      case "n":
        return "\n";
      case "f":
        return "\f";
      case "r":
        return "\r";
      case '"':
        return '"';
      case "\\":
        return "\\";
      case "u":
      case "U": {
        const length = ch === "u" ? 4 : 8;
        const hex = this.src.slice(this.pos, this.pos + length);
        if (!new RegExp(`^[0-9A-Fa-f]{${length}}$`).test(hex)) this.fail("invalid unicode escape");
        const code = Number.parseInt(hex, 16);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) this.fail("escape is not a Unicode scalar value");
        this.pos += length;
        return String.fromCodePoint(code);
      }
      default:
        return this.fail("invalid escape sequence", this.pos - 2);
    }
  }

  private basicString(): string {
    this.pos += 1;
    let out = "";
    for (;;) {
      if (this.pos >= this.src.length) this.fail("unterminated string");
      const ch = this.src[this.pos] as string;
      if (ch === '"') {
        this.pos += 1;
        return out;
      }
      if (ch === "\\") {
        this.pos += 1;
        out += this.escape();
        continue;
      }
      this.checkChar(this.src.charCodeAt(this.pos), false);
      out += ch;
      this.pos += 1;
    }
  }

  private literalString(): string {
    this.pos += 1;
    const start = this.pos;
    for (;;) {
      if (this.pos >= this.src.length) this.fail("unterminated string");
      if (this.src[this.pos] === "'") {
        const text = this.src.slice(start, this.pos);
        this.pos += 1;
        return text;
      }
      this.checkChar(this.src.charCodeAt(this.pos), false);
      this.pos += 1;
    }
  }

  /** Count a run of closing quotes: 3 to 5 close the string, keeping up to two as content. */
  private closingRun(quote: string): number {
    let run = 0;
    while (this.src[this.pos + run] === quote) run += 1;
    return run;
  }

  private multilineBasicString(): string {
    this.pos += 3;
    this.newline();
    let out = "";
    for (;;) {
      if (this.pos >= this.src.length) this.fail("unterminated multi-line string");
      const ch = this.src[this.pos] as string;
      if (ch === '"') {
        const run = this.closingRun('"');
        if (run >= 3) {
          if (run > 5) this.fail("too many quotes at the end of a multi-line string");
          out += '"'.repeat(run - 3);
          this.pos += run;
          return out;
        }
        out += '"'.repeat(run);
        this.pos += run;
        continue;
      }
      if (ch === "\\") {
        // A line-ending backslash trims the newline and following whitespace.
        let look = this.pos + 1;
        while (this.src[look] === " " || this.src[look] === "\t") look += 1;
        if (this.src[look] === "\n" || (this.src[look] === "\r" && this.src[look + 1] === "\n")) {
          this.pos = look;
          while (this.pos < this.src.length) {
            const next = this.src[this.pos];
            if (next === " " || next === "\t" || next === "\n") this.pos += 1;
            else if (next === "\r" && this.src[this.pos + 1] === "\n") this.pos += 2;
            else break;
          }
          continue;
        }
        this.pos += 1;
        out += this.escape();
        continue;
      }
      if (ch === "\r" && this.src[this.pos + 1] === "\n") {
        out += "\n";
        this.pos += 2;
        continue;
      }
      this.checkChar(this.src.charCodeAt(this.pos), true);
      out += ch;
      this.pos += 1;
    }
  }

  private multilineLiteralString(): string {
    this.pos += 3;
    this.newline();
    let out = "";
    for (;;) {
      if (this.pos >= this.src.length) this.fail("unterminated multi-line string");
      const ch = this.src[this.pos] as string;
      if (ch === "'") {
        const run = this.closingRun("'");
        if (run >= 3) {
          if (run > 5) this.fail("too many quotes at the end of a multi-line string");
          out += "'".repeat(run - 3);
          this.pos += run;
          return out;
        }
        out += "'".repeat(run);
        this.pos += run;
        continue;
      }
      if (ch === "\r" && this.src[this.pos + 1] === "\n") {
        out += "\n";
        this.pos += 2;
        continue;
      }
      this.checkChar(this.src.charCodeAt(this.pos), true);
      out += ch;
      this.pos += 1;
    }
  }
}

/** Parse TOML text into plain objects. Throws TomlError on invalid or unsupported input. */
export function parseToml(source: string): TomlTable {
  return new Parser(source).parse();
}
