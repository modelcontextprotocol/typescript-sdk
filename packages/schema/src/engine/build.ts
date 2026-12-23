// compile(): one walk over the subschemas that the root reaches, which turns them into rules and throws what Ajv would throw.
import type { Resource, SchemaDocument } from './document';
import { locate, MissingRefError, resourceOf } from './document';
import { pathOf } from './errors';
import { DataReference, extend, mutates } from './extensions';
import { ANY, ARRAY, BOOLEAN, INFINITE, kindOf, kindsOf, NAN, NULL, NUMBER, OBJECT, OTHER, STRING, TYPES } from './kinds';
import type { Limits, Logic } from './rule';
import { ALWAYS, CONST, DEFAULTED, ENUM, INERT, LARGE, LIMITS, LOGIC, OVERFLOW, Rule, Slot, UNEVALUATED, WEIGHED, WIDE } from './rule';
import type { AnySchema, EngineOptions, Format, Host, Loose, SchemaObject } from './types';
import { copy, isContainer, isMultiple, scaleOf } from './values';

// These flags are only used while building. A RARE keyword is one that the shared loops leave to the walker.
const REF = 0x20_00_00;
const RARE = 0x1_00_00;
const INDEXED = 0x2_00_00;
const EXTENDED = 0x4_00_00;
const DATA = 0x8_00_00;
const ASSERTION = 0x10_00_00;

const SCHEMA = OBJECT | BOOLEAN;

// What a keyword adds to a rule's flags, and the kinds that its value may have.
type Table = Map<string, { flags: number; accepts: number }>;
const tables = new Map<number, Table>();

function tableFor(draft: number): Table {
    if (tables.has(draft)) return tables.get(draft)!;
    const table: Table = new Map();
    const add = (names: string, flags: number, accepts: number, enabled = true) => {
        if (enabled) for (const name of names.split(' ')) table.set(name, { flags, accepts });
    };
    const limit = LIMITS | DATA | ASSERTION;
    add('const', CONST | DATA | ASSERTION, ANY);
    add('enum', ENUM | DATA | ASSERTION, ARRAY);
    add('minimum maximum exclusiveMinimum exclusiveMaximum', NUMBER | limit, NUMBER);
    add('multipleOf', NUMBER | limit, NUMBER);
    add('minLength maxLength', STRING | limit, NUMBER);
    add('pattern', STRING | limit, STRING);
    add('format', STRING | NUMBER | LIMITS | DATA, STRING);
    add('minItems maxItems', ARRAY | limit, NUMBER);
    add('uniqueItems', ARRAY | limit | RARE, BOOLEAN);
    add('minContains maxContains', ARRAY | LIMITS | ASSERTION, NUMBER, draft > 7);
    add('items', ARRAY, draft < 2020 ? SCHEMA | ARRAY : SCHEMA);
    add('additionalItems', ARRAY, SCHEMA, draft < 2020);
    add('prefixItems', ARRAY | RARE, ARRAY, draft === 2020);
    add('contains', ARRAY | RARE, SCHEMA);
    add('unevaluatedItems', ARRAY | RARE | UNEVALUATED, SCHEMA, draft > 7);
    add('minProperties maxProperties', OBJECT | limit, NUMBER);
    add('required', OBJECT | DATA | ASSERTION, ARRAY);
    add('properties', OBJECT, OBJECT);
    add('additionalProperties', OBJECT, SCHEMA);
    add('propertyNames', OBJECT | LIMITS, SCHEMA);
    add('patternProperties dependencies', OBJECT | RARE, OBJECT);
    add('dependentRequired', OBJECT | RARE | ASSERTION, OBJECT, draft > 7);
    add('dependentSchemas', OBJECT | RARE, OBJECT, draft > 7);
    add('unevaluatedProperties', OBJECT | RARE | UNEVALUATED, SCHEMA, draft > 7);
    add('not if then else', LOGIC, SCHEMA);
    add('anyOf oneOf allOf', LOGIC, ARRAY);
    add('$ref', REF, STRING);
    add('$dynamicRef $recursiveRef', LOGIC, STRING, draft > 7);
    add('$dynamicAnchor', INDEXED | ASSERTION, STRING, draft > 7);
    add('$recursiveAnchor', INDEXED | ASSERTION, BOOLEAN, draft > 7);
    add('$id $anchor $defs definitions', INDEXED, ANY);
    add('nullable', ASSERTION, ANY);
    add('id', 0, 0);
    tables.set(draft, table);
    return table;
}

