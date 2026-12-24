// One walk over the subschemas that the root reaches, which turns them into rules and throws what Ajv would throw.
import type { Resource, SchemaDocument } from './document';
import { locate, resourceOf, unresolved } from './document';
import { ANY, ARRAY, BOOLEAN, kindOf, kindsOf, NAN, NULL, NUMBER, OBJECT, OTHER, STRING, TYPES } from './kinds';
import { charge, keep, limitName, meter, startsWithDigit } from './meter';
import { Names } from './names';
import type { Extra, Limits, Logic, Pattern } from './rule';
import { ALWAYS, CONST, ENUM, LARGE, LIMITS, LOGIC, OVERFLOW, Rule, Slot, UNEVALUATED, WEIGHED, WIDE } from './rule';
import type { AnySchema, Draft, Loose, SchemaObject } from './types';
import { copy, countValues, isContainer, isMultiple, scaleOf } from './values';

// These flags are only used while building. A RARE keyword is one that the shared loops leave to the walker.
export const RARE = 0x1_00_00;
export const INDEXED = 0x2_00_00;
export const EXTENDED = 0x4_00_00;
const REF = 0x8_00_00;
const OWN_RULE = 0x10_00_00;

const SCHEMA = OBJECT | BOOLEAN;

// What a keyword adds to a rule's flags, and the kinds that its value may have.
export interface Syntax {
    flags: number;
    accepts: number;
}
const tables = new Map<Draft, Map<string, Syntax>>();

function tableFor(draft: Draft): Map<string, Syntax> {
    const table = new Map<string, Syntax>();
    const add = (names: string, flags: number, accepts: number) => {
        for (const name of names.split(' ')) table.set(name, { flags, accepts });
    };
    add('const', CONST, ANY);
    add('enum', ENUM, ARRAY);
    add('minimum maximum exclusiveMinimum exclusiveMaximum multipleOf', NUMBER | LIMITS, NUMBER);
    add('minLength maxLength', STRING | LIMITS, NUMBER);
    add('pattern', STRING | LIMITS, STRING);
    add('format', STRING | NUMBER | LIMITS, STRING);
    add('minItems maxItems', ARRAY | LIMITS, NUMBER);
    add('uniqueItems', ARRAY | LIMITS | RARE, BOOLEAN);
    add('items', ARRAY, SCHEMA);
    add('contains', ARRAY | RARE, SCHEMA);
    add('minProperties maxProperties', OBJECT | LIMITS, NUMBER);
    add('required', OBJECT, ARRAY);
    add('properties', OBJECT, OBJECT);
    add('additionalProperties', OBJECT, SCHEMA);
    add('propertyNames', OBJECT | LIMITS, SCHEMA);
    add('patternProperties dependencies', OBJECT | RARE, OBJECT);
    add('not if then else', LOGIC, SCHEMA);
    add('anyOf oneOf allOf', LOGIC, ARRAY);
    add('$ref', REF, STRING);
    add('$id $anchor $defs definitions', INDEXED, ANY);
    add('nullable', OWN_RULE, ANY);
    add('id', 0, 0);
    if (draft > 7) {
        add('minContains maxContains', ARRAY | LIMITS, NUMBER);
        add('unevaluatedItems', ARRAY | RARE | UNEVALUATED, SCHEMA);
        add('dependentRequired dependentSchemas', OBJECT | RARE, OBJECT);
        add('unevaluatedProperties', OBJECT | RARE | UNEVALUATED, SCHEMA);
        add('$dynamicRef $recursiveRef', LOGIC, STRING);
        add('$dynamicAnchor', INDEXED | OWN_RULE, STRING);
        add('$recursiveAnchor', INDEXED | OWN_RULE, BOOLEAN);
    }
    if (draft === 2020) add('prefixItems', ARRAY | RARE, ARRAY);
    else {
        add('items', ARRAY, SCHEMA | ARRAY);
        add('additionalItems', ARRAY, SCHEMA);
    }
    tables.set(draft, table);
    return table;
}

