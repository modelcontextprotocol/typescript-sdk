// Finding the target of a reference. All of this happens in compile().
import type { AnySchema, Host, Loose } from './types';
import { normalizeId, resolveUri } from './uri';
import { equal, isContainer, unescapeKey } from './values';

export class MissingRefError extends Error {
    readonly missingRef: string;
    readonly missingSchema: string;

    constructor(baseId: string, ref: string, message = `can't resolve reference ${ref} from id ${baseId || '#'}`) {
        super(message);
        this.missingRef = resolveUri(baseId, ref);
        this.missingSchema = this.missingRef.split('#')[0]!;
    }
}

// The part of a document that shares one base URI.
export interface Resource {
    uri: string;
    root: Loose;
    document: SchemaDocument;
    // A dynamic anchor is listed a second time, under "#name".
    anchors: Map<string, AnySchema> | null;
}

const MAPS = new Set(['properties', '$defs', 'definitions', 'patternProperties', 'dependentSchemas', 'dependencies']);
const SCHEMAS = new Set([
    ...'not if then else allOf anyOf oneOf items prefixItems additionalItems unevaluatedItems contains'.split(' '),
    ...'additionalProperties unevaluatedProperties propertyNames contentSchema'.split(' ')
]);

// A schema as it was given to compile() or addSchema().
export class SchemaDocument {
    declare readonly schema: AnySchema;
    declare readonly uri: string;
    // By URI and by root schema. Null until something needs it.
    declare private resources: Map<unknown, Resource> | null;

    constructor(schema: AnySchema, key = '') {
        const id = (schema as Loose).$id;
        this.schema = schema;
        this.uri =
            typeof id === 'string'
                ? resolveUri(key.includes(':') ? key : '', id).split('#')[0] || normalizeId(key)
                : key && normalizeId(key);
        this.resources = null;
    }

    get indexed(): boolean {
        return this.resources !== null;
    }

    // The URIs of the root and of the resources embedded in it.
    ids(): string[] {
        return [...this.index().keys()].filter(key => typeof key === 'string');
    }

    index(): Map<unknown, Resource> {
        if (this.resources === null) {
            const root: Resource = { uri: this.uri, root: this.schema, document: this, anchors: null };
            const resources = new Map<unknown, Resource>().set(this.uri, root).set(this.schema, root);
            collect(this.schema, root, resources);
            this.resources = resources;
        }
        return this.resources;
    }
}

function collect(schema: Loose, at: Resource, resources: Map<unknown, Resource>): void {
    if (!isContainer(schema)) return;
    if (typeof schema.$id === 'string') {
        const [uri = '', anchor] = resolveUri(at.uri, schema.$id).split('#');
        if (schema !== at.root && (uri !== at.uri || !anchor)) {
            if (resources.has(uri) && !equal(resources.get(uri)!.root, schema)) throw ambiguous(uri);
            at = { uri, root: schema, document: at.document, anchors: null };
            resources.set(uri, at).set(schema, at);
        }
        if (anchor) addAnchor(at, anchor, schema);
    }
    for (const keyword in schema) {
        const value = schema[keyword];
        if (isContainer(value)) {
            if (MAPS.has(keyword) || (Array.isArray(value) && SCHEMAS.has(keyword)))
                for (const member of Object.values(value)) collect(member, at, resources);
            else if (SCHEMAS.has(keyword)) collect(value, at, resources);
        } else if ((keyword === '$anchor' || keyword === '$dynamicAnchor') && typeof value === 'string') {
            if (!/^[a-z_][\w.-]*$/i.test(value)) throw new Error(`invalid anchor "${value}"`);
            addAnchor(at, value, schema);
            if (keyword === '$dynamicAnchor') addAnchor(at, `#${value}`, schema);
        } else if (keyword === '$recursiveAnchor' && value === true && schema === at.root) addAnchor(at, '#', schema);
    }
}

const ambiguous = (uri: string) => new Error(`reference "${uri}" resolves to more than one schema`);

function addAnchor(at: Resource, name: string, schema: AnySchema): void {
    at.anchors ??= new Map();
    if (at.anchors.has(name) && !equal(at.anchors.get(name), schema)) throw ambiguous(`${at.uri}#${name}`);
    at.anchors.set(name, schema);
}

// The resource that a subschema of `at` belongs to.
export const resourceOf = (at: Resource, schema: Loose): Resource =>
    (typeof schema?.$id === 'string' && at.document.index().get(schema)) || at;

export function locate(host: Host, from: Resource | null, ref: string): [AnySchema, Resource] | undefined {
    const [uri = '', fragment = ''] = resolveUri(from?.uri ?? '', ref).split('#');
    let at = uri === from?.uri ? from : from?.document.index().get(uri);
    if (!at) {
        const document = host.lookup(uri);
        if (!document) return undefined;
        at = document.index().get(uri) ?? document.index().get(document.schema)!;
    }
    let schema = fragment ? at.anchors?.get(fragment) : at.root;
    if (fragment.startsWith('/')) {
        schema = at.root;
        for (const token of fragment.slice(1).split('/')) {
            const key = unescapeKey(token.includes('%') ? decodeURIComponent(token) : token);
            schema = isContainer(schema) && Object.hasOwn(schema, key) ? schema[key] : undefined;
            at = resourceOf(at, schema);
        }
    }
    return schema === undefined || schema === null ? undefined : [schema, at];
}
