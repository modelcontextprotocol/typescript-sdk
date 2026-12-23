// Lowers a schema in any supported dialect to the IR.
import { checkReferences, findTag, mergeAnyOf } from './analysis';
import type { Node } from './ir';
import {
    ADDITIONAL_PROPERTIES,
    ANY,
    ARRAY,
    arrayRules,
    bare,
    BOOLEAN,
    CONST,
    CONTAINS,
    createNode,
    EMPTY,
    FRACTION,
    INTEGER,
    isBare,
    ITEMS,
    logicRules,
    NULL,
    NUMBER,
    numberRules,
    OBJECT,
    objectRules,
    OTHER,
    PENDING,
    SHARED,
    STRING,
    stringRules,
    UNBOUNDED,
    UNEVALUATED_ITEMS,
    UNEVALUATED_PROPERTIES
} from './ir';
import type { Location, Resource } from './resources';
import { fragmentOf, quote, Resources } from './resources';
import type { JsonObject } from './runtime';
import { includes, isObject, isStackOverflow, isUnique, own, read, segment, typeOf } from './runtime';
import type { Format, Options } from './types';
import { SchemaError } from './types';
import type { Unevaluated } from './unevaluated';
import { lowerUnevaluated } from './unevaluated';

export interface Program {
    root: Node;
    /** Whether checking some value could exhaust the stack. */
    unbounded: boolean;
}

export function lower(schema: unknown, options: Options): Program {
    const resources = new Resources(schema, options);
    try {
        let lowering = new Lowering(resources, options, false);
        let root = lowering.root();
        if (lowering.sawDynamicRef) {
            lowering = new Lowering(resources, options, true);
            root = lowering.root();
        }
        return lowering.finish(root);
    } catch (error) {
        if (isStackOverflow(error)) throw new SchemaError('schema is nested too deeply');
        if (error instanceof SchemaError && error.schemaPath) error.message += ` at #${error.schemaPath.slice(0, 500)}`;
        throw error;
    }
}

/** The dynamic anchors in force. Lowering a schema once per scope makes `$dynamicRef` static. */
interface Scope {
    anchors: Map<string, Location> | null;
    inner: Map<Resource, Scope> | null;
    targets: Map<Resource, Map<unknown, Node>> | null;
}

/** References let a small hostile schema expand enormously, so the work is capped. */
const BUDGET = 250_000;
/** Fewer nodes than this cannot nest deeply enough to exhaust the stack without a cycle. */
const SHALLOW = 500;
// V8 compiles a pattern on first use, where a huge one can exhaust memory or abort the process.
const MAX_PATTERN_LENGTH = 4096;
const MAX_PATTERN_DEPTH = 32;
const UNICODE_PROPERTY_COST = 1000;

class Lowering {
    sawDynamicRef = false;
    private readonly resources: Resources;
    private readonly formats: Options['formats'];
    private readonly dynamic: boolean;
    private spent = 0;
    private unbounded = false;
    private rootNode: Node | null = null;
    private rootScope: Scope | null = null;
    private targets: Node[] | null = null;
    private unions: Node[] | null = null;
    private applicators: Node[] | null = null;
    private unevaluated: Map<Node, Unevaluated> | null = null;
    private regexes: Map<string, RegExp> | null = null;

    constructor(resources: Resources, options: Options, dynamic: boolean) {
        this.resources = resources;
        this.formats = options.formats;
        this.dynamic = dynamic;
    }

    root(): Node {
        const { root } = this.resources;
        const scope = this.extend({ anchors: null, inner: null, targets: null }, root);
        if (!isObject(root.schema)) return this.schema(root.schema, root, scope);
        this.rootScope = scope;
        return this.fillTarget((this.rootNode = createNode(ANY)), root.schema, root, scope);
    }

    finish(root: Node): Program {
        if (this.targets !== null) checkReferences([root, ...this.targets, ...(this.applicators ?? EMPTY)]);
        if (this.unions) for (const union of this.unions) findTag(union);
        if (this.unevaluated !== null) lowerUnevaluated(this.unevaluated, cost => this.spend(cost));
        return { root, unbounded: this.unbounded || this.spent > SHALLOW };
    }

    private spend(cost: number): void {
        if ((this.spent += cost) > BUDGET) throw new SchemaError('schema is too complex');
    }

