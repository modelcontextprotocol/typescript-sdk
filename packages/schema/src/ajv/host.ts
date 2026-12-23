// What a compile needs from an Ajv instance.
import type { SchemaDocument } from '../engine/document';
import { NUMBER, STRING } from '../engine/kinds';
import type { Extra, Pattern } from '../engine/rule';
import type { AnySchema, Draft, ErrorObject, Loose, SchemaObject } from '../engine/types';
import type { Logger, Options } from './types';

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

/** Everything is read during compile(), so later changes affect only later schemas. */
export interface Host<State = Loose> {
    draft: Draft;
    opts: Options;
    /** `this` and `it.self` for custom keywords. */
    self: { logger: Logger };
    /** Has no prototype. */
    formats: Record<string, Format | undefined>;
    /** Custom keywords in the order they were added, or null. `false` marks a built-in keyword that was removed. */
    keywords: Map<string, Keyword | false> | null;
    /** The document whose root has this URI or key, or which embeds a resource with it. There is never a fragment. */
    lookup(uri: string): SchemaDocument | undefined;
    /**
     * What earlier compiles built for the targets of references, so that later ones need not build it again. It belongs to one draft
     * and set of options, and the host replaces it when a format, a keyword or a document that `lookup` returned changes.
     */
    built(): WeakMap<Loose, Loose>;
    /** Throws or warns. */
    unknownFormat(name: string, schemaPath: string): void;
    /** Throws or logs. Called when a keyword's validateSchema rejects its value. */
    invalidKeyword(keyword: string, schemaPath: string, errors: ErrorObject[]): void;
    /**
     * For strict mode. Called once for each object subschema that the root reaches, parents first, with what it returned for the
     * parent. `keyword` and `key` lead from the parent: ('properties', 'a'), ('anyOf', '0'), ('not', undefined), ('$ref', the
     * reference), or ('', undefined) for the root. A reference's target is read again under a state that is null or has `optional`.
     */
    visit: ((schema: SchemaObject, parent: State | undefined, keyword: string, key: string | undefined) => State) | null;
}

const builtInRegExp = (pattern: string, flags: string) => new RegExp(pattern, flags);

export const regExp = (opts: Options, pattern: string): Pattern =>
    (opts.code?.regExp ?? builtInRegExp)(pattern, opts.unicodeRegExp === false ? '' : 'u');

export function formatTest(format: Format | undefined): Extra['formatTest'] {
    const { validate = format, type } = (format ?? {}) as Loose;
    const pattern = typeof validate === 'string' ? new RegExp(validate) : validate;
    const test = typeof validate === 'function' ? methodOf(format as object, validate) : pattern?.test && ((v: string) => pattern.test(v));
    return test ? { kinds: type === 'number' ? NUMBER : STRING, test } : undefined;
}

// Bound once, because equal schemas only share a validator if their formats are the same functions.
const methods = new WeakMap<object, Loose[]>();

function methodOf(owner: object, method: Loose): (v: Loose) => unknown {
    if (owner === method) return method;
    if (methods.get(owner)?.[0] !== method) methods.set(owner, [method, method.bind(owner)]);
    return methods.get(owner)![1];
}
