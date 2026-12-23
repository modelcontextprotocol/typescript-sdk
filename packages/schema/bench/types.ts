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

/** `read` touches every field of an error, so that a library cannot put off the work. */
export interface Compilers {
    check(schema: Schema): Check;
    explain(schema: Schema): Explain;
    read?(error: unknown): number;
}

/** A library exports its compilers. An MCP SDK provider exports `provider`. */
export type Adapter = Compilers | { provider(): Provider };

export const workloads = ['valid', 'invalid', 'parse', 'burst', 'mixed', 'errors', 'compile', 'rebuild'] as const;
export type Workload = (typeof workloads)[number];

export interface Job {
    cases: Case[];
    /** Empty for a cold start. "mixed" and "errors" cannot share a job with the others. */
    workloads: Workload[];
    /** Where a Worker compiles its schemas. */
    phase?: 'startup' | 'request';
    /** Makes every request to a Worker compile this many new schemas. */
    churn?: number;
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
