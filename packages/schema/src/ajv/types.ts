// The public types, under the names that Ajv gives them.
import type { EngineOptions, ErrorObject, Loose } from '../engine/types';
import type { AjvCore } from './core';

export type { ErrorObject } from '../engine/types';

export type JSONType = 'string' | 'number' | 'integer' | 'boolean' | 'null' | 'object' | 'array';

export interface SchemaObject {
    $id?: string;
    $schema?: string;
    $async?: false;
    [keyword: string]: Loose;
}
export interface AsyncSchema {
    $async: true;
    [keyword: string]: Loose;
}
export type AnySchemaObject = SchemaObject | AsyncSchema;
export type Schema = SchemaObject | boolean;
export type AnySchema = Schema | AsyncSchema;

/** A schema for values of type `T`. Types, property names and item types are checked, but not the members of a union. */
export type JSONSchemaType<T> = SchemaObject & { readonly '~type'?: T } & (
        | Shape<NonNullable<T>>
        | { type: 'null' | readonly JSONType[] }
        | { $ref: string }
        | { anyOf: unknown }
        | { oneOf: unknown }
    );
type Shape<T> = T extends string
    ? { type: 'string' }
    : T extends number
      ? { type: 'number' | 'integer' }
      : T extends boolean
        ? { type: 'boolean' }
        : T extends readonly unknown[]
          ? { type: 'array'; items?: number extends T['length'] ? JSONSchemaType<T[number]> : unknown }
          : { type: 'object'; properties?: { [K in keyof T]-?: JSONSchemaType<T[K]> }; required?: readonly (keyof T)[] };

export interface DataValidationCxt<T extends string | number = string | number> {
    instancePath: string;
    parentData: Record<T, Loose>;
    parentDataProperty: T;
    rootData: Record<string, Loose> | Loose[];
    dynamicAnchors: Record<string, unknown>;
}

export interface SchemaEnv {
    readonly schema: AnySchema;
    readonly baseId: string;
    readonly meta?: boolean;
    validate?: AnyValidateFunction;
}

export interface ValidateFunction<T = unknown> {
    (this: Loose, data: Loose, dataCxt?: DataValidationCxt): data is T;
    errors?: ErrorObject[] | null;
    schema: AnySchema;
    schemaEnv: SchemaEnv;
}
export interface AsyncValidateFunction<T = unknown> extends ValidateFunction<T> {
    (...args: Parameters<ValidateFunction<T>>): Promise<T>;
    $async: true;
}
export type AnyValidateFunction<T = Loose> = ValidateFunction<T> | AsyncValidateFunction<T>;

export interface FormatDefinition<T extends string | number> {
    type?: T extends string ? 'string' : 'number';
    validate: ((data: T) => boolean) | (T extends string ? string | RegExp : never);
    async?: false;
    compare?: (a: T, b: T) => number | undefined;
}
/** Accepted by `addFormat`, but a schema that uses such a format does not compile. */
export interface AsyncFormatDefinition<T extends string | number> extends Pick<FormatDefinition<T>, 'type' | 'compare'> {
    validate: (data: T) => Promise<boolean>;
    async: true;
}
export type Format =
    | true
    | string
    | RegExp
    | ((data: string) => boolean)
    | FormatDefinition<string>
    | FormatDefinition<number>
    | AsyncFormatDefinition<string>
    | AsyncFormatDefinition<number>;

/** The part of Ajv's compilation context that does not belong to its code generator. */
export interface SchemaCxt {
    readonly self: AjvCore;
    readonly opts: InstanceOptions;
    readonly schema: AnySchemaObject;
    readonly baseId: string;
    readonly errSchemaPath: string;
    /** Set under keywords such as `anyOf`, up to the nearest `$ref`. */
    readonly compositeRule?: boolean;
}
export type SchemaObjCxt = SchemaCxt;

export interface DataValidateFunction {
    (this: Loose, data: Loose, dataCxt?: DataValidationCxt): boolean;
    errors?: Partial<ErrorObject>[];
}
export interface SchemaValidateFunction {
    (schema: Loose, data: Loose, parentSchema?: AnySchemaObject, dataCxt?: DataValidationCxt): boolean;
    errors?: Partial<ErrorObject>[];
}
export interface KeywordErrorDefinition {
    message: string;
}
export interface KeywordDefinition {
    keyword: string | string[];
    type?: JSONType | JSONType[];
    schemaType?: JSONType | JSONType[];
    validate?: SchemaValidateFunction | DataValidateFunction;
    compile?: (schema: Loose, parentSchema: AnySchemaObject, it: SchemaObjCxt) => DataValidateFunction;
    macro?: (schema: Loose, parentSchema: AnySchemaObject, it: SchemaCxt) => AnySchema;
    metaSchema?: AnySchemaObject;
    validateSchema?: AnyValidateFunction;
    dependencies?: string[];
    implements?: string[];
    error?: KeywordErrorDefinition;
    errors?: boolean | 'full';
    schema?: boolean;
    modifying?: boolean;
    valid?: boolean;
    async?: false;
    $data?: boolean;
    before?: string;
    post?: boolean;
}
export type FuncKeywordDefinition = KeywordDefinition;
export type MacroKeywordDefinition = KeywordDefinition & Required<Pick<KeywordDefinition, 'macro'>>;
export type AddedKeywordDefinition = KeywordDefinition & { type: JSONType[]; schemaType: JSONType[] };
export type Vocabulary = (KeywordDefinition | string)[];

