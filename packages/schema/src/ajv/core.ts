// Ajv's instance API: options, the schema registry, formats and keywords. Validation itself is in ../engine.
import { locate, SchemaDocument } from '../engine/document';
import type { Loose, Validator } from '../engine/types';
import { isMetaUri, normalizeId } from '../engine/uri';
import { equal } from '../engine/values';
import { FORMAT_LIMITS } from '../formatLimits';
import { compile } from './compile';
import { MissingRefError, unsupported, ValidationError } from './errors';
import { formatLimit } from './formatLimits';
import type { Host, Keyword } from './host';
import { engineKeyword, isAnnotation, isBuiltIn, typeList } from './keywords';
import { allowData, isPlainlyValid, withData } from './metaSchemas';
import { Strict, unknownFormat } from './strict';
import type {
    AddedKeywordDefinition,
    AnySchema,
    AnySchemaObject,
    AnyValidateFunction,
    AsyncSchema,
    AsyncValidateFunction,
    ErrorObject,
    ErrorsTextOptions,
    Format,
    InstanceOptions,
    JSONSchemaType,
    KeywordDefinition,
    Logger,
    Options,
    Schema,
    SchemaEnv,
    SchemaObject,
    ValidateFunction,
    Vocabulary
} from './types';

interface Entry extends SchemaEnv {
    // Only kept while the schema is compiling, or if others can refer to it.
    document: SchemaDocument | undefined;
    // Set once a reference has led to it.
    referenced?: true;
    // Set for a part of another schema, which is listed in `refs` but is not a schema with that name.
    part?: true;
}
type Registry = Record<string, Entry | undefined>;
type Added = Keyword & { definition: AddedKeywordDefinition };

// Objects that inherit from this have no inherited names either, and are smaller than Object.create(null).
const NOTHING = Object.create(null);

const REMOVED_OPTIONS =
    'errorDataPath format nullable jsonPointers extendRefs missingRefs processCode sourceCode strictDefaults strictKeywords uniqueItems unknownFormats cache serialize ajvErrors'.split(
        ' '
    );
const DEPRECATED_OPTIONS = ['ignoreKeywordsWithRef', 'jsPropertySyntax', 'unicode'];
const META_OPTIONS: Options = {
    coerceTypes: false,
    useDefaults: false,
    removeAdditional: false,
    validateFormats: false,
    $comment: undefined,
    eval: false
};
const SILENT: Logger = { log() {}, warn() {}, error() {} };

function withDefaults(options: Options, draft: number): InstanceOptions {
    const { strict, code, jtd, schemaId, next, unevaluated } = options as Loose;
    if (code?.source || code?.process) throw unsupported('Reading generated code with the code.source or code.process option');
    if (jtd) throw unsupported('JSON Type Definition');
    if (schemaId && schemaId !== '$id') throw unsupported('The schemaId option');
    if (draft === 7 && (next || unevaluated)) throw unsupported('The next or unevaluated option, in place of Ajv2019 or Ajv2020,');
    return {
        ...options,
        strictSchema: options.strictSchema ?? strict ?? true,
        strictNumbers: options.strictNumbers ?? strict ?? true,
        strictTypes: options.strictTypes ?? strict ?? 'log',
        strictTuples: options.strictTuples ?? strict ?? 'log',
        strictRequired: options.strictRequired ?? strict ?? false,
        code: { ...code },
        meta: options.meta ?? true,
        messages: options.messages ?? true,
        inlineRefs: options.inlineRefs ?? true,
        addUsedSchema: options.addUsedSchema ?? true,
        validateSchema: options.validateSchema ?? true,
        validateFormats: options.validateFormats ?? true,
        unicodeRegExp: options.unicodeRegExp ?? true
    };
}

function promised(validate: Validator, { coerceTypes }: Options): AnyValidateFunction {
    async function run(this: unknown, ...args: Parameters<Validator>) {
        // Gives a coerced root somewhere to go.
        if (coerceTypes) args[1] ??= { parentData: args, parentDataProperty: 0 } as Loose;
        if (validate.apply(this, args)) return args[0];
        throw new ValidationError(validate.errors!);
    }
    return Object.assign(run, { $async: true, errors: null, schema: validate.schema }) as Loose;
}

