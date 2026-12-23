// Built on the engine rather than the Ajv classes, to keep this entry small.
import { FORMAT_LIMITS, formatLimit } from './ajv/formatLimits';
import draft07 from './ajv/meta/draft07.json';
import draft2019 from './ajv/meta/draft2019.json';
import draft2020 from './ajv/meta/draft2020.json';
import { growth } from './engine/growth';
import { compile, SchemaDocument } from './engine/index';
import { allowing, meter, metered } from './engine/meter';
import { safeRegExp } from './engine/pattern';
import type { EngineOptions, Host, SchemaObject, Validator } from './engine/types';
import { fullFormats } from './formats';
import {
    allowanceFor,
    dropGrowth,
    Growth,
    isHeavy,
    MAX_KEPT,
    MAX_UNITS,
    mayKeep,
    measure,
    Rebuilt,
    SPARE_UNITS,
    stored,
    tooComplex
} from './provider/budget';
import { clip, MAX_TEXT, messageOf } from './provider/message';
import { Registry } from './provider/registry';

/** The SDK's `JsonSchemaValidatorResult`. */
export type ValidationResult<T> =
    | { valid: true; data: T; errorMessage: undefined }
    | { valid: false; data: undefined; errorMessage: string };

export interface SchemaValidatorOptions extends Pick<EngineOptions, 'eval'> {
    /** Multiplies the limits on work and memory, for schemas and for data. An integer from 1, the default, to 1000. */
    allowance?: number;
}

const MAX_ALLOWANCE = 1000;
const MAX_WARNINGS = 32;
const MAX_FULL_ERRORS = 100;

const documents = (schemas: SchemaObject[]) => schemas.map(schema => new SchemaDocument(schema));
// For a tool that takes a schema as an argument.
let metaSchemas: Record<Host['draft'], SchemaDocument[]> | undefined;

const warned = new Set<string>();

function unknownFormat(name: string): void {
    const text = JSON.stringify(clip(name, 100));
    if (warned.size === MAX_WARNINGS || warned.has(text)) return;
    warned.add(text);
    console.warn(`unknown format ${text} ignored in schema`);
}

const HOST: Omit<Host, 'draft' | 'lookup' | 'built'> = {
    opts: { allErrors: true, metered: true, messages: true, validateFormats: true, inlineRefs: true, code: { regExp: safeRegExp } },
    self: undefined,
    formats: Object.assign(Object.create(null), fullFormats),
    keywords: new Map(),
    visit: null,
    unknownFormat,
    invalidKeyword() {},
    log() {}
};
for (const name in FORMAT_LIMITS) HOST.keywords!.set(name, formatLimit(HOST, name));

