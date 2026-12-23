import { generated, interpreted, tryGenerated } from './engines';
import { explain, MAX_ERRORS } from './errors';
import { formats } from './formats';
import { lower } from './frontend';
import { metaschemas } from './metaschemas';
import { equal, isObject } from './runtime';
import type { Engine, Options, Schema, ValidationError } from './types';

/** The MCP SDK's `JsonSchemaValidatorResult`. */
export type McpResult<T> = { valid: true; data: T; errorMessage: undefined } | { valid: false; data: undefined; errorMessage: string };

/** The MCP SDK's `JsonSchemaValidator`. */
export interface McpValidator<T = unknown> {
    (input: unknown): McpResult<T>;
    /** The engine in use right now. */
    engine: Engine;
}

interface Precompiled {
    snapshot: unknown;
    validator: McpValidator;
}

// Never keyed by $id, which would let one server's schema stand in for another's.
interface Cache {
    options: Options;
    byIdentity: WeakMap<object, McpValidator>;
    byFingerprint: Map<number, Precompiled[]>;
}

// Generating code only pays for itself on a validator that is called this often.
const HOT_CALLS = 1000;
const MAX_MESSAGE = 8192;

let shared: Cache | undefined;
let inWorker: boolean | undefined;

/**
 * A `jsonSchemaValidator` for the MCP TypeScript SDK.
 *
 * In Cloudflare Workers, schemas seen during startup become generated code and later ones are
 * interpreted. Elsewhere, a validator starts interpreted and becomes generated code once it is hot.
 *
 * Validators are cached for as long as their schema object lives, so do not change a schema after use.
 */
export class SchemaValidator {
    readonly #cache: Cache;

    /**
     * Instances without options share one cache, so making one per request costs nothing. Unlike with
     * `compile`, formats are checked by default, as in the SDK. Pass `{ formats: {} }` to skip them.
     * References to the official meta-schemas also resolve by default.
     */
    constructor(options?: Options) {
        this.#cache = options ? createCache(options) : (shared ??= createCache({}));
    }

    /** @throws {SchemaError} If the schema is malformed, unresolvable or too complex. */
    getValidator<T>(schema: Schema): McpValidator<T> {
        const { options, byIdentity, byFingerprint } = this.#cache;
        if (!isObject(schema)) return createValidator(schema, options, false) as McpValidator<T>;
        let validator = byIdentity.get(schema);
        if (!validator) {
            // Workers cannot wait for a validator to get hot, because eval ends with startup.
            inWorker ??= globalThis.navigator?.userAgent === 'Cloudflare-Workers';
            validator = find(byFingerprint.get(fingerprint(schema)), schema) ?? createValidator(schema, options, inWorker);
            byIdentity.set(schema, validator);
        }
        return validator as McpValidator<T>;
    }

    /** Like the `precompile` function, but also for an instance that has its own options. */
    precompile(schemas: Iterable<object>): void {
        const { options, byIdentity, byFingerprint } = this.#cache;
        for (const schema of schemas) {
            const key = fingerprint(schema);
            const bucket = byFingerprint.get(key) ?? [];
            let validator = find(bucket, schema);
            if (!validator) {
                validator = createValidator(schema, options, true);
                bucket.push({ snapshot: copy(schema), validator });
                byFingerprint.set(key, bucket);
            }
            byIdentity.set(schema, validator);
        }
    }
}

/**
 * Generates code for the schemas now and keeps it for the life of the isolate. Call it in global
 * scope. Any `new SchemaValidator()` then reuses that code for an equal schema, even in a request.
 */
export function precompile(schemas: Iterable<object>): void {
    new SchemaValidator().precompile(schemas);
}

function createCache(options: Options): Cache {
    return {
        options: {
            ...options,
            formats: options.formats ?? formats,
            // The caller's documents are searched first, and win over ours.
            schemas: { ...options.schemas, ...metaschemas, ...options.schemas }
        },
        byIdentity: new WeakMap(),
        byFingerprint: new Map()
    };
}

function createValidator(schema: Schema, options: Options, eager: boolean): McpValidator {
    const { engine = 'auto', maxErrors = MAX_ERRORS } = options;
    const program = lower(schema, options);
    const code = engine === 'codegen' ? generated(program) : engine === 'auto' && eager ? tryGenerated(program) : null;
    let check = code ?? interpreted(program);
    let callsUntilHot = engine === 'auto' && !eager ? HOT_CALLS : 0;

    const validator: McpValidator = input => {
        if (callsUntilHot > 0 && --callsUntilHot === 0) {
            const hot = tryGenerated(program);
            if (hot) {
                check = hot;
                validator.engine = 'codegen';
            }
        }
        return check(input)
            ? { valid: true, data: input, errorMessage: undefined }
            : {
                  valid: false,
                  data: undefined,
                  errorMessage: describe(explain(program.root, input, maxErrors))
              };
    };
    validator.engine = code ? 'codegen' : 'interpreter';
    return validator;
}

// The same shape as the SDK's messages from Ajv.
function describe(errors: ValidationError[]): string {
    let text = '';
    for (const { instancePath, message } of errors) {
        text += (text ? ', data' : 'data') + instancePath + ' ' + message;
        // Paths repeat the data's keys, which can be any length.
        if (text.length > MAX_MESSAGE) return text.slice(0, MAX_MESSAGE / 2) + '…' + text.slice(1 - MAX_MESSAGE / 2);
    }
    return text;
}

function find(bucket: Precompiled[] | undefined, schema: object): McpValidator | undefined {
    return bucket?.find(entry => equal(entry.snapshot, schema))?.validator;
}

// Only narrows the search, so top-level property names are enough.
function fingerprint(schema: { properties?: unknown }): number {
    let hash = 0;
    for (const name in isObject(schema.properties) ? schema.properties : schema) {
        // eslint-disable-next-line unicorn/prefer-code-point -- reads UTF-16 units
        hash = (hash + name.length * (name.charCodeAt(0) || 0)) & 0xff_ff_ff;
    }
    return hash;
}

// Unlike structuredClone this shares the strings, which saves memory and makes them quick to compare.
function copy(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(item => copy(item));
    if (!isObject(value)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)]));
}