/** The API that `Ajv`, `Ajv2019` and `Ajv2020` share. See https://ajv.js.org/api.html. */
export class AjvCore {
    static MissingRefError = MissingRefError;
    static ValidationError = ValidationError;

    opts: InstanceOptions;
    logger: Logger;
    errors?: ErrorObject[] | null;
    readonly formats: Record<string, Exclude<Format, string> | undefined> = Object.create(NOTHING);

    private readonly _draft: Host['draft'];
    private readonly _metaId: string | undefined;
    // The dialect's meta-schemas, until something asks for them.
    private _unloaded: SchemaObject[] | undefined;
    private readonly _byKey: Registry = Object.create(NOTHING);
    private readonly _byId: Registry = Object.create(NOTHING);
    // The latest schema without a name, which is what a bare fragment refers to.
    private _unnamed: Entry | undefined;
    private _entries = new WeakMap<object, Entry>();
    private _fragments: Map<string, AnyValidateFunction> | undefined;
    private _loading: Map<string, Promise<AnySchemaObject>> | undefined;
    private _keywords: Map<string, Added | false> | null = null;
    // The engine's rules for the targets of references: from ordinary schemas, and from meta-schemas.
    private _built: WeakMap<object, unknown>[] | undefined;

    protected constructor(draft: Host['draft'], metaSchemas: SchemaObject[], options: Options = {}) {
        const opts = (this.opts = withDefaults(options, draft));
        const logger = (this.logger = opts.logger === false ? SILENT : (opts.logger ?? console));
        if (!logger.log || !logger.warn || !logger.error) throw new Error('logger must implement log, warn and error methods');
        for (const name of REMOVED_OPTIONS) if (name in opts) logger.error(`NOT SUPPORTED: option ${name}.`);
        for (const name of DEPRECATED_OPTIONS) if (name in opts) logger.warn(`DEPRECATED: option ${name}.`);

        this._draft = draft;
        this._unloaded = opts.meta ? metaSchemas : undefined;
        this._metaId = opts.meta ? normalizeId(metaSchemas[0]!.$id!) : undefined;
        for (const name in opts.formats) if (opts.formats[name]) this.addFormat(name, opts.formats[name]);
        if (Array.isArray(opts.keywords)) this.addVocabulary(opts.keywords);
        else if (opts.keywords) {
            this.logger.warn('keywords option as map is deprecated, pass array');
            for (const [keyword, definition] of Object.entries<Loose>(opts.keywords)) this.addKeyword({ keyword, ...definition });
        }
        if (typeof opts.meta === 'object') this.addMetaSchema(opts.meta);
        if (Array.isArray(opts.schemas)) this.addSchema(opts.schemas);
        else for (const key in opts.schemas) this.addSchema(opts.schemas[key]!, key);
    }

    /** Schemas by the key they were added under. */
    get schemas(): Record<string, SchemaEnv | undefined> {
        this._loadMetaSchemas();
        return this._byKey;
    }

    /** Schemas by `$id`. */
    get refs(): Record<string, SchemaEnv | undefined> {
        this._loadMetaSchemas();
        return this._byId;
    }

    compile<T = unknown>(schema: Schema | JSONSchemaType<T>, meta?: boolean): ValidateFunction<T>;
    compile<T = unknown>(schema: AsyncSchema, meta?: boolean): AsyncValidateFunction<T>;
    compile<T = unknown>(schema: AnySchema, meta?: boolean): AnyValidateFunction<T>;
    compile<T = unknown>(schema: unknown, meta?: boolean): ValidateFunction<T>;
    compile(schema: Loose, meta?: boolean): AnyValidateFunction {
        const entry = this._entry(schema, '', meta, this.opts.validateSchema, this.opts.addUsedSchema);
        return entry.validate ?? this._compile(entry);
    }

