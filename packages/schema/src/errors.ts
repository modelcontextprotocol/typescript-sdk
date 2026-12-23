// Explains a failure. This runs only after an engine has said no, so valid data never pays for it.
import { passes, TEXT } from './interpreter';
import type { ArrayRules, Logic, Node, NumberRules, ObjectRules, Step, StringRules, Tracked, Union } from './ir';
import { ADDITIONAL_PROPERTIES, ARRAY, BOOLEAN, CONST, FRACTION, INTEGER, isBare, ITEMS, NULL, OBJECT, STRING } from './ir';
import type { JsonObject } from './runtime';
import {
    codePoints,
    findDuplicate,
    includes,
    indexOf,
    isMultipleOf,
    isObject,
    isStackOverflow,
    own,
    read,
    segment,
    typeOf
} from './runtime';
import type { ValidationError } from './types';
import { apply, itemEvaluated, propertyEvaluated } from './unevaluated';

export const MAX_ERRORS = 50;

/** Why `data` fails `root`. Returns between one and `maxErrors` errors. */
export function explain(root: Node, data: unknown, maxErrors: number): ValidationError[] {
    const report: Report = {
        errors: null,
        count: 0,
        max: Math.max(maxErrors || 1, 1),
        rechecks: 0
    };
    try {
        visit(report, root, data);
    } catch (error) {
        if (!isStackOverflow(error)) throw error;
        return [
            {
                instancePath: '',
                keyword: 'depth',
                message: 'is too large or too deeply nested to validate'
            }
        ];
    }
    return report.errors ?? [{ instancePath: '', keyword: 'schema', message: 'must match the schema' }];
}

interface Report {
    errors: ValidationError[] | null;
    count: number;
    max: number;
    /** How many enclosing values were checked in full before being visited. */
    rechecks: number;
}

/** Each recheck reads everything below it again, so nesting them freely would be quadratic. */
const MAX_RECHECKS = 32;

function add(report: Report, keyword: string, message: string): void {
    if (report.count >= report.max) return;
    const error = { instancePath: '', keyword, message };
    if (report.errors === null) report.errors = [error];
    else report.errors.push(error);
    report.count++;
}

function visit(report: Report, node: Node, data: unknown): void {
    if (report.count >= report.max) return;
    const type = typeOf(data);
    if (node.values !== null) {
        if (!includes(node.values, data)) return add(report, node.flags & CONST ? 'const' : 'enum', valuesMessage(node.values));
    } else if (!(node.types & type)) return wrongType(report, node.types);

    switch (type) {
        case OBJECT: {
            if (node.object !== null) visitObject(report, node.object, node.flags, data as JsonObject);

            break;
        }
        case STRING: {
            if (node.string !== null) visitString(report, node.string, data as string);

            break;
        }
        case ARRAY: {
            if (node.array !== null) visitArray(report, node.array, node.flags, data as unknown[]);

            break;
        }
        default: {
            if (node.number !== null && typeof data === 'number') visitNumber(report, node.number, data);
        }
    }
    if (node.logic !== null) visitLogic(report, node.logic, data);
}

/** Paths are built on the way back up, and only for values that failed. */
function visitChild(report: Report, node: Node, data: unknown, key: string | number): void {
    if (node === TEXT ? typeof data === 'string' : isBare(node) && node.types & typeOf(data)) return;
    const start = report.count;
    visit(report, node, data);
    if (report.count > start) prefix(report, start, pathTo(key));
}

const FIRST_ITEMS = ['/0', '/1', '/2', '/3', '/4', '/5', '/6', '/7', '/8', '/9'];

function pathTo(key: string | number): string {
    if (typeof key === 'string') return segment(key);
    return key < FIRST_ITEMS.length ? FIRST_ITEMS[key]! : '/' + key;
}

function prefix(report: Report, start: number, path: string): void {
    for (let i = start; i < report.count; i++) {
        const error = report.errors![i]!;
        error.instancePath = error.instancePath === '' ? path : path + error.instancePath;
    }
}

