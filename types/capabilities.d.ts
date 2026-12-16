export declare function capabilities(provider: string): {
    provider: string;
    contract_version: number;
    kind: "extract";
    command: string;
    field_types: string[];
    state_types: string[];
    state_transport: string;
    images: boolean;
    documents: boolean;
    limits: {
        readonly contextTokens: 65536;
        readonly promptTokens: 65273;
        readonly truncatesInput: true;
    };
    validation_limits: string;
} | {
    field_types?: never;
    documents?: never;
    provider: string;
    contract_version: number;
    kind: "eval";
    command: string;
    question_types: string[];
    state_types: string[];
    state_transport: string;
    images: boolean;
    conversation_items: boolean;
    cache_controls: boolean;
    paid_tier_required?: boolean;
    limits: import("./validate.ts").ProviderLimits;
    undocumented_limits: string[];
    validation_limits: string;
};