    private schema(schema: unknown, resource: Resource, scope: Scope): Node {
        this.spend(1);
        if (typeof schema === 'boolean') return bare(schema ? ANY : 0);
        if (!isObject(schema)) throw new SchemaError('schema must be an object or a boolean');
        const inner = this.resources.enter(schema, resource);
        if (inner !== resource) scope = this.extend(scope, inner);
        return this.fill(createNode(ANY), schema, inner, scope);
    }

    private member(key: string, schema: unknown, resource: Resource, scope: Scope): Node {
        try {
            return this.schema(schema, resource, scope);
        } catch (error) {
            throw within(key, error);
        }
    }

    private list(value: unknown, resource: Resource, scope: Scope): Node[] {
        return array(value).map((item, i) => this.member(String(i), item, resource, scope));
    }

    private entries<K>(value: unknown, lowerEntry: (name: string, value: unknown) => [K, Node]): [K, Node][] {
        const map = object(value);
        return keys(map).map(name => lowerEntry(name, map[name]));
    }

    /** Fills in `node`, and returns it or a simpler equivalent. */
    private fill(node: Node, schema: JsonObject, resource: Resource, scope: Scope): Node {
        const { draft, ignored } = resource.vocabulary;
        const refOnly = draft <= 7 && schema.$ref !== undefined;
        let size = 0;
        for (const key in schema) {
            size++;
            const value = read(schema, key);
            if (key === 'description' || value === undefined) continue;
            if ((refOnly && key !== '$ref') || ignored?.has(key)) continue;
            try {
                if (key === 'type') node.types = Array.isArray(value) ? this.types(value) : type(value);
                else this.keyword(node, key, value, schema, resource, scope);
            } catch (error) {
                throw within(key, error);
            }
        }
        this.spend(size >> 2);
        const simplified = this.simplify(node);
        if (simplified === node && (node.logic !== null || node.object?.dependents.length)) (this.applicators ??= []).push(node);
        return simplified;
    }

    private types(names: unknown[]): number {
        this.spend(names.length >> 3);
        let bits = 0;
        for (const name of names) bits |= type(name);
        return bits;
    }