function visitNumber(report: Report, rules: NumberRules, data: number): void {
    if (!Number.isFinite(data)) return add(report, 'type', 'must be a finite number');
    if (data < rules.minimum) add(report, 'minimum', `must be >= ${rules.minimum}`);
    if (data > rules.maximum) add(report, 'maximum', `must be <= ${rules.maximum}`);
    if (data <= rules.exclusiveMinimum) add(report, 'exclusiveMinimum', `must be > ${rules.exclusiveMinimum}`);
    if (data >= rules.exclusiveMaximum) add(report, 'exclusiveMaximum', `must be < ${rules.exclusiveMaximum}`);
    if (rules.multipleOf !== 0 && !isMultipleOf(data, rules.multipleOf))
        add(report, 'multipleOf', `must be multiple of ${rules.multipleOf}`);
}

function visitString(report: Report, rules: StringRules, data: string): void {
    if (data.length > rules.maxLength || data.length < rules.minLength * 2) {
        const length = codePoints(data);
        if (length < rules.minLength) add(report, 'minLength', `must NOT have fewer than ${rules.minLength} characters`);
        if (length > rules.maxLength) add(report, 'maxLength', `must NOT have more than ${rules.maxLength} characters`);
        // Schemas rely on `maxLength` to keep long input away from a slow pattern.
        if (length > rules.maxLength) return;
    }
    if (rules.pattern !== null && !rules.pattern.test(data)) add(report, 'pattern', `must match pattern "${clip(rules.pattern.source)}"`);
    if (rules.format !== null && !rules.format(data)) add(report, 'format', `must match format "${rules.formatName}"`);
}

function visitArray(report: Report, rules: ArrayRules, flags: number, data: unknown[]): void {
    const { prefixItems, items, contains } = rules;
    if (data.length > rules.maxItems) return add(report, 'maxItems', `must NOT have more than ${rules.maxItems} items`);
    if (data.length < rules.minItems) add(report, 'minItems', `must NOT have fewer than ${rules.minItems} items`);
    for (let i = 0; i < data.length && report.count < report.max; i++) {
        if (i < prefixItems.length) visitChild(report, prefixItems[i]!, data[i], i);
        else if (items === null) break;
        else if (items.types === 0) return add(report, flags & ITEMS ? 'items' : 'unevaluatedItems', `must NOT have more than ${i} items`);
        else if (items.object === null || report.rechecks > 0) visitChild(report, items, data[i], i);
        else if (!passes(items, data[i])) {
            // Most items are valid, and checking one is quicker than visiting it.
            report.rechecks++;
            visitChild(report, items, data[i], i);
            report.rechecks--;
        }
    }
    if (report.count >= report.max) return;
    if (contains !== null) {
        let count = 0;
        for (const item of data) if (passes(contains, item)) count++;
        if (count < rules.minContains)
            add(report, rules.minContains === 1 ? 'contains' : 'minContains', `must contain at least ${rules.minContains} valid item(s)`);
        if (count > rules.maxContains) add(report, 'maxContains', `must contain at most ${rules.maxContains} valid item(s)`);
    }
    const duplicate = rules.uniqueItems ? findDuplicate(data) : -1;
    if (duplicate >= 0) add(report, 'uniqueItems', `must NOT have duplicate items (item ${duplicate} repeats an earlier one)`);
}