export interface Plugin<PluginOptions> {
    (ajv: AjvCore, options?: PluginOptions): AjvCore;
    [property: string]: Loose;
}

export interface Logger {
    log(...args: unknown[]): unknown;
    warn(...args: unknown[]): unknown;
    error(...args: unknown[]): unknown;
}

export interface ErrorsTextOptions {
    separator?: string;
    dataVar?: string;
}

/** Only `regExp` has an effect. */
export type CodeOptions = NonNullable<EngineOptions['code']> & {
    es5?: boolean;
    esm?: boolean;
    lines?: boolean;
    optimize?: boolean | number;
};

/** See https://ajv.js.org/options.html. */
export interface Options extends EngineOptions {
    verbose?: boolean;
    coerceTypes?: boolean | 'array';
    useDefaults?: boolean | 'empty';
    removeAdditional?: boolean | 'all' | 'failing';
    $data?: boolean;
    $comment?: true | ((comment: string, schemaPath?: string, rootSchema?: Record<string, Loose>) => unknown);
    discriminator?: boolean;
    validateFormats?: boolean;
    unicode?: boolean;
    unicodeRegExp?: boolean;
    multipleOfPrecision?: number;
    ownProperties?: boolean;
    passContext?: boolean;
    inlineRefs?: boolean | number;
    jsPropertySyntax?: boolean;
    ignoreKeywordsWithRef?: boolean;
    /** Asked first where a reference points. If there is no schema there, the reference is resolved as usual. */
    uriResolver?: { resolve(base: string, reference: string): string; parse?: unknown; serialize?: unknown };
    strict?: boolean | 'log';
    strictNumbers?: boolean | 'log';
    strictSchema?: boolean | 'log';
    strictTypes?: boolean | 'log';
    strictTuples?: boolean | 'log';
    strictRequired?: boolean | 'log';
    allowMatchingProperties?: boolean;
    allowUnionTypes?: boolean;
    formats?: Record<string, Format | undefined>;
    keywords?: Vocabulary;
    schemas?: AnySchema[] | Record<string, AnySchema | undefined>;
    logger?: Logger | false;
    loadSchema?: (uri: string) => Promise<AnySchemaObject>;
    meta?: SchemaObject | boolean;
    defaultMeta?: string | AnySchemaObject;
    validateSchema?: boolean | 'log';
    addUsedSchema?: boolean;
    code?: CodeOptions;
    /** Throws in the draft-07 class. Use `Ajv2019` or `Ajv2020`. */
    next?: boolean;
    /** Throws in the draft-07 class. Use `Ajv2019` or `Ajv2020`. */
    unevaluated?: boolean;
    /** Has no effect. */
    dynamicRef?: boolean;
    /** Has no effect. */
    loopRequired?: number;
    /** Has no effect. */
    loopEnum?: number;
}
export type InstanceOptions = Options & Required<Pick<Options, 'code'>>;

export type ErrorNoParams<K extends string, S = unknown> = ErrorObject<K, Record<string, never>, S>;
export type DefinedError =
    | ErrorNoParams<'not' | 'anyOf' | 'false schema'>
    | ErrorObject<'type', { type: string }>
    | ErrorObject<'const', { allowedValue: Loose }>
    | ErrorObject<'enum', { allowedValues: Loose[] }>
    | ErrorObject<'oneOf', { passingSchemas: [number, number] | null }>
    | ErrorObject<'if', { failingKeyword: string }>
    | ErrorObject<'maximum' | 'minimum' | 'exclusiveMaximum' | 'exclusiveMinimum', { comparison: '<=' | '>=' | '<' | '>'; limit: number }>
    | ErrorObject<
          `${'max' | 'min'}${'Length' | 'Items' | 'Properties'}` | 'additionalItems' | 'items' | 'unevaluatedItems',
          { limit: number }
      >
    | ErrorObject<'multipleOf', { multipleOf: number }>
    | ErrorObject<'pattern', { pattern: string }>
    | ErrorObject<'format', { format: string }>
    | ErrorObject<'contains', { minContains: number; maxContains?: number }>
    | ErrorObject<'uniqueItems', { i: number; j: number }>
    | ErrorObject<'required', { missingProperty: string }>
    | ErrorObject<'propertyNames', { propertyName: string }>
    | ErrorObject<'additionalProperties', { additionalProperty: string }>
    | ErrorObject<'unevaluatedProperties', { unevaluatedProperty: string }>
    | ErrorObject<'dependencies' | 'dependentRequired', { property: string; missingProperty: string; depsCount: number; deps: string }>
    | ErrorObject<'discriminator', { error: 'tag' | 'mapping'; tag: string; tagValue: unknown }>;
