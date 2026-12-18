/**
 * AJV-based JSON Schema validator provider
 */

import type { Options as AjvOptions } from 'ajv';
import { Ajv as Draft7Ajv } from 'ajv';
import { Ajv2019 } from 'ajv/dist/2019.js';
import { Ajv2020 } from 'ajv/dist/2020.js';
import _addFormats from 'ajv-formats';

import { declaredDialect } from './dialects';
import type { JsonSchemaType, JsonSchemaValidator, jsonSchemaValidator, JsonSchemaValidatorResult } from './types';

export type { Options as AjvOptions } from 'ajv';

/** Structural subset of the AJV interface used by {@link AjvJsonSchemaValidator}. */
interface AjvLike {
    compile: (schema: unknown) => AjvValidateFunction;
    getSchema: (keyRef: string) => AjvValidateFunction | undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    errorsText: (errors?: any) => string;
}

interface AjvValidateFunction {
    (input: unknown): boolean;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    errors?: any;
}

/**
 * Configuration for {@linkcode AjvJsonSchemaValidator} when forwarding AJV options across the
 * lazily-constructed dialect engines (`2020-12`, `2019-09`, `draft-07`/`06`).
 */
export interface AjvJsonSchemaValidatorConfig {
    /**
     * AJV options shallow-merged over the SDK defaults (`strict: false`, `validateFormats: true`,
     * `validateSchema: false`, `allErrors: true`) on each dialect engine. `ajv-formats` is
     * registered first, then entries in `options.formats` are added via `ajv.addFormat` so caller
     * formats extend or override built-in ones. Options such as `useDefaults`, `coerceTypes`, and
     * `removeAdditional` mutate the validated input object in place.
     */
    options?: AjvOptions;
}

/** `ajv-formats` default export, normalised through the CJS/ESM interop wrapper. */
const addFormats = _addFormats as unknown as typeof _addFormats.default;

const DEFAULT_AJV_OPTIONS = {
    strict: false,
    validateFormats: true,
    validateSchema: false,
    allErrors: true
} as const satisfies AjvOptions;

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === null || proto === Object.prototype;
}

function isAjvLike(value: unknown): value is AjvLike {
    return (
        typeof value === 'object' &&
        value !== null &&
        'compile' in value &&
        typeof value.compile === 'function' &&
        'getSchema' in value &&
        typeof value.getSchema === 'function' &&
        'errorsText' in value &&
        typeof value.errorsText === 'function'
    );
}

function parseAjvConfig(value: unknown): AjvOptions | undefined {
    if (!isPlainObject(value)) {
        throw new TypeError('AjvJsonSchemaValidator expected an Ajv instance or { options } configuration object.');
    }
    const unexpectedKey = Object.keys(value).find(key => key !== 'options');
    if (unexpectedKey !== undefined) {
        throw new TypeError(
            `Unrecognized AjvJsonSchemaValidator configuration key "${unexpectedKey}"; pass AJV options under { options: { ... } }.`
        );
    }
    const { options } = value;
    if (options === undefined) {
        return undefined;
    }
    if (!isPlainObject(options)) {
        throw new TypeError('AjvJsonSchemaValidator { options } must be a plain object.');
    }
    if (options.formats !== undefined && !isPlainObject(options.formats)) {
        throw new TypeError('AjvJsonSchemaValidator { options: { formats } } must be a plain object.');
    }
    return options as AjvOptions;
}

function createDefaultAjvInstance(engineClass: typeof Ajv2020 | typeof Ajv2019 | typeof Draft7Ajv, options?: AjvOptions): AjvLike {
    const { formats, ...restOptions } = options ?? {};
    const ajv = new engineClass({
        ...DEFAULT_AJV_OPTIONS,
        ...restOptions
    });
    addFormats(ajv);
    if (formats !== undefined) {
        for (const [name, format] of Object.entries(formats)) {
            if (format !== undefined && name !== '__proto__') {
                ajv.addFormat(name, format);
            }
        }
    }
    return ajv;
}

