// Every keyword, in the order that Ajv reports them.
import type { Params, Result } from './errors';
import { append, FAILED, pathOf } from './errors';
import { coerce, DataReference, fillDefaults } from './extensions';
import { cache, extraOf, grow } from './growth';
import { ANY, ARRAY, BOOLEAN, BRANCH, FIRST, kindOf, NUMBER, OBJECT, QUIET, STRING, TYPES } from './kinds';
import { charge, chargeLookup, hold, release } from './meter';
import type { Extra, Logic, Pattern, Slot } from './rule';
import { ALWAYS, CONST, ENUM, Rule, UNEVALUATED } from './rule';
import { check } from './scan';
import type { Split } from './split';
import { split } from './split';
import type { EngineOptions, ErrorObject, Loose } from './types';
import { codePoints, equal, findTwins, has, identities, includes, isCrowd, isMultiple, isUnique, keysOf } from './values';
import type { Step, Visit } from './walk';

export const GROUPS = [ANY, NUMBER, STRING, ARRAY, OBJECT];

interface Definition {
    keyword: string;
    kinds: number;
    run: Step['run'];
    // Finds the compiled value, if it is not in `rule.extra` under the keyword's name.
    find?(rule: Rule): unknown;
}

// A keyword that compares the value with an operand. With $data, that may turn out not to be of a kind that it `accepts`.
function assertion(
    keyword: string,
    kinds: number,
    accepts: number,
    params: (operand: Loose) => Params,
    holds: (v: Loose, operand: Loose, visit: Visit) => unknown
): Definition {
    const run = (visit: Visit, operand: unknown) =>
        !((kindOf(operand) & accepts) !== 0 && holds(visit.value, operand, visit)) && visit.fail(keyword, params(operand));
    return { keyword, kinds, run };
}

const bound = (keyword: string, comparison: string, holds: (v: number, limit: number) => boolean) =>
    assertion(keyword, NUMBER, NUMBER, limit => ({ comparison, limit }), holds);

const sizes = (unit: string, kinds: number, sizeOf: (v: Loose, rule: Rule) => number) => [
    assertion(
        `max${unit}`,
        kinds,
        NUMBER,
        limit => ({ limit }),
        (v, limit, { rule }) => !(sizeOf(v, rule) > limit)
    ),
    assertion(
        `min${unit}`,
        kinds,
        NUMBER,
        limit => ({ limit }),
        (v, limit, { rule }) => !(sizeOf(v, rule) < limit)
    )
];

const define = (keyword: string, kinds: number, run: Step['run'], find?: Definition['find']): Definition => ({ keyword, kinds, run, find });

let definitions: Definition[] | undefined;

