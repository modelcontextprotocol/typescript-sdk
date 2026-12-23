// Dialects, `$id`, anchors and reference lookup. Local JSON Pointers need no index and no URL parsing.
import type { JsonObject } from './runtime';
import { equal, isObject, own, read } from './runtime';
import type { Dialect, Options } from './types';
import { SchemaError } from './types';

export interface Vocabulary {
    /** 6, 7, 2019 or 2020. */
    draft: number;
    /** Keywords that a custom metaschema switches off. */
    ignored: Set<string> | null;
    requiresFormats: boolean;
}

/** A document, or a subschema with its own `$id`. */
export interface Resource {
    schema: unknown;
    /** The enclosing resource, or the URI a document was registered under. */
    parent: Resource | string;
    uri: string | null;
    vocabulary: Vocabulary;
    children: Map<unknown, Resource> | null;
    resolved: Map<string, Location> | null;
    anchors: Map<string, JsonObject> | null;
    /** `$recursiveAnchor` is the dynamic anchor named "". */
    dynamicAnchors: string[] | null;
}

export type Location = readonly [schema: unknown, resource: Resource];

const DEFAULT_BASE = 'https://schema.invalid/';
// Every resource holds its own copy of the base URI.
const MAX_RESOURCES = 10_000;
const MAX_URI_LENGTH = 2048;
const DIALECT_URI = /^https?:\/\/json-schema\.org\/(?:draft\/(2020-12|2019-09)|(draft-0[67]))\/schema#?$/;
const VOCABULARY_URI =
    /^https:\/\/json-schema\.org\/draft\/(?:2020-12|2019-09)\/vocab\/(core|applicator|unevaluated|validation|meta-data|format(?:-annotation|-assertion)?|content)$/;
const SCHEMA_MAPS = /^(?:\$defs|definitions|properties|patternProperties|dependentSchemas|dependencies)$/;
const SCHEMA_VALUES =
    /^(?:(?:all|any|one)Of|not|if|then|else|items|prefixItems|contains|propertyNames|contentSchema|(?:additional|unevaluated)(?:Items|Properties))$/;

const STANDARD: Record<Dialect, Vocabulary> = {
    '2020-12': { draft: 2020, ignored: null, requiresFormats: false },
    '2019-09': { draft: 2019, ignored: null, requiresFormats: false },
    'draft-07': { draft: 7, ignored: null, requiresFormats: false },
    'draft-06': { draft: 6, ignored: null, requiresFormats: false }
};

export class Resources {
    readonly root: Resource;
    private readonly options: Options;
    private byUri: Map<string, Resource> | null = null;
    private unread: Map<string, unknown> | null = null;
    private embedded = 0;
    private registered: Set<Resource> | null = null;

    constructor(schema: unknown, options: Options) {
        this.options = options;
        this.root = this.create(schema, DEFAULT_BASE);
    }

    /** The resource of a subschema, which is its parent's unless it has an `$id`. */
    enter(schema: JsonObject, parent: Resource): Resource {
        if (schema === parent.schema || idOf(schema, parent.vocabulary.draft) === '') return parent;
        let child = (parent.children ??= new Map()).get(schema);
        if (child !== undefined) return child;
        if (isAnchorOf(parent, schema.$id as string)) return parent;
        if (++this.embedded > MAX_RESOURCES) throw new SchemaError('schema is too complex');
        parent.children.set(schema, (child = this.create(schema, parent)));
        // A pointer can lead into an unknown keyword, where the index did not look.
        if (this.byUri !== null) this.register(child);
        return child;
    }

    resolve(ref: string, from: Resource): Location {
        let location = (from.resolved ??= new Map<string, Location>()).get(ref);
        if (location === undefined) from.resolved.set(ref, (location = this.locate(ref, from)));
        return location;
    }

    private locate(ref: string, from: Resource): Location {
        const address = withoutFragment(ref);
        const fragment = fragmentOf(ref);
        let resource = address === '' ? from : this.find(join(address, uriOf(from)));
        let schema = resource?.schema;
        if (resource !== undefined && fragment !== '') {
            if (fragment[0] === '/') {
                for (const token of fragment.slice(1).split('/')) {
                    const key = token.includes('~') ? token.replaceAll('~1', '/').replaceAll('~0', '~') : token;
                    schema = typeof schema === 'object' && schema ? own(schema as JsonObject, key) : undefined;
                    if (isObject(schema)) resource = this.enter(schema, resource);
                }
            } else {
                schema = this.anchors(resource).get(fragment);
            }
        }
        if (resource === undefined || schema === undefined) {
            throw new SchemaError(`cannot resolve reference ${quote(ref)}`);
        }
        return [schema, resource];
    }