function draftOf({ $schema }: SchemaObject): Host['draft'] {
    if (typeof $schema !== 'string' || /^https?:\/\/json-schema\.org\/draft\/2020-12\/schema#?$/.test($schema)) return 2020;
    if (/^https?:\/\/json-schema\.org\/draft-0[67]\/schema#?$/.test($schema)) return 7;
    if (/^https?:\/\/json-schema\.org\/draft\/2019-09\/schema#?$/.test($schema)) return 2019;
    throw new Error(
        `JSON Schema declares an unsupported dialect ("$schema": "${$schema.slice(0, 200)}"). ` +
            'This validator supports JSON Schema 2020-12, 2019-09, draft-07, and draft-06.'
    );
}

function metaSchema(uri: string, draft: Host['draft']): SchemaDocument | undefined {
    metaSchemas ??= { 7: documents(draft07), 2019: documents(draft2019), 2020: documents(draft2020) };
    return uri === 'http://json-schema.org/schema' ? metaSchemas[draft][0] : metaSchemas[draft].find(document => document.uri === uri);
}

// No target is borrowed from another compile, so that the meter sees everything that the validator holds.
function build(document: SchemaDocument, opts: EngineOptions, find: Host['lookup'], mayShare = () => false): Validator {
    const draft = draftOf(document.schema as SchemaObject);
    let built: WeakMap<object, unknown> | undefined;
    const lookup = (uri: string) => metaSchema(uri, draft) ?? find(uri);
    const validate = compile({ ...HOST, draft, opts, lookup, mayShare, built: () => (built ??= new WeakMap()) }, document);
    // The caller may want to drop the schema and keep the validator.
    validate.schema = true;
    return validate;
}

function rebuilt(
    schema: object,
    opts: EngineOptions,
    referenced: Map<string, SchemaDocument> | undefined,
    units: number,
    scale: number
): Rebuilt {
    const load = stored(schema);
    const task = () => build(new SchemaDocument(load()), opts, uri => referenced?.get(uri));
    return new Rebuilt(units, scale, () => allowing({ units: 2 * MAX_UNITS * scale }, task, scale));
}

const LIMIT = /^(?:validation|pattern|schema) (?:takes too|is too|is nested too|is longer)/;

function reasonOf(error: unknown, length = MAX_TEXT): string {
    const reason = clip(error instanceof Error ? error.message : 'unknown error', length);
    return LIMIT.test(reason) ? `${reason} (the "allowance" option of SchemaValidator raises this limit)` : reason;
}

type Check = (input: unknown) => ValidationResult<unknown>;

function adapt(source: Validator | Rebuilt, weight: number, size: number, scale: number): Check {
    let grown: Growth | undefined;
    return input => {
        let errorMessage: string;
        try {
            const validate = typeof source === 'function' ? source : source.get();
            if (metered(validate, input, scale)) return { valid: true, data: input, errorMessage: undefined };
            const errors = validate.errors!;
            // Otherwise they would stay in memory until the next call.
            validate.errors = null;
            errorMessage = messageOf(errors);
        } catch (error) {
            errorMessage = `data could not be validated: ${reasonOf(error)}`;
        } finally {
            if (growth.units !== 0) {
                // A validator that can be rebuilt is dropped whole.
                if (typeof source === 'function') (grown ??= new Growth(weight, size)).claim();
                else {
                    source.grow(growth.units);
                    dropGrowth();
                }
            }
        }
        return { valid: false, data: undefined, errorMessage };
    };
}

/**
 * A `jsonSchemaValidator` for the MCP client and server, for schemas and data from a peer that may not be trusted.
 *
 * The dialect comes from `$schema` and defaults to 2020-12. Work and memory are limited: `getValidator` throws for a schema that
 * would cost too much, and a validator reports data that would cost too much as invalid. A validator never throws.
 */
export class SchemaValidator {
    readonly #options: EngineOptions;
    readonly #validators = new WeakMap<object, Check>();
    readonly #scale: number;
    readonly #registry: Registry;
    // In units before scaling.
    #spare = SPARE_UNITS;
    #failures = 0;

    constructor(options: SchemaValidatorOptions = {}) {
        const { allowance = 1 } = options;
        if (!Number.isInteger(allowance) || allowance < 1 || allowance > MAX_ALLOWANCE)
            throw new RangeError(`allowance must be an integer from 1 to ${MAX_ALLOWANCE}`);
        this.#scale = allowance;
        this.#registry = new Registry(allowance);
        this.#options = { ...HOST.opts, eval: options.eval };
    }

    getValidator<T>(schema: object): (input: unknown) => ValidationResult<T> {
        let validator = this.#validators.get(schema);
        if (!validator) {
            try {
                validator = this.#compile(schema);
            } catch (error) {
                throw this.#refusal(error);
            }
            this.#validators.set(schema, validator);
        }
        return validator as (input: unknown) => ValidationResult<T>;
    }

    #compile(schema: object): Check {
        if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) throw new Error('schema must be an object');
        const scale = this.#scale;
        const size = measure(schema, scale);
        const allowed = scale * Math.min(allowanceFor(size) + this.#spare, MAX_UNITS);
        const account = { units: allowed };
        // Work counts for a little, in case it leaves more behind than it declares.
        const weight = (left: number) => Math.max(meter.kept, (allowed - left) >> 2);
        let referenced: Map<string, SchemaDocument> | undefined;
        const find = (uri: string) => {
            const found = this.#registry.get(uri);
            // Even the first look at another schema can cost more than this one's allowance.
            if (found && this.#spare === 0) throw tooComplex();
            if (found) (referenced ??= new Map()).set(uri, found);
            return found;
        };
        try {
            const task = () => {
                const document = new SchemaDocument(schema);
                const built = build(document, this.#options, find, () => !isHeavy(weight(meter.left), size));
                if (meter.kept > MAX_KEPT * scale) throw tooComplex();
                if (document.uri !== '') this.#registry.add(document, document.ids(), size);
                return built;
            };
            const validate = allowing(account, task, scale);
            const kept = weight(account.units);
            const source = mayKeep(kept, size) ? validate : rebuilt(schema, this.#options, referenced, kept, scale).hold(validate);
            return adapt(source, kept, size, scale);
        } catch (error) {
            throw account.units < 0 ? tooComplex() : error;
        } finally {
            if (growth.units !== 0) dropGrowth();
            this.#draw(Math.ceil((allowed - account.units) / scale) - allowanceFor(size));
        }
    }

    #draw(units: number): void {
        if (units <= 0) return;
        this.#restoreLater();
        this.#spare = Math.max(this.#spare - units, 0);
    }

    // The client keeps the error of every tool, and the original's stack trace keeps alive whatever was being built.
    #refusal(cause: unknown): Error {
        this.#restoreLater();
        if (++this.#failures <= MAX_FULL_ERRORS) return new Error(reasonOf(cause));
        const error = new Error(reasonOf(cause, 100));
        error.stack = error.message;
        return error;
    }

    #restoreLater(): void {
        if (this.#spare !== SPARE_UNITS || this.#failures !== 0) return;
        queueMicrotask(() => {
            this.#spare = SPARE_UNITS;
            this.#failures = 0;
        });
    }
}