    /** Like `compile`, but fetches missing schemas with the `loadSchema` option. */
    compileAsync<T = unknown>(schema: SchemaObject | JSONSchemaType<T>, meta?: boolean): Promise<ValidateFunction<T>>;
    compileAsync<T = unknown>(schema: AsyncSchema, meta?: boolean): Promise<AsyncValidateFunction<T>>;
    compileAsync<T = unknown>(schema: AnySchemaObject, meta?: boolean): Promise<AnyValidateFunction<T>>;
    compileAsync(schema: AnySchemaObject, meta?: boolean): Promise<AnyValidateFunction> {
        const { loadSchema } = this.opts;
        if (!loadSchema) throw new Error('options.loadSchema should be a function');
        const loading = (this._loading ??= new Map<string, Promise<AnySchemaObject>>());
        const load = async (uri: string | undefined, wanted: string[] = []): Promise<void> => {
            if (!uri || wanted.includes(uri) || this._find(normalizeId(uri))) return;
            if (!loading.has(uri))
                loading.set(
                    uri,
                    Promise.resolve(loadSchema(uri)).finally(() => loading.delete(uri))
                );
            const loaded = await loading.get(uri)!;
            await load(loaded.$schema, [...wanted, uri]);
            if (!this._find(normalizeId(uri))) this.addSchema(loaded, uri, meta);
        };
        const attempt = async (): Promise<AnyValidateFunction> => {
            try {
                return this.compile(schema, meta);
            } catch (error) {
                if (!(error instanceof MissingRefError) || !error.missingSchema) throw error;
                if (this._find(error.missingSchema))
                    throw new Error(`AnySchema ${error.missingSchema} is loaded but ${error.missingRef} cannot be resolved`);
                return load(error.missingSchema).then(attempt);
            }
        };
        return load(schema.$schema).then(attempt);
    }

    validate<T>(schema: JSONSchemaType<T> & (unknown extends T ? never : unknown), data: unknown): data is T;
    validate(schema: Schema | string, data: unknown): boolean;
    validate(schema: AnySchema | string, data: unknown): boolean | Promise<unknown>;
    validate<T>(schema: Schema | JSONSchemaType<T> | string, data: unknown): data is T;
    validate<T>(schema: AsyncSchema, data: unknown): Promise<T>;
    validate(schema: AnySchema | string, data: unknown): boolean | Promise<unknown> {
        const validate = typeof schema === 'string' ? this.getSchema(schema) : this.compile(schema);
        if (!validate) throw new Error(`no schema with key or ref "${schema}"`);
        const valid = validate(data);
        if (!('$async' in validate)) this.errors = validate.errors;
        return valid;
    }

    addSchema(schema: AnySchema | AnySchema[], key?: string, meta?: boolean, validateSchema = this.opts.validateSchema): this {
        if (Array.isArray(schema)) {
            for (const item of schema) this.addSchema(item, undefined, meta, validateSchema);
            return this;
        }
        const name = normalizeId(key || idOf(schema));
        this._checkUnique(name);
        this._byKey[name] = this._entry(schema, name, meta, validateSchema, true);
        return this;
    }

    addMetaSchema(schema: AnySchemaObject, key?: string, validateSchema = this.opts.validateSchema): this {
        return this.addSchema(schema, key, true, validateSchema);
    }

    getSchema<T = unknown>(keyOrRef: string): AnyValidateFunction<T> | undefined {
        const ref = normalizeId(keyOrRef ?? '');
        const entry = this._find(ref);
        if (entry && (this._byKey[ref] || ref === entry.baseId)) return entry.validate ?? this._compile(entry);
        if (!this._fragments?.has(ref)) {
            const [baseId = ''] = ref.split('#');
            const escaped = baseId + ref.slice(baseId.length).replaceAll(/%(?![\da-f]{2})/gi, '%25');
            const validate = this._withHost({ baseId, meta: this._find(baseId)?.meta }, host => {
                const found = locate(host, null, escaped);
                return found && compile(host, found[1].document, ...found);
            });
            if (!validate) return undefined;
            const part: Entry = { schema: validate.schema, baseId, document: undefined, part: true };
            this._byId[ref] ??= part;
            (this._fragments ??= new Map()).set(ref, (part.validate = publish(this.opts, validate, part)));
        }
        return this._fragments!.get(ref);
    }

