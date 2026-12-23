/** A JSON Schema. Not modelled in detail, so that any library's schema type is accepted. */
export type Schema = object | boolean;

export type Dialect = '2020-12' | '2019-09' | 'draft-07' | 'draft-06';

export type Engine = 'codegen' | 'interpreter';

export type Format = (value: string) => boolean;

export interface Options {
    /**
     * `"auto"` (the default) generates code when the runtime allows it at that moment, and otherwise
     * uses the interpreter. `"codegen"` throws instead of falling back. `"interpreter"` never evals.
     */
    engine?: Engine | 'auto' | undefined;
    /** Checks for `format`, such as those in `@modelcontextprotocol/schema/formats`. Other formats are annotations. */
    formats?: Readonly<Record<string, Format>> | undefined;
    /** Documents that `$ref` and `$schema` may name, by URI. Nothing is ever fetched. */
    schemas?: Readonly<Record<string, Schema>> | undefined;
    /** The dialect of documents without `$schema`. Defaults to `"2020-12"`. */
    dialect?: Dialect | undefined;
    /** How many errors `validate` reports at most. Defaults to 50. */
    maxErrors?: number | undefined;
}

export interface ValidationError {
    /** A JSON Pointer to the value that failed, empty for the root. */
    instancePath: string;
    keyword: string;
    message: string;
}

export type ValidationResult<T> = { valid: true; data: T } | { valid: false; errors: ValidationError[] };

export interface Validator<T = unknown> {
    /** Whether the data is valid. This is the fastest way to validate. */
    readonly check: (data: unknown) => data is T;
    /** Like `check`, but explains a failure. */
    readonly validate: (data: unknown) => ValidationResult<T>;
    readonly engine: Engine;
}

/** Thrown by `compile` for a schema that is malformed, unresolvable or too complex. */
export class SchemaError extends Error {
    override name = 'SchemaError';
    /** A JSON Pointer to the keyword at fault, continuing through any `$ref` on the way. */
    schemaPath = '';
}