    /** Indexes a resource's anchors and embedded resources on first use. */
    anchors(resource: Resource): Map<string, JsonObject> {
        if (resource.anchors === null) {
            resource.dynamicAnchors = [];
            resource.anchors = new Map();
            this.scan(resource.schema, resource);
        }
        return resource.anchors;
    }

    private scan(schema: unknown, resource: Resource): void {
        if (Array.isArray(schema)) for (const item of schema) this.scan(item, resource);
        if (!isObject(schema) || this.enter(schema, resource) !== resource) return;
        const { draft } = resource.vocabulary;
        if (draft >= 2019) addAnchor(resource, schema.$anchor, schema, false);
        else if (typeof schema.$id === 'string' && schema.$ref === undefined) {
            const name = fragmentOf(schema.$id);
            if (name !== '' && name[0] !== '/') addAnchor(resource, name, schema, false);
        }
        if (draft === 2020) addAnchor(resource, schema.$dynamicAnchor, schema, true);
        if (draft === 2019 && schema.$recursiveAnchor === true && schema === resource.schema) {
            addAnchor(resource, '', schema, true);
        }
        for (const key in schema) {
            const value = read(schema, key);
            if (typeof value !== 'object' || value === null) continue;
            if (SCHEMA_MAPS.test(key)) this.scan(Object.values(value), resource);
            else if (SCHEMA_VALUES.test(key)) this.scan(value, resource);
        }
    }

    private find(uri: string): Resource | undefined {
        if (this.byUri === null) this.register(this.root);
        const byUri = this.byUri!;
        if (!byUri.has(uri)) {
            const unread = (this.unread ??= this.documents());
            // A URI that is not a key of `schemas` may still be an `$id` inside one of the documents.
            for (const address of unread.has(uri) ? [uri] : unread.keys()) {
                const document = this.create(unread.get(address), address);
                unread.delete(address);
                this.register(document);
                if (!byUri.has(address)) byUri.set(address, document);
                if (byUri.has(uri)) break;
            }
        }
        return byUri.get(uri);
    }

    private register(resource: Resource): void {
        const uri = uriOf(resource);
        const existing = (this.byUri ??= new Map<string, Resource>()).get(uri);
        if ((this.registered ??= new Set()).has(resource)) return;
        this.registered.add(resource);
        if (existing === undefined) this.byUri.set(uri, resource);
        else if (!equal(existing.schema, resource.schema)) {
            throw new SchemaError(`different schemas share the $id ${quote(uri)}`);
        }
        this.anchors(resource);
        if (resource.children) for (const child of resource.children.values()) this.register(child);
    }

    private documents(): Map<string, unknown> {
        const entries = Object.entries(this.options.schemas ?? {});
        return new Map(entries.map(([uri, schema]) => [join(withoutFragment(uri), DEFAULT_BASE), schema]));
    }

    private create(schema: unknown, parent: Resource | string): Resource {
        const declared = isObject(schema) ? schema.$schema : undefined;
        let vocabulary: Vocabulary | undefined;
        if (typeof declared === 'string') vocabulary = standard(declared) ?? this.custom(declared);
        else if (typeof parent === 'string') {
            vocabulary = STANDARD[this.options.dialect ?? '2020-12'];
        } else {
            vocabulary = parent.vocabulary;
        }
        if (vocabulary === undefined) {
            throw new SchemaError(
                `unsupported dialect ${quote(typeof declared === 'string' ? declared : String(this.options.dialect))} (supported: 2020-12, 2019-09, draft-07, and draft-06)`
            );
        }
        return {
            schema,
            parent,
            uri: null,
            vocabulary,
            children: null,
            resolved: null,
            anchors: null,
            dynamicAnchors: null
        };
    }