    removeSchema(which?: AnySchema | string | RegExp): this {
        for (const ref of this._fragments?.keys() ?? []) if (this._byId[ref]?.part) delete this._byId[ref];
        this._fragments = undefined;
        if (!which || which === this._unnamed?.schema) this._unnamed = undefined;
        if (which === undefined || which instanceof RegExp) {
            if (!which) this._entries = new WeakMap();
            for (const name of Object.keys({ ...this._byKey, ...this._byId })) {
                if (!this._find(name)?.meta && (!which || name.search(which) >= 0)) this._remove(name);
            }
        } else if (typeof which === 'string') this._remove(normalizeId(which));
        else if (which && typeof which === 'object') {
            this._entries.delete(which);
            this._remove(normalizeId(idOf(which)));
        } else throw new Error('ajv.removeSchema: invalid parameter');
        return this;
    }

    defaultMeta(): string | AnySchemaObject | undefined {
        const { meta } = this.opts;
        return typeof meta === 'object' ? meta.$id || meta : this._metaId;
    }

    validateSchema(schema: AnySchema, throwOrLogError?: boolean): boolean | Promise<unknown> {
        if (typeof schema === 'boolean') return true;
        if (schema.$schema !== undefined && typeof schema.$schema !== 'string') throw new Error('$schema must be a string');
        const meta = schema.$schema || this.opts.defaultMeta || this.defaultMeta();
        if (!meta) this.logger.warn('meta-schema not available');
        if (!meta || ((meta === this._metaId || meta === `${this._metaId}#`) && isPlainlyValid(schema, this._draft))) {
            this.errors = null;
            return true;
        }
        const valid = this.validate(meta, schema);
        if (!valid && throwOrLogError) this._invalid(`schema is invalid: ${this.errorsText()}`);
        return valid;
    }

    /** Copies a meta-schema, letting the keywords that are described at these JSON pointers take a `$data` reference. */
    $dataMetaSchema(metaSchema: AnySchemaObject, pointers: string[]): AnySchemaObject {
        const copy = structuredClone(metaSchema);
        for (const pointer of pointers) {
            let described = copy;
            for (const name of pointer.split('/').slice(1)) described = described[name];
            allowData(described, this._keywords);
        }
        return copy;
    }

    addFormat(name: string, format: Format): this {
        this._built = undefined;
        this.formats[name] = typeof format === 'string' ? new RegExp(format) : format;
        return this;
    }

    addVocabulary(definitions: Vocabulary): this {
        for (const definition of definitions) this.addKeyword(definition);
        return this;
    }

    addKeyword(keywordOrDefinition: string | KeywordDefinition, deprecated?: Partial<KeywordDefinition>): this {
        const named = typeof keywordOrDefinition === 'string';
        if (!named && (deprecated || typeof keywordOrDefinition !== 'object')) throw new Error('invalid addKeywords parameters');
        if (deprecated) this.logger.warn('these parameters are deprecated, see docs for addKeyword');
        const given = named ? { ...deprecated, keyword: keywordOrDefinition } : keywordOrDefinition;
        const names = Array.isArray(given.keyword) ? given.keyword : [given.keyword];
        if (names.length === 0) throw new Error('addKeywords: keyword must be string or non-empty array');
        // The real ajv-formats writes these keywords for Ajv's code generator.
        const isFormatLimits = 'code' in given && String(names) === String(Object.keys(FORMAT_LIMITS));
        for (const name of names) {
            if (this._knows(name)) throw new Error(`Keyword ${name} is already defined`);
            if (!isFormatLimits && !/^[a-z_$][\w$:-]*$/i.test(name)) throw new Error(`Keyword ${name} has invalid name`);
        }
        if (given.$data && !('code' in given || 'validate' in given))
            throw new Error('$data keyword must have "code" or "validate" function');

        if (isFormatLimits) {
            this._built = undefined;
            // With passContext, a keyword cannot find its instance through `this`.
            const added = this.opts.passContext ? limitsFor(this) : (sharedLimits ??= limitsFor());
            this._keywords = this._keywords ? new Map([...this._keywords, ...added]) : added;
            return this;
        }

        const keyword = prepare(given);
        if (given.metaSchema) keyword.validateSchema = this.compile(given.metaSchema, true);
        for (const name of names) this._setKeyword(name, keyword);
        return this.addVocabulary(given.implements ?? []);
    }