function wrongValue(keyword: string, accepts: number): Error {
    if (keyword === 'id') return new Error('NOT SUPPORTED: keyword "id", use "$id" for schema ID');
    const names = ['object', 'array', 'boolean', 'string', 'number'].filter(name => (TYPES.get(name)! & accepts) !== 0);
    return new Error(
        `${keyword} value must be ${JSON.stringify(/^(?:additional|unevaluated)/.test(keyword) ? names.toReversed() : names)}`
    );
}

// A resource together with the dynamic anchors in force. Building a rule once for each makes $dynamicRef as static as $ref.
export interface Scope {
    resource: Resource;
    bindings: Map<string, Resource>;
    // The scopes that have the same bindings, and those reached from them.
    peers: WeakMap<Resource, Scope>;
    // What has been built for the targets of references.
    targets: Map<AnySchema, Loose>;
}

// Null stands for the root's scope, which most schemas never need.
export type At = Scope | null;

// References and dynamic anchors can make a small schema expand enormously, so what they build is limited by the source's size.
const FREE_VALUES = 2000;
const MAX_EXPANSION = 4;
// What the parts of a compiled schema cost on the meter.
const RULE_UNITS = 12;
export const SLOT_UNITS = 7;

const NONE: readonly Rule[] = [];
const leaves = [new Map<unknown, Rule>(), new Map<unknown, Rule>()] as const;

// One compile. The SDK's provider and Ajv's classes each have a subclass, so that neither carries the other's features.
export abstract class Builder {
    declare readonly document: SchemaDocument;
    declare readonly draft: Draft;
    declare readonly table: Map<string, Syntax>;
    // The kinds that a type or keyword can apply to.
    declare readonly kinds: number;
    declare protected peers: Scope['peers'] | null;
    declare private rootScope: Scope | null;
    declare private rootRule: Rule | null;
    declare private documents: Set<SchemaDocument> | null;
    // The number of JSON values in the targets built so far, and how many there may be.
    declare private expansion: number;
    declare private room: number;

    constructor(document: SchemaDocument, draft: Draft, kinds: number) {
        this.document = document;
        this.draft = draft;
        this.table = tables.get(draft) ?? tableFor(draft);
        this.kinds = kinds;
        this.peers = this.rootScope = this.rootRule = this.documents = null;
        this.expansion = 0;
        this.room = FREE_VALUES;
    }

    // The document whose root has this URI or key, or which embeds a resource with it.
    abstract lookup(uri: string): SchemaDocument | undefined;
    abstract regExp(pattern: string): Pattern;
    // Describes a keyword that the dialect does not have.
    protected abstract custom(name: string): Syntax | undefined;
    // Completes the values of a rule's limits, which includes finding its format.
    protected abstract limit(extra: Extra, rule: Rule): void;
    // The rule for what a reference leads to.
    protected abstract target(schema: Loose, scope: Scope, ref: string, dynamic: boolean): Rule;
    // Finishes a rule that has the EXTENDED flag.
    protected extend?(rule: Rule, source: SchemaObject, at: At): void;

