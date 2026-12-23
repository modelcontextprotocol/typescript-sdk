// What Ajv adds to JSON Schema. These features need to know where a value is, so a schema that uses one is left to the walker.
import type { Builder, Position } from './build';
import { formatTest, regExp } from './build';
import type { Result } from './errors';
import { append, pathOf } from './errors';
import { GROUPS } from './keywords';
import { ANY, ARRAY, BRANCH, FIRST, kindOf, kindsOf, NULL, NUMBER, OBJECT, OTHER } from './kinds';
import type { Extra, Rule } from './rule';
import { WIDE } from './rule';
import type { DataValidationCxt, EngineOptions, ErrorObject, Keyword, Loose, SchemaObject } from './types';
import { assign, copy, escapeKey, isContainer, unescapeKey } from './values';
import type { Step, Visit } from './walk';
import { visitAt } from './walk';

// One call of a validator.
export interface Run {
    opts: EngineOptions;
    draft: number;
    // `this` for custom keywords.
    self: unknown;
    rootData: unknown;
    // The number of rules in the schema.
    rules: number;
    // How many more rules may be applied.
    fuel: number;
    errors: number;
}

// Where a value is.
export class Place {
    declare readonly run: Run;
    declare value: Loose;
    declare readonly holder: Loose;
    declare readonly key: Loose;
    // The place of the holder or, at the top, the start of every instancePath.
    declare readonly above: Place | string;
    // Set under keywords such as anyOf, where defaults are not assigned.
    declare tentative: boolean;
    // Set if the value is the name of a property.
    declare propertyName: string | undefined;
    // Kept for the unevaluated keywords, because applying a rule again could give another answer once the data has changed.
    declare verdicts: Map<Rule, boolean> | undefined;

    constructor(run: Run, value: unknown, holder: unknown, key: unknown, above: Place | string, tentative = false, propertyName?: string) {
        this.run = run;
        this.value = value;
        this.holder = holder;
        this.key = key;
        this.above = above;
        this.tentative = tentative;
        this.propertyName = propertyName;
        this.verdicts = undefined;
    }

    member(key: string | number): Place {
        return new Place(this.run, this.value[key], this.value, key, this, this.tentative);
    }

    name(key: string): Place {
        return new Place(this.run, key, this.holder, this.key, this, true, key);
    }

    // Ajv starts afresh where a schemaPath restarts.
    restart(): Place {
        return this.propertyName === undefined
            ? new Place(this.run, this.value, this.holder, this.key, this.above)
            : new Place(this.run, this.value, undefined, undefined, this.path());
    }

    apply(rule: Rule, mode: number, tentative: boolean): Result {
        const before = this.tentative;
        this.tentative ||= tentative;
        const errors = visitAt(rule, this, mode);
        this.tentative = before;
        this.verdicts?.set(rule, errors === null);
        return errors;
    }

