export type Schema = Record<string, unknown>;

export interface Case {
    name: string;
    schema: Schema;
    valid: unknown[];
    invalid: unknown[];
}

export type Check = (data: unknown) => boolean;

/** Returns the library's errors, or undefined for valid data. */
export type Explain = (data: unknown) => unknown;

/** The MCP SDK's `jsonSchemaValidator`. */
export interface Provider {
    getValidator(schema: Schema): (data: unknown) => { valid: boolean; errorMessage?: string };
}

/** A library exports `check` and `explain`. An MCP SDK provider exports `provider`. */
export type Adapter =
    | { check(schema: Schema): Check; explain(schema: Schema): Explain }
    | { provider(): Provider; precompile?(schemas: Schema[]): void };

export const workloads = ['burst', 'valid', 'invalid', 'errors', 'parse', 'compile', 'rebuild'] as const;
export type Workload = (typeof workloads)[number];

export interface Job {
    cases: Case[];
    /** Empty for a cold start. */
    workloads: Workload[];
    /** Where a Worker compiles its schemas. "precompile" is a request after the adapter's `precompile`. */
    phase?: 'startup' | 'request' | 'precompile';
}

export type Metrics = Record<string, number>;

export interface Results {
    date: string;
    machine: string;
    rounds: number;
    focus: string;
    /** How many of the tool schemas differ from each other. */
    distinct: number;
    versions: Record<string, string>;
    suites: { id: string; name: string; tools: boolean; schemas: number; payloads: number }[];
    libraries: { id: string; label: string; gzip: number; wrong: string[] }[];
    missing: string[];
    /** One sample per round, by "scenario/library/metric". */
    samples: Record<string, number[]>;
    /** Why a "scenario/library" could not run. */
    failures: Record<string, string>;
}