/**
 * AJV-backed JSON Schema validator. See `@modelcontextprotocol/{client,server}/validators/ajv`
 * for the customisation entry point (re-exports `Ajv` and `addFormats` from the bundled copy).
 *
 * Default dispatches on the schema's declared dialect: no `$schema` or 2020-12 → `Ajv2020`
 * (SEP-1613); 2019-09 → `Ajv2019`; draft-07 or draft-06 → the classic draft-07 `Ajv` class
 * (draft-07's changes over draft-06 are additive, so one engine covers both). Known draft-07 deviation: classic Ajv
 * evaluates keywords adjacent to `$ref` (stricter than draft-07's ignore-siblings rule, matching
 * v1's default engine), while the cfworker provider ignores them per spec.
 * Schemas declaring any other `$schema` are
 * rejected with a plain `Error`; pass a pre-configured Ajv instance to validate
 * other dialects. Pass `{ options }` to forward AJV options (such as `useDefaults: true`) to every
 * per-dialect engine while keeping `$schema` dispatch and `ajv-formats` registration. The SDK
 * bundles ajv internally but does not re-export `Ajv2020` (its type graph tips downstream
 * declaration bundling — see #2339). To construct a custom 2020-12
 * instance directly, add `ajv` to your own dependencies (matching the SDK's pinned version) and
 * `import { Ajv2020 } from 'ajv/dist/2020.js'` — `new Ajv(...)` is the draft-07 class and would
 * silently downgrade dialect.
 *
 * @example Use with default configuration
 * ```ts source="./ajvProvider.examples.ts#AjvJsonSchemaValidator_default"
 * const validator = new AjvJsonSchemaValidator();
 * ```
 *
 * @example Forward AJV options while keeping per-dialect dispatch
 * ```ts source="./ajvProvider.examples.ts#AjvJsonSchemaValidator_withOptions"
 * const validator = new AjvJsonSchemaValidator({ options: { useDefaults: true } });
 * ```
 *
 * @example Use with a custom AJV instance
 * ```ts source="./ajvProvider.examples.ts#AjvJsonSchemaValidator_customInstance"
 * // import { Ajv2020 } from 'ajv/dist/2020.js';
 * const ajv = new Ajv2020({ strict: false, validateSchema: false, allErrors: true });
 * const validator = new AjvJsonSchemaValidator(ajv);
 * ```
 *
 * @example Register ajv-formats
 * ```ts source="./ajvProvider.examples.ts#AjvJsonSchemaValidator_withFormats"
 * // import { Ajv2020 } from 'ajv/dist/2020.js';
 * const ajv = new Ajv2020({ strict: false, validateSchema: false, allErrors: true });
 * addFormats(ajv);
 * const validator = new AjvJsonSchemaValidator(ajv);
 * ```
 */
export class AjvJsonSchemaValidator implements jsonSchemaValidator {
    private _ajv: AjvLike | undefined;
    /** Lazy classic (draft-07) engine, built on the first draft-07/draft-06-declared schema. */
    private _ajvDraft7: AjvLike | undefined;
    /** Lazy 2019-09 engine, built on the first 2019-09-declared schema. */
    private _ajv2019: AjvLike | undefined;
    /** True iff the constructor received a caller-supplied engine; the `$schema` dispatch is skipped. */
    private readonly _userAjv: boolean;
    private readonly _compiled = new WeakMap<JsonSchemaType, AjvValidateFunction>();
    private readonly _ajvOptions: AjvOptions | undefined;

    /**
     * @param ajvOrConfig - Optional pre-configured AJV-compatible instance, or `{ options }`
     * merged onto each lazily-constructed dialect engine. When an AJV instance is supplied, that
     * instance is used for **every** schema regardless of its declared `$schema` (the caller owns
     * dialect choice). When omitted or given `{ options }`, the provider constructs per-dialect
     * engines (`Ajv2020`, `Ajv2019`, and the classic draft-07 `Ajv` for draft-07/06-declared
     * schemas) with `strict: false`, `validateFormats: true`, `validateSchema: false`,
     * `allErrors: true` (overridden by `options`), and `ajv-formats` registered — **lazily, on
     * the first {@linkcode getValidator} call needing each**, so constructing the provider does
     * not pay the ajv + ajv-formats instantiation cost up front.
     */
    constructor(ajvOrConfig?: AjvLike | AjvJsonSchemaValidatorConfig) {
        if (ajvOrConfig === undefined) {
            this._userAjv = false;
            return;
        }
        if (isAjvLike(ajvOrConfig)) {
            if (isPlainObject(ajvOrConfig) && Object.hasOwn(ajvOrConfig, 'options')) {
                throw new TypeError('Ambiguous AjvJsonSchemaValidator argument: pass either an Ajv instance or { options }, not both.');
            }
            this._userAjv = true;
            this._ajv = ajvOrConfig;
            return;
        }
        this._userAjv = false;
        this._ajvOptions = parseAjvConfig(ajvOrConfig);
    }