    // A target passes the rule to fill, so that it can contain itself. `schema` is the part of `source` that is in force.
    rule(source: Loose, parent: Rule | null, keyword: string, key: string, at: At, rule?: Rule, schema = source, flags = 0): Rule {
        keep(schema === false ? RULE_UNITS : 1);
        if (typeof schema !== 'object') return schema === false ? new Rule(parent, keyword, key, undefined, 0) : ALWAYS;
        if (schema === null) throw new TypeError('Cannot convert undefined or null to object');
        const { table, kinds } = this;
        // The kinds that need the walker.
        let rare = 0;
        let type;
        let extra: Loose = null;
        for (const name in schema) {
            if (name === 'description') continue;
            const value = schema[name];
            if (name === 'type') {
                type = value;
                continue;
            }
            const known = table.get(name) ?? this.custom(name);
            if (known === undefined || value === undefined) continue;
            if ((kindOf(value) & known.accepts) === 0) throw wrongValue(name, known.accepts);
            flags |= known.flags;
            if (known.flags & RARE) rare |= known.flags;
            if (known.flags & LIMITS) (extra ??= {})[name] = value;
        }
        if (flags & INDEXED) {
            if (parent !== null && schema.$id !== undefined) at = this.enter((at ??= this.top()), resourceOf(at.resource, source));
            else this.document.index();
            flags &= ~INDEXED;
        }

        const onlyRefers = flags === REF && type === undefined;
        if (rule === undefined) {
            if (flags === 0) {
                if (type === undefined) return ALWAYS;
                const short = typeof type === 'string' || (Array.isArray(type) && type.length < 4);
                if (short && (keyword === 'properties/' || keyword === 'items')) return leaf(type, kinds);
            }
            if (onlyRefers) return this.follow(schema.$ref, false, at);
            rule = new Rule(parent, keyword, key, undefined, ANY);
            if (parent === null) this.rootRule = rule;
        }

        if (flags & REF) flags |= LOGIC;
        keep(RULE_UNITS * (1 + Math.sign(flags & LIMITS) + Math.sign(flags & LOGIC) + Math.sign(flags & RARE)));
        rule.types = typesOf(type, kinds, flags & OWN_RULE ? schema.nullable : undefined);
        rule.type = Array.isArray(type) ? copy(schema.nullable && !type.includes('null') ? [...type, 'null'] : type) : type;
        rule.pass = rule.plain = 0;
        rule.flags = flags & (kinds | CONST | ENUM | LIMITS | UNEVALUATED);
        rule.extra = extra;
        if (flags & (CONST | ENUM)) {
            rule.values = flags & ENUM ? copy(schema.enum) : [copy(schema.const)];
            rare |= ARRAY | OBJECT | NAN;
            if (flags & ENUM && flags & CONST) {
                (rule.extra ??= {}).const = copy(schema.const);
                rare |= ANY;
            }
        }
        const logic = flags & LOGIC ? logicOf(this, rule, schema, at) : null;
        if (flags & LIMITS) {
            if (extra.pattern !== undefined) extra.regExp = this.regExp(extra.pattern);
            this.limit(extra, rule);
            rule.limits = limitsOf(extra);
        }
        if (flags & ARRAY && !addItems(this, rule, schema, flags, at)) rare |= ARRAY;
        if (flags & OBJECT && !addProperties(this, rule, schema, flags, at)) rare |= OBJECT;
        rule.plain = rule.types & ~rare;
        rule.pass = flags & (CONST | ENUM) ? 0 : rule.plain & ~rule.flags;
        if (logic !== null) {
            if (rule.pass !== ANY)
                logic.body = Object.assign(new Rule(parent, keyword, key, type, ANY), rule, { extra: rule.extra && { ...rule.extra } });
            rule.logic = logic;
            rule.flags |= LOGIC;
            // Cleared first, because a rule can be among its own operands.
            rule.pass = rule.plain = 0;
            rule.pass = passOf(logic);
        }
        if (flags & EXTENDED) this.extend!(rule, source, at);
        return onlyRefers ? logic!.refs[0]! : rule;
    }

    follow(ref: string, dynamic: boolean, at: At): Rule {
        const [schema, scope] = this.resolve(ref, dynamic, at);
        return (schema === this.document.schema && scope === this.rootScope && this.rootRule) || this.target(schema, scope, ref, dynamic);
    }

    resolve(ref: string, dynamic: boolean, at: At): [Loose, Scope] {
        at ??= this.top();
        let [schema, resource] = this.locate(at.resource, ref);
        const anchor = dynamic ? ref.slice(ref.indexOf('#')) : '';
        if (anchor.startsWith('#') && resource.anchors?.has(anchor)) {
            resource = at.bindings.get(anchor) ?? resource;
            schema = resource.anchors!.get(anchor)!;
        }
        return [schema, this.enter(at, resource)];
    }

    protected locate(from: Resource, ref: string): [AnySchema, Resource] {
        const found = locate(this, from, ref);
        if (!found) throw new Error(unresolved(from.uri, ref));
        return found;
    }