    private keyword(node: Node, key: string, value: unknown, schema: JsonObject, resource: Resource, scope: Scope): unknown {
        const { draft } = resource.vocabulary;
        switch (key) {
            case 'properties': {
                return this.properties(node, object(value), resource, scope);
            }
            case 'required': {
                return (objectRules(node).required = this.names(value));
            }
            case 'additionalProperties': {
                node.flags |= ADDITIONAL_PROPERTIES;
                return (objectRules(node).additional = constraint(this.schema(value, resource, scope)));
            }
            case 'enum': {
                return this.restrict(node, array(value));
            }
            case 'const': {
                node.flags |= CONST;
                return this.restrict(node, [value]);
            }
            case 'title':
            case 'default':
            case '$schema': {
                return;
            }
            case 'items': {
                if (draft < 2020 && Array.isArray(value)) {
                    return (arrayRules(node).prefixItems = this.list(value, resource, scope));
                }
                node.flags |= ITEMS;
                return (arrayRules(node).items = constraint(this.schema(value, resource, scope)));
            }
            case 'additionalItems': {
                if (draft === 2020 || !Array.isArray(schema.items)) return;
                node.flags |= ITEMS;
                return (arrayRules(node).items = constraint(this.schema(value, resource, scope)));
            }
            case 'prefixItems': {
                return draft === 2020 && (arrayRules(node).prefixItems = this.list(value, resource, scope));
            }
            case '$ref': {
                return conjoin(node, [this.target(this.resources.resolve(string(value), resource), scope)]);
            }
            case 'minimum':
            case 'maximum':
            case 'exclusiveMinimum':
            case 'exclusiveMaximum': {
                if (typeof value !== 'number' || Number.isNaN(value)) throw expected('a number');
                return (numberRules(node)[key] = value);
            }
            case 'multipleOf': {
                if (typeof value !== 'number' || !(value > 0 && value < Infinity)) throw expected('a positive number');
                return (numberRules(node).multipleOf = value);
            }
            case 'minLength':
            case 'maxLength': {
                return (stringRules(node)[key] = count(value));
            }
            case 'pattern': {
                return (stringRules(node).pattern = this.regex(string(value)));
            }
            case 'format': {
                return this.format(node, string(value), resource);
            }
            case 'allOf': {
                return conjoin(node, this.list(value, resource, scope));
            }
            case 'anyOf':
            case 'oneOf': {
                (this.unions ??= []).push(node);
                return (logicRules(node)[key] = {
                    branches: this.list(value, resource, scope),
                    tag: null,
                    cases: null
                });
            }
            case 'not': {
                return (logicRules(node).not = this.schema(value, resource, scope));
            }
            case 'if': {
                return draft >= 7 && (logicRules(node).condition = this.schema(value, resource, scope));
            }
            case 'then':
            case 'else': {
                if (draft < 7 || schema.if === undefined) return;
                return (logicRules(node)[key === 'then' ? 'consequent' : 'alternate'] = this.schema(value, resource, scope));
            }
            case 'minItems':
            case 'maxItems': {
                return (arrayRules(node)[key] = count(value));
            }
            case 'uniqueItems': {
                if (typeof value !== 'boolean') throw expected('a boolean');
                return (arrayRules(node).uniqueItems = value);
            }
            case 'contains': {
                if (draft === 2020) node.flags |= CONTAINS;
                return (arrayRules(node).contains = this.schema(value, resource, scope));
            }
            case 'minContains':
            case 'maxContains': {
                return draft >= 2019 && (arrayRules(node)[key] = count(value));
            }
            case 'minProperties':
            case 'maxProperties': {
                return (objectRules(node)[key] = count(value));
            }
            case 'propertyNames': {
                return (objectRules(node).propertyNames = constraint(this.schema(value, resource, scope), STRING));
            }
            case 'patternProperties': {
                return this.patterns(node, value, resource, scope);
            }
            case 'dependencies':
            case 'dependentRequired':
            case 'dependentSchemas': {
                return (draft >= 2019 || key === 'dependencies') && this.dependents(node, key, value, resource, scope);
            }
            case 'unevaluatedProperties':
            case 'unevaluatedItems': {
                return draft >= 2019 && this.leftover(node, key, this.schema(value, resource, scope));
            }
            case '$dynamicRef': {
                return draft === 2020 && this.dynamicRef(node, string(value), resource, scope);
            }
            case '$recursiveRef': {
                return draft === 2019 && this.dynamicRef(node, string(value), resource, scope);
            }
        }
        return;
    }

    private properties(node: Node, map: JsonObject, resource: Resource, scope: Scope): void {
        const names = keys(map);
        if (names.length === 0) return;
        const rules = objectRules(node);
        rules.names = names;
        rules.nodes = names.map(name => this.member(name, map[name], resource, scope));
    }

    private patterns(node: Node, value: unknown, resource: Resource, scope: Scope): void {
        objectRules(node).patterns = this.entries(value, (source, schema) => [
            this.regex(source),
            this.member(source, schema, resource, scope)
        ]);
    }

    private dependents(node: Node, key: string, value: unknown, resource: Resource, scope: Scope): void {
        const dependents = this.entries(value, (name, entry) => {
            const isList = key === 'dependencies' ? Array.isArray(entry) : key === 'dependentRequired';
            return [name, this.member(name, isList ? { required: entry } : entry, resource, scope)];
        });
        const rules = objectRules(node);
        rules.dependents = [...rules.dependents, ...dependents];
    }

    private names(value: unknown): readonly string[] {
        const names = array(value);
        if (names.length === 0) return EMPTY;
        this.spend(names.length >> 3);
        for (const name of names) string(name);
        return (isUnique(names) ? [...names] : [...new Set(names)]) as string[];
    }

    private restrict(node: Node, values: unknown[]): void {
        this.spend(values.length >> 3);
        const earlier = node.values;
        const allowed = earlier === null ? values : values.filter(value => includes(earlier, value));
        node.values = allowed.map(value => this.copy(value));
    }

    /** A validator must not change when its schema is later mutated. */
    private copy(value: unknown): unknown {
        if (typeof value !== 'object' || value === null) return value;
        const entries = Array.isArray(value) ? value : Object.entries(value);
        this.spend(1 + (entries.length >> 3));
        if (Array.isArray(value)) return value.map(item => this.copy(item));
        return Object.fromEntries(entries.map(([key, item]) => [key, this.copy(item)]));
    }