    /** The underlying 2020-12 engine — the default instance is created on first use. */
    private get ajv(): AjvLike {
        return (this._ajv ??= createDefaultAjvInstance(Ajv2020, this._ajvOptions));
    }

    /**
     * Pick the engine for a schema's declared dialect. A caller-supplied engine is used for
     * every schema — do not second-guess by `$schema` (bring-your-own-validator means
     * bring-your-own-dialect). Otherwise: no `$schema` or 2020-12 → `Ajv2020`; 2019-09 →
     * `Ajv2019`; draft-07 or draft-06 → classic `Ajv`; anything else → `Error`.
     */
    private _engineFor(schema: JsonSchemaType): AjvLike {
        if (this._userAjv) {
            return this.ajv;
        }
        const dialect = declaredDialect(
            schema,
            'pass a pre-configured Ajv instance to AjvJsonSchemaValidator(ajv) to validate other dialects.'
        );
        if (dialect === '2020-12') {
            return this.ajv;
        }
        if (dialect === '2019-09') {
            return (this._ajv2019 ??= createDefaultAjvInstance(Ajv2019, this._ajvOptions));
        }
        return (this._ajvDraft7 ??= createDefaultAjvInstance(Draft7Ajv, this._ajvOptions));
    }

    private _compileWithoutId(schema: JsonSchemaType, engine: AjvLike): AjvValidateFunction {
        if (this._userAjv) {
            return engine.compile(schema);
        }
        let validate = this._compiled.get(schema);
        if (!validate) {
            try {
                // An engine never frees what it compiles, even after removeSchema(), so use a throwaway one.
                validate = createDefaultAjvInstance(engine.constructor as typeof Ajv2020, this._ajvOptions).compile(schema);
            } catch (error) {
                // Only the shared engine can resolve a $ref to another schema's $id.
                if (!(error instanceof Draft7Ajv.MissingRefError && error.missingSchema && engine.getSchema(error.missingRef))) {
                    throw error;
                }
                validate = engine.compile(schema);
            }
            this._compiled.set(schema, validate);
        }
        return validate;
    }

    getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
        const engine = this._engineFor(schema);
        const ajvValidator =
            '$id' in schema && typeof schema.$id === 'string'
                ? (engine.getSchema(schema.$id) ?? engine.compile(schema))
                : this._compileWithoutId(schema, engine);

        return (input: unknown): JsonSchemaValidatorResult<T> => {
            const valid = ajvValidator(input);

            return valid
                ? {
                      valid: true,
                      data: input as T,
                      errorMessage: undefined
                  }
                : {
                      valid: false,
                      data: undefined,
                      errorMessage: engine.errorsText(ajvValidator.errors)
                  };
        };
    }
}

/**
 * Draft-07 AJV class, re-exported for consumers who need to opt back to the pre-SEP-1613 default.
 * The full v1-equivalent construction is:
 *
 * ```ts
 * const ajv = new Ajv({ strict: false, validateFormats: true, validateSchema: false, allErrors: true });
 * addFormats(ajv);
 * new AjvJsonSchemaValidator(ajv);
 * ```
 *
 * (omitting `validateSchema: false` makes a 2020-12-stamped `$schema` fail with an opaque
 * "no schema with key or ref …" engine error; omitting `addFormats` silently drops `format`
 * validation that the v1 default had).
 *
 * The SDK bundles ajv internally but does not re-export `Ajv2020` (its type graph tips downstream
 * declaration bundling — see #2339). To construct a custom 2020-12 instance, add `ajv` to your own
 * dependencies (matching the SDK's pinned version) and `import { Ajv2020 } from 'ajv/dist/2020.js'`.
 */
const Ajv = Draft7Ajv;

export { addFormats, Ajv };