    // The rule to fill for a target. Until then, nothing is taken for granted about it.
    protected reserve(schema: Loose, start: string): Rule {
        this.expand(countValues(schema, false));
        const rule = new Rule(null, start, '', undefined, schema === false ? 0 : ANY);
        if (typeof schema === 'object') rule.pass = rule.plain = 0;
        return rule;
    }

    protected enter(outer: At, resource: Resource): Scope {
        (this.documents ??= new Set([this.document])).add(resource.document);
        const peers = outer?.peers ?? (this.peers ??= new WeakMap());
        let scope = peers.get(resource);
        if (scope) return scope;
        const bindings = new Map(outer?.bindings);
        const { size } = bindings;
        charge(4 * (RULE_UNITS + size + (resource.anchors?.size ?? 0)));
        for (const name of resource.anchors?.keys() ?? []) if (name.startsWith('#') && !bindings.has(name)) bindings.set(name, resource);
        this.expand(4 + bindings.size);
        scope = { resource, bindings, peers: bindings.size === size ? peers : new WeakMap(), targets: new Map() };
        scope.peers.set(resource, scope);
        peers.set(resource, scope);
        return scope;
    }

    private top(): Scope {
        return (this.rootScope ??= this.enter(null, this.document.index().get(this.document.schema)!));
    }

    private expand(values: number): void {
        if ((this.expansion += values) <= this.room) return;
        this.room = FREE_VALUES;
        for (const document of this.documents!) this.room += MAX_EXPANSION * (document.values ??= countValues(document.schema));
        this.room *= meter.scale;
        if (this.expansion > this.room) throw new Error('schema is too complex');
    }
}

function typesOf(type: unknown, kinds: number, nullable?: unknown): number {
    const types = kindsOf(type);
    if (nullable !== undefined && types === ANY) throw new Error('"nullable" cannot be used without "type"');
    if (nullable !== undefined && typeof nullable !== 'boolean') throw wrongValue('nullable', BOOLEAN);
    if (!type && type !== undefined && type !== '') throw new Error('type value must be ["string","array"]');
    if (nullable === false && types & NULL) throw new Error('type: null contradicts nullable: false');
    return types === ANY ? ANY : (types & kinds) | (nullable ? NULL : 0);
}

function leaf(type: string | string[], kinds: number): Rule {
    const shared = leaves[kinds === ANY ? 0 : 1];
    let id: string | number = typeof type === 'string' ? type : 0;
    if (typeof id === 'number') for (let i = 0; i !== type.length; i++) id = id * (ANY + 1) + (TYPES.get(type[i]) ?? kindsOf(type));
    let rule = shared.get(id);
    if (rule === undefined) shared.set(id, (rule = new Rule(null, '', '', copy(type), typesOf(type, kinds))));
    return rule;
}

function child(builder: Builder, rule: Rule, schema: SchemaObject, at: At, keyword: string): Rule | null {
    return schema[keyword] === undefined || !builder.table.has(keyword) ? null : builder.rule(schema[keyword], rule, keyword, '', at);
}

function list(builder: Builder, rule: Rule, schema: SchemaObject, at: At, keyword: string): Rule[] | null {
    return schema[keyword] === undefined || !builder.table.has(keyword)
        ? null
        : schema[keyword].map((member: unknown, i: number) => builder.rule(member, rule, `${keyword}/`, String(i), at));
}

// The name of each member, with its rule or, in a dependency, its list of names.
function entries(builder: Builder, rule: Rule, schema: SchemaObject, at: At, keyword: string): [string, Loose][] | undefined {
    if (schema[keyword] === undefined || !builder.table.has(keyword)) return undefined;
    return Object.entries<Loose>(schema[keyword]).map(([name, member]) => {
        keep(SLOT_UNITS);
        if (keyword !== 'dependentRequired' && !(keyword === 'dependencies' && Array.isArray(member)))
            return [name, builder.rule(member, rule, `${keyword}/`, name, at)];
        const list = names(keyword, member);
        // Throws, as it does in Ajv, unless this is a list that a message can show.
        member.join(',');
        keep(SLOT_UNITS);
        return [name, list];
    });
}

