export type BindSpec = {
    /** Dot path within `state`, e.g. ["evidence", "text"]. */
    readonly path: readonly string[];
    readonly file: string;
};
/** Provenance of one bound file without its local path: all a hosted service ever sees or logs. */
export type BindingMeta = {
    readonly path: string;
    readonly bytes: number;
    /** SHA-256 of the file's raw bytes, so the caller can tie a decision to the exact file it bound. */
    readonly sha256: string;
};
/** Provenance of one bound file, including the local file it came from. */
export type BindRecord = {
    readonly path: string;
    readonly file: string;
    readonly bytes: number;
    /** SHA-256 of the file's raw bytes, so the caller can tie a decision to the exact file it bound. */
    readonly sha256: string;
};
/** Parse `--bind PATH=FILE`. */
export declare function parseBind(argument: string): BindSpec;
/**
 * Set each bound file's text at its path in `state`. Bindings never overwrite
 * a field the request already supplied. Returns the new state and provenance.
 */
export declare function applyBindings(state: unknown, binds: readonly BindSpec[], readFile: (path: string) => Promise<Uint8Array>): Promise<{
    readonly state: unknown;
    readonly records: readonly BindRecord[];
}>;