export const builtInKeywords = (draft: number): string[] => [
    'type',
    '$comment',
    ...[...tableFor(draft)].filter(([, { flags }]) => flags !== INDEXED).map(([name]) => name)
];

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
    peers: Map<Resource, Scope>;
    // False if the meta-schema leaves out the validation vocabulary.
    assertions: boolean;
    // Rules for the targets of references, by schema and then by the start of their schemaPath.
    targets: Map<AnySchema, Map<string, Rule>>;
}

// Where a subschema is. Most schemas have no references and never need a scope.
export interface Position {
    scope: Scope | null;
    // What host.visit returned for the parent.
    state: unknown;
    // How deep in the data it applies. Only counted with the $data option.
    level: number;
}

// References and dynamic anchors can make a small schema expand enormously, so rules are limited in proportion to the source.
const FREE_RULES = 5000;
const RULES_PER_OBJECT = 8;
const TOP: Position = { scope: null, state: undefined, level: 0 };
const MAX_SPELLINGS = 8;
const NONE: readonly Rule[] = [];
const leaves = [new Map<unknown, Rule>(), new Map<unknown, Rule>()] as const;

export class Builder {
    declare readonly host: Host;
    declare readonly opts: EngineOptions;
    declare readonly document: SchemaDocument;
    // Set if validation has to know where in the data it is, which only the walker does.
    declare contextual: boolean;
    // Counts the keywords that only the walker can apply, even to valid data.
    declare effects: number;
    // Counts references to targets that have such keywords, or are still being built.
    declare private doubts: number;
    // Counts the subschemas that coerce or remove what they would reject.
    declare private mutators: number;
    declare private readonly table: Table;
    declare private readonly numbers: number;
    // The flags that every rule starts with.
    declare private readonly flags: number;
    // Set if some built-in keyword may be switched off.
    declare private readonly overrides: boolean;
    declare private rootScope: Scope | null;
    declare private rootRule: Rule | null;
    // The number of subschemas built so far.
    declare size: number;
    declare private room: number;
    declare private documents: Set<SchemaDocument> | null;

    constructor(host: Host, document: SchemaDocument) {
        const { opts } = host;
        this.host = host;
        this.opts = opts;
        this.document = document;
        this.contextual =
            !!(opts.verbose || opts.coerceTypes || opts.removeAdditional || opts.ownProperties || opts.jsPropertySyntax) ||
            opts.messages === false;
        this.effects = 0;
        this.doubts = 0;
        this.mutators = 0;
        this.table = tableFor(host.draft);
        this.numbers = opts.strictNumbers ? ANY & ~(INFINITE | NAN) : ANY;
        this.flags = opts.verbose || opts.$comment || opts.useDefaults || opts.discriminator ? EXTENDED : 0;
        this.overrides = !!opts.ignoreKeywordsWithRef;
        for (const name of host.keywords?.keys() ?? []) this.overrides ||= name === 'type' || this.table.has(name);
        this.rootScope = null;
        this.rootRule = null;
        this.size = 0;
        this.room = FREE_RULES;
        this.documents = null;
    }

    private grow(): void {
        this.room = FREE_RULES;
        for (const { schema } of this.documents ?? [this.document]) this.room += RULES_PER_OBJECT * countObjects(schema);
        if (this.size > this.room) throw new Error('schema is too complex');
    }

    root(schema: AnySchema, resource: Resource | null): Rule {
        const custom = this.metaSchemaOf(this.document.schema) !== undefined;
        const scope = resource ? this.enter(null, resource) : custom ? this.scopeAt(TOP) : null;
        return this.rule(schema, null, '#', '', scope ? { ...TOP, scope } : TOP, '');
    }