function names(keyword: string, list: unknown): string[] {
    for (const name of meter.running && Array.isArray(list) ? list : []) {
        // An array, an object or a long number would be turned into a string at each use, which the meter cannot see.
        if (isContainer(name) || (typeof name === 'number' && !Number.isSafeInteger(name)))
            throw new Error(`${keyword} names must be strings`);
        if (typeof name === 'string') limitName(name);
    }
    return copy(list);
}

function logicOf(builder: Builder, rule: Rule, schema: SchemaObject, at: At): Logic {
    let refs = NONE;
    for (const keyword of ['$dynamicRef', '$recursiveRef', '$ref'])
        if (schema[keyword] !== undefined && builder.table.has(keyword))
            refs = [...refs, builder.follow(schema[keyword], keyword !== '$ref', at)];
    const not = child(builder, rule, schema, at, 'not');
    let anyOf = list(builder, rule, schema, at, 'anyOf');
    if (builder.draft === 7 && anyOf?.includes(ALWAYS)) anyOf = null;
    const oneOf = list(builder, rule, schema, at, 'oneOf');
    const allOf = list(builder, rule, schema, at, 'allOf') ?? NONE;
    const condition = child(builder, rule, schema, at, 'if');
    const whenTrue = condition && child(builder, rule, schema, at, 'then');
    const whenFalse = condition && child(builder, rule, schema, at, 'else');
    return { body: ALWAYS, refs, not, anyOf, oneOf, allOf, condition, whenTrue, whenFalse, visits: 0, choice: undefined, test: null };
}

// Returns false for a tuple in `items`, which needs the walker.
function addItems(builder: Builder, rule: Rule, schema: SchemaObject, flags: number, at: At): boolean {
    const legacyTuple = Array.isArray(schema.items);
    const extra = flags & RARE || legacyTuple ? (rule.extra ??= {}) : null;
    if (legacyTuple) extra!.additionalItems = child(builder, rule, schema, at, 'additionalItems');
    if (extra) extra.prefixItems = list(builder, rule, schema, at, legacyTuple ? 'items' : 'prefixItems');
    if (!legacyTuple) rule.items = child(builder, rule, schema, at, 'items');
    if (extra) {
        extra.contains = child(builder, rule, schema, at, 'contains');
        extra.unevaluatedItems = child(builder, rule, schema, at, 'unevaluatedItems');
        extra.containsEvaluates = builder.draft === 2020;
    }
    return !legacyTuple;
}

// Returns false if the slots cannot stand for `required`, which then needs the walker.
function addProperties(builder: Builder, rule: Rule, schema: SchemaObject, flags: number, at: At): boolean {
    const { properties, additionalProperties, required } = schema;
    const extra = flags & RARE ? (rule.extra ??= {}) : null;
    if (flags & LIMITS) rule.extra!.propertyNames = child(builder, rule, schema, at, 'propertyNames');
    if (additionalProperties !== undefined)
        rule.rest = additionalProperties !== false && child(builder, rule, schema, at, 'additionalProperties');
    if (extra) extra.dependencies = entries(builder, rule, schema, at, 'dependencies');
    let last: Slot | null = null;
    const keys = properties === undefined ? [] : Object.keys(properties);
    for (let i = 0; i !== keys.length; i++) {
        const key = keys[i]!;
        const member = properties[key];
        if (member === undefined) continue;
        keep(SLOT_UNITS);
        const inner = builder.rule(member, rule, 'properties/', key, at);
        last = new Slot(last, key, ++rule.size, inner, inner.pass & ~OTHER);
    }
    rule.first = last && last.next;
    if (rule.size + (required?.length ?? 0) > WIDE) (rule.extra ??= {}).index = new Names(rule.slots().map(slot => [slot.key, slot]));
    const weighed = required === undefined || weigh(rule, required, last);
    if (rule.extra?.index && rule.size <= WIDE) rule.extra.index = undefined;
    if (extra || !weighed || required?.length > WEIGHED) (rule.extra ??= {}).required = names('required', required);
    if (extra) {
        extra.patternProperties = entries(builder, rule, schema, at, 'patternProperties')?.map(([pattern, inner]) => [
            builder.regExp(pattern),
            inner
        ]);
        extra.dependentRequired = entries(builder, rule, schema, at, 'dependentRequired');
        extra.dependentSchemas = entries(builder, rule, schema, at, 'dependentSchemas');
        extra.unevaluatedProperties = child(builder, rule, schema, at, 'unevaluatedProperties');
    }
    return weighed;
}