const defineAll = (): Definition[] => [
    define('$comment', ANY, perform),
    define('$ref', ANY, allOf, rule => rule.logic?.refs[0] && rule.logic.refs),
    {
        ...assertion('const', ANY, ANY, allowedValue => ({ allowedValue }), equal),
        find: rule => (rule.flags & CONST ? (rule.extra?.const ?? (rule.flags & ENUM ? null : rule.values![0])) : undefined)
    },
    define('enum', ANY, enumeration, rule => (rule.flags & ENUM ? (rule.extra?.enum ?? rule.values) : null)),
    define(
        'not',
        ANY,
        (visit, not) => visit.operand(not, QUIET, true) === null && visit.fail('not', {}),
        rule => rule.logic?.not
    ),
    define('anyOf', ANY, anyOf, rule => rule.logic?.anyOf),
    define('oneOf', ANY, oneOf, rule => rule.logic?.oneOf),
    define('allOf', ANY, allOf, rule => rule.logic?.allOf[0] && rule.logic.allOf),
    define('if', ANY, conditional, ({ logic }) =>
        [logic?.whenTrue, logic?.whenFalse].some(clause => clause && clause !== ALWAYS) ? logic : null
    ),
    bound('maximum', '<=', (v, limit) => v <= limit),
    bound('minimum', '>=', (v, limit) => v >= limit),
    bound('exclusiveMaximum', '<', (v, limit) => v < limit),
    bound('exclusiveMinimum', '>', (v, limit) => v > limit),
    assertion(
        'multipleOf',
        NUMBER,
        NUMBER,
        multipleOf => ({ multipleOf }),
        (v, of, { rule }) => {
            const { precision } = rule.extra!;
            return precision ? of !== 0 && !(Math.abs(Math.round(v / of) - v / of) > precision) : isMultiple(v, of);
        }
    ),
    assertion('format', NUMBER, STRING, format => ({ format }), matchesFormat),
    ...sizes('Length', STRING, (v, rule) => (rule.extra!.codeUnits ? v.length : codePoints(v))),
    assertion(
        'pattern',
        STRING,
        STRING,
        pattern => ({ pattern }),
        (v, pattern, { rule }) => (rule.extra!.regExp ?? (rule.extra!.pattern as DataReference).regExp(pattern))?.test(v)
    ),
    assertion('format', STRING, STRING, format => ({ format }), matchesFormat),
    define('itemDefaults', ARRAY, fillDefaults),
    ...sizes('Items', ARRAY, v => v.length),
    define('additionalItems', ARRAY, (visit, rest) => restOfTuple(visit, 'additionalItems', rest)),
    define('prefixItems', ARRAY, (visit, tuple: Rule[]) =>
        tuple.some((item, i) => i < visit.value.length && visit.add(visit.member(item, i)))
    ),
    define(
        'items',
        ARRAY,
        (visit, rest) => restOfTuple(visit, 'items', rest),
        rule => rule.items?.placed(rule, 'items', '')
    ),
    define('contains', ARRAY, contains),
    define('uniqueItems', ARRAY, uniqueItems),
    define('unevaluatedItems', ARRAY, unevaluatedItems),
    define('propertyDefaults', OBJECT, fillDefaults),
    ...sizes('Properties', OBJECT, v => keysOf(v).length),
    define('required', OBJECT, required, requiredOf),
    define('propertyNames', OBJECT, propertyNames),
    define('additionalProperties', OBJECT, additionalProperties, rule => rule.rest),
    define('dependencies', OBJECT, (visit, entries) => dependents(visit, 'dependencies', entries)),
    define('removeUndeclared', OBJECT, visit => additionalProperties(visit, false)),
    define('properties', OBJECT, properties, propertiesOf),
    define('patternProperties', OBJECT, patternProperties),
    define('dependentRequired', OBJECT, (visit, entries) => dependents(visit, 'dependentRequired', entries)),
    define('dependentSchemas', OBJECT, (visit, entries) => dependents(visit, 'dependentSchemas', entries)),
    define('unevaluatedProperties', OBJECT, unevaluatedProperties),
    define('discriminator', OBJECT, discriminator)
];

// The steps for a rule. `opts` is only given for a contextual schema.
const SPLIT_UNITS = 50;

export function stepsOf(rule: Rule, opts: EngineOptions | undefined): Step[] {
    const steps: Step[] = [];
    const insert = (at: number, keyword: string, kinds: number, group: number, run: Step['run'], operand?: unknown) =>
        steps.splice(at === -1 ? steps.length : at, 0, { keyword, kinds, group, run, operand });
    if (rule.types === 0) insert(0, 'false schema', ANY, 0, visit => visit.fail('false schema', {}));

    // What the shared loops can do for a combination's own keywords is left to them.
    const delegated = opts || rule.flags & (CONST | ENUM | UNEVALUATED) ? 0 : (rule.logic?.body.plain ?? 0);
    for (const { keyword, kinds, run, find } of (definitions ??= defineAll())) {
        const applies = kinds === ANY ? ANY : kinds & rule.flags & ~delegated;
        const operand = applies === 0 ? undefined : find ? find(rule) : rule.extra?.[keyword as keyof Extra];
        if (operand === undefined || (operand === null && keyword !== 'const')) continue;
        insert(-1, keyword, applies, GROUPS.indexOf(kinds), operand instanceof DataReference ? operand.feed(run) : run, operand);
    }
    if ((delegated & rule.flags) !== 0)
        insert(-1, '', delegated, GROUPS.length, (visit, body) => visit.add(check(body, visit.value, visit.mode)), rule.logic!.body);

    for (const { keyword, kinds, group, run, before } of rule.extra?.custom ?? []) {
        const order = definitions.filter(other => other.kinds === GROUPS[group]).map(other => other.keyword);
        const later = new Set(order.includes(before!) ? order.slice(order.indexOf(before!)) : [before]);
        insert(
            steps.findIndex(
                step =>
                    step.group > group ||
                    (step.group === group && (later.has(step.keyword) || (later.size > 1 && step.operand === undefined)))
            ),
            keyword,
            kinds,
            group,
            run,
            before
        );
    }

    // Ajv reports a lone type together with that type's keywords, if the schema has any.
    const types = [rule.type].flat();
    const coercing = opts?.coerceTypes && types.some(type => type !== 'object' && (type !== 'array' || opts.coerceTypes === 'array'));
    const group = types.length === 1 && (rule.types & ~TYPES.get(types[0])!) === 0 ? GROUPS.indexOf(TYPES.get(types[0])!) : -1;
    const late = group > 0 && !coercing && ((rule.flags & rule.types) !== 0 || steps.some(step => step.group === group));
    if (late)
        insert(
            steps.findIndex(step => step.group >= group),
            'type',
            ANY & ~rule.types,
            group,
            wrongType
        );
    else if (rule.types !== ANY && rule.types !== 0) {
        insert(
            steps[0]?.keyword === '$comment' ? 1 : 0,
            'type',
            ANY & ~rule.types,
            0,
            visit => !(opts?.coerceTypes && coerce(visit)) && wrongType(visit) && visit.mode !== BRANCH
        );
    }
    for (const kinds of opts ? [] : [ARRAY, OBJECT]) {
        const parts = split(rule, kinds);
        if (parts !== null) insert(0, '', kinds, 0, shortcut, parts);
        if (parts !== null) grow(SPLIT_UNITS);
    }
    return [...steps];
}