    private custom(uri: string): Vocabulary | undefined {
        const meta = this.documents().get(join(withoutFragment(uri), DEFAULT_BASE));
        if (!isObject(meta)) return undefined;
        const parent = meta.$schema;
        const base = typeof parent === 'string' ? standard(parent) : STANDARD[this.options.dialect ?? '2020-12'];
        if (base === undefined || base.draft < 2019 || !isObject(meta.$vocabulary)) return base;
        const used = new Map<string, unknown>();
        for (const [id, required] of Object.entries(meta.$vocabulary)) {
            const name = VOCABULARY_URI.exec(id)?.[1];
            if (name !== undefined) used.set(name, required);
            else if (required) throw new SchemaError(`unsupported vocabulary ${quote(id)}`);
        }
        let ignored = '';
        if (!used.has('validation')) {
            ignored +=
                'type enum const multipleOf maximum exclusiveMaximum minimum exclusiveMinimum maxLength minLength pattern maxItems minItems uniqueItems maxContains minContains maxProperties minProperties required dependentRequired ';
        }
        if (!used.has('applicator')) {
            ignored +=
                'prefixItems items additionalItems contains additionalProperties properties patternProperties dependentSchemas dependencies propertyNames if then else allOf anyOf oneOf not ';
        }
        if (!used.has(base.draft === 2020 ? 'unevaluated' : 'applicator')) {
            ignored += 'unevaluatedItems unevaluatedProperties';
        }
        const requiresFormats = used.get('format-assertion') === true;
        return { draft: base.draft, ignored: new Set(ignored.split(' ')), requiresFormats };
    }
}

function standard(uri: string): Vocabulary | undefined {
    if (uri === 'https://json-schema.org/draft/2020-12/schema') return STANDARD['2020-12'];
    if (uri === 'http://json-schema.org/draft-07/schema#') return STANDARD['draft-07'];
    const match = DIALECT_URI.exec(uri);
    return match === null ? undefined : STANDARD[(match[1] ?? match[2]) as Dialect];
}

function addAnchor(resource: Resource, name: unknown, schema: JsonObject, dynamic: boolean): void {
    if (typeof name !== 'string') return;
    const existing = resource.anchors!.get(name);
    if (existing !== undefined && !equal(existing, schema)) {
        throw new SchemaError(`different schemas share the anchor ${quote(name)}`);
    }
    resource.anchors!.set(name, schema);
    if (dynamic) resource.dynamicAnchors!.push(name);
}

function idOf(schema: JsonObject, draft: number): string {
    const id = schema.$id;
    return typeof id !== 'string' || (draft <= 7 && schema.$ref !== undefined) ? '' : withoutFragment(id);
}

/** Before 2019-09, an `$id` that only adds a fragment to the base URI starts no new resource. */
function isAnchorOf(resource: Resource, id: string): boolean {
    if (resource.vocabulary.draft > 7 || fragmentOf(id) === '') return false;
    const base = uriOf(resource);
    return join(withoutFragment(id), base) === base;
}

function uriOf(resource: Resource): string {
    const { schema, parent } = resource;
    const uri = (resource.uri ??= join(
        isObject(schema) && typeof schema.$id === 'string' ? withoutFragment(schema.$id) : '',
        typeof parent === 'string' ? parent : uriOf(parent)
    ));
    if (uri.length > MAX_URI_LENGTH) throw new SchemaError(`$id ${quote(uri)} is too long`);
    return uri;
}

function join(reference: string, base: string): string {
    if (reference === '') return base;
    try {
        return new URL(reference, base).href;
    } catch {
        // URL refuses a relative reference against an opaque base such as a URN; RFC 3986 allows it.
        return base.slice(0, Math.max(base.lastIndexOf('/'), base.indexOf(':')) + 1) + reference;
    }
}

function withoutFragment(uri: string): string {
    const hash = uri.indexOf('#');
    return hash === -1 ? uri : uri.slice(0, hash);
}

export function fragmentOf(uri: string): string {
    const hash = uri.indexOf('#');
    const fragment = hash === -1 ? '' : uri.slice(hash + 1);
    try {
        return fragment.includes('%') ? decodeURIComponent(fragment) : fragment;
    } catch {
        throw new SchemaError(`malformed URI ${quote(uri)}`);
    }
}

export function quote(text: string): string {
    return JSON.stringify(text.slice(0, 200));
}