    private format(node: Node, name: string, resource: Resource): void {
        const format = this.formats && (own(this.formats, name) as Format | undefined);
        if (format !== undefined) {
            const rules = stringRules(node);
            this.unbounded = true;
            rules.format = format;
            rules.formatName = name;
        } else if (resource.vocabulary.requiresFormats) {
            throw new SchemaError(`the metaschema requires a check for format ${quote(name)}`);
        }
    }

    private regex(source: string): RegExp {
        let regex = (this.regexes ??= new Map()).get(source);
        if (regex === undefined) {
            this.spend(patternCost(source));
            // Backtracking through a huge string can exhaust the stack.
            this.unbounded = true;
            try {
                this.regexes.set(source, (regex = new RegExp(source, 'u')));
            } catch (error) {
                throw new SchemaError(`invalid regular expression ${quote(source)}`, { cause: error });
            }
        }
        return regex;
    }

    private leftover(node: Node, key: string, schema: Node): void {
        let entry = (this.unevaluated ??= new Map()).get(node);
        if (entry === undefined) this.unevaluated.set(node, (entry = { properties: null, items: null }));
        if (key === 'unevaluatedItems') entry.items = schema;
        else entry.properties = schema;
        node.flags |= key === 'unevaluatedItems' ? UNEVALUATED_ITEMS : UNEVALUATED_PROPERTIES;
    }

    private dynamicRef(node: Node, ref: string, resource: Resource, scope: Scope): void {
        let location = this.resources.resolve(ref, resource);
        const name = fragmentOf(ref);
        this.resources.anchors(location[1]);
        if (location[1].dynamicAnchors!.includes(name)) {
            this.sawDynamicRef = true;
            location = scope.anchors?.get(name) ?? location;
        }
        conjoin(node, [this.target(location, scope)]);
    }

    /** The scope inside a resource. The outermost resource to declare an anchor keeps it. */
    private extend(scope: Scope, resource: Resource): Scope {
        if (!this.dynamic) return scope;
        let inner = (scope.inner ??= new Map()).get(resource);
        if (inner === undefined) {
            const schemas = this.resources.anchors(resource);
            const added = resource.dynamicAnchors!.filter(name => !scope.anchors?.has(name));
            this.spend(resource.dynamicAnchors!.length);
            inner = scope;
            if (added.length > 0) {
                const anchors = new Map(scope.anchors);
                for (const name of added) anchors.set(name, [schemas.get(name), resource]);
                this.spend(anchors.size);
                inner = { anchors, inner: null, targets: null };
            }
            scope.inner.set(resource, inner);
        }
        return inner;
    }

    private target([schema, resource]: Location, outer: Scope): Node {
        if (!isObject(schema)) return this.schema(schema, resource, outer);
        const scope = this.extend(outer, resource);
        const all = (this.targets ??= []);
        let known = (scope.targets ??= new Map<Resource, Map<unknown, Node>>()).get(resource);
        if (known === undefined) scope.targets.set(resource, (known = new Map()));
        const { root } = this.resources;
        let node = schema === root.schema && resource === root && scope === this.rootScope ? this.rootNode! : known.get(schema);
        if (node === undefined) {
            this.spend(1);
            known.set(schema, (node = createNode(ANY)));
            known.set(schema, (node = this.fillTarget(node, schema, resource, scope)));
            if (node === bare(node.types)) return node;
            node.flags |= SHARED;
            all.push(node);
        } else if (node.flags & PENDING) {
            node.flags |= SHARED;
            this.unbounded = true;
        }
        return node;
    }

    private fillTarget(node: Node, schema: JsonObject, resource: Resource, scope: Scope): Node {
        node.flags = PENDING;
        const simplified = this.fill(node, schema, resource, scope);
        node.flags &= ~PENDING;
        return node.flags & SHARED ? node : simplified;
    }