    // `via` is the keyword that host.visit is told about. A reference passes the rule to fill, so that it can contain itself.
    rule(schema: Loose, parent: Rule | null, keyword: string, key: string, at: Position, via?: string, rule?: Rule): Rule {
        if (typeof schema !== 'object') return schema === false ? new Rule(parent, keyword, key, undefined, 0) : ALWAYS;
        if (schema === null) throw new TypeError('Cannot convert undefined or null to object');
        if (++this.size > this.room) this.grow();
        const { host, table } = this;
        const source = schema;
        if (host.visit !== null || this.opts.$data) at = this.descend(schema, parent, keyword, key, at, via);
        if (this.overrides || at.scope?.assertions === false) schema = this.inForce(schema, at);

        const before = this.effects + this.doubts;
        let { flags } = this;
        let rare = 0;
        let type;
        let extra: Rule['extra'] = null;
        for (const name in schema) {
            if (name === 'description') continue;
            const value = schema[name];
            if (name === 'type') {
                type = value;
                continue;
            }
            const known = table.get(name);
            if (value === undefined) continue;
            if (known === undefined) {
                if (host.keywords?.get(name)) flags |= EXTENDED;
                continue;
            }
            flags |= known.flags;
            if (known.flags & RARE) rare |= known.flags;
            if (this.opts.$data && known.flags & DATA && value?.$data) {
                (extra ??= {})[name] = new DataReference(value.$data, this, at.level);
            } else if ((kindOf(value) & known.accepts) === 0) throw wrongValue(name, known.accepts);
            else if (known.flags & LIMITS) (extra ??= {})[name] = value;
        }
        if (source !== schema && host.keywords !== null) flags |= EXTENDED;
        if (flags & INDEXED) {
            if (parent !== null && schema.$id !== undefined)
                at = { ...at, scope: this.enter(this.scopeAt(at), resourceOf(this.scopeAt(at).resource, source)) };
            else this.document.index();
            flags &= ~INDEXED;
        }

        if (this.contextual && mutates(schema, this.opts)) this.mutators++;
        if (flags === EXTENDED && type === undefined && this.isEmpty(source)) flags = 0;
        if (flags === 0 && rule === undefined && (type === undefined || keyword === 'properties/' || keyword === 'items')) {
            if (type === undefined) return ALWAYS;
            if (typeof type === 'string' || (Array.isArray(type) && type.length < 4)) return this.leaf(type);
        }
        if ((flags & ~this.flags) === REF && type === undefined && rule === undefined && !schema.$comment && !schema.discriminator)
            return this.follow(schema.$ref, false, at);

        rule ??= new Rule(parent, keyword, key, undefined, ANY);
        if (via === '') this.rootRule = rule;
        rule.types = this.typesOf(type, flags & ASSERTION ? schema.nullable : undefined);
        rule.type = Array.isArray(type) ? (schema.nullable && !type.includes('null') ? [...type, 'null'] : [...type]) : type;
        rule.pass = rule.plain = 0;
        rule.flags = flags & REF ? flags | LOGIC : flags;
        rule.extra = extra;
        if (flags & (CONST | ENUM)) rare |= this.values(rule, schema);
        const logic = rule.flags & LOGIC ? this.logic(rule, schema, at) : null;
        if (flags & LIMITS) rare |= this.limits(rule, extra!);
        if (flags & ARRAY) rare |= this.array(rule, schema, rare & ARRAY, at);
        if (flags & OBJECT) rare |= this.object(rule, schema, rare & OBJECT, at);
        rule.flags &= this.numbers | CONST | ENUM | LIMITS | UNEVALUATED;
        rule.plain = rule.types & ~rare;
        rule.pass = flags & (CONST | ENUM) ? 0 : rule.plain & ~rule.flags;
        if (logic !== null) {
            if (rule.pass !== ANY) logic.body = Object.assign(new Rule(parent, keyword, key, type, ANY), rule);
            if (rule.extra !== null && logic.body !== ALWAYS) logic.body.extra = { ...rule.extra };
            rule.logic = logic;
            rule.flags |= LOGIC;
            // Cleared first, because a rule can be among its own operands.
            rule.pass = rule.plain = 0;
            rule.pass = passOf(logic);
        }
        if (flags & EXTENDED) extend(this, rule, source, at);
        if (flags & OBJECT && (this.opts.ownProperties || (this.opts.removeAdditional === 'all' && rule.rest !== false))) this.effects++;
        const active = this.effects + this.doubts - before;
        if (active === 0) rule.flags |= INERT;
        else if (active === 1 && rule.extra?.propertyDefaults && (rule.plain & OBJECT) !== 0) rule.flags |= DEFAULTED;
        return rule;
    }

