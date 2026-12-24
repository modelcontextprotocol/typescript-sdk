// Built on the engine rather than the Ajv classes, to keep this entry small.
import { SchemaDocument } from './engine/document';
import type { Fault } from './engine/errors';
import { growth } from './engine/growth';
import { isLight } from './engine/load';
import { allowing, meter, metered } from './engine/meter';
import { Names } from './engine/names';
import type { Rule } from './engine/rule';
import type { EngineOptions, SchemaObject, Validator } from './engine/types';
import { tiered } from './engine/validator';
import {
    allowanceFor,
    BORROWED_UNITS,
    Compiled,
    dropGrowth,
    isHeavy,
    MAX_KEPT,
    MAX_UNITS,
    mayKeep,
    SPARE_UNITS,
    stored,
    tooComplex,
    withText
} from './provider/budget';
import { build } from './provider/builder';
import { measure, textIn, twinOf } from './provider/measure';
import { clip, MAX_TEXT, messageOf } from './provider/message';
import { detached, Registry } from './provider/registry';

/** The SDK's `JsonSchemaValidatorResult`. */
export type ValidationResult<T> =
    | { valid: true; data: T; errorMessage: undefined }
    | { valid: false; data: undefined; errorMessage: string };

export interface SchemaValidatorOptions extends Pick<EngineOptions, 'eval'> {
    /** Multiplies the limits on work and memory, for schemas and for data. An integer from 1, the default, to 1000. */
    allowance?: number;
}

const MAX_ALLOWANCE = 1000;
const MAX_FULL_ERRORS = 100;

const LIMIT = /^(?:validation|pattern|schema) (?:takes too|is too|is nested too|is longer)/;

function reasonOf(error: unknown, length = MAX_TEXT): string {
    const reason = clip(error instanceof Error ? error.message : 'unknown error', length);
    return LIMIT.test(reason) ? `${reason} (the "allowance" option of SchemaValidator raises this limit)` : reason;
}

type Check = (input: unknown) => ValidationResult<unknown>;

// `rebuild` holds the schema's text and the documents that it refers to, so it stays out of Compiled, which a cache can keep alive.
function check(this: Compiled, rebuild: (() => Validator) | null, input: unknown): ValidationResult<unknown> {
    let errorMessage: string;
    try {
        const validate = this.validate ?? this.revive(rebuild!);
        const errors = metered(validate, input, this.scale) as Fault | true;
        if (errors === true) return { valid: true, data: input, errorMessage: undefined };
        errorMessage = messageOf(errors);
    } catch (error) {
        errorMessage = `data could not be validated: ${reasonOf(error)}`;
    } finally {
        if (growth.units !== 0) this.claim();
    }
    return { valid: false, data: undefined, errorMessage };
}

const validator = (rule: Rule, opts: EngineOptions) => tiered(rule, opts, null, isLight) as Validator;

function rebuilder(
    schema: object,
    referenced: Map<string, SchemaDocument> | undefined,
    opts: EngineOptions,
    scale: number
): () => Validator {
    const load = stored(schema);
    const task = () =>
        validator(
            build(new SchemaDocument(load()), uri => referenced?.get(uri)),
            opts
        );
    return () => allowing({ units: 2 * MAX_UNITS * scale }, task, scale);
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
        this.#options = { allErrors: true, eval: options.eval };
    }

    getValidator<T>(schema: object): (input: unknown) => ValidationResult<T> {
        let found = this.#validators.get(schema);
        if (!found) {
            try {
                found = this.#compile(schema);
            } catch (error) {
                throw this.#refusal(error);
            }
            this.#validators.set(schema, found);
        }
        return found as (input: unknown) => ValidationResult<T>;
    }

    #compile(schema: object): Check {
        if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) throw new Error('schema must be an object');
        const scale = this.#scale;
        const { size, prose, hash } = measure(schema, { size: 0, prose: 0, hash: scale, target: null }, 1, scale);
        const twin = twinOf([schema, scale, this.#options.eval], size, hash);
        if (twin?.validate && (schema as SchemaObject).$id === undefined) return twin.validate;
        const allowed = scale * Math.min(allowanceFor(size) + this.#spare, MAX_UNITS);
        const account = { units: allowed };
        let referenced: Map<string, SchemaDocument> | undefined;
        const find = (uri: string) => {
            const found = this.#registry.get(uri);
            // Even the first look at another schema can cost more than this one's allowance.
            if (found && this.#spare === 0) throw tooComplex();
            referenced ??= new Names();
            if (found) referenced.set(uri, found);
            return found;
        };
        // Another schema's text is compiled again for each one that refers to it, so it has a price whatever the meter sees.
        let borrowed = 0;
        const onTarget = (target: unknown) => {
            if (referenced?.size && (borrowed += BORROWED_UNITS * textIn(target, scale)) > scale * this.#spare) throw tooComplex();
        };
        try {
            const task = () => {
                const document = new SchemaDocument(schema);
                const rule = twin?.validate ? null : build(document, find, onTarget);
                if (meter.kept > MAX_KEPT * scale) throw tooComplex();
                return { document, ids: document.uri !== '' && document.ids(), validate: rule && validator(rule, this.#options) };
            };
            const { document, ids, validate } = allowing(account, task, scale);
            if (ids) this.#registry.add(referenced?.size ? detached(document) : document, ids, size);
            if (!validate) return twin!.validate;
            // Work counts for a little, in case it leaves more behind than it declares.
            const weight = Math.max(meter.kept, (allowed - account.units) >> 2);
            // A heavy schema in the table would stay alive until the caller yields, and another instance has other documents.
            const shared = isHeavy(weight, size) || referenced ? undefined : twin;
            const rebuild = mayKeep(weight, size) ? null : rebuilder(schema, referenced, this.#options, scale);
            const held = withText(weight, size - prose + borrowed, scale) + (shared?.tokens.length ?? 0);
            const compiled = new Compiled(validate, scale, held, size, shared, rebuild !== null);
            const bound = check.bind(compiled, rebuild);
            if (shared) shared.validate = bound;
            if (rebuild) compiled.claim();
            return bound;
        } catch (error) {
            throw account.units < 0 ? tooComplex() : error;
        } finally {
            if (growth.units !== 0) dropGrowth();
            this.#draw(Math.ceil(Math.max((allowed - account.units) / scale - allowanceFor(size), borrowed / scale)));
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