// Stops at once unless there are errors to explain.
function shortcut(visit: Visit, { common, rare }: Split): boolean {
    return (check(common, visit.value, QUIET) === null && rare(visit.value)) || (visit.mode === QUIET && visit.add(FAILED));
}

function perform(visit: Visit, action: (visit: Visit) => void): boolean {
    action(visit);
    return false;
}

const wrongType = (visit: Visit) => visit.fail('type', { type: visit.rule.type });

// Inside a branch, Ajv does not leave at the first error, although it stops checking the branch.
const branchMode = ({ mode }: Visit) => (mode === FIRST ? BRANCH : mode);

// Whether the rule is a literal `false`, as opposed to a reference to one.
const isFalse = (rule: Rule) => rule.types === 0 && rule.parent !== null;

const wrongData = (visit: Visit, keyword: string, type: string) =>
    visit.add([visit.error(keyword, {}, `"${keyword}" keyword must be ${type} ($data)`)]);

function enumeration(visit: Visit, allowedValues: unknown): boolean {
    if (!Array.isArray(allowedValues)) {
        if (wrongData(visit, 'enum', 'array') && visit.mode === FIRST) return true;
    } else if (includes(allowedValues, visit.value)) return false;
    return visit.fail('enum', { allowedValues });
}

function allOf(visit: Visit, rules: Rule[]): boolean {
    for (const rule of rules) if (visit.add(visit.operand(rule, visit.mode))) return true;
    return false;
}

function anyOf(visit: Visit, branches: Rule[]): boolean {
    // With unevaluated keywords in the dialect, Ajv tries every branch, which shows if they change the data.
    const exhaustive = visit.place !== null && visit.place.run.draft > 7;
    let causes: Result = null;
    let passed = false;
    for (const branch of branches) {
        const errors = visit.operand(branch, branchMode(visit), true);
        if (errors === null && !exhaustive) return false;
        passed ||= errors === null;
        causes = append(causes, errors);
    }
    return !passed && visit.fail('anyOf', {}, causes);
}

function oneOf(visit: Visit, branches: Rule[]): boolean {
    if (visit.place !== null && visit.rule.extra!.discriminator) return false;
    let causes: Result = null;
    let match = -1;
    for (let i = 0; i !== branches.length; i++) {
        const errors = visit.operand(branches[i]!, branchMode(visit), true);
        if (errors !== null) causes = append(causes, errors);
        else if (match === -1) match = i;
        else return visit.fail('oneOf', { passingSchemas: [match, i] }, causes);
    }
    return match === -1 && visit.fail('oneOf', { passingSchemas: null }, causes);
}