    private descend(schema: SchemaObject, parent: Rule | null, keyword: string, key: string, at: Position, via?: string): Position {
        const step = via ?? (keyword.endsWith('/') ? keyword.slice(0, -1) : keyword);
        const deeper = this.opts.$data && parent && /(?:tems|roperties)$|^contains$|^propertyNames$/.test(step);
        const state = this.host.visit?.(schema, at.state, step, step === keyword || step === '' ? undefined : key);
        return { scope: at.scope, state, level: at.level + (deeper ? 1 : 0) };
    }

    // The schema without the built-in keywords that are switched off.
    private inForce(schema: SchemaObject, at: Position): SchemaObject {
        if (this.opts.ignoreKeywordsWithRef && schema.$ref) return { $ref: schema.$ref, type: schema.type, nullable: schema.nullable };
        const isOff = (name: string) => {
            const flags = name === 'type' ? ASSERTION : this.table.get(name)?.flags;
            return (
                flags !== undefined &&
                (flags & INDEXED) === 0 &&
                (this.host.keywords?.has(name) || (at.scope?.assertions === false && (flags & ASSERTION) !== 0))
            );
        };
        for (const name in schema) if (isOff(name)) return Object.fromEntries(Object.entries(schema).filter(([other]) => !isOff(other)));
        return schema;
    }

    private typesOf(type: unknown, nullable?: unknown): number {
        const types = kindsOf(type);
        if (nullable !== undefined && types === ANY) throw new Error('"nullable" cannot be used without "type"');
        if (nullable !== undefined && typeof nullable !== 'boolean') throw wrongValue('nullable', BOOLEAN);
        if (!type && type !== undefined && type !== '') throw new Error('type value must be ["string","array"]');
        if (nullable === false && types & NULL) throw new Error('type: null contradicts nullable: false');
        return types === ANY ? ANY : (types & this.numbers) | (nullable ? NULL : 0);
    }

    private leaf(type: string | string[]): Rule {
        const shared = leaves[this.numbers === ANY ? 0 : 1];
        let id: string | number = typeof type === 'string' ? type : 0;
        if (typeof id === 'number') for (let i = 0; i !== type.length; i++) id = id * (ANY + 1) + (TYPES.get(type[i]) ?? kindsOf(type));
        let leaf = shared.get(id);
        if (leaf === undefined) shared.set(id, (leaf = new Rule(null, '', '', copy(type), this.typesOf(type))));
        return leaf;
    }

    // Each of the next methods returns the kinds that it found to need the walker.

    private values(rule: Rule, schema: SchemaObject): number {
        if (rule.extra?.enum === undefined) rule.values = rule.flags & ENUM ? copy(schema.enum) : [copy(schema.const)];
        if (rule.flags & ENUM && rule.flags & CONST) (rule.extra ??= {}).const ??= copy(schema.const);
        return rule.extra?.const === undefined ? ARRAY | OBJECT | NAN : ANY;
    }

    private limits(rule: Rule, extra: Record<string, Loose>): number {
        const { opts } = this;
        if (typeof extra.pattern === 'string') extra.regExp = this.regExp(extra.pattern);
        if (opts.validateFormats === false) delete extra.format;
        else if (typeof extra.format === 'string') {
            const format = this.host.formats[extra.format];
            if (!format) this.host.unknownFormat(extra.format, pathOf(rule));
            else if ((format as Loose).async)
                throw new Error(`Format "${extra.format}" is asynchronous, which is not supported by @modelcontextprotocol/schema`);
            extra.formatTest = formatTest(format);
        }
        if (opts.unicode === false) extra.codeUnits = true;
        if (opts.multipleOfPrecision) extra.precision = Number(`1e-${opts.multipleOfPrecision}`);
        rule.limits = opts.$data && Object.values(extra).some(value => value instanceof DataReference) ? NO_LIMITS : limitsOf(extra);
        return extra.precision && extra.multipleOf !== undefined ? NUMBER : 0;
    }

