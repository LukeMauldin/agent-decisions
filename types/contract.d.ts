import type { Envelope } from "./envelope.ts";
import type { NativeRequest } from "./types.ts";
export declare const CONTRACT_VERSION = 2;
/** The legacy representation remains private to adapters, stored records and version-1 sets. */
export declare function parseNativeRequest(value: unknown): NativeRequest;
export declare function nativeRequestV2(request: NativeRequest): Record<string, unknown>;
export declare function exampleRequest(type: string): Record<string, unknown>;
export declare const REQUEST_SCHEMA: {
    $schema: string;
    title: string;
    type: string;
    additionalProperties: boolean;
    required: string[];
    properties: {
        schema_version: {
            const: number;
        };
        state: {
            type: string[];
        };
        questions: {
            type: string;
            minProperties: number;
            propertyNames: {
                pattern: string;
            };
            additionalProperties: {
                oneOf: {
                    $ref: string;
                }[];
            };
        };
    };
    $defs: {
        predicate: {
            type: string;
            additionalProperties: boolean;
            required: string[];
            properties: {
                type: {
                    const: string;
                };
                question: {
                    type: string;
                    pattern: string;
                };
                criteria: {
                    type: string;
                    additionalProperties: boolean;
                    required: string[];
                    properties: {
                        true: {
                            type: string;
                            pattern: string;
                        };
                        false: {
                            type: string;
                            pattern: string;
                        };
                    };
                };
            };
        };
        choice: {
            type: string;
            additionalProperties: boolean;
            required: string[];
            properties: {
                type: {
                    const: string;
                };
                question: {
                    type: string;
                    pattern: string;
                };
                options: {
                    type: string;
                    minProperties: number;
                    propertyNames: {
                        allOf: ({
                            type: string;
                            pattern: string;
                        } | {
                            not: {
                                pattern: string;
                            };
                        })[];
                    };
                    additionalProperties: {
                        type: string;
                        pattern: string;
                    };
                };
            };
        };
        score: {
            type: string;
            additionalProperties: boolean;
            required: string[];
            properties: {
                type: {
                    const: string;
                };
                question: {
                    type: string;
                    pattern: string;
                };
                levels: {
                    type: string;
                    minItems: number;
                    uniqueItems: boolean;
                    items: {
                        type: string;
                        pattern: string;
                    };
                };
            };
        };
    };
};
/** Public output is versioned separately from historical log/capture representations. */
export declare function publicEnvelope(envelope: Envelope): Record<string, unknown>;