    path(): string {
        const { above, key } = this;
        if (typeof above === 'string') return above;
        if (this.propertyName !== undefined) return above.path();
        if (!this.run.opts.jsPropertySyntax) return `${above.path()}/${typeof key === 'number' ? key : escapeKey(key)}`;
        return (
            above.path() + (typeof key === 'number' ? `[${key}]` : /^[a-z$_][\w$]*$/i.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`)
        );
    }

    context(): DataValidationCxt {
        return {
            instancePath: this.path(),
            parentData: this.holder,
            parentDataProperty: this.key,
            rootData: this.run.rootData,
            dynamicAnchors: {}
        };
    }

    complete(error: ErrorObject, rule: Rule): ErrorObject {
        const { messages, verbose } = this.run.opts;
        this.run.errors++;
        error.instancePath = this.path();
        if (messages === false) delete error.message;
        if (verbose) {
            const parentSchema = rule.extra?.source ?? false;
            const schema = parentSchema && parentSchema[error.keyword];
            Object.assign(error, { schema, parentSchema, data: this.value });
        }
        if (this.propertyName !== undefined) error.propertyName = this.propertyName;
        return error;
    }
}

// A keyword's value that is read from the data: `{$data: pointer}`.
export class DataReference {
    // Levels to go up, or -1 to start from the root.
    private readonly up: number;
    // Null for the name of the property, and not its value.
    private readonly keys: string[] | null;
    private readonly opts: EngineOptions;
    private readonly formats: Builder['host']['formats'];

    constructor(pointer: string, builder: Builder, level: number) {
        const [, up, path] = /^(\d+)?(#|\/(?:[^~]|~[01])*)?$/.exec(pointer) ?? [];
        if (up === undefined && !path?.startsWith('/')) throw new Error(`Invalid JSON-pointer: ${pointer}`);
        this.up = Number(up ?? -1);
        const tokens = path?.split('/').filter(Boolean) ?? [];
        this.keys = path === '#' ? null : tokens.map(token => unescapeKey(token));
        this.opts = builder.opts;
        this.formats = builder.host.formats;
        builder.contextual = builder.hooked = true;
        builder.effects++;
        if (this.up > level - (this.keys ? 0 : 1)) {
            throw new Error(`Cannot access ${this.keys ? 'data' : 'property/index'} ${up} levels up, current level is ${level}`);
        }
    }

    read(from: Place): unknown {
        let place: Place | undefined = from;
        for (let i = 0; i < this.up && place; i++) place = typeof place.above === 'string' ? undefined : place.above;
        if (this.keys === null) return place?.key;
        let value = this.up < 0 ? from.run.rootData : place?.value;
        for (const key of this.keys) value &&= key in Object.prototype && !Object.hasOwn(value, key) ? undefined : value[key];
        return value;
    }

    // A keyword passes if there is nothing at the pointer.
    feed(run: Step['run']): Step['run'] {
        return visit => {
            const operand = this.read(visit.place!);
            return operand !== undefined && run(visit, operand);
        };
    }

    regExp(pattern: string): { test(text: string): boolean } | undefined {
        try {
            return regExp(this.opts, pattern);
        } catch {
            return undefined;
        }
    }

    format(name: string): ReturnType<typeof formatTest> {
        return !this.formats[name] && this.opts.strictSchema !== false ? { kinds: ANY, test: () => false } : formatTest(this.formats[name]);
    }
}

function convert(v: Loose, type: unknown, coerceTypes: unknown): unknown {
    if (type === 'number' || type === 'integer') {
        const n = typeof v === 'boolean' || v === null || (typeof v === 'string' && v !== '') ? Number(v) : Number.NaN;
        return Number.isNaN(n) || (type === 'integer' && n % 1) ? undefined : n;
    }
    if (type === 'string') return v === null ? '' : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined;
    if (type === 'boolean') return v === 'true' || v === 1 ? true : v === 'false' || v === 0 || v === null ? false : undefined;
    if (type === 'null') return v === '' || v === 0 || v === false ? null : undefined;
    return type === 'array' && coerceTypes === 'array' && (kindOf(v) & (ARRAY | OBJECT | OTHER)) === 0 ? [v] : undefined;
}

// The value as one of the rule's types, or undefined.
export function coercion(rule: Rule, v: unknown, coerceTypes: unknown): unknown {
    const { type } = rule;
    let coerced: unknown;
    if (typeof type === 'string') coerced = convert(v, type, coerceTypes);
    else if (Array.isArray(type))
        for (let i = 0; i !== type.length && coerced === undefined; i++) coerced = convert(v, type[i], coerceTypes);
    return coerced === undefined && rule.types & NULL ? convert(v, 'null', coerceTypes) : coerced;
}

// Tries to give a value of the wrong type one of the right ones.
export function coerce(visit: Visit): boolean {
    const { rule } = visit;
    const place = visit.place!;
    const { coerceTypes } = place.run.opts;
    let coerced: unknown;
    if (coerceTypes === 'array' && rule.types !== OBJECT && visit.kind === ARRAY && place.value.length === 1) {
        place.value = place.value[0];
        const oneType = rule.types === (rule.types & -rule.types) || (rule.types & ~NUMBER) === 0;
        if (oneType && kindOf(place.value) & rule.types) coerced = place.value;
    }
    if (coerced === undefined) coerced = coercion(rule, place.value, coerceTypes);
    if (coerced !== undefined) {
        place.value = coerced;
        if (place.holder !== undefined && place.propertyName === undefined) assign(place.holder, place.key, coerced);
    }
    visit.refresh();
    return coerced !== undefined;
}

export function mutates({ type = 'object', nullable, additionalProperties = true }: SchemaObject, opts: EngineOptions): unknown {
    return (opts.coerceTypes && (type !== 'object' || nullable)) || (opts.removeAdditional && additionalProperties !== true);
}

// Adds to a rule whatever the options and custom keywords ask for.
export function extend(builder: Builder, rule: Rule, schema: SchemaObject, at: Position): void {
    const { opts, host } = builder;
    const add = <Name extends keyof Extra>(name: Name, value: Extra[Name], isEffect = true) => {
        if (value === undefined) return;
        (rule.extra ??= {})[name] = value;
        builder.contextual = true;
        if (isEffect) builder.effects++;
    };
    const { $comment } = schema;
    if (opts.verbose) add('source', schema, false);
    if (opts.$comment && $comment) add('$comment', commentReporter(builder, $comment, `${pathOf(rule)}/$comment`));
    if (opts.useDefaults) {
        add('propertyDefaults', defaults(schema.properties, opts));
        add('itemDefaults', Array.isArray(schema.items) ? defaults(schema.items, opts) : undefined);
    }
    if (opts.discriminator && schema.discriminator !== undefined) {
        const dispatch = discriminator(builder, rule, schema, at);
        // For objects, a discriminator changes only the errors of its oneOf. With many branches it is also the quicker way.
        add('discriminator', dispatch, rule.types !== OBJECT || schema.oneOf.length > WIDE);
        rule.flags |= OBJECT;
    }
    const custom = [];
    for (const [keyword, definition] of host.keywords ?? []) {
        if (!definition || schema[keyword] === undefined) continue;
        const run = customKeyword(builder, rule, schema, at, keyword, definition);
        const types = [definition.type ?? []].flat();
        if (run === undefined) continue;
        for (const type of types.length > 0 && !definition.post ? types : [undefined]) {
            const kinds = kindsOf(type);
            const group = GROUPS.includes(kinds) && !definition.post ? GROUPS.indexOf(kinds) : GROUPS.length + (definition.post ? 1 : 0);
            custom.push({ keyword, kinds, group, run, before: definition.before });
        }
    }
    if (custom.length > 0) add('custom', custom);
    if (rule.extra?.custom || rule.extra?.$comment) builder.hooked = true;
}

function commentReporter({ opts: { $comment }, host, document }: Builder, comment: string, schemaPath: string): () => unknown {
    return () => (typeof $comment === 'function' ? $comment(comment, schemaPath, document.schema as SchemaObject) : host.log(comment));
}

export interface Default {
    key: string;
    value: unknown;
    inherited: boolean;
    empty: boolean;
}

// eslint-disable-next-line unicorn/prefer-structured-clone -- a Date has to become its string, as it does in Ajv
const asJson = (value: unknown) => (isContainer(value) ? JSON.parse(JSON.stringify(value)) : value);

function defaults(members: Loose, { useDefaults }: EngineOptions): Default[] | undefined {
    const entries = Object.entries<Loose>(members ?? {})
        .filter(([, member]) => member?.default !== undefined)
        .map(([key, member]) => ({
            key,
            value: asJson(member.default),
            inherited: key in Object.prototype,
            empty: useDefaults === 'empty'
        }));
    return entries.length === 0 ? undefined : entries;
}

export function lacks(holder: Loose, { key, inherited, empty }: Default): boolean {
    const current = inherited && !Object.hasOwn(holder, key) ? undefined : holder[key];
    return current === undefined || (empty && (current === null || current === ''));
}

export function fillDefaults({ place, value }: Visit, entries: Default[]): boolean {
    if (place?.tentative === false) for (const entry of entries) if (lacks(value, entry)) assign(value, entry.key, copy(entry.value));
    return false;
}

function discriminator(builder: Builder, rule: Rule, schema: SchemaObject, at: Position): Extra['discriminator'] {
    if (kindOf(schema.discriminator) !== OBJECT) throw new Error('discriminator value must be ["object"]');
    const { propertyName: tag, mapping } = schema.discriminator;
    if (typeof tag !== 'string') throw refuse('requires propertyName');
    if (mapping) throw refuse('mapping is not supported');
    if (!schema.oneOf) throw refuse('requires oneOf keyword');
    const branches = new Map<string, Rule>();
    let required = true;
    for (const [i, member] of schema.oneOf.entries()) {
        const branch = rule.logic!.oneOf![i]!;
        const target = branch.parent === null && member.$ref ? builder.resolve(member.$ref, false, at)[0] : member;
        const property = target.properties?.[tag];
        if (!isContainer(property)) throw refuse(`oneOf subschemas (or referenced schemas) must have "properties/${tag}"`);
        if (!property.const && !property.enum) throw refuse(`"properties/${tag}" must have "const" or "enum"`);
        for (const value of property.const ? [property.const] : property.enum) {
            if (typeof value !== 'string' || branches.has(value)) throw refuse(`"${tag}" values must be unique strings`);
            branches.set(value, branch);
        }
        required &&= target.required?.includes?.(tag);
    }
    if (!required && !schema.required?.includes?.(tag)) throw refuse(`"${tag}" must be required`);
    return { tag, branches };
}

const refuse = (reason: string) => new Error(`discriminator: ${reason}`);

function customKeyword(
    builder: Builder,
    rule: Rule,
    schema: SchemaObject,
    at: Position,
    keyword: string,
    definition: Keyword
): Step['run'] | undefined {
    const { host, opts } = builder;
    const { dependencies, validateSchema } = definition;
    const value = schema[keyword];
    const schemaTypes = [definition.schemaType ?? []].flat();
    const hasType = (operand: unknown) => schemaTypes.length === 0 || schemaTypes.some(type => (kindsOf(type) & kindOf(operand)) !== 0);
    const reference = definition.$data && opts.$data && value?.$data ? new DataReference(value.$data, builder, at.level) : undefined;
    if (dependencies?.some(name => !Object.hasOwn(schema, name)))
        throw new Error(`parent schema must have dependencies of ${keyword}: ${dependencies}`);
    if (validateSchema && !validateSchema(value)) host.invalidKeyword(keyword, pathOf(rule), validateSchema.errors!);
    if (!reference && !hasType(value)) throw new Error(`${keyword} value must be ${JSON.stringify(schemaTypes)}`);

    let compositeRule: true | undefined;
    for (let outer: Rule | null = rule; outer; outer = outer.parent)
        if (/^(?:(?:any|one)Of\/|not|if|contains|propertyNames)$/.test(outer.keyword)) compositeRule = true;
    const baseId = at.scope?.resource.uri ?? builder.document.uri;
    const it = { self: host.self, opts, schema, errSchemaPath: pathOf(rule), baseId, compositeRule };
    const [message = `must pass "${keyword}" keyword validation`, params = {}] = [definition.error?.message, definition.error?.params].map(
        part =>
            typeof part === 'function' ? part({ keyword, schema: value, schemaCode: value, parentSchema: schema, params: {}, it }) : part
    );
    if (typeof message !== 'string' || params.constructor?.name !== 'Object')
        throw new Error(`Keyword "${keyword}" uses Ajv's code generator, which is not supported by @modelcontextprotocol/schema`);
    const fail = (visit: Visit, causes: Result = null) => visit.add(append(causes, [visit.error(keyword, copy(params), message)]));
    if (definition.macro) {
        const expansion = builder.rule(definition.macro.call(host.self, value, schema, it), rule, keyword, '', at);
        return visit => {
            const causes = visit.operand(expansion, visit.mode === FIRST ? BRANCH : visit.mode, true);
            return causes !== null && fail(visit, causes);
        };
    }

    const validate: Loose = definition.compile && !reference ? definition.compile.call(host.self, value, schema, it) : definition.validate;
    if (!validate) return undefined;
    const dataOnly = (definition.compile && !reference) || definition.schema === false;
    const run = (visit: Visit, operand = value) => {
        const place = visit.place!;
        if (reference && !(hasType(operand) && (validateSchema?.(operand) ?? true))) return fail(visit);
        if (definition.errors !== false) validate.errors = null;
        const valid = validate.apply(
            place.run.self,
            dataOnly ? [visit.value, place.context()] : [operand, visit.value, schema, place.context()]
        );
        if (definition.modifying && place.holder) {
            place.value = place.holder[place.key];
            visit.refresh();
        }
        if (definition.valid ?? valid) return false;
        if (definition.errors === false || !Array.isArray(validate.errors)) return fail(visit);
        const errors: ErrorObject[] = [...validate.errors];
        for (const error of errors) {
            error.instancePath ??= place.path();
            error.schemaPath = `${pathOf(rule)}/${keyword}`;
            if (opts.verbose) Object.assign(error, { schema: operand, data: visit.value });
        }
        return errors.length > 0 && visit.add(errors);
    };
    return reference ? reference.feed(run) : visit => run(visit);
}
