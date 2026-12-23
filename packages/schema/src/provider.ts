// Built on the engine rather than the Ajv classes, to keep this entry small.
import { FORMAT_LIMITS, formatLimit } from './ajv/formatLimits';
import draft07 from './ajv/meta/draft07.json';
import draft2019 from './ajv/meta/draft2019.json';
import draft2020 from './ajv/meta/draft2020.json';
import { compile, SchemaDocument } from './engine/index';
import type { EngineOptions, Host, SchemaObject, Validator } from './engine/types';
import { fullFormats } from './formats';

/** The SDK's `JsonSchemaValidatorResult`. */
export type ValidationResult<T> =
    | { valid: true; data: T; errorMessage: undefined }
    | { valid: false; data: undefined; errorMessage: string };

const MAX_IDS = 256;
const documents = (schemas: SchemaObject[]) => schemas.map(schema => new SchemaDocument(schema));
/** For a tool that takes a schema as an argument. */
let metaSchemas: Record<Host['draft'], SchemaDocument[]> | undefined;

const HOST: Omit<Host, 'draft' | 'lookup'> = {
    opts: { allErrors: true, messages: true, validateFormats: true, inlineRefs: true },
    self: undefined,
    formats: Object.assign(Object.create(null), fullFormats),
    keywords: new Map(),
    visit: null,
    unknownFormat: (name, path) => console.warn(`unknown format "${name}" ignored in schema at path "${path}"`),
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

function adapt(validate: Validator): (input: unknown) => ValidationResult<unknown> {
    // The caller may want to drop the schema and keep the validator.
    validate.schema = true;
    return input => {
        if (validate(input)) return { valid: true, data: input, errorMessage: undefined };
        let errorMessage = '';
        for (const error of validate.errors!) errorMessage += `${errorMessage && ', '}data${error.instancePath} ${error.message}`;
        // Otherwise they would stay in memory until the next call.
        validate.errors = null;
        return { valid: false, data: undefined, errorMessage };
    };
}

/**
 * A `jsonSchemaValidator` for the MCP client and server, with the verdicts and messages of the SDK's default Ajv provider.
 *
 * The dialect comes from `$schema` and defaults to 2020-12. A schema object is compiled once and its validator is freed with it,
 * except that the last 256 schemas with an `$id` are kept so that later schemas can `$ref` them.
 */
export class SchemaValidator {
    readonly #options: EngineOptions;
    readonly #validators = new WeakMap<object, (input: unknown) => ValidationResult<unknown>>();
    readonly #byId = new Map<string, SchemaDocument>();

    constructor(options: Pick<EngineOptions, 'eval'> = {}) {
        this.#options = { ...HOST.opts, eval: options.eval };
    }

    getValidator<T>(schema: object): (input: unknown) => ValidationResult<T> {
        let validator = this.#validators.get(schema);
        if (!validator) {
            const draft = draftOf(schema);
            const document = new SchemaDocument(schema);
            validator = adapt(compile({ ...HOST, draft, opts: this.#options, lookup: uri => this.#lookup(uri, draft) }, document));
            this.#validators.set(schema, validator);
            if (document.uri !== '') for (const id of document.ids()) this.#remember(id, document);
        }
        return validator as (input: unknown) => ValidationResult<T>;
    }

    #lookup(uri: string, draft: Host['draft']): SchemaDocument | undefined {
        metaSchemas ??= { 7: documents(draft07), 2019: documents(draft2019), 2020: documents(draft2020) };
        return metaSchemas[draft].find(document => document.uri === uri) ?? this.#byId.get(uri);
    }

    #remember(id: string, document: SchemaDocument): void {
        this.#byId.delete(id);
        this.#byId.set(id, document);
        if (this.#byId.size > MAX_IDS) this.#byId.delete(this.#byId.keys().next().value!);
    }
}
