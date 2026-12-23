// Every keyword, in the order that Ajv reports them.
import type { Params, Result } from './errors';
import { append } from './errors';
import { cache, extraOf } from './growth';
import { ANY, ARRAY, BRANCH, FIRST, kindOf, NUMBER, OBJECT, QUIET, STRING, TYPES } from './kinds';
import { charge, chargeLookup, hold, release } from './meter';
import type { Extra, Logic, Pattern, Rule } from './rule';
import { ALWAYS, CONST, ENUM } from './rule';
import type { Loose } from './types';
import { codePoints, equal, findTwins, has, includes, isMultiple, keysOf } from './values';
import type { Visit } from './walk';

// Applies one keyword, and returns true if checking should stop.
export type Run = (visit: Loose, operand: Loose, keyword: string, unusable?: boolean) => boolean;

// One keyword of one rule.
export interface Step {
    keyword: string;
    // The kinds of value that it applies to.
    kinds: number;
    // An index in GROUPS.
    group: number;
    run: Run;
    operand: unknown;
}

// Ajv checks keywords for any type, then those for numbers, strings, arrays and objects.
export const GROUPS = [ANY, NUMBER, STRING, ARRAY, OBJECT];

// A keyword that compares the value with an operand.
const assertion =
    (params: (operand: Loose) => Params, holds: (v: Loose, operand: Loose, extra: Extra) => unknown): Run =>
    (visit: Visit, operand, keyword, unusable) =>
        (unusable || !holds(visit.value, operand, visit.rule.extra!)) && visit.fail(keyword, params(operand));

const bound = (comparison: string, holds: (v: number, limit: number) => boolean) => assertion(limit => ({ comparison, limit }), holds);

const sizeOf = (v: Loose, extra: Extra): number =>
    typeof v === 'string' && !extra.codeUnits ? codePoints(v) : (kindOf(v) === OBJECT ? keysOf(v) : v).length;
const size = (holds: (v: Loose, limit: number, extra: Extra) => boolean) => assertion(limit => ({ limit }), holds);
const atMost = size((v, limit, extra) => !(sizeOf(v, extra) > limit));
const atLeast = size((v, limit, extra) => !(sizeOf(v, extra) < limit));

const format = assertion(
    format => ({ format }),
    (v, _, { formatTest }) => !formatTest || (formatTest.kinds & kindOf(v)) === 0 || formatTest.test(v)
);

export const KEYWORDS: Record<string, Run>[] = [
    {
        $ref: allOf,
        const: assertion(allowedValue => ({ allowedValue }), equal),
        enum: assertion(
            allowedValues => ({ allowedValues }),
            (v, values) => includes(values, v)
        ),
        not: (visit: Visit, not) => visit.operand(not, QUIET, true) === null && visit.fail('not', {}),
        anyOf,
        oneOf,
        allOf,
        if: conditional
    },
    {
        maximum: bound('<=', (v, limit) => v <= limit),
        minimum: bound('>=', (v, limit) => v >= limit),
        exclusiveMaximum: bound('<', (v, limit) => v < limit),
        exclusiveMinimum: bound('>', (v, limit) => v > limit),
        multipleOf: assertion(
            multipleOf => ({ multipleOf }),
            (v, of, { divides = isMultiple }) => divides(v, of)
        ),
        format
    },
    {
        maxLength: atMost,
        minLength: atLeast,
        pattern: assertion(
            pattern => ({ pattern }),
            (v, _, { regExp }) => regExp!.test(v)
        ),
        format,
        formatLimits: (visit, limits: ((visit: Visit) => boolean)[]) => limits.some(run => run(visit))
    },
    {
        maxItems: atMost,
        minItems: atLeast,
        additionalItems: restOfTuple,
        prefixItems: (visit: Visit, tuple: Rule[]) => tuple.some((item, i) => i < visit.value.length && visit.add(visit.member(item, i))),
        items: restOfTuple,
        contains,
        uniqueItems,
        unevaluatedItems
    },
    {
        maxProperties: atMost,
        minProperties: atLeast,
        required: (visit: Visit, keys: string[]) =>
            keys.some(key => !visit.has(key) && visit.fail('required', { missingProperty: key }, null, true)),
        propertyNames,
        additionalProperties,
        dependencies: dependents,
        properties,
        patternProperties,
        dependentRequired: dependents,
        dependentSchemas: dependents,
        unevaluatedProperties
    }
];

