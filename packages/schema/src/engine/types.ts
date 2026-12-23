// The contract between the engine and the Ajv classes.
import type { SchemaDocument } from './document';
import type { Settlement } from './settle';

// Ajv's own types use any for schemas, data and error parameters, and code written for Ajv relies on that.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Loose = any;

export type SchemaObject = Record<string, Loose>;
export type AnySchema = SchemaObject | boolean;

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

export type Format =
    | true
    | RegExp
    | ((data: string) => unknown)
    | { type?: 'string' | 'number'; validate?: string | RegExp | ((data: Loose) => unknown); async?: boolean; compare?: Loose };

/** One keyword's definition, as given to addKeyword. */
export interface Keyword {
    type?: string | readonly string[];
    schemaType?: string | readonly string[];
    validate?: (this: Loose, ...args: Loose[]) => unknown;
    compile?: (this: Loose, value: Loose, parentSchema: SchemaObject, it: Loose) => (this: Loose, ...args: Loose[]) => unknown;
    macro?: (this: Loose, value: Loose, parentSchema: SchemaObject, it: Loose) => AnySchema;
    /** Checks the keyword's value. The host compiles it from metaSchema. */
    validateSchema?: { (value: Loose): unknown; errors?: ErrorObject[] | null };
    error?: { message: Loose; params?: Loose };
    errors?: boolean | 'full';
    dependencies?: readonly string[];
    schema?: boolean;
    modifying?: boolean;
    valid?: boolean;
    async?: boolean;
    $data?: boolean;
    before?: string;
    post?: boolean;
}

export interface EngineOptions {
    // Set by a host that calls its validators through metered().
    metered?: boolean;
    allErrors?: boolean;
    verbose?: boolean;
    messages?: boolean;
    coerceTypes?: boolean | 'array';
    useDefaults?: boolean | 'empty';
    removeAdditional?: boolean | 'all' | 'failing';
    $data?: boolean;
    $comment?: true | ((comment: string, schemaPath?: string, rootSchema?: SchemaObject) => unknown);
    discriminator?: boolean;
    /** Already resolved from `strict`. */
    strictNumbers?: boolean | 'log';
    strictSchema?: boolean | 'log';
    validateFormats?: boolean;
    unicode?: boolean;
    unicodeRegExp?: boolean;
    multipleOfPrecision?: number;
    ownProperties?: boolean;
    passContext?: boolean;
    inlineRefs?: boolean | number;
    jsPropertySyntax?: boolean;
    ignoreKeywordsWithRef?: boolean;
    code?: { regExp?: (pattern: string, flags: string) => { test(text: string): boolean } };
    /**
     * When to generate code with `new Function`. `'hot'` waits until a schema is busy. `'eager'` generates in `compile()` and
     * starts using the code once the schema is busy. `'always'` uses it at once. The default is `'eager'` in Cloudflare Workers,
     * which only allow it in global scope, and `'hot'` elsewhere. Results are the same with `false`, or where it is refused.
     */
    eval?: 'hot' | 'eager' | 'always' | false;
    /** Asked first where a reference points. If there is no schema there, the reference is resolved as usual. */
    uriResolver?: { resolve(base: string, reference: string): string; parse?: unknown; serialize?: unknown };
}

/** Everything is read during compile(), so later changes affect only later schemas. */
export interface Host<State = Loose> {
    draft: 7 | 2019 | 2020;
    opts: EngineOptions;
    /** `this` and `it.self` for custom keywords. */
    self: unknown;
    /** Has no prototype. */
    formats: Record<string, Format | undefined>;
    /** Custom keywords in the order they were added, or null. `false` marks a built-in keyword that was removed. */
    keywords: Map<string, Keyword | false> | null;
    /** The document whose root has this URI or key, or which embeds a resource with it. There is never a fragment. */
    lookup(uri: string): SchemaDocument | undefined;
    // Asked once the rules are built. Sharing keeps them alive until the caller yields, even if the validator is dropped.
    mayShare?(): boolean;
    /**
     * What earlier compiles built for the targets of references, so that later ones need not build it again. It belongs to one draft
     * and set of options, and the host replaces it when a format, a keyword or a document that `lookup` returned changes.
     */
    built(): WeakMap<object, Loose>;
    /** Left out by a host without options that change data, which keeps its bundle smaller. */
    Settlement?: typeof Settlement;
    /** Throws or warns. */
    unknownFormat(name: string, schemaPath: string): void;
    /** Throws or logs. Called when a keyword's validateSchema rejects its value. */
    invalidKeyword(keyword: string, schemaPath: string, errors: ErrorObject[]): void;
    /** For `$comment: true`. */
    log(comment: string): void;
    /**
     * For strict mode. Called once for each object subschema that the root reaches, parents first, with what it returned for the
     * parent. `keyword` and `key` lead from the parent: ('properties', 'a'), ('anyOf', '0'), ('not', undefined), ('$ref', the
     * reference), or ('', undefined) for the root. A reference's target is read again under a state that is null or has `optional`.
     */
    visit: ((schema: SchemaObject, parent: State | undefined, keyword: string, key: string | undefined) => State) | null;
}