    /** A custom keyword's definition. For a built-in keyword, `true`. */
    getKeyword(name: string): AddedKeywordDefinition | boolean {
        const custom = this._keywords?.get(name);
        return custom === undefined ? isBuiltIn(name, this._draft, this.opts) : custom && custom.definition;
    }

    removeKeyword(name: string): this {
        this._setKeyword(name, false);
        return this;
    }

    errorsText(errors: ErrorObject[] | null | undefined = this.errors, options?: ErrorsTextOptions): string {
        if (!errors?.length) return 'No errors';
        const { separator = ', ', dataVar = 'data' } = options ?? {};
        let text = '';
        for (const error of errors) text += `${text && separator}${dataVar}${error.instancePath} ${error.message}`;
        return text;
    }

    private _setKeyword(name: string, keyword: Added | false): void {
        if (!this._keywords || this._keywords === sharedLimits) this._keywords = new Map(this._keywords);
        this._keywords.set(name, keyword);
        this._built = undefined;
    }

    private _knows(name: string): boolean {
        const custom = this._keywords?.get(name);
        return custom === undefined ? isBuiltIn(name, this._draft, this.opts) || isAnnotation(name) : custom !== false;
    }

    private _invalid(message: string): void {
        if (this.opts.validateSchema !== 'log') throw new Error(message);
        this.logger.error(message);
    }

    private _loadMetaSchemas(): void {
        const schemas = this._unloaded;
        if (!schemas) return;
        this._unloaded = undefined;
        this.addSchema(this.opts.$data ? withData(schemas) : schemas, undefined, true, false);
        this._byKey['http://json-schema.org/schema'] = this._byKey[this._metaId!];
    }

    private _find(uri: string): Entry | undefined {
        if (isMetaUri(uri) || uri.endsWith('/refs/data.json')) this._loadMetaSchemas();
        const entry = this._byKey[uri] ?? this._byId[uri];
        return entry?.part ? undefined : entry;
    }

    private _checkUnique(name: string): void {
        if (this._find(name)) throw new Error(`schema with key or id "${name}" already exists`);
    }

    private _remove(name: string): void {
        const entry = this._find(name);
        if (!entry) return;
        if (entry.referenced) this._built = undefined;
        this._entries.delete(entry.schema as object);
        delete this._byKey[name];
        if (name === entry.baseId) this._forget(entry);
    }

    private _forget(entry: Entry): void {
        for (const id of [entry.baseId, ...documentOf(entry).ids()]) if (this._byId[id] === entry) delete this._byId[id];
    }

    private _entry(
        schema: AnySchema,
        key: string,
        meta: boolean | undefined,
        validateSchema: unknown,
        register: boolean | undefined
    ): Entry {
        if (typeof schema !== 'boolean' && (!schema || typeof schema !== 'object')) throw new Error('schema must be object or boolean');
        const known = this._entries.get(schema as object);
        if (known) return known;
        const id = idOf(schema);
        const baseId = id ? normalizeId(id) : key;
        const entry: Entry = { schema, baseId, meta, document: undefined, validate: undefined };
        const named = register && baseId !== '' && !baseId.startsWith('#');
        if (named) {
            this._checkUnique(baseId);
            this._checkEmbedded(documentOf(entry));
            for (const uri of [baseId, ...documentOf(entry).ids()]) this._byId[uri] ??= entry;
        }
        // A meta-schema can be its own $schema, so it is registered first.
        try {
            if (validateSchema) this.validateSchema(schema, true);
        } catch (error) {
            if (named) this._forget(entry);
            throw error;
        }
        if (typeof schema === 'object') this._entries.set(schema, entry);
        if (register && baseId === '') this._unnamed = entry;
        return entry;
    }

