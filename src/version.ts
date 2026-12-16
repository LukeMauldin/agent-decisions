import pkg from "../package.json" with { type: "json" };

/** Default import: Node.js JSON modules expose only a default export. */
export const VERSION: string = pkg.version;