function visitObject(report: Report, rules: ObjectRules, flags: number, data: JsonObject): void {
    const { names, required, patterns, additional, propertyNames } = rules;
    const first = report.count;
    let count = 0;
    let found = 0;
    let next = 0;
    for (const key in data) {
        const value = read(data, key);
        if (value === undefined) continue;
        if (found < required.length && (required[found] === key || indexOf(required, key) >= 0)) found++;
        if (++count > rules.maxProperties || report.count >= report.max) break;
        if (propertyNames !== null && !passes(propertyNames, key)) {
            add(report, 'propertyNames', `must NOT have a property named '${clip(key)}'`);
            continue;
        }
        const index = next < names.length && names[next] === key ? next : indexOf(names, key);
        next = index + 1;
        let matched = index >= 0;
        if (matched && (rules.nodes[index] !== TEXT || typeof value !== 'string')) {
            const start = report.count;
            visit(report, rules.nodes[index]!, value);
            if (report.count > start) prefix(report, start, (rules.segments ??= names.map(name => segment(name)))[index]!);
        }
        // eslint-disable-next-line unicorn/no-for-loop -- avoids an iterator in a hot loop
        for (let i = 0; i < patterns.length; i++) {
            if (!patterns[i]![0].test(key)) continue;
            matched = true;
            visitChild(report, patterns[i]![1], value, key);
        }
        if (matched || additional === null) continue;
        if (additional.types !== 0) visitChild(report, additional, value, key);
        else if (flags & ADDITIONAL_PROPERTIES) add(report, 'additionalProperties', `must NOT have additional property '${clip(key)}'`);
        else unevaluatedProperty(report, key);
    }
    if (found < required.length) visitRequired(report, first, required, found, data);
    if (count > rules.maxProperties) return add(report, 'maxProperties', `must NOT have more than ${rules.maxProperties} properties`);
    if (count < rules.minProperties) add(report, 'minProperties', `must NOT have fewer than ${rules.minProperties} properties`);
    for (let i = 0; i < rules.dependents.length; i++) {
        const [name, node] = rules.dependents[i]!;
        if (own(data, name) !== undefined) visit(report, node, data);
    }
}

/** Looking names up is slow, so it waits until the keys are counted, but its errors still go first. */
function visitRequired(report: Report, first: number, required: readonly string[], found: number, data: JsonObject): void {
    const later = report.count > first ? report.errors!.splice(first) : null;
    report.count = first;
    for (let i = 0; i < required.length && found < required.length; i++) {
        if (own(data, required[i]!) !== undefined) continue;
        missing(report, required[i]!);
        found++;
    }
    if (later === null) return;
    for (const error of later) if (report.count < report.max) report.count = report.errors!.push(error);
}

function missing(report: Report, name: string): void {
    add(report, 'required', `must have required property '${clip(name)}'`);
}

function unevaluatedProperty(report: Report, key: string): void {
    add(report, 'unevaluatedProperties', `must NOT have unevaluated property '${clip(key)}'`);
}

function visitLogic(report: Report, logic: Logic, data: unknown): void {
    for (const node of logic.allOf) visit(report, node, data);
    if (logic.anyOf !== null) visitUnion(report, logic.anyOf, 'anyOf', data);
    if (logic.oneOf !== null) visitUnion(report, logic.oneOf, 'oneOf', data);
    if (logic.not !== null && passes(logic.not, data)) add(report, 'not', 'must NOT match the schema in not');
    if (logic.condition !== null) {
        const next = passes(logic.condition, data) ? logic.consequent : logic.alternate;
        if (next !== null) visit(report, next, data);
    }
    if (logic.tracked !== null) visitTracked(report, logic.tracked, data);
}

/** Reports the branch that the data was most likely meant for, rather than all of them. */
function visitUnion(report: Report, union: Union, keyword: string, data: unknown): void {
    if (union.tag !== null) return visitTagged(report, union.tag, union.cases!, keyword, data);
    const type = typeOf(data);
    const candidates = union.branches.filter(({ types }) => types & type);
    if (candidates.length === 1) return visit(report, candidates[0]!, data);
    let count = 0;
    for (const branch of candidates) {
        if (passes(branch, data) && (++count > 1 || keyword === 'anyOf')) break;
    }
    if (count > 1) return add(report, keyword, 'must match exactly one schema in oneOf, but matches several');
    if (count === 1) return;
    if (union.branches.length > 0 && union.branches.every(({ values }) => values !== null)) {
        return add(report, keyword, valuesMessage(union.branches.flatMap(({ values }) => values!.slice(0, MAX_LISTED + 1))));
    }
    if (candidates.length === 0)
        return wrongType(
            report,
            union.branches.reduce((all, { types }) => all | types, 0)
        );
    add(report, keyword, keyword === 'anyOf' ? 'must match a schema in anyOf' : 'must match exactly one schema in oneOf');
    const scores = candidates.slice(0, 64).map(branch => resemblance(branch, data));
    report.rechecks++;
    // eslint-disable-next-line unicorn/no-array-reduce -- spreading into Math.max can overflow the stack
    visitFailure(report, candidates[scores.indexOf(scores.reduce((a, b) => Math.max(a, b)))]!, data);
    report.rechecks--;
}