    regExp(pattern: string): { test(text: string): boolean } {
        return regExp(this.opts, pattern);
    }

    private child(rule: Rule, schema: SchemaObject, keyword: string, at: Position, tentative = false): Rule | null {
        return schema[keyword] === undefined || !this.table.has(keyword)
            ? null
            : this.operand(schema[keyword], rule, keyword, '', at, tentative);
    }

    private list(rule: Rule, schema: SchemaObject, keyword: string, at: Position, tentative = false): Rule[] | null {
        return (
            schema[keyword]?.map((member: unknown, i: number) => this.operand(member, rule, `${keyword}/`, String(i), at, tentative)) ??
            null
        );
    }

    // A tentative subschema is allowed to fail, so it can change data that is valid.
    private operand(schema: unknown, parent: Rule, keyword: string, key: string, at: Position, tentative: boolean): Rule {
        const { mutators } = this;
        const rule = this.rule(schema, parent, keyword, key, at);
        if (tentative && this.mutators !== mutators) this.effects++;
        return rule;
    }

    // The name of each member, with its rule or, in a dependency, its list of names.
    private entries(rule: Rule, schema: SchemaObject, keyword: string, at: Position): [string, Loose][] | undefined {
        if (schema[keyword] === undefined || !this.table.has(keyword)) return undefined;
        return Object.entries(schema[keyword]).map(([name, member]) => [
            name,
            Array.isArray(member) && keyword !== 'patternProperties' ? [...member] : this.rule(member, rule, `${keyword}/`, name, at)
        ]);
    }

    private logic(rule: Rule, schema: SchemaObject, at: Position): Logic {
        let refs = NONE;
        if (this.host.draft > 7)
            for (const ref of [schema.$dynamicRef, schema.$recursiveRef])
                if (ref !== undefined) refs = [...refs, this.follow(ref, true, at)];
        if (rule.flags & REF) refs = [...refs, this.follow(schema.$ref, false, at)];
        const not = this.child(rule, schema, 'not', at, true);
        let anyOf = this.list(rule, schema, 'anyOf', at, true);
        if (this.host.draft === 7 && anyOf?.includes(ALWAYS)) anyOf = null;
        const oneOf = this.list(rule, schema, 'oneOf', at, true);
        const allOf = this.list(rule, schema, 'allOf', at) ?? NONE;
        const condition = this.child(rule, schema, 'if', at, true);
        const whenTrue = condition && this.child(rule, schema, 'then', at);
        const whenFalse = condition && this.child(rule, schema, 'else', at);
        return { body: ALWAYS, refs, not, anyOf, oneOf, allOf, condition, whenTrue, whenFalse, visits: 0, fusion: undefined };
    }

    private array(rule: Rule, schema: SchemaObject, rare: number, at: Position): number {
        const legacyTuple = Array.isArray(schema.items);
        if (rare === 0 && !legacyTuple) {
            rule.items = this.child(rule, schema, 'items', at);
            return 0;
        }
        const extra = (rule.extra ??= {});
        if (legacyTuple) extra.additionalItems = this.child(rule, schema, 'additionalItems', at);
        extra.prefixItems = legacyTuple
            ? this.list(rule, schema, 'items', at)
            : this.host.draft === 2020
              ? this.list(rule, schema, 'prefixItems', at)
              : null;
        if (!legacyTuple) rule.items = this.child(rule, schema, 'items', at);
        extra.contains = this.child(rule, schema, 'contains', at, true);
        extra.unevaluatedItems = this.child(rule, schema, 'unevaluatedItems', at);
        extra.containsEvaluates = this.host.draft === 2020;
        extra.itemKinds = schema.items?.type === undefined || extra.prefixItems ? ANY : rule.items!.types;
        return ARRAY;
    }