function conditional(visit: Visit, logic: Logic): boolean {
    const holds = visit.operand(logic.condition!, QUIET, true) === null;
    const clause = holds ? logic.whenTrue : logic.whenFalse;
    const errors = clause && visit.operand(clause, visit.mode);
    if (errors === null) return false;
    const failingKeyword = holds ? 'then' : 'else';
    if (visit.mode === FIRST && isLocal(errors.at(-1)!, visit, clause!)) return visit.add(errors);
    return visit.fail('if', { failingKeyword }, errors, true);
}

// False if the error came from beyond a reference at which schemaPath restarts. Two details of Ajv's errors depend on this.
function isLocal({ instancePath, schemaPath }: ErrorObject, { place }: Visit, from: Rule, depth = 0): boolean {
    const reach = from.extra?.reach ?? cache(extraOf(from), 'reach', addReach(from, 0, new Set()), 16);
    charge((instancePath.length + schemaPath.length) >> 1);
    const below = instancePath.slice(place?.path().length).split('/').length - 1 - depth;
    return reach.has(below + schemaPath.slice(0, schemaPath.lastIndexOf('/')));
}

// Lists the depth in the data and the path of each subschema that is reached without a restart.
function addReach(rule: unknown, depth: number, reach: Set<string>): Set<string> {
    if (!(rule instanceof Rule) || rule.keyword === '#' || reach.has(depth + pathOf(rule))) return reach;
    reach.add(depth + pathOf(rule));
    const members = [[...propertiesOf(rule).values()], rule.items?.placed(rule, 'items', ''), rule.rest];
    const { prefixItems, additionalItems, unevaluatedItems, patternProperties, unevaluatedProperties, ...extra } = rule.extra!;
    const operands = [Object.values({ ...rule.logic, body: null, not: null, condition: null }), extra.dependencies, extra.dependentSchemas];
    for (const operand of operands.flat(Infinity)) addReach(operand, depth, reach);
    for (const member of [members, prefixItems, additionalItems, unevaluatedItems, patternProperties, unevaluatedProperties].flat(Infinity))
        addReach(member, depth + 1, reach);
    return reach;
}

function matchesFormat(v: unknown, name: string, { rule, kind }: Visit): unknown {
    const { format, formatTest } = rule.extra!;
    const known = format instanceof DataReference ? format.format(name) : formatTest;
    return known === undefined || (known.kinds & kind) === 0 || known.test(v);
}

function restOfTuple(visit: Visit, keyword: string, rest: Rule): boolean {
    const limit: number | undefined = visit.rule.extra!.prefixItems?.length;
    if (limit !== undefined && isFalse(rest)) return visit.value.length > limit && visit.fail(keyword, { limit });
    for (let i = limit ?? 0; i < visit.value.length; i++) if (visit.add(visit.member(rest, i))) return true;
    return false;
}

function contains(visit: Visit, wanted: Rule): boolean {
    const { minContains = 1, maxContains = Infinity } = visit.rule.extra!;
    let count = 0;
    let causes: Result = null;
    for (let i = 0; i < visit.value.length && count <= maxContains && minContains <= maxContains; i++) {
        if (count >= minContains && maxContains === Infinity) break;
        const errors = visit.member(wanted, i, visit.mode === FIRST ? QUIET : visit.mode, true);
        if (errors === null) count++;
        else if (visit.mode !== FIRST) causes = append(causes, errors);
    }
    return (
        (count < minContains || count > maxContains) &&
        visit.fail('contains', maxContains === Infinity ? { minContains } : { minContains, maxContains }, causes)
    );
}

// Takes linear time. Ajv names a different pair when the items have a declared scalar type.
function uniqueItems(visit: Visit, unique: unknown): boolean {
    if (unique !== true) return kindOf(unique) !== BOOLEAN && wrongData(visit, 'uniqueItems', 'boolean');
    const { value: items } = visit;
    if (isCrowd(items)) {
        const twins = findTwins(items);
        return twins !== null && visit.fail('uniqueItems', twins, null, true);
    }
    if (isUnique(items)) return false;
    const { itemKinds } = visit.rule.extra!;
    const typed = (itemKinds! & (ARRAY | OBJECT)) === 0;
    const seen = new Map<unknown, number>();
    let pair: Params | undefined;
    const ids = identities(items);
    for (let n = 0; n < items.length && !(pair && typed); n++) {
        const i = typed ? items.length - 1 - n : n;
        if ((kindOf(items[i]) & itemKinds!) === 0 && typed) continue;
        if (seen.has(ids[i])) pair = { i, j: seen.get(ids[i]) };
        seen.set(ids[i], i);
    }
    return pair !== undefined && visit.fail('uniqueItems', pair, null, true);
}