    // A document may embed a copy of an added schema, but not a different schema with the same $id.
    private _checkEmbedded(document: SchemaDocument): void {
        for (const uri of document.ids()) {
            const added = this._byId[uri];
            if (added && added.baseId === uri && uri !== document.uri && !contains(document.schema, added.schema))
                throw new Error(`reference "${uri}" resolves to more than one schema`);
        }
    }

    private _compile(entry: Entry): AnyValidateFunction {
        const document = documentOf(entry);
        const validate = this._withHost(entry, host => compile(host, document));
        if (entry.baseId === '' && document.indexed) this._checkEmbedded(document);
        if (this._byId[entry.baseId] !== entry) entry.document = undefined;
        return (entry.validate = publish(this.opts, validate, entry));
    }

    private _withHost<T>({ baseId, meta }: Pick<SchemaEnv, 'baseId' | 'meta'>, build: (host: Host) => T): T {
        const { opts } = this;
        const host: Host = {
            draft: this._draft,
            opts: meta ? { ...opts, ...META_OPTIONS } : opts,
            self: this,
            formats: this.formats,
            keywords: this._keywords,
            visit: null,
            lookup: uri => {
                const entry = uri ? this._find(uri) : this._unnamed;
                if (entry) entry.referenced = true;
                return entry ? documentOf(entry) : undefined;
            },
            built: () => ((this._built ??= [])[meta ? 1 : 0] ??= new WeakMap()),
            unknownFormat: (name, path) => this.logger.warn(unknownFormat(name, path)),
            invalidKeyword: (name, path, errors) =>
                this._invalid(`keyword "${name}" value is invalid at path "${path}": ${this.errorsText(errors)}`)
        };
        if (meta || !(opts.strictSchema || opts.strictTypes || opts.strictTuples || opts.strictRequired)) return build(host);
        const strict = new Strict(host, opts, baseId, name => this._knows(name));
        try {
            return build({ ...host, visit: strict.visit, unknownFormat() {} });
        } finally {
            // Targets with strict errors have to be read again, to be refused again.
            const built = this._built;
            this._built = undefined;
            strict.report(this.logger);
            this._built = built;
        }
    }
}

function idOf(schema: Loose): string {
    const id = schema?.$id ?? '';
    if (id !== '' && typeof id !== 'string') throw new Error('schema $id must be string');
    return id;
}

const documentOf = (entry: Entry) => (entry.document ??= new SchemaDocument(entry.schema, idOf(entry.schema) ? '' : entry.baseId));

function prepare(given: KeywordDefinition): Added {
    const definition = { ...given, type: typeList(given.type), schemaType: typeList(given.schemaType) };
    return { ...engineKeyword(definition), definition };
}

// Most instances have no other custom keywords than these, and share one map until they do.
let sharedLimits: Map<string, Added> | undefined;
const limitsFor = (owner?: AjvCore) => new Map(Object.keys(FORMAT_LIMITS).map(name => [name, prepare(formatLimit(owner, name))]));

function contains(value: unknown, part: unknown): boolean {
    return (
        typeof value === 'object' && value !== null && (equal(value, part) || Object.values(value).some(member => contains(member, part)))
    );
}

function publish(opts: Options, validator: Validator, schemaEnv: SchemaEnv): AnyValidateFunction {
    const validate = (validator.schema as AnySchemaObject).$async ? promised(validator, opts) : (validator as Loose);
    validate.schemaEnv = schemaEnv;
    return validate;
}