function visitTagged(report: Report, tag: string, cases: Map<unknown, Node>, keyword: string, data: unknown): void {
    if (!isObject(data)) return wrongType(report, OBJECT);
    if (data[tag] === undefined) return missing(report, tag);
    const branch = cases.get(data[tag]);
    if (branch !== undefined) return visit(report, branch, data);
    const start = report.count;
    add(report, keyword, valuesMessage([...cases.keys()]));
    prefix(report, start, segment(tag));
}

function resemblance(node: Node, data: unknown): number {
    if (!isObject(data)) return 0;
    let score = 0;
    for (const child of node.logic?.allOf ?? []) score += resemblance(child, data);
    if (node.object === null) return score;
    const { names, nodes, required } = node.object;
    for (const name of required) if (own(data, name) === undefined) score -= 1;
    // eslint-disable-next-line unicorn/no-for-loop -- avoids an iterator in a hot loop
    for (let i = 0; i < names.length; i++) {
        const value = own(data, names[i]!);
        const { values } = nodes[i]!;
        if (value !== undefined) score += values === null ? 2 : includes(values, value) ? 8 : -2;
    }
    return score;
}

function visitTracked(report: Report, { step, nodes }: Tracked, data: unknown): void {
    const checks = nodes.map(node => (value: unknown) => passes(node, value));
    const passed: Step[] = [];
    const applied = apply(step, checks, data, passed);
    report.rechecks++;
    // What is unevaluated only becomes meaningful once everything else passes.
    if (!applied) visitFailure(report, step.node, data);
    else if (Array.isArray(data) && step.items >= 0) {
        const rest = nodes[step.items]!;
        for (let i = 0; i < data.length && report.count < report.max; i++) {
            if (itemEvaluated(passed, 0, checks, i, data[i]) || passes(rest, data[i])) continue;
            if (rest.types === 0) add(report, 'unevaluatedItems', `must NOT have unevaluated item ${i}`);
            else visitFailure(report, rest, data[i], i);
        }
    } else if (isObject(data) && step.properties >= 0) {
        const rest = nodes[step.properties]!;
        for (const key in data) {
            if (report.count >= report.max) break;
            const value = read(data, key);
            if (value === undefined || propertyEvaluated(passed, 0, key) || passes(rest, value)) continue;
            if (rest.types === 0) unevaluatedProperty(report, key);
            else visitFailure(report, rest, value, key);
        }
    }
    report.rechecks--;
}

function visitFailure(report: Report, node: Node, data: unknown, key?: string | number): void {
    const start = report.count;
    if (report.rechecks > MAX_RECHECKS) add(report, 'schema', 'must match the schema');
    else visit(report, node, data);
    if (key !== undefined) prefix(report, start, pathTo(key));
}

const typeMessages: string[] = [];

function wrongType(report: Report, types: number): void {
    if (types === 0) add(report, 'false', 'is not allowed');
    else add(report, 'type', (typeMessages[types] ??= `must be ${typeNames(types).join(' or ')}`));
}

function typeNames(types: number): string[] {
    const names = [];
    if (types & OBJECT) names.push('object');
    if (types & ARRAY) names.push('array');
    if (types & STRING) names.push('string');
    if (types & INTEGER) names.push(types & FRACTION ? 'number' : 'integer');
    if (types & BOOLEAN) names.push('boolean');
    if (types & NULL) names.push('null');
    return names;
}

const MAX_LISTED = 25;
const valueMessages = new WeakMap<unknown[], string>();

function valuesMessage(values: unknown[]): string {
    let message = valueMessages.get(values);
    if (message === undefined) {
        const listed = values.slice(0, MAX_LISTED).map(value => clip(JSON.stringify(value)));
        if (values.length > MAX_LISTED) listed.push('...');
        message = (values.length === 1 ? 'must be equal to ' : 'must be one of ') + listed.join(', ');
        valueMessages.set(values, message);
    }
    return message;
}

function clip(text: string): string {
    return text.length > 200 ? text.slice(0, 200) + '...' : text;
}