    private simplify(node: Node): Node {
        if (node.values !== null) narrow(node, node.values);
        const { types, logic } = node;
        // A keyword for an excluded type evaluates nothing, even once merged with other branches.
        if (!(types & ARRAY)) node.flags &= ~(ITEMS | CONTAINS);
        if (!(types & OBJECT)) node.flags &= ~ADDITIONAL_PROPERTIES;
        const { flags } = node;
        if (!(types & NUMBER)) node.number = null;
        if (!(types & STRING)) node.string = null;
        if (!(types & ARRAY)) node.array = null;
        if (!(types & OBJECT)) node.object = null;
        // Comparing arrays or objects recurses as deeply as they go.
        const compared = node.values ? types : node.array?.uniqueItems ? itemTypes(node) : 0;
        if (compared & (ARRAY | OBJECT)) this.unbounded = true;
        if (logic === null) return (flags & ~PENDING) === 0 && isBare(node) ? bare(types) : node;

        // A lone `if` asserts nothing, but `unevaluated*` still sees what it matched.
        if (logic.condition !== null && logic.alternate === null) logic.consequent ??= bare(ANY);
        if (types !== ANY || flags & ~PENDING || node.values || node.number || node.string) return node;
        if (node.array || node.object || logic.not || logic.condition) return node;
        const { allOf, anyOf, oneOf } = logic;
        if (anyOf === null && oneOf === null) return allOf.length === 1 ? allOf[0]! : node;
        if (allOf.length > 0 || (anyOf !== null && oneOf !== null)) return node;
        return mergeAnyOf((anyOf ?? oneOf)!.branches) ?? node;
    }
}

/** Makes `types` and `values` agree. */
function narrow(node: Node, values: unknown[]): void {
    const allowed = node.types & ~OTHER;
    let found = 0;
    let kept = 0;
    for (const value of values) {
        const type = typeOf(value) & allowed;
        if (type === 0) continue;
        found |= type === FRACTION ? NUMBER : type;
        values[kept++] = value;
    }
    if (kept < values.length) values.length = kept;
    node.types = found;
    if (kept === 0) node.values = null;
}

function itemTypes(node: Node): number {
    const { items, prefixItems } = node.array!;
    return items === null || prefixItems.length > 0 ? ANY : items.types;
}

function conjoin(node: Node, nodes: Node[]): void {
    const logic = logicRules(node);
    logic.allOf = logic.allOf.length === 0 ? nodes : [...logic.allOf, ...nodes];
}

/** Null when the node accepts every value of the given types. */
function constraint(node: Node, types: number = ANY): Node | null {
    return node === bare(ANY) || node === bare(types) ? null : node;
}

function patternCost(source: string): number {
    if (source.length > MAX_PATTERN_LENGTH) throw new SchemaError('regular expression is too long');
    let cost = source.length >> 1;
    let depth = 0;
    let inClass = false;
    for (let i = 0; i < source.length; i++) {
        const char = source[i];
        if (char === '\\') {
            if (source[++i] === 'p' || source[i] === 'P') cost += UNICODE_PROPERTY_COST;
        } else if (char === '[' || inClass) inClass = char !== ']';
        else if (char === ')') depth--;
        else if (char === '(' && ++depth > MAX_PATTERN_DEPTH) throw new SchemaError('regular expression is nested too deeply');
    }
    return cost;
}

function type(name: unknown): number {
    switch (name) {
        case 'string': {
            return STRING;
        }
        case 'object': {
            return OBJECT;
        }
        case 'number': {
            return NUMBER;
        }
        case 'integer': {
            return INTEGER;
        }
        case 'boolean': {
            return BOOLEAN;
        }
        case 'array': {
            return ARRAY;
        }
        case 'null': {
            return NULL;
        }
    }
    throw new SchemaError(`unknown type ${quote(string(name))}`);
}

function keys(map: JsonObject): string[] {
    for (const key in map) {
        if (read(map, key) === undefined) return Object.keys(map).filter(name => map[name] !== undefined);
    }
    return Object.keys(map);
}

function count(value: unknown): number {
    if (!Number.isInteger(value) || (value as number) < 0) throw expected('a non-negative integer');
    // eslint-disable-next-line unicorn/prefer-math-trunc -- keeps it a small integer in V8
    return Math.min(value as number, UNBOUNDED) | 0;
}

function string(value: unknown): string {
    if (typeof value !== 'string') throw expected('a string');
    return value;
}

function array(value: unknown): unknown[] {
    if (!Array.isArray(value)) throw expected('an array');
    return value;
}

function object(value: unknown): JsonObject {
    if (!isObject(value)) throw expected('an object');
    return value;
}

function expected(what: string): SchemaError {
    return new SchemaError(`expected ${what}`);
}

function within(key: string, error: unknown): unknown {
    if (error instanceof SchemaError) error.schemaPath = segment(key) + error.schemaPath;
    return error;
}