    private object(rule: Rule, schema: SchemaObject, rare: number, at: Position): number {
        const { properties, additionalProperties, required } = schema;
        if (rule.flags & LIMITS) rule.extra!.propertyNames = this.child(rule, schema, 'propertyNames', at);
        if (additionalProperties !== undefined)
            rule.rest = additionalProperties !== false && this.rule(additionalProperties, rule, 'additionalProperties', '', at);
        if (rare !== 0) (rule.extra ??= {}).dependencies = this.entries(rule, schema, 'dependencies', at);
        let last: Slot | null = null;
        const keys = properties === undefined ? [] : Object.keys(properties);
        for (let i = 0; i !== keys.length; i++) {
            const key = keys[i]!;
            const member = properties[key];
            if (member === undefined) continue;
            const child = this.rule(member, rule, 'properties/', key, at);
            last = new Slot(last, key, ++rule.size, child, child.pass & ~OTHER);
        }
        rule.first = last && last.next;
        if (rule.size + (required?.length ?? 0) > WIDE) (rule.extra ??= {}).index = new Map(rule.slots().map(slot => [slot.key, slot]));
        if (Array.isArray(required) && !weigh(rule, required, last)) rare = OBJECT;
        if (rule.extra !== null && rule.size <= WIDE) rule.extra.index = undefined;
        if (rare !== 0 || required?.length > WEIGHED) (rule.extra ??= {}).required ??= copy(required);
        if (this.opts.removeAdditional === 'all' && properties && rule.rest === null) (rule.extra ??= {}).removeUndeclared = true;
        if (rare === 0) return 0;
        const extra = rule.extra!;
        extra.patternProperties = this.entries(rule, schema, 'patternProperties', at)?.map(([pattern, child]) => [
            this.regExp(pattern),
            child
        ]);
        extra.patternsRunOn = this.host.draft > 7 && rule.rest === null;
        extra.dependentRequired = this.entries(rule, schema, 'dependentRequired', at);
        extra.dependentSchemas = this.entries(rule, schema, 'dependentSchemas', at);
        extra.unevaluatedProperties = this.child(rule, schema, 'unevaluatedProperties', at);
        return OBJECT;
    }

    private metaSchemaOf({ $schema }: Loose): Loose {
        return typeof $schema === 'string' && !$schema.includes('//json-schema.org/')
            ? this.host.lookup($schema.split('#')[0]!)?.schema
            : undefined;
    }

    private scopeAt(at: Position): Scope {
        return at.scope ?? (this.rootScope ??= this.enter(null, this.document.index().get(this.document.schema)!));
    }

    private enter(outer: Scope | null, resource: Resource): Scope {
        let scope = outer?.peers.get(resource);
        if (scope) return scope;
        const vocabulary = this.metaSchemaOf(resource.root.$schema ? resource.root : resource.document.schema)?.$vocabulary;
        const assertions = !vocabulary || Object.keys(vocabulary).some(uri => uri.endsWith('/validation'));
        const bindings = new Map(outer?.bindings);
        for (const name of resource.anchors?.keys() ?? []) if (name.startsWith('#') && !bindings.has(name)) bindings.set(name, resource);
        const same = bindings.size === outer?.bindings.size;
        this.size += 4 + bindings.size;
        (this.documents ??= new Set([this.document])).add(resource.document);
        scope = { resource, bindings, peers: same ? outer.peers : new Map(), assertions, targets: new Map() };
        scope.peers.set(resource, scope);
        outer?.peers.set(resource, scope);
        return scope;
    }

    // Whether a schema has only annotations, apart from the keyword `except`.
    private isEmpty(schema: SchemaObject, except?: string): boolean {
        for (const name in schema) {
            const builtIn = (this.table.get(name)?.flags ?? INDEXED) !== INDEXED || (name === 'discriminator' && this.opts.discriminator);
            if (name !== except && (builtIn || name === 'type' || name === '$comment' || this.host.keywords?.get(name))) return false;
        }
        return true;
    }

    // Finds the target of a reference. Like Ajv, it looks through a pointer to a schema that only refers onwards.
    resolve(ref: string, dynamic: boolean, at: Position, hops = 0): [Loose, Scope] {
        const outer = this.scopeAt(at);
        const found = locate(this.host, outer.resource, ref);
        if (!found) throw new MissingRefError(outer.resource.uri, ref);
        let [schema, resource] = found as [Loose, Resource];
        const anchor = dynamic ? ref.slice(ref.indexOf('#')) : '';
        if (anchor.startsWith('#') && resource.anchors?.has(anchor)) {
            resource = outer.bindings.get(anchor) ?? resource;
            schema = resource.anchors!.get(anchor);
        }
        const scope = this.enter(outer, resource);
        const onward = typeof schema.$ref === 'string' && ref.includes('#/') && !/#[^/]/.test(schema.$ref) && hops < 32;
        return onward && this.isEmpty(schema, '$ref') ? this.resolve(schema.$ref, false, { ...at, scope }, hops + 1) : [schema, scope];
    }

