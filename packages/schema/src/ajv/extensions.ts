// What Ajv adds to JSON Schema. These features need to know where a value is, so a schema that uses one is contextual.
import type { At } from '../engine/build';
import type { Result } from '../engine/errors';
import { append, faultAt, GIVEN, pathOf } from '../engine/errors';
import type { Run } from '../engine/keywords';
import { GROUPS, step } from '../engine/keywords';
import { ANY, ARRAY, BRANCH, FIRST, kindOf, kindsOf, NULL, NUMBER, OBJECT, OTHER } from '../engine/kinds';
import type { Extra, Rule } from '../engine/rule';
import { INERT, WIDE } from '../engine/rule';
import type { ErrorObject, Loose, SchemaObject } from '../engine/types';
import { copy, isContainer, unescapeKey } from '../engine/values';
import type { AjvBuilder } from './builder';
import { unsupported } from './errors';
import type { Keyword } from './host';
import { formatTest, regExp } from './host';
import type { Place, PlacedVisit } from './place';
import type { Options } from './types';

export const isInert = (rule: Rule): boolean => (rule.flags & INERT) !== 0 || rule.keyword === '';

// The keywords whose subschemas may fail without their parent failing.
export const TENTATIVE = /^(?:(?:any|one)Of|not|if|contains|propertyNames)\/?$/;

export function assign(object: Loose, key: string | number, value: unknown): void {
    if (key === '__proto__') Object.defineProperty(object, key, { value, writable: true, enumerable: true, configurable: true });
    else object[key] = value;
}

