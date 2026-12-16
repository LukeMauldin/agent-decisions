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
export declare class TomlError extends SyntaxError {
    readonly line: number;
    readonly column: number;
    constructor(message: string, line: number, column: number);
}
export type TomlTable = {
    [key: string]: TomlValue;
};
export type TomlValue = string | number | boolean | TomlValue[] | TomlTable;
/** Parse TOML text into plain objects. Throws TomlError on invalid or unsupported input. */
export declare function parseToml(source: string): TomlTable;