// The compiled value of each of a rule's keywords.
export function operandsOf(rule: Rule, kinds: number): Record<string, unknown> {
    const { logic, flags, values } = rule;
    const operands: Record<string, unknown> = {
        ...logic,
        $ref: logic?.refs[0] && logic.refs,
        const: flags & CONST ? values![0] : undefined,
        enum: flags & ENUM ? values : null,
        allOf: logic?.allOf[0] && logic.allOf,
        if: [logic?.whenTrue, logic?.whenFalse].some(clause => clause && clause !== ALWAYS) ? logic : null,
        items: rule.items?.placed(rule, 'items', ''),
        additionalProperties: rule.rest,
        ...rule.extra
    };
    if (kinds & OBJECT) {
        const needed = rule.slots().filter(slot => slot.weight > 0);
        operands.required ??= needed.toSorted((a, b) => a.weight - b.weight).map(slot => slot.key);
        operands.properties = propertiesOf(rule);
    }
    return operands;
}

export const step = (keyword: string, kinds: number, group: number, run: Run, operand?: unknown): Step => ({
    keyword,
    kinds,
    group,
    run,
    operand
});

// The steps for a rule's keywords that apply to any value or to `kinds`.
export function stepsOf(rule: Rule, kinds: number, tables = KEYWORDS, operands = operandsOf(rule, kinds)): Step[] {
    const steps = rule.types === 0 ? [step('', ANY, 0, visit => visit.fail('false schema', {}))] : [];
    for (const [group, table] of tables.entries()) {
        const applies = group === 0 ? ANY : GROUPS[group]! & kinds;
        if (applies === 0) continue;
        for (const keyword in table) {
            const operand = operands[keyword];
            if (operand !== undefined && (operand !== null || keyword === 'const'))
                steps.push(step(keyword, applies, group, table[keyword]!, operand));
        }
    }
    return steps;
}

// Ajv reports a lone type together with that type's keywords, if the schema has any, and otherwise first.
export function withType(steps: Step[], { type, types, flags }: Rule, first?: unknown): Step[] {
    if (types === ANY || types === 0) return steps;
    const lone = TYPES.get(String(type))!;
    let group = first || types & ~lone ? 0 : Math.max(GROUPS.indexOf(lone), 0);
    if ((flags & types) === 0 && !steps.some(other => other.group === group)) group = 0;
    const run = (visit: Visit) => visit.fail('type', { type }) && (group > 0 || visit.mode !== BRANCH);
    return steps.toSpliced(steps.filter(other => other.group < group).length, 0, step('type', ANY & ~types, group, run));
}

// Inside a branch, Ajv does not leave at the first error, although it stops checking the branch.
const branchMode = ({ mode }: Visit) => (mode === FIRST ? BRANCH : mode);

// Whether the rule is a literal `false`, as opposed to a reference to one.
const isFalse = (rule: Rule) => rule.types === 0 && rule.parent !== null;

function allOf(visit: Visit, rules: Rule[]): boolean {
    for (const rule of rules) if (visit.add(visit.operand(rule, visit.mode))) return true;
    return false;
}

function anyOf(visit: Visit, branches: Rule[]): boolean {
    let causes: Result = null;
    let passed = false;
    for (const branch of branches) {
        const errors = visit.operand(branch, branchMode(visit), true);
        if ((passed ||= errors === null) && !visit.exhaustive) break;
        causes = append(causes, errors);
    }
    return !passed && visit.fail('anyOf', {}, causes);
}

function oneOf(visit: Visit, branches: Rule[]): boolean {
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
    if (visit.mode === FIRST && visit.rule.extra!.isLocal?.(errors, visit, clause!, 0)) return visit.add(errors);
    return visit.fail('if', { failingKeyword: holds ? 'then' : 'else' }, errors, true);
}

