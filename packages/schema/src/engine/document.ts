// Finding the target of a reference. All of this happens in compile().
import { meter } from './meter';
import type { AnySchema, Host, Loose } from './types';
import { normalizeId, resolveUri, respell, withoutFragment } from './uri';
import { equal, isContainer, unescapeKey } from './values';

export class MissingRefError extends Error {
    readonly missingRef: string;
    readonly missingSchema: string;

    constructor(baseId: string, ref: string, message = `can't resolve reference ${ref} from id ${baseId || '#'}`, target?: string) {
        super(message);
        this.missingRef = target ?? resolveUri(baseId, ref);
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
    // Set while the index leaves out what is under unknown keywords.
    declare partial?: boolean;

    constructor(schema: AnySchema, key = '') {
        const id = (schema as Loose).$id;
        this.schema = schema;
        const name = key && normalizeId(key.includes('#') ? key : respell(key));
        this.uri = (typeof id === 'string' && withoutFragment(resolveUri(key.includes(':') ? name : '', id))) || name;
        this.resources = null;
    }

    get indexed(): boolean {
        return this.resources !== null;
    }

    // The URIs of the root and of the resources embedded in it.
    ids(): string[] {
        return [...this.index(true).keys()].filter(key => typeof key === 'string');
    }

    // Like Ajv's, a thorough index also has the names under unknown keywords, such as OpenAPI's components.
    index(thorough = false): Map<unknown, Resource> {
        if (this.resources === null) {
            const root: Resource = { uri: this.uri, root: this.schema, document: this, anchors: null };
            const resources = new Map<unknown, Resource>().set(this.uri, root).set(this.schema, root);
            collect(this.schema, root, resources, false);
            this.resources = resources;
        }
        if (thorough && this.partial) {
            this.partial = false;
            collect(this.schema, this.resources.get(this.schema)!, this.resources, true);
        }
        return this.resources;
    }
}

// A thorough pass comes second, and leaves alone the names that are taken.
function collect(schema: Loose, at: Resource, resources: Map<unknown, Resource>, thorough: boolean): void {
    if (!isContainer(schema)) return;
    if (typeof schema.$id === 'string' && normalizeId(schema.$id) !== '') {
        const [uri = '', anchor] = resolveUri(at.uri, schema.$id).split('#');
        if (schema !== at.root && (uri !== withoutFragment(at.uri) || !anchor)) {
            const taken = resources.get(uri);
            if (taken && !thorough && !equal(taken.root, schema)) throw ambiguous(uri);
            at = (thorough && resources.get(schema)) || { uri, root: schema, document: at.document, anchors: null };
            resources.set(uri, (thorough && taken) || at).set(schema, at);
        }
        if (anchor) addAnchor(at, anchor, schema, thorough);
    }
    for (const keyword in schema) {
        const value = schema[keyword];
        if (isContainer(value)) {
            if (MAPS.has(keyword) || (Array.isArray(value) && SCHEMAS.has(keyword)))
                for (const member of Object.values(value)) collect(member, at, resources, thorough);
            else if (keyword === 'const' || keyword === 'default' || Array.isArray(value)) continue;
            else if (thorough || SCHEMAS.has(keyword)) collect(value, at, resources, thorough);
            else at.document.partial = true;
        } else if ((keyword === '$anchor' || keyword === '$dynamicAnchor') && typeof value === 'string') {
            if (!thorough && !/^[a-z_][\w.-]*$/i.test(value)) throw new Error(`invalid anchor "${value}"`);
            addAnchor(at, value, schema, thorough);
            if (keyword === '$dynamicAnchor') addAnchor(at, `#${value}`, schema, thorough);
        } else if (keyword === '$recursiveAnchor' && value === true && schema === at.root) addAnchor(at, '#', schema, thorough);
    }
}

const MAX_ANCHOR = 1024;

const ambiguous = (uri: string) => new Error(`reference "${uri}" resolves to more than one schema`);

function addAnchor(at: Resource, name: string, schema: AnySchema, ifFree: boolean): void {
    // V8 hashes a very long name by its length alone, and every dynamic scope copies a table of these.
    if (meter.running && name.length > MAX_ANCHOR) throw new Error(`an anchor is longer than ${MAX_ANCHOR} characters`);
    at.anchors ??= new Map();
    if (ifFree && at.anchors.has(name)) return;
    if (at.anchors.has(name) && !equal(at.anchors.get(name), schema)) throw ambiguous(`${at.uri}#${name}`);
    at.anchors.set(name, schema);
}

// The resource that a subschema of `at` belongs to.
export const resourceOf = (at: Resource, schema: Loose): Resource =>
    (typeof schema?.$id === 'string' &&
        /^[^#]/.test(schema.$id) &&
        (at.document.index().get(schema) ?? at.document.index(true).get(schema))) ||
    at;

export function locate(
    host: Host,
    from: Resource | null,
    ref: string,
    target = resolveUri(from?.uri ?? '', ref)
): [AnySchema, Resource] | undefined {
    const uri = withoutFragment(target);
    const fragment = target.slice(uri.length + 1);
    const local = from && uri === withoutFragment(from.uri) ? from : from?.document.index().get(uri);
    const found = local && descend(local, fragment);
    if (found) return found;
    // A schema can be added under a name that has a fragment.
    const named = fragment && host.lookup(target);
    if (named) return [named.schema, named.index().get(named.schema)!];
    const written = withoutFragment(ref);
    const added = !local && (host.lookup(uri) ?? (respell(written) === uri && host.lookup(written)));
    const at = added ? (added.index().get(uri) ?? added.index().get(added.schema)) : from?.document.index(true).get(uri);
    return at && descend(at, fragment);
}

function descend(at: Resource, fragment: string): [AnySchema, Resource] | undefined {
    if (fragment && !fragment.startsWith('/') && !at.anchors?.has(fragment)) at.document.index(true);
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