// For `{$data: pointer}`. The result has a keyword read its value from the data, and pass if there is nothing there.
function feeder(pointer: string, { level }: AjvBuilder): (run: Run) => Run {
    const [, levels, path] = /^(\d+)?(#|\/(?:[^~]|~[01])*)?$/.exec(pointer) ?? [];
    if (levels === undefined && !path?.startsWith('/')) throw new Error(`Invalid JSON-pointer: ${pointer}`);
    const up = Number(levels ?? -1);
    const keys = (path ?? '')
        .split('/')
        .filter(Boolean)
        .map(token => unescapeKey(token));
    const named = path === '#';
    if (up > level - (named ? 1 : 0))
        throw new Error(`Cannot access ${named ? 'property/index' : 'data'} ${levels} levels up, current level is ${level}`);
    return run => (visit: PlacedVisit, _, keyword) => {
        let place: Place | undefined = visit.place;
        for (let i = 0; i < up && place; i++) place = typeof place.above === 'string' ? undefined : place.above;
        let value = named ? place?.key : up < 0 ? visit.place.call.rootData : place?.value;
        if (!named) for (const key of keys) value &&= key in Object.prototype && !Object.hasOwn(value, key) ? undefined : value[key];
        return value !== undefined && run(visit, value, keyword);
    };
}

// Adapts a built-in keyword to a value from the data, which can be anything.
function guarded({ host: { opts, formats }, table }: AjvBuilder, feed: (run: Run) => Run): (run: Run) => Run {
    function matches(pattern: string, text: string): boolean {
        try {
            return regExp(opts, pattern).test(text);
        } catch (error) {
            if (error instanceof RangeError) throw error;
            return false;
        }
    }
    function fits(name: string, { kind, value }: PlacedVisit): unknown {
        const known = formatTest(formats[name]);
        return known ? (known.kinds & kind) === 0 || known.test(value) : formats[name] || opts.strictSchema === false;
    }
    return run =>
        feed((visit: PlacedVisit, operand, keyword) => {
            const usable = kindOf(operand) & table.get(keyword)!.accepts;
            if (keyword === 'pattern' || keyword === 'format')
                return (
                    !(usable && (keyword === 'format' ? fits(operand, visit) : matches(operand, visit.value))) &&
                    run(visit, operand, keyword, true)
                );
            if (usable || !/^(?:enum|required|uniqueItems)$/.test(keyword)) return run(visit, operand, keyword, !usable);
            const stop = visit.refuse(
                keyword,
                {},
                `"${keyword}" keyword must be ${keyword === 'uniqueItems' ? 'boolean' : 'array'} ($data)`
            );
            return keyword === 'enum' && visit.mode !== FIRST ? run(visit, operand, keyword, true) : stop;
        });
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
export function coerce(visit: PlacedVisit): boolean {
    const { rule, place } = visit;
    const { coerceTypes } = place.call.opts;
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

export function mutates({ type = 'object', nullable, additionalProperties = true }: SchemaObject, opts: Options): unknown {
    return (opts.coerceTypes && (type !== 'object' || nullable)) || (opts.removeAdditional && additionalProperties !== true);
}

// Adds to a rule whatever the options and custom keywords ask for.
export function extend(builder: AjvBuilder, rule: Rule, schema: SchemaObject, at: At): void {
    const { host, document } = builder;
    const { opts } = host;
    const add = <Name extends keyof Extra>(name: Name, value: Extra[Name], isEffect = true) => {
        if (value === undefined) return;
        (rule.extra ??= {})[name] = value;
        builder.contextual = true;
        if (isEffect) builder.effects++;
    };
    if (opts.verbose) add('source', schema, false);
    if (opts.$comment && schema.$comment)
        add('$comment', commentReporter(host, schema.$comment, `${pathOf(rule)}/$comment`, document.schema));
    if (opts.useDefaults) {
        add('propertyDefaults', defaults(schema.properties, opts));
        if (Array.isArray(schema.items)) add('itemDefaults', defaults(schema.items, opts));
    }
    if (opts.discriminator && schema.discriminator !== undefined) {
        const dispatch = discriminator(builder, rule, schema, at);
        // For objects, a discriminator changes only the errors of its oneOf. With many branches it is also the quicker way.
        add('discriminator', dispatch, rule.types !== OBJECT || schema.oneOf.length > WIDE);
        rule.flags |= OBJECT;
    }
    for (const name of opts.$data ? Object.keys(schema) : []) {
        if (!builder.isFed(schema, name) || builder.isOff(schema, name, at)) continue;
        const feed = guarded(builder, feeder(schema[name].$data, builder));
        rule.flags |= builder.table.get(name)!.flags & ANY & builder.kinds;
        if (name !== 'format' || opts.validateFormats) add('fed', { ...rule.extra?.fed, [name]: feed });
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
            custom.push(step(keyword, kinds, group, run, definition.before));
        }
    }
    if (custom.length > 0) add('custom', custom);
    if (rule.extra?.custom || rule.extra?.$comment || rule.extra?.fed) builder.hooked = true;
}

function commentReporter({ opts: { $comment }, self }: AjvBuilder['host'], comment: string, schemaPath: string, root: Loose): Run {
    return () => {
        if (typeof $comment === 'function') $comment(comment, schemaPath, root);
        else self.logger.log(comment);
        return false;
    };
}

export interface Default {
    key: string;
    value: unknown;
    inherited: boolean;
    empty: boolean;
}

// eslint-disable-next-line unicorn/prefer-structured-clone -- a Date has to become its string, as it does in Ajv
const asJson = (value: unknown) => (isContainer(value) ? JSON.parse(JSON.stringify(value)) : value);

function defaults(members: Loose, { useDefaults }: Options): Default[] | undefined {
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

function lacks(holder: Loose, { key, inherited, empty }: Default): boolean {
    const current = inherited && !Object.hasOwn(holder, key) ? undefined : holder[key];
    return current === undefined || (empty && (current === null || current === ''));
}

export function fill(holder: Loose, entries: Default[]): void {
    for (const entry of entries) if (lacks(holder, entry)) assign(holder, entry.key, copy(entry.value));
}

export function fillDefaults({ place, value }: PlacedVisit, entries: Default[]): boolean {
    if (!place.tentative) fill(value, entries);
    return false;
}

function discriminator(builder: AjvBuilder, rule: Rule, schema: SchemaObject, at: At): Extra['discriminator'] {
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
    builder: AjvBuilder,
    rule: Rule,
    schema: SchemaObject,
    at: At,
    keyword: string,
    definition: Keyword
): Run | undefined {
    const { host } = builder;
    const { opts } = host;
    const { dependencies, validateSchema } = definition;
    const value = schema[keyword];
    const schemaTypes = [definition.schemaType ?? []].flat();
    const hasType = (operand: unknown) => schemaTypes.length === 0 || schemaTypes.some(type => (kindsOf(type) & kindOf(operand)) !== 0);
    const feed = definition.$data && opts.$data && value?.$data ? feeder(value.$data, builder) : undefined;
    if (dependencies?.some(name => !Object.hasOwn(schema, name)))
        throw new Error(`parent schema must have dependencies of ${keyword}: ${dependencies}`);
    if (validateSchema && !validateSchema(value)) host.invalidKeyword(keyword, pathOf(rule), validateSchema.errors!);
    if (!feed && !hasType(value)) throw new Error(`${keyword} value must be ${JSON.stringify(schemaTypes)}`);

    let compositeRule: true | undefined;
    for (let outer: Rule | null = rule; outer; outer = outer.parent) if (TENTATIVE.test(outer.keyword)) compositeRule = true;
    const baseId = at?.resource.uri ?? builder.document.uri;
    const it = { self: host.self, opts, schema, errSchemaPath: pathOf(rule), baseId, compositeRule };
    const [message = `must pass "${keyword}" keyword validation`, params = {}] = [definition.error?.message, definition.error?.params].map(
        part =>
            typeof part === 'function' ? part({ keyword, schema: value, schemaCode: value, parentSchema: schema, params: {}, it }) : part
    );
    if (typeof message !== 'string' || params.constructor?.name !== 'Object')
        throw unsupported(`Keyword "${keyword}" uses Ajv's code generator, which`);
    const fail = (visit: PlacedVisit, causes?: Result) => visit.refuse(keyword, copy(params), message, causes);
    if (definition.macro) {
        const expansion = builder.rule(definition.macro.call(host.self, value, schema, it), rule, keyword, '', at);
        return visit => {
            const causes = visit.operand(expansion, visit.mode === FIRST ? BRANCH : visit.mode, true);
            return causes !== null && fail(visit, causes);
        };
    }

    const validate: Loose = definition.compile && !feed ? definition.compile.call(host.self, value, schema, it) : definition.validate;
    if (!validate) return undefined;
    const dataOnly = (definition.compile && !feed) || definition.schema === false;
    const run = (visit: PlacedVisit, operand = value) => {
        const { place } = visit;
        if (feed && !(hasType(operand) && (validateSchema?.(operand) ?? true))) return fail(visit);
        if (definition.errors !== false) validate.errors = null;
        const valid = validate.apply(
            place.call.self,
            dataOnly ? [visit.value, place.context()] : [operand, visit.value, schema, place.context()]
        );
        if (definition.modifying && place.holder) {
            place.value = place.holder[place.key];
            visit.refresh();
        }
        if (definition.valid ?? valid) return false;
        if (definition.errors === false || !Array.isArray(validate.errors)) return fail(visit);
        let errors: Result = null;
        for (const error of validate.errors as ErrorObject[]) {
            error.instancePath ??= place.path();
            error.schemaPath = `${pathOf(rule)}/${keyword}`;
            if (opts.verbose) Object.assign(error, { schema: operand, data: visit.value });
            errors = append(errors, faultAt(GIVEN, error, error.instancePath, 0));
        }
        return visit.add(errors);
    };
    return feed ? feed(run) : visit => run(visit);
}