// Gives each required name a slot and a weight. Returns false if the list has duplicates.
function weigh(rule: Rule, required: string[], last: Slot | null): boolean {
    const index = rule.extra?.index;
    let slot = last;
    for (let i = 0; i !== required.length; i++) {
        const key = required[i]!;
        if (index) slot = index.get(key) ?? null;
        else for (let tries = rule.size; tries > 0 && slot!.key !== key; tries--) slot = slot!.next;
        if (slot?.key !== key) {
            if (typeof key !== 'string') return false;
            if (meter.running) limitName(key);
            keep(SLOT_UNITS + RULE_UNITS);
            // Read back as a property name, so that it is interned and the loop can compare pointers. An integer would only take slots.
            slot = last = new Slot(
                last,
                key.length < 11 && startsWithDigit(key) ? key : Object.keys({ [key]: 0 })[0]!,
                0,
                rule.rest === false ? new Rule(rule, 'additionalProperties', '', undefined, 0) : (rule.rest ?? ALWAYS),
                0
            );
            rule.first ??= slot;
            rule.size++;
            index?.set(key, slot);
        }
        if (slot.weight !== 0) return false;
        slot.weight = i < WEIGHED ? 1 << i : OVERFLOW;
        rule.needed += slot.weight;
    }
    return rule.needed <= LARGE;
}

// The kinds that a combination accepts on type alone, as anyOf: [{type: "string"}, {type: "null"}] does.
function passOf({ body, refs, allOf, anyOf, oneOf, not, whenTrue, whenFalse }: Logic): number {
    let pass = body.pass & ~(not?.types ?? 0) & (whenTrue?.pass ?? ANY) & (whenFalse?.pass ?? ANY);
    for (const rule of refs) pass &= rule.pass;
    for (const rule of allOf) pass &= rule.pass;
    for (const branches of [anyOf, oneOf]) {
        if (branches === null) continue;
        let some = 0;
        let seen = 0;
        for (const rule of branches) {
            some |= rule.pass;
            if (branches === oneOf) pass &= ~(seen & rule.types);
            seen |= rule.types;
        }
        pass &= some;
    }
    return pass;
}

// A number just above n. If n is infinite it is NaN, which leaves every value to the walker.
const above = (n: number | undefined) =>
    n === undefined ? -Infinity : n === Infinity ? Number.NaN : n + Math.abs(n) * Number.EPSILON + Number.MIN_VALUE;

function numberTest({ multipleOf, divides = isMultiple, formatTest }: Loose): Limits['number'] {
    const format = formatTest?.kinds === NUMBER ? formatTest.test : null;
    if (multipleOf === undefined) return format;
    const scale = scaleOf(multipleOf);
    return v => divides(v, multipleOf, scale) && (format === null || format(v));
}

function limitsOf(exact: Loose): Limits {
    return {
        min: Math.max(exact.minimum ?? -Infinity, above(exact.exclusiveMinimum)),
        max: Math.min(exact.maximum ?? Infinity, -above(exact.exclusiveMaximum && -exact.exclusiveMaximum)),
        // A code point takes at most two code units.
        minLength: Math.ceil(exact.minLength ?? 0) * 2 - 1,
        maxLength: exact.maxLength ?? LARGE,
        minSize: Math.max(exact.minItems ?? 0, exact.minProperties ?? 0),
        maxSize: Math.min(exact.maxItems ?? LARGE, exact.maxProperties ?? LARGE),
        pattern: exact.regExp ?? null,
        format: exact.formatTest?.kinds === STRING ? exact.formatTest.test : null,
        number: numberTest(exact)
    };
}