    private reuse(target: Rule): Rule {
        if ((target.flags & INERT) === 0) this.doubts++;
        if (this.opts.coerceTypes || this.opts.removeAdditional) this.mutators++;
        return target;
    }

    private follow(ref: string, dynamic: boolean, at: Position): Rule {
        const [schema, scope] = this.resolve(ref, dynamic, at);
        if (schema === this.document.schema && scope === this.rootScope && this.rootRule) return this.reuse(this.rootRule);
        let spellings = scope.targets.get(schema);
        if (!spellings) scope.targets.set(schema, (spellings = new Map()));
        const known =
            spellings.get('#') ??
            spellings.get(ref) ??
            (spellings.size >= MAX_SPELLINGS && isContainer(schema) && [...spellings.values()][0]);
        if (known) return this.reuse(known);
        // Ajv's schemaPath continues from the reference if the target is self-contained, and restarts at "#" otherwise.
        const { inlineRefs = true } = this.opts;
        const start = isContainer(schema) && (dynamic || sizeOf(schema) > (inlineRefs === true ? LARGE : inlineRefs || -1)) ? '#' : ref;
        const rule = new Rule(null, start, '', undefined, schema === false ? 0 : ANY);
        spellings.set(start, rule);
        this.rule(schema, null, start, ref, { scope, state: at.state, level: start === '#' ? 0 : at.level }, '$ref', rule);
        return rule;
    }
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
            // Read back as a property name, so that it is interned and the loop can compare pointers.
            slot = last = new Slot(
                last,
                Object.keys({ [key]: 0 })[0]!,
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

const countObjects = (v: unknown): number => (isContainer(v) ? Object.values(v).reduce((sum, member) => sum + countObjects(member), 1) : 0);

// The number of keywords in a schema, as the inlineRefs option counts them. Infinite if it has references.
function sizeOf(schema: Loose): number {
    let size = 0;
    for (const key in schema) {
        if (key.startsWith('$') && /^\$(?:ref|(?:dynamic|recursive)(?:Ref|Anchor))$/.test(key)) return Infinity;
        size += (Array.isArray(schema) ? 0 : 1) + (isContainer(schema[key]) ? sizeOf(schema[key]) : 0);
        if (size === Infinity) break;
    }
    return size;
}

const builtInRegExp = (pattern: string, flags: string) => new RegExp(pattern, flags);

export const regExp = (opts: EngineOptions, pattern: string): { test(text: string): boolean } =>
    (opts.code?.regExp ?? builtInRegExp)(pattern, opts.unicodeRegExp === false ? '' : 'u');

export function formatTest(format: Format | undefined): { kinds: number; test: (v: Loose) => unknown } | undefined {
    const { validate = format, type } = (format ?? {}) as Loose;
    const pattern = typeof validate === 'string' ? new RegExp(validate) : validate;
    const test = typeof validate === 'function' ? validate : pattern instanceof RegExp && ((v: string) => pattern.test(v));
    return test ? { kinds: type === 'number' ? NUMBER : STRING, test } : undefined;
}

// A number just above n.
const above = (n: number | undefined) => (n === undefined ? -Infinity : n + Math.abs(n) * Number.EPSILON + Number.MIN_VALUE);

function numberTest({ multipleOf, formatTest }: Record<string, Loose>): Limits['number'] {
    const format = formatTest?.kinds === NUMBER ? formatTest.test : null;
    if (multipleOf === undefined) return format;
    const scale = scaleOf(multipleOf);
    return v => isMultiple(v, multipleOf, scale) && (format === null || format(v));
}

function limitsOf(exact: Record<string, Loose>): Limits {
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

const NO_LIMITS = limitsOf({});