function restOfTuple(visit: Visit, rest: Rule, keyword: string): boolean {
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

export function twinsOf({ items: item, extra }: Rule, array: unknown[]): ReturnType<typeof findTwins> {
    return findTwins(array, item?.type && !extra!.prefixItems && (item.parent || !item.keyword) ? item.types : ANY);
}

function uniqueItems(visit: Visit, unique: boolean): boolean {
    const twins = unique && twinsOf(visit.rule, visit.value);
    return !!twins && visit.fail('uniqueItems', twins, null, true);
}

function unevaluatedItems(visit: Visit, rest: Rule): boolean {
    const evaluates = (rule: Rule, i: number) => {
        const { prefixItems, additionalItems, unevaluatedItems, contains, containsEvaluates } = rule.extra ?? {};
        if (rule.items || additionalItems || (rule !== visit.rule && unevaluatedItems) || i < (prefixItems?.length ?? 0)) return true;
        return contains && containsEvaluates && visit.member(contains, i, QUIET, true) === null;
    };
    charge(visit.value.length);
    const indexes = [...visit.value.keys()];
    const left = unevaluated(visit, indexes, evaluates);
    if (isFalse(rest)) return left.length > 0 && visit.fail('unevaluatedItems', { limit: left[0] }, null, true);
    return left.some(i => visit.add(visit.member(rest, i)));
}

function propertyNames(visit: Visit, names: Rule): boolean {
    return visit.keys().some(propertyName => {
        const causes = visit.name(names, propertyName, branchMode(visit));
        return causes !== null && visit.fail('propertyNames', { propertyName }, causes);
    });
}

export function propertiesOf(rule: Rule): Map<string, Rule> {
    const entries = () =>
        rule.slots().flatMap(({ key, rank, rule: inner }) => (rank > 0 ? [[key, inner.placed(rule, 'properties/', key)] as const] : []));
    return rule.extra?.properties ?? cache(extraOf(rule), 'properties', new Map(entries()), 12 + 14 * rule.size);
}

function properties(visit: Visit, rules: Map<string, Rule>): boolean {
    for (const [key, rule] of rules) if (visit.has(key) && visit.add(visit.member(rule, key))) return true;
    return false;
}

function patternProperties(visit: Visit, entries: [Pattern, Rule][]): boolean {
    const { mode } = visit;
    const { isLocal, patternsRunOn } = visit.rule.extra!;
    for (const [pattern, inner] of entries) {
        let stop = false;
        for (const key of visit.keys()) {
            if (!matches(pattern, key)) continue;
            const errors = visit.member(inner, key);
            const final = errors !== null && mode === FIRST && isLocal?.(errors, visit, inner, 1);
            if (final) visit.errors = null;
            stop = visit.add(errors);
            if (stop && (final || mode === QUIET || !patternsRunOn)) break;
        }
        if (stop) return true;
    }
    return false;
}

export function declares(rule: Rule, key: string): boolean | undefined {
    chargeLookup(key, rule.size);
    return propertiesOf(rule).has(key) || rule.extra!.patternProperties?.some(([pattern]) => matches(pattern, key));
}

export function matches(pattern: Pattern, key: string): boolean {
    charge(1 + (key.length >> 3));
    return pattern.test(key);
}

function additionalProperties(visit: Visit, rest: Rule | false): boolean {
    for (const key of visit.keys()) {
        if (declares(visit.rule, key)) continue;
        if (rest ? visit.add(visit.member(rest, key)) : visit.fail('additionalProperties', { additionalProperty: key })) return true;
    }
    return false;
}

const joined = new WeakMap<string[], string>();
const join = (names: string[]) => joined.get(names) ?? joined.set(names, names.join(', ')).get(names);

function dependents(visit: Visit, entries: [string, string[] | Rule][], keyword: string): boolean {
    const lacks = (property: string, deps: string[]) =>
        deps.some(
            missingProperty =>
                !visit.has(missingProperty) &&
                visit.fail(keyword, { property, missingProperty, depsCount: deps.length, deps: join(deps) }, null, true)
        );
    return (
        entries.some(([key, deps]) => Array.isArray(deps) && visit.has(key) && lacks(key, deps)) ||
        entries.some(([key, rule]) => !Array.isArray(rule) && visit.has(key) && visit.add(visit.operand(rule, visit.mode)))
    );
}

function unevaluatedProperties(visit: Visit, rest: Rule): boolean {
    const evaluates = (rule: Rule, key: string) =>
        rule.rest !== null || (rule !== visit.rule && rule.extra?.unevaluatedProperties) || declares(rule, key);
    return unevaluated(visit, visit.keys(), evaluates).some(key =>
        isFalse(rest) ? visit.fail('unevaluatedProperties', { unevaluatedProperty: key }) : visit.add(visit.member(rest, key))
    );
}

// The keys or indexes that no applicable subschema evaluates. They are worked out on demand, so nothing else pays for annotations.
function unevaluated<Key>(visit: Visit, left: Key[], evaluates: (rule: Rule, key: Key) => unknown): Key[] {
    const applicable = new Set([visit.rule]);
    const held = hold(left.length);
    const attempt = (branch: Rule | null, union?: Rule) => {
        charge(2);
        return branch !== null && visit.passes(branch, union) && applicable.add(branch);
    };
    for (const rule of applicable) {
        if (rule.flags === 0) continue;
        charge(16 + 2 * left.length + (rule.logic?.allOf.length ?? 0));
        let kept = 0;
        for (const key of left) if (!evaluates(rule, key)) left[kept++] = key;
        if ((left.length = kept) === 0) break;
        const { logic, extra } = rule;
        if (visit.kind === OBJECT && (extra?.dependentSchemas ?? extra?.dependencies)) {
            const entries = [...(extra.dependentSchemas ?? []), ...(extra.dependencies ?? [])];
            for (const [key, branch] of entries) attempt(!Array.isArray(branch) && has(visit.value, key) ? branch : null);
        }
        if (logic === null) continue;
        for (const branch of logic.refs) applicable.add(branch);
        for (const branch of logic.allOf) applicable.add(branch);
        if (logic.anyOf) for (const branch of logic.anyOf) attempt(branch);
        logic.oneOf?.some(branch => attempt(branch, rule));
        if (logic.condition) attempt(attempt(logic.condition) ? logic.whenTrue : logic.whenFalse);
    }
    release(held);
    return left;
}