function unevaluatedItems(visit: Visit, rest: Rule): boolean {
    const evaluates = (rule: Rule, i: number) => {
        const { prefixItems, additionalItems, unevaluatedItems, contains, containsEvaluates } = rule.extra ?? {};
        if (rule.items || additionalItems || (rule !== visit.rule && unevaluatedItems) || i < (prefixItems?.length ?? 0)) return true;
        return contains && containsEvaluates && visit.member(contains, i, QUIET, true) === null;
    };
    charge(visit.value.length);
    const left = unevaluated(
        visit.rule,
        null,
        Array.from({ length: visit.value.length }, (_, i) => i),
        trial(visit),
        evaluates
    );
    if (isFalse(rest)) return left.length > 0 && visit.fail('unevaluatedItems', { limit: left[0] }, null, true);
    return left.some(i => visit.add(visit.member(rest, i)));
}

function requiredOf(rule: Rule): unknown {
    const slots = rule.slots().filter(slot => slot.weight > 0);
    return rule.extra?.required ?? slots.toSorted((a, b) => a.weight - b.weight).map(slot => slot.key);
}

function required(visit: Visit, keys: unknown): boolean {
    if (!Array.isArray(keys)) return wrongData(visit, 'required', 'array');
    return keys.some(key => !visit.has(key) && visit.fail('required', { missingProperty: key }, null, true));
}

function propertyNames(visit: Visit, names: Rule): boolean {
    return visit.keys().some(propertyName => {
        const { place } = visit;
        const causes = place
            ? place.name(propertyName).apply(names, branchMode(visit), true)
            : check(names, propertyName, branchMode(visit));
        if (causes === null) return false;
        if (!place && visit.mode !== QUIET) for (const error of causes) if (isLocal(error, visit, names)) error.propertyName = propertyName;
        return visit.fail('propertyNames', { propertyName }, causes);
    });
}

function propertiesOf(rule: Rule): Map<string, Rule> {
    const placed = (slot: Slot) => [slot.key, slot.rule.placed(rule, 'properties/', slot.key)] as const;
    const entries = () => rule.slots().flatMap(slot => (slot.rank > 0 ? [placed(slot)] : []));
    return rule.extra?.properties ?? cache(extraOf(rule), 'properties', new Map(entries()), 12 + 14 * rule.size);
}

function properties(visit: Visit, rules: Map<string, Rule>): boolean {
    for (const [key, rule] of rules) if (visit.has(key) && visit.add(visit.member(rule, key))) return true;
    return false;
}

function patternProperties(visit: Visit, entries: [RegExp, Rule][]): boolean {
    const { rule, mode } = visit;
    for (const [pattern, child] of entries) {
        let stop = false;
        for (const key of visit.keys()) {
            if (!matches(pattern, key)) continue;
            const errors = visit.member(child, key);
            const final = errors !== null && mode === FIRST && isLocal(errors.at(-1)!, visit, child, 1);
            if (final) visit.errors = null;
            stop = visit.add(errors);
            if (stop && (final || mode === QUIET || !rule.extra!.patternsRunOn)) break;
        }
        if (stop) return true;
    }
    return false;
}

function declares(rule: Rule, key: string): boolean | undefined {
    chargeLookup(key, rule.size);
    return propertiesOf(rule).has(key) || rule.extra!.patternProperties?.some(([pattern]) => matches(pattern, key));
}

function matches(pattern: Pattern, key: string): boolean {
    charge(1 + (key.length >> 3));
    return pattern.test(key);
}

function additionalProperties(visit: Visit, rest: Rule | false): boolean {
    const remove = visit.place?.run.opts.removeAdditional;
    for (const key of visit.keys()) {
        if (declares(visit.rule, key)) continue;
        if (remove === 'all' || (remove && rest === false) || (remove === 'failing' && visit.member(rest as Rule, key, QUIET, true)))
            delete visit.value[key];
        else if (
            rest === false
                ? visit.fail('additionalProperties', { additionalProperty: key })
                : remove !== 'failing' && visit.add(visit.member(rest, key))
        )
            return true;
    }
    return false;
}

