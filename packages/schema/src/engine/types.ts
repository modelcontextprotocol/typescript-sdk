// The contract between the engine and its two users.

// Ajv's own types use any for schemas, data and error parameters, and code written for Ajv relies on that.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Loose = any;

export type SchemaObject = Record<string, Loose>;
export type AnySchema = SchemaObject | boolean;

export type Draft = 7 | 2019 | 2020;

export interface ErrorObject<K extends string = string, P = Record<string, Loose>, S = unknown> {
    keyword: K;
    instancePath: string;
    schemaPath: string;
    params: P;
    propertyName?: string;
    message?: string;
    schema?: S;
    parentSchema?: SchemaObject;
    data?: unknown;
}

export interface DataValidationCxt {
    instancePath: string;
    parentData: Loose;
    parentDataProperty: Loose;
    rootData: Loose;
    dynamicAnchors: Record<string, unknown>;
}

export interface Validator {
    (this: Loose, data: Loose, dataCxt?: DataValidationCxt): boolean;
    errors: ErrorObject[] | null;
    schema: AnySchema;
}

export interface EngineOptions {
    allErrors?: boolean;
    messages?: boolean;
    code?: { regExp?: (pattern: string, flags: string) => { test(text: string): boolean } };
    /**
     * When to generate code with `new Function`. `'hot'` waits until a schema is busy. `'eager'` generates in `compile()` and
     * starts using the code once the schema is busy. `'always'` uses it at once. The default is `'eager'` in Cloudflare Workers,
     * which only allow it in global scope, and `'hot'` elsewhere. Results are the same with `false`, or where it is refused.
     */
    eval?: 'hot' | 'eager' | 'always' | false;
}