const joined = new WeakMap<string[], string>();
const join = (names: string[]) => joined.get(names) ?? joined.set(names, names.join(', ')).get(names);

function dependents(visit: Visit, keyword: string, entries: [string, string[] | Rule][]): boolean {
    const lacks = (property: string, deps: string[]) =>
        deps.some(
            missingProperty =>
                !visit.has(missingProperty) &&
                visit.fail(keyword, { property, missingProperty, depsCount: deps.length, deps: join(deps) }, null, true)
        );
    return (
        entries.some(([key, deps]) => Array.isArray(deps) && visit.has(key) && lacks(key, deps)) ||
        entries.some(([key, rule]) => !Array.isArray(rule) && visit.has(key) && visit.add(dependent(visit, rule, visit.mode)))
    );
}

// Dependent schemas are not fused, so their verdicts are never known in advance.
const dependent = (visit: Visit, rule: Rule, mode: number, tentative = false) =>
    visit.place ? visit.operand(rule, mode, tentative) : check(rule, visit.value, mode);

const trial = (visit: Visit) => (branch: Rule) => visit.place?.verdicts?.get(branch) ?? dependent(visit, branch, QUIET, true) === null;

function unevaluatedProperties(visit: Visit, rest: Rule): boolean {
    return unevaluatedKeys(visit.rule, visit.value, visit.keys(), trial(visit)).some(key =>
        isFalse(rest) ? visit.fail('unevaluatedProperties', { unevaluatedProperty: key }) : visit.add(visit.member(rest, key))
    );
}

export function unevaluatedKeys(root: Rule, object: object, keys: string[], passes: (branch: Rule) => boolean): string[] {
    const evaluates = (rule: Rule, key: string) =>
        rule.rest !== null || (rule !== root && rule.extra?.unevaluatedProperties) || declares(rule, key);
    return unevaluated(root, object, keys, passes, evaluates);
}

// The keys or indexes that no applicable subschema evaluates. They are worked out on demand, so nothing else pays for annotations.
function unevaluated<Key>(
    root: Rule,
    object: object | null,
    left: Key[],
    passes: (branch: Rule) => boolean,
    evaluates: (rule: Rule, key: Key) => unknown
): Key[] {
    const applicable = new Set([root]);
    const held = hold(left.length);
    const attempt = (branch: Rule | null) => {
        charge(2);
        return branch !== null && passes(branch) && applicable.add(branch);
    };
    for (const rule of applicable) {
        if (rule.flags === 0) continue;
        charge(16 + 2 * left.length + (rule.logic?.allOf.length ?? 0));
        let kept = 0;
        for (const key of left) if (!evaluates(rule, key)) left[kept++] = key;
        if ((left.length = kept) === 0) break;
        const { logic, extra } = rule;
        if (object !== null && (extra?.dependentSchemas ?? extra?.dependencies)) {
            const entries = [...(extra.dependentSchemas ?? []), ...(extra.dependencies ?? [])];
            for (const [key, branch] of entries) attempt(!Array.isArray(branch) && has(object, key) ? branch : null);
        }
        if (logic === null) continue;
        for (const branch of logic.refs) applicable.add(branch);
        for (const branch of logic.allOf) applicable.add(branch);
        if (logic.anyOf) for (const branch of logic.anyOf) attempt(branch);
        const dispatch = extra?.discriminator;
        if (dispatch && object !== null) applicable.add(dispatch.branches.get(Reflect.get(object, dispatch.tag)) ?? ALWAYS);
        else logic.oneOf?.some(branch => attempt(branch));
        if (logic.condition) attempt(attempt(logic.condition) ? logic.whenTrue : logic.whenFalse);
    }
    release(held);
    return left;
}

function discriminator(visit: Visit, { tag, branches }: { tag: string; branches: Map<unknown, Rule> }): boolean {
    // Without a place only the verdict is wanted, and oneOf has given it.
    if (visit.place === null) return false;
    const tagValue = visit.value[tag];
    const branch = branches.get(tagValue);
    if (branch) return visit.add(visit.operand(branch, visit.mode));
    return visit.fail('discriminator', { error: typeof tagValue === 'string' ? 'mapping' : 'tag', tag, tagValue });
}
